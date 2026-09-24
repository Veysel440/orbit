import { join } from 'node:path';

import { readSources, type ScannedFile } from '@orbit/core/testing';
import { getTableColumns, is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { DEFAULT_RLS_ALLOWLIST, schema } from '../../src/index.js';

/**
 * BL-54 / BL-94 / K-03 — tenant izolasyonunun İKİNCİ hattı (kaynak tarama). RLS (birinci hat, BL-08/K-04)
 * yanlış bir policy ile açılırsa repository yine yalnızca kendi tenant'ının satırlarını hedeflemeli: modül
 * `infrastructure/` dosyalarında kiracı tablosunu hedefleyen her ifade `forTenant(T, tx)` içerir
 * (`eq(T.tenantId, tx.tenantId)`; tenant id opak `TenantTx` tutamağından, BL-11/K-02).
 *
 * Hedefleme biçimleri (ifade = yorumları atılmış metnin `;` ile bölünmüş parçası):
 *   `.from(T)` · `.update(T)` · `.delete(T)` (T yalın ad ya da `schema.T`) · `sql` şablonunda
 *   `FROM ${T}` / `JOIN ${T}` / `UPDATE ${T}`
 * Join kuralı: `.innerJoin(T, …)` / `.leftJoin(T, …)` (right/full dahil) join koşulunda tenant eşitliği taşır
 * (`T.tenantId` ya da `forTenant(T,` aynı ifadede) — sürücü tablo forTenant ile süzülünce join'lenen tablo da
 * aynı tenant'a bağlanır. Yasak (infrastructure'da): Drizzle relational API (`.query.T`, tablo adını gizler) ve
 * `alias(` (takma adlı tablo taramadan kaçar).
 * Kapsam DIŞI (bilinçli): `.insert(T)` — tenant_id değerlerde yazılır ve RLS `WITH CHECK` + bileşik FK'lar zorlar.
 * Bilinen sınır: kural İFADE düzeyindedir — aynı `;` parçasındaki tek `forTenant(T,` o parçadaki tüm T hedeflerini
 * aklar (ör. alt sorgudaki filtre dış `DELETE FROM ${T} WHERE ctid IN (…)`'yu); tablo yeniden bağlama
 * (`const s = sessions`) görülmez. Kod incelemesi bu iki kalıbı ayrıca denetler.
 * Not: `sql` şablonundaki ilişkili alt sorgu (`FROM ${T} alias WHERE alias.tenant_id = ${outer.tenantId}`) da
 * `FROM ${T}` biçimidir ve kural gereği `forTenant(T,` ister — `forTenant` `"<tablo>"."tenant_id"` bastığı için
 * alt sorgu takma adsız yazılmalıdır.
 */

/**
 * `tenant_id` sütunu OLMAYAN (global) tablolar — açık allowlist. Anahtar = `schema` export adı. Yeni global
 * tablo = buraya gerekçe + ADR-0002 notu; türetilmiş küme bu anahtarlarla birebir eşleşmek zorunda.
 */
export const GLOBAL_TABLES: Readonly<Record<string, string>> = {
  tenants:
    'kiracının kendisi (ADR-0002 §1): login öncesi slug ile okunur; tenant_id sütunu yok, RLS allowlist',
  users:
    'global kullanıcı (ADR-0002 §1): birden çok tenantta üye olabilir; tenant erişimi tenant_members join ile',
  userIdentities:
    'OIDC (issuer, subject) → kullanıcı (ADR-0005): login öncesi, tenant bağlamı yokken okunur; global',
};

function schemaTables(): Array<{ name: string; hasTenantId: boolean }> {
  return Object.entries(schema)
    .filter(([, value]) => is(value, PgTable))
    .map(([name, value]) => ({
      name,
      hasTenantId: 'tenantId' in getTableColumns(value as PgTable),
    }));
}

/** `schema`'dan türetilen kiracı tabloları (tenantId sütunu olan export adları). */
export const TENANT_TABLES: readonly string[] = schemaTables()
  .filter((t) => t.hasTenantId)
  .map((t) => t.name);

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Blok ve satır yorumlarını atar (`://` URL'lerine dokunmaz). Blok yorumların satır sonları korunur: ihlal
 * mesajındaki satır numarası kaynak dosyayla aynı kalsın.
 */
export function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''))
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

export interface Statement {
  text: string;
  /** Parçanın dosyadaki ilk satırı (1 tabanlı). */
  startLine: number;
}

/** Yorumsuz metni `;` ile ifadelere böler; her parça kaynak satır konumunu taşır. */
export function splitStatements(text: string): Statement[] {
  const out: Statement[] = [];
  let line = 1;
  for (const part of stripComments(text).split(';')) {
    if (part.trim().length > 0) out.push({ text: part, startLine: line });
    line += part.split('\n').length - 1;
  }
  return out;
}

/** İfadenin hedeflediği kiracı tabloları (tekil, bildirim sırasıyla). */
export function targetedTenantTables(
  statement: string,
  tenantTables: readonly string[] = TENANT_TABLES,
): string[] {
  return tenantTables.filter((table) => {
    const t = `(?:schema\\.)?${escapeRe(table)}`;
    const builder = new RegExp(String.raw`\.(?:from|update|delete)\(\s*${t}\s*[,)]`);
    const raw = new RegExp(String.raw`\b(?:FROM|JOIN|UPDATE)\s+\$\{\s*${t}\s*\}`, 'i');
    return builder.test(statement) || raw.test(statement);
  });
}

/** İfadede join'lenen kiracı tabloları (`.innerJoin(T,` / `.leftJoin(T,` …). */
export function joinedTenantTables(
  statement: string,
  tenantTables: readonly string[] = TENANT_TABLES,
): string[] {
  return tenantTables.filter((table) =>
    new RegExp(
      String.raw`\.(?:inner|left|right|full)Join\(\s*(?:schema\.)?${escapeRe(table)}\s*,`,
    ).test(statement),
  );
}

/** Join koşulu tenant eşitliği taşıyor mu: `T.tenantId` ya da `forTenant(T,` aynı ifadede. */
function hasTenantJoin(statement: string, table: string): boolean {
  const t = `(?:schema\\.)?${escapeRe(table)}`;
  return new RegExp(String.raw`\b${t}\.tenantId\b|\bforTenant\(\s*${t}\s*,`).test(statement);
}

/** Infrastructure'da yasak kalıplar: relational API ve takma adlı tablo. */
const FORBIDDEN_INFRA: ReadonlyArray<{ rule: string; re: RegExp }> = [
  // `(?<!\.\.)`: spread `[...query.ids]` (parametre adı `query`) relational API değildir
  { rule: 'relational API (.query.T)', re: /(?<!\.\.)\.query\.[A-Za-z_]\w*/ },
  { rule: 'alias( table', re: /\balias\s*\(/ },
];

function hasForTenant(statement: string, table: string): boolean {
  return new RegExp(String.raw`\bforTenant\(\s*(?:schema\.)?${escapeRe(table)}\s*,`).test(
    statement,
  );
}

const STATEMENT_START_RE = /^\s*(const|let|var|return|await|for|if)\b/;

/**
 * İfadenin ilk satırı: `;` parçası önceki metodun kapanışıyla (`},`) başlayabilir; hedef tablonun geçtiği
 * satırdan geriye doğru ilk `const|let|return|await|for|if` satırı alınır (yoksa hedef satırı).
 * Biçim `L<satır>: <metin>`.
 */
function firstLine(statement: Statement, table: string): string {
  const lines = statement.text.split('\n');
  const t = `(?:schema\\.)?${escapeRe(table)}`;
  const targetRe = new RegExp(
    String.raw`\.(?:from|update|delete)\(\s*${t}\b|\b(?:FROM|JOIN|UPDATE)\s+\$\{\s*${t}\s*\}`,
    'i',
  );
  const wordRe = new RegExp(String.raw`\b${escapeRe(table)}\b`);
  const byTarget = lines.findIndex((l) => targetRe.test(l));
  const targetIdx = Math.max(0, byTarget >= 0 ? byTarget : lines.findIndex((l) => wordRe.test(l)));
  let idx = targetIdx;
  for (let i = targetIdx; i >= 0; i -= 1) {
    if (STATEMENT_START_RE.test(lines[i] ?? '')) {
      idx = i;
      break;
    }
  }
  return `L${statement.startLine + idx}: ${(lines[idx] ?? '').trim()}`;
}

export interface TenantFilterScan {
  /** Kiracı tablosu hedefleyen ifade sayısı (pozitif kontrol). */
  targeted: number;
  /** `dosya: T (L<satır>: ifadenin ilk satırı)` */
  violations: string[];
}

export function scanTenantFilters(
  sources: readonly ScannedFile[],
  tenantTables: readonly string[] = TENANT_TABLES,
): TenantFilterScan {
  let targeted = 0;
  const violations: string[] = [];
  for (const { rel, text } of sources) {
    for (const statement of splitStatements(text)) {
      const tables = targetedTenantTables(statement.text, tenantTables);
      if (tables.length > 0) targeted += 1;
      for (const table of tables) {
        if (!hasForTenant(statement.text, table)) {
          violations.push(`${rel}: ${table} (${firstLine(statement, table)})`);
        }
      }
      // parça önceki `;`'ten sonraki satır sonuyla başlar: ilk kod satırı = baştaki satır sonları kadar ileri
      const leading = /^\s*/.exec(statement.text)?.[0] ?? '';
      const codeLine = statement.startLine + leading.split('\n').length - 1;
      for (const table of joinedTenantTables(statement.text, tenantTables)) {
        if (!hasTenantJoin(statement.text, table)) {
          violations.push(`${rel}: ${table} join without tenant equality (L${codeLine})`);
        }
      }
      for (const { rule, re } of FORBIDDEN_INFRA) {
        if (re.test(statement.text)) violations.push(`${rel}: ${rule} (L${codeLine})`);
      }
    }
  }
  return { targeted, violations };
}

const INFRA_RE = /^packages\/modules\/([^/]+)\/src\/infrastructure\//;

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
const infrastructureSources = readSources(repoRoot, ['packages/modules']).filter(({ rel }) =>
  INFRA_RE.test(rel),
);

describe('repository tenant filter: second isolation line besides RLS (source scan, BL-54/BL-94)', () => {
  it('global tables derived from the schema (no tenantId column) equal the explicit GLOBAL_TABLES allowlist', () => {
    // Arrange
    const derived = schemaTables()
      .filter((t) => !t.hasTenantId)
      .map((t) => t.name)
      .sort();

    // Act
    const allowlisted = Object.keys(GLOBAL_TABLES).sort();

    // Assert
    expect(derived).toEqual(allowlisted);
    for (const [name, reason] of Object.entries(GLOBAL_TABLES)) {
      expect(reason.length, name).toBeGreaterThan(20);
    }
  });

  it('every GLOBAL_TABLES entry is also an RLS allowlist entry (DEFAULT_RLS_ALLOWLIST, SQL name) — the two lists cannot drift', () => {
    // Arrange / Act
    const sqlNames = Object.keys(GLOBAL_TABLES).map(
      (name) => getTableConfig(schema[name as keyof typeof schema] as PgTable).name,
    );

    // Assert
    expect(sqlNames.filter((name) => DEFAULT_RLS_ALLOWLIST[name] === undefined)).toEqual([]);
  });

  it('negative control: raw UPDATE/JOIN ${T}, a join without tenant equality, .query.T and alias( are flagged', () => {
    // Arrange
    const text = [
      'await drizzleTx(tx).execute(sql`UPDATE ${sessions} SET revoked_at = now()`);',
      'await drizzleTx(tx).execute(sql`SELECT 1 FROM ${groups} g JOIN ${groupMembers} gm ON gm.group_id = g.id WHERE ${forTenant(groups, tx)}`);',
      'const rows = await drizzleTx(tx).select().from(groups).innerJoin(groupMembers, eq(groupMembers.groupId, groups.id)).where(forTenant(groups, tx));',
      'const ok = await drizzleTx(tx).select().from(groups).innerJoin(groupMembers, and(eq(groupMembers.tenantId, groups.tenantId), eq(groupMembers.groupId, groups.id))).where(forTenant(groups, tx));',
      'const all = await drizzleTx(tx).query.sessions.findMany();',
      'const ids = [...query.groupIds];',
      'const s = alias(sessions, "s");',
    ].join('\n');
    const sources: ScannedFile[] = [
      { rel: 'packages/modules/fake/src/infrastructure/repo.ts', text },
    ];

    // Act
    const { violations } = scanTenantFilters(sources);

    // Assert
    expect(violations).toEqual([
      'packages/modules/fake/src/infrastructure/repo.ts: sessions (L1: await drizzleTx(tx).execute(sql`UPDATE ${sessions} SET revoked_at = now()`))',
      'packages/modules/fake/src/infrastructure/repo.ts: groupMembers (L2: await drizzleTx(tx).execute(sql`SELECT 1 FROM ${groups} g JOIN ${groupMembers} gm ON gm.group_id = g.id WHERE ${forTenant(groups, tx)}`))',
      'packages/modules/fake/src/infrastructure/repo.ts: groupMembers join without tenant equality (L3)',
      'packages/modules/fake/src/infrastructure/repo.ts: relational API (.query.T) (L5)',
      'packages/modules/fake/src/infrastructure/repo.ts: alias( table (L7)',
    ]);
  });

  it('negative control: select / update / delete / raw FROM on a tenant table without forTenant are flagged; global, insert and forTenant statements pass', () => {
    // Arrange
    const text = [
      'const [row] = await tx.select().from(sessions).where(eq(sessions.id, id)).limit(1);',
      'await tx\n  .update(schema.groups)\n  .set(patch)\n  .where(eq(schema.groups.id, id));',
      'await drizzleTx(tx).delete(apiTokens).where(eq(apiTokens.id, id));',
      'await drizzleTx(tx).execute(sql`DELETE FROM ${sessions} WHERE ctid IN (SELECT 1)`);',
      'const [t] = await exec.select().from(tenants).where(eq(tenants.slug, slug));',
      'await drizzleTx(tx).insert(sessions).values(row);',
      'const rows = await drizzleTx(tx).select().from(groups).where(and(forTenant(groups, tx), eq(groups.id, id)));',
      'await drizzleTx(tx).update(sessions).set(p).where(and(forTenant(sessions, tx), eq(sessions.id, id)));',
      'const r = await drizzleTx(tx).execute(sql`SELECT id FROM ${permissionSchemes} WHERE ${forTenant(permissionSchemes, tx)} FOR UPDATE`);',
      '// yorum: tx.select().from(sessions) — yorumlar taranmaz',
    ].join('\n');
    const sources: ScannedFile[] = [
      { rel: 'packages/modules/fake/src/infrastructure/repo.ts', text },
    ];

    // Act
    const scan = scanTenantFilters(sources);

    // Assert
    expect(scan.violations).toEqual([
      'packages/modules/fake/src/infrastructure/repo.ts: sessions (L1: const [row] = await tx.select().from(sessions).where(eq(sessions.id, id)).limit(1))',
      'packages/modules/fake/src/infrastructure/repo.ts: groups (L2: await tx)',
      'packages/modules/fake/src/infrastructure/repo.ts: apiTokens (L6: await drizzleTx(tx).delete(apiTokens).where(eq(apiTokens.id, id)))',
      'packages/modules/fake/src/infrastructure/repo.ts: sessions (L7: await drizzleTx(tx).execute(sql`DELETE FROM ${sessions} WHERE ctid IN (SELECT 1)`))',
    ]);
    expect(scan.targeted).toBe(7);
  });

  it('forTenant for a DIFFERENT table does not satisfy the rule (negative control)', () => {
    // Arrange
    const sources: ScannedFile[] = [
      {
        rel: 'packages/modules/fake/src/infrastructure/repo.ts',
        text: 'await drizzleTx(tx).delete(groupMembers).where(and(forTenant(groups, tx), eq(groupMembers.groupId, id)));',
      },
    ];

    // Act
    const scan = scanTenantFilters(sources);

    // Assert
    expect(scan.violations).toEqual([
      'packages/modules/fake/src/infrastructure/repo.ts: groupMembers (L1: await drizzleTx(tx).delete(groupMembers).where(and(forTenant(groups, tx), eq(groupMembers.groupId, id))))',
    ]);
  });

  it('positive control: the real infrastructure files contain more than 20 statements targeting tenant tables', () => {
    // Arrange / Act
    const scan = scanTenantFilters(infrastructureSources);

    // Assert
    expect(infrastructureSources.length).toBeGreaterThan(0);
    expect(scan.targeted).toBeGreaterThan(20);
  });

  it('real repo: every statement in modules/*/src/infrastructure targeting a tenant table carries forTenant(T, tx)', () => {
    // Arrange / Act
    const { violations } = scanTenantFilters(infrastructureSources);
    const perModule = violations.reduce<Record<string, number>>((acc, v) => {
      const module = INFRA_RE.exec(v)?.[1] ?? '?';
      acc[module] = (acc[module] ?? 0) + 1;
      return acc;
    }, {});

    // Assert
    expect({ perModule, violations }).toEqual({ perModule: {}, violations: [] });
  });
});
