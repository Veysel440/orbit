import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { readSources, type ScannedFile } from '@orbit/core/testing';
import { describe, expect, it } from 'vitest';

/**
 * P0.2 §5 / ADR-0005 E6 (S11): uygulama kodu tenant verisine yalnızca `db.tenant()` içinde dokunur; `db.db`
 * (bağlamsız Drizzle) yalnızca gerekçeli allowlist'te. RLS yüzünden `db.db` tenant tablolarında boş küme
 * görür — hata değil ama "neden boş?" tuzağı; global tablolar (tenants/users) ve outbox relay istisnadır.
 * ESLint `files` glob'ları bu makinede güvenilir eşleşmediği için kural kaynak taramasıdır.
 */
/** `db.db` (bağlamsız Drizzle) ve `db.sql` (ham postgres.js): ikisi de RLS bağlamı taşımaz. */
const RAW_DB_RE = /\bdb\.(db|sql)\b/;

/** Gerekçeli istisnalar (repo köküne göre yol → neden). Yeni satır = gerekçe + ADR referansı. */
export const RAW_DB_ALLOWLIST: ReadonlyMap<string, string> = new Map([
  [
    'packages/modules/identity/src/application/tenants.ts',
    'global `tenants` okuması (createTenant slug kontrolü, provisionTenant) — tenant bağlamı henüz yok (ADR-0002 §1)',
  ],
  [
    'packages/modules/identity/src/application/auth/start-login.ts',
    'login öncesi slug → tenant (global tablo)',
  ],
  [
    'packages/modules/identity/src/application/auth/complete-login.ts',
    'callback: flow çerezindeki tenant id → global `tenants`',
  ],
  [
    'packages/modules/identity/src/application/auth/dev-login.ts',
    'dev login: slug → tenant (global)',
  ],
  [
    'packages/modules/identity/src/jobs/purge-sessions.ts',
    'purge job: aktif tenant listesi (global), silme tenant tenant `db.tenant()` içinde',
  ],
  [
    'apps/worker/src/events/relay.ts',
    'outbox relay: tenantları kesen tek okuyucu/yazıcı (ADR-0003; `outbox_events` allowlist tablosu)',
  ],
  [
    'apps/api/src/cli/seed.ts',
    'seed: `acme` var mı (global `tenants`), tenant yazımları `db.tenant()` içinde',
  ],
  [
    'apps/api/src/server.ts',
    'composition root: boot doğrulaması `assertSessionTimeouts(db.sql, …)` (ADR-0005 E6) — tenant verisi okumaz',
  ],
  [
    'apps/worker/src/main.ts',
    'composition root: boot doğrulaması `assertSessionTimeouts(db.sql, …)` (ADR-0005 E6) — tenant verisi okumaz',
  ],
]);

export type ScannedSource = ScannedFile;

/** Allowlist dışında `db.db`/`db.sql` kullanan dosyalar (yollar `/` ile). */
export function findRawDbOffenders(
  sources: readonly ScannedSource[],
  allowlist: ReadonlyMap<string, string> = RAW_DB_ALLOWLIST,
): string[] {
  return sources
    .filter(({ text }) => RAW_DB_RE.test(text))
    .map(({ rel }) => rel)
    .filter((rel) => !allowlist.has(rel));
}

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
/** `packages` tamamı (db kendi src'si dahil: `db.sql` yalnızca client/outbox/testing'de olmalı). */
const scanRoots = ['apps', 'packages'];

describe('no raw `db.db` outside the allowlist (source scan)', () => {
  it('flags a file using db.db that is not allowlisted; allowlisted and tenant-only files pass (negative control)', () => {
    const sources: ScannedSource[] = [
      {
        rel: 'packages/modules/fake/src/application/list.ts',
        text: 'const rows = await db.db.select();',
      },
      {
        rel: 'packages/modules/fake/src/application/ok.ts',
        text: 'await db.tenant(ctx, (tx) => tx.select());',
      },
      { rel: 'apps/worker/src/events/relay.ts', text: 'db.db.transaction(...)' },
      { rel: 'packages/modules/fake/src/x.ts', text: 'const mydb = { db: 1 }; mydb.db; dbx.db;' },
    ];
    expect(findRawDbOffenders(sources)).toEqual(['packages/modules/fake/src/application/list.ts']);
    expect(findRawDbOffenders(sources, new Map())).toEqual([
      'packages/modules/fake/src/application/list.ts',
      'apps/worker/src/events/relay.ts',
    ]);
  });

  it('every allowlist entry still exists and still uses db.db (no stale exceptions)', () => {
    for (const [rel, reason] of RAW_DB_ALLOWLIST) {
      const file = join(repoRoot, ...rel.split('/'));
      expect(existsSync(file), `${rel}: ${reason}`).toBe(true);
      expect(
        RAW_DB_RE.test(readFileSync(file, 'utf8')),
        `${rel} artık db.db kullanmıyor — allowlist'ten çıkar`,
      ).toBe(true);
    }
  });

  it('apps/* and packages/* sources (excluding test/testing) use db.db / db.sql only where allowlisted', () => {
    const sources = readSources(repoRoot, scanRoots);
    expect(sources.length).toBeGreaterThan(50);
    expect(findRawDbOffenders(sources)).toEqual([]);
  });
});
