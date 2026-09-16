import { createDb } from '@orbit/db';
import pino from 'pino';

import { buildApp } from './app.js';
import { createApiRedis, wireAuthz } from './authz.js';
import { loadConfig } from './config.js';
import { wireIdentity } from './identity.js';
import { wireRateLimit } from './rate-limit/wiring.js';

const config = loadConfig();

const log = pino({
  level: config.LOG_LEVEL,
  ...(config.NODE_ENV === 'development'
    ? {
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'HH:MM:ss' },
        },
      }
    : {}),
});

const db = createDb({ url: config.DATABASE_URL, max: 10, applicationName: 'orbit-api' });
const { identity, cookies } = wireIdentity({ config, log });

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

const app = await buildApp({
  loggerInstance: log,
  deps: { db, identity, authz, cookies, trustProxy: config.TRUST_PROXY, rateLimit },
});

if (config.AUTH_DEV_LOGIN) {
  app.log.warn('AUTH_DEV_LOGIN açık: POST /auth/dev/login kayıtlı (yalnızca yerel geliştirme)');
}
if (!config.RATE_LIMIT_ENABLED) {
  app.log.warn('RATE_LIMIT_ENABLED=false: rate limit kapalı (yalnızca yerel geliştirme)');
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
