import { InternalError, uuidv7 } from '@orbit/core';
import type { RequestContext } from '@orbit/contracts';
import { tenantTxStub } from '@orbit/db/testing';
import { describe, expect, it } from 'vitest';

import { commandCtx } from '../../src/application/context.js';

/**
 * A1 review (security MEDIUM-2): tenant id'nin tek doğruluk kaynağı tutamak. İstek bağlamı başka tenant'ı
 * söylüyorsa komut bağlamı kurulmaz — filtre (tutamak) ile yazım/cursor/token (ctx.tenantId) ayrışamaz.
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

describe('commandCtx: tenant id single source (identity)', () => {
  it('takes tenantId from the handle', () => {
    const tenantId = uuidv7();
    const ctx = commandCtx(request(tenantId.toUpperCase()), tenantTxStub(tenantId));
    expect(ctx.tenantId).toBe(tenantId);
  });

  it('refuses a request context whose tenant differs from the handle (InternalError)', () => {
    const build = (): unknown => commandCtx(request(uuidv7()), tenantTxStub(uuidv7()));
    expect(build).toThrow(InternalError);
  });
});
