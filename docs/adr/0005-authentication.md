# ADR-0005: Kimlik doğrulama — OIDC (openid-client) + tenant-scoped opak oturumlar (Auth.js yerine)

- **Durum:** Kabul edildi (2026-09-14, M7-P2 planıyla birlikte)
- **Kapsam:** `packages/modules/identity`, `apps/api` (`authenticate`/`tenantContext` plugin'leri, `/auth/*`), `apps/web` (Faz 5: login yönlendirmesi), `packages/contracts` (`Actor`, `RequestContext`)
- **İlgili:** [ADR-0002](./0002-multi-tenancy-rls.md) (global tablolar, RLS), [ADR-0004](./0004-authz-model.md) (Actor / token scope sözleşmesi), [docs/plan.md](../plan.md) §2 stack tablosu "Auth" satırı (bu ADR onu günceller: "Auth.js (OIDC) + kendi session tablosu" → "openid-client (OIDC) + kendi session tablosu"), [M7 identity planı](../modules/M7-identity.plan.md)

## Bağlam

Gereksinimler:

1. Kurumsal IdP ile OIDC login (Google / Microsoft Entra ID / Keycloak / Okta); SAML v2.
2. Oturum **tenant-scoped** ve **iptal edilebilir** olmalı; üyelik askıya alındığında bir sonraki istekte
   etkili olmalı.
3. API token'ları (hash + scope) ve servis hesapları aynı `authenticate` yolundan geçmeli.
4. RLS modeli (ADR-0002): kimlik bilgisi doğrulaması `db.tenant(tenantId)` tx'i içinde yapılabilmeli;
   global tablo sayısı en az olmalı.
5. Next.js UI ile Fastify API ayrı origin'lerde (`:3000` / `:4000`); realtime WS (M3) aynı oturumu
   doğrulamalı.
6. Test: IdP'siz integration (in-process mock) ve e2e; tek geliştirici, ek servis yok.

## Karar

1. **OIDC istemcisi `openid-client` v6:** discovery (lazy + retry; boot IdP'ye bağımlı değil),
   Authorization Code + **PKCE S256**, `state` ve `nonce` doğrulaması, `id_token` imza doğrulaması.
   Tek, operatör kontrolündeki global provider (env `OIDC_*`); tenant başına IdP v2.
   `allowInsecureRequests` yalnızca prod dışı. Token isteğindeki `redirect_uri` `OIDC_REDIRECT_URI`
   + gelen query string'den kurulur (`request.url`/Host'tan değil — reverse proxy tuzağı).
2. **Oturum bizim tablomuzda, opak:** 32 bayt rastgele sır → çerez `orbit_sid=<tenantId>.<secret>`
   (`Secure` iken `__Host-orbit_sid`; `HttpOnly; SameSite=Lax; Path=/`); DB'de yalnızca `sha256` hash;
   `sessions` **RLS'li** (çerez tenant id taşıdığı için tenant tx'i açılır). Absolute 30 gün, idle 7 gün
   (kayan `last_seen_at`, auth okuma tx'inin dışında koşullu yazım), kullanıcı × tenant ≤ 20 canlı
   oturum (yumuşak sınır). **JWT oturum yok.** Askıya alma oturumu iptal etmez (403 ile durur; geri alma
   sorunsuz); üyelik çıkarma satırları CASCADE ile siler (401 + çerez temizleme).
3. **Akış durumu şifreli çerezde:** `jose` JWE (`dir` + `A256GCM`; anahtar `AUTH_SECRET`'ten HKDF,
   `info = 'orbit-auth-flow-v1'`; `iss/aud/exp` doğrulanır) — `state`, `nonce`, `code_verifier`,
   `tenantId`, `returnTo`; 10 dk; `Path=/auth`; `Domain` yok. Sunucu tarafında pre-auth tablo yok →
   çerez tek kullanımlık **değildir**: sızan flow çerezi + yakalanan `code` 10 dk içinde login sağlar
   (kabul edilen risk; `code` IdP'de tek kullanımlık, çerez HttpOnly + şifreli).
4. **Auth.js kullanılmaz.** Kütüphane sınırı `OidcPort` arayüzüdür (`buildAuthorizationUrl`,
   `exchangeCode`); `openid-client` tek adaptördür; unit testte fake, integration'da elle yazılmış
   in-process mock IdP (`jose` `SignJWT` + discovery/jwks/authorize/token; `oauth2-mock-server` yedek).
5. **API token** (`orbt_<tenantId>_<secret>`, `scopes ⊆ {read, write, admin}`) ve **servis hesabı**
   (`users.kind = 'service'`, e-posta/OIDC yok, admin olamaz) aynı `authenticate()` fonksiyonunda
   (Bearer öncelikli; geçersiz Bearer çereze düşmez). Scope daraltması authz'de (ADR-0004).
6. **Callback `GET`** (`response_mode=query`): `SameSite=Lax` çerez yalnızca üst düzey GET
   navigasyonda gönderilir; `form_post` (POST) callback'inde flow çerezi gelmezdi. `form_post` v2.
7. **CSRF tabanı (MVP):** `SameSite=Lax` + çerezle gelen mutasyon isteklerinde (logout dahil)
   `X-Requested-With: orbit` başlığı zorunlu. **Dağıtım kısıtı:** web ve API aynı site (aynı kayıtlı
   alan) olmalı — bkz. [docs/api/README.md](../api/README.md) uyarı bloğu. Çift-token, rate limit,
   güvenlik header'ları M7-P4. *(M7-P4 ek kararı E1 ile değişti: oturuma bağlı `X-CSRF-Token`; aşağıda.)*
8. **E-posta ile bağlama güven varsayımı:** `(issuer, subject)` birincil anahtar; e-postaya göre bağlama
   yalnızca `email_verified=true` (ya da claim vermeyen IdP'ler için operatörün `OIDC_TRUST_EMAIL=true`
   demesi) ile ve yalnızca **tek, operatör kontrolündeki IdP** olduğu için güvenli. Tenant başına IdP
   (v2) geldiğinde issuer'lar arası e-posta bağlaması yapılmaz.
9. **Global tablolar:** `tenants`, `users`, `user_identities` (RLS allowlist, gerekçeli; `orbit_app`
   DELETE hakkı yok). `user_identities` global kalır: "(issuer, subject) → tam bir kullanıcı" yalnızca
   global tabloda garanti edilir. `citext` yerine ASCII-only e-posta + `toLowerCase()` + `UNIQUE (lower(email))`.
10. **Tenant yaratma MVP'de yalnızca CLI/seed** (`pnpm tenant:create`, `pnpm db:seed`; uygulama rolü);
    self-serve kayıt ve `POST /tenants` v2. Dev-login (`POST /auth/dev/login`) yalnızca
    `AUTH_DEV_LOGIN=true && NODE_ENV !== 'production'` iken **kaydedilir**; e2e/integration oturumu
    doğrudan harness yazar.

## Alternatifler

| Seçenek | Ne verir | Neden reddedildi |
|---|---|---|
| **Auth.js** (`@auth/core` + `@auth/fastify`, ya da Next.js tarafında `next-auth`) | Onlarca provider, oturum/adapter altyapısı, UI entegrasyonu | (a) `@auth/fastify` deneysel; (b) DB adapter şeması (`accounts`, `sessions`, `verification_tokens`) tenant-scoped/RLS modelimize uymaz — oturumu zaten kendimiz tutuyoruz, Auth.js'in ana değeri kullanılmaz; (c) Next.js tarafında çalıştırılırsa API ve WS ayrı bir doğrulama katmanı ister (JWT paylaşımı, iki doğruluk kaynağı); (d) OIDC-only ihtiyaç için `openid-client` daha küçük ve standartlara birebir. |
| **Lucia** (stack tablosundaki alternatif) | Oturum kütüphanesi | Proje kütüphane olmaktan çıkıp "öğrenme kaynağı"na döndü; önerdiği şey zaten elle yazılan oturum tablosudur (Karar 2). |
| **IdP oturumunu doğrudan kullanmak** (stateless JWT, her istekte imza doğrulama) | Sunucuda oturum yok | İptal edilemez (askıya alma token ömrüne bağlı), tenant-scoped değil, çerezde büyük JWT; API token/servis hesabı için yine kendi tablomuz gerekir. |
| **`@fastify/session` / `@fastify/secure-session`** | Hazır oturum deposu/çerez | Genel amaçlı; tenant id'li hash arama, RLS içinde doğrulama, "oturumlarım"/toplu iptal özel tablo ister; kazanım yok. |
| **Kendi OIDC istemcisi** (`oauth4webapi` üstüne) | Daha az bağımlılık | `openid-client` v6 zaten `oauth4webapi` üstünde; doğrulamaları (nonce, at_hash, JWKS cache) yeniden yazmak risk. |
| **Flow durumunu DB'de tutmak** (`auth_flows` tablosu, tek kullanımlık) | Replay imkânsız | Login öncesi tenant bağlamı olmayan bir tablo daha (allowlist); 10 dk'lık pencere + tek kullanımlık `code` ile risk kabul edilebilir. Gerekirse v2. |

## Sonuçlar

**Olumlu**
- Oturum ve tenant modeli bize ait; RLS bozulmaz; askıya alma bir sonraki istekte etkili.
- WS / HTTP / CLI aynı `authenticate()`; stack tablosundaki "SSO'ya açık" korunur (herhangi bir OIDC IdP; SAML v2'de ayrı adaptör).
- Test IdP'siz: in-process mock ile CI'da ek servis yok.

**Olumsuz / kabul edilen riskler**
- Çerez host-scoped: aynı tarayıcıda tenant B'ye login A'nın çerezini ezer (sızıntı değil; login mevcut oturumu `rotated` ile iptal eder; web `/me.tenant.slug`'ı route ile karşılaştırır).
- Flow çerezi tek kullanımlık değil (Karar 3).
- `user.updated` yalnızca komutun çalıştığı tenant'ın outbox'ına yazılır; kullanıcı görüntü verisi diğer modüllerce canlı okunur ya da kısa TTL ile cache'lenir.
- OIDC dışı sosyal login / parola yok (spec: "Şifre yok (OIDC)").
- Güvenlik sertleştirme (rate limit, çift-token CSRF, header'lar, log redaction) M7-P4'e bağımlı — M7-P4 ile uygulandı (ek karar).
- **ERTELENDİ (A4, 2026-09-27; BG-47 — kullanıcı kararı: kabul edilen kalıntı):** `users` global olduğu için davet yanıtı ve
  `invited` üye satırı global `user.id`'yi taşır. Profil gizlenir (K-05: admin e-postanın yerel kısmı, diğerleri
  `INVITED_MEMBER_DISPLAY_NAME`), ama id bir yan kanaldır: (1) UUIDv7'nin ilk 48 biti **oluşturma zamanıdır** — id
  `invitedAt`'ten eskiyse global hesap daha önce yaratılmıştır (başka tenant, önceki bir davet ya da bu tenant'tan
  çıkarılmış eski üyelik — `users` satırı silinmez) ve hesabın **açılış tarihi** okunur; (2) iki tenant'ın üyeleri aynı id
  ile kişiyi eşleştirebilir; (3) yeni/mevcut kullanıcı yolunda küçük zamanlama farkı (ek `users` insert + `user.created`
  outbox). Kapsam: **aktif sorgulama** (keyfi e-postayı davet edip id'ye bakmak) yalnızca tenant admin
  (`POST /members/invite`, `admin` rate-limit kovası); **pasif okuma** (id → oluşturma zamanı, korelasyon) tenant'ın her
  aktif üyesine açık — `GET /members`, `GET /members/:userId`, `GET /groups/:id/members` (read-scope Bearer dahil);
  aktif üyelerin id'leri de aynı kanalı taşır. Kalıcı çözüm v2: tenant başına üye takma kimliği (dış API'de global
  `user.id` yerine). Kabul kapsamı (2026-09-27, kullanıcı): aktif sorgulama admin, pasif okuma her aktif üye.
  **Yeniden değerlendirme tetikleyicisi:** kamuya açık kayıt (self-servis sign-up / açık davet bağlantısı) ya da tenant'lar
  arası kullanıcı gizliliği (bir tenant'ın, kullanıcılarının başka tenant'larla eşleştirilemeyeceğini) isteyen bir müşteri —
  ikisinden biri gelince bu risk yeniden açılır ve takma kimlik v2 öne çekilir.

## Doğrulama

- In-process mock IdP ile uçtan uca integration (start → IdP → callback → çerez → `/me`); PKCE / state / nonce / `code` tekrar kullanımı negatif testleri; proxy arkasında `redirect_uri` sabitliği.
- Spec'in üç testi: session lookup, token hash lookup, yanlış tenant → 401/403 eşlemesi (plan §11.2 #3-#5).
- Askıya alınan üye → aynı istekte 403; çıkarılan üye → 401 + çerez temizleme; son-admin yarışı (advisory lock).
- RLS izolasyonu (5 tablo) + allowlist raporu (3 global tablo, gerekçeli); `orbit_app` global tablolarda DELETE hakkı yok.
- security-reviewer raporunda blocker yok.

## Uygulama notları (M7-P2, 2026-09-15)

| Konu | Uygulama |
|---|---|
| Kütüphaneler | `openid-client` ^6.8 (discovery lazy + retry, `ClientSecretPost`, `allowInsecureRequests` yalnızca prod dışı, `authorizationCodeGrant` + `fetchUserInfo`), `jose` ^6.2 (JWE `dir`/`A256GCM`, HKDF `info=orbit-auth-flow-v1`, `iss/aud/exp`), `@fastify/cookie` ^11 |
| Tablolar | `packages/db/migrations/0002_identity.sql`: global `tenants`, `users`, `user_identities` (allowlist, `orbit_app` DELETE yok); RLS'li `tenant_members`, `groups`, `group_members`, `sessions`, `api_tokens`; bileşik FK'lar `ON DELETE CASCADE` (üye çıkarılınca oturum/token/grup üyeliği düşer); slug CHECK `^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$` (3..40) |
| Sahiplik | identity tablolarına yalnızca `packages/modules/identity/src/infrastructure/drizzle-repository.ts` dokunur; **kaynak taraması testi** `packages/db/test/unit/module-table-ownership.test.ts` (ESLint `files` glob'ları bu geliştirme ortamında güvenilir eşleşmediği için lint yerine test) |
| Çerezler | `orbit_sid` / `__Host-orbit_sid` (`Secure` iken), `HttpOnly; SameSite=Lax; Path=/`, `Max-Age` = kalan absolute TTL; 401'de çerez temizlenir; flow çerezi `orbit_auth` `Path=/auth`, 10 dk; auth/me/token yanıtları `Cache-Control: no-store` |
| Pipeline | `apps/api/src/plugins/authenticate.ts` (onRequest; `request.is404` → atla; `public` → atla; Bearer öncelikli; çerezli mutasyonda `X-CSRF-Token` = HMAC(sessionId) — E1, `X-Requested-With` kalktı; `last_seen_at` dokunması `request.raw 'close'` sonrası tx dışı) → `tenant-context.ts` (preHandler; yalnızca `member`). Önünde `hardening.ts` (helmet E3 + CORS E2, preflight erken 204) |
| Son-admin | `pg_advisory_xact_lock(726510007, hashtext(app.tenant_id))` tx'in ilk ifadesi (int4 sınırı nedeniyle sabit 9 haneli); yarış testi integration #8 |
| Login sonucu | `finalizeLogin` `Result` döner (fırlatmaz) → red de tx'i commit eder ve `auth.login_failed` outbox'ta kalır; HTTP callback `WEB_URL/login?error=<reason>`'a yönlendirir |
| Dev login | `AUTH_DEV_LOGIN=true` iken route kaydedilir (config production'da reddeder); issuer `urn:orbit:dev-login`, subject = e-posta; yanıt `{ tenantId, userId, expiresAt }` + çerez |
| CLI / seed | `apps/api/src/cli/{tenant,seed}.ts` uygulama rolüyle (dar env şeması: `DATABASE_URL`); `pnpm tenant:create`, `pnpm tenant:provision`, `pnpm db:seed` (idempotent; `--with-token` ile `ci-bot` token'ı); `packages/db` seed'i kaldırıldı |
| Worker | `identity.purge-sessions` BullMQ job scheduler (`0 3 * * *`), tenant tenant `db.tenant()` içinde silme |
| Test | in-process mock IdP (`@orbit/identity/testing` `startMockIdp`: discovery/JWKS RS256/authorize/token PKCE+tek kullanımlık code/userinfo) gerçek `openid-client` adaptörüne karşı; `issueTestSession` oturumu doğrudan yazar (e2e için HTTP yüzeyi gerekmez) |
| Ertelenen | zod-openapi üretimi, tenant silme akışı, `GET /me/tenants` (v2), tenant başına IdP (v2), tenant başına üye takma kimliği (v2; A4 BG-47 — "Olumsuz / kabul edilen riskler"). Rate limit (ADR-0006), cursor (ADR-0007), CSRF token / helmet / CORS / log redaction / Redis AUTH / DB zaman aşımları (aşağıdaki ek karar) M7-P4'te **uygulandı** |

## Ek karar (M7-P4, 2026-09-16) — HTTP sertleştirme

> **Durum:** Uygulandı (M7-P4 Adım 3, 2026-09-18; kabul: Adım 0 onayı). Karar 7'yi ("CSRF tabanı") **değiştirir**; rate limit için
> [ADR-0006](./0006-rate-limiting-gcra.md), cursor için [ADR-0007](./0007-cursor-pagination.md). Uygulama planı:
> [M7-P4](../modules/M7-P4.plan.md). Uygulama notları bu bölümün sonunda; security-auditor'daki "ERTELENDİ (P4)" maddeleri
> Adım 4'te (2026-09-18) normal denetime girdi (`.claude/agents/security-auditor.md` §S8 + denetim listesi H); pentest-lite
> integration testi `apps/api/test/integration/hardening.test.ts`.

### E1 · CSRF: oturuma bağlı HMAC token (`X-CSRF-Token`); `X-Requested-With` kaldırılır

- **Token** = `base64url(HMAC-SHA256(csrfKey, sessionId))`, `csrfKey = HKDF(sha256, AUTH_SECRET, info='orbit-csrf-v1', 32)`.
  Sunucu durumu yok; oturum başına sabit, oturum değişince (login/rotasyon) değişir; DB'de saklanmaz.
- **Teslim:** `GET /me` yanıtında `csrfToken` (yalnızca `auth.kind === 'session'`; API token'da `null`) ve
  `POST /auth/dev/login` yanıtında. Ek çerez **yok**.
- **Zorunluluk:** çerezle kimliklenmiş **mutasyon** isteklerinde (`POST/PUT/PATCH/DELETE`, `/auth/logout` dahil)
  `X-CSRF-Token` başlığı `timingSafeEqual` ile doğrulanır. **Muafiyet açık:** Bearer API token (çerez dikkate
  alınmaz, ADR-0005 karar 5), `GET/HEAD/OPTIONS`. Başlık yok → **403** `details.reason = CSRF_TOKEN_MISSING`;
  uyuşmuyor → **403** `CSRF_TOKEN_INVALID`. `X-Requested-With: orbit` zorunluluğu **kalkar** (tek başlık hem
  custom-header ön kontrolünü tetikler hem sır taşır; iki başlık istemenin güvenlik katkısı yok).
- **Neden çift-token *çerez* değil:** önerilen prod topolojisinde (`app.orbit.example` ↔ `api.orbit.example`) API'nin
  koyduğu çerez web JS'inden **okunamaz** (host-only); klasik double-submit çalışmaz. Oturuma bağlı token
  `HttpOnly` oturum çerezini korur, subdomain çerez ekleme (cookie tossing) sorununu ortadan kaldırır ve
  `SameSite=None` dağıtımlarında da tek başına yeterlidir (OWASP "HMAC-based token"). Yerleşim: identity
  `domain/csrf.ts` (saf), `createIdentity({ csrfKey })`, `apps/api/plugins/authenticate.ts` denetim.

### E2 · CORS allowlist (`@fastify/cors`)

`CORS_ORIGINS` (virgüllü; varsayılan `WEB_URL`) **tam eşleşme** — yansıtma (`origin: true`) yasak;
`credentials: true`; `methods: GET,HEAD,POST,PUT,PATCH,DELETE`; `allowedHeaders: Content-Type, Authorization,
X-CSRF-Token`; `exposedHeaders: x-request-id, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset,
RateLimit-Policy, Retry-After`; `maxAge: 600`; `Vary: Origin`. Preflight kimliksiz ve limitsiz (cors plugin'i
authenticate'ten **önce** kayıtlı, erken yanıt). Listede olmayan origin → CORS başlıkları yok (istek yine işlenir;
tarayıcı yanıtı okuyamaz — API tarayıcı dışı istemciler için origin'siz de çalışır).

### E3 · Güvenlik header'ları (`@fastify/helmet`, JSON-API profili)

`Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` · `X-Content-Type-Options: nosniff` ·
`Referrer-Policy: no-referrer` · `X-Frame-Options: DENY` · `Cross-Origin-Resource-Policy: same-site` ·
`Strict-Transport-Security` (max-age 1 yıl, includeSubDomains) **yalnızca** `AUTH_COOKIE_SECURE=true` ·
`X-DNS-Prefetch-Control: off`. HTML üretilmediği için CSP nonce/`script-src` yok; `apps/web` kendi header'larını
Next.js'te tanımlar (Faz 5).

### E4 · Log redaction (`apps/api` + `apps/worker`, ortak `createLogger`)

pino `redact.paths`: `req.headers.authorization`, `req.headers.cookie`, `res.headers["set-cookie"]`,
`*.authorization`, `*.cookie`, `*.token`, `*.secret`, `*.password`, `*.accessToken`, `*.refreshToken`,
`*.idToken`, `*.client_secret`, `*.clientSecret`, `*.csrfToken` (`censor: '[Redacted]'`). `req` serializer'ı
`/auth/oidc/callback` (ve genel olarak `/auth/*`) için `url`'in query string'ini kırpar (OIDC `code`/`state`);
`*.code` **redact edilmez** (hata kodu alanı). Kaynak taraması testi: `log.*({...})` çağrılarında yasak anahtar yok
(security-auditor E maddesi normal denetime girer).

**Kapsam notu (G1-a, 2026-09-20 — BL-01/BL-04/BL-21):** redact yolları üst düzey + 1 seviye (`k`, `*.k`) ve ham
başlık nesneleri için `*.headers["k"]`; **2+ seviye iç içe sır yalnızca `err` alanı altında** (`@orbit/logging`
`serializeError`: SECRET/PARAM/Postgres alanları her derinlikte, büyük/küçük harf duyarsız, `params: …` satırı
maskeli) sansürlenir. Bu yüzden log çağrılarında **dinamik nesne verilmez** (`log.info({ upstream: response })`
yasak) — ilk argüman nesne literalidir, sır taşıyan kütüphane nesneleri yalnızca `err` altında ya da
`describeError`/`idpFailureFields` gibi özetlerle loglanır; kaynak taraması (`no-secret-log-keys.test.ts`,
iç içe literaller dahil) birinci savunmadır, redaction ikinci.

### E5 · Redis AUTH / TLS

`NODE_ENV=production` iken `REDIS_URL` `rediss://` **ya da** parola içermeli; aksi hâlde boot hatası. Bilinçli
istisna `REDIS_ALLOW_INSECURE=true` (güvenilir özel ağ; `.env.example`'da uyarı). api ve worker config'leri
aynı refine'ı paylaşır (ADR-0004 N3: L2 girdisi `isTenantAdmin` taşır — Redis'e yazabilen tenant admin olur).

### E6 · Bağlantı zaman aşımları ve `db.db` kuralı

`createDb({ statementTimeoutMs, idleInTransactionTimeoutMs })` → postgres.js `connection` GUC'ları:
api `statement_timeout` 5 s, worker 30 s, `idle_in_transaction_session_timeout` 10 s (migrator/CLI hariç).
P0.2'nin vaat ettiği "uygulama kodu `db.db` ile sorgu yazmaz" kuralı kaynak taraması testiyle
(`packages/db/test/unit/no-raw-db.test.ts`; allowlist: identity global `tenants` okumaları, worker relay, seed).

### Uygulama notları (M7-P4 Adım 3, 2026-09-18)

| Karar | Uygulama |
|---|---|
| E1 CSRF | `packages/modules/identity/src/domain/csrf.ts` (`CSRF_HEADER_NAME = 'x-csrf-token'`, `csrfTokenFor`, `csrfTokenMatches` — iki taraf SHA-256 → `timingSafeEqual`, ≤ 128 karakter); `createIdentity({ csrfKey })` **zorunlu** (≥ 32 bayt, kopyalanır) → `auth.csrfTokenFor(sessionId)` / `auth.verifyCsrf(sessionId, header)`; `MeResponse.csrfToken` (oturum) / `null` (Bearer); `DevLoginResponse.csrfToken`; `apps/api/src/plugins/authenticate.ts` çerez + `POST/PUT/PATCH/DELETE` → yok 403 `CSRF_TOKEN_MISSING`, uyuşmaz 403 `CSRF_TOKEN_INVALID` (muafiyet yorumla açık: Bearer, `GET/HEAD/OPTIONS`); anahtar `deriveKey(AUTH_SECRET, 'orbit-csrf-v1')`; CLI rastgele; testler `TEST_CSRF_KEY` + fixture `sessionFor`/`csrfFor`. `CSRF_HEADER_VALUE`/`X-Requested-With`/`CSRF_HEADER_REQUIRED` silindi |
| E2 CORS | `apps/api/src/plugins/hardening.ts` `corsAllowlist` (`@fastify/cors`): origin callback tam eşleşme (`Set`), `credentials`, `allowedHeaders` = `content-type, authorization, CSRF_HEADER_NAME`, `exposedHeaders` = `REQUEST_ID_HEADER + RATE_LIMIT_HEADERS` (başlık adları tek kaynak: `@orbit/contracts` `http.ts` + identity — rate-limit plugin'i ve `app.ts` aynı sabitleri yazar), `maxAge 600`, `strictPreflight`; `CORS_ORIGINS` parse (`parseOrigins` → core `Result`; origin-only, `*` yasak, tekil; **prod'da https ve localhost dışı zorunlu**, `AUTH_SECRET` yer tutucusu prod'da reddedilir) varsayılan `WEB_URL`; error-mapper → helmet → cors → cookie → authenticate sırası (`app.ts`); allowlist dışı/origin'siz `OPTIONS` `isPreflightPassthrough` ile kimlik/limit/tenant istemeden **404** (`@fastify/cors` `OPTIONS *` catch-all'ı `callNotFound`; sözleşme testte sabit) |
| E3 header'lar | `securityHeaders` (`@fastify/helmet`): CSP `default-src 'none'; frame-ancestors 'none'` (`useDefaults: false`), CORP `same-site`, `no-referrer`, `DENY`, `nosniff`, DNS prefetch off, HSTS 1 yıl + includeSubDomains **yalnızca `cookies.secure`** (= `AUTH_COOKIE_SECURE`; ayrı knob yok — tek doğruluk kaynağı); diğer helmet varsayılanları açık |
| E4 logging | **yeni paket `packages/logging`** (`@orbit/logging`): `createLogger({ level, name, pretty, destination })`, `SECRET_KEYS` (E4 listesi + OAuth tel biçimi `access_token`/`refresh_token`/`id_token`/`code_verifier`) × üst/1/2 seviye + `req.headers.*`/`*.headers["set-cookie"]` + Postgres `err.detail`/`internal_query`/`where` (PII satır değerleri) → `REDACT_PATHS`; `serializeRequest`: URL query **her istekte** kırpılır (`?[Redacted]` — `/auth/*` zorunlu, `q=`/cursor da PII adayı; paket route ön eki bilmez); Fastify `loggerInstance`'ın serializer'ları Fastify'ınkileri **ezer** — header'lar hiç yazılmaz (`apps/api/test/unit/request-logging.test.ts` gerçek istek loguyla doğrular); `err` std serializer; pino `Logger` tipi yeniden dışa açılmaz (port'lar `@orbit/core` `Logger`); api/worker `pino` doğrudan bağımlılığı kalktı; kaynak taraması testi `no-secret-log-keys.test.ts` (`SECRET_KEYS` tek kaynak) |
| E5 Redis | `@orbit/core` `isSecureRedisUrl` + `REDIS_INSECURE_MESSAGE` (predicate ile yan yana; `APP_DATABASE_URL_MESSAGE` emsali); api/worker config `superRefine`: prod + güvensiz + `!REDIS_ALLOW_INSECURE` → boot hatası; `REDIS_ALLOW_INSECURE=true` prod'da boot WARN; `rediss://` Node varsayılan CA doğrulaması (özel CA `NODE_EXTRA_CA_CERTS`, `rejectUnauthorized:false` yok); worker boot logu URL yerine `{ host, port, tls }` |
| E6 DB | `createDb({ statementTimeoutMs, idleInTransactionTimeoutMs })` → postgres.js startup GUC'ları (sayı ms; `0` gönderilmez); api 5 s/10 s, worker 30 s/10 s (`DB_STATEMENT_TIMEOUT_MS`, `DB_IDLE_IN_TX_TIMEOUT_MS`); **`assertSessionTimeouts`** boot'ta `current_setting` ile doğrular (pooler startup parametrelerini düşürürse boot durur); `statement_timeout` **ifade başına**dır (kilit beklemesi dahil) — N+1 döngüleri yakalamaz (db-specialist: `setGroupMembers`/`assertEligible` ≤ 10 000 round-trip, ayrı küçük PR); **57014 → 503 `UNAVAILABLE` `reason: TIMEOUT` + `Retry-After: 1`** (tx geri alındı, her istek tekrar güvenli), bağlantı kopması/`25P03`/`57P01` → 503 `reason: CONNECTION` + `Retry-After: 2` (sonuç belirsiz, yalnızca idempotent tekrar) — `apps/api/src/plugins/infra-errors.ts` + core `UnavailableError`; **worker relay** XADD'i açık DB tx'i içinde çağırdığı için ayrı fail-fast Redis bağlantısı (`enableOfflineQueue:false`, `commandTimeout 5 s`) — kesintide tick hemen reddeder/rollback, `idle_in_transaction_session_timeout` FATAL'i ve tekrar yayın olmaz (relay integration testi); integration `timeouts.test.ts` (`current_setting` = `1500ms`, tenant tx içinde de; `pg_sleep` → `57014`; boşta tx → `25P03`/bağlantı kapandı; `assertSessionTimeouts` uyuşmazlık); `no-raw-db.test.ts` `db.(db|sql)` allowlist (9 dosya, gerekçeli — +composition root boot doğrulaması; `packages` tamamı; sahte dosya negatif kontrolü; bayat istisna denetimi); kaynak-tarama testleri `@orbit/core/testing` `readSources` (node_modules'a inmeden budayan yürüyüş: 22 s → < 0,1 s). **PgBouncer notu:** transaction modu startup parametrelerini korumaz → o gün `withTenant`'ın `set_config` ifadesine `set_config('statement_timeout', …, true)` (+0 RTT) ve relay tx'ine aynı satır; startup GUC'ları kalkar (ADR-0002 pooler maddesi) |
| **Adım 4 kapanışı** (2026-09-18) | Pentest-lite `apps/api/test/integration/hardening.test.ts` (8 senaryo: IDOR 404 ×9 uç, scope üçlüsü + `read` token iptal edemez (`revokeApiToken` `assertCanWrite`), CSRF üçlüsü, gerçek Redis 429 + tam `Retry-After`, kesintide `auth` fail-closed, tenant B cursor'ı 422 `TENANT_MISMATCH`, api havuzu 5 s/10 s + 57014 → 503, CORS/başlıklar). Üçlü inceleme GEÇTİ: architect-reviewer (MINOR 6 → 5 uygulandı: `CSRF_HEADER_NAME`/`RETRY_AFTER_HEADER` `@orbit/contracts`'ta, error-mapper tek AppError dalı, `refineConsistency`/`refineProduction`, `LimitTargets` tuple, test `createApiRedis`+`wireRateLimit`); security-auditor (MEDIUM 1 + LOW 3 → uygulandı: prod'da `TRUST_PROXY=true` reddi (XFF istemci seçimli; liste doğrulanır, hop sayısı yok — Fastify 5 sayıyı fail-closed sayar), prod'da `AUTH_COOKIE_SECURE=false` reddi, 5xx AppError gövdesinde mesaj/details maskesi, `read` scope iptal edemez); db-specialist (Düşük 5: ADR-0002 RLS ölçüm notu, ADR-0006 Cluster hash-tag + 50 ms bütçesi notu, 429 testinde T = 10 s, `mapInfrastructureError` 40P01/40001/53300 kapsamı ve authz harness Redis anahtar temizliği → plan §9 "Ertelenen"). `packages/db` idle-in-tx integration testi yeniden tasarlandı (postgres.js ölü sokete `nextWrite` TypeError'ı). security-auditor tanımı: ERTELENDİ (P4) → normal denetim (S8 + liste H) |
