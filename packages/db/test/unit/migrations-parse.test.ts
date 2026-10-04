import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  type AppliedMigration,
  type ChecksumDrift,
  MigrationChecksumError,
  MigrationParseError,
  MigrationPlanError,
  type Migration,
  diffChecksums,
  migrationChecksum,
  parseMigration,
  parseMigrationFileName,
  planDown,
  planUp,
  validateSequence,
  verifyAppliedChecksums,
} from '../../src/migrations/parse.js';

const sql = (up: string, down = 'DROP TABLE t;') => `-- up\n${up}\n-- down\n${down}\n`;

/**
 * BL-177 bağımsız oracle'ı: üretim fonksiyonu çağrılmaz. LF'li ve BOM'suz içerikte normalizasyon (BOM at, CRLF → LF)
 * etkisizdir → beklenen checksum içeriğin düz sha256'sıdır (UTF-8, 64 küçük harf hex).
 */
const sha256Hex = (content: string) => createHash('sha256').update(content, 'utf8').digest('hex');
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function m(version: number, overrides: Partial<Migration> = {}): Migration {
  const name = overrides.name ?? `m${version}`;
  return {
    version,
    name,
    fileName: `${String(version).padStart(4, '0')}_${name}.sql`,
    up: 'SELECT 1;',
    down: 'SELECT 2;',
    transactional: true,
    // biçimce geçerli (64 hex), versiyona göre farklı sahte checksum; diff çıktısında okunur kalsın
    checksum: String(version).padStart(64, '0'),
    ...overrides,
  };
}

/** Senkron fırlatılan hatayı döner (fırlatmazsa `undefined`); tip ve alanlar ayrı ayrı assert edilir. */
function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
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
    const content = sql('CREATE TABLE t (id int);', 'DROP TABLE t;');
    const migration = parseMigration('0001_outbox.sql', content);

    expect(migration).toEqual({
      version: 1,
      name: 'outbox',
      fileName: '0001_outbox.sql',
      up: 'CREATE TABLE t (id int);',
      down: 'DROP TABLE t;',
      transactional: true,
      // BL-177: tam nesne pini yeni alanı da taşır
      checksum: sha256Hex(content),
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

/**
 * BL-177: uygulanmış migration dosyası sonradan düzenlenirse runner bunu fark etmeliydi. Checksum = normalize edilmiş
 * TÜM dosyanın sha256'sı (başta BOM atılır, CRLF → LF; başka hiçbir şey normalize edilmez — yorum da sayılır).
 */
describe('migration checksum (BL-177)', () => {
  const FILE = '0001_outbox.sql';
  const LF = '-- 0001: outbox tablosu\n-- up\nCREATE TABLE t (id int);\n-- down\nDROP TABLE t;\n';
  const CRLF = LF.replace(/\n/g, '\r\n');
  /** U+FEFF (UTF-8 BOM); kaynakta görünmez karakter olmasın diye kod noktasıyla. */
  const BOM = String.fromCharCode(0xfeff);

  it('parseMigration exposes the sha256 of the whole file as 64 lowercase hex characters', () => {
    // Arrange
    const expected = sha256Hex(LF);

    // Act
    const { checksum } = parseMigration(FILE, LF);

    // Assert
    expect(checksum).toMatch(SHA256_HEX_RE);
    expect(checksum).toBe(expected);
  });

  it.each([
    ['LF', LF],
    ['CRLF', CRLF],
    ['BOM + LF', `${BOM}${LF}`],
    ['BOM + CRLF', `${BOM}${CRLF}`],
  ])(
    'checksums the %s form of a file like its LF form, via migrationChecksum and parseMigration alike',
    (_, variant) => {
      // Arrange
      const expected = sha256Hex(LF);

      // Act
      const direct = migrationChecksum(variant);
      const parsed = parseMigration(FILE, variant).checksum;

      // Assert
      expect({ direct, parsed }).toEqual({ direct: expected, parsed: expected });
    },
  );

  it.each([
    ['a one-byte edit of the up body', LF.replace('CREATE TABLE t', 'CREATE TABLE u')],
    ['a one-byte edit of the down body', LF.replace('DROP TABLE t', 'DROP TABLE u')],
    ['a one-byte edit of a header comment', LF.replace('outbox tablosu', 'outbax tablosu')],
    ['an added "-- transaction: false" header', `-- transaction: false\n${LF}`],
    ['trailing whitespace that section trimming hides', LF.replace('(id int);', '(id int); ')],
  ])('changes the checksum on %s', (_, variant) => {
    // Arrange
    const original = parseMigration(FILE, LF).checksum;

    // Act
    const changed = parseMigration(FILE, variant).checksum;

    // Assert
    expect(changed).not.toBe(original);
    expect(changed).toBe(sha256Hex(variant));
  });
});

describe('diffChecksums', () => {
  const HEX_A = 'a'.repeat(64);
  const HEX_B = 'b'.repeat(64);
  const recordedFor = (migration: Migration): AppliedMigration => ({
    version: migration.version,
    checksum: migration.checksum,
  });

  it('reports nothing when every applied checksum matches its file; pending files are neither drifted nor unrecorded', () => {
    // Arrange
    const m1 = m(1);
    const m2 = m(2);
    const m3 = m(3);

    // Act
    const diff = diffChecksums([m1, m2, m3], [recordedFor(m1), recordedFor(m2)]);

    // Assert
    expect(diff).toEqual({ drifted: [], unrecorded: [] });
  });

  it('lists applied migrations with a NULL checksum as unrecorded, in ascending version order', () => {
    // Arrange
    const m1 = m(1);
    const m2 = m(2);
    const m3 = m(3);
    const applied: AppliedMigration[] = [
      { version: 3, checksum: null },
      recordedFor(m2),
      { version: 1, checksum: null },
    ];

    // Act
    const diff = diffChecksums([m3, m1, m2], applied);

    // Assert
    expect(diff).toEqual({ drifted: [], unrecorded: [m1, m3] });
  });

  it('reports a mismatching checksum as drift carrying version, file name, recorded and actual values', () => {
    // Arrange
    const m1 = m(1);
    const m2 = m(2);

    // Act
    const diff = diffChecksums([m1, m2], [recordedFor(m1), { version: 2, checksum: HEX_A }]);

    // Assert
    const expected: ChecksumDrift[] = [
      { version: 2, fileName: '0002_m2.sql', recorded: HEX_A, actual: m2.checksum },
    ];
    expect(diff).toEqual({ drifted: expected, unrecorded: [] });
  });

  it('ignores applied versions whose file is missing (planUp/planDown report that case)', () => {
    // Arrange
    const m1 = m(1);
    const applied: AppliedMigration[] = [
      recordedFor(m1),
      { version: 2, checksum: HEX_A },
      { version: 3, checksum: null },
    ];

    // Act
    const diff = diffChecksums([m1], applied);

    // Assert
    expect(diff).toEqual({ drifted: [], unrecorded: [] });
  });

  it('lists several drifts in ascending version order', () => {
    // Arrange
    const m1 = m(1);
    const m2 = m(2);
    const m3 = m(3);
    const applied: AppliedMigration[] = [
      { version: 3, checksum: HEX_B },
      recordedFor(m2),
      { version: 1, checksum: HEX_A },
    ];

    // Act
    const diff = diffChecksums([m3, m1, m2], applied);

    // Assert
    expect(diff.drifted).toEqual([
      { version: 1, fileName: '0001_m1.sql', recorded: HEX_A, actual: m1.checksum },
      { version: 3, fileName: '0003_m3.sql', recorded: HEX_B, actual: m3.checksum },
    ]);
  });
});

describe('verifyAppliedChecksums', () => {
  const HEX_A = 'a'.repeat(64);
  const HEX_B = 'b'.repeat(64);

  it('throws MigrationChecksumError (a MigrationPlanError) naming every modified file when any checksum drifted', () => {
    // Arrange — 0002 kayıtsız (NULL): drift varken kayıtsız satır hatayı bastırmaz
    const m1 = m(1);
    const m2 = m(2);
    const m3 = m(3);
    const applied: AppliedMigration[] = [
      { version: 1, checksum: HEX_A },
      { version: 2, checksum: null },
      { version: 3, checksum: HEX_B },
    ];

    // Act
    const error = thrownBy(() => verifyAppliedChecksums([m1, m2, m3], applied));

    // Assert
    expect(error).toBeInstanceOf(MigrationChecksumError);
    expect(error).toBeInstanceOf(MigrationPlanError);
    const checksumError = error as MigrationChecksumError;
    expect(checksumError.drifted).toEqual([
      { version: 1, fileName: '0001_m1.sql', recorded: HEX_A, actual: m1.checksum },
      { version: 3, fileName: '0003_m3.sql', recorded: HEX_B, actual: m3.checksum },
    ]);
    expect(checksumError.message).toContain('0001_m1.sql');
    expect(checksumError.message).toContain('0003_m3.sql');
    expect(checksumError.message).toContain('modified after it was applied');
  });

  it('returns the unrecorded migrations (ascending) when nothing drifted, an empty list when all are recorded', () => {
    // Arrange
    const m1 = m(1);
    const m2 = m(2);
    const m3 = m(3);
    const partlyRecorded: AppliedMigration[] = [
      { version: 1, checksum: m1.checksum },
      { version: 3, checksum: null },
      { version: 2, checksum: null },
    ];
    const fullyRecorded: AppliedMigration[] = [
      { version: 1, checksum: m1.checksum },
      { version: 2, checksum: m2.checksum },
    ];

    // Act
    const unrecorded = verifyAppliedChecksums([m1, m2, m3], partlyRecorded);
    const none = verifyAppliedChecksums([m1, m2, m3], fullyRecorded);

    // Assert
    expect({ unrecorded, none }).toEqual({ unrecorded: [m2, m3], none: [] });
  });
});
