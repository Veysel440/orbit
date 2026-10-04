import type { DbBound, DbInstant } from '@orbit/core';
import { sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/**
 * `col = ANY($1::uuid[])` — tek dizi parametresi. Drizzle `inArray` N bind'lik `IN ($2…$N+1)` üretir; N = 5 000'de istemci
 * tarafı ~4× yavaş (A7b ölçümü: 87,5 → 21,8 ms). Boş liste çağıranın işi (sorgu atılmaz).
 */
export function anyUuid(column: AnyPgColumn, ids: readonly string[]): SQL {
  // `sql.param`: şablondaki düz JS dizisi Drizzle'da ayrı bind'lere açılır (`ANY(($2, $3)::uuid[])` → 42846) — tek dizi
  // parametresi olarak geçmeli
  return sql`${column} = ANY(${sql.param([...ids])}::uuid[])`;
}

/**
 * timestamptz → kanonik µs UTC metni (`DbInstant`, A7b S2): oturumun DateStyle/TimeZone ayarından bağımsız; geri
 * `::text::timestamptz` ile kayıpsız döner. Uzlaştırma sınırı bu metinle SQL'de karşılaştırılır.
 */
export function dbInstant(column: AnyPgColumn): SQL<DbInstant> {
  return sql<DbInstant>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/**
 * `col < $1::text::timestamptz` ya da `'tx_start'` → `col < now()` (bu tx'in başlangıcı); sınır yoksa koşul yok
 * (`and()` içinde `undefined` yok sayılır).
 */
export function createdBefore(column: AnyPgColumn, before: DbBound | undefined): SQL | undefined {
  if (before === undefined) return undefined;
  return before === 'tx_start'
    ? sql`${column} < now()`
    : sql`${column} < ${before}::text::timestamptz`;
}
