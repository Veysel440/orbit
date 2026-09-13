/**
 * Elle yazılan SQL migration dosyalarının saf (DB'siz) ayrıştırma ve planlama mantığı.
 *
 * Dosya biçimi: `migrations/NNNN_<slug>.sql`
 *
 *   -- transaction: false      (opsiyonel; CREATE INDEX CONCURRENTLY gibi tx dışı komutlar için)
 *   -- up
 *   CREATE TABLE ...;
 *   -- down
 *   DROP TABLE ...;
 *
 * Kurallar: numaralar 0001'den başlar, ardışıktır; her dosyada `-- up` ve `-- down` bölümü zorunludur;
 * uygulanmış bir migration dosyası silinemez/yeniden numaralanamaz (CLAUDE.md: mevcut migration düzenlenmez).
 */

export interface Migration {
  version: number;
  name: string;
  fileName: string;
  up: string;
  down: string;
  /** `-- transaction: false` başlığı varsa `false`; migration tek bir transaction içinde ÇALIŞMAZ. */
  transactional: boolean;
}

export class MigrationParseError extends Error {
  constructor(
    readonly fileName: string,
    message: string,
  ) {
    super(`${fileName}: ${message}`);
    this.name = 'MigrationParseError';
  }
}

export class MigrationPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationPlanError';
  }
}

const FILE_NAME_RE = /^(\d{4})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;
const UP_MARKER_RE = /^--\s*up\s*$/i;
const DOWN_MARKER_RE = /^--\s*down\s*$/i;
const TRANSACTION_RE = /^--\s*transaction\s*:\s*(true|false)\s*$/i;

export function parseMigrationFileName(fileName: string): { version: number; name: string } | null {
  const match = FILE_NAME_RE.exec(fileName);
  if (!match) return null;
  return { version: Number.parseInt(match[1]!, 10), name: match[2]! };
}

export function parseMigration(fileName: string, content: string): Migration {
  const header = parseMigrationFileName(fileName);
  if (!header) {
    throw new MigrationParseError(fileName, 'file name must match NNNN_<snake_case_slug>.sql');
  }
  if (header.version === 0) {
    throw new MigrationParseError(fileName, 'migration numbering starts at 0001');
  }

  const lines = content.split(/\r?\n/);
  let upIndex = -1;
  let downIndex = -1;
  let transactional = true;

  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (UP_MARKER_RE.test(trimmed)) {
      if (upIndex !== -1) throw new MigrationParseError(fileName, 'duplicate `-- up` marker');
      upIndex = index;
    } else if (DOWN_MARKER_RE.test(trimmed)) {
      if (downIndex !== -1) throw new MigrationParseError(fileName, 'duplicate `-- down` marker');
      downIndex = index;
    } else {
      const tx = TRANSACTION_RE.exec(trimmed);
      if (tx) {
        if (upIndex !== -1) {
          throw new MigrationParseError(fileName, '`-- transaction:` must appear before `-- up`');
        }
        transactional = tx[1]!.toLowerCase() === 'true';
      }
    }
  });

  if (upIndex === -1) throw new MigrationParseError(fileName, 'missing `-- up` marker');
  if (downIndex === -1) throw new MigrationParseError(fileName, 'missing `-- down` marker');
  if (downIndex < upIndex)
    throw new MigrationParseError(fileName, '`-- down` must come after `-- up`');

  const up = lines
    .slice(upIndex + 1, downIndex)
    .join('\n')
    .trim();
  const down = lines
    .slice(downIndex + 1)
    .join('\n')
    .trim();
  if (up.length === 0) throw new MigrationParseError(fileName, '`-- up` section is empty');

  return { version: header.version, name: header.name, fileName, up, down, transactional };
}

/** Sıralar ve numaralandırmayı doğrular: kopya yok, boşluk yok, 1'den başlar. */
export function validateSequence(migrations: readonly Migration[]): Migration[] {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  sorted.forEach((migration, index) => {
    const expected = index + 1;
    if (migration.version === expected) return;
    const previous = sorted[index - 1];
    if (previous && previous.version === migration.version) {
      throw new MigrationPlanError(
        `duplicate migration version ${pad(migration.version)}: ${previous.fileName}, ${migration.fileName}`,
      );
    }
    throw new MigrationPlanError(
      `migration numbering gap: expected ${pad(expected)}, found ${migration.fileName}`,
    );
  });
  return sorted;
}

/**
 * Uygulanacak migration'ları artan sırada döner.
 * Uygulanmış olup dosyası olmayan ya da sırası bozuk (uygulanmamış eski numara) durumlarda hata.
 */
export function planUp(
  available: readonly Migration[],
  appliedVersions: readonly number[],
  target?: number,
): Migration[] {
  const sorted = validateSequence(available);
  const applied = new Set(appliedVersions);
  const byVersion = new Map(sorted.map((m) => [m.version, m]));

  for (const version of applied) {
    if (!byVersion.has(version)) {
      throw new MigrationPlanError(
        `migration ${pad(version)} is applied in the database but its file is missing`,
      );
    }
  }

  const maxApplied = Math.max(0, ...applied);
  const pending = sorted.filter((m) => !applied.has(m.version));
  const outOfOrder = pending.find((m) => m.version < maxApplied);
  if (outOfOrder) {
    throw new MigrationPlanError(
      `migration ${outOfOrder.fileName} is pending but a later migration (${pad(maxApplied)}) is already applied; renumber it`,
    );
  }

  return target === undefined ? pending : pending.filter((m) => m.version <= target);
}

/** Geri alınacak migration'ları azalan sırada döner (son uygulanan ilk). */
export function planDown(
  available: readonly Migration[],
  appliedVersions: readonly number[],
  steps = 1,
): Migration[] {
  if (!Number.isInteger(steps) || steps < 1) {
    throw new MigrationPlanError(`steps must be a positive integer, got ${String(steps)}`);
  }
  const sorted = validateSequence(available);
  const byVersion = new Map(sorted.map((m) => [m.version, m]));
  const applied = [...new Set(appliedVersions)].sort((a, b) => b - a);

  return applied.slice(0, steps).map((version) => {
    const migration = byVersion.get(version);
    if (!migration) {
      throw new MigrationPlanError(`cannot roll back ${pad(version)}: migration file is missing`);
    }
    if (migration.down.length === 0) {
      throw new MigrationPlanError(
        `cannot roll back ${migration.fileName}: \`-- down\` section is empty`,
      );
    }
    return migration;
  });
}

export function pad(version: number): string {
  return String(version).padStart(4, '0');
}
