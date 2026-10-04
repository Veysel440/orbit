import type { DomainEventInput } from '@orbit/core';
import {
  EVENT_USER_LIST_CAP,
  IDENTITY_EVENTS,
  type GroupDeletedPayload,
  type GroupMembersChangedPayload,
  type TenantMemberInvitedPayload,
  type TenantMemberRemovedPayload,
  type TenantMemberUpdatedPayload,
} from '@orbit/contracts';

import type { Membership } from '../domain/membership.js';
import type { CommandCtx } from './context.js';

type EventMeta = Pick<CommandCtx, 'actor' | 'requestId'> | null;

/**
 * Event girdisi yardımcıları (docs/events.md identity satırları). `actorId`/`requestId` bağlamdan;
 * `tenantId` DB GUC'undan (publishToOutbox). Kullanıcı listeleri 500 üstünde boşaltılır (`bulk: true`).
 */
export function eventFrom<TPayload>(
  ctx: EventMeta,
  input: Omit<DomainEventInput<TPayload>, 'actorId' | 'requestId'>,
): DomainEventInput<TPayload> {
  const out: DomainEventInput<TPayload> = { ...input };
  if (ctx?.actor.userId) out.actorId = ctx.actor.userId;
  if (ctx?.requestId) out.requestId = ctx.requestId;
  return out;
}

function capUserList(ids: readonly string[]): { ids: string[]; bulk: boolean } {
  if (ids.length > EVENT_USER_LIST_CAP) return { ids: [], bulk: true };
  return { ids: [...ids], bulk: false };
}

// ---- authz'nin tükettiği event'ler (BL-92): tek yayın noktası, payload contracts tipine bağlı ----
// Kaynak kuralı (`test/unit/event-builders.test.ts`): bu beş event tipi identity `src`'inde yalnızca burada geçer;
// consumer'lar aynı interface'e bağlı contracts şemalarıyla parse eder.

/** Üyelik geçişinin payload'ı (davet aktivasyonu, askıya alma, rol değişimi, login aktivasyonu). */
export function memberUpdatedPayload(
  userId: string,
  next: Pick<Membership, 'status' | 'isTenantAdmin'>,
  previous: Pick<Membership, 'status' | 'isTenantAdmin'>,
): TenantMemberUpdatedPayload {
  return {
    userId,
    status: next.status,
    isTenantAdmin: next.isTenantAdmin,
    previous: { status: previous.status, isTenantAdmin: previous.isTenantAdmin },
  };
}

export function memberUpdatedEvent(
  ctx: EventMeta,
  payload: TenantMemberUpdatedPayload,
): DomainEventInput<TenantMemberUpdatedPayload> {
  return eventFrom(ctx, {
    aggregateType: 'tenant_member',
    aggregateId: payload.userId,
    eventType: IDENTITY_EVENTS.memberUpdated,
    payload,
  });
}

/** Davet: authz referans temizliği bunu uzlaştırma tetikleyicisi olarak dinler (A7b BG-68). */
export function memberInvitedEvent(
  ctx: EventMeta,
  payload: TenantMemberInvitedPayload,
): DomainEventInput<TenantMemberInvitedPayload> {
  return eventFrom(ctx, {
    aggregateType: 'tenant_member',
    aggregateId: payload.userId,
    eventType: IDENTITY_EVENTS.memberInvited,
    payload,
  });
}

export function memberRemovedEvent(
  ctx: EventMeta,
  payload: TenantMemberRemovedPayload,
): DomainEventInput<TenantMemberRemovedPayload> {
  return eventFrom(ctx, {
    aggregateType: 'tenant_member',
    aggregateId: payload.userId,
    eventType: IDENTITY_EVENTS.memberRemoved,
    payload,
  });
}

/** Üye listesi ham verilir; tavan (`EVENT_USER_LIST_CAP` üstü → boş liste + `bulk`) burada uygulanır (A6b review). */
export function groupDeletedEvent(
  ctx: EventMeta,
  group: { groupId: string; name: string; memberIds: readonly string[] },
): DomainEventInput<GroupDeletedPayload> {
  const capped = capUserList(group.memberIds);
  return eventFrom(ctx, {
    aggregateType: 'group',
    aggregateId: group.groupId,
    eventType: IDENTITY_EVENTS.groupDeleted,
    payload: {
      groupId: group.groupId,
      name: group.name,
      memberIds: capped.ids,
      bulk: capped.bulk,
    },
  });
}

/** Tavan birleşik sayıma uygulanır (`added + removed` > cap → iki liste de boş + `bulk`); liste başına şema `.max` ile uyumlu. */
export function groupMembersChangedEvent(
  ctx: EventMeta,
  groupId: string,
  added: readonly string[],
  removed: readonly string[],
): DomainEventInput<GroupMembersChangedPayload> {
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
