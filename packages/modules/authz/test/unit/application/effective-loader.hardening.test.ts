import { FixedClock, silentLogger, uuidv7 } from '@orbit/core';
import type { Permission } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_AUTHZ_OPTIONS,
  DEFAULT_GEN_TTL_SEC,
  cacheKeys,
  createMemoryCacheStore,
} from '../../../src/index.js';
import {
  createFakeIdentityPort,
  createFakeIdentityState,
  createFakeProjectsPort,
  createFakeProjectsState,
  createInMemoryAuthzRepository,
  createInMemoryAuthzStore,
  createInMemoryOutbox,
  createTestAuthz,
  effectiveRulesFor,
} from '../../../src/testing/index.js';
import { createHarness, type Harness } from '../helpers.js';

/**
 * A3 sertleştirmeleri (effective-loader):
 *  - K-19 / BL-93: gen TTL 30 gün → 24 saat; K7 `genTtlSec ≥ l2TtlSec` kurulumda zorunlu
 *  - BL-106: "scheme ataması yok" WARN'ı global seyreltme (proje başına Map yok), bastırılan sayı alanı
 *  - BL-110: bozuk L2 değeri → `stats.parseErrors` + seyreltilmiş WARN; katalog dışı izinli kural düşürülür
 *  - K-49: `l2MaxValueBytes` L2 değer tavanı (aşımda yalnızca L1, seyreltilmiş WARN)
 */
const keys = cacheKeys('test:authz');
const WARN_INTERVAL_MS = 30_000;

function moduleConfig(genTtlSec: number, l2TtlSec: number) {
  const clock = new FixedClock('2026-09-15T12:00:00.000Z');
  return {
    clock,
    log: silentLogger,
    cache: createMemoryCacheStore(clock),
    identity: createFakeIdentityPort(createFakeIdentityState()),
    projects: createFakeProjectsPort(createFakeProjectsState()),
    repo: createInMemoryAuthzRepository(createInMemoryAuthzStore({ now: () => clock.now() })),
    outbox: createInMemoryOutbox({ clock }).port,
    options: { genTtlSec, l2TtlSec },
  };
}

describe('gen TTL (K-19 · BL-93 · K7)', () => {
  it('DEFAULT_GEN_TTL_SEC is 24 h, is the module default and is not shorter than the default L2 TTL', () => {
    expect(DEFAULT_GEN_TTL_SEC).toBe(86_400);
    expect(DEFAULT_AUTHZ_OPTIONS.genTtlSec).toBe(86_400);
    expect(DEFAULT_GEN_TTL_SEC).toBeGreaterThanOrEqual(DEFAULT_AUTHZ_OPTIONS.l2TtlSec);
  });

  it('module setup rejects genTtlSec shorter than l2TtlSec (K7: an entry must never outlive its gens)', () => {
    // Act
    const build = () => createTestAuthz(moduleConfig(299, 300));

    // Assert
    expect(build).toThrow();
  });

  it('module setup accepts genTtlSec equal to l2TtlSec (K7 boundary)', () => {
    // Act
    const built = createTestAuthz(moduleConfig(300, 300));

    // Assert
    expect(built.options).toMatchObject({ genTtlSec: 300, l2TtlSec: 300 });
  });

  it.each([
    ['1 ms before 86 400 s the gen still exists', 86_400_000 - 1, true],
    ['at exactly 86 400 s the gen has expired', 86_400_000, false],
  ])('a gen created by the loader: %s', async (_label, advanceMs, alive) => {
    // Arrange
    const h = createHarness();
    const genP = keys.genProject(h.world.tenantId, h.world.projects.P2.id);
    await h.authz.loader.load(h.readCtx().ctx, h.world.users.bob, h.world.projects.P2.id);

    // Act
    h.clock.advance(advanceMs);

    // Assert
    expect(h.cache.get(genP) !== null).toBe(alive);
  });
});

describe('"no scheme assignment" WARN is throttled globally (BL-106)', () => {
  /** Port'un bildiği ama atama satırı olmayan N proje (M1 öncesi stub dünyası gibi). */
  function unassignedProjects(h: Harness, count: number): string[] {
    return Array.from({ length: count }, (_, i) => {
      const id = uuidv7();
      h.projectsState.projects.set(`${h.world.tenantId}:${id}`, {
        id,
        key: `U${i}`,
        leadId: null,
        archived: false,
      });
      return id;
    });
  }

  it('50 distinct unassigned projects within one interval produce at most one WARN', async () => {
    // Arrange
    const h = createHarness({ cacheWarnIntervalMs: WARN_INTERVAL_MS });
    const projectIds = unassignedProjects(h, 50);

    // Act
    for (const projectId of projectIds) {
      await h.authz.loader.load(h.ctx(), h.world.users.bob, projectId);
    }

    // Assert
    expect(h.log.warnings()).toHaveLength(1);
  });

  it('1 ms before the interval ends another unassigned project is still suppressed', async () => {
    // Arrange
    const h = createHarness({ cacheWarnIntervalMs: WARN_INTERVAL_MS });
    const [first, second] = unassignedProjects(h, 2) as [string, string];
    await h.authz.loader.load(h.ctx(), h.world.users.bob, first);

    // Act
    h.clock.advance(WARN_INTERVAL_MS - 1);
    await h.authz.loader.load(h.ctx(), h.world.users.bob, second);

    // Assert
    expect(h.log.warnings()).toHaveLength(1);
  });

  it('once the interval has passed the next WARN is logged and carries the suppressed count', async () => {
    // Arrange
    const h = createHarness({ cacheWarnIntervalMs: WARN_INTERVAL_MS });
    const projectIds = unassignedProjects(h, 51);
    for (const projectId of projectIds.slice(0, 50)) {
      await h.authz.loader.load(h.ctx(), h.world.users.bob, projectId);
    }

    // Act
    h.clock.advance(WARN_INTERVAL_MS);
    await h.authz.loader.load(h.ctx(), h.world.users.bob, projectIds[50] as string);

    // Assert
    const warnings = h.log.warnings();
    expect(warnings).toHaveLength(2);
    expect((warnings[1]?.obj as { suppressed?: number }).suppressed).toBeGreaterThan(0);
  });
});

describe('corrupt L2 values (BL-110)', () => {
  // Tembel okuma bağlamı (L2'yi okuması kesin; AuthzCtx için L2 okuması sözleşmede "serbest"). Tüm gen'ler mevcut →
  // loader veriyi ayrıştırmak ZORUNDA (gen eksikliğiyle kısa devre yok).
  async function presetGens(h: Harness, userId: string, projectId: string): Promise<void> {
    await h.cache.set(keys.genTenant(h.world.tenantId), 'g-t', 3600);
    await h.cache.set(keys.genUser(h.world.tenantId, userId), 'g-u', 3600);
    await h.cache.set(keys.genProject(h.world.tenantId, projectId), 'g-p', 3600);
  }

  it.each([
    ['unparsable JSON', '{not json'],
    [
      'JSON outside the schema',
      JSON.stringify({ gens: { t: 'g-t', u: 'g-u', p: 'g-p' }, entry: { bogus: true } }),
    ],
  ])(
    '%s counts one parse error, logs one WARN and recomputes the right answer',
    async (_label, raw) => {
      // Arrange
      const h = createHarness({ l1TtlMs: 0, cacheWarnIntervalMs: WARN_INTERVAL_MS });
      const bob = h.world.users.bob;
      const p2 = h.world.projects.P2.id;
      await presetGens(h, bob, p2);
      await h.cache.set(keys.effective(h.world.tenantId, bob, p2), raw, 300);

      // Act
      const result = await h.authz.loader.load(h.readCtx().ctx, bob, p2);

      // Assert
      expect(h.authz.loader.stats).toMatchObject({ parseErrors: 1 });
      expect(h.log.warnings()).toHaveLength(1);
      expect(result).toEqual(effectiveRulesFor(h.world, 'bob', 'P2'));
    },
  );

  it('repeated parse errors within one interval grow the counter each time but WARN once', async () => {
    // Arrange
    const h = createHarness({ l1TtlMs: 0, cacheWarnIntervalMs: WARN_INTERVAL_MS });
    const bob = h.world.users.bob;
    const p2 = h.world.projects.P2.id;
    await presetGens(h, bob, p2);
    const corrupt = () => h.cache.set(keys.effective(h.world.tenantId, bob, p2), '{not json', 300);

    // Act: her okumadan önce bozuk değer (yeniden hesap post-commit onu temiz girdiyle ezer)
    await corrupt();
    await h.authz.loader.load(h.readCtx().ctx, bob, p2);
    await corrupt();
    await h.authz.loader.load(h.readCtx().ctx, bob, p2);

    // Assert
    expect(h.authz.loader.stats).toMatchObject({ parseErrors: 2 });
    expect(h.log.warnings()).toHaveLength(1);
  });

  it('a gen mismatch is a plain miss, not a parse error', async () => {
    // Arrange
    const h = createHarness({ l1TtlMs: 0, cacheWarnIntervalMs: WARN_INTERVAL_MS });
    const bob = h.world.users.bob;
    const p2 = h.world.projects.P2.id;
    await presetGens(h, bob, p2);
    const stale = {
      gens: { t: 'old-t', u: 'g-u', p: 'g-p' },
      entry: effectiveRulesFor(h.world, 'bob', 'P2'),
    };
    await h.cache.set(keys.effective(h.world.tenantId, bob, p2), JSON.stringify(stale), 300);
    const rulesBefore = h.store.calls.loadRules;

    // Act
    await h.authz.loader.load(h.readCtx().ctx, bob, p2);

    // Assert
    expect(h.authz.loader.stats).toMatchObject({ parseErrors: 0 });
    expect(h.store.calls.loadRules).toBe(rulesBefore + 1);
    expect(h.log.warnings()).toHaveLength(0);
  });
});

describe('rules with a permission outside the catalog (BL-110)', () => {
  /** Katalog dışı izinli satır (eski sürüm / elle yazılmış veri): `anyone_logged_in` → P2'nin her üyesine düşer. */
  function seedUnknownPermissionGrant(h: Harness): void {
    const id = '00000000-0000-7000-8000-999999999999';
    h.store.grants.set(id, {
      tenantId: h.world.tenantId,
      id,
      schemeId: h.world.schemes.Locked.id,
      permission: 'x.y' as Permission,
      granteeType: 'anyone_logged_in',
      granteeId: null,
      condition: [],
      createdAt: new Date('2026-09-15T01:00:00.000Z'),
      createdBy: null,
    });
  }

  it('is dropped from the entry with a WARN instead of crashing', async () => {
    // Arrange
    const h = createHarness({ cacheWarnIntervalMs: WARN_INTERVAL_MS });
    seedUnknownPermissionGrant(h);

    // Act
    const entry = await h.authz.loader.load(h.ctx(), h.world.users.bob, h.world.projects.P2.id);

    // Assert
    expect(entry).toEqual(effectiveRulesFor(h.world, 'bob', 'P2'));
    expect(h.log.warnings()).toHaveLength(1);
  });

  it('the WARN is throttled across loads within one interval', async () => {
    // Arrange
    const h = createHarness({ cacheWarnIntervalMs: WARN_INTERVAL_MS });
    seedUnknownPermissionGrant(h);

    // Act
    await h.authz.loader.load(h.ctx(), h.world.users.bob, h.world.projects.P2.id);
    await h.authz.loader.load(h.ctx(), h.world.users.ivan, h.world.projects.P2.id);

    // Assert
    expect(h.log.warnings()).toHaveLength(1);
  });

  it('the cleaned entry stays parseable in L2: the next read after L1 is an L2 hit (no permanent miss)', async () => {
    // Arrange
    const h = createHarness({ cacheWarnIntervalMs: WARN_INTERVAL_MS });
    seedUnknownPermissionGrant(h);
    await h.authz.loader.load(h.readCtx().ctx, h.world.users.bob, h.world.projects.P2.id);
    h.authz.loader.clearL1();
    const read = h.readCtx();

    // Act
    await h.authz.loader.load(read.ctx, h.world.users.bob, h.world.projects.P2.id);

    // Assert
    expect(h.authz.loader.stats).toMatchObject({ l2Hits: 1, parseErrors: 0 });
    expect(read.tx.opened).toBe(0);
  });
});

describe('L2 value size cap (K-49)', () => {
  /** Varsayılan tavanla yazılan (bob, P2) girdisinin serileştirilmiş bayt uzunluğu (gen'ler uuidv7 → sabit uzunluk). */
  async function measuredEntryBytes(): Promise<number> {
    const h = createHarness();
    await h.authz.loader.load(h.readCtx().ctx, h.world.users.bob, h.world.projects.P2.id);
    const written = h.cacheCalls.find((call) => call.op === 'set');
    if (!written?.value) throw new Error('referans girdi L2ye yazılmadı');
    return new TextEncoder().encode(written.value).length;
  }

  it('the default l2MaxValueBytes is 512 KiB', () => {
    expect(DEFAULT_AUTHZ_OPTIONS).toMatchObject({ l2MaxValueBytes: 512 * 1024 });
  });

  it('an entry serialized over the cap is not written to L2 and is served from L1', async () => {
    // Arrange
    const h = createHarness({ l2MaxValueBytes: 64, cacheWarnIntervalMs: WARN_INTERVAL_MS });
    const read = h.readCtx();

    // Act
    const first = await h.authz.loader.load(read.ctx, h.world.users.bob, h.world.projects.P2.id);
    const second = await h.authz.loader.load(read.ctx, h.world.users.bob, h.world.projects.P2.id);

    // Assert
    expect(h.countCalls('set')).toBe(0);
    expect(read.tx.opened).toBe(1);
    expect(second).toEqual(first);
    expect(first).toEqual(effectiveRulesFor(h.world, 'bob', 'P2'));
  });

  it('oversized-entry WARNs are throttled within one interval', async () => {
    // Arrange
    const h = createHarness({ l2MaxValueBytes: 64, cacheWarnIntervalMs: WARN_INTERVAL_MS });

    // Act
    await h.authz.loader.load(h.readCtx().ctx, h.world.users.bob, h.world.projects.P2.id);
    await h.authz.loader.load(h.readCtx().ctx, h.world.users.ivan, h.world.projects.P2.id);

    // Assert
    expect(h.log.warnings()).toHaveLength(1);
  });

  it.each([
    ['a value exactly at the cap is written', 0, 1],
    ['a value one byte over the cap is not written', -1, 0],
  ])('%s', async (_label, capOffset, expectedSets) => {
    // Arrange
    const bytes = await measuredEntryBytes();
    const h = createHarness({ l2MaxValueBytes: bytes + capOffset });

    // Act
    await h.authz.loader.load(h.readCtx().ctx, h.world.users.bob, h.world.projects.P2.id);

    // Assert
    expect(h.countCalls('set')).toBe(expectedSets);
  });
});
