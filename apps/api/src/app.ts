import cookie from '@fastify/cookie';
import { registerAuthzRoutes, type AuthzModule } from '@orbit/authz';
import { BODY_LIMIT_BYTES, REQUEST_ID_HEADER } from '@orbit/contracts';
import { systemClock, uuidv7, type Clock } from '@orbit/core';
import type { DbConnection } from '@orbit/db';
import {
  registerIdentityRoutes,
  type CookieSettings,
  type IdentityModule,
  type IdentityRoutesOptions,
} from '@orbit/identity';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';

import { authenticate } from './plugins/authenticate.js';
import { errorMapper } from './plugins/error-mapper.js';
import { corsAllowlist, securityHeaders, type CorsOptions } from './plugins/hardening.js';
import { optionsRouteGuard } from './plugins/pipeline.js';
import { rateLimit, type RateLimitOptions } from './plugins/rate-limit.js';
import { tenantContext } from './plugins/tenant-context.js';
import { healthRoutes } from './routes/health.js';

export type IdentityHttpSettings = Pick<IdentityRoutesOptions, 'devLoginEnabled'>;

export interface AppDeps {
  db: DbConnection;
  identity: IdentityModule;
  authz: AuthzModule;
  cookies: CookieSettings;
  /** identity HTTP ayarları (BL-45: route'lar modülün iç torbasına uzanmaz); `wireIdentity` üretir. */
  identityHttp: IdentityHttpSettings;
  /** Fastify `trustProxy`: `false` | proxy ip/cidr listesi | `true` (prod'da config reddeder — XFF istemci seçimli). */
  trustProxy?: boolean | string[];
  /** ADR-0006; verilmezse plugin kaydedilmez (yalnızca test/duman). server.ts her zaman verir. */
  rateLimit?: Omit<RateLimitOptions, 'clock'>;
  /** ADR-0005 E2 allowlist; verilmezse CORS plugin'i kaydedilmez (= başlık yok, fail-closed; yalnızca test). server.ts her zaman verir. */
  cors?: CorsOptions;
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
 * BL-140: isteğin **alınması** (başlık + gövde) için üst sınır — slowloris / yavaş gövde bağlantı tutamaz. Yanıt süresini
 * sınırlamaz (SSE / uzun yanıt etkilenmez); sunucu geneli, route bazlı değil (yavaş bağlantıda büyük dosya yükleme
 * ileride presigned doğrudan yükleme ister). Node bunu ~30 s aralıkla denetler → fiilî sınır 30–60 s.
 */
export const REQUEST_TIMEOUT_MS = 30_000;
/**
 * Soket inaktivite sınırı (ölü bağlantı yedeği). Fastify `keepAliveTimeout`'undan (72 s) BÜYÜK: daha kısası boştaki
 * keep-alive soketini LB idle süresinden (ör. 60 s) önce keser → 502 yarışı; bayt yazmayan SSE / uzun handler da düşer
 * (SSE heartbeat < 75 s). A5b kararı 2.
 */
export const CONNECTION_TIMEOUT_MS = 75_000;

/**
 * Composition root. Sıra (M7 request pipeline'ı, docs/modules/M7-identity.plan.md §9.1 + M7-P4 §3.4):
 *   0. optionsRouteGuard (onRoute; BL-132)  1. error-mapper  2. helmet (E3)  3. cors (E2; preflight erken 204)  4. cookie  5. authenticate (onRequest; CSRF E1)
 *   6. rate-limit (onRequest; aktör bilinir, ADR-0006)  7. tenantContext (preHandler)  8. modül router'ları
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
    // BL-140: global 256 KiB; toplu uçlar route düzeyinde `BULK_BODY_LIMIT_BYTES` (modül route tanımı)
    bodyLimit: BODY_LIMIT_BYTES,
    requestTimeout: REQUEST_TIMEOUT_MS,
    connectionTimeout: CONNECTION_TIMEOUT_MS,
  });
  // Fastify 5 `requestTimeout` verilince `headersTimeout`'u Node varsayılanında (60 s) bırakır; başlıklar da istek
  // süresinin parçası → açıkça aynı sınır (Node yalnızca ≤ requestTimeout değeri anlamlı sayar)
  app.server.headersTimeout = REQUEST_TIMEOUT_MS;

  // BL-132: `OPTIONS` route'u yalnızca cors catch-all'ı olabilir — diğer her plugin/route'tan ÖNCE (onRoute)
  await app.register(optionsRouteGuard);
  await app.register(errorMapper);
  // ADR-0005 E3: HSTS ⇔ AUTH_COOKIE_SECURE (Secure çerez = TLS dağıtımı); ayrı bir knob değil
  await app.register(securityHeaders, { hsts: options.deps?.cookies.secure ?? false });
  if (options.deps?.cors) await app.register(corsAllowlist, options.deps.cors);
  await app.register(healthRoutes, { clock, version: options.version ?? API_VERSION, startedAt });

  if (options.deps) {
    const { db, identity, authz, cookies, identityHttp } = options.deps;
    await app.register(cookie);
    await app.register(authenticate, { db, identity, cookies, clock });
    if (options.deps.rateLimit) {
      await app.register(rateLimit, { ...options.deps.rateLimit, clock });
    }
    await app.register(tenantContext, { identity });
    await registerIdentityRoutes(app, { db, identity, cookies, ...identityHttp });
    await registerAuthzRoutes(app, { db, authz });
  }

  app.addHook('onSend', async (request, reply) => {
    reply.header(REQUEST_ID_HEADER, String(request.id));
  });

  return app;
}
