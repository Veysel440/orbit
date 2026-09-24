import { performance } from 'node:perf_hooks';

import { uuidv7 } from '@orbit/core';
import type { Page } from '@orbit/contracts';
import { drizzleTx, schema } from '@orbit/db';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { commandCtx, type CommandCtx } from '../../src/index.js';
import { LIST_SORTS, createTestCursorCodec } from '../../src/testing/index.js';
import { createHarness, type Harness } from './harness.js';

/**
 * ADR-0007 "Doğrulama — Integration": gerçek Postgres'te keyset sayfalama. Sayfaların birleşimi tam olarak
 * `ORDER BY <sortCol>, id` listesine eşit olmalı (çift yok, kayıp yok); cursor opak ve tenant/listeye bağlı.
 */
const CURSOR_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;

interface SeededTenant {
  tenantId: string;
  adminUserId: string;
  slug: string;
}

/** Deterministik karışık büyük/küçük harf (seed'li LCG) — `ORDER BY name` ile `lower(name)` farklı sıralar. */
function mixCase(text: string, seed: number): string {
  let state = seed;
  return [...text]
    .map((ch) => {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      return state % 2 === 0 ? ch.toUpperCase() : ch.toLowerCase();
    })
    .join('');
}

async function collectPages<T>(
  fetchPage: (cursor?: string) => Promise<Page<T>>,
): Promise<{ items: T[]; pages: number; cursors: string[] }> {
  const items: T[] = [];
  const cursors: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const page = await fetchPage(cursor);
    pages += 1;
    items.push(...page.items);
    if (page.nextCursor === null) return { items, pages, cursors };
    expect(page.nextCursor).toMatch(CURSOR_RE);
    cursors.push(page.nextCursor);
    cursor = page.nextCursor;
    if (pages > 10_000) throw new Error('pagination did not terminate');
  }
}

describe('identity — keyset pagination (real Postgres, ADR-0007)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(() => h.close());

  const ctxFor = (t: SeededTenant, userId = t.adminUserId, isTenantAdmin = true) => ({
    tenantId: t.tenantId,
    tenantSlug: t.slug,
    requestId: uuidv7(),
    actor: { userId, kind: 'user' as const },
    membership: { status: 'active' as const, isTenantAdmin },
  });

  const asAdmin = <T>(t: SeededTenant, fn: (ctx: CommandCtx) => Promise<T>): Promise<T> =>
    h.db.tenant(t.tenantId, (tx) => fn(commandCtx(ctxFor(t), tx)));

  /** users + tenant_members toplu seed (migrator; "verilen durum"). Sıralı uuidv7 ile üretim benzeri id dağılımı. */
  async function seedMembers(
    t: SeededTenant,
    specs: ReadonlyArray<{
      name: string;
      status: 'invited' | 'active' | 'suspended';
      kind?: 'user' | 'service';
    }>,
  ): Promise<string[]> {
    const users = specs.map((spec) => ({
      id: uuidv7(),
      kind: spec.kind ?? 'user',
      email: spec.kind === 'service' ? null : `${spec.name}-${uuidv7().slice(-6)}@${t.slug}.test`,
      name: spec.name,
    }));
    await h.truth`INSERT INTO users ${h.truth(users, 'id', 'kind', 'email', 'name')}`;
    const members = users.map((u, i) => ({
      tenant_id: t.tenantId,
      user_id: u.id,
      status: specs[i]!.status,
    }));
    await h.truth`INSERT INTO tenant_members ${h.truth(members, 'tenant_id', 'user_id', 'status')}`;
    return users.map((u) => u.id);
  }

  it('#14 groups: 250 mixed-case names paged by 7 == ORDER BY lower(name), id; opaque cursors; last page null', async () => {
    const t = await h.createTenant();
    const bases = ['qa', 'dev', 'ops', 'ürün', 'çekirdek', 'Zeta', 'alpha', 'Über'];
    const rows = Array.from({ length: 250 }, (_, i) => ({
      id: uuidv7(),
      tenant_id: t.tenantId,
      name: mixCase(`${bases[i % bases.length]}-${i}`, i + 1),
    }));
    await h.truth`INSERT INTO groups ${h.truth(rows, 'id', 'tenant_id', 'name')}`;

    const expected = await h.truth<{ id: string }[]>`
      SELECT id FROM groups WHERE tenant_id = ${t.tenantId} ORDER BY lower(name), id`;
    const walked = await collectPages((cursor) =>
      asAdmin(t, (ctx) => h.identity.groups.list(ctx, { limit: 7, ...(cursor ? { cursor } : {}) })),
    );
    expect(walked.pages).toBe(Math.ceil(250 / 7));
    expect(walked.items.map((g) => g.id)).toEqual(expected.map((r) => r.id));
    expect(new Set(walked.items.map((g) => g.id)).size).toBe(250);
    expect(walked.items[0]).not.toHaveProperty('nameKey');
    expect(new Set(walked.cursors).size).toBe(walked.cursors.length);

    // sayfa boyutu sınırları: 200 tek sayfada hepsi değil (250 > 200) → nextCursor; ikinci sayfa kalan 50
    const big = await asAdmin(t, (ctx) => h.identity.groups.list(ctx, { limit: 200 }));
    expect(big.items).toHaveLength(200);
    expect(big.nextCursor).not.toBeNull();
    const rest = await asAdmin(t, (ctx) =>
      h.identity.groups.list(ctx, { limit: 200, cursor: big.nextCursor! }),
    );
    expect(rest.items).toHaveLength(50);
    expect(rest.nextCursor).toBeNull();
    expect([...big.items, ...rest.items].map((g) => g.id)).toEqual(expected.map((r) => r.id));
  });

  it('#15 members: status/q filters with cursor; legacy raw uuid → 422 MALFORMED; other tenant → TENANT_MISMATCH; other list → SORT_MISMATCH', async () => {
    const t = await h.createTenant();
    await seedMembers(t, [
      ...Array.from({ length: 15 }, (_, i) => ({ name: `pager-${i}`, status: 'invited' as const })),
      ...Array.from({ length: 9 }, (_, i) => ({
        name: `pager-${15 + i}`,
        status: 'active' as const,
      })),
      ...Array.from({ length: 6 }, (_, i) => ({
        name: `pager-${24 + i}`,
        status: 'suspended' as const,
      })),
    ]);

    const activeIds = await h.truth<{ user_id: string }[]>`
      SELECT user_id FROM tenant_members WHERE tenant_id = ${t.tenantId} AND status = 'active' ORDER BY user_id`;
    const active = await collectPages((cursor) =>
      asAdmin(t, (ctx) =>
        h.identity.members.list(ctx, { status: 'active', limit: 4, ...(cursor ? { cursor } : {}) }),
      ),
    );
    expect(active.pages).toBe(3);
    expect(active.items.map((m) => m.user.id)).toEqual(activeIds.map((r) => r.user_id));
    expect(active.items.every((m) => m.status === 'active')).toBe(true);

    // q: 'pager-1' → pager-1, pager-10..19 (11 satır) — ILIKE ile keyset birlikte
    const qIds = await h.truth<{ user_id: string }[]>`
      SELECT tm.user_id FROM tenant_members tm JOIN users u ON u.id = tm.user_id
       WHERE tm.tenant_id = ${t.tenantId} AND u.name ILIKE '%pager-1%' ORDER BY tm.user_id`;
    expect(qIds).toHaveLength(11);
    const q = await collectPages((cursor) =>
      asAdmin(t, (ctx) =>
        h.identity.members.list(ctx, { q: 'pager-1', limit: 3, ...(cursor ? { cursor } : {}) }),
      ),
    );
    expect(q.pages).toBe(4);
    expect(q.items.map((m) => m.user.id)).toEqual(qIds.map((r) => r.user_id));

    // e-posta yalnızca görebilene aranır (gerçek ILIKE): admin `q=@<slug>.test` → tüm insan üyeler;
    // admin olmayan aynı q → 0 (gizli e-posta için arama kehaneti yok — security-auditor A7 MEDIUM)
    const byEmailAsAdmin = await collectPages((cursor) =>
      asAdmin(t, (ctx) =>
        h.identity.members.list(ctx, {
          q: `@${t.slug}.test`,
          limit: 50,
          ...(cursor ? { cursor } : {}),
        }),
      ),
    );
    expect(byEmailAsAdmin.items.length).toBe(30);
    const nonAdmin = activeIds[0]!.user_id;
    const byEmailAsMember = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.members.list(commandCtx(ctxFor(t, nonAdmin, false), tx), { q: `@${t.slug}.test` }),
    );
    expect(byEmailAsMember.items).toEqual([]);
    const byNameAsMember = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.members.list(commandCtx(ctxFor(t, nonAdmin, false), tx), { q: 'pager-2' }),
    );
    expect(byNameAsMember.items.length).toBeGreaterThan(0);
    expect(byNameAsMember.items.every((m) => !('email' in m.user))).toBe(true);

    // eski ham cursor (M7-P2) ve boş cursor → 422 CURSOR_INVALID / MALFORMED
    for (const legacy of [activeIds[0]!.user_id, '']) {
      await expect(
        asAdmin(t, (ctx) => h.identity.members.list(ctx, { cursor: legacy })),
      ).rejects.toMatchObject({
        code: 'VALIDATION',
        httpStatus: 422,
        details: { reason: 'CURSOR_INVALID', code: 'MALFORMED' },
      });
    }

    // tenant B'nin cursor'ı A'da → TENANT_MISMATCH (imza doğru, kapsam yanlış)
    const b = await h.createTenant();
    await seedMembers(b, [
      { name: 'b-1', status: 'active' },
      { name: 'b-2', status: 'active' },
    ]);
    const bPage = await asAdmin(b, (ctx) => h.identity.members.list(ctx, { limit: 1 }));
    expect(bPage.nextCursor).toMatch(CURSOR_RE);
    await expect(
      asAdmin(t, (ctx) => h.identity.members.list(ctx, { cursor: bPage.nextCursor! })),
    ).rejects.toMatchObject({ details: { reason: 'CURSOR_INVALID', code: 'TENANT_MISMATCH' } });

    // aynı tenant, başka listenin cursor'ı (groups) → SORT_MISMATCH
    const foreign = createTestCursorCodec().encode({
      tenantId: t.tenantId,
      sort: LIST_SORTS.groups.sort,
      key: ['qa', uuidv7()],
    });
    await expect(
      asAdmin(t, (ctx) => h.identity.members.list(ctx, { cursor: foreign })),
    ).rejects.toMatchObject({ details: { reason: 'CURSOR_INVALID', code: 'SORT_MISMATCH' } });

    // limit sınırları: 0 ve 201 → 422 (PageQuery)
    for (const limit of [0, 201]) {
      await expect(
        asAdmin(t, (ctx) => h.identity.members.list(ctx, { limit })),
      ).rejects.toMatchObject({ code: 'VALIDATION' });
    }
  });

  it('#16 group members: one join (membership + user), keyset by user_id; emails only for admins; unknown group → 404', async () => {
    const t = await h.createTenant();
    const ids = await seedMembers(t, [
      ...Array.from({ length: 11 }, (_, i) => ({ name: `gm-${i}`, status: 'active' as const })),
      { name: 'gm-suspended', status: 'suspended' as const },
    ]);
    const group = await asAdmin(t, (ctx) => h.identity.groups.create(ctx, { name: 'paged' }));
    await h.truth`INSERT INTO group_members ${h.truth(
      ids.map((userId) => ({ tenant_id: t.tenantId, group_id: group.id, user_id: userId })),
      'tenant_id',
      'group_id',
      'user_id',
    )}`;
    const expected = await h.truth<{ user_id: string }[]>`
      SELECT user_id FROM group_members WHERE tenant_id = ${t.tenantId} AND group_id = ${group.id} ORDER BY user_id`;

    const walked = await collectPages((cursor) =>
      asAdmin(t, (ctx) =>
        h.identity.groups.listMembers(ctx, group.id, { limit: 5, ...(cursor ? { cursor } : {}) }),
      ),
    );
    expect(walked.pages).toBe(3);
    expect(walked.items.map((m) => m.user.id)).toEqual(expected.map((r) => r.user_id));
    expect(walked.items.find((m) => m.user.name === 'gm-suspended')?.status).toBe('suspended');
    expect(walked.items.every((m) => typeof m.user.email === 'string')).toBe(true);

    const asMember = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.groups.listMembers(commandCtx(ctxFor(t, ids[0]!, false), tx), group.id, {
        limit: 3,
      }),
    );
    expect(asMember.items).toHaveLength(3);
    expect(asMember.items.every((m) => !('email' in m.user))).toBe(true);

    await expect(
      asAdmin(t, (ctx) => h.identity.groups.listMembers(ctx, uuidv7(), {})),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('#17 service accounts: kind filter in SQL + keyset; human users never appear', async () => {
    const t = await h.createTenant();
    await seedMembers(t, [
      ...Array.from({ length: 5 }, (_, i) => ({
        name: `bot-${i}`,
        status: 'active' as const,
        kind: 'service' as const,
      })),
      ...Array.from({ length: 3 }, (_, i) => ({ name: `human-${i}`, status: 'active' as const })),
    ]);
    const expected = await h.truth<{ user_id: string }[]>`
      SELECT tm.user_id FROM tenant_members tm JOIN users u ON u.id = tm.user_id
       WHERE tm.tenant_id = ${t.tenantId} AND u.kind = 'service' ORDER BY tm.user_id`;
    expect(expected).toHaveLength(5);
    const walked = await collectPages((cursor) =>
      asAdmin(t, (ctx) =>
        h.identity.serviceAccounts.list(ctx, { limit: 2, ...(cursor ? { cursor } : {}) }),
      ),
    );
    expect(walked.pages).toBe(3);
    expect(walked.items.map((m) => m.user.id)).toEqual(expected.map((r) => r.user_id));
    expect(walked.items.every((m) => m.user.kind === 'service')).toBe(true);
  });

  it.skipIf(!process.env['ORBIT_MEASURE'])(
    '(m) measurement only — 50k members in one tenant: 500th page keyset vs OFFSET (warm-up + 100 runs, SELECT 1 baseline, EXPLAIN COSTS ON)',
    async () => {
      const t = await h.createTenant();
      const BATCH = 5000;
      for (let b = 0; b < 50_000 / BATCH; b += 1) {
        await seedMembers(
          t,
          Array.from({ length: BATCH }, (_, i) => ({
            name: `m-${b * BATCH + i}`,
            status: 'active' as const,
          })),
        );
      }
      await h.truth`ANALYZE tenant_members`;
      await h.truth`ANALYZE users`;
      const PAGE = 50;
      const PAGE_INDEX = 500; // 1-tabanlı: 500. sayfa = OFFSET 499·50
      const offset = (PAGE_INDEX - 1) * PAGE;
      const [boundary] = await h.truth<{ user_id: string }[]>`
        SELECT user_id FROM tenant_members WHERE tenant_id = ${t.tenantId} ORDER BY user_id OFFSET ${offset - 1} LIMIT 1`;
      const afterUserId = boundary!.user_id;
      const { tenantMembers, users } = schema;

      // db-specialist metodolojisi: ilk koşu ısınma (atılır), N=100 (p99 ≠ max), `SELECT 1` taban kolu (tx sabit maliyeti)
      const timed = async (fn: () => Promise<unknown>, runs = 100) => {
        await fn();
        const samples: number[] = [];
        for (let i = 0; i < runs; i += 1) {
          const t0 = performance.now();
          await fn();
          samples.push(performance.now() - t0);
        }
        const sorted = [...samples].sort((a, b) => a - b);
        const pct = (p: number) =>
          sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
        return { p50: pct(50), p95: pct(95), p99: pct(99), max: sorted[sorted.length - 1] ?? 0 };
      };
      const baseline = await timed(() =>
        h.db.tenant(t.tenantId, (tx) => drizzleTx(tx).execute(sql`SELECT 1`)),
      );
      const keyset = await timed(() =>
        h.db.tenant(t.tenantId, (tx) =>
          h.identity.deps.repo.members.list(tx, { afterUserId, limit: PAGE + 1 }),
        ),
      );
      const offsetRun = await timed(() =>
        h.db.tenant(t.tenantId, (tx) =>
          drizzleTx(tx)
            .select({ member: tenantMembers, user: users })
            .from(tenantMembers)
            .innerJoin(users, eq(users.id, tenantMembers.userId))
            .orderBy(asc(tenantMembers.userId))
            .limit(PAGE + 1)
            .offset(offset),
        ),
      );
      const explain = async (query: string) =>
        (await h.db.tenant(t.tenantId, (tx) => drizzleTx(tx).execute(sql.raw(query))))
          .map((row) => String(Object.values(row as Record<string, unknown>)[0]))
          .join('\n    ');
      // repo ile aynı şekil: sınır hem tm hem users tarafına (planner eşitlik sınıfından `>` türetmez)
      const keysetPlan = await explain(
        `EXPLAIN (ANALYZE, BUFFERS, COSTS ON, TIMING OFF) SELECT tm.*, u.* FROM tenant_members tm JOIN users u ON u.id = tm.user_id WHERE tm.user_id > '${afterUserId}' AND u.id > '${afterUserId}' ORDER BY tm.user_id LIMIT ${PAGE + 1}`,
      );
      const offsetPlan = await explain(
        `EXPLAIN (ANALYZE, BUFFERS, COSTS ON, TIMING OFF) SELECT tm.*, u.* FROM tenant_members tm JOIN users u ON u.id = tm.user_id ORDER BY tm.user_id LIMIT ${PAGE + 1} OFFSET ${offset}`,
      );
      const fmt = (r: { p50: number; p95: number; p99: number; max: number }) =>
        `p50 ${r.p50.toFixed(2)} ms · p95 ${r.p95.toFixed(2)} ms · p99 ${r.p99.toFixed(2)} ms · max ${r.max.toFixed(2)} ms`;
      // eslint-disable-next-line no-console -- ölçüm raporu (eşik yok; ADR-0007 "Uygulama notları")
      console.log(
        [
          '[cursor perf] 50k üye, tek tenant, 500. sayfa (50 satır + 1); uçtan uca = db.tenant tx (BEGIN + set_config + sorgu + COMMIT), ısınma 1 + 100 koşu — eşik yok',
          `  taban SELECT 1 (tx sabit maliyeti): ${fmt(baseline)}`,
          `  keyset (user_id > cursor):          ${fmt(keyset)}`,
          `  OFFSET ${offset}:                     ${fmt(offsetRun)}`,
          `  sorgu-yalın (EXPLAIN ANALYZE, tek koşu, cache sıcak):`,
          `  keyset plan:\n    ${keysetPlan}`,
          `  offset plan:\n    ${offsetPlan}`,
        ].join('\n'),
      );
      expect(keyset.p99).toBeGreaterThanOrEqual(0);
      expect(offsetRun.p99).toBeGreaterThanOrEqual(0);
    },
    300_000,
  );
});
