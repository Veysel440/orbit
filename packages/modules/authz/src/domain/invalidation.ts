import { isUuid } from '@orbit/core';
import {
  AUTHZ_EVENTS,
  AuthzChangedPayloadSchema,
  IDENTITY_EVENTS,
  UuidSchema,
  type AuthzInvalidate,
} from '@orbit/contracts';
import { z } from 'zod';

/**
 * Cache invalidation eşlemesi (plan §7.5 tablosu; K7 generation token'ları). Saf: event → yenilenecek
 * gen hedefleri. Invariant (unit test): her değişiklik, etkilenen her cache girdisinin taşıdığı gen'lerden
 * en az birini yeniler. eff girdisi {t,u,p}, browse girdisi {t,u,b} taşır.
 */
export type GenTarget =
  { kind: 't' } | { kind: 'u'; userId: string } | { kind: 'p'; projectId: string } | { kind: 'b' };

/** Projects modülü event adları — M1 planında kesinleşir (docs/events.md "planlanan"); burada beklenti. */
export const PROJECT_EVENTS = { updated: 'project.updated', deleted: 'project.deleted' } as const;

export function gensForInvalidate(invalidate: AuthzInvalidate): GenTarget[] {
  const out: GenTarget[] = [];
  if (invalidate.tenant) out.push({ kind: 't' });
  for (const userId of invalidate.userIds ?? []) out.push({ kind: 'u', userId });
  for (const projectId of invalidate.projectIds ?? []) out.push({ kind: 'p', projectId });
  if (invalidate.browse) out.push({ kind: 'b' });
  return dedupe(out);
}

const UserIdPayload = z.looseObject({ userId: UuidSchema });
const GroupMembersChangedPayload = z.looseObject({
  added: z.array(UuidSchema).default([]),
  removed: z.array(UuidSchema).default([]),
  bulk: z.boolean().default(false),
});
const GroupDeletedPayload = z.looseObject({
  memberIds: z.array(UuidSchema).default([]),
  bulk: z.boolean().default(false),
});
const ProjectPayload = z.looseObject({
  projectId: UuidSchema,
  changes: z
    .array(z.looseObject({ field: z.string(), from: z.unknown(), to: z.unknown() }))
    .default([]),
});

/**
 * Dinlenen event → gen hedefleri. Bilinmeyen/bozuk payload → boş liste (consumer loglar; fırlatmaz —
 * yanlış payload yüzünden DLQ'ya düşmek staleness'ı uzatır, güvenli taraf tenant gen'i değildir ama
 * cache TTL'i üst sınırdır).
 */
export function gensForEvent(eventType: string, payload: unknown): GenTarget[] {
  switch (eventType) {
    case AUTHZ_EVENTS.changed: {
      // kendi event'imiz: şema uyuşmazlığında (ileride alan eklenmesi) güvenli taraf = tenant gen'i (bayat yetki servis edilmez)
      const parsed = AuthzChangedPayloadSchema.safeParse(payload);
      return parsed.success ? gensForInvalidate(parsed.data.invalidate) : [{ kind: 't' }];
    }
    case IDENTITY_EVENTS.memberUpdated:
    case IDENTITY_EVENTS.memberRemoved: {
      const parsed = UserIdPayload.safeParse(payload);
      return parsed.success ? [{ kind: 'u', userId: parsed.data.userId }] : [];
    }
    case IDENTITY_EVENTS.groupMembersChanged: {
      const parsed = GroupMembersChangedPayload.safeParse(payload);
      if (!parsed.success) return [];
      const { added, removed, bulk } = parsed.data;
      if (bulk || (added.length === 0 && removed.length === 0)) return [{ kind: 't' }];
      return dedupe([...added, ...removed].map((userId) => ({ kind: 'u', userId })));
    }
    case IDENTITY_EVENTS.groupDeleted: {
      const parsed = GroupDeletedPayload.safeParse(payload);
      if (!parsed.success) return [];
      const { memberIds, bulk } = parsed.data;
      // üyeler bilinmiyorsa (bulk ya da boş liste) tenant gen'i; ayrıca cleanup consumer'ı kendi event'ini yayınlar
      if (bulk || memberIds.length === 0) return [{ kind: 't' }];
      return memberIds.map((userId) => ({ kind: 'u', userId }));
    }
    case PROJECT_EVENTS.updated: {
      const parsed = ProjectPayload.safeParse(payload);
      if (!parsed.success) return [];
      const lead = parsed.data.changes.find((change) => change.field === 'lead');
      if (!lead) return [];
      const out: GenTarget[] = [{ kind: 'p', projectId: parsed.data.projectId }, { kind: 'b' }];
      for (const value of [lead.from, lead.to]) {
        if (typeof value === 'string' && isUuid(value)) out.push({ kind: 'u', userId: value });
      }
      return dedupe(out);
    }
    case PROJECT_EVENTS.deleted: {
      const parsed = ProjectPayload.safeParse(payload);
      return parsed.success ? [{ kind: 'p', projectId: parsed.data.projectId }, { kind: 'b' }] : [];
    }
    default:
      return [];
  }
}

export function genTargetKey(target: GenTarget): string {
  switch (target.kind) {
    case 't':
      return 't';
    case 'b':
      return 'b';
    case 'u':
      return `u:${target.userId}`;
    case 'p':
      return `p:${target.projectId}`;
  }
}

function dedupe(targets: GenTarget[]): GenTarget[] {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = genTargetKey(target);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
