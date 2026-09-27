import { CSRF_HEADER_NAME } from '@orbit/contracts';
import { ForbiddenError, UnauthorizedError, type Clock } from '@orbit/core';
import type { DbConnection } from '@orbit/db';
import {
  clearSessionCookieOptions,
  parseBearer,
  sessionCookieName,
  type CookieSettings,
  type IdentityModule,
} from '@orbit/identity';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';

import { isPreflightPassthrough } from './pipeline.js';

export interface AuthenticateOptions {
  db: DbConnection;
  identity: IdentityModule;
  cookies: CookieSettings;
  clock: Clock;
}

/**
 * CSRF (ADR-0005 E1/E2): yalnızca ÇEREZLE kimliklenmiş MUTASYON istekleri denetlenir. Açık muafiyetler:
 *   - Bearer API token: çerez dikkate alınmaz (ADR-0005 karar 5), tarayıcı otomatik ekleyemez → muaf
 *   - GET/HEAD/OPTIONS: durum değiştirmez (route'lar yan etkisiz olmalı) → muaf; OPTIONS yalnızca cors catch-all'ına
 *     (`OPTIONS *`) eşlenebilir — `optionsRouteGuard` başka OPTIONS route'unu boot'ta reddeder — ve kimlik denetimine girmez
 *     (`isPreflightPassthrough`, `pipeline.ts`: allowlist'teki preflight cors'ta 204, diğerleri 404)
 * Başlık yok → 403 `CSRF_TOKEN_MISSING`; uyuşmuyor (başka oturumun token'ı dahil) → 403 `CSRF_TOKEN_INVALID`.
 */
const CSRF_CHECKED_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Pipeline adım 3 (M7): kimlik bilgisi → `request.auth`. Route `config.auth`:
 *   'public' → atla · 'authenticated' | 'member' (varsayılan) → kimlik şart (401).
 * Çerezli mutasyonda `X-CSRF-Token` = HMAC(sessionId) doğrulanır (yukarıdaki muafiyet notu).
 * Kayan `last_seen_at` dokunması yanıt gönderildikten sonra (auth tx'inin dışında).
 */
async function authenticatePlugin(
  app: FastifyInstance,
  options: AuthenticateOptions,
): Promise<void> {
  const cookieName = sessionCookieName(options.cookies);

  app.addHook('onRequest', async (request, reply) => {
    // bilinmeyen route (404 handler'ı kimlik istemez; route'un varlığı sır değil) ve cors catch-all `OPTIONS *` → atla
    if (isPreflightPassthrough(request)) return;
    const level = request.routeOptions.config.auth ?? 'member';
    if (level === 'public') return;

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

    if (result.state.kind === 'session' && CSRF_CHECKED_METHODS.has(request.method)) {
      const raw = request.headers[CSRF_HEADER_NAME];
      const presented = Array.isArray(raw) ? raw[0] : raw;
      if (presented === undefined || presented === '') {
        throw new ForbiddenError(`Çerezli mutasyon isteği ${CSRF_HEADER_NAME} başlığı gerektirir`, {
          details: { reason: 'CSRF_TOKEN_MISSING' },
        });
      }
      if (!options.identity.auth.verifyCsrf(result.state.sessionId, presented)) {
        throw new ForbiddenError('CSRF token geçersiz (bu oturuma ait değil)', {
          details: { reason: 'CSRF_TOKEN_INVALID' },
        });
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
