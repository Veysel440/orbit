import { ConflictError, ValidationError } from '@orbit/core';
import type { BuiltinRoleKey } from '@orbit/contracts';

/** Proje rolü (plan §6.3). `builtinKey` dolu ise ad değişmez, silinemez. */
export interface ProjectRole {
  id: string;
  name: string;
  description: string | null;
  builtinKey: BuiltinRoleKey | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface BuiltinRoleSpec {
  key: BuiltinRoleKey;
  name: string;
  description: string;
}

/** Tenant provisioning'de yaratılan yerleşikler (Ek B'deki ADM/DEV/VWR). */
export const BUILTIN_ROLES: readonly BuiltinRoleSpec[] = [
  { key: 'admin', name: 'Administrators', description: 'Proje yöneticileri' },
  { key: 'developer', name: 'Developers', description: 'Geliştiriciler' },
  { key: 'viewer', name: 'Viewers', description: 'Salt okunur izleyiciler' },
];

export const MAX_ROLES_PER_TENANT = 100;

export function assertRoleRenameAllowed(role: ProjectRole, newName: string | undefined): void {
  if (newName !== undefined && role.builtinKey !== null && newName !== role.name) {
    throw new ConflictError('Yerleşik rolün adı değiştirilemez', {
      details: { reason: 'BUILTIN_ROLE', roleId: role.id, builtinKey: role.builtinKey },
    });
  }
}

export function assertRoleDeletable(role: ProjectRole): void {
  if (role.builtinKey !== null) {
    throw new ConflictError('Yerleşik rol silinemez', {
      details: { reason: 'BUILTIN_ROLE', roleId: role.id, builtinKey: role.builtinKey },
    });
  }
}

export function assertRoleLimit(currentCount: number): void {
  if (currentCount >= MAX_ROLES_PER_TENANT) {
    throw new ValidationError('Rol sınırı aşıldı', [
      { path: 'name', message: `Tenant başına en çok ${MAX_ROLES_PER_TENANT} rol`, code: 'limit' },
    ]);
  }
}
