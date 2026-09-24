import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { CSRF_HEADER_NAME } from '@orbit/contracts';

import { assertCsrfKey, csrfTokenFor, csrfTokenMatches } from '../../src/domain/csrf.js';
import { createWorld } from './helpers.js';

const KEY = new Uint8Array(32).fill(11);
const OTHER_KEY = new Uint8Array(32).fill(12);
const SESSION = '01920000-0000-7000-8000-00000000aaaa';
const OTHER_SESSION = '01920000-0000-7000-8000-00000000bbbb';

describe('csrf token (ADR-0005 E1) — pure domain', () => {
  it('is deterministic per (key, session), opaque base64url (43 chars), header name is x-csrf-token', () => {
    const token = csrfTokenFor(KEY, SESSION);
    expect(token).toBe(csrfTokenFor(KEY, SESSION));
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(CSRF_HEADER_NAME).toBe('x-csrf-token');
  });

  it('differs across sessions and across keys', () => {
    expect(csrfTokenFor(KEY, OTHER_SESSION)).not.toBe(csrfTokenFor(KEY, SESSION));
    expect(csrfTokenFor(OTHER_KEY, SESSION)).not.toBe(csrfTokenFor(KEY, SESSION));
  });

  it('matches only the exact token of the same session and key (fast-check)', () => {
    fc.assert(
      fc.property(fc.uuid(), fc.uuid(), (a, b) => {
        const token = csrfTokenFor(KEY, a);
        expect(csrfTokenMatches(KEY, a, token)).toBe(true);
        expect(csrfTokenMatches(OTHER_KEY, a, token)).toBe(false);
        if (a !== b) expect(csrfTokenMatches(KEY, b, token)).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it.each([
    ['undefined', undefined],
    ['empty', ''],
    ['truncated', csrfTokenFor(KEY, SESSION).slice(0, -1)],
    [
      'one char flipped',
      `${csrfTokenFor(KEY, SESSION).slice(0, -1)}${csrfTokenFor(KEY, SESSION).endsWith('A') ? 'B' : 'A'}`,
    ],
    ['padded', `${csrfTokenFor(KEY, SESSION)}=`],
    ['too long', 'x'.repeat(129)],
    ['other session token', csrfTokenFor(KEY, OTHER_SESSION)],
  ])('rejects %s (constant-time path never throws)', (_label, presented) => {
    expect(csrfTokenMatches(KEY, SESSION, presented)).toBe(false);
  });

  it('assertCsrfKey requires ≥ 32 bytes', () => {
    expect(() => assertCsrfKey(new Uint8Array(31))).toThrow(RangeError);
    expect(() => assertCsrfKey('x'.repeat(32) as unknown as Uint8Array)).toThrow(RangeError);
    expect(() => assertCsrfKey(KEY)).not.toThrow();
  });
});

describe('csrf token — module surface', () => {
  it('createIdentity validates the key, copies it, and exposes csrfTokenFor/verifyCsrf', () => {
    const callerKey = new Uint8Array(KEY); // çağıranın dizisi (TEST_CSRF_KEY ile aynı bayt: 0x0b × 32)
    const world = createWorld({ csrfKey: callerKey });
    const token = world.identity.auth.csrfTokenFor(SESSION);
    expect(token).toBe(csrfTokenFor(KEY, SESSION));
    expect(world.identity.auth.verifyCsrf(SESSION, token)).toBe(true);
    expect(world.identity.auth.verifyCsrf(OTHER_SESSION, token)).toBe(false);
    expect(world.identity.auth.verifyCsrf(SESSION, undefined)).toBe(false);
    // kopya: kurulumdan sonra çağıranın dizisi değiştirilse modülün token'ı/doğrulaması etkilenmez
    callerKey.fill(12);
    expect(csrfTokenFor(callerKey, SESSION)).not.toBe(token); // mutasyon gerçekten anahtarı değiştirdi
    expect(world.identity.auth.csrfTokenFor(SESSION)).toBe(token);
    expect(world.identity.auth.verifyCsrf(SESSION, token)).toBe(true);
    expect(world.identity.auth.verifyCsrf(SESSION, csrfTokenFor(callerKey, SESSION))).toBe(false);
  });

  it('me(): csrfToken for session auth, null for api tokens', async () => {
    const world = createWorld();
    const alice = world.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const base = world.ctxFor(alice);
    const viaSession = await world.identity.users.me({
      ...base,
      auth: {
        kind: 'session',
        tenantId: world.tenantId,
        tenantSlug: 'acme',
        tenantDeletedAt: null,
        sessionId: SESSION,
        userId: alice,
        userKind: 'user',
        membership: base.membership,
      },
    });
    expect(viaSession.csrfToken).toBe(csrfTokenFor(KEY, SESSION));
    const viaToken = await world.identity.users.me({
      ...base,
      actor: { userId: alice, kind: 'api_token', tokenScopes: ['read'] },
      auth: {
        kind: 'api_token',
        tenantId: world.tenantId,
        tenantSlug: 'acme',
        tenantDeletedAt: null,
        tokenId: '01920000-0000-7000-8000-00000000cccc',
        userId: alice,
        userKind: 'user',
        scopes: ['read'],
        membership: base.membership,
      },
    });
    expect(viaToken.csrfToken).toBeNull();
  });
});
