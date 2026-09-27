import { InternalError, uuidv7 } from '@orbit/core';
import type { TenantTx } from '@orbit/db';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { authzReadCtx, type AuthzReadCtx } from '../../../src/index.js';
import { fakeTx } from '../../../src/testing/index.js';
import { createHarness } from '../helpers.js';

/**
 * A3 · BG-05 (security LOW) + arch MINOR-2 — loader bağlam bütünlüğü.
 *  (a) `load` / `loadBrowsable` bir `AuthzCtx` alırsa GİRİŞTE `tenantOfHandle(ctx.tx, ctx.tenantId)`: literal
 *      `{ tx: <B tutamağı>, tenantId: A }` → `InternalError`; L1'e / cache'e / port'lara hiçbir şey dokunmaz
 *      (anahtar A'dan, veri B'den gelip L1'i zehirleyemez; sıcak L1 de bu bağlamla servis edilmez).
 *  (b) `AuthzReadCtx` opak marka taşır; yalnızca `authzReadCtx()` üretir. Literal `{ tenantId, withTx }` read ctx
 *      sayılmaz → `tx` yok → TypeError/InternalError; `withTx` çağrılmaz, L2'ye sessizce yazılmaz.
 */

const isRefusal = (error: unknown): boolean =>
  error instanceof InternalError || error instanceof TypeError;

describe('loader refuses an AuthzCtx whose handle belongs to another tenant (BG-05)', () => {
  it('a cold load with { tx: B, tenantId: A } throws InternalError before any cache call, and the next correct load is a miss', async () => {
    // Arrange
    const h = createHarness();
    const forged = { tx: fakeTx(uuidv7()), tenantId: h.world.tenantId };

    // Act
    const run = h.authz.loader.load(forged, h.world.users.bob, h.world.projects.P2.id);

    // Assert
    await expect(run).rejects.toBeInstanceOf(InternalError);
    expect(h.cacheCalls).toEqual([]);
    await h.authz.loader.load(h.ctx(), h.world.users.bob, h.world.projects.P2.id);
    expect(h.authz.loader.stats).toMatchObject({ l1Hits: 0, misses: 1 });
  });

  it('a warm L1 entry of tenant A is not served to a context carrying tenant B’s handle (InternalError)', async () => {
    // Arrange
    const h = createHarness();
    await h.authz.loader.load(h.ctx(), h.world.users.bob, h.world.projects.P2.id);
    const forged = { tx: fakeTx(uuidv7()), tenantId: h.world.tenantId };

    // Act
    const run = h.authz.loader.load(forged, h.world.users.bob, h.world.projects.P2.id);

    // Assert
    await expect(run).rejects.toBeInstanceOf(InternalError);
  });

  it('a cold loadBrowsable with { tx: B, tenantId: A } throws InternalError and does not poison A’s L1 entry', async () => {
    // Arrange
    const h = createHarness();
    const forged = { tx: fakeTx(uuidv7()), tenantId: h.world.tenantId };

    // Act
    const run = h.authz.loader.loadBrowsable(forged, h.world.users.bob);

    // Assert
    await expect(run).rejects.toBeInstanceOf(InternalError);
    const correct = await h.authz.loader.loadBrowsable(h.ctx(), h.world.users.bob);
    expect(correct).toEqual({
      all: false,
      projectIds: [h.world.projects.P1.id, h.world.projects.P2.id].sort(),
    });
    expect(h.authz.loader.stats).toMatchObject({ l1Hits: 0, misses: 1 });
  });

  it('can() with { tx: B, tenantId: A } throws InternalError even when A’s entry is warm in L1', async () => {
    // Arrange
    const h = createHarness();
    const bob = h.actor('bob');
    const scope = { projectId: h.world.projects.P2.id };
    await h.authz.can(h.ctx(), bob, 'project.browse', scope);
    const forged = { tx: fakeTx(uuidv7()), tenantId: h.world.tenantId };

    // Act
    const run = h.authz.can(forged, bob, 'project.browse', scope);

    // Assert
    await expect(run).rejects.toBeInstanceOf(InternalError);
  });
});

describe('AuthzReadCtx is branded: only authzReadCtx() builds one (arch MINOR-2)', () => {
  it('a hand-written { tenantId, withTx } object is not assignable to AuthzReadCtx (type lock)', () => {
    const withTx = <T>(fn: (tx: TenantTx) => Promise<T>): Promise<T> => fn(fakeTx(uuidv7()));
    // @ts-expect-error — marka yok: literal read ctx derlenmez
    const literal: AuthzReadCtx = { tenantId: uuidv7(), withTx };
    expectTypeOf(authzReadCtx(uuidv7(), withTx)).toEqualTypeOf<AuthzReadCtx>();
    expect(typeof literal.withTx).toBe('function');
  });

  it('load with a literal { tenantId, withTx } is refused: withTx is never called and nothing is written to L2', async () => {
    // Arrange
    const h = createHarness();
    let opened = 0;
    const literal = {
      tenantId: h.world.tenantId,
      withTx: <T>(fn: (tx: TenantTx) => Promise<T>): Promise<T> => {
        opened += 1;
        return fn(fakeTx(h.world.tenantId));
      },
    };

    // Act
    const outcome = await h.authz.loader
      .load(literal as unknown as AuthzReadCtx, h.world.users.bob, h.world.projects.P2.id)
      .then(
        () => 'resolved',
        (error: unknown) => (isRefusal(error) ? 'refused' : error),
      );

    // Assert
    expect(outcome).toBe('refused');
    expect(opened).toBe(0);
    expect({ setIfAbsent: h.countCalls('setIfAbsent'), set: h.countCalls('set') }).toEqual({
      setIfAbsent: 0,
      set: 0,
    });
  });

  it('loadBrowsable with a literal { tenantId, withTx } is refused and writes nothing to L2', async () => {
    // Arrange
    const h = createHarness();
    const literal = {
      tenantId: h.world.tenantId,
      withTx: <T>(fn: (tx: TenantTx) => Promise<T>): Promise<T> => fn(fakeTx(h.world.tenantId)),
    };

    // Act
    const outcome = await h.authz.loader
      .loadBrowsable(literal as unknown as AuthzReadCtx, h.world.users.bob)
      .then(
        () => 'resolved',
        (error: unknown) => (isRefusal(error) ? 'refused' : error),
      );

    // Assert
    expect(outcome).toBe('refused');
    expect({ setIfAbsent: h.countCalls('setIfAbsent'), set: h.countCalls('set') }).toEqual({
      setIfAbsent: 0,
      set: 0,
    });
  });

  it('positive control: a context built by authzReadCtx() is a read ctx (miss fills L2 after the tx)', async () => {
    // Arrange
    const h = createHarness();
    const read = h.readCtx();

    // Act
    await h.authz.loader.load(read.ctx, h.world.users.bob, h.world.projects.P2.id);

    // Assert
    expect(read.tx).toEqual({ opened: 1, closed: 1 });
    expect(h.countCalls('set')).toBe(1);
  });
});

// A6b security delta (öneri): `inTx` eager dalı bağlamı doğrulamadan geçiriyordu — `txCtx.tenantId` okuyan gelecekteki
// bir çağıran iddiayı okurdu. Sözleşme: eager bağlam da tutamakla doğrulanır (`authzCtx` → `tenantOfHandle`).
describe('inTx validates an eager AuthzCtx against its handle (A6b security delta)', () => {
  it('resolveProjectId(key) with { tx: B, tenantId: A } throws InternalError instead of querying B’s handle', async () => {
    // Arrange
    const h = createHarness();
    const forged = { tx: fakeTx(uuidv7()), tenantId: h.world.tenantId };

    // Act
    const run = h.authz.projectAuthz.resolveProjectId(forged, 'P1');

    // Assert
    await expect(run).rejects.toBeInstanceOf(InternalError);
  });
});
