// table / agg / compare / compare-warm ortak yardımcıları: sonuç dizini, koşu dosyalarını çözme, stdout.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** measure.mts ile aynı kural: `A3_OUT` ya da `tools/measure/a3/results/` (git'te izlenmez). */
export const OUT_DIR = resolve(process.env.A3_OUT ?? join(HERE, 'results'));

/** Tablo satırı basar (`no-console`: betik çıktısı stdout'a `process.stdout.write` ile gider). */
export const print = (line = '') => {
  process.stdout.write(`${line}\n`);
};

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Etiketin tüm koşu dosyaları (`results-<etiket>-<ISO zaman>.json`), eskiden yeniye. */
export const labelFiles = (label) => {
  if (!existsSync(OUT_DIR)) return [];
  const re = new RegExp(`^results-${escapeRe(label)}-\\d{4}-\\d{2}-\\d{2}T.*\\.json$`);
  return readdirSync(OUT_DIR)
    .filter((f) => re.test(f))
    .sort()
    .map((f) => join(OUT_DIR, f));
};

/**
 * Bir argümanı koşu dosyalarına çevirir: `.json` içeriyorsa virgülle ayrılmış dosya listesi (önce olduğu gibi,
 * yoksa sonuç dizininde aranır), değilse etiket (sonuç dizinindeki o etiketin tüm koşuları).
 */
export const resolveRuns = (arg) => {
  if (arg.includes('.json')) {
    return arg.split(',').map((f) => (existsSync(f) ? resolve(f) : join(OUT_DIR, f)));
  }
  const files = labelFiles(arg);
  if (files.length === 0) throw new Error(`sonuç yok: ${arg} (${OUT_DIR})`);
  return files;
};

export const loadRun = (file) => JSON.parse(readFileSync(file, 'utf8'));

export const loadRuns = (arg) => resolveRuns(arg).map(loadRun);
