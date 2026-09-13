import type { PgDatabase } from 'drizzle-orm/pg-core';
import {
  drizzle,
  type PostgresJsDatabase,
  type PostgresJsQueryResultHKT,
} from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';

import * as schema from './schema/index.js';
import { withTenant, type TenantRef, type TenantTx, type TenantTxConfig } from './tenant.js';

export type Schema = typeof schema;
export type Database = PostgresJsDatabase<Schema>;
/** Sorgu çalıştırabilen ortak tip: hem havuz (`Database`) hem transaction (`TenantTx`). */
export type DbExecutor = PgDatabase<PostgresJsQueryResultHKT, Schema>;

export interface DbConnection {
  /**
   * Drizzle query builder (şema tipli). Tenant bağlamı TAŞIMAZ: RLS nedeniyle tenant tablolarında
   * boş küme görür. Uygulama kodu tenant verisi için yalnızca `tenant()` kullanır.
   */
  db: Database;
  /** Alt seviye postgres.js bağlantısı — raw SQL, health check. */
  sql: Sql;
  /**
   * Tenant-scoped transaction: `set_config('app.tenant_id', $1, true)` (= SET LOCAL) + Drizzle `tx`.
   * Bağlantı rolü RLS'i atlayabiliyorsa (superuser/BYPASSRLS) `RlsBypassRoleError` fırlatır.
   */
  tenant<T>(ref: TenantRef, fn: (tx: TenantTx) => Promise<T>, config?: TenantTxConfig): Promise<T>;
  close(): Promise<void>;
}

export interface CreateDbOptions {
  /** Uygulama rolü DSN'i (`orbit_app`). Migrator DSN'i buraya verilmez; verilirse tenant() reddeder. */
  url: string;
  /** Havuz boyutu (worker/api için ayrı ayarlanır). */
  max?: number;
  applicationName?: string;
}

/**
 * Havuzlu bağlantı oluşturur. Bkz. docs/adr/0002-multi-tenancy-rls.md.
 */
export function createDb(options: CreateDbOptions): DbConnection {
  const sql = postgres(options.url, {
    max: options.max ?? 10,
    connection: { application_name: options.applicationName ?? 'orbit' },
    // RLS `set_config` ile birlikte prepared statement'lar transaction pooler'da sorun çıkarabilir (PgBouncer tx mode)
    prepare: false,
    onnotice: () => undefined,
  });
  const db = drizzle(sql, { schema, casing: 'snake_case' });

  return {
    db,
    sql,
    tenant: (ref, fn, config) => withTenant(db, ref, fn, config),
    close: () => sql.end({ timeout: 5 }),
  };
}

/** Bağlantı sağlık kontrolü (readiness probe). */
export async function ping(sql: Sql): Promise<boolean> {
  try {
    const [row] = await sql<{ ok: number }[]>`SELECT 1 AS ok`;
    return row?.ok === 1;
  } catch {
    return false;
  }
}
