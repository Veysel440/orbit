import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';

import * as schema from './schema/index.js';

export type Schema = typeof schema;
export type Database = PostgresJsDatabase<Schema>;

export interface DbConnection {
  /** Drizzle query builder (şema tipli). */
  db: Database;
  /** Alt seviye postgres.js bağlantısı — migration ve raw SQL için. */
  sql: Sql;
  close(): Promise<void>;
}

export interface CreateDbOptions {
  url: string;
  /** Havuz boyutu (worker/api için ayrı ayarlanır). */
  max?: number;
  applicationName?: string;
}

/**
 * Havuzlu bağlantı oluşturur. Tenant bağlamı taşımaz — uygulama kodu bunu doğrudan DEĞİL,
 * P0.2'de eklenecek `db.tenant(tenantId, fn)` (transaction + `SET LOCAL app.tenant_id`) üzerinden kullanır.
 * Bkz. docs/adr/0002-multi-tenancy-rls.md.
 */
export function createDb(options: CreateDbOptions): DbConnection {
  const sql = postgres(options.url, {
    max: options.max ?? 10,
    connection: { application_name: options.applicationName ?? 'orbit' },
    // RLS `SET LOCAL` ile birlikte prepared statement'lar transaction pooler'da sorun çıkarabilir (PgBouncer tx mode)
    prepare: false,
    onnotice: () => undefined,
  });
  const db = drizzle(sql, { schema, casing: 'snake_case' });

  return {
    db,
    sql,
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
