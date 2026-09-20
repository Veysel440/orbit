import { ValidationError } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import {
  AvatarUrlSchema,
  CreateApiTokenInput,
  CreateTenantInput,
  EmailSchema,
  InviteMemberInput,
  MembersListQuery,
  SlugSchema,
  UpdateMemberInput,
  UpdateProfileInput,
  parseOrThrow,
  scopeCovers,
} from '../../src/index.js';

/** Tam 2048 karakter (sınır) ve 2049 (sınır + 1) https URL'leri. */
const HTTPS_PREFIX = 'https://cdn.example/';
const URL_AT_MAX = `${HTTPS_PREFIX}${'a'.repeat(2048 - HTTPS_PREFIX.length)}`;
const URL_OVER_MAX = `${URL_AT_MAX}a`;

/** BL-07/BL-44 ret vektörleri: protokol (XSS/phishing), şema-göreli, kimlik bilgisi, uzunluk, biçim. */
const AVATAR_URL_REJECTED: Array<[string, string]> = [
  ['javascript: scheme (stored XSS)', 'javascript:alert(1)'],
  ['data:text/html scheme (stored XSS)', 'data:text/html,<script>alert(1)</script>'],
  ['ftp scheme (not http/https)', 'ftp://x/y'],
  ['scheme-relative //host (no protocol)', '//evil.example/x'],
  ['userinfo (username:password@) in URL', 'https://u:p@cdn.example/a.png'],
  ['2049 chars (max + 1)', URL_OVER_MAX],
  ['not a url at all', 'not a url'],
];

describe('parseOrThrow', () => {
  it('returns parsed data or throws ValidationError with dotted issue paths', () => {
    expect(parseOrThrow(EmailSchema, '  Alice@Example.COM ')).toBe('alice@example.com');
    try {
      parseOrThrow(CreateTenantInput, { slug: 'x', name: '', admin: { email: 'nope' } });
      expect.fail('should throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      const paths = (error as ValidationError).issues.map((i) => i.path);
      expect(paths).toEqual(expect.arrayContaining(['slug', 'name', 'admin.email']));
    }
  });
});

describe('identity schemas', () => {
  it('EmailSchema: ASCII only, lowercased, trimmed', () => {
    expect(EmailSchema.safeParse('İlker@example.com').success).toBe(false);
    expect(EmailSchema.safeParse('a..b@example.com').success).toBe(false);
    expect(EmailSchema.parse('Bob@Acme.TEST')).toBe('bob@acme.test');
  });

  it('SlugSchema: 3-40 chars, no leading/trailing dash, lowercased', () => {
    expect(SlugSchema.parse(' Acme-Corp ')).toBe('acme-corp');
    expect(SlugSchema.safeParse('ab').success).toBe(false);
    expect(SlugSchema.safeParse('-acme').success).toBe(false);
    expect(SlugSchema.safeParse('a'.repeat(41)).success).toBe(false);
  });

  it('strict objects reject unknown keys (mass assignment)', () => {
    expect(
      InviteMemberInput.safeParse({ email: 'a@b.co', isTenantAdmin: true, role: 'x' }).success,
    ).toBe(false);
    expect(InviteMemberInput.parse({ email: 'a@b.co' })).toEqual({
      email: 'a@b.co',
      isTenantAdmin: false,
    });
  });

  it('UpdateMemberInput needs at least one field and only active|suspended', () => {
    expect(UpdateMemberInput.safeParse({}).success).toBe(false);
    expect(UpdateMemberInput.safeParse({ status: 'invited' }).success).toBe(false);
    expect(UpdateMemberInput.parse({ status: 'suspended' })).toEqual({ status: 'suspended' });
  });

  it('CreateApiTokenInput validates scopes (non-empty, unique, catalog) and ISO expiry', () => {
    expect(CreateApiTokenInput.safeParse({ name: 'ci', scopes: [] }).success).toBe(false);
    expect(CreateApiTokenInput.safeParse({ name: 'ci', scopes: ['read', 'read'] }).success).toBe(
      false,
    );
    expect(CreateApiTokenInput.safeParse({ name: 'ci', scopes: ['root'] }).success).toBe(false);
    expect(
      CreateApiTokenInput.safeParse({ name: 'ci', scopes: ['read'], expiresAt: 'tomorrow' })
        .success,
    ).toBe(false);
    expect(
      CreateApiTokenInput.parse({
        name: 'ci',
        scopes: ['read', 'write'],
        expiresAt: '2027-01-01T00:00:00Z',
      }),
    ).toMatchObject({ scopes: ['read', 'write'] });
  });

  it('MembersListQuery coerces limit and bounds it (PageQuery: 1..200, cursor ≤ 1024, strict)', () => {
    expect(MembersListQuery.parse({})).toEqual({ limit: 50 });
    expect(MembersListQuery.parse({ limit: '10', status: 'active' })).toEqual({
      limit: 10,
      status: 'active',
    });
    expect(MembersListQuery.parse({ limit: '200', cursor: 'abc.def' })).toMatchObject({
      limit: 200,
    });
    expect(MembersListQuery.safeParse({ limit: '1000' }).success).toBe(false);
    expect(MembersListQuery.safeParse({ limit: '201' }).success).toBe(false);
    expect(MembersListQuery.safeParse({ cursor: 'a'.repeat(1025) }).success).toBe(false);
    expect(MembersListQuery.safeParse({ offset: 10 }).success).toBe(false);
  });

  it('NameSchema rejects control characters (JSON escapes them 6× — cursor length budget, A7-1)', () => {
    expect(InviteMemberInput.safeParse({ email: 'a@b.co', name: 'Ada\u0001' }).success).toBe(false);
    expect(InviteMemberInput.safeParse({ email: 'a@b.co', name: 'Ada\tLovelace' }).success).toBe(
      false,
    );
    expect(InviteMemberInput.safeParse({ email: 'a@b.co', name: 'Ada Ünal' }).success).toBe(true);
  });

  it('scopeCovers follows read ⊂ write ⊂ admin', () => {
    expect(scopeCovers(['read'], 'read')).toBe(true);
    expect(scopeCovers(['read'], 'write')).toBe(false);
    expect(scopeCovers(['write'], 'read')).toBe(true);
    expect(scopeCovers(['admin'], 'write')).toBe(true);
    expect(scopeCovers([], 'read')).toBe(false);
  });
});

// BL-07 + BL-44: tek `AvatarUrlSchema` — `PATCH /me` gövdesi ve IdP `picture` claim'i aynı sözleşmeden geçer.
// `avatarUrl` `UserSummary` ile tenant'ın tüm üyelerine döner; `javascript:`/`data:` saklanırsa stored XSS.
describe('AvatarUrlSchema (BL-07/BL-44)', () => {
  it.each([
    ['https URL', 'https://cdn.example/a.png'],
    ['http URL', 'http://cdn.example/a.png'],
    ['https URL of exactly 2048 chars (max)', URL_AT_MAX],
  ])('accepts %s', (_, input) => {
    expect(AvatarUrlSchema.safeParse(input).success).toBe(true);
  });

  it.each(AVATAR_URL_REJECTED)('rejects %s', (_, input) => {
    expect(AvatarUrlSchema.safeParse(input).success).toBe(false);
  });
});

describe('UpdateProfileInput.avatarUrl (BL-07)', () => {
  it.each([
    ['https URL', 'https://cdn.example/a.png'],
    ['http URL', 'http://cdn.example/a.png'],
    ['https URL of exactly 2048 chars (max)', URL_AT_MAX],
    ['null (clears the avatar)', null],
  ])('accepts %s', (_, avatarUrl) => {
    expect(UpdateProfileInput.safeParse({ avatarUrl }).success).toBe(true);
  });

  it.each(AVATAR_URL_REJECTED)(
    'rejects %s with a validation issue on avatarUrl',
    (_, avatarUrl) => {
      // Arrange / Act
      const result = UpdateProfileInput.safeParse({ avatarUrl });
      // Assert — reddedilir ve hata alanı `avatarUrl` (başka bir alan değil)
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.issues.map((i) => i.path.join('.'))).toContain('avatarUrl');
    },
  );
});
