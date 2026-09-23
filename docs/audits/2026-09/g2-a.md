<!-- docs/audits/2026-09-baseline.md'den bölündü (2026-09-23); gövde satırları değiştirilmedi. -->

> Tur kaydı — **tarihsel**. Tablolardaki `durum` sütunu 2026-09-23 bölmesinde dondu; güncel durum
> yalnızca [`../2026-09-baseline.md` durum tablosunda](../2026-09-baseline.md#durum-tablosu).

### G2-a — Veri bütünlüğü / DB (2026-09-23)

Kapsam: **BL-03** · **BL-05 + BL-50** · **BL-49** · **BL-48**; kullanıcı kararlarıyla eklenen **BL-168/169/170**;
yan kazanım BL-26 (gerçek migration round-trip testi) ve BL-167. Akış: db-specialist **ölçümü** (bench DB, `orbit_dev`
korunarak) → test-architect **kırmızı testleri** (22 + 4 typecheck; BL-168 için ayrıca 10) → migration → repository →
application/job → yeşil → `/review staged` (üç ajan) → kullanıcı kararları → ikinci `/review staged` → tam doğrulama.
Kapanış: `pnpm typecheck && lint && format:check && test && test:int` — unit **1 250**, int **326**, hepsi yeşil;
`pnpm db:migrate down 3 → up` round-trip ve `pnpm db:check-rls` dev DB'de temiz.

Üç yeni migration: `0004_permission_grants_condition_hash.sql` (transactional, `lock_timeout`, CHECK son hattı),
`0005_churn_reloptions.sql` (transactional), `0006_sessions_by_revoked.sql` (`-- transaction: false`, CIC, tek ifade).

| Bulgu | Düzeltme | Ölçüm (önce → sonra) |
|---|---|---|
| BL-03 | generated hash sütunu + UNIQUE aynı adla hash'e; `insertIfAbsent` hedefi `conditionHash`; 54000/23514 → 422 | sözleşme tavanı 500 → kabul; index 730 B koşulda 6 264 → 808 kB |
| BL-05 | outbox autovacuum 0.01/1000/0.02 + cost_delay 1 (**fillfactor yok**) | claim 1,60–2,02 ms / 836 buf → 0,48 ms / 540 buf; VACUUM 13,1 → 9,7 s |
| BL-50 | sessions ff=90 + autovacuum, api_tokens ff=90 | `sessions.touch` HOT %0 → %99,9 (uygulanmışta %94,3), WAL −%60 |
| BL-49 | `sessions_by_revoked` (CIC) + `purgeBatch` + job'da tur başına tx | revoked dalı 4 671 buf / 21,1 ms → 226 buf / **0,40 ms** |
| BL-48 | `listForUser` `revoked_at IS NULL` | 515 → 4 buffer, 1,45 → 0,155 ms; 4 950 DTO → 0 |
| BL-168 | contracts `CONDITION_MAX_BYTES` 16 KiB + `CONDITION_MAX_DEPTH` 4 + `details.reason`; DB CHECK 24 KiB | zarf ~49 KB → 16 KiB (3×); en kötü scheme yükü 49 → 16 MB |
| BL-169 | md5 → sha256 (`bytea`), escape-güvenli ifade | boyut değişmedi (33 B varlena); hesap +0,03 µs (tipik koşul) |
| BL-170 | `ApiTokenDto.revokedAt` kaldırıldı | — |

**`/review staged` — birinci tur:** architect **GEÇTİ** (MAJOR 4 · MINOR 7) · security **GEÇTİ** (MEDIUM 1 · LOW 6) ·
db-specialist **GEÇTİ** (Orta 3 · Düşük 9). Kapatılanlar: `batchSize: 0` sonsuz döngüsü (guard `domain/session.ts`,
iki implementasyon ortak), **döngünün job'a taşınması** (`purgeBatch` + tur başına tx), `rowCountOf` sessiz 0 →
`InternalError`, reloption assert'leri, migration hijyeni. MAJOR-3 (expand→contract) bilinçli sapma olarak
belgelendi; MAJOR-4 (BL-56) kullanıcı kararıyla G2-b'de.

**`/review staged` — ikinci tur (kullanıcı kararları sonrası):** architect **GEÇTİ** (MAJOR 2 · MINOR 8) · security
**GEÇTİ** (MEDIUM 2 · LOW 5) · db-specialist **DURDU → çözüldü** (1 Yüksek). **Tur kararı: KAPI GEÇ.**
db-specialist'in Yüksek bulgusu turun en önemli kazancı: `sha256(condition::text::bytea)` ifadesi, `text→bytea`
cast'i `pg_cast`'te olmadığı için **I/O cast**'e düşüyordu (`byteain` metni bytea-escape formatı sanıp ayrıştırır) →
`jsonb::text`'in ürettiği ters bölülü kaçışlarda **22P02 → 500** ve mevcut veride kaçışlı satır varsa 0004 hiç
uygulanamıyordu. İfade `sha256(replace(condition::text, chr(92), chr(92) || chr(92))::bytea)` olarak düzeltildi
(çıktı `convert_to` sürümüyle 7 vakada bayt bayt aynı) ve 8 kaçış/hash regresyon testi eklendi. Ayrıca kapatıldı:
`Buffer` → `TextEncoder` (contracts ileride tarayıcı paketine giriyor), `ValidationReason` tipi, `23514` eşlemesi,
`ApiTokenDto` anahtar kümesi pini, hatalı kaçış test vakası (backslash sanılan değer backspace'ti),
`domain/session.ts` yorumunun diyakritikleri.

Commit'ler: `958b7e4` feat(db) · `c03f7a9` fix(identity) · `a0913b4` fix(authz) (audit kaydı ayrı `docs(audit)` commit'inde).

### G2-a review'undan açılan kalemler

| ID | ciddiyet | kaynak | bulgu | öneri | durum |
|---|---|---|---|---|---|
| BL-167 | Düşük (flaky) | ana ajan | `commands.test.ts` api-token testi ~%2 kırmızıya dönüyordu: secret base64url olduğu için `_` içerebiliyor, `split('_')[2]` tek harfe düşünce 64 karakterlik hash'te bulunuyordu. **Üretim kodu doğruydu** (`domain/credentials.ts:74-83` `indexOf('_')` + `slice`; `SECRET_RE` `_` kabul eder) → token doğrulama etkilenmedi | `split('_').slice(2).join('_')` + uzunluk assert'i | **kapatıldı** 2026-09-23 (G2-a; 8/8 yeşil) |
| BL-171 | Düşük | db-specialist | `migrateUp` tx-dışı yolu (CIC) çağıranın `Sql`'inin `max: 1` olmasına bağlı; havuz büyürse session advisory lock başka bağlantıda kalır ve sızar | `runStatements` içinde `sql.reserve()` ya da boot assert + doc (BL-24 ile aynı kök) | açık |
| BL-172 | Düşük | db-specialist | 0004'ün tek yönlü `down`'ı testle sabitlenmemiş (round-trip boş DB'de koşuyor) | round-trip DB'sine tavan koşullu bir grant yazıp `migrateDown`'ın 54000 ile reddini pinle | açık |
| BL-173 | Düşük | db-specialist | purge döngüsünde `FOR UPDATE SKIP LOCKED` yok; iki koşu çakışırsa ikincisi bekler (bugün BullMQ tek koşu) | port doc'una "tek koşu varsayımı" ya da `SKIP LOCKED` | açık |
| BL-174 | Düşük (bilgi) | db-specialist | `permission_grants` index/heap oranı 2,9×; 0004 satır genişliğini +33 bayt büyüttü | grant sayısı büyürse hash'i 16 bayta indir; şimdi ADR notu yeterli | açık |
| BL-175 | Orta [karar gerekli] | security final MEDIUM-1 | BL-168 grant BAŞINA tavanı koydu; **toplam** yük sınırsız: 16 KiB × `MAX_GRANTS_PER_SCHEME` 1000 = 16 MB/scheme ve bu dört sink'e kopyalanıyor — L2 (rate limiter ile paylaşımlı Redis → `auth` fail-closed 429), L1 (giriş sayısı tavanlı, bayt değil), `authz.changed` outbox payload'ı (relay tick'i 500 satır claim eder), `GET /permission-schemes/:id` yanıtı | `domain/scheme.ts` `assertSchemeConditionBudget` (scheme başına toplam bayt; `add`/`replace`/`copyFrom`) + `effective-loader.writeL2` girdi tavanı (DB fallback fail-safe) | açık |
| BL-176 | Orta | security final MEDIUM-2 | Kontrol karakteri / eşsiz surrogate: koşul değeri (`authz.ts` `in`) ve `DescriptionSchema` bunları kabul ediyor → jsonb'de **22P05**, text'te **22021**, ikisi de eşlenmemiş → **500** (`NameSchema` kontrol karakteri reddiyle korunuyor, bu ikisi dışarıda) | contracts'a `safeText()` (kontrol karakteri + `isWellFormed()`), `DescriptionSchema` ve koşul değerlerine uygula; kırmızı test önce | açık |
| BL-177 | Düşük | security final LOW-1 | `0004` uygulandıktan SONRA düzenlendi (md5 → sha256 → escape düzeltmesi); runner dosya checksum'u tutmuyor → eski sürümü uygulamış bir DB `pnpm db:migrate` ile güncellenmez, sessizce farklı davranır | Bu turda dev DB `down 3 → up` ile eşitlendi, `orbit_test*` her koşuda yeniden yaratılıyor; kalıcı çözüm runner'a migration sha256'sı (BL-171 ailesi) | açık |
| BL-178 | Düşük | architect final MINOR-1/3 | İki tavan (contracts 16 KiB, DB 24 KiB) dört yerde elle yazılı, ilişkiyi (`db ≥ contracts + jsonb payı`) doğrulayan test yok; `CONDITION_MAX_DEPTH` dalı bugünkü şema şekliyle **ulaşılamaz** (savunma katmanı olarak bırakıldı) | BL-13'ün `contract-sync.test.ts`'ine tavan ilişkisini ekle | açık |
| BL-179 | Düşük | architect final MINOR-4/5/8 | `SESSION_PURGE_MAX_ROUNDS` emniyet valfi test edilemiyor (sabit, seçenek değil); `assertPurgeBatchSize` yalnızca repository'de ve operatör hatası için `ValidationError` fırlatıyor; authz `listForScheme` `select()` yıldızı üretilmiş `condition_hash`'i de çekiyor | `PurgeSessionsOptions.maxRounds`, job girişinde guard, açık sütun listesi | açık |

Notlar: db-specialist'in "`listForUser` sınırsız" kalemi **bulgu değil** — `createApiToken` yolunda
`API_TOKEN_LIMIT_PER_USER = 50` aktif token tavanı var, liste bununla sınırlı. BL-56 (üç `pg-errors` kopyası) bu
turda kullanıcı kararıyla **ertelendi** (G2-b); iki kopya artık birebir değil (`foreignKeyAsConflict` yalnızca
authz'de) → birleştirme "kopyayı sil" değil "iki sözleşmeyi uzlaştır" işi. `orbit_dev` 0006'da.
