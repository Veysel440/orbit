import { ValidationError } from '@orbit/core';

export const GROUP_LIMITS = {
  /** Tenant başına grup sayısı. */
  perTenant: 500,
  /** Grup başına üye sayısı. */
  membersPerGroup: 10_000,
} as const;

export const API_TOKEN_LIMIT_PER_USER = 50;

export interface Group {
  id: string;
  tenantId: string;
  name: string;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export function assertGroupCapacity(currentCount: number): void {
  if (currentCount >= GROUP_LIMITS.perTenant) {
    throw new ValidationError('Grup sınırı aşıldı', [
      { path: 'name', message: `tenant başına en çok ${GROUP_LIMITS.perTenant} grup` },
    ]);
  }
}

export function assertGroupMemberCapacity(memberCount: number): void {
  if (memberCount > GROUP_LIMITS.membersPerGroup) {
    throw new ValidationError('Grup üye sınırı aşıldı', [
      { path: 'userIds', message: `grup başına en çok ${GROUP_LIMITS.membersPerGroup} üye` },
    ]);
  }
}

/** Küme farkı: replace işlemlerinde eklenen/çıkarılan id'ler (sıra korunmaz, tekil). */
export function diffIds(
  current: readonly string[],
  next: readonly string[],
): { added: string[]; removed: string[] } {
  const currentSet = new Set(current);
  const nextSet = new Set(next);
  return {
    added: [...nextSet].filter((id) => !currentSet.has(id)),
    removed: [...currentSet].filter((id) => !nextSet.has(id)),
  };
}
