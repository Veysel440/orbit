// authz test fabrikaları (BL-45): modülü verilen (ya da üretim) adaptörlerle kurar ve repo/outbox'ı AÇIK
// alanlarla döner — testler `deps` torbasına uzanmaz; L1/L2 ayarı kurulum seçeneğidir (değiştirmek = yeni örnek).

import type { ConsumerDefinition, Logger, OutboxPort } from '@orbit/core';
import { createOutboxPublisher, type TenantTx } from '@orbit/db';

import type { AuthzOptions, L1Options } from '../application/context.js';
import type { AuthzRepository } from '../application/ports.js';
import {
  provisionTenantDefaults as provisionWithDeps,
  type ProvisionDeps,
  type ProvisionParams,
  type ProvisionResult,
} from '../application/provisioning.js';
import { buildAuthzConsumers, type AuthzConsumersOptions } from '../events/consumers.js';
import { createDrizzleAuthzRepository } from '../infrastructure/drizzle-authz-repository.js';
import {
  buildAuthzDeps,
  buildAuthzModule,
  buildTenantProvisioningPort,
  type AuthzAdapters,
  type AuthzModule,
  type CreateAuthzOptions,
  type TenantProvisioning,
} from '../module.js';

export interface CreateTestAuthzOptions extends CreateAuthzOptions {
  /** Verilmezse Drizzle (integration); unit testler in-memory verir. */
  repo?: AuthzRepository;
  /** Verilmezse `createOutboxPublisher` (integration); unit testler `createInMemoryOutbox({ clock }).port` verir. */
  outbox?: OutboxPort<TenantTx>;
}

export interface TestAuthz {
  authz: AuthzModule;
  repo: AuthzRepository;
  outbox: OutboxPort<TenantTx>;
  /** Birleştirilmiş ayarlar (salt okunur kopya). */
  l1: Readonly<L1Options>;
  options: Readonly<AuthzOptions>;
}

function adaptersOf(options: {
  clock: CreateAuthzOptions['clock'];
  repo?: AuthzRepository;
  outbox?: OutboxPort<TenantTx>;
}): AuthzAdapters {
  return {
    repo: options.repo ?? createDrizzleAuthzRepository(),
    outbox: options.outbox ?? createOutboxPublisher({ clock: options.clock }),
  };
}

export function createTestAuthz(options: CreateTestAuthzOptions): TestAuthz {
  const deps = buildAuthzDeps(options, adaptersOf(options));
  return {
    authz: buildAuthzModule(deps),
    repo: deps.repo,
    outbox: deps.outbox,
    l1: Object.freeze({ ...deps.l1 }),
    options: Object.freeze({ ...deps.options }),
  };
}

export function buildTestAuthzConsumers(
  options: AuthzConsumersOptions & { repo?: AuthzRepository; outbox?: OutboxPort<TenantTx> },
): ConsumerDefinition<TenantTx>[] {
  return buildAuthzConsumers(options, adaptersOf(options));
}

export function provisionTenantDefaultsWith(
  tx: TenantTx,
  params: ProvisionParams,
  deps: Pick<ProvisionDeps, 'clock'> & Partial<AuthzAdapters>,
): Promise<ProvisionResult> {
  return provisionWithDeps(tx, params, { clock: deps.clock, ...adaptersOf(deps) });
}

export function createTestTenantProvisioningPort(
  deps: Pick<ProvisionDeps, 'clock'> & Partial<AuthzAdapters> & { log: Logger },
): TenantProvisioning {
  return buildTenantProvisioningPort({ clock: deps.clock, log: deps.log, ...adaptersOf(deps) });
}
