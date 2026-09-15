import type { DomainEventInput } from '@orbit/core';
import { EVENT_USER_LIST_CAP, IDENTITY_EVENTS } from '@orbit/contracts';

import type { CommandCtx } from './context.js';

/**
 * Event girdisi yardımcıları (docs/events.md identity satırları). `actorId`/`requestId` bağlamdan;
 * `tenantId` DB GUC'undan (publishToOutbox). Kullanıcı listeleri 500 üstünde boşaltılır (`bulk: true`).
 */
export function eventFrom<TPayload>(
  ctx: Pick<CommandCtx, 'actor' | 'requestId'> | null,
  input: Omit<DomainEventInput<TPayload>, 'actorId' | 'requestId'>,
): DomainEventInput<TPayload> {
  const out: DomainEventInput<TPayload> = { ...input };
  if (ctx?.actor.userId) out.actorId = ctx.actor.userId;
  if (ctx?.requestId) out.requestId = ctx.requestId;
  return out;
}

export function capUserList(ids: readonly string[]): { ids: string[]; bulk: boolean } {
  if (ids.length > EVENT_USER_LIST_CAP) return { ids: [], bulk: true };
  return { ids: [...ids], bulk: false };
}

export function groupMembersChangedEvent(
  ctx: Pick<CommandCtx, 'actor' | 'requestId'> | null,
  groupId: string,
  added: readonly string[],
  removed: readonly string[],
): DomainEventInput<{ groupId: string; added: string[]; removed: string[]; bulk: boolean }> {
  const bulk = added.length + removed.length > EVENT_USER_LIST_CAP;
  return eventFrom(ctx, {
    aggregateType: 'group',
    aggregateId: groupId,
    eventType: IDENTITY_EVENTS.groupMembersChanged,
    payload: {
      groupId,
      added: bulk ? [] : [...added],
      removed: bulk ? [] : [...removed],
      bulk,
    },
  });
}
