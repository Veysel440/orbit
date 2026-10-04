import type {
  ApiTokenDto,
  GroupDto,
  GroupSummaryDto,
  MemberDto,
  TenantDto,
  UserDto,
  UserSummary,
} from '@orbit/contracts';

import type { Group } from '../domain/group.js';
import { visibleProfile } from '../domain/membership.js';
import type { Tenant } from '../domain/tenant.js';
import type { User } from '../domain/user.js';
import type { ApiTokenRecord, MemberWithUser } from './ports.js';

export function toUserSummary(user: User): UserSummary {
  return { id: user.id, name: user.name, avatarUrl: user.avatarUrl, kind: user.kind };
}

export function toUserDto(user: User, includeEmail: boolean): UserDto {
  return {
    ...toUserSummary(user),
    email: includeEmail ? user.email : null,
    locale: user.locale,
    timezone: user.timezone,
    createdAt: user.createdAt.toISOString(),
  };
}

/** Üyelik bağlamında görünen özet: `invited` satırı gerçek profili taşımaz (`visibleProfile`, K-05). */
export function toMemberSummary(member: MemberWithUser, canSeeEmail: boolean): UserSummary {
  return {
    id: member.user.id,
    ...visibleProfile(member.status, member.user, canSeeEmail),
    kind: member.user.kind,
  };
}

export function toMemberDto(member: MemberWithUser, includeEmail: boolean): MemberDto {
  const user: MemberDto['user'] = toMemberSummary(member, includeEmail);
  if (includeEmail) user.email = member.user.email;
  return {
    user,
    status: member.status,
    isTenantAdmin: member.isTenantAdmin,
    invitedAt: member.invitedAt?.toISOString() ?? null,
    joinedAt: member.joinedAt?.toISOString() ?? null,
    suspendedAt: member.suspendedAt?.toISOString() ?? null,
  };
}

export function toTenantDto(tenant: Tenant): TenantDto {
  return {
    id: tenant.id,
    slug: tenant.slug,
    name: tenant.name,
    plan: tenant.plan,
    settings: tenant.settings,
    createdAt: tenant.createdAt.toISOString(),
  };
}

/** Liste öğesi: alanlar açıkça seçilir (liste satırının `nameKey`'i DTO'ya sızmaz). */
export function toGroupSummaryDto(group: Group): GroupSummaryDto {
  return {
    id: group.id,
    name: group.name,
    description: group.description,
    createdAt: group.createdAt.toISOString(),
  };
}

export function toGroupDto(group: Group & { memberCount: number }): GroupDto {
  return { ...toGroupSummaryDto(group), memberCount: group.memberCount };
}

export function toApiTokenDto(token: ApiTokenRecord): ApiTokenDto {
  return {
    id: token.id,
    name: token.name,
    prefix: token.tokenPrefix,
    scopes: token.scopes,
    createdAt: token.createdAt.toISOString(),
    lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
    expiresAt: token.expiresAt?.toISOString() ?? null,
  };
}
