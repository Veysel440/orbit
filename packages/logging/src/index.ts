import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';

/**
 * Ortak logger (ADR-0005 ek karar E4). apps/api (Fastify `loggerInstance`) ve apps/worker aynı örneği kurar:
 *   - `redact.paths`: kimlik bilgisi/sır taşıyan alanlar `[Redacted]` (hata kodu `*.code` REDACT EDİLMEZ)
 *   - `req` serializer: URL query string'i her istekte kırpılır (`/auth/*` OIDC `code`/`state` zorunlu; `q=`/cursor da PII adayı)
 *   - `err` serializer: pino standart (stack dahil; `cause` zinciri pino tarafından yazılır)
 *   - `pretty`: yalnızca yerel geliştirme (`pino-pretty` transport; prod'da JSON satırları)
 * Saf yapılandırma; hedef akış enjekte edilebilir (test).
 */

export const REDACT_CENSOR = '[Redacted]';

/** Sır taşıyan alan adları (E4 listesi + OAuth/OIDC tel biçimi + PKCE); kaynak taraması testi de bu listeyi kullanır. */
export const SECRET_KEYS: readonly string[] = [
  'authorization',
  'cookie',
  'token',
  'secret',
  'password',
  'accessToken',
  'refreshToken',
  'idToken',
  'client_secret',
  'clientSecret',
  'csrfToken',
  // openid-client TokenEndpointResponse / OIDC hata `cause` nesneleri snake_case taşır
  'access_token',
  'refresh_token',
  'id_token',
  'code_verifier',
  'codeVerifier',
];

/**
 * pino/fast-redact yolları: `*` tek seviye joker — üst düzey, 1 ve 2 seviye derin (`{ token }`, `{ err: { token } }`,
 * `{ err: { config: { token } } }`); `err` serializer'ı `cause` zincirini metne düzleştirdiği için daha derin yapı oluşmaz.
 * Postgres hata alanları (`detail` satır değerleri = PII, `internal_query`, `where`) 500 loglarında kırpılır.
 */
export const REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.headers["set-cookie"]',
  '*.*.headers["set-cookie"]',
  'err.detail',
  'err.internal_query',
  'err.where',
  ...SECRET_KEYS.flatMap((key) => [key, `*.${key}`, `*.*.${key}`]),
];

/**
 * URL query/fragment'ı HER istekte kırpılır: `/auth/*` (OIDC `code`/`state`) zorunlu (E4), diğerleri de
 * arama metni (`q=`), cursor gibi PII/sır adayı taşır — logging paketi route ön eklerini bilmek zorunda
 * kalmaz (M5 OAuth callback'i vb. otomatik kapsanır). Yol + `?[Redacted]` işaretiyle "query vardı" bilgisi kalır.
 */
export function sanitizeUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : `${url.slice(0, cut)}?[Redacted]`;
}

/** Fastify `req` serializer'ı ile aynı alanlar (Fastify kendi serializer'ını bizimkiyle DEĞİŞTİRİR: loggerInstance'ın serializer'ları kazanır). */
interface RequestLike {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  host?: string;
  ip?: string;
  socket?: { remotePort?: number };
}

export function serializeRequest(req: RequestLike): Record<string, unknown> {
  return {
    method: req.method,
    url: sanitizeUrl(req.url),
    version: req.headers?.['accept-version'],
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

export interface CreateLoggerOptions {
  level: string;
  /** Uygulama adı (`name` alanı): `api` | `worker`. */
  name: string;
  /** Yerel geliştirme: `pino-pretty` (transport, ayrı thread). Prod'da JSON. */
  pretty?: boolean;
  /** Test: satırlar bu akışa yazılır (`pretty` ile birlikte verilmez). */
  destination?: DestinationStream;
}

export function loggerOptions(options: CreateLoggerOptions): LoggerOptions {
  return {
    level: options.level,
    name: options.name,
    redact: { paths: [...REDACT_PATHS], censor: REDACT_CENSOR },
    serializers: {
      req: serializeRequest,
      err: pino.stdSerializers.err,
      res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
    },
    ...(options.pretty
      ? {
          transport: {
            target: 'pino-pretty',
            options: { colorize: true, translateTime: 'HH:MM:ss' },
          },
        }
      : {}),
  };
}

export function createLogger(options: CreateLoggerOptions): Logger {
  const opts = loggerOptions(options);
  return options.destination ? pino(opts, options.destination) : pino(opts);
}

// `Logger` bilinçli olarak yeniden dışa açılmaz: port'lar `@orbit/core` `Logger`'ını kullanır (pino tipi modüllere sızmasın).
export type { DestinationStream } from 'pino';
