import { randomBytes } from 'node:crypto';

import {
  ForbiddenError,
  createCursorCodec,
  loadDotEnv,
  systemClock,
  type Logger,
} from '@orbit/core';
import { createTenantProvisioningPort } from '@orbit/authz';
import {
  APP_DATABASE_URL_MESSAGE,
  assertAppRole,
  createDb,
  isAppDatabaseUrl,
  type DbConnection,
} from '@orbit/db';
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

export type CliEnv = z.infer<typeof cliEnvSchema>;

/** `.env` yalnızca `process.env` doğrulanırken yüklenir; enjekte ortamda okunmaz (global ortam kirlenmesin). */
export function loadCliEnv(
  env: NodeJS.ProcessEnv = process.env,
  { dotEnv = env === process.env }: { dotEnv?: boolean } = {},
): CliEnv {
  if (dotEnv) loadDotEnv();
  const result = cliEnvSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Geçersiz CLI yapılandırması — ${issues}`);
  }
  return result.data;
}

/**
 * Yalnızca geliştirme/test CLI'ı (seed — K-11, BL-139): production'da `ORBIT_CONFIRM_SEED=yes` (birebir) olmadan ret.
 * `db:reset`'in `ORBIT_CONFIRM_RESET` guard'ıyla (K-10) aynı aile; mesaj operatöre yönelik (`ForbiddenError`).
 */
export function assertDevOnlyAllowed(env: {
  NODE_ENV?: string | undefined;
  ORBIT_CONFIRM_SEED?: string | undefined;
}): void {
  if (env.NODE_ENV === 'production' && env.ORBIT_CONFIRM_SEED !== 'yes') {
    throw new ForbiddenError(
      "Bu CLI yalnızca geliştirme içindir; production'da çalıştırmak için ORBIT_CONFIRM_SEED=yes ver",
    );
  }
}

/**
 * `--with-token` production'da hiç (onaylı seed'de bile): düz metin token stdout'a / CI loguna yazılır (BL-139 notu,
 * A5a security review). Seed bunu `createCliContext`'ten önce (kabuk NODE_ENV) ve sonra (`.env` dahil NODE_ENV) çağırır.
 */
export function assertSeedTokenAllowed(
  env: { NODE_ENV?: string | undefined },
  withToken: boolean,
): void {
  if (withToken && env.NODE_ENV === 'production') {
    throw new ForbiddenError("--with-token production'da kullanılamaz (token CI loguna düşer)");
  }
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
  /** Ayrıştırılmış ortam (`process.env` ile çalışırken `.env` dahil; enjekte ortamda yalnızca o). */
  env: CliEnv;
  close(): Promise<void>;
}

export interface CliContextOptions {
  /** authz varsayılanları (tenant:create/provision, seed); verilmezse `createTenantProvisioningPort`. */
  provisioning?: TenantProvisioningPort;
  /** Yalnızca geliştirme CLI'ı (seed): production'da onaysız ise DB'ye BAĞLANMADAN ret (K-11). */
  devOnly?: boolean;
  /** Test: ortam (varsayılan `process.env`). */
  env?: NodeJS.ProcessEnv;
}

/** OIDC/çerez CLI'da kullanılmaz: stub port'lar; provisioning = authz varsayılanları (tenant:create/provision, seed). */
export async function createCliContext(options: CliContextOptions = {}): Promise<CliContext> {
  const rawEnv = options.env ?? process.env;
  // onay yalnızca kabuk ortamından: `.env` yüklenmeden ÖNCE okunur (dosyaya yazılan satır kalıcı onay olmasın)
  const shellConfirm = rawEnv['ORBIT_CONFIRM_SEED'];
  const env = loadCliEnv(rawEnv, { dotEnv: options.env === undefined });
  // NODE_ENV `.env` dahil (daha kısıtlayıcı), onay kabuktan; DB'ye BAĞLANMADAN
  if (options.devOnly) {
    assertDevOnlyAllowed({ NODE_ENV: env.NODE_ENV, ORBIT_CONFIRM_SEED: shellConfirm });
  }
  const db = createDb({ url: env.DATABASE_URL, max: 2, applicationName: 'orbit-api-cli' });
  // BL-23: seed'in bağlamsız havuz okumaları rol denetimini tetiklemez → CLI girişinde doğrula
  try {
    await assertAppRole(db);
  } catch (error) {
    await db.close();
    throw error;
  }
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
    provisioning:
      options.provisioning ?? createTenantProvisioningPort({ clock: systemClock, log: cliLog }),
  });
  return { db, identity, env, close: () => db.close() };
}

export function fail(error: unknown): never {
  console.error(`[api] HATA: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
