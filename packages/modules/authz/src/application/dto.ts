import { toIsoUtc } from '@orbit/core';
import type { GrantDto, RoleDto, SchemeDto } from '@orbit/contracts';

import type { ProjectRole } from '../domain/role.js';
import type { Grant, PermissionScheme } from '../domain/scheme.js';

export function toRoleDto(role: ProjectRole): RoleDto {
  return {
    id: role.id,
    name: role.name,
    description: role.description,
    builtinKey: role.builtinKey,
    createdAt: toIsoUtc(role.createdAt),
    updatedAt: toIsoUtc(role.updatedAt),
  };
}

export function toGrantDto(grant: Grant): GrantDto {
  return {
    id: grant.id,
    schemeId: grant.schemeId,
    permission: grant.permission,
    granteeType: grant.granteeType,
    granteeId: grant.granteeId,
    condition: grant.condition.map((clause) => ({ field: clause.field, in: [...clause.in] })),
    createdAt: toIsoUtc(grant.createdAt),
  };
}

export function toSchemeDto(
  scheme: PermissionScheme,
  extras: { grants?: Grant[]; projectCount?: number } = {},
): SchemeDto {
  const dto: SchemeDto = {
    id: scheme.id,
    name: scheme.name,
    description: scheme.description,
    isDefault: scheme.isDefault,
    createdAt: toIsoUtc(scheme.createdAt),
    updatedAt: toIsoUtc(scheme.updatedAt),
  };
  if (extras.grants) dto.grants = extras.grants.map(toGrantDto);
  if (extras.projectCount !== undefined) dto.projectCount = extras.projectCount;
  return dto;
}
