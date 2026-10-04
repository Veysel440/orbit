import {
  invalidateForCleanup,
  type CleanupRemoved,
  type CleanupTarget,
} from '../domain/cleanup.js';
import { authzCtx, type AuthzCtx, type AuthzDeps } from './context.js';
import type { CreatedBefore } from './ports.js';
import { publishAuthzChanged } from './events.js';

export interface CleanupResult {
  removed: CleanupRemoved;
  published: boolean;
}

/**
 * Referans temizliği komutu (plan §8.2; BL-91): tetikleyici (`authz.referential-cleanup` consumer'ı, ileride CLI /
 * M1 senkron yol) yalnızca hedefi verir. Silme çağıranın tx'inde (`ctx.tx` — consumer'da event'in tenant tx'i);
 * bir şey silindiyse AYNI tx'te tam 1 `authz.changed{cleanup}` (sistem işi: aktör yok). Idempotent: ikinci koşuda
 * 0 satır → event yok. Tenant tutamaktan doğrulanır (bağlamın iddiası değil); tetikleyici event'e değil güncel duruma
 * güvenilir (A6b review; A7b): grup hâlâ varsa hiçbir şey silinmez (BG-67); üyelik hedefleri UZLAŞTIRMADIR (BG-68) —
 * üyelik varsa yalnızca üyelikten ÖNCE (`created_at < sinceExact`), yoksa bu tx'in başlangıcından önce (`'tx_start'`,
 * BL-201) yazılmış kalıntılar silinir. Sahte / geç / tekrar teslim edilen event mevcut üyeliğin satırlarına dokunamaz.
 * ÖNKOŞUL: `run` tetikleyicinin commit'inden sonra açılan tx'te çağrılır (consumer); senkron yol eklenirse sınır
 * okumanın `statement_timestamp()`'inden alınmalı (`DbBound`).
 */
export interface CleanupCommands {
  run(ctx: AuthzCtx, target: CleanupTarget): Promise<CleanupResult>;
}

const NOTHING: CleanupRemoved = { actors: 0, grants: 0, assignments: 0 };

export function createCleanupCommands(
  deps: Pick<AuthzDeps, 'repo' | 'outbox' | 'identity'>,
): CleanupCommands {
  async function removeActor(
    ctx: AuthzCtx,
    actor: { type: 'user' | 'group'; id: string },
    createdBefore?: CreatedBefore,
  ): Promise<CleanupRemoved> {
    const opts = createdBefore === undefined ? undefined : { createdBefore };
    const actors = await deps.repo.roleActors.deleteByActor(ctx, actor, opts);
    const grants = await deps.repo.grants.deleteByGrantee(ctx, actor.type, actor.id, opts);
    return { actors, grants: grants.length, assignments: 0 };
  }

  async function remove(ctx: AuthzCtx, target: CleanupTarget): Promise<CleanupRemoved> {
    switch (target.cause) {
      case 'group_deleted': {
        // BG-67: grup hâlâ varsa event sahte/bayat (id yeniden kullanılmaz) → hiçbir şey silinmez
        if ((await deps.identity.groupsExist(ctx.tx, [target.groupId])).size > 0) return NOTHING;
        return removeActor(ctx, { type: 'group', id: target.groupId });
      }
      case 'member_removed':
      case 'member_invited': {
        // BG-68 uzlaştırma: sınır event'ten değil güncel üyelikten (µs DB metni; SQL'de karşılaştırılır). Üyelik yoksa
        // sınır bu tx'in başlangıcı (BL-201): okumadan sonra commit eden yeniden davet + yeni yazım silinmez
        const membership = await deps.identity.getMembership(ctx.tx, target.userId);
        return removeActor(
          ctx,
          { type: 'user', id: target.userId },
          membership?.sinceExact ?? 'tx_start',
        );
      }
      case 'project_deleted': {
        const actors = await deps.repo.roleActors.deleteByProject(ctx, target.projectId);
        const assignment = await deps.repo.assignments.delete(ctx, target.projectId);
        return { actors, grants: 0, assignments: assignment ? 1 : 0 };
      }
    }
  }

  return {
    async run(claimed, target) {
      // silmeden ÖNCE: iddia edilen tenant tutamakla uyuşmazsa InternalError (PG repository tenant'ı tutamaktan okur)
      const ctx = authzCtx(claimed.tx, claimed.tenantId);
      const removed = await remove(ctx, target);
      const invalidate = invalidateForCleanup(target, removed);
      if (!invalidate) return { removed, published: false };
      await publishAuthzChanged(
        deps,
        { tx: ctx.tx },
        { type: 'tenant_authz', id: ctx.tenantId },
        {
          kind: 'cleanup',
          cause: target.cause,
          removedActors: removed.actors,
          removedGrants: removed.grants,
          removedAssignments: removed.assignments,
        },
        invalidate,
      );
      return { removed, published: true };
    },
  };
}
