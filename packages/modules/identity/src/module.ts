// identity modül gövdesi — İÇ (BL-45): yalnızca `src/index.ts` (üretim adaptörleri) ve `src/testing/` (fake'ler)
// çağırır. `deps` torbası burada kurulur ve use-case'lere bağlanır; modül nesnesi onu DIŞA AÇMAZ.

import type { Clock, CursorCodec, Logger, OutboxPort } from '@orbit/core';
import type { DbConnection, TenantTx } from '@orbit/db';

import {
  createApiToken,
  createServiceAccountToken,
  listApiTokens,
  listServiceAccountTokens,
  revokeApiToken,
  revokeServiceAccountToken,
} from './application/api-tokens.js';
import { authenticate, resolveContext } from './application/auth/authenticate.js';
import { completeLogin, loginErrorUrl } from './application/auth/complete-login.js';
import { devLogin } from './application/auth/dev-login.js';
import {
  listMySessions,
  logout,
  revokeOtherSessions,
  revokeSession,
} from './application/auth/sessions.js';
import { startLogin } from './application/auth/start-login.js';
import {
  addGroupMember,
  createGroup,
  deleteGroup,
  getGroup,
  listGroupMembers,
  listGroups,
  removeGroupMember,
  setGroupMembers,
  updateGroup,
} from './application/groups.js';
import {
  activateMember,
  getMember,
  inviteMember,
  listMembers,
  removeMember,
  updateMember,
} from './application/members.js';
import type {
  FlowCookieCodec,
  IdentityDeps,
  IdentityRepository,
  OidcPort,
  OidcSettings,
  TenantProvisioningPort,
} from './application/ports.js';
import { createReadPort, type IdentityReadPort } from './application/read-port.js';
import {
  createServiceAccount,
  listServiceAccounts,
  removeServiceAccount,
} from './application/service-accounts.js';
import {
  createTenant,
  findTenantBySlug,
  getTenant,
  provisionTenant,
  updateTenant,
} from './application/tenants.js';
import { getDisplayMany, me, resolveUsers, updateProfile } from './application/users.js';
import { assertCsrfKey, csrfTokenFor, csrfTokenMatches } from './domain/csrf.js';
import { DEFAULT_SESSION_POLICY, type SessionPolicy } from './domain/session.js';
import { purgeExpiredSessions, type PurgeSessionsOptions } from './jobs/purge-sessions.js';

export interface CreateIdentityOptions {
  clock: Clock;
  log: Logger;
  oidc: OidcPort;
  flowCookie: FlowCookieCodec;
  /** Liste cursor'ları (ADR-0007): `createCursorCodec(HKDF(AUTH_SECRET, 'orbit-cursor-v1'))`; testte sabit anahtar. */
  cursors: CursorCodec;
  /** CSRF token anahtarı (ADR-0005 E1): `HKDF(AUTH_SECRET, 'orbit-csrf-v1')`, ≥ 32 bayt; testte sabit anahtar. */
  csrfKey: Uint8Array;
  oidcSettings: OidcSettings;
  webUrl: string;
  /** authz.provisionTenantDefaults (M7-P3); verilmezse no-op + warn. */
  provisioning?: TenantProvisioningPort;
  sessionPolicy?: Partial<SessionPolicy>;
  devLoginEnabled?: boolean;
}

/** Kalıcılık + yayın adaptörleri: üretimde Drizzle + `createOutboxPublisher` (index.ts), testte in-memory. */
export interface IdentityAdapters {
  repo: IdentityRepository;
  outbox: OutboxPort<TenantTx>;
}

export function buildIdentityDeps(
  options: CreateIdentityOptions,
  adapters: IdentityAdapters,
): IdentityDeps {
  assertCsrfKey(options.csrfKey);
  return {
    clock: options.clock,
    log: options.log,
    repo: adapters.repo,
    outbox: adapters.outbox,
    cursors: options.cursors,
    csrfKey: new Uint8Array(options.csrfKey),
    oidc: options.oidc,
    flowCookie: options.flowCookie,
    provisioning: options.provisioning ?? noopProvisioning(options.log),
    sessionPolicy: { ...DEFAULT_SESSION_POLICY, ...options.sessionPolicy },
    oidcSettings: options.oidcSettings,
    webUrl: options.webUrl,
    devLoginEnabled: options.devLoginEnabled ?? false,
  };
}

function bind<A extends unknown[], R>(
  deps: IdentityDeps,
  fn: (deps: IdentityDeps, ...args: A) => R,
): (...args: A) => R {
  return (...args: A) => fn(deps, ...args);
}

/** Use-case yüzeyi: her fonksiyon `deps`'e bağlı; torbanın kendisi dönüşte yok. */
export function buildIdentityModule(deps: IdentityDeps) {
  return {
    auth: {
      startLogin: bind(deps, startLogin),
      completeLogin: bind(deps, completeLogin),
      loginErrorUrl: bind(deps, loginErrorUrl),
      devLogin: bind(deps, devLogin),
      authenticate: bind(deps, authenticate),
      resolveContext,
      logout: bind(deps, logout),
      revokeSession: bind(deps, revokeSession),
      revokeOtherSessions: bind(deps, revokeOtherSessions),
      listMySessions: bind(deps, listMySessions),
      /** Oturuma bağlı CSRF token'ı (E1) — `/me` ve dev-login yanıtında teslim edilir. */
      csrfTokenFor: (sessionId: string) => csrfTokenFor(deps.csrfKey, sessionId),
      /** Çerezli mutasyonda `X-CSRF-Token` doğrulaması (apps/api authenticate plugin'i). */
      verifyCsrf: (sessionId: string, presented: string | undefined) =>
        csrfTokenMatches(deps.csrfKey, sessionId, presented),
    },
    tenants: {
      create: bind(deps, createTenant),
      provision: bind(deps, provisionTenant),
      findBySlug: bind(deps, findTenantBySlug),
      update: bind(deps, updateTenant),
      get: bind(deps, getTenant),
    },
    members: {
      invite: bind(deps, inviteMember),
      activate: bind(deps, activateMember),
      update: bind(deps, updateMember),
      remove: bind(deps, removeMember),
      list: bind(deps, listMembers),
      get: bind(deps, getMember),
    },
    groups: {
      create: bind(deps, createGroup),
      update: bind(deps, updateGroup),
      delete: bind(deps, deleteGroup),
      list: bind(deps, listGroups),
      get: bind(deps, getGroup),
      listMembers: bind(deps, listGroupMembers),
      setMembers: bind(deps, setGroupMembers),
      addMember: bind(deps, addGroupMember),
      removeMember: bind(deps, removeGroupMember),
    },
    apiTokens: {
      create: bind(deps, createApiToken),
      revoke: bind(deps, revokeApiToken),
      list: bind(deps, listApiTokens),
    },
    serviceAccounts: {
      create: bind(deps, createServiceAccount),
      list: bind(deps, listServiceAccounts),
      remove: bind(deps, removeServiceAccount),
      /** `/service-accounts/:userId/api-tokens*`: hedef servis hesabı değilse 404 (K-07). */
      tokens: {
        list: bind(deps, listServiceAccountTokens),
        create: bind(deps, createServiceAccountToken),
        revoke: bind(deps, revokeServiceAccountToken),
      },
    },
    users: {
      updateProfile: bind(deps, updateProfile),
      me: bind(deps, me),
      getDisplayMany: bind(deps, getDisplayMany),
      resolve: bind(deps, resolveUsers),
    },
    readPort: createReadPort(deps.repo) satisfies IdentityReadPort,
  };
}

export type IdentityModule = ReturnType<typeof buildIdentityModule>;

/** Zamanlanmış işler (worker): modül örneği gerektirmez — üretim `createIdentityJobs`, test `createTestIdentity().jobs`. */
export function buildIdentityJobs(deps: Pick<IdentityDeps, 'repo' | 'clock' | 'log'>) {
  return {
    purgeExpiredSessions: (db: DbConnection, opts?: PurgeSessionsOptions) =>
      purgeExpiredSessions(deps, db, opts),
  };
}

export type IdentityJobs = ReturnType<typeof buildIdentityJobs>;

function noopProvisioning(log: Logger): TenantProvisioningPort {
  return {
    async provision(_tx, params) {
      log.warn(
        { tenantId: params.tenantId },
        'tenant provisioning port bağlı değil (authz M7-P3): varsayılan roller/scheme sonra `tenant:provision` ile',
      );
    },
  };
}
