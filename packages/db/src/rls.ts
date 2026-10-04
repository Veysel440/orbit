import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Sql } from 'postgres';

/** `packages/db/rls.sql` — tek doğruluk kaynağı; migration'lar ve testler aynı metni kullanır. */
export const RLS_TEMPLATE_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'rls.sql');

export const TENANT_POLICY_NAME = 'tenant_isolation';

/**
 * `rls.sql` şablonunun USING / WITH CHECK ifadesinin PG 16 deparse'ı (`pg_get_expr`). db:check-rls policy'yi
 * yalnızca adıyla değil GÖVDESİYLE doğrular (BL-08, K-04). PG yükseltmesi deparse'ı değiştirirse
 * `roles-and-rls.test.ts` "version lock" testi yüksek sesle kırılır — sabit o zaman güncellenir.
 */
export const TENANT_POLICY_EXPR =
  "(tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid)";
export const APP_ROLE = 'orbit_app';
export const MIGRATOR_ROLE = 'orbit_migrator';

const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;

/** Şablondaki `<table>` yer tutucusunu tablo adıyla değiştirir (yalnızca güvenli tanımlayıcılar). */
export function renderRlsTemplate(table: string): string {
  if (!IDENTIFIER_RE.test(table)) {
    throw new TypeError(`renderRlsTemplate: unsafe table identifier ${JSON.stringify(table)}`);
  }
  return readFileSync(RLS_TEMPLATE_PATH, 'utf8').replaceAll('<table>', table);
}

export interface RlsTableReport {
  table: string;
  /** Rapor nesnesinin türü: tablo (varsayılan) ya da RLS'i atlatan yol (view / materialized view / fonksiyon). */
  kind?: 'table' | 'view' | 'materialized view' | 'function';
  owner: string;
  hasTenantColumn: boolean;
  rowSecurity: boolean;
  forceRowSecurity: boolean;
  hasTenantPolicy: boolean;
  appCanSelect: boolean;
  /**
   * Tablo RLS izin listesindeyse gerekçesi. İzinli tablo "ihlal" sayılmaz ama rapordan da düşmez:
   * db:check-rls onu "izinli" satırı olarak gerekçesiyle basar. Sahiplik kuralı yine uygulanır.
   */
  allowlisted?: { reason: string };
  /**
   * Tablo `APPEND_ONLY_TABLES`'taysa gerekçesi: uygulama rolünde UPDATE (tablo ya da sütun), DELETE ve TRIGGER yok;
   * tabloda satırı silen/değiştiren cascade FK eylemi yok. (`MIGRATOR_ONLY_TABLES` raporda işaretlenmez — bilinçli: o
   * tablolar zaten izin listesinde gerekçeli; ihlal problem olarak görünür.)
   */
  appendOnly?: { reason: string };
  problems: string[];
}

/** Tablo adı → RLS'siz olma gerekçesi. Gerekçesiz izin verilmez. */
export type RlsAllowlist = Readonly<Record<string, string>>;

export interface RlsCoverageOptions {
  /**
   * RLS'e tabi olmayan tablolar ve gerekçeleri. Dizi verilirse gerekçe "no reason given" olur
   * (yalnızca test/geçici kullanım için); üretim listesi DEFAULT_RLS_ALLOWLIST'tir.
   */
  allow?: RlsAllowlist | readonly string[];
  schema?: string;
}

/**
 * RLS'siz kalmasına izin verilen tablolar — her biri ADR'de gerekçelendirilir. Yeni bir istisna eklemek
 * = buraya gerekçe yazmak + ADR-0002'ye not düşmek.
 */
export const DEFAULT_RLS_ALLOWLIST: RlsAllowlist = {
  schema_migrations:
    'migration defteri; tenant verisi içermez, yalnızca orbit_migrator okur/yazar (orbit_app hakkı yok)',
  outbox_events:
    'transactional outbox (ADR-0003): relay tüm tenantların yayınlanmamış satırlarını TEK sorguda okumak zorunda ' +
    've orbit_app rolünün BYPASSRLS yetkisi yok. Telafi: tenant_id DEFAULT = app.tenant_id GUC (bağlam yoksa NOT NULL hatası), ' +
    'outbox_events_tenant_guard trigger (INSERT: tenant eşleşmeli; UPDATE: yalnızca published_at), ' +
    'sütun bazlı GRANT (orbit_app: SELECT, INSERT, UPDATE(published_at); DELETE yok). Yalnızca packages/db/src/outbox.ts dokunur.',
  tenants:
    'kiracı kaydı (ADR-0002 §1, ADR-0005): tenant_id sütunu yok — kiracının kendisidir; slug ile login ÖNCESİ ' +
    '(tenant bağlamı yokken) okunur. Telafi: orbit_app DELETE hakkı yok, yalnızca @orbit/identity infrastructure dokunur ' +
    '(kaynak taraması testi module-table-ownership + security-reviewer); silme akışı v2 (migrator).',
  users:
    'global kullanıcı (ADR-0002 §1): bir kullanıcı birden çok tenantta üye olabilir; tenant verisine erişim ' +
    'tenant_members join ile ve yalnızca @orbit/identity public API üzerinden. Telafi: orbit_app DELETE hakkı yok, ' +
    'e-posta dışında PII yok, kaynak taraması testi (module-table-ownership).',
  user_identities:
    'OIDC (issuer, subject) → kullanıcı bağlantısı (ADR-0005): "bir IdP öznesi = tam bir kullanıcı" yalnızca global ' +
    'tabloda garanti edilir; login öncesi (tenant bağlamı yokken) okunur. Telafi: orbit_app DELETE hakkı yok, yalnızca ' +
    '@orbit/identity dokunur.',
};

/**
 * Uygulama rolünün yalnızca okuyup ekleyebildiği defter tabloları (BL-18): `orbit_app`'te UPDATE (tablo düzeyinde ya da
 * herhangi bir sütunda), DELETE ya da TRIGGER varsa ya da tabloda satırı silen/değiştiren cascade FK eylemi varsa
 * (RI eylemi sahibin haklarıyla, RLS ve hak denetimi dışında koşar) db:check-rls ihlal verir. Satır kilidi
 * (`FOR KEY SHARE`/`FOR UPDATE`) de UPDATE hakkı ister — listedeki tablo uygulamadan kilitlenmez. Temizlik (retention,
 * BG-76) uygulama rolüyle değil, ayrı bir rol ya da sahibin (migrator) yaptığı bir işle yapılır; SECURITY DEFINER
 * fonksiyonu yasak olduğundan o yol yok. Rol üyeliği (`SET ROLE`) `has_*_privilege`'te görünmez — `orbit_app`'in üyeliği
 * olmadığı roles-and-rls'te pinli (BG-06 kalan kör noktaları: DML'li view, rule).
 */
export const APPEND_ONLY_TABLES: Readonly<Record<string, string>> = {
  processed_events:
    'idempotent consumer defteri (ADR-0003): tek yazıcı markProcessed (INSERT … ON CONFLICT DO NOTHING); ' +
    'silinen ya da değişen satır en-az-bir-kez teslimatta yan etkiyi yineler',
};

/**
 * Uygulama rolünün HİÇBİR hakkı olmaması gereken tablolar (tablo ya da sütun düzeyi). `schema_migrations`: BL-177
 * checksum defteri — `orbit_app` `checksum`'ı NULL'layıp ilk görüşte kaydı yeniden tetikleyebilir ya da sürüm satırını
 * silip eski bir migration'ı yeniden koşturabilirdi (A7a review, sec LOW-4).
 */
export const MIGRATOR_ONLY_TABLES: Readonly<Record<string, string>> = {
  schema_migrations:
    'migration defteri ve BL-177 checksum kaydı: yalnızca orbit_migrator okur/yazar; uygulama hakkı kaydın bütünlüğünü bozar',
};

/** Tablo adı → gerekçe listeleri; `tableReport`'un kuralları (testte enjekte edilebilir). */
export interface TableRules {
  allow: RlsAllowlist;
  appendOnly: Readonly<Record<string, string>>;
  migratorOnly: Readonly<Record<string, string>>;
}

/** Üretim kural seti — tek kaynak: `checkRlsCoverage` (yalnızca izin listesini seçeneklerden değiştirir) ve `tableReport` varsayılanı. */
export const DEFAULT_TABLE_RULES: TableRules = {
  allow: DEFAULT_RLS_ALLOWLIST,
  appendOnly: APPEND_ONLY_TABLES,
  migratorOnly: MIGRATOR_ONLY_TABLES,
};

export function normalizeAllowlist(
  allow: RlsAllowlist | readonly string[] | undefined,
): RlsAllowlist {
  if (allow === undefined) return DEFAULT_RLS_ALLOWLIST;
  if (Array.isArray(allow)) {
    return Object.fromEntries((allow as readonly string[]).map((t) => [t, 'no reason given']));
  }
  return allow as RlsAllowlist;
}

/** `checkRlsCoverage` katalog satırı (yalnızca `tableReport` ve testi için dışa açık; `src/index.ts` export etmez). */
export interface CoverageRow {
  table: string;
  owner: string;
  has_tenant_column: boolean;
  row_security: boolean;
  force_row_security: boolean;
  has_tenant_policy: boolean;
  app_can_select: boolean;
  app_can_truncate: boolean;
  app_can_update_any: boolean;
  app_can_delete: boolean;
  app_can_trigger: boolean;
  /** Tablo ya da sütun düzeyinde herhangi bir hak. */
  app_has_any: boolean;
  /** Tabloda satırı silen/değiştiren ON DELETE/UPDATE CASCADE · SET NULL · SET DEFAULT FK eylemi. */
  fk_rewrites_rows: boolean;
  policy_cmd: string | null;
  policy_permissive: boolean | null;
  policy_using: string | null;
  policy_check: string | null;
  extra_permissive: string[] | null;
}

/**
 * `public` şemasındaki her tabloyu RLS sözleşmesine göre denetler (M7 kabul kriteri: CI'da policy'siz tablo → fail).
 * Katalog okuması olduğu için uygulama rolüyle de çalışır. İzinli tablolar raporda kalır (gerekçeli), ihlal sayılmaz.
 */
export async function checkRlsCoverage(
  sql: Sql,
  options: RlsCoverageOptions = {},
): Promise<RlsTableReport[]> {
  const rules: TableRules = { ...DEFAULT_TABLE_RULES, allow: normalizeAllowlist(options.allow) };
  const schema = options.schema ?? 'public';

  const rows = await sql<CoverageRow[]>`
    SELECT
      c.relname                                   AS table,
      pg_get_userbyid(c.relowner)                 AS owner,
      EXISTS (
        SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnum > 0 AND NOT a.attisdropped
      )                                           AS has_tenant_column,
      c.relrowsecurity                            AS row_security,
      c.relforcerowsecurity                       AS force_row_security,
      tp.polname IS NOT NULL                      AS has_tenant_policy,
      has_table_privilege(${APP_ROLE}, c.oid, 'SELECT') AS app_can_select,
      has_table_privilege(${APP_ROLE}, c.oid, 'TRUNCATE') AS app_can_truncate,
      -- tablo düzeyi UPDATE her sütunu kapsar; sütun düzeyi GRANT yalnızca bu fonksiyonda görünür
      has_any_column_privilege(${APP_ROLE}, c.oid, 'UPDATE') AS app_can_update_any,
      has_table_privilege(${APP_ROLE}, c.oid, 'DELETE') AS app_can_delete,
      has_table_privilege(${APP_ROLE}, c.oid, 'TRIGGER') AS app_can_trigger,
      (has_table_privilege(${APP_ROLE}, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
        OR has_any_column_privilege(${APP_ROLE}, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')) AS app_has_any,
      -- PG17+: tablo hak listesine MAINTAIN eklenmeli (PG16'da bu ad tanınmaz → şimdi yazılamaz; PG18 geçiş notu)
      EXISTS (
        SELECT 1 FROM pg_constraint k
        WHERE k.conrelid = c.oid AND k.contype = 'f'
          AND (k.confdeltype IN ('c', 'n', 'd') OR k.confupdtype IN ('c', 'n', 'd'))
      )                                           AS fk_rewrites_rows,
      tp.polcmd::text                           AS policy_cmd,
      tp.polpermissive                            AS policy_permissive,
      pg_get_expr(tp.polqual, tp.polrelid)        AS policy_using,
      pg_get_expr(tp.polwithcheck, tp.polrelid)   AS policy_check,
      (
        SELECT array_agg(x.polname::text ORDER BY x.polname)
        FROM pg_policy x
        WHERE x.polrelid = c.oid AND x.polname <> ${TENANT_POLICY_NAME} AND x.polpermissive
      )                                           AS extra_permissive
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_policy tp ON tp.polrelid = c.oid AND tp.polname = ${TENANT_POLICY_NAME}
    WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p')
    ORDER BY c.relname
  `;

  return [...rows.map((row) => tableReport(row, rules)), ...(await bypassPaths(sql, schema))];
}

/**
 * Saf: katalog satırı → rapor (`policyBodyProblems` gibi; DB'siz test edilir). Hak kuralları (sahiplik, TRUNCATE,
 * yalnızca-ekleme, yalnızca-migrator) izin listesindeki tablolara da uygulanır; RLS kuralları yalnızca izinsizlere.
 */
export function tableReport(
  row: CoverageRow,
  rules: TableRules = DEFAULT_TABLE_RULES,
): RlsTableReport {
  const reason = rules.allow[row.table];
  const appendOnly = rules.appendOnly[row.table];
  const problems: string[] = [];
  // Sahiplik kuralı istisnasızdır: uygulama rolü hiçbir tablonun sahibi olamaz
  if (row.owner === APP_ROLE) problems.push(`owned by application role "${APP_ROLE}"`);
  // TRUNCATE RLS'e tabi değil: izinli tablolar dahil uygulama rolünde hiç olmamalı (A1 review)
  if (row.app_can_truncate) problems.push(`"${APP_ROLE}" has TRUNCATE (not subject to RLS)`);
  if (appendOnly !== undefined) problems.push(...appendOnlyProblems(row));
  if (rules.migratorOnly[row.table] !== undefined && row.app_has_any) {
    problems.push(`"${APP_ROLE}" has privileges on ${row.table} (migrator-only table)`);
  }
  if (reason === undefined) {
    if (!row.has_tenant_column) problems.push('missing tenant_id column');
    if (!row.row_security) problems.push('row level security not enabled');
    if (!row.force_row_security) problems.push('row level security not forced');
    if (!row.has_tenant_policy) problems.push(`missing "${TENANT_POLICY_NAME}" policy`);
    else problems.push(...policyBodyProblems(row));
    if (!row.app_can_select) problems.push(`"${APP_ROLE}" has no SELECT grant`);
  }
  const report: RlsTableReport = {
    table: row.table,
    owner: row.owner,
    hasTenantColumn: row.has_tenant_column,
    rowSecurity: row.row_security,
    forceRowSecurity: row.force_row_security,
    hasTenantPolicy: row.has_tenant_policy,
    appCanSelect: row.app_can_select,
    problems,
  };
  if (reason !== undefined) report.allowlisted = { reason };
  if (appendOnly !== undefined) report.appendOnly = { reason: appendOnly };
  return report;
}

/** Yalnızca-ekleme defteri (BL-18): satırı değiştirebilen/silebilen her yol problemdir. */
function appendOnlyProblems(row: CoverageRow): string[] {
  const problems: string[] = [];
  if (row.app_can_update_any) problems.push(`"${APP_ROLE}" has UPDATE on append-only table`);
  if (row.app_can_delete) problems.push(`"${APP_ROLE}" has DELETE on append-only table`);
  if (row.app_can_trigger) problems.push(`"${APP_ROLE}" has TRIGGER on append-only table`);
  if (row.fk_rewrites_rows) {
    problems.push(
      'append-only table has a cascading / set-null foreign key (the RI action runs as the owner, outside RLS and privileges)',
    );
  }
  return problems;
}

interface BypassRow {
  name: string;
  owner: string;
  kind: 'v' | 'm' | 'f';
}

/**
 * Policy'nin YANINDAN RLS'i atlatan yollar (A1 review, security MEDIUM-3): uygulama rolünün okuyabildiği
 * `security_invoker`'sız view (sahibinin — BYPASSRLS migrator — haklarıyla değerlendirilir), materialized view (RLS
 * hiç yok) ve HER SECURITY DEFINER fonksiyon (packages/db/CLAUDE.md koşulsuz yasak; trigger olarak bağlanan fonksiyon
 * EXECUTE hakkı denetlenmeden sahibinin haklarıyla koşar).
 */
async function bypassPaths(sql: Sql, schema: string): Promise<RlsTableReport[]> {
  const rows = await sql<BypassRow[]>`
    SELECT c.relname AS name, pg_get_userbyid(c.relowner) AS owner, c.relkind::text AS kind
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema} AND c.relkind IN ('v', 'm')
      AND has_table_privilege(${APP_ROLE}, c.oid, 'SELECT')
      AND NOT (c.relkind = 'v' AND coalesce(c.reloptions, '{}') @> ARRAY['security_invoker=true'])
    UNION ALL
    SELECT p.proname, pg_get_userbyid(p.proowner), 'f'
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = ${schema} AND p.prosecdef
    ORDER BY 1
  `;
  return rows.map((row) => {
    const kind = row.kind === 'v' ? 'view' : row.kind === 'm' ? 'materialized view' : 'function';
    const problem =
      kind === 'view'
        ? `view readable by "${APP_ROLE}" without security_invoker (evaluated with the owner's rights)`
        : kind === 'materialized view'
          ? `materialized view readable by "${APP_ROLE}" (materialized views have no RLS)`
          : `SECURITY DEFINER function (runs with the owner's rights; trigger functions skip the EXECUTE check)`;
    return {
      table: row.name,
      kind,
      owner: row.owner,
      hasTenantColumn: false,
      rowSecurity: false,
      forceRowSecurity: false,
      hasTenantPolicy: false,
      appCanSelect: kind !== 'function',
      problems: [problem],
    };
  });
}

/**
 * `tenant_isolation` gövdesi (BL-08): ad tek başına yetmez — `USING (true)`, WITH CHECK'siz, `FOR SELECT` ya da
 * yanına eklenmiş başka bir PERMISSIVE policy (PG permissive policy'leri OR'lar → erişimi genişletir) CI'dan
 * geçmemeli. RESTRICTIVE ek policy yalnızca daraltır → serbest.
 */
function policyBodyProblems(row: CoverageRow): string[] {
  const problems: string[] = [];
  const name = `"${TENANT_POLICY_NAME}" policy`;
  if (row.policy_cmd !== '*') {
    problems.push(`${name} command is ${row.policy_cmd ?? '?'}, expected ALL (writes unguarded)`);
  }
  if (row.policy_permissive === false) {
    problems.push(`${name} is RESTRICTIVE, expected PERMISSIVE (alone it grants no rows)`);
  }
  if (row.policy_using !== TENANT_POLICY_EXPR) {
    problems.push(
      `${name} USING is not the canonical tenant filter: ${row.policy_using ?? 'none'}`,
    );
  }
  if (row.policy_check === null) {
    problems.push(`${name} has no WITH CHECK expression`);
  } else if (row.policy_check !== TENANT_POLICY_EXPR) {
    problems.push(`${name} WITH CHECK is not the canonical tenant filter: ${row.policy_check}`);
  }
  for (const extra of row.extra_permissive ?? []) {
    problems.push(
      `extra PERMISSIVE policy "${extra}" widens access (permissive policies are OR-ed)`,
    );
  }
  return problems;
}

export function rlsViolations(reports: readonly RlsTableReport[]): RlsTableReport[] {
  return reports.filter((report) => report.problems.length > 0);
}
