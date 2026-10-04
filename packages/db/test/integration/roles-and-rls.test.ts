import { uuidv7 } from '@orbit/core';
import postgres, { type Sql, type TransactionSql } from 'postgres';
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

  /**
   * `db.tenant()`'ın ham SQL karşılığı: `app.tenant_id` tx-yerel ayarlanır, sorgu orbit_app olarak RLS altında koşar.
   * Her çağrı kendi tx'i — reddedilen bir ifade sonrakini bozmaz.
   */
  const asTenant = (tenantId: string, run: (tx: TransactionSql) => Promise<unknown>) =>
    app.begin(async (tx) => {
      await tx`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      return run(tx);
    });

  it('processed_events is append-only for orbit_app: SELECT and INSERT only — no table/column UPDATE, DELETE or TRUNCATE (BL-18)', async () => {
    // Arrange — tek yazıcı markProcessed (INSERT … ON CONFLICT DO NOTHING); defter satırı silinir/değişirse
    // en-az-bir-kez teslimat yan etkiyi yineler → UPDATE/DELETE hakkının meşru kullanıcısı yok

    // Act
    const [priv] = await app<
      {
        can_select: boolean;
        can_insert: boolean;
        can_update: boolean;
        can_delete: boolean;
        can_truncate: boolean;
        any_column_update: boolean;
      }[]
    >`
      SELECT has_table_privilege(${APP_ROLE}, 'processed_events', 'SELECT')        AS can_select,
             has_table_privilege(${APP_ROLE}, 'processed_events', 'INSERT')        AS can_insert,
             has_table_privilege(${APP_ROLE}, 'processed_events', 'UPDATE')        AS can_update,
             has_table_privilege(${APP_ROLE}, 'processed_events', 'DELETE')        AS can_delete,
             has_table_privilege(${APP_ROLE}, 'processed_events', 'TRUNCATE')      AS can_truncate,
             has_any_column_privilege(${APP_ROLE}, 'processed_events', 'UPDATE')   AS any_column_update`;

    // Assert
    expect(priv).toEqual({
      can_select: true,
      can_insert: true,
      can_update: false,
      can_delete: false,
      can_truncate: false,
      any_column_update: false,
    });
  });

  it('orbit_app cannot DELETE or UPDATE processed_events rows even in its own tenant context (42501, BL-18)', async () => {
    // Arrange
    const tenantId = uuidv7();

    // Act / Assert — RLS kendi tenant'ının satırlarını gösterir; reddi yapan hak düzeyi (0 satır ≠ red)
    await expect(
      asTenant(tenantId, (tx) => tx`DELETE FROM processed_events WHERE tenant_id = ${tenantId}`),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asTenant(
        tenantId,
        (tx) => tx`UPDATE processed_events SET processed_at = now() WHERE tenant_id = ${tenantId}`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('orbit_app cannot row-lock processed_events: SELECT … FOR KEY SHARE needs UPDATE privilege (documents the BL-18 REVOKE side effect)', async () => {
    // Arrange — PG'de her satır kilidi (FOR KEY SHARE / SHARE / NO KEY UPDATE / UPDATE) tabloda UPDATE hakkı ister;
    // defteri kilitleyen bir okuma REVOKE sonrası 42501 alır (markProcessed kilit almaz, INSERT ON CONFLICT yeter)
    const tenantId = uuidv7();

    // Act / Assert
    await expect(
      asTenant(
        tenantId,
        (tx) => tx`SELECT 1 FROM processed_events WHERE tenant_id = ${tenantId} FOR KEY SHARE`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('orbit_app keeps UPDATE (row-lock capability) on tables A7b will lock', async () => {
    // Arrange — A7b `grants.add`'de FOR KEY SHARE, `roles.delete`'te FOR UPDATE düşünüyor; PG satır kilidi (FOR KEY
    // SHARE dahil) tabloda UPDATE hakkı ister. processed_events'teki yetki daraltması (BL-18) bu tablolara yayılırsa
    // kilitli okumalar 42501 ile düşer → daraltma bu tabloları kapsamamalı.
    const tenantId = uuidv7();
    // A7b İ1: grants.deleteMany / deleteByGrantee satırları `ORDER BY id FOR UPDATE` ile kilitler → permission_grants
    const lockable = [
      'project_roles',
      'permission_schemes',
      'permission_grants',
      'tenant_members',
      'groups',
      'group_members',
    ] as const;

    // Act
    const canUpdate: Record<string, boolean> = {};
    for (const table of lockable) {
      const [row] = await app<{ can_update: boolean }[]>`
        SELECT has_table_privilege(${APP_ROLE}, ${table}, 'UPDATE') AS can_update`;
      canUpdate[table] = row?.can_update ?? false;
    }
    const lockedRows = await asTenant(tenantId, async (tx) => [
      ...(await tx`SELECT 1 FROM project_roles WHERE tenant_id = ${tenantId} FOR KEY SHARE`),
      ...(await tx`SELECT 1 FROM project_roles WHERE tenant_id = ${tenantId} FOR UPDATE`),
      ...(await tx`SELECT 1 FROM permission_grants WHERE tenant_id = ${tenantId} ORDER BY id FOR UPDATE`),
    ]);

    // Assert
    expect({ canUpdate, lockedRows }).toEqual({
      canUpdate: {
        project_roles: true,
        permission_schemes: true,
        permission_grants: true,
        tenant_members: true,
        groups: true,
        group_members: true,
      },
      lockedRows: [],
    });
  });

  it('orbit_app holds no role membership: under NOINHERIT a SET ROLE path is invisible to has_*_privilege (A7a review, sec LOW-1)', async () => {
    // Arrange — 01-roles.sql orbit_app'i NOINHERIT kurar; ona verilen bir üyelik `SET ROLE x` ile x'in haklarını açar
    // ama has_table_privilege(orbit_app, …) onları saymaz → append-only ve RLS kapıları kör kalır. Canlı durum pinlenir
    // (üyelik probe'u CREATEROLE ister; migrator'da yok).

    // Act
    const [row] = await app<{ memberships: number }[]>`
      SELECT count(*)::int AS memberships FROM pg_auth_members WHERE member = ${APP_ROLE}::regrole`;

    // Assert
    expect(row?.memberships).toBe(0);
  });

  it('orbit_app has no privilege on schema_migrations — the BL-177 checksum ledger is migrator-only (A7a review, sec LOW-4)', async () => {
    // Act
    const [row] = await app<{ table_any: boolean; column_any: boolean }[]>`
      SELECT has_table_privilege(${APP_ROLE}, 'schema_migrations',
               'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS table_any,
             has_any_column_privilege(${APP_ROLE}, 'schema_migrations',
               'SELECT, INSERT, UPDATE, REFERENCES')                          AS column_any`;

    // Assert
    expect(row).toEqual({ table_any: false, column_any: false });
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

/**
 * BL-08 / K-04 — `checkRlsCoverage` policy'yi GÖVDESİYLE doğrular: `tenant_isolation` adı yetmez; USING ve
 * WITH CHECK ifadeleri `rls.sql` şablonundaki kanonik ifadeyle aynı, komut `ALL` (polcmd '*'), PERMISSIVE olmalı ve
 * tabloda onu OR ile genişleten başka PERMISSIVE policy olmamalı (RESTRICTIVE daraltır → serbest).
 * Probe tabloları ayrı bir şemada (`checkRlsCoverage(sql, { schema })`) kurulur: `public` raporunu okuyan testler
 * etkilenmez; şema `afterAll`'da CASCADE ile düşer. Problem metinleri anahtar kelimeyle eşlenir (tam metin değil):
 * USING · WITH CHECK · command · permissive.
 */
describe('checkRlsCoverage validates the tenant_isolation policy body, not just its name (BL-08)', () => {
  const urls = resolveTestDbUrls();
  const PROBE_SCHEMA = 'rls_policy_body_probe';
  /** Şablondaki kanonik ifade (kaynak metin) — policy'ler testte bununla kurulur. */
  const template = renderRlsTemplate('x');
  const CANONICAL_USING =
    /^\s*USING\s+\((.+)\)\s*$/m.exec(template)?.[1] ?? '<no USING in rls.sql>';
  const CANONICAL_CHECK =
    /^\s*WITH CHECK\s+\((.+)\);\s*$/m.exec(template)?.[1] ?? '<no WITH CHECK in rls.sql>';
  /** Migrator, search_path = probe şeması: şablon (şemasız ad) doğrudan probe şemasına uygulanır. */
  let owner: Sql;

  beforeAll(async () => {
    owner = postgres(urls.migrator, {
      max: 1,
      onnotice: () => undefined,
      connection: { search_path: PROBE_SCHEMA },
    });
    await owner.unsafe(`DROP SCHEMA IF EXISTS ${PROBE_SCHEMA} CASCADE`);
    await owner.unsafe(`CREATE SCHEMA ${PROBE_SCHEMA}`);
  });

  afterAll(async () => {
    await owner.unsafe(`DROP SCHEMA IF EXISTS ${PROBE_SCHEMA} CASCADE`);
    await owner.end({ timeout: 5 });
  });

  /** tenant_id + ENABLE + FORCE + GRANT (şablonun policy dışındaki her şeyi) + verilen policy DDL'i. */
  const createProbe = async (table: string, policies: string): Promise<void> => {
    await owner.unsafe(`
      CREATE TABLE ${table} (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);
      ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${APP_ROLE};
      ${policies}
    `);
  };

  const problemsOf = async (table: string): Promise<string[] | undefined> => {
    const reports = await checkRlsCoverage(owner, { schema: PROBE_SCHEMA });
    return reports.find((r) => r.table === table)?.problems;
  };

  it('extracts the canonical USING / WITH CHECK expression from rls.sql (fixture sanity)', () => {
    // Arrange / Act / Assert
    expect({ using: CANONICAL_USING, check: CANONICAL_CHECK }).toEqual({
      using: "tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid",
      check: "tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid",
    });
  });

  it('flags tenant_isolation whose USING is (true) — the policy exists by name but isolates nothing', async () => {
    // Arrange
    await createProbe(
      'body_using_true',
      `CREATE POLICY ${TENANT_POLICY_NAME} ON body_using_true USING (true) WITH CHECK (${CANONICAL_CHECK});`,
    );

    // Act
    const problems = await problemsOf('body_using_true');

    // Assert
    expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/\bUSING\b/)]));
  });

  it('flags tenant_isolation without a WITH CHECK expression', async () => {
    // Arrange
    await createProbe(
      'body_no_check',
      `CREATE POLICY ${TENANT_POLICY_NAME} ON body_no_check USING (${CANONICAL_USING});`,
    );

    // Act
    const problems = await problemsOf('body_no_check');

    // Assert
    expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/WITH CHECK/)]));
  });

  it('flags tenant_isolation restricted to FOR SELECT (polcmd is not ALL: writes are unguarded)', async () => {
    // Arrange
    await createProbe(
      'body_for_select',
      `CREATE POLICY ${TENANT_POLICY_NAME} ON body_for_select FOR SELECT USING (${CANONICAL_USING});`,
    );

    // Act
    const problems = await problemsOf('body_for_select');

    // Assert
    expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/command/i)]));
  });

  it('flags an extra PERMISSIVE policy next to a correct tenant_isolation (permissive policies are OR-ed: it widens access)', async () => {
    // Arrange
    await createProbe(
      'body_extra_permissive',
      `CREATE POLICY ${TENANT_POLICY_NAME} ON body_extra_permissive
         USING (${CANONICAL_USING}) WITH CHECK (${CANONICAL_CHECK});
       CREATE POLICY open_door ON body_extra_permissive USING (true);`,
    );

    // Act
    const problems = await problemsOf('body_extra_permissive');

    // Assert
    expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/permissive/i)]));
  });

  it('accepts an extra RESTRICTIVE policy next to a correct tenant_isolation (AND-ed: it only narrows)', async () => {
    // Arrange
    await createProbe(
      'body_extra_restrictive',
      `CREATE POLICY ${TENANT_POLICY_NAME} ON body_extra_restrictive
         USING (${CANONICAL_USING}) WITH CHECK (${CANONICAL_CHECK});
       CREATE POLICY only_live ON body_extra_restrictive AS RESTRICTIVE USING (id IS NOT NULL);`,
    );

    // Act
    const problems = await problemsOf('body_extra_restrictive');

    // Assert
    expect(problems).toEqual([]);
  });

  it('accepts a table set up with renderRlsTemplate (positive control)', async () => {
    // Arrange
    await owner.unsafe(`CREATE TABLE body_template (id uuid PRIMARY KEY, tenant_id uuid NOT NULL)`);
    await owner.unsafe(renderRlsTemplate('body_template'));

    // Act
    const problems = await problemsOf('body_template');

    // Assert
    expect(problems).toEqual([]);
  });

  describe('RLS bypass paths next to the policy (A1 review, security MEDIUM-3)', () => {
    const tenantTable = async (table: string): Promise<void> => {
      await owner.unsafe(`CREATE TABLE ${table} (id uuid PRIMARY KEY, tenant_id uuid NOT NULL)`);
      await owner.unsafe(renderRlsTemplate(table));
    };

    it('flags a view over a tenant table that orbit_app can read without security_invoker (runs with the owner, BYPASSRLS)', async () => {
      // Arrange
      await tenantTable('bypass_base_v');
      await owner.unsafe(
        `CREATE VIEW bypass_view AS SELECT * FROM bypass_base_v; GRANT SELECT ON bypass_view TO ${APP_ROLE};`,
      );

      // Act
      const problems = await problemsOf('bypass_view');

      // Assert
      expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/security_invoker/)]));
    });

    it('accepts a security_invoker view (RLS is evaluated as the caller)', async () => {
      // Arrange
      await tenantTable('bypass_base_iv');
      await owner.unsafe(
        `CREATE VIEW invoker_view WITH (security_invoker = true) AS SELECT * FROM bypass_base_iv;
         GRANT SELECT ON invoker_view TO ${APP_ROLE};`,
      );

      // Act
      const problems = await problemsOf('invoker_view');

      // Assert
      expect(problems ?? []).toEqual([]);
    });

    it('flags a materialized view orbit_app can read (no RLS at all)', async () => {
      // Arrange
      await tenantTable('bypass_base_mv');
      await owner.unsafe(
        `CREATE MATERIALIZED VIEW bypass_matview AS SELECT * FROM bypass_base_mv;
         GRANT SELECT ON bypass_matview TO ${APP_ROLE};`,
      );

      // Act
      const problems = await problemsOf('bypass_matview');

      // Assert
      expect(problems).toEqual(
        expect.arrayContaining([expect.stringMatching(/materialized view/i)]),
      );
    });

    it('flags a SECURITY DEFINER function orbit_app can execute (PUBLIC EXECUTE by default)', async () => {
      // Arrange
      await owner.unsafe(
        `CREATE FUNCTION bypass_secdef() RETURNS bigint LANGUAGE sql SECURITY DEFINER AS 'SELECT 1::bigint'`,
      );

      // Act
      const problems = await problemsOf('bypass_secdef');

      // Assert
      expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/SECURITY DEFINER/)]));
    });

    it('flags a SECURITY DEFINER trigger function even when EXECUTE is revoked (triggers skip the EXECUTE check)', async () => {
      // Arrange — delta review sec LOW-3: EXECUTE koşuluna bağlı tarama bu yolu görmüyordu
      await owner.unsafe(
        `CREATE FUNCTION bypass_secdef_trg() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
           AS 'BEGIN RETURN NEW; END';
         REVOKE EXECUTE ON FUNCTION bypass_secdef_trg() FROM PUBLIC;`,
      );

      // Act
      const problems = await problemsOf('bypass_secdef_trg');

      // Assert
      expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/SECURITY DEFINER/)]));
    });

    it('flags TRUNCATE granted to orbit_app on a tenant table (TRUNCATE is not subject to RLS)', async () => {
      // Arrange
      await tenantTable('bypass_truncate');
      await owner.unsafe(`GRANT TRUNCATE ON bypass_truncate TO ${APP_ROLE}`);

      // Act
      const problems = await problemsOf('bypass_truncate');

      // Assert
      expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/TRUNCATE/)]));
    });
  });

  /**
   * BL-18 — APPEND_ONLY_TABLES kuralı: listedeki tabloda orbit_app'in tablo düzeyi UPDATE'i, herhangi bir sütunda
   * UPDATE'i ya da DELETE'i problemdir. Kural tablo ADIYLA anahtarlı → probe tablosu sabit `processed_events` adıyla
   * YALNIZCA probe şemasında kurulur (`public.processed_events`'in hakları değişmez). Her test tabloyu düşürüp yeniden
   * kurar: sıra/karıştırma bağımsız. Sıradan tenant tablosunda (UPDATE/DELETE meşru) problem olmadığını
   * "accepts a table set up with renderRlsTemplate (positive control)" kilitler.
   */
  describe('append-only tables: orbit_app may only SELECT and INSERT (BL-18)', () => {
    const APPEND_ONLY = 'processed_events';
    const QUALIFIED = `${PROBE_SCHEMA}.${APPEND_ONLY}`;
    const UPDATE_ON_APPEND_ONLY = /append-only.*UPDATE|UPDATE.*append-only/;
    const DELETE_ON_APPEND_ONLY = /append-only.*DELETE|DELETE.*append-only/;

    /** Şablonla kurulmuş defter (şablon SELECT, INSERT, UPDATE, DELETE verir) + verilen hak düzeltmesi. */
    const appendOnlyProbe = async (adjustPrivileges = ''): Promise<void> => {
      await owner.unsafe(`
        DROP TABLE IF EXISTS ${QUALIFIED};
        CREATE TABLE ${QUALIFIED} (
          id           uuid PRIMARY KEY,
          tenant_id    uuid NOT NULL,
          processed_at timestamptz NOT NULL DEFAULT now()
        );
        ${renderRlsTemplate(APPEND_ONLY)}
        ${adjustPrivileges}
      `);
    };

    it('flags UPDATE and DELETE granted to orbit_app on an append-only table (processed_events)', async () => {
      // Arrange — şablonun hakları sıradan tenant tablosu için doğru, idempotency defteri için fazla
      await appendOnlyProbe();

      // Act
      const problems = await problemsOf(APPEND_ONLY);

      // Assert
      expect(problems).toEqual(
        expect.arrayContaining([
          expect.stringMatching(UPDATE_ON_APPEND_ONLY),
          expect.stringMatching(DELETE_ON_APPEND_ONLY),
        ]),
      );
    });

    it('flags column-level UPDATE on an append-only table', async () => {
      // Arrange — tablo düzeyi UPDATE geri alınsa da sütun hakkı satırı değiştirmeye ve satır kilidine (FOR UPDATE)
      // yeter; has_table_privilege(…, 'UPDATE') bunu görmez → kural has_any_column_privilege ile bakmalı
      await appendOnlyProbe(
        `REVOKE UPDATE, DELETE ON ${QUALIFIED} FROM ${APP_ROLE};
         GRANT UPDATE (processed_at) ON ${QUALIFIED} TO ${APP_ROLE};`,
      );

      // Act
      const problems = await problemsOf(APPEND_ONLY);

      // Assert
      expect(problems).toEqual(
        expect.arrayContaining([expect.stringMatching(UPDATE_ON_APPEND_ONLY)]),
      );
    });

    it('accepts an append-only table with only SELECT and INSERT', async () => {
      // Arrange — pozitif kontrol: 0007'nin hedef hali (REVOKE UPDATE, DELETE)
      await appendOnlyProbe(`REVOKE UPDATE, DELETE ON ${QUALIFIED} FROM ${APP_ROLE};`);

      // Act
      const problems = await problemsOf(APPEND_ONLY);

      // Assert
      expect(problems).toEqual([]);
    });

    it('flags TRIGGER granted to orbit_app on an append-only table (A7a review, sec LOW-1)', async () => {
      // Arrange — TRIGGER hakkıyla rol tabloya kendi trigger'ını bağlayabilir; yalnızca SELECT/INSERT kalmalı
      await appendOnlyProbe(
        `REVOKE UPDATE, DELETE ON ${QUALIFIED} FROM ${APP_ROLE};
         GRANT TRIGGER ON ${QUALIFIED} TO ${APP_ROLE};`,
      );

      // Act
      const problems = await problemsOf(APPEND_ONLY);

      // Assert
      expect(problems).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/append-only.*TRIGGER|TRIGGER.*append-only/),
        ]),
      );
    });

    it('flags a cascading foreign key on an append-only table: the RI action deletes rows as the owner, outside RLS and privileges (A7a review, sec LOW-1)', async () => {
      // Arrange — ebeveyn satırı silinince defter satırı orbit_app'in hakkı sorulmadan gider
      await owner.unsafe(`
        DROP TABLE IF EXISTS ${QUALIFIED};
        DROP TABLE IF EXISTS ${PROBE_SCHEMA}.append_only_parent;
        CREATE TABLE ${PROBE_SCHEMA}.append_only_parent (id uuid PRIMARY KEY);
      `);
      await appendOnlyProbe(
        `REVOKE UPDATE, DELETE ON ${QUALIFIED} FROM ${APP_ROLE};
         ALTER TABLE ${QUALIFIED} ADD COLUMN parent_id uuid
           REFERENCES ${PROBE_SCHEMA}.append_only_parent (id) ON DELETE CASCADE;`,
      );

      // Act
      const problems = await problemsOf(APPEND_ONLY);

      // Assert
      expect(problems).toEqual(
        expect.arrayContaining([expect.stringMatching(/append-only.*foreign key/i)]),
      );
    });
  });

  /**
   * A7a review (sec LOW-4) — `schema_migrations` yalnızca migrator'ındır: BL-177'nin bütünlüğü orbit_app'in deftere
   * erişememesine dayanır (`SET checksum = NULL` TOFU'yu yeniden tetiklerdi). İzin listesindeki tablo RLS dalına
   * girmediği için kural ayrı. Probe şemasında aynı adla.
   */
  describe('migrator-only tables: orbit_app holds no privilege (schema_migrations, BL-177)', () => {
    const LEDGER = `${PROBE_SCHEMA}.schema_migrations`;

    it('flags any privilege granted to orbit_app on schema_migrations', async () => {
      // Arrange
      await owner.unsafe(`
        DROP TABLE IF EXISTS ${LEDGER};
        CREATE TABLE ${LEDGER} (version integer PRIMARY KEY, checksum text);
        GRANT SELECT (version) ON ${LEDGER} TO ${APP_ROLE};
      `);

      // Act
      const problems = await problemsOf('schema_migrations');

      // Assert
      expect(problems).toEqual(
        expect.arrayContaining([expect.stringMatching(/privileges on schema_migrations/)]),
      );
    });

    it('accepts schema_migrations without any orbit_app privilege (positive control)', async () => {
      // Arrange
      await owner.unsafe(`
        DROP TABLE IF EXISTS ${LEDGER};
        CREATE TABLE ${LEDGER} (version integer PRIMARY KEY, checksum text);
      `);

      // Act
      const problems = await problemsOf('schema_migrations');

      // Assert
      expect(problems).toEqual([]);
    });
  });

  it('version lock: PG deparses the template USING and WITH CHECK to the same canonical text (a PG upgrade that changes it must fail loudly)', async () => {
    // Arrange
    await owner.unsafe(`CREATE TABLE body_deparse (id uuid PRIMARY KEY, tenant_id uuid NOT NULL)`);
    await owner.unsafe(renderRlsTemplate('body_deparse'));

    // Act
    const [row] = await owner<{ qual: string; with_check: string }[]>`
      SELECT pg_get_expr(p.polqual, p.polrelid)      AS qual,
             pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
      FROM pg_policy p
      WHERE p.polrelid = ${`${PROBE_SCHEMA}.body_deparse`}::regclass AND p.polname = ${TENANT_POLICY_NAME}`;

    // Assert
    const canonical =
      "(tenant_id = (NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid)";
    expect(row).toEqual({ qual: canonical, with_check: canonical });
  });
});
