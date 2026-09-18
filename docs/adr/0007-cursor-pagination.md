# ADR-0007: Liste uçlarında keyset (cursor) pagination — HMAC imzalı opak cursor

- **Durum:** Uygulandı (2026-09-16, M7-P4 Adım 2; kabul: Adım 0 onayı) — katalog maddesi **A7**; uygulama notları, sapmalar ve ölçüm sonda
- **Kapsam:** `packages/core/src/algo/cursor.ts` (encode/decode/verify), `packages/contracts` (`PageQuery`, `Page<T>`), her liste sorgusunun `infrastructure/` tuple `where`'i (bu ADR ile identity: `GET /members`, `GET /groups`, `GET /groups/:id/members`, `GET /service-accounts`; sonraki modüllerde issue/JQL listeleri)
- **İlgili:** [ADR-0002](./0002-multi-tenancy-rls.md) (RLS: cursor tenant sınırı taşımaz, taşımak zorunda değildir), [ADR-0005](./0005-authentication.md) (`AUTH_SECRET` HKDF türevleri), CLAUDE.md "Yapma: `SELECT *` ile büyük tabloları çekme; keyset pagination kullan", [M7-P4 planı](../modules/M7-P4.plan.md)

## Bağlam

- `OFFSET n` büyük sayfalarda O(n) tarar; ekleme/silme sırasında satır kayar (aynı satır iki sayfada ya da
  hiçbirinde). Issue listeleri (M1+) ve JQL sonuçları (M4) on binlerce satır olacak; kalıp **şimdi**
  sabitlenmeli ki her modül aynı sözleşmeyi kullansın.
- Bugün `GET /members` ham `userId`'yi cursor olarak döndürüyor (M7-P2): istemci istediği uuid'yi
  enjekte edebilir (RLS sayesinde tenant sızmaz, ama sıralama/anahtar tutarsızlığı ve "kurcalanabilir API"
  kokusu); `GET /groups/:id/members` (≤ 10 000 üye) ve `GET /service-accounts` (`limit: 1000` hilesi)
  sayfalanmıyor; `listGroupMembers` üye başına `find` (N+1).
- Cursor **opak** olmalı: istemci içeriğine güvenmez, üretmez, sıralamayı değiştiremez; sıralama değişince
  eski cursor açıkça geçersiz olmalı.

## Karar

### 1. Keyset: `(sortCol, id)` tuple karşılaştırması

Her liste sorgusu deterministik ve **toplam** bir sıralama tanımlar: `(sortCol [ASC|DESC], id)` — `id`
her zaman tie-break. Sonraki sayfa `WHERE tenant_id = $t AND (sortCol, id) > ($k1, $k2) ORDER BY sortCol, id
LIMIT $limit + 1` (DESC'te `<`); `hasMore = rows.length > limit`. Index `(tenant_id, sortCol, id)` (ya da
mevcut PK/unique index bunu zaten veriyorsa o). **Nullable sütunla sıralama yasak** (`NULLS LAST` keyset'i
bozar); `COALESCE` gerekiyorsa sütun index'lenmiş bir ifadeyle kalıcı hâle getirilir. Toplam sayı ayrı uç/tahmin.

### 2. Cursor biçimi: `base64url(payload) . base64url(HMAC-SHA256(key, payloadB64))`

```
payload = { v: 1, t: <tenantId>, s: "<liste:sıralama>", k: [<string>, …] }   // ör. s: "groups:name:asc", k: ["qa", "0192…"] (A7-2: liste-nitelikli)
```

- `k` 1..3 string (tarih ISO-8601 UTC, uuid, `rank` metni, `lower(name)`); her eleman ≤ 200 karakter; tüm
  cursor ≤ **1024** karakter (`PageQuery.cursor` = `CURSOR_MAX_LENGTH`; taslakta 512 — sapma A7-1: 100
  karakterlik çok baytlı `lower(name)` anahtarı base64'te 512'yi aşıyordu).
- **HMAC** (`node:crypto`, 32 bayt tam çıktı, `timingSafeEqual`): kurcalama, başka sıralamanın/başka
  listenin cursor'ı, başka **tenant'ın** cursor'ı (`t ≠ ctx.tenantId`) → geçersiz. Anahtar
  `HKDF(sha256, AUTH_SECRET, info='orbit-cursor-v1', 32)` — flow çerezi (`orbit-auth-flow-v1`) ve CSRF
  (`orbit-csrf-v1`) türevlerinden bağımsız; composition root üretir, modüllere `CursorCodec` olarak enjekte
  eder (testlerde sabit anahtar; in-memory dünya aynı codec'i kullanır).
- Geçersiz cursor → **422** `VALIDATION`, `details: { reason: 'CURSOR_INVALID', code: MALFORMED | BAD_SIGNATURE |
  SORT_MISMATCH | TENANT_MISMATCH | VERSION }` (katalogdaki 400 yerine — repo'da tüm girdi hataları 422,
  `parseOrThrow` ile aynı yol; yeni hata sınıfı gerekmez).
- Cursor **yetki taşımaz**: yalnızca "nereden devam" bilgisidir; tenant/yetki her istekte RLS + `authz` ile
  yeniden kurulur. `t` alanı sızıntı değil (tenant id çerezde zaten var), yanlış kullanımı erken yakalamak
  için.

### 3. Sözleşme (`@orbit/contracts`)

```ts
PageQuery = z.object({ cursor: z.string().max(CURSOR_MAX_LENGTH /* 1024 */).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).strict()
Page<T>   = { items: T[]; nextCursor: string | null }        // nextCursor null = son sayfa
```

Liste şemaları `PageQuery.extend({ status, q, … }).strict()`. Katalog: `limit` 1–200, varsayılan 50
(bugünkü `MembersListQuery.max(100)` 200'e çıkar).

### 4. Yerleşim

- `packages/core/src/algo/cursor.ts`: `createCursorCodec(key: Uint8Array)` → `{ encode({ tenantId, sort, key }),
  decode(cursor, { tenantId, sort }): Result<{ key: string[] }, CursorError> }`; saf (node:crypto HMAC
  deterministik hesap; I/O yok); girdi sınırları fonksiyonun içinde.
- `packages/contracts/src/pagination.ts`: `PageQuery`, `Page<T>`, `pageOf(rows, limit, encodeNext)` yardımcısı.
- Modül: `application/` cursor'ı çözer (`deps.cursors.decode` → 422) ve `nextCursor`'ı kurar; `infrastructure/`
  tuple `where` (`sql\`(${col1}, ${col2}) > (${k1}, ${k2})\`` — parametreli); `testing/` in-memory repo aynı
  sıralama/tuple semantiğiyle.

### 5. Bu ADR ile sayfalanan uçlar (identity) ve sıralamalar

| Uç | Sıralama (`s`) | `k` | Index |
|---|---|---|---|
| `GET /members` | `user_id:asc` (uuidv7 ≈ katılım sırası) | `[userId]` | PK `(tenant_id, user_id)` ✓ (status süzgeci: `tenant_members_by_status (tenant_id, status, user_id)` ✓) |
| `GET /groups` | `name:asc` (`lower(name)`) | `[lower(name), id]` | `groups_name (tenant_id, lower(name))` unique ✓ |
| `GET /groups/:id/members` | `user_id:asc` | `[userId]` | PK `(tenant_id, group_id, user_id)` ✓ — N+1 kalkar (tek join) |
| `GET /service-accounts` | `user_id:asc` (`users.kind='service'`) | `[userId]` | PK ✓ (kind süzgeci join'de) |

Migration gerekmez. **Sayfalanmayanlar (sınırlı):** authz `project-roles` (≤ 100), `permission-schemes`
(≤ 200), `projects/:id/roles` (ADR-0004 ertelenen perf), `me/sessions` (≤ 20), `me/api-tokens` (≤ 50).
Üye listesinde ada göre sıralama v2: `users.name` global tabloda, `(tenant_id, name, id)` index'i join'le
kurulamaz (denormalize ad ya da materialized görünüm gerektirir).

## Alternatifler

| Seçenek | Ne verir | Neden reddedildi |
|---|---|---|
| **`OFFSET`/`LIMIT`** | En basit; rastgele sayfaya atlama | O(n) tarama; ekleme/silme sırasında kayma/çift; "sayfa 1000" büyük tabloda saniyeler |
| **Ham anahtar cursor** (bugünkü `userId`) | Basit | Kurcalanabilir; sıralama değişince sessizce yanlış; çok sütunlu anahtar biçimi istemciye sızar |
| **İmzasız base64 JSON** | Opak *görünür* | Opak değildir; istemci kolayca `k`/`s` değiştirir (RLS tenant sızdırmaz ama hata/tutarsızlık) |
| **Şifreli cursor (JWE/AES-GCM)** | İçerik gizli | Gizlenecek bilgi yok (sıralama anahtarları zaten yanıt gövdesinde); HMAC daha ucuz ve yeterli |
| **Sunucu tarafı sayfa durumu** (cursor → Redis/DB'de kayıt) | Cursor küçük, iptal edilebilir | Durum, TTL, temizlik; stateless HMAC hepsini gereksiz kılar |
| **`WHERE id > $1` tek sütun** | Basit tuple | Yalnızca id sıralı listelerde çalışır; ad/tarih/rank sıralı listeler için genel çözüm gerekir — `(sortCol, id)` hepsini kapsar |

## Sonuçlar

**Olumlu**
- O(log n) sayfa; ekleme/silme sırasında kayıp/çift yok (sıralama anahtarı sabit satırlar için).
- Tek codec, tek sözleşme; M1 issue listesi / M3 board (`rank`) / M4 JQL aynı kalıbı kullanır.
- Cursor kurcalama erken ve gürültülü (422), sessiz yanlış sayfa yok.

**Olumsuz / kabul edilen riskler**
- Rastgele sayfaya atlama yok (UI "sonraki/önceki"; önceki için ters yönlü cursor v2 — `dir` alanı payload'a eklenebilir, `v` aynı).
- `AUTH_SECRET` rotasyonu tüm cursor'ları geçersiz kılar (istemci ilk sayfadan başlar; 422 açık).
- Cursor uzunluğu ~150-250 karakter (URL'de kabul edilebilir).

## Doğrulama

- **Çekirdek (unit, fast-check):** `decode(encode(x)) = x` (unicode, boş olmayan rastgele `k`); tek karakter
  değişimi / imza kırpma / başka anahtar / `s` uyuşmazlığı / `t` uyuşmazlığı / `v ≠ 1` / bozuk base64 / bozuk
  JSON / uzunluk aşımı → ilgili `CursorError.code`; `timingSafeEqual` yolu (uzunluk farkı erken çıkmaz).
- **Sayfalama (unit, in-memory repo, fast-check):** rastgele kayıt kümesi, sayfalar arasında rastgele
  ekleme/silme → sayfaların birleşimi: **çift yok**, koşu boyunca var olan her kayıt tam bir kez; `limit`
  1/200 sınırları, 201 → 422; sıralama tie-break (aynı `lower(name)` farklı id).
- **Integration (gerçek Postgres):** 250 grup (`Qa`, `qa2`, `QA10`… büyük/küçük harf karışık) sayfa sayfa =
  `ORDER BY lower(name), id` tam liste; `EXPLAIN` `groups_name` index'i (db-specialist); üye listesi `status`
  süzgeciyle keyset; `/members` eski ham cursor → 422.
- **HTTP:** `GET /members?limit=2` → `nextCursor` → ikinci sayfa; kurcalanmış cursor 422 `CURSOR_INVALID`;
  tenant B'nin cursor'ı tenant A'da 422 `TENANT_MISMATCH`.
- **Ölçüm (db-specialist raporu, eşik yok):** tek tenant'ta 50k üye seed'i, 500. sayfa keyset vs `OFFSET`
  p50/p95/p99 (≥ 3 koşu) → "Uygulama notları".

## Uygulama notları (M7-P4 Adım 2, 2026-09-16)

| Konu | Uygulama |
|---|---|
| Çekirdek | `packages/core/src/algo/cursor.ts` — `createCursorCodec(key ≥ 32 bayt)` → `encode({ tenantId, sort, key })` (geçersiz girdi `RangeError`: programlama hatası), `decode(cursor, { tenantId, sort, parts? })` → `Result<{ key }, CursorError>`; sıra: uzunluk/biçim → **imza** (sabit zamanlı) → JSON şekli (tam `v,t,s,k`) → sürüm → tenant → sıralama → arity. Sabitler: `CURSOR_MAX_LENGTH` 1024, `k` 1..3 × ≤ 200 karakter, `s` ≤ 100 |
| Sözleşme | `@orbit/contracts` `pagination.ts`: `PageQuery` (strict; `cursor ≤ CURSOR_MAX_LENGTH`, `limit` 1..200 vars. 50; girdi tipi elle `{ cursor?, limit?: number }` — zod `coerce` girdiyi `unknown` yapar), `Page<T>`, `pageOf(rows, limit, encodeNext)`, `mapPage`, `decodeCursorOrThrow(codec, cursor, scope)` → 422 `VALIDATION` `details { reason: CURSOR_INVALID, code, issues }` (`cursorInvalidError`, `parseOrThrow` emsali); `MembersListQuery = PageQuery.extend({ status, q }).strict()`; `NameSchema` kontrol karakteri reddeder (JSON'da 6 karaktere kaçar — cursor uzunluk bütçesi) |
| identity | `deps.cursors: CursorCodec` (`createIdentity` **zorunlu**); `application/pagination.ts` tipli liste kataloğu `LIST_SORTS = { members: { sort, parts: 1 }, groups: { …, parts: 2 }, … }` (`ListSpec<N>` → `CursorKey<N>` tuple; `!` yok), `cursorKeyOf` (arity codec'te + son parça **uuid** denetimi → 422 `MALFORMED`, PG `22P02`/500 değil), `nextCursorFor`, **`listPage(deps, ctx, list, query, { fetch, keyOf, toDto })`** (`limit + 1` invariant'ı tek yerde); `listMembers`/`listGroups`/`listGroupMembers`/`listServiceAccounts` → `Page<Dto>`; port: `MembersListParams.kind` (servis hesabı süzgeci SQL'de) + **`searchEmail`** (e-posta yalnızca görebilen aktör için aranır — security-auditor MEDIUM: `q` gizli e-posta için arama kehaneti olmasın; `resolveUsers` de aynı kural), `GroupsListParams.after { nameKey, id }`, `groups.listMembers(tx, groupId, { afterUserId, limit })` (tek join — N+1 kalktı); Drizzle: `(lower(name), id) > ($1, $2::uuid) ORDER BY lower(name), id`, **`nameKey` = DB'nin `lower(name)`'i** (JS `toLowerCase` ≠ PG `lower`, ör. `İ`); **cursor sınırı join sütununa da yazılır** (`users.id > $after`; listMembers'ta gm/tm/users üçü — db-specialist: planner eşitlik sınıfından `>` türetmez, merge join users indeksini baştan yürüyordu); in-memory aynı tuple semantiği (kod birimi sırası — **collation notu** aşağıda); `LIST_SORTS` public API'de değil, `@orbit/identity/testing`'den (yalnızca testler yabancı cursor üretir) |
| Composition root | `apps/api/src/identity.ts` `deriveKey(AUTH_SECRET, 'orbit-cursor-v1')` (HKDF-SHA256, 32 bayt) → `createCursorCodec`; CLI (`cli/shared.ts`) süreç-ömürlü rastgele anahtar (liste sayfalamaz); testler `@orbit/identity/testing` `createTestCursorCodec()` (sabit anahtar → cursor üretip kurcalayabilir); **eslint bariyeri**: `src/**` `@orbit/*/testing` import edemez (`eslint.config.js`, `--print-config` ile doğrulandı — Windows non-ASCII yolda yalnızca `**/…/**` desenleri eşleşir) |
| HTTP | `GET /members`, `GET /groups`, `GET /groups/:id/members`, `GET /service-accounts` → `PageQuery` (strict: bilinmeyen alan 422) → `{ items, nextCursor }`; eski ham `userId` cursor'ı 422 `MALFORMED`; `docs/api/README.md` "Sayfalama" |
| Test | core `test/unit/algo/cursor.test.ts` 25 (fast-check round-trip 300 koşu, tek karakter kurcalama property, kod matrisi, kanonik olmayan imza, sınırlar, kontrol karakteri bütçesi) · contracts `pagination.test.ts` 15 + `identity-schemas` (+2) · identity unit `pagination.test.ts` 51 (4 fast-check property: sayfalar arası ekleme/silme → çift yok/kayıp yok; `(lower(name), id)` tie-break; 16 hücrelik cursor kapsam matrisi; N+1 sayacı — `groups.listMembers` 1 çağrı; e-posta kehaneti; uuid parça) · api unit `pagination-http.test.ts` 24 (4 uçta `{items,nextCursor}`, URL-encode yürüyüş, 422 gövdesi, strict `offset` 422, `no-store`) · identity integration `pagination.test.ts` #14–#17 (250 grup karışık harf/`ü`/`ç` = `ORDER BY lower(name), id`; `status`/`q` + cursor; admin olmayan `q=@domain` → 0; eski cursor/tenant B/başka liste → kod; grup üyeleri tek join; servis hesabı `kind` süzgeci) + ölçüm (`ORBIT_MEASURE=1`) · api integration `http.test.ts` (HTTP cursor + kurcalama 422) |
| **Ölçüm** (Windows dev, Docker PG 16, 50k üye tek tenant + 50k users, cache sıcak; 500. sayfa = `OFFSET 24950`, 51 satır; ısınma 1 + **100 koşu**; **eşik yok**) | **Sorgu-yalın** (EXPLAIN ANALYZE, tek koşu): keyset `Execution 0,07 ms`, **9 buffer** — `tenant_members_pkey` `(tenant_id, user_id > cursor)` 51 satır + `users_pkey` `(id > cursor)` 51 satır; OFFSET `Execution 7,45 ms`, 893 buffer, 25 001 satır iki tarafta (≈ 100×). **Uçtan uca** (istemci, `db.tenant()` tx = BEGIN + set_config + sorgu + COMMIT; taban `SELECT 1` p50 1,87 · p95 2,90 · p99 3,55 ms): keyset p50 **4,03** · p95 4,93 · p99 9,10 · max 11,34 ms — OFFSET p50 **11,22** · p95 12,61 · p99 12,70 · max 14,66 ms (2,8×; sabit maliyet ≈ 2 ms her kolda). **Fix öncesi** (db-specialist bulgusu): planner `users_pkey` ile *merge join* seçiyor, `u.id = tm.user_id AND tm.user_id > X`'ten `u.id > X` **türetilmediği** için users indeksini global baştan cursor'a kadar yürüyordu (25 001 satır / 460 buffer / 1,9 ms; sayfa derinliğiyle büyür, çok tenantlı `users`'ta tenant'tan bağımsız) → sınır join sütununa da yazıldı (yukarıda). db-specialist notları: (1) `q` (ILIKE) yolu index'siz, maliyet ∝ global `users` — admin listesi için kabul; M1/M4 (assignee seçici, JQL) kararı: `pg_trgm` GIN ya da tenant-scoped denormalize `search_text`; (2) ilk sayfa (cursor'suz) merge join kalıntısı yalnızca baskın/geç açılmış çok büyük tenant'ta (ölçüldü: 7 buffer / 1 ms) — `pg_stat_statements` ile izle; (3) `groups.list` satır karşılaştırması `groups_name` üzerinde `lower(name) >= $1` index koşulu + Incremental Sort, ≤ 500 grup — `OR` biçimi gereksiz ve daha kötü, `id` tie-break gereksiz ama zararsız (sözleşme tekdüze) |
| Sapmalar (plan §9) | **A7-1** `CURSOR_MAX_LENGTH` 512 → **1024** (100 karakterlik BMP-üst/3-baytlık grup adında `lower(name)` anahtarı base64'te 512'yi aşıyordu: en kötü ≈ 592) · **A7-2** `s` liste-nitelikli (`members:user_id:asc`, `groups:name:asc`, `group_members:user_id:asc`, `service_accounts:user_id:asc`) — "başka listenin cursor'ı geçersiz" garantisi ancak böyle sağlanır (grup üyeleri cursor'ı `groupId`'ye bağlı değil: A grubunun cursor'ı B'de yalnızca "bu user_id'den sonrası"nı atlatır, bilgi kazancı yok — kabul) · **A7-3** imza karşılaştırması kanonik base64url **metni** üzerinden (property bulgusu: bayt karşılaştırması son karakterin dolgu bitlerinde kanonik olmayan kodlamayı kabul ediyordu — sahtecilik değil, "tek karakter → BAD_SIGNATURE" garantisi) · **A7-4** `decode` isteğe bağlı `parts` (beklenen `k` arity; uyuşmazlık `MALFORMED`) · **A7-5** 422 köprüsü (`decodeCursorOrThrow`) contracts'ta (her modül aynı gövdeyi üretsin) · **A7-6** `nameKey` DB'den · **A7-7** cursor sınırı join sütununa da (yukarıda) · **A7-8** `SORT_MISMATCH` mesajı sabit (imzalı da olsa payload yankılanmaz) |
| Açık / v2 | **Collation** (architect-reviewer MINOR): `ORDER BY lower(name)` ve `groups_name` indeksi sütunun varsayılan collation'ını kullanır; compose `postgres:16-alpine` (musl) bayt sırası = in-memory fake'in kod birimi sırası, glibc/ICU (`en_US.UTF-8`) üretimde dilsel sıra (boşluk/tire/rakam ağırlıkları farklı; glibc sürüm değişiminde index bozulma riski). Keyset her ortamda kendi içinde doğru; "fake ile aynı semantik" iddiası yalnızca ASCII harf/rakam için geçerli. **Karar (2026-09-18): B — belge notu**; (A) `groups_name ON (tenant_id, (lower(name) COLLATE "C"))` migration'ı + Drizzle `COLLATE "C"` seçeneği M1 issue listelerinde (`summary`/`key` sıralaması) yeniden değerlendirilir; prod PG collation'ı deploy kontrol listesinde sabitlenir · Ters yön (`dir`) cursor · üye listesinde ada göre sıralama (denormalize ad) · issue listeleri (M1) ve JQL (M4) aynı codec'i ve `listPage` kalıbını kullanır |
