import { InternalError, uuidv7 } from '@orbit/core';
import type { TenantTx } from '@orbit/db';
import { describe, expect, it } from 'vitest';

import {
  authzReadCtx,
  cacheKeys,
  type AuthzReadCtx,
  type EffectiveRules,
} from '../../../src/index.js';
import { effectiveRulesFor, fakeTx, type AuthzRepository } from '../../../src/testing/index.js';
import { createHarness, spyWithTx, type Harness } from '../helpers.js';

/**
 * A6b · BG-28 — okuma bağlamı taklit edilemez.
 *
 * Bugün `AuthzReadCtx` markası enumerable sembol özelliği, nesne dondurulmamış, `isReadCtx = READ_CTX in ctx`:
 *  - `{ ...readCtxA, tenantId: B }` markayı taşır → read ctx sayılır; loader cache anahtarının tenant'ını nesne
 *    alanından okur → B'nin L2 girdisi A'nın runner'ıyla servis edilir (hit), miss'te A'nın tx'i açılır.
 *  - `ctx.tenantId = B` mutasyonu etkili.
 * Sözleşme (düzeltme): modül içi `WeakMap` kaydı (ctx → kanonik tenant); `authzReadCtx()` dondurulmuş nesne döner;
 * `isReadCtx` = kayıtta mı; loader ve `inTx` tenant'ı kayıttan okur. Kopya / el yazımı nesne read ctx DEĞİLDİR →
 * `InternalError` (tx taşımayan bağlam), `withTx` açılmaz, B'nin cache anahtarına dokunulmaz.
 */

const keys = cacheKeys('test:authz');

const isRefusal = (error: unknown): boolean =>
  error instanceof InternalError || error instanceof TypeError;

type Outcome = 'refused' | { resolved: unknown } | { unexpected: unknown };

function settle(run: Promise<unknown>): Promise<Outcome> {
  return run.then(
    (value) => ({ resolved: value }),
    (error: unknown) => (isRefusal(error) ? 'refused' : { unexpected: error }),
  );
}

/** Loader'ın dokunduğu cache anahtarlarından verilen tenant'ı içerenler. */
function keysTouching(h: Harness, tenantId: string): string[] {
  return h.cacheCalls.map((call) => call.key).filter((key) => key.includes(tenantId));
}

function writesOf(h: Harness): { setIfAbsent: number; set: number } {
  return { setIfAbsent: h.countCalls('setIfAbsent'), set: h.countCalls('set') };
}

/** B'nin L2'sinde gen'leri eşleşen geçerli bir etkin-kural girdisi (hit yolu için). */
async function seedForeignEffective(
  h: Harness,
  tenantB: string,
  userId: string,
  projectId: string,
  entry: EffectiveRules,
): Promise<void> {
  await h.cache.set(keys.genTenant(tenantB), 'gt-b', 86_400);
  await h.cache.set(keys.genUser(tenantB, userId), 'gu-b', 86_400);
  await h.cache.set(keys.genProject(tenantB, projectId), 'gp-b', 86_400);
  await h.cache.set(
    keys.effective(tenantB, userId, projectId),
    JSON.stringify({ gens: { t: 'gt-b', u: 'gu-b', p: 'gp-b' }, entry }),
    300,
  );
}

/** B'nin L2'sinde gen'leri eşleşen geçerli bir browse girdisi. */
async function seedForeignBrowse(h: Harness, tenantB: string, userId: string): Promise<void> {
  await h.cache.set(keys.genTenant(tenantB), 'gt-b', 86_400);
  await h.cache.set(keys.genUser(tenantB, userId), 'gu-b', 86_400);
  await h.cache.set(keys.genBrowse(tenantB), 'gb-b', 86_400);
  await h.cache.set(
    keys.browse(tenantB, userId),
    JSON.stringify({ gens: { t: 'gt-b', u: 'gu-b', b: 'gb-b' }, result: { all: true } }),
    300,
  );
}

/** B'nin tenant admin girdisi: A'nın bob'una sızarsa her izin açılır. */
const FOREIGN_ADMIN: EffectiveRules = {
  membership: 'active',
  isTenantAdmin: true,
  schemeId: null,
  isLead: false,
  rules: [],
};

describe('authzReadCtx() returns an immutable context (BG-28)', () => {
  it('the context built by authzReadCtx() is frozen', () => {
    // Arrange
    const withTx = <T>(fn: (tx: TenantTx) => Promise<T>): Promise<T> => fn(fakeTx(uuidv7()));

    // Act
    const ctx = authzReadCtx(uuidv7(), withTx);

    // Assert
    expect(Object.isFrozen(ctx)).toBe(true);
  });

  it('assigning tenantId on a read ctx throws TypeError, and the next load still uses tenant A’s keys only', async () => {
    // Arrange
    const h = createHarness();
    const tenantA = h.world.tenantId;
    const tenantB = uuidv7();
    const bob = h.world.users.bob;
    const p2 = h.world.projects.P2.id;
    const read = h.readCtx();

    // Act
    const mutate = (): void => {
      (read.ctx as { tenantId: string }).tenantId = tenantB;
    };

    // Assert
    expect(mutate).toThrow(TypeError);
    await h.authz.loader.load(read.ctx, bob, p2);
    expect(read.ctx.tenantId).toBe(tenantA);
    expect(keysTouching(h, tenantB)).toEqual([]);
    expect(keysTouching(h, tenantA)).toContain(keys.effective(tenantA, bob, p2));
  });
});

describe('a spread copy of a read ctx is not a read ctx (BG-28)', () => {
  it('load with { ...readCtxA, tenantId: B } is refused: withTx is never opened and no cache key of B is touched', async () => {
    // Arrange
    const h = createHarness();
    const tenantB = uuidv7();
    const read = h.readCtx();
    const forged = { ...read.ctx, tenantId: tenantB } as AuthzReadCtx;

    // Act
    const outcome = await settle(
      h.authz.loader.load(forged, h.world.users.bob, h.world.projects.P2.id),
    );

    // Assert
    expect(outcome).toBe('refused');
    expect(read.tx.opened).toBe(0);
    expect(keysTouching(h, tenantB)).toEqual([]);
    expect(writesOf(h)).toEqual({ setIfAbsent: 0, set: 0 });
  });

  it('loadBrowsable with { ...readCtxA, tenantId: B } is refused: withTx is never opened and no cache key of B is touched', async () => {
    // Arrange
    const h = createHarness();
    const tenantB = uuidv7();
    const read = h.readCtx();
    const forged = { ...read.ctx, tenantId: tenantB } as AuthzReadCtx;

    // Act
    const outcome = await settle(h.authz.loader.loadBrowsable(forged, h.world.users.bob));

    // Assert
    expect(outcome).toBe('refused');
    expect(read.tx.opened).toBe(0);
    expect(keysTouching(h, tenantB)).toEqual([]);
    expect(writesOf(h)).toEqual({ setIfAbsent: 0, set: 0 });
  });

  it('load with { ...readCtxA, tenantId: B } does not serve B’s warm L2 entry (hit path) — refused without a tx', async () => {
    // Arrange
    const h = createHarness();
    const tenantB = uuidv7();
    const bob = h.world.users.bob;
    const p2 = h.world.projects.P2.id;
    await seedForeignEffective(h, tenantB, bob, p2, FOREIGN_ADMIN);
    const read = h.readCtx();
    const forged = { ...read.ctx, tenantId: tenantB } as AuthzReadCtx;

    // Act
    const outcome = await settle(h.authz.loader.load(forged, bob, p2));

    // Assert
    expect(outcome).toBe('refused');
    expect(read.tx.opened).toBe(0);
    expect(keysTouching(h, tenantB)).toEqual([]);
  });

  it('loadBrowsable with { ...readCtxA, tenantId: B } does not serve B’s warm browse entry (hit path) — refused without a tx', async () => {
    // Arrange
    const h = createHarness();
    const tenantB = uuidv7();
    const bob = h.world.users.bob;
    await seedForeignBrowse(h, tenantB, bob);
    const read = h.readCtx();
    const forged = { ...read.ctx, tenantId: tenantB } as AuthzReadCtx;

    // Act
    const outcome = await settle(h.authz.loader.loadBrowsable(forged, bob));

    // Assert
    expect(outcome).toBe('refused');
    expect(read.tx.opened).toBe(0);
    expect(keysTouching(h, tenantB)).toEqual([]);
  });

  it('a same-tenant spread { ...readCtxA } is not a read ctx either: load is refused, no tx, nothing written to L2', async () => {
    // Arrange
    const h = createHarness();
    const read = h.readCtx();
    const copy = { ...read.ctx } as AuthzReadCtx;

    // Act
    const outcome = await settle(
      h.authz.loader.load(copy, h.world.users.bob, h.world.projects.P2.id),
    );

    // Assert
    expect(outcome).toBe('refused');
    expect(read.tx.opened).toBe(0);
    expect(writesOf(h)).toEqual({ setIfAbsent: 0, set: 0 });
  });

  it('inTx path: resolveProjectId(key) with { ...readCtxA, tenantId: B } is refused before any tx is opened', async () => {
    // Arrange
    const h = createHarness();
    const read = h.readCtx();
    const forged = { ...read.ctx, tenantId: uuidv7() } as AuthzReadCtx;

    // Act
    const outcome = await settle(h.authz.projectAuthz.resolveProjectId(forged, 'P1'));

    // Assert
    expect(outcome).toBe('refused');
    expect(read.tx.opened).toBe(0);
  });

  // A6b review (security öneri): marka prototip zinciriyle ya da sarmalayıcıyla devralınmaz. Eski `READ_CTX in ctx`
  // kontrolü ikisini de read ctx sayardı (`in` prototipe ve Proxy `has`'ına bakar); kayıt yalnızca nesnenin kendisidir.
  it.each<[string, (ctx: AuthzReadCtx) => AuthzReadCtx]>([
    ['Object.create(readCtxA)', (ctx) => Object.create(ctx) as AuthzReadCtx],
    ['new Proxy(readCtxA, {})', (ctx) => new Proxy(ctx, {})],
  ])(
    'load with %s is refused: withTx is never opened and nothing is written to L2',
    async (_, derive) => {
      // Arrange
      const h = createHarness();
      const read = h.readCtx();

      // Act
      const outcome = await settle(
        h.authz.loader.load(derive(read.ctx), h.world.users.bob, h.world.projects.P2.id),
      );

      // Assert
      expect(outcome).toBe('refused');
      expect(read.tx.opened).toBe(0);
      expect(writesOf(h)).toEqual({ setIfAbsent: 0, set: 0 });
    },
  );
});

describe('positive controls: a context built by authzReadCtx() keeps working (BG-28)', () => {
  it('a read ctx built with an UPPER-case tenant id works on the read path: miss opens one tx, fills L2, every key is lower case', async () => {
    // Arrange
    const h = createHarness();
    const tenantA = h.world.tenantId;
    expect(tenantA.toUpperCase()).not.toBe(tenantA); // ön koşul: harf varyantı gerçekten farklı
    const { spy, withTx } = spyWithTx(tenantA, h.events);
    const ctx = authzReadCtx(tenantA.toUpperCase(), withTx);

    // Act
    const entry = await h.authz.loader.load(ctx, h.world.users.bob, h.world.projects.P2.id);

    // Assert
    expect(entry).toEqual(effectiveRulesFor(h.world, 'bob', 'P2'));
    expect(spy).toEqual({ opened: 1, closed: 1 });
    expect(h.countCalls('set')).toBe(1);
    const touched = h.cacheCalls.map((call) => call.key);
    expect(touched.filter((key) => key !== key.toLowerCase())).toEqual([]);
    expect(touched).toContain(keys.effective(tenantA, h.world.users.bob, h.world.projects.P2.id));
  });

  it('inTx path: resolveProjectId(key) on a genuine read ctx opens one tx and resolves the project', async () => {
    // Arrange
    const h = createHarness();
    const read = h.readCtx();

    // Act
    const projectId = await h.authz.projectAuthz.resolveProjectId(read.ctx, 'P1');

    // Assert
    expect(projectId).toBe(h.world.projects.P1.id);
    expect(read.tx).toEqual({ opened: 1, closed: 1 });
  });
});

/**
 * A6a notu (mimari delta NIT-4): `withCanonicalUuidArgs` id anahtarı değişen argüman nesnesini KOPYALAR → WeakMap
 * markalı bir read ctx fake'e ulaşırsa markasını kaybeder. Sözleşme: read ctx repository'ye hiç ulaşmaz; repo'ya
 * `inTx`'in tutamaktan kurduğu `AuthzCtx` (tx + kanonik tenant) gider. Koruyucu test (bugün de yeşil olmalı).
 */
describe('the repository never receives a read ctx (guard for BG-28 × withCanonicalUuidArgs)', () => {
  /** Her repo metodunun ilk argümanını (ctx) kaydeden dekoratör. */
  function recordingCtx(seen: unknown[]) {
    return (inner: AuthzRepository): AuthzRepository => {
      const wrapped: Record<string, Record<string, unknown>> = {};
      for (const [namespace, methods] of Object.entries(inner) as Array<[string, object]>) {
        wrapped[namespace] = Object.fromEntries(
          Object.entries(methods as Record<string, (...args: unknown[]) => unknown>).map(
            ([name, method]) => [
              name,
              (...args: unknown[]) => {
                seen.push(args[0]);
                return method(...args);
              },
            ],
          ),
        );
      }
      return wrapped as unknown as AuthzRepository;
    };
  }

  const shapeOf = (ctx: unknown, readCtx: AuthzReadCtx) => {
    const value = ctx as { tx?: TenantTx; tenantId?: string };
    return {
      isReadCtx: ctx === readCtx,
      hasWithTx: typeof ctx === 'object' && ctx !== null && 'withTx' in ctx,
      txTenant: value.tx?.tenantId,
      tenantId: value.tenantId,
    };
  };

  it('load and loadBrowsable on a read ctx (UPPER-case tenant) hand the repository only tx-carrying AuthzCtx objects with the canonical tenant', async () => {
    // Arrange
    const seen: unknown[] = [];
    const h = createHarness({ wrapRepo: recordingCtx(seen) });
    const tenantA = h.world.tenantId;
    const { withTx } = spyWithTx(tenantA, h.events);
    const readCtx = authzReadCtx(tenantA.toUpperCase(), withTx);

    // Act
    await h.authz.loader.load(readCtx, h.world.users.bob, h.world.projects.P2.id);
    await h.authz.loader.loadBrowsable(readCtx, h.world.users.bob);

    // Assert
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.map((ctx) => shapeOf(ctx, readCtx))).toEqual(
      seen.map(() => ({
        isReadCtx: false,
        hasWithTx: false,
        txTenant: tenantA,
        tenantId: tenantA,
      })),
    );
  });
});
