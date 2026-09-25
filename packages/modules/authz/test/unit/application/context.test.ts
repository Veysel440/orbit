import { InternalError, uuidv7 } from '@orbit/core';
import type { RequestContext } from '@orbit/contracts';
import { tenantTxStub } from '@orbit/db/testing';
import { describe, expect, it } from 'vitest';

import { authzCtx, authzReadCtx, commandCtx } from '../../../src/application/context.js';
import * as testing from '../../../src/testing/index.js';

/**
 * A1 review (security MEDIUM-2): tenant id'nin tek doğruluk kaynağı tutamak. Repository filtreyi tutamaktan,
 * yazımları/cache anahtarlarını `ctx.tenantId`'den alır; ikisi ayrışırsa cache zehirlenir ve insert'lerin tek hattı
 * kalır → bağlam kurulurken eşitlik zorunlu, değer tutamaktan.
 */
function request(tenantId: string): RequestContext {
  return {
    tenantId,
    tenantSlug: 'acme',
    requestId: 'req-1',
    actor: { userId: uuidv7(), kind: 'user' },
    membership: { status: 'active', isTenantAdmin: false },
  } as RequestContext;
}

describe('authz context: tenant id single source', () => {
  it('commandCtx takes tenantId from the handle', () => {
    const tenantId = uuidv7();
    const ctx = commandCtx(request(tenantId.toUpperCase()), tenantTxStub(tenantId));
    expect(ctx.tenantId).toBe(tenantId);
  });

  it('commandCtx refuses a request context whose tenant differs from the handle (InternalError)', () => {
    const build = (): unknown => commandCtx(request(uuidv7()), tenantTxStub(uuidv7()));
    expect(build).toThrow(InternalError);
  });

  it('authzCtx(tx) derives the tenant from the handle; an explicit different tenant is refused', () => {
    const tenantId = uuidv7();
    expect(authzCtx(tenantTxStub(tenantId))).toMatchObject({ tenantId });
    expect(() => authzCtx(tenantTxStub(tenantId), uuidv7())).toThrow(InternalError);
  });
});

/**
 * A3 · K-20 (BL-124/BL-144): tembel okuma bağlamı. Tutamak yalnızca `withTx` içinde açılır; bağlamın tenant'ı
 * kanonik (küçük harf) ve açılan tutamağın tenant'ıyla aynı olmak zorunda (aksi → InternalError, cache zehirlenmesi).
 */
describe('authzReadCtx: lazy read context (K-20)', () => {
  it('canonicalizes the tenant id to lower case', () => {
    // Arrange
    const tenantId = uuidv7();

    // Act
    const ctx = authzReadCtx(tenantId.toUpperCase(), (fn) => fn(tenantTxStub(tenantId)));

    // Assert
    expect(ctx.tenantId).toBe(tenantId);
  });

  it('withTx hands the opened handle to the callback and returns its result', async () => {
    // Arrange
    const tenantId = uuidv7();
    const seen: string[] = [];
    const ctx = authzReadCtx(tenantId, (fn) => fn(tenantTxStub(tenantId)));

    // Act
    const result = await ctx.withTx(async (tx) => {
      seen.push(tx.tenantId);
      return 42;
    });

    // Assert
    expect(result).toBe(42);
    expect(seen).toEqual([tenantId]);
  });

  it('withTx refuses a handle whose tenant differs from the context (InternalError)', async () => {
    // Arrange
    const ctx = authzReadCtx(uuidv7(), (fn) => fn(tenantTxStub(uuidv7())));

    // Act
    const run = ctx.withTx(async () => 'leaked');

    // Assert
    await expect(run).rejects.toBeInstanceOf(InternalError);
  });

  it('building the context opens no tx', () => {
    // Arrange
    let opened = 0;

    // Act
    authzReadCtx(uuidv7(), (fn) => {
      opened += 1;
      return fn(tenantTxStub(uuidv7()));
    });

    // Assert
    expect(opened).toBe(0);
  });

  it('@orbit/authz/testing re-exports authzReadCtx', () => {
    // Act
    const exported = (testing as Record<string, unknown>).authzReadCtx;

    // Assert
    expect(typeof exported).toBe('function');
    expect(exported).toBe(authzReadCtx);
  });
});
