import { join } from 'node:path';

import { readSources, type ScannedFile } from '@orbit/core/testing';
import { describe, expect, it } from 'vitest';

/**
 * BL-10 — kaynak-tarama boşlukları (module-table-ownership.test.ts ve no-raw-db.test.ts DEĞİŞTİRİLMEDEN, ek kilit):
 *  (a) `outboxEvents` / `processedEvents` üretim kodunda yalnızca `packages/db/src/outbox.ts` ve `packages/db/src/schema/**`
 *      (kökler `apps` + `packages`, db ve logging dahil; test/testing hariç).
 *  (b) Sahiplik deseninin kör noktası: `schema.<t>` dışında `const { sessions } = schema` destructuring ve
 *      `import { outboxEvents } from '…schema…'` named import. Güçlendirilmiş desen bunları da yakalar; gerçek repoda
 *      modüller-arası ihlal yok (mevcut ownership testiyle aynı kapsam: testler DAHİL).
 *  (c) Tenant GUC yazımı (`set_config('app.…'` / `SET [LOCAL] app.tenant_id`) yalnızca `packages/db/src/tenant.ts`.
 *      Yorumlar AYIKLANMAZ: yorumda bile tx ortasında tenant değiştirme tarifi istenmez.
 */

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
/** Üretim kodu: `@orbit/core/testing` varsayılanı test/testing/node_modules/dist… dizinlerini budar. */
const productionSources = readSources(repoRoot, ['apps', 'packages']);

// ---------------------------------------------------------------------------------------------------------------
// (a) outbox / processed_events sahipliği
// ---------------------------------------------------------------------------------------------------------------

const OUTBOX_TABLE_RE = /\b(outboxEvents|processedEvents)\b/;

export function isOutboxOwner(rel: string): boolean {
  return rel === 'packages/db/src/outbox.ts' || rel.startsWith('packages/db/src/schema/');
}

export function findOutboxTableOffenders(sources: readonly ScannedFile[]): string[] {
  return sources
    .filter(({ rel }) => !isOutboxOwner(rel))
    .filter(({ text }) => OUTBOX_TABLE_RE.test(text))
    .map(({ rel }) => rel);
}

// ---------------------------------------------------------------------------------------------------------------
// (b) güçlendirilmiş tablo-referans deseni
// ---------------------------------------------------------------------------------------------------------------

/** Metnin referans verdiği `tables` alt kümesi: `schema.T`, `{ T } = schema` destructuring, `import { T } from '…schema…'`. */
export function referencedTables(text: string, tables: readonly string[]): string[] {
  const found = new Set<string>();
  const names = (list: string): string[] =>
    list
      .split(',')
      .map((part) => part.trim().replace(/^type\s+/, ''))
      .map((part) => part.split(/\s*:\s*|\s+as\s+/)[0]?.trim() ?? '')
      .filter((name) => name.length > 0);

  const dotted = new RegExp(String.raw`\bschema\s*\.\s*(${tables.join('|')})\b`, 'g');
  for (const m of text.matchAll(dotted)) found.add(m[1]!);

  for (const m of text.matchAll(/\{([^{}]*)\}\s*=\s*schema\b/g)) {
    for (const name of names(m[1]!)) if (tables.includes(name)) found.add(name);
  }

  for (const m of text.matchAll(/\bimport\s+(?:type\s+)?\{([^{}]*)\}\s*from\s*['"]([^'"]*)['"]/g)) {
    if (!/schema/.test(m[2]!)) continue;
    for (const name of names(m[1]!)) if (tables.includes(name)) found.add(name);
  }

  return tables.filter((t) => found.has(t));
}

const OWNERSHIP: ReadonlyArray<{ owner: string; tables: readonly string[] }> = [
  {
    owner: 'packages/modules/identity/',
    tables: [
      'users',
      'tenants',
      'userIdentities',
      'tenantMembers',
      'groups',
      'groupMembers',
      'sessions',
      'apiTokens',
    ],
  },
  {
    owner: 'packages/modules/authz/',
    tables: [
      'projectRoles',
      'projectRoleActors',
      'permissionSchemes',
      'permissionGrants',
      'projectPermissionSchemes',
    ],
  },
];

export function findOwnershipOffenders(
  sources: readonly ScannedFile[],
  owner: string,
  tables: readonly string[],
): string[] {
  return sources
    .filter(({ rel }) => !rel.startsWith(owner))
    .flatMap(({ rel, text }) => referencedTables(text, tables).map((t) => `${rel}: ${t}`));
}

/** module-table-ownership.test.ts ile aynı kapsam: testler DAHİL (sahiplik kuralı testte de geçerli). */
const ownershipSources = readSources(
  repoRoot,
  ['apps', 'packages/core', 'packages/contracts', 'packages/modules'],
  { skipDirs: new Set(['node_modules', 'dist', 'coverage']) },
);

// ---------------------------------------------------------------------------------------------------------------
// (c) tenant GUC yazımı
// ---------------------------------------------------------------------------------------------------------------

const GUC_WRITE_RES: readonly RegExp[] = [
  // parametreli ad (`set_config(${'app.tenant_id'}, …)`) da yazımdır (A1 review sec LOW)
  /set_config\s*\(\s*(?:'app\.|\$\{)/,
  // SESSION biçimi havuzdaki bağlantıda kalıcıdır — en tehlikelisi
  /\bSET\s+(?:LOCAL\s+|SESSION\s+)?app\.tenant_id/i,
];
const GUC_OWNER = 'packages/db/src/tenant.ts';

export function gucWriteLines(text: string): number[] {
  return text
    .split('\n')
    .map((line, i) => (GUC_WRITE_RES.some((re) => re.test(line)) ? i + 1 : 0))
    .filter((n) => n > 0);
}

export function findGucWriteOffenders(sources: readonly ScannedFile[]): string[] {
  return sources
    .filter(({ rel }) => rel !== GUC_OWNER)
    .flatMap(({ rel, text }) => gucWriteLines(text).map((line) => `${rel}:${line}`));
}

describe('BL-10 source scans: outbox table ownership, strengthened table ownership, tenant GUC writes', () => {
  describe('(a) outboxEvents / processedEvents only in packages/db/src/outbox.ts + schema', () => {
    it('negative control: a relay/app file naming outboxEvents is flagged; outbox.ts and schema/** pass', () => {
      // Arrange
      const sources: ScannedFile[] = [
        {
          rel: 'apps/worker/src/events/relay.ts',
          text: 'await db.db.select().from(schema.outboxEvents);',
        },
        { rel: 'packages/logging/src/x.ts', text: 'const { processedEvents } = schema;' },
        { rel: 'packages/db/src/outbox.ts', text: 'tx.insert(outboxEvents)' },
        { rel: 'packages/db/src/schema/index.ts', text: "export { outboxEvents } from './o.js';" },
        { rel: 'packages/db/src/rls.ts', text: "outbox_events: 'gerekçe'" },
      ];

      // Act
      const offenders = findOutboxTableOffenders(sources);

      // Assert
      expect(offenders).toEqual(['apps/worker/src/events/relay.ts', 'packages/logging/src/x.ts']);
    });

    it('positive control: the owner files do name the tables (pattern sees real code)', () => {
      // Arrange
      const owners = productionSources.filter(({ rel }) => isOutboxOwner(rel));

      // Act
      const matching = owners.filter(({ text }) => OUTBOX_TABLE_RE.test(text)).length;

      // Assert
      expect(matching).toBeGreaterThanOrEqual(3);
    });

    it('real repo (apps + packages, production code): no other file names outboxEvents / processedEvents', () => {
      // Arrange / Act
      const offenders = findOutboxTableOffenders(productionSources);

      // Assert
      expect(productionSources.some(({ rel }) => rel.startsWith('packages/logging/'))).toBe(true);
      expect(offenders).toEqual([]);
    });
  });

  describe('(b) strengthened ownership pattern: destructuring and named imports', () => {
    it('catches schema.T, multi-line destructuring (with alias) and named imports from a schema path; ignores look-alikes', () => {
      // Arrange
      const tables = ['sessions', 'outboxEvents', 'groups', 'apiTokens'];
      const text = [
        'const {',
        '  sessions,',
        '  groups: g,',
        '} = schema;',
        "import { outboxEvents, type OutboxEventRow } from '@orbit/db/src/schema/index.js';",
        "import { apiTokens } from './tokens.js';",
        'const x = mySchema.sessionsCount;',
      ].join('\n');

      // Act
      const found = referencedTables(text, tables);

      // Assert
      expect(found).toEqual(['sessions', 'outboxEvents', 'groups']);
    });

    it('the old `schema.<t>` pattern is blind to destructuring (documents the gap this scan closes)', () => {
      // Arrange
      const oldPattern = /\bschema\.(sessions)\b/;
      const text = 'const { sessions } = schema;\nawait tx.select().from(sessions);';

      // Act
      const oldSees = oldPattern.test(text);
      const newSees = referencedTables(text, ['sessions']);

      // Assert
      expect({ oldSees, newSees }).toEqual({ oldSees: false, newSees: ['sessions'] });
    });

    it('positive control: the owners themselves reference their tables via destructuring', () => {
      // Arrange
      const identityRepo = ownershipSources.find(
        ({ rel }) => rel === 'packages/modules/identity/src/infrastructure/drizzle-repository.ts',
      );
      const authzRepo = ownershipSources.find(
        ({ rel }) =>
          rel === 'packages/modules/authz/src/infrastructure/drizzle-authz-repository.ts',
      );

      // Act
      const identitySeen = referencedTables(identityRepo?.text ?? '', OWNERSHIP[0]!.tables);
      const authzSeen = referencedTables(authzRepo?.text ?? '', OWNERSHIP[1]!.tables);

      // Assert
      expect(identitySeen.length).toBe(OWNERSHIP[0]!.tables.length);
      expect(authzSeen.length).toBe(OWNERSHIP[1]!.tables.length);
    });

    it.each(OWNERSHIP)(
      'real repo: $owner tables are referenced (schema.T / destructuring / named import) by no other package, tests included',
      ({ owner, tables }) => {
        // Arrange / Act
        const offenders = findOwnershipOffenders(ownershipSources, owner, tables);

        // Assert
        expect(offenders).toEqual([]);
      },
    );
  });

  describe('(c) tenant GUC writes only in packages/db/src/tenant.ts', () => {
    it('negative control: set_config(app.*) and SET [LOCAL] app.tenant_id are flagged outside tenant.ts, also in comments; other GUCs pass', () => {
      // Arrange
      const sources: ScannedFile[] = [
        {
          rel: 'packages/modules/fake/src/application/switch.ts',
          text: "await tx.execute(sql`SELECT set_config( 'app.tenant_id', ${b}, true)`);",
        },
        { rel: 'apps/api/src/x.ts', text: 'await sql`SET LOCAL app.tenant_id = ${b}`;' },
        { rel: 'apps/api/src/session.ts', text: 'await sql`set session app.tenant_id = ${b}`;' },
        {
          rel: 'apps/api/src/param.ts',
          text: 'await sql`SELECT set_config(${name}, ${b}, false)`;',
        },
        {
          rel: 'packages/db/src/client.ts',
          text: "/** `set_config('app.tenant_id', $1, true)` */",
        },
        {
          rel: 'packages/db/src/y.ts',
          text: "set_config('statement_timeout', '5s', true); SET search_path = x",
        },
        { rel: 'packages/db/src/tenant.ts', text: "SELECT set_config('app.tenant_id', $1, true)" },
      ];

      // Act
      const offenders = findGucWriteOffenders(sources);

      // Assert
      expect(offenders).toEqual([
        'packages/modules/fake/src/application/switch.ts:1',
        'apps/api/src/x.ts:1',
        'apps/api/src/session.ts:1',
        'apps/api/src/param.ts:1',
        'packages/db/src/client.ts:1',
      ]);
    });

    it('positive control: packages/db/src/tenant.ts itself writes the GUC (>= 1 match)', () => {
      // Arrange
      const tenant = productionSources.find(({ rel }) => rel === GUC_OWNER);

      // Act
      const lines = gucWriteLines(tenant?.text ?? '');

      // Assert
      expect(lines.length).toBeGreaterThanOrEqual(1);
    });

    it('real repo (apps + packages, production code): no tenant GUC write or recipe outside tenant.ts', () => {
      // Arrange / Act
      const offenders = findGucWriteOffenders(productionSources);

      // Assert
      expect(offenders).toEqual([]);
    });
  });
});
