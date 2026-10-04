import {
  REFERENTIAL_CLEANUP_NAME,
  createAuthz,
  createAuthzConsumers,
  createMemoryCacheStore,
  createStubProjectsPort,
  createTenantProvisioningPort,
  type AuthzModule,
} from '@orbit/authz';
import {
  FixedClock,
  ValidationError,
  silentLogger,
  uuidv7,
  type ConsumerDefinition,
  type EventEnvelope,
} from '@orbit/core';
import { createDb, drizzleTx, type DbConnection, type TenantTx } from '@orbit/db';
import { resolveTestDbUrls } from '@orbit/db/testing';
import {
  createIdentity,
  type CommandCtx as IdentityCommandCtx,
  type IdentityModule,
} from '@orbit/identity';
import {
  TEST_CSRF_KEY,
  createFakeOidcPort,
  createPlainFlowCookieCodec,
  createTestCursorCodec,
} from '@orbit/identity/testing';
import postgres, { type Sql } from 'postgres';

import { API_TEST_DB } from './global-setup.js';

/**
 * A7b — modüller arası test yığını: GERÇEK identity + GERÇEK authz, aynı Postgres (`orbit_test_api`, `orbit_app` rolü,
 * RLS açık), composition root ile aynı bağlama (`createIdentity` → `identity.readPort` → `createAuthz({ identity })`).
 * Tek fark: authz'ye (`gate`) ve cleanup consumer'ına (`cleanupGate`) giden identity read port'u birer KAPI dekoratörüyle
 * sarılır (yarış testleri bir port çağrısı döndükten SONRA ilgili tx'i durdurur; sleep yok; kurulmamış kapı geçirgen).
 * Worker yolu: `createAuthzConsumers({ …, identity })` içindeki `authz.referential-cleanup` gerçek outbox satırından
 * kurulan zarfla, event'in tenant tx'inde çağrılır.
 *
 * Havuzlar: `db` (identity komutları, cleanup), `peer` (yarışan authz tx'i — ayrı bağlantı). `truth` (migrator) yalnızca
 * doğrulama okuması, kilit gözlemi (`pg_blocking_pids`) ve sökümdür; test verisi YAZMAZ.
 */

const urls = resolveTestDbUrls(API_TEST_DB);

export interface GateHandle {
  /** Kapıya takılan çağrının metot adı (dekoratör hangi port yolunu durdurdu — rapor için). */
  reached: Promise<string>;
  release(): void;
}

export interface PortGate<T extends object> {
  port: T;
  /**
   * Tek seferlik kapı: `methods`'tan biri, argümanlarında `id` (tekil ya da dizi; büyük/küçük harf duyarsız) geçerek
   * çağrılır ve DÖNERSE (kilit alındıysa tutulurken) sonuç `release()`'e kadar bekletilir.
   */
  arm(methods: readonly string[], id: string): GateHandle;
}

const mentions = (args: readonly unknown[], id: string): boolean =>
  args.some((arg) =>
    typeof arg === 'string'
      ? arg.toLowerCase() === id
      : Array.isArray(arg) && arg.some((x) => typeof x === 'string' && x.toLowerCase() === id),
  );

/**
 * Port dekoratörü (Proxy): her metodu sarar; kapı yalnızca `arm`'a verilen metotlarda tetiklenir. authz yazımları
 * referansları toplu `getMemberships` / `groupsExist` ile sabitler; cleanup üyeliği kilitsiz `getMembership` ile okur.
 */
export function gatePort<T extends object>(inner: T): PortGate<T> {
  let armed: {
    methods: ReadonlySet<string>;
    id: string;
    reached: (method: string) => void;
    open: Promise<void>;
  } | null = null;
  const port = new Proxy(inner, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      const fn = value as (...args: unknown[]) => Promise<unknown>;
      return async (...args: unknown[]): Promise<unknown> => {
        const result = await fn.apply(target, args);
        const current = armed;
        if (current && current.methods.has(String(prop)) && mentions(args.slice(1), current.id)) {
          armed = null;
          current.reached(String(prop));
          await current.open;
        }
        return result;
      };
    },
  });
  return {
    port,
    arm(methods, id) {
      let reached!: (method: string) => void;
      let release!: () => void;
      const reachedP = new Promise<string>((resolve) => {
        reached = resolve;
      });
      const open = new Promise<void>((resolve) => {
        release = resolve;
      });
      armed = { methods: new Set(methods), id: id.toLowerCase(), reached, open };
      return { reached: reachedP, release };
    },
  };
}

export type Outcome<T> =
  { status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown };

export interface Tracked<T> {
  done: Promise<Outcome<T>>;
  settled(): boolean;
}

/** Promise'i reddetmeyen sonuca çevirir ve "bitti mi" bayrağını açar (kapı koşulu için). */
export function track<T>(promise: Promise<T>): Tracked<T> {
  let isSettled = false;
  const done = promise.then(
    (value): Outcome<T> => ({ status: 'fulfilled', value }),
    (reason: unknown): Outcome<T> => ({ status: 'rejected', reason }),
  );
  void done.then(() => {
    isSettled = true;
  });
  return { done, settled: () => isSettled };
}

/** Hata zincirindeki SQLSTATE (5 karakter); AppError kodları atlanır (deadlock.test.ts kalıbı). */
export function sqlState(error: unknown): string | null {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return null;
}

/** Sonucun kısa adı: `fulfilled` · `422` (ValidationError) · `<ad>:<SQLSTATE|mesaj>`. */
export function outcomeKind(outcome: Outcome<unknown>): string {
  if (outcome.status === 'fulfilled') return 'fulfilled';
  const reason = outcome.reason;
  if (reason instanceof ValidationError) return '422';
  if (reason instanceof Error) return `${reason.name}:${sqlState(reason) ?? reason.message}`;
  return `rejected:${String(reason)}`;
}

export async function backendPid(tx: TenantTx): Promise<number> {
  const rows = (await drizzleTx(tx).execute(
    'select pg_backend_pid()::int as pid',
  )) as unknown as Array<{
    pid: number;
  }>;
  return rows[0]!.pid;
}

export interface CrossModuleStack {
  db: DbConnection;
  peer: DbConnection;
  truth: Sql;
  clock: FixedClock;
  identity: IdentityModule;
  /** authz'ye giden (kapılı) identity read port'u. */
  gate: PortGate<IdentityModule['readPort']>;
  /** cleanup consumer'ına giden (kapılı) identity read port'u (BL-201: üyelik okumasından sonra durdurma). */
  cleanupGate: PortGate<IdentityModule['readPort']>;
  authz: AuthzModule;
  /** Worker'daki `authz.referential-cleanup` — `createAuthzConsumers` üretim bağlaması (Drizzle + outbox + identity). */
  cleanup: ConsumerDefinition<TenantTx>;
  close(): Promise<void>;
}

export function createCrossModuleStack(
  options: { now?: string; name?: string } = {},
): CrossModuleStack {
  const name = options.name ?? 'cross';
  const clock = new FixedClock(options.now ?? '2026-09-15T10:00:00.000Z');
  const db = createDb({ url: urls.app, max: 4, applicationName: `orbit-api-int-${name}` });
  const peer = createDb({ url: urls.app, max: 2, applicationName: `orbit-api-int-${name}-peer` });
  const truth = postgres(urls.migrator, { max: 2, onnotice: () => undefined });
  const identity = createIdentity({
    clock,
    log: silentLogger,
    oidc: createFakeOidcPort(),
    flowCookie: createPlainFlowCookieCodec(),
    cursors: createTestCursorCodec(),
    csrfKey: TEST_CSRF_KEY,
    oidcSettings: {
      redirectUri: 'http://localhost:4000/auth/callback',
      scopes: 'openid email profile',
      trustEmail: false,
    },
    webUrl: 'http://localhost:3000',
    provisioning: createTenantProvisioningPort({ clock, log: silentLogger }),
  });
  const gate = gatePort(identity.readPort);
  const cleanupGate = gatePort(identity.readPort);
  const cache = createMemoryCacheStore(clock);
  const authz = createAuthz({
    clock,
    log: silentLogger,
    cache,
    identity: gate.port,
    projects: createStubProjectsPort(),
    options: { hideAsNotFound: true },
  });
  // A7b sözleşmesi: worker kompozisyonu identity read port'unu cleanup'a geçirir (BG-67 / BG-68 uzlaştırması)
  const consumers = createAuthzConsumers({
    cache,
    clock,
    log: silentLogger,
    identity: cleanupGate.port,
  });
  const cleanup = consumers.find((c) => c.name === REFERENTIAL_CLEANUP_NAME);
  if (!cleanup) throw new Error(`${REFERENTIAL_CLEANUP_NAME} consumer'ı yok`);
  return {
    db,
    peer,
    truth,
    clock,
    identity,
    gate,
    cleanupGate,
    authz,
    cleanup,
    close: async () => {
      await Promise.all([db.close(), peer.close()]);
      await truth.end({ timeout: 5 });
    },
  };
}

export interface TenantWorld {
  tenantId: string;
  slug: string;
  adminId: string;
  defaultSchemeId: string;
  roleIds: { admin: string; developer: string; viewer: string };
  /** identity komut bağlamı (aktif tenant admin). */
  idCtx(tx: TenantTx): IdentityCommandCtx;
  /** authz komut bağlamı (aynı admin; yetki identity port'undan okunur). */
  authzCtx(tx: TenantTx): {
    tx: TenantTx;
    tenantId: string;
    actor: { userId: string; kind: 'user' };
  };
  email(label: string): string;
}

/** Kendi tenant'ı: `tenants.create` (aynı tx'te authz provisioning) + admin aktivasyonu; roller/şema modül API'sinden. */
export async function createTenantWorld(stack: CrossModuleStack): Promise<TenantWorld> {
  const slug = `xm${uuidv7().replace(/-/g, '').slice(-10)}`;
  const email = (label: string) => `${label}-${slug}@example.test`;
  const created = await stack.identity.tenants.create(stack.db, {
    slug,
    name: 'Cross Module',
    admin: { email: email('admin'), name: 'Admin' },
  });
  const tenantId = created.tenant.id;
  const adminId = created.adminUserId;
  const idCtx = (tx: TenantTx): IdentityCommandCtx => ({
    tx,
    tenantId,
    actor: { userId: adminId, kind: 'user' },
    membership: { status: 'active', isTenantAdmin: true },
    requestId: null,
  });
  const authzCtx = (tx: TenantTx) => ({
    tx,
    tenantId,
    actor: { userId: adminId, kind: 'user' as const },
  });
  await stack.db.tenant(tenantId, (tx) => stack.identity.members.activate(idCtx(tx), adminId));
  const { roles, schemes } = await stack.db.tenant(tenantId, async (tx) => ({
    roles: await stack.authz.roles.list({ tx, tenantId }),
    schemes: await stack.authz.schemes.list({ tx, tenantId }),
  }));
  const roleOf = (key: string) => {
    const role = roles.find((r) => r.builtinKey === key);
    if (!role) throw new Error(`yerleşik rol yok: ${key}`);
    return role.id;
  };
  const defaultScheme = schemes.find((s) => s.isDefault);
  if (!defaultScheme) throw new Error('varsayılan şema yok');
  return {
    tenantId,
    slug,
    adminId,
    defaultSchemeId: defaultScheme.id,
    roleIds: { admin: roleOf('admin'), developer: roleOf('developer'), viewer: roleOf('viewer') },
    idCtx,
    authzCtx,
    email,
  };
}

/** Davet (gerçek identity komutu) → kullanıcı id'si. */
export async function inviteUser(
  stack: CrossModuleStack,
  world: TenantWorld,
  label: string,
): Promise<string> {
  const member = await stack.db.tenant(world.tenantId, (tx) =>
    stack.identity.members.invite(world.idCtx(tx), { email: world.email(label), name: label }),
  );
  return member.user.id;
}

interface OutboxRow {
  id: string;
  tenant_id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  schema_version: number;
  payload: unknown;
  occurred_at: Date;
}

/** Outbox'taki gerçek event satırları (sıra: id = UUIDv7 yazım sırası) → zarf. Migrator yalnızca okur. */
export async function outboxEvents(
  stack: CrossModuleStack,
  tenantId: string,
  eventType: string,
  aggregateId: string,
): Promise<EventEnvelope[]> {
  const rows = await stack.truth<OutboxRow[]>`
    SELECT id, tenant_id, aggregate_type, aggregate_id, event_type, schema_version, payload, occurred_at
      FROM outbox_events
     WHERE tenant_id = ${tenantId} AND event_type = ${eventType} AND aggregate_id = ${aggregateId}
     ORDER BY id`;
  return rows.map((row) => ({
    eventId: row.id,
    tenantId: row.tenant_id,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    eventType: row.event_type,
    schemaVersion: row.schema_version,
    payload: row.payload,
    actorId: null,
    requestId: null,
    occurredAt: row.occurred_at.toISOString(),
  }));
}

/** Worker'ı simüle eder: cleanup consumer'ı zarfı event'in tenant tx'inde işler (runner'ın `db.tenant` + handle'ı). */
export async function runCleanup(stack: CrossModuleStack, event: EventEnvelope): Promise<void> {
  await stack.db.tenant(event.tenantId, (tx) =>
    stack.cleanup.handle(event, { tx, log: silentLogger, clock: stack.clock, attempt: 1 }),
  );
}

/** Son `eventType` event'ini (aggregate = kullanıcı/grup) cleanup'tan geçirir; event yoksa hata. */
export async function runCleanupForLatest(
  stack: CrossModuleStack,
  tenantId: string,
  eventType: string,
  aggregateId: string,
): Promise<EventEnvelope> {
  const events = await outboxEvents(stack, tenantId, eventType, aggregateId);
  const event = events.at(-1);
  if (!event) throw new Error(`outbox'ta ${eventType} yok (${aggregateId})`);
  await runCleanup(stack, event);
  return event;
}

export interface ReferenceRows {
  members: number;
  actors: number;
  grants: number;
}

/** Bir kullanıcı ya da grup için üyelik/varlık + aktör + grant satır sayısı (gerçek durum, migrator okuması). */
export async function referenceRows(
  stack: CrossModuleStack,
  tenantId: string,
  ref: { type: 'user' | 'group'; id: string },
): Promise<ReferenceRows> {
  const [row] = await stack.truth<[ReferenceRows]>`
    SELECT (CASE WHEN ${ref.type} = 'user'
                 THEN (SELECT count(*)::int FROM tenant_members WHERE tenant_id = ${tenantId} AND user_id = ${ref.id})
                 ELSE (SELECT count(*)::int FROM groups WHERE tenant_id = ${tenantId} AND id = ${ref.id}) END) AS members,
           (SELECT count(*)::int FROM project_role_actors
             WHERE tenant_id = ${tenantId} AND actor_type = ${ref.type} AND actor_id = ${ref.id}) AS actors,
           (SELECT count(*)::int FROM permission_grants
             WHERE tenant_id = ${tenantId} AND grantee_type = ${ref.type} AND grantee_id = ${ref.id}) AS grants`;
  return row;
}

/** `pg_blocking_pids`: backend bir kilidi bekliyor mu. */
export async function isBlocked(stack: CrossModuleStack, pid: number): Promise<boolean> {
  const [row] = await stack.truth<[{ n: number }]>`
    SELECT cardinality(pg_blocking_pids(${pid}))::int AS n`;
  return row.n > 0;
}

/**
 * Koşul yoklaması (zaman değil): `settled()` ya da `pid` kilit beklemesinde → hangisi önce. Süre yalnızca asılı kalmaya
 * karşı tavan (aşılırsa hata — koşul hiç görülmedi).
 */
export async function untilSettledOrBlocked(
  stack: CrossModuleStack,
  tracked: { settled(): boolean },
  pid: Promise<number>,
  timeoutMs = 10_000,
): Promise<'settled' | 'blocked'> {
  const deadline = performance.now() + timeoutMs;
  let knownPid: number | null = null;
  void pid.then((p) => {
    knownPid = p;
  });
  for (;;) {
    if (tracked.settled()) return 'settled';
    if (knownPid !== null && (await isBlocked(stack, knownPid))) return 'blocked';
    if (performance.now() > deadline)
      throw new Error(`untilSettledOrBlocked: ${timeoutMs} ms içinde koşul yok`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export function deferred<T = void>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Söküm (migrator): tenant'ın satırları FK sırasıyla + bu tenant için yaratılmış kullanıcılar (e-posta slug'ı taşır). */
export async function purgeTenant(stack: CrossModuleStack, world: TenantWorld): Promise<void> {
  const t = world.tenantId;
  await stack.truth.begin(async (sql) => {
    await sql`DELETE FROM outbox_events WHERE tenant_id = ${t}`;
    await sql`DELETE FROM processed_events WHERE tenant_id = ${t}`;
    await sql`DELETE FROM project_permission_schemes WHERE tenant_id = ${t}`;
    await sql`DELETE FROM permission_grants WHERE tenant_id = ${t}`;
    await sql`DELETE FROM project_role_actors WHERE tenant_id = ${t}`;
    await sql`DELETE FROM permission_schemes WHERE tenant_id = ${t}`;
    await sql`DELETE FROM project_roles WHERE tenant_id = ${t}`;
    await sql`DELETE FROM groups WHERE tenant_id = ${t}`;
    await sql`DELETE FROM tenant_members WHERE tenant_id = ${t}`;
    await sql`DELETE FROM users WHERE email LIKE ${`%-${world.slug}@example.test`}`;
    await sql`DELETE FROM tenants WHERE id = ${t}`;
  });
}
