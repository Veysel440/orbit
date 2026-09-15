import { describe, expect, it } from 'vitest';

import { resolveContext } from '../../src/application/auth/authenticate.js';
import {
  encodeApiToken,
  encodeSessionCookie,
  generateSecret,
  hashSecret,
} from '../../src/domain/credentials.js';
import { createWorld, type World } from './helpers.js';

function seedSession(
  world: World,
  userId: string,
  overrides: Partial<{ lastSeenAt: Date; expiresAt: Date; revokedAt: Date | null }> = {},
) {
  const secret = generateSecret();
  const now = world.clock.now();
  const id = `session-${secret.slice(0, 6)}`;
  world.store.sessions.set(id, {
    id,
    tenantId: world.tenantId,
    userId,
    secretHash: hashSecret(secret),
    method: 'oidc',
    ip: null,
    userAgent: null,
    createdAt: now,
    lastSeenAt: overrides.lastSeenAt ?? now,
    expiresAt: overrides.expiresAt ?? new Date(now.getTime() + world.deps.sessionPolicy.ttlMs),
    revokedAt: overrides.revokedAt ?? null,
    revokeReason: null,
  });
  return { id, cookie: encodeSessionCookie({ tenantId: world.tenantId, secret }) };
}

function seedToken(
  world: World,
  userId: string,
  overrides: Partial<{
    expiresAt: Date | null;
    revokedAt: Date | null;
    lastUsedAt: Date | null;
  }> = {},
) {
  const secret = generateSecret();
  const now = world.clock.now();
  const id = `token-${secret.slice(0, 6)}`;
  world.store.apiTokens.set(id, {
    id,
    tenantId: world.tenantId,
    userId,
    name: 't',
    secretHash: hashSecret(secret),
    tokenPrefix: 'orbt_',
    scopes: ['read', 'write'],
    createdBy: userId,
    createdAt: now,
    lastUsedAt: overrides.lastUsedAt ?? null,
    expiresAt: overrides.expiresAt ?? null,
    revokedAt: overrides.revokedAt ?? null,
  });
  return { id, bearer: encodeApiToken({ tenantId: world.tenantId, secret }) };
}

describe('authenticate', () => {
  it('returns nothing (and no cookie clearing) when no credential is presented', async () => {
    const world = createWorld();
    expect(await world.identity.auth.authenticate(world.db, {}, world.clock.now())).toEqual({
      state: null,
      clearCookie: false,
      touch: null,
    });
  });

  it('resolves a live session cookie to a session AuthState with fresh membership', async () => {
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test', isTenantAdmin: true });
    const { id, cookie } = seedSession(world, bob);
    const result = await world.identity.auth.authenticate(world.db, { cookie }, world.clock.now());
    expect(result.state).toMatchObject({
      kind: 'session',
      sessionId: id,
      userId: bob,
      tenantId: world.tenantId,
      tenantSlug: 'acme',
      membership: { status: 'active', isTenantAdmin: true },
    });
    expect(result.touch).toBeNull(); // yeni oturum: dokunma gerekmez
  });

  it('clears the cookie for malformed, unknown, expired, idle or revoked sessions', async () => {
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const now = world.clock.now();
    const cases = [
      'garbage',
      encodeSessionCookie({ tenantId: world.tenantId, secret: generateSecret() }),
      seedSession(world, bob, { expiresAt: now }).cookie,
      seedSession(world, bob, {
        lastSeenAt: new Date(now.getTime() - world.deps.sessionPolicy.idleMs),
      }).cookie,
      seedSession(world, bob, { revokedAt: now }).cookie,
    ];
    for (const cookie of cases) {
      expect(await world.identity.auth.authenticate(world.db, { cookie }, now), cookie).toEqual({
        state: null,
        clearCookie: true,
        touch: null,
      });
    }
  });

  it('a cookie carrying another tenant id with a valid secret is rejected (RLS-scoped lookup)', async () => {
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const { cookie } = seedSession(world, bob);
    const secret = cookie.split('.')[1]!;
    const forged = encodeSessionCookie({
      tenantId: '0192b2f0-0000-7000-8000-000000000000',
      secret,
    });
    expect(
      (await world.identity.auth.authenticate(world.db, { cookie: forged }, world.clock.now()))
        .state,
    ).toBeNull();
  });

  it('touches last_seen_at only past the touch interval (outside the auth tx)', async () => {
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const { id, cookie } = seedSession(world, bob);
    world.clock.advance(world.deps.sessionPolicy.touchIntervalMs + 1);
    const result = await world.identity.auth.authenticate(world.db, { cookie }, world.clock.now());
    expect(result.touch).not.toBeNull();
    await result.touch!();
    expect(world.store.sessions.get(id)?.lastSeenAt).toEqual(world.clock.now());
  });

  it('prefers Bearer over cookie and never falls back to the cookie for an invalid Bearer', async () => {
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const { cookie } = seedSession(world, bob);
    const { id, bearer } = seedToken(world, bob);
    const ok = await world.identity.auth.authenticate(
      world.db,
      { cookie, bearer },
      world.clock.now(),
    );
    expect(ok.state).toMatchObject({ kind: 'api_token', tokenId: id, scopes: ['read', 'write'] });
    const bad = await world.identity.auth.authenticate(
      world.db,
      { cookie, bearer: 'orbt_nope' },
      world.clock.now(),
    );
    expect(bad).toEqual({ state: null, clearCookie: false, touch: null });
  });

  it('rejects revoked/expired tokens and tokens presented under another tenant prefix', async () => {
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const now = world.clock.now();
    expect(
      (
        await world.identity.auth.authenticate(
          world.db,
          { bearer: seedToken(world, bob, { revokedAt: now }).bearer },
          now,
        )
      ).state,
    ).toBeNull();
    expect(
      (
        await world.identity.auth.authenticate(
          world.db,
          { bearer: seedToken(world, bob, { expiresAt: now }).bearer },
          now,
        )
      ).state,
    ).toBeNull();
    const { bearer } = seedToken(world, bob);
    const secret = bearer.split('_')[2]!;
    const forged = encodeApiToken({ tenantId: '0192b2f0-0000-7000-8000-000000000000', secret });
    expect(
      (await world.identity.auth.authenticate(world.db, { bearer: forged }, now)).state,
    ).toBeNull();
  });
});

describe('resolveContext', () => {
  it('builds the request context with the right actor kind and scopes', async () => {
    const world = createWorld();
    const svc = world.addUser({ kind: 'service', name: 'ci-bot' });
    const { bearer } = seedToken(world, svc);
    const { state } = await world.identity.auth.authenticate(
      world.db,
      { bearer },
      world.clock.now(),
    );
    const ctx = resolveContext(state!, 'req-1');
    expect(ctx).toMatchObject({
      tenantId: world.tenantId,
      tenantSlug: 'acme',
      requestId: 'req-1',
      actor: { userId: svc, kind: 'service', tokenScopes: ['read', 'write'] },
      membership: { status: 'active', isTenantAdmin: false },
    });
  });

  it('403s suspended members (reason) and deleted tenants (TENANT_UNAVAILABLE)', async () => {
    const world = createWorld();
    const frank = world.addUser({ email: 'frank@acme.test', status: 'suspended' });
    const { cookie } = seedSession(world, frank);
    const { state } = await world.identity.auth.authenticate(
      world.db,
      { cookie },
      world.clock.now(),
    );
    expect(state).not.toBeNull(); // authenticated seviyesinde geçer (logout, /me)
    expect(() => resolveContext(state!, 'r')).toThrow(
      expect.objectContaining({ code: 'FORBIDDEN', details: { reason: 'MEMBERSHIP_SUSPENDED' } }),
    );

    world.store.tenants.get(world.tenantId)!.deletedAt = world.clock.now();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const s = seedSession(world, bob);
    const gone = await world.identity.auth.authenticate(
      world.db,
      { cookie: s.cookie },
      world.clock.now(),
    );
    expect(() => resolveContext(gone.state!, 'r')).toThrow(
      expect.objectContaining({ details: { reason: 'TENANT_UNAVAILABLE' } }),
    );
  });
});
