import {
  invalidateForCleanup,
  type CleanupRemoved,
  type CleanupTarget,
} from '../domain/cleanup.js';
import { authzCtx, type AuthzCtx, type AuthzDeps } from './context.js';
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
 * güvenilir (A6b review).
 */
export interface CleanupCommands {
  run(ctx: AuthzCtx, target: CleanupTarget): Promise<CleanupResult>;
}

export function createCleanupCommands(deps: Pick<AuthzDeps, 'repo' | 'outbox'>): CleanupCommands {
  async function remove(ctx: AuthzCtx, target: CleanupTarget): Promise<CleanupRemoved> {
    switch (target.cause) {
      case 'group_deleted':
      case 'member_removed': {
        const actor =
          target.cause === 'group_deleted'
            ? { type: 'group' as const, id: target.groupId }
            : { type: 'user' as const, id: target.userId };
        const actors = await deps.repo.roleActors.deleteByActor(ctx, actor);
        const grants = await deps.repo.grants.deleteByGrantee(ctx, actor.type, actor.id);
        return { actors, grants: grants.length, assignments: 0 };
      }
      case 'project_deleted': {
        const actors = await deps.repo.roleActors.deleteByProject(ctx, target.projectId);
        const assignment = await deps.repo.assignments.delete(ctx, target.projectId);
        return { actors, grants: 0, assignments: assignment ? 1 : 0 };
      }
      case 'role_deleted': {
        // BG-41: rol silindikten sonra commit eden grant yazımının yetimi (aktörler rolle CASCADE gider). `role.deleted`
        // rol silmeyle aynı tx'te yazılır ve id yeniden kullanılmaz: rol hâlâ varsa event sahte/bayat → hiçbir şey silinmez
        if (await deps.repo.roles.findById(ctx, target.roleId)) {
          return { actors: 0, grants: 0, assignments: 0 };
        }
        const grants = await deps.repo.grants.deleteByGrantee(ctx, 'project_role', target.roleId);
        return { actors: 0, grants: grants.length, assignments: 0 };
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
