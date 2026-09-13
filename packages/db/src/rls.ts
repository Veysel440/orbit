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
  problems: string[];
}

export interface RlsCoverageOptions {
  /** RLS'e tabi olmayan tablolar (migration tablosu, global tablolar: users, tenants…). */
  allow?: readonly string[];
  schema?: string;
}

export const DEFAULT_RLS_ALLOWLIST: readonly string[] = ['schema_migrations'];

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
 * Katalog okuması olduğu için uygulama rolüyle de çalışır.
 */
export async function checkRlsCoverage(
  sql: Sql,
  options: RlsCoverageOptions = {},
): Promise<RlsTableReport[]> {
  const allow = new Set(options.allow ?? DEFAULT_RLS_ALLOWLIST);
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

  return rows
    .filter((row) => !allow.has(row.table))
    .map((row) => {
      const problems: string[] = [];
      if (!row.has_tenant_column) problems.push('missing tenant_id column');
      if (!row.row_security) problems.push('row level security not enabled');
      if (!row.force_row_security) problems.push('row level security not forced');
      if (!row.has_tenant_policy) problems.push(`missing "${TENANT_POLICY_NAME}" policy`);
      if (row.owner === APP_ROLE) problems.push(`owned by application role "${APP_ROLE}"`);
      if (!row.app_can_select) problems.push(`"${APP_ROLE}" has no SELECT grant`);
      return {
        table: row.table,
        owner: row.owner,
        hasTenantColumn: row.has_tenant_column,
        rowSecurity: row.row_security,
        forceRowSecurity: row.force_row_security,
        hasTenantPolicy: row.has_tenant_policy,
        appCanSelect: row.app_can_select,
        problems,
      };
    });
}

export function rlsViolations(reports: readonly RlsTableReport[]): RlsTableReport[] {
  return reports.filter((report) => report.problems.length > 0);
}
