import { NotFoundError, ValidationError, isAppError, uuidv7 } from '@orbit/core';
import {
  MAX_GRANTS_PER_SCHEME,
  SCHEME_CONDITION_MAX_BYTES,
  type GrantCondition,
  type GrantInput,
} from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  createRedisCacheStore,
  grantKey,
  normalizeCondition,
  validateGrantSpec,
  type AuthzModule,
  type Grant,
} from '../../src/index.js';
import {
  createFakeIdentityPort,
  createFakeProjectsPort,
  createTestAuthz,
  type AuthzRepository,
} from '../../src/testing/index.js';
import { conditionBytes, conditionOfBytes, fillAt } from '../unit/condition-bytes.js';
import { createHarness, pgCode, type Harness } from './harness.js';

/**
 * A3 · BL-189 (arch MAJOR-2 + sec LOW + db LOW) — gerçek Postgres (orbit_app + RLS), iki ayrı `db.tenant` tx'i
 * paralel. `grants.add` / `grants.replace` "oku (listForScheme) → kontrol et (bütçe / sayı) → yaz" yapıyor; aynı
 * scheme'e eşzamanlı iki yazım aynı eski kümeyi görürse ikisi de kontrolü geçer ve birleşim sınırı aşar.
 *
 * Determinizm: repository dekoratörü `listForScheme` okumasından SONRA bir bariyerde bekler (2 taraf ya da 1 s).
 *  - Kilitsiz (BL-189 öncesi): iki tx de okur, bariyer hemen açılır, ikisi de yazar → sınır aşılır.
 *  - Kilitli (sözleşme: `findByIdForUpdate` = FOR NO KEY UPDATE, listForScheme'den ÖNCE): ikinci tx kilitte bekler,
 *    birincisi bariyerde 1 s sonra devam edip commit'ler, ikincisi taze kümeyi okur → 422 `limit` (add) ya da
 *    birincinin sonucuna göre diff (replace).
 * Süre assert'i yok; bariyer zaman aşımı yalnızca kilitli yolda bekleme üst sınırıdır.
 */
const FULL = 16 * 1024;
const HALF = 8 * 1024;
const BARRIER_TIMEOUT_MS = 1_000;

let h: Harness;
const tenants: string[] = [];

beforeAll(async () => {
  h = await createHarness();
});

afterEach(async () => {
  for (const tenantId of tenants.splice(0)) await h.deleteTenant(tenantId);
});

afterAll(async () => {
  await h.close();
});

/** İlk `parties` varışı birbirini bekler (ya da zaman aşımı); sonrakiler beklemeden geçer. */
function barrier(parties: number, timeoutMs: number): () => Promise<void> {
  let arrived = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived >= parties) {
      open();
      return;
    }
    await Promise.race([opened, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))]);
  };
}

/** Yarışan komutlar için authz: `listForScheme` okumasından sonra bariyerde bekleyen repository. */
function racingAuthz(): AuthzModule {
  const arrive = barrier(2, BARRIER_TIMEOUT_MS);
  const repo: AuthzRepository = {
    ...h.repo,
    grants: {
      ...h.repo.grants,
      async listForScheme(ctx, schemeId) {
        const rows = await h.repo.grants.listForScheme(ctx, schemeId);
        await arrive();
        return rows;
      },
    },
  };
  return createTestAuthz({
    clock: h.clock,
    log: h.log,
    cache: createRedisCacheStore(h.redis),
    identity: createFakeIdentityPort(h.identity),
    projects: createFakeProjectsPort(h.projects),
    repo,
    options: { keyPrefix: h.keyPrefix, cacheWarnIntervalMs: 0 },
  }).authz;
}

interface Arena {
  tenantId: string;
  schemeId: string;
  admin: string;
}

/** Taze tenant + tenant admin (fake identity) + boş scheme (repo, orbit_app). */
async function arena(): Promise<Arena> {
  const tenantId = await h.createTenantRow();
  tenants.push(tenantId);
  const admin = uuidv7();
  h.identity.members.set(`${tenantId}:${admin}`, { status: 'active', isTenantAdmin: true });
  const schemeId = uuidv7();
  const now = h.clock.now();
  await h.db.tenant(tenantId, (tx) =>
    h.repo.schemes.insert(
      { tx, tenantId },
      {
        id: schemeId,
        name: 'Race',
        description: null,
        isDefault: false,
        createdAt: now,
        updatedAt: now,
      },
    ),
  );
  return { tenantId, schemeId, admin };
}

async function seedGrants(a: Arena, conditions: GrantCondition[][]): Promise<void> {
  const grants: Grant[] = conditions.map((condition) => ({
    id: uuidv7(),
    schemeId: a.schemeId,
    permission: 'issue.edit',
    granteeType: 'assignee',
    granteeId: null,
    condition: normalizeCondition(condition),
    createdAt: h.clock.now(),
    createdBy: null,
  }));
  await h.db.tenant(a.tenantId, (tx) =>
    h.repo.grants.insertMany({ tx, tenantId: a.tenantId }, grants),
  );
}

const spec = (condition: GrantCondition[]): GrantInput => ({
  permission: 'issue.edit',
  granteeType: 'assignee',
  condition,
});

function cmd(a: Arena, tx: TenantTx) {
  return { tx, tenantId: a.tenantId, actor: { userId: a.admin, kind: 'user' as const } };
}

function outcome(result: PromiseSettledResult<unknown>): unknown {
  if (result.status === 'fulfilled') return 'ok';
  const error: unknown = result.reason;
  if (
    error instanceof ValidationError &&
    error.issues.some((issue) => issue.path === 'grants' && issue.code === 'limit')
  ) {
    return 'limit';
  }
  return error;
}

async function schemeGrants(a: Arena): Promise<Grant[]> {
  return h.db.tenant(a.tenantId, (tx) =>
    h.repo.grants.listForScheme({ tx, tenantId: a.tenantId }, a.schemeId),
  );
}

const totalBytes = (grants: readonly Grant[]) =>
  grants.reduce(
    (sum, grant) => sum + (grant.condition.length ? conditionBytes(grant.condition) : 0),
    0,
  );

describe('grants: concurrent writes to one scheme are serialized by the scheme lock (BL-189)', () => {
  it('two parallel grants.add, each within the condition budget alone but over it together: exactly one succeeds, the other gets 422 limit; the scheme stays within budget', async () => {
    // Arrange: 15 × 16 KiB + 8 KiB = 253 952; her ek 8 192 → tek başına tam bütçe (262 144)
    const a = await arena();
    await seedGrants(a, [
      ...Array.from({ length: 15 }, (_, i) => conditionOfBytes(FULL, fillAt(i))),
      conditionOfBytes(HALF, fillAt(15)),
    ]);
    const authz = racingAuthz();

    // Act
    const results = await Promise.allSettled(
      ['y', 'z'].map((fill) =>
        h.db.tenant(a.tenantId, (tx) =>
          authz.grants.add(cmd(a, tx), a.schemeId, spec(conditionOfBytes(HALF, fill))),
        ),
      ),
    );

    // Assert
    const grants = await schemeGrants(a);
    expect(results.map(outcome).sort()).toEqual(['limit', 'ok']);
    expect(grants).toHaveLength(17);
    expect(totalBytes(grants)).toBeLessThanOrEqual(SCHEME_CONDITION_MAX_BYTES);
  });

  it(`two parallel grants.add on a scheme with ${MAX_GRANTS_PER_SCHEME - 1} grants: exactly one succeeds, the other gets 422 limit; the scheme holds ${MAX_GRANTS_PER_SCHEME} grants`, async () => {
    // Arrange
    const a = await arena();
    await seedGrants(
      a,
      Array.from({ length: MAX_GRANTS_PER_SCHEME - 1 }, (_, i) => [
        { field: 'priority', in: [`p${i}`] },
      ]),
    );
    const authz = racingAuthz();

    // Act
    const results = await Promise.allSettled(
      ['new-a', 'new-b'].map((value) =>
        h.db.tenant(a.tenantId, (tx) =>
          authz.grants.add(cmd(a, tx), a.schemeId, spec([{ field: 'priority', in: [value] }])),
        ),
      ),
    );

    // Assert
    expect(results.map(outcome).sort()).toEqual(['limit', 'ok']);
    expect(await schemeGrants(a)).toHaveLength(MAX_GRANTS_PER_SCHEME);
  });

  it('two parallel grants.replace with different desired sets: both succeed and the scheme ends up exactly one of the requested sets (not their union), within budget', async () => {
    // Arrange: mevcut 16 grant (253 952 B); A = mevcut + X, B = mevcut + Y (her biri tam bütçe)
    const a = await arena();
    const base = [
      ...Array.from({ length: 15 }, (_, i) => conditionOfBytes(FULL, fillAt(i))),
      conditionOfBytes(HALF, fillAt(15)),
    ];
    await seedGrants(a, base);
    const desired = ['y', 'z'].map((fill) => [
      ...base.map(spec),
      spec(conditionOfBytes(HALF, fill)),
    ]);
    const keysOf = (specs: readonly GrantInput[]) =>
      specs.map((s) => grantKey(validateGrantSpec(s))).sort();
    const authz = racingAuthz();

    // Act
    const results = await Promise.allSettled(
      desired.map((grants) =>
        h.db.tenant(a.tenantId, (tx) => authz.grants.replace(cmd(a, tx), a.schemeId, { grants })),
      ),
    );

    // Assert
    const grants = await schemeGrants(a);
    const finalKeys = grants.map((g) => grantKey(g)).sort();
    expect(results.map(outcome)).toEqual(['ok', 'ok']);
    expect(desired.map(keysOf)).toContainEqual(finalKeys);
    expect(totalBytes(grants)).toBeLessThanOrEqual(SCHEME_CONDITION_MAX_BYTES);
  });
});

/**
 * A5b · BG-40 regresyon koruması (a3.md "BL-189 kilit sırası"): BL-189 öncesi `replace` (grant DELETE → … → INSERT) ile
 * `schemes.delete` (DELETE permission_schemes S → CASCADE grant) döngü kuruyordu → `40P01` (INSERT'in S üzerindeki
 * `FOR KEY SHARE`'i kurban). BL-189 scheme satırını replace'in İLK kilidi yapınca döngü kapandı. Bu blok onu kilitler:
 * sonuçlar yalnızca başarı / NotFoundError / iş kuralı 4xx olabilir; hiçbiri 40P01/40001 taşımaz.
 *
 * Kapılı turlar (deterministik araya girme): replace grant'leri SİLDİKTEN sonra, eşzamanlı `schemes.delete`'in DB'de
 * kilit beklediği `pg_locks` (`granted = false`; `pg_stat_activity` yalnızca DB süzgeci için join'de) görülene kadar
 * (≤ 2 s) INSERT'e geçmez — eski döngünün tam araya girme noktası.
 */
describe('BG-40: grants.replace ∥ schemes.delete on the same scheme never deadlocks (BL-189 regression guard)', () => {
  const ROUNDS = 10;
  const DEADLOCK_CODES = new Set(['40P01', '40001']);

  function classify(result: PromiseSettledResult<unknown>): string {
    if (result.status === 'fulfilled') return 'ok';
    const error: unknown = result.reason;
    const code = pgCode(error); // ham 40P01/40001 (A5b BL-190: modül sarmaz → api 503 RETRY); zincirde aranır
    if (code !== null && DEADLOCK_CODES.has(code)) return `deadlock ${code}`;
    if (error instanceof NotFoundError) return 'not-found';
    if (isAppError(error) && error.httpStatus < 500) return `4xx ${error.code}`;
    return `unexpected ${error instanceof Error ? error.name : String(error)}`;
  }

  const acceptable = (outcome: string): boolean =>
    outcome === 'ok' || outcome === 'not-found' || outcome.startsWith('4xx ');

  /**
   * Bu DB'de verilmemiş (bekleyen) bir kilit var mı — kapılı turda tek aday eşzamanlı `schemes.delete`. Salt-okuma
   * izleme: `pg_locks.granted` ve `pg_stat_activity.datname` rol bağımsız görünür (başka rolün `query`/`wait_event`'i
   * görünmez — bu yüzden onlarla filtrelenmez).
   */
  async function schemeDeleteIsWaiting(): Promise<boolean> {
    const rows = await h.truth<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted AND a.datname = current_database()`;
    return (rows[0]?.n ?? 0) > 0;
  }

  /** Kapı neden açıldı: silme komutu kilitte görüldü (`lock`) ya da 2 s doldu (`deadline` — araya girme kanıtsız). */
  type GateOpenedBy = 'lock' | 'deadline';

  /**
   * `grants.deleteMany` sonrası: sinyal ver, silme komutu kilitte görülene (ya da 2 s) kadar INSERT'e geçme; kapının
   * hangi yolla açıldığını `onGateOpened`'a bildir.
   */
  function gatedReplaceAuthz(
    onRowsDeleted: () => void,
    onGateOpened: (by: GateOpenedBy) => void,
  ): AuthzModule {
    const repo: AuthzRepository = {
      ...h.repo,
      grants: {
        ...h.repo.grants,
        async deleteMany(ctx, ids) {
          const result = await h.repo.grants.deleteMany(ctx, ids);
          onRowsDeleted();
          const deadline = performance.now() + 2_000;
          let waiting = await schemeDeleteIsWaiting();
          while (!waiting && performance.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            waiting = await schemeDeleteIsWaiting();
          }
          onGateOpened(waiting ? 'lock' : 'deadline');
          return result;
        },
      },
    };
    return createTestAuthz({
      clock: h.clock,
      log: h.log,
      cache: createRedisCacheStore(h.redis),
      identity: createFakeIdentityPort(h.identity),
      projects: createFakeProjectsPort(h.projects),
      repo,
      options: { keyPrefix: h.keyPrefix, cacheWarnIntervalMs: 0 },
    }).authz;
  }

  const seeded = (a: Arena) =>
    seedGrants(
      a,
      ['p0', 'p1', 'p2'].map((value) => [{ field: 'priority', in: [value] }]),
    );
  const desired = (): GrantInput[] =>
    ['n0', 'n1'].map((value) => spec([{ field: 'priority', in: [value] }]));

  it(`${ROUNDS} gated rounds: schemes.delete arrives between replace's grant DELETE and INSERT — both commit, no 40P01/40001, the scheme and its grants are gone`, async () => {
    const outcomes: string[][] = [];
    const leftovers: number[] = [];
    const gates: GateOpenedBy[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      // Arrange
      const a = await arena();
      await seeded(a);
      let rowsDeleted!: () => void;
      const deletedSignal = new Promise<void>((resolve) => {
        rowsDeleted = resolve;
      });
      const authz = gatedReplaceAuthz(rowsDeleted, (by) => gates.push(by));

      // Act
      const replace = h.db.tenant(a.tenantId, (tx) =>
        authz.grants.replace(cmd(a, tx), a.schemeId, { grants: desired() }),
      );
      const remove = deletedSignal.then(() =>
        h.db.tenant(a.tenantId, (tx) => authz.schemes.delete(cmd(a, tx), a.schemeId)),
      );
      const settled = await Promise.allSettled([replace, remove]);
      outcomes.push(settled.map(classify));
      leftovers.push((await schemeGrants(a)).length);
    }

    // Assert — her tur gerçekten araya girdi (kapı kilitle açıldı; süre dolumu = araya girme kanıtsız tur)
    const gateHits = gates.filter((by) => by === 'lock').length;
    const summary = `kapı: ${JSON.stringify(gates)} · sonuçlar: ${JSON.stringify(outcomes)}`;
    expect(gateHits, summary).toBe(ROUNDS);
    expect(
      outcomes.flat().filter((o) => !acceptable(o)),
      summary,
    ).toEqual([]);
    expect(outcomes, summary).toEqual(Array.from({ length: ROUNDS }, () => ['ok', 'ok']));
    expect(leftovers).toEqual(Array.from({ length: ROUNDS }, () => 0));
  }, 30_000);

  it(`${ROUNDS} schemes, replace and delete fired together on each (unordered): every outcome is ok / NotFound / business 4xx, none 40P01/40001`, async () => {
    // Arrange
    const arenas: Arena[] = [];
    for (let i = 0; i < ROUNDS; i += 1) {
      const a = await arena();
      await seeded(a);
      arenas.push(a);
    }

    // Act
    const settled = await Promise.allSettled(
      arenas.flatMap((a) => [
        h.db.tenant(a.tenantId, (tx) =>
          h.authz.grants.replace(cmd(a, tx), a.schemeId, { grants: desired() }),
        ),
        h.db.tenant(a.tenantId, (tx) => h.authz.schemes.delete(cmd(a, tx), a.schemeId)),
      ]),
    );

    // Assert — dağılım (ok / not-found / 4xx sayıları) her mesajda: hangi araya girmelerin yaşandığı görünür
    const outcomes = settled.map(classify);
    const distribution: Record<string, number> = {};
    for (const o of outcomes) distribution[o] = (distribution[o] ?? 0) + 1;
    const summary = `dağılım: ${JSON.stringify(distribution)} · sonuçlar: ${JSON.stringify(outcomes)}`;
    expect(
      outcomes.filter((o) => !acceptable(o)),
      summary,
    ).toEqual([]);
    expect(
      outcomes.filter((o) => o.startsWith('deadlock')),
      summary,
    ).toEqual([]);
  }, 30_000);
});
