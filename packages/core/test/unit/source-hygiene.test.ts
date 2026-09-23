import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { DEFAULT_SKIP_DIRS, readSources } from '../../src/testing/index.js';

/**
 * Kaynak hijyeni (BL-67 / G1-a review LOW-1): kaynak, test ve belge dosyalarında literal kontrol karakteri
 * (`\x00`, `\x01`, `\x07`…) bulunmaz — ripgrep/CBM dosyayı ikili sayar (Grep tabanlı denetimler kör kalır) ve
 * editör/format karakteri düşürürse "kontrol karakteri reddedilir" testleri sessizce hiçbir şey sınamaz.
 * Kontrol karakteri gerektiren test verisi kaçışlı yazılır (`'\x01'`, `/[\x00-\x1f\x7f]/`).
 *
 * Tarama ayrıca Trojan Source (CVE-2021-42574) bidi denetim karakterlerini (U+202A–202E, U+2066–2069) ve
 * görünmez biçim karakterlerini (ZWSP U+200B, LRM/RLM U+200E/F, BOM U+FEFF) yakalar; ZWJ/ZWNJ serbest
 * (emoji dizileri, Farsça).
 */
const CONTROL_BYTE_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202A-\u202E\u2066-\u2069\u200B\u200E\u200F\uFEFF]/;

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
/** Testler ve `src/testing` de taranır (kontrol karakteri en çok oraya sızıyor). */
const skipDirs = new Set([...DEFAULT_SKIP_DIRS].filter((d) => d !== 'test' && d !== 'testing'));

export function findControlBytes(text: string): number | null {
  const match = CONTROL_BYTE_RE.exec(text);
  return match ? match.index : null;
}

describe('source hygiene: no literal control / bidi / invisible characters (source scan)', () => {
  it('detects a control byte and reports its offset (positive control)', () => {
    expect(findControlBytes(`const x = '/a${String.fromCharCode(0)}b';`)).toBe(13);
    expect(findControlBytes("const y = '/a\\u0000b'; // escaped")).toBeNull();
    expect(findControlBytes('tab\tand\r\nnewlines are fine')).toBeNull();
    expect(findControlBytes(`admin${String.fromCharCode(0x202e)}nimda`)).toBe(5); // RLO (Trojan Source)
    expect(findControlBytes(`a${String.fromCharCode(0x200d)}b`)).toBeNull(); // ZWJ serbest
  });

  it('apps/*, packages/* (tests included) and docs/* carry no literal control, bidi or invisible character', () => {
    const files = readSources(repoRoot, ['apps', 'packages', 'docs'], {
      skipDirs,
      extensions: ['.ts', '.tsx', '.md', '.sql', '.yml', '.json'],
    });
    expect(files.length).toBeGreaterThan(100); // tarama gerçekten dosya buluyor (sıfır-kontrol)
    const offenders = files
      .map(({ rel, text }) => ({ rel, at: findControlBytes(text) }))
      .filter((f): f is { rel: string; at: number } => f.at !== null)
      .map(({ rel, at }) => `${rel}@${at}`);
    expect(offenders).toEqual([]);
  });
});
