import { performance } from 'node:perf_hooks';

import {
  CACHE_INVALIDATOR_NAME,
  cacheKeys,
  createRedisCacheStore,
  type AuthzModule,
} from '@orbit/authz';
import {
  authzReadCtx,
  buildTestAuthzConsumers,
  createFakeIdentityPort,
  createFakeIdentityState,
  createFakeProjectsPort,
  createFakeProjectsState,
  createTestAuthz,
  type CreateTestAuthzOptions,
} from '@orbit/authz/testing';
import { silentLogger, systemClock, uuidv7 } from '@orbit/core';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createConsumerRunner } from '../../src/events/consumer-runner.js';
import { createRelay } from '../../src/events/relay.js';
import { createRetryPolicy, noBackoff } from '../../src/events/retry.js';
import { createHarness, processedCount, sleep, waitFor, type Harness } from './harness.js';

/**
 * authz invalidation — TAM YOL (plan §11.2 #6, #13): komut → outbox → relay.tick() → runner.drain()
 * (authz.cache-invalidator) → gen token'ları → API tarafı loader (gerçek L1 500 ms + gerçek Redis L2).
 * Yetki değişikliği komut anından itibaren ≤ 1 s içinde etkili (ölçülür ve assert edilir — plan garantisi).
 */
describe('authz cache invalidation through relay + consumer runner (real Postgres + Redis)', () => {
  let h: Harness;
  let authz: AuthzModule;
  /** API tarafı kurulumu (cache/port/repo/outbox) — ayarı farklı ikinci örnek bununla kurulur. */
  let apiSetup: CreateTestAuthzOptions;
  let keyPrefix: string;
  const tenantId = uuidv7();
  const alice = uuidv7();
  const bob = uuidv7();
  const projectId = uuidv7();
  let devRoleId: string;
  /** API ile worker aynı identity'yi görür (A7b: cleanup consumer'ı identity read port'u alır). */
  const identity = createFakeIdentityState();

  const admin = { userId: alice, kind: 'user' as const };
  const bobActor = { userId: bob, kind: 'user' as const };
  const canBrowse = (api: AuthzModule = authz) =>
    h.db.tenant(tenantId, (tx) =>
      api.can({ tx, tenantId }, bobActor, 'project.browse', { projectId }),
    );
  /**
   * A3 (K-20): API tarafında L2'yi (gen'ler + girdi) yalnızca tembel okuma bağlamı doldurur (post-commit; HTTP
   * okuma uçlarının yolu). `can()` çağıranın tx'iyle (AuthzCtx) gelir → yalnızca L1. Senaryolar L2'ye dayandığı için
   * önce bu yolla doldurulur.
   */
  const fillL2 = (api: AuthzModule = authz) =>
    api.loader.load(
      authzReadCtx(tenantId, (fn) => h.db.tenant(tenantId, fn)),
      bob,
      projectId,
    );
  const setDevActors = (actors: Array<{ type: 'user'; id: string }>) =>
    h.db.tenant(tenantId, (tx) =>
      authz.projectAuthz.setRoleActors({ tx, tenantId, actor: admin }, projectId, devRoleId, {
        actors,
      }),
    );

  beforeAll(async () => {
    h = createHarness();
    await h.reset();
    keyPrefix = `orbit-test:${uuidv7()}:authz`;
    // tenants satırı (FK) — migrator ile
    await h.truth`INSERT INTO tenants (id, slug, name) VALUES (${tenantId}, ${`w${tenantId.slice(-12)}`}, 'W')`;
    identity.members.set(`${tenantId}:${alice}`, { status: 'active', isTenantAdmin: true });
    identity.members.set(`${tenantId}:${bob}`, { status: 'active', isTenantAdmin: false });
    const projects = createFakeProjectsState();
    projects.projects.set(`${tenantId}:${projectId}`, {
      id: projectId,
      key: 'P1',
      leadId: null,
      archived: false,
    });
    // API tarafı: gerçek Redis L2 (harness bağlantısı) + gerçek L1 500 ms (systemClock)
    const shared = {
      clock: systemClock,
      log: silentLogger,
      cache: createRedisCacheStore(h.redis),
      identity: createFakeIdentityPort(identity),
      projects: createFakeProjectsPort(projects),
    };
    const api = createTestAuthz({
      ...shared,
      l1: { ttlMs: 500, maxEntries: 1000 },
      options: { keyPrefix, cacheWarnIntervalMs: 0 },
    });
    authz = api.authz;
    // ayarı farklı ikinci örnek için: aynı cache/port'lar + açık repo/outbox alanları + birleştirilmiş ayarlar
    apiSetup = { ...shared, repo: api.repo, outbox: api.outbox, l1: api.l1, options: api.options };
    const provisioned = await h.db.tenant(tenantId, (tx) =>
      authz.provisionTenantDefaults(tx, { tenantId, actorId: alice }),
    );
    devRoleId = provisioned.roleIds.developer;
    await setDevActors([{ type: 'user', id: bob }]);
    // provisioning/setRoleActors event'leri: stream'e taşıyıp tüketmeden önce temiz başlangıç
    await h.truth`UPDATE outbox_events SET published_at = now() WHERE tenant_id = ${tenantId}`;
  });

  afterAll(async () => {
    const keys = await h.redis.keys(`${keyPrefix}:*`);
    if (keys.length > 0) await h.redis.del(...keys);
    await h.close();
  });

  const relay = () =>
    createRelay({ db: h.db, stream: h.stream, clock: h.clock, log: h.log, leaderLock: false });
  const runner = (cacheRedis: Redis) =>
    createConsumerRunner({
      db: h.db,
      stream: h.stream,
      clock: h.clock,
      log: h.log,
      consumers: buildTestAuthzConsumers({
        cache: createRedisCacheStore(cacheRedis),
        clock: systemClock,
        log: silentLogger,
        keyPrefix,
        identity: createFakeIdentityPort(identity),
      }),
      retry: createRetryPolicy(3, noBackoff),
      consumerId: 'authz-test',
      blockMs: 100,
      autoclaimMinIdleMs: 0,
    });

  it('#6 revocation is effective within 1 s: setRoleActors → relay → invalidator → can() flips; only p+b+u gens change', async () => {
    await fillL2();
    await authz.loader.loadBrowsable(
      authzReadCtx(tenantId, (fn) => h.db.tenant(tenantId, fn)),
      bob,
    );
    expect(await canBrowse()).toBe(true);
    const keys = cacheKeys(keyPrefix);
    const before = await h.redis.mget(
      keys.genTenant(tenantId),
      keys.genUser(tenantId, bob),
      keys.genProject(tenantId, projectId),
      keys.genBrowse(tenantId),
    );

    const t0 = performance.now();
    await setDevActors([]); // bob DEV@P1 kaldırıldı
    const tick = await relay().tick();
    expect(tick.published).toBeGreaterThanOrEqual(1);
    const [result] = await runner(h.redis).drain(CACHE_INVALIDATOR_NAME);
    expect(result?.outcomes).toContain('processed');
    let elapsedMs = 0;
    await waitFor(
      async () => {
        elapsedMs = performance.now() - t0;
        return !(await canBrowse());
      },
      { timeoutMs: 2000, intervalMs: 20 },
    );
    expect(await canBrowse()).toBe(false);
    expect(elapsedMs).toBeLessThanOrEqual(1000);

    const after = await h.redis.mget(
      keys.genTenant(tenantId),
      keys.genUser(tenantId, bob),
      keys.genProject(tenantId, projectId),
      keys.genBrowse(tenantId),
    );
    expect(after[0]).toBe(before[0]); // tenant gen değişmedi (diğer projelerin girdisi hit kalır)
    expect(after[1]).not.toBe(before[1]); // u (browse için)
    expect(after[2]).not.toBe(before[2]); // p
    expect(after[3]).not.toBe(before[3]); // b
    // eslint-disable-next-line no-console -- ölçüm raporu
    console.log(
      `[authz invalidation] komut → etkili: ${elapsedMs.toFixed(0)} ms (relay tick + drain + L1 TTL)`,
    );
  });

  it('#13 worker Redis outage: invalidator retries → DLQ, event not marked processed; API keeps serving until L2 TTL', async () => {
    // yeni: bob'u geri ver; API tarafı L2 TTL'i bu senaryo için 2 s (üst sınır belgeleniyor) — aynı
    // cache/port/repo'yu paylaşan ayrı örnek (ayar = kurulum seçeneği)
    const api = createTestAuthz({
      ...apiSetup,
      l1: { ...apiSetup.l1, ttlMs: 0 }, // L2 yolunu izole et
      options: { ...apiSetup.options, l2TtlSec: 2 },
    }).authz;
    await setDevActors([{ type: 'user', id: bob }]);
    await relay().tick();
    await runner(h.redis).drain(CACHE_INVALIDATOR_NAME); // sağlıklı yol: gen bump
    await fillL2(api); // L2'ye 2 s TTL ile yazıldı (tembel okuma bağlamı, post-commit)
    expect(await canBrowse(api)).toBe(true); // L2 hit

    // kesinti: consumer'ın Redis'i ölü
    const dead = new Redis('redis://127.0.0.1:1', {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      lazyConnect: true,
      commandTimeout: 200,
    });
    dead.on('error', () => undefined);
    await dead.connect().catch(() => undefined);
    const t0 = performance.now();
    await setDevActors([]);
    await relay().tick();
    const [outcome] = await runner(dead).drain(CACHE_INVALIDATOR_NAME);
    expect(outcome?.outcomes).toEqual(['dead-lettered']);
    const letters = await h.stream.deadLetters();
    expect(letters.some((l) => l.fields['consumer'] === CACHE_INVALIDATOR_NAME)).toBe(true);
    dead.disconnect();

    // staleness üst sınırı: gen bump olmadı → L2 girdisi TTL dolana kadar eski cevap; sonra DB'den yenilenir
    expect(await canBrowse(api)).toBe(true); // stale (belgelenmiş kabul)
    await sleep(2200);
    expect(await canBrowse(api)).toBe(false);
    const elapsed = performance.now() - t0;
    // eslint-disable-next-line no-console -- ölçüm raporu
    console.log(
      `[authz invalidation] worker Redis kesintisinde staleness ≈ L2 TTL: ${elapsed.toFixed(0)} ms (TTL 2 s)`,
    );
    // processed_events: DLQ'ya düşen event işlenmiş sayılmadı (replay mümkün)
    const [{ id }] = await h.truth<[{ id: string }]>`
      SELECT id FROM outbox_events WHERE tenant_id = ${tenantId} ORDER BY occurred_at DESC, id DESC LIMIT 1`;
    expect(await processedCount(h.truth, CACHE_INVALIDATOR_NAME, id)).toBe(0);
  });
});
