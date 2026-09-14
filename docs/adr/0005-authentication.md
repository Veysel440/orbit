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
   güvenlik header'ları M7-P4.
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
- Güvenlik sertleştirme (rate limit, çift-token CSRF, header'lar, log redaction) M7-P4'e bağımlı.

## Doğrulama

- In-process mock IdP ile uçtan uca integration (start → IdP → callback → çerez → `/me`); PKCE / state / nonce / `code` tekrar kullanımı negatif testleri; proxy arkasında `redirect_uri` sabitliği.
- Spec'in üç testi: session lookup, token hash lookup, yanlış tenant → 401/403 eşlemesi (plan §11.2 #3-#5).
- Askıya alınan üye → aynı istekte 403; çıkarılan üye → 401 + çerez temizleme; son-admin yarışı (advisory lock).
- RLS izolasyonu (5 tablo) + allowlist raporu (3 global tablo, gerekçeli); `orbit_app` global tablolarda DELETE hakkı yok.
- security-reviewer raporunda blocker yok.

## Uygulama notları

_M7-P2 uygulaması sonrasında doldurulur (kütüphane sürümleri, çerez öznitelikleri, sapmalar)._
