import { ValidationError } from '@orbit/core';
import { API_TOKEN_MAX_TTL_MS, type MembershipStatus } from '@orbit/contracts';

/** Kullanıcı başına aktif (iptalsiz, süresi geçmemiş) token üst sınırı. */
export const API_TOKEN_LIMIT_PER_USER = 50;

/** Son kullanma: verilmişse gelecekte ve en çok `API_TOKEN_MAX_TTL_MS` (2 yıl) ileride; `null` = süresiz. */
export function assertTokenExpiry(expiresAt: Date | null, now: Date): void {
  if (expiresAt === null) return;
  const ahead = expiresAt.getTime() - now.getTime();
  if (ahead <= 0) {
    throw new ValidationError('Geçersiz son kullanma tarihi', [
      { path: 'expiresAt', message: 'gelecekte olmalı' },
    ]);
  }
  if (ahead > API_TOKEN_MAX_TTL_MS) {
    throw new ValidationError('Geçersiz son kullanma tarihi', [
      { path: 'expiresAt', message: 'en çok 2 yıl' },
    ]);
  }
}

/** Yeni token eklenmeden önceki aktif sayı; sınırda (≥ 50) red. */
export function assertTokenCapacity(activeCount: number): void {
  if (activeCount >= API_TOKEN_LIMIT_PER_USER) {
    throw new ValidationError('Token sınırı aşıldı', [
      { path: 'name', message: `kullanıcı başına en çok ${API_TOKEN_LIMIT_PER_USER} aktif token` },
    ]);
  }
}

/** Token yalnızca aktif üyeye üretilir (davetli / askıdaki hesap token'la kapıyı atlamasın). */
export function assertTokenHolderActive(status: MembershipStatus): void {
  if (status !== 'active') {
    throw new ValidationError('Yalnızca aktif üyeler için token üretilebilir', [
      { path: 'userId', message: `üyelik durumu: ${status}` },
    ]);
  }
}
