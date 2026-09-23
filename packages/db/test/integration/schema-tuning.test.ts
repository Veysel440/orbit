import { createHash } from 'node:crypto';

import { uuidv7 } from '@orbit/core';
import postgres, { type Sql, type TransactionSql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { resolveTestDbUrls } from './env.js';

/**
 * G2-a şema sözleşmesi — denetim bulguları BL-03 (jsonb btree 54000), BL-05 + BL-50 (churn reloptions),
 * BL-49 (`sessions_by_revoked` partial index). Davranış testleri `orbit_app` rolüyle ve tenant GUC'u ile
 * koşar (RLS aktif); migrator yalnızca temizlik içindir.
 *
 * Beklenen migration'lar: 0004_permission_grants_condition_hash, 0005_churn_reloptions, 0006_sessions_by_revoked.
 */

/** SQLSTATE kodunu hata zincirinde arar (postgres.js hataları `code` taşır). */
function pgCode(error: unknown): string | null {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

/** `pg_class.reloptions` → `{ fillfactor: '90', ... }` (tablo yoksa/seçenek yoksa boş nesne). */
async function reloptionsOf(sql: Sql, table: string): Promise<Record<string, string>> {
  const [row] = await sql<{ reloptions: string[] | null }[]>`
    SELECT c.reloptions
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ${table}`;
  const entries = (row?.reloptions ?? []).map((option): [string, string] => {
    const eq = option.indexOf('=');
    return eq === -1 ? [option, ''] : [option.slice(0, eq), option.slice(eq + 1)];
  });
  return Object.fromEntries(entries);
}

interface IndexInfo {
  columns: string[] | null;
  indisunique: boolean;
  indisvalid: boolean;
  indnullsnotdistinct: boolean;
  indexdef: string;
}

/** Ada göre index bilgisi: sütun adları (indkey sırasıyla), benzersizlik, geçerlilik, tanım metni. */
async function indexInfo(sql: Sql, indexName: string): Promise<IndexInfo | null> {
  const [row] = await sql<IndexInfo[]>`
    SELECT i.indisunique, i.indisvalid, i.indnullsnotdistinct,
           pg_get_indexdef(i.indexrelid) AS indexdef,
           (SELECT array_agg(a.attname ORDER BY k.ord)
              FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum) AS columns
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ${indexName}`;
  return row ?? null;
}

/** `GrantConditionsSchema` şekli (packages/contracts/src/authz.ts): klausüller VE ile bağlanır. */
type GrantConditions = Array<{ field: string; in: string[] }>;

/**
 * `@orbit/contracts` `CONDITION_MAX_BYTES` (BL-168) — burada elle tekrarlanıyor çünkü `@orbit/db` bilinçli
 * olarak contracts'a bağlı değil (paket yönü: db → core). Senkron testi ayrı kalem (BL-13).
 */
const CONDITION_MAX_BYTES = 16 * 1024;

/**
 * Deterministik ama sıkıştırılamaz değer (sha256 hex zinciri). Tekrarlı dolgu ('xxx…') kullanılamaz: btree,
 * index girdisini TOAST sıkıştırmasından geçirir → sıkışan koşul 2 704 B sınırına takılmaz ve BL-03 hiç
 * tetiklenmez.
 */
function entropicValue(seed: string, length: number): string {
  let out = '';
  for (let i = 0; out.length < length; i += 1) {
    out += createHash('sha256').update(`${seed}:${i}`).digest('hex');
  }
  return out.slice(0, length);
}

/**
 * Sözleşmenin izin verdiği en büyük koşul: 5 klausül × 50 değer, `CONDITION_MAX_BYTES` (16 KiB) sınırına
 * oturacak uzunlukta (BL-168 tavanı). Eski 5 × 50 × 200 (≈ 50 KB) zarfı artık sözleşme dışı — ama bu koşul
 * da btree'nin 2 704 B girdi sınırının kat kat üstünde, yani BL-03'ü aynen sınar.
 */
function maxCondition(salt: string): GrantConditions {
  const fields = [
    'priority',
    'issue_type',
    'status',
    'labels',
    'cf:0192b2f0-0000-7000-8000-000000000000',
  ];
  const valueLength = 55; // 5 × 50 × 55 + ayraçlar ≈ 15,3 KB < 16 KiB
  const condition = fields.map((field, clause) => ({
    field,
    in: Array.from({ length: 50 }, (_, value) =>
      entropicValue(`${salt}-${clause}-${value}`, valueLength),
    ),
  }));
  const bytes = Buffer.byteLength(JSON.stringify(condition), 'utf8');
  if (bytes > CONDITION_MAX_BYTES) throw new Error(`maxCondition ${bytes} B > sözleşme tavanı`);
  return condition;
}

describe('schema tuning (BL-03 / BL-05+BL-50 / BL-49)', () => {
  const urls = resolveTestDbUrls();
  let app: Sql;
  /** BYPASSRLS — yalnızca temizlik ve katalog okuması. */
  let migrator: Sql;
  const tenantId = uuidv7();
  const schemeIds: string[] = [];

  /** Tenant GUC'lu tek transaction: uygulamanın gerçek yazma yolu (RLS açık). */
  const asTenant = <T>(fn: (tx: TransactionSql) => Promise<T>): Promise<T> =>
    app.begin(async (tx) => {
      await tx`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      return fn(tx);
    }) as Promise<T>;

  /** Testin kendi scheme'i: grant benzersizlik kısıtı testler arasında çakışmasın. */
  const newScheme = async (): Promise<string> => {
    const id = uuidv7();
    await asTenant(
      (tx) =>
        tx`INSERT INTO permission_schemes (id, tenant_id, name) VALUES (${id}, ${tenantId}, ${`scheme-${id.slice(-8)}`})`,
    );
    schemeIds.push(id);
    return id;
  };

  const insertGrant = (
    tx: TransactionSql,
    schemeId: string,
    condition: GrantConditions,
    overrides: { granteeType?: string; granteeId?: string | null } = {},
  ) =>
    tx`
      INSERT INTO permission_grants (id, tenant_id, scheme_id, permission, grantee_type, grantee_id, condition)
      VALUES (${uuidv7()}, ${tenantId}, ${schemeId}, 'issue.edit',
              ${overrides.granteeType ?? 'user'},
              ${overrides.granteeId === undefined ? uuidv7() : overrides.granteeId},
              ${tx.json(condition)})`;

  beforeAll(async () => {
    app = postgres(urls.app, { max: 2, onnotice: () => undefined });
    migrator = postgres(urls.migrator, { max: 1, onnotice: () => undefined });
    await app`INSERT INTO tenants (id, slug, name) VALUES (${tenantId}, ${`st-${tenantId.slice(-12)}`}, 'schema tuning')`;
  });

  afterAll(async () => {
    await migrator`DELETE FROM permission_grants WHERE tenant_id = ${tenantId}`;
    await migrator`DELETE FROM permission_schemes WHERE tenant_id = ${tenantId}`;
    await migrator`DELETE FROM tenants WHERE id = ${tenantId}`;
    await app.end({ timeout: 5 });
    await migrator.end({ timeout: 5 });
  });

  // ---------- BL-03: koşul hash'i + benzersizlik kısıtı ----------

  it('permission_grants.condition_hash is a generated-always bytea column derived with sha256 (BL-169)', async () => {
    // Act
    const [column] = await app<
      { data_type: string; is_generated: string; generation_expression: string | null }[]
    >`
      SELECT data_type, is_generated, generation_expression
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'permission_grants' AND column_name = 'condition_hash'`;

    // Assert
    expect(column).toBeDefined();
    expect(column?.data_type).toBe('bytea');
    expect(column?.is_generated).toBe('ALWAYS');
    expect(column?.generation_expression).toMatch(/sha256/i);
    // `convert_to(…, 'UTF8')` stable → generated sütunda kabul edilmez; cast biçimi immutable
    expect(column?.generation_expression).not.toMatch(/convert_to/i);
  });

  it('permission_grants_unique indexes condition_hash instead of condition, keeping its name and NULLS NOT DISTINCT', async () => {
    // Act
    const index = await indexInfo(app, 'permission_grants_unique');

    // Assert
    expect(index).not.toBeNull();
    expect(index?.columns).toEqual([
      'tenant_id',
      'scheme_id',
      'permission',
      'grantee_type',
      'grantee_id',
      'condition_hash',
    ]);
    expect(index?.indisunique).toBe(true);
    expect(index?.indnullsnotdistinct).toBe(true);
    expect(index?.indisvalid).toBe(true);
  });

  it('a contract-maximum condition (16 KiB envelope, far above the 2704 B btree limit) can be inserted', async () => {
    // Arrange
    const schemeId = await newScheme();

    // Act
    const inserted = await asTenant((tx) =>
      insertGrant(tx, schemeId, maxCondition('max')).then(() => 'ok' as const),
    ).catch((error: unknown) => pgCode(error));

    // Assert — bugün '54000' (index row size … exceeds btree maximum 2704)
    expect(inserted).toBe('ok');
  });

  it('the same maximum condition twice violates permission_grants_unique (23505)', async () => {
    // Arrange
    const schemeId = await newScheme();
    const condition = maxCondition('dup');
    const granteeId = uuidv7();
    const first = await asTenant((tx) => insertGrant(tx, schemeId, condition, { granteeId }))
      .then(() => null)
      .catch((error: unknown) => pgCode(error));

    // Act
    const second = await asTenant((tx) => insertGrant(tx, schemeId, condition, { granteeId }))
      .then(() => null)
      .catch((error: unknown) => pgCode(error));

    // Assert — ilk yazım geçmeli (BL-03 öncesi 54000), ikincisi benzersizlikten dönmeli
    expect({ first, second }).toEqual({ first: null, second: '23505' });
  });

  it('the same condition written with a different key order still collides (jsonb normalisation)', async () => {
    // Arrange: aynı koşul, klausül nesnelerinin anahtarları ters sırada yazılmış
    const schemeId = await newScheme();
    const condition = maxCondition('keyorder');
    const reordered = condition.map((clause) => ({ in: clause.in, field: clause.field }));
    const granteeId = uuidv7();
    const first = await asTenant((tx) => insertGrant(tx, schemeId, condition, { granteeId }))
      .then(() => null)
      .catch((error: unknown) => pgCode(error));

    // Act
    const second = await asTenant((tx) =>
      insertGrant(tx, schemeId, reordered as GrantConditions, { granteeId }),
    )
      .then(() => null)
      .catch((error: unknown) => pgCode(error));

    // Assert — hash jsonb'nin kanonik metninden üretilmeli (anahtar sırası fark yaratmaz)
    expect({ first, second }).toEqual({ first: null, second: '23505' });
  });

  it('two identical grants with grantee_id NULL collide as well (NULLS NOT DISTINCT)', async () => {
    // Arrange
    const schemeId = await newScheme();
    const condition: GrantConditions = [];
    await asTenant((tx) =>
      insertGrant(tx, schemeId, condition, {
        granteeType: 'anyone_logged_in',
        granteeId: null,
      }),
    );

    // Act
    const code = await asTenant((tx) =>
      insertGrant(tx, schemeId, condition, { granteeType: 'anyone_logged_in', granteeId: null }),
    )
      .then(() => null)
      .catch((error: unknown) => pgCode(error));

    // Assert
    expect(code).toBe('23505');
  });

  it('two maximum conditions differing in a single value are both accepted', async () => {
    // Arrange
    const schemeId = await newScheme();
    const granteeId = uuidv7();
    const first = await asTenant((tx) =>
      insertGrant(tx, schemeId, maxCondition('a'), { granteeId }),
    )
      .then(() => null)
      .catch((error: unknown) => pgCode(error));

    // Act
    const second = await asTenant((tx) =>
      insertGrant(tx, schemeId, maxCondition('b'), { granteeId }),
    )
      .then(() => null)
      .catch((error: unknown) => pgCode(error));
    const [row] = await asTenant(
      (tx) =>
        tx<
          { count: number }[]
        >`SELECT count(*)::int AS count FROM permission_grants WHERE scheme_id = ${schemeId}`,
    );

    // Assert
    expect({ first, second, stored: row?.count }).toEqual({
      first: null,
      second: null,
      stored: 2,
    });
  });

  it('ON CONFLICT (…, condition_hash) DO NOTHING is inferable and the second call inserts nothing', async () => {
    // Arrange
    const schemeId = await newScheme();
    const condition = maxCondition('onconflict-columns');
    const granteeId = uuidv7();
    const upsert = (tx: TransactionSql) =>
      tx`
        INSERT INTO permission_grants (id, tenant_id, scheme_id, permission, grantee_type, grantee_id, condition)
        VALUES (${uuidv7()}, ${tenantId}, ${schemeId}, 'issue.edit', 'user', ${granteeId}, ${tx.json(condition)})
        ON CONFLICT (tenant_id, scheme_id, permission, grantee_type, grantee_id, condition_hash) DO NOTHING
        RETURNING id`;

    // Act
    const first = await asTenant(upsert)
      .then((rows) => rows.length)
      .catch((error: unknown) => pgCode(error));
    const second = await asTenant(upsert)
      .then((rows) => rows.length)
      .catch((error: unknown) => pgCode(error));

    // Assert — 42P10 (infer edilemeyen ON CONFLICT) ya da 42703 (sütun yok) olmamalı
    expect(first).toBe(1);
    expect(second).toBe(0);
  });

  it('ON CONFLICT ON CONSTRAINT permission_grants_unique DO NOTHING keeps working (name unchanged)', async () => {
    // Arrange
    const schemeId = await newScheme();
    const condition = maxCondition('onconflict-constraint');
    const granteeId = uuidv7();
    const upsert = (tx: TransactionSql) =>
      tx`
        INSERT INTO permission_grants (id, tenant_id, scheme_id, permission, grantee_type, grantee_id, condition)
        VALUES (${uuidv7()}, ${tenantId}, ${schemeId}, 'issue.edit', 'user', ${granteeId}, ${tx.json(condition)})
        ON CONFLICT ON CONSTRAINT permission_grants_unique DO NOTHING
        RETURNING id`;

    // Act
    const first = await asTenant(upsert)
      .then((rows) => rows.length)
      .catch((error: unknown) => pgCode(error));
    const second = await asTenant(upsert)
      .then((rows) => rows.length)
      .catch((error: unknown) => pgCode(error));

    // Assert
    expect(first).toBe(1);
    expect(second).toBe(0);
  });

  // ---------- BL-05 + BL-50: churn tablolarının reloptions'ı ----------

  it('sessions and api_tokens are tuned for HOT updates (fillfactor=90)', async () => {
    // Act
    const sessions = await reloptionsOf(app, 'sessions');
    const apiTokens = await reloptionsOf(app, 'api_tokens');

    // Assert
    expect(sessions['fillfactor']).toBe('90');
    expect(apiTokens['fillfactor']).toBe('90');
  });

  it('outbox_events has an aggressive autovacuum threshold (scale 0.01 / threshold 1000 / analyze 0.02)', async () => {
    // Act
    const options = await reloptionsOf(app, 'outbox_events');

    // Assert
    expect(options['autovacuum_vacuum_scale_factor']).toBe('0.01');
    expect(options['autovacuum_vacuum_threshold']).toBe('1000');
    expect(options['autovacuum_analyze_scale_factor']).toBe('0.02');
  });

  // Değerler migration'da ölçümle seçildi (0005 başlığı): yazım hatası testten geçmesin diye tek tek assert edilir.
  it.each([
    [
      'processed_events',
      {
        autovacuum_vacuum_insert_scale_factor: '0.05',
        autovacuum_vacuum_insert_threshold: '1000',
        autovacuum_analyze_scale_factor: '0.02',
      },
    ],
    [
      'sessions',
      { autovacuum_vacuum_scale_factor: '0.02', autovacuum_analyze_scale_factor: '0.05' },
    ],
  ])('%s carries exactly the autovacuum reloptions the migration sets', async (table, expected) => {
    // Act
    const options = await reloptionsOf(app, table);

    // Assert
    const autovacuum = Object.fromEntries(
      Object.entries(options).filter(([key]) => key.startsWith('autovacuum_')),
    );
    expect(autovacuum).toEqual(expected);
  });

  it('outbox_events keeps its default fillfactor: the published_at update can never be HOT (partial index predicate), so the +10% heap would buy nothing', async () => {
    // Act
    const options = await reloptionsOf(app, 'outbox_events');

    // Assert
    expect(options['fillfactor']).toBeUndefined();
    expect(options['autovacuum_vacuum_cost_delay']).toBe('1');
  });

  // ---------- BL-49: iptal dalının index'i ----------

  it('sessions_by_revoked is a valid partial index on (tenant_id, revoked_at) WHERE revoked_at IS NOT NULL', async () => {
    // Act
    const index = await indexInfo(app, 'sessions_by_revoked');

    // Assert
    expect(index).not.toBeNull();
    expect(index?.columns).toEqual(['tenant_id', 'revoked_at']);
    expect(index?.indexdef).toMatch(/WHERE \(revoked_at IS NOT NULL\)/);
    expect(index?.indisvalid).toBe(true);
  });

  it('the condition size backstop (BL-168) rejects a row that bypasses the contract cap with 23514', async () => {
    // Arrange — sözleşmeyi atlayan yol (scheme kopyalama `insertMany`, elle SQL): 24 KiB üstü jsonb
    const schemeId = await newScheme();
    const huge: GrantConditions = [
      {
        field: 'labels',
        in: Array.from({ length: 50 }, (_, i) => entropicValue(`huge-${i}`, 600)),
      },
    ];

    // Act
    const state = await asTenant((tx) =>
      insertGrant(tx, schemeId, huge).then(() => 'ok' as const),
    ).catch((error: unknown) => pgCode(error));

    // Assert — hassas tavan contracts'ta (16 KiB); bu kısıt yalnızca kaba son hat
    expect(state).toBe('23514');
  });

  // BL-169 regresyonu: `condition::text::bytea` bir I/O cast'tir (byteain metni bytea-escape formatı olarak
  // ayrıştırır) → jsonb'nin ters bölülü kaçışları 22P02 verirdi. Hash ifadesi ters bölüleri ikiler.
  it.each([
    ['double quote', 'a"b'],
    ['newline', 'a\nb'],
    ['carriage return', 'a\rb'],
    ['tab', 'a\tb'],
    ['backspace', 'a\b'],
    ['backslash', 'a\\b'],
    ['backslash before quote', 'a\\"b'],
    ['multi-byte utf-8', 'şğ-😀'],
  ])('a condition value containing %s is hashable and unique (BL-169)', async (_label, value) => {
    // Arrange
    const schemeId = await newScheme();
    const condition: GrantConditions = [{ field: 'labels', in: [value] }];
    const granteeId = uuidv7();

    // Act
    const first = await asTenant((tx) => insertGrant(tx, schemeId, condition, { granteeId }))
      .then(() => null)
      .catch((error: unknown) => pgCode(error));
    const second = await asTenant((tx) => insertGrant(tx, schemeId, condition, { granteeId }))
      .then(() => null)
      .catch((error: unknown) => pgCode(error));

    // Assert — ilk yazım geçer (22P02 YOK), ikincisi hash üzerinden benzersizliğe takılır
    expect({ first, second }).toEqual({ first: null, second: '23505' });
  });

  it('values that differ only in an escaped character hash differently (BL-169)', async () => {
    // Arrange
    const schemeId = await newScheme();
    const granteeId = uuidv7();

    // Act — `a"b` ile `a\"b` farklı koşullardır
    const first = await asTenant((tx) =>
      insertGrant(tx, schemeId, [{ field: 'labels', in: ['a"b'] }], { granteeId }),
    )
      .then(() => null)
      .catch((error: unknown) => pgCode(error));
    const second = await asTenant((tx) =>
      insertGrant(tx, schemeId, [{ field: 'labels', in: ['a\\"b'] }], { granteeId }),
    )
      .then(() => null)
      .catch((error: unknown) => pgCode(error));

    // Assert — ikisi de yazılır (çarpışma yok)
    expect({ first, second }).toEqual({ first: null, second: null });
  });
});
