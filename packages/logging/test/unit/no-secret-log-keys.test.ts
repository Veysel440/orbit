import { join } from 'node:path';

import { readSources } from '@orbit/core/testing';
import { describe, expect, it } from 'vitest';

import { SECRET_KEYS } from '../../src/index.js';

/**
 * Kaynak taraması (ADR-0005 E4): `log.<seviye>({ … })` / `request.log.*` çağrılarının ilk argümanındaki
 * nesne literalinde sır anahtarı olmamalı. Redaction ikinci savunmadır; birinci savunma sırrı log'a hiç
 * vermemektir. ESLint `files` glob'ları bu makinede güvenilir eşleşmediği için (Windows, non-ASCII kök) tarama testtir.
 *
 * BL-21: eşleşme tam-anahtar değil ön-ek/son-ek duyarlı — `sessionSecret`, `rawToken`, `apiKey`, `x-csrf-token`
 * gibi türevler de yakalanır; değer taşımayan kimlikleyiciler (`tokenId`, `tokenPrefix`) `ALLOWED_KEYS` ile izinli.
 */

/** Sır taşıyan anahtar kalıbı: ad bu köklerden birini içeriyorsa (büyük/küçük harf duyarsız; tireli başlık adları dahil). */
export const SECRET_KEY_RE =
  /^[\w-]*(?:token|secret|password|cookie|authorization|api[-_]?key)[\w-]*$/i;

/** Kalıba uysa da değer taşımayan kimlikleyiciler — yeni izin BURAYA eklenir (gerekçesiyle). */
export const ALLOWED_KEYS: readonly string[] = [
  'tokenId', // api_tokens.id
  'tokenIds',
  'tokenPrefix', // gösterim ön eki (`orb_ab12…`), sır değil
  'hasToken', // boolean
  'tokenCount',
  'sessionId',
  'csrf', // yalın bayrak/etiket (değer değil)
];
export const ALLOWED_KEY_RE = new RegExp(`^(?:${ALLOWED_KEYS.join('|')})$`);

/** Log çağrısının başı; ilk argüman nesne literali (`{` konumu = match.index + match[0].length - 1). */
const LOG_CALL_RE =
  /\b(?:log|logger|request\.log|app\.log|reply\.log)\.(?:fatal|error|warn|info|debug|trace)\(\s*\{/g;
/** Nesne literali segmentinin başındaki özellik adı: `key:`, `key` (shorthand), `'x-csrf-token':`, `"k":`. */
const PROP_KEY_RE = /^(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))\s*(?::|$)/;

export interface SecretLogKeyHit {
  key: string;
  /** 1 tabanlı satır numarası (log çağrısının başladığı satır). */
  line: number;
}

export function isSecretLogKey(key: string): boolean {
  if (ALLOWED_KEY_RE.test(key)) return false;
  return SECRET_KEYS.includes(key) || SECRET_KEY_RE.test(key);
}

/**
 * `open` = `{` konumu. Dengeli parantez/tırnak takibiyle nesnenin ÜST DÜZEY üyelerini döner (iç içe nesne,
 * dizi, çağrı ve string içindeki virgül/parantez üyeyi bölmez). Kapanış bulunamazsa kalan metin tek üye sayılır.
 */
function topLevelMembers(text: string, open: number): string[] {
  const members: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = open + 1;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '{' || ch === '[' || ch === '(') {
      depth += 1;
    } else if (ch === '}' || ch === ']' || ch === ')') {
      depth -= 1;
      if (depth === 0) {
        members.push(text.slice(start, i));
        return members;
      }
    } else if (ch === ',' && depth === 1) {
      members.push(text.slice(start, i));
      start = i + 1;
    }
  }
  members.push(text.slice(start));
  return members;
}

/** Üyenin değeri nesne literaliyse (`key: { … }`) onun içine de iner — iç içe sır da yakalanır. */
function collectObjectKeys(text: string, open: number, out: string[]): void {
  for (const member of topLevelMembers(text, open)) {
    const trimmed = member.trim();
    const prop = PROP_KEY_RE.exec(trimmed);
    const key = prop?.[1] ?? prop?.[2] ?? prop?.[3];
    if (key) out.push(key);
    const colon = prop ? trimmed.indexOf(':', (prop[0].length || 1) - 1) : -1;
    const value = colon === -1 ? '' : trimmed.slice(colon + 1).trim();
    if (value.startsWith('{')) collectObjectKeys(value, 0, out);
  }
}

export function findSecretLogKeyHits(text: string): SecretLogKeyHit[] {
  const hits: SecretLogKeyHit[] = [];
  for (const match of text.matchAll(LOG_CALL_RE)) {
    const line = text.slice(0, match.index).split('\n').length;
    const open = match.index + match[0].length - 1;
    const keys: string[] = [];
    collectObjectKeys(text, open, keys);
    for (const key of keys) if (isSecretLogKey(key)) hits.push({ key, line });
  }
  return hits;
}

export function findSecretLogKeys(text: string): string[] {
  return findSecretLogKeyHits(text).map((hit) => hit.key);
}

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
const scanRoots = ['apps', 'packages'];

describe('no secret keys in log call sites (source scan)', () => {
  it('detects forbidden keys in the first object argument (positive control)', () => {
    expect(findSecretLogKeys("log.info({ userId, token: created.token }, 'minted')")).toEqual([
      'token',
    ]);
    expect(findSecretLogKeys("request.log.warn({ cookie }, 'x')")).toEqual(['cookie']);
    expect(findSecretLogKeys("log.error({ err: error, csrfToken }, 'x')")).toEqual(['csrfToken']);
    expect(findSecretLogKeys("log.debug({ access_token: t }, 'x')")).toEqual(['access_token']);
    expect(findSecretLogKeys("log.info({ tokenId: t.id, code: 'X' }, 'ok')")).toEqual([]);
    expect(findSecretLogKeys("log.info({ err }, 'plain')")).toEqual([]);
  });

  it('BL-21: matches secret keys by prefix/suffix (sessionSecret, rawToken, apiKey, x-csrf-token) and allows value-free identifiers (tokenId, tokenPrefix)', () => {
    expect(findSecretLogKeys("log.info({ sessionSecret }, 'x')")).toEqual(['sessionSecret']);
    expect(findSecretLogKeys("log.warn({ rawToken: t }, 'x')")).toEqual(['rawToken']);
    expect(findSecretLogKeys('log.info({ apiKey: k })')).toEqual(['apiKey']);
    expect(findSecretLogKeys("log.info({ 'x-csrf-token': v })")).toEqual(['x-csrf-token']);
    expect(findSecretLogKeys("log.info({ tokenId: id, tokenPrefix: p }, 'ok')")).toEqual([]);
    expect(findSecretLogKeys("log.info({ err }, 'plain')")).toEqual([]);
  });

  it('a secret key after a nested object / call with commas / string with braces is still found, with the call line number', () => {
    expect(
      findSecretLogKeyHits(
        "const a = 1;\nlog.info(\n  { ctx: { userId, n: [1, 2] }, label: fn(a, 'x}'), rawToken },\n  'x',\n)",
      ),
    ).toEqual([{ key: 'rawToken', line: 2 }]);
    // iç içe nesne literali: 2+ seviye derinde sır redaction'a (BL-04 sonrası `*.k` tek seviye) yakalanmaz → tarama bulur
    expect(findSecretLogKeys("log.info({ a: { b: { id_token: t } }, tokenId }, 'x')")).toEqual([
      'id_token',
    ]);
  });

  it('ALLOWED_KEYS entries never match the secret pattern once allowed; every SECRET_KEYS entry is caught', () => {
    for (const key of ALLOWED_KEYS) expect(isSecretLogKey(key)).toBe(false);
    for (const key of SECRET_KEYS) expect(isSecretLogKey(key)).toBe(true);
    expect(isSecretLogKey('passwordHash')).toBe(true);
    expect(isSecretLogKey('x-api-key')).toBe(true);
    expect(isSecretLogKey('userId')).toBe(false);
  });

  it('apps/* and packages/* sources (excluding test/testing) never log a secret key', () => {
    const offenders = readSources(repoRoot, scanRoots).flatMap(({ rel, text }) =>
      findSecretLogKeyHits(text).map(({ key, line }) => `${rel}:${line}: ${key}`),
    );
    expect(offenders).toEqual([]);
  });
});
