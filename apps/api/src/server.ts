import { assertAppRole, assertSessionTimeouts, createDb } from '@orbit/db';
import { bootStep, createLogger } from '@orbit/logging';

import { buildApp } from './app.js';
import { createApiRedis, wireAuthz } from './authz.js';
import { loadConfig } from './config.js';
import { wireIdentity } from './identity.js';
import { wireRateLimit } from './rate-limit/wiring.js';

const config = loadConfig();

// ADR-0005 E4: ortak logger — sır redaction, /auth/* query kırpma; pretty yalnızca development
const log = createLogger({
  level: config.LOG_LEVEL,
  name: 'api',
  pretty: config.NODE_ENV === 'development',
});

// ADR-0005 E6: uzun sorgu/boşta tx havuzu tüketmesin (api 5 s / 10 s; worker 30 s)
const db = createDb({
  url: config.DATABASE_URL,
  max: 10,
  applicationName: 'orbit-api',
  statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
  idleInTransactionTimeoutMs: config.DB_IDLE_IN_TX_TIMEOUT_MS,
});
// BL-23: rol RLS'e tabi mi (superuser/BYPASSRLS DSN'i boot'ta durdurur; relay gibi `db.db` yolları dahil).
// BG-15: hata ham sürücü metniyle değil, logger'dan (serializeError maskesi) geçip exit(1)
await bootStep(log, 'assertAppRole', () => assertAppRole(db));
// ADR-0005 E6: startup GUC'ları gerçekten indi mi (pooler/ops kayması) — uyuşmazlıkta boot durur
await bootStep(log, 'assertSessionTimeouts', () =>
  assertSessionTimeouts(db.sql, {
    statementTimeoutMs: config.DB_STATEMENT_TIMEOUT_MS,
    idleInTransactionTimeoutMs: config.DB_IDLE_IN_TX_TIMEOUT_MS,
  }),
);
const { identity, cookies, identityHttp } = wireIdentity({ config, log });

// authz L2 cache: fail-fast istemci; bağlantı hatası boot'u durdurmaz (fail-safe: DB fallback + warn).
// ioredis yeniden bağlanma denemelerinde sürekli 'error' yayar → 30 sn'de bir uyarı (fırtına yok).
const redis = createApiRedis(config);
let lastRedisWarnMs = 0;
redis.on('error', (error) => {
  const now = Date.now();
  if (now - lastRedisWarnMs < 30_000) return;
  lastRedisWarnMs = now;
  log.warn({ err: error }, 'redis bağlantı hatası: authz cache fail-safe (DB fallback)');
});
redis.connect().catch(() => undefined);
const authz = wireAuthz({ config, log, identity, redis });

// rate limit (ADR-0006): authz ile aynı fail-fast Redis istemcisi; kesintide in-memory yedek / auth 429
const rateLimit = wireRateLimit(config, redis);

const app = await bootStep(log, 'buildApp', () =>
  buildApp({
    loggerInstance: log,
    deps: {
      db,
      identity,
      authz,
      cookies,
      identityHttp,
      trustProxy: config.TRUST_PROXY,
      rateLimit,
      // ADR-0005 E2: allowlist tam eşleşme (HSTS `cookies.secure`'dan türer — E3)
      cors: { origins: config.CORS_ORIGINS },
    },
  }),
);

if (config.AUTH_DEV_LOGIN) {
  app.log.warn('AUTH_DEV_LOGIN açık: POST /auth/dev/login kayıtlı (yalnızca yerel geliştirme)');
}
if (!config.RATE_LIMIT_ENABLED) {
  app.log.warn('RATE_LIMIT_ENABLED=false: rate limit kapalı (yalnızca yerel geliştirme)');
}
if (config.REDIS_ALLOW_INSECURE && config.NODE_ENV === 'production') {
  app.log.warn(
    "REDIS_ALLOW_INSECURE=true: prod Redis parolasız/TLS'siz (yalnızca güvenilir özel ağ — ADR-0005 E5)",
  );
}

const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
    await db.close();
    await redis.quit().catch(() => redis.disconnect());
    process.exit(0);
  } catch (error) {
    app.log.error({ err: error }, 'shutdown failed');
    process.exit(1);
  }
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

try {
  await app.listen({ host: config.API_HOST, port: config.API_PORT });
} catch (error) {
  app.log.error({ err: error }, 'failed to start api');
  process.exit(1);
}
