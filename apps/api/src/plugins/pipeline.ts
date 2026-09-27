import type { FastifyInstance, FastifyRequest, RouteOptions } from 'fastify';
import fp from 'fastify-plugin';

/**
 * Request pipeline'ının ortak kuralları (BL-132): kimlik / limit / tenant plugin'lerinin hangi istekleri atladığı ve bu
 * atlamanın genişleyemeyeceğini boot'ta kilitleyen `onRoute` guard'ı. CORS/helmet'ten (`hardening.ts`) ayrı: atlama
 * kararı pipeline'ın, cors yalnızca catch-all route'u kaydeder.
 */

/** @fastify/cors'un kaydettiği `OPTIONS` catch-all route'unun url'i. */
const CORS_PREFLIGHT_URL = '*';

/**
 * Kimlik/limit/tenant plugin'lerinin atladığı istekler: bilinmeyen route (404 handler kimlik istemez; route'un varlığı
 * sır değil) ve **yalnızca** cors catch-all'ına (`OPTIONS *`) eşlenen `OPTIONS`. Allowlist'teki origin'in preflight'ı
 * cors'ta onRequest'te 204 ile biter; allowlist DIŞI ya da origin'siz `OPTIONS` `callNotFound()`'a düşer → 404 (401
 * değil; sözleşme `hardening-headers.test.ts`). Uygulama route'una eşlenen `OPTIONS` atlanmaz — `optionsRouteGuard`
 * zaten kaydını reddeder, bu ikinci hat.
 */
export function isPreflightPassthrough(request: FastifyRequest): boolean {
  return (
    request.is404 ||
    (request.method === 'OPTIONS' && request.routeOptions.url === CORS_PREFLIGHT_URL)
  );
}

function declaresOptions(method: RouteOptions['method']): boolean {
  return (Array.isArray(method) ? method : [method]).some((m) => m.toUpperCase() === 'OPTIONS');
}

/**
 * `OPTIONS` metodunu içeren route yalnızca **tek, kısıtsız** cors catch-all'ı (`OPTIONS *`) olabilir: aksi hâlde o route
 * kimlik/limit/tenant denetimi görmeden çalışırdı (bugün yok; bir modül ya da kütüphane handler'ı eklerse boot'ta hata).
 * `constraints` taşıyan (boş nesne dahil) `OPTIONS *` ve ikinci bir `OPTIONS *` — cors kayıtlıyken `app.all('*')` de —
 * reddedilir: çalışma anında `routeOptions.url === '*'` olur ve atlanırdı. `buildApp` bunu her plugin'den önce kaydeder
 * (`onRoute` yalnızca sonra eklenen route'ları görür; `router.on`'dan önce çalışır).
 */
async function optionsRouteGuardPlugin(app: FastifyInstance): Promise<void> {
  let catchAlls = 0;
  app.addHook('onRoute', (route) => {
    if (!declaresOptions(route.method)) return;
    const isCatchAll = route.url === CORS_PREFLIGHT_URL && route.constraints === undefined;
    if (!isCatchAll || ++catchAlls > 1) {
      throw new Error(
        `OPTIONS route'u yalnızca TEK, kısıtsız CORS preflight catch-all'ı (${CORS_PREFLIGHT_URL}) olabilir: ` +
          `${route.url} — kimlik/rate-limit/tenant bu metodu atlar (BL-132)`,
      );
    }
  });
}

export const optionsRouteGuard = fp(optionsRouteGuardPlugin, { name: 'options-route-guard' });
