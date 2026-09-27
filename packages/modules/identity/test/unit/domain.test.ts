import { ConflictError, ValidationError, uuidv7 } from '@orbit/core';
import { INVITED_MEMBER_DISPLAY_NAME } from '@orbit/contracts';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  encodeApiToken,
  encodeSessionCookie,
  generateSecret,
  hashSecret,
  parseApiToken,
  parseBearer,
  parseSessionCookie,
  pkceChallenge,
  tokenDisplayPrefix,
} from '../../src/domain/credentials.js';
import { diffIds } from '../../src/domain/group.js';
import {
  assertAdminTransition,
  assertCanBeAdmin,
  assertNotLastAdmin,
  assertTransition,
  canTransition,
  countsAsActiveAdmin,
  visibleProfile,
} from '../../src/domain/membership.js';
import { decideLink, isEmailVerified } from '../../src/domain/oidc-claims.js';
import { joinWebUrl, sanitizeReturnTo } from '../../src/domain/return-to.js';
import {
  DEFAULT_SESSION_POLICY,
  cookieMaxAgeSeconds,
  isSessionAlive,
  shouldTouch,
} from '../../src/domain/session.js';
import { RESERVED_SLUGS, assertValidSlug, normalizeSlug } from '../../src/domain/tenant.js';
import { displayNameFor, normalizeEmail, profileChanges } from '../../src/domain/user.js';

describe('credentials', () => {
  it('session cookie encodes tenant id + secret and parses back', () => {
    const tenantId = uuidv7();
    const secret = generateSecret();
    const value = encodeSessionCookie({ tenantId, secret });
    expect(parseSessionCookie(value)).toEqual({ tenantId, secret });
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('api token carries the tenant id (hex) and round-trips', () => {
    const tenantId = uuidv7();
    const secret = generateSecret();
    const token = encodeApiToken({ tenantId, secret });
    expect(token.startsWith('orbt_')).toBe(true);
    expect(parseApiToken(token)).toEqual({ tenantId, secret });
    expect(tokenDisplayPrefix(token)).toHaveLength(12);
    expect(tokenDisplayPrefix(token).startsWith('orbt_')).toBe(true);
  });

  it.each([
    undefined,
    '',
    'nodot',
    'not-a-uuid.' + 'a'.repeat(43),
    `${uuidv7()}.short`,
    `${uuidv7()}.${'!'.repeat(43)}`,
  ])('rejects malformed session cookie %j', (value) => {
    expect(parseSessionCookie(value)).toBeNull();
  });

  it.each([
    undefined,
    '',
    'orbt_',
    'orbt_zz_x',
    `orbt_${'0'.repeat(31)}_${'a'.repeat(43)}`,
    'Bearer x',
  ])('rejects malformed api token %j', (value) => {
    expect(parseApiToken(value)).toBeNull();
  });

  it('hashes are deterministic hex sha256; secrets never equal their hash', () => {
    const secret = generateSecret();
    expect(hashSecret(secret)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashSecret(secret)).toBe(hashSecret(secret));
    expect(hashSecret(secret)).not.toContain(secret);
  });

  it('pkce challenge is base64url(sha256(verifier))', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('parseBearer extracts the token case-insensitively', () => {
    expect(parseBearer('Bearer abc')).toBe('abc');
    expect(parseBearer('bearer   abc  ')).toBe('abc');
    expect(parseBearer('Basic abc')).toBeNull();
    expect(parseBearer(undefined)).toBeNull();
  });

  it('property: parse(encode(x)) = x for any tenant/secret pair', () => {
    fc.assert(
      fc.property(fc.uuid({ version: 7 }), (tenantId) => {
        const secret = generateSecret();
        expect(parseSessionCookie(encodeSessionCookie({ tenantId, secret }))).toEqual({
          tenantId,
          secret,
        });
        expect(parseApiToken(encodeApiToken({ tenantId, secret }))).toEqual({ tenantId, secret });
      }),
      { numRuns: 50 },
    );
  });
});

describe('tenant / user value rules', () => {
  it('normalizes and validates slugs; reserved slugs are rejected', () => {
    expect(normalizeSlug('  Acme-Corp ')).toBe('acme-corp');
    expect(() => assertValidSlug('acme')).not.toThrow();
    expect(() => assertValidSlug('ab')).toThrow(ValidationError);
    expect(() => assertValidSlug('-acme')).toThrow(ValidationError);
    for (const reserved of RESERVED_SLUGS) {
      expect(() => assertValidSlug(reserved)).toThrow(ValidationError);
    }
    try {
      assertValidSlug('admin');
      expect.fail('should throw');
    } catch (error) {
      expect((error as ValidationError).issues[0]?.message).toMatch(/ayrılmış/);
    }
  });

  it('normalizes emails (trim + lowercase, ASCII only)', () => {
    expect(normalizeEmail('  Alice@Example.COM ')).toBe('alice@example.com');
    expect(normalizeEmail('İlker@example.com')).toBeNull();
    expect(normalizeEmail('a..b@example.com')).toBeNull();
    expect(normalizeEmail('nope')).toBeNull();
    expect(normalizeEmail(null)).toBeNull();
  });

  it('property: normalizeEmail is idempotent', () => {
    fc.assert(
      fc.property(fc.emailAddress(), (email) => {
        const once = normalizeEmail(email);
        if (once !== null) expect(normalizeEmail(once)).toBe(once);
      }),
      { numRuns: 100 },
    );
  });

  it('derives a display name from the email local part when the IdP gives none', () => {
    expect(displayNameFor(null, 'alice@acme.test')).toBe('alice');
    expect(displayNameFor('  Alice A. ', 'alice@acme.test')).toBe('Alice A.');
  });

  it('profileChanges lists only real differences', () => {
    const user = { name: 'A', avatarUrl: null, locale: 'tr', timezone: null };
    expect(profileChanges(user, { name: 'A', locale: 'tr' })).toEqual([]);
    expect(profileChanges(user, { name: 'B', avatarUrl: 'https://x/y.png' })).toEqual([
      { field: 'name', from: 'A', to: 'B' },
      { field: 'avatarUrl', from: null, to: 'https://x/y.png' },
    ]);
  });
});

describe('membership rules', () => {
  it('allows only invited→active, active↔suspended', () => {
    expect(canTransition('invited', 'active')).toBe(true);
    expect(canTransition('active', 'suspended')).toBe(true);
    expect(canTransition('suspended', 'active')).toBe(true);
    expect(canTransition('active', 'invited')).toBe(false);
    expect(canTransition('invited', 'suspended')).toBe(false);
    expect(() => assertTransition('invited', 'suspended')).toThrow(ValidationError);
  });

  it('visibleProfile hides the real profile of an invited member (local part only for e-mail viewers)', () => {
    const user = { name: 'Gerçek Ad', avatarUrl: 'https://cdn.example/a.png', email: 'zed@x.test' };
    expect(visibleProfile('active', user, false)).toEqual({
      name: 'Gerçek Ad',
      avatarUrl: 'https://cdn.example/a.png',
    });
    expect(visibleProfile('suspended', user, false).name).toBe('Gerçek Ad');
    expect(visibleProfile('invited', user, true)).toEqual({ name: 'zed', avatarUrl: null });
    expect(visibleProfile('invited', user, false)).toEqual({
      name: INVITED_MEMBER_DISPLAY_NAME,
      avatarUrl: null,
    });
    expect(visibleProfile('invited', { ...user, email: null }, true).name).toBe(
      INVITED_MEMBER_DISPLAY_NAME,
    );
  });

  it('admin updates never move an invited member (activation is login / members.activate only)', () => {
    expect(() => assertAdminTransition('invited', 'active')).toThrow(ValidationError);
    expect(() => assertAdminTransition('invited', 'suspended')).toThrow(ValidationError);
    expect(() => assertAdminTransition('active', 'suspended')).not.toThrow();
    expect(() => assertAdminTransition('suspended', 'active')).not.toThrow();
    expect(() => assertAdminTransition('active', 'invited')).toThrow(ValidationError);
  });

  it('protects the last active admin; service accounts never count', () => {
    expect(() =>
      assertNotLastAdmin({ targetIsActiveAdmin: true, otherActiveAdminCount: 0 }),
    ).toThrow(ConflictError);
    expect(() =>
      assertNotLastAdmin({ targetIsActiveAdmin: true, otherActiveAdminCount: 1 }),
    ).not.toThrow();
    expect(() =>
      assertNotLastAdmin({ targetIsActiveAdmin: false, otherActiveAdminCount: 0 }),
    ).not.toThrow();
    expect(countsAsActiveAdmin({ status: 'active', isTenantAdmin: true }, 'user')).toBe(true);
    expect(countsAsActiveAdmin({ status: 'active', isTenantAdmin: true }, 'service')).toBe(false);
    expect(countsAsActiveAdmin({ status: 'invited', isTenantAdmin: true }, 'user')).toBe(false);
    expect(() => assertCanBeAdmin('service')).toThrow(ValidationError);
  });
});

describe('session policy', () => {
  const policy = DEFAULT_SESSION_POLICY;
  const now = new Date('2026-09-15T12:00:00.000Z');

  it('is alive only when not revoked, not expired and not idle', () => {
    const base = { expiresAt: new Date(now.getTime() + 1000), lastSeenAt: now, revokedAt: null };
    expect(isSessionAlive(base, now, policy)).toBe(true);
    expect(isSessionAlive({ ...base, revokedAt: now }, now, policy)).toBe(false);
    expect(isSessionAlive({ ...base, expiresAt: now }, now, policy)).toBe(false);
    expect(
      isSessionAlive({ ...base, lastSeenAt: new Date(now.getTime() - policy.idleMs) }, now, policy),
    ).toBe(false);
  });

  it('touches only past the interval; cookie max-age is the remaining absolute ttl', () => {
    expect(shouldTouch(now, new Date(now.getTime() + 60_000), policy.touchIntervalMs)).toBe(false);
    expect(
      shouldTouch(now, new Date(now.getTime() + policy.touchIntervalMs), policy.touchIntervalMs),
    ).toBe(true);
    expect(cookieMaxAgeSeconds(new Date(now.getTime() + 90_500), now)).toBe(90);
    expect(cookieMaxAgeSeconds(now, new Date(now.getTime() + 1))).toBe(0);
  });
});

describe('oidc link decision', () => {
  const claims = {
    issuer: 'https://idp',
    subject: 'sub-1',
    email: 'Alice@Acme.test',
    emailVerified: true as boolean | null,
    name: 'Alice',
    avatarUrl: null,
  };

  it('prefers an existing (issuer, subject) link', () => {
    expect(
      decideLink({ claims, linkedUserId: 'u1', userIdByEmail: 'u2', trustEmail: false }),
    ).toEqual({
      kind: 'linked',
      userId: 'u1',
    });
  });

  it('links by verified email, otherwise creates', () => {
    expect(
      decideLink({ claims, linkedUserId: null, userIdByEmail: 'u2', trustEmail: false }),
    ).toEqual({
      kind: 'link_by_email',
      userId: 'u2',
      email: 'alice@acme.test',
    });
    expect(
      decideLink({ claims, linkedUserId: null, userIdByEmail: null, trustEmail: false }),
    ).toEqual({
      kind: 'create',
      email: 'alice@acme.test',
    });
  });

  it('rejects unverified email unless the operator trusts the IdP (claim missing only)', () => {
    const unverified = { ...claims, emailVerified: false };
    expect(
      decideLink({ claims: unverified, linkedUserId: null, userIdByEmail: null, trustEmail: true }),
    ).toEqual({
      kind: 'reject',
      reason: 'EMAIL_NOT_VERIFIED',
    });
    const missing = { ...claims, emailVerified: null };
    expect(
      decideLink({ claims: missing, linkedUserId: null, userIdByEmail: null, trustEmail: false })
        .kind,
    ).toBe('reject');
    expect(
      decideLink({ claims: missing, linkedUserId: null, userIdByEmail: null, trustEmail: true })
        .kind,
    ).toBe('create');
    expect(isEmailVerified({ email: null, emailVerified: true }, true)).toBe(false);
  });
});

describe('returnTo sanitizer', () => {
  const web = 'http://localhost:3000';
  it.each([
    [undefined, '/'],
    ['/boards/1?x=1#top', '/boards/1?x=1#top'],
    ['//evil.example', '/'],
    ['/\\evil.example', '/'],
    ['https://evil.example/x', '/'],
    ['boards', '/'],
    ['/a\u0000b', '/'],
    ['/' + 'a'.repeat(600), '/'],
  ])('%j → %j', (input, expected) => {
    expect(sanitizeReturnTo(input, web)).toBe(expected);
  });

  // BL-43 (CWE-601): the raw `//` / `/\` pre-checks pass, but WHATWG dot-segment normalization collapses
  // the path to `//evil.example`; the origin check still sees WEB_URL, and a second `new URL(path, base)`
  // (joinWebUrl) resolves that as scheme-relative → off-origin redirect after login.
  it.each([
    '/..//evil.example',
    '/.//evil.example',
    '/%2e%2e//evil.example',
    '/a/..//evil.example',
    '/..\\\\evil.example',
    '/./..//evil.example',
  ])('BL-43: dot-segment collapse into a scheme-relative path %j is rejected → "/"', (input) => {
    expect(sanitizeReturnTo(input, web)).toBe('/');
  });

  it.each([
    ['/boards/../x?y=1#z', '/x?y=1#z'],
    ['/a/./b', '/a/b'],
  ])('keeps WHATWG normalization for same-origin paths: %j → %j', (input, expected) => {
    expect(sanitizeReturnTo(input, web)).toBe(expected);
  });

  it('property (BL-43): whatever the input, joinWebUrl(WEB_URL, sanitizeReturnTo(input)) stays on the WEB_URL origin', () => {
    const origin = new URL(web).origin;
    // Adversarial grammar: dot segments (raw + percent-encoded), empty segments, `/` and `\` separators.
    const hostilePath = fc
      .tuple(
        fc.array(fc.constantFrom('', '.', '..', '%2e%2e', '%2e', 'a', 'evil.example'), {
          minLength: 1,
          maxLength: 6,
        }),
        fc.constantFrom('/', '//', '\\', '\\\\'),
        fc.constantFrom('', '?y=1', '#z', '?y=1#z'),
      )
      .map(([segments, sep, tail]) => `/${segments.join(sep)}${tail}`);
    fc.assert(
      fc.property(hostilePath, (input) => {
        const joined = joinWebUrl(web, sanitizeReturnTo(input, web));
        expect(new URL(joined).origin).toBe(origin);
      }),
      // seed sabit: kırmızı/yeşil sonucu koşudan koşuya değişmesin (bulunan karşı örnek raporlanır).
      { numRuns: 100, seed: 43 },
    );
  });
});

describe('joinWebUrl', () => {
  const web = 'http://localhost:3000';

  // BL-43: routes.ts:151/156 redirect to joinWebUrl(...); the result must never leave the WEB_URL origin.
  it.each([
    '//evil.example',
    '/..//evil.example',
    '/\\evil.example',
    'https://evil.example/x',
    '/login?error=FLOW_INVALID',
  ])('BL-43: joinWebUrl(WEB_URL, %j) resolves to the WEB_URL origin', (path) => {
    expect(new URL(joinWebUrl(web, path)).origin).toBe(new URL(web).origin);
  });

  it.each([
    [
      'http://localhost:3000',
      '/login?error=FLOW_INVALID',
      'http://localhost:3000/login?error=FLOW_INVALID',
    ],
    ['http://localhost:3000/', '/', 'http://localhost:3000/'],
  ])(
    'joinWebUrl(%j, %j) → %j (verbatim path/query on the web origin)',
    (webUrl, path, expected) => {
      expect(joinWebUrl(webUrl, path)).toBe(expected);
    },
  );
});

describe('diffIds', () => {
  it('computes added/removed as sets', () => {
    expect(diffIds(['a', 'b'], ['b', 'c', 'c'])).toEqual({ added: ['c'], removed: ['a'] });
  });
});
