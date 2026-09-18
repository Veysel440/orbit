// @orbit/identity — PUBLIC API (ADR-0001: diğer modüller yalnızca buradan import eder)

import type { Clock, CursorCodec, Logger } from '@orbit/core';
import type { DbConnection } from '@orbit/db';

import { createApiToken, listApiTokens, revokeApiToken } from './application/api-tokens.js';
import { authenticate, resolveContext } from './application/auth/authenticate.js';
import { completeLogin } from './application/auth/complete-login.js';
import { devLogin } from './application/auth/dev-login.js';
import {
  listMySessions,
  logout,
  revokeAllSessionsOf,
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
  OutboxPort,
  TenantProvisioningPort,
} from './application/ports.js';
import { createReadPort, type IdentityReadPort } from './application/read-port.js';
import {
  createServiceAccount,
  listServiceAccounts,
  removeServiceAccount,
} from './application/service-accounts.js';
import { createTenant, getTenant, provisionTenant, updateTenant } from './application/tenants.js';
import { getDisplayMany, me, resolveUsers, updateProfile } from './application/users.js';
import { assertCsrfKey, csrfTokenFor, csrfTokenMatches } from './domain/csrf.js';
import { DEFAULT_SESSION_POLICY, type SessionPolicy } from './domain/session.js';
import { createDrizzleIdentityRepository } from './infrastructure/drizzle-repository.js';
import { createOutboxAdapter } from './infrastructure/outbox-adapter.js';
import { purgeExpiredSessions, type PurgeSessionsOptions } from './jobs/purge-sessions.js';

function bind<A extends unknown[], R>(
  deps: IdentityDeps,
  fn: (deps: IdentityDeps, ...args: A) => R,
): (...args: A) => R {
  return (...args: A) => fn(deps, ...args);
}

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
  /** Test için: in-memory repository / outbox. Varsayılan Drizzle + publishToOutbox. */
  repo?: IdentityRepository;
  outbox?: OutboxPort;
}

export function createIdentity(options: CreateIdentityOptions) {
  assertCsrfKey(options.csrfKey);
  const deps: IdentityDeps = {
    clock: options.clock,
    log: options.log,
    repo: options.repo ?? createDrizzleIdentityRepository(),
    outbox: options.outbox ?? createOutboxAdapter(options.clock),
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

  return {
    deps,
    auth: {
      startLogin: bind(deps, startLogin),
      completeLogin: bind(deps, completeLogin),
      devLogin: bind(deps, devLogin),
      authenticate: bind(deps, authenticate),
      resolveContext,
      logout: bind(deps, logout),
      revokeSession: bind(deps, revokeSession),
      revokeOtherSessions: bind(deps, revokeOtherSessions),
      revokeAllSessionsOf: bind(deps, revokeAllSessionsOf),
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
      update: bind(deps, updateTenant),
      get: bind(deps, getTenant),
    },
    members: {
      invite: bind(deps, inviteMember),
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
    },
    users: {
      updateProfile: bind(deps, updateProfile),
      me: bind(deps, me),
      getDisplayMany: bind(deps, getDisplayMany),
      resolve: bind(deps, resolveUsers),
    },
    readPort: createReadPort(deps.repo) satisfies IdentityReadPort,
    jobs: {
      purgeExpiredSessions: (db: DbConnection, opts?: PurgeSessionsOptions) =>
        purgeExpiredSessions(deps, db, opts),
    },
  };
}

export type IdentityModule = ReturnType<typeof createIdentity>;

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

// ---- tipler / port'lar ----
export type {
  ApiTokenRecord,
  AuthLookup,
  FlowCookieCodec,
  FlowState,
  GroupListRow,
  GroupMembersListParams,
  GroupsListParams,
  IdentityDeps,
  IdentityRepository,
  MemberWithUser,
  MembersListParams,
  OidcPort,
  OidcSettings,
  OutboxPort,
  SessionRecord,
  TenantProvisioningPort,
} from './application/ports.js';
export { OidcExchangeError } from './application/ports.js';
export type { IdentityReadPort } from './application/read-port.js';
export type {
  AuthState,
  AuthenticateResult,
  Credential,
  LoginRejection,
  LoginSuccess,
} from './application/auth/types.js';
export { actorOf } from './application/auth/authenticate.js';
export {
  commandCtx,
  assertTenantAdmin,
  isTenantAdmin,
  type CommandCtx,
  type Ctx,
} from './application/context.js';
export type { LoginClaims } from './domain/oidc-claims.js';
export { DEFAULT_SESSION_POLICY, type SessionPolicy } from './domain/session.js';
export {
  FLOW_COOKIE_NAME,
  SECURE_SESSION_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  parseBearer,
} from './domain/credentials.js';
// CSRF başlık adı tel sözleşmesi contracts'ta (web istemcisi identity'yi çekmez); burada yalnızca kolaylık yeniden dışa açımı
export { CSRF_HEADER_NAME } from '@orbit/contracts';
export { sanitizeReturnTo } from './domain/return-to.js';

// ---- infrastructure adaptörleri ----
export { createDrizzleIdentityRepository } from './infrastructure/drizzle-repository.js';
export { createJweFlowCookieCodec } from './infrastructure/flow-cookie.js';
export {
  createOpenIdClientAdapter,
  type OpenIdClientAdapterOptions,
} from './infrastructure/openid-client-adapter.js';
export { createOutboxAdapter } from './infrastructure/outbox-adapter.js';

// ---- jobs (worker: modül örneği gerektirmeden) ----
export { purgeExpiredSessions, type PurgeSessionsOptions } from './jobs/purge-sessions.js';

// ---- http ----
export { requireAuth, requireCtx, type RouteAuth } from './http/auth-state.js';
export {
  clearFlowCookieOptions,
  clearSessionCookieOptions,
  flowCookieName,
  flowCookieOptions,
  sessionCookieName,
  sessionCookieOptions,
  type CookieSettings,
} from './http/cookies.js';
export { registerIdentityRoutes, type IdentityRoutesOptions } from './http/routes.js';
