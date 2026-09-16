import { UnauthorizedError } from '@orbit/core';
import type { RateLimitRouteConfig, RequestContext } from '@orbit/contracts';
import type { FastifyRequest } from 'fastify';

import type { AuthState } from '../application/auth/types.js';

/**
 * Route auth seviyeleri (plan §9.1):
 *  - `public`        : authenticate/tenantContext atlanır (/health, /auth/oidc/*, /auth/dev/login)
 *  - `authenticated` : yalnızca kimlik (askıdaki üye de) — /auth/logout, /me, /me/sessions*
 *  - `member`        : varsayılan; aktif üyelik şart → request.ctx
 */
export type RouteAuth = 'public' | 'authenticated' | 'member';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthState;
    ctx?: RequestContext;
  }
  interface FastifyContextConfig {
    auth?: RouteAuth;
    /** Rate limit grubu etiketi (ADR-0006 §3; apps/api plugin'i okur). */
    rateLimit?: RateLimitRouteConfig;
  }
}

export function requireAuth(request: FastifyRequest): AuthState {
  if (!request.auth) throw new UnauthorizedError();
  return request.auth;
}

export function requireCtx(request: FastifyRequest): RequestContext {
  if (!request.ctx) throw new UnauthorizedError();
  return request.ctx;
}
