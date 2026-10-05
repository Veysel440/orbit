# Test kalıpları — orbit'e uyarlanmış

Bu dosya kopyala-uyarla içindir. Yardımcı adları (`harness`, `createTenant`, `world`) her modülün `test/integration/harness.ts` ve `src/testing/` dosyasındaki gerçek imzaya göre uyarlanır; önce onları oku. Kalıp sabit, isimler değişken.

Ortak kabuller:
- Zaman sabit: `const clock = new FixedClock("2026-09-15T10:00:00Z")` (`@orbit/core` `FixedClock implements Clock`, `packages/core/src/clock.ts`; modülün `testing/` dünyası saat alıyorsa onu kullan).
- ID'ler deterministik UUIDv7.
- Integration testte her `it` kendi tenant'ında; harness `cleanup` ile biter.
- Hata assert'leri tip + `code` ile; mesaj metniyle değil.

---

## 1. Mutlu yol + event (unit, in-memory)

```ts
import { describe, it, expect } from "vitest";
import { createWorld } from "../../src/testing";          // in-memory repo + fake outbox + clock

describe("assignScheme", () => {
  it("projeye scheme atar ve tam 1 authz.changed yayınlar", async () => {
    // Arrange
    const w = createWorld({ now: "2026-09-15T10:00:00Z" });
    const { tenant, admin, project, scheme } = await w.seed.tenantWithProjectAndScheme();

    // Act
    const result = await w.commands.assignScheme(w.ctx(admin), { projectId: project.id, schemeId: scheme.id });

    // Assert
    expect(result.ok).toBe(true);
    expect(w.outbox.published).toHaveLength(1);
    expect(w.outbox.published[0]).toMatchObject({
      name: "authz.changed",
      tenantId: tenant.id,
      payload: { change: { kind: "scheme.assigned", projectId: project.id, schemeId: scheme.id } },
    });
  });
});
```

## 2. Geçersiz girdi — 1 pozitif, 3 negatif + strict (unit)

```ts
describe("CreateRoleInput", () => {
  it("geçerli ad kabul edilir", () => {
    expect(CreateRoleInput.safeParse({ name: "QA" }).success).toBe(true);
  });
  it.each([
    ["boş ad", { name: "" }],
    ["3 karakterden kısa slug", { name: "Q" }],
    ["fazladan alan (strict)", { name: "QA", isAdmin: true }],
  ])("%s reddedilir", (_, input) => {
    expect(CreateRoleInput.safeParse(input).success).toBe(false);
  });
});
```
`it.each` yalnızca aynı davranışın girdileri için; farklı davranışlar ayrı `it`.

## 3. Yetki reddi — domain + HTTP

```ts
// unit: saf karar
it("Viewers rolündeki üye issue.delete için deny/grant-missing alır", () => {
  // Arrange
  const snapshot = world.snapshotFor(deniz, { project: ORB });
  // Act
  const d = evaluate(snapshot, "issue.delete", { projectId: ORB.id });
  // Assert
  expect(d).toEqual({ decision: "deny", reason: "grant-missing" });
});

// apps/api/test/unit/*.test.ts: HTTP yüzeyi
it("read scope'lu API token ile POST /project-roles 403 döner, gövde requestId taşır", async () => {
  // Arrange
  const app = await buildTestApp({ actor: fixture.apiToken("alice-ci", "read") });
  // Act
  const res = await app.inject({ method: "POST", url: "/project-roles", payload: { name: "QA" } });
  // Assert
  expect(res.statusCode).toBe(403);
  expect(res.json()).toMatchObject({ error: { code: "forbidden" }, requestId: expect.any(String) });
});
```

## 4. Tenant izolasyonu — RLS katmanı + HTTP katmanı (integration)

```ts
// test/integration/<hedef>.test.ts
it("Tenant B, Tenant A'nın rolünü id ile okuyamaz (RLS 0 satır) ve silemez (0 etkilenen)", async () => {
  // Arrange
  const a = await h.createTenant();
  const b = await h.createTenant();
  const role = await h.withTenant(a.id, (db) => repo(db).roles.create({ name: "Secret" }));

  // Act
  const seen = await h.withTenant(b.id, (db) => repo(db).roles.findById(role.id));
  const deleted = await h.withTenant(b.id, (db) => repo(db).roles.delete(role.id));

  // Assert
  expect(seen).toBeNull();                       // ya da Result.err(NotFound) — repo sözleşmesi ne diyorsa
  expect(deleted.affected).toBe(0);
  expect(await h.withTenant(a.id, (db) => repo(db).roles.findById(role.id))).not.toBeNull(); // A hâlâ görür
});

it("bileşik FK: Tenant B'nin grant'i Tenant A'nın rolüne bağlanamaz", async () => {
  // Arrange … Act
  const attempt = h.withTenant(b.id, (db) => repo(db).grants.add({ roleId: roleOfA.id, permission: "issue.edit" }));
  // Assert
  await expect(attempt).rejects.toBeInstanceOf(ValidationError);   // pg-errors.ts: 23503 → ValidationError (foreignKeyAsConflict ise ConflictError)
});
```
HTTP tarafı ayrıca `apps/api`'de: B'nin çerezi ile `GET /project-roles/<A'nın id'si>` → 404 (403 değil; enumeration sızdırmaz).

## 5. Outbox atomikliği (integration)

```ts
it("komut tx'i FK hatasıyla patlarsa outbox_events'e satır yazılmaz", async () => {
  // Arrange
  const t = await h.createTenant();
  const before = await h.outboxCount(t.id);
  // Act
  await expect(
    h.withTenant(t.id, (db) => commands(db).setRoleActors(ctx, { roleId: nonExistentId, actors: [] })),
  ).rejects.toBeInstanceOf(NotFoundError);
  // Assert
  expect(await h.outboxCount(t.id)).toBe(before);
});

it("başarılı komut aynı tx'te tam 1 outbox satırı yazar", async () => {
  // …
  const rows = await h.outboxRows(t.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ name: "authz.changed", aggregateId: role.id });
});
```

## 6. İdempotans — komut ve consumer (integration)

```ts
it("provisionTenantDefaults ikinci çağrıda created:false döner ve grant sayısı değişmez", async () => {
  const first = await run();  const n1 = await h.count("permission_grants", t.id);
  const second = await run(); const n2 = await h.count("permission_grants", t.id);
  expect(first.created).toBe(true);
  expect(second.created).toBe(false);
  expect(n2).toBe(n1);
});

it("aynı event id iki kez teslim edilirse consumer bir kez işler, processed_events tek satır", async () => {
  // Arrange
  const ev = envelope("authz.changed", payload, { id: fixedEventId });
  // Act
  await runner.handle(ev);
  await runner.handle(ev);
  // Assert
  expect(await h.processedCount(fixedEventId)).toBe(1);
  expect(cache.invalidations).toHaveLength(1);
});
```

## 7. Yarış durumu (integration, `*.concurrency.test.ts`)

```ts
// test/integration/roles.concurrency.test.ts
it("aynı role 5 eşzamanlı setRoleActors: tam 1 kazanır, 4'ü ConflictError (409), aktör listesi tutarlı", async () => {
  // Arrange
  const t = await h.createTenant();
  const role = await h.seedRole(t.id, { version: 1 });

  // Act
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, (_, i) =>
      h.withTenant(t.id, (db) => commands(db).setRoleActors(ctx, { roleId: role.id, expectedVersion: 1, actors: [users[i]] })),
    ),
  );

  // Assert
  const ok = results.filter((r) => r.status === "fulfilled");
  const conflicts = results.filter((r) => r.status === "rejected" && r.reason instanceof ConflictError); // @orbit/core errors.ts — optimistic version çakışması
  expect(ok).toHaveLength(1);
  expect(conflicts).toHaveLength(4);
  const final = await h.withTenant(t.id, (db) => repo(db).roles.findById(role.id));
  expect(final.version).toBe(2);
  expect(final.actors).toHaveLength(1);          // "son yazan kazanır" olsaydı burası öngörülemezdi
}, 10_000);

it("advisory lock: iki relay instance aynı outbox satırını iki kez yayınlamaz", async () => {
  // apps/worker/test/integration/relay.test.ts'deki mevcut kalıbı kullan: iki relay, aynı batch, XADD sayısı = satır sayısı
});
```
Hedefte `version`/lock yoksa bu testi yazma; raporda tasarım açığı olarak bildir.

## 8. Property (unit, fast-check)

```ts
import fc from "fast-check";

it("slug normalizasyonu her girdide idempotent ve 3–64 karakter aralığında", () => {
  fc.assert(
    fc.property(fc.string({ minLength: 0, maxLength: 200 }), (raw) => {
      const once = normalizeSlug(raw);
      if (once.ok) {
        expect(normalizeSlug(once.value)).toEqual(once);          // idempotent
        expect(once.value.length).toBeGreaterThanOrEqual(3);
        expect(once.value.length).toBeLessThanOrEqual(64);
        expect(once.value).toMatch(/^[a-z0-9-]+$/);
      }
    }),
    { numRuns: 100 },
  );
});

it("evaluate: tenant admin için her izin/kapsam çiftinde karar allow", () => {
  fc.assert(
    fc.property(fc.constantFrom(...PERMISSIONS.map((p) => p.permission)), fc.uuid({ version: 7 }), (perm, projectId) => {
      expect(evaluate(adminSnapshot, perm, { projectId }).decision).toBe("allow");
    }),
  );
});
```

## 9. Durum makinesi — geçiş matrisi (unit)

```ts
const VALID: Array<[State, State]> = [["draft", "submitted"], ["submitted", "approved"], ["submitted", "rejected"]];
const TERMINAL: State[] = ["approved", "rejected", "archived"];

describe("transition", () => {
  it.each(VALID)("%s → %s geçerli", (from, to) => {
    expect(transition({ state: from }, to).ok).toBe(true);
  });
  it.each(TERMINAL.flatMap((t) => ALL_STATES.filter((s) => s !== t).map((s) => [t, s])))(
    "terminal %s → %s reddedilir (ValidationError, code: illegal_transition)",
    (from, to) => {
      const r = transition({ state: from }, to);
      expect(r.ok).toBe(false);
      expect(r.error).toBeInstanceOf(ValidationError); // M2 workflow gelene kadar örnek: @orbit/core hata tipleri + `code` ile assert, yeni sınıf uydurma
    },
  );
});
```
Matrisin tamamı test edilir; "birkaç örnek" yetmez.

## 10. Zaman sınırı + bozulma

```ts
// zaman (unit)
it.each([
  ["TTL'den 1 ms önce geçerli", -1, true],
  ["TTL'nin tam saniyesinde geçersiz", 0, false],
  ["TTL'den 1 ms sonra geçersiz", +1, false],
])("%s", (_, offsetMs, expected) => {
  const clock = new FixedClock(session.expiresAt.getTime() + offsetMs);
  expect(isSessionValid(session, clock)).toBe(expected);
});

// bozulma (integration)
it("Redis erişilemezken can() DB'den hesaplar, WARN loglar, deny etmez; Redis dönünce L2 dolar", async () => {
  // Arrange
  const logs = captureLogger();
  await h.redis.disconnectAll();
  // Act
  const d = await authz.can(ctx, "project.browse", { projectId });
  // Assert
  expect(d.decision).toBe("allow");
  expect(logs.warn).toContainEqual(expect.objectContaining({ msg: expect.stringMatching(/redis/i) }));
  // Recovery
  await h.redis.reconnect();
  await authz.can(ctx, "project.browse", { projectId });
  expect(await h.redis.exists(cacheKey(tenantId, ...))).toBe(1);
});
```

---

## 11. Yardımcı kataloğu — yeniden yazma, bunları kullan (A7b'den)

| Yardımcı | Yer | Ne zaman |
|---|---|---|
| `createRaceDb()` | `packages/modules/identity/test/integration/race-kit.ts` | "karşı oturum" için ayrı havuz (`application_name = RACE_APP`); bekleyen backend bu adla bulunur |
| `createGate()` + `pauseAfter(repo, 'ns.metot', gate)` | race-kit | gerçek Drizzle repository'nin bir adımından SONRA komutu durdur (tek atım); **kapılı yarış deseni**nin çekirdeği |
| `untilPaused(gate, run)` | race-kit | komut kapıya varana dek bekle; kapıdan önce biter/patlarsa gerçek hatayı göster (bugünkü kırmızı "kapı gelmedi" değil) |
| `settledOrLockWait(monitor, promise)` | race-kit | karşı oturum bitti mi yoksa kilitte mi bekliyor (`pg_blocking_pids`) — ilk görülen; sleep yok, üst sınır 10 s |
| `backendPid(tx)` · `outcomeOf(result)` | race-kit | `pg_blocking_pids` karşılaştırması · `allSettled` sonucunu `'ok'` / hata olarak sınıflama |
| `bulkUsers` / `bulkMemberships` / `cleanupTenant` | race-kit | büyük-N veri (migrator "truth" ile kurulum) + tenant temizliği |
| `dbInstantOf(date)` | `@orbit/db/testing` | sahtelerde DB anı (`DbInstant`, µs kanonik UTC) — `toISOString()` ile karşılaştırma yazma |
| `anyUuid(col, ids)` | `@orbit/db` (`sql-helpers.ts`) | büyük id listesi: `col = ANY($1::uuid[])` (tek bind); `inArray` N bind üretir. Boş liste çağıranın işi |
| `withCanonicalUuidArgs(repo)` | `@orbit/db/testing` | fake'i PG `uuid` harf semantiğine hizala (sözleşme testlerinde) |
| `tenantTxStub(tenantId)` · `createInMemoryOutbox({ clock })` | `@orbit/db/testing` | fake repository tutamağı · üretim sözleşmeli outbox fake'i |

**Kapılı yarış deseni** (A7b; sleep yok): A komutu `pauseAfter` ile kilidi aldıktan sonra kapıda → `untilPaused` →
B komutu `createRaceDb()` havuzunda başlat → `settledOrLockWait` ile B'nin A'nın kilidinde **beklediğini** gör
(`blockers` ∋ A'nın `backendPid`'i) → `gate.release()` → `Promise.allSettled([A, B])` → `outcomeOf` ile sonuç + DB
durumu (truth) assert. Kırmızı = B beklemeden bitti (`settled`) ya da yanlış sonuç; yeşil = `waiting` + doğru sonuç.
`--sequence.shuffle` ile 3 koşu kararlı olmalı. Başka modülde gerekirse race-kit'i o modülün `test/integration/`'ına
kopyalama — ortak bir `@orbit/db/testing` yardımcısına taşımayı öner (BG adayı).

---

## Kalıp seçim tablosu

| Hedefte varsa | Kalıp |
|---|---|
| Komut handler | 1, 2, 3, 5, 6 |
| Sorgu handler | 1, 3, 4 |
| Repository | 4, 5, 7 (version varsa), 11 (kilit sırası / kapılı yarış) |
| Consumer | 6, 10 (bozulma) |
| Route | 3, 4 (HTTP tarafı) |
| Saf domain fonksiyonu | 1, 2, 8, 9 |
| TTL / süre mantığı | 10 |
| Cache | 6, 10 |
