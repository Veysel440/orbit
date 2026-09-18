import { UnauthorizedError } from '@orbit/core';
import type { IdentityModule } from '@orbit/identity';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';

import { isPreflightPassthrough } from './hardening.js';

export interface TenantContextOptions {
  identity: IdentityModule;
}

/**
 * Pipeline adım 4 (M7): `member` seviyesinde `request.auth` → `request.ctx` (RequestContext).
 * Askıdaki üye → 403 MEMBERSHIP_SUSPENDED; silinmiş tenant → 403 TENANT_UNAVAILABLE.
 * `authenticated` seviyesinde (logout, /me) atlanır; route handler'ları `db.tenant(request.ctx, …)` açar.
 */
async function tenantContextPlugin(
  app: FastifyInstance,
  options: TenantContextOptions,
): Promise<void> {
  app.addHook('preHandler', async (request) => {
    if (isPreflightPassthrough(request)) return;
    const level = request.routeOptions.config.auth ?? 'member';
    if (level !== 'member') return;
    if (!request.auth) throw new UnauthorizedError();
    request.ctx = options.identity.auth.resolveContext(request.auth, String(request.id));
  });
}

export const tenantContext = fp(tenantContextPlugin, {
  name: 'tenant-context',
  dependencies: ['authenticate'],
});
