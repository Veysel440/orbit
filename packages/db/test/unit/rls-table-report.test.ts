import { describe, expect, it } from 'vitest';

import {
  APPEND_ONLY_TABLES,
  APP_ROLE,
  DEFAULT_RLS_ALLOWLIST,
  MIGRATOR_ONLY_TABLES,
  MIGRATOR_ROLE,
  TENANT_POLICY_EXPR,
  tableReport,
  type CoverageRow,
} from '../../src/rls.js';

/**
 * A7a review (arch MINOR-3): `checkRlsCoverage`'in tablo kuralları saf `tableReport`'ta — katalog satırı → rapor.
 * DB'siz matris: yalnızca-ekleme (BL-18) ve yalnızca-migrator (BL-177 defteri) kuralları her hak bayrağıyla.
 * Gerçek katalogla uçtan uca davranış `test/integration/roles-and-rls.test.ts` probe şemasında.
 */
const cleanTenantRow = (table: string, overrides: Partial<CoverageRow> = {}): CoverageRow => ({
  table,
  owner: MIGRATOR_ROLE,
  has_tenant_column: true,
  row_security: true,
  force_row_security: true,
  has_tenant_policy: true,
  app_can_select: true,
  app_can_truncate: false,
  app_can_update_any: true,
  app_can_delete: true,
  app_can_trigger: false,
  app_has_any: true,
  fk_rewrites_rows: false,
  policy_cmd: '*',
  policy_permissive: true,
  policy_using: TENANT_POLICY_EXPR,
  policy_check: TENANT_POLICY_EXPR,
  extra_permissive: null,
  ...overrides,
});

const appendOnlyRow = (overrides: Partial<CoverageRow> = {}): CoverageRow =>
  cleanTenantRow('processed_events', {
    app_can_update_any: false,
    app_can_delete: false,
    ...overrides,
  });

describe('tableReport — append-only tables (BL-18)', () => {
  it('lists processed_events as append-only with a reason (fixture sanity)', () => {
    // Assert
    expect(APPEND_ONLY_TABLES['processed_events']?.length).toBeGreaterThan(20);
  });

  it('accepts SELECT + INSERT only and marks the report appendOnly', () => {
    // Act
    const report = tableReport(appendOnlyRow());

    // Assert
    expect({ problems: report.problems, appendOnly: report.appendOnly?.reason }).toEqual({
      problems: [],
      appendOnly: APPEND_ONLY_TABLES['processed_events'],
    });
  });

  it.each<[string, Partial<CoverageRow>, RegExp]>([
    ['table or column UPDATE', { app_can_update_any: true }, /UPDATE on append-only/],
    ['DELETE', { app_can_delete: true }, /DELETE on append-only/],
    ['TRIGGER', { app_can_trigger: true }, /TRIGGER on append-only/],
    ['a cascading / set-null foreign key', { fk_rewrites_rows: true }, /append-only.*foreign key/],
  ])('flags %s', (_, overrides, problem) => {
    // Act
    const { problems } = tableReport(appendOnlyRow(overrides));

    // Assert
    expect(problems).toEqual([expect.stringMatching(problem)]);
  });

  it('does not apply to an ordinary tenant table (UPDATE / DELETE are legitimate there)', () => {
    // Act
    const { problems, appendOnly } = tableReport(cleanTenantRow('groups'));

    // Assert
    expect({ problems, appendOnly }).toEqual({ problems: [], appendOnly: undefined });
  });

  it('also applies to an allowlisted table (the rule runs before the RLS branch)', () => {
    // Arrange — bugün böyle bir tablo yok; kural sırasının kilidi
    const rules = {
      allow: { ledger: 'test: RLS-free ledger' },
      appendOnly: { ledger: 'test: insert-only ledger' },
      migratorOnly: {},
    };

    // Act
    const report = tableReport(
      cleanTenantRow('ledger', {
        has_tenant_column: false,
        app_can_update_any: false,
        app_can_delete: true,
      }),
      rules,
    );

    // Assert
    expect(report).toMatchObject({
      allowlisted: { reason: 'test: RLS-free ledger' },
      appendOnly: { reason: 'test: insert-only ledger' },
      problems: [`"${APP_ROLE}" has DELETE on append-only table`],
    });
  });
});

describe('tableReport — migrator-only tables (BL-177 ledger, A7a review sec LOW-4)', () => {
  const ledgerRow = (overrides: Partial<CoverageRow> = {}): CoverageRow =>
    cleanTenantRow('schema_migrations', {
      has_tenant_column: false,
      row_security: false,
      force_row_security: false,
      has_tenant_policy: false,
      app_can_select: false,
      app_can_update_any: false,
      app_can_delete: false,
      app_has_any: false,
      policy_cmd: null,
      policy_permissive: null,
      policy_using: null,
      policy_check: null,
      ...overrides,
    });

  it('lists schema_migrations as migrator-only and allowlisted (fixture sanity)', () => {
    // Assert
    expect({
      migratorOnly: (MIGRATOR_ONLY_TABLES['schema_migrations']?.length ?? 0) > 20,
      allowlisted: DEFAULT_RLS_ALLOWLIST['schema_migrations'] !== undefined,
    }).toEqual({ migratorOnly: true, allowlisted: true });
  });

  it('accepts the ledger when orbit_app holds no privilege', () => {
    // Act / Assert
    expect(tableReport(ledgerRow()).problems).toEqual([]);
  });

  it('flags any orbit_app privilege on the ledger (table or column level)', () => {
    // Act
    const { problems } = tableReport(ledgerRow({ app_has_any: true }));

    // Assert
    expect(problems).toEqual([
      `"${APP_ROLE}" has privileges on schema_migrations (migrator-only table)`,
    ]);
  });
});
