/**
 * @orbit/core/testing — kaynak-tarama testleri için ortak yardımcı. YALNIZCA test dosyalarından import edilir.
 *
 * Neden: `readdirSync(dir, { recursive: true })` pnpm `node_modules` junction'larına iner (Windows'ta on binlerce
 * girdi, ~4 s/kök) ve süzme sonradan yapılır; burada dizin adına göre İNMEDEN budanır (db-specialist Adım 3 ölçümü:
 * 3 tarama testi ≈ 22 s → < 1 s).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export interface WalkOptions {
  /** Atlanan dizin adları (her seviyede); varsayılan: bağımlılık/üretim/test dizinleri. */
  skipDirs?: ReadonlySet<string>;
  /** Dosya uzantısı süzgeci; varsayılan `.ts`. */
  extensions?: readonly string[];
}

export const DEFAULT_SKIP_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  'coverage',
  'test',
  'testing',
  '.next',
  '.turbo',
  '.drizzle',
]);

export interface ScannedFile {
  /** Repo köküne (ya da verilen `relativeTo`'ya) göre `/` ayraçlı yol. */
  rel: string;
  text: string;
}

/** Dizini özyinelemeli yürür; `.` ile başlayan ve `skipDirs`'teki dizinlere hiç girmez. Dosya yolları (mutlak). */
export function walkSourceFiles(root: string, options: WalkOptions = {}): string[] {
  const skip = options.skipDirs ?? DEFAULT_SKIP_DIRS;
  const extensions = options.extensions ?? ['.ts'];
  const out: string[] = [];
  const visit = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // yok olan kök (ör. henüz oluşmamış paket) sessizce atlanır
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || skip.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && extensions.some((ext) => entry.name.endsWith(ext))) out.push(full);
    }
  };
  if (isDirectory(root)) visit(root);
  return out;
}

/** Birden çok kökü okur; `rel` her zaman `/` ayraçlı (Windows'ta allowlist karşılaştırması için). */
export function readSources(
  repoRoot: string,
  roots: readonly string[],
  options: WalkOptions = {},
): ScannedFile[] {
  return roots.flatMap((root) =>
    walkSourceFiles(join(repoRoot, ...root.split('/')), options).map((file) => ({
      rel: relative(repoRoot, file).split(sep).join('/'),
      text: readFileSync(file, 'utf8'),
    })),
  );
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
