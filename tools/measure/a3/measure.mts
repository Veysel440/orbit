/**
 * A3 turu authz önbellek / transaction ölçümü (BL-93, BL-106, BL-124, BL-144, BL-187).
 *
 * HTTP yüzeyine `fastify.inject` ile bağlanır; apps/api composition root yardımcılarını (`loadConfig`,
 * `createDb`, `wireIdentity`, `createApiRedis`, `wireAuthz`, `buildApp`) dinamik `import()` ile yükler —
 * iç yüzeye bağlıdır, imza değişirse kırılır (README "İç yüzey bağımlılıkları").
 * EŞİK ASSERT ETMEZ — yalnızca sayı raporlar.
 *
 * Koşu:  bash tools/measure/a3/run.sh <etiket>   (ya da apps/api içinden `tsx <yol>/measure.mts`)
 * Env:   README'deki tablo (A3_LABEL, A3_RTTS, A3_CONC, A3_M2_N, A3_USERS, A3_PROJECTS, A3_REDIS_DB,
 *        A3_SKIP_M1, A3_SKIP_M2, A3_OUT, A3_REPO, A3_AUTH_SECRET).
 * İzolasyon: kendi DB'si `orbit_test_a3measure` (drop/create, sonda drop); Redis mantıksal DB 11 (başlangıçta
 * boş olmalı; sonda yalnızca orada `orbit:authz:*` silinir).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(process.env.A3_REPO ?? join(HERE, '..', '..', '..'));
const API = join(REPO, 'apps', 'api');
const OUT = resolve(process.env.A3_OUT ?? join(HERE, 'results'));
const LABEL = process.env.A3_LABEL ?? 'once';
const DB_NAME = 'orbit_test_a3measure';
const REDIS_DB = Number(process.env.A3_REDIS_DB ?? 11);
const POOL_MAX = 10; // apps/api/src/server.ts createDb({ max: 10 })
const RTTS = (process.env.A3_RTTS ?? '0,30,45,60').split(',').map(Number);
const CONCS = (process.env.A3_CONC ?? '1,10,40').split(',').map(Number);
const N_BY_C: Record<number, number> = { 1: 150, 10: 400, 40: 800 };
const M2_N = Number(process.env.A3_M2_N ?? 1000);
const USERS = Number(process.env.A3_USERS ?? 40);
const PROJECTS = Number(process.env.A3_PROJECTS ?? 20);
const PREFIX = 'orbit:authz:';

// ---------------------------------------------------------------- dinamik yüklenen iç yüzeyin küçük tipleri
// Yalnızca betiğin kullandığı alanlar; gerçek tipler apps/api ve paketlerde (bu dosya tip denetimine girmez).
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
interface InjectOptions {
  method: HttpMethod;
  url: string;
  cookies?: Record<string, string>;
  headers?: Record<string, string>;
  payload?: object;
}
interface InjectResponse {
  statusCode: number;
  body: string;
  headers: Record<string, string | string[] | number | undefined>;
  json(): unknown;
}
interface App {
  inject(options: InjectOptions): Promise<InjectResponse>;
  ready(): Promise<unknown>;
  close(): Promise<unknown>;
}
interface ApiConfig {
  DATABASE_URL: string;
  DB_STATEMENT_TIMEOUT_MS: number;
  DB_IDLE_IN_TX_TIMEOUT_MS: number;
  REDIS_COMMAND_TIMEOUT_MS: number;
}
type TenantFn = (
  ref: unknown,
  fn: (tx: unknown) => Promise<unknown>,
  cfg?: unknown,
) => Promise<unknown>;
interface DbConnection {
  tenant: TenantFn;
  close(): Promise<unknown>;
}
interface CountingLogger {
  debug(o: object, msg?: string): void;
  info(o: object, msg?: string): void;
  warn(o: object, msg?: string): void;
  error(o: object, msg?: string): void;
}
interface IdentityModule {
  tenants: {
    create(
      db: DbConnection,
      input: { slug: string; name: string; admin: { email: string; name: string } },
    ): Promise<{ tenant: { id: string } }>;
  };
}
interface EffectiveLoader {
  stats?: Record<string, number>;
  clearL1?: () => void;
}
interface AuthzModule {
  loader?: EffectiveLoader;
}
interface RedisPipeline {
  pttl(key: string): RedisPipeline;
  memory(...args: string[]): RedisPipeline;
  exec(): Promise<Array<[Error | null, unknown]> | null>;
}
interface RedisClient {
  connect(): Promise<unknown>;
  disconnect(): void;
  on(event: 'error', fn: (err: unknown) => void): unknown;
  ping(): Promise<string>;
  dbsize(): Promise<number>;
  info(section: string): Promise<string>;
  scan(cursor: string, ...args: Array<string | number>): Promise<[string, string[]]>;
  del(...keys: string[]): Promise<number>;
  pipeline(): RedisPipeline;
}
type RedisCtor = new (options: {
  host: string;
  port: number;
  db: number;
  lazyConnect?: boolean;
}) => RedisClient;
interface Sql {
  <T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]>;
  unsafe(query: string): Promise<unknown>;
  end(options?: { timeout?: number }): Promise<void>;
}
type PostgresFactory = (
  url: string,
  options: { max: number; onnotice: () => void; connection?: Record<string, string> },
) => Sql;
interface TestDbUrls {
  app: string;
  maintenance: string;
}
interface RateLimitPolicy {
  read: { perMinute: number; burst: number };
  tenant: { perMinute: number };
}

// ---------------------------------------------------------------- proxy worker mesajları (proxy-worker.mjs)
interface PgProxyTx {
  durMs: number;
  stmts: number;
  idleMs: number;
  tags: string[];
  end: 'commit' | 'rollback';
}
interface ProxyStats {
  redis: {
    commands: Record<string, number>;
    totalCommands: number;
    bursts: number;
    connections: number;
  };
  pg: {
    statements: number;
    outsideTx: number;
    begins: number;
    commits: number;
    rollbacks: number;
    txs: PgProxyTx[];
    texts: Record<string, number>;
  };
}
type WorkerCommand =
  { type: 'delay'; oneWayMs: number } | { type: 'reset' } | { type: 'stats' } | { type: 'close' };
type WorkerReply = { type: 'ok'; id: number } | ({ type: 'stats'; id: number } & ProxyStats);
type WorkerReady = { type: 'ready'; redisProxyPort: number; pgProxyPort: number };

// ---------------------------------------------------------------- yükleyiciler ve istatistik yardımcıları
const req = createRequire(join(API, 'package.json'));
const imp = async <T,>(spec: string): Promise<T> =>
  (await import(pathToFileURL(req.resolve(spec)).href)) as T;
const src = async <T,>(rel: string): Promise<T> =>
  (await import(pathToFileURL(join(API, 'src', rel)).href)) as T;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]!;
};
const r1 = (x: number) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : x);
const r2 = (x: number) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : x);
const dist = (xs: number[]) => ({
  n: xs.length,
  p50: r1(pct(xs, 50)),
  p95: r1(pct(xs, 95)),
  p99: r1(pct(xs, 99)),
  max: r1(pct(xs, 100)),
});
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const bump = (m: Record<string, number>, k: string | number) => {
  m[k] = (m[k] ?? 0) + 1;
};

// ---------------------------------------------------------------- bootstrap
const { createTestDatabase, resolveTestRedisUrl } = await imp<{
  createTestDatabase(name: string, options: { migrate: boolean }): Promise<TestDbUrls>;
  resolveTestRedisUrl(): string;
}>('@orbit/db/testing');
const { createDb } = await imp<{
  createDb(options: {
    url: string;
    max: number;
    applicationName: string;
    statementTimeoutMs: number;
    idleInTransactionTimeoutMs: number;
  }): DbConnection;
}>('@orbit/db');
const core = await imp<{ silentLogger: unknown; uuidv7(): string }>('@orbit/core');
const { default: postgres } = await imp<{ default: PostgresFactory }>('postgres');
const ioredis = await imp<{ Redis?: RedisCtor; default?: RedisCtor }>('ioredis');
const RedisImpl = ioredis.Redis ?? ioredis.default;
if (!RedisImpl) throw new Error('ioredis: Redis sınıfı bulunamadı');
const Redis: RedisCtor = RedisImpl;
const { loadConfig } = await src<{ loadConfig(env: NodeJS.ProcessEnv): ApiConfig }>('config.ts');
const { wireIdentity } = await src<{
  wireIdentity(options: { config: ApiConfig; log: unknown }): {
    identity: IdentityModule;
    cookies: unknown;
    identityHttp: unknown;
  };
}>('identity.ts');
const { createApiRedis, wireAuthz } = await src<{
  createApiRedis(config: ApiConfig): RedisClient;
  wireAuthz(options: {
    config: ApiConfig;
    log: CountingLogger;
    identity: IdentityModule;
    redis: RedisClient;
  }): AuthzModule;
}>('authz.ts');
const { buildApp } = await src<{
  buildApp(options: { logger: false; deps: Record<string, unknown> }): Promise<App>;
}>('app.ts');
const { DEFAULT_RATE_LIMIT_POLICY } = await src<{ DEFAULT_RATE_LIMIT_POLICY: RateLimitPolicy }>(
  'rate-limit/policy.ts',
);

const redisDirectUrl = new URL(resolveTestRedisUrl());
const urls = await createTestDatabase(DB_NAME, { migrate: true });
const pgUp = new URL(urls.app);

const worker = new Worker(join(HERE, 'proxy-worker.mjs'), {
  workerData: {
    redisPort: Number(redisDirectUrl.port || 6379),
    pgPort: Number(pgUp.port || 5432),
  },
});
let msgId = 0;
const pending = new Map<number, (m: WorkerReply) => void>();
const ready = new Promise<WorkerReady>((resolveReady) => {
  worker.on('message', (m: WorkerReady | WorkerReply) => {
    if (m.type === 'ready') return resolveReady(m);
    const cb = pending.get(m.id);
    if (cb) {
      pending.delete(m.id);
      cb(m);
    }
  });
});
const ctl = (m: WorkerCommand): Promise<WorkerReply> =>
  new Promise((resolveReply) => {
    const id = ++msgId;
    pending.set(id, resolveReply);
    worker.postMessage({ ...m, id });
  });
const proxyStats = async (): Promise<ProxyStats> => {
  const m = await ctl({ type: 'stats' });
  if (m.type !== 'stats') throw new Error(`proxy worker: beklenmeyen yanıt ${m.type}`);
  return m;
};
const { redisProxyPort, pgProxyPort } = await ready;

const appUrl = new URL(urls.app);
appUrl.hostname = '127.0.0.1';
appUrl.port = String(pgProxyPort);
// Koşu başına üretilir (sabit sır repoya girmez); dev-login oturumları yalnızca bu süreçte geçerli.
const authSecret = process.env.A3_AUTH_SECRET ?? randomBytes(32).toString('hex');
const config = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: appUrl.toString(),
  REDIS_URL: `redis://127.0.0.1:${redisProxyPort}/${REDIS_DB}`,
  AUTH_SECRET: authSecret,
  AUTH_DEV_LOGIN: 'true',
});

// admin Redis istemcisi: proxy'siz, yalnızca bizim mantıksal DB
const admin = new Redis({
  host: redisDirectUrl.hostname,
  port: Number(redisDirectUrl.port || 6379),
  db: REDIS_DB,
});
const preSize = await admin.dbsize();
if (preSize > 0) {
  throw new Error(
    `Redis db ${REDIS_DB} boş değil (${preSize} anahtar) - başka bir DB seçin (A3_REDIS_DB)`,
  );
}
const scanKeys = async (match: string): Promise<string[]> => {
  const out: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await admin.scan(cursor, 'MATCH', match, 'COUNT', 1000);
    cursor = next;
    out.push(...batch);
  } while (cursor !== '0');
  return out;
};
const cleanKeys = async () => {
  const keys = await scanKeys(`${PREFIX}*`);
  for (let i = 0; i < keys.length; i += 500) await admin.del(...keys.slice(i, i + 500));
  return keys.length;
};

// db.tenant sarmalayıcısı: çağrı -> callback girişi (havuz kuyruğu + BEGIN + set_config) -> gövde -> commit
type TxRec = { call: number; start: number; bodyEnd: number; done: number; idx: number };
const als = new AsyncLocalStorage<{ n: number }>();
const txLog: TxRec[] = [];
const rawDb = createDb({
  url: config.DATABASE_URL,
  max: POOL_MAX,
  applicationName: 'a3-measure',
  statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  idleInTransactionTimeoutMs: config.DB_IDLE_IN_TX_TIMEOUT_MS,
});
const tenantWrapped =
  (target: DbConnection): TenantFn =>
  (ref, fn, cfg) => {
    const store = als.getStore();
    // kimlik tx'i db.tenant(tenantIdString), route tx'i db.tenant(requestCtx)
    const rec: TxRec = {
      call: performance.now(),
      start: NaN,
      bodyEnd: NaN,
      done: NaN,
      idx: typeof ref === 'string' ? 0 : 1,
    };
    if (store) store.n += 1;
    txLog.push(rec);
    return target
      .tenant(
        ref,
        async (tx) => {
          rec.start = performance.now();
          try {
            return await fn(tx);
          } finally {
            rec.bodyEnd = performance.now();
          }
        },
        cfg,
      )
      .finally(() => {
        rec.done = performance.now();
      });
  };
const db = new Proxy(rawDb, {
  get(target, prop, receiver) {
    if (prop !== 'tenant') return Reflect.get(target, prop, receiver);
    return tenantWrapped(target);
  },
});

// authz WARN sayacı (atamasız proje uyarısı BL-106 + önbellek fail-safe uyarısı)
const warns = new Map<string, number>();
// A3 sonrası: seyreltilmiş WARN'lar `suppressed` alanında bastırılan olay sayısını taşır (yalnızca ek sayaç)
const warnsSuppressed = new Map<string, number>();
const countingLog: CountingLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: (o, msg) => {
    warns.set(msg ?? '?', (warns.get(msg ?? '?') ?? 0) + 1);
    const sup = (o as { suppressed?: unknown } | null)?.suppressed;
    if (typeof sup === 'number') {
      warnsSuppressed.set(msg ?? '?', (warnsSuppressed.get(msg ?? '?') ?? 0) + sup);
    }
  },
  error: (_o, msg) => {
    warns.set(`ERROR ${msg ?? '?'}`, (warns.get(`ERROR ${msg ?? '?'}`) ?? 0) + 1);
  },
};
const { identity, cookies, identityHttp } = wireIdentity({ config, log: core.silentLogger });
const redis = createApiRedis(config);
redis.on('error', () => undefined);
await redis.connect();
const authz = wireAuthz({ config, log: countingLog, identity, redis });
const app = await buildApp({
  logger: false,
  deps: { db, identity, authz, cookies, identityHttp },
});
await app.ready();
const loaderStats = (): Record<string, number> | null =>
  authz.loader?.stats ? { ...authz.loader.stats } : null;
const loaderDelta = (
  ls0: Record<string, number> | null,
  ls1: Record<string, number> | null,
): Record<string, number> | null =>
  ls0 && ls1 ? Object.fromEntries(Object.keys(ls1).map((k) => [k, ls1[k]! - ls0[k]!])) : null;

// pg_stat_activity örnekleyici (doğrudan bağlantı, proxy'siz)
const sampler = postgres(urls.app, {
  max: 1,
  onnotice: () => undefined,
  connection: { application_name: 'a3-sampler' },
});

// ---------------------------------------------------------------- HTTP yardımcıları
type Session = { cookie: string; csrf: string };
const json = <T,>(r: InjectResponse): T => r.json() as T;
const login = async (slug: string, email: string): Promise<Session> => {
  const r = await app.inject({
    method: 'POST',
    url: '/auth/dev/login',
    payload: { tenant: slug, email },
  });
  if (r.statusCode !== 200) throw new Error(`login ${email}: ${r.statusCode} ${r.body}`);
  return {
    cookie: String(r.headers['set-cookie']).split(';')[0]!.slice('orbit_sid='.length),
    csrf: json<{ csrfToken: string }>(r).csrfToken,
  };
};
const call = async (s: Session, method: HttpMethod, url: string, payload?: object) => {
  const r = await app.inject({
    method,
    url,
    cookies: { orbit_sid: s.cookie },
    headers: { 'x-csrf-token': s.csrf },
    ...(payload !== undefined ? { payload } : {}),
  });
  if (r.statusCode >= 300) throw new Error(`${method} ${url}: ${r.statusCode} ${r.body}`);
  return r;
};

// ---------------------------------------------------------------- tenant kurulumu
const slug = `a3m${core.uuidv7().slice(-8)}`;
const created = await identity.tenants.create(rawDb, {
  slug,
  name: 'A3 Measure',
  admin: { email: `admin-${slug}@example.test`, name: 'Admin' },
});
const tenantId: string = created.tenant.id;
const adminS = await login(slug, `admin-${slug}@example.test`);
const members: Array<{ id: string; s: Session }> = [];
for (let i = 0; i < USERS + 1; i += 1) {
  const email = `u${i}-${slug}@example.test`;
  const inv = await call(adminS, 'POST', '/members/invite', { email, name: `U${i}` });
  members.push({ id: json<{ user: { id: string } }>(inv).user.id, s: await login(slug, email) });
}
const attacker = members.pop()!; // M2: tek aktif üye (admin değil)
const schemes = json<Array<{ id: string; isDefault: boolean }>>(
  await call(adminS, 'GET', '/permission-schemes'),
);
const defaultScheme = schemes.find((s) => s.isDefault)!;
const scheme = json<{ id: string }>(
  await call(adminS, 'POST', '/permission-schemes', {
    name: 'A3',
    copyFromSchemeId: defaultScheme.id,
  }),
);
const devRole = json<Array<{ id: string; builtinKey: string | null }>>(
  await call(adminS, 'GET', '/project-roles'),
).find((r) => r.builtinKey === 'developer')!;
const projects: string[] = [];
for (let i = 0; i < PROJECTS; i += 1) {
  const p = core.uuidv7();
  await call(adminS, 'PUT', `/projects/${p}/permission-scheme`, { schemeId: scheme.id });
  await call(adminS, 'PUT', `/projects/${p}/roles/${devRole.id}/actors`, {
    actors: members.map((m) => ({ type: 'user', id: m.id })),
  });
  projects.push(p);
}
const readToken = json<{ token: string }>(
  await call(attacker.s, 'POST', '/me/api-tokens', { name: 'a3-read', scopes: ['read'] }),
).token;
console.error(
  `kurulum: tenant=${tenantId} üyeler=${members.length} projeler=${projects.length} (atanmış scheme + developer rolü)`,
);

// ---------------------------------------------------------------- ölçüm çekirdeği
const setRtt = async (rttMs: number) => {
  await ctl({ type: 'delay', oneWayMs: rttMs / 2 });
};
const measuredRtt = async (): Promise<{ p50: number; max: number }> => {
  const probe = new Redis({
    host: '127.0.0.1',
    port: redisProxyPort,
    db: REDIS_DB,
    lazyConnect: true,
  });
  await probe.connect();
  await probe.ping();
  const xs: number[] = [];
  for (let i = 0; i < 20; i += 1) {
    const t = performance.now();
    await probe.ping();
    xs.push(performance.now() - t);
  }
  probe.disconnect();
  return { p50: r1(pct(xs, 50)), max: r1(pct(xs, 100)) };
};

type Req = { url: string; cookie?: string; bearer?: string };
const injectRaw = (q: Req) =>
  app.inject({
    method: 'GET',
    url: q.url,
    ...(q.cookie ? { cookies: { orbit_sid: q.cookie } } : {}),
    ...(q.bearer ? { headers: { authorization: `Bearer ${q.bearer}` } } : {}),
  });
const inject = (q: Req) => als.run({ n: 0 }, () => injectRaw(q));

async function runLoad(reqs: Req[], concurrency: number) {
  const lat: number[] = [];
  const codes: Record<string, number> = {};
  let next = 0;
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (;;) {
        const k = next++;
        if (k >= reqs.length) return;
        const s = performance.now();
        const r = await inject(reqs[k]!);
        lat.push(performance.now() - s);
        bump(codes, r.statusCode);
      }
    }),
  );
  return { lat, codes, wallMs: performance.now() - t0 };
}

type ActivitySample = { idleTx: number; active: number; total: number };
async function withSampler<T>(fn: () => Promise<T>) {
  let stop = false;
  const samples: ActivitySample[] = [];
  const loop = (async () => {
    while (!stop) {
      const rows = await sampler<{
        state: string | null;
        n: number;
      }>`SELECT state, count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'a3-measure' GROUP BY state`;
      const by: Record<string, number> = Object.fromEntries(
        rows.map((r) => [String(r.state), r.n]),
      );
      samples.push({
        idleTx: by['idle in transaction'] ?? 0,
        active: by['active'] ?? 0,
        total: Object.values(by).reduce((a, b) => a + b, 0),
      });
      await sleep(5);
    }
  })();
  try {
    return { result: await fn(), samples };
  } finally {
    stop = true;
    await loop;
  }
}

// kimlik (oturum/token) tx'i: yalnızca `auth` etiketli; geri kalan her tx route (authz) tx'i sayılır
const isAuthTx = (t: PgProxyTx) => t.tags.includes('auth') && !t.tags.includes('authz');

function summarize(stats: ProxyStats, txs: TxRec[], n: number) {
  const pg = stats.pg;
  const authzTx = pg.txs.filter((t) => !isAuthTx(t));
  const authTx = pg.txs.filter(isAuthTx);
  const redisCmds: Record<string, number> = {};
  for (const [k, v] of Object.entries(stats.redis.commands)) redisCmds[k] = r2(v / n);
  const done = txs.filter((t) => Number.isFinite(t.done));
  return {
    perRequest: {
      sqlStatements: r2(pg.statements / n),
      sqlOutsideTx: r2(pg.outsideTx / n),
      txBegins: r2(pg.begins / n),
      redisCommands: r2(stats.redis.totalCommands / n),
      redisBursts: r2(stats.redis.bursts / n),
      redisByCommand: redisCmds,
    },
    authzTx: {
      count: authzTx.length,
      stmts: dist(authzTx.map((t) => t.stmts)),
      durMs: dist(authzTx.map((t) => t.durMs)),
      idleInTxMs: dist(authzTx.map((t) => t.idleMs)),
      idleShare: r2(mean(authzTx.map((t) => t.idleMs)) / mean(authzTx.map((t) => t.durMs))),
    },
    authTx: {
      count: authTx.length,
      stmts: dist(authTx.map((t) => t.stmts)),
      durMs: dist(authTx.map((t) => t.durMs)),
    },
    rollbacks: pg.rollbacks,
    dbTenantCalls: txs.length,
    txOpenWaitMs: dist(done.map((t) => t.start - t.call)),
    connHoldMs: dist(done.map((t) => t.done - t.call)),
    // idx 0 = kimlik (oturum/token) tx'i (ref string), idx 1 = route (authz) tx'i (ref RequestContext)
    authTxHoldMs: dist(done.filter((t) => t.idx === 0).map((t) => t.done - t.call)),
    routeTxHoldMs: dist(done.filter((t) => t.idx === 1).map((t) => t.done - t.call)),
    routeTxOpenWaitMs: dist(done.filter((t) => t.idx === 1).map((t) => t.start - t.call)),
    routeTxBodyMs: dist(done.filter((t) => t.idx === 1).map((t) => t.bodyEnd - t.start)),
  };
}

// ---------------------------------------------------------------- M1: soğuk yük
async function cell(
  rtt: number,
  rttMeasured: { p50: number; max: number },
  c: number,
  kind: 'assigned' | 'random',
) {
  await cleanKeys();
  await sleep(600); // L1 TTL 500 ms
  const n = N_BY_C[c] ?? 300;
  const reqs: Req[] = [];
  for (let k = 0; k < n; k += 1) {
    const m = members[k % members.length]!;
    const project =
      kind === 'assigned'
        ? projects[Math.floor(k / members.length) % projects.length]!
        : randomUUID();
    reqs.push({ url: `/projects/${project}/permissions/me`, cookie: m.s.cookie });
  }
  await ctl({ type: 'reset' });
  txLog.length = 0;
  warns.clear();
  warnsSuppressed.clear();
  const ls0 = loaderStats();
  const { result, samples } = await withSampler(() => runLoad(reqs, c));
  await sleep(50);
  const stats = await proxyStats();
  const ls1 = loaderStats();
  const out = {
    rttTargetMs: rtt,
    rttMeasured,
    concurrency: c,
    kind,
    n,
    codes: result.codes,
    latencyMs: dist(result.lat),
    throughputRps: r1((n / result.wallMs) * 1000),
    ...summarize(stats, [...txLog], n),
    pgStatActivity: {
      samples: samples.length,
      idleInTxMax: Math.max(0, ...samples.map((s) => s.idleTx)),
      idleInTxMean: r2(mean(samples.map((s) => s.idleTx))),
      activeMax: Math.max(0, ...samples.map((s) => s.active)),
      poolSaturatedShare: r2(
        samples.filter((s) => s.idleTx + s.active >= POOL_MAX).length / Math.max(1, samples.length),
      ),
    },
    warns: Object.fromEntries(warns),
    warnsSuppressed: Object.fromEntries(warnsSuppressed),
    loader: loaderDelta(ls0, ls1),
    redisKeysAfter: (await scanKeys(`${PREFIX}*`)).length,
  };
  console.error(
    `M1 rtt=${rtt} c=${c} ${kind}: p50=${out.latencyMs.p50} p99=${out.latencyMs.p99} rps=${out.throughputRps} ` +
      `txDur p50=${out.authzTx.durMs.p50} p99=${out.authzTx.durMs.p99} idle p50=${out.authzTx.idleInTxMs.p50} ` +
      `wait p99=${out.txOpenWaitMs.p99} sql/req=${out.perRequest.sqlStatements} redis/req=${out.perRequest.redisCommands} codes=${JSON.stringify(out.codes)}`,
  );
  return out;
}

// ---------------------------------------------------------------- M1-L1/L2: sıcak istek (BL-144)
type WarmSample = {
  code: number;
  lat: number;
  stmts: number;
  begins: number;
  redis: number;
  bursts: number;
  routeTx: PgProxyTx[];
};
async function warm(rtt: number) {
  await cleanKeys();
  await sleep(600);
  const pairs: Req[] = members.map((m, i) => ({
    url: `/projects/${projects[i % projects.length]}/permissions/me`,
    cookie: m.s.cookie,
  }));
  const one = async (q: Req): Promise<WarmSample> => {
    await ctl({ type: 'reset' });
    txLog.length = 0;
    const t = performance.now();
    const r = await inject(q);
    const lat = performance.now() - t;
    const s = await proxyStats();
    return {
      code: r.statusCode,
      lat,
      stmts: s.pg.statements,
      begins: s.pg.begins,
      redis: s.redis.totalCommands,
      bursts: s.redis.bursts,
      routeTx: s.pg.txs.filter((x) => !isAuthTx(x)),
    };
  };
  const cold: WarmSample[] = [];
  const l1: WarmSample[] = [];
  for (const q of pairs) {
    cold.push(await one(q));
    l1.push(await one(q));
  }
  await sleep(600);
  const l2: WarmSample[] = [];
  for (const q of pairs) l2.push(await one(q));
  const sum = (xs: WarmSample[]) => ({
    n: xs.length,
    codes: [...new Set(xs.map((x) => x.code))],
    latencyMs: dist(xs.map((x) => x.lat)),
    sqlStatementsPerReq: r2(mean(xs.map((x) => x.stmts))),
    txPerReq: r2(mean(xs.map((x) => x.begins))),
    redisCmdsPerReq: r2(mean(xs.map((x) => x.redis))),
    redisBurstsPerReq: r2(mean(xs.map((x) => x.bursts))),
    routeTxStmts: dist(xs.flatMap((x) => x.routeTx.map((t) => t.stmts))),
    routeTxDurMs: dist(xs.flatMap((x) => x.routeTx.map((t) => t.durMs))),
  });
  const out = { rttTargetMs: rtt, cold: sum(cold), l1Hit: sum(l1), l2Hit: sum(l2) };
  console.error(
    `M1-warm rtt=${rtt}: L1 sql/req=${out.l1Hit.sqlStatementsPerReq} tx/req=${out.l1Hit.txPerReq} p50=${out.l1Hit.latencyMs.p50} | L2 sql/req=${out.l2Hit.sqlStatementsPerReq} txDur p50=${out.l2Hit.routeTxDurMs.p50}`,
  );
  return out;
}

// ---------------------------------------------------------------- M2: rastgele projectId saldırısı
const usedMemory = async (): Promise<number> => {
  const line = String(await admin.info('memory'))
    .split('\n')
    .find((l) => l.startsWith('used_memory:'));
  return Number(line!.split(':')[1]);
};
const TYPES = ['gen:p:', 'gen:u:', 'gen:t:', 'gen:b:', 'eff:', 'browse:'];
const typeOf = (k: string) => {
  const rest = k.slice(PREFIX.length);
  const t = TYPES.find((x) => rest.startsWith(x));
  return t ? t.slice(0, -1) : 'other';
};
/** Anahtar başına [PTTL, MEMORY USAGE] çifti (pipeline sonucu sırayla 2*i, 2*i+1). */
const ttlAndBytes = async (keys: string[]) => {
  const pipe = admin.pipeline();
  for (const k of keys) {
    pipe.pttl(k);
    pipe.memory('USAGE', k, 'SAMPLES', '0');
  }
  const raw = (await pipe.exec()) ?? [];
  return keys.map((_k, i) => ({
    ttlMs: Number(raw[2 * i]![1]),
    bytes: Number(raw[2 * i + 1]![1]),
  }));
};
async function m2() {
  await setRtt(0);
  await cleanKeys();
  await sleep(600);
  const mem0 = await usedMemory();
  const size0 = await admin.dbsize();
  await ctl({ type: 'reset' });
  txLog.length = 0;
  warns.clear();
  warnsSuppressed.clear();
  const reqs: Req[] = Array.from({ length: M2_N }, () => ({
    url: `/projects/${randomUUID()}/permissions/me`,
    bearer: readToken,
  }));
  const res = await runLoad(reqs, 10);
  await sleep(50);
  const stats = await proxyStats();
  const keys = await scanKeys(`${PREFIX}*`);
  const tb = await ttlAndBytes(keys);
  const byType: Record<string, { count: number; ttlSec: number[]; bytes: number[] }> = {};
  keys.forEach((k, i) => {
    const t = typeOf(k);
    const e = (byType[t] ??= { count: 0, ttlSec: [], bytes: [] });
    e.count += 1;
    e.ttlSec.push(tb[i]!.ttlMs / 1000);
    e.bytes.push(tb[i]!.bytes);
  });
  const mem1 = await usedMemory();
  return { res, stats, keys, byType, mem0, mem1, size0 };
}

function m2Report(d: Awaited<ReturnType<typeof m2>>) {
  const readPerMin = DEFAULT_RATE_LIMIT_POLICY.read.perMinute;
  const tenantPerMin = DEFAULT_RATE_LIMIT_POLICY.tenant.perMinute;
  const MAX_WINDOW_MIN = 30 * 1440;
  const types = Object.fromEntries(
    Object.entries(d.byType).map(([t, e]) => {
      const ttlMax = pct(e.ttlSec, 100);
      const perReq = e.count / M2_N;
      const avgBytes = mean(e.bytes);
      const windowMin = Math.min(ttlMax / 60, MAX_WINDOW_MIN);
      // kararlı durum birikimi = üretim hızı x TTL penceresi (hesap başına `read`, tenant başına `tenant` sınırı)
      const steadyAccount = perReq * readPerMin * windowMin;
      const steadyTenant = perReq * tenantPerMin * windowMin;
      return [
        t,
        {
          count: e.count,
          perRequest: r2(perReq),
          ttlSec: {
            min: r1(pct(e.ttlSec, 0.0001)),
            median: r1(pct(e.ttlSec, 50)),
            max: r1(ttlMax),
          },
          memoryUsageBytes: {
            avg: r1(avgBytes),
            min: pct(e.bytes, 0.0001),
            max: pct(e.bytes, 100),
            total: e.bytes.reduce((a, b) => a + b, 0),
          },
          projection:
            e.count < M2_N / 2
              ? 'sabit: hesap/tenant basina 1 anahtar (istek sayisiyla olceklenmez)'
              : {
                  newKeysPerDayPerAccount: Math.round(perReq * readPerMin * 1440),
                  steadyStateKeysPerAccount: Math.round(steadyAccount),
                  steadyStateMiBPerAccount: r1((steadyAccount * avgBytes) / 1048576),
                  steadyStateKeysPerTenantCap: Math.round(steadyTenant),
                  steadyStateMiBPerTenantCap: r1((steadyTenant * avgBytes) / 1048576),
                },
        },
      ];
    }),
  );
  const s = summarize(d.stats, [...txLog], M2_N);
  return {
    n: M2_N,
    concurrency: 10,
    auth: 'Bearer read-scope api token (uye, admin degil)',
    rateLimit:
      'plugin baglanmadi (http.test.ts gibi deps.rateLimit yok); projeksiyon ADR-0006 read/tenant siniriyla',
    codes: d.res.codes,
    latencyMs: dist(d.res.lat),
    keysBefore: d.size0,
    keysAfter: d.keys.length,
    usedMemoryDeltaBytes: d.mem1 - d.mem0,
    types,
    warns: Object.fromEntries(warns),
    warnsSuppressed: Object.fromEntries(warnsSuppressed),
    perRequest: s.perRequest,
    routeTx: s.authzTx,
    authTx: s.authTx,
    rateLimitPolicy: {
      readPerMin,
      readBurst: DEFAULT_RATE_LIMIT_POLICY.read.burst,
      tenantPerMin,
    },
  };
}

// ---------------------------------------------------------------- M2-EK: atamalı TEK projenin harf varyantları (BL-187)
async function m2case() {
  await setRtt(0);
  await cleanKeys();
  await sleep(600);
  const base = projects[0]!;
  const variants = new Set<string>();
  for (let guard = 0; variants.size < 50 && guard < 100000; guard += 1) {
    variants.add(base.replace(/[a-f]/g, (ch) => (Math.random() < 0.5 ? ch.toUpperCase() : ch)));
  }
  const byTypeCount = async () => {
    const out: Record<string, number> = {};
    for (const k of await scanKeys(`${PREFIX}*`)) bump(out, typeOf(k));
    return out;
  };
  const before = await byTypeCount();
  const mem0 = await usedMemory();
  const ls0 = loaderStats();
  const codes: Record<string, number> = {};
  for (const v of variants) {
    // her varyant L2/gen yolundan geçsin (L1 küçük harf anahtarla zaten birleşir)
    authz.loader?.clearL1?.();
    const r = await inject({ url: `/projects/${v}/permissions/me`, bearer: readToken });
    bump(codes, r.statusCode);
  }
  const ls1 = loaderStats();
  const after = await byTypeCount();
  const allKeys = await scanKeys(`${PREFIX}*`);
  const tb = await ttlAndBytes(allKeys);
  const keyTtl = Object.fromEntries(
    allKeys.map((k, i) => [typeOf(k), { ttlSec: r1(tb[i]!.ttlMs / 1000), bytes: tb[i]!.bytes }]),
  );
  const genP = await scanKeys(`${PREFIX}gen:p:*`);
  const eff = await scanKeys(`${PREFIX}eff:*`);
  return {
    base,
    variants: variants.size,
    distinctAfterLowercase: new Set([...variants].map((v) => v.toLowerCase())).size,
    codes,
    keysBefore: before,
    keysAfter: after,
    genPKeys: genP,
    effKeys: eff,
    keyTtl,
    usedMemoryDeltaBytes: (await usedMemory()) - mem0,
    loader: loaderDelta(ls0, ls1),
  };
}

// ---------------------------------------------------------------- ana akış + temizlik
interface Results {
  label: string;
  at: string;
  env: Record<string, string | number>;
  m1: Array<Awaited<ReturnType<typeof cell>>>;
  m1warm: Array<Awaited<ReturnType<typeof warm>>>;
  m2: ReturnType<typeof m2Report> | null;
  m2case?: Awaited<ReturnType<typeof m2case>>;
}
const results: Results = {
  label: LABEL,
  at: new Date().toISOString(),
  env: {
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    redisCommandTimeoutMs: config.REDIS_COMMAND_TIMEOUT_MS,
    poolMax: POOL_MAX,
    dbStatementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
    dbIdleInTxTimeoutMs: config.DB_IDLE_IN_TX_TIMEOUT_MS,
    users: members.length,
    assignedProjects: projects.length,
    redisDb: REDIS_DB,
    testDb: DB_NAME,
  },
  m1: [],
  m1warm: [],
  m2: null,
};
try {
  if (!process.env.A3_SKIP_M1) {
    for (const rtt of RTTS) {
      await setRtt(rtt);
      const rttMeasured = await measuredRtt();
      console.error(
        `--- RTT hedef ${rtt} ms, ölçülen PING p50=${rttMeasured.p50} max=${rttMeasured.max}`,
      );
      for (const c of CONCS) {
        for (const kind of ['assigned', 'random'] as const) {
          results.m1.push(await cell(rtt, rttMeasured, c, kind));
        }
      }
    }
    for (const rtt of [0, 45]) {
      await setRtt(rtt);
      results.m1warm.push(await warm(rtt));
    }
  }
  if (!process.env.A3_SKIP_M2) results.m2 = m2Report(await m2());
  if (!process.env.A3_SKIP_M2) results.m2case = await m2case();
  mkdirSync(OUT, { recursive: true });
  const file = join(OUT, `results-${LABEL}-${results.at.replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(results, null, 2));
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  console.error(`sonuç dosyası: ${file}`);
} finally {
  await setRtt(0).catch(() => undefined);
  await app.close().catch(() => undefined);
  redis.disconnect();
  const removed = await cleanKeys().catch(() => -1);
  const left = await admin.dbsize().catch(() => -1);
  admin.disconnect();
  await sampler.end({ timeout: 5 }).catch(() => undefined);
  await rawDb.close().catch(() => undefined);
  await ctl({ type: 'close' }).catch(() => undefined);
  const maint = postgres(urls.maintenance, { max: 1, onnotice: () => undefined });
  await maint
    .unsafe(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`)
    .catch((e: unknown) => console.error('drop db hata', e));
  await maint.end({ timeout: 5 });
  console.error(
    `temizlik: redis db ${REDIS_DB} silinen=${removed} kalan=${left}; ${DB_NAME} drop edildi`,
  );
}
