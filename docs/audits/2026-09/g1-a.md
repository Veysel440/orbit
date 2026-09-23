<!-- docs/audits/2026-09-baseline.md'den bölündü (2026-09-23); gövde satırları değiştirilmedi, yalnızca BL-162 satırına tarihli K-46 notu eklendi. -->

> Tur kaydı — **tarihsel**. Tablolardaki `durum` sütunu 2026-09-23 bölmesinde dondu; güncel durum
> yalnızca [`../2026-09-baseline.md` durum tablosunda](../2026-09-baseline.md#durum-tablosu).

### G1-a — Güvenlik, karar gerektirmeyen kod (2026-09-20)

Kapsam: **BL-43** · **BL-44 + BL-07** · **BL-01 ailesi** (BL-01/20/21/71 + BL-04) · **BL-125** · **BL-142/143**; yan
kazanım BL-67 (kaynak yarısı). Akış: bulgu başına test-architect KIRMIZI test (kaynak koda dokunmadan; BL-43 6 payload +
property + HTTP, BL-44/07 21 + 11 + int + HTTP, BL-01 ailesi 45, BL-125 30) → düzeltme → yeşil → sonraki; sonda
`/review staged` (üç ajan, CBM graf yolu: `detect_changes` 37 dosya / 230 seed / 179 etkilenen sembol, 6 modül) +
`pnpm typecheck && lint && format:check && test && test:int` (unit 1 180 · int 294, hepsi yeşil).

| Bulgu | Düzeltme | Kanıt (test) | Not |
|---|---|---|---|
| BL-43 | `sanitizeReturnTo` normalize pathname `//` → `/`; `joinWebUrl` origin sabit + son kontrol | `domain.test.ts` 6 payload + property (seed 43) · `pipeline.test.ts` callback `Location = WEB_URL/` | Ek: `/.//` → `new URL('//')` `TypeError` → callback 500 (aynı kök) |
| BL-44 + BL-07 | contracts `AvatarUrlSchema` (`https?`, ≤ 2048, kimlik bilgisi yok); identity `normalizeLoginClaims` `finalizeLogin` girişinde | contracts 21 · `login.test.ts` 11 · int `#13` (gerçek adaptör) · HTTP 422 | Sapma: adaptörde `parse` yerine application tek nokta (BL-09 yönü) |
| BL-01 + BL-04 + BL-21 | `serializeError` (params/iç içe sır maskesi, `params:` satırı), `*.*.k` kaldırıldı, 7 anahtar, kaynak tarama son-ek duyarlı | logging 52 (15 yeni) · api `request-logging` 3 sink · worker int DLQ | Ölçüm: 25–26 → 19,8–20 µs/satır (jokersiz 1,6); `serializeError` 3,7 µs/çağrı (std 1,1) — kalan `*.k` maliyeti [karar gerekli] |
| BL-20 | `toJSON` 5xx maskesi (`exposesMessage`), `toAppError` ham mesaj yalnızca `cause`, `describeError` → DLQ `error`/`lastError` | core 19 (+2 property) · worker int `consumer`/`relay` sözleşme güncellendi | DLQ `error` biçimi: `INTERNAL (DrizzleQueryError ← PostgresError 57014)` |
| BL-71 | `completeLogin` yalnızca `{ tenantId, name, code?, error? }` loglar | `login.test.ts` 2 (kayıt tutan logger) | — |
| BL-125 | `isTrustProxyItem` önek ≥ 1 | `config.test.ts` 30 · `rate-limit.test.ts` 2 (proxy-addr `/0` boot `TypeError` belgesi) | Etki LOW'a indi: proxy-addr `/0`'ı zaten reddediyordu (fail-closed) |
| BL-142/143 | `pnpm.overrides` postcss `^8.5.23`, `@esbuild-kit/core-utils>esbuild ^0.25.0`; CI audit adımı | `pnpm audit --prod --audit-level=high` / `--dev` 0 advisory; web build + `db:generate` yeşil | — |

**`/review staged` (üç ajan, graf yolu — 2026-09-20):** architect **GEÇTİ** (BLOCKER 0 · MAJOR 0 · MINOR 6; katman
7/7, modül sınırı çapraz 0 · pozitif 701) · security **GEÇTİ** (CRITICAL 0 · HIGH 0 · MEDIUM 0 · LOW 7; 9 BL "kapandı",
sıfır-kontrol 8/8; BL-43 ek vektörler `\t`, `%2f%2f`, `%5c%5c`, `?//`, `#//`, `javascript:` doğrulandı; zod `z.url`
protokol `://` zorunlu → `https:evil` red) · db-specialist **GEÇTİ** (Yüksek 0 · Orta 1 [BL-04 devamı, karar] · Düşük 4;
ölçüm: satır 25–31 µs vs eski 39–41 µs; `serializeError` 2 param 4,4 µs / 501 param 61 µs / 8 halka 41 µs; 503 WARN
satırı tam pino 41 → 51 µs; `normalizeLoginClaims` 1,8 µs/login; unit shuffle logging/core/identity yeşil).
**Tur kararı: KAPI GEÇ.** Review'da aynı turda kapatılanlar: security LOW-1 (test dosyalarında literal kontrol
baytı — `\u0001` kaçışlı + `packages/core/test/unit/source-hygiene.test.ts` apps/packages/docs bayt taraması; audit
belgesine sızan 3 baytı da yakaladı → **BL-67 tamamen kapandı**), LOW-2 (adaptör userinfo `debug({ err })` →
`idpFailureFields`; `application/auth/idp-failure.ts` ortak), LOW-3 (`serializeError`: Postgres `detail/internal_query/
where` her derinlikte, anahtar eşleşmesi büyük/küçük harf duyarsız, `toJSON` çıktısı üzerinden maske); architect
MINOR-4 kısmen (cast, `HEADER_KEYS ⊆ SECRET_KEYS` kilidi), MINOR-5 (poison yolu DLQ `error` = `describeError`),
MINOR-6 (`RETURN_TO_MAX` tek sabit); db-specialist `maskTree` düğüm bütçesi (2 000 → `[Truncated]`); ADR-0005 E4
kapsam notu + ADR-0003 DLQ `error` sözleşmesi yazıldı. Commit'ler: `28e2a77` fix(identity) · `13f484c` fix(logging,core) · `7067989` fix(api) · `ce3b8ad` build (audit kaydı ayrı `docs(audit)` commit'inde).

**Review'dan açılan yeni kalemler (G1-b/c adayı):**

| ID | ciddiyet | kaynak | bulgu | öneri | durum |
|---|---|---|---|---|---|
| BL-158 | LOW [karar gerekli] | security LOW-4 | `subject`/`issuer` claim uzunluk sınırı yok (`openid-client-adapter.ts:96`, `login-claims.ts`); `user_identities.subject text` + UNIQUE → 2,7 KB üstü `sub` 54000 → 500 (BL-03 sınıfı); OIDC Core `sub` ≤ 255 | `normalizeLoginClaims` girişinde `subject` 1..255 / `issuer` ≤ 2048 dışı → `OidcExchangeError` (IDP_ERROR); kırpma yok | açık |
| BL-159 | LOW [karar gerekli] | security LOW-5 | `TRUST_PROXY` geniş ama geçerli önekler (`0.0.0.0/1`, `::/1`, `/7`) prod'da kabul — "true ve /0 reddedildi" hatasını okuyan operatörün üçüncü denemesi | `refineProduction`: `0.0.0.0`/`::` tabanı ya da önek < 8 (v4) / < 32 (v6) → red; config testi | açık |
| BL-160 | LOW [karar gerekli] | security LOW-7 | `NameSchema` yalnızca `\p{Cc}` reddeder; bidi override (U+202E), izolatlar (U+2066–2069), zero-width (U+200B/E/F, U+FEFF) geçer → görünen ad sahteciliği (HTTP ve IdP yolu aynı şema) | `[\p{Cc}\u202A-\u202E\u2066-\u2069\u200B\u200E\u200F\uFEFF]` reddi (ZWJ/ZWNJ serbest); contracts testi | açık |
| BL-161 | MINOR | architect MINOR-1 | 5xx maskesi iki yerde iki metin: core `toJSON` `'Internal error'` ↔ `error-mapper.ts:35-41,64-68` `'Internal Server Error'`; mapper `toJSON`'ı yalnızca < 500 dalında kullanıyor → iki doğruluk kaynağı | mapper gövdeyi `mapped.toJSON()`/`toAppError(error).toJSON()` ile üretsin (`INTERNAL_ERROR_MESSAGE` tek yer); kaynak-tarama: `apps/**/src` içinde literal yok; HTTP gövde metni değişir (`error-mapper.test.ts:116`) → karar | açık |
| BL-162 | MINOR / LOW [karar gerekli] | architect MINOR-2 + security LOW-6 (BL-01 sink 7) | `cli/shared.ts` `cliLog` yalnızca `err`'i maskeler (redact yolları yok), `fail()` ham `error.message` (Drizzle `params:` → terminal/CI logu); `packages/db/src/cli/shared.ts:63` aynı | `cliLog = createLogger({ name: 'api-cli', destination: sync stdout })`; `fail()` → `describeError(error)` (+ `ORBIT_CLI_VERBOSE` ile `serializeError`); unit — **2026-09-23 K-46:** değişken adı `ORBIT_CLI_DEBUG=1`, tam hata yalnızca stderr'e; varsayılan maskeli (BL-01 sink 7 "kabul" notu geri alındı) | açık |
| BL-163 | MINOR | architect MINOR-3 | Test altyapısı tekrarı: kayıt tutan logger ×2 (`identity/test/unit/helpers.ts` ≈ `authz/test/unit/helpers.ts`), pino satır yakalayıcı ×2 (`logging/test/unit/capture.ts` ≈ `api/test/unit/request-logging.test.ts`) | `@orbit/core/testing` `createRecordingLogger`; `@orbit/logging` `./testing` girişi `captureLogger()` | açık |
| BL-164 | MINOR | architect MINOR-4 (kalan) | `packages/logging/src/index.ts` üç değişim nedeni (anahtar kataloğu/redact yolları · serializer algoritması · pino kurulumu), ~270 satır | `redact.ts` + `serializers.ts` + `index.ts` bölmesi; BL-04 devamıyla birlikte | açık |
| BL-165 | Orta [karar gerekli] | db-specialist Orta (BL-04 devamı) | Kalan satır maliyetinin ~%85'i 23 `*.k` jokeri (fast-redact her literal anahtar grubuna katlar + `wildcardFirstSym`); prototip E′ = 6 sabit + 23 üst düzey `k` + `formatters.log` sığ maske (üst + 1 seviye + `headers`) → 3,8–5,1 µs/satır (6–8×) | Ayrı küçük PR: 1 kaynak + 2 test + ADR-0005 E4 notu; riskler: `formatters.bindings` yalnızca kök bindings (child `.child({ctx:{token}})` maskelenmez → kaynak tarama/not), `formatters.log` serializer'lardan önce (`req`/`res`/`err` atlanır), `redact.test.ts` BL-04 testi güncellenir | açık |
| BL-166 | Düşük [karar gerekli] | db-specialist (CI) | `pnpm audit` registry'ye ağ çağrısı → registry kesintisinde CI kapısı kırmızı (erişilebilirlik); `--ignore-registry-errors` kapıyı sessizleştirir | Kabul (yeniden koş) ya da `continue-on-error` + ayrı zorunlu kontrol; security kararı | açık |

Notlar: `describeError` ham hatada 9–13 µs (`toAppError` `InternalError` inşası, stack yakalama), AppError'da 0,3 µs
— retry döngüsünde ihmal edilebilir (≥ 200 ms backoff); `serializeError` params'lı derin zincirde O(n²)
(`scrubParamsText` düzleştirilmiş metinde split/join; 64 halka 1,7 ms) — kabul bütçesi *rapor*: 2 param ≤ 10 µs ·
500 param ≤ 100 µs · 8 halka ≤ 50 µs (ölçüm 4,4 / 61 / 41); istenirse `paramTexts` tekilleştirme. `apps/worker`
`authz-invalidation.test.ts #6` shuffle bağımlılığı (BL-153) dokunulmadı. `.drizzle/0000_*.sql` (override sonrası
`db:generate`) 15 tablo = 0001–0003 ile uyumlu (gitignore).
