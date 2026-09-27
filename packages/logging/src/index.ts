import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';

/**
 * Ortak logger (ADR-0005 ek karar E4). apps/api (Fastify `loggerInstance`) ve apps/worker aynı örneği kurar:
 *   - `redact.paths`: kimlik bilgisi/sır taşıyan alanlar `[Redacted]` (hata kodu `*.code` REDACT EDİLMEZ)
 *   - `req` serializer: URL query string'i her istekte kırpılır (`/auth/*` OIDC `code`/`state` zorunlu; `q=`/cursor da PII adayı)
 *   - `err` serializer: pino standart (stack dahil; `cause` zinciri metne düzleştirilir) + sürücü hatalarındaki bağlı
 *     değerlerin (`params`/`parameters`/`args`, mesaj/stack'teki `params: …` satırı) ve iç içe sırların maskesi (BL-01)
 *   - `pretty`: yalnızca yerel geliştirme (`pino-pretty` transport; prod'da JSON satırları)
 * Saf yapılandırma; hedef akış enjekte edilebilir (test).
 */

export const REDACT_CENSOR = '[Redacted]';

/**
 * Sır taşıyan alan adları (E4 listesi + OAuth/OIDC tel biçimi + PKCE + BL-21 başlık/kimlikleyici biçimleri);
 * kaynak taraması testi de bu listeyi kullanır.
 */
export const SECRET_KEYS: readonly string[] = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'token',
  'secret',
  'password',
  'accessToken',
  'refreshToken',
  'idToken',
  'client_secret',
  'clientSecret',
  'csrfToken',
  'x-csrf-token',
  // openid-client TokenEndpointResponse / OIDC hata `cause` nesneleri snake_case taşır
  'access_token',
  'refresh_token',
  'id_token',
  'code_verifier',
  'codeVerifier',
  // kod tabanındaki kimlik bilgisi tanımlayıcıları (BL-21)
  'sessionSecret',
  'rawToken',
  'apiToken',
  'apiKey',
];

/**
 * Sürücü hatalarında bağlı değerleri taşıyan alanlar (BL-01): Drizzle `DrizzleQueryError.params`, postgres.js
 * `debug` modunda `parameters`/`args`, ioredis `command.args`. `err` serializer'ında her derinlikte maskelenir.
 */
export const PARAM_KEYS: readonly string[] = ['params', 'parameters', 'args'];

/** Ham başlık nesneleri (`upstream.headers`, `response.headers`) için 2 seviye korunan başlık adları. */
const HEADER_KEYS: readonly string[] = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-csrf-token',
];

const IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/;
/** fast-redact yol dilimi: tanımlayıcı olmayan anahtar (`x-csrf-token`) köşeli parantezle yazılır. */
const topLevelPath = (key: string): string => (IDENTIFIER_RE.test(key) ? key : `["${key}"]`);
const oneLevelPath = (key: string): string =>
  IDENTIFIER_RE.test(key) ? `*.${key}` : `*["${key}"]`;

/**
 * pino/fast-redact yolları: `*` tek seviye joker — üst düzey ve 1 seviye derin (`{ token }`, `{ err: { token } }`).
 * 2+ seviye (`{ err: { config: { token } } }`) `err` serializer'ında tek geçişte maskelenir; `*.*.k` yolları
 * (her satırda tüm nesnenin yürünmesi, ölçüm 36 µs/satır — BL-04) yoktur. Ham başlık nesneleri için
 * `*.headers["<k>"]` (2 seviye, orta dilim sabit) kalır. Postgres hata alanları (`detail` satır değerleri = PII,
 * `internal_query`, `where`) 500 loglarında kırpılır.
 */
export const REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  ...HEADER_KEYS.map((key) => `*.headers["${key}"]`),
  'err.detail',
  'err.internal_query',
  'err.where',
  ...SECRET_KEYS.flatMap((key) => [topLevelPath(key), oneLevelPath(key)]),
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

// ---------- err serializer (BL-01 / BL-04) ----------

/** Postgres hata alanları: `detail` satır değeri (PII), `internal_query`/`where` bağlamı — `err.detail` üst düzey yoluna ek olarak iç içe (AggregateError, `inner`) hatalarda da. */
const PG_FIELD_KEYS: readonly string[] = ['detail', 'internal_query', 'where'];
/** Anahtar eşleşmesi büyük/küçük harf duyarsız (`Authorization`, `Set-Cookie`, `Params`). */
const MASKED_KEY_SET = new Set(
  [...SECRET_KEYS, ...PARAM_KEYS, ...PG_FIELD_KEYS].map((key) => key.toLowerCase()),
);
/** İç içe maskede inilen en derin seviye / toplam nesne düğümü ve yürünen hata düğümü sayısı — düşman ya da devasa hata nesnesinde sınırsız iş yok (ölçüm: ~0,1 µs/düğüm). */
const MASK_DEPTH_MAX = 16;
const MASK_NODES_MAX = 2000;
const PARAM_SOURCE_NODES_MAX = 64;
export const MASK_TRUNCATED = '[Truncated]';
const PARAMS_LINE_RE = new RegExp(`^params: (?!${escapeRegExp(REDACT_CENSOR)}).*$`, 'gm');

interface MaskContext {
  /** Zincirde bulunan `params` metinleri (`String(params)`) — mesaj/stack'te birebir değiştirilir. */
  paramTexts: readonly string[];
  /** Yürünen yol üzerindeki nesneler (döngü koruması). */
  path: Set<object>;
  /** Bu serileştirmede ziyaret edilen nesne düğümü sayısı (`MASK_NODES_MAX` bütçesi). */
  nodes: number;
}

function isErrorLike(value: unknown): value is Error & Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && typeof (value as Error).message === 'string'
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * `err` serializer'ı: pino standardı (type/message/stack, enumerable alanlar, `cause` zinciri metne düzleşir,
 * `errors[]` → `aggregateErrors`) + tek geçişte maske:
 *   - `params`/`parameters`/`args`, SECRET_KEYS ve Postgres `detail`/`internal_query`/`where` anahtarları her
 *     derinlikte `[Redacted]` (büyük/küçük harf duyarsız; `toJSON` tanımlı nesne çıktısı üzerinden)
 *   - `message`/`stack` içindeki `params: <değerler>` satırı `params: [Redacted]` (zincirdeki gerçek `params`
 *     metniyle birebir; kalan satır — sürücünün kendi mesajı — korunur; bilinmeyen biçim için satır geneli ağ)
 *   - hata olmayan `err` değeri (düz nesne) yalnızca iç içe sır maskesinden geçer; ilkel değer olduğu gibi
 * Kaynak nesneler değiştirilmez (kopya üzerinden); döngüsel referans ve derinlik sınırlı.
 */
export function serializeError(value: unknown): unknown {
  const context: MaskContext = {
    paramTexts: collectParamTexts(value),
    path: new Set(),
    nodes: 0,
  };
  if (!isErrorLike(value)) {
    return typeof value === 'object' && value !== null ? maskTree(value, context, 0) : value;
  }
  // std serializer'ın taze nesnesi kopyalanır (alt değerler kaynağa referans → maske kopya üzerinde)
  const serialized: Record<string, unknown> = { ...pino.stdSerializers.err(value) };
  for (const key of Object.keys(serialized)) {
    serialized[key] = maskEntry(key, serialized[key], context, 1);
  }
  return serialized;
}

function maskEntry(key: string, value: unknown, context: MaskContext, depth: number): unknown {
  if (MASKED_KEY_SET.has(key.toLowerCase())) return REDACT_CENSOR;
  if ((key === 'message' || key === 'stack') && typeof value === 'string') {
    return scrubParamsText(value, context.paramTexts);
  }
  return maskTree(value, context, depth);
}

function maskTree(value: unknown, context: MaskContext, depth: number): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MASK_DEPTH_MAX || context.nodes >= MASK_NODES_MAX) return MASK_TRUNCATED;
  if (context.path.has(value)) return '[Circular]';
  context.nodes += 1;
  context.path.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => maskTree(item, context, depth + 1));
    if (value instanceof Date) return value;
    // pino `toJSON`'u çağırarak yazar: dar `toJSON` + geniş enumerable alan taşıyan nesne kopyayla DAHA ÇOK sızmasın
    const json = toJsonValue(value);
    if (json !== value) return maskTree(json, context, depth + 1);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = maskEntry(key, item, context, depth + 1);
    }
    return out;
  } finally {
    context.path.delete(value);
  }
}

function toJsonValue(value: object): unknown {
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  return typeof toJSON === 'function' ? (toJSON.call(value) as unknown) : value;
}

/** Hata ağacındaki (`cause` zinciri, `errors[]`, hata-benzeri alt alanlar) `params` metinleri. */
function collectParamTexts(root: unknown): string[] {
  const texts: string[] = [];
  const seen = new Set<object>();
  const stack: unknown[] = [root];
  while (stack.length > 0 && seen.size < PARAM_SOURCE_NODES_MAX) {
    const node = stack.pop();
    if (!isErrorLike(node) || seen.has(node)) continue;
    seen.add(node);
    for (const key of PARAM_KEYS) {
      if (key in node && node[key] !== undefined) {
        const text = String(node[key]);
        if (text !== '') texts.push(text);
      }
    }
    stack.push(node.cause);
    if (Array.isArray(node['errors'])) stack.push(...node['errors']);
    for (const item of Object.values(node)) if (isErrorLike(item)) stack.push(item);
  }
  return texts;
}

function scrubParamsText(text: string, paramTexts: readonly string[]): string {
  let out = text;
  for (const params of paramTexts) {
    out = out.split(`params: ${params}`).join(`params: ${REDACT_CENSOR}`);
  }
  return out.replace(PARAMS_LINE_RE, `params: ${REDACT_CENSOR}`);
}

// ---------- logger ----------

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
      err: serializeError,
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

// ---------- boot ----------

/**
 * Boot adımı (BG-15, BL-01 ailesi — sink: boot): `assertAppRole` / `assertSessionTimeouts` gibi top-level await
 * adımları hata verirse ham sürücü hatası (`Failed query … params: …`) stderr'e basılmaz — `log.fatal({ err })`
 * (`serializeError` maskesi) → `exit(1)`. CLI `fail()` (K-46) ile aynı ilke.
 */
export async function bootStep<T>(
  log: Logger,
  label: string,
  fn: () => Promise<T>,
  exit: (code: number) => never = (code) => process.exit(code),
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    log.fatal({ err }, `boot failed: ${label}`);
    return exit(1);
  }
}
