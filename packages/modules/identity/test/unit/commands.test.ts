import { ForbiddenError, NotFoundError, ValidationError, uuidv7 } from '@orbit/core';
import { API_TOKEN_MAX_TTL_MS, IDENTITY_EVENTS } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import { API_TOKEN_LIMIT_PER_USER } from '../../src/domain/api-token.js';
import { encodeApiToken, generateSecret, hashSecret } from '../../src/domain/credentials.js';
import { createWorld } from './helpers.js';

describe('members', () => {
  it('invite creates a placeholder user + invited membership and publishes user.created + tenant_member.invited', async () => {
    const world = createWorld();
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const dto = await world.identity.members.invite(world.ctxFor(admin), {
      email: 'Erin@Acme.test',
      isTenantAdmin: false,
    });
    expect(dto).toMatchObject({
      status: 'invited',
      user: { email: 'erin@acme.test', name: 'erin' },
    });
    expect(world.outbox.events.map((e) => e.eventType)).toEqual([
      IDENTITY_EVENTS.userCreated,
      IDENTITY_EVENTS.memberInvited,
    ]);
    await expect(
      world.identity.members.invite(world.ctxFor(admin), { email: 'erin@acme.test' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('only tenant admins can invite; api tokens need the admin scope', async () => {
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    await expect(
      world.identity.members.invite(world.ctxFor(bob), { email: 'x@acme.test' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const tokenCtx = world.ctxFor(admin, {
      actor: { userId: admin, kind: 'api_token', tokenScopes: ['write'] },
    });
    await expect(
      world.identity.members.invite(tokenCtx, { email: 'x@acme.test' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('suspend keeps sessions (403 later) but blocks the last active admin; demote/reinstate work', async () => {
    const world = createWorld();
    const alice = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const bob = world.addUser({ email: 'bob@acme.test' });
    world.store.sessions.set('s1', {
      id: 's1',
      tenantId: world.tenantId,
      userId: bob,
      secretHash: hashSecret(generateSecret()),
      method: 'oidc',
      ip: null,
      userAgent: null,
      createdAt: world.clock.now(),
      lastSeenAt: world.clock.now(),
      expiresAt: new Date(world.clock.now().getTime() + 1000),
      revokedAt: null,
      revokeReason: null,
    });

    await expect(
      world.identity.members.update(world.ctxFor(alice), alice, { status: 'suspended' }),
    ).rejects.toMatchObject({ code: 'CONFLICT', details: { reason: 'LAST_TENANT_ADMIN' } });
    await expect(
      world.identity.members.update(world.ctxFor(alice), alice, { isTenantAdmin: false }),
    ).rejects.toMatchObject({ details: { reason: 'LAST_TENANT_ADMIN' } });

    const suspended = await world.identity.members.update(world.ctxFor(alice), bob, {
      status: 'suspended',
    });
    expect(suspended.status).toBe('suspended');
    expect(world.store.sessions.get('s1')?.revokedAt).toBeNull();
    expect(world.outbox.ofType(IDENTITY_EVENTS.memberUpdated)[0]?.payload).toMatchObject({
      status: 'suspended',
      previous: { status: 'active' },
    });
    expect(world.store.adminGuardLocks).toEqual([world.tenantId, world.tenantId, world.tenantId]);

    const promoted = await world.identity.members.update(world.ctxFor(alice), bob, {
      status: 'active',
      isTenantAdmin: true,
    });
    expect(promoted).toMatchObject({ status: 'active', isTenantAdmin: true });
    // artık iki admin: alice düşürülebilir
    expect(
      (await world.identity.members.update(world.ctxFor(alice), alice, { isTenantAdmin: false }))
        .isTenantAdmin,
    ).toBe(false);
  });

  it('service accounts cannot become admin and do not count as admins', async () => {
    const world = createWorld();
    const alice = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const svc = await world.identity.serviceAccounts.create(world.ctxFor(alice), {
      name: 'ci-bot',
    });
    await expect(
      world.identity.members.update(world.ctxFor(alice), svc.user.id, { isTenantAdmin: true }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(
      world.identity.members.update(world.ctxFor(alice), alice, { isTenantAdmin: false }),
    ).rejects.toMatchObject({ details: { reason: 'LAST_TENANT_ADMIN' } });
  });

  it('remove publishes group_members.changed per group first, then tenant_member.removed; cascades', async () => {
    const world = createWorld();
    const alice = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const bob = world.addUser({ email: 'bob@acme.test' });
    const group = await world.identity.groups.create(world.ctxFor(alice), { name: 'qa' });
    await world.identity.groups.setMembers(world.ctxFor(alice), group.id, { userIds: [bob] });
    world.outbox.clear();
    await world.identity.members.remove(world.ctxFor(alice), bob);
    expect(world.outbox.events.map((e) => e.eventType)).toEqual([
      IDENTITY_EVENTS.groupMembersChanged,
      IDENTITY_EVENTS.memberRemoved,
    ]);
    expect(world.outbox.events[0]?.payload).toMatchObject({
      groupId: group.id,
      removed: [bob],
      bulk: false,
    });
    expect(world.store.members.has(`${world.tenantId}:${bob}`)).toBe(false);
    expect([...world.store.groupMembers.values()]).toHaveLength(0);
    await expect(world.identity.members.remove(world.ctxFor(alice), bob)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('list hides emails from non-admins and pages by cursor', async () => {
    const world = createWorld();
    const alice = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    for (let i = 0; i < 5; i++) world.addUser({ email: `u${i}@acme.test`, name: `user${i}` });
    const bob = world.addUser({ email: 'bob@acme.test' });
    const everyMember = [...world.store.members.keys()]
      .map((key) => key.slice(world.tenantId.length + 1))
      .sort();
    const page = await world.identity.members.list(world.ctxFor(alice), { limit: 3 });
    expect(page.items).toHaveLength(3);
    expect(page.nextCursor).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/); // opak (ADR-0007), ham uuid değil
    expect(page.items[0]?.user.email).toBeDefined();
    const next = await world.identity.members.list(world.ctxFor(alice), {
      limit: 3,
      cursor: page.nextCursor!,
    });
    const last = await world.identity.members.list(world.ctxFor(alice), {
      limit: 3,
      cursor: next.nextCursor!,
    });
    expect(last.nextCursor).toBeNull();
    // sayfaların birleşimi = tüm üyeler (7 = 3 + 3 + 1), çift yok, sıra user_id
    expect([...page.items, ...next.items, ...last.items].map((m) => m.user.id)).toEqual(
      everyMember,
    );
    const asBob = await world.identity.members.list(world.ctxFor(bob), { q: 'user1' });
    expect(asBob.items).toHaveLength(1);
    expect(asBob.items[0]?.user).not.toHaveProperty('email');
  });
});

/**
 * `members.activate` (seed/CLI yolu, HTTP yok) — A2 security MEDIUM davranış kilidi: yalnızca tenant admin (token ise
 * `admin` scope), yalnızca `invited → active`; askı/aktif/bilinmeyen durumlar yan etkisiz.
 */
describe('members.activate', () => {
  const ACTIVATED_AT = '2026-09-15T10:00:00.000Z';

  function memberRow(world: ReturnType<typeof createWorld>, userId: string) {
    const row = world.store.members.get(`${world.tenantId}:${userId}`);
    return row ? { ...row } : undefined;
  }

  it('a non-admin member activating an invitee gets ForbiddenError(TENANT_ADMIN_REQUIRED); the invitee stays invited and nothing is published', async () => {
    // Arrange
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const invitee = world.addUser({ email: 'erin@acme.test', status: 'invited' });
    const before = memberRow(world, invitee);

    // Act
    const attempt = world.identity.members.activate(world.ctxFor(bob), invitee);

    // Assert
    await expect(attempt).rejects.toBeInstanceOf(ForbiddenError);
    await expect(attempt).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'TENANT_ADMIN_REQUIRED' },
    });
    expect(memberRow(world, invitee)).toEqual(before);
    expect(world.outbox.events).toEqual([]);
  });

  it.each([['read'], ['write']] as const)(
    'a tenant admin acting through an api token with only the %s scope gets ForbiddenError(TENANT_ADMIN_REQUIRED); the invitee stays invited',
    async (scope) => {
      // Arrange
      const world = createWorld();
      const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
      const invitee = world.addUser({ email: 'erin@acme.test', status: 'invited' });
      const before = memberRow(world, invitee);
      const tokenCtx = world.ctxFor(admin, {
        actor: { userId: admin, kind: 'api_token', tokenScopes: [scope] },
      });

      // Act
      const attempt = world.identity.members.activate(tokenCtx, invitee);

      // Assert
      await expect(attempt).rejects.toBeInstanceOf(ForbiddenError);
      await expect(attempt).rejects.toMatchObject({
        code: 'FORBIDDEN',
        details: { reason: 'TENANT_ADMIN_REQUIRED' },
      });
      expect(memberRow(world, invitee)).toEqual(before);
      expect(world.outbox.events).toEqual([]);
    },
  );

  it('activating a suspended member is a ValidationError; the row is unchanged and nothing is published', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const suspended = world.addUser({ email: 'sam@acme.test', status: 'suspended' });
    const before = memberRow(world, suspended);
    world.clock.set(ACTIVATED_AT);

    // Act
    const attempt = world.identity.members.activate(world.ctxFor(admin), suspended);

    // Assert
    await expect(attempt).rejects.toBeInstanceOf(ValidationError);
    await expect(attempt).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(memberRow(world, suspended)).toEqual(before);
    expect(world.outbox.events).toEqual([]);
  });

  it('activating an already active member is a no-op: returns the current DTO, row untouched, nothing published', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const bob = world.addUser({ email: 'bob@acme.test', name: 'Bob' });
    const before = memberRow(world, bob);
    world.clock.set(ACTIVATED_AT);

    // Act
    const dto = await world.identity.members.activate(world.ctxFor(admin), bob);

    // Assert
    expect(dto).toEqual({
      user: { id: bob, name: 'Bob', avatarUrl: null, kind: 'user', email: 'bob@acme.test' },
      status: 'active',
      isTenantAdmin: false,
      invitedAt: '2026-09-15T09:00:00.000Z',
      joinedAt: '2026-09-15T09:00:00.000Z',
      suspendedAt: null,
    });
    expect(memberRow(world, bob)).toEqual(before);
    expect(world.outbox.events).toEqual([]);
  });

  it('activating an invitee sets status active + joinedAt = now and publishes exactly one tenant_member.updated with the previous state', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const invitee = world.addUser({
      email: 'erin@acme.test',
      name: 'Erin',
      status: 'invited',
      isTenantAdmin: true,
    });
    const before = memberRow(world, invitee);
    world.clock.set(ACTIVATED_AT);

    // Act
    const dto = await world.identity.members.activate(world.ctxFor(admin), invitee);

    // Assert
    expect(dto).toEqual({
      user: { id: invitee, name: 'Erin', avatarUrl: null, kind: 'user', email: 'erin@acme.test' },
      status: 'active',
      isTenantAdmin: true,
      invitedAt: '2026-09-15T09:00:00.000Z',
      joinedAt: ACTIVATED_AT,
      suspendedAt: null,
    });
    expect(memberRow(world, invitee)).toEqual({
      ...before,
      status: 'active',
      joinedAt: new Date(ACTIVATED_AT),
      updatedAt: new Date(ACTIVATED_AT),
    });
    expect(world.outbox.events).toHaveLength(1);
    // occurredAt/eventId altyapının (fake bugün duvar saati — BL-184); iddia komutun verdiği alanlarda
    const { eventId: _eventId, occurredAt: _occurredAt, ...event } = world.outbox.events[0]!;
    expect(event).toEqual({
      tenantId: world.tenantId,
      aggregateType: 'tenant_member',
      aggregateId: invitee,
      eventType: IDENTITY_EVENTS.memberUpdated,
      schemaVersion: 1,
      payload: {
        userId: invitee,
        status: 'active',
        isTenantAdmin: true,
        previous: { status: 'invited', isTenantAdmin: true },
      },
      actorId: admin,
      requestId: 'req-1',
    });
  });

  it('activating an unknown user id is a NotFoundError and publishes nothing', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });

    // Act
    const attempt = world.identity.members.activate(world.ctxFor(admin), uuidv7());

    // Assert
    await expect(attempt).rejects.toBeInstanceOf(NotFoundError);
    await expect(attempt).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(world.outbox.events).toEqual([]);
  });
});

describe('groups', () => {
  it('replace emits one group_members.changed with the diff; bulk flag past the cap', async () => {
    const world = createWorld();
    const alice = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const ids = Array.from({ length: 3 }, (_, i) => world.addUser({ email: `g${i}@acme.test` }));
    const group = await world.identity.groups.create(world.ctxFor(alice), { name: 'dev' });
    world.outbox.clear();
    const first = await world.identity.groups.setMembers(world.ctxFor(alice), group.id, {
      userIds: [ids[0]!, ids[1]!],
    });
    expect(first).toEqual({ added: [ids[0], ids[1]], removed: [] });
    const second = await world.identity.groups.setMembers(world.ctxFor(alice), group.id, {
      userIds: [ids[1]!, ids[2]!],
    });
    expect(second).toEqual({ added: [ids[2]], removed: [ids[0]] });
    expect(world.outbox.events).toHaveLength(2);
    expect(
      await world.identity.groups.setMembers(world.ctxFor(alice), group.id, {
        userIds: [ids[1]!, ids[2]!],
      }),
    ).toEqual({ added: [], removed: [] });
    expect(world.outbox.events).toHaveLength(2); // değişiklik yoksa event yok

    const many = Array.from({ length: 501 }, (_, i) => world.addUser({ email: `m${i}@acme.test` }));
    world.outbox.clear();
    await world.identity.groups.setMembers(world.ctxFor(alice), group.id, { userIds: many });
    expect(world.outbox.events[0]?.payload).toMatchObject({ added: [], removed: [], bulk: true });
  });

  it('rejects non-members and suspended users as group members; delete publishes memberIds', async () => {
    const world = createWorld();
    const alice = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const frank = world.addUser({ email: 'frank@acme.test', status: 'suspended' });
    const group = await world.identity.groups.create(world.ctxFor(alice), { name: 'ops' });
    await expect(
      world.identity.groups.addMember(world.ctxFor(alice), group.id, frank),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(
      world.identity.groups.addMember(
        world.ctxFor(alice),
        group.id,
        '0192b2f0-0000-7000-8000-000000000000',
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    await world.identity.groups.addMember(world.ctxFor(alice), group.id, alice);
    await expect(
      world.identity.groups.create(world.ctxFor(alice), { name: 'OPS' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    world.outbox.clear();
    await world.identity.groups.delete(world.ctxFor(alice), group.id);
    expect(world.outbox.events[0]).toMatchObject({
      eventType: IDENTITY_EVENTS.groupDeleted,
      payload: { groupId: group.id, memberIds: [alice], bulk: false },
    });
  });
});

describe('api tokens', () => {
  it('returns the plaintext once, stores only the hash, and enforces scope/expiry/limit rules', async () => {
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const created = await world.identity.apiTokens.create(world.ctxFor(bob), bob, {
      name: 'ci',
      scopes: ['read'],
    });
    expect(created.token.startsWith('orbt_')).toBe(true);
    expect(created.dto.prefix).toBe(created.token.slice(0, 12));
    const stored = [...world.store.apiTokens.values()][0]!;
    // secret base64url'dür ve `_` içerebilir → `split('_')[2]` gövdenin yalnızca ilk parçasını verir; tek harfe
    // düştüğünde 64 karakterlik hash'te neredeyse kesin bulunur ve test ~%2 olasılıkla kırmızıya döner (flaky).
    const secret = created.token.split('_').slice(2).join('_');
    expect(secret).toHaveLength(43);
    expect(stored.secretHash).not.toContain(secret);
    expect(world.outbox.ofType(IDENTITY_EVENTS.apiTokenCreated)).toHaveLength(1);

    const auth = await world.identity.auth.authenticate(
      world.db,
      { bearer: created.token },
      world.clock.now(),
    );
    expect(auth.state).toMatchObject({ kind: 'api_token', scopes: ['read'] });

    await expect(
      world.identity.apiTokens.create(world.ctxFor(bob), bob, {
        name: 'x',
        scopes: ['read'],
        expiresAt: '2020-01-01T00:00:00Z',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(
      world.identity.apiTokens.create(world.ctxFor(bob), bob, {
        name: 'x',
        scopes: ['read'],
        expiresAt: '2030-01-01T00:00:00Z',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(
      world.identity.apiTokens.create(world.ctxFor(bob), bob, {
        name: 'x',
        scopes: ['read', 'read'],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    const tokenCtx = world.ctxFor(bob, {
      actor: { userId: bob, kind: 'api_token', tokenScopes: ['admin'] },
    });
    await expect(
      world.identity.apiTokens.create(tokenCtx, bob, { name: 'x', scopes: ['read'] }),
    ).rejects.toMatchObject({ details: { reason: 'SESSION_REQUIRED' } });
  });

  it('only the owner (or a tenant admin) can revoke; a revoked token no longer authenticates', async () => {
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const carol = world.addUser({ email: 'carol@acme.test' });
    const alice = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const created = await world.identity.apiTokens.create(world.ctxFor(bob), bob, {
      name: 'ci',
      scopes: ['write'],
    });
    await expect(
      world.identity.apiTokens.revoke(world.ctxFor(carol), created.dto.id),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // iptal mutasyondur: `read` scope'lu token (sahibinin bile) iptal edemez; `write` scope eder
    await expect(
      world.identity.apiTokens.revoke(
        world.ctxFor(bob, { actor: { userId: bob, kind: 'api_token', tokenScopes: ['read'] } }),
        created.dto.id,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', details: { reason: 'TOKEN_SCOPE' } });
    await world.identity.apiTokens.revoke(world.ctxFor(alice), created.dto.id);
    expect(
      (
        await world.identity.auth.authenticate(
          world.db,
          { bearer: created.token },
          world.clock.now(),
        )
      ).state,
    ).toBeNull();
    await expect(
      world.identity.apiTokens.create(world.ctxFor(bob), alice, { name: 'x', scopes: ['read'] }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const secretless = encodeApiToken({ tenantId: world.tenantId, secret: generateSecret() });
    expect(
      (await world.identity.auth.authenticate(world.db, { bearer: secretless }, world.clock.now()))
        .state,
    ).toBeNull();
  });

  it('tenant admins mint tokens for service accounts', async () => {
    const world = createWorld();
    const alice = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const svc = await world.identity.serviceAccounts.create(world.ctxFor(alice), {
      name: 'ci-bot',
    });
    const created = await world.identity.apiTokens.create(world.ctxFor(alice), svc.user.id, {
      name: 'ci',
      scopes: ['write'],
    });
    const auth = await world.identity.auth.authenticate(
      world.db,
      { bearer: created.token },
      world.clock.now(),
    );
    expect(auth.state).toMatchObject({ kind: 'api_token', userKind: 'service' });
    const accounts = await world.identity.serviceAccounts.list(world.ctxFor(alice));
    expect(accounts.items.map((m) => m.user.id)).toEqual([svc.user.id]);
    expect(accounts.nextCursor).toBeNull();
  });

  // BL-48: iptal edilen token listeden düşer (aktif token index'i + sınırsız büyüyen liste)
  it('list returns only active tokens: a revoked token disappears from the listing', async () => {
    // Arrange
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const kept = await world.identity.apiTokens.create(world.ctxFor(bob), bob, {
      name: 'kept',
      scopes: ['read'],
    });
    const revoked = await world.identity.apiTokens.create(world.ctxFor(bob), bob, {
      name: 'revoked',
      scopes: ['read'],
    });

    // Act
    await world.identity.apiTokens.revoke(world.ctxFor(bob), revoked.dto.id);
    const listed = await world.identity.apiTokens.list(world.ctxFor(bob), bob);

    // Assert
    expect(listed.map((token) => token.id)).toEqual([kept.dto.id]);
  });
});

// BL-46 karakterizasyonu: createApiToken'daki inline kurallar (expiry penceresi, ≤ 50 aktif, aktif üye) domain'e
// taşınmadan ÖNCEKİ davranış; refactor sonrası değişmeden yeşil kalmalı. Geçmiş tarih ve 2030 reddi yukarıda.
describe('api token creation rules (BL-46 behaviour lock)', () => {
  const iso = (world: ReturnType<typeof createWorld>, offsetMs: number) =>
    new Date(world.clock.now().getTime() + offsetMs).toISOString();

  /** Kullanıcıya doğrudan store'dan token yazar (sınır senaryoları için 50 çağrı yerine). */
  function seedTokens(
    world: ReturnType<typeof createWorld>,
    userId: string,
    count: number,
    overrides: Partial<{ expiresAt: Date | null; revokedAt: Date | null }> = {},
  ): void {
    const now = world.clock.now();
    for (let i = 0; i < count; i++) {
      const id = uuidv7();
      world.store.apiTokens.set(id, {
        id,
        tenantId: world.tenantId,
        userId,
        name: `seed-${i}`,
        secretHash: hashSecret(generateSecret()),
        tokenPrefix: 'orbt_seed',
        scopes: ['read'],
        createdBy: userId,
        createdAt: now,
        lastUsedAt: null,
        expiresAt: overrides.expiresAt ?? null,
        revokedAt: overrides.revokedAt ?? null,
      });
    }
  }

  /** Reddi yakalar ve `ValidationError` olduğunu doğrular; çağıran issue path'lerini assert eder. */
  async function rejection(promise: Promise<unknown>): Promise<ValidationError> {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ValidationError);
    return error as ValidationError;
  }

  it('accepts an expiry exactly 2 years ahead and stores/publishes it verbatim', async () => {
    // Arrange
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const expiresAt = iso(world, API_TOKEN_MAX_TTL_MS);
    // Act
    const created = await world.identity.apiTokens.create(world.ctxFor(bob), bob, {
      name: 'ci',
      scopes: ['read'],
      expiresAt,
    });
    // Assert
    expect(created.dto.expiresAt).toBe(expiresAt);
    expect(world.store.apiTokens.get(created.dto.id)?.expiresAt).toEqual(new Date(expiresAt));
    expect(world.outbox.ofType(IDENTITY_EVENTS.apiTokenCreated)[0]?.payload).toMatchObject({
      tokenId: created.dto.id,
      expiresAt,
    });
  });

  it.each([
    ['2 years + 1 ms ahead', API_TOKEN_MAX_TTL_MS + 1],
    ['exactly now', 0],
  ])(
    'rejects an expiry %s with a ValidationError on expiresAt and writes nothing',
    async (_, offsetMs) => {
      // Arrange
      const world = createWorld();
      const bob = world.addUser({ email: 'bob@acme.test' });
      // Act
      const error = await rejection(
        world.identity.apiTokens.create(world.ctxFor(bob), bob, {
          name: 'ci',
          scopes: ['read'],
          expiresAt: iso(world, offsetMs),
        }),
      );
      // Assert
      expect(error.issues.map((i) => i.path)).toEqual(['expiresAt']);
      expect(world.store.apiTokens.size).toBe(0);
      expect(world.outbox.events).toEqual([]);
    },
  );

  it('with 49 active tokens the 50th is accepted', async () => {
    // Arrange
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    seedTokens(world, bob, API_TOKEN_LIMIT_PER_USER - 1);
    // Act
    const created = await world.identity.apiTokens.create(world.ctxFor(bob), bob, {
      name: 'fiftieth',
      scopes: ['read'],
    });
    // Assert
    expect(world.store.apiTokens.get(created.dto.id)?.name).toBe('fiftieth');
    expect(world.store.apiTokens.size).toBe(API_TOKEN_LIMIT_PER_USER);
  });

  it('with 50 active tokens the 51st is rejected with a ValidationError on name and writes nothing', async () => {
    // Arrange
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    seedTokens(world, bob, API_TOKEN_LIMIT_PER_USER);
    // Act
    const error = await rejection(
      world.identity.apiTokens.create(world.ctxFor(bob), bob, { name: 'x', scopes: ['read'] }),
    );
    // Assert
    expect(error.issues.map((i) => i.path)).toEqual(['name']);
    expect(world.store.apiTokens.size).toBe(API_TOKEN_LIMIT_PER_USER);
    expect(world.outbox.events).toEqual([]);
  });

  it('revoked and expired tokens (expiresAt = now included) do not count: 49 active + 5 revoked + 5 expired → accepted', async () => {
    // Arrange
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const now = world.clock.now();
    seedTokens(world, bob, API_TOKEN_LIMIT_PER_USER - 1);
    seedTokens(world, bob, 5, { revokedAt: now });
    seedTokens(world, bob, 4, { expiresAt: new Date(now.getTime() - 1) });
    seedTokens(world, bob, 1, { expiresAt: now });
    // Act
    const created = await world.identity.apiTokens.create(world.ctxFor(bob), bob, {
      name: 'fiftieth',
      scopes: ['read'],
    });
    // Assert
    expect(world.store.apiTokens.get(created.dto.id)?.revokedAt).toBeNull();
  });

  it("another user's 50 active tokens do not count toward the caller's limit", async () => {
    // Arrange
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    const carol = world.addUser({ email: 'carol@acme.test' });
    seedTokens(world, carol, API_TOKEN_LIMIT_PER_USER);
    // Act
    const created = await world.identity.apiTokens.create(world.ctxFor(bob), bob, {
      name: 'mine',
      scopes: ['read'],
    });
    // Assert
    expect(world.store.apiTokens.get(created.dto.id)?.userId).toBe(bob);
  });

  it.each(['invited', 'suspended'] as const)(
    'a %s member cannot get a token: ValidationError on userId, nothing written',
    async (status) => {
      // Arrange
      const world = createWorld();
      const bob = world.addUser({ email: 'bob@acme.test', status });
      // Act
      const error = await rejection(
        world.identity.apiTokens.create(world.ctxFor(bob), bob, { name: 'x', scopes: ['read'] }),
      );
      // Assert
      expect(error.issues.map((i) => i.path)).toEqual(['userId']);
      expect(world.store.apiTokens.size).toBe(0);
      expect(world.outbox.events).toEqual([]);
    },
  );

  it('rule order: the active-member check precedes expiry, and expiry precedes the capacity check', async () => {
    // Arrange — her iki durumda da iki kural birden ihlal; hangisinin raporlandığı sırayı kilitler
    const world = createWorld();
    const suspended = world.addUser({ email: 'frank@acme.test', status: 'suspended' });
    const full = world.addUser({ email: 'bob@acme.test' });
    seedTokens(world, full, API_TOKEN_LIMIT_PER_USER);
    const badExpiry = { name: 'x', scopes: ['read' as const], expiresAt: iso(world, 0) };
    // Act
    const suspendedError = await rejection(
      world.identity.apiTokens.create(world.ctxFor(suspended), suspended, badExpiry),
    );
    const fullError = await rejection(
      world.identity.apiTokens.create(world.ctxFor(full), full, badExpiry),
    );
    // Assert
    expect(suspendedError.issues.map((i) => i.path)).toEqual(['userId']);
    expect(fullError.issues.map((i) => i.path)).toEqual(['expiresAt']);
  });
});

describe('tenants', () => {
  it('createTenant provisions inside the same tenant tx and invites the admin', async () => {
    const calls: string[] = [];
    const world = createWorld({
      provisioning: { provision: async (_tx, p) => void calls.push(p.tenantId) },
    });
    const result = await world.identity.tenants.create(world.db, {
      slug: 'Globex',
      name: 'Globex',
      admin: { email: 'Admin@Globex.test' },
    });
    expect(result.tenant.slug).toBe('globex');
    expect(calls).toEqual([result.tenant.id]);
    expect(world.store.members.get(`${result.tenant.id}:${result.adminUserId}`)).toMatchObject({
      status: 'invited',
      isTenantAdmin: true,
    });
    expect(world.outbox.events.map((e) => e.eventType)).toEqual([
      IDENTITY_EVENTS.tenantCreated,
      IDENTITY_EVENTS.userCreated,
      IDENTITY_EVENTS.memberInvited,
    ]);
    await expect(
      world.identity.tenants.create(world.db, {
        slug: 'globex',
        name: 'Dup',
        admin: { email: 'x@globex.test' },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      world.identity.tenants.create(world.db, {
        slug: 'admin',
        name: 'Reserved',
        admin: { email: 'x@globex.test' },
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('me reports membership status even when suspended and includes group ids', async () => {
    const world = createWorld();
    const alice = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const frank = world.addUser({ email: 'frank@acme.test' });
    const group = await world.identity.groups.create(world.ctxFor(alice), { name: 'g' });
    await world.identity.groups.addMember(world.ctxFor(alice), group.id, frank);
    await world.identity.members.update(world.ctxFor(alice), frank, { status: 'suspended' });
    const ctx = world.ctxFor(frank);
    const me = await world.identity.users.me({
      ...ctx,
      auth: {
        kind: 'session',
        tenantId: world.tenantId,
        tenantSlug: 'acme',
        tenantDeletedAt: null,
        sessionId: 's',
        userId: frank,
        userKind: 'user',
        membership: ctx.membership,
      },
    });
    expect(me.membership.status).toBe('suspended');
    expect(me.groupIds).toEqual([group.id]);
    expect(me.user.email).toBe('frank@acme.test');
  });
});
