import {
  ValidationError,
  defineConsumer,
  type ConsumerContext,
  type ConsumerDefinition,
  type EventEnvelope,
} from '@orbit/core';
import {
  GroupDeletedPayloadSchema,
  IDENTITY_EVENTS,
  TenantMemberInvitedPayloadSchema,
  TenantMemberRemovedPayloadSchema,
} from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';
import type { z } from 'zod';

import type { CleanupCommands } from '../application/cleanup.commands.js';
import { authzCtx } from '../application/context.js';
import type { CleanupTarget } from '../domain/cleanup.js';
import { PROJECT_EVENTS, ProjectDeletedPayloadSchema } from '../domain/invalidation.js';

export interface ReferentialCleanupDeps {
  cleanup: CleanupCommands;
}

export const REFERENTIAL_CLEANUP_NAME = 'authz.referential-cleanup';

const INVALID_PAYLOAD = 'authz cleanup: event payload sözleşmeye uymuyor';

/**
 * `authz.referential-cleanup` (plan §8.2; BL-91): FK'sız çapraz-modül referanslarını sahibi silinince temizler;
 * `tenant_member.invited` (A7b BG-68) yeniden davette kalıntıyı uzlaştırır. `authz.changed` dinlenmez (A7b S3: rol silme
 * ↔ grant yazımı kilitle sıralı — `role.deleted` sonrası temizlik gerekmez; no-op tx + defter satırı kalktı). Consumer
 * yalnızca payload'ı parse edip hedefi kurar; silme ve tek `authz.changed{cleanup}` yayını `CleanupCommands`'ta, event'in
 * tenant tx'inde (`ctx.tx`). Bozuk payload (K4) ack'lenip atlanmaz: ERROR log + fırlatır → runner retry → DLQ
 * (docs/events.md "DLQ").
 */
export function createReferentialCleanupConsumer(
  deps: ReferentialCleanupDeps,
): ConsumerDefinition<TenantTx> {
  return defineConsumer<TenantTx>({
    name: REFERENTIAL_CLEANUP_NAME,
    eventTypes: [
      IDENTITY_EVENTS.groupDeleted,
      IDENTITY_EVENTS.memberRemoved,
      IDENTITY_EVENTS.memberInvited,
      PROJECT_EVENTS.deleted,
    ],
    async handle(event, ctx) {
      const target = cleanupTargetOf(event, ctx);
      if (target) await deps.cleanup.run(authzCtx(ctx.tx, event.tenantId), target);
    },
  });
}

function cleanupTargetOf(
  event: EventEnvelope,
  ctx: ConsumerContext<TenantTx>,
): CleanupTarget | null {
  const parse = <T>(schema: z.ZodType<T>): T => parsePayload(schema, event, ctx);
  switch (event.eventType) {
    case IDENTITY_EVENTS.groupDeleted:
      return { cause: 'group_deleted', groupId: parse(GroupDeletedPayloadSchema).groupId };
    case IDENTITY_EVENTS.memberRemoved:
      return { cause: 'member_removed', userId: parse(TenantMemberRemovedPayloadSchema).userId };
    case IDENTITY_EVENTS.memberInvited:
      return { cause: 'member_invited', userId: parse(TenantMemberInvitedPayloadSchema).userId };
    case PROJECT_EVENTS.deleted:
      return { cause: 'project_deleted', projectId: parse(ProjectDeletedPayloadSchema).projectId };
    default:
      return null;
  }
}

/**
 * K4: log ve hata yalnızca zarf alanlarını ve zod yolu + kodunu taşır — payload değeri (ad, metin, id) ne log'a ne
 * DLQ `error` alanına (`describeError` → `VALIDATION: <mesaj>`) girer. Her denemede bir ERROR satırı.
 */
function parsePayload<T>(
  schema: z.ZodType<T>,
  event: EventEnvelope,
  ctx: ConsumerContext<TenantTx>,
): T {
  const parsed = schema.safeParse(event.payload);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    code: issue.code,
  }));
  ctx.log.error(
    {
      eventId: event.eventId,
      eventType: event.eventType,
      tenantId: event.tenantId,
      attempt: ctx.attempt,
      code: 'VALIDATION',
      issues,
    },
    `${INVALID_PAYLOAD}; retry → DLQ`,
  );
  throw new ValidationError(
    INVALID_PAYLOAD,
    issues.map((issue) => ({ ...issue, message: issue.code })),
  );
}
