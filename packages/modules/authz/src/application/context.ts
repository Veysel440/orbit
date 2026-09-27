import { InternalError, type Clock, type Logger, type OutboxPort } from '@orbit/core';
import type { Actor, RequestContext } from '@orbit/contracts';
import { tenantOfHandle, type TenantTx } from '@orbit/db';

import type {
  AuthzCacheStore,
  AuthzRepository,
  IdentityReadPort,
  ProjectsReadPort,
} from './ports.js';

/**
 * Tx'i çağıran açmış bağlam (RLS): komutlar. Loader bu bağlamda L2'yi okur ama gen üretmez / L2 yazmaz (yalnızca
 * L1) — commit'lenmemiş durum paylaşımlı Redis'e girmez (K-20, ADR-0004). Okuma handler'ları (M1 dahil) yetkiyi
 * `AuthzReadCtx` ile, veri tx'inden ÖNCE alır; L2'yi yalnızca o yol doldurur.
 */
export interface AuthzCtx {
  tx: TenantTx;
  tenantId: string;
}

/** Yalnızca tip düzeyi marka (çalışma zamanında özellik yok — spread ile kopyalanamaz; BG-28). */
declare const READ_CTX: unique symbol;

/**
 * Tembel okuma bağlamı (K-20, BL-124/144): tx yalnızca cache miss'te açılır (`withTx`, her çağrı ayrı kısa
 * tx); L1/L2 hit'te hiç açılmaz. Loader L2 yazımını ve gen üretimini `withTx` çözüldükten SONRA (post-commit)
 * yapar → Redis gecikmesi havuz bağlantısını "idle in transaction" tutmaz.
 */
export interface AuthzReadCtx {
  /** Opak marka: yalnızca `authzReadCtx()` üretir (kanonik tenant + tutamak denetimi atlanamasın). */
  readonly [READ_CTX]: true;
  /** Bilgi amaçlı; loader ve `inTx` tenant'ı nesneden değil kayıttan okur (`readCtxTenant`). */
  readonly tenantId: string;
  withTx<T>(fn: (tx: TenantTx) => Promise<T>): Promise<T>;
}

export type AuthzLoadCtx = AuthzCtx | AuthzReadCtx;

export type TenantTxRunner = <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>;

/**
 * Okuma bağlamı kaydı (BG-28): kimlik nesnenin kendisi (`WeakMap` anahtarı), tenant kayıttaki değer. Spread kopya
 * (`{ ...ctx, tenantId: B }`), Proxy ya da el yazımı nesne kayıtta yok → okuma bağlamı sayılmaz; nesne dondurulmuş →
 * alanı sonradan değiştirilemez. Hit yolunda B'nin girdisi A'nın runner'ıyla servis edilemez.
 */
const READ_CTX_TENANT = new WeakMap<object, string>();

/**
 * `tenantId` kanonik küçük harf (cache anahtarı ile tutamak aynı metni görsün); `withTx`'in verdiği tutamak
 * başka tenant'a aitse `InternalError` (tenantOfHandle) — anahtar ile RLS bağlamı ayrışamaz.
 */
export function authzReadCtx(tenantId: string, withTx: TenantTxRunner): AuthzReadCtx {
  const canonical = tenantId.toLowerCase();
  // marka yalnızca tipte (READ_CTX): çalışma zamanı kimliği kayıttır
  const ctx = Object.freeze({
    tenantId: canonical,
    withTx: <T>(fn: (tx: TenantTx) => Promise<T>): Promise<T> =>
      withTx(async (tx) => fn(checkedHandle(tx, canonical))),
  }) as AuthzReadCtx;
  READ_CTX_TENANT.set(ctx, canonical);
  return ctx;
}

function checkedHandle(tx: TenantTx, tenantId: string): TenantTx {
  tenantOfHandle(tx, tenantId, 'authzReadCtx');
  return tx;
}

export function isReadCtx(ctx: AuthzLoadCtx): ctx is AuthzReadCtx {
  return READ_CTX_TENANT.has(ctx);
}

/** Kayıtlı okuma bağlamının kanonik tenant'ı — nesnenin `tenantId` alanı değil (BG-28). */
export function readCtxTenant(ctx: AuthzReadCtx): string {
  const tenantId = READ_CTX_TENANT.get(ctx);
  if (tenantId === undefined) throw new InternalError('authz: kayıtsız okuma bağlamı');
  return tenantId;
}

/** Kayıtlı okuma bağlamı değilse tx taşımalı; ikisi de değilse programlama hatası (spread/Proxy/el yazımı nesne). */
function eagerCtx(ctx: AuthzLoadCtx): AuthzCtx {
  if (!('tx' in ctx) || !ctx.tx) {
    throw new InternalError('authz: bağlam ne authzReadCtx() ne de tx taşıyan AuthzCtx');
  }
  return ctx;
}

/**
 * Cache anahtarının tenant'ı (BG-05, BG-28): okuma bağlamında kayıttaki kanonik değer (tutamak `withTx`'te denetlenir);
 * eager bağlamda TUTAMAKTAN — literal `{ tx: A, tenantId: B }` B'nin girdisini A'nın verisiyle dolduramaz.
 */
export function loadCtxTenant(ctx: AuthzLoadCtx, label: string): string {
  if (isReadCtx(ctx)) return readCtxTenant(ctx);
  const eager = eagerCtx(ctx);
  return tenantOfHandle(eager.tx, eager.tenantId, label);
}

/**
 * Bağlamın tx'inde koşar: tembel bağlam kısa bir tx açar, eager bağlam mevcut tx'i kullanır. İkisinde de `fn`'e giden
 * bağlamın tenant'ı tutamakla doğrulanmıştır (`authzCtx` → `tenantOfHandle`; A6b security delta).
 */
export function inTx<T>(ctx: AuthzLoadCtx, fn: (ctx: AuthzCtx) => Promise<T>): Promise<T> {
  if (isReadCtx(ctx)) return ctx.withTx((tx) => fn(authzCtx(tx, readCtxTenant(ctx))));
  const eager = eagerCtx(ctx);
  return fn(authzCtx(eager.tx, eager.tenantId));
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
  /** Generation token TTL'i, saniye (varsayılan 24 saat — K-19; K7: `genTtlSec ≥ l2TtlSec`). */
  genTtlSec: number;
  /** L2'ye yazılacak serileştirilmiş değerin bayt tavanı (varsayılan 512 KiB — K-49); aşan değer yalnızca L1. */
  l2MaxValueBytes: number;
  /** Redis anahtar ön eki (varsayılan `orbit:authz`; testler `orbit-test:<uuid>:authz`). */
  keyPrefix: string;
  /** `assert()` reddinde projeyi göremeyen aktöre 404 (varsayılan true; false → her red 403). */
  hideAsNotFound: boolean;
  /** Loader WARN'larının (cache erişilemez, bozuk L2, tavan, katalog dışı izin, atamasız proje) seyreltme aralığı. */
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
