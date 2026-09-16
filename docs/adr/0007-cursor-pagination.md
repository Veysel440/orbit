# ADR-0007: Liste uçlarında keyset (cursor) pagination — HMAC imzalı opak cursor

- **Durum:** Taslak (M7-P4 Adım 0, 2026-09-16; onay bekliyor) — katalog maddesi **A7**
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
payload = { v: 1, t: <tenantId>, s: "<sort id>", k: [<string>, …] }   // ör. s: "name:asc", k: ["qa", "0192…"]
```

- `k` 1..3 string (tarih ISO-8601 UTC, uuid, `rank` metni, `lower(name)`); her eleman ≤ 200 karakter; tüm
  cursor ≤ 512 karakter (`PageQuery.cursor`).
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
PageQuery = z.object({ cursor: z.string().max(512).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) })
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
