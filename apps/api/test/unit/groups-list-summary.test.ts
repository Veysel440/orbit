import { uuidv7 } from '@orbit/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createFixture, type Fixture } from './fixture.js';

/**
 * A7a · BL-53 (K-17, S3-a) — HTTP sözleşmesi: `GET /groups` öğesi `GroupSummaryDto` = `{ id, name, description,
 * createdAt }`; satır başına korelasyonlu `count(*)` (sayfa maliyeti ∝ Σ üye) kalkar. `memberCount` yalnızca detay
 * yanıtlarında: `GET /groups/:id`, `POST /groups` (201), `PATCH /groups/:id` — bunlar DEĞİŞMEZ (yeşil kilit).
 * Uygulama/repository tarafı identity unit + sözleşme + integration testlerinde; burada yalnızca tel şekli.
 */

const SUMMARY_KEYS = ['createdAt', 'description', 'id', 'name'];
const DETAIL_KEYS = ['createdAt', 'description', 'id', 'memberCount', 'name'];
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface PageBody {
  items: Array<Record<string, unknown>>;
  nextCursor: string | null;
}

const sortedKeys = (object: object): string[] => Object.keys(object).sort();

/** Verilen durum: grup satırı doğrudan in-memory store'a (pagination-http.test.ts ile aynı kalıp). */
function addGroup(f: Fixture, name: string, description: string | null = null): string {
  const id = uuidv7();
  const now = f.clock.now();
  f.store.groups.set(id, {
    id,
    tenantId: f.tenantId,
    name,
    description,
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

/** Store'daki gerçek üye sayısı (DTO'daki sayının karşılaştırıldığı doğruluk kaynağı). */
function realMemberCount(f: Fixture, groupId: string): number {
  return [...f.store.groupMembers.values()].filter(
    (m) => m.tenantId === f.tenantId && m.groupId === groupId,
  ).length;
}

describe('groups over HTTP: list items are GroupSummaryDto, detail responses keep memberCount (BL-53)', () => {
  let f: Fixture;
  let admin: Awaited<ReturnType<Fixture['sessionFor']>>;
  let createdAt: string;
  let qa: string;
  let ops: string;

  beforeEach(async () => {
    f = await createFixture();
    const alice = f.addUser({ email: 'alice@acme.test', isTenantAdmin: true });
    const bob = f.addUser({ email: 'bob@acme.test' });
    const carol = f.addUser({ email: 'carol@acme.test' });
    admin = await f.sessionFor(alice);
    createdAt = f.clock.now().toISOString();
    // QA üç üyeli (sayım taşıyan bir liste burada 3 üretirdi), ops üyesiz
    qa = addGroup(f, 'QA', 'quality');
    ops = addGroup(f, 'ops');
    for (const userId of [alice, bob, carol]) addGroupMember(f, qa, userId);
  });
  afterEach(() => f.app.close());

  const send = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) =>
    f.app.inject({
      method,
      url,
      cookies: admin.cookies,
      headers: admin.csrf,
      ...(payload === undefined ? {} : { payload }),
    });

  it('GET /groups → 200 and every item is exactly { id, name, description, createdAt } — no memberCount, also for a group with members', async () => {
    // Act
    const response = await send('GET', '/groups');

    // Assert — anahtar kümesi ayrıca: `toEqual` değeri `undefined` olan fazladan anahtarı yakalamaz
    const { items } = response.json<PageBody>();
    expect({
      status: response.statusCode,
      keys: items.map(sortedKeys),
      items,
    }).toEqual({
      status: 200,
      keys: [SUMMARY_KEYS, SUMMARY_KEYS],
      items: [
        { id: ops, name: 'ops', description: null, createdAt },
        { id: qa, name: 'QA', description: 'quality', createdAt },
      ],
    });
  });

  it('GET /groups/:id → 200 GroupDto whose memberCount equals the real member count of that group', async () => {
    // Act
    const response = await send('GET', `/groups/${qa}`);

    // Assert
    const body = response.json<Record<string, unknown>>();
    expect({ status: response.statusCode, keys: sortedKeys(body), body }).toEqual({
      status: 200,
      keys: DETAIL_KEYS,
      body: {
        id: qa,
        name: 'QA',
        description: 'quality',
        memberCount: realMemberCount(f, qa),
        createdAt,
      },
    });
    expect(body['memberCount']).toBe(3);
  });

  it('POST /groups → 201 GroupDto with memberCount 0', async () => {
    // Act
    const response = await send('POST', '/groups', { name: 'Platform', description: 'core' });

    // Assert
    const body = response.json<Record<string, unknown>>();
    expect({ status: response.statusCode, keys: sortedKeys(body), body }).toEqual({
      status: 201,
      keys: DETAIL_KEYS,
      body: {
        id: expect.stringMatching(UUID_V7_RE),
        name: 'Platform',
        description: 'core',
        memberCount: 0,
        createdAt,
      },
    });
  });

  it('PATCH /groups/:id (rename) → 200 GroupDto carrying the real memberCount', async () => {
    // Act
    const response = await send('PATCH', `/groups/${qa}`, { name: 'QA Team' });

    // Assert
    const body = response.json<Record<string, unknown>>();
    expect({ status: response.statusCode, keys: sortedKeys(body), body }).toEqual({
      status: 200,
      keys: DETAIL_KEYS,
      body: {
        id: qa,
        name: 'QA Team',
        description: 'quality',
        memberCount: 3,
        createdAt,
      },
    });
  });
});
