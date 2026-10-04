import { join } from 'node:path';

import { FixedClock, silentLogger, type Logger } from '@orbit/core';
import type { Actor } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';

// `authzReadCtx` / `AuthzReadCtx`: K-20 tembel bağlam (A3)
import { authzReadCtx, type AuthzReadCtx } from '../../src/application/context.js';
import type { IdentityReadPort } from '../../src/application/ports.js';
import {
  createMemoryCacheStore,
  type AuthzCacheStore,
  type AuthzModule,
  type CommandCtx,
} from '../../src/index.js';
import {
  buildWorld,
  createFakeIdentityPort,
  createFakeProjectsPort,
  createInMemoryAuthzRepository,
  createInMemoryAuthzStore,
  createInMemoryDb,
  createInMemoryOutbox,
  createTestAuthz,
  fakeTx,
  loadMatrix,
  seedWorldPorts,
  seedWorldStore,
  type AuthzRepository,
  type World,
} from '../../src/testing/index.js';

export const MATRIX_PATH = join(import.meta.dirname, '..', 'fixtures', 'permission-matrix.csv');

export const matrix = loadMatrix(MATRIX_PATH);

export interface CapturingLogger extends Logger {
  entries: Array<{ level: 'debug' | 'info' | 'warn' | 'error'; obj: object; msg?: string }>;
  warnings(): Array<{ obj: object; msg?: string }>;
}

export function capturingLogger(): CapturingLogger {
  const entries: CapturingLogger['entries'] = [];
  const push =
    (level: CapturingLogger['entries'][number]['level']) =>
    (obj: object, msg?: string): void => {
      entries.push({ level, obj, msg });
    };
  return {
    entries,
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    warnings: () => entries.filter((e) => e.level === 'warn'),
  };
}

/** Loader'ın L2 deposuna yaptığı bir çağrı (kaydedici sarmalayıcı; testin kendi `h.cache.*` çağrıları hariç). */
export interface CacheCall {
  op: 'mget' | 'set' | 'setMany' | 'setIfAbsent' | 'readWithGens';
  key: string;
  value?: string;
  ttlSec?: number;
  entries?: ReadonlyArray<{ key: string; value: string; ttlSec: number }>;
}

/**
 * Kaydedici `AuthzCacheStore` sarmalayıcısı: her çağrı `calls`'a ve ortak olay günlüğüne (`cache:<op>`) düşer;
 * `intercept` (verilirse) asıl depodan ÖNCE koşar (yarış senaryosu: okuma ile üretim arasında başka yazar).
 */
export function recordingCache(
  inner: AuthzCacheStore,
  events: string[],
  calls: CacheCall[],
  hooks: { intercept?: (call: CacheCall) => Promise<void> | void } = {},
): AuthzCacheStore {
  const record = async (call: CacheCall): Promise<void> => {
    calls.push(call);
    events.push(`cache:${call.op}`);
    await hooks.intercept?.(call);
  };
  return {
    async mget(keys) {
      await record({ op: 'mget', key: keys[0] ?? '' });
      return inner.mget(keys);
    },
    async set(key, value, ttlSec) {
      await record({ op: 'set', key, value, ttlSec });
      return inner.set(key, value, ttlSec);
    },
    async setMany(entries) {
      await record({ op: 'setMany', key: entries[0]?.key ?? '', entries });
      return inner.setMany(entries);
    },
    async setIfAbsent(key, value, ttlSec) {
      await record({ op: 'setIfAbsent', key, value, ttlSec });
      return inner.setIfAbsent(key, value, ttlSec);
    },
    async readWithGens(dataKey, genKeys) {
      await record({ op: 'readWithGens', key: dataKey });
      return inner.readWithGens(dataKey, genKeys);
    },
  };
}

/** `withTx` casusu: açılış/kapanış sayısı + olay günlüğü (`tx:open` / `tx:close`, kapanış promise çözülmeden önce). */
export interface TxSpy {
  opened: number;
  closed: number;
}

export function spyWithTx(
  tenantId: string,
  events: string[],
): { spy: TxSpy; withTx: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T> } {
  const spy: TxSpy = { opened: 0, closed: 0 };
  const withTx = async <T>(fn: (tx: TenantTx) => Promise<T>): Promise<T> => {
    spy.opened += 1;
    events.push('tx:open');
    try {
      return await fn(fakeTx(tenantId));
    } finally {
      spy.closed += 1;
      events.push('tx:close');
    }
  };
  return { spy, withTx };
}

export interface Harness {
  world: World;
  authz: AuthzModule;
  /** Modülün kullandığı repository (in-memory, `store` üstünde) — `deps` yerine açık alan (BL-45). */
  repo: AuthzRepository;
  clock: FixedClock;
  log: CapturingLogger;
  /** İç bellek deposu (test doğrudan yazar/okur; `failNext`/`onCall`). Loader bunu kaydedici üzerinden görür. */
  cache: ReturnType<typeof createMemoryCacheStore>;
  /** Loader'ın depo çağrıları (kaydedici). */
  cacheCalls: CacheCall[];
  /** Ortak olay günlüğü: `cache:<op>` + `tx:open`/`tx:close` (sıra kilidi). */
  events: string[];
  /** Kaydedici kancası: loader'ın depo çağrısından önce koşar. */
  hooks: { intercept?: (call: CacheCall) => Promise<void> | void };
  countCalls(op: CacheCall['op']): number;
  /** K-20 tembel bağlam: `authzReadCtx(tenantId, withTx)` + casus (her çağrı yeni casus). */
  readCtx(): { ctx: AuthzReadCtx; tx: TxSpy };
  store: ReturnType<typeof seedWorldStore>;
  outbox: ReturnType<typeof createInMemoryOutbox>;
  identityState: ReturnType<typeof seedWorldPorts>['identity'];
  projectsState: ReturnType<typeof seedWorldPorts>['projects'];
  db: ReturnType<typeof createInMemoryDb>;
  ctx(): { tx: ReturnType<typeof fakeTx>; tenantId: string };
  cmd(actor: Actor): CommandCtx;
  actor(name: keyof World['users']): Actor;
}

export interface HarnessOptions {
  l1TtlMs?: number;
  l1MaxEntries?: number;
  hideAsNotFound?: boolean;
  /** WARN seyreltme aralığı; varsayılan 0 (her hata loglanır). */
  cacheWarnIntervalMs?: number;
  /** Verilmezse modül varsayılanı (K-19: gen 86 400 s, L2 300 s). */
  l2TtlSec?: number;
  genTtlSec?: number;
  /** K-49 L2 değer tavanı (A3 sözleşmesi; verilmezse modül varsayılanı 512 KiB). */
  l2MaxValueBytes?: number;
  seed?: boolean;
  log?: Logger;
  /** Repository dekoratörü (çağrı kaydı / sıra kilidi; A3 BL-189); verilmezse in-memory repo olduğu gibi. */
  wrapRepo?: (repo: AuthzRepository) => AuthzRepository;
  /** identity port dekoratörü (A7b kilit sırası kaydı); verilmezse fake port olduğu gibi. */
  wrapIdentity?: (port: IdentityReadPort) => IdentityReadPort;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const world = buildWorld();
  const clock = new FixedClock('2026-09-15T12:00:00.000Z');
  const log = capturingLogger();
  const cache = createMemoryCacheStore(clock);
  const events: string[] = [];
  const cacheCalls: CacheCall[] = [];
  const hooks: Harness['hooks'] = {};
  // grant / aktör damgası identity sahtesinin üyelik saatiyle aynı (üretimde tek DB saati — A7b)
  const blank = createInMemoryAuthzStore({ now: () => clock.now() });
  const store = options.seed === false ? blank : seedWorldStore(world, blank);
  const outbox = createInMemoryOutbox({ clock });
  const { identity, projects } = seedWorldPorts(world);
  const { authz, repo } = createTestAuthz({
    clock,
    log: options.log ?? log,
    cache: recordingCache(cache, events, cacheCalls, hooks),
    identity: (options.wrapIdentity ?? ((port: IdentityReadPort) => port))(
      createFakeIdentityPort(identity),
    ),
    projects: createFakeProjectsPort(projects),
    repo: (options.wrapRepo ?? ((repo: AuthzRepository) => repo))(
      createInMemoryAuthzRepository(store),
    ),
    outbox: outbox.port,
    l1: { ttlMs: options.l1TtlMs ?? 500, maxEntries: options.l1MaxEntries ?? 1000 },
    options: {
      keyPrefix: 'test:authz',
      hideAsNotFound: options.hideAsNotFound ?? true,
      cacheWarnIntervalMs: options.cacheWarnIntervalMs ?? 0,
      ...(options.l2TtlSec !== undefined ? { l2TtlSec: options.l2TtlSec } : {}),
      ...(options.genTtlSec !== undefined ? { genTtlSec: options.genTtlSec } : {}),
      ...(options.l2MaxValueBytes !== undefined
        ? { l2MaxValueBytes: options.l2MaxValueBytes }
        : {}),
    },
  });
  const db = createInMemoryDb();
  return {
    world,
    authz,
    repo,
    clock,
    log,
    cache,
    cacheCalls,
    events,
    hooks,
    countCalls: (op) => cacheCalls.filter((call) => call.op === op).length,
    readCtx: () => {
      const { spy, withTx } = spyWithTx(world.tenantId, events);
      return { ctx: authzReadCtx(world.tenantId, withTx), tx: spy };
    },
    store,
    outbox,
    identityState: identity,
    projectsState: projects,
    db,
    ctx: () => ({ tx: fakeTx(world.tenantId), tenantId: world.tenantId }),
    cmd: (actor) => ({
      tx: fakeTx(world.tenantId),
      tenantId: world.tenantId,
      actor,
      requestId: 'req-1',
    }),
    actor: (name) => ({ userId: world.users[name], kind: 'user' }),
  };
}

export { silentLogger };
