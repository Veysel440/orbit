// @orbit/authz — PUBLIC API (ADR-0001: diğer modüller yalnızca buradan import eder; ADR-0004)
// Yüzey kuralı (BL-45): modül nesnesi yalnızca API'leri açar; `deps` torbası, repository ve outbox dışa açılmaz.
// Üretim adaptörleri (Drizzle + `createOutboxPublisher`) YALNIZCA burada bağlanır; fake enjeksiyonu
// `@orbit/authz/testing` (`createTestAuthz`, `buildTestAuthzConsumers`, …) üzerinden.

import type { Clock, ConsumerDefinition, Logger } from '@orbit/core';
import { createOutboxPublisher, type TenantTx } from '@orbit/db';

import {
  provisionTenantDefaults as provisionWithDeps,
  type ProvisionParams,
  type ProvisionResult,
} from './application/provisioning.js';
import type { ProjectsReadPort } from './application/ports.js';
import { createDrizzleAuthzRepository } from './infrastructure/drizzle-authz-repository.js';
import { createStubProjectsPort as buildStubProjectsPort } from './infrastructure/stub-projects-port.js';
import {
  buildAuthzConsumers,
  buildAuthzDeps,
  buildAuthzModule,
  buildTenantProvisioningPort,
  type AuthzAdapters,
  type AuthzConsumersOptions,
  type AuthzModule,
  type CreateAuthzOptions,
  type TenantProvisioning,
} from './module.js';

function productionAdapters(clock: Clock): AuthzAdapters {
  return { repo: createDrizzleAuthzRepository(), outbox: createOutboxPublisher({ clock }) };
}

export function createAuthz(options: CreateAuthzOptions): AuthzModule {
  return buildAuthzModule(buildAuthzDeps(options, productionAdapters(options.clock)));
}

/** authz instance gerektirmeyen düz fonksiyon (plan §7.3): identity `createTenant` tx'i ve CLI için. */
export function provisionTenantDefaults(
  tx: TenantTx,
  params: ProvisionParams,
  deps: { clock: Clock },
): Promise<ProvisionResult> {
  return provisionWithDeps(tx, params, { clock: deps.clock, ...productionAdapters(deps.clock) });
}

/** identity'nin `TenantProvisioningPort` şekli: composition root `wireIdentity({ provisioning })`. */
export function createTenantProvisioningPort(deps: {
  clock: Clock;
  log: Logger;
}): TenantProvisioning {
  return buildTenantProvisioningPort({ ...deps, ...productionAdapters(deps.clock) });
}

/** apps/worker composition root: `consumers.push(...createAuthzConsumers({ cache, clock, log, identity }))`. */
export function createAuthzConsumers(
  options: AuthzConsumersOptions,
): ConsumerDefinition<TenantTx>[] {
  return buildAuthzConsumers(options, productionAdapters(options.clock));
}

export {
  DEFAULT_AUTHZ_OPTIONS,
  DEFAULT_L1,
  type AuthzModule,
  type CreateAuthzOptions,
  type TenantProvisioning,
} from './module.js';

// ---- tipler / port'lar ----
export type {
  AuthzCacheStore,
  EffectiveRulesQuery,
  IdentityReadPort,
  ProjectRef,
  ProjectsReadPort,
  RoleActorRow,
} from './application/ports.js';
export type {
  AuthzCtx,
  AuthzLoadCtx,
  AuthzOptions,
  AuthzReadCtx,
  CommandCtx,
  L1Options,
} from './application/context.js';
export { authzReadCtx, commandCtx } from './application/context.js';
export type { DecisionApi } from './application/decision.js';
export type { EffectiveLoader } from './application/effective-loader.js';
export type { RolesApi } from './application/roles.commands.js';
export type { SchemesApi } from './application/schemes.commands.js';
export type { GrantsApi } from './application/grants.commands.js';
export type { ProjectAuthzApi } from './application/project-authz.commands.js';
export type {
  UsersWithPermissionApi,
  UsersWithPermissionResult,
} from './application/users-with-permission.js';
export type { ProvisionParams, ProvisionResult } from './application/provisioning.js';
export { cacheKeys, type CacheKeys } from './application/cache-keys.js';

// ---- domain (saf; test ve diğer modüllerin tip ihtiyacı) ----
export {
  EffectiveRulesSchema,
  effectivePermissionKinds,
  evaluate,
  type EffectiveMembership,
  type EffectiveRule,
  type EffectiveRules,
} from './domain/effective.js';
export { computeBrowsable, type BrowseInputs } from './domain/browse.js';
export {
  conditionKey,
  conditionMatches,
  normalizeCondition,
  parseCondition,
} from './domain/condition.js';
export {
  PERMISSION_CATALOG_ENTRIES,
  isIssueScoped,
  isOwnPermission,
  requiredScope,
  tokenScopeAllows,
} from './domain/permissions.js';
export {
  BUILTIN_ROLES,
  MAX_ROLES_PER_TENANT,
  type BuiltinRoleSpec,
  type ProjectRole,
} from './domain/role.js';
export {
  MAX_PROJECT_SCHEME_ASSIGNMENTS_PER_TENANT,
  MAX_SCHEMES_PER_TENANT,
  diffGrants,
  grantKey,
  validateGrantSpec,
  type Grant,
  type GrantSpec,
  type PermissionScheme,
} from './domain/scheme.js';
export {
  DEFAULT_SCHEME_GRANTS,
  DEFAULT_SCHEME_GRANT_COUNT,
  DEFAULT_SCHEME_NAME,
} from './domain/defaults.js';
export {
  PROJECT_EVENTS,
  genTargetKey,
  gensForEvent,
  gensForInvalidate,
  type EventGens,
  type GenTarget,
} from './domain/invalidation.js';

// ---- infrastructure adaptörleri ----
export { createRedisCacheStore } from './infrastructure/redis-cache-store.js';
export {
  createMemoryCacheStore,
  type MemoryCacheStore,
} from './infrastructure/memory-cache-store.js';
/** M1'e kadar projects port'u: atamalı uuid = bilinen proje (K-19); Drizzle repo içeride bağlanır. */
export function createStubProjectsPort(): ProjectsReadPort {
  return buildStubProjectsPort(createDrizzleAuthzRepository());
}

// ---- events (worker) — consumer'lar yalnızca `createAuthzConsumers` ile (fabrikalar dışa açılmaz; A6b review) ----
export { DEFAULT_GEN_TTL_SEC, DEFAULT_KEY_PREFIX, type AuthzConsumersOptions } from './module.js';
export { CACHE_INVALIDATOR_NAME } from './events/cache-invalidator.consumer.js';
export { REFERENTIAL_CLEANUP_NAME } from './events/referential-cleanup.consumer.js';

// ---- http ----
export { registerAuthzRoutes, type AuthzRoutesOptions } from './http/routes.js';
