import {
  REDIS_INSECURE_MESSAGE,
  err,
  isOk,
  isSecureRedisUrl,
  loadDotEnv,
  ok,
  type Result,
} from '@orbit/core';
import { BlockList, isIP } from 'node:net';

import { APP_DATABASE_URL_MESSAGE, isAppDatabaseUrl } from '@orbit/db';
import { z } from 'zod';

import {
  DEFAULT_RATE_LIMIT_POLICY,
  parseGroupLimit,
  type GroupLimit,
} from './rate-limit/policy.js';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

const bool = (defaultValue: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(defaultValue)
    .transform((v) => v === 'true');

/** Rate limit grubu: `<dk başına>:<burst>` (ADR-0006 §3); varsayılan `DEFAULT_RATE_LIMIT_POLICY`'den (tek kaynak). */
const limitSpec = (fallback: GroupLimit) =>
  z
    .string()
    .default(`${fallback.perMinute}:${fallback.burst}`)
    .transform((value, ctx): GroupLimit => {
      const parsed = parseGroupLimit(value);
      if (isOk(parsed)) return parsed.value;
      ctx.addIssue({ code: 'custom', message: parsed.error });
      return z.NEVER;
    });

/** `.env.example` yer tutucusu (`change-me…`) ve benzerleri (security-auditor Adım 3 LOW). */
const PLACEHOLDER_SECRET_RE = /change[-_ ]?me|replace[-_ ]?me|example|placeholder/i;
/** Prod dışı `API_PUBLIC_URL` varsayılanı (prod'da zorunlu — BL-141). */
const DEV_API_PUBLIC_URL = 'http://localhost:4000';

type IpFamily = 'ipv4' | 'ipv6';

/** Belirtilmemiş adres (`0.0.0.0`, `::`, `::ffff:0.0.0.0`): yerel host (BL-141). */
const UNSPECIFIED: ReadonlyArray<readonly [string, IpFamily]> = [
  ['0.0.0.0', 'ipv4'],
  ['::', 'ipv6'],
  ['::ffff:0.0.0.0', 'ipv6'],
];
/** Yerel/anlamsız hedef adresler (BL-141): loopback 127/8, `::1`, belirtilmemiş, IPv4-mapped ve IPv4-compatible loopback. */
const LOCAL_ADDRESSES = new BlockList();
for (const [address, family] of UNSPECIFIED) {
  LOCAL_ADDRESSES.addAddress(address, family);
}
LOCAL_ADDRESSES.addSubnet('127.0.0.0', 8, 'ipv4');
LOCAL_ADDRESSES.addAddress('::1', 'ipv6');
LOCAL_ADDRESSES.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');
LOCAL_ADDRESSES.addSubnet('::127.0.0.0', 104, 'ipv6'); // IPv4-compatible (kullanımdan kalkmış) `[::127.0.0.1]`
/** Yaygın `/etc/hosts` loopback adları (RFC 6761 `*.localhost` ayrıca). */
const LOCAL_NAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
]);

/**
 * WHATWG `URL.hostname` yerel mi (BL-141): loopback adları, `*.localhost` (RFC 6761), sondaki nokta, 127/8, `[::1]`,
 * `0.0.0.0`, `[::]`, IPv4-mapped/compatible karşılıkları. Girdi `new URL()` ile normalize edilmiş olmalı (`127.1`,
 * `0x7f.1`, `0177.0.0.1` → `127.0.0.1`; büyük harf, IDN, `%2e`); IPv6 köşeli parantezli gelir (`'[::1]'` — eski küme
 * bunu kaçırıyordu).
 */
function isLocalUrlHost(hostname: string): boolean {
  const host = hostname.replace(/\.$/, '').replace(/^\[(.*)\]$/, '$1');
  if (LOCAL_NAMES.has(host) || host.endsWith('.localhost')) return true;
  const family = isIP(host);
  return family !== 0 && LOCAL_ADDRESSES.check(host, family === 4 ? 'ipv4' : 'ipv6');
}

/**
 * API ortam şeması. Bilinçli olarak migrator DSN alanı (`*_MIGRATOR`) YOKTUR ve olmayacaktır:
 * uygulama yalnızca RLS'e tabi orbit_app rolüyle bağlanır (ADR-0002). Migrator/superuser adı taşıyan
 * bir DATABASE_URL boot'ta reddedilir; `db.tenant()` ayrıca gerçek rol niteliklerini denetler.
 *
 * Kimlik (M7-P2, ADR-0005): AUTH_* çerez/akış sırrı, OIDC_* sağlayıcı, AUTH_DEV_LOGIN yalnızca prod dışı.
 */
/** Ham şema (anahtar listesi/testler için); doğrulama+türetme `apiEnvSchema`'da. */
export const apiEnvObject = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  API_HOST: z.string().min(1).default('0.0.0.0'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  /**
   * Reverse proxy arkasında `X-Forwarded-*` güveni (Fastify trustProxy): `false` | proxy ip/cidr listesi (ya da
   * `loopback`/`linklocal`/`uniquelocal` adları) | `true`. `true` TÜM hop'ları güvenilir sayar → `request.ip` = XFF'in
   * en solundaki (istemcinin yazdığı) değer: `auth` rate limit IP kovası ve oturum IP'si istemci seçimli olur →
   * production'da reddedilir. Hop sayısı desteklenmez (Fastify 5 sayısal değeri fail-closed = `false` sayar).
   */
  TRUST_PROXY: z.string().default('false').refine(isTrustProxyValue, {
    message:
      'TRUST_PROXY: true | false | virgüllü proxy ip/cidr listesi (ya da loopback/linklocal/uniquelocal) olmalı; cidr öneki ≥ 1 (/0 = true, kabul edilmez)',
  }),
  DATABASE_URL: z.url().refine(isAppDatabaseUrl, { message: APP_DATABASE_URL_MESSAGE }),
  /** authz etkin izin cache'i (L2) — M7-P3 ile zorunlu; istemci fail-fast (server.ts), Redis düşerse DB fallback. */
  REDIS_URL: z.url(),
  /** authz cache istemcisi komut zaman aşımı (fail-fast); ağdaki Redis'te ~100 ms önerilir. */
  REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().min(10).max(5000).default(50),
  /** ADR-0005 E5: prod'da `rediss://` ya da parolasız `redis://` reddedilir; güvenilir özel ağ için bilinçli istisna. */
  REDIS_ALLOW_INSECURE: bool('false'),
  /** ADR-0005 E6: oturum `statement_timeout` (ms) — api 5 s. */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).max(600_000).default(5000),
  /** ADR-0005 E6: `idle_in_transaction_session_timeout` (ms) — 10 s. */
  DB_IDLE_IN_TX_TIMEOUT_MS: z.coerce.number().int().min(100).max(600_000).default(10_000),

  // --- rate limit (M7-P4, ADR-0006) — GCRA; Redis paylaşılan durum, kesintide instance-yerel yedek ---
  /** `false` yalnızca prod dışı (refine). */
  RATE_LIMIT_ENABLED: bool('true'),
  /** Kimlik uçları (`/auth/*` IP bazlı, token üretimi aktör bazlı); Redis kesintisinde fail-closed. */
  RATE_LIMIT_AUTH: limitSpec(DEFAULT_RATE_LIMIT_POLICY.auth),
  RATE_LIMIT_READ: limitSpec(DEFAULT_RATE_LIMIT_POLICY.read),
  RATE_LIMIT_WRITE: limitSpec(DEFAULT_RATE_LIMIT_POLICY.write),
  RATE_LIMIT_ADMIN: limitSpec(DEFAULT_RATE_LIMIT_POLICY.admin),
  /** Tenant toplamı (kimlikli her istekte ikinci anahtar). */
  RATE_LIMIT_TENANT: limitSpec(DEFAULT_RATE_LIMIT_POLICY.tenant),

  // --- kimlik ---
  /** Flow çerezi JWE anahtarı (HKDF) — en az 32 karakter. */
  AUTH_SECRET: z.string().min(32),
  /** Prod'da true → `__Host-orbit_sid` + Secure. Varsayılan NODE_ENV'e göre (refine'da). */
  AUTH_COOKIE_SECURE: z.enum(['true', 'false']).optional(),
  /** Yalnızca AUTH_COOKIE_SECURE=false iken anlamlı (yerel). */
  AUTH_COOKIE_DOMAIN: z.string().min(1).optional(),
  /** `POST /auth/dev/login` — yalnızca prod dışı; kapalıyken route kaydedilmez. */
  AUTH_DEV_LOGIN: bool('false'),
  /** API'nin dış adresi (türetilen `OIDC_REDIRECT_URI`); prod dışı varsayılan `http://localhost:4000`, **prod'da zorunlu** (BL-141). */
  API_PUBLIC_URL: z.url().optional(),
  /** Login sonrası dönüş origin'i (returnTo yalnızca bu origin altında). */
  WEB_URL: z.url().default('http://localhost:3000'),
  /** CORS allowlist (ADR-0005 E2): virgüllü origin listesi, tam eşleşme; varsayılan `WEB_URL` origin'i. */
  CORS_ORIGINS: z.string().optional(),
  OIDC_ISSUER: z.url().optional(),
  OIDC_CLIENT_ID: z.string().min(1).optional(),
  OIDC_CLIENT_SECRET: z.string().min(1).optional(),
  OIDC_REDIRECT_URI: z.url().optional(),
  OIDC_SCOPES: z.string().min(1).default('openid email profile'),
  /** `email_verified` claim'i vermeyen IdP'ler için operatör onayı (ADR-0005 karar 8). */
  OIDC_TRUST_EMAIL: bool('false'),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  SESSION_IDLE_DAYS: z.coerce.number().int().min(1).max(365).default(7),
});

type RawApiEnv = z.output<typeof apiEnvObject>;
type RefinementCtx = z.RefinementCtx<RawApiEnv>;

/**
 * Production'a özgü boot reddi (dev-login reddi `apiEnvSchema`'da, OIDC kontrolünden önce): rate limit kapalı,
 * güvensiz Redis (E5), yer tutucu sır, http/localhost CORS, http/yerel dış URL'ler ve eksik `API_PUBLIC_URL` (BL-141).
 * Tüm eksiklikler tek hatada listelenir (operatör bir turda görür).
 */
function refineProduction(env: RawApiEnv, ctx: RefinementCtx): void {
  if (!env.RATE_LIMIT_ENABLED) {
    ctx.addIssue({
      code: 'custom',
      path: ['RATE_LIMIT_ENABLED'],
      message: 'RATE_LIMIT_ENABLED production ortamında kapatılamaz',
    });
  }
  if (!env.REDIS_ALLOW_INSECURE && !isSecureRedisUrl(env.REDIS_URL)) {
    ctx.addIssue({ code: 'custom', path: ['REDIS_URL'], message: REDIS_INSECURE_MESSAGE });
  }
  // `true` = tüm hop'lar güvenilir → X-Forwarded-For istemci seçimli (auth IP kovası atlatılır — security-auditor Adım 4)
  if (env.TRUST_PROXY.trim() === 'true') {
    ctx.addIssue({
      code: 'custom',
      path: ['TRUST_PROXY'],
      message:
        "TRUST_PROXY=true production'da X-Forwarded-For'u istemci seçimli yapar (auth rate limit IP kovası, oturum IP'si); proxy ip/cidr listesi verin",
    });
  }
  // Secure çerez (+ __Host-) ve HSTS (E3) bu bayrağa bağlı; prod'da kapatılamaz (ADR-0005 karar 2)
  if (env.AUTH_COOKIE_SECURE === 'false') {
    ctx.addIssue({
      code: 'custom',
      path: ['AUTH_COOKIE_SECURE'],
      message:
        "production'da AUTH_COOKIE_SECURE=false olamaz (Secure/__Host- çerez + HSTS — ADR-0005 karar 2, E3)",
    });
  }
  // AUTH_SECRET flow çerezi, CSRF token'ı (E1) ve cursor imzasını (ADR-0007) türetir — yer tutucu ile dağıtım yasak
  if (PLACEHOLDER_SECRET_RE.test(env.AUTH_SECRET)) {
    ctx.addIssue({
      code: 'custom',
      path: ['AUTH_SECRET'],
      message: 'AUTH_SECRET .env.example yer tutucusu olamaz (rastgele ≥ 32 bayt üretin)',
    });
  }
  // CORS_ORIGINS unutulunca WEB_URL varsayılanı (http://localhost:3000) + credentials allowlist'te kalmasın
  const origins = parseOrigins(env.CORS_ORIGINS ?? env.WEB_URL);
  for (const origin of isOk(origins) ? origins.value : []) {
    if (!isPublicHttpsUrl(origin)) {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ORIGINS'],
        message: `production ortamında CORS_ORIGINS/WEB_URL https ve localhost dışı olmalı: ${origin}`,
      });
    }
  }
  refinePublicUrls(env, ctx);
}

function isPublicHttpsUrl(value: string): boolean {
  const url = new URL(value);
  return url.protocol === 'https:' && !isLocalUrlHost(url.hostname);
}

/** Açık değer yoksa `API_PUBLIC_URL` + `/auth/oidc/callback`. */
function derivedRedirectUri(apiPublicUrl: string): string {
  return `${apiPublicUrl.replace(/\/$/, '')}/auth/oidc/callback`;
}

/**
 * BL-141: CORS dışındaki dış URL'ler de https + yerel olmayan host — `WEB_URL` (login sonrası `returnTo` / `?error=`
 * hedefi; açık `CORS_ORIGINS` verilince yukarıdaki döngü onu görmez), `API_PUBLIC_URL` (prod'da zorunlu) ve açık ya da
 * türetilen `OIDC_REDIRECT_URI`.
 */
function refinePublicUrls(env: RawApiEnv, ctx: RefinementCtx): void {
  if (env.API_PUBLIC_URL === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['API_PUBLIC_URL'],
      message:
        "API_PUBLIC_URL production'da zorunlu (https, localhost dışı; OIDC_REDIRECT_URI ondan türetilir)",
    });
  }
  const redirectUri =
    env.OIDC_REDIRECT_URI ??
    (env.API_PUBLIC_URL === undefined ? undefined : derivedRedirectUri(env.API_PUBLIC_URL));
  const urls = [
    ['WEB_URL', env.WEB_URL],
    ['API_PUBLIC_URL', env.API_PUBLIC_URL],
    ['OIDC_REDIRECT_URI', redirectUri],
  ] as const;
  for (const [key, value] of urls) {
    if (value !== undefined && !isPublicHttpsUrl(value)) {
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: `production ortamında ${key} https ve localhost dışı olmalı: ${value}`,
      });
    }
  }
}

/** Ortamdan bağımsız tutarlılık: OIDC şartı ve oturum süreleri. */
function refineConsistency(env: RawApiEnv, ctx: RefinementCtx): void {
  // Prod'da dev login zaten reddedildiğinden tek giriş yolu OIDC'dir: eksik OIDC_* aynı boot hatasında listelenir
  const devLoginActive = env.AUTH_DEV_LOGIN && env.NODE_ENV !== 'production';
  if (!devLoginActive) {
    for (const key of ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET'] as const) {
      if (!env[key]) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `${key} zorunlu (AUTH_DEV_LOGIN kapalıyken ve production'da OIDC yapılandırması şart)`,
        });
      }
    }
  }
  if (env.SESSION_IDLE_DAYS > env.SESSION_TTL_DAYS) {
    ctx.addIssue({
      code: 'custom',
      path: ['SESSION_IDLE_DAYS'],
      message: 'SESSION_IDLE_DAYS, SESSION_TTL_DAYS değerini aşamaz',
    });
  }
}

export const apiEnvSchema = apiEnvObject
  .superRefine((env, ctx) => {
    // sıra: dev-login reddi → OIDC/oturum tutarlılığı → diğer prod kontrolleri (testler bu sırayı doğrular)
    if (env.NODE_ENV === 'production' && env.AUTH_DEV_LOGIN) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_DEV_LOGIN'],
        message: 'AUTH_DEV_LOGIN production ortamında açılamaz',
      });
    }
    refineConsistency(env, ctx);
    if (env.NODE_ENV === 'production') refineProduction(env, ctx);
  })
  .transform((env, ctx) => {
    const origins = parseOrigins(env.CORS_ORIGINS ?? env.WEB_URL);
    if (!isOk(origins)) {
      ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: origins.error });
      return z.NEVER;
    }
    // prod'da tanımsızsa refineProduction zaten reddetti; burada yalnızca prod dışı varsayılan
    const apiPublicUrl = env.API_PUBLIC_URL ?? DEV_API_PUBLIC_URL;
    return {
      ...env,
      AUTH_COOKIE_SECURE: env.AUTH_COOKIE_SECURE
        ? env.AUTH_COOKIE_SECURE === 'true'
        : env.NODE_ENV === 'production',
      API_PUBLIC_URL: apiPublicUrl,
      OIDC_REDIRECT_URI: env.OIDC_REDIRECT_URI ?? derivedRedirectUri(apiPublicUrl),
      TRUST_PROXY: parseTrustProxy(env.TRUST_PROXY),
      CORS_ORIGINS: origins.value,
    };
  });

export type ApiConfig = z.infer<typeof apiEnvSchema>;

/** `@fastify/proxy-addr` ad kısayolları. */
const TRUST_PROXY_PRESETS = new Set(['loopback', 'linklocal', 'uniquelocal']);

/**
 * Tek öğe: ad kısayolu, IPv4/IPv6 ya da `ip/önek` CIDR. Önek 1..32 / 1..128: `/0` (`0.0.0.0/0`, `::/0`) "her hop
 * güvenilir" = `true` demektir (BL-125) — prod guard'ı `true`'yu reddederken `/0` sızmasın; ayrıca proxy-addr
 * `/0`'ı boot'ta okunmaz `TypeError` ile reddeder ("tüm hop'lar" için `true` kullanılır).
 */
function isTrustProxyItem(item: string): boolean {
  if (TRUST_PROXY_PRESETS.has(item)) return true;
  const [ip, prefix, ...rest] = item.split('/');
  if (rest.length > 0 || !ip || isIP(ip) === 0) return false;
  if (prefix === undefined) return true;
  const bits = Number(prefix);
  return /^\d+$/.test(prefix) && bits >= 1 && bits <= (isIP(ip) === 4 ? 32 : 128);
}

/** `true` | `false` | boş | virgüllü liste (her öğe `isTrustProxyItem`). Boot'ta proxy-addr'ın TypeError'ı yerine okunur hata. */
export function isTrustProxyValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === 'true' || trimmed === 'false' || trimmed === '') return true;
  return trimmed.split(',').every((s) => isTrustProxyItem(s.trim()));
}

/** `true` | `false` | ip/cidr listesi (Fastify trustProxy; hop sayısı yok — bkz. `TRUST_PROXY` şema notu). */
function parseTrustProxy(value: string): boolean | string[] {
  const trimmed = value.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false' || trimmed === '') return false;
  return trimmed.split(',').map((s) => s.trim());
}

/**
 * `CORS_ORIGINS`: virgüllü liste; her öğe yalnızca origin (`scheme://host[:port]`, yol/query yok, sondaki `/` atılır),
 * `*` ve boş öğe reddedilir (yansıtma yasak — E2). Tekilleştirilmiş, sıralı liste.
 */
export function parseOrigins(value: string): Result<string[], string> {
  const origins: string[] = [];
  for (const raw of value.split(',')) {
    const item = raw.trim().replace(/\/$/, '');
    if (item === '') continue;
    if (item === '*') return err('CORS_ORIGINS "*" (yansıtma) kabul edilmez');
    let url: URL;
    try {
      url = new URL(item);
    } catch {
      return err(`CORS_ORIGINS geçersiz origin: ${item}`);
    }
    if (url.origin !== item || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
      return err(`CORS_ORIGINS yalnızca origin olmalı (scheme://host[:port]): ${item}`);
    }
    if (!origins.includes(item)) origins.push(item);
  }
  if (origins.length === 0) return err('CORS_ORIGINS boş olamaz');
  return ok(origins);
}

/** `.env` (repo kökü) + ortam değişkenlerinden doğrulanmış yapılandırma üretir. Bilinmeyen anahtarlar atılır. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  if (env === process.env) loadDotEnv();
  const result = apiEnvSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Geçersiz API yapılandırması — ${issues}`);
  }
  return result.data;
}
