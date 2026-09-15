import { ForbiddenError, UnauthorizedError, type Clock } from '@orbit/core';
import type { DbConnection } from '@orbit/db';
import {
  CSRF_HEADER_NAME,
  CSRF_HEADER_VALUE,
  clearSessionCookieOptions,
  parseBearer,
  sessionCookieName,
  type CookieSettings,
  type IdentityModule,
} from '@orbit/identity';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';

export interface AuthenticateOptions {
  db: DbConnection;
  identity: IdentityModule;
  cookies: CookieSettings;
  clock: Clock;
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Pipeline adım 3 (M7): kimlik bilgisi → `request.auth`. Route `config.auth`:
 *   'public' → atla · 'authenticated' | 'member' (varsayılan) → kimlik şart (401).
 * Çerezle gelen mutasyon isteklerinde `X-Requested-With: orbit` zorunlu (CSRF tabanı, plan K8).
 * Kayan `last_seen_at` dokunması yanıt gönderildikten sonra (auth tx'inin dışında).
 */
async function authenticatePlugin(
  app: FastifyInstance,
  options: AuthenticateOptions,
): Promise<void> {
  const cookieName = sessionCookieName(options.cookies);

  app.addHook('onRequest', async (request, reply) => {
    // bilinmeyen route: 404 handler'ı kimlik istemez (route'un varlığı sır değil)
    if (request.is404) return;
    const level = request.routeOptions.config.auth ?? 'member';
    if (level === 'public' || request.method === 'OPTIONS') return;

    const result = await options.identity.auth.authenticate(
      options.db,
      {
        bearer: parseBearer(request.headers.authorization) ?? undefined,
        cookie: request.cookies[cookieName],
      },
      options.clock.now(),
    );

    if (!result.state) {
      if (result.clearCookie)
        reply.clearCookie(cookieName, clearSessionCookieOptions(options.cookies));
      throw new UnauthorizedError();
    }

    if (result.state.kind === 'session' && MUTATING.has(request.method)) {
      const header = request.headers[CSRF_HEADER_NAME];
      if (header !== CSRF_HEADER_VALUE) {
        throw new ForbiddenError(
          `Çerezli mutasyon isteği ${CSRF_HEADER_NAME}: ${CSRF_HEADER_VALUE} başlığı gerektirir`,
          {
            details: { reason: 'CSRF_HEADER_REQUIRED' },
          },
        );
      }
    }

    request.auth = result.state;
    if (result.touch) {
      const touch = result.touch;
      request.raw.once('close', () => {
        touch().catch((error) => request.log.warn({ err: error }, 'session touch failed'));
      });
    }
  });
}

export const authenticate = fp(authenticatePlugin, { name: 'authenticate' });
