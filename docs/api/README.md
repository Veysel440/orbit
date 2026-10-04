# docs/api

`openapi.json` üretilen dosyadır (zod-openapi); elle düzenlenmez. `pnpm --filter @orbit/api openapi`
komutu ile üretilir (Faz 1'de eklenir) ve contract test'te snapshot olarak karşılaştırılır.

## Hata gövdesi

Tüm hatalar `{ "error": { "code", "message", "details?", "requestId" } }` biçimindedir
(`apps/api/src/plugins/error-mapper.ts`); `code` → HTTP: `UNAUTHORIZED` 401 · `FORBIDDEN` 403 ·
`NOT_FOUND` 404 · `CONFLICT` 409 · `VALIDATION` 422 (Fastify şema hatası 400) · `PAYLOAD_TOO_LARGE` 413 ·
`RATE_LIMITED` 429 · `UNAVAILABLE` 503 · `INTERNAL` 500. Her yanıt `x-request-id` (uuidv7) taşır.

**503 `UNAVAILABLE`** (M7-P4 E6): `details.reason = TIMEOUT` — sorgu `statement_timeout`'a takıldı, işlem **geri
alındı**, `Retry-After: 1` → her istek (mutasyon dahil) tekrar edilebilir; `details.reason = RETRY` (A5b, BL-190) —
eşzamanlı bir işlemle kilit döngüsü (deadlock, SQLSTATE 40P01) ya da serialization çakışması (40001), işlem **geri
alındı**, `Retry-After: 1` → her istek tekrar edilebilir (**sözleşme değişikliği:** bu durum önce modül yollarında
**409** `CONFLICT` + `details.reason = RETRY`, diğer yollarda **500** `INTERNAL` dönüyordu; artık her yolda 503 — 409
`RETRY` kaldırıldı); `details.reason = CONNECTION` — DB bağlantısı koptu, sonuç **belirsiz** (COMMIT anında olabilir),
`Retry-After: 2` → yalnızca idempotent istekler (GET/HEAD) tekrar edilmeli, mutasyonlar önce durumu okumalı.
`Retry-After` CORS altında tarayıcıdan okunabilir (`Access-Control-Expose-Headers`). İstemci kuralı: `RETRY`/`TIMEOUT`
tekrarı **sınırlı** (ör. en çok 3) ve `Retry-After`'a rastgele gecikme (jitter) eklenerek yapılır — aynı döngüdeki iki
istemci eşzamanlı tekrarlayıp yeniden çakışmasın. Sunucu tarafı otomatik tekrar yok (BG-49, M1).

**413 `PAYLOAD_TOO_LARGE`** (A5b, BL-140; K-34): gövde route sınırını aştı →
`{ error: { code: 'PAYLOAD_TOO_LARGE', message, details: { limitBytes }, requestId } }` (`limitBytes` = o route'un fiili
sınırı; önce `VALIDATION` dönüyordu). Sınırlar: **256 KiB** (global); **512 KiB** yalnızca toplu değiştirme uçlarında —
`PUT /permission-schemes/:schemeId/grants` (≤ 1000 grant, koşul bütçesi dahil en büyük kompakt gövde ≈ 387 KiB),
`PUT /projects/:projectIdOrKey/roles/:roleId/actors` (5000 aktör ≈ 298 KiB), `PUT /groups/:id/members` (10 000 üye
≈ 381 KiB). Sınır teldeki bayttır: gövdeyi **kompakt JSON** gönderin (girinti ya da `\uXXXX` kaçışı en büyük meşru gövdeyi
sınırın üstüne çıkarabilir); 413 alan istemci gövdeyi böler (ör. `POST …/grants` ile parça parça). Kimlik doğrulama gövde
okunmadan önce çalışır: kimliksiz istek gövde boyutundan bağımsız **401** alır.

**Metin alanları (A6a; BL-176, BL-160/K-44, BL-195 — sözleşme değişikliği):** aşağıdaki karakterler artık **422**
`VALIDATION` alır. Önce NUL ve eşsiz surrogate Postgres'te (`text` 22021, `jsonb` 22P05/22P02) **500** `INTERNAL`
veriyordu; bidi/zero-width karakterli adlar kabul ediliyordu.
- **Adlar** (tenant, üye daveti, profil, grup, rol, permission scheme, API token, servis hesabı): tüm kontrol karakterleri
  (U+0000–001F, U+007F–009F), eşsiz surrogate, bidi gömme/override/izolat (U+202A–202E, U+2066–2069), U+200B, U+200E,
  U+200F, U+FEFF. ZWJ (U+200D) ve ZWNJ (U+200C) serbest (emoji dizileri, Farsça). IdP `name` claim'i reddedilmez, düşer
  (giriş başarılı; yeni kullanıcının adı e-postanın yerel kısmından türetilir, mevcut ad değişmez).
- **Açıklamalar** (rol, scheme, grup): sekme, satır sonu (`LF`, `CR`) serbest; diğer kontrol karakterleri ve eşsiz
  surrogate ret. Bidi/zero-width açıklamada serbest.
- **Tek satırlı metin:** grant koşulu `in` değerleri, `PATCH /me` `locale`/`timezone`, `PATCH /tenant`
  `settings.locale`/`settings.timezone`, `GET /members?q=`, `:projectIdOrKey` yol parametresi (önce 404) — tüm kontrol
  karakterleri ve eşsiz surrogate ret.
- **IdP kimlik anahtarı** (`sub`, `iss`): kontrol karakteri / eşsiz surrogate içeren claim girişi `IDP_ERROR` ile reddeder
  (önce NUL 500 veriyordu; eşsiz surrogate iki farklı `sub` değerini aynı kimliğe düşürebiliyordu).

**UUID'ler (A6a; BG-39, BG-29):** yol parametrelerindeki ve gövdelerdeki uuid'ler harf duyarsız kabul edilir ve sınırda
**küçük harfe** çevrilir; yanıtlar ve event payload'ları her zaman küçük harf taşır. Sonuç: aynı id'nin harf varyantı ayrı
değer sayılmaz — `PUT /groups/:id/members` ve `PUT /projects/:projectIdOrKey/roles/:roleId/actors` mevcut üyeyi/aktörü
BÜYÜK harfle alınca no-op (önce sahte `added` + `removed` ve event), `PUT …/grants` mevcut grant'i silip yeniden eklemez
(grant id'si korunur), `POST /groups/:id/members` mevcut üyenin harf varyantında **409**, `DELETE /groups/:id/members/:userId`
BÜYÜK harfle **204** (önce 404).

## Rate limit (M7-P4, [ADR-0006](../adr/0006-rate-limiting-gcra.md))

GCRA (burst + sürdürülebilir hız; Redis'te paylaşılan durum). Her sınırlı yanıt şu başlıkları taşır:
`RateLimit-Limit` (dakika başına), `RateLimit-Remaining` (şu an art arda geçebilecek istek),
`RateLimit-Reset` (kovanın tamamen boşalmasına kalan sn), `RateLimit-Policy` (`<dk>;w=60;burst=<b>`).
Aşımda **429** `RATE_LIMITED` + `Retry-After` (sn, kesin) ve `details: { group, scope, retryAfterMs }`.

| Grup | Varsayılan (env `RATE_LIMIT_<GRUP>=<dk>:<burst>`) | Anahtar (`scope`) | Uçlar |
|---|---|---|---|
| `auth` | 5/dk, burst 5 | `ip` (public) · `actor` (token üretimi) | `/auth/oidc/*`, `/auth/dev/login`; `POST /me/api-tokens`, `POST /service-accounts/:id/api-tokens` |
| `read` | 600/dk, burst 100 | `actor` | tüm `GET`/`HEAD` |
| `write` | 120/dk, burst 30 | `actor` | diğer mutasyonlar (`PATCH /me`, `POST /auth/logout`, `DELETE /me/sessions*`, …) |
| `admin` | 60/dk, burst 20 | `actor` | tenant-admin / `project.admin` yazma uçları (üye/grup/servis hesabı/rol/scheme/grant/atama) |
| tenant toplamı | 3000/dk, burst 500 (`RATE_LIMIT_TENANT`) | `tenant` | kimlikli her istek (ikinci anahtar) |

`actor` anahtarı **kullanıcı × kimlik türü**dür (A5b, BG-48): çerez oturumu ve API token'lar **ayrı** kovalardır
(sızan bir token sahibinin çerezli isteklerini — token iptali dahil — 429'a düşüremez), kullanıcının **tüm** token'ları
tek kova paylaşır (token basarak limit çoğaltılamaz; kullanıcı başına çarpan ≤ 2×); tenant toplamı ikisine ortak. `/health` limitsiz; CORS preflight limitsiz. **Redis erişilemezse:** `auth` grubu 429
(`details.reason = LIMITER_UNAVAILABLE`, `Retry-After: 5`), diğer gruplar instance-yerel yedek limiter
(politika ×0.5) ile çalışmaya devam eder. Kimlik bilgisi geçersiz istekler (401) rate limit'e ulaşmadan
reddedilir (ADR-0006 §5). `TRUST_PROXY=false` iken `X-Forwarded-For` yok sayılır (IP = soket); proxy arkasında proxy
ip/CIDR **listesi** verilir (IP = proxy'nin gördüğü istemci). `TRUST_PROXY=true` tüm hop'lara güvenir → IP istemci
seçimli olur (auth kovası atlatılır); production config'i reddeder. `/0` önekli CIDR (`0.0.0.0/0`, `::/0`) `true`
ile aynı anlama geldiği için her ortamda reddedilir (BL-125); production'da "neredeyse herkes" aralıkları da reddedilir
(K-43, BL-159): taban `0.0.0.0` / `::`, IPv4 önek < 8, IPv6 önek < 32, IPv4'te /8'den geniş IPv4-mapped aralık
(`::ffff:0.0.0.0/96` gibi).

## Sayfalama (M7-P4, [ADR-0007](../adr/0007-cursor-pagination.md))

Liste uçları **keyset** sayfalar: `?limit=<1..200>` (varsayılan 50) `&cursor=<opak>`; yanıt
`{ items: T[], nextCursor: string | null }` (`null` = son sayfa; toplam sayı yok). Cursor HMAC imzalı ve
**opak**tır: istemci üretmez, çözmez, değiştirmez; yalnızca aldığı `nextCursor`'ı aynı uca (aynı tenant,
aynı liste) geri verir. `cursor` URL'de **URL-encode** edilmeli (`.`/`-`/`_` dışında karakter yoktur ama
yine de). Bozuk/kurcalanmış/başka tenantın/başka listenin cursor'ı → **422** `VALIDATION`,
`details: { reason: 'CURSOR_INVALID', code: MALFORMED | BAD_SIGNATURE | VERSION | TENANT_MISMATCH | SORT_MISMATCH, issues }`
→ istemci ilk sayfadan başlar. `AUTH_SECRET` rotasyonu tüm cursor'ları geçersiz kılar (aynı 422).
Sayfalar arasında ekleme/silme olsa da satır kaybı/çifti olmaz (sıralama anahtarı sabit satırlar için).

| Uç | Sıralama | Süzgeçler |
|---|---|---|
| `GET /members` | `user_id` (uuidv7 ≈ katılım sırası) | `status`, `q` (ad ILIKE; e-posta yalnızca tenant admin için aranır — gizli e-posta `q` ile keşfedilemez; `invited` satırın adı hiç aranmaz: admin olmayanın `q`'su davetliyi eşleştirmez, admin davetliyi yalnızca e-postayla bulur) |
| `GET /groups` | `lower(name)`, `id` | – |
| `GET /groups/:id/members` | `user_id` | – |
| `GET /service-accounts` | `user_id` | – (yalnızca `kind = service`) |

Sınırlı listeler (`/project-roles` ≤ 100, `/permission-schemes` ≤ 200, `/me/sessions` ≤ 20, `/me/api-tokens` ≤ 50,
`/projects/:id/roles`) sayfalanmaz, düz dizi döner. M7-P2'deki ham `userId` cursor'ı **kaldırıldı** (422 `MALFORMED`).

**Liste öğesi ≠ tekil kaynak (BL-53, K-17):** liste satırları sayım taşımaz — sayfa maliyeti satır sayısıyla sınırlı
kalsın, toplam alt kayıt sayısıyla büyümesin. `GET /groups` öğesi `GroupSummaryDto { id, name, description, createdAt }`;
`memberCount` yalnızca `GroupDto`'da (`GET/PATCH /groups/:id`, `POST /groups`). A7a'dan (2026-10) önce liste öğesi de
`memberCount` taşıyordu (kırıcı değişiklik; istemci yoktu). M1+ listeleri aynı kuralı izler.

## Kimlik doğrulama (M7, [ADR-0005](../adr/0005-authentication.md))

| Kimlik bilgisi | Nasıl gönderilir | Not |
|---|---|---|
| Oturum çerezi | `Cookie: orbit_sid=<tenantId>.<secret>` (prod'da `__Host-orbit_sid`; `HttpOnly; SameSite=Lax; Path=/; Secure`) | OIDC login (`GET /auth/oidc/start?tenant=<slug>`) ile verilir; absolute 30 gün, idle 7 gün. **CSRF (ADR-0005 E1):** `GET /me` (ve `POST /auth/dev/login`) yanıtındaki `csrfToken` (oturuma bağlı HMAC, oturum başına sabit), çerezle gelen **mutasyon** isteklerinde (POST/PUT/PATCH/DELETE, `/auth/logout` dahil) `X-CSRF-Token` başlığı olarak geri gönderilir. Başlık yok → 403 `CSRF_TOKEN_MISSING`, uyuşmuyor/başka oturumun token'ı → 403 `CSRF_TOKEN_INVALID`. **Muaf:** Bearer API token (çerez dikkate alınmaz), `GET/HEAD/OPTIONS`. Ek çerez yok; `X-Requested-With` artık istenmez |
| API token | `Authorization: Bearer orbt_<tenantId>_<secret>` | `POST /me/api-tokens` ile bir kez gösterilir; `scopes ⊆ {read, write, admin}` izin kümesini daraltır; Bearer varsa çerez dikkate alınmaz, geçersiz Bearer çereze düşmez |

Route seviyeleri: `public` (`/health`, `/auth/oidc/*`, `/auth/dev/login`), `authenticated` (`/auth/logout`, `GET /me`, `/me/sessions*` — askıdaki üye de erişir; `PATCH /me` `member`), `member` (geri kalan her şey; aktif üyelik şart). Auth/me/token yanıtları `Cache-Control: no-store`.

**Yalnızca oturum (çerez; Bearer → 403 `SESSION_REQUIRED`, scope fark etmez):** `POST /auth/logout`, `PATCH /me`,
`GET/DELETE /me/sessions[/:id]` (K-06 — sızan token oturum listesini/IP-UA'yı okuyamaz, profili değiştiremez), token üretimi
(`POST /me/api-tokens`, `POST /service-accounts/:userId/api-tokens` — route düzeyinde, gövde doğrulamasından önce; A4
kullanıcı kararı: çalınan token kendini kalıcılaştıramaz). `GET /me/api-tokens` ve `DELETE /me/api-tokens/:id` Bearer'a bilerek açık
(`read` / `write` scope).

**Üye profili (`MemberDto.user`, BL-55):** `status = invited` satırı gerçek profili taşımaz — kullanıcı tenant'lar arası
globaldir, başka tenant'taki ad/avatar sızmasın ve davet yanıtının profili yeni/mevcut hesabı ayırt ettirmesin (`user.id`
global ve UUIDv7 olduğu için id ve hesabın oluşturma zamanı kanalı — üye listesini okuyabilen her aktif üyeye açık — kabul
edilen kalıntıdır; ADR-0005 "kabul edilen riskler"). E-postayı görebilen (tenant admin;
`GET /members/:id`'de kendisi) `name` = e-postanın yerel kısmı görür, göremeyen `name = "Davetli üye"`
(`INVITED_MEMBER_DISPLAY_NAME`); her iki durumda `avatarUrl: null`. Gerçek profil ilk girişte (`active`) görünür. Davet yanıtı
(`POST /members/invite`) aynı kurala uyar. `PATCH /members/:userId` davetlinin durumunu değiştirmez (`invited → *` → **422**
`VALIDATION`); HTTP'de aktivasyon yalnızca ilk girişte (seed/CLI: `members.activate`). `DELETE /service-accounts/:userId`
de yalnızca servis hesabını siler (insan üye → 404; üye çıkarma `DELETE /members/:userId`).

**Servis hesabı token uçları (K-07):** `GET/POST /service-accounts/:userId/api-tokens`, `DELETE …/api-tokens/:id` — tenant admin
değil → 403; `:userId` servis hesabı değil (insan üye, admin'in kendisi dahil) ya da üye değil → **404**; iptalde token
`:userId`'ye ait değilse → **404**. Kendi token'ları yalnızca `/me/api-tokens` üzerinden.

**API token üst sınırı:** kullanıcı başına 50 aktif token; aşım **422** `VALIDATION` — eşzamanlı üretimlerde de (kullanıcı
başına advisory lock, BG-21).

> ### ⚠️ Dağıtım kısıtı — web ve API **aynı site** olmalı
>
> Oturum çerezi `SameSite=Lax`; bu yalnızca web uygulaması ile API **aynı kayıtlı alan** altındaysa çalışır
> (ör. `app.orbit.example` ↔ `api.orbit.example`; yerelde `localhost:3000` ↔ `localhost:4000`).
> Web ve API **farklı sitelere** (ör. `orbit-web.vercel.app` ↔ `api.orbit.example`) dağıtılırsa tarayıcı çerezi göndermez;
> "çalışsın diye" `SameSite=None; Secure` yapılırsa CSRF savunması oturuma bağlı `X-CSRF-Token` (E1) + CORS allowlist'ine
> kalır — token yerleşik olduğu için bu **yeterlidir**, ama `Cross-Origin-Resource-Policy: same-site` başlığı ve çerez adı
> (`__Host-`) gözden geçirilmeli, bu blok güncellenmelidir. Prod deploy kontrol listesinde doğrulanır.

| Durum | Yanıt |
|---|---|
| Kimlik bilgisi yok / geçersiz / süresi dolmuş / üyelik silinmiş (oturum CASCADE) | **401** `UNAUTHORIZED` (+ çerez temizlenir) |
| Üyelik askıda | **403** `FORBIDDEN`, `details.reason = MEMBERSHIP_SUSPENDED` (oturum iptal edilmez; `/me` ve `/auth/logout` çalışır) |
| Tenant silinmiş (`deleted_at`) | login start'ta **404**; doğrulanmış özne için **403** `TENANT_UNAVAILABLE` |
| Login: üye değil / e-posta doğrulanmamış / akış geçersiz / IdP yanıtı doğrulanamadı | tarayıcı akışı → `WEB_URL/login?error=NOT_A_MEMBER \| EMAIL_NOT_VERIFIED \| FLOW_INVALID \| IDP_ERROR` (`IDP_ERROR`: code exchange hatası ya da `sub` UTF-8 1..255 bayt / `iss` 1..2048 bayt dışı — kırpma yok, K-42) |
| Tenant admin değil (üye/grup/rol/scheme yönetimi) | **403** |
| Son aktif tenant admin'i düşürme/askıya alma/çıkarma | **409** `CONFLICT`, `details.reason = LAST_TENANT_ADMIN` |

> ### Dağıtım notları — URL'ler, zaman sınırları (A5b)
>
> - **Production'da `API_PUBLIC_URL` zorunlu** (BL-141): varsayılan `http://localhost:4000` yalnızca prod dışında.
>   `WEB_URL`, `API_PUBLIC_URL`, `OIDC_REDIRECT_URI` (açık ya da türetilen) ve her `CORS_ORIGINS` öğesi **https** ve
>   yerel olmayan host olmalı (`localhost`, `*.localhost`, sondaki nokta, `127.0.0.0/8`, `[::1]`, `0.0.0.0`, `[::]` ve
>   IPv4-mapped karşılıkları reddedilir); aksi boot hatası.
> - **`requestTimeout` 30 s** (BL-140): isteğin **alınması** (başlıklar dahil; `headersTimeout` da 30 s) — yavaş gövde /
>   slowloris bağlantıyı tutamaz. Yanıt süresini sınırlamaz (SSE / uzun yanıt etkilenmez). Sunucu genelidir, route bazlı
>   değil: yavaş bağlantıda 30 s'yi aşan büyük yükleme (ileride ek dosya) presigned doğrudan yükleme ister. Node bu süreyi
>   ~30 s aralıkla denetler → fiilî üst sınır 30–60 s.
> - **`connectionTimeout` 75 s** (soket inaktivitesi) > `keepAliveTimeout` 72 s: önündeki LB / reverse proxy'nin
>   upstream idle süresi **< 72 s** olmalı (ör. ALB 60 s) — aksi hâlde API boştaki keep-alive soketini LB'den önce kapatır
>   → aralıklı 502. SSE gibi uzun akışlar 75 s'den kısa aralıkla heartbeat yazmalı.

## CORS ve güvenlik başlıkları (M7-P4, [ADR-0005 ek karar E2/E3](../adr/0005-authentication.md))

**CORS:** `CORS_ORIGINS` (virgüllü; varsayılan `WEB_URL`) **tam eşleşme** allowlist'i — yansıtma yok. Listedeki origin'e
`Access-Control-Allow-Origin: <origin>`, `Access-Control-Allow-Credentials: true`, `Vary: Origin`,
`Access-Control-Expose-Headers: x-request-id, RateLimit-*, Retry-After` (`Retry-After` 429 ve 503'te). Preflight (`OPTIONS`) kimliksiz ve limitsiz **204**;
izin verilen başlıklar `Content-Type, Authorization, X-CSRF-Token`, metotlar `GET, HEAD, POST, PUT, PATCH, DELETE`,
`Access-Control-Max-Age: 600`. Listede olmayan origin: istek yine işlenir ama CORS başlığı yok (tarayıcı yanıtı okuyamaz);
tarayıcı dışı istemciler origin'siz çalışır. CORS bir CSRF savunması **değildir** — çerezli mutasyon yine `X-CSRF-Token` ister.

**Başlıklar (her yanıtta, 4xx/5xx dahil):** `Content-Security-Policy: default-src 'none';frame-ancestors 'none'` ·
`X-Content-Type-Options: nosniff` · `X-Frame-Options: DENY` · `Referrer-Policy: no-referrer` ·
`Cross-Origin-Resource-Policy: same-site` · `X-DNS-Prefetch-Control: off` · `Strict-Transport-Security: max-age=31536000;
includeSubDomains` **yalnızca** `AUTH_COOKIE_SECURE=true` (TLS) iken · `X-Powered-By` yok. HTML üretilmediği için CSP
nonce/`script-src` yok; `apps/web` kendi başlıklarını Next.js'te tanımlar.

**Loglar:** `Authorization`/`Cookie`/`Set-Cookie` ve `token`/`secret`/`password`/`*Token`/`*_token`/`client_secret`/
`csrfToken`/`code_verifier` alanları `[Redacted]`; istek loglarında URL query'si **hiç** yazılmaz (`?[Redacted]` —
OIDC `code`/`state`, arama metni, cursor); Postgres hata `detail`'i (satır değerleri) sansürlenir — `@orbit/logging` (E4).

**Uçtan uca doğrulama (pentest-lite, gerçek Postgres + Redis):** `apps/api/test/integration/hardening.test.ts` — başka
tenantın id'si 404 (403 değil), `read` token yazma 403 `TOKEN_SCOPE` / admin uçları `TENANT_ADMIN_REQUIRED` / token ile token
üretimi ve Bearer `PATCH /me` · `GET /me/sessions` `SESSION_REQUIRED`, CSRF üçlüsü (yok / başka oturum / doğru), 429 + `Retry-After` (tam süre sonra geçer), Redis
kesintisinde `auth` fail-closed, başka tenantın cursor'ı 422 `TENANT_MISMATCH`, `statement_timeout` → 503 `TIMEOUT`, CORS/başlıklar.

## Yetki reddi politikası: 404 mü 403 mü? (M7, [ADR-0004](../adr/0004-authz-model.md))

`authz.assert(actor, permission, { projectId, … })` reddettiğinde:

| Durum | Yanıt | Gerekçe |
|---|---|---|
| Aktör projeyi **göremiyor** (`project.browse` yok — üye değil, askıda, rolü/grant'i yok) ya da istenen izin `project.browse`'un kendisi | **404** `NOT_FOUND` (`"Project not found"`) | Kaynağın varlığı sızdırılmaz (IDOR: başka tenant'ın / görünmeyen projenin issue key'i) |
| Aktör projeyi görüyor ama izni yok | **403** `FORBIDDEN`, `details: { permission, projectId }` | UI doğru mesajı gösterir; `GET /projects/:id/permissions/me` ile düğmeler zaten gizlenir |
| Tenant-yöneticisi gerektiren uçlar (`/permission-schemes`, `/project-roles` yazma) | **403** | Yönetim uçlarının varlığı gizli değildir |
| API token scope yetersiz | Yukarıdaki kurallarla aynı (scope, izin kümesini daraltır) | Token `read` iken `issue.edit` → görülebilen projede 403 |

Modül seçeneği `hideAsNotFound` (varsayılan `true`) `false` yapılırsa her red 403 döner (yalnızca
kapalı/tek-tenant kurulumlar için). Bu politika izin matrisi testinin `http` sütunuyla doğrulanır
(`packages/modules/authz/test/fixtures/permission-matrix.csv`) ve `apps/api/test/unit/authz-routes.test.ts` ile.

### authz uçları (M7-P3; hepsi `member` seviyesi, `Cache-Control: no-store`)

| Metod & yol | Yetki | Girdi → Çıktı |
|---|---|---|
| `GET /permissions` | aktif üye | `{ permissions: [{ permission, group, scopeClass, own, tokenScope }] }` (24) |
| `GET /project-roles` · `POST /project-roles` · `PATCH /project-roles/:roleId` · `DELETE /project-roles/:roleId` | GET üye; yazma tenant admin | `RoleInput` → `RoleDto`; yerleşik rolü silme/ad değiştirme **409** `BUILTIN_ROLE`; ad tekrarı 409 |
| `GET /permission-schemes` · `POST` · `GET /:schemeId` (+`grants[]`, `projectCount`) · `PATCH /:schemeId` · `DELETE /:schemeId` | GET üye; yazma tenant admin | `SchemeInput` (`copyFromSchemeId?`) → `SchemeDto`; silme 409 (`DEFAULT_SCHEME` / `SCHEME_IN_USE`) |
| `PUT /permission-schemes/default` | tenant admin | `{ schemeId }` → 204 (yalnızca atama satırı olmayan projeleri etkiler) |
| `POST /permission-schemes/:schemeId/grants` · `PUT …/grants` (replace) · `DELETE …/grants/:grantId` | tenant admin | `GrantInput` / `{ grants: GrantInput[] }` → `GrantDto` / `{ added, removed }`; 422 (grantee id / koşul-issue sınıfı kuralları), 409 `GRANT_EXISTS` (koşul normalize edilerek karşılaştırılır) |
| `GET /projects/:projectIdOrKey/permission-scheme` · `PUT …/permission-scheme` | GET `project.browse`; PUT tenant admin | `{ schemeId \| null }` → `{ schemeId, inherited }`; PUT'ta yeni atama tenant başına ≤ 1000 atama satırı (aşım 422 `VALIDATION`, issue `{ path: 'projectId', code: 'limit' }`; var olan atamanın taşınması / kaldırılması tavandan etkilenmez — A6b BG-30, M1'e kadar) |
| `GET /projects/:projectIdOrKey/roles` | `project.browse` | `[{ roleId, name, builtinKey, actors: [{ type, id }] }]` |
| `PUT /projects/:projectIdOrKey/roles/:roleId/actors` | `project.admin` ∨ tenant admin | `{ actors: [{ type: user\|group, id }] }` (replace) → `{ added, removed }` |
| `GET /projects/:projectIdOrKey/permissions/me` | aktif üye (browse şart değil; boş liste dönebilir) | `{ permissions: [{ permission, kind: always\|conditional }] }` |
| `GET /me/browsable-projects` | aktif üye | `{ all: true }` (tenant admin) \| `{ all: false, projectIds }` |

`:projectIdOrKey`: uuid ise olduğu gibi kabul edilir (proje varlığı kontrol edilmez — çağıran modül 404 verir), değilse
`ProjectsReadPort.findByKey` (M1'e kadar stub → 404). Yetki değişiklikleri worker `authz.cache-invalidator` ile ≤ ~1 s içinde
etkili olur (L1 500 ms + relay); worker Redis kesintisinde üst sınır L2 TTL 300 s.

## MVP'de tenant-genel izinler

MVP'de tenant düzeyinde tek yetki bayrağı vardır: `tenant_members.is_tenant_admin`.
**Proje yaratma (`POST /projects`), üye davet/askıya alma, grup/rol/permission-scheme yönetimi ve scheme
atama yalnızca tenant admin'e açıktır.** Jira'daki "global permissions" (create projects, browse users,
bulk change…) v2'de `tenant_permissions` tablosuyla gelir (M7 authz planı §13, karar Q3).
**Tenant yaratma HTTP'de yoktur** (MVP tek tenant): `pnpm tenant:create -- --slug … --admin-email …`
ve `pnpm db:seed` (ADR-0005 karar 10); self-serve kayıt v2.
