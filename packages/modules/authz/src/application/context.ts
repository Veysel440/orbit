import type { Clock, Logger, OutboxPort } from '@orbit/core';
import type { Actor, RequestContext } from '@orbit/contracts';
import { tenantOfHandle, type TenantTx } from '@orbit/db';

import type {
  AuthzCacheStore,
  AuthzRepository,
  IdentityReadPort,
  ProjectsReadPort,
} from './ports.js';

/** Her çağrı tenant tx'i içinde (RLS). Cache hit yolunda `tx` kullanılmaz ama sözleşme sabittir (§7.1). */
export interface AuthzCtx {
  tx: TenantTx;
  tenantId: string;
}

/** Komut bağlamı: outbox `actorId`/`requestId` ve yetki denetimi için aktör. */
export interface CommandCtx extends AuthzCtx {
  actor: Actor;
  requestId?: string | null;
}

/** Tutamaktan bağlam (provisioning, consumer'lar); `claimedTenantId` verilirse tutamakla eşit olmalı. */
export function authzCtx(tx: TenantTx, claimedTenantId?: string): AuthzCtx {
  return { tx, tenantId: tenantOfHandle(tx, claimedTenantId) };
}

export function commandCtx(request: RequestContext, tx: TenantTx): CommandCtx {
  return {
    tx,
    tenantId: tenantOfHandle(tx, request.tenantId),
    actor: request.actor,
    requestId: request.requestId,
  };
}

export interface L1Options {
  /** Process içi cache TTL'i (varsayılan 500 ms; `0` → L2-only, ölçüm için). */
  ttlMs: number;
  /** ≤ N giriş; ekleme sırasına göre tahliye (varsayılan 20 000). */
  maxEntries: number;
}

export interface AuthzOptions {
  /** L2 (Redis) veri TTL'i, saniye (varsayılan 300). */
  l2TtlSec: number;
  /** Generation token TTL'i, saniye (varsayılan 30 gün). */
  genTtlSec: number;
  /** Redis anahtar ön eki (varsayılan `orbit:authz`; testler `orbit-test:<uuid>:authz`). */
  keyPrefix: string;
  /** `assert()` reddinde projeyi göremeyen aktöre 404 (varsayılan true; false → her red 403). */
  hideAsNotFound: boolean;
  /** Cache erişilemez uyarısı en çok bu sıklıkta loglanır (log fırtınası olmasın). */
  cacheWarnIntervalMs: number;
}

export interface AuthzDeps {
  clock: Clock;
  log: Logger;
  repo: AuthzRepository;
  outbox: OutboxPort<TenantTx>;
  identity: IdentityReadPort;
  projects: ProjectsReadPort;
  cache: AuthzCacheStore;
  l1: L1Options;
  options: AuthzOptions;
}
