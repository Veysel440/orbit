import type { DbInstant } from '@orbit/core';
import type { MembershipStatus } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';

import type { IdentityRepository, ReferenceLockOption } from './ports.js';

/**
 * Port'un üyelik görünümü (users join'siz). `since`: üyeliğin başladığı an (ms'e kırpılmış `Date`, kaba karşılaştırma);
 * `sinceExact`: aynı anın µs kanonik UTC metni (`DbInstant`) — kesin sınır SQL'de bununla karşılaştırılır.
 */
export interface MembershipView {
  status: MembershipStatus;
  isTenantAdmin: boolean;
  since: Date;
  sinceExact: DbInstant;
}

/**
 * authz'nin beklediği okuma port'u (M7-authz.plan.md §7.4; A7b BL-52 toplu metotlar). Tüm çağrılar çağıranın tenant
 * tx'i içinde; identity tablolarına authz doğrudan sorgu yazmaz (ADR-0001). `{ lock: 'key_share' }` = referans kilidi
 * (FK emülasyonu): satır çağıranın tx'i bitene kadar silinemez — authz aktör/grant yazımı ile removeMember /
 * deleteGroup yarışı yetim satır bırakmaz. Kanonik sıra: grup → üye (S → R → G → M).
 */
export interface IdentityReadPort {
  /** Kilitsiz (decision / effective-loader sıcak yolu). */
  getMembership(tx: TenantTx, userId: string): Promise<MembershipView | null>;
  /** Tek sorgu; anahtar DB'nin kanonik küçük harf id'si; üye olmayan id yok. */
  getMemberships(
    tx: TenantTx,
    userIds: readonly string[],
    opts?: ReferenceLockOption,
  ): Promise<Map<string, MembershipView>>;
  /** Bu tenant'ta var olan grup id'leri (küçük harf; boş grup ≠ yok grup). */
  groupsExist(
    tx: TenantTx,
    groupIds: readonly string[],
    opts?: ReferenceLockOption,
  ): Promise<Set<string>>;
  getGroupIdsOf(tx: TenantTx, userId: string): Promise<string[]>;
  listGroupMemberIds(tx: TenantTx, groupId: string): Promise<string[]>;
  listActiveMemberIds(tx: TenantTx): Promise<string[]>;
}

export function createReadPort(repo: IdentityRepository): IdentityReadPort {
  async function getMemberships(
    tx: TenantTx,
    userIds: readonly string[],
    opts?: ReferenceLockOption,
  ): Promise<Map<string, MembershipView>> {
    const rows = await repo.members.states(tx, userIds, opts);
    return new Map(
      rows.map(({ userId, ...view }) => [userId, view] satisfies [string, MembershipView]),
    );
  }

  return {
    async getMembership(tx, userId) {
      const [row] = await repo.members.states(tx, [userId]);
      return row
        ? {
            status: row.status,
            isTenantAdmin: row.isTenantAdmin,
            since: row.since,
            sinceExact: row.sinceExact,
          }
        : null;
    },
    getMemberships,
    groupsExist: async (tx, groupIds, opts) =>
      new Set(await repo.groups.existingIds(tx, groupIds, opts)),
    getGroupIdsOf: (tx, userId) => repo.groups.groupIdsOf(tx, userId),
    listGroupMemberIds: (tx, groupId) => repo.groups.memberIds(tx, groupId),
    listActiveMemberIds: (tx) => repo.members.listActiveUserIds(tx),
  };
}
