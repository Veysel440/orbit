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
/** Sorgu çalıştırabilen ortak Drizzle tipi: hem havuz (`Database`) hem ham transaction (`DrizzleTx`). */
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
   * Tenant-scoped transaction: tx-yerel tenant GUC'u kurulur (yalnızca `tenant.ts` yazar — BL-10 taraması) ve
   * callback opak `TenantTx` tutamağını alır (Drizzle tx'e yalnızca infrastructure `drizzleTx()` ile erişir).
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
  /** Oturum GUC `statement_timeout` (ms; ADR-0005 E6: api 5 s, worker 30 s). Verilmezse sunucu varsayılanı (0 = sınırsız). */
  statementTimeoutMs?: number;
  /** Oturum GUC `idle_in_transaction_session_timeout` (ms; E6: 10 s) — açık kalan tx havuzu tüketmesin. */
  idleInTransactionTimeoutMs?: number;
}

/**
 * Havuzlu bağlantı oluşturur. Bkz. docs/adr/0002-multi-tenancy-rls.md.
 * Zaman aşımları bağlantı açılışında startup parametresi (GUC) olarak gönderilir (postgres.js `connection`), her
 * oturumda geçerli. Notlar: `0` postgres.js tarafından startup paketinden düşer (= sunucu varsayılanı, sınırsız);
 * **PgBouncer transaction modu** startup parametrelerini korumaz (`ignore_startup_parameters` ile sessizce düşer) —
 * pooler geldiğinde `withTenant`'taki `set_config` ifadesine `set_config('statement_timeout', …, true)` eklenir
 * (+0 RTT, tx-local) ve startup GUC'ları kaldırılır; `assertSessionTimeouts` bu kaymayı boot'ta yakalar.
 */
export function createDb(options: CreateDbOptions): DbConnection {
  const sql = postgres(options.url, {
    max: options.max ?? 10,
    connection: {
      application_name: options.applicationName ?? 'orbit',
      // postgres.js timestamptz'yi yalnızca ISO metinden doğru okur (SQL/German/Postgres DateStyle → yanlış gün /
      // Invalid Date; A7b db delta ölçümü) — DB/rol düzeyi ayardan bağımsız sabitlenir
      DateStyle: 'ISO, MDY',
      ...(options.statementTimeoutMs !== undefined
        ? { statement_timeout: options.statementTimeoutMs }
        : {}),
      ...(options.idleInTransactionTimeoutMs !== undefined
        ? { idle_in_transaction_session_timeout: options.idleInTransactionTimeoutMs }
        : {}),
    },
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

/**
 * Boot doğrulaması (db-specialist Adım 3): yapılandırılan `statement_timeout` gerçekten oturuma indi mi? Pooler/ops
 * değişikliğinde startup GUC'ları sessizce düşebilir; uyuşmazlıkta fırlatır (uygulama boot'ta durur).
 */
export async function assertSessionTimeouts(
  sql: Sql,
  expected: { statementTimeoutMs: number; idleInTransactionTimeoutMs: number },
): Promise<void> {
  const [row] = await sql<{ statement_timeout: string; idle: string }[]>`
    SELECT current_setting('statement_timeout') AS statement_timeout,
           current_setting('idle_in_transaction_session_timeout') AS idle`;
  const actual = {
    statementTimeoutMs: parseGucMs(row?.statement_timeout),
    idleInTransactionTimeoutMs: parseGucMs(row?.idle),
  };
  if (
    actual.statementTimeoutMs !== expected.statementTimeoutMs ||
    actual.idleInTransactionTimeoutMs !== expected.idleInTransactionTimeoutMs
  ) {
    throw new Error(
      `DB oturum zaman aşımları uygulanmadı (pooler startup parametrelerini düşürüyor olabilir): ` +
        `statement_timeout=${row?.statement_timeout ?? '?'} idle_in_transaction_session_timeout=${row?.idle ?? '?'}, ` +
        `beklenen ${expected.statementTimeoutMs}ms / ${expected.idleInTransactionTimeoutMs}ms`,
    );
  }
}

/** PG GUC süre metni → ms (`0`, `1500ms`, `5s`, `2min`, `1h`). */
export function parseGucMs(value: string | undefined): number | null {
  if (value === undefined) return null;
  const match = /^(\d+)\s*(ms|s|min|h|d)?$/.exec(value.trim());
  if (!match) return null;
  const n = Number(match[1]);
  switch (match[2]) {
    case 's':
      return n * 1000;
    case 'min':
      return n * 60_000;
    case 'h':
      return n * 3_600_000;
    case 'd':
      return n * 86_400_000;
    default:
      return n;
  }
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
