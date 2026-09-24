import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { activationPatch, loginGate } from '../../src/domain/membership.js';
import { profileSyncFromClaims } from '../../src/domain/oidc-claims.js';
import {
  DEFAULT_SESSION_POLICY,
  isSessionAlive,
  sessionsToEvict,
  type SessionPolicy,
} from '../../src/domain/session.js';

// BL-46: finalizeLogin'den domain'e taşınan saf kurallar (oturum tahliyesi, üyelik kapısı, K15 profil senkronu).
const NOW = new Date('2026-09-15T10:00:00.000Z');
const HOUR = 60 * 60 * 1000;

interface TestSession {
  id: string;
  expiresAt: Date;
  lastSeenAt: Date;
  revokedAt: Date | null;
}

const policy = (maxPerUser: number): SessionPolicy => ({ ...DEFAULT_SESSION_POLICY, maxPerUser });

/** Canlı oturum: `lastSeenAt = NOW - agoMs`, absolute ömür dolmamış, iptalsiz. */
const alive = (id: string, agoMs: number): TestSession => ({
  id,
  lastSeenAt: new Date(NOW.getTime() - agoMs),
  expiresAt: new Date(NOW.getTime() + DEFAULT_SESSION_POLICY.ttlMs),
  revokedAt: null,
});

const ids = (sessions: readonly TestSession[]) => sessions.map((s) => s.id);

describe('sessionsToEvict', () => {
  it('evicts nothing when the user has no sessions', () => {
    // Arrange
    const sessions: TestSession[] = [];
    // Act
    const evicted = sessionsToEvict(sessions, NOW, policy(3));
    // Assert
    expect(evicted).toEqual([]);
  });

  it('evicts nothing below the cap: 2 live sessions + the new one = maxPerUser 3', () => {
    // Arrange
    const sessions = [alive('a', 2 * HOUR), alive('b', 1 * HOUR)];
    // Act
    const evicted = sessionsToEvict(sessions, NOW, policy(3));
    // Assert
    expect(evicted).toEqual([]);
  });

  it('at the cap (3 live, maxPerUser 3) evicts exactly the least recently seen one, regardless of input order', () => {
    // Arrange
    const sessions = [alive('mid', 2 * HOUR), alive('oldest', 3 * HOUR), alive('newest', HOUR)];
    // Act
    const evicted = sessionsToEvict(sessions, NOW, policy(3));
    // Assert
    expect(evicted).toEqual([alive('oldest', 3 * HOUR)]);
  });

  it('over the cap (5 live, maxPerUser 3) evicts the 3 least recently seen in ascending lastSeenAt order', () => {
    // Arrange
    const sessions = [
      alive('s1', 1 * HOUR),
      alive('s5', 5 * HOUR),
      alive('s3', 3 * HOUR),
      alive('s2', 2 * HOUR),
      alive('s4', 4 * HOUR),
    ];
    // Act
    const evicted = sessionsToEvict(sessions, NOW, policy(3));
    // Assert
    expect(ids(evicted)).toEqual(['s5', 's4', 's3']);
  });

  it('maxPerUser 1: every live session is evicted so the new one is the only one', () => {
    // Arrange
    const sessions = [alive('a', 1 * HOUR), alive('b', 2 * HOUR)];
    // Act
    const evicted = sessionsToEvict(sessions, NOW, policy(1));
    // Assert
    expect(ids(evicted)).toEqual(['b', 'a']);
  });

  it('maxPerUser 1 with no live session evicts nothing', () => {
    // Arrange
    const sessions: TestSession[] = [];
    // Act
    const evicted = sessionsToEvict(sessions, NOW, policy(1));
    // Assert
    expect(evicted).toEqual([]);
  });

  it('equal lastSeenAt keeps the input order (stable sort): the first given are evicted first', () => {
    // Arrange — üçü de aynı anda görülmüş; sıralama kararlı olmalı (Array.prototype.sort stable)
    const sessions = [alive('c', HOUR), alive('a', HOUR), alive('b', HOUR)];
    // Act
    const evicted = sessionsToEvict(sessions, NOW, policy(2));
    // Assert
    expect(ids(evicted)).toEqual(['c', 'a']);
  });

  it('revoked, expired (expiresAt = now) and idle (lastSeenAt + idleMs = now) sessions are neither counted nor evicted, even when they are the oldest', () => {
    // Arrange — 3 canlı + 3 ölü; ölüler en eski lastSeenAt'e sahip
    const dead: TestSession[] = [
      { ...alive('revoked', 10 * HOUR), revokedAt: new Date(NOW.getTime() - HOUR) },
      { ...alive('expired', 11 * HOUR), expiresAt: NOW },
      alive('idle', DEFAULT_SESSION_POLICY.idleMs),
    ];
    const live = [alive('l1', 1 * HOUR), alive('l2', 2 * HOUR), alive('l3', 3 * HOUR)];
    // Act
    const evicted = sessionsToEvict([...dead, ...live], NOW, policy(3));
    // Assert
    expect(ids(evicted)).toEqual(['l3']);
  });

  it('dead sessions alone never trigger eviction (2 live + 3 dead under maxPerUser 3)', () => {
    // Arrange
    const sessions = [
      { ...alive('revoked', 10 * HOUR), revokedAt: NOW },
      { ...alive('expired', 11 * HOUR), expiresAt: NOW },
      alive('idle', DEFAULT_SESSION_POLICY.idleMs),
      alive('l1', 1 * HOUR),
      alive('l2', 2 * HOUR),
    ];
    // Act
    const evicted = sessionsToEvict(sessions, NOW, policy(3));
    // Assert
    expect(evicted).toEqual([]);
  });

  it('a session 1 ms short of the idle limit is still alive: it counts and, being oldest, is evicted', () => {
    // Arrange
    const almostIdle = alive('almost-idle', DEFAULT_SESSION_POLICY.idleMs - 1);
    const sessions = [alive('l1', HOUR), almostIdle, alive('l2', 2 * HOUR)];
    // Act
    const evicted = sessionsToEvict(sessions, NOW, policy(3));
    // Assert
    expect(ids(evicted)).toEqual(['almost-idle']);
  });

  it('property: evicts only live sessions, exactly max(0, live - maxPerUser + 1), and none newer than a kept live one', () => {
    const sessionArb = fc.record({
      id: fc.uuid({ version: 7 }),
      agoMs: fc.integer({ min: 0, max: 2 * DEFAULT_SESSION_POLICY.idleMs }),
      expired: fc.boolean(),
      revoked: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc.array(sessionArb, { maxLength: 30 }),
        fc.integer({ min: 1, max: 25 }),
        (raw, maxPerUser) => {
          const p = policy(maxPerUser);
          const sessions = raw.map((r) => ({
            ...alive(r.id, r.agoMs),
            expiresAt: r.expired ? NOW : new Date(NOW.getTime() + p.ttlMs),
            revokedAt: r.revoked ? NOW : null,
          }));
          const live = sessions.filter((s) => isSessionAlive(s, NOW, p));
          const evicted = sessionsToEvict(sessions, NOW, p);
          expect(evicted.every((s) => live.includes(s))).toBe(true);
          expect(evicted).toHaveLength(Math.max(0, live.length - maxPerUser + 1));
          const kept = live.filter((s) => !evicted.includes(s));
          const newestEvicted = Math.max(...evicted.map((s) => s.lastSeenAt.getTime()));
          const oldestKept = Math.min(...kept.map((s) => s.lastSeenAt.getTime()));
          if (evicted.length > 0 && kept.length > 0) {
            expect(newestEvicted).toBeLessThanOrEqual(oldestKept);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe('loginGate', () => {
  it.each([
    ['no membership (null)', null, { kind: 'reject', reason: 'NOT_A_MEMBER' }],
    ['suspended', 'suspended', { kind: 'reject', reason: 'MEMBERSHIP_SUSPENDED' }],
    ['invited', 'invited', { kind: 'activate' }],
    ['active', 'active', { kind: 'proceed' }],
  ] as const)('%s → %j', (_, status, expected) => {
    // Act
    const gate = loginGate(status);
    // Assert
    expect(gate).toEqual(expected);
  });
});

describe('activationPatch', () => {
  it('writes status active with joinedAt and updatedAt both set to now', () => {
    // Act
    const patch = activationPatch(NOW);
    // Assert
    expect(patch).toEqual({ status: 'active', joinedAt: NOW, updatedAt: NOW });
  });
});

describe('profileSyncFromClaims (K15)', () => {
  const user = {
    kind: 'user' as const,
    name: 'Bob',
    avatarUrl: 'https://cdn.example/bob.png' as string | null,
    email: 'bob@acme.test' as string | null,
  };
  const sameClaims = {
    name: 'Bob' as string | null,
    avatarUrl: 'https://cdn.example/bob.png' as string | null,
    emailVerified: true as boolean | null,
  };
  const sync = (
    overrides: Partial<{
      user: typeof user | (Omit<typeof user, 'kind'> & { kind: 'service' });
      claims: Partial<typeof sameClaims>;
      normalizedEmail: string | null;
      trustEmail: boolean;
      overwriteName: boolean;
    }> = {},
  ) =>
    profileSyncFromClaims({
      user: overrides.user ?? user,
      claims: { ...sameClaims, ...overrides.claims },
      normalizedEmail:
        overrides.normalizedEmail === undefined ? 'bob@acme.test' : overrides.normalizedEmail,
      trustEmail: overrides.trustEmail ?? false,
      overwriteName: overrides.overwriteName ?? false,
    });

  it('claims identical to the profile produce an empty patch and no email candidate', () => {
    // Act
    const result = sync();
    // Assert
    expect(result).toEqual({ patch: {}, emailCandidate: null });
  });

  it('a different IdP name is patched', () => {
    // Act
    const result = sync({ claims: { name: 'Robert' } });
    // Assert
    expect(result).toEqual({ patch: { name: 'Robert' }, emailCandidate: null });
  });

  it('overwriteName (first link of an invite placeholder) patches the name even when it is equal', () => {
    // Act
    const result = sync({ overwriteName: true });
    // Assert
    expect(result).toEqual({ patch: { name: 'Bob' }, emailCandidate: null });
  });

  it('overwriteName with a null name claim leaves the name alone', () => {
    // Act
    const result = sync({ overwriteName: true, claims: { name: null } });
    // Assert
    expect(result).toEqual({ patch: {}, emailCandidate: null });
  });

  it('a null avatar claim never clears an existing avatar', () => {
    // Act
    const result = sync({ claims: { avatarUrl: null } });
    // Assert
    expect(result).toEqual({ patch: {}, emailCandidate: null });
  });

  it('a new avatar claim is patched', () => {
    // Act
    const result = sync({ claims: { avatarUrl: 'https://cdn.example/new.png' } });
    // Assert
    expect(result).toEqual({
      patch: { avatarUrl: 'https://cdn.example/new.png' },
      emailCandidate: null,
    });
  });

  it('a verified, different email becomes the candidate (never part of the patch)', () => {
    // Act
    const result = sync({ normalizedEmail: 'robert@acme.test' });
    // Assert
    expect(result).toEqual({ patch: {}, emailCandidate: 'robert@acme.test' });
  });

  it('a null normalized email (claim missing or invalid) yields no candidate', () => {
    // Act
    const result = sync({ normalizedEmail: null });
    // Assert
    expect(result).toEqual({ patch: {}, emailCandidate: null });
  });

  it('a service account never gets an email candidate, even from a verified claim', () => {
    // Arrange
    const service = { ...user, kind: 'service' as const, email: null };
    // Act
    const result = sync({ user: service, normalizedEmail: 'bot@acme.test' });
    // Assert
    expect(result).toEqual({ patch: {}, emailCandidate: null });
  });

  it.each([
    ['explicitly unverified, trustEmail off', false, false],
    ['explicitly unverified, trustEmail on (trust only covers a missing claim)', false, true],
    ['claim missing, trustEmail off', null, false],
  ] as const)('a new email that is %s yields no candidate', (_, emailVerified, trustEmail) => {
    // Act
    const result = sync({
      normalizedEmail: 'robert@acme.test',
      claims: { emailVerified },
      trustEmail,
    });
    // Assert
    expect(result).toEqual({ patch: {}, emailCandidate: null });
  });

  it('a missing email_verified claim with trustEmail on yields the candidate', () => {
    // Act
    const result = sync({
      normalizedEmail: 'robert@acme.test',
      claims: { emailVerified: null },
      trustEmail: true,
    });
    // Assert
    expect(result).toEqual({ patch: {}, emailCandidate: 'robert@acme.test' });
  });
});
