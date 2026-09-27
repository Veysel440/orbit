import { uuidv7 } from '@orbit/core';
import { IDENTITY_EVENTS } from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import { normalizeLoginClaims } from '../../src/application/auth/login-claims.js';
import { OidcExchangeError } from '../../src/application/ports.js';
import { generateSecret, hashSecret, parseSessionCookie } from '../../src/domain/credentials.js';
import type { LoginClaims } from '../../src/domain/oidc-claims.js';
import { createRecordingLogger, createWorld } from './helpers.js';

const claimsFor = (
  email: string,
  extra: Partial<{
    emailVerified: boolean | null;
    name: string | null;
    avatarUrl: string | null;
  }> = {},
) => ({
  issuer: 'https://idp.test',
  subject: `sub-${email}`,
  email,
  emailVerified: extra.emailVerified === undefined ? true : extra.emailVerified,
  name: extra.name === undefined ? 'From IdP' : extra.name,
  avatarUrl: extra.avatarUrl === undefined ? null : extra.avatarUrl,
});

/** Global `users` tablosunda e-postayla bulur (yeni yaratılan kullanıcının id'si `finalizeLogin` içinde üretilir). */
const userByEmail = (world: ReturnType<typeof createWorld>, email: string) =>
  [...world.store.users.values()].find((u) => u.email === email);

/** start → (fake IdP code) → complete; callback query IdP'nin döndüreceği gibi kurulur. */
async function loginVia(
  world: ReturnType<typeof createWorld>,
  claims: LoginClaims,
  extras: { existingSessionCookie?: string; returnTo?: string } = {},
) {
  const start = await world.identity.auth.startLogin(world.db, {
    tenantSlug: 'acme',
    returnTo: extras.returnTo,
  });
  const state = world.oidc.lastRequest!.state;
  const code = world.oidc.issueCode(claims, state);
  return world.identity.auth.completeLogin(world.db, {
    flowCookieValue: start.flowCookieValue,
    callbackQuery: `?code=${code}&state=${encodeURIComponent(state)}`,
    ip: '127.0.0.1',
    userAgent: 'vitest',
    existingSessionCookie: extras.existingSessionCookie,
  });
}

describe('startLogin', () => {
  it('builds an authorization url with PKCE/state/nonce and seals the flow cookie', async () => {
    const world = createWorld();
    const result = await world.identity.auth.startLogin(world.db, {
      tenantSlug: 'ACME',
      returnTo: '/boards/1',
    });
    const url = new URL(result.redirectUrl);
    expect(url.searchParams.get('state')).toBe(world.oidc.lastRequest!.state);
    expect(url.searchParams.get('code_challenge')).toHaveLength(43);
    const flow = await world.flowCookie.open(result.flowCookieValue);
    expect(flow).toMatchObject({
      tenantId: world.tenantId,
      returnTo: '/boards/1',
      state: url.searchParams.get('state'),
    });
    expect(result.flowTtlSeconds).toBe(600);
  });

  it('404s for an unknown or deleted tenant', async () => {
    const world = createWorld();
    await expect(
      world.identity.auth.startLogin(world.db, { tenantSlug: 'nope' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    world.store.tenants.get(world.tenantId)!.deletedAt = new Date();
    await expect(
      world.identity.auth.startLogin(world.db, { tenantSlug: 'acme' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('completeLogin', () => {
  it('rejects a missing/expired flow cookie and a state mismatch without touching the IdP', async () => {
    const world = createWorld();
    const none = await world.identity.auth.completeLogin(world.db, {
      flowCookieValue: undefined,
      callbackQuery: '?code=x&state=y',
      ip: null,
      userAgent: null,
    });
    expect(none).toMatchObject({ ok: false, error: { reason: 'FLOW_INVALID' } });

    const start = await world.identity.auth.startLogin(world.db, { tenantSlug: 'acme' });
    const mismatch = await world.identity.auth.completeLogin(world.db, {
      flowCookieValue: start.flowCookieValue,
      callbackQuery: '?code=x&state=other',
      ip: null,
      userAgent: null,
    });
    expect(mismatch).toMatchObject({ ok: false, error: { reason: 'FLOW_INVALID' } });

    world.clock.advance(11 * 60 * 1000);
    const expired = await world.identity.auth.completeLogin(world.db, {
      flowCookieValue: start.flowCookieValue,
      callbackQuery: `?code=x&state=${world.oidc.lastRequest!.state}`,
      ip: null,
      userAgent: null,
    });
    expect(expired).toMatchObject({ ok: false, error: { reason: 'FLOW_INVALID' } });
  });

  it('activates an invited member, links the identity, creates a session and publishes events', async () => {
    const world = createWorld();
    const erin = world.addUser({ email: 'erin@acme.test', status: 'invited', name: 'erin' });
    const result = await loginVia(world, claimsFor('Erin@Acme.test', { name: 'Erin Real' }), {
      returnTo: '/x',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.userId).toBe(erin);
    expect(result.value.redirectUrl).toBe('http://localhost:3000/x'); // createWorld webUrl + returnTo
    expect(parseSessionCookie(result.value.sessionCookieValue)?.tenantId).toBe(world.tenantId);
    expect(world.store.members.get(`${world.tenantId}:${erin}`)).toMatchObject({
      status: 'active',
    });
    expect(world.store.users.get(erin)?.name).toBe('Erin Real'); // placeholder adı claim'den yazıldı
    expect([...world.store.links.values()]).toHaveLength(1);
    expect(world.outbox.events.map((e) => e.eventType)).toEqual([
      IDENTITY_EVENTS.userUpdated,
      IDENTITY_EVENTS.memberUpdated,
      IDENTITY_EVENTS.sessionCreated,
    ]);
    expect(world.outbox.ofType(IDENTITY_EVENTS.memberUpdated)[0]?.payload).toMatchObject({
      status: 'active',
      previous: { status: 'invited' },
    });
    const session = [...world.store.sessions.values()][0]!;
    expect(session.method).toBe('oidc');
    expect(session.expiresAt.getTime() - world.clock.now().getTime()).toBe(
      world.sessionPolicy.ttlMs,
    );
  });

  it('rejects non-members and suspended members with auth.login_failed (tx still commits the event)', async () => {
    const world = createWorld();
    const stranger = await loginVia(world, claimsFor('stranger@example.com'));
    expect(stranger).toMatchObject({ ok: false, error: { reason: 'NOT_A_MEMBER' } });
    expect(world.store.users.size).toBe(1); // kullanıcı yaratıldı ama üye değil
    expect(world.outbox.ofType(IDENTITY_EVENTS.loginFailed)[0]?.payload).toMatchObject({
      reason: 'NOT_A_MEMBER',
    });

    world.addUser({ email: 'frank@acme.test', status: 'suspended' });
    const frank = await loginVia(world, claimsFor('frank@acme.test'));
    expect(frank).toMatchObject({ ok: false, error: { reason: 'MEMBERSHIP_SUSPENDED' } });
    expect(world.store.sessions.size).toBe(0);
  });

  it('refuses unverified email when no link exists; trusts a missing claim only with OIDC_TRUST_EMAIL', async () => {
    const strict = createWorld();
    strict.addUser({ email: 'bob@acme.test' });
    expect(
      await loginVia(strict, claimsFor('bob@acme.test', { emailVerified: false })),
    ).toMatchObject({ ok: false, error: { reason: 'EMAIL_NOT_VERIFIED' } });
    expect(
      await loginVia(strict, claimsFor('bob@acme.test', { emailVerified: null })),
    ).toMatchObject({ ok: false, error: { reason: 'EMAIL_NOT_VERIFIED' } });

    const trusting = createWorld({ trustEmail: true });
    trusting.addUser({ email: 'bob@acme.test' });
    expect((await loginVia(trusting, claimsFor('bob@acme.test', { emailVerified: null }))).ok).toBe(
      true,
    );
  });

  it('second login via the same subject reuses the link even if the IdP email changed (conflict → keep old)', async () => {
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    world.addUser({ email: 'carol@acme.test' });
    const first = await loginVia(world, claimsFor('bob@acme.test'));
    expect(first.ok).toBe(true);
    const changed = { ...claimsFor('bob@acme.test'), email: 'carol@acme.test' }; // aynı subject, çakışan e-posta
    const second = await loginVia(world, changed);
    expect(second.ok && second.value.userId).toBe(bob);
    expect(world.store.users.get(bob)?.email).toBe('bob@acme.test');
    expect([...world.store.links.values()]).toHaveLength(1);
  });

  it('rotates the session referenced by an existing cookie and caps live sessions', async () => {
    const world = createWorld({ sessionPolicy: { maxPerUser: 2 } });
    world.addUser({ email: 'bob@acme.test' });
    const s1 = await loginVia(world, claimsFor('bob@acme.test'));
    const s2 = await loginVia(world, claimsFor('bob@acme.test'));
    expect(s1.ok && s2.ok).toBe(true);
    world.clock.advance(1000);
    const s3 = await loginVia(world, claimsFor('bob@acme.test'), {
      existingSessionCookie: s2.ok ? s2.value.sessionCookieValue : undefined,
    });
    expect(s3.ok).toBe(true);
    const sessions = [...world.store.sessions.values()];
    const revoked = sessions
      .filter((s) => s.revokedAt !== null)
      .map((s) => s.revokeReason)
      .sort();
    expect(revoked).toEqual(['rotated']); // s2 rotated; canlı = s1 + s3 = max 2 → sınır aşılmadı
    const s4 = await loginVia(world, claimsFor('bob@acme.test'));
    expect(s4.ok).toBe(true);
    const alive = [...world.store.sessions.values()].filter((s) => s.revokedAt === null);
    expect(alive).toHaveLength(2);
    expect([...world.store.sessions.values()].some((s) => s.revokeReason === 'max_sessions')).toBe(
      true,
    );
  });

  it('dev login goes through the same path (membership required) and is unavailable when disabled', async () => {
    const world = createWorld();
    const carol = world.addUser({ email: 'carol@acme.test', status: 'invited' });
    const result = await world.identity.auth.devLogin(world.db, {
      tenantSlug: 'acme',
      email: 'carol@acme.test',
      ip: null,
      userAgent: null,
    });
    expect(result.ok && result.value.userId).toBe(carol);
    expect([...world.store.sessions.values()][0]?.method).toBe('dev');
    const stranger = await world.identity.auth.devLogin(world.db, {
      tenantSlug: 'acme',
      email: 'nobody@acme.test',
      ip: null,
      userAgent: null,
    });
    expect(stranger).toMatchObject({ ok: false, error: { reason: 'NOT_A_MEMBER' } });

    const disabled = createWorld({ devLogin: false });
    await expect(
      disabled.identity.auth.devLogin(disabled.db, {
        tenantSlug: 'acme',
        email: 'x@acme.test',
        ip: null,
        userAgent: null,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('a reused authorization code is rejected by the IdP port', async () => {
    const world = createWorld();
    world.addUser({ email: 'bob@acme.test' });
    const start = await world.identity.auth.startLogin(world.db, { tenantSlug: 'acme' });
    const state = world.oidc.lastRequest!.state;
    const code = world.oidc.issueCode(claimsFor('bob@acme.test'), state);
    const input = {
      flowCookieValue: start.flowCookieValue,
      callbackQuery: `?code=${code}&state=${state}`,
      ip: null,
      userAgent: null,
    };
    expect((await world.identity.auth.completeLogin(world.db, input)).ok).toBe(true);
    expect(await world.identity.auth.completeLogin(world.db, input)).toMatchObject({
      ok: false,
      error: { reason: 'IDP_ERROR' },
    });
  });

  it('a stranger tenant id in the callback flow cannot log into another tenant', async () => {
    const world = createWorld();
    world.addUser({ email: 'bob@acme.test' });
    const start = await world.identity.auth.startLogin(world.db, { tenantSlug: 'acme' });
    const flow = (await world.flowCookie.open(start.flowCookieValue))!;
    const forged = await world.flowCookie.seal({ ...flow, tenantId: uuidv7() }, 600);
    const code = world.oidc.issueCode(claimsFor('bob@acme.test'), flow.state);
    const result = await world.identity.auth.completeLogin(world.db, {
      flowCookieValue: forged,
      callbackQuery: `?code=${code}&state=${flow.state}`,
      ip: null,
      userAgent: null,
    });
    expect(result).toMatchObject({ ok: false, error: { reason: 'TENANT_NOT_FOUND' } });
  });
});

// BL-71: `completeLogin` IdP hata nesnesini (`err: cause`) loglamaz — oauth4webapi hatalarının `cause`'u yanıt
// gövdesini (`id_token`, claims: e-posta/ad/sub) taşır. Log'a yalnızca sınıflandırma alanları gider:
// `{ tenantId, name, code?, error? }` (alan yoksa hiç yazılmaz).
describe('completeLogin IdP failure logging (BL-71)', () => {
  const VICTIM = 'victim@acme.test';
  /** oauth4webapi `ResponseBodyError` şekli: `cause` yanıt gövdesi/claims taşır. */
  const responseBodyError = () =>
    new OidcExchangeError(
      'authorization code exchange failed',
      Object.assign(new Error('unexpected response body'), {
        name: 'ResponseBodyError',
        code: 'OAUTH_RESPONSE_BODY_ERROR',
        status: 400,
        error: 'invalid_grant',
        error_description: 'code expired',
        cause: {
          claims: { email: VICTIM, name: 'Victim', sub: 'sub-1' },
          id_token: 'eyJ-header.payload.sig',
        },
      }),
    );

  it('BL-71: an OidcExchangeError from the IdP port yields IDP_ERROR and exactly one warn carrying only { tenantId, name, code, error } — no err object, no claims/id_token/description', async () => {
    // Arrange
    const recorder = createRecordingLogger();
    const world = createWorld({
      log: recorder.log,
      oidc: (fake) => ({
        ...fake,
        exchangeCode: async () => {
          throw responseBodyError();
        },
      }),
    });
    world.addUser({ email: VICTIM });
    // Act
    const result = await loginVia(world, claimsFor(VICTIM));
    // Assert
    expect(result).toMatchObject({ ok: false, error: { reason: 'IDP_ERROR' } });
    const warns = recorder.at('warn');
    expect(warns).toHaveLength(1);
    expect(warns[0]?.msg).toBe('oidc code exchange failed');
    expect(warns[0]?.obj).toEqual({
      tenantId: world.tenantId,
      name: 'ResponseBodyError',
      code: 'OAUTH_RESPONSE_BODY_ERROR',
      error: 'invalid_grant',
    });
    const text = JSON.stringify(recorder.entries);
    for (const leak of [VICTIM, 'eyJ', 'claims', 'id_token', 'code expired', 'sub-1']) {
      expect(text).not.toContain(leak);
    }
    expect(world.store.sessions.size).toBe(0);
  });

  it('BL-71: a raw non-OidcExchangeError from the IdP port (TypeError: fetch failed) logs only { tenantId, name } — absent code/error fields are not written', async () => {
    // Arrange
    const recorder = createRecordingLogger();
    const world = createWorld({
      log: recorder.log,
      oidc: (fake) => ({
        ...fake,
        exchangeCode: async () => {
          throw new TypeError('fetch failed');
        },
      }),
    });
    world.addUser({ email: 'bob@acme.test' });
    // Act
    const result = await loginVia(world, claimsFor('bob@acme.test'));
    // Assert
    expect(result).toMatchObject({ ok: false, error: { reason: 'IDP_ERROR' } });
    const warns = recorder.at('warn');
    expect(warns).toHaveLength(1);
    expect(warns[0]?.obj).toEqual({ tenantId: world.tenantId, name: 'TypeError' });
  });
});

// BL-44: IdP `picture`/`name` claim'leri `finalizeLogin`'de sözleşmeye (AvatarUrlSchema / NameSchema) göre
// normalize edilmeli. Fake OIDC portu claim'leri olduğu gibi döndürür → burada sınanan yol gerçek adaptörle aynı
// (`toLoginClaims` `picture`'ı string olduğu sürece geçirir). `avatarUrl` `UserSummary` ile tüm üyelere döner.
describe('finalizeLogin claim normalization (BL-44)', () => {
  // Yeni kullanıcı yolu (`create` dalı, finalize-login.ts:93-103): üye olmayan IdP kullanıcısı için satır
  // yazılır, sonra NOT_A_MEMBER (red tx'i commit eder — `auth.login_failed` outbox'ta kalsın diye);
  // kullanıcı global `users`'ta e-postayla bulunur. `addUser` ile önce üye yaratmak `link_by_email` dalına
  // düşerdi (ayrı satır: 233), o yol aşağıda "existing user" testlerinde.
  const NEW_EMAIL = 'newbie@example.com';

  it.each([
    ['javascript: scheme', 'javascript:alert(1)'],
    ['data:text/html scheme', 'data:text/html,<script>alert(1)</script>'],
    ['an https URL longer than 2048 chars', `https://${'a'.repeat(5000)}`],
  ])(
    'BL-44: a user created from IdP claims stores a picture with %s as null (AvatarUrlSchema)',
    async (_, avatarUrl) => {
      // Arrange
      const world = createWorld();
      // Act
      const result = await loginVia(world, claimsFor(NEW_EMAIL, { avatarUrl }));
      // Assert — `create` dalından geçildi (kullanıcı var, üye değil) ve avatar düşürüldü
      expect(result).toMatchObject({ ok: false, error: { reason: 'NOT_A_MEMBER' } });
      const created = userByEmail(world, NEW_EMAIL);
      expect(created).toBeDefined();
      expect(created?.avatarUrl).toBeNull();
    },
  );

  it('a user created from IdP claims keeps a valid https picture verbatim', async () => {
    // Arrange
    const world = createWorld();
    // Act
    const result = await loginVia(
      world,
      claimsFor(NEW_EMAIL, { avatarUrl: 'https://cdn.example/p.png' }),
    );
    // Assert
    expect(result).toMatchObject({ ok: false, error: { reason: 'NOT_A_MEMBER' } });
    expect(userByEmail(world, NEW_EMAIL)?.avatarUrl).toBe('https://cdn.example/p.png');
  });

  it('BL-44: an invalid picture claim on login leaves the existing avatar untouched and publishes no user.updated', async () => {
    // Arrange — mevcut üye, avatarı var; ad claim'i mevcut adla aynı → tek olası değişiklik avatar
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test', name: 'Bob' });
    world.store.users.get(bob)!.avatarUrl = 'https://cdn.example/old.png';
    // Act
    const result = await loginVia(
      world,
      claimsFor('bob@acme.test', { name: 'Bob', avatarUrl: 'javascript:alert(1)' }),
    );
    // Assert
    expect(result.ok && result.value.userId).toBe(bob);
    expect(world.store.users.get(bob)?.avatarUrl).toBe('https://cdn.example/old.png');
    expect(world.outbox.ofType(IDENTITY_EVENTS.userUpdated)).toEqual([]);
  });

  it('a valid https picture claim on login updates the avatar and publishes user.updated with the avatarUrl change', async () => {
    // Arrange
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test', name: 'Bob' });
    // Act
    const result = await loginVia(
      world,
      claimsFor('bob@acme.test', { name: 'Bob', avatarUrl: 'https://cdn.example/new.png' }),
    );
    // Assert
    expect(result.ok && result.value.userId).toBe(bob);
    expect(world.store.users.get(bob)?.avatarUrl).toBe('https://cdn.example/new.png');
    const updated = world.outbox.ofType(IDENTITY_EVENTS.userUpdated);
    expect(updated).toHaveLength(1);
    expect(updated[0]?.payload).toEqual({
      userId: bob,
      changes: [{ field: 'avatarUrl', from: null, to: 'https://cdn.example/new.png' }],
    });
  });

  it.each([
    ['a control character (NameSchema: no \\p{Cc})', 'Bob\u0007'],
    ['101 characters (NameSchema max 100 — dropped, not truncated to 100)', 'B'.repeat(101)],
    // A6a · K-44: bidi override / zero-width adda yasak — claim reddedilmez, ad düşer (yerel kısım)
    ['a bidi override (NameSchema K-44: no \\u202E)', 'Bob\u202Eexe'],
    ['a zero-width space (NameSchema K-44: no \\u200B)', 'A\u200BB'],
  ])(
    'BL-44: a new user whose IdP name has %s gets the e-mail local part as display name',
    async (_, name) => {
      // Arrange
      const world = createWorld();
      // Act
      const result = await loginVia(world, claimsFor(NEW_EMAIL, { name }));
      // Assert — displayNameFor(null, email) = e-postanın yerel kısmı
      expect(result).toMatchObject({ ok: false, error: { reason: 'NOT_A_MEMBER' } });
      expect(userByEmail(world, NEW_EMAIL)?.name).toBe('newbie');
    },
  );

  it('a new user whose IdP name is padded with whitespace gets it trimmed (NameSchema trim)', async () => {
    // Arrange
    const world = createWorld();
    // Act
    const result = await loginVia(world, claimsFor(NEW_EMAIL, { name: '  Bob  ' }));
    // Assert
    expect(result).toMatchObject({ ok: false, error: { reason: 'NOT_A_MEMBER' } });
    expect(userByEmail(world, NEW_EMAIL)?.name).toBe('Bob');
  });

  it.each([
    ['a control character', 'Erin\u0007Real'],
    ['101 characters', 'E'.repeat(101)],
    // A6a · K-44: login başarılı, placeholder ad korunur
    ['a bidi override (\\u202E)', 'Erin\u202Eexe'],
    ['a zero-width space (\\u200B)', 'Er\u200Bin'],
  ])(
    'BL-44: an invalid IdP name (%s) does not overwrite the invited placeholder name (K15 sync skipped)',
    async (_, name) => {
      // Arrange — davet placeholder'ı: ilk bağlantıda ad claim'den üzerine yazılır (link_by_email, overwriteName)
      const world = createWorld();
      const erin = world.addUser({ email: 'erin@acme.test', status: 'invited', name: 'erin' });
      // Act
      const result = await loginVia(world, claimsFor('erin@acme.test', { name }));
      // Assert — geçersiz claim değişiklik yaratmaz: eski ad korunur
      expect(result.ok && result.value.userId).toBe(erin);
      expect(world.store.users.get(erin)?.name).toBe('erin');
    },
  );
});

// BL-46 karakterizasyonu: finalizeLogin'deki inline kurallar (K15 e-posta değişimi, touchLink, üyelik kapısı,
// oturum taşması) domain'e taşınmadan ÖNCEKİ davranış. Refactor sonrası bu blok değişmeden yeşil kalmalı.
describe('finalizeLogin behaviour lock (BL-46)', () => {
  const HOUR = 60 * 60 * 1000;

  /** Kullanıcının oturumunu doğrudan store'a yazar; `agoMs` = `lastSeenAt` şimdiden ne kadar önce. */
  function seedSession(
    world: ReturnType<typeof createWorld>,
    userId: string,
    agoMs: number,
    overrides: Partial<{ expiresAt: Date; revokedAt: Date; revokeReason: string }> = {},
  ): string {
    const now = world.clock.now();
    const id = uuidv7();
    world.store.sessions.set(id, {
      id,
      tenantId: world.tenantId,
      userId,
      secretHash: hashSecret(generateSecret()),
      method: 'oidc',
      ip: null,
      userAgent: null,
      createdAt: new Date(now.getTime() - agoMs),
      lastSeenAt: new Date(now.getTime() - agoMs),
      expiresAt: overrides.expiresAt ?? new Date(now.getTime() + world.sessionPolicy.ttlMs),
      revokedAt: overrides.revokedAt ?? null,
      revokeReason: overrides.revokeReason ?? null,
    });
    return id;
  }

  const revokedWith = (world: ReturnType<typeof createWorld>, reason: string) =>
    [...world.store.sessions.values()].filter((s) => s.revokeReason === reason).map((s) => s.id);

  const liveCount = (world: ReturnType<typeof createWorld>) =>
    [...world.store.sessions.values()].filter((s) => s.revokedAt === null).length;

  describe('K15 email change on a linked login', () => {
    it('a linked user whose IdP now asserts a verified, unused email gets users.email updated and one user.updated listing the email change', async () => {
      // Arrange — ilk login bağlantıyı kurar (ad claim'le aynı → user.updated yok); outbox temizlenir
      const world = createWorld();
      const bob = world.addUser({ email: 'bob@acme.test', name: 'From IdP' });
      expect((await loginVia(world, claimsFor('bob@acme.test'))).ok).toBe(true);
      world.outbox.clear();
      // Act — aynı subject, yeni (büyük harfli) doğrulanmış e-posta
      const second = await loginVia(world, {
        ...claimsFor('bob@acme.test'),
        email: 'Robert@Acme.test',
      });
      // Assert
      expect(second.ok && second.value.userId).toBe(bob);
      expect(world.store.users.get(bob)).toMatchObject({
        email: 'robert@acme.test',
        updatedAt: world.clock.now(),
      });
      const updated = world.outbox.ofType(IDENTITY_EVENTS.userUpdated);
      expect(updated).toHaveLength(1);
      expect(updated[0]).toMatchObject({ aggregateType: 'user', aggregateId: bob, actorId: bob });
      expect(updated[0]?.payload).toEqual({
        userId: bob,
        changes: [{ field: 'email', from: 'bob@acme.test', to: 'robert@acme.test' }],
      });
    });

    it('a new email already owned by another user keeps the old address, publishes no user.updated and warns once with both user ids', async () => {
      // Arrange — eski e-postanın korunması "second login via the same subject…" testinde; burada warn + event yokluğu
      const recorder = createRecordingLogger();
      const world = createWorld({ log: recorder.log });
      const bob = world.addUser({ email: 'bob@acme.test', name: 'From IdP' });
      const carol = world.addUser({ email: 'carol@acme.test' });
      expect((await loginVia(world, claimsFor('bob@acme.test'))).ok).toBe(true);
      world.outbox.clear();
      // Act
      const second = await loginVia(world, {
        ...claimsFor('bob@acme.test'),
        email: 'carol@acme.test',
      });
      // Assert
      expect(second.ok && second.value.userId).toBe(bob);
      expect(world.outbox.ofType(IDENTITY_EVENTS.userUpdated)).toEqual([]);
      const warns = recorder.at('warn');
      expect(warns).toHaveLength(1);
      expect(warns[0]?.obj).toEqual({ userId: bob, conflictUserId: carol });
    });

    it('a linked login carrying an unverified new email keeps users.email and publishes no user.updated', async () => {
      // Arrange
      const world = createWorld({ trustEmail: true }); // trustEmail yalnızca claim eksikse; false claim'i aşmaz
      const bob = world.addUser({ email: 'bob@acme.test', name: 'From IdP' });
      expect((await loginVia(world, claimsFor('bob@acme.test'))).ok).toBe(true);
      world.outbox.clear();
      // Act
      const second = await loginVia(world, {
        ...claimsFor('bob@acme.test', { emailVerified: false }),
        email: 'robert@acme.test',
      });
      // Assert
      expect(second.ok && second.value.userId).toBe(bob);
      expect(world.store.users.get(bob)?.email).toBe('bob@acme.test');
      expect(world.outbox.ofType(IDENTITY_EVENTS.userUpdated)).toEqual([]);
    });
  });

  describe('identity link touch on a linked login', () => {
    it('stamps the link with the login time and the normalized IdP email, keeping id/user/issuer/subject/createdAt', async () => {
      // Arrange
      const world = createWorld();
      const bob = world.addUser({ email: 'bob@acme.test', name: 'From IdP' });
      const firstAt = world.clock.now();
      expect((await loginVia(world, claimsFor('bob@acme.test'))).ok).toBe(true);
      const [link] = [...world.store.links.values()];
      world.clock.advance(HOUR);
      // Act
      const second = await loginVia(world, {
        ...claimsFor('bob@acme.test'),
        email: ' BOB@Acme.test ',
      });
      // Assert
      expect(second.ok).toBe(true);
      expect([...world.store.links.values()]).toEqual([
        {
          id: link!.id,
          userId: bob,
          issuer: 'https://idp.test',
          subject: 'sub-bob@acme.test',
          email: 'bob@acme.test',
          lastLoginAt: new Date(firstAt.getTime() + HOUR),
          createdAt: firstAt,
        },
      ]);
    });

    it('records the IdP email on the link even when the user email is not changed (unverified claim)', async () => {
      // Arrange
      const world = createWorld();
      const bob = world.addUser({ email: 'bob@acme.test', name: 'From IdP' });
      expect((await loginVia(world, claimsFor('bob@acme.test'))).ok).toBe(true);
      // Act
      await loginVia(world, {
        ...claimsFor('bob@acme.test', { emailVerified: false }),
        email: 'robert@acme.test',
      });
      // Assert — bağlantı IdP'nin son söylediğini, kullanıcı satırı doğrulanmış adresi tutar
      expect([...world.store.links.values()].map((l) => l.email)).toEqual(['robert@acme.test']);
      expect(world.store.users.get(bob)?.email).toBe('bob@acme.test');
    });
  });

  describe('membership gate', () => {
    it('the first login of an invited member writes joinedAt/updatedAt = now and a tenant_member.updated carrying the full previous state, attributed to the member', async () => {
      // Arrange — davetli admin: isTenantAdmin payload'da ve previous'ta taşınır
      const world = createWorld();
      const erin = world.addUser({
        email: 'erin@acme.test',
        name: 'From IdP',
        status: 'invited',
        isTenantAdmin: true,
      });
      // Act
      const result = await loginVia(world, claimsFor('erin@acme.test'));
      // Assert
      expect(result.ok).toBe(true);
      expect(world.store.members.get(`${world.tenantId}:${erin}`)).toMatchObject({
        status: 'active',
        joinedAt: world.clock.now(),
        updatedAt: world.clock.now(),
      });
      const events = world.outbox.ofType(IDENTITY_EVENTS.memberUpdated);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        aggregateType: 'tenant_member',
        aggregateId: erin,
        actorId: erin,
      });
      expect(events[0]?.payload).toEqual({
        userId: erin,
        status: 'active',
        isTenantAdmin: true,
        previous: { status: 'invited', isTenantAdmin: true },
      });
    });

    it('an active member login leaves the membership row untouched and publishes no tenant_member.updated', async () => {
      // Arrange
      const world = createWorld();
      const bob = world.addUser({ email: 'bob@acme.test' });
      const before = structuredClone(world.store.members.get(`${world.tenantId}:${bob}`));
      world.clock.advance(HOUR);
      // Act
      const result = await loginVia(world, claimsFor('bob@acme.test'));
      // Assert
      expect(result.ok).toBe(true);
      expect(world.store.members.get(`${world.tenantId}:${bob}`)).toEqual(before);
      expect(world.outbox.ofType(IDENTITY_EVENTS.memberUpdated)).toEqual([]);
    });

    it('a suspended member is rejected with an auth.login_failed carrying reason, the user email and issuer; membership stays suspended', async () => {
      // Arrange
      const world = createWorld();
      const frank = world.addUser({ email: 'frank@acme.test', status: 'suspended' });
      // Act
      const result = await loginVia(world, claimsFor('frank@acme.test'));
      // Assert
      expect(result).toMatchObject({ ok: false, error: { reason: 'MEMBERSHIP_SUSPENDED' } });
      expect(world.outbox.ofType(IDENTITY_EVENTS.loginFailed).map((e) => e.payload)).toEqual([
        { reason: 'MEMBERSHIP_SUSPENDED', email: 'frank@acme.test', issuer: 'https://idp.test' },
      ]);
      expect(world.store.members.get(`${world.tenantId}:${frank}`)?.status).toBe('suspended');
      expect(world.outbox.ofType(IDENTITY_EVENTS.memberUpdated)).toEqual([]);
    });
  });

  describe('live session cap (maxPerUser 3)', () => {
    it('at the cap (3 live sessions) the new login revokes only the least recently seen one with max_sessions and publishes session.revoked for it', async () => {
      // Arrange — ekleme sırası lastSeenAt sırasından farklı: sıralama lastSeenAt'e göre olmalı
      const world = createWorld({ sessionPolicy: { maxPerUser: 3 } });
      const bob = world.addUser({ email: 'bob@acme.test' });
      seedSession(world, bob, 2 * HOUR);
      const oldest = seedSession(world, bob, 3 * HOUR);
      seedSession(world, bob, 1 * HOUR);
      // Act
      const result = await loginVia(world, claimsFor('bob@acme.test'));
      // Assert
      expect(result.ok).toBe(true);
      expect(revokedWith(world, 'max_sessions')).toEqual([oldest]);
      expect(world.store.sessions.get(oldest)?.revokedAt).toEqual(world.clock.now());
      expect(liveCount(world)).toBe(3);
      const revokedEvents = world.outbox.ofType(IDENTITY_EVENTS.sessionRevoked);
      expect(revokedEvents.map((e) => ({ actorId: e.actorId, payload: e.payload }))).toEqual([
        { actorId: null, payload: { sessionId: oldest, userId: bob, reason: 'max_sessions' } },
      ]);
    });

    it('over the cap (5 live sessions) the new login revokes the 3 least recently seen, oldest first', async () => {
      // Arrange
      const world = createWorld({ sessionPolicy: { maxPerUser: 3 } });
      const bob = world.addUser({ email: 'bob@acme.test' });
      const byAge = new Map<number, string>();
      for (const hours of [1, 5, 3, 2, 4]) byAge.set(hours, seedSession(world, bob, hours * HOUR));
      // Act
      const result = await loginVia(world, claimsFor('bob@acme.test'));
      // Assert
      expect(result.ok).toBe(true);
      expect(
        world.outbox
          .ofType(IDENTITY_EVENTS.sessionRevoked)
          .map((e) => (e.payload as { sessionId: string }).sessionId),
      ).toEqual([byAge.get(5), byAge.get(4), byAge.get(3)]);
      expect(liveCount(world)).toBe(3);
    });

    it('below the cap (2 live sessions) the new login revokes nothing', async () => {
      // Arrange
      const world = createWorld({ sessionPolicy: { maxPerUser: 3 } });
      const bob = world.addUser({ email: 'bob@acme.test' });
      seedSession(world, bob, 2 * HOUR);
      seedSession(world, bob, 1 * HOUR);
      // Act
      const result = await loginVia(world, claimsFor('bob@acme.test'));
      // Assert
      expect(result.ok).toBe(true);
      expect(revokedWith(world, 'max_sessions')).toEqual([]);
      expect(world.outbox.ofType(IDENTITY_EVENTS.sessionRevoked)).toEqual([]);
      expect(liveCount(world)).toBe(3);
    });

    it('dead sessions (revoked, expired, idle) do not count toward the cap: 2 live + 3 dead → nothing revoked', async () => {
      // Arrange
      const world = createWorld({ sessionPolicy: { maxPerUser: 3 } });
      const bob = world.addUser({ email: 'bob@acme.test' });
      const now = world.clock.now();
      seedSession(world, bob, 10 * HOUR, { revokedAt: now, revokeReason: 'logout' });
      seedSession(world, bob, 11 * HOUR, { expiresAt: now });
      const idle = seedSession(world, bob, world.sessionPolicy.idleMs);
      seedSession(world, bob, 2 * HOUR);
      seedSession(world, bob, 1 * HOUR);
      // Act
      const result = await loginVia(world, claimsFor('bob@acme.test'));
      // Assert
      expect(result.ok).toBe(true);
      expect(revokedWith(world, 'max_sessions')).toEqual([]);
      expect(world.outbox.ofType(IDENTITY_EVENTS.sessionRevoked)).toEqual([]);
      expect(world.store.sessions.get(idle)?.revokedAt).toBeNull();
    });

    it('an idle session older than every live one is not an eviction candidate: 3 live + 1 idle → the oldest live one is revoked', async () => {
      // Arrange
      const world = createWorld({ sessionPolicy: { maxPerUser: 3 } });
      const bob = world.addUser({ email: 'bob@acme.test' });
      const idle = seedSession(world, bob, world.sessionPolicy.idleMs);
      const oldestLive = seedSession(world, bob, 3 * HOUR);
      seedSession(world, bob, 2 * HOUR);
      seedSession(world, bob, 1 * HOUR);
      // Act
      const result = await loginVia(world, claimsFor('bob@acme.test'));
      // Assert
      expect(result.ok).toBe(true);
      expect(revokedWith(world, 'max_sessions')).toEqual([oldestLive]);
      expect(world.store.sessions.get(idle)?.revokedAt).toBeNull();
    });
  });
});

/**
 * BL-158 (K-42) — IdP kimlik anahtarı uzunluğu: `subject` UTF-8 bayt 1..255, `issuer` 1..2048. Dışı →
 * `normalizeLoginClaims` `OidcExchangeError` fırlatır (kırpma yok: kırpılmış sub başka bir kimliğe çarpabilir);
 * `completeLogin` bunu IdP hatası sayar → `Result.err({ reason: 'IDP_ERROR' })`, fırlatmaz, hiçbir şey yazmaz.
 * Sınır bayt cinsinden: `'ğ'` UTF-8'de 2 bayt → 128 karakter = 256 bayt (red), 127 + 'a' = 255 bayt (kabul).
 */
describe('login claim key length bounds (BL-158)', () => {
  const ISSUER_PREFIX = 'https://idp.test/';
  const issuerOfBytes = (bytes: number) =>
    `${ISSUER_PREFIX}${'a'.repeat(bytes - ISSUER_PREFIX.length)}`;
  const claimsWith = (overrides: Partial<LoginClaims>): LoginClaims => ({
    issuer: 'https://idp.test',
    subject: 'sub-1',
    email: 'bob@acme.test',
    emailVerified: true,
    name: 'Bob',
    avatarUrl: null,
    ...overrides,
  });

  it('byte-length fixtures are what they claim (UTF-8)', () => {
    // Arrange + Act + Assert — sınır girdilerinin kendisi (karakter ≠ bayt)
    expect({
      g128: [...'ğ'.repeat(128)].length,
      g128Bytes: Buffer.byteLength('ğ'.repeat(128), 'utf8'),
      g127aBytes: Buffer.byteLength(`${'ğ'.repeat(127)}a`, 'utf8'),
      issuer2048: Buffer.byteLength(issuerOfBytes(2048), 'utf8'),
      issuer2049: Buffer.byteLength(issuerOfBytes(2049), 'utf8'),
    }).toEqual({ g128: 128, g128Bytes: 256, g127aBytes: 255, issuer2048: 2048, issuer2049: 2049 });
  });

  it.each([
    ['empty', ''],
    ['256 ASCII bytes', 'a'.repeat(256)],
    ["'ğ' x 128 (128 characters, 256 bytes)", 'ğ'.repeat(128)],
  ])('a subject that is %s is rejected with OidcExchangeError (no truncation)', (_, subject) => {
    // Arrange
    const claims = claimsWith({ subject });

    // Act
    const attempt = () => normalizeLoginClaims(claims);

    // Assert
    expect(attempt).toThrow(OidcExchangeError);
  });

  it.each([
    ['255 ASCII bytes', 'a'.repeat(255)],
    ["'ğ' x 127 + 'a' (255 bytes)", `${'ğ'.repeat(127)}a`],
  ])('a subject of %s passes through unchanged', (_, subject) => {
    // Arrange
    const claims = claimsWith({ subject });

    // Act
    const normalized = normalizeLoginClaims(claims);

    // Assert
    expect(normalized).toEqual(claims);
  });

  it.each([
    ['empty', ''],
    ['2049 bytes', issuerOfBytes(2049)],
  ])('an issuer that is %s is rejected with OidcExchangeError', (_, issuer) => {
    // Arrange
    const claims = claimsWith({ issuer });

    // Act
    const attempt = () => normalizeLoginClaims(claims);

    // Assert
    expect(attempt).toThrow(OidcExchangeError);
  });

  it('an issuer of exactly 2048 bytes passes through unchanged', () => {
    // Arrange
    const claims = claimsWith({ issuer: issuerOfBytes(2048) });

    // Act
    const normalized = normalizeLoginClaims(claims);

    // Assert
    expect(normalized).toEqual(claims);
  });

  it('completeLogin with a 3000-character sub resolves to IDP_ERROR without throwing and writes no session, user or link', async () => {
    // Arrange — mevcut, doğrulanmış e-postalı üye: sınır olmasa link_by_email + oturum yazılırdı
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test', name: 'Bob' });
    const usersBefore = world.store.users.size;

    // Act
    const result = await loginVia(world, {
      ...claimsFor('bob@acme.test'),
      subject: 'x'.repeat(3000),
    });

    // Assert
    expect(result).toMatchObject({ ok: false, error: { reason: 'IDP_ERROR' } });
    expect({
      sessions: world.store.sessions.size,
      links: world.store.links.size,
      users: world.store.users.size,
      bobName: world.store.users.get(bob)?.name,
    }).toEqual({ sessions: 0, links: 0, users: usersBefore, bobName: 'Bob' });
  });

  it('completeLogin with a 2049-byte issuer resolves to IDP_ERROR without throwing and writes no session or link', async () => {
    // Arrange — fake port `issuer`'ı kendi değeriyle ezer; uzun issuer port katmanında verilir
    const longIssuer = issuerOfBytes(2049);
    const world = createWorld({
      oidc: (fake) => ({
        ...fake,
        exchangeCode: async (params) => ({
          ...(await fake.exchangeCode(params)),
          issuer: longIssuer,
        }),
      }),
    });
    world.addUser({ email: 'bob@acme.test', name: 'Bob' });

    // Act
    const result = await loginVia(world, claimsFor('bob@acme.test'));

    // Assert
    expect(result).toMatchObject({ ok: false, error: { reason: 'IDP_ERROR' } });
    expect({ sessions: world.store.sessions.size, links: world.store.links.size }).toEqual({
      sessions: 0,
      links: 0,
    });
  });
});

/**
 * A6a review (db D1) — IdP kimlik anahtarı `subject`/`issuer` `text` sütunlarına (`user_identities`, UNIQUE (issuer,
 * subject)) yazılır: NUL 22021 → 500; eşsiz surrogate postgres.js'te U+FFFD olur → iki farklı `sub` (`x\ud800`,
 * `x\udc00`) AYNI satıra düşer (kimlik birleşmesi). Sözleşme: `normalizeLoginClaims` bunları `OidcExchangeError` ile
 * reddeder (→ IDP_ERROR); eşli surrogate (emoji) geçer.
 */
describe('login claim keys reject NUL / lone surrogates (A6a review, D1)', () => {
  const claimsWith = (overrides: Partial<LoginClaims>): LoginClaims => ({
    issuer: 'https://idp.test',
    subject: 'sub-1',
    email: 'bob@acme.test',
    emailVerified: true,
    name: 'Bob',
    avatarUrl: null,
    ...overrides,
  });

  it.each([
    ['subject with NUL', { subject: 'sub\u0000x' }],
    ['subject with a lone high surrogate', { subject: 'sub\ud800' }],
    ['subject with a lone low surrogate', { subject: 'sub\udc00' }],
    ['issuer with NUL', { issuer: 'https://idp.test/\u0000' }],
    ['issuer with a lone surrogate', { issuer: 'https://idp.test/\ud800' }],
  ])('%s is rejected with OidcExchangeError', (_, overrides) => {
    // Arrange
    const claims = claimsWith(overrides);

    // Act
    const attempt = () => normalizeLoginClaims(claims);

    // Assert
    expect(attempt).toThrow(OidcExchangeError);
  });

  it('a subject with a valid surrogate pair (emoji) passes through unchanged', () => {
    // Arrange
    const claims = claimsWith({ subject: 'sub-😀' });

    // Act
    const normalized = normalizeLoginClaims(claims);

    // Assert
    expect(normalized).toEqual(claims);
  });
});
