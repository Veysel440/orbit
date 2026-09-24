import { ValidationError, uuidv7, type CursorErrorCode } from '@orbit/core';
import type { MembershipStatus, Page, UserKind } from '@orbit/contracts';
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';

import type { CommandCtx } from '../../src/application/context.js';
import type { IdentityRepository } from '../../src/application/ports.js';
import { LIST_SORTS, type ListSort } from '../../src/testing/index.js';
import { createTestCursorCodec } from '../../src/testing/index.js';
import { createWorld, type World } from './helpers.js';

/**
 * ADR-0007 "Doğrulama — Sayfalama (unit, in-memory repo, fast-check)": rastgele kayıt kümesi, sayfalar
 * arasında rastgele ekleme/silme → sayfaların birleşiminde çift yok, koşu boyunca var olan her kayıt tam
 * bir kez, sayfalama sonlanır; `lower(name)` tie-break; cursor kapsamı (tenant/liste/imza) → 422;
 * `listGroupMembers` N+1 yok (repo çağrı sayacı); `nextCursor` opak ve son satırın anahtarını taşır.
 * Gerçek Postgres tarafı `test/integration/pagination.test.ts` (#14–#17) — burada tekrar edilmez.
 */

const CURSOR_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;
const codec = createTestCursorCodec();

type ListName = keyof typeof LIST_SORTS;
const LIST_NAMES = Object.keys(LIST_SORTS) as ListName[];

/** PG `(a, b) > (x, y)` satır karşılaştırmasının oracle'ı (kod birimi sırası; in-memory fake ile aynı sözleşme). */
function compareTuples(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

// ---------- store yardımcıları (id dışarıdan: fast-check üretir, uuidv7() zaman sıralı olduğu için cursor'dan ÖNCE düşen ekleme üretemez) ----------

function putMember(
  world: World,
  input: { id: string; kind?: UserKind; status?: MembershipStatus; name?: string },
): void {
  const now = world.clock.now();
  const kind = input.kind ?? 'user';
  const status = input.status ?? 'active';
  world.store.users.set(input.id, {
    id: input.id,
    kind,
    email: kind === 'service' ? null : `${input.id}@acme.test`,
    name: input.name ?? `u-${input.id.slice(0, 8)}`,
    avatarUrl: null,
    locale: null,
    timezone: null,
    createdAt: now,
    updatedAt: now,
  });
  world.store.members.set(`${world.tenantId}:${input.id}`, {
    tenantId: world.tenantId,
    userId: input.id,
    status,
    isTenantAdmin: false,
    invitedBy: null,
    invitedAt: now,
    joinedAt: status === 'active' ? now : null,
    suspendedAt: status === 'suspended' ? now : null,
    createdAt: now,
    updatedAt: now,
  });
}

/** `groups.insert`'in büyük/küçük harf duyarsız tekillik denetimini atlar: aynı `lower(name)` farklı id (tie-break). */
function putGroup(world: World, input: { id: string; name: string }): void {
  const now = world.clock.now();
  world.store.groups.set(input.id, {
    id: input.id,
    tenantId: world.tenantId,
    name: input.name,
    description: null,
    createdAt: now,
    updatedAt: now,
  });
}

function putGroupMember(world: World, groupId: string, userId: string): void {
  world.store.groupMembers.set(`${world.tenantId}:${groupId}:${userId}`, {
    tenantId: world.tenantId,
    groupId,
    userId,
  });
}

// ---------- referans model ----------

/**
 * Keyset sayfalamada her kaydın kaderi belirlidir:
 *  - baştan var olup silinmeyen → tam 1 kez
 *  - cursor'dan SONRA eklenen (anahtar > son görülen anahtar) ve silinmeyen → tam 1 kez
 *  - cursor'dan ÖNCE eklenen → hiç (sonraki sayfalar yalnızca ileri okur)
 *  - okunmadan silinen → hiç; okunduktan sonra silinen → 1 kez (zaten görüldü)
 *  - süzgece takılan (ör. `kind`) → hiç
 * Böylece "çift yok / kayıp yok" iddiası her senaryoda kesin bir kümeye indirgenir.
 */
class KeysetOracle {
  readonly alive = new Set<string>();
  readonly keys = new Map<string, readonly string[]>();
  readonly mustAppear = new Set<string>();
  readonly mustNotAppear = new Set<string>();
  lastKey: readonly string[] | undefined;

  /** `false`: id daha önce kullanıldı (fast-check küçültmesi kopya üretebilir) → çağıran ekleme yapmaz. */
  add(id: string, key: readonly string[], eligible = true): boolean {
    if (this.keys.has(id)) return false;
    this.keys.set(id, key);
    this.alive.add(id);
    const afterCursor = this.lastKey === undefined || compareTuples(key, this.lastKey) > 0;
    if (eligible && afterCursor) this.mustAppear.add(id);
    else this.mustNotAppear.add(id);
    return true;
  }

  /** Canlı kayıtlardan (sıralı) `pick`'inciyi siler; silinen id'yi döner. */
  del(pick: number): string | undefined {
    if (this.alive.size === 0) return undefined;
    const ids = [...this.alive].sort();
    const id = ids[pick % ids.length]!;
    this.alive.delete(id);
    const alreadyFetched =
      this.lastKey !== undefined && compareTuples(this.keys.get(id)!, this.lastKey) <= 0;
    if (!alreadyFetched) {
      this.mustAppear.delete(id);
      this.mustNotAppear.add(id);
    }
    return id;
  }
}

interface Walk<T> {
  limit: number;
  sort: ListSort;
  fetch(cursor: string | undefined): Promise<Page<T>>;
  idOf(item: T): string;
  /** Sayfalar arasında (bir sonraki sayfadan önce) çalışır; `pageIndex` 1-tabanlı okunmuş sayfa sayısı. */
  between(pageIndex: number): void;
}

/** Sayfaları sonuna kadar okur; her sayfada sayfa-yerel invariant'ları denetler, model cursor'ını ilerletir. */
async function walkChecked<T>(
  world: World,
  oracle: KeysetOracle,
  walk: Walk<T>,
): Promise<{ seen: string[]; pages: number }> {
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const page = await walk.fetch(cursor);
    pages += 1;
    if (page.items.length > walk.limit) {
      throw new Error(`page ${pages}: ${page.items.length} items > limit ${walk.limit}`);
    }
    for (const item of page.items) {
      const id = walk.idOf(item);
      const key = oracle.keys.get(id);
      if (key === undefined) throw new Error(`page ${pages}: unknown record ${id}`);
      if (!oracle.alive.has(id)) throw new Error(`page ${pages}: deleted record ${id} returned`);
      if (oracle.lastKey !== undefined && compareTuples(key, oracle.lastKey) <= 0) {
        throw new Error(`page ${pages}: order violated at ${id} (${key.join('|')})`);
      }
      oracle.lastKey = key;
      seen.push(id);
    }
    if (page.nextCursor === null) return { seen, pages };
    if (page.items.length !== walk.limit) {
      throw new Error(
        `page ${pages}: has nextCursor but ${page.items.length} !== limit ${walk.limit}`,
      );
    }
    if (!CURSOR_RE.test(page.nextCursor)) throw new Error(`page ${pages}: cursor not opaque`);
    const decoded = codec.decode(page.nextCursor, { tenantId: world.tenantId, sort: walk.sort });
    if (!decoded.ok || compareTuples(decoded.value.key, oracle.lastKey!) !== 0) {
      throw new Error(`page ${pages}: nextCursor does not encode the last row key`);
    }
    if (pages > 5000) throw new Error('pagination did not terminate');
    cursor = page.nextCursor;
    walk.between(pages);
  }
}

function assertOracle(
  oracle: KeysetOracle,
  result: { seen: string[]; pages: number },
  limit: number,
): void {
  const seenSet = new Set(result.seen);
  expect(seenSet.size).toBe(result.seen.length); // çift yok
  expect(seenSet).toEqual(oracle.mustAppear); // olması gereken her kayıt tam 1 kez, başka hiçbir şey yok
  expect(result.pages).toBeLessThanOrEqual(Math.floor(oracle.keys.size / limit) + 1); // sonlanır
}

// ---------- arbitraries ----------

const idArb = fc.uuid({ version: 7 });
/**
 * 1..200 tamamı geçerli; küçük sayfalar (1..8) ağırlıklı ki 20–150 kayıt çok sayfaya bölünsün ve sayfalar
 * arası ekleme/silme adımları gerçekten çalışsın (tek sayfada mutasyon adımı hiç tetiklenmez).
 */
const limitArb = fc.oneof(
  { arbitrary: fc.integer({ min: 1, max: 8 }), weight: 3 },
  { arbitrary: fc.integer({ min: 1, max: 200 }), weight: 1 },
);
const pickArb = fc.nat({ max: 9_999 });
const kindArb: fc.Arbitrary<UserKind> = fc.constantFrom('user', 'service');
/** Küçük alfabe + kısa ad: aynı `lower(name)` farklı id çakışmaları sık (tie-break). */
const groupNameArb = fc.string({
  unit: fc.constantFrom('a', 'A', 'b', 'B', 'q', 'Q', 'ü', 'Ü', '7', '-'),
  minLength: 1,
  maxLength: 3,
});

type MemberStep = { op: 'add'; id: string; kind: UserKind } | { op: 'del'; pick: number };
const memberStepArb: fc.Arbitrary<MemberStep> = fc.oneof(
  fc.record({ op: fc.constant('add' as const), id: idArb, kind: kindArb }),
  fc.record({ op: fc.constant('del' as const), pick: pickArb }),
);
const membersScenarioArb = fc.record({
  initial: fc.uniqueArray(fc.record({ id: idArb, kind: kindArb }), {
    selector: (r) => r.id,
    minLength: 20,
    maxLength: 150,
  }),
  limit: limitArb,
  steps: fc.array(memberStepArb, { maxLength: 40 }),
});

type GroupStep = { op: 'add'; id: string; name: string } | { op: 'del'; pick: number };
const groupStepArb: fc.Arbitrary<GroupStep> = fc.oneof(
  fc.record({ op: fc.constant('add' as const), id: idArb, name: groupNameArb }),
  fc.record({ op: fc.constant('del' as const), pick: pickArb }),
);
const groupsScenarioArb = fc.record({
  initial: fc.uniqueArray(fc.record({ id: idArb, name: groupNameArb }), {
    selector: (r) => r.id,
    minLength: 20,
    maxLength: 150,
  }),
  limit: limitArb,
  steps: fc.array(groupStepArb, { maxLength: 40 }),
});

const PROPERTY_RUNS = 100;

function withCursor(limit: number, cursor: string | undefined): { limit: number; cursor?: string } {
  return cursor === undefined ? { limit } : { limit, cursor };
}

describe('keyset pagination — property: random add/delete between pages (in-memory repo)', () => {
  it('members.list: no duplicates, every record alive throughout exactly once, terminates', async () => {
    await fc.assert(
      fc.asyncProperty(membersScenarioArb, async ({ initial, limit, steps }) => {
        // Arrange
        const world = createWorld();
        const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
        const oracle = new KeysetOracle();
        oracle.add(admin, [admin]);
        for (const r of initial) {
          if (oracle.add(r.id, [r.id])) putMember(world, { id: r.id, kind: r.kind });
        }
        const ctx = world.ctxFor(admin);
        // Act
        const result = await walkChecked(world, oracle, {
          limit,
          sort: LIST_SORTS.members.sort,
          fetch: (cursor) => world.identity.members.list(ctx, withCursor(limit, cursor)),
          idOf: (m) => m.user.id,
          between: (page) => {
            const step = steps[page - 1];
            if (!step) return;
            if (step.op === 'add') {
              if (oracle.add(step.id, [step.id]))
                putMember(world, { id: step.id, kind: step.kind });
            } else {
              const id = oracle.del(step.pick);
              if (id !== undefined) world.store.members.delete(`${world.tenantId}:${id}`);
            }
          },
        });
        // Assert
        assertOracle(oracle, result, limit);
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  it('groups.list: ordered by (lower(name), id) with id tie-break; no duplicates; survivors exactly once', async () => {
    await fc.assert(
      fc.asyncProperty(groupsScenarioArb, async ({ initial, limit, steps }) => {
        // Arrange
        const world = createWorld();
        const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
        const oracle = new KeysetOracle();
        for (const r of initial) {
          if (oracle.add(r.id, [r.name.toLowerCase(), r.id])) putGroup(world, r);
        }
        const ctx = world.ctxFor(admin);
        // Act
        const result = await walkChecked(world, oracle, {
          limit,
          sort: LIST_SORTS.groups.sort,
          fetch: (cursor) => world.identity.groups.list(ctx, withCursor(limit, cursor)),
          idOf: (g) => g.id,
          between: (page) => {
            const step = steps[page - 1];
            if (!step) return;
            if (step.op === 'add') {
              if (oracle.add(step.id, [step.name.toLowerCase(), step.id])) putGroup(world, step);
            } else {
              const id = oracle.del(step.pick);
              if (id !== undefined) world.store.groups.delete(id);
            }
          },
        });
        // Assert
        assertOracle(oracle, result, limit);
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  it('groups.listMembers: membership add/remove between pages → no duplicates, survivors exactly once, non-members never', async () => {
    await fc.assert(
      fc.asyncProperty(membersScenarioArb, async ({ initial, limit, steps }) => {
        // Arrange
        const world = createWorld();
        const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
        const groupId = uuidv7();
        putGroup(world, { id: groupId, name: 'paged' });
        const oracle = new KeysetOracle();
        oracle.add(admin, [admin], false); // tenant üyesi ama grupta değil → asla gelmez
        for (const r of initial) {
          if (oracle.add(r.id, [r.id])) {
            putMember(world, { id: r.id, kind: r.kind });
            putGroupMember(world, groupId, r.id);
          }
        }
        const ctx = world.ctxFor(admin);
        // Act
        const result = await walkChecked(world, oracle, {
          limit,
          sort: LIST_SORTS.groupMembers.sort,
          fetch: (cursor) =>
            world.identity.groups.listMembers(ctx, groupId, withCursor(limit, cursor)),
          idOf: (m) => m.user.id,
          between: (page) => {
            const step = steps[page - 1];
            if (!step) return;
            if (step.op === 'add') {
              if (oracle.add(step.id, [step.id])) {
                putMember(world, { id: step.id, kind: step.kind });
                putGroupMember(world, groupId, step.id);
              }
            } else {
              const id = oracle.del(step.pick);
              if (id !== undefined)
                world.store.groupMembers.delete(`${world.tenantId}:${groupId}:${id}`);
            }
          },
        });
        // Assert
        assertOracle(oracle, result, limit);
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  it('serviceAccounts.list: kind filter — humans never appear, service accounts alive throughout exactly once', async () => {
    await fc.assert(
      fc.asyncProperty(membersScenarioArb, async ({ initial, limit, steps }) => {
        // Arrange
        const world = createWorld();
        const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
        const oracle = new KeysetOracle();
        oracle.add(admin, [admin], false);
        for (const r of initial) {
          if (oracle.add(r.id, [r.id], r.kind === 'service'))
            putMember(world, { id: r.id, kind: r.kind });
        }
        const ctx = world.ctxFor(admin);
        // Act
        const result = await walkChecked(world, oracle, {
          limit,
          sort: LIST_SORTS.serviceAccounts.sort,
          fetch: (cursor) => world.identity.serviceAccounts.list(ctx, withCursor(limit, cursor)),
          idOf: (m) => m.user.id,
          between: (page) => {
            const step = steps[page - 1];
            if (!step) return;
            if (step.op === 'add') {
              if (oracle.add(step.id, [step.id], step.kind === 'service')) {
                putMember(world, { id: step.id, kind: step.kind });
              }
            } else {
              const id = oracle.del(step.pick);
              if (id !== undefined) world.store.members.delete(`${world.tenantId}:${id}`);
            }
          },
        });
        // Assert
        assertOracle(oracle, result, limit);
        expect(result.seen.every((id) => world.store.users.get(id)?.kind === 'service')).toBe(true);
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });
});

describe('keyset pagination — deterministic edges', () => {
  it('groups.list: identical lower(name) across three groups is ordered by id (tie-break), each exactly once across pages of 1', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
    const ids = [
      '0192b2f0-0000-7000-8000-00000000000c',
      '0192b2f0-0000-7000-8000-00000000000a',
      '0192b2f0-0000-7000-8000-00000000000b',
    ];
    putGroup(world, { id: ids[0]!, name: 'QA' });
    putGroup(world, { id: ids[1]!, name: 'qa' });
    putGroup(world, { id: ids[2]!, name: 'Qa' });
    putGroup(world, { id: '0192b2f0-0000-7000-8000-000000000001', name: 'Alpha' }); // lower('alpha') < 'qa' → id büyük olsa da önce
    const ctx = world.ctxFor(admin);
    // Act
    const walked: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await world.identity.groups.list(ctx, withCursor(1, cursor));
      walked.push(...page.items.map((g) => g.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    // Assert
    expect(walked).toEqual(['0192b2f0-0000-7000-8000-000000000001', ids[1], ids[2], ids[0]]);
  });

  it('members.list: status filter combined with cursor returns only that status, each exactly once', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
    const invited = [
      world.addUser({ status: 'invited' }),
      world.addUser({ status: 'active' }),
      world.addUser({ status: 'invited' }),
      world.addUser({ status: 'suspended' }),
      world.addUser({ status: 'invited' }),
    ].filter((id) => world.store.members.get(`${world.tenantId}:${id}`)?.status === 'invited');
    const ctx = world.ctxFor(admin);
    // Act
    const first = await world.identity.members.list(ctx, { status: 'invited', limit: 2 });
    const second = await world.identity.members.list(ctx, {
      status: 'invited',
      limit: 2,
      cursor: first.nextCursor!,
    });
    // Assert
    expect(first.items.map((m) => m.status)).toEqual(['invited', 'invited']);
    expect(second.nextCursor).toBeNull();
    expect([...first.items, ...second.items].map((m) => m.user.id)).toEqual([...invited].sort());
  });

  it('members.list: empty q (after trim) is no filter; non-empty q narrows by name/email', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
    const zeta = world.addUser({ email: 'zeta@acme.test', name: 'Zeta Zed' });
    world.addUser({ email: 'omega@acme.test', name: 'Omega' });
    const ctx = world.ctxFor(admin);
    // Act
    const unfiltered = await world.identity.members.list(ctx, { q: '   ' });
    const narrowed = await world.identity.members.list(ctx, { q: 'ZETA' });
    // Assert
    expect(unfiltered.items).toHaveLength(3);
    expect(narrowed.items.map((m) => m.user.id)).toEqual([zeta]);
  });

  it('members.list: q searches e-mail only for actors who can see it (no search oracle for hidden e-mails)', async () => {
    // Arrange — security-auditor A7 MEDIUM: admin olmayan üye `q` ile gizli e-postayı parça parça kuramaz
    const world = createWorld();
    const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
    const bob = world.addUser({ email: 'bob@acme.test', name: 'Bob' });
    const zeta = world.addUser({ email: 'zeta.secret@acme.test', name: 'Zed' });
    const tokenAdmin = world.ctxFor(admin, {
      actor: { userId: admin, kind: 'api_token', tokenScopes: ['read'] },
    });
    // Act
    const asAdmin = await world.identity.members.list(world.ctxFor(admin), { q: 'zeta.secret' });
    const asBob = await world.identity.members.list(world.ctxFor(bob), { q: 'zeta.secret' });
    const asReadToken = await world.identity.members.list(tokenAdmin, { q: 'zeta.secret' });
    const byNameAsBob = await world.identity.members.list(world.ctxFor(bob), { q: 'zed' });
    // Assert
    expect(asAdmin.items.map((m) => m.user.id)).toEqual([zeta]);
    expect(asBob.items).toEqual([]);
    expect(asReadToken.items).toEqual([]);
    expect(byNameAsBob.items.map((m) => m.user.id)).toEqual([zeta]);
    expect(byNameAsBob.items[0]?.user).not.toHaveProperty('email');
    // resolveUsers (M4 çözümü) aynı kuralı izler
    expect(await world.identity.users.resolve(world.ctxFor(bob), 'zeta.secret')).toEqual([]);
    expect(
      (await world.identity.users.resolve(world.ctxFor(admin), 'zeta.secret')).map((u) => u.id),
    ).toEqual([zeta]);
  });

  it('members.list: signed cursor whose key part is not a uuid → 422 MALFORMED (never reaches the repository)', async () => {
    // Arrange — security-auditor A7 LOW: sunucu tarafı anahtar kayması 500 yerine 422
    const world = createWorld();
    const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
    const cursor = codec.encode({
      tenantId: world.tenantId,
      sort: LIST_SORTS.members.sort,
      key: ['not-a-uuid'],
    });
    // Act / Assert
    await expect(
      world.identity.members.list(world.ctxFor(admin), { cursor }),
    ).rejects.toMatchObject({
      code: 'VALIDATION',
      details: { reason: 'CURSOR_INVALID', code: 'MALFORMED' },
    });
  });

  it('members.list: default limit is 50 (51 members → 50 items + nextCursor)', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
    for (let i = 0; i < 50; i += 1) world.addUser({});
    // Act
    const page = await world.identity.members.list(world.ctxFor(admin), {});
    // Assert
    expect(page.items).toHaveLength(50);
    expect(page.nextCursor).toMatch(CURSOR_RE);
  });

  it('members.list: limit 200 is the accepted maximum (201 members → 200 + 1)', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
    for (let i = 0; i < 200; i += 1) world.addUser({});
    const ctx = world.ctxFor(admin);
    // Act
    const first = await world.identity.members.list(ctx, { limit: 200 });
    const rest = await world.identity.members.list(ctx, { limit: 200, cursor: first.nextCursor! });
    // Assert
    expect(first.items).toHaveLength(200);
    expect(rest.items).toHaveLength(1);
    expect(rest.nextCursor).toBeNull();
  });

  // yanlış tip (`limit=abc`) HTTP katmanında: apps/api pagination-http.test.ts (application imzası `number`)
  it.each<[number]>([[0], [201], [-1], [1.5]])(
    'members.list: limit %s → 422 VALIDATION with issue at `limit`',
    async (limit) => {
      // Arrange
      const world = createWorld();
      const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
      // Act
      const error = await world.identity.members.list(world.ctxFor(admin), { limit }).then(
        () => undefined,
        (e: unknown) => e,
      );
      // Assert
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).httpStatus).toBe(422);
      expect((error as ValidationError).issues.map((i) => i.path)).toEqual(['limit']);
    },
  );

  it('groups.listMembers: unknown group → NOT_FOUND', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
    // Act / Assert
    await expect(
      world.identity.groups.listMembers(world.ctxFor(admin), uuidv7(), {}),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', httpStatus: 404 });
  });

  it('groups.listMembers: invalid cursor is rejected (422) before the group lookup — existence is not leaked', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
    // Act
    const error = await world.identity.groups
      .listMembers(world.ctxFor(admin), uuidv7(), { cursor: 'not-a-cursor' })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    // Assert
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).details).toMatchObject({
      reason: 'CURSOR_INVALID',
      code: 'MALFORMED',
    });
  });

  it('groups.listMembers: emails only for tenant admins', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
    const bob = world.addUser({ email: 'bob@acme.test' });
    const groupId = uuidv7();
    putGroup(world, { id: groupId, name: 'qa' });
    putGroupMember(world, groupId, bob);
    // Act
    const asAdmin = await world.identity.groups.listMembers(world.ctxFor(admin), groupId, {});
    const asBob = await world.identity.groups.listMembers(world.ctxFor(bob), groupId, {});
    // Assert
    expect(asAdmin.items[0]?.user.email).toBe('bob@acme.test');
    expect(asBob.items[0]?.user).not.toHaveProperty('email');
  });

  it('serviceAccounts.list: non-admin member → FORBIDDEN TENANT_ADMIN_REQUIRED', async () => {
    // Arrange
    const world = createWorld();
    const bob = world.addUser({ email: 'bob@acme.test' });
    // Act / Assert
    await expect(world.identity.serviceAccounts.list(world.ctxFor(bob), {})).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'TENANT_ADMIN_REQUIRED' },
    });
  });
});

// ---------- cursor kapsamı ----------

async function expectCursorInvalid(run: Promise<unknown>, code: CursorErrorCode): Promise<void> {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ValidationError);
  const failure = error as ValidationError;
  expect(failure.code).toBe('VALIDATION');
  expect(failure.httpStatus).toBe(422);
  expect(failure.details).toEqual({
    reason: 'CURSOR_INVALID',
    code,
    issues: [{ path: 'cursor', message: expect.any(String), code }],
  });
}

type ListQuery = { limit?: number; cursor?: string };
type ListFn = (ctx: CommandCtx, query: ListQuery) => Promise<Page<unknown>>;

function listOf(world: World, name: ListName, groupId: string): ListFn {
  switch (name) {
    case 'members':
      return (ctx, query) => world.identity.members.list(ctx, query);
    case 'groups':
      return (ctx, query) => world.identity.groups.list(ctx, query);
    case 'groupMembers':
      return (ctx, query) => world.identity.groups.listMembers(ctx, groupId, query);
    case 'serviceAccounts':
      return (ctx, query) => world.identity.serviceAccounts.list(ctx, query);
  }
}

describe('cursor scope — 422 VALIDATION / CURSOR_INVALID (tenant, list, signature, shape)', () => {
  let world: World;
  let admin: string;
  let groupId: string;
  /** Her listenin kendi ürettiği gerçek cursor'ı (limit 1, ≥ 2 kayıt). */
  const genuine = new Map<ListName, string>();

  beforeAll(async () => {
    world = createWorld();
    admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
    const bob = world.addUser({ email: 'bob@acme.test' });
    world.addUser({ kind: 'service', name: 'bot-1' });
    world.addUser({ kind: 'service', name: 'bot-2' });
    groupId = uuidv7();
    putGroup(world, { id: groupId, name: 'qa' });
    putGroup(world, { id: uuidv7(), name: 'ops' });
    putGroupMember(world, groupId, admin);
    putGroupMember(world, groupId, bob);
    for (const name of LIST_NAMES) {
      const page = await listOf(world, name, groupId)(world.ctxFor(admin), { limit: 1 });
      if (page.nextCursor === null) throw new Error(`${name}: seed must yield a cursor`);
      genuine.set(name, page.nextCursor);
    }
  });

  it.each(LIST_NAMES)('%s accepts its own cursor', async (name) => {
    // Act
    const page = await listOf(
      world,
      name,
      groupId,
    )(world.ctxFor(admin), {
      limit: 1,
      cursor: genuine.get(name)!,
    });
    // Assert
    expect(page.items).toHaveLength(1);
  });

  it.each(
    LIST_NAMES.flatMap((target) =>
      LIST_NAMES.filter((source) => source !== target).map((source) => [source, target] as const),
    ),
  )(
    '%s cursor used on %s → SORT_MISMATCH (even where both order by user_id)',
    async (source, target) => {
      await expectCursorInvalid(
        listOf(
          world,
          target,
          groupId,
        )(world.ctxFor(admin), { limit: 1, cursor: genuine.get(source)! }),
        'SORT_MISMATCH',
      );
    },
  );

  it("another tenant's genuine members cursor (same codec key) → TENANT_MISMATCH", async () => {
    // Arrange
    const other = createWorld();
    const otherAdmin = other.addUser({ email: 'admin@globex.test', isTenantAdmin: true });
    other.addUser({ email: 'x@globex.test' });
    const foreign = await other.identity.members.list(other.ctxFor(otherAdmin), { limit: 1 });
    expect(foreign.nextCursor).toMatch(CURSOR_RE);
    // Act / Assert
    await expectCursorInvalid(
      world.identity.members.list(world.ctxFor(admin), { cursor: foreign.nextCursor! }),
      'TENANT_MISMATCH',
    );
  });

  it.each(LIST_NAMES)(
    '%s: forged cursor for a random tenant id → TENANT_MISMATCH',
    async (name) => {
      // Arrange
      const forged = codec.encode({
        tenantId: uuidv7(),
        sort: LIST_SORTS[name].sort,
        key: name === 'groups' ? ['qa', uuidv7()] : [uuidv7()],
      });
      // Act / Assert
      await expectCursorInvalid(
        listOf(world, name, groupId)(world.ctxFor(admin), { cursor: forged }),
        'TENANT_MISMATCH',
      );
    },
  );

  it('tampered signature (last character flipped) → BAD_SIGNATURE', async () => {
    // Arrange
    const cursor = genuine.get('members')!;
    const tampered = `${cursor.slice(0, -1)}${cursor.endsWith('A') ? 'B' : 'A'}`;
    // Act / Assert
    await expectCursorInvalid(
      world.identity.members.list(world.ctxFor(admin), { cursor: tampered }),
      'BAD_SIGNATURE',
    );
  });

  it.each<[string, string]>([
    ['legacy raw uuid (M7-P2 cursor)', uuidv7()],
    ['empty string', ''],
    ['no dot', 'abcdef'],
    ['non-base64url characters', 'ab+c.d=ef'],
  ])('%s → MALFORMED', async (_label, cursor) => {
    await expectCursorInvalid(
      world.identity.members.list(world.ctxFor(admin), { cursor }),
      'MALFORMED',
    );
  });

  it('server-side arity drift: signed groups cursor with 1 key part → MALFORMED; members cursor with 2 parts → MALFORMED', async () => {
    // Arrange
    const oneKeyGroups = codec.encode({
      tenantId: world.tenantId,
      sort: LIST_SORTS.groups.sort,
      key: [uuidv7()],
    });
    const twoKeyMembers = codec.encode({
      tenantId: world.tenantId,
      sort: LIST_SORTS.members.sort,
      key: ['x', uuidv7()],
    });
    // Act / Assert
    await expectCursorInvalid(
      world.identity.groups.list(world.ctxFor(admin), { cursor: oneKeyGroups }),
      'MALFORMED',
    );
    await expectCursorInvalid(
      world.identity.members.list(world.ctxFor(admin), { cursor: twoKeyMembers }),
      'MALFORMED',
    );
  });
});

// ---------- N+1 ----------

interface CountedRepo {
  repo: IdentityRepository;
  calls(): Record<string, number>;
  /** Çağrı argümanları (`tx` hariç). */
  argsOf(method: string): unknown[][];
}

function countRepoCalls(repo: IdentityRepository): CountedRepo {
  const counts = new Map<string, number>();
  const args = new Map<string, unknown[][]>();
  const wrap = <T extends object>(ns: string, target: T): T =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value: unknown = Reflect.get(obj, prop, receiver);
        if (typeof value !== 'function') return value;
        const name = `${ns}.${String(prop)}`;
        return (...callArgs: unknown[]) => {
          counts.set(name, (counts.get(name) ?? 0) + 1);
          args.set(name, [...(args.get(name) ?? []), callArgs.slice(1)]);
          return Reflect.apply(value as (...a: unknown[]) => unknown, obj, callArgs);
        };
      },
    });
  return {
    repo: {
      tenants: wrap('tenants', repo.tenants),
      users: wrap('users', repo.users),
      members: wrap('members', repo.members),
      groups: wrap('groups', repo.groups),
      sessions: wrap('sessions', repo.sessions),
      apiTokens: wrap('apiTokens', repo.apiTokens),
    },
    calls: () => Object.fromEntries(counts),
    argsOf: (method) => args.get(method) ?? [],
  };
}

describe('groups.listMembers — no N+1 (repo call counter)', () => {
  it('one findById + one listMembers per page with limit + 1; members.find and groups.memberIds are never called', async () => {
    // Arrange — sayaç kurulumda sarılır; tohumlama store'a doğrudan yazar → sayaç yalnızca use-case çağrılarını görür
    const counters: CountedRepo[] = [];
    const world = createWorld({
      wrapRepo: (repo) => {
        const counter = countRepoCalls(repo);
        counters.push(counter);
        return counter.repo;
      },
    });
    const [counted] = counters;
    if (counted === undefined) throw new Error('wrapRepo was not applied');
    const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
    const groupId = uuidv7();
    putGroup(world, { id: groupId, name: 'qa' });
    const ids = Array.from({ length: 25 }, () => world.addUser({})).sort();
    for (const id of ids) putGroupMember(world, groupId, id);
    const ctx = world.ctxFor(admin);
    // Act
    const first = await world.identity.groups.listMembers(ctx, groupId, { limit: 10 });
    const second = await world.identity.groups.listMembers(ctx, groupId, {
      limit: 10,
      cursor: first.nextCursor!,
    });
    // Assert
    expect(first.items.map((m) => m.user.id)).toEqual(ids.slice(0, 10));
    expect(second.items.map((m) => m.user.id)).toEqual(ids.slice(10, 20));
    expect(counted.calls()).toEqual({ 'groups.findById': 2, 'groups.listMembers': 2 });
    expect(counted.argsOf('groups.listMembers')).toEqual([
      [groupId, { limit: 11 }],
      [groupId, { afterUserId: ids[9], limit: 11 }],
    ]);
  });
});

// ---------- opak cursor ----------

describe('nextCursor is opaque and encodes the last row key; DTOs do not leak nameKey', () => {
  it.each<[Exclude<ListName, 'groups'>]>([['members'], ['groupMembers'], ['serviceAccounts']])(
    '%s: nextCursor matches <b64url>.<43-char signature> and decodes to [lastItem.user.id]',
    async (name) => {
      // Arrange
      const world = createWorld();
      const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
      const groupId = uuidv7();
      putGroup(world, { id: groupId, name: 'qa' });
      const kind: UserKind = name === 'serviceAccounts' ? 'service' : 'user';
      const ids = Array.from({ length: 3 }, () => world.addUser({ kind })).sort();
      for (const id of ids) putGroupMember(world, groupId, id);
      // Act
      const page = (await listOf(world, name, groupId)(world.ctxFor(admin), { limit: 2 })) as Page<{
        user: { id: string };
      }>;
      // Assert
      expect(page.items.map((m) => m.user.id)).toEqual(
        name === 'members' ? [admin, ids[0]].sort() : ids.slice(0, 2),
      );
      expect(page.nextCursor).toMatch(CURSOR_RE);
      expect(
        codec.decode(page.nextCursor!, {
          tenantId: world.tenantId,
          sort: LIST_SORTS[name].sort,
          parts: 1,
        }),
      ).toEqual({ ok: true, value: { key: [page.items[1]!.user.id] } });
    },
  );

  it('groups: nextCursor decodes to [lower(name), id] of the last item; GroupDto has exactly the contract fields', async () => {
    // Arrange
    const world = createWorld();
    const admin = world.addUser({ email: 'admin@acme.test', isTenantAdmin: true });
    const beta = uuidv7();
    putGroup(world, { id: uuidv7(), name: 'Gamma' });
    putGroup(world, { id: beta, name: 'BETA' });
    putGroup(world, { id: uuidv7(), name: 'alpha' });
    // Act
    const page = await world.identity.groups.list(world.ctxFor(admin), { limit: 2 });
    // Assert
    expect(page.items.map((g) => g.name)).toEqual(['alpha', 'BETA']);
    expect(page.nextCursor).toMatch(CURSOR_RE);
    expect(
      codec.decode(page.nextCursor!, {
        tenantId: world.tenantId,
        sort: LIST_SORTS.groups.sort,
        parts: 2,
      }),
    ).toEqual({ ok: true, value: { key: ['beta', beta] } });
    expect(Object.keys(page.items[1]!).sort()).toEqual([
      'createdAt',
      'description',
      'id',
      'memberCount',
      'name',
    ]);
    expect(JSON.stringify(page)).not.toContain('nameKey');
  });
});
