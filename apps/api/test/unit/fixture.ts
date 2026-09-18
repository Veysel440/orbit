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
  createTestCursorCodec,
  issueTestSession,
  TEST_CSRF_KEY,
  type InMemoryIdentityStore,
} from '@orbit/identity/testing';
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/app.js';
import type { RateLimiter } from '../../src/rate-limit/limiter.js';
import { createMemoryRateLimiter } from '../../src/rate-limit/memory-rate-limiter.js';
import { DEFAULT_RATE_LIMIT_POLICY, type RateLimitPolicy } from '../../src/rate-limit/policy.js';

export interface FixtureRateLimit {
  /** Verilmeyen gruplar varsayılan politikadan. */
  policy?: Partial<RateLimitPolicy>;
  /** Varsayılan: in-memory limiter (FixedClock ile deterministik). */
  limiter?: RateLimiter;
  fallback?: RateLimiter;
  enabled?: boolean;
  keyPrefix?: string;
}

/** `captureLogs` ile toplanan pino satırı (yalnızca `warn` ve üstü). */
export interface CapturedLog {
  level: number;
  msg: string;
}

export interface Fixture {
  app: FastifyInstance;
  identity: IdentityModule;
  store: InMemoryIdentityStore;
  authzStore: InMemoryAuthzStore;
  db: ReturnType<typeof createInMemoryDb>;
  clock: FixedClock;
  tenantId: string;
  /** `captureLogs: true` verilmediyse boş kalır. */
  logs: CapturedLog[];
  addUser(input: {
    email: string;
    status?: 'invited' | 'active' | 'suspended';
    isTenantAdmin?: boolean;
  }): string;
  cookieFor(userId: string): Promise<string>;
  /**
   * Oturum + CSRF (ADR-0005 E1): `cookies` doğrudan `inject`'e, `csrf` mutasyon `headers`'ına yayılır
   * (`X-CSRF-Token` = HMAC(sessionId) — sabit test anahtarıyla).
   */
  sessionFor(userId: string): Promise<{
    sessionId: string;
    cookie: string;
    cookies: { orbit_sid: string };
    csrfToken: string;
    csrf: { 'x-csrf-token': string };
  }>;
  /** `cookieFor` ile alınmış çerezin oturumuna ait `X-CSRF-Token` başlığı (in-memory oturum tablosundan). */
  csrfFor(cookie: string): { 'x-csrf-token': string };
  /** authz tenant varsayılanları (üretimde identity createTenant tx'inde). */
  provision(): Promise<ProvisionResult>;
}

export interface FixtureOptions {
  devLogin?: boolean;
  secure?: boolean;
  hideAsNotFound?: boolean;
  /** Verilmezse rate-limit plugin'i kaydedilmez (mevcut testler etkilenmez). */
  rateLimit?: FixtureRateLimit;
  trustProxy?: boolean | string[];
  /** `warn`+ log satırlarını `fixture.logs`'a toplar (varsayılan: logger kapalı). */
  captureLogs?: boolean;
  /** ADR-0005 E2 allowlist; verilmezse CORS plugin'i kaydedilmez. */
  cors?: { origins: readonly string[] };
}

export async function createFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const store = createInMemoryStore();
  const clock = new FixedClock('2026-09-15T09:00:00.000Z');
  const db = createInMemoryDb();
  const identity = createIdentity({
    clock,
    log: silentLogger,
    oidc: createFakeOidcPort(),
    flowCookie: createPlainFlowCookieCodec(() => clock.now()),
    cursors: createTestCursorCodec(),
    csrfKey: TEST_CSRF_KEY,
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
  const rateLimit = options.rateLimit
    ? {
        policy: { ...DEFAULT_RATE_LIMIT_POLICY, ...options.rateLimit.policy },
        limiter: options.rateLimit.limiter ?? createMemoryRateLimiter(),
        ...(options.rateLimit.fallback ? { fallback: options.rateLimit.fallback } : {}),
        ...(options.rateLimit.enabled !== undefined ? { enabled: options.rateLimit.enabled } : {}),
        ...(options.rateLimit.keyPrefix ? { keyPrefix: options.rateLimit.keyPrefix } : {}),
      }
    : undefined;
  const logs: CapturedLog[] = [];
  /** `cookieFor` çerezi → oturum id (CSRF token modül yüzeyinden: `identity.auth.csrfTokenFor`). */
  const sessionIdByCookie = new Map<string, string>();
  const app = await buildApp({
    logger: options.captureLogs
      ? {
          level: 'warn',
          stream: {
            write: (line: string) => {
              const parsed = JSON.parse(line) as { level: number; msg?: string };
              logs.push({ level: parsed.level, msg: parsed.msg ?? '' });
            },
          },
        }
      : false,
    clock,
    deps: {
      db,
      identity,
      authz,
      cookies: { secure: options.secure ?? false },
      ...(options.trustProxy !== undefined ? { trustProxy: options.trustProxy } : {}),
      ...(rateLimit ? { rateLimit } : {}),
      ...(options.cors ? { cors: options.cors } : {}),
    },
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
    logs,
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
    cookieFor: async (userId) => {
      const { sessionId, cookieValue } = await issueTestSession(identity.deps, db, {
        tenantId,
        userId,
      });
      sessionIdByCookie.set(cookieValue, sessionId);
      return cookieValue;
    },
    sessionFor: async (userId) => {
      const { sessionId, cookieValue } = await issueTestSession(identity.deps, db, {
        tenantId,
        userId,
      });
      sessionIdByCookie.set(cookieValue, sessionId);
      const csrfToken = identity.auth.csrfTokenFor(sessionId);
      return {
        sessionId,
        cookie: cookieValue,
        cookies: { orbit_sid: cookieValue },
        csrfToken,
        csrf: { 'x-csrf-token': csrfToken },
      };
    },
    csrfFor: (cookie) => {
      const sessionId = sessionIdByCookie.get(cookie);
      if (!sessionId) throw new Error('csrfFor: çerez cookieFor/sessionFor ile alınmalı');
      return { 'x-csrf-token': identity.auth.csrfTokenFor(sessionId) };
    },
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
