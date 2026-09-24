// identity test fabrikası (BL-45): modülü verilen (ya da üretim) adaptörlerle kurar ve repo/outbox'ı AÇIK
// alanlarla döner — testler `deps` torbasına uzanmaz; ayar kurulum seçeneğidir (değiştirmek = yeni örnek).

import type { Clock, OutboxPort } from '@orbit/core';
import { createOutboxPublisher, type TenantTx } from '@orbit/db';

import type { IdentityRepository } from '../application/ports.js';
import type { SessionPolicy } from '../domain/session.js';
import { createDrizzleIdentityRepository } from '../infrastructure/drizzle-repository.js';
import {
  buildIdentityDeps,
  buildIdentityJobs,
  buildIdentityModule,
  type CreateIdentityOptions,
  type IdentityJobs,
  type IdentityModule,
} from '../module.js';

export interface CreateTestIdentityOptions extends CreateIdentityOptions {
  /** Verilmezse Drizzle (integration); unit testler in-memory verir. */
  repo?: IdentityRepository;
  /** Verilmezse `createOutboxPublisher` (integration); unit testler `createInMemoryOutbox({ clock }).port` verir. */
  outbox?: OutboxPort<TenantTx>;
}

export interface TestIdentity {
  identity: IdentityModule;
  /** Worker işleri — üretimdeki `createIdentityJobs` ile aynı iç fonksiyon, bu örneğin repo/saatiyle. */
  jobs: IdentityJobs;
  repo: IdentityRepository;
  outbox: OutboxPort<TenantTx>;
  clock: Clock;
  /** Birleştirilmiş politika (salt okunur: değiştirmek için yeni örnek kur). */
  sessionPolicy: Readonly<SessionPolicy>;
}

export function createTestIdentity(options: CreateTestIdentityOptions): TestIdentity {
  const deps = buildIdentityDeps(options, {
    repo: options.repo ?? createDrizzleIdentityRepository(),
    outbox: options.outbox ?? createOutboxPublisher({ clock: options.clock }),
  });
  return {
    identity: buildIdentityModule(deps),
    jobs: buildIdentityJobs(deps),
    repo: deps.repo,
    outbox: deps.outbox,
    clock: deps.clock,
    sessionPolicy: Object.freeze({ ...deps.sessionPolicy }),
  };
}
