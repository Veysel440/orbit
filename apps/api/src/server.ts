import { createDb } from '@orbit/db';
import pino from 'pino';

import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { wireIdentity } from './identity.js';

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

const app = await buildApp({
  loggerInstance: log,
  deps: { db, identity, cookies, trustProxy: config.TRUST_PROXY },
});

if (config.AUTH_DEV_LOGIN) {
  app.log.warn('AUTH_DEV_LOGIN açık: POST /auth/dev/login kayıtlı (yalnızca yerel geliştirme)');
}

const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
    await db.close();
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
