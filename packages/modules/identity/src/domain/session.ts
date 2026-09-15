/**
 * Oturum politikası (ADR-0005 karar 2): absolute TTL + kayan idle; kullanıcı×tenant canlı oturum sınırı.
 * Saf hesaplar; DB bilmez.
 */
export interface SessionPolicy {
  /** Absolute ömür (ms). Varsayılan 30 gün. */
  ttlMs: number;
  /** Idle ömür (ms): `last_seen_at + idleMs` geçince oturum ölü. Varsayılan 7 gün. */
  idleMs: number;
  /** `last_seen_at` bu aralıktan daha eskiyse güncellenir (yazma amplifikasyonu). Varsayılan 5 dk. */
  touchIntervalMs: number;
  /** Kullanıcı × tenant başına canlı oturum üst sınırı (yumuşak). Varsayılan 20. */
  maxPerUser: number;
  /** API token `last_used_at` dokunma aralığı. Varsayılan 60 s. */
  tokenTouchIntervalMs: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_SESSION_POLICY: SessionPolicy = {
  ttlMs: 30 * DAY_MS,
  idleMs: 7 * DAY_MS,
  touchIntervalMs: 5 * 60 * 1000,
  maxPerUser: 20,
  tokenTouchIntervalMs: 60 * 1000,
};

export interface SessionLike {
  expiresAt: Date;
  lastSeenAt: Date;
  revokedAt: Date | null;
}

export function isSessionAlive(session: SessionLike, now: Date, policy: SessionPolicy): boolean {
  if (session.revokedAt !== null) return false;
  if (session.expiresAt.getTime() <= now.getTime()) return false;
  if (session.lastSeenAt.getTime() + policy.idleMs <= now.getTime()) return false;
  return true;
}

export function shouldTouch(lastSeenAt: Date, now: Date, intervalMs: number): boolean {
  return now.getTime() - lastSeenAt.getTime() >= intervalMs;
}

export function sessionExpiry(now: Date, policy: SessionPolicy): Date {
  return new Date(now.getTime() + policy.ttlMs);
}

/** Çerez Max-Age (saniye): kalan absolute ömür. */
export function cookieMaxAgeSeconds(expiresAt: Date, now: Date): number {
  return Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000));
}

export type SessionRevokeReason = 'logout' | 'admin' | 'max_sessions' | 'rotated';
