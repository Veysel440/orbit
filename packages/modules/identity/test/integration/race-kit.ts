import { uuidv7 } from '@orbit/core';
import type { RequestContext } from '@orbit/contracts';
import { createDb, drizzleTx, type DbConnection, type TenantTx } from '@orbit/db';
import { resolveTestDbUrls } from '@orbit/db/testing';
import { sql } from 'drizzle-orm';
import type { Sql } from 'postgres';

import type { IdentityRepository } from '../../src/application/ports.js';
import { IDENTITY_TEST_DB } from './global-setup.js';

/**
 * A7b yarış testleri için ortak düzenek (sleep yok — kapı + koşul yoklaması):
 *  - `createRaceDb()`: "karşı oturum" için AYRI havuz; `application_name` = `RACE_APP` → bekleyen backend'i yalnızca
 *    bu adla bulmak yeter (harness havuzu `orbit-identity-int`).
 *  - `createGate()` + `pauseAfter(repo, 'ns.metot', gate)`: gerçek Drizzle repository'nin bir adımından SONRA komutu
 *    durdurur (tek atımlık: yalnızca ilk çağrı durur). `untilPaused` komut kapıya varmadan biterse/patlarsa hata verir
 *    (bugünkü kırmızıyı "kapı hiç gelmedi" diye değil gerçek hatasıyla gösterir).
 *  - `settledOrLockWait(monitor, promise)`: karşı oturum ya biter (`settled`) ya da `pg_stat_activity` / `pg_blocking_pids`
 *    ile bir kilitte beklerken görülür (`waiting`) — hangisi önce. İzleme `orbit_app` bağlantısından: aynı rolün
 *    oturumlarının `wait_event_type`'ı görünür (başka rolünki gizlenir).
 *  - `cleanupTenant`: migrator (truth) ile tenant'ın tüm satırları + yalnızca bu tenant'a ait kullanıcılar.
 */
export const RACE_APP = 'orbit-identity-race-b';

/** Gözlem/bekleme üst sınırı: aşılırsa test "ne bitti ne bekliyor" diye patlar (asılı kalmaz). */
const OBSERVE_TIMEOUT_MS = 10_000;

export function createRaceDb(): DbConnection {
  const urls = resolveTestDbUrls(IDENTITY_TEST_DB);
  return createDb({ url: urls.app, max: 2, applicationName: RACE_APP });
}

export interface Gate {
  /** Komut kapıya vardığında çözülür. */
  readonly reached: Promise<void>;
  /** Dekoratörün çağırdığı: ilk çağrıda varışı bildirir ve `release`'e kadar bekler; sonrakiler beklemez. */
  pause(): Promise<void>;
  release(): void;
}

export function createGate(): Gate {
  let signal!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((resolve) => {
    signal = resolve;
  });
  const released = new Promise<void>((resolve) => {
    open = resolve;
  });
  let used = false;
  return {
    reached,
    async pause() {
      if (used) return;
      used = true;
      signal();
      await released;
    },
    release: () => open(),
  };
}

export type PausePoint =
  | 'groups.findById'
  | 'groups.memberCount'
  | 'groups.memberIds'
  | 'groups.addMembers'
  | 'groups.groupIdsOf';

/** Gerçek repository; yalnızca `point` metodu sonucunu döndürmeden önce kapıda bekler (diğer metotlar aynen). */
export function pauseAfter(
  repo: IdentityRepository,
  point: PausePoint,
  gate: Gate,
): IdentityRepository {
  const [ns, method] = point.split('.') as ['groups', string];
  const target = repo[ns] as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = target[method];
  if (!original) throw new TypeError(`pauseAfter: bilinmeyen metot ${point}`);
  const decorated = {
    ...target,
    [method]: async (...args: unknown[]) => {
      const result = await original.apply(target, args);
      await gate.pause();
      return result;
    },
  };
  return { ...repo, [ns]: decorated } as unknown as IdentityRepository;
}

/**
 * `run` kapıya varana kadar bekler. Kapıdan önce biterse ya da patlarsa hata (patlamanın kendisi — ör. bugün
 * "is not a function"). `run`'ın reddi burada yakalanır; çağıran yine `Promise.allSettled([run])` ile sonucunu alır.
 */
export async function untilPaused(gate: Gate, run: Promise<unknown>): Promise<void> {
  const finished = run.then(
    () => ({ kind: 'finished' as const }),
    (error: unknown) => ({ kind: 'failed' as const, error }),
  );
  const first = await Promise.race([
    gate.reached.then(() => ({ kind: 'paused' as const })),
    finished,
  ]);
  if (first.kind === 'paused') return;
  if (first.kind === 'failed') throw first.error;
  throw new Error('command finished without reaching the gate');
}

export type Observation = { kind: 'settled' } | { kind: 'waiting'; blockers: number[] };

/** Karşı oturum (`RACE_APP`) bitti mi, yoksa bir kilitte mi bekliyor — ilk görülen. */
export async function settledOrLockWait(
  monitor: Sql,
  promise: Promise<unknown>,
  timeoutMs = OBSERVE_TIMEOUT_MS,
): Promise<Observation> {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (settled) return { kind: 'settled' };
    const rows = await monitor<{ blockers: number[] }[]>`
      SELECT pg_blocking_pids(pid) AS blockers FROM pg_stat_activity
      WHERE application_name = ${RACE_APP} AND datname = current_database() AND wait_event_type = 'Lock'`;
    const [waiting] = rows;
    if (waiting) return { kind: 'waiting', blockers: waiting.blockers };
    if (settled) return { kind: 'settled' };
    if (performance.now() > deadline) {
      throw new Error(
        `counter session neither settled nor waited on a lock within ${timeoutMs} ms`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Tutamağın backend pid'i (`pg_blocking_pids` karşılaştırması). */
export async function backendPid(tx: TenantTx): Promise<number> {
  const rows = await drizzleTx(tx).execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
  const [row] = rows;
  if (!row) throw new Error('pg_backend_pid() satır döndürmedi');
  return row.pid;
}

/** Bekletilen sözün sonucu: 'ok' ya da hatanın kendisi (sınıflandırma çağıranda). */
export function outcomeOf(result: PromiseSettledResult<unknown>): unknown {
  return result.status === 'fulfilled' ? 'ok' : result.reason;
}

/** Oturumla gelen tenant admin'in istek bağlamı (identity.test.ts `ctxFor` ile aynı biçim). */
export function adminRc(tenantId: string, userId: string): RequestContext {
  return {
    tenantId,
    tenantSlug: 'x',
    requestId: uuidv7(),
    actor: { userId, kind: 'user' },
    membership: { status: 'active', isTenantAdmin: true },
  };
}

/**
 * Toplu GLOBAL kullanıcı tohumu (migrator, generate_series) — dosya başına bir kez (`beforeAll`): kullanıcı satırları
 * testlerde salt-okunur (yalnızca üyelik/grup satırları referans verir), her test kendi tenant'ında `bulkMemberships`
 * yazar. Neden paylaşımlı: kullanıcı silmek pahalı (`tenant_members.user_id` FK kontrolü baştaki `user_id` index'i
 * olmadan satır başına tarama; 10 001 kullanıcı ≈ 1,8 s) → test başına değil dosya sonunda bir kez (`deleteUsers`).
 * Id'ler deterministik UUIDv7 biçimi: `uuidv7()` önekinin (24 karakter) sonuna 12 hane sıra no → sözlük sırası = sıra no.
 */
export async function bulkUsers(truth: Sql, count: number): Promise<string[]> {
  const prefix = uuidv7().slice(0, 24);
  const tag = prefix.replace(/-/g, '');
  await truth`
    INSERT INTO users (id, kind, email, name)
    SELECT (${prefix} || lpad(to_hex(i), 12, '0'))::uuid, 'user', 'fill-' || i || '@' || ${tag} || '.test', 'Fill ' || i
    FROM generate_series(1, ${count}::int) AS i`;
  return Array.from(
    { length: count },
    (_, i) => `${prefix}${(i + 1).toString(16).padStart(12, '0')}`,
  );
}

/** `userIds`'in hepsi tenant'ta aktif üye; `inGroup` verilirse ilk `inGroupCount` tanesi (varsayılan hepsi) grupta. */
export async function bulkMemberships(
  truth: Sql,
  input: { tenantId: string; userIds: readonly string[]; inGroup?: string; inGroupCount?: number },
): Promise<void> {
  const ids = [...input.userIds];
  await truth.begin(async (tx) => {
    await tx`
      INSERT INTO tenant_members (tenant_id, user_id, status)
      SELECT ${input.tenantId}::uuid, x, 'active' FROM unnest(${ids}::uuid[]) AS x`;
    if (input.inGroup !== undefined) {
      await tx`
        INSERT INTO group_members (tenant_id, group_id, user_id)
        SELECT ${input.tenantId}::uuid, ${input.inGroup}::uuid, u.x
        FROM unnest(${ids}::uuid[]) WITH ORDINALITY AS u(x, i)
        WHERE u.i <= ${input.inGroupCount ?? ids.length}`;
    }
  });
}

/** Üyeliği kalmamış kullanıcıları siler (dosya sonu; `bulkUsers` ve testlerin çıkardığı üyeler). */
export async function deleteUsers(truth: Sql, userIds: readonly string[]): Promise<void> {
  if (userIds.length === 0) return;
  await truth`
    DELETE FROM users u WHERE u.id = ANY(${[...userIds]}::uuid[])
      AND NOT EXISTS (SELECT 1 FROM tenant_members m WHERE m.user_id = u.id)`;
}

/**
 * Tenant'ın tüm satırları (migrator): üyeler (CASCADE grup üyelikleri/oturumlar/token'lar), gruplar, outbox, tenant;
 * ardından bu tenant'a üye olmuş ve başka üyeliği kalmamış kullanıcılar (+ testin çıkardığı üyelerin `extraUserIds`'i)
 * — `keepUserIds` (paylaşımlı `bulkUsers`) hariç.
 */
export async function cleanupTenant(
  truth: Sql,
  tenantId: string,
  options: { extraUserIds?: readonly string[]; keepUserIds?: ReadonlySet<string> } = {},
): Promise<void> {
  await truth.begin(async (tx) => {
    const members = await tx<{ user_id: string }[]>`
      SELECT user_id FROM tenant_members WHERE tenant_id = ${tenantId}`;
    const userIds = [
      ...new Set([...members.map((m) => m.user_id), ...(options.extraUserIds ?? [])]),
    ].filter((id) => !options.keepUserIds?.has(id));
    await tx`DELETE FROM tenant_members WHERE tenant_id = ${tenantId}`;
    await tx`DELETE FROM groups WHERE tenant_id = ${tenantId}`;
    await tx`DELETE FROM outbox_events WHERE tenant_id = ${tenantId}`;
    await tx`DELETE FROM tenants WHERE id = ${tenantId}`;
    if (userIds.length > 0) {
      await tx`
        DELETE FROM users u WHERE u.id = ANY(${userIds}::uuid[])
          AND NOT EXISTS (SELECT 1 FROM tenant_members m WHERE m.user_id = u.id)`;
    }
  });
}
