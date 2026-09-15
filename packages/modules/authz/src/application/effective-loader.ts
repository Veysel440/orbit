import { uuidv7 } from '@orbit/core';
import type { BrowsableProjectsDto } from '@orbit/contracts';
import { z } from 'zod';

import { computeBrowsable } from '../domain/browse.js';
import { EffectiveRulesSchema, type EffectiveRules } from '../domain/effective.js';
import { L1Cache } from '../infrastructure/l1-cache.js';
import { cacheKeys, type CacheKeys } from './cache-keys.js';
import type { AuthzCtx, AuthzDeps } from './context.js';

/**
 * Etkin kurallar / browsable cache orkestrasyonu (plan §7.5).
 *
 *  L1 (process içi, TTL 500 ms) → L2 (Redis; tek pipeline "gens + data", 1 RTT) → DB.
 *  Gen'ler HESAPLAMADAN ÖNCE okunur; yazılan değer o gen'leri taşır → hesap sırasında bump olduysa
 *  değer eski gen'le kaydedilir ve bir sonraki okumada reddedilir (stale servis yok, kayıp yok).
 *
 *  FAIL-SAFE (kullanıcı kararı, M7-P3): L2 erişilemezse (bağlantı reddi / komut zaman aşımı / bozuk veri)
 *  karar ASLA deny'a düşmez — kaynak DB'den hesaplanır, WARN loglanır (log fırtınasına karşı seyreltilmiş),
 *  sonuç yalnızca L1'e yazılır. Redis geri gelince L2 tekrar dolar. Karar hiçbir zaman fail-open değildir
 *  (DB doğruluk kaynağıdır).
 */

const CachedEffective = z.object({
  gens: z.object({ t: z.string(), u: z.string(), p: z.string() }),
  entry: EffectiveRulesSchema,
});

const CachedBrowse = z.object({
  gens: z.object({ t: z.string(), u: z.string(), b: z.string() }),
  result: z.union([
    z.object({ all: z.literal(true) }).strict(),
    z.object({ all: z.literal(false), projectIds: z.array(z.uuid()) }).strict(),
  ]),
});

export interface EffectiveLoader {
  load(ctx: AuthzCtx, userId: string, projectId: string): Promise<EffectiveRules>;
  loadBrowsable(ctx: AuthzCtx, userId: string): Promise<BrowsableProjectsDto>;
  /** Test/ölçüm: L1'i boşalt. */
  clearL1(): void;
  readonly keys: CacheKeys;
  /** Ölçüm: son çağrının kaynağı. */
  readonly stats: { l1Hits: number; l2Hits: number; misses: number; cacheErrors: number };
}

type Source = 'l1' | 'l2' | 'db';

export function createEffectiveLoader(deps: AuthzDeps): EffectiveLoader {
  const { cache, clock, log, options } = deps;
  const keys = cacheKeys(options.keyPrefix);
  const l1Eff = new L1Cache<EffectiveRules>(clock, deps.l1);
  const l1Browse = new L1Cache<BrowsableProjectsDto>(clock, deps.l1);
  const stats = { l1Hits: 0, l2Hits: 0, misses: 0, cacheErrors: 0 };
  let lastWarnAtMs = Number.NEGATIVE_INFINITY;

  const count = (source: Source): void => {
    if (source === 'l1') stats.l1Hits += 1;
    else if (source === 'l2') stats.l2Hits += 1;
    else stats.misses += 1;
  };

  /** WARN seyreltmesi: ilk hata hemen, sonrakiler `cacheWarnIntervalMs` aralıkla. Sayaç her hatada artar. */
  const warnCacheUnavailable = (error: unknown, op: string): void => {
    stats.cacheErrors += 1;
    const nowMs = clock.now().getTime();
    if (nowMs - lastWarnAtMs < options.cacheWarnIntervalMs) return;
    lastWarnAtMs = nowMs;
    log.warn(
      { err: error, op, cacheErrors: stats.cacheErrors },
      'authz cache erişilemiyor: DB fallback (fail-safe), yalnızca L1 yazılır',
    );
  };

  /** Eksik gen'leri SET NX GET ile üretir (asla paylaşılan varsayılan kullanılmaz — K7). */
  const ensureGens = async (
    genKeys: readonly string[],
    raw: readonly (string | null)[],
  ): Promise<string[]> => {
    const out: string[] = [];
    for (let i = 0; i < genKeys.length; i += 1) {
      const key = genKeys[i] as string;
      const existing = raw[i] ?? null;
      out.push(existing ?? (await cache.setIfAbsent(key, uuidv7(), options.genTtlSec)));
    }
    return out;
  };

  /**
   * Ortak L2 okuma: `{ gens, cached }` — `gens === null` → cache erişilemedi (DB fallback);
   * `cached === null` → miss (gen uyuşmazlığı / yok / bozuk).
   */
  async function readL2<T>(
    dataKey: string,
    genKeys: readonly string[],
    parse: (data: string, gens: string[]) => T | null,
  ): Promise<{ gens: string[] | null; cached: T | null }> {
    try {
      const { data, gens: raw } = await cache.readWithGens(dataKey, genKeys);
      const gens = await ensureGens(genKeys, raw);
      if (data === null) return { gens, cached: null };
      return { gens, cached: parse(data, gens) };
    } catch (error) {
      warnCacheUnavailable(error, 'read');
      return { gens: null, cached: null };
    }
  }

  async function writeL2(dataKey: string, value: unknown): Promise<void> {
    try {
      await cache.set(dataKey, JSON.stringify(value), options.l2TtlSec);
    } catch (error) {
      warnCacheUnavailable(error, 'write');
    }
  }

  function safeJson(data: string): unknown {
    try {
      return JSON.parse(data) as unknown;
    } catch {
      return undefined;
    }
  }

  async function computeEffective(
    ctx: AuthzCtx,
    userId: string,
    projectId: string,
  ): Promise<EffectiveRules> {
    // bağımsız okumalar paralel (aynı tx bağlantısında pipeline; perf review #9: 5-6 sıralı RTT → 2 aşama)
    const [membership, assignment, project, groupIds] = await Promise.all([
      deps.identity.getMembership(ctx.tx, userId),
      deps.repo.assignments.get(ctx, projectId),
      deps.projects.findById(ctx.tx, projectId),
      deps.identity.getGroupIdsOf(ctx.tx, userId),
    ]);
    const schemeId = assignment?.schemeId ?? (await deps.repo.schemes.findDefault(ctx))?.id ?? null;
    if (!membership || membership.status !== 'active') {
      return {
        membership: membership?.status ?? 'none',
        isTenantAdmin: membership?.isTenantAdmin ?? false,
        schemeId,
        isLead: false,
        rules: [],
      };
    }
    if (!assignment && project) {
      // K1 güvenlik ağı: initProject açık atama yapmalıydı; eski/başlatılmamış proje varsayılanı kullanır
      log.warn(
        { tenantId: ctx.tenantId, projectId, schemeId },
        'proje için scheme ataması yok; tenant varsayılanı kullanılıyor',
      );
    }
    const isLead = project?.leadId === userId;
    const rules = schemeId
      ? await deps.repo.effective.loadRules(ctx, { schemeId, projectId, userId, groupIds, isLead })
      : [];
    return {
      membership: 'active',
      isTenantAdmin: membership.isTenantAdmin,
      schemeId,
      isLead,
      rules,
    };
  }

  async function computeBrowsableFor(ctx: AuthzCtx, userId: string): Promise<BrowsableProjectsDto> {
    const membership = await deps.identity.getMembership(ctx.tx, userId);
    const membershipActive = membership?.status === 'active';
    if (!membershipActive) return { all: false, projectIds: [] };
    if (membership?.isTenantAdmin) return { all: true };
    const groupIds = await deps.identity.getGroupIdsOf(ctx.tx, userId);
    const defaultSchemeId = (await deps.repo.schemes.findDefault(ctx))?.id ?? null;
    const [projects, assignments, staticIds, roleProjectIds, leadIds] = await Promise.all([
      deps.projects.listAll(ctx.tx),
      deps.repo.assignments.listAll(ctx),
      deps.repo.browse.staticSchemeIds(ctx, userId, groupIds),
      deps.repo.browse.roleProjectIds(ctx, userId, groupIds, defaultSchemeId),
      deps.repo.browse.leadSchemeIds(ctx),
    ]);
    return computeBrowsable({
      userId,
      membershipActive,
      isTenantAdmin: false,
      projects: projects.filter((project) => !project.archived),
      assignments,
      defaultSchemeId,
      staticSchemeIds: new Set(staticIds),
      roleProjectIds: new Set(roleProjectIds),
      leadSchemeIds: new Set(leadIds),
    });
  }

  return {
    keys,
    stats,
    clearL1: () => {
      l1Eff.clear();
      l1Browse.clear();
    },

    async load(ctx, userId, projectId) {
      const l1Key = `${ctx.tenantId}:${userId}:${projectId}`;
      const l1 = l1Eff.get(l1Key);
      if (l1) {
        count('l1');
        return l1;
      }
      const dataKey = keys.effective(ctx.tenantId, userId, projectId);
      const genKeys = [
        keys.genTenant(ctx.tenantId),
        keys.genUser(ctx.tenantId, userId),
        keys.genProject(ctx.tenantId, projectId),
      ];
      const { gens, cached } = await readL2(dataKey, genKeys, (data, current) => {
        const parsed = CachedEffective.safeParse(safeJson(data));
        if (!parsed.success) return null;
        const { t, u, p } = parsed.data.gens;
        return t === current[0] && u === current[1] && p === current[2] ? parsed.data.entry : null;
      });
      if (cached) {
        count('l2');
        l1Eff.set(l1Key, cached);
        return cached;
      }
      count('db');
      const entry = await computeEffective(ctx, userId, projectId);
      if (gens) await writeL2(dataKey, { gens: { t: gens[0], u: gens[1], p: gens[2] }, entry });
      l1Eff.set(l1Key, entry);
      return entry;
    },

    async loadBrowsable(ctx, userId) {
      const l1Key = `${ctx.tenantId}:${userId}`;
      const l1 = l1Browse.get(l1Key);
      if (l1) {
        count('l1');
        return l1;
      }
      const dataKey = keys.browse(ctx.tenantId, userId);
      const genKeys = [
        keys.genTenant(ctx.tenantId),
        keys.genUser(ctx.tenantId, userId),
        keys.genBrowse(ctx.tenantId),
      ];
      const { gens, cached } = await readL2(dataKey, genKeys, (data, current) => {
        const parsed = CachedBrowse.safeParse(safeJson(data));
        if (!parsed.success) return null;
        const { t, u, b } = parsed.data.gens;
        return t === current[0] && u === current[1] && b === current[2] ? parsed.data.result : null;
      });
      if (cached) {
        count('l2');
        l1Browse.set(l1Key, cached);
        return cached;
      }
      count('db');
      const result = await computeBrowsableFor(ctx, userId);
      if (gens) await writeL2(dataKey, { gens: { t: gens[0], u: gens[1], b: gens[2] }, result });
      l1Browse.set(l1Key, result);
      return result;
    },
  };
}
