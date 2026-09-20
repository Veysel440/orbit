import { randomBytes } from 'node:crypto';

import { createCursorCodec, loadDotEnv, systemClock, type Logger } from '@orbit/core';
import { createTenantProvisioningPort } from '@orbit/authz';
import { APP_DATABASE_URL_MESSAGE, createDb, isAppDatabaseUrl, type DbConnection } from '@orbit/db';
import { createIdentity, type IdentityModule, type TenantProvisioningPort } from '@orbit/identity';
import { serializeError } from '@orbit/logging';
import { z } from 'zod';

/**
 * CLI'lar (tenant:create, tenant:provision, seed) UYGULAMA rolüyle çalışır (`db.tenant()` RLS içinde);
 * `loadConfig()` kullanılmaz: AUTH/OIDC zorunlulukları CLI için anlamsızdır — dar şema (plan §9.3).
 */
const cliEnvSchema = z.object({
  DATABASE_URL: z.url().refine(isAppDatabaseUrl, { message: APP_DATABASE_URL_MESSAGE }),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
});

export function loadCliEnv(env: NodeJS.ProcessEnv = process.env): z.infer<typeof cliEnvSchema> {
  loadDotEnv();
  const result = cliEnvSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Geçersiz CLI yapılandırması — ${issues}`);
  }
  return result.data;
}

/** `err` alanı pino ile aynı maskeden geçer (sürücü `params`, iç içe sırlar — BL-01); diğer alanlar olduğu gibi. */
function cliFields(obj: object): object | '' {
  if (Object.keys(obj).length === 0) return '';
  return 'err' in obj ? { ...obj, err: serializeError(obj.err) } : obj;
}

export const cliLog: Logger = {
  debug: () => undefined,
  info: (obj, msg) => console.log(`[api] ${msg ?? ''}`, cliFields(obj)),
  warn: (obj, msg) => console.warn(`[api] UYARI ${msg ?? ''}`, cliFields(obj)),
  error: (obj, msg) => console.error(`[api] HATA ${msg ?? ''}`, cliFields(obj)),
};

export interface CliContext {
  db: DbConnection;
  identity: IdentityModule;
  close(): Promise<void>;
}

/** OIDC/çerez CLI'da kullanılmaz: stub port'lar; provisioning = authz varsayılanları (tenant:create/provision, seed). */
export function createCliContext(provisioning?: TenantProvisioningPort): CliContext {
  const env = loadCliEnv();
  const db = createDb({ url: env.DATABASE_URL, max: 2, applicationName: 'orbit-api-cli' });
  const identity = createIdentity({
    clock: systemClock,
    log: cliLog,
    oidc: {
      buildAuthorizationUrl: async () => {
        throw new Error('CLI: OIDC kullanılmaz');
      },
      exchangeCode: async () => {
        throw new Error('CLI: OIDC kullanılmaz');
      },
    },
    flowCookie: {
      seal: async () => {
        throw new Error('CLI: çerez kullanılmaz');
      },
      open: async () => null,
    },
    // CLI liste sayfalamaz, HTTP/çerez yok; AUTH_SECRET dar şemada yok → süreç ömürlü rastgele anahtarlar
    cursors: createCursorCodec(randomBytes(32)),
    csrfKey: randomBytes(32),
    oidcSettings: { redirectUri: 'http://localhost/unused', scopes: 'openid', trustEmail: false },
    webUrl: 'http://localhost:3000',
    provisioning: provisioning ?? createTenantProvisioningPort({ clock: systemClock, log: cliLog }),
  });
  return { db, identity, close: () => db.close() };
}

export function fail(error: unknown): never {
  console.error(`[api] HATA: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
