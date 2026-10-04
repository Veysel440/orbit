// authz modül gövdesi — İÇ (BL-45): yalnızca `src/index.ts` (üretim adaptörleri) ve `src/testing/` (fake'ler)
// çağırır. `deps` torbası burada kurulur ve API'lere bağlanır; modül nesnesi onu DIŞA AÇMAZ.

import {
  InternalError,
  type Clock,
  type ConsumerDefinition,
  type Logger,
  type OutboxPort,
} from '@orbit/core';
import { SCHEME_CONDITION_MAX_BYTES } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';

import { createCleanupCommands } from './application/cleanup.commands.js';
import type { AuthzDeps, AuthzOptions, L1Options } from './application/context.js';
import { createDecisionApi } from './application/decision.js';
import { createEffectiveLoader } from './application/effective-loader.js';
import { createGrantsApi } from './application/grants.commands.js';
import type {
  AuthzCacheStore,
  AuthzRepository,
  IdentityReadPort,
  ProjectsReadPort,
} from './application/ports.js';
import { createProjectAuthzApi } from './application/project-authz.commands.js';
import {
  provisionTenantDefaults as provisionWithDeps,
  type ProvisionDeps,
  type ProvisionParams,
  type ProvisionResult,
} from './application/provisioning.js';
import { createRolesApi } from './application/roles.commands.js';
import { createSchemesApi } from './application/schemes.commands.js';
import { createUsersWithPermissionApi } from './application/users-with-permission.js';
import { PERMISSION_CATALOG_ENTRIES } from './domain/permissions.js';
import { createCacheInvalidatorConsumer } from './events/cache-invalidator.consumer.js';
import { createReferentialCleanupConsumer } from './events/referential-cleanup.consumer.js';

export interface CreateAuthzOptions {
  clock: Clock;
  log: Logger;
  cache: AuthzCacheStore;
  identity: IdentityReadPort;
  projects: ProjectsReadPort;
  l1?: Partial<L1Options>;
  /** Bkz. AuthzOptions; varsayılanlar plan §7.5 / §7.2. */
  options?: Partial<AuthzOptions>;
}

/** Kalıcılık + yayın adaptörleri: üretimde Drizzle + `createOutboxPublisher` (index.ts), testte in-memory. */
export interface AuthzAdapters {
  repo: AuthzRepository;
  outbox: OutboxPort<TenantTx>;
}

export const DEFAULT_KEY_PREFIX = 'orbit:authz';
/** K-19: 24 saat (eskiden 30 gün) — terk edilen gen anahtarı paylaşımlı Redis'te bir günde düşer; K7 `≥ l2TtlSec`. */
export const DEFAULT_GEN_TTL_SEC = 24 * 60 * 60;

export interface AuthzConsumersOptions {
  cache: AuthzCacheStore;
  clock: Clock;
  log: Logger;
  /** Referans temizliği güncel durumu identity'den okur (A7b BG-67/68; worker: `createIdentityReadPort()`). */
  identity: IdentityReadPort;
  /** Varsayılan `orbit:authz` (api ile AYNI olmalı; testler kendi ön ekini verir). */
  keyPrefix?: string;
  genTtlSec?: number;
}

/**
 * Worker consumer'ları (plan §8.2). Adaptör bağlama burada (ADR-0001 A2 iç kompozisyon): `events/` yalnızca parse
 * eder ve application'a devreder — repository/outbox görmez (BL-91; kaynak taraması `events-layer-scan.test.ts`).
 * Üretimde `createAuthzConsumers` (index.ts), testte `@orbit/authz/testing`.
 */
export function buildAuthzConsumers(
  options: AuthzConsumersOptions,
  adapters: AuthzAdapters,
): ConsumerDefinition<TenantTx>[] {
  return [
    createCacheInvalidatorConsumer({
      cache: options.cache,
      clock: options.clock,
      log: options.log,
      keyPrefix: options.keyPrefix ?? DEFAULT_KEY_PREFIX,
      genTtlSec: options.genTtlSec ?? DEFAULT_GEN_TTL_SEC,
    }),
    createReferentialCleanupConsumer({
      cleanup: createCleanupCommands({ ...adapters, identity: options.identity }),
    }),
  ];
}

export const DEFAULT_L1: L1Options = { ttlMs: 500, maxEntries: 20_000 };
export const DEFAULT_AUTHZ_OPTIONS: AuthzOptions = {
  l2TtlSec: 300,
  genTtlSec: DEFAULT_GEN_TTL_SEC,
  // K-49: scheme koşul bütçesi + kural zarfı (≤ 1000 kural) sığar; bütçe değişirse tavan da değişir
  l2MaxValueBytes: 2 * SCHEME_CONDITION_MAX_BYTES,
  keyPrefix: DEFAULT_KEY_PREFIX,
  hideAsNotFound: true,
  cacheWarnIntervalMs: 30_000,
};

export function buildAuthzDeps(options: CreateAuthzOptions, adapters: AuthzAdapters): AuthzDeps {
  const merged: AuthzOptions = { ...DEFAULT_AUTHZ_OPTIONS, ...options.options };
  if (merged.genTtlSec < merged.l2TtlSec) {
    // K7: L2 girdisi taşıdığı gen'lerden uzun yaşamamalı — yanlış ayar kurulumda reddedilir, sessizce koşmaz
    throw new InternalError(
      `authz: genTtlSec (${merged.genTtlSec}) l2TtlSec'ten (${merged.l2TtlSec}) kısa olamaz (K7)`,
    );
  }
  return {
    clock: options.clock,
    log: options.log,
    repo: adapters.repo,
    outbox: adapters.outbox,
    identity: options.identity,
    projects: options.projects,
    cache: options.cache,
    l1: { ...DEFAULT_L1, ...options.l1 },
    options: merged,
  };
}

/** API yüzeyi: her parça `deps`'e bağlı; torbanın kendisi dönüşte yok. */
export function buildAuthzModule(deps: AuthzDeps) {
  const loader = createEffectiveLoader(deps);
  const decisions = createDecisionApi(deps, loader);
  const users = createUsersWithPermissionApi(deps, decisions);

  return {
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

export type AuthzModule = ReturnType<typeof buildAuthzModule>;

export interface TenantProvisioning {
  provision(tx: TenantTx, params: { tenantId: string; actorId: string | null }): Promise<void>;
}

/** identity'nin `TenantProvisioningPort` şekli (M7-identity ports.ts); adaptörler dışarıdan. */
export function buildTenantProvisioningPort(
  deps: ProvisionDeps & { log: Logger },
): TenantProvisioning {
  return {
    async provision(tx, params) {
      const result = await provisionWithDeps(tx, params, deps);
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
