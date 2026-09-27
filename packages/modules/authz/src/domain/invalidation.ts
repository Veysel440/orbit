import { isUuid } from '@orbit/core';
import {
  AUTHZ_EVENTS,
  AuthzChangedPayloadSchema,
  GroupDeletedPayloadSchema,
  GroupMembersChangedPayloadSchema,
  IDENTITY_EVENTS,
  TenantMemberRemovedPayloadSchema,
  TenantMemberUpdatedPayloadSchema,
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

/**
 * Planlanan projects event'leri (M1; docs/events.md "planlanan") — contracts'a M1 planıyla taşınır. Tek tanım: cache
 * invalidation ve referential-cleanup aynı şemayı kullanır.
 */
const ProjectUpdatedPayload = z.looseObject({
  projectId: UuidSchema,
  changes: z.array(z.looseObject({ field: z.string(), from: z.unknown(), to: z.unknown() })),
});
export const ProjectDeletedPayloadSchema = z.looseObject({ projectId: UuidSchema });

/** `gensForEvent` sonucu: `malformed` → dinlenen tipin payload'ı şemaya uymadı (consumer WARN yazar). */
export interface EventGens {
  targets: GenTarget[];
  malformed: boolean;
}

const TENANT: GenTarget[] = [{ kind: 't' }];

/**
 * Dinlenen event → gen hedefleri (BL-92). Dinlenmeyen tip → hedef yok. Dinlenen tipte şemaya uymayan payload →
 * **tenant gen'i** + `malformed` (güvenli taraf: bayat yetki servis edilmez; sessiz kayıp yok). Fırlatmaz — DLQ'ya
 * düşmek invalidation'ı yalnızca geciktirirdi. Identity payload'ları contracts şemalarıyla (tek tanım) parse edilir.
 */
export function gensForEvent(eventType: string, payload: unknown): EventGens {
  const parse = <T>(schema: z.ZodType<T>, map: (data: T) => GenTarget[]): EventGens => {
    const parsed = schema.safeParse(payload);
    return parsed.success
      ? { targets: map(parsed.data), malformed: false }
      : { targets: [...TENANT], malformed: true };
  };

  switch (eventType) {
    case AUTHZ_EVENTS.changed:
      // kendi event'imiz .strict(): şema uyuşmazlığında (ileride alan eklenmesi) tenant gen'i
      return parse(AuthzChangedPayloadSchema, (data) => gensForInvalidate(data.invalidate));
    case IDENTITY_EVENTS.memberUpdated:
      return parse(TenantMemberUpdatedPayloadSchema, (data) => [
        { kind: 'u', userId: data.userId },
      ]);
    case IDENTITY_EVENTS.memberRemoved:
      return parse(TenantMemberRemovedPayloadSchema, (data) => [
        { kind: 'u', userId: data.userId },
      ]);
    case IDENTITY_EVENTS.groupMembersChanged:
      return parse(GroupMembersChangedPayloadSchema, ({ added, removed, bulk }) => {
        if (bulk || (added.length === 0 && removed.length === 0)) return [...TENANT];
        return dedupe([...added, ...removed].map((userId) => ({ kind: 'u', userId })));
      });
    case IDENTITY_EVENTS.groupDeleted:
      return parse(GroupDeletedPayloadSchema, ({ memberIds, bulk }) => {
        // üyeler bilinmiyorsa (bulk ya da boş liste) tenant gen'i; ayrıca cleanup consumer'ı kendi event'ini yayınlar
        if (bulk || memberIds.length === 0) return [...TENANT];
        return dedupe(memberIds.map((userId) => ({ kind: 'u', userId })));
      });
    case PROJECT_EVENTS.updated:
      return parse(ProjectUpdatedPayload, ({ projectId, changes }) => {
        const lead = changes.find((change) => change.field === 'lead');
        if (!lead) return [];
        const out: GenTarget[] = [{ kind: 'p', projectId }, { kind: 'b' }];
        for (const value of [lead.from, lead.to]) {
          if (typeof value === 'string' && isUuid(value)) out.push({ kind: 'u', userId: value });
        }
        return dedupe(out);
      });
    case PROJECT_EVENTS.deleted:
      return parse(ProjectDeletedPayloadSchema, ({ projectId }) => [
        { kind: 'p', projectId },
        { kind: 'b' },
      ]);
    default:
      return { targets: [], malformed: false };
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
