import cookie from '@fastify/cookie';
import { registerAuthzRoutes, type AuthzModule } from '@orbit/authz';
import { systemClock, uuidv7, type Clock } from '@orbit/core';
import type { DbConnection } from '@orbit/db';
import { registerIdentityRoutes, type CookieSettings, type IdentityModule } from '@orbit/identity';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

import { authenticate } from './plugins/authenticate.js';
import { errorMapper } from './plugins/error-mapper.js';
import { rateLimit, type RateLimitOptions } from './plugins/rate-limit.js';
import { tenantContext } from './plugins/tenant-context.js';
import { healthRoutes } from './routes/health.js';

export interface AppDeps {
  db: DbConnection;
  identity: IdentityModule;
  authz: AuthzModule;
  cookies: CookieSettings;
  trustProxy?: boolean | string[];
  /** ADR-0006; verilmezse plugin kaydedilmez (yalnızca test/duman). server.ts her zaman verir. */
  rateLimit?: Omit<RateLimitOptions, 'clock'>;
}

export interface BuildAppOptions {
  logger?: FastifyServerOptions['logger'];
  /** Hazır pino örneği (server.ts: modüllerle paylaşılır); `logger` ile birlikte verilmez. */
  loggerInstance?: FastifyServerOptions['loggerInstance'];
  clock?: Clock;
  version?: string;
  /** Verilmezse yalnızca /health (DB'siz duman testi). Üretimde server.ts her zaman verir. */
  deps?: AppDeps;
}

export const API_VERSION = process.env['npm_package_version'] ?? '0.0.0';

/**
 * Composition root. Sıra (M7 request pipeline'ı, docs/modules/M7-identity.plan.md §9.1 + M7-P4):
 *   1. error-mapper  2. cookie  3. authenticate (onRequest)  4. rate-limit (onRequest; aktör bilinir, ADR-0006)
 *   5. tenantContext (preHandler)  6. modül router'ları
 *      (identity: /auth/*, /me*, /tenant, /members, /groups, /service-accounts · authz: /permissions,
 *       /project-roles, /permission-schemes, /projects/:idOrKey/*, /me/browsable-projects)
 *
 * Test'te `buildApp({ logger: false })` + `app.inject()` ile HTTP'siz çağrılır.
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const clock = options.clock ?? systemClock;
  const startedAt = clock.now();

  const app = Fastify({
    ...(options.loggerInstance
      ? { loggerInstance: options.loggerInstance }
      : { logger: options.logger ?? false }),
    // request id: uuidv7 (zaman sıralı) — log, audit ve outbox event'lerinde aynı id taşınır (docs/plan.md 8.3)
    genReqId: () => uuidv7(),
    // istemciden gelen header'a güvenilmez (log injection); her istek kendi id'sini alır, yanıtta döner
    requestIdHeader: false,
    trustProxy: options.deps?.trustProxy ?? false,
  });

  await app.register(errorMapper);
  await app.register(healthRoutes, { clock, version: options.version ?? API_VERSION, startedAt });

  if (options.deps) {
    const { db, identity, authz, cookies } = options.deps;
    await app.register(cookie);
    await app.register(authenticate, { db, identity, cookies, clock });
    if (options.deps.rateLimit) {
      await app.register(rateLimit, { ...options.deps.rateLimit, clock });
    }
    await app.register(tenantContext, { identity });
    await registerIdentityRoutes(app, { db, identity, cookies });
    await registerAuthzRoutes(app, { db, authz });
  }

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', String(request.id));
  });

  return app;
}
