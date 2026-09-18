import { join } from 'node:path';

import { readSources } from '@orbit/core/testing';
import { describe, expect, it } from 'vitest';

import { SECRET_KEYS } from '../../src/index.js';

/**
 * Kaynak taraması (ADR-0005 E4): `log.<seviye>({ … })` / `request.log.*` çağrılarının ilk argümanındaki
 * nesne literalinde sır anahtarı olmamalı. Redaction ikinci savunmadır; birinci savunma sırrı log'a hiç
 * vermemektir. ESLint `files` glob'ları bu makinede güvenilir eşleşmediği için (Windows, non-ASCII kök) tarama testtir.
 */
const FORBIDDEN_KEYS = [...SECRET_KEYS];

const LOG_CALL_RE =
  /\b(?:log|logger|request\.log|app\.log|reply\.log)\.(?:fatal|error|warn|info|debug|trace)\(\s*\{([^}]*)\}/g;
const KEY_RE = new RegExp(String.raw`(?:^|[,{\s])(${FORBIDDEN_KEYS.join('|')})\s*(?::|,|$)`);

export function findSecretLogKeys(text: string): string[] {
  const hits: string[] = [];
  for (const match of text.matchAll(LOG_CALL_RE)) {
    const body = match[1] ?? '';
    const key = KEY_RE.exec(body);
    if (key?.[1]) hits.push(key[1]);
  }
  return hits;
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

  it('apps/* and packages/* sources (excluding test/testing) never log a secret key', () => {
    const offenders = readSources(repoRoot, scanRoots)
      .map(({ rel, text }) => ({ rel, hits: findSecretLogKeys(text) }))
      .filter(({ hits }) => hits.length > 0)
      .map(({ rel, hits }) => `${rel}: ${hits.join(', ')}`);
    expect(offenders).toEqual([]);
  });
});
