import { InternalError, uuidv7 } from '@orbit/core';
import type { RequestContext } from '@orbit/contracts';
import { tenantTxStub } from '@orbit/db/testing';
import { describe, expect, it } from 'vitest';

import { authzCtx, commandCtx } from '../../../src/application/context.js';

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
