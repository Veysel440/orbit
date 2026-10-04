import { NotFoundError, uuidv7 } from '@orbit/core';
import { IDENTITY_EVENTS } from '@orbit/contracts';
import { drizzleTx, schema } from '@orbit/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { commandCtx } from '../../src/index.js';
import { issueTestSession } from '../../src/testing/index.js';
import { createHarness, oidcLogin, pgCode, type Harness } from './harness.js';

describe('identity — real Postgres + mock IdP', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());

  const ctxFor = (tenantId: string, userId: string, isTenantAdmin: boolean) => ({
    tenantId,
    tenantSlug: 'x',
    requestId: uuidv7(),
    actor: { userId, kind: 'user' as const },
    membership: { status: 'active' as const, isTenantAdmin },
  });

  it('#10 createTenant: global tenant row + admin invite + provisioning in ONE tx; slug conflict → 409; rollback on provisioning failure', async () => {
    const t = await h.createTenant();
    const [row] = await h.truth`SELECT slug FROM tenants WHERE id = ${t.tenantId}`;
    expect(row?.slug).toBe(t.slug);
    const events = await h.outboxEvents(t.tenantId);
    expect(events.map((e) => e.event_type)).toEqual([
      IDENTITY_EVENTS.tenantCreated,
      IDENTITY_EVENTS.userCreated,
      IDENTITY_EVENTS.memberInvited,
    ]);
    await expect(
      h.identity.tenants.create(h.db, { slug: t.slug, name: 'dup', admin: { email: 'x@x.test' } }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const slug = `fail${h.ns}`;
    const { identity: broken } = h.buildIdentity({
      provisioning: {
        provision: async () => {
          throw new Error('authz down');
        },
      },
    });
    await expect(
      broken.tenants.create(h.db, { slug, name: 'x', admin: { email: `a-${slug}@x.test` } }),
    ).rejects.toThrow('authz down');
    expect(await h.truth`SELECT 1 FROM tenants WHERE slug = ${slug}`).toHaveLength(0);
    expect(await h.truth`SELECT 1 FROM users WHERE email = ${`a-${slug}@x.test`}`).toHaveLength(0);
  });

  it('#2 tenant isolation: rows of tenant B are invisible in A; smuggled tenant_id and cross-tenant composite FK are rejected', async () => {
    const a = await h.createTenant();
    const b = await h.createTenant();
    const groupB = await h.db.tenant(b.tenantId, (tx) =>
      h.identity.groups.create(commandCtx(ctxFor(b.tenantId, b.adminUserId, true), tx), {
        name: 'secret',
      }),
    );
    const seenFromA = await h.db.tenant(a.tenantId, (tx) =>
      drizzleTx(tx).select().from(schema.groups),
    );
    expect(seenFromA).toEqual([]);
    const seenFromB = await h.db.tenant(b.tenantId, (tx) =>
      drizzleTx(tx).select().from(schema.groups),
    );
    expect(seenFromB.map((g) => g.id)).toEqual([groupB.id]);

    await expect(
      h.db.tenant(a.tenantId, (tx) =>
        drizzleTx(tx)
          .insert(schema.groups)
          .values({ id: uuidv7(), tenantId: b.tenantId, name: 'smuggled' }),
      ),
    ).rejects.toSatisfy((e) => pgCode(e) === '42501');

    await expect(
      h.db.tenant(a.tenantId, (tx) =>
        drizzleTx(tx)
          .insert(schema.groupMembers)
          .values({ tenantId: a.tenantId, groupId: groupB.id, userId: a.adminUserId }),
      ),
    ).rejects.toSatisfy((e) => pgCode(e) === '23503');
  });

  it('#6 OIDC end to end: invited admin logs in through the mock IdP, link + session + events; second login reuses the link; code reuse rejected', async () => {
    const t = await h.createTenant();
    const login = await oidcLogin(
      h,
      t.slug,
      { sub: `idp-admin-${t.slug}`, email: t.adminEmail, name: 'Admin Real' },
      { returnTo: '/boards' },
    );
    expect(login.ok).toBe(true);
    if (!login.ok) return;
    expect(login.value.userId).toBe(t.adminUserId);
    expect(login.value.redirectUrl).toBe('http://localhost:3000/boards'); // harness WEB_URL + returnTo
    const [member] =
      await h.truth`SELECT status, joined_at FROM tenant_members WHERE tenant_id = ${t.tenantId} AND user_id = ${t.adminUserId}`;
    expect(member?.status).toBe('active');
    expect(member?.joined_at).not.toBeNull();
    const links =
      await h.truth`SELECT issuer, subject FROM user_identities WHERE user_id = ${t.adminUserId}`;
    expect(links).toEqual([{ issuer: h.idp.issuer, subject: `idp-admin-${t.slug}` }]);
    const [user] = await h.truth`SELECT name FROM users WHERE id = ${t.adminUserId}`;
    expect(user?.name).toBe('Admin Real');
    const events = (await h.outboxEvents(t.tenantId)).map((e) => e.event_type);
    expect(events).toContain(IDENTITY_EVENTS.memberUpdated);
    expect(events).toContain(IDENTITY_EVENTS.sessionCreated);

    const auth = await h.identity.auth.authenticate(
      h.db,
      { cookie: login.value.sessionCookieValue },
      h.clock.now(),
    );
    expect(auth.state).toMatchObject({
      kind: 'session',
      userId: t.adminUserId,
      membership: { status: 'active', isTenantAdmin: true },
    });

    const again = await oidcLogin(h, t.slug, { sub: `idp-admin-${t.slug}`, email: t.adminEmail });
    expect(again.ok).toBe(true);
    expect(
      await h.truth`SELECT count(*)::int AS n FROM user_identities WHERE user_id = ${t.adminUserId}`,
    ).toEqual([{ n: 1 }]);

    // aynı code ikinci kez: IdP reddeder → IDP_ERROR
    const start = await h.identity.auth.startLogin(h.db, { tenantSlug: t.slug });
    const location = await h.idp.authorize(start.redirectUrl);
    const first = await h.identity.auth.completeLogin(h.db, {
      flowCookieValue: start.flowCookieValue,
      callbackQuery: location.search,
      ip: null,
      userAgent: null,
    });
    expect(first.ok).toBe(true);
    const reused = await h.identity.auth.completeLogin(h.db, {
      flowCookieValue: start.flowCookieValue,
      callbackQuery: location.search,
      ip: null,
      userAgent: null,
    });
    expect(reused).toMatchObject({ ok: false, error: { reason: 'IDP_ERROR' } });
  });

  it('#7 OIDC negatives: non-member → NOT_A_MEMBER (+ auth.login_failed), unverified email → EMAIL_NOT_VERIFIED, state mismatch → FLOW_INVALID', async () => {
    const t = await h.createTenant();
    const stranger = await oidcLogin(h, t.slug, {
      sub: `stranger-${t.slug}`,
      email: `stranger-${h.ns}@example.test`,
    });
    expect(stranger).toMatchObject({ ok: false, error: { reason: 'NOT_A_MEMBER' } });
    const failed = (await h.outboxEvents(t.tenantId)).filter(
      (e) => e.event_type === IDENTITY_EVENTS.loginFailed,
    );
    expect(failed[0]?.payload).toMatchObject({ reason: 'NOT_A_MEMBER' });

    const unverified = await oidcLogin(h, t.slug, {
      sub: `unv-${t.slug}`,
      email: t.adminEmail,
      email_verified: false,
    });
    expect(unverified).toMatchObject({ ok: false, error: { reason: 'EMAIL_NOT_VERIFIED' } });

    h.idp.setUser({ sub: `idp-admin-${t.slug}`, email: t.adminEmail, email_verified: true });
    const start = await h.identity.auth.startLogin(h.db, { tenantSlug: t.slug });
    const location = await h.idp.authorize(start.redirectUrl);
    location.searchParams.set('state', 'tampered');
    const mismatch = await h.identity.auth.completeLogin(h.db, {
      flowCookieValue: start.flowCookieValue,
      callbackQuery: location.search,
      ip: null,
      userAgent: null,
    });
    expect(mismatch).toMatchObject({ ok: false, error: { reason: 'FLOW_INVALID' } });
  });

  it('#13 BL-44: the IdP `picture` claim is normalized end to end (real openid-client adapter) — javascript: lands as NULL in users.avatar_url, a later https picture is stored', async () => {
    // Arrange — davet placeholder'ı (avatar_url NULL); ilk IdP girişi profili claim'lerle senkronlar (K15)
    const t = await h.createTenant();
    const sub = `pic-admin-${t.slug}`;

    // Act — id_token + userinfo `picture: javascript:alert(1)`
    const poisoned = await oidcLogin(h, t.slug, {
      sub,
      email: t.adminEmail,
      name: 'Admin',
      picture: 'javascript:alert(1)',
    });

    // Assert — giriş başarılı, avatar düşürüldü (UserSummary ile tüm üyelere dönerdi)
    expect(poisoned.ok).toBe(true);
    const [afterPoison] = await h.truth`SELECT avatar_url FROM users WHERE id = ${t.adminUserId}`;
    expect(afterPoison?.avatar_url).toBeNull();

    // Act — aynı subject ikinci giriş (linked): geçerli https picture saklanır
    const valid = await oidcLogin(h, t.slug, {
      sub,
      email: t.adminEmail,
      name: 'Admin',
      picture: 'https://cdn.example/p.png',
    });

    // Assert
    expect(valid.ok).toBe(true);
    const [afterValid] = await h.truth`SELECT avatar_url FROM users WHERE id = ${t.adminUserId}`;
    expect(afterValid?.avatar_url).toBe('https://cdn.example/p.png');
  });

  it('#3/#4/#5 session + token lookups: wrong tenant prefix → null; suspension → 403 on next request (session kept); removal → cascade → null', async () => {
    const t = await h.createTenant();
    const other = await h.createTenant();
    const login = await oidcLogin(h, t.slug, { sub: `idp-admin-${t.slug}`, email: t.adminEmail });
    if (!login.ok) throw new Error('login failed');
    const cookie = login.value.sessionCookieValue;
    const secret = cookie.split('.')[1]!;

    // aynı sır, başka tenant id → RLS kapsamlı arama boş → 401
    const forged = `${other.tenantId}.${secret}`;
    expect(
      (await h.identity.auth.authenticate(h.db, { cookie: forged }, h.clock.now())).state,
    ).toBeNull();

    // API token
    const token = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.apiTokens.create(commandCtx(ctxFor(t.tenantId, t.adminUserId, true), tx), {
        name: 'ci',
        scopes: ['read', 'write'],
      }),
    );
    const bearerAuth = await h.identity.auth.authenticate(
      h.db,
      { bearer: token.token },
      h.clock.now(),
    );
    expect(bearerAuth.state).toMatchObject({ kind: 'api_token', scopes: ['read', 'write'] });
    const [stored] =
      await h.truth`SELECT secret_hash, token_prefix FROM api_tokens WHERE id = ${token.dto.id}`;
    expect(stored?.secret_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(token.token.startsWith(stored?.token_prefix as string)).toBe(true);
    const forgedToken = token.token.replace(
      t.tenantId.replaceAll('-', ''),
      other.tenantId.replaceAll('-', ''),
    );
    expect(
      (await h.identity.auth.authenticate(h.db, { bearer: forgedToken }, h.clock.now())).state,
    ).toBeNull();

    // ikinci admin ekle (invite + dev-login) ki ilk admin askıya alınabilsin
    const invited = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.members.invite(commandCtx(ctxFor(t.tenantId, t.adminUserId, true), tx), {
        email: `second-${t.slug}@example.test`,
        isTenantAdmin: true,
      }),
    );
    const secondLogin = await h.identity.auth.devLogin(h.db, {
      tenantSlug: t.slug,
      email: `second-${t.slug}@example.test`,
      ip: null,
      userAgent: null,
    });
    expect(secondLogin.ok).toBe(true);
    const secondId = invited.user.id;

    // askıya alma: oturum satırı korunur, resolveContext 403
    await h.db.tenant(t.tenantId, (tx) =>
      h.identity.members.update(commandCtx(ctxFor(t.tenantId, secondId, true), tx), t.adminUserId, {
        status: 'suspended',
      }),
    );
    const suspended = await h.identity.auth.authenticate(h.db, { cookie }, h.clock.now());
    expect(suspended.state?.membership.status).toBe('suspended');
    expect(() => h.identity.auth.resolveContext(suspended.state!, 'r')).toThrow(
      expect.objectContaining({ details: { reason: 'MEMBERSHIP_SUSPENDED' } }),
    );
    await h.db.tenant(t.tenantId, (tx) =>
      h.identity.members.update(commandCtx(ctxFor(t.tenantId, secondId, true), tx), t.adminUserId, {
        status: 'active',
      }),
    );
    expect(
      (await h.identity.auth.authenticate(h.db, { cookie }, h.clock.now())).state?.membership
        .status,
    ).toBe('active');

    // çıkarma: CASCADE → oturum ve token satırları gider → 401
    await h.db.tenant(t.tenantId, (tx) =>
      h.identity.members.remove(commandCtx(ctxFor(t.tenantId, secondId, true), tx), t.adminUserId),
    );
    expect(
      await h.truth`SELECT 1 FROM sessions WHERE user_id = ${t.adminUserId} AND tenant_id = ${t.tenantId}`,
    ).toHaveLength(0);
    expect(
      await h.truth`SELECT 1 FROM api_tokens WHERE user_id = ${t.adminUserId} AND tenant_id = ${t.tenantId}`,
    ).toHaveLength(0);
    const gone = await h.identity.auth.authenticate(h.db, { cookie }, h.clock.now());
    expect(gone).toEqual({ state: null, clearCookie: true, touch: null });
    expect(
      (await h.identity.auth.authenticate(h.db, { bearer: token.token }, h.clock.now())).state,
    ).toBeNull();
  });

  it('#8 last-admin race: two concurrent demotions → exactly one 409; one admin remains', async () => {
    const t = await h.createTenant();
    await oidcLogin(h, t.slug, { sub: `a1-${t.slug}`, email: t.adminEmail });
    const second = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.members.invite(commandCtx(ctxFor(t.tenantId, t.adminUserId, true), tx), {
        email: `race-${t.slug}@example.test`,
        isTenantAdmin: true,
      }),
    );
    await h.identity.auth.devLogin(h.db, {
      tenantSlug: t.slug,
      email: `race-${t.slug}@example.test`,
      ip: null,
      userAgent: null,
    });
    const a = t.adminUserId;
    const b = second.user.id;

    const results = await Promise.allSettled([
      h.db.tenant(t.tenantId, (tx) =>
        h.identity.members.update(commandCtx(ctxFor(t.tenantId, a, true), tx), b, {
          isTenantAdmin: false,
        }),
      ),
      h.db.tenant(t.tenantId, (tx) =>
        h.identity.members.update(commandCtx(ctxFor(t.tenantId, b, true), tx), a, {
          isTenantAdmin: false,
        }),
      ),
    ]);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'LAST_TENANT_ADMIN' },
    });
    const [count] =
      await h.truth`SELECT count(*)::int AS n FROM tenant_members WHERE tenant_id = ${t.tenantId} AND is_tenant_admin AND status = 'active'`;
    expect(count?.n).toBe(1);
  });

  it('#9 groups + remove: group_members.changed events, cascade on member removal, group.deleted carries memberIds', async () => {
    const t = await h.createTenant();
    await oidcLogin(h, t.slug, { sub: `g-admin-${t.slug}`, email: t.adminEmail });
    const admin = ctxFor(t.tenantId, t.adminUserId, true);
    const bob = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.members.invite(commandCtx(admin, tx), { email: `bob-${t.slug}@example.test` }),
    );
    const group = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.groups.create(commandCtx(admin, tx), { name: 'qa' }),
    );
    const diff = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.groups.setMembers(commandCtx(admin, tx), group.id, {
        userIds: [bob.user.id, t.adminUserId],
      }),
    );
    expect(diff.added.sort()).toEqual([bob.user.id, t.adminUserId].sort());
    expect(
      await h.db.tenant(t.tenantId, (tx) => h.identity.readPort.getGroupIdsOf(tx, bob.user.id)),
    ).toEqual([group.id]);
    expect(
      await h.db.tenant(t.tenantId, (tx) => h.identity.readPort.listGroupMemberIds(tx, group.id)),
    ).toHaveLength(2);
    // A7b: üyelik `since` (= tenant_members.created_at) taşır — authz uzlaştırması sınırı DB durumundan alır (BG-68)
    const [bobRow] = await h.truth<{ created_at: Date }[]>`
      SELECT created_at FROM tenant_members WHERE tenant_id = ${t.tenantId} AND user_id = ${bob.user.id}`;
    expect(
      await h.db.tenant(t.tenantId, (tx) => h.identity.readPort.getMembership(tx, bob.user.id)),
    ).toEqual({
      status: 'invited',
      isTenantAdmin: false,
      since: bobRow?.created_at,
      sinceExact: expect.any(String),
    });

    await h.db.tenant(t.tenantId, (tx) =>
      h.identity.members.remove(commandCtx(admin, tx), bob.user.id),
    );
    expect(
      await h.truth`SELECT 1 FROM group_members WHERE tenant_id = ${t.tenantId} AND user_id = ${bob.user.id}`,
    ).toHaveLength(0);
    const events = await h.outboxEvents(t.tenantId);
    const changed = events.filter((e) => e.event_type === IDENTITY_EVENTS.groupMembersChanged);
    expect(changed.at(-1)?.payload).toMatchObject({ groupId: group.id, removed: [bob.user.id] });
    expect(events.at(-1)?.event_type).toBe(IDENTITY_EVENTS.memberRemoved);

    await h.db.tenant(t.tenantId, (tx) =>
      h.identity.groups.delete(commandCtx(admin, tx), group.id),
    );
    const deleted = (await h.outboxEvents(t.tenantId)).find(
      (e) => e.event_type === IDENTITY_EVENTS.groupDeleted,
    );
    expect(deleted?.payload).toMatchObject({
      groupId: group.id,
      memberIds: [t.adminUserId],
      bulk: false,
    });
    await expect(
      h.db.tenant(t.tenantId, (tx) =>
        h.identity.groups.create(commandCtx(admin, tx), { name: 'QA-dup' }),
      ),
    ).resolves.toBeTruthy();
    await expect(
      h.db.tenant(t.tenantId, (tx) =>
        h.identity.groups.create(commandCtx(admin, tx), { name: 'qa-DUP' }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('#12 purge job deletes expired/revoked sessions older than retention across tenants; test session helper works', async () => {
    const t = await h.createTenant();
    await oidcLogin(h, t.slug, { sub: `p-admin-${t.slug}`, email: t.adminEmail });
    const fresh = await issueTestSession(h, h.db, {
      tenantId: t.tenantId,
      userId: t.adminUserId,
    });
    const freshAuth = await h.identity.auth.authenticate(
      h.db,
      { cookie: fresh.cookieValue },
      h.clock.now(),
    );
    expect(freshAuth.state).toMatchObject({ kind: 'session', sessionId: fresh.sessionId });

    const old = await issueTestSession(h, h.db, {
      tenantId: t.tenantId,
      userId: t.adminUserId,
    });
    await h.truth`UPDATE sessions SET expires_at = ${new Date('2020-01-01T00:00:00Z')} WHERE id = ${old.sessionId}`;
    const result = await h.jobs.purgeExpiredSessions(h.db);
    expect(result.deleted).toBeGreaterThanOrEqual(1);
    expect(await h.truth`SELECT 1 FROM sessions WHERE id = ${old.sessionId}`).toHaveLength(0);
    expect(await h.truth`SELECT 1 FROM sessions WHERE id = ${fresh.sessionId}`).toHaveLength(1);
  });

  it('#3b sliding last_seen_at: touch runs outside the auth tx only past the interval', async () => {
    const t = await h.createTenant();
    await oidcLogin(h, t.slug, { sub: `t-admin-${t.slug}`, email: t.adminEmail });
    const s = await issueTestSession(h, h.db, {
      tenantId: t.tenantId,
      userId: t.adminUserId,
    });
    const soon = new Date(h.clock.now().getTime() + 60_000);
    expect(
      (await h.identity.auth.authenticate(h.db, { cookie: s.cookieValue }, soon)).touch,
    ).toBeNull();
    const later = new Date(h.clock.now().getTime() + h.sessionPolicy.touchIntervalMs + 1);
    const result = await h.identity.auth.authenticate(h.db, { cookie: s.cookieValue }, later);
    expect(result.touch).not.toBeNull();
    await result.touch!();
    const [row] = await h.truth`SELECT last_seen_at FROM sessions WHERE id = ${s.sessionId}`;
    expect(new Date(row?.last_seen_at as string).getTime()).toBe(later.getTime());
  });

  it("#14 members.activate across tenants: tenant B's admin activating tenant A's invitee → NotFoundError; A's row and outbox are unchanged (migrator truth), A's own admin can still activate it", async () => {
    // Arrange — createTenant'ın admini `invited` (login bekliyor)
    const a = await h.createTenant();
    const b = await h.createTenant();
    const memberOfA = () => h.truth<{ status: string; joined_at: Date | null }[]>`
      SELECT status, joined_at FROM tenant_members
      WHERE tenant_id = ${a.tenantId} AND user_id = ${a.adminUserId}`;
    const eventsOfA = await h.outboxEvents(a.tenantId);
    const eventsOfB = await h.outboxEvents(b.tenantId);

    // Act
    const attempt = h.db.tenant(b.tenantId, (tx) =>
      h.identity.members.activate(
        commandCtx(ctxFor(b.tenantId, b.adminUserId, true), tx),
        a.adminUserId,
      ),
    );

    // Assert
    await expect(attempt).rejects.toBeInstanceOf(NotFoundError);
    await expect(attempt).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await memberOfA()).toEqual([{ status: 'invited', joined_at: null }]);
    expect(await h.outboxEvents(a.tenantId)).toEqual(eventsOfA);
    expect(await h.outboxEvents(b.tenantId)).toEqual(eventsOfB);

    // Control — aynı id kendi tenant'ında aktifleşebilir (NotFound tenant sınırından geliyor, id'den değil)
    await h.db.tenant(a.tenantId, (tx) =>
      h.identity.members.activate(
        commandCtx(ctxFor(a.tenantId, a.adminUserId, true), tx),
        a.adminUserId,
      ),
    );
    expect(await memberOfA()).toEqual([{ status: 'active', joined_at: h.clock.now() }]);
    expect((await h.outboxEvents(a.tenantId)).slice(eventsOfA.length)).toEqual([
      {
        event_type: IDENTITY_EVENTS.memberUpdated,
        aggregate_id: a.adminUserId,
        payload: {
          userId: a.adminUserId,
          status: 'active',
          isTenantAdmin: true,
          previous: { status: 'invited', isTenantAdmin: true },
        },
      },
    ]);
  });
});
