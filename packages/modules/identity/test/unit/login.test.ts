import { uuidv7 } from '@orbit/core';
import { IDENTITY_EVENTS } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import { parseSessionCookie } from '../../src/domain/credentials.js';
import { createWorld } from './helpers.js';

const claimsFor = (
  email: string,
  extra: Partial<{ emailVerified: boolean | null; name: string | null }> = {},
) => ({
  issuer: 'https://idp.test',
  subject: `sub-${email}`,
  email,
  emailVerified: extra.emailVerified === undefined ? true : extra.emailVerified,
  name: extra.name === undefined ? 'From IdP' : extra.name,
  avatarUrl: null,
});

/** start → (fake IdP code) → complete; callback query IdP'nin döndüreceği gibi kurulur. */
async function loginVia(
  world: ReturnType<typeof createWorld>,
  claims: ReturnType<typeof claimsFor>,
  extras: { existingSessionCookie?: string; returnTo?: string } = {},
) {
  const start = await world.identity.auth.startLogin(world.db, {
    tenantSlug: 'acme',
    returnTo: extras.returnTo,
  });
  const state = world.oidc.lastRequest!.state;
  const code = world.oidc.issueCode(claims, state);
  return world.identity.auth.completeLogin(world.db, {
    flowCookieValue: start.flowCookieValue,
    callbackQuery: `?code=${code}&state=${encodeURIComponent(state)}`,
    ip: '127.0.0.1',
    userAgent: 'vitest',
    existingSessionCookie: extras.existingSessionCookie,
  });
}

describe('startLogin', () => {
  it('builds an authorization url with PKCE/state/nonce and seals the flow cookie', async () => {
    const world = createWorld();
    const result = await world.identity.auth.startLogin(world.db, {
      tenantSlug: 'ACME',
      returnTo: '/boards/1',
    });
    const url = new URL(result.redirectUrl);
    expect(url.searchParams.get('state')).toBe(world.oidc.lastRequest!.state);
    expect(url.searchParams.get('code_challenge')).toHaveLength(43);
    const flow = await world.deps.flowCookie.open(result.flowCookieValue);
    expect(flow).toMatchObject({
      tenantId: world.tenantId,
      returnTo: '/boards/1',
      state: url.searchParams.get('state'),
    });
    expect(result.flowTtlSeconds).toBe(600);
  });

  it('404s for an unknown or deleted tenant', async () => {
    const world = createWorld();
    await expect(
      world.identity.auth.startLogin(world.db, { tenantSlug: 'nope' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    world.store.tenants.get(world.tenantId)!.deletedAt = new Date();
    await expect(
      world.identity.auth.startLogin(world.db, { tenantSlug: 'acme' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('completeLogin', () => {
  it('rejects a missing/expired flow cookie and a state mismatch without touching the IdP', async () => {
    const world = createWorld();
    const none = await world.identity.auth.completeLogin(world.db, {
      flowCookieValue: undefined,
      callbackQuery: '?code=x&state=y',
      ip: null,
      userAgent: null,
    });
    expect(none).toMatchObject({ ok: false, error: { reason: 'FLOW_INVALID' } });

    const start = await world.identity.auth.startLogin(world.db, { tenantSlug: 'acme' });
    const mismatch = await world.identity.auth.completeLogin(world.db, {
      flowCookieValue: start.flowCookieValue,
      callbackQuery: '?code=x&state=other',
      ip: null,
      userAgent: null,
    });
    expect(mismatch).toMatchObject({ ok: false, error: { reason: 'FLOW_INVALID' } });

    world.clock.advance(11 * 60 * 1000);
    const expired = await world.identity.auth.completeLogin(world.db, {
      flowCookieValue: start.flowCookieValue,
      callbackQuery: `?code=x&state=${world.oidc.lastRequest!.state}`,
      ip: null,
      userAgent: null,
    });
    expect(expired).toMatchObject({ ok: false, error: { reason: 'FLOW_INVALID' } });
  });

  it('activates an invited member, links the identity, creates a session and publishes events', async () => {
    const world = createWorld();
    const erin = world.addUser({ email: 'erin@acme.test', status: 'invited', name: 'erin' });
    const result = await loginVia(world, claimsFor('Erin@Acme.test', { name: 'Erin Real' }), {
      returnTo: '/x',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.userId).toBe(erin);
    expect(result.value.returnTo).toBe('/x');
    expect(parseSessionCookie(result.value.sessionCookieValue)?.tenantId).toBe(world.tenantId);
    expect(world.store.members.get(`${world.tenantId}:${erin}`)).toMatchObject({
      status: 'active',
    });
    expect(world.store.users.get(erin)?.name).toBe('Erin Real'); // placeholder adı claim'den yazıldı
    expect([...world.store.links.values()]).toHaveLength(1);
    expect(world.outbox.events.map((e) => e.eventType)).toEqual([
      IDENTITY_EVENTS.userUpdated,
      IDENTITY_EVENTS.memberUpdated,
      IDENTITY_EVENTS.sessionCreated,
    ]);
    expect(world.outbox.ofType(IDENTITY_EVENTS.memberUpdated)[0]?.payload).toMatchObject({
      status: 'active',
      previous: { status: 'invited' },
    });
    const session = [...world.store.sessions.values()][0]!;
    expect(session.method).toBe('oidc');
    expect(session.expiresAt.getTime() - world.clock.now().getTime()).toBe(
      world.deps.sessionPolicy.ttlMs,
    );
  });

  it('rejects non-members and suspended members with auth.login_failed (tx still commits the event)', async () => {
    const world = createWorld();
    const stranger = await loginVia(world, claimsFor('stranger@example.com'));
    expect(stranger).toMatchObject({ ok: false, error: { reason: 'NOT_A_MEMBER' } });
    expect(world.store.users.size).toBe(1); // kullanıcı yaratıldı ama üye değil
    expect(world.outbox.ofType(IDENTITY_EVENTS.loginFailed)[0]?.payload).toMatchObject({
      reason: 'NOT_A_MEMBER',
    });

    world.addUser({ email: 'frank@acme.test', status: 'suspended' });
    const frank = await loginVia(world, claimsFor('frank@acme.test'));
    expect(frank).toMatchObject({ ok: false, error: { reason: 'MEMBERSHIP_SUSPENDED' } });
    expect(world.store.sessions.size).toBe(0);
  });

  it('refuses unverified email when no link exists; trusts a missing claim only with OIDC_TRUST_EMAIL', async () => {
    const strict = createWorld();
    strict.addUser({ email: 'bob@acme.test' });
    expect(
      await loginVia(strict, claimsFor('bob@acme.test', { emailVerified: false })),
    ).toMatchObject({ ok: false, error: { reason: 'EMAIL_NOT_VERIFIED' } });
    expect(
      await loginVia(strict, claimsFor('bob@acme.test', { emailVerified: null })),
    ).toMatchObject({ ok: false, error: { reason: 'EMAIL_NOT_VERIFIED' } });

    const trusting = createWorld({ trustEmail: true });
    trusting.addUser({ email: 'bob@acme.test' });
    expect((await loginVia(trusting, claimsFor('bob@acme.test', { emailVerified: null }))).ok).toBe(
      true,
    );
  });

  it('second login via the same subject reuses the link even if the IdP email changed (conflict → keep old)', async () => {
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    world.addUser({ email: 'carol@acme.test' });
    const first = await loginVia(world, claimsFor('bob@acme.test'));
    expect(first.ok).toBe(true);
    const changed = { ...claimsFor('bob@acme.test'), email: 'carol@acme.test' }; // aynı subject, çakışan e-posta
    const second = await loginVia(world, changed);
    expect(second.ok && second.value.userId).toBe(bob);
    expect(world.store.users.get(bob)?.email).toBe('bob@acme.test');
    expect([...world.store.links.values()]).toHaveLength(1);
  });

  it('rotates the session referenced by an existing cookie and caps live sessions', async () => {
    const world = createWorld();
    world.deps.sessionPolicy.maxPerUser = 2;
    world.addUser({ email: 'bob@acme.test' });
    const s1 = await loginVia(world, claimsFor('bob@acme.test'));
    const s2 = await loginVia(world, claimsFor('bob@acme.test'));
    expect(s1.ok && s2.ok).toBe(true);
    world.clock.advance(1000);
    const s3 = await loginVia(world, claimsFor('bob@acme.test'), {
      existingSessionCookie: s2.ok ? s2.value.sessionCookieValue : undefined,
    });
    expect(s3.ok).toBe(true);
    const sessions = [...world.store.sessions.values()];
    const revoked = sessions
      .filter((s) => s.revokedAt !== null)
      .map((s) => s.revokeReason)
      .sort();
    expect(revoked).toEqual(['rotated']); // s2 rotated; canlı = s1 + s3 = max 2 → sınır aşılmadı
    const s4 = await loginVia(world, claimsFor('bob@acme.test'));
    expect(s4.ok).toBe(true);
    const alive = [...world.store.sessions.values()].filter((s) => s.revokedAt === null);
    expect(alive).toHaveLength(2);
    expect([...world.store.sessions.values()].some((s) => s.revokeReason === 'max_sessions')).toBe(
      true,
    );
  });

  it('dev login goes through the same path (membership required) and is unavailable when disabled', async () => {
    const world = createWorld();
    const carol = world.addUser({ email: 'carol@acme.test', status: 'invited' });
    const result = await world.identity.auth.devLogin(world.db, {
      tenantSlug: 'acme',
      email: 'carol@acme.test',
      ip: null,
      userAgent: null,
    });
    expect(result.ok && result.value.userId).toBe(carol);
    expect([...world.store.sessions.values()][0]?.method).toBe('dev');
    const stranger = await world.identity.auth.devLogin(world.db, {
      tenantSlug: 'acme',
      email: 'nobody@acme.test',
      ip: null,
      userAgent: null,
    });
    expect(stranger).toMatchObject({ ok: false, error: { reason: 'NOT_A_MEMBER' } });

    const disabled = createWorld({ devLogin: false });
    await expect(
      disabled.identity.auth.devLogin(disabled.db, {
        tenantSlug: 'acme',
        email: 'x@acme.test',
        ip: null,
        userAgent: null,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('a reused authorization code is rejected by the IdP port', async () => {
    const world = createWorld();
    world.addUser({ email: 'bob@acme.test' });
    const start = await world.identity.auth.startLogin(world.db, { tenantSlug: 'acme' });
    const state = world.oidc.lastRequest!.state;
    const code = world.oidc.issueCode(claimsFor('bob@acme.test'), state);
    const input = {
      flowCookieValue: start.flowCookieValue,
      callbackQuery: `?code=${code}&state=${state}`,
      ip: null,
      userAgent: null,
    };
    expect((await world.identity.auth.completeLogin(world.db, input)).ok).toBe(true);
    expect(await world.identity.auth.completeLogin(world.db, input)).toMatchObject({
      ok: false,
      error: { reason: 'IDP_ERROR' },
    });
  });

  it('a stranger tenant id in the callback flow cannot log into another tenant', async () => {
    const world = createWorld();
    world.addUser({ email: 'bob@acme.test' });
    const start = await world.identity.auth.startLogin(world.db, { tenantSlug: 'acme' });
    const flow = (await world.deps.flowCookie.open(start.flowCookieValue))!;
    const forged = await world.deps.flowCookie.seal({ ...flow, tenantId: uuidv7() }, 600);
    const code = world.oidc.issueCode(claimsFor('bob@acme.test'), flow.state);
    const result = await world.identity.auth.completeLogin(world.db, {
      flowCookieValue: forged,
      callbackQuery: `?code=${code}&state=${flow.state}`,
      ip: null,
      userAgent: null,
    });
    expect(result).toMatchObject({ ok: false, error: { reason: 'TENANT_NOT_FOUND' } });
  });
});
