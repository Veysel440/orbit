import { InternalError, uuidv7 } from '@orbit/core';
import { tenantOfHandle } from '@orbit/db';
import { PermissionSchema, UuidSchema, type BrowsableProjectsDto } from '@orbit/contracts';
import { z } from 'zod';

import { computeBrowsable } from '../domain/browse.js';
import { EffectiveRulesSchema, type EffectiveRules } from '../domain/effective.js';
import { cacheKeys, type CacheKeys } from './cache-keys.js';
import { inTx, isReadCtx, type AuthzCtx, type AuthzDeps, type AuthzLoadCtx } from './context.js';
import { L1Cache } from './l1-cache.js';

/**
 * Etkin kurallar / browsable cache orkestrasyonu (plan §7.5; A3: K-19, K-20, K-49).
 *
 *  L1 (process içi, TTL 500 ms) → L2 (Redis; tek pipeline "gens + data", 1 RTT) → DB.
 *  Gen'ler HESAPLAMADAN ÖNCE okunur; yazılan değer o gen'leri taşır → hesap sırasında bump olduysa
 *  değer eski gen'le kaydedilir ve bir sonraki okumada reddedilir (stale servis yok, kayıp yok).
 *
 *  TX SINIRI (K-20): L1/L2 hit tx açmaz (tembel `AuthzReadCtx`). Miss'te hesap kısa bir tx'te koşar; eksik gen
 *  üretimi (`SET NX GET`) ve L2 yazımı o tx commit'lendikten SONRA yapılır. Okuma anında eksik olan gen'in yeni
 *  değeri adayımız değilse (araya bump / başka yazar girdi) L2 yazılmaz → sonraki okuma yeniden hesaplar.
 *  Tx'i çağıran açmışsa (`AuthzCtx`: komutlar) L2 okunur ama gen/L2 yazılmaz (commit'lenmemiş durum cache'e girmez).
 *
 *  BİLİNMEYEN PROJE (K-19): `ProjectsReadPort` projeyi tanımıyorsa karar yine hesaplanır (K8) ama gen/L2
 *  yazılmaz (yalnızca L1) → rastgele projectId paylaşımlı Redis'i büyütemez.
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
    z.object({ all: z.literal(false), projectIds: z.array(UuidSchema) }).strict(),
  ]),
});

export interface EffectiveLoader {
  load(ctx: AuthzLoadCtx, userId: string, projectId: string): Promise<EffectiveRules>;
  loadBrowsable(ctx: AuthzLoadCtx, userId: string): Promise<BrowsableProjectsDto>;
  /** Test/ölçüm: L1'i boşalt. */
  clearL1(): void;
  readonly keys: CacheKeys;
  /** Ölçüm: son çağrının kaynağı. */
  readonly stats: {
    l1Hits: number;
    l2Hits: number;
    misses: number;
    cacheErrors: number;
    parseErrors: number;
  };
}

type Source = 'l1' | 'l2' | 'db';

/** L2 okuması: `gens === null` → cache erişilemedi; `hit` → gen'leri eşleşen geçerli değer. */
interface L2Read<T> {
  gens: (string | null)[] | null;
  hit: T | null;
}

type Parsed<T> = { ok: true; value: T | null } | { ok: false };

const utf8 = new TextEncoder();

/** Tek WARN kaynağı için seyreltme: ilk olay hemen, sonrakiler aralık dolunca `suppressed` sayısıyla. */
function throttledWarn(
  deps: Pick<AuthzDeps, 'clock' | 'log' | 'options'>,
  msg: string,
): (fields: Record<string, unknown>) => void {
  let lastAtMs = Number.NEGATIVE_INFINITY;
  let suppressed = 0;
  return (fields) => {
    const nowMs = deps.clock.now().getTime();
    if (nowMs - lastAtMs < deps.options.cacheWarnIntervalMs) {
      suppressed += 1;
      return;
    }
    lastAtMs = nowMs;
    deps.log.warn({ ...fields, suppressed }, msg);
    suppressed = 0;
  };
}

/**
 * Cache anahtarının tenant'ı (BG-05): tembel bağlamda `authzReadCtx()`'in kanonik değeri (tutamak `withTx`'te
 * denetlenir); eager bağlamda TUTAMAKTAN — literal `{ tx: A, tenantId: B }` B'nin girdisini A'nın verisiyle
 * dolduramaz. Ne markalı okuma bağlamı ne tx taşıyan bağlam → programlama hatası.
 */
function tenantOfCtx(ctx: AuthzLoadCtx): string {
  if (isReadCtx(ctx)) return ctx.tenantId;
  if (!('tx' in ctx) || !ctx.tx) {
    throw new InternalError('authz: bağlam ne authzReadCtx() ne de tx taşıyan AuthzCtx');
  }
  return tenantOfHandle(ctx.tx, ctx.tenantId, 'authz loader');
}

export function createEffectiveLoader(deps: AuthzDeps): EffectiveLoader {
  const { cache, clock, options } = deps;
  const keys = cacheKeys(options.keyPrefix);
  const l1Eff = new L1Cache<EffectiveRules>(clock, deps.l1);
  const l1Browse = new L1Cache<BrowsableProjectsDto>(clock, deps.l1);
  const stats = { l1Hits: 0, l2Hits: 0, misses: 0, cacheErrors: 0, parseErrors: 0 };

  const warnUnavailable = throttledWarn(
    deps,
    'authz cache erişilemiyor: DB fallback (fail-safe), yalnızca L1 yazılır',
  );
  const warnCorrupt = throttledWarn(deps, 'authz L2 girdisi bozuk: yok sayıldı, DB fallback');
  const warnOversize = throttledWarn(deps, 'authz L2 değeri bayt tavanını aşıyor: yalnızca L1');
  const warnUnknownPermission = throttledWarn(
    deps,
    'authz: katalog dışı izinli grant satırı yok sayıldı',
  );
  const warnUnassigned = throttledWarn(
    deps,
    'proje için scheme ataması yok; tenant varsayılanı kullanılıyor',
  );

  const count = (source: Source): void => {
    if (source === 'l1') stats.l1Hits += 1;
    else if (source === 'l2') stats.l2Hits += 1;
    else stats.misses += 1;
  };

  const cacheFailed = (error: unknown, op: string): void => {
    stats.cacheErrors += 1;
    warnUnavailable({ err: error, op, cacheErrors: stats.cacheErrors });
  };

  function safeJson(data: string): unknown {
    try {
      return JSON.parse(data) as unknown;
    } catch {
      return undefined;
    }
  }

  /** Gen uyuşmazlığı/eksikliği miss'tir; şema dışı değer parse hatasıdır (BL-110: sayaç + seyreltilmiş WARN). */
  async function readL2<T>(
    dataKey: string,
    genKeys: readonly string[],
    parse: (data: string, gens: readonly string[]) => Parsed<T>,
  ): Promise<L2Read<T>> {
    let read: { data: string | null; gens: (string | null)[] };
    try {
      read = await cache.readWithGens(dataKey, genKeys);
    } catch (error) {
      cacheFailed(error, 'read');
      return { gens: null, hit: null };
    }
    const { data, gens } = read;
    if (data === null) return { gens, hit: null };
    const present = gens.filter((gen): gen is string => gen !== null);
    const parsed = parse(data, present.length === gens.length ? present : []);
    if (!parsed.ok) {
      stats.parseErrors += 1;
      warnCorrupt({ key: dataKey, parseErrors: stats.parseErrors });
      return { gens, hit: null };
    }
    return { gens, hit: parsed.value };
  }

  /**
   * Post-commit L2 dolumu: okuma anında eksik gen'leri SET NX GET ile üretir (K7: asla paylaşılan varsayılan
   * yok); biri adayımızdan farklı dönerse araya yazar girmiştir → yazma. Değer tavanı (K-49) aşılırsa yazma.
   */
  async function fillL2(
    dataKey: string,
    genKeys: readonly string[],
    readGens: readonly (string | null)[],
    build: (gens: readonly string[]) => unknown,
  ): Promise<void> {
    try {
      const gens = await Promise.all(
        genKeys.map(async (key, i) => {
          const existing = readGens[i] ?? null;
          if (existing !== null) return existing;
          const candidate = uuidv7();
          const stored = await cache.setIfAbsent(key, candidate, options.genTtlSec);
          return stored === candidate ? candidate : null;
        }),
      );
      const ready = gens.filter((gen): gen is string => gen !== null);
      if (ready.length !== genKeys.length) return;
      const value = JSON.stringify(build(ready));
      const bytes = utf8.encode(value).length;
      if (bytes > options.l2MaxValueBytes) {
        warnOversize({ key: dataKey, bytes, limit: options.l2MaxValueBytes });
        return;
      }
      await cache.set(dataKey, value, options.l2TtlSec);
    } catch (error) {
      cacheFailed(error, 'write');
    }
  }

  async function computeEffective(
    ctx: AuthzCtx,
    userId: string,
    projectId: string,
  ): Promise<{ entry: EffectiveRules; projectKnown: boolean }> {
    // bağımsız okumalar paralel (aynı tx bağlantısında pipeline; perf review #9: 5-6 sıralı RTT → 2 aşama)
    const [membership, assignment, project, groupIds] = await Promise.all([
      deps.identity.getMembership(ctx.tx, userId),
      deps.repo.assignments.get(ctx, projectId),
      deps.projects.findById(ctx.tx, projectId),
      deps.identity.getGroupIdsOf(ctx.tx, userId),
    ]);
    const projectKnown = project !== null;
    const schemeId = assignment?.schemeId ?? (await deps.repo.schemes.findDefault(ctx))?.id ?? null;
    if (!membership || membership.status !== 'active') {
      const entry: EffectiveRules = {
        membership: membership?.status ?? 'none',
        isTenantAdmin: membership?.isTenantAdmin ?? false,
        schemeId,
        isLead: false,
        rules: [],
      };
      return { entry, projectKnown };
    }
    if (!assignment && project) {
      // K1 güvenlik ağı: initProject açık atama yapmalıydı; eski/başlatılmamış proje varsayılanı kullanır
      warnUnassigned({ tenantId: ctx.tenantId, projectId, schemeId });
    }
    const isLead = project?.leadId === userId;
    const loaded = schemeId
      ? await deps.repo.effective.loadRules(ctx, { schemeId, projectId, userId, groupIds, isLead })
      : [];
    // BL-110: katalog dışı izin (DB'de CHECK yok) kuralı L2 şemasını bozar → kalıcı miss; burada düşer
    const rules = loaded.filter((rule) => PermissionSchema.safeParse(rule.permission).success);
    if (rules.length !== loaded.length) {
      warnUnknownPermission({
        tenantId: ctx.tenantId,
        schemeId,
        dropped: loaded.length - rules.length,
      });
    }
    const entry: EffectiveRules = {
      membership: 'active',
      isTenantAdmin: membership.isTenantAdmin,
      schemeId,
      isLead,
      rules,
    };
    return { entry, projectKnown };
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

    async load(ctx, rawUserId, rawProjectId) {
      const tenantId = tenantOfCtx(ctx);
      const userId = rawUserId.toLowerCase();
      const projectId = rawProjectId.toLowerCase();
      const l1Key = `${tenantId}:${userId}:${projectId}`;
      const l1 = l1Eff.get(l1Key);
      if (l1) {
        count('l1');
        return l1;
      }
      const dataKey = keys.effective(tenantId, userId, projectId);
      const genKeys = [
        keys.genTenant(tenantId),
        keys.genUser(tenantId, userId),
        keys.genProject(tenantId, projectId),
      ];
      const { gens, hit } = await readL2(dataKey, genKeys, (data, current) => {
        const parsed = CachedEffective.safeParse(safeJson(data));
        if (!parsed.success) return { ok: false };
        const { t, u, p } = parsed.data.gens;
        const fresh = t === current[0] && u === current[1] && p === current[2];
        return { ok: true, value: fresh ? parsed.data.entry : null };
      });
      if (hit) {
        count('l2');
        l1Eff.set(l1Key, hit);
        return hit;
      }
      count('db');
      const { entry, projectKnown } = await inTx(ctx, (txCtx) =>
        computeEffective(txCtx, userId, projectId),
      );
      l1Eff.set(l1Key, entry);
      if (gens && projectKnown && isReadCtx(ctx)) {
        await fillL2(dataKey, genKeys, gens, ([t, u, p]) => ({ gens: { t, u, p }, entry }));
      }
      return entry;
    },

    async loadBrowsable(ctx, rawUserId) {
      const tenantId = tenantOfCtx(ctx);
      const userId = rawUserId.toLowerCase();
      const l1Key = `${tenantId}:${userId}`;
      const l1 = l1Browse.get(l1Key);
      if (l1) {
        count('l1');
        return l1;
      }
      const dataKey = keys.browse(tenantId, userId);
      const genKeys = [
        keys.genTenant(tenantId),
        keys.genUser(tenantId, userId),
        keys.genBrowse(tenantId),
      ];
      const { gens, hit } = await readL2(dataKey, genKeys, (data, current) => {
        const parsed = CachedBrowse.safeParse(safeJson(data));
        if (!parsed.success) return { ok: false };
        const { t, u, b } = parsed.data.gens;
        const fresh = t === current[0] && u === current[1] && b === current[2];
        return { ok: true, value: fresh ? parsed.data.result : null };
      });
      if (hit) {
        count('l2');
        l1Browse.set(l1Key, hit);
        return hit;
      }
      count('db');
      const result = await inTx(ctx, (txCtx) => computeBrowsableFor(txCtx, userId));
      l1Browse.set(l1Key, result);
      if (gens && isReadCtx(ctx)) {
        await fillL2(dataKey, genKeys, gens, ([t, u, b]) => ({ gens: { t, u, b }, result }));
      }
      return result;
    },
  };
}
