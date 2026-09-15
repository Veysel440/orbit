import {
  createAuthz,
  createMemoryCacheStore,
  createStubProjectsPort,
  provisionTenantDefaults,
  type ProvisionResult,
} from '@orbit/authz';
import {
  createInMemoryAuthzRepository,
  createInMemoryAuthzStore,
  fakeTx,
  type InMemoryAuthzStore,
} from '@orbit/authz/testing';
import { FixedClock, silentLogger, uuidv7 } from '@orbit/core';
import { DEFAULT_SESSION_POLICY, createIdentity, type IdentityModule } from '@orbit/identity';
import {
  createFakeOidcPort,
  createInMemoryDb,
  createInMemoryIdentityRepository,
  createInMemoryOutbox,
  createInMemoryStore,
  createPlainFlowCookieCodec,
  issueTestSession,
  type InMemoryIdentityStore,
} from '@orbit/identity/testing';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/app.js';

export interface Fixture {
  app: FastifyInstance;
  identity: IdentityModule;
  store: InMemoryIdentityStore;
  authzStore: InMemoryAuthzStore;
  db: ReturnType<typeof createInMemoryDb>;
  clock: FixedClock;
  tenantId: string;
  addUser(input: {
    email: string;
    status?: 'invited' | 'active' | 'suspended';
    isTenantAdmin?: boolean;
  }): string;
  cookieFor(userId: string): Promise<string>;
  /** authz tenant varsayılanları (üretimde identity createTenant tx'inde). */
  provision(): Promise<ProvisionResult>;
}

export async function createFixture(
  options: { devLogin?: boolean; secure?: boolean; hideAsNotFound?: boolean } = {},
): Promise<Fixture> {
  const store = createInMemoryStore();
  const clock = new FixedClock('2026-09-15T09:00:00.000Z');
  const db = createInMemoryDb();
  const identity = createIdentity({
    clock,
    log: silentLogger,
    oidc: createFakeOidcPort(),
    flowCookie: createPlainFlowCookieCodec(() => clock.now()),
    oidcSettings: {
      redirectUri: 'http://localhost:4000/auth/oidc/callback',
      scopes: 'openid email profile',
      trustEmail: false,
    },
    webUrl: 'http://localhost:3000',
    devLoginEnabled: options.devLogin ?? false,
    repo: createInMemoryIdentityRepository(store),
    outbox: createInMemoryOutbox().port,
    sessionPolicy: DEFAULT_SESSION_POLICY,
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
  // authz: in-memory repo + memory cache (identity'nin fake tx'i `{ __tenantId }` ile uyumlu)
  const authzStore = createInMemoryAuthzStore();
  const authz = createAuthz({
    clock,
    log: silentLogger,
    cache: createMemoryCacheStore(clock),
    identity: identity.readPort,
    projects: createStubProjectsPort(),
    repo: createInMemoryAuthzRepository(authzStore),
    outbox: createInMemoryOutbox().port,
    options: { hideAsNotFound: options.hideAsNotFound ?? true },
  });
  const app = await buildApp({
    logger: false,
    clock,
    deps: { db, identity, authz, cookies: { secure: options.secure ?? false } },
  });
  await app.ready();
  return {
    app,
    identity,
    store,
    authzStore,
    db,
    clock,
    tenantId,
    addUser({ email, status = 'active', isTenantAdmin = false }) {
      const id = uuidv7();
      store.users.set(id, {
        id,
        kind: 'user',
        email,
        name: email.split('@')[0]!,
        avatarUrl: null,
        locale: null,
        timezone: null,
        createdAt: now,
        updatedAt: now,
      });
      store.members.set(`${tenantId}:${id}`, {
        tenantId,
        userId: id,
        status,
        isTenantAdmin,
        invitedBy: null,
        invitedAt: now,
        joinedAt: status === 'active' ? now : null,
        suspendedAt: status === 'suspended' ? now : null,
        createdAt: now,
        updatedAt: now,
      });
      return id;
    },
    cookieFor: async (userId) =>
      (await issueTestSession(identity.deps, db, { tenantId, userId })).cookieValue,
    provision: () =>
      provisionTenantDefaults(
        fakeTx(tenantId),
        { tenantId },
        {
          clock,
          repo: createInMemoryAuthzRepository(authzStore),
          outbox: createInMemoryOutbox().port,
        },
      ),
  };
}
