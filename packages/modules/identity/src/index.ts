// @orbit/identity — PUBLIC API (ADR-0001: diğer modüller yalnızca buradan import eder)
// Yüzey kuralı (BL-45): modül nesnesi yalnızca use-case'leri açar; `deps` torbası, repository ve outbox dışa
// açılmaz. Üretim adaptörleri (Drizzle + `createOutboxPublisher`) YALNIZCA burada bağlanır; fake enjeksiyonu
// `@orbit/identity/testing` (`createTestIdentity`) üzerinden.

import type { Clock, Logger } from '@orbit/core';
import { createOutboxPublisher } from '@orbit/db';

import { createReadPort, type IdentityReadPort } from './application/read-port.js';
import { createDrizzleIdentityRepository } from './infrastructure/drizzle-repository.js';
import {
  buildIdentityDeps,
  buildIdentityJobs,
  buildIdentityModule,
  type CreateIdentityOptions,
  type IdentityAdapters,
  type IdentityJobs,
  type IdentityModule,
} from './module.js';

function productionAdapters(clock: Clock): IdentityAdapters {
  return { repo: createDrizzleIdentityRepository(), outbox: createOutboxPublisher({ clock }) };
}

export function createIdentity(options: CreateIdentityOptions): IdentityModule {
  return buildIdentityModule(buildIdentityDeps(options, productionAdapters(options.clock)));
}

/** Worker: modül örneği gerektirmeyen zamanlanmış işler (Drizzle repository burada bağlanır). */
export function createIdentityJobs(options: { clock: Clock; log: Logger }): IdentityJobs {
  return buildIdentityJobs({ ...options, repo: createDrizzleIdentityRepository() });
}

/**
 * Worker: authz referans temizliği için okuma port'u (BG-67/68) — modül örneği ve config gerektirmez
 * (Drizzle repository burada bağlanır; çağrılar consumer'ın tenant tx'inde).
 */
export function createIdentityReadPort(): IdentityReadPort {
  return createReadPort(createDrizzleIdentityRepository());
}

export type { CreateIdentityOptions, IdentityJobs, IdentityModule } from './module.js';
export type { PurgeSessionsOptions } from './jobs/purge-sessions.js';

// ---- tipler / port'lar ----
export type {
  ApiTokenRecord,
  AuthLookup,
  FlowCookieCodec,
  FlowState,
  GroupListRow,
  GroupMembersListParams,
  GroupsListParams,
  MemberWithUser,
  MembersListParams,
  OidcPort,
  OidcSettings,
  SessionRecord,
  TenantProvisioningPort,
} from './application/ports.js';
export { OidcExchangeError } from './application/ports.js';
export type { IdentityReadPort, MembershipView } from './application/read-port.js';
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
export { createJweFlowCookieCodec } from './infrastructure/flow-cookie.js';
export {
  createOpenIdClientAdapter,
  type OpenIdClientAdapterOptions,
} from './infrastructure/openid-client-adapter.js';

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
