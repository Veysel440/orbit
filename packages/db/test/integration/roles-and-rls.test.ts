import postgres, { type Sql } from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  APP_ROLE,
  DEFAULT_RLS_ALLOWLIST,
  MIGRATOR_ROLE,
  TENANT_POLICY_NAME,
  checkRlsCoverage,
  renderRlsTemplate,
  rlsViolations,
} from '../../src/rls.js';
import { PROBE_TABLE, resolveTestDbUrls } from './env.js';

describe('database roles and RLS contract', () => {
  const urls = resolveTestDbUrls();
  let app: Sql;
  let migrator: Sql;

  beforeAll(() => {
    app = postgres(urls.app, { max: 1, onnotice: () => undefined });
    migrator = postgres(urls.migrator, { max: 1, onnotice: () => undefined });
  });

  afterAll(async () => {
    await app.end({ timeout: 5 });
    await migrator.end({ timeout: 5 });
  });

  it(`application connects as ${APP_ROLE}: not superuser, cannot bypass RLS, cannot create databases`, async () => {
    const [role] = await app<
      { rolname: string; rolsuper: boolean; rolbypassrls: boolean; rolcreatedb: boolean }[]
    >`SELECT rolname, rolsuper, rolbypassrls, rolcreatedb FROM pg_roles WHERE rolname = current_user`;

    expect(role).toEqual({
      rolname: APP_ROLE,
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
    });
  });

  it(`migrator role owns the tables and is the only RLS bypass (BYPASSRLS, not superuser)`, async () => {
    const [role] = await migrator<
      { rolname: string; rolsuper: boolean; rolbypassrls: boolean }[]
    >`SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;

    expect(role).toEqual({ rolname: MIGRATOR_ROLE, rolsuper: false, rolbypassrls: true });
  });

  it(`the application role is NOT the owner of ${PROBE_TABLE} (or any public table)`, async () => {
    const owners = await app<{ table: string; owner: string }[]>`
      SELECT c.relname AS table, pg_get_userbyid(c.relowner) AS owner
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`;

    expect(owners.length).toBeGreaterThan(0);
    expect(owners.find((o) => o.table === PROBE_TABLE)?.owner).toBe(MIGRATOR_ROLE);
    expect(owners.filter((o) => o.owner === APP_ROLE)).toEqual([]);
  });

  it('the application role cannot disable or drop RLS protections (must be owner)', async () => {
    await expect(
      app.unsafe(`ALTER TABLE ${PROBE_TABLE} DISABLE ROW LEVEL SECURITY`),
    ).rejects.toThrow(/must be owner/);
    await expect(
      app.unsafe(`ALTER TABLE ${PROBE_TABLE} NO FORCE ROW LEVEL SECURITY`),
    ).rejects.toThrow(/must be owner/);
    await expect(app.unsafe(`DROP POLICY ${TENANT_POLICY_NAME} ON ${PROBE_TABLE}`)).rejects.toThrow(
      /must be owner/,
    );
    await expect(app.unsafe(`ALTER ROLE ${APP_ROLE} BYPASSRLS`)).rejects.toThrow(
      /permission denied/,
    );
  });

  it(`${PROBE_TABLE} has RLS enabled AND forced, with the ${TENANT_POLICY_NAME} policy (USING + WITH CHECK)`, async () => {
    const [rel] = await app<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = ${PROBE_TABLE}::regclass`;
    expect(rel).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

    const [policy] = await app<
      { policyname: string; cmd: string; permissive: string; qual: string; with_check: string }[]
    >`SELECT policyname, cmd, permissive, qual, with_check
      FROM pg_policies WHERE tablename = ${PROBE_TABLE}`;
    expect(policy?.policyname).toBe(TENANT_POLICY_NAME);
    expect(policy?.cmd).toBe('ALL');
    expect(policy?.permissive).toBe('PERMISSIVE');
    expect(policy?.qual).toContain("current_setting('app.tenant_id'::text, true)");
    expect(policy?.with_check).toContain("current_setting('app.tenant_id'::text, true)");
  });

  it('checkRlsCoverage reports no violations for the current schema', async () => {
    const reports = await checkRlsCoverage(app);

    expect(reports.map((r) => r.table)).toContain(PROBE_TABLE);
    expect(rlsViolations(reports)).toEqual([]);

    // İzinli tablolar rapordan düşmez: gerekçesiyle görünür, ihlal sayılmaz ("sessizce geçme" yok)
    const allowlisted = reports.filter((r) => r.allowlisted);
    expect(allowlisted.map((r) => r.table).sort()).toEqual([
      'outbox_events',
      'schema_migrations',
      'tenants',
      'user_identities',
      'users',
    ]);
    for (const report of allowlisted) {
      expect(report.allowlisted?.reason.length).toBeGreaterThan(20);
      expect(report.problems).toEqual([]);
      expect(report.owner).toBe(MIGRATOR_ROLE);
    }
    expect(reports.find((r) => r.table === 'outbox_events')?.allowlisted?.reason).toMatch(
      /ADR-0003.*trigger/s,
    );
    // identity (0002_identity.sql) ve authz (0003_authz.sql) tenant tabloları standart RLS'li
    for (const table of [
      'processed_events',
      'tenant_members',
      'groups',
      'group_members',
      'sessions',
      'api_tokens',
      'project_roles',
      'project_role_actors',
      'permission_schemes',
      'permission_grants',
      'project_permission_schemes',
    ]) {
      const report = reports.find((r) => r.table === table);
      expect(report?.allowlisted, table).toBeUndefined();
      expect(report, table).toMatchObject({
        rowSecurity: true,
        forceRowSecurity: true,
        hasTenantPolicy: true,
        problems: [],
      });
    }
  });

  it('global identity tables: orbit_app can read/write but never DELETE (ADR-0005 karar 9)', async () => {
    for (const table of ['tenants', 'users', 'user_identities']) {
      const [priv] = await app<{ can_select: boolean; can_insert: boolean; can_delete: boolean }[]>`
        SELECT has_table_privilege(${APP_ROLE}, ${table}, 'SELECT') AS can_select,
               has_table_privilege(${APP_ROLE}, ${table}, 'INSERT') AS can_insert,
               has_table_privilege(${APP_ROLE}, ${table}, 'DELETE') AS can_delete`;
      expect(priv, table).toEqual({ can_select: true, can_insert: true, can_delete: false });
    }
  });

  it('checkRlsCoverage flags a table created without the template', async () => {
    await migrator.unsafe(`CREATE TABLE rls_naked (id uuid PRIMARY KEY, tenant_id uuid NOT NULL)`);
    await migrator.unsafe(`CREATE TABLE rls_no_tenant (id uuid PRIMARY KEY)`);
    try {
      const violations = rlsViolations(await checkRlsCoverage(migrator));
      const naked = violations.find((v) => v.table === 'rls_naked');
      const noTenant = violations.find((v) => v.table === 'rls_no_tenant');

      expect(naked?.problems).toEqual([
        'row level security not enabled',
        'row level security not forced',
        `missing "${TENANT_POLICY_NAME}" policy`,
        `"${APP_ROLE}" has no SELECT grant`,
      ]);
      expect(noTenant?.problems).toContain('missing tenant_id column');
      expect(violations.map((v) => v.table)).not.toContain(PROBE_TABLE);

      // Şablon uygulanınca ihlal kalkar
      await migrator.unsafe(renderRlsTemplate('rls_naked'));
      const after = rlsViolations(
        await checkRlsCoverage(migrator, {
          allow: {
            ...DEFAULT_RLS_ALLOWLIST,
            rls_no_tenant: 'test: tenant sütunu olmayan geçici tablo',
          },
        }),
      );
      expect(after).toEqual([]);
    } finally {
      await migrator.unsafe('DROP TABLE rls_naked; DROP TABLE rls_no_tenant;');
    }
  });

  it('renderRlsTemplate rejects unsafe identifiers', () => {
    expect(() => renderRlsTemplate('issues; DROP TABLE users')).toThrow(TypeError);
    expect(() => renderRlsTemplate('Issues')).toThrow(TypeError);
    expect(renderRlsTemplate('issues')).toContain('ALTER TABLE issues FORCE ROW LEVEL SECURITY');
    expect(renderRlsTemplate('issues')).not.toContain('<table>');
  });
});
