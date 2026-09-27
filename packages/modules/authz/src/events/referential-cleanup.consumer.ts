import { defineConsumer, type ConsumerDefinition, type OutboxPort } from '@orbit/core';
import { IDENTITY_EVENTS, UuidSchema, type CleanupCause } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';
import { z } from 'zod';

import { authzCtx } from '../application/context.js';
import { publishAuthzChanged } from '../application/events.js';
import type { AuthzRepository } from '../application/ports.js';
import { PROJECT_EVENTS } from '../domain/invalidation.js';

export interface ReferentialCleanupDeps {
  repo: AuthzRepository;
  outbox: OutboxPort<TenantTx>;
}

export const REFERENTIAL_CLEANUP_NAME = 'authz.referential-cleanup';

const GroupDeleted = z.looseObject({ groupId: UuidSchema });
const MemberRemoved = z.looseObject({ userId: UuidSchema });
const ProjectDeleted = z.looseObject({ projectId: UuidSchema });

/**
 * `authz.referential-cleanup` (plan §8.2): FK'sız çapraz-modül referansları (project_id, actor_id, grantee_id)
 * sahibi silinince temizler — `ctx.tx` (event'in tenant tx'i) içinde, `authz.changed{cleanup}` AYNI tx'te.
 * Idempotent: ikinci koşuda 0 satır → event yayınlanmaz.
 */
export function createReferentialCleanupConsumer(
  deps: ReferentialCleanupDeps,
): ConsumerDefinition<TenantTx> {
  return defineConsumer<TenantTx>({
    name: REFERENTIAL_CLEANUP_NAME,
    eventTypes: [
      IDENTITY_EVENTS.groupDeleted,
      IDENTITY_EVENTS.memberRemoved,
      PROJECT_EVENTS.deleted,
    ],
    async handle(event, ctx) {
      const actx = authzCtx(ctx.tx, event.tenantId);
      let cause: CleanupCause;
      let removedActors: number;
      let removedGrants = 0;
      let removedAssignments = 0;
      const invalidate: {
        projectIds?: string[];
        userIds?: string[];
        tenant?: true;
        browse?: true;
      } = {};

      switch (event.eventType) {
        case IDENTITY_EVENTS.groupDeleted: {
          const parsed = GroupDeleted.safeParse(event.payload);
          if (!parsed.success) return warnPayload(ctx.log, event);
          cause = 'group_deleted';
          removedActors = await deps.repo.roleActors.deleteByActor(actx, {
            type: 'group',
            id: parsed.data.groupId,
          });
          removedGrants = (
            await deps.repo.grants.deleteByGrantee(actx, 'group', parsed.data.groupId)
          ).length;
          invalidate.tenant = true; // eski üyeler bilinmiyor
          break;
        }
        case IDENTITY_EVENTS.memberRemoved: {
          const parsed = MemberRemoved.safeParse(event.payload);
          if (!parsed.success) return warnPayload(ctx.log, event);
          cause = 'member_removed';
          removedActors = await deps.repo.roleActors.deleteByActor(actx, {
            type: 'user',
            id: parsed.data.userId,
          });
          removedGrants = (await deps.repo.grants.deleteByGrantee(actx, 'user', parsed.data.userId))
            .length;
          invalidate.userIds = [parsed.data.userId];
          if (removedGrants > 0) invalidate.tenant = true; // user grantee'si scheme'i paylaşan herkesi etkilemez ama grant seti değişti
          break;
        }
        case PROJECT_EVENTS.deleted: {
          const parsed = ProjectDeleted.safeParse(event.payload);
          if (!parsed.success) return warnPayload(ctx.log, event);
          cause = 'project_deleted';
          removedActors = await deps.repo.roleActors.deleteByProject(actx, parsed.data.projectId);
          removedAssignments = (await deps.repo.assignments.delete(actx, parsed.data.projectId))
            ? 1
            : 0;
          invalidate.projectIds = [parsed.data.projectId];
          invalidate.browse = true;
          break;
        }
        default:
          return;
      }

      if (removedActors + removedGrants + removedAssignments === 0) return;
      await publishAuthzChanged(
        deps,
        { tx: ctx.tx },
        { type: 'tenant_authz', id: actx.tenantId },
        { kind: 'cleanup', cause, removedActors, removedGrants, removedAssignments },
        invalidate,
      );
    },
  });
}

function warnPayload(
  log: { warn(obj: object, msg?: string): void },
  event: { eventId: string; eventType: string },
): void {
  log.warn(
    { eventId: event.eventId, eventType: event.eventType },
    'authz cleanup: payload beklenen şekilde değil; atlandı',
  );
}
