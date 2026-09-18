import { FixedClock, silentLogger, uuidv7 } from '@orbit/core';
import type { MembershipStatus, UserKind } from '@orbit/contracts';

import type { IdentityDeps } from '../../src/application/ports.js';
import type { CommandCtx } from '../../src/application/context.js';
import { DEFAULT_SESSION_POLICY } from '../../src/domain/session.js';
import { createIdentity, type IdentityModule } from '../../src/index.js';
import {
  createFakeOidcPort,
  createInMemoryDb,
  createInMemoryIdentityRepository,
  createInMemoryOutbox,
  createInMemoryStore,
  createPlainFlowCookieCodec,
  createTestCursorCodec,
  fakeTx,
  TEST_CSRF_KEY,
  type FakeOidcPort,
  type InMemoryIdentityStore,
  type InMemoryOutbox,
} from '../../src/testing/index.js';

export interface World {
  identity: IdentityModule;
  deps: IdentityDeps;
  store: InMemoryIdentityStore;
  outbox: InMemoryOutbox;
  oidc: FakeOidcPort;
  clock: FixedClock;
  db: ReturnType<typeof createInMemoryDb>;
  tenantId: string;
  tenantSlug: string;
  /** Kullanıcı ekler (global) + üyelik. */
  addUser(input: {
    email?: string | null;
    name?: string;
    kind?: UserKind;
    status?: MembershipStatus;
    isTenantAdmin?: boolean;
  }): string;
  ctxFor(userId: string, overrides?: Partial<CommandCtx>): CommandCtx;
}

export function createWorld(options: { trustEmail?: boolean; devLogin?: boolean } = {}): World {
  const store = createInMemoryStore();
  const outbox = createInMemoryOutbox();
  const oidc = createFakeOidcPort();
  const clock = new FixedClock('2026-09-15T09:00:00.000Z');
  const db = createInMemoryDb();
  const identity = createIdentity({
    clock,
    log: silentLogger,
    oidc,
    flowCookie: createPlainFlowCookieCodec(() => clock.now()),
    cursors: createTestCursorCodec(),
    csrfKey: TEST_CSRF_KEY,
    oidcSettings: {
      redirectUri: 'http://localhost:4000/auth/oidc/callback',
      scopes: 'openid email profile',
      trustEmail: options.trustEmail ?? false,
    },
    webUrl: 'http://localhost:3000',
    devLoginEnabled: options.devLogin ?? true,
    repo: createInMemoryIdentityRepository(store),
    outbox: outbox.port,
    sessionPolicy: { ...DEFAULT_SESSION_POLICY },
  });

  const tenantId = uuidv7();
  const now = clock.now();
  store.tenants.set(tenantId, {
    id: tenantId,
    slug: 'acme',
    name: 'Acme',
    plan: 'free',
    settings: {},
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  });

  const world: World = {
    identity,
    deps: identity.deps,
    store,
    outbox,
    oidc,
    clock,
    db,
    tenantId,
    tenantSlug: 'acme',
    addUser(input) {
      const id = uuidv7();
      const kind = input.kind ?? 'user';
      const email = kind === 'service' ? null : (input.email ?? `${id.slice(0, 8)}@acme.test`);
      store.users.set(id, {
        id,
        kind,
        email,
        name: input.name ?? `User ${id.slice(0, 4)}`,
        avatarUrl: null,
        locale: null,
        timezone: null,
        createdAt: now,
        updatedAt: now,
      });
      const status = input.status ?? 'active';
      store.members.set(`${tenantId}:${id}`, {
        tenantId,
        userId: id,
        status,
        isTenantAdmin: input.isTenantAdmin ?? false,
        invitedBy: null,
        invitedAt: now,
        joinedAt: status === 'active' ? now : null,
        suspendedAt: status === 'suspended' ? now : null,
        createdAt: now,
        updatedAt: now,
      });
      return id;
    },
    ctxFor(userId, overrides) {
      const member = store.members.get(`${tenantId}:${userId}`);
      const user = store.users.get(userId);
      return {
        tx: fakeTx(tenantId),
        tenantId,
        actor: { userId, kind: user?.kind === 'service' ? 'service' : 'user' },
        membership: {
          status: member?.status ?? 'active',
          isTenantAdmin: member?.isTenantAdmin ?? false,
        },
        requestId: 'req-1',
        ...overrides,
      };
    },
  };
  return world;
}
