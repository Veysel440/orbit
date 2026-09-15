// @orbit/authz — PUBLIC API (ADR-0001: diğer modüller yalnızca buradan import eder; ADR-0004)

import type { Clock, Logger } from '@orbit/core';
import type { TenantTx } from '@orbit/db';

import type { AuthzDeps, AuthzOptions, L1Options } from './application/context.js';
import { createDecisionApi } from './application/decision.js';
import { createEffectiveLoader } from './application/effective-loader.js';
import { createGrantsApi } from './application/grants.commands.js';
import type {
  AuthzCacheStore,
  AuthzRepository,
  IdentityReadPort,
  OutboxPort,
  ProjectsReadPort,
} from './application/ports.js';
import { createProjectAuthzApi } from './application/project-authz.commands.js';
import {
  provisionTenantDefaults as provisionWithDeps,
  type ProvisionParams,
  type ProvisionResult,
} from './application/provisioning.js';
import { createRolesApi } from './application/roles.commands.js';
import { createSchemesApi } from './application/schemes.commands.js';
import { createUsersWithPermissionApi } from './application/users-with-permission.js';
import { PERMISSION_CATALOG_ENTRIES } from './domain/permissions.js';
import { DEFAULT_GEN_TTL_SEC, DEFAULT_KEY_PREFIX } from './events/consumers.js';
import { createDrizzleAuthzRepository } from './infrastructure/drizzle-authz-repository.js';
import { createOutboxAdapter } from './infrastructure/outbox-adapter.js';

export interface CreateAuthzOptions {
  clock: Clock;
  log: Logger;
  cache: AuthzCacheStore;
  identity: IdentityReadPort;
  projects: ProjectsReadPort;
  l1?: Partial<L1Options>;
  /** Bkz. AuthzOptions; varsayılanlar plan §7.5 / §7.2. */
  options?: Partial<AuthzOptions>;
  /** Test: in-memory repository / outbox. Varsayılan Drizzle + publishToOutbox. */
  repo?: AuthzRepository;
  outbox?: OutboxPort;
}

export const DEFAULT_L1: L1Options = { ttlMs: 500, maxEntries: 20_000 };
export const DEFAULT_AUTHZ_OPTIONS: AuthzOptions = {
  l2TtlSec: 300,
  genTtlSec: DEFAULT_GEN_TTL_SEC,
  keyPrefix: DEFAULT_KEY_PREFIX,
  hideAsNotFound: true,
  cacheWarnIntervalMs: 30_000,
};

export function createAuthz(options: CreateAuthzOptions) {
  const deps: AuthzDeps = {
    clock: options.clock,
    log: options.log,
    repo: options.repo ?? createDrizzleAuthzRepository(),
    outbox: options.outbox ?? createOutboxAdapter(options.clock),
    identity: options.identity,
    projects: options.projects,
    cache: options.cache,
    l1: { ...DEFAULT_L1, ...options.l1 },
    options: { ...DEFAULT_AUTHZ_OPTIONS, ...options.options },
  };
  const loader = createEffectiveLoader(deps);
  const decisions = createDecisionApi(deps, loader);
  const users = createUsersWithPermissionApi(deps, decisions);

  return {
    deps,
    loader,
    ...decisions,
    ...users,
    roles: createRolesApi(deps, decisions),
    schemes: createSchemesApi(deps, decisions),
    grants: createGrantsApi(deps, decisions),
    projectAuthz: createProjectAuthzApi(deps, decisions),
    catalog: PERMISSION_CATALOG_ENTRIES,
    /** identity `TenantProvisioningPort` / seed / `tenant:provision` — aynı tx'te (ADR-0004 karar 5). */
    provisionTenantDefaults: (tx: TenantTx, params: ProvisionParams): Promise<ProvisionResult> =>
      provisionWithDeps(tx, params, deps),
  };
}

export type AuthzModule = ReturnType<typeof createAuthz>;

/**
 * authz instance gerektirmeyen düz fonksiyon (plan §7.3): identity `createTenant` tx'i ve CLI için.
 * Varsayılan Drizzle repo + outbox; test için deps geçilebilir.
 */
export function provisionTenantDefaults(
  tx: TenantTx,
  params: ProvisionParams,
  deps: { clock: Clock; repo?: AuthzRepository; outbox?: OutboxPort },
): Promise<ProvisionResult> {
  return provisionWithDeps(tx, params, {
    clock: deps.clock,
    repo: deps.repo ?? createDrizzleAuthzRepository(),
    outbox: deps.outbox ?? createOutboxAdapter(deps.clock),
  });
}

/** identity'nin `TenantProvisioningPort` şekli (M7-identity ports.ts): composition root `wireIdentity({ provisioning })`. */
export function createTenantProvisioningPort(deps: {
  clock: Clock;
  log: Logger;
  repo?: AuthzRepository;
  outbox?: OutboxPort;
}): {
  provision(tx: TenantTx, params: { tenantId: string; actorId: string | null }): Promise<void>;
} {
  return {
    async provision(tx, params) {
      const result = await provisionTenantDefaults(tx, params, deps);
      deps.log.info(
        {
          tenantId: params.tenantId,
          created: result.created,
          defaultSchemeId: result.defaultSchemeId,
        },
        'authz: tenant varsayılanları hazır',
      );
    },
  };
}

// ---- tipler / port'lar ----
export type {
  AuthzCacheStore,
  AuthzRepository,
  EffectiveRulesQuery,
  IdentityReadPort,
  OutboxPort,
  ProjectRef,
  ProjectsReadPort,
  RoleActorRow,
} from './application/ports.js';
export type {
  AuthzCtx,
  AuthzDeps,
  AuthzOptions,
  CommandCtx,
  L1Options,
} from './application/context.js';
export { commandCtx } from './application/context.js';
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
  type GenTarget,
} from './domain/invalidation.js';

// ---- infrastructure adaptörleri ----
export { createDrizzleAuthzRepository } from './infrastructure/drizzle-authz-repository.js';
export { createRedisCacheStore } from './infrastructure/redis-cache-store.js';
export {
  createMemoryCacheStore,
  type MemoryCacheStore,
} from './infrastructure/memory-cache-store.js';
export { createOutboxAdapter } from './infrastructure/outbox-adapter.js';
export { createStubProjectsPort } from './infrastructure/stub-projects-port.js';
export { L1Cache } from './infrastructure/l1-cache.js';

// ---- events (worker) ----
export {
  DEFAULT_GEN_TTL_SEC,
  DEFAULT_KEY_PREFIX,
  createAuthzConsumers,
  type AuthzConsumersOptions,
} from './events/consumers.js';
export {
  CACHE_INVALIDATOR_NAME,
  createCacheInvalidatorConsumer,
} from './events/cache-invalidator.consumer.js';
export {
  REFERENTIAL_CLEANUP_NAME,
  createReferentialCleanupConsumer,
} from './events/referential-cleanup.consumer.js';

// ---- http ----
export { registerAuthzRoutes, type AuthzRoutesOptions } from './http/routes.js';
