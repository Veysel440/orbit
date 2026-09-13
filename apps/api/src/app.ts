import { systemClock, uuidv7, type Clock } from '@orbit/core';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

import { errorMapper } from './plugins/error-mapper.js';
import { healthRoutes } from './routes/health.js';

export interface BuildAppOptions {
  logger?: FastifyServerOptions['logger'];
  clock?: Clock;
  version?: string;
}

export const API_VERSION = process.env['npm_package_version'] ?? '0.0.0';

/**
 * Composition root. Sıra (M7 request pipeline'ı için ayrılmış yerler):
 *   1. error-mapper  2. authenticate (Faz 1)  3. tenantContext (Faz 1)  4. modül router'ları
 *
 * Test'te `buildApp({ logger: false })` + `app.inject()` ile HTTP'siz çağrılır.
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const clock = options.clock ?? systemClock;
  const startedAt = clock.now();

  const app = Fastify({
    logger: options.logger ?? false,
    // request id: uuidv7 (zaman sıralı) — log, audit ve outbox event'lerinde aynı id taşınır (docs/plan.md 8.3)
    genReqId: () => uuidv7(),
    // istemciden gelen header'a güvenilmez (log injection); her istek kendi id'sini alır, yanıtta döner
    requestIdHeader: false,
    trustProxy: false,
  });

  await app.register(errorMapper);
  await app.register(healthRoutes, { clock, version: options.version ?? API_VERSION, startedAt });

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', String(request.id));
  });

  return app;
}
