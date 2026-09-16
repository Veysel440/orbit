import type { Clock } from '@orbit/core';
import type { FastifyInstance } from 'fastify';

export interface HealthRouteOptions {
  clock: Clock;
  /** Uygulama sürümü (package.json / git sha) — ops görünürlüğü için. */
  version: string;
  startedAt: Date;
}

export interface HealthResponse {
  status: 'ok';
  service: 'api';
  version: string;
  uptimeSeconds: number;
  timestamp: string;
}

/**
 * Liveness endpoint'i. DB/Redis'e dokunmaz (readiness P0.2'de `/health/ready` olarak ayrı gelir:
 * db.ping + redis ping). Tenant bağlamı gerektirmez; rate limit dışı (orkestratör probe'u, ADR-0006 §3).
 */
export async function healthRoutes(
  app: FastifyInstance,
  options: HealthRouteOptions,
): Promise<void> {
  app.get(
    '/health',
    { config: { auth: 'public', rateLimit: false } },
    async (): Promise<HealthResponse> => {
      const now = options.clock.now();
      return {
        status: 'ok',
        service: 'api',
        version: options.version,
        uptimeSeconds: Math.max(
          0,
          Math.round((now.getTime() - options.startedAt.getTime()) / 1000),
        ),
        timestamp: now.toISOString(),
      };
    },
  );
}
