import { describe, expect, it } from 'vitest';

import { renderStatus } from '../../src/cli/migrate-core.js';
import {
  MigrationChecksumError,
  parseMigration,
  type Migration,
} from '../../src/migrations/parse.js';
import type { MigrationStatus } from '../../src/migrations/runner.js';

/**
 * A7a review (arch MINOR-4, NIT-5): `pnpm db:migrate status`'un çıktısı ve çıkış kararı giriş betiğinde değil, saf
 * `renderStatus`'ta (reset-core emsali). Drift → `MigrationChecksumError` (up/down ile aynı hata) → CLI 1 ile çıkar.
 */
const migration = (fileName: string, body: string): Migration =>
  parseMigration(fileName, `-- up\n${body}\n-- down\nSELECT 1;\n`);

const first = migration('0001_first.sql', 'CREATE TABLE a (id int);');
const second = migration('0002_second.sql', 'CREATE TABLE b (id int);');
const third = migration('0003_third.sql', 'CREATE TABLE c (id int);');

const status = (overrides: Partial<MigrationStatus> = {}): MigrationStatus => ({
  applied: [first, second],
  pending: [third],
  drifted: [],
  unrecorded: [],
  ...overrides,
});

describe('renderStatus', () => {
  it('lists applied and pending files with a summary and no error when nothing drifted', () => {
    // Act
    const result = renderStatus(status());

    // Assert
    expect(result).toEqual({
      lines: [
        'applied  0001_first.sql',
        'applied  0002_second.sql',
        'pending  0003_third.sql',
        '2 applied, 1 pending',
      ],
      error: null,
    });
  });

  it('prints both full sha256 values for a drifted file and returns MigrationChecksumError', () => {
    // Arrange
    const drift = {
      version: 1,
      fileName: first.fileName,
      recorded: 'a'.repeat(64),
      actual: first.checksum,
    };

    // Act
    const result = renderStatus(status({ drifted: [drift] }));

    // Assert
    expect(result.lines.slice(0, 3)).toEqual([
      'applied  0001_first.sql  DEĞİŞTİ',
      `           kayıtlı sha256 ${'a'.repeat(64)}`,
      `           dosya   sha256 ${first.checksum}`,
    ]);
    expect(result.error).toBeInstanceOf(MigrationChecksumError);
    expect(result.error?.drifted).toEqual([drift]);
  });

  it('marks an applied file without a recorded checksum and still returns no error', () => {
    // Act
    const result = renderStatus(status({ unrecorded: [second] }));

    // Assert
    expect({ line: result.lines[1], error: result.error }).toEqual({
      line: 'applied  0002_second.sql  (checksum yok — sonraki up/down kaydeder)',
      error: null,
    });
  });
});
