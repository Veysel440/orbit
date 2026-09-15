import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Sql } from 'postgres';

/** `packages/db/rls.sql` — tek doğruluk kaynağı; migration'lar ve testler aynı metni kullanır. */
export const RLS_TEMPLATE_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'rls.sql');

export const TENANT_POLICY_NAME = 'tenant_isolation';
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
    '(kaynak taraması testi identity-table-ownership + security-reviewer); silme akışı v2 (migrator).',
  users:
    'global kullanıcı (ADR-0002 §1): bir kullanıcı birden çok tenantta üye olabilir; tenant verisine erişim ' +
    'tenant_members join ile ve yalnızca @orbit/identity public API üzerinden. Telafi: orbit_app DELETE hakkı yok, ' +
    'e-posta dışında PII yok, kaynak taraması testi (identity-table-ownership).',
  user_identities:
    'OIDC (issuer, subject) → kullanıcı bağlantısı (ADR-0005): "bir IdP öznesi = tam bir kullanıcı" yalnızca global ' +
    'tabloda garanti edilir; login öncesi (tenant bağlamı yokken) okunur. Telafi: orbit_app DELETE hakkı yok, yalnızca ' +
    '@orbit/identity dokunur.',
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

interface CoverageRow {
  table: string;
  owner: string;
  has_tenant_column: boolean;
  row_security: boolean;
  force_row_security: boolean;
  has_tenant_policy: boolean;
  app_can_select: boolean;
}

/**
 * `public` şemasındaki her tabloyu RLS sözleşmesine göre denetler (M7 kabul kriteri: CI'da policy'siz tablo → fail).
 * Katalog okuması olduğu için uygulama rolüyle de çalışır. İzinli tablolar raporda kalır (gerekçeli), ihlal sayılmaz.
 */
export async function checkRlsCoverage(
  sql: Sql,
  options: RlsCoverageOptions = {},
): Promise<RlsTableReport[]> {
  const allow = normalizeAllowlist(options.allow);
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
      EXISTS (
        SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = ${TENANT_POLICY_NAME}
      )                                           AS has_tenant_policy,
      has_table_privilege(${APP_ROLE}, c.oid, 'SELECT') AS app_can_select
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ${schema} AND c.relkind IN ('r', 'p')
    ORDER BY c.relname
  `;

  return rows.map((row) => {
    const reason = allow[row.table];
    const problems: string[] = [];
    // Sahiplik kuralı istisnasızdır: uygulama rolü hiçbir tablonun sahibi olamaz
    if (row.owner === APP_ROLE) problems.push(`owned by application role "${APP_ROLE}"`);
    if (reason === undefined) {
      if (!row.has_tenant_column) problems.push('missing tenant_id column');
      if (!row.row_security) problems.push('row level security not enabled');
      if (!row.force_row_security) problems.push('row level security not forced');
      if (!row.has_tenant_policy) problems.push(`missing "${TENANT_POLICY_NAME}" policy`);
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
    return report;
  });
}

export function rlsViolations(reports: readonly RlsTableReport[]): RlsTableReport[] {
  return reports.filter((report) => report.problems.length > 0);
}
