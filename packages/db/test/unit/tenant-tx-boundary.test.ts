import { join } from 'node:path';

import { DEFAULT_SKIP_DIRS, readSources, type ScannedFile } from '@orbit/core/testing';
import { describe, expect, it } from 'vitest';

/**
 * BL-11 / K-02 — `TenantTx` sınırı (kaynak tarama). Modül kodunda sorgu yalnızca `infrastructure/` katmanında
 * yazılır; application/domain/http/events/jobs katmanları tutamağı (`TenantTx`) yalnızca port'lara taşır.
 * Opak brand (tip düzeyi) bu kuralı derleyicide zorlar; bu tarama brand'ı delen iki kaçağı da kapatır:
 *   (a) Drizzle sorgu metodu çağrısı (`tx.select(`, `ctx.tx.select(`, `exec.execute(` …)
 *   (b) tutamağı açan `drizzleTx(` / `drizzleExecutor(` çağrısı
 *   (c) `drizzle-orm` (alt yollar dahil) import'u — `sql`/`eq` yalnızca infrastructure'da anlamlı
 *   (d) `db.sql\`…\`` ham postgres.js şablonu
 * Kural (a) alıcı olarak `db`'yi de görür: global okumalar için application'a taşınan bağlamsız havuz
 * (`db.db.select(`) tutamak brand'ının dışında kalan tek sorgu yoludur (A1 review, arch MAJOR).
 * Kapsam: `packages/modules/<m>/src/**`, `infrastructure/` ve `testing/` HARİÇ; `apps/<a>/src/**`'de yalnızca (b)
 * (composition root'lar tutamağı açmaz; relay'in bağlamsız havuz yolu no-raw-db allowlist'inde).
 * Bilinen sınır: takma ad (`const p = db.db; p.select(`) ve listede olmayan alıcı adları (`pool.`, `conn.`) görülmez —
 * global okuma yolunun opak tutamağa (`GlobalReader`) çevrilmesi M1 kararı (docs/audits/backlog.md). ESLint `files` glob'ları bu
 * makinede güvenilir eşleşmediği için kural kaynak taramasıdır (no-raw-db / module-table-ownership kalıbı).
 */

export const TX_QUERY_CALL_RE =
  /\b(tx|trx|exec|executor|db)\s*\.\s*(select|selectDistinct|insert|update|delete|execute|transaction|query)\s*\(/;
export const RAW_SQL_TAG_RE = /\bdb\s*\.\s*sql\s*`/;
export const UNWRAP_CALL_RE = /\b(drizzleTx|drizzleExecutor)\s*\(/;
export const DRIZZLE_IMPORT_RE =
  /(\bfrom\s*['"]drizzle-orm(\/[^'"]*)?['"]|\bimport\s*\(\s*['"]drizzle-orm(\/[^'"]*)?['"]\s*\))/;

export type BoundaryRule = 'tx-query-call' | 'unwrap-call' | 'drizzle-import' | 'raw-sql-tag';

const RULES: ReadonlyArray<{ rule: BoundaryRule; re: RegExp }> = [
  { rule: 'tx-query-call', re: TX_QUERY_CALL_RE },
  { rule: 'unwrap-call', re: UNWRAP_CALL_RE },
  { rule: 'drizzle-import', re: DRIZZLE_IMPORT_RE },
  { rule: 'raw-sql-tag', re: RAW_SQL_TAG_RE },
];
// apps/<a>/src: yalnızca tutamak açıcı yasağı
const APP_RULES: ReadonlyArray<{ rule: BoundaryRule; re: RegExp }> = [
  { rule: 'unwrap-call', re: UNWRAP_CALL_RE },
];
const APP_SRC_RE = /^apps\/[^/]+\/src\//;

const MODULE_SRC_RE = /^packages\/modules\/[^/]+\/src\//;
const EXEMPT_LAYER_RE = /^packages\/modules\/[^/]+\/src\/(infrastructure|testing)\//;

/** Kuralın uygulandığı dosya mı: modül `src/`'si, infrastructure/testing dışı. */
export function isBoundaryScoped(rel: string): boolean {
  return MODULE_SRC_RE.test(rel) && !EXEMPT_LAYER_RE.test(rel);
}

/** İhlaller `<rel>: <kural>` biçiminde (dosya başına kural başına bir satır). */
export function findTxBoundaryOffenders(sources: readonly ScannedFile[]): string[] {
  return sources.flatMap(({ rel, text }) => {
    const rules = isBoundaryScoped(rel) ? RULES : APP_SRC_RE.test(rel) ? APP_RULES : [];
    return rules.filter(({ re }) => re.test(text)).map(({ rule }) => `${rel}: ${rule}`);
  });
}

/** Pozitif kontrol için: metindeki kural (a) eşleşme sayısı. */
export function countTxQueryCalls(text: string): number {
  return text.match(new RegExp(TX_QUERY_CALL_RE.source, 'g'))?.length ?? 0;
}

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
/** `testing/` + `test/` varsayılan olarak budanır; infrastructure pozitif kontrol için okunur. */
const moduleSources = readSources(repoRoot, ['packages/modules'], { skipDirs: DEFAULT_SKIP_DIRS });
const appSources = readSources(repoRoot, ['apps'], { skipDirs: DEFAULT_SKIP_DIRS });

describe('TenantTx boundary: queries only in modules/*/src/infrastructure (source scan, BL-11)', () => {
  describe('rule (a) Drizzle query method calls', () => {
    it('flags tx.select / ctx.tx.select / exec.execute in application code; the same text in infrastructure passes (negative control)', () => {
      // Arrange
      const text = [
        'const rows = await ctx.tx.select().from(t);',
        'await exec\n  .execute(q);',
        'await trx . transaction(async () => undefined);',
      ].join('\n');
      const sources: ScannedFile[] = [
        { rel: 'packages/modules/fake/src/application/list.ts', text },
        { rel: 'packages/modules/fake/src/infrastructure/repo.ts', text },
        { rel: 'packages/modules/fake/src/testing/in-memory.ts', text },
      ];

      // Act
      const offenders = findTxBoundaryOffenders(sources);

      // Assert
      expect(offenders).toEqual(['packages/modules/fake/src/application/list.ts: tx-query-call']);
      expect(countTxQueryCalls(text)).toBe(3);
    });

    it('does not flag port calls that merely pass the handle (repo.members.update(tx, …), db.tenant(ctx, (tx) => …))', () => {
      // Arrange
      const sources: ScannedFile[] = [
        {
          rel: 'packages/modules/fake/src/application/ok.ts',
          text: [
            'await deps.repo.members.update(ctx.tx, userId, patch);',
            'await db.tenant(ctx, (tx) => deps.repo.roles.delete({ tx, tenantId }, id));',
            'const txSelect = tx.selectedIds;',
          ].join('\n'),
        },
      ];

      // Act
      const offenders = findTxBoundaryOffenders(sources);

      // Assert
      expect(offenders).toEqual([]);
    });

    it('positive control: the real infrastructure files contain query code the rules see (rule a or b)', () => {
      // Arrange — brand sonrası infrastructure sorguyu tutamağı açarak yazar (`drizzleTx(tx).select(`): kural (a)
      // alıcıyı `tx)` olarak görmez, kural (b) görür. İkisinin toplamı "desen gerçek sorgu kodunu görüyor" kanıtı.
      const infrastructure = moduleSources.filter(({ rel }) =>
        /^packages\/modules\/[^/]+\/src\/infrastructure\//.test(rel),
      );

      // Act
      const matches = infrastructure.reduce(
        (n, { text }) =>
          n +
          countTxQueryCalls(text) +
          (text.match(new RegExp(UNWRAP_CALL_RE.source, 'g'))?.length ?? 0),
        0,
      );

      // Assert
      expect(infrastructure.length).toBeGreaterThan(0);
      expect(matches).toBeGreaterThan(0);
    });
  });

  describe('rule (a) with the db receiver and rule (d) raw db.sql tag (global-read path, A1 review arch MAJOR)', () => {
    it('flags db.db.select( and db.sql` in application code; passing db.db as an argument and db.tenant( pass', () => {
      // Arrange
      const sources: ScannedFile[] = [
        {
          rel: 'packages/modules/fake/src/application/login.ts',
          text: 'const rows = await db.db.select().from(schema.tenants);',
        },
        {
          rel: 'packages/modules/fake/src/jobs/purge.ts',
          text: 'const rows = await db.sql`SELECT 1`;',
        },
        {
          rel: 'packages/modules/fake/src/application/ok.ts',
          text: 'await deps.repo.tenants.findBySlug(db.db, slug); await db.tenant(ctx, (tx) => f(tx));',
        },
      ];

      // Act
      const offenders = findTxBoundaryOffenders(sources);

      // Assert
      expect(offenders).toEqual([
        'packages/modules/fake/src/application/login.ts: tx-query-call',
        'packages/modules/fake/src/jobs/purge.ts: raw-sql-tag',
      ]);
    });

    it('apps/*/src: unwrapping the handle is flagged; the relay pool path (db.db.transaction) is not a boundary rule there', () => {
      // Arrange
      const sources: ScannedFile[] = [
        { rel: 'apps/api/src/plugins/x.ts', text: 'const raw = drizzleTx(request.tx);' },
        {
          rel: 'apps/worker/src/events/relay.ts',
          text: 'await db.db.transaction(async (tx) => tick(tx));',
        },
      ];

      // Act
      const offenders = findTxBoundaryOffenders(sources);

      // Assert
      expect(offenders).toEqual(['apps/api/src/plugins/x.ts: unwrap-call']);
    });

    it('real repo: apps/*/src never unwraps the handle', () => {
      // Arrange / Act
      const offenders = findTxBoundaryOffenders(appSources);

      // Assert
      expect(appSources.length).toBeGreaterThan(20);
      expect(offenders).toEqual([]);
    });
  });

  describe('rule (b) unwrapping the opaque handle', () => {
    it('flags drizzleTx( / drizzleExecutor( outside infrastructure; infrastructure passes (negative control)', () => {
      // Arrange
      const sources: ScannedFile[] = [
        {
          rel: 'packages/modules/fake/src/http/routes.ts',
          text: 'const raw = drizzleTx(tx);',
        },
        {
          rel: 'packages/modules/fake/src/domain/rule.ts',
          text: 'const e = drizzleExecutor (exec);',
        },
        {
          rel: 'packages/modules/fake/src/infrastructure/repo.ts',
          text: 'const raw = drizzleTx(tx); const e = drizzleExecutor(exec);',
        },
      ];

      // Act
      const offenders = findTxBoundaryOffenders(sources);

      // Assert
      expect(offenders).toEqual([
        'packages/modules/fake/src/http/routes.ts: unwrap-call',
        'packages/modules/fake/src/domain/rule.ts: unwrap-call',
      ]);
    });
  });

  describe('rule (c) drizzle-orm imports', () => {
    it('flags static, type-only, sub-path and dynamic drizzle-orm imports outside infrastructure (negative control)', () => {
      // Arrange
      const sources: ScannedFile[] = [
        {
          rel: 'packages/modules/fake/src/application/a.ts',
          text: "import { sql } from 'drizzle-orm';",
        },
        {
          rel: 'packages/modules/fake/src/application/b.ts',
          text: 'import type { PgTable } from "drizzle-orm/pg-core";',
        },
        {
          rel: 'packages/modules/fake/src/events/c.ts',
          text: "const { eq } = await import('drizzle-orm');",
        },
        {
          rel: 'packages/modules/fake/src/infrastructure/d.ts',
          text: "import { sql } from 'drizzle-orm';",
        },
        {
          rel: 'packages/modules/fake/src/application/e.ts',
          text: "import { schema } from '@orbit/db'; // drizzle-orm değil",
        },
      ];

      // Act
      const offenders = findTxBoundaryOffenders(sources);

      // Assert
      expect(offenders).toEqual([
        'packages/modules/fake/src/application/a.ts: drizzle-import',
        'packages/modules/fake/src/application/b.ts: drizzle-import',
        'packages/modules/fake/src/events/c.ts: drizzle-import',
      ]);
    });
  });

  it('real repo: no module file outside infrastructure/testing calls tx query methods, unwraps the handle or imports drizzle-orm', () => {
    // Arrange
    const scoped = moduleSources.filter(({ rel }) => isBoundaryScoped(rel));

    // Act
    const offenders = findTxBoundaryOffenders(moduleSources);

    // Assert
    expect(scoped.length).toBeGreaterThan(40);
    expect(offenders).toEqual([]);
  });
});
