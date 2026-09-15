import type { MembershipStatus } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';

import type { IdentityRepository } from './ports.js';

/**
 * authz'nin beklediği okuma port'u (M7-authz.plan.md §7.4 birebir). Tüm çağrılar çağıranın tenant
 * tx'i içinde; identity tablolarına authz doğrudan sorgu yazmaz (ADR-0001).
 */
export interface IdentityReadPort {
  getMembership(
    tx: TenantTx,
    userId: string,
  ): Promise<{ status: MembershipStatus; isTenantAdmin: boolean } | null>;
  getGroupIdsOf(tx: TenantTx, userId: string): Promise<string[]>;
  listGroupMemberIds(tx: TenantTx, groupId: string): Promise<string[]>;
  listActiveMemberIds(tx: TenantTx): Promise<string[]>;
}

export function createReadPort(repo: IdentityRepository): IdentityReadPort {
  return {
    async getMembership(tx, userId) {
      const member = await repo.members.find(tx, userId);
      return member ? { status: member.status, isTenantAdmin: member.isTenantAdmin } : null;
    },
    getGroupIdsOf: (tx, userId) => repo.groups.groupIdsOf(tx, userId),
    listGroupMemberIds: (tx, groupId) => repo.groups.memberIds(tx, groupId),
    listActiveMemberIds: (tx) => repo.members.listActiveUserIds(tx),
  };
}
