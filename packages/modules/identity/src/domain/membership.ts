import { ConflictError, ValidationError } from '@orbit/core';
import type { MembershipStatus, UserKind } from '@orbit/contracts';

export interface Membership {
  tenantId: string;
  userId: string;
  status: MembershipStatus;
  isTenantAdmin: boolean;
  invitedBy: string | null;
  invitedAt: Date | null;
  joinedAt: Date | null;
  suspendedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** İzinli durum geçişleri (plan §6.3): invited→active (login), active↔suspended. */
const TRANSITIONS: Record<MembershipStatus, readonly MembershipStatus[]> = {
  invited: ['active'],
  active: ['suspended'],
  suspended: ['active'],
};

export function canTransition(from: MembershipStatus, to: MembershipStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: MembershipStatus, to: MembershipStatus): void {
  if (!canTransition(from, to)) {
    throw new ValidationError('Geçersiz üyelik durumu geçişi', [
      { path: 'status', message: `${from} → ${to} geçişine izin verilmez` },
    ]);
  }
}

/** Sayıma dahil "aktif admin": status active + is_tenant_admin + servis hesabı değil. */
export function countsAsActiveAdmin(
  member: Pick<Membership, 'status' | 'isTenantAdmin'>,
  userKind: UserKind,
): boolean {
  return member.status === 'active' && member.isTenantAdmin && userKind === 'user';
}

/**
 * "Tenant asla yöneticisiz kalmaz": hedef üye aktif admin ise ve ondan başka aktif admin yoksa
 * askıya alma / çıkarma / düşürme reddedilir (409 LAST_TENANT_ADMIN). Çağıran, sayımı advisory
 * lock altında yapar (yarış güvenliği repository'de).
 */
export function assertNotLastAdmin(params: {
  targetIsActiveAdmin: boolean;
  otherActiveAdminCount: number;
}): void {
  if (params.targetIsActiveAdmin && params.otherActiveAdminCount === 0) {
    throw new ConflictError('Tenant en az bir aktif yöneticiye sahip olmalı', {
      details: { reason: 'LAST_TENANT_ADMIN' },
    });
  }
}

export function assertCanBeAdmin(userKind: UserKind): void {
  if (userKind !== 'user') {
    throw new ValidationError('Servis hesabı tenant yöneticisi olamaz', [
      { path: 'isTenantAdmin', message: 'servis hesabı admin olamaz' },
    ]);
  }
}

/** Login'in üyelik kapısı (plan §6.3): üye değil / askıda → red; davetli → ilk login'de aktifleşir. */
export type LoginGate =
  | { kind: 'reject'; reason: 'NOT_A_MEMBER' | 'MEMBERSHIP_SUSPENDED' }
  | { kind: 'activate' }
  | { kind: 'proceed' };

export function loginGate(status: MembershipStatus | null): LoginGate {
  if (status === null) return { kind: 'reject', reason: 'NOT_A_MEMBER' };
  if (status === 'suspended') return { kind: 'reject', reason: 'MEMBERSHIP_SUSPENDED' };
  if (status === 'invited') return { kind: 'activate' };
  return { kind: 'proceed' };
}

/** invited → active yaması: login ve `activateMember` aynı alanları yazar (`joinedAt` dahil). */
export function activationPatch(now: Date): { status: 'active'; joinedAt: Date; updatedAt: Date } {
  return { status: 'active', joinedAt: now, updatedAt: now };
}
