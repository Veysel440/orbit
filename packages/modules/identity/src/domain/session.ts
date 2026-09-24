import { ValidationError } from '@orbit/core';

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

/**
 * Oturum temizliği (BL-49): DELETE ifadesi başına üst sınır ve tenant başına tur tavanı. Ölçüm (200k satır):
 * 5 000'de ifade başına ≤ 25 ms; tur tavanı 1 000 × 5 000 = 5M satır/koşu — fazlası sonraki koşuya kalır (job
 * idempotent). Döngü job katmanındadır: her tur kendi tx'inde, böylece kilitler ve xmin ufku tur başına serbest kalır.
 */
export const SESSION_PURGE_BATCH_SIZE = 5000;
export const SESSION_PURGE_MAX_ROUNDS = 1000;

/**
 * `purgeBatch` limiti: tam sayı ve en az 1. `0` verilirse DELETE hiçbir satırı etkilemez ve "bitti" koşulu asla
 * sağlanmaz (job döngüsü sonsuza döner) — iki repository implementasyonu da bunu çağırır (aynı sözleşme).
 */
export function assertPurgeBatchSize(batchSize: number): void {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new ValidationError('batchSize tam sayı ve en az 1 olmalı');
  }
}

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

/**
 * Yeni oturuma yer açmak için kapatılacak canlı oturumlar (yumuşak sınır, plan §6.3): canlılar `lastSeenAt` artan
 * sırada, yeni oturumla birlikte `maxPerUser`'ı aşmayacak kadar en eskisi. Ölü (iptal/süresi geçmiş/boşta) sayılmaz.
 */
export function sessionsToEvict<T extends SessionLike>(
  sessions: readonly T[],
  now: Date,
  policy: SessionPolicy,
): T[] {
  const alive = sessions
    .filter((s) => isSessionAlive(s, now, policy))
    .sort((a, b) => a.lastSeenAt.getTime() - b.lastSeenAt.getTime());
  const overflow = alive.length - policy.maxPerUser + 1;
  return alive.slice(0, Math.max(0, overflow));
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
