import { join } from 'node:path';

import { FixedClock, silentLogger, type Logger } from '@orbit/core';
import type { Actor } from '@orbit/contracts';

import { createMemoryCacheStore, type AuthzModule, type CommandCtx } from '../../src/index.js';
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

export interface Harness {
  world: World;
  authz: AuthzModule;
  /** Modülün kullandığı repository (in-memory, `store` üstünde) — `deps` yerine açık alan (BL-45). */
  repo: AuthzRepository;
  clock: FixedClock;
  log: CapturingLogger;
  cache: ReturnType<typeof createMemoryCacheStore>;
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
  seed?: boolean;
  log?: Logger;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const world = buildWorld();
  const clock = new FixedClock('2026-09-15T12:00:00.000Z');
  const log = capturingLogger();
  const cache = createMemoryCacheStore(clock);
  const store = options.seed === false ? createInMemoryAuthzStore() : seedWorldStore(world);
  const outbox = createInMemoryOutbox({ clock });
  const { identity, projects } = seedWorldPorts(world);
  const { authz, repo } = createTestAuthz({
    clock,
    log: options.log ?? log,
    cache,
    identity: createFakeIdentityPort(identity),
    projects: createFakeProjectsPort(projects),
    repo: createInMemoryAuthzRepository(store),
    outbox: outbox.port,
    l1: { ttlMs: options.l1TtlMs ?? 500, maxEntries: options.l1MaxEntries ?? 1000 },
    options: {
      keyPrefix: 'test:authz',
      hideAsNotFound: options.hideAsNotFound ?? true,
      cacheWarnIntervalMs: options.cacheWarnIntervalMs ?? 0,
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
