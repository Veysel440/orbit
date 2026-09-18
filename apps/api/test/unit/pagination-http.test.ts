import { uuidv7 } from '@orbit/core';
import { LIST_SORTS } from '@orbit/identity/testing';
import { createTestCursorCodec } from '@orbit/identity/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFixture, type Fixture } from './fixture.js';

/**
 * ADR-0007 "Doğrulama — HTTP": `GET /members?limit=2` → `nextCursor` → ikinci sayfa; kurcalanmış cursor
 * 422 `CURSOR_INVALID`; tenant B'nin cursor'ı tenant A'da 422 `TENANT_MISMATCH`. Dört liste ucu da
 * `Page<T>` (`{ items, nextCursor }`) döner — dizi değil. Uygulama mantığı identity unit testlerinde;
 * burada yalnızca HTTP sözleşmesi (durum kodu, gövde şekli, query parse, başlıklar).
 */

const CURSOR_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;
const codec = createTestCursorCodec();

interface PageBody {
  items: Array<Record<string, unknown>>;
  nextCursor: string | null;
}

interface ErrorBody {
  error: {
    code: string;
    message: string;
    details?: { reason?: string; code?: string; issues?: Array<{ path: string; code?: string }> };
    requestId: string;
  };
}

function addGroup(f: Fixture, name: string): string {
  const id = uuidv7();
  const now = f.clock.now();
  f.store.groups.set(id, {
    id,
    tenantId: f.tenantId,
    name,
    description: null,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

function addGroupMember(f: Fixture, groupId: string, userId: string): void {
  f.store.groupMembers.set(`${f.tenantId}:${groupId}:${userId}`, {
    tenantId: f.tenantId,
    groupId,
    userId,
  });
}

function addServiceAccount(f: Fixture, name: string): string {
  const id = uuidv7();
  const now = f.clock.now();
  f.store.users.set(id, {
    id,
    kind: 'service',
    email: null,
    name,
    avatarUrl: null,
    locale: null,
    timezone: null,
    createdAt: now,
    updatedAt: now,
  });
  f.store.members.set(`${f.tenantId}:${id}`, {
    tenantId: f.tenantId,
    userId: id,
    status: 'active',
    isTenantAdmin: false,
    invitedBy: null,
    invitedAt: now,
    joinedAt: now,
    suspendedAt: null,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

function memberIdsOf(f: Fixture): string[] {
  return [...f.store.members.keys()].map((key) => key.slice(f.tenantId.length + 1)).sort();
}

describe('keyset pagination over HTTP (ADR-0007)', () => {
  let f: Fixture;
  let adminCookie: string;
  let bobCookie: string;
  let groupId: string;
  let groupMemberIds: string[];
  let serviceIds: string[];

  const get = (url: string, cookie = adminCookie) =>
    f.app.inject({ method: 'GET', url, cookies: { orbit_sid: cookie } });

  /** `?cursor=` URL-encode edilerek sayfaları sonuna kadar okur. */
  async function walk(
    path: string,
    limit: number,
    cookie = adminCookie,
  ): Promise<{ items: Array<Record<string, unknown>>; pages: number; cursors: string[] }> {
    const items: Array<Record<string, unknown>> = [];
    const cursors: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    for (;;) {
      const sep = path.includes('?') ? '&' : '?';
      const url = `${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await get(url, cookie);
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json<PageBody>();
      pages += 1;
      items.push(...body.items);
      if (body.nextCursor === null) return { items, pages, cursors };
      expect(body.nextCursor).toMatch(CURSOR_RE);
      cursors.push(body.nextCursor);
      cursor = body.nextCursor;
      if (pages > 100) throw new Error('pagination did not terminate');
    }
  }

  beforeAll(async () => {
    f = await createFixture();
    const alice = f.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const bob = f.addUser({ email: 'bob@acme.test' });
    const carol = f.addUser({ email: 'carol@acme.test' });
    const dave = f.addUser({ email: 'dave@acme.test' });
    f.addUser({ email: 'erin@acme.test' });
    groupId = addGroup(f, 'QA');
    addGroup(f, 'ops');
    addGroup(f, 'Alpha');
    groupMemberIds = [bob, carol, dave].sort();
    for (const id of groupMemberIds) addGroupMember(f, groupId, id);
    serviceIds = [addServiceAccount(f, 'bot-1'), addServiceAccount(f, 'bot-2')].sort();
    adminCookie = await f.cookieFor(alice);
    bobCookie = await f.cookieFor(bob);
  });
  afterAll(() => f.app.close());

  it('GET /members?limit=2 returns { items, nextCursor }; following the URL-encoded cursor walks every member exactly once in user_id order', async () => {
    // Arrange
    const expected = memberIdsOf(f);
    // Act
    const first = await get('/members?limit=2');
    const body = first.json<PageBody>();
    const walked = await walk('/members', 2);
    // Assert
    expect(first.statusCode).toBe(200);
    expect(Array.isArray(body)).toBe(false);
    expect(Object.keys(body).sort()).toEqual(['items', 'nextCursor']);
    expect(body.items).toHaveLength(2);
    expect(body.nextCursor).toMatch(CURSOR_RE);
    expect(walked.pages).toBe(Math.ceil(expected.length / 2));
    expect(walked.items.map((m) => (m['user'] as { id: string }).id)).toEqual(expected);
    expect(new Set(walked.cursors).size).toBe(walked.cursors.length);
  });

  it('GET /groups returns a Page ordered by lower(name) without nameKey; limit=1 pages through all groups', async () => {
    // Act
    const all = await get('/groups');
    const body = all.json<PageBody>();
    const walked = await walk('/groups', 1);
    // Assert
    expect(all.statusCode).toBe(200);
    expect(Array.isArray(body)).toBe(false);
    expect(body.nextCursor).toBeNull();
    expect(body.items.map((g) => g['name'])).toEqual(['Alpha', 'ops', 'QA']);
    expect(body.items.every((g) => !('nameKey' in g))).toBe(true);
    expect(walked.pages).toBe(3);
    expect(walked.items.map((g) => g['id'])).toEqual(body.items.map((g) => g['id']));
  });

  it('GET /groups/:id/members returns a Page keyed by user_id; unknown group → 404', async () => {
    // Act
    const walked = await walk(`/groups/${groupId}/members`, 2);
    const missing = await get(`/groups/${uuidv7()}/members`);
    // Assert
    expect(walked.pages).toBe(2);
    expect(walked.items.map((m) => (m['user'] as { id: string }).id)).toEqual(groupMemberIds);
    expect(missing.statusCode).toBe(404);
    expect(missing.json<ErrorBody>().error.code).toBe('NOT_FOUND');
  });

  it('GET /service-accounts returns a Page of service users only for tenant admins; members get 403', async () => {
    // Act
    const walked = await walk('/service-accounts', 1);
    const forbidden = await get('/service-accounts', bobCookie);
    // Assert
    expect(walked.pages).toBe(2);
    expect(walked.items.map((m) => (m['user'] as { id: string }).id)).toEqual(serviceIds);
    expect(walked.items.every((m) => (m['user'] as { kind: string }).kind === 'service')).toBe(
      true,
    );
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json<ErrorBody>().error).toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'TENANT_ADMIN_REQUIRED' },
    });
  });

  describe('invalid cursor → 422 VALIDATION with details.reason CURSOR_INVALID', () => {
    let genuine: string;
    beforeAll(async () => {
      genuine = (await get('/members?limit=1')).json<PageBody>().nextCursor!;
      expect(genuine).toMatch(CURSOR_RE);
    });

    it.each<[string, () => string, string]>([
      [
        'tampered signature',
        () => `${genuine.slice(0, -1)}${genuine.endsWith('A') ? 'B' : 'A'}`,
        'BAD_SIGNATURE',
      ],
      [
        "another tenant's cursor (same key)",
        () => codec.encode({ tenantId: uuidv7(), sort: LIST_SORTS.members.sort, key: [uuidv7()] }),
        'TENANT_MISMATCH',
      ],
      [
        'groups cursor on /members',
        () =>
          codec.encode({
            tenantId: f.tenantId,
            sort: LIST_SORTS.groups.sort,
            key: ['qa', uuidv7()],
          }),
        'SORT_MISMATCH',
      ],
      ['legacy raw uuid', () => uuidv7(), 'MALFORMED'],
    ])('%s → 422 %s', async (_label, make, code) => {
      // Act
      const res = await get(`/members?cursor=${encodeURIComponent(make())}`);
      // Assert
      expect(res.statusCode).toBe(422);
      const { error } = res.json<ErrorBody>();
      expect(error.code).toBe('VALIDATION');
      expect(error.details).toMatchObject({ reason: 'CURSOR_INVALID', code });
      expect(error.requestId).toMatch(/^[0-9a-f-]{36}$/);
      expect(res.headers['x-request-id']).toBe(error.requestId);
    });

    it('the same genuine cursor is still accepted afterwards (rejections are stateless)', async () => {
      const res = await get(`/members?limit=1&cursor=${encodeURIComponent(genuine)}`);
      expect(res.statusCode).toBe(200);
      expect(res.json<PageBody>().items).toHaveLength(1);
    });
  });

  it.each<[string]>([['0'], ['201'], ['-1'], ['1.5'], ['abc']])(
    'GET /members?limit=%s → 422 VALIDATION with the issue at `limit`',
    async (limit) => {
      // Act
      const res = await get(`/members?limit=${limit}`);
      // Assert
      expect(res.statusCode).toBe(422);
      const { error } = res.json<ErrorBody>();
      expect(error.code).toBe('VALIDATION');
      expect(error.details?.issues?.map((i) => i.path)).toEqual(['limit']);
    },
  );

  it('limit boundaries 1 and 200 are accepted', async () => {
    const one = await get('/members?limit=1');
    const max = await get('/members?limit=200');
    expect(one.statusCode).toBe(200);
    expect(one.json<PageBody>().items).toHaveLength(1);
    expect(max.statusCode).toBe(200);
    expect(max.json<PageBody>().nextCursor).toBeNull();
  });

  it('without limit the page size defaults to 50', async () => {
    // Arrange — ayrı fixture: paylaşılan dünyanın üye sayısını değiştirmez
    const big = await createFixture();
    const admin = big.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
    for (let i = 0; i < 50; i += 1) big.addUser({ email: `m${i}@acme.test` });
    const cookie = await big.cookieFor(admin);
    // Act
    const res = await big.app.inject({
      method: 'GET',
      url: '/members',
      cookies: { orbit_sid: cookie },
    });
    // Assert
    expect(res.statusCode).toBe(200);
    expect(res.json<PageBody>().items).toHaveLength(50);
    expect(res.json<PageBody>().nextCursor).toMatch(CURSOR_RE);
    await big.app.close();
  });

  /** `:id` toplama anında bilinmez (beforeAll'da üretilir) → şablon. */
  const LIST_TEMPLATES: Array<[string]> = [
    ['/members'],
    ['/groups'],
    ['/groups/:id/members'],
    ['/service-accounts'],
  ];

  it.each(LIST_TEMPLATES)(
    'GET %s?offset=1 → 422 (strict query: unknown field rejected)',
    async (template) => {
      // Arrange
      const path = template.replace(':id', groupId);
      // Act
      const res = await get(`${path}?offset=1`);
      // Assert
      expect(res.statusCode).toBe(422);
      const { error } = res.json<ErrorBody>();
      expect(error.code).toBe('VALIDATION');
      expect(error.details?.issues).toEqual([
        expect.objectContaining({ code: 'unrecognized_keys' }),
      ]);
    },
  );

  it.each(LIST_TEMPLATES)('GET %s answers cache-control: no-store', async (template) => {
    // Act
    const res = await get(`${template.replace(':id', groupId)}?limit=1`);
    // Assert
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
