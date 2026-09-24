import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DEFAULT_SKIP_DIRS, readSources, type ScannedFile } from '@orbit/core/testing';
import { describe, expect, it } from 'vitest';

/**
 * Modül sınırı — public yüzey (kaynak tarama). A2 turu; kalıbın belgesi: docs/modules/README.md "Yeni modül kalıbı".
 * Kurallar: outbox-port-decl · outbox-adapter · publish-to-outbox-import · outbox-fake-copy (BL-02) · deps-member-access ·
 * public-export · factory-options · production-wiring · testing-import (BL-45 + A2 review) · logger-spread (BL-186).
 *
 * BL-02 — tek OutboxPort: port tanımı `@orbit/core` (`events.ts`, `export interface OutboxPort<TTx>`), yayıncı
 * `@orbit/db` (`outbox.ts`, `createOutboxPublisher(`; `index.ts` export'u). Modül kaynağı (`src/**`, `testing/`
 * DAHİL) port'u yeniden tanımlamaz, kendi adaptörünü (`createOutboxAdapter`) yazmaz, `publishToOutbox`'ı import
 * etmez/çağırmaz — yayıncı composition root'ta `createOutboxPublisher` ile kurulur ve port olarak verilir.
 *
 * BL-45 — modül fabrikası `deps` torbasını dışa açmaz: repo/outbox'a modül DIŞINDAN `x.deps.*` ile erişilmez
 * (testler harness'ın açık isimli alanlarını — `h.repo`, `h.outbox` — kullanır), `index.ts` `*Deps` / `*Repository`
 * / `OutboxPort` / `createOutboxAdapter` export etmez, `Create*Options` ve index'teki düz fonksiyonlar
 * `repo?` / `outbox?` enjeksiyon kapısı taşımaz. Tip düzeyi kilit: `packages/modules/{identity,authz}/test/unit/
 * public-surface.test.ts` (`expectTypeOf<…Module>().not.toHaveProperty('deps')`).
 *
 * Kapsam: BL-02 `packages/modules/<m>/src/**`; BL-45 `deps-member-access` `packages/**` (src + test + testing) ve
 * `apps/<a>/test/**` — `apps/<a>/src/**` composition root'tur, SERBEST (`apps/api/src/app.ts` `options.deps` kendi
 * app seçeneği). Modül içi kodda torba parametre olarak dolaşır (`deps.repo`, nokta öncesi yok) → kural görmez.
 * Bu dosya kendi sentetik örneklerini taşıdığı için taramadan hariçtir (SELF_REL).
 * Bilinen sınır: takma ad (`const m = identity; m.deps`) görülür, ama `Reflect.get(m, 'deps')` / tip düzeyi
 * `IdentityModule['deps']` görülmez — ikincisi tip kilidinde kırmızıdır. Yorumlar taranmaz; string içindeki `//`
 * sonrası yorum sayılır (repository-tenant-filter kalıbı).
 */

// ---- ortak ----

/** Bu dosya — sentetik ihlal örnekleri taşır, gerçek taramadan hariç. */
export const SELF_REL = 'packages/db/test/unit/module-surface.test.ts';

/** `test/` ve `testing/` DAHİL: yalnızca bağımlılık/üretim dizinleri budanır. */
export const SCAN_SKIP_DIRS: ReadonlySet<string> = new Set(
  [...DEFAULT_SKIP_DIRS].filter((dir) => dir !== 'test' && dir !== 'testing'),
);

/** Blok ve satır yorumlarını atar; satır sonları korunur (ihlal satır numarası kaynakla aynı kalsın). */
export function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''))
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function lineAt(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

/** Yorumsuz metinde regex eşleşmelerinin satırları (tekil, artan). */
export function matchLines(text: string, re: RegExp): number[] {
  const code = stripComments(text);
  const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  const lines = new Set<number>();
  for (const m of code.matchAll(global)) lines.add(lineAt(code, m.index));
  return [...lines].sort((a, b) => a - b);
}

interface LineRule {
  rule: string;
  re: RegExp;
}

/** Dosya başına kural başına tek satır: `<rel>: <kural> (L3, L9)`. */
function lineRuleOffenders(file: ScannedFile, rules: readonly LineRule[]): string[] {
  return rules.flatMap(({ rule, re }) => {
    const lines = matchLines(file.text, re);
    return lines.length === 0
      ? []
      : [`${file.rel}: ${rule} (${lines.map((l) => `L${l}`).join(', ')})`];
  });
}

const MODULE_SRC_RE = /^packages\/modules\/[^/]+\/src\//;
const MODULE_INDEX_RE = /^packages\/modules\/[^/]+\/src\/index\.ts$/;
const MODULE_TESTING_RE = /^packages\/modules\/[^/]+\/src\/testing\//;
const APP_TEST_RE = /^apps\/[^/]+\/test\//;

// ---- BL-02: tek OutboxPort ----

/** Port bildirimi: `interface OutboxPort` ya da `type OutboxPort<…> =`. `import { type OutboxPort }` bildirim değil. */
export const OUTBOX_PORT_DECL_RE =
  /\binterface\s+OutboxPort\b|\btype\s+OutboxPort\b(?:\s*<[^>]*>)?\s*=/;
/** Modül adaptörü: tanım, import, re-export, çağrı — her geçiş. */
export const OUTBOX_ADAPTER_RE = /\bcreateOutboxAdapter\b/;
/** `publishToOutbox` import'u (`{ … publishToOutbox … }`) ya da çağrısı (`publishToOutbox(`, `publishToOutbox<T>(`). */
export const PUBLISH_TO_OUTBOX_RE =
  /\bimport\b[^;]*?\{[^}]*\bpublishToOutbox\b[^}]*\}|\bpublishToOutbox\s*(?:<[^>]*>)?\s*\(/;

/** In-memory outbox fake'inin modül kopyası (tek kopya `@orbit/db/testing`; A2 review öncesi iki bayt-aynı kopya vardı). */
export const OUTBOX_FAKE_COPY_RE =
  /\bfunction\s+createInMemoryOutbox\b|\binterface\s+InMemoryOutbox\b/;

export type OutboxRule =
  'outbox-port-decl' | 'outbox-adapter' | 'publish-to-outbox-import' | 'outbox-fake-copy';

const OUTBOX_RULES: ReadonlyArray<{ rule: OutboxRule; re: RegExp }> = [
  { rule: 'outbox-port-decl', re: OUTBOX_PORT_DECL_RE },
  { rule: 'outbox-adapter', re: OUTBOX_ADAPTER_RE },
  { rule: 'publish-to-outbox-import', re: PUBLISH_TO_OUTBOX_RE },
  { rule: 'outbox-fake-copy', re: OUTBOX_FAKE_COPY_RE },
];

/** BL-02 kapsamı: modül `src/**` (testing DAHİL). */
export function isOutboxScoped(rel: string): boolean {
  return MODULE_SRC_RE.test(rel);
}

export function findOutboxOffenders(sources: readonly ScannedFile[], only?: OutboxRule): string[] {
  const rules = OUTBOX_RULES.filter(({ rule }) => only === undefined || rule === only);
  return sources
    .filter(({ rel }) => isOutboxScoped(rel))
    .flatMap((f) => lineRuleOffenders(f, rules));
}

// ---- BL-45: deps / repo / outbox public yüzeyde yok ----

/** Üye erişimi `x.deps` / `x?.deps` / `x['deps']`; spread `...deps` ve yalın `deps.repo` (modül içi parametre) değil. */
export const DEPS_MEMBER_RE = /(?<!\.)\.\s*deps\b|\[\s*['"`]deps['"`]\s*\]/;
/** Destructuring: `const { deps } = identity`, `const { deps: d, … } = m`. */
export const DEPS_DESTRUCTURE_RE = /\b(?:const|let|var)\s*\{[^}]*\bdeps\b[^}]*\}\s*=/;

/** BL-45 `deps-member-access` kapsamı: `packages/**` + `apps/<a>/test/**`; `apps/<a>/src/**` serbest; bu dosya hariç. */
export function isDepsScoped(rel: string): boolean {
  return rel !== SELF_REL && (rel.startsWith('packages/') || APP_TEST_RE.test(rel));
}

export function findDepsOffenders(sources: readonly ScannedFile[]): string[] {
  const rules: LineRule[] = [
    {
      rule: 'deps-member-access',
      re: new RegExp(`${DEPS_MEMBER_RE.source}|${DEPS_DESTRUCTURE_RE.source}`),
    },
  ];
  return sources.filter(({ rel }) => isDepsScoped(rel)).flatMap((f) => lineRuleOffenders(f, rules));
}

/**
 * Üretim adaptörü kurulumu (`createOutboxPublisher(`, `createDrizzle<X>Repository(`) modül kaynağında YALNIZCA
 * `src/index.ts` (public fabrika) ve `src/testing/**` (test fabrikası varsayılanı) içinde; application/events/
 * http katmanı adaptörü kendisi seçmez (`options.outbox ?? createOutboxPublisher(…)` kapısı açılmasın).
 * Tanım (`function createDrizzleXRepository(`) çağrı değildir → lookbehind ile dışarıda.
 */
export const PRODUCTION_WIRING_RE =
  /(?<!\bfunction\s+)\b(?:createOutboxPublisher|createDrizzle\w*Repository)\s*\(/;

export function findProductionWiringOffenders(sources: readonly ScannedFile[]): string[] {
  const rules: LineRule[] = [{ rule: 'production-wiring', re: PRODUCTION_WIRING_RE }];
  return sources
    .filter(({ rel }) => isModuleProdSrc(rel) && !MODULE_INDEX_RE.test(rel))
    .flatMap((f) => lineRuleOffenders(f, rules));
}

/**
 * Test yardımcısı import'u üretim kaynağında (A2 review, sec+arch): `@orbit/<p>/testing[/…]` ya da göreli
 * `…/testing/…` (ör. `../testing/factory.js` — test fabrikası Drizzle + yayıncıyı bağlar, `issueTestSession` login'siz
 * oturum yazar). Kapsam: `packages/<p>/src/**` ve `apps/<a>/src/**`, `src/testing/**` HARİÇ. ESLint kuralının kaynak
 * taraması karşılığı (ESLint `files` glob'ları bu makinede non-ASCII kökte güvenilir değil).
 */
export const TESTING_IMPORT_RE =
  /\bfrom\s*['"](?:@orbit\/[\w-]+\/testing(?:\/[^'"]*)?|[^'"]*\/testing\/[^'"]*)['"]|\bimport\s*\(\s*['"][^'"]*\/testing(?:\/[^'"]*)?['"]\s*\)/;
const PROD_SRC_RE = /^(?:packages\/(?:modules\/)?[^/]+|apps\/[^/]+)\/src\//;
const ANY_TESTING_DIR_RE = /\/src\/testing\//;

export function isProdSrc(rel: string): boolean {
  return PROD_SRC_RE.test(rel) && !ANY_TESTING_DIR_RE.test(rel);
}

export function findTestingImportOffenders(sources: readonly ScannedFile[]): string[] {
  const rules: LineRule[] = [{ rule: 'testing-import', re: TESTING_IMPORT_RE }];
  return sources.filter(({ rel }) => isProdSrc(rel)).flatMap((f) => lineRuleOffenders(f, rules));
}

/**
 * Logger nesnesini spread etmek (BL-186): pino metodları prototipteki `writeSym`'e `this` ile uzanır → `{ ...log }`
 * kopyasında `info()` `TypeError` fırlatır (worker gece purge işi her silmede düşüyordu). Kapsam: üretim `src/**`.
 */
export const LOGGER_SPREAD_RE = /\.\.\.\s*(?:\w+\??\.)*(?:log|logger)\b(?!\s*[.([])/;

export function findLoggerSpreadOffenders(sources: readonly ScannedFile[]): string[] {
  const rules: LineRule[] = [{ rule: 'logger-spread', re: LOGGER_SPREAD_RE }];
  return sources.filter(({ rel }) => isProdSrc(rel)).flatMap((f) => lineRuleOffenders(f, rules));
}

/** Modül `index.ts`'inin dışa açmadığı adlar. */
export const FORBIDDEN_EXPORTS: readonly RegExp[] = [
  /^\w*Deps$/,
  /^\w*Repository$/,
  /^OutboxPort$/,
  /^createOutboxAdapter$/,
];

/**
 * Dışa açılan adlar (yorumsuz metinden): `export { … }` / `export type { … }` blokları (`as` → dışa açılan ad,
 * satır içi `type` öneki atılır), `export function|const|let|class|interface|type|enum <ad>`. `export *` ad
 * listesini gizler → `*` olarak döner (kural bunu da ihlal sayar: yüzey denetlenemez).
 */
export function exportedNames(text: string): string[] {
  const code = stripComments(text);
  const names: string[] = [];
  for (const m of code.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const raw of (m[1] ?? '').split(',')) {
      const spec = raw.trim().replace(/^type\s+/, '');
      if (spec.length === 0) continue;
      const alias = /\bas\s+(\w+)$/.exec(spec);
      names.push(alias?.[1] ?? spec.split(/\s+/)[0] ?? spec);
    }
  }
  for (const m of code.matchAll(
    /\bexport\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+(\w+)/g,
  )) {
    if (m[1] !== undefined) names.push(m[1]);
  }
  for (const m of code.matchAll(/\bexport\s*\*\s*(?:as\s+(\w+)\s*)?from\b/g)) {
    names.push(m[1] ?? '*');
  }
  return names;
}

export function findPublicExportOffenders(sources: readonly ScannedFile[]): string[] {
  return sources
    .filter(({ rel }) => MODULE_INDEX_RE.test(rel))
    .flatMap(({ rel, text }) =>
      exportedNames(text)
        .filter((name) => name === '*' || FORBIDDEN_EXPORTS.some((re) => re.test(name)))
        .map((name) => `${rel}: public-export (${name})`),
    );
}

/** index.ts'te herhangi bir yerde opsiyonel enjeksiyon kapısı. */
export const OPTIONAL_REPO_OUTBOX_RE = /\b(?:repo|outbox)\?\s*:/g;
/** `Create*Options` gövdesinde zorunlu ya da opsiyonel alan. */
const REPO_OUTBOX_FIELD_RE = /\b(?:repo|outbox)\??\s*:/g;

/** `interface Create<X>Options … { … }` gövdelerinin [başlangıç, bitiş) aralıkları (iç içe süslü parantez dengeli). */
export function createOptionsBodies(code: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const m of code.matchAll(/\binterface\s+Create\w+Options\b[^{]*\{/g)) {
    const start = m.index + m[0].length;
    let depth = 1;
    let i = start;
    for (; i < code.length && depth > 0; i += 1) {
      if (code[i] === '{') depth += 1;
      else if (code[i] === '}') depth -= 1;
    }
    out.push([start, i]);
  }
  return out;
}

/** Modül üretim kaynağı: `src/**`, `testing/` HARİÇ (test fabrikaları enjeksiyon kapısını bilerek taşır). */
export function isModuleProdSrc(rel: string): boolean {
  return MODULE_SRC_RE.test(rel) && !MODULE_TESTING_RE.test(rel);
}

export function findFactoryOptionOffenders(sources: readonly ScannedFile[]): string[] {
  return sources
    .filter(({ rel }) => isModuleProdSrc(rel))
    .flatMap(({ rel, text }) => {
      const code = stripComments(text);
      const hits = new Map<number, string>();
      if (MODULE_INDEX_RE.test(rel)) {
        for (const m of code.matchAll(OPTIONAL_REPO_OUTBOX_RE)) {
          hits.set(m.index, m[0].replace(/\s*:$/, ''));
        }
      }
      for (const [start, end] of createOptionsBodies(code)) {
        for (const m of code.slice(start, end).matchAll(REPO_OUTBOX_FIELD_RE)) {
          hits.set(start + m.index, m[0].replace(/\s*:$/, ''));
        }
      }
      if (hits.size === 0) return [];
      const where = [...hits.entries()]
        .sort(([a], [b]) => a - b)
        .map(([index, field]) => `L${lineAt(code, index)} ${field}`);
      return [`${rel}: factory-options (${where.join(', ')})`];
    });
}

// ---- kaynaklar ----

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
const packageSources = readSources(repoRoot, ['packages'], { skipDirs: SCAN_SKIP_DIRS });
const appTestRoots = readdirSync(join(repoRoot, 'apps'), { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => `apps/${e.name}/test`);
const appTestSources = readSources(repoRoot, appTestRoots, { skipDirs: SCAN_SKIP_DIRS });

function sourceOf(rel: string): ScannedFile {
  const found = packageSources.find((f) => f.rel === rel);
  if (found) return found;
  return { rel, text: readFileSync(join(repoRoot, ...rel.split('/')), 'utf8') };
}

// ---- testler ----

describe('BL-02 single OutboxPort: declared in @orbit/core, published by @orbit/db (source scan)', () => {
  it('flags OutboxPort declarations, createOutboxAdapter and publishToOutbox import/call in module src including testing/', () => {
    // Arrange
    const sources: ScannedFile[] = [
      {
        rel: 'packages/modules/fake/src/application/ports.ts',
        text: 'export interface OutboxPort {\n  publish(): void;\n}',
      },
      {
        rel: 'packages/modules/fake/src/testing/in-memory.ts',
        text: 'export type OutboxPort<TTx = unknown> = { publish(tx: TTx): void };',
      },
      {
        rel: 'packages/modules/fake/src/infrastructure/outbox-adapter.ts',
        text: [
          "import { type Clock } from '@orbit/core';",
          "import {\n  publishToOutbox,\n  type TenantTx,\n} from '@orbit/db';",
          'export function createOutboxAdapter(clock: Clock) {',
          '  return { publish: (tx: TenantTx, i: unknown) => publishToOutbox<unknown>(tx, i, { clock }) };',
          '}',
        ].join('\n'),
      },
      {
        rel: 'packages/modules/fake/src/index.ts',
        text: "export { createOutboxAdapter } from './infrastructure/outbox-adapter.js';",
      },
    ];

    // Act
    const offenders = findOutboxOffenders(sources);

    // Assert
    expect(offenders).toEqual([
      'packages/modules/fake/src/application/ports.ts: outbox-port-decl (L1)',
      'packages/modules/fake/src/testing/in-memory.ts: outbox-port-decl (L1)',
      'packages/modules/fake/src/infrastructure/outbox-adapter.ts: outbox-adapter (L6)',
      'packages/modules/fake/src/infrastructure/outbox-adapter.ts: publish-to-outbox-import (L2, L7)',
      'packages/modules/fake/src/index.ts: outbox-adapter (L1)',
    ]);
  });

  it('does not flag using the core port type, comments that mention publishToOutbox, or files outside module src (negative control)', () => {
    // Arrange
    const sources: ScannedFile[] = [
      {
        rel: 'packages/modules/fake/src/application/context.ts',
        text: [
          "import { type OutboxPort } from '@orbit/core';",
          "import type { OutboxPort as Port } from '@orbit/core';",
          'export interface FakeDeps { outbox: OutboxPort<TenantTx>; other: Port<TenantTx> }',
          '/** Yayın: `publishToOutbox(tx, input)` (@orbit/db) — createOutboxAdapter yok */',
          '// publishToOutbox(tx, input) yorumda',
        ].join('\n'),
      },
      {
        rel: 'packages/db/src/outbox.ts',
        text: 'export function createOutboxPublisher(deps: { clock: Clock }): OutboxPort<TenantTx> { return { publish: (tx, i) => publishToOutbox(tx, i, deps) }; }',
      },
      {
        rel: 'packages/core/src/events.ts',
        text: 'export interface OutboxPort<TTx> { publish(tx: TTx): void }',
      },
      {
        rel: 'apps/api/src/composition.ts',
        text: "import { createOutboxPublisher, publishToOutbox } from '@orbit/db';",
      },
      {
        rel: 'packages/modules/fake/test/unit/x.test.ts',
        text: 'export interface OutboxPort {}',
      },
    ];

    // Act
    const offenders = findOutboxOffenders(sources);

    // Assert
    expect(offenders).toEqual([]);
  });

  it('filter control: the scan reads module src/testing files and no module test/ files', () => {
    // Arrange / Act
    const scoped = packageSources.filter(({ rel }) => isOutboxScoped(rel));
    const testing = scoped.filter(({ rel }) => /\/src\/testing\//.test(rel));
    const testDirs = scoped.filter(({ rel }) => /^packages\/modules\/[^/]+\/test\//.test(rel));

    // Assert
    expect(scoped.length).toBeGreaterThan(40);
    expect(testing.length).toBeGreaterThan(0);
    expect(testDirs).toEqual([]);
  });

  it('positive control: PUBLISH_TO_OUTBOX_RE sees the import and the calls in packages/db/test/integration/outbox.test.ts', () => {
    // Arrange
    const file = sourceOf('packages/db/test/integration/outbox.test.ts');

    // Act
    const lines = matchLines(file.text, PUBLISH_TO_OUTBOX_RE);

    // Assert
    expect(lines.length).toBeGreaterThan(3);
  });

  it('target: @orbit/core events.ts declares the single generic port (export interface OutboxPort<TTx>)', () => {
    // Arrange
    const file = sourceOf('packages/core/src/events.ts');

    // Act
    const declared = /\bexport\s+interface\s+OutboxPort\s*</.test(stripComments(file.text));
    const declLines = matchLines(file.text, OUTBOX_PORT_DECL_RE);

    // Assert
    expect({ declared, declLines: declLines.length }).toEqual({ declared: true, declLines: 1 });
  });

  it('target: @orbit/db outbox.ts defines createOutboxPublisher( and index.ts exports it', () => {
    // Arrange
    const outbox = sourceOf('packages/db/src/outbox.ts');
    const index = sourceOf('packages/db/src/index.ts');

    // Act
    const defined = /\bexport\s+function\s+createOutboxPublisher\s*\(/.test(
      stripComments(outbox.text),
    );
    const exported = exportedNames(index.text).includes('createOutboxPublisher');

    // Assert
    expect({ defined, exported }).toEqual({ defined: true, exported: true });
  });

  it.each([
    'outbox-port-decl',
    'outbox-adapter',
    'publish-to-outbox-import',
    'outbox-fake-copy',
  ] as const)('real repo: no module src file (testing included) violates %s', (rule) => {
    // Arrange
    const scoped = packageSources.filter(({ rel }) => isOutboxScoped(rel));

    // Act
    const offenders = findOutboxOffenders(scoped, rule);

    // Assert
    expect(offenders).toEqual([]);
  });
});

describe('BL-45 module public surface: no deps bag, repository or outbox leaks (source scan)', () => {
  describe('deps-member-access', () => {
    it("flags .deps / ?.deps / ['deps'] member access and { deps } destructuring in packages and apps/*/test", () => {
      // Arrange
      const sources: ScannedFile[] = [
        {
          rel: 'packages/modules/fake/test/integration/x.test.ts',
          text: 'const repo = h.identity.deps.repo;\nconst p = world\n  .deps.sessionPolicy;',
        },
        {
          rel: 'packages/modules/fake/src/http/routes.ts',
          text: 'const { deps } = identity;\nconst x = authz?.deps.projects;',
        },
        {
          rel: 'packages/modules/fake/src/testing/seed.ts',
          text: "const r = authz['deps'].repo;\nlet { deps: d, clock } = m;",
        },
        {
          rel: 'apps/api/test/unit/fixture.ts',
          text: 'await issueTestSession(identity.deps, db, {});',
        },
      ];

      // Act
      const offenders = findDepsOffenders(sources);

      // Assert
      expect(offenders).toEqual([
        'packages/modules/fake/test/integration/x.test.ts: deps-member-access (L1, L3)',
        'packages/modules/fake/src/http/routes.ts: deps-member-access (L1, L2)',
        'packages/modules/fake/src/testing/seed.ts: deps-member-access (L1, L2)',
        'apps/api/test/unit/fixture.ts: deps-member-access (L1)',
      ]);
    });

    it('does not flag the bag passed as a parameter (deps.repo), spread, imports, comments, apps/*/src or this file (negative control)', () => {
      // Arrange
      const text = [
        'const member = await deps.repo.members.find(ctx.tx, userId);',
        'const merged = { ...deps, clock };',
        'export function f(deps: FakeDeps): void { g(deps); }',
        "import { x } from './deps.js';",
        'const { repo, outbox } = deps;',
        '// h.identity.deps.repo yorumda',
      ].join('\n');
      const sources: ScannedFile[] = [
        { rel: 'packages/modules/fake/src/application/members.ts', text },
        {
          rel: 'packages/db/src/outbox.ts',
          text: 'const at = input.occurredAt ?? deps.clock.now();',
        },
        {
          rel: 'apps/api/src/app.ts',
          text: 'const { db } = options.deps;\nconst { deps } = options;',
        },
        {
          rel: 'apps/api/src/cli/seed.ts',
          text: 'await ctx.identity.deps.repo.users.insert(tx, u);',
        },
        { rel: SELF_REL, text: 'const repo = h.identity.deps.repo;' },
      ];

      // Act
      const offenders = findDepsOffenders(sources);

      // Assert
      expect(offenders).toEqual([]);
    });

    it('filter control: module-internal deps.repo (identity members.ts) and deps.clock (db outbox.ts) exist but are not flagged', () => {
      // Arrange
      const members = sourceOf('packages/modules/identity/src/application/members.ts');
      const outbox = sourceOf('packages/db/src/outbox.ts');

      // Act
      const literals = {
        membersDepsRepo: matchLines(members.text, /\bdeps\.repo\b/).length,
        outboxDepsClock: matchLines(outbox.text, /\bdeps\.clock\b/).length,
      };
      const offenders = findDepsOffenders([members, outbox]);

      // Assert
      expect(literals.membersDepsRepo).toBeGreaterThan(0);
      expect(literals.outboxDepsClock).toBeGreaterThan(0);
      expect(offenders).toEqual([]);
    });

    it('positive control: DEPS_MEMBER_RE sees options.deps in apps/api/src/app.ts, which is out of scope (composition root)', () => {
      // Arrange
      const app = sourceOf('apps/api/src/app.ts');

      // Act
      const lines = matchLines(app.text, DEPS_MEMBER_RE);

      // Assert
      expect(lines.length).toBeGreaterThan(0);
      expect(isDepsScoped(app.rel)).toBe(false);
    });

    it('real repo: nothing in packages/** or apps/*/test/** reaches into a module deps bag', () => {
      // Arrange
      const sources = [...packageSources, ...appTestSources];

      // Act
      const offenders = findDepsOffenders(sources);

      // Assert
      expect(appTestSources.length).toBeGreaterThan(5);
      expect(offenders).toEqual([]);
    });
  });

  describe('public-export', () => {
    it('parses export blocks (type-only, inline type, as-alias), declarations and export *; forbidden names are judged by the exported name', () => {
      // Arrange
      const text = [
        'export type {\n  FakeDeps,\n  FakeReadPort,\n  OutboxPort,\n} from "./application/ports.js";',
        'export { createDrizzleFakeRepository as makeStore, helper as FakeRepository, type Other } from "./x.js";',
        'export function createFake(options: CreateFakeOptions) { return {}; }',
        'export const DEFAULT_FAKE = 1;',
        'export interface CreateFakeOptions { clock: Clock }',
        'export type FakeModule = ReturnType<typeof createFake>;',
        'export async function createOutboxAdapter() {}',
        'export * from "./leaky.js";',
        '// export { HiddenRepository } from "./y.js";',
      ].join('\n');
      const sources: ScannedFile[] = [
        { rel: 'packages/modules/fake/src/index.ts', text },
        {
          rel: 'packages/modules/fake/src/application/ports.ts',
          text: 'export interface FakeRepository {}',
        },
      ];

      // Act
      const names = exportedNames(text);
      const offenders = findPublicExportOffenders(sources);

      // Assert
      expect(names).toEqual([
        'FakeDeps',
        'FakeReadPort',
        'OutboxPort',
        'makeStore',
        'FakeRepository',
        'Other',
        'createFake',
        'DEFAULT_FAKE',
        'CreateFakeOptions',
        'FakeModule',
        'createOutboxAdapter',
        '*',
      ]);
      expect(offenders).toEqual([
        'packages/modules/fake/src/index.ts: public-export (FakeDeps)',
        'packages/modules/fake/src/index.ts: public-export (OutboxPort)',
        'packages/modules/fake/src/index.ts: public-export (FakeRepository)',
        'packages/modules/fake/src/index.ts: public-export (createOutboxAdapter)',
        'packages/modules/fake/src/index.ts: public-export (*)',
      ]);
    });

    it('positive control: the parser sees the real identity/authz public names from every export form', () => {
      // Arrange
      const identity = sourceOf('packages/modules/identity/src/index.ts');
      const authz = sourceOf('packages/modules/authz/src/index.ts');

      // Act
      const identityNames = exportedNames(identity.text);
      const authzNames = exportedNames(authz.text);

      // Assert
      expect(identityNames).toEqual(
        expect.arrayContaining([
          'createIdentity', // export function
          'CreateIdentityOptions', // export interface
          'IdentityModule', // export type =
          'IdentityReadPort', // export type { … }
          'OidcExchangeError', // export { … }
          'CommandCtx', // export { type … }
        ]),
      );
      expect(authzNames).toEqual(
        expect.arrayContaining(['createAuthz', 'CreateAuthzOptions', 'AuthzModule', 'DEFAULT_L1']),
      );
    });

    it('filter control: only packages/modules/*/src/index.ts is judged; ports.ts declaring AuthzRepository is not', () => {
      // Arrange
      const ports = sourceOf('packages/modules/authz/src/application/ports.ts');
      const indexes = packageSources
        .filter(({ rel }) => MODULE_INDEX_RE.test(rel))
        .map((f) => f.rel);

      // Act
      const portsNames = exportedNames(ports.text);
      const offenders = findPublicExportOffenders([ports]);

      // Assert
      expect(portsNames).toContain('AuthzRepository');
      expect(offenders).toEqual([]);
      expect(indexes).toEqual(
        expect.arrayContaining([
          'packages/modules/authz/src/index.ts',
          'packages/modules/identity/src/index.ts',
        ]),
      );
    });

    it('real repo: no module index.ts exports *Deps, *Repository, OutboxPort or createOutboxAdapter', () => {
      // Arrange / Act
      const offenders = findPublicExportOffenders(packageSources);

      // Assert
      expect(offenders).toEqual([]);
    });
  });

  describe('testing-import', () => {
    it('flags @orbit/*/testing and relative …/testing/… imports in prod src; src/testing/** and tests pass', () => {
      // Arrange
      const text = [
        "import { createTestIdentity } from '../testing/factory.js';",
        "import { tenantTxStub } from '@orbit/db/testing';",
        "import { runRepositoryContract } from '@orbit/db/testing/contract';",
        "const m = await import('./testing/index.js');",
        "import { testingMode } from './testing-mode.js';",
      ].join('\n');
      const sources: ScannedFile[] = [
        { rel: 'packages/modules/fake/src/application/x.ts', text },
        { rel: 'apps/api/src/server.ts', text },
        { rel: 'packages/modules/fake/src/testing/factory.ts', text },
        { rel: 'packages/modules/fake/test/unit/x.test.ts', text },
      ];

      // Act
      const offenders = findTestingImportOffenders(sources);

      // Assert
      expect(offenders).toEqual([
        'packages/modules/fake/src/application/x.ts: testing-import (L1, L2, L3, L4)',
        'apps/api/src/server.ts: testing-import (L1, L2, L3, L4)',
      ]);
    });

    it("positive control: the modules' own src/testing files import @orbit/db/testing (out of scope)", () => {
      // Arrange
      const inScope = packageSources.filter(({ rel }) => isProdSrc(rel));
      const testingFiles = packageSources.filter(({ rel }) =>
        /^packages\/modules\/[^/]+\/src\/testing\//.test(rel),
      );

      // Act
      const hits = testingFiles.filter(
        ({ text }) => matchLines(text, TESTING_IMPORT_RE).length > 0,
      );

      // Assert
      expect(inScope.length).toBeGreaterThan(80);
      expect(hits.length).toBeGreaterThan(0);
    });

    it('real repo: no prod src (packages/*/src, apps/*/src) imports a testing helper', () => {
      // Arrange
      const appSources = readSources(
        repoRoot,
        readdirSync(join(repoRoot, 'apps'), { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => `apps/${e.name}/src`),
      );

      // Act
      const offenders = findTestingImportOffenders([...packageSources, ...appSources]);

      // Assert
      expect(appSources.length).toBeGreaterThan(10);
      expect(offenders).toEqual([]);
    });
  });

  describe('logger-spread', () => {
    it('flags { ...ctx.log } / { ...logger } copies in prod src; property access and tests pass', () => {
      // Arrange
      const text = [
        'const a = { ...ctx.log, debug: () => undefined };',
        'const b = { ...logger };',
        'const c = { ...options.log };',
        'const d = { ...ctx.log.bindings() };',
        'const e = { ...catalog };',
        'const f = { ...dialog };',
      ].join('\n');
      const sources: ScannedFile[] = [
        { rel: 'apps/worker/src/identity-jobs.ts', text },
        { rel: 'apps/worker/test/unit/x.test.ts', text },
      ];

      // Act
      const offenders = findLoggerSpreadOffenders(sources);

      // Assert
      expect(offenders).toEqual(['apps/worker/src/identity-jobs.ts: logger-spread (L1, L2, L3)']);
    });

    it('real repo: no prod src copies a logger by spreading it', () => {
      // Arrange
      const appSources = readSources(
        repoRoot,
        readdirSync(join(repoRoot, 'apps'), { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => `apps/${e.name}/src`),
      );

      // Act
      const offenders = findLoggerSpreadOffenders([...packageSources, ...appSources]);

      // Assert
      expect(offenders).toEqual([]);
    });
  });

  describe('production-wiring', () => {
    it('flags createOutboxPublisher( / createDrizzle*Repository( outside module index.ts and testing/', () => {
      // Arrange
      const call =
        'const outbox = options.outbox ?? createOutboxPublisher({ clock });\nconst r = createDrizzleFakeRepository();';
      const sources: ScannedFile[] = [
        { rel: 'packages/modules/fake/src/events/consumers.ts', text: call },
        { rel: 'packages/modules/fake/src/index.ts', text: call },
        { rel: 'packages/modules/fake/src/testing/factory.ts', text: call },
        {
          rel: 'packages/modules/fake/src/infrastructure/x.ts',
          text: "import { createOutboxPublisher } from '@orbit/db';",
        },
        {
          rel: 'packages/modules/fake/src/infrastructure/repo.ts',
          text: 'export function createDrizzleFakeRepository(): FakeRepository {\n  return {};\n}',
        },
      ];

      // Act
      const offenders = findProductionWiringOffenders(sources);

      // Assert
      expect(offenders).toEqual([
        'packages/modules/fake/src/events/consumers.ts: production-wiring (L1, L2)',
      ]);
    });

    it('positive control: the real module index.ts files wire the production adapters', () => {
      // Arrange / Act
      const lines = ['identity', 'authz'].map(
        (m) =>
          matchLines(sourceOf(`packages/modules/${m}/src/index.ts`).text, PRODUCTION_WIRING_RE)
            .length,
      );

      // Assert
      expect(lines.every((n) => n > 0)).toBe(true);
    });

    it('real repo: no module prod src outside index.ts picks its own production adapter', () => {
      // Arrange / Act
      const offenders = findProductionWiringOffenders(packageSources);

      // Assert
      expect(offenders).toEqual([]);
    });
  });

  describe('factory-options', () => {
    it('flags repo?/outbox? anywhere in index.ts and repo/outbox fields inside Create*Options; other files pass', () => {
      // Arrange
      const text = [
        'export interface CreateFakeOptions {',
        '  clock: Clock;',
        '  nested: { a: string };',
        '  repo: FakeRepository;',
        '  outbox?: OutboxPort;',
        '}',
        'export function provisionFake(tx: TenantTx, deps: { clock: Clock; repo?: FakeRepository }) {}',
        'export function other(p: { repo: FakeRepository }) {}',
      ].join('\n');
      const sources: ScannedFile[] = [
        { rel: 'packages/modules/fake/src/index.ts', text },
        { rel: 'packages/modules/fake/src/testing/world.ts', text },
        {
          rel: 'packages/modules/fake/src/events/consumers.ts',
          text: 'interface O { outbox?: OutboxPort }',
        },
      ];

      // Act
      const offenders = findFactoryOptionOffenders(sources);

      // Assert
      expect(offenders).toEqual([
        'packages/modules/fake/src/index.ts: factory-options (L4 repo, L5 outbox?, L7 repo?)',
      ]);
    });

    it('positive control: createOptionsBodies finds the real CreateIdentityOptions / CreateAuthzOptions bodies (module.ts)', () => {
      // Arrange — A2: seçenek arayüzü iç `module.ts`'te tanımlanır, index yalnızca tipini yeniden dışa açar
      const identity = stripComments(sourceOf('packages/modules/identity/src/module.ts').text);
      const authz = stripComments(sourceOf('packages/modules/authz/src/module.ts').text);

      // Act
      const bodies = [...createOptionsBodies(identity), ...createOptionsBodies(authz)];
      const hasClock = [
        ...createOptionsBodies(identity).map(([s, e]) => identity.slice(s, e)),
        ...createOptionsBodies(authz).map(([s, e]) => authz.slice(s, e)),
      ].every((body) => /\bclock\s*:/.test(body));

      // Assert
      expect(bodies.length).toBe(2);
      expect(hasClock).toBe(true);
    });

    it('real repo: module index.ts files and Create*Options (module prod src) carry no repo?/outbox? injection door', () => {
      // Arrange / Act
      const offenders = findFactoryOptionOffenders(packageSources);

      // Assert
      expect(offenders).toEqual([]);
    });
  });
});
