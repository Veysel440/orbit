import { describe, expect, it } from 'vitest';

import { cacheKeys } from '../../../src/index.js';
import { createHarness, type Harness } from '../helpers.js';

/**
 * effective-loader (plan §7.5, §11.1): L1 → L2 (gen token'ları) → DB; yarış; FAIL-SAFE (kullanıcı kararı):
 * Redis erişilemezse deny DEĞİL → DB fallback + WARN, yalnızca L1 yazılır.
 */
/** K1 güvenlik ağı uyarısı ("proje için scheme ataması yok") ayrı; burada yalnızca fail-safe uyarıları sayılır. */
const failSafeWarnings = (h: Harness) =>
  h.log.warnings().filter((w) => /fail-safe/.test(w.msg ?? ''));

describe('effective-loader', () => {
  const keys = cacheKeys('test:authz');

  it('L1 hit: neither repo nor identity/projects ports are called', async () => {
    const h = createHarness();
    const scope = { projectId: h.world.projects.P1.id };
    await h.authz.can(h.ctx(), h.actor('bob'), 'project.browse', scope);
    const before = {
      rules: h.store.calls.loadRules,
      membership: h.identityState.calls.getMembership,
      projects: h.projectsState.calls.findById,
      cache: h.cache.calls.readWithGens,
    };
    for (let i = 0; i < 50; i += 1) {
      expect(await h.authz.can(h.ctx(), h.actor('bob'), 'issue.create', scope)).toBe(true);
    }
    expect(h.store.calls.loadRules).toBe(before.rules);
    expect(h.identityState.calls.getMembership).toBe(before.membership);
    expect(h.projectsState.calls.findById).toBe(before.projects);
    expect(h.cache.calls.readWithGens).toBe(before.cache);
    expect(h.authz.loader.stats.l1Hits).toBeGreaterThanOrEqual(50);
  });

  // A3 (K-20): L2 dolumu yalnızca tembel okuma bağlamında (post-commit); AuthzCtx (çağıranın tx'i) L2'ye yazmaz
  it('gen keys are created with SET NX GET on first use; L1 expiry falls through to L2 (not DB)', async () => {
    const h = createHarness({ l1TtlMs: 500 });
    const scope = { projectId: h.world.projects.P1.id };
    await h.authz.loader.load(h.readCtx().ctx, h.world.users.bob, scope.projectId);
    expect(h.cache.get(keys.genTenant(h.world.tenantId))).not.toBeNull();
    expect(h.cache.get(keys.genUser(h.world.tenantId, h.world.users.bob))).not.toBeNull();
    expect(h.cache.get(keys.genProject(h.world.tenantId, scope.projectId))).not.toBeNull();
    expect(h.cache.calls.setIfAbsent).toBe(3);

    const rulesBefore = h.store.calls.loadRules;
    h.clock.advance(600); // L1 TTL doldu
    await h.authz.can(h.ctx(), h.actor('bob'), 'project.browse', scope);
    expect(h.store.calls.loadRules).toBe(rulesBefore);
    expect(h.authz.loader.stats.l2Hits).toBe(1);
    expect(h.cache.calls.setIfAbsent).toBe(3); // gen'ler zaten var
  });

  it('gen bump invalidates the L2 entry → recompute', async () => {
    const h = createHarness({ l1TtlMs: 0 }); // L2-only
    const scope = { projectId: h.world.projects.P1.id };
    const load = () => h.authz.loader.load(h.readCtx().ctx, h.world.users.bob, scope.projectId);
    await load();
    const rulesBefore = h.store.calls.loadRules;
    await load();
    expect(h.store.calls.loadRules).toBe(rulesBefore); // L2 hit

    await h.cache.set(keys.genProject(h.world.tenantId, scope.projectId), 'bumped', 60);
    await load();
    expect(h.store.calls.loadRules).toBe(rulesBefore + 1);
    // yeniden yazılan girdi yeni gen'i taşır → sonraki okuma hit
    await load();
    expect(h.store.calls.loadRules).toBe(rulesBefore + 1);
  });

  it('race: a bump during computation makes the written entry stale → next read recomputes', async () => {
    const h = createHarness({ l1TtlMs: 0 });
    const scope = { projectId: h.world.projects.P1.id };
    const genKey = keys.genUser(h.world.tenantId, h.world.users.bob);
    let bumped = false;
    h.cache.onCall = (op) => {
      // ilk okumadan sonra, yazmadan önce: hesap sırasında bump
      if (op === 'set' && !bumped) {
        bumped = true;
        h.cache.set(genKey, 'bumped-during-compute', 60).catch(() => undefined);
      }
    };
    await h.authz.loader.load(h.readCtx().ctx, h.world.users.bob, scope.projectId);
    h.cache.onCall = undefined;
    const rulesBefore = h.store.calls.loadRules;
    await h.authz.loader.load(h.readCtx().ctx, h.world.users.bob, scope.projectId);
    expect(h.store.calls.loadRules).toBe(rulesBefore + 1); // eski gen'li değer reddedildi
  });

  it('corrupt / unparsable L2 value → miss (recompute), never a crash', async () => {
    const h = createHarness({ l1TtlMs: 0 });
    const scope = { projectId: h.world.projects.P1.id };
    const dataKey = keys.effective(h.world.tenantId, h.world.users.bob, scope.projectId);
    await h.cache.set(dataKey, '{not json', 300);
    expect(await h.authz.can(h.ctx(), h.actor('bob'), 'project.browse', scope)).toBe(true);
    await h.cache.set(
      dataKey,
      JSON.stringify({ gens: { t: 'x', u: 'y', p: 'z' }, entry: { bogus: true } }),
      300,
    );
    expect(await h.authz.can(h.ctx(), h.actor('bob'), 'project.browse', scope)).toBe(true);
  });

  describe('FAIL-SAFE: cache unavailable → DB fallback + WARN (never deny, never fail-open)', () => {
    it('read failure: decision computed from DB, WARN logged, result cached only in L1', async () => {
      const h = createHarness();
      const scope = { projectId: h.world.projects.P1.id };
      h.cache.failNext(1, new Error('ECONNREFUSED 127.0.0.1:6379'));
      const browse = { permission: 'project.browse', kind: 'always' };

      // A3 (K-20): L2 dolumu tembel okuma bağlamında; ikinci (sağlıklı) çağrı L2'ye yazar
      expect(
        await h.authz.effectivePermissions(h.readCtx().ctx, h.actor('bob'), scope.projectId),
      ).toContainEqual(browse);
      expect(
        await h.authz.effectivePermissions(h.readCtx().ctx, h.actor('dave'), scope.projectId),
      ).toEqual([]); // gerçek red (browse yok), deny değil

      expect(failSafeWarnings(h)).toHaveLength(1);
      expect(h.authz.loader.stats.cacheErrors).toBe(1);
      // L2'ye yazılmadı (gen bilinmiyordu); yalnızca L1
      expect(h.cache.keys().filter((k) => k.includes(':eff:'))).toHaveLength(1); // dave'in girdisi (ikinci çağrı sağlıklı)
      const l1Before = h.authz.loader.stats.l1Hits;
      expect(await h.authz.can(h.ctx(), h.actor('bob'), 'project.browse', scope)).toBe(true);
      expect(h.authz.loader.stats.l1Hits).toBe(l1Before + 1);
    });

    it('write failure: decision still returned, WARN logged', async () => {
      const h = createHarness({ l1TtlMs: 0 });
      const scope = { projectId: h.world.projects.P2.id };
      h.cache.onCall = (op) => {
        if (
          op === 'set' &&
          !h.cache.get(keys.effective(h.world.tenantId, h.world.users.ivan, scope.projectId))
        ) {
          h.cache.failNext(1, new Error('command timed out'));
        }
      };
      // A3 (K-20): L2 yazımı yalnızca tembel okuma bağlamında (post-commit) denenir
      expect(
        await h.authz.effectivePermissions(h.readCtx().ctx, h.actor('ivan'), scope.projectId),
      ).toContainEqual({ permission: 'issue.create', kind: 'always' });
      h.cache.onCall = undefined;
      expect(h.log.warnings().some((w) => (w.obj as { op?: string }).op === 'write')).toBe(true);
    });

    it('prolonged outage: every call falls back to DB with correct answers; warnings are throttled', async () => {
      const h = createHarness({ l1TtlMs: 0, cacheWarnIntervalMs: 60_000 });
      const scope = { projectId: h.world.projects.P1.id };
      h.cache.failNext(100, new Error('redis down'));
      for (let i = 0; i < 5; i += 1) {
        expect(await h.authz.can(h.ctx(), h.actor('bob'), 'project.browse', scope)).toBe(true);
        expect(await h.authz.can(h.ctx(), h.actor('grace'), 'project.browse', scope)).toBe(false);
      }
      expect(h.authz.loader.stats.cacheErrors).toBe(10);
      expect(failSafeWarnings(h)).toHaveLength(1); // seyreltilmiş
      // Redis geri geldi → L2 tekrar dolar (A3/K-20: tembel okuma bağlamıyla, post-commit)
      h.cache.failNext(0);
      await h.authz.loader.load(h.readCtx().ctx, h.world.users.bob, scope.projectId);
      expect(h.cache.keys().some((k) => k.includes(':eff:'))).toBe(true);
    });

    it('browsable uses the same fail-safe path', async () => {
      const h = createHarness({ l1TtlMs: 0 });
      h.cache.failNext(1, new Error('redis down'));
      expect(await h.authz.browsableProjects(h.ctx(), h.actor('bob'))).toEqual({
        all: false,
        projectIds: [h.world.projects.P1.id, h.world.projects.P2.id].sort(),
      });
      expect(failSafeWarnings(h)).toHaveLength(1);
    });
  });

  it('L1 is bounded (insertion-order eviction)', async () => {
    const h = createHarness({ l1MaxEntries: 2 });
    // loader kendi L1'ini kurdu; yeni loader ile sınırı test etmek yerine L1Cache'i doğrudan dene
    const { L1Cache } = await import('../../../src/application/l1-cache.js');
    const l1 = new L1Cache<number>(h.clock, 1000, 2);
    l1.set('a', 1);
    l1.set('b', 2);
    l1.set('c', 3);
    expect(l1.get('a')).toBeUndefined();
    expect(l1.get('b')).toBe(2);
    expect(l1.size).toBe(2);
    h.clock.advance(1001);
    expect(l1.get('b')).toBeUndefined();
  });
});
