import { asDbInstant } from '@orbit/core';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { anyUuid, createdBefore, dbInstant, schema } from '../../src/index.js';

/**
 * A7b SQL yardımcıları: üretilen metin + parametreler (DB'siz). `anyUuid` regresyonu: şablondaki düz JS dizisi Drizzle'da
 * ayrı bind'lere açılıyordu (`ANY(($1, $2)::uuid[])` → PG 42846 / tek id'de 22P02) — dizi TEK parametre olmalı.
 */
const dialect = new PgDialect();
const render = (fragment: Parameters<PgDialect['sqlToQuery']>[0]) => dialect.sqlToQuery(fragment);
const { tenantMembers } = schema;

describe('anyUuid binds the id list as ONE array parameter', () => {
  it.each([
    ['one id', ['0199a000-0000-7000-8000-000000000001']],
    ['two ids', ['0199a000-0000-7000-8000-000000000001', '0199a000-0000-7000-8000-000000000002']],
  ])('%s → `= ANY($1::uuid[])` with params [ids]', (_name, ids) => {
    // Act
    const query = render(anyUuid(tenantMembers.userId, ids));

    // Assert
    expect(query.sql).toBe('"tenant_members"."user_id" = ANY($1::uuid[])');
    expect(query.params).toEqual([ids]);
  });
});

describe('dbInstant renders the canonical µs UTC text', () => {
  it('to_char(… AT TIME ZONE UTC) with microseconds and a Z suffix', () => {
    // Act
    const query = render(dbInstant(tenantMembers.createdAt));

    // Assert
    expect(query.sql).toBe(
      `to_char("tenant_members"."created_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    );
    expect(query.params).toEqual([]);
  });
});

describe('createdBefore', () => {
  it('a DbInstant compares in SQL through text → timestamptz (no JS Date)', () => {
    // Arrange
    const bound = asDbInstant('2026-10-01T00:00:00.000500Z');

    // Act
    const query = render(createdBefore(tenantMembers.createdAt, bound)!);

    // Assert
    expect(query.sql).toBe('"tenant_members"."created_at" < $1::text::timestamptz');
    expect(query.params).toEqual([bound]);
  });

  it("'tx_start' compares with now() (the transaction start) and binds nothing", () => {
    // Act
    const query = render(createdBefore(tenantMembers.createdAt, 'tx_start')!);

    // Assert
    expect(query.sql).toBe('"tenant_members"."created_at" < now()');
    expect(query.params).toEqual([]);
  });

  it('no bound → no condition', () => {
    expect(createdBefore(tenantMembers.createdAt, undefined)).toBeUndefined();
  });
});
