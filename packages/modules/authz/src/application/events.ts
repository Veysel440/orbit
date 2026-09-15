import type { DomainEventInput } from '@orbit/core';
import {
  AUTHZ_EVENTS,
  type AuthzAggregateType,
  type AuthzChange,
  type AuthzChangedPayload,
  type AuthzInvalidate,
} from '@orbit/contracts';

import type { AuthzDeps, CommandCtx } from './context.js';

/**
 * `authz.changed` yayını (plan §8.1; docs/events.md). Her komut aynı tx'te tam 1 event yayınlar;
 * yan etkiler (cache invalidation, audit, realtime) YALNIZCA consumer'larda. `aggregateId` UUID olmalı
 * (publishToOutbox); tenant kapsamlı değişimler `tenant_authz` / tenantId.
 */
export function authzChangedInput(
  ctx: Pick<CommandCtx, 'actor' | 'requestId'> | null,
  aggregate: { type: AuthzAggregateType; id: string },
  change: AuthzChange,
  invalidate: AuthzInvalidate,
): DomainEventInput<AuthzChangedPayload> {
  const input: DomainEventInput<AuthzChangedPayload> = {
    aggregateType: aggregate.type,
    aggregateId: aggregate.id,
    eventType: AUTHZ_EVENTS.changed,
    payload: { change, invalidate },
  };
  if (ctx?.actor.userId) input.actorId = ctx.actor.userId;
  if (ctx?.requestId) input.requestId = ctx.requestId;
  return input;
}

export async function publishAuthzChanged(
  deps: Pick<AuthzDeps, 'outbox'>,
  ctx: CommandCtx | (Pick<CommandCtx, 'tx'> & { actor?: undefined; requestId?: undefined }),
  aggregate: { type: AuthzAggregateType; id: string },
  change: AuthzChange,
  invalidate: AuthzInvalidate,
): Promise<void> {
  const meta = ctx.actor ? { actor: ctx.actor, requestId: ctx.requestId } : null;
  await deps.outbox.publish(ctx.tx, authzChangedInput(meta, aggregate, change, invalidate));
}
