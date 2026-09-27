import { RateLimitedError, type Clock } from '@orbit/core';
import {
  RATE_LIMIT_HEADERS,
  type RateLimitGroup,
  type RateLimitRouteConfig,
  type RateLimitScope,
  type RateLimitedDetails,
} from '@orbit/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

import { isPreflightPassthrough } from './pipeline.js';

import type { RateLimitKey, RateLimitOutcome, RateLimiter } from '../rate-limit/limiter.js';
import {
  RATE_LIMIT_WINDOW_MS,
  compilePolicy,
  scalePolicy,
  type CompiledLimit,
  type CompiledPolicy,
  type PolicySlot,
  type RateLimitPolicy,
} from '../rate-limit/policy.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** ADR-0006 §3: `auth` | `admin` | `false` (limitsiz). Yoksa metottan türetilir. */
    rateLimit?: RateLimitRouteConfig;
  }
}

export interface RateLimitOptions {
  policy: RateLimitPolicy;
  /** Paylaşılan durum (Redis). */
  limiter: RateLimiter;
  /** `limiter` hata verince (Redis kesintisi) instance-yerel yedek; fail-closed gruplar yedeğe düşmez. */
  fallback?: RateLimiter;
  clock: Clock;
  /** `false` → plugin hiçbir şey yapmaz (yalnızca prod dışı; config reddeder). */
  enabled?: boolean;
  /** Anahtar ön eki (test izolasyonu). */
  keyPrefix?: string;
}

/** Redis erişilemezken bile açık kalmaması gereken gruplar (ADR-0006 §3 tablosu). */
const FAIL_CLOSED_GROUPS: ReadonlySet<RateLimitGroup> = new Set<RateLimitGroup>(['auth']);
/** Fallback politikası çarpanı: N instance'ta N× gevşemenin kaba telafisi (ADR-0006 §3). */
const FALLBACK_FACTOR = 0.5;
const UNAVAILABLE_RETRY_AFTER_MS = 5_000;
const WARN_THROTTLE_MS = 30_000;

/** Bir kararda birlikte denetlenen anahtar: kimliği, kapsamı ve politika yuvası. */
interface LimitTarget {
  readonly key: string;
  readonly scope: RateLimitScope;
  readonly slot: PolicySlot;
}

/** Metottan/etiketten grup (ADR-0006 §3); `false` etiketi → `null` (limitsiz). */
export function resolveGroup(request: FastifyRequest): RateLimitGroup | null {
  const tagged = request.routeOptions.config.rateLimit;
  if (tagged === false) return null;
  if (tagged !== undefined) return tagged;
  const isPublic = (request.routeOptions.config.auth ?? 'member') === 'public';
  if (isPublic && request.routeOptions.url?.startsWith('/auth/')) return 'auth';
  return request.method === 'GET' || request.method === 'HEAD' ? 'read' : 'write';
}

/**
 * Pipeline adımı (M7-P4): authenticate'ten SONRA (aktör bilinir), tenantContext'ten ÖNCE (askıdaki üye de
 * sayılır). Kimlikli istek: aktör (userId) + tenant toplamı anahtarları; kimliksiz: IP anahtarı.
 * Red: 429 `RATE_LIMITED` + `Retry-After`; her sınırlı yanıtta `RateLimit-*` başlıkları.
 */
async function rateLimitPlugin(app: FastifyInstance, options: RateLimitOptions): Promise<void> {
  if (options.enabled === false) return;
  const prefix = options.keyPrefix ?? 'orbit:rl';
  const primary = compilePolicy(options.policy);
  const degraded = compilePolicy(scalePolicy(options.policy, FALLBACK_FACTOR));
  let lastWarnMs = Number.NEGATIVE_INFINITY;

  const warnThrottled = (
    request: FastifyRequest,
    nowMs: number,
    error: unknown,
    message: string,
  ): void => {
    if (nowMs - lastWarnMs < WARN_THROTTLE_MS) return;
    lastWarnMs = nowMs;
    request.log.warn({ err: error }, message);
  };

  /** Birincil limiter; hata → fail-closed grup reddi ya da ölçeklenmiş politikayla yedek. */
  const decide = async (
    request: FastifyRequest,
    reply: FastifyReply,
    group: RateLimitGroup,
    targets: LimitTargets,
    nowMs: number,
  ): Promise<{ outcome: RateLimitOutcome; policy: CompiledPolicy }> => {
    try {
      return {
        outcome: await options.limiter.check(keysOf(targets, primary), nowMs),
        policy: primary,
      };
    } catch (error) {
      if (FAIL_CLOSED_GROUPS.has(group) || !options.fallback) {
        warnThrottled(request, nowMs, error, 'rate limiter erişilemez: fail-closed (429)');
        reject(reply, {
          group,
          scope: targets[0].scope,
          retryAfterMs: UNAVAILABLE_RETRY_AFTER_MS,
          reason: 'LIMITER_UNAVAILABLE',
        });
      }
      warnThrottled(
        request,
        nowMs,
        error,
        `rate limiter erişilemez: instance-yerel yedek (politika ×${FALLBACK_FACTOR})`,
      );
      return {
        outcome: await options.fallback.check(keysOf(targets, degraded), nowMs),
        policy: degraded,
      };
    }
  };

  app.addHook('onRequest', async (request, reply) => {
    if (isPreflightPassthrough(request)) return;
    const group = resolveGroup(request);
    if (group === null) return;

    const targets = targetsFor(request, group, prefix);
    const nowMs = options.clock.now().getTime();
    const { outcome, policy } = await decide(request, reply, group, targets, nowMs);
    const target = targets[outcome.index] ?? targets[0];
    setRateLimitHeaders(reply, policy[target.slot], outcome);
    if (!outcome.allowed) {
      reject(reply, { group, scope: target.scope, retryAfterMs: outcome.retryAfterMs });
    }
  });
}

/** Bir kararın hedefleri: en az bir öğe (tuple tipi `targets[0]` için `!` gerektirmez). */
type LimitTargets = readonly [LimitTarget, ...LimitTarget[]];

/**
 * Kimlikli: [aktör, tenant]; kimliksiz: [ip] (ADR-0006 §2). IP bilinmiyorsa ortak `unknown` kovası (fail-closed).
 * Aktör = kullanıcı × kimlik türü (BG-48, ADR-0006 §3): oturum `…:{userId}:{group}`, Bearer `…:{userId}:bearer:{group}` —
 * sızan token sahibin çerezli kovalarını (token iptali dahil) tüketemez; kullanıcının TÜM token'ları tek Bearer kovası
 * (token basarak çoğaltma yok, çarpan ≤ 2×); tenant `_all` ikisine ortak (tavan değişmez).
 */
function targetsFor(request: FastifyRequest, group: RateLimitGroup, prefix: string): LimitTargets {
  const auth = request.auth;
  if (auth) {
    const actor = auth.kind === 'session' ? auth.userId : `${auth.userId}:bearer`;
    return [
      { key: `${prefix}:${auth.tenantId}:${actor}:${group}`, scope: 'actor', slot: group },
      { key: `${prefix}:${auth.tenantId}:_all`, scope: 'tenant', slot: 'tenant' },
    ];
  }
  return [{ key: `${prefix}:ip:${request.ip || 'unknown'}:${group}`, scope: 'ip', slot: group }];
}

function keysOf(targets: readonly LimitTarget[], policy: CompiledPolicy): RateLimitKey[] {
  return targets.map((t) => ({ key: t.key, policy: policy[t.slot].gcra }));
}

function setRateLimitHeaders(
  reply: FastifyReply,
  compiled: CompiledLimit,
  outcome: RateLimitOutcome,
): void {
  reply.header(RATE_LIMIT_HEADERS.limit, String(compiled.limit.perMinute));
  reply.header(RATE_LIMIT_HEADERS.remaining, String(outcome.remaining));
  reply.header(RATE_LIMIT_HEADERS.reset, String(Math.ceil(outcome.resetMs / 1000)));
  reply.header(
    RATE_LIMIT_HEADERS.policy,
    `${compiled.limit.perMinute};w=${RATE_LIMIT_WINDOW_MS / 1000};burst=${compiled.limit.burst}`,
  );
}

/** `Retry-After` (sn, ≥ 1) + 429 tek yerde; `details` sözleşmesi `@orbit/contracts`. */
function reject(reply: FastifyReply, details: RateLimitedDetails): never {
  reply.header(
    RATE_LIMIT_HEADERS.retryAfter,
    String(Math.max(1, Math.ceil(details.retryAfterMs / 1000))),
  );
  throw new RateLimitedError(
    details.reason === 'LIMITER_UNAVAILABLE' ? 'Rate limiter unavailable' : 'Too many requests',
    { details },
  );
}

export const rateLimit = fp(rateLimitPlugin, {
  name: 'rate-limit',
  dependencies: ['authenticate'],
});
