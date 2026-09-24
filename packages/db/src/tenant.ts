import { InternalError, isUuid } from '@orbit/core';
import { eq, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import type { Database, DbExecutor } from './client.js';

/** Ham Drizzle transaction tipi (`db.transaction` callback'inin aldığı `tx`). Yalnızca infrastructure görür. */
export type DrizzleTx = Parameters<Parameters<Database['transaction']>[0]>[0];
export type TenantTxConfig = NonNullable<Parameters<Database['transaction']>[1]>;

const TENANT_TX: unique symbol = Symbol('orbit.TenantTx');

/**
 * Opak tenant transaction tutamağı (BL-11 / K-02): `db.tenant()` callback'e bunu verir. Yalnızca `tenantId`
 * okunur; sorgu yazmak için infrastructure `drizzleTx(tx)` ile içindeki Drizzle tx'i açar. application/http/
 * events/domain katmanı tutamağı yalnızca taşır (kaynak taraması: test/unit/tenant-tx-boundary.test.ts).
 */
export interface TenantTx {
  readonly tenantId: string;
  readonly [TENANT_TX]: true;
}

/** Global tablo (tenants/users/user_identities) okuyucusu: tenant tutamağı ya da bağlamsız havuz. */
export type GlobalExecutor = TenantTx | Database;

/** Tutamak → içindeki Drizzle tx. WeakMap: tutamak serileşince/loglanınca tx sızmaz. */
const handles = new WeakMap<TenantTx, DrizzleTx>();

function createHandle(tenantId: string): TenantTx {
  const handle = { tenantId } as { tenantId: string; [TENANT_TX]: true };
  // sembol anahtarı JSON'a ve Object.keys'e girmez → `{"tenantId":"…"}`
  Object.defineProperty(handle, TENANT_TX, { value: true, enumerable: false });
  return Object.freeze(handle);
}

function isTenantTx(value: unknown): value is TenantTx {
  return typeof value === 'object' && value !== null && TENANT_TX in value;
}

/** Test yardımcısı (`@orbit/db/testing` `tenantTxStub`): içinde Drizzle tx olmayan tutamak (in-memory fake'ler). */
export function createTenantTxStub(tenantId: string): TenantTx {
  return createHandle(resolveTenantId(tenantId));
}

/**
 * Tutamağı açar (yalnızca infrastructure). `db.tenant()`'ın üretmediği tutamak (stub, şekil taklidi, ham tx)
 * `TypeError` — tenant bağlamı olmayan bir tx'le sessizce sorgu çalıştırılamaz (BL-72).
 */
export function drizzleTx(tx: TenantTx): DrizzleTx {
  const inner = handles.get(tx);
  if (!inner) {
    throw new TypeError(
      'drizzleTx(): argüman db.tenant() tarafından üretilmiş bir TenantTx tutamağı değil (stub ya da bağlamsız tx)',
    );
  }
  return inner;
}

/**
 * Tenant id'nin tek doğruluk kaynağı tutamak (A1 review): bağlam kuran her yer (modül `commandCtx`, consumer,
 * provisioning, `markProcessed`) çağıranın söylediği tenant'ı buradan geçirir. Uyuşmazlık → `InternalError`
 * (programlama hatası: filtre tutamaktan, yazım/cache/cursor bağlamdan okunur — ayrışamazlar); değer tutamaktan.
 */
export function tenantOfHandle(tx: TenantTx, claimed?: string, where = 'bağlam'): string {
  if (claimed !== undefined && claimed.toLowerCase() !== tx.tenantId) {
    throw new InternalError(
      `${where}: iddia edilen tenant (${claimed}) TenantTx tutamağının tenant'ı (${tx.tenantId}) ile uyuşmuyor`,
    );
  }
  return tx.tenantId;
}

/** Global tablo okuması için executor: tutamaksa içindeki tx, değilse havuzun kendisi. */
export function drizzleExecutor(exec: GlobalExecutor): DbExecutor {
  return isTenantTx(exec) ? drizzleTx(exec) : exec;
}

/**
 * Repository'nin ikinci izolasyon hattı (BL-54/94, K-03): `<tablo>.tenant_id = <tutamağın tenant'ı>`. RLS
 * policy'si ile aynı koşul; policy bozulsa/yanlış yazılsa bile repository başka tenant satırı görmez.
 * Her kiracı tablosu sorgusu bunu taşır (kaynak taraması: test/unit/repository-tenant-filter.test.ts).
 */
export function forTenant(table: { tenantId: AnyPgColumn }, tx: TenantTx): SQL {
  return eq(table.tenantId, tx.tenantId);
}

/** `db.tenant()` ya doğrudan tenant id ya da tenant id taşıyan bir bağlam (request ctx) alır. */
export type TenantRef = string | { tenantId: string };

export function resolveTenantId(ref: TenantRef): string {
  const tenantId = typeof ref === 'string' ? ref : ref?.tenantId;
  if (!isUuid(tenantId)) {
    throw new TypeError(`db.tenant(): tenantId must be a UUID, got ${JSON.stringify(tenantId)}`);
  }
  // kanonik küçük harf: GUC, advisory-lock anahtarı (hashtext) ve cache anahtarları aynı metni görsün
  return tenantId.toLowerCase();
}

/**
 * Bağlantı rolü RLS'i atlayabiliyorsa (superuser / BYPASSRLS — ör. orbit_migrator) tenant sorgusu
 * çalıştırmayı REDDEDER. Böylece uygulama yanlış DSN ile başlasa bile sızıntı değil, hata olur.
 * Havuz başına bir kez sorgulanır.
 */
const roleChecks = new WeakMap<Database, Promise<void>>();

export class RlsBypassRoleError extends Error {
  constructor(readonly role: string) {
    super(
      `db.tenant(): connection role "${role}" bypasses row level security (superuser or BYPASSRLS). ` +
        'Application code must connect with the orbit_app role (DATABASE_URL), never the migrator.',
    );
    this.name = 'RlsBypassRoleError';
  }
}

async function assertRoleIsSubjectToRls(db: Database): Promise<void> {
  let check = roleChecks.get(db);
  if (!check) {
    check = (async () => {
      const rows = (await db.execute(
        sql`SELECT rolname, (rolsuper OR rolbypassrls) AS bypass FROM pg_roles WHERE rolname = current_user`,
      )) as unknown as Array<{ rolname: string; bypass: boolean }>;
      const row = rows[0];
      if (row?.bypass) throw new RlsBypassRoleError(row.rolname);
    })();
    roleChecks.set(db, check);
    // Başarısız kontrol (bağlantı hatası dahil) cache'lenmez; bir sonraki çağrı yeniden dener.
    check.catch(() => roleChecks.delete(db));
  }
  await check;
}

/**
 * Boot doğrulaması (BL-23): bağlantı rolü RLS'e tabi mi — ilk `db.tenant()` çağrısını beklemeden. Bağlamsız
 * havuz allowlist yolları (outbox relay, seed'in global okumaları) rol denetimini hiç tetiklemiyordu; DSN ad
 * heuristiği (`app-url.ts`) `orbit`/`admin` gibi superuser adlarını yakalamaz. Her composition root / CLI
 * `createDb()` sonrasında çağırır (kaynak taraması: test/unit/boot-role-check.test.ts). Sonuç havuz başına
 * `withTenant` ile paylaşılır.
 */
export async function assertAppRole(connection: { db: Database }): Promise<void> {
  await assertRoleIsSubjectToRls(connection.db);
}

/**
 * Tenant-scoped transaction: `SET LOCAL app.tenant_id` eşdeğeri olan
 * `set_config('app.tenant_id', $1, true)` ile RLS bağlamını kurar ve callback'e opak `TenantTx` tutamağını verir
 * (Drizzle tx'e yalnızca infrastructure `drizzleTx()` ile erişir).
 * Ayar transaction'a bağlıdır; commit/rollback ile otomatik sıfırlanır (pool/PgBouncer güvenli).
 *
 * Kural: tenant verisine dokunan her sorgu bu fonksiyonun içinde çalışır (CLAUDE.md "db.tenant(ctx)").
 */
export async function withTenant<T>(
  db: Database,
  ref: TenantRef,
  fn: (tx: TenantTx) => Promise<T>,
  config?: TenantTxConfig,
): Promise<T> {
  const tenantId = resolveTenantId(ref);
  await assertRoleIsSubjectToRls(db);

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`);
    const handle = createHandle(tenantId);
    handles.set(handle, tx);
    try {
      return await fn(handle);
    } finally {
      // tx kapanınca tutamak ölür: callback dışına kaçan tutamak, havuza dönmüş bağlantıda başka tenant'ın
      // tx'inde (onun GUC'uyla) koşamaz — drizzleTx() TypeError (A1 review, sec MEDIUM-1)
      handles.delete(handle);
    }
  }, config);
}

/** Transaction içindeki aktif tenant (`app.tenant_id`); ayar yoksa `null`. Assert/log için. */
export async function currentTenantId(exec: GlobalExecutor): Promise<string | null> {
  const rows = (await drizzleExecutor(exec).execute(
    sql`SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant_id`,
  )) as unknown as Array<{ tenant_id: string | null }>;
  return rows[0]?.tenant_id ?? null;
}
