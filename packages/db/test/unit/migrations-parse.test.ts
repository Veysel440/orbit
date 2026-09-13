import { describe, expect, it } from 'vitest';

import {
  MigrationParseError,
  MigrationPlanError,
  type Migration,
  parseMigration,
  parseMigrationFileName,
  planDown,
  planUp,
  validateSequence,
} from '../../src/migrations/parse.js';

const sql = (up: string, down = 'DROP TABLE t;') => `-- up\n${up}\n-- down\n${down}\n`;

function m(version: number, overrides: Partial<Migration> = {}): Migration {
  const name = overrides.name ?? `m${version}`;
  return {
    version,
    name,
    fileName: `${String(version).padStart(4, '0')}_${name}.sql`,
    up: 'SELECT 1;',
    down: 'SELECT 2;',
    transactional: true,
    ...overrides,
  };
}

describe('parseMigrationFileName', () => {
  it('accepts NNNN_snake_case.sql', () => {
    expect(parseMigrationFileName('0001_outbox.sql')).toEqual({ version: 1, name: 'outbox' });
    expect(parseMigrationFileName('0042_issue_field_index.sql')).toEqual({
      version: 42,
      name: 'issue_field_index',
    });
  });

  it.each([
    'outbox.sql',
    '1_outbox.sql',
    '0001-outbox.sql',
    '0001_Outbox.sql',
    '0001_outbox.SQL',
    '0001_.sql',
    'README.md',
  ])('rejects %s', (fileName) => {
    expect(parseMigrationFileName(fileName)).toBeNull();
  });
});

describe('parseMigration', () => {
  it('splits up and down sections and trims them', () => {
    const migration = parseMigration(
      '0001_outbox.sql',
      sql('CREATE TABLE t (id int);', 'DROP TABLE t;'),
    );

    expect(migration).toEqual({
      version: 1,
      name: 'outbox',
      fileName: '0001_outbox.sql',
      up: 'CREATE TABLE t (id int);',
      down: 'DROP TABLE t;',
      transactional: true,
    });
  });

  it('accepts markers case-insensitively, with extra whitespace and CRLF line endings', () => {
    const migration = parseMigration(
      '0002_x.sql',
      '--  UP  \r\nSELECT 1;\r\n-- Down\r\nSELECT 2;\r\n',
    );
    expect(migration.up).toBe('SELECT 1;');
    expect(migration.down).toBe('SELECT 2;');
  });

  it('reads the transaction: false header', () => {
    const content = `-- transaction: false\n${sql('CREATE INDEX CONCURRENTLY i ON t (a);', 'DROP INDEX i;')}`;
    expect(parseMigration('0003_idx.sql', content).transactional).toBe(false);
    expect(
      parseMigration('0003_idx.sql', `-- transaction: true\n${sql('SELECT 1;')}`).transactional,
    ).toBe(true);
  });

  it('allows an empty down section body (validated later at rollback time)', () => {
    expect(parseMigration('0001_a.sql', '-- up\nSELECT 1;\n-- down\n').down).toBe('');
  });

  it.each([
    ['bad_name.sql', sql('SELECT 1;'), 'file name'],
    ['0000_zero.sql', sql('SELECT 1;'), 'starts at 0001'],
    ['0001_a.sql', 'SELECT 1;\n-- down\nSELECT 2;', 'missing `-- up`'],
    ['0001_a.sql', '-- up\nSELECT 1;', 'missing `-- down`'],
    ['0001_a.sql', '-- down\nSELECT 2;\n-- up\nSELECT 1;', 'must come after'],
    ['0001_a.sql', '-- up\n-- up\nSELECT 1;\n-- down\n', 'duplicate `-- up`'],
    ['0001_a.sql', '-- up\nSELECT 1;\n-- down\n-- down\n', 'duplicate `-- down`'],
    ['0001_a.sql', '-- up\n\n-- down\nSELECT 2;', 'is empty'],
    ['0001_a.sql', '-- up\nSELECT 1;\n-- transaction: false\n-- down\nSELECT 2;', 'before `-- up`'],
  ])('rejects %s / %j (%s)', (fileName, content, fragment) => {
    expect(() => parseMigration(fileName, content)).toThrow(MigrationParseError);
    expect(() => parseMigration(fileName, content)).toThrow(fragment);
  });
});

describe('validateSequence', () => {
  it('sorts by version', () => {
    expect(validateSequence([m(3), m(1), m(2)]).map((x) => x.version)).toEqual([1, 2, 3]);
  });

  it('accepts an empty list', () => {
    expect(validateSequence([])).toEqual([]);
  });

  it('rejects duplicates and gaps', () => {
    expect(() => validateSequence([m(1), m(1, { name: 'other' })])).toThrow(
      /duplicate migration version 0001/,
    );
    expect(() => validateSequence([m(1), m(3)])).toThrow(/gap: expected 0002/);
    expect(() => validateSequence([m(2)])).toThrow(/gap: expected 0001/);
  });
});

describe('planUp', () => {
  const available = [m(1), m(2), m(3)];

  it('returns pending migrations in ascending order', () => {
    expect(planUp(available, []).map((x) => x.version)).toEqual([1, 2, 3]);
    expect(planUp(available, [1]).map((x) => x.version)).toEqual([2, 3]);
    expect(planUp(available, [1, 2, 3])).toEqual([]);
  });

  it('honours a target version', () => {
    expect(planUp(available, [], 2).map((x) => x.version)).toEqual([1, 2]);
  });

  it('fails when an applied migration file is missing', () => {
    expect(() => planUp([m(1), m(2)], [1, 2, 3])).toThrow(MigrationPlanError);
    expect(() => planUp([m(1), m(2)], [1, 2, 3])).toThrow(/0003 is applied .* missing/);
  });

  it('fails when a pending migration is older than the latest applied one', () => {
    expect(() => planUp(available, [1, 3])).toThrow(
      /0002_m2\.sql is pending but a later migration \(0003\)/,
    );
  });
});

describe('planDown', () => {
  const available = [m(1), m(2), m(3)];

  it('returns the last applied migrations, newest first', () => {
    expect(planDown(available, [1, 2, 3]).map((x) => x.version)).toEqual([3]);
    expect(planDown(available, [1, 2, 3], 2).map((x) => x.version)).toEqual([3, 2]);
    expect(planDown(available, [1, 2, 3], 10).map((x) => x.version)).toEqual([3, 2, 1]);
    expect(planDown(available, [])).toEqual([]);
  });

  it('rejects invalid step counts', () => {
    expect(() => planDown(available, [1], 0)).toThrow(MigrationPlanError);
    expect(() => planDown(available, [1], 1.5)).toThrow(MigrationPlanError);
  });

  it('refuses to roll back a migration without a down section', () => {
    expect(() => planDown([m(1, { down: '' })], [1])).toThrow(/`-- down` section is empty/);
  });

  it('refuses to roll back when the file is missing', () => {
    expect(() => planDown([m(1)], [1, 2])).toThrow(/cannot roll back 0002/);
  });
});
