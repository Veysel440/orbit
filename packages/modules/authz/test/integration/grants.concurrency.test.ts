import { ValidationError, uuidv7 } from '@orbit/core';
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
import { createHarness, type Harness } from './harness.js';

/**
 * A3 · BL-189 (arch MAJOR-2 + sec LOW + db LOW) — gerçek Postgres (orbit_app + RLS), iki ayrı `db.tenant` tx'i
 * paralel. `grants.add` / `grants.replace` "oku (listForScheme) → kontrol et (bütçe / sayı) → yaz" yapıyor; aynı
 * scheme'e eşzamanlı iki yazım aynı eski kümeyi görürse ikisi de kontrolü geçer ve birleşim sınırı aşar.
 *
 * Determinizm: repository dekoratörü `listForScheme` okumasından SONRA bir bariyerde bekler (2 taraf ya da 1 s).
 *  - Kilitsiz (bugün): iki tx de okur, bariyer hemen açılır, ikisi de yazar → sınır aşılır.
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
