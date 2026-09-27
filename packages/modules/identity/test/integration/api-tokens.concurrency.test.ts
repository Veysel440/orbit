import { ValidationError, uuidv7 } from '@orbit/core';
import { IDENTITY_EVENTS, type RequestContext } from '@orbit/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ApiTokenRecord, IdentityRepository } from '../../src/application/ports.js';
import { API_TOKEN_LIMIT_PER_USER } from '../../src/domain/api-token.js';
import { commandCtx } from '../../src/index.js';
import { createHarness, type Harness } from './harness.js';

/**
 * BG-21 — API token üst sınırı TOCTOU: `createApiToken` `countActiveForUser → insert` sırasını kilitsiz koşar;
 * READ COMMITTED'de eşzamanlı tx'ler birbirinin henüz commit'lenmemiş satırını görmez → hepsi 49 sayar, hepsi
 * yazar (sınır 50 aşılır). Düzeltme: sayımdan önce kullanıcı başına tx-scoped advisory lock
 * (`apiTokens.lockCapacity(tx, userId)`) → tam 1 kazanan, kalanlar mevcut `ValidationError` (HTTP 422).
 *
 * Determinizm: yalın `Promise.allSettled` yarışı bu makinede 5/5 koşuda pencereyi kaçırdı (tx'ler ms altı, havuz
 * bağlantıları sırayla açılıyor) → yeşil ama anlamsız. Bu yüzden gerçek Drizzle repository'nin `countActiveForUser`'ı
 * bir varış kapısıyla sarılır: sayım sonucu, 5 istek de saymış olana (ya da `GATE_TIMEOUT_MS` dolana) kadar
 * bekletilir → kilitsiz kodda 5'i de 49 görür (kesin kırmızı). Kilitli kodda ikinci istek `lockCapacity`'de bekler,
 * kapıya yalnız kazanan varır; kapı zaman aşımıyla açılır, sıradaki 50 sayar → 1 kazanan (4 × ≤ 200 ms).
 * `orbit_app` rolü, her istek kendi `db.tenant` tx'inde (üretimdeki gibi); `h.truth` yalnızca sonuç sayımı.
 */
const PARALLEL = 5;
const GATE_TIMEOUT_MS = 200;

/** `parties` çağrı varana ya da `timeoutMs` dolana kadar bekletir (hangisi önce). */
function arrivalGate(parties: number, timeoutMs: number): () => Promise<void> {
  let arrived = 0;
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived >= parties) open();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      opened,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
  };
}

/** Gerçek repository; yalnızca `countActiveForUser` sonucu kapıdan geçer (diğer metotlar — kilit dahil — aynen). */
function withGatedCount(repo: IdentityRepository, gate: () => Promise<void>): IdentityRepository {
  return {
    ...repo,
    apiTokens: {
      ...repo.apiTokens,
      countActiveForUser: async (tx, userId, now) => {
        const count = await repo.apiTokens.countActiveForUser(tx, userId, now);
        await gate();
        return count;
      },
    },
  };
}

describe('api token capacity under concurrency (BG-21, real Postgres)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });

  afterAll(() => h.close());

  /** Oturumla gelen aktif tenant admin'in istek bağlamı. */
  const sessionRc = (tenantId: string, tenantSlug: string, userId: string): RequestContext => ({
    tenantId,
    tenantSlug,
    requestId: uuidv7(),
    actor: { userId, kind: 'user' },
    membership: { status: 'active', isTenantAdmin: true },
  });

  const tokenRow = (tenantId: string, userId: string, i: number): ApiTokenRecord => ({
    id: uuidv7(),
    tenantId,
    userId,
    name: `seed-${i}`,
    secretHash: `hash-${uuidv7()}`,
    tokenPrefix: 'orbt_seed000',
    scopes: ['read'],
    createdBy: userId,
    createdAt: h.clock.now(),
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  });

  const activeTokenCount = async (tenantId: string, userId: string) => {
    const [row] = await h.truth<{ count: number }[]>`
      SELECT count(*)::int AS count FROM api_tokens
      WHERE tenant_id = ${tenantId} AND user_id = ${userId} AND revoked_at IS NULL`;
    return row?.count ?? 0;
  };

  it('5 concurrent creates for a member holding 49 active tokens: exactly 1 succeeds, 4 fail with ValidationError (VALIDATION), 50 active tokens remain', async () => {
    // Arrange — createTenant'ın admini `invited`; token yalnızca aktif üyeye → önce aktifleştir
    const t = await h.createTenant();
    const rc = sessionRc(t.tenantId, t.slug, t.adminUserId);
    await h.db.tenant(t.tenantId, (tx) =>
      h.identity.members.activate(commandCtx(rc, tx), t.adminUserId),
    );
    await h.db.tenant(t.tenantId, async (tx) => {
      for (let i = 0; i < API_TOKEN_LIMIT_PER_USER - 1; i += 1) {
        await h.repo.apiTokens.insert(tx, tokenRow(t.tenantId, t.adminUserId, i));
      }
    });
    const { identity } = h.buildIdentity({
      repo: withGatedCount(h.repo, arrivalGate(PARALLEL, GATE_TIMEOUT_MS)),
    });

    // Act — 5 istek aynı anda; her biri kendi tenant tx'inde
    const results = await Promise.allSettled(
      Array.from({ length: PARALLEL }, (_, i) =>
        h.db.tenant(t.tenantId, (tx) =>
          identity.apiTokens.create(commandCtx(rc, tx), {
            name: `race-${i}`,
            scopes: ['read'],
          }),
        ),
      ),
    );

    // Assert
    const rejectedCodes = results.flatMap((r) =>
      r.status === 'rejected'
        ? [r.reason instanceof ValidationError ? r.reason.code : String(r.reason)]
        : [],
    );
    expect({
      fulfilled: results.filter((r) => r.status === 'fulfilled').length,
      rejectedCodes,
      active: await activeTokenCount(t.tenantId, t.adminUserId),
    }).toEqual({
      fulfilled: 1,
      rejectedCodes: ['VALIDATION', 'VALIDATION', 'VALIDATION', 'VALIDATION'],
      active: API_TOKEN_LIMIT_PER_USER,
    });
  }, 10_000);

  // ---------- BL-191: kilit anahtarı kanonik uuid olmalı ----------
  // A6a'dan beri route param'ı `UuidSchema` ile küçük harfe iner; bu test komutu doğrudan BÜYÜK harfle çağırarak kilidin
  // kendi kanonikliğini sınar. Eski durum: `z.uuid()` büyük harfi kabul eder (`/service-accounts/<UPPER>/api-tokens`); PG `uuid` eşitliği harfe duyarsız
  // (hedef bulunur, satır kanonik yazılır) ama `hashtext(tenant || ':' || userId)` ham metni hash'ler → aynı hesap
  // için harf varyantı başına AYRI kilit → sınır eşzamanlıda yine aşılır; event payload'ına büyük harf sızar.

  /** Aynı uuid'in harf varyantları: tamamen büyük, karışık (tek/çift konum), küçük. */
  const caseVariants = (id: string) => ({
    upper: id.toUpperCase(),
    mixed: [...id].map((c, i) => (i % 2 === 0 ? c.toUpperCase() : c)).join(''),
    lower: id.toLowerCase(),
  });

  /** Tenant + servis hesabı (admin oturum aktörüyle); hesaba `seeded` aktif token tohumlanır. */
  async function arrangeServiceAccount(seeded: number) {
    const t = await h.createTenant();
    const rc = sessionRc(t.tenantId, t.slug, t.adminUserId);
    const svc = await h.db.tenant(t.tenantId, (tx) =>
      h.identity.serviceAccounts.create(commandCtx(rc, tx), { name: 'ci-bot' }),
    );
    const svcId = svc.user.id;
    await h.db.tenant(t.tenantId, async (tx) => {
      for (let i = 0; i < seeded; i += 1) {
        await h.repo.apiTokens.insert(tx, tokenRow(t.tenantId, svcId, i));
      }
    });
    return { t, rc, svcId };
  }

  it('BL-191: 5 concurrent service-account creates with upper/mixed/lower spellings of one id (49 active): exactly 1 succeeds, 4 VALIDATION, 50 active', async () => {
    // Arrange
    const { t, rc, svcId } = await arrangeServiceAccount(API_TOKEN_LIMIT_PER_USER - 1);
    const v = caseVariants(svcId);
    const spellings = [v.upper, v.mixed, v.lower, v.upper, v.mixed];
    const { identity } = h.buildIdentity({
      repo: withGatedCount(h.repo, arrivalGate(PARALLEL, GATE_TIMEOUT_MS)),
    });

    // Act
    const results = await Promise.allSettled(
      spellings.map((userId, i) =>
        h.db.tenant(t.tenantId, (tx) =>
          identity.serviceAccounts.tokens.create(commandCtx(rc, tx), userId, {
            name: `race-${i}`,
            scopes: ['read'],
          }),
        ),
      ),
    );

    // Assert
    const rejectedCodes = results.flatMap((r) =>
      r.status === 'rejected'
        ? [r.reason instanceof ValidationError ? r.reason.code : String(r.reason)]
        : [],
    );
    expect({
      fulfilled: results.filter((r) => r.status === 'fulfilled').length,
      rejectedCodes,
      active: await activeTokenCount(t.tenantId, svcId),
    }).toEqual({
      fulfilled: 1,
      rejectedCodes: ['VALIDATION', 'VALIDATION', 'VALIDATION', 'VALIDATION'],
      active: API_TOKEN_LIMIT_PER_USER,
    });
  }, 10_000);

  it.each(['upper', 'mixed'] as const)(
    'BL-191: a service-account create addressed with the %s-case id publishes api_token.created with the canonical lower-case userId and stores it canonically',
    async (variant) => {
      // Arrange
      const { t, rc, svcId } = await arrangeServiceAccount(0);
      const userId = caseVariants(svcId)[variant];

      // Act
      const created = await h.db.tenant(t.tenantId, (tx) =>
        h.identity.serviceAccounts.tokens.create(commandCtx(rc, tx), userId, {
          name: 'ci',
          scopes: ['read'],
        }),
      );

      // Assert
      const events = (await h.outboxEvents(t.tenantId)).filter(
        (e) => e.event_type === IDENTITY_EVENTS.apiTokenCreated,
      );
      const [row] = await h.truth<{ user_id: string }[]>`
        SELECT user_id::text AS user_id FROM api_tokens WHERE id = ${created.dto.id}`;
      expect({
        payloadUserIds: events.map((e) => (e.payload as { userId: string }).userId),
        storedUserId: row?.user_id,
      }).toEqual({ payloadUserIds: [svcId], storedUserId: svcId });
    },
  );

  // Repository güvencesi (A4 delta, db-specialist): üstteki testler çağıranın kanonik id vermesini de kilitler;
  // burada `lockCapacity` doğrudan harf varyantıyla çağrılır — `::uuid::text` kalkarsa B beklemez (kırmızı).
  it('BL-191: lockCapacity with the upper-case id blocks a concurrent lockCapacity with the lower-case id (same lock)', async () => {
    // Arrange
    const { t, svcId } = await arrangeServiceAccount(0);
    let releaseA: () => void = () => undefined;
    const holdA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let signalALocked: () => void = () => undefined;
    const aLocked = new Promise<void>((resolve) => {
      signalALocked = resolve;
    });
    let bLocked = false;

    // Act — A büyük harfle kilidi tutar; B küçük harfle aynı kilidi ister
    const a = h.db.tenant(t.tenantId, async (tx) => {
      await h.repo.apiTokens.lockCapacity(tx, caseVariants(svcId).upper);
      signalALocked();
      await holdA;
    });
    await aLocked;
    const b = h.db.tenant(t.tenantId, async (tx) => {
      await h.repo.apiTokens.lockCapacity(tx, svcId);
      bLocked = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const bLockedWhileAHeld = bLocked;
    releaseA();
    await Promise.all([a, b]);

    // Assert
    expect({ bLockedWhileAHeld, bLockedAfterRelease: bLocked }).toEqual({
      bLockedWhileAHeld: false,
      bLockedAfterRelease: true,
    });
  }, 10_000);

  // A4 delta (security LOW): `members.*` yoldaki harf varyantını event'e yazmaz — DB'den gelen kanonik id
  it('members.update addressed with the upper-case id publishes tenant_member.updated with the canonical userId', async () => {
    // Arrange — servis hesabı aktif üye; `isTenantAdmin` değişmez (servis hesabı admin olamaz) → askıya al
    const { t, rc, svcId } = await arrangeServiceAccount(0);
    const before = (await h.outboxEvents(t.tenantId)).length;

    // Act
    await h.db.tenant(t.tenantId, (tx) =>
      h.identity.members.update(commandCtx(rc, tx), caseVariants(svcId).upper, {
        status: 'suspended',
      }),
    );

    // Assert — yalnızca bu güncellemenin event'i (servis hesabı yaratımı da `tenant_member.updated` yayınlar)
    const events = (await h.outboxEvents(t.tenantId))
      .slice(before)
      .filter((e) => e.event_type === IDENTITY_EVENTS.memberUpdated);
    expect(
      events.map((e) => ({
        aggregateId: e.aggregate_id,
        userId: (e.payload as { userId: string }).userId,
      })),
    ).toEqual([{ aggregateId: svcId, userId: svcId }]);
  });
});
