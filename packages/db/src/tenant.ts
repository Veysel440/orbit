import { isUuid } from '@orbit/core';
import { sql } from 'drizzle-orm';

import type { Database } from './client.js';

/** Drizzle transaction tipi (`db.transaction` callback'inin aldığı `tx`). */
export type TenantTx = Parameters<Parameters<Database['transaction']>[0]>[0];
export type TenantTxConfig = NonNullable<Parameters<Database['transaction']>[1]>;

/** `db.tenant()` ya doğrudan tenant id ya da tenant id taşıyan bir bağlam (request ctx) alır. */
export type TenantRef = string | { tenantId: string };

export function resolveTenantId(ref: TenantRef): string {
  const tenantId = typeof ref === 'string' ? ref : ref?.tenantId;
  if (!isUuid(tenantId)) {
    throw new TypeError(`db.tenant(): tenantId must be a UUID, got ${JSON.stringify(tenantId)}`);
  }
  return tenantId;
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
 * Tenant-scoped transaction: `SET LOCAL app.tenant_id` eşdeğeri olan
 * `set_config('app.tenant_id', $1, true)` ile RLS bağlamını kurar ve callback'e Drizzle `tx` verir.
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
    return fn(tx);
  }, config);
}

/** Transaction içindeki aktif tenant (`app.tenant_id`); ayar yoksa `null`. Assert/log için. */
export async function currentTenantId(tx: TenantTx | Database): Promise<string | null> {
  const rows = (await tx.execute(
    sql`SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant_id`,
  )) as unknown as Array<{ tenant_id: string | null }>;
  return rows[0]?.tenant_id ?? null;
}
