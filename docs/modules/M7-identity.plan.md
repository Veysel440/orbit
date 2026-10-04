# M7 — `identity` modülü uygulama planı (M7-P2)

> Kaynak: [M7-authz.md](./M7-authz.md) · [docs/plan.md → M7](../plan.md) (satır 1789-1972; M7-P2 prompt'u 1949-1955) · Kararlar: [ADR-0001](../adr/0001-modular-monolith.md) / [ADR-0002](../adr/0002-multi-tenancy-rls.md) / [ADR-0003](../adr/0003-outbox-events.md) / [ADR-0004](../adr/0004-authz-model.md) + **[ADR-0005](../adr/0005-authentication.md)** (§3 bu ADR'nin kopyasıdır; kanonik metin ADR dosyasında)
> Paket: `packages/modules/identity` (`@orbit/identity`) + `packages/contracts` (authz planında öngörülen paket burada **ilk kez** oluşturulur) + `apps/api` (auth plugin'leri, composition root, CLI) + `apps/worker` (oturum temizleme job'u)
> Önkoşul: Faz 0 tamamlandı. authz planı onaylı ([M7-authz.plan.md](./M7-authz.plan.md)); authz **henüz uygulanmadı** → identity, authz'ye **port** üzerinden bağlanır (`TenantProvisioningPort`), P3'te gerçek fonksiyon takılır.
> Bu belge M7-P2'nin plan çıktısıdır; **kod içermez**. Uygulama: `/implement-module identity`.

## Durum
- [x] Plan onaylandı (2026-09-14) — §13'teki 20 maddenin tümü kabul; ek notlar: K8 dağıtım kısıtı `docs/api/README.md`'de ayrı uyarı bloğu; madde 12 (authz `tokenScopes` düzeltmesi) `M7-authz.plan.md`'ye işlendi
- [x] Dokümanlar yazıldı: bu dosya, `docs/adr/0005-authentication.md`, `docs/adr/README.md`, `docs/events.md`, `docs/api/README.md`, `docs/modules/M7-authz.md`, `docs/modules/M7-authz.plan.md` (K11 + tokenScopes), ADR-0002 uygulama notu
- [x] Uygulama (`/implement-module identity`, M7-P2, 2026-09-15) — `packages/contracts`, `0002_identity.sql` + Drizzle şemaları + allowlist,
      `packages/modules/identity` (domain/application/infrastructure/http/jobs/testing), `apps/api` (config, plugin'ler, `identity.ts`, CLI),
      `apps/worker` purge job. Testler: unit 257 (identity 75, api 29, contracts 8, db 42, core 73, worker 30) · integration 73
      (identity 9 — mock IdP ile gerçek `openid-client`; api 2 tam yığın; db 42; worker 20). Sapmalar: **§3 madde 4/K3 "ESLint
      no-restricted-syntax"** yerine kaynak taraması testi `packages/db/test/unit/module-table-ownership.test.ts` (ESLint `files`
      glob'ları bu Windows/non-ASCII yolda güvenilir eşleşmedi); slug regex min 3 karakter olacak şekilde düzeltildi
      (`^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$`); `POST /auth/dev/login` yanıtı `{ tenantId, userId, expiresAt }`; identity wiring
      `apps/api/src/identity.ts` (`wireIdentity(config)`); `/me/api-tokens` POST için `SESSION_REQUIRED` alt kodu.
- [x] `/implement-module authz` (M7-P3, 2026-09-15) — `wireIdentity` varsayılanı `createTenantProvisioningPort` (authz), `pnpm tenant:provision -- --slug acme` çalıştırıldı

---

## 0. Bağlam

**Neden şimdi:** Faz 1'in ilk yarısı. Aktör (`Actor`), tenant bağlamı (`request.ctx`), üyelik/grup okuma port'u ve `authz.changed`'i tetikleyen üyelik event'leri olmadan authz (P3) ve ondan sonraki hiçbir modül (M1 projeler, M2 workflow…) çalışamaz; e2e "login → proje → issue" zinciri login ile başlar (docs/plan.md §9, §10 hafta 2-3).

**Kapsam (M7-P2 prompt'u):** `tenants`, `users`, `tenant_members`, `groups`, `group_members`, `sessions`, `api_tokens` migration'ları (RLS dahil; `users`/`tenants` global → RLS yok), OIDC login, `authenticate` + `tenantContext` plugin'leri, `/me`; integration testler: session, token hash lookup, yanlış tenant → 403. Ek: `user_identities` (OIDC bağlantısı), servis hesapları (spec "service account"), tenant yaratma CLI'ı + dev seed, oturum temizleme job'u, authz'nin beklediği `IdentityReadPort` ve event'ler.

**Kapsam dışı (v2 / başka adım):** SAML/SSO ve tenant başına IdP konfigürasyonu (v2, plan §1.3), self-serve kayıt ve `POST /tenants` (MVP "tek tenant", CLI ile), davet e-postası (M10), rate limit / CSRF çift-token / güvenlik header'ları / log redaction (M7-P4), tenant silme akışı (soft→hard, v2), `GET /me/tenants` tenant seçici (v2), web login sayfası (Faz 5 UI; API dev-login ile e2e yapılır), argon2 parola (parola yok — OIDC).

**Repo tespiti (keşif):** hiçbir modül paketi yok → identity **ilk uygulanan modül**; `packages/contracts` README'den ibaret; repo'da auth kütüphanesi yok (`jose`, `@fastify/cookie`, `openid-client`, `@auth/*` hiçbiri); `apps/web` tek boş sayfa; `packages/db/src/cli/seed.ts` **migrator** rolüyle çalışıyor (tenant-scoped yazım için uygun değil, `db.tenant()` bypass rolünü reddeder); `checkRlsCoverage` allowlist testi (`roles-and-rls.test.ts:101`) tam kümeyi assert ediyor; `apps/api` config testi `loadConfig({})` sonucunu birebir assert ediyor ve `apps/api/src` altında `orbit_migrator|DATABASE_URL_MIGRATOR` metnini yasaklıyor; `turbo.json` `test:int.env` yalnızca 4 değişken geçiriyor; Postgres 16; migration sırası: `0002_identity.sql` (README'de zaten bekleniyor), authz `0003`.

---

## 1. Hedef ve garanti seti

| Garanti | Nasıl |
|---|---|
| Kimlik bilgisi tenant'a bağlı; RLS bozulmaz | Oturum çerezi ve API token **tenant id'yi taşır** (`<tenantId>.<secret>` / `orbt_<tenantId>_<secret>`); doğrulama `db.tenant(tenantId)` içinde, `sessions`/`api_tokens` **standart RLS'li**. Global tablo yalnızca `tenants`, `users`, `user_identities` (gerekçeli allowlist) |
| Sırlar DB'de düz durmaz | Oturum/token sırrı 32 bayt rastgele; DB'de yalnızca `sha256` hash; token düz metni bir kez döner |
| OIDC akışı standart ve güvenli | Authorization Code + **PKCE (S256)** + `state` + `nonce`; akış durumu **şifreli (JWE) kısa ömürlü çerez**de (tablo yok); `redirect_uri` sabit; `returnTo` yalnızca göreli yol |
| Üyelik değişikliği anında etkili | `authenticate` her istekte `tenant_members`'ı taze okur (cache yok); askıya alma → oturum **durur ama iptal edilmez**, sonraki istek 403 `MEMBERSHIP_SUSPENDED` (geri alma sorunsuz, logout yine mümkün); çıkarma → oturum/token satırları CASCADE ile silinir → 401 + çerez temizlenir |
| Tenant asla yöneticisiz kalmaz | "Son aktif tenant admin" invariant'ı komutta + `pg_advisory_xact_lock` ile yarışsız (§6.3) |
| Değişiklik varsa event vardır | Her komut aynı tx'te `publishToOutbox`; authz consumer'larının beklediği `tenant_member.*` / `group_members.changed` / `group.deleted{memberIds}` şekilleri (docs/events.md "planlanan" satırları) burada kesinleşir |
| Yeni tablo RLS'siz kalamaz | 5 tenant tablosu şablonla; 3 global tablo `DEFAULT_RLS_ALLOWLIST`'te gerekçeli (`db:check-rls` "izinli" satırı) |

---

## 2. Karar özeti (spec'ten sapmalar ve tercihler)

| # | Konu | Karar | Gerekçe / alternatif |
|---|---|---|---|
| K1 | OIDC kütüphanesi | **`openid-client` v6** (Authorization Code + PKCE, discovery) + **kendi `sessions` tablomuz**; **Auth.js kullanılmaz** | Stack tablosu (plan.md:120) "Auth.js (OIDC) + kendi session tablosu" diyor; ancak Auth.js'in değeri (çok provider, Next.js entegrasyonu, kendi adapter şeması) bizde kullanılmıyor, `@auth/fastify` deneysel, adapter tabloları tenant/RLS modelimize uymuyor, oturumu zaten biz tutuyoruz. Gerekçe ve alternatifler → **ADR-0005 (§3)** |
| K2 | Oturum modeli | Tenant-scoped **opak** oturum: çerez `orbit_sid=<tenantId>.<secret>` (`Secure` iken `__Host-orbit_sid`); DB `sessions (tenant_id, secret_hash)`; absolute 30 gün, idle 7 gün (kayan `last_seen_at`, ≤ 5 dk'da bir, **auth okuma tx'inin dışında** koşullu UPDATE); kullanıcı×tenant başına ≤ 20 **canlı** oturum (yumuşak sınır); tarayıcıda mevcut `orbit_sid` varken yeni login o oturumu `rotated` ile iptal eder | JWT (stateless) iptal edilemez; `@fastify/session` genel amaçlı (tenant/hash modeli yok). Çerez host-scoped'tur: aynı tarayıcıda tenant B'ye login A'nın çerezini ezer (sızıntı değil, kimlik tenant'a bağlı); web istemcisi `/me.tenant.slug` ile route'u karşılaştırır. Spec edge-case: "oturum tenant-scoped; tenant değiştirme = yeni context" |
| K3 | Global tablolar | `tenants`, `users`, `user_identities` allowlist'te (gerekçeli; ADR-0002 §1 zaten öngörüyor); `sessions`/`api_tokens` **RLS'li**. Erişim sözleşmesi: bu üç tabloya yalnızca `@orbit/identity` infrastructure'ı dokunur — ESLint `no-restricted-syntax` (`schema.users|tenants|userIdentities` üye erişimi identity dışında yasak) + security-reviewer maddesi | Kimlik bilgisi tenant id taşıdığı için tenant tx'i açılabilir → RLS bozulmaz. `user_identities` global kalır: "(issuer, subject) → tam bir kullanıcı" yalnızca global tabloda garanti edilir. `citext` **kullanılmaz**: e-posta ASCII-only doğrulanır (MVP), uygulama `toLowerCase()` ile normalize eder, DB'de `UNIQUE (lower(email))` (CHECK yok — JS/PG locale farkı 500 üretmesin) |
| K4 | Tenant yaratma | **CLI** (`pnpm tenant:create`) + dev seed; HTTP `POST /tenants` **yok** (MVP tek tenant, plan §1.2; self-serve v2) | Bootstrap döngüsü (oturum tenant-scoped → "tenant'sız oturum" gerekmez) |
| K5 | Üyelik edinme | Tenant admin **e-posta ile davet** eder (`invited`); kullanıcı doğrulanmış e-posta ile OIDC'den girince `active` olur; davet e-postası yok (M10), UI listede "davetli" gösterir | Alan allowlist'i (`settings.autoJoinDomains`) v2 |
| K6 | Tenant çözümü | Login'de `?tenant=<slug>`; sonrasında kimlik bilgisinden (`subdomain/header` yok) | Subdomain/host çözümü web katmanının işi; API slug alır. `GET /me/tenants` v2 (RLS altında çapraz-tenant listeleme yok) |
| K7 | Callback metodu | `GET /auth/oidc/callback` (`response_mode=query`) | Spec `POST` yazıyor; `SameSite=Lax` çerez yalnızca **üst düzey GET** navigasyonda gönderilir → `form_post` (POST) callback'inde flow çerezi gelmez. `form_post` v2 (`None; Secure` ile) |
| K8 | CSRF (MVP tabanı) | `SameSite=Lax` + çerezle gelen **mutasyon** isteklerinde (`/auth/logout` dahil) `X-Requested-With: orbit` başlığı zorunlu (403 `CSRF_HEADER_REQUIRED`); çift-token/rate limit M7-P4 | Ucuz ve etkili; Bearer isteklerinde gerekmez. **Dağıtım kısıtı:** web ve API aynı site (aynı kayıtlı alan, ör. `app.orbit.example` / `api.orbit.example`) olmalı; değilse `SameSite=None; Secure` ve başlık kontrolü tek savunma olur (docs/api/README) |
| K9 | API token biçimi | `orbt_<tenantId hex 32>_<secret base64url 43>`; `scopes ⊆ {read, write, admin}` (authz K9); `token_prefix` = tam token'ın ilk 12 karakteri (`orbt_ab12…`) gösterim için; `expires_at` opsiyonel, en çok 2 yıl | Spec "hash'li"; tenant id ön eki RLS içinde arama sağlar |
| K10 | Servis hesabı | `users.kind = 'service'` (e-posta yok, OIDC yok), tenant admin yaratır; yalnızca API token ile kimlik | Spec'te var; küçük. `Actor.kind='service'` + `tokenScopes` → authz scope daraltması `tokenScopes` varlığına bakmalı (authz planı §6.4 küçük düzeltme, §13) |
| K11 | Grup üyeliği event'i | Tek event `group_members.changed { groupId, added[], removed[] }` (added/removed çifti yerine) | Replace (`PUT`) tek state değişikliği = tek event; authz invalidator her iki listedeki kullanıcıların gen'ini yeniler. docs/events.md ve authz planı §8.2 satırı güncellenir |
| K12 | Seed'in yeri | Dev seed ve tenant CLI **`apps/api/src/cli/`** (uygulama rolü, `createDb(DATABASE_URL)` + modüller); kök `pnpm db:seed` → `pnpm --filter @orbit/api seed`; `packages/db` seed'i kaldırılır | `packages/db` modüllere bağımlı olamaz (yön tersine döner); migrator bağlantısı `db.tenant()` tarafından reddedilir |
| K13 | Plugin yerleşimi | Kimlik mantığı identity'de (`auth.authenticate(credential)`, `auth.resolveContext`), Fastify yapıştırıcısı `apps/api/src/plugins/{authenticate,tenant-context}.ts` (spec §3 repo yapısı) | Aynı `authenticate()` M3 realtime WS el sıkışmasında da kullanılır |
| K14 | Dev login | `POST /auth/dev/login` yalnızca `AUTH_DEV_LOGIN=true` **ve** `NODE_ENV !== 'production'` (config şeması prod'da reddeder); kapalıyken route **hiç kaydedilmez** (404), açıkken boot'ta warn; OIDC ile aynı `completeLogin` yolundan geçer (üyelik şartı aynı) | Yerel geliştirme IdP'siz. e2e/integration için birincil mekanizma HTTP değil: test harness'ı oturum satırını doğrudan yazar ve çerezi verir (`context.addCookies`) |
| K15 | Kullanıcı e-posta değişimi (IdP'de) | doğrulanmış e-posta ve çakışma yoksa güncellenir; çakışırsa eski kalır + warn. İlk OIDC bağlantısında davet placeholder'ının adı/avatarı claim'lerle **üzerine yazılır** | Kimlik anahtarı `(issuer, subject)`; e-posta ikincil |
| K16 | E-posta doğrulama güveni | `email_verified` claim'i `true` ise doğrulanmış; claim **yoksa** `OIDC_TRUST_EMAIL=true` ise doğrulanmış sayılır (Microsoft Entra ID gibi claim'i vermeyen IdP'ler), aksi halde `EMAIL_NOT_VERIFIED` | E-posta ile bağlama yalnızca **operatörün kontrol ettiği tek IdP** olduğu için güvenli (ADR-0005 varsayımı); tenant başına IdP (v2) issuer'lar arası e-posta bağlaması yapmamalı |
| K17 | Proxy / redirect_uri | Token isteğinde `redirect_uri` `OIDC_REDIRECT_URI` + gelen query string'den kurulur (`request.url`/Host'tan **değil**); `TRUST_PROXY` config'i (Fastify `trustProxy`) şimdi eklenir (`sessions.ip` doğru); OIDC discovery **lazy + retry** (boot IdP'ye bağımlı değil); `allowInsecureRequests` yalnızca prod dışı | Reverse proxy arkasında `request.url` iç origin verir → `invalid_grant` |

---

## 3. ADR-0005 taslağı — Kimlik doğrulama: OIDC (openid-client) + tenant-scoped opak oturumlar (Auth.js yerine)

> Kanonik metin: [docs/adr/0005-authentication.md](../adr/0005-authentication.md) (kabul edildi 2026-09-14). Aşağıdaki kopya plan bütünlüğü için tutulur; değişiklik önce ADR dosyasına yazılır.

- **Durum:** Kabul edildi (2026-09-14, M7-P2 planıyla birlikte). Uygulama notları M7-P2 sonrasında eklenir.
- **Kapsam:** `packages/modules/identity`, `apps/api` (plugin'ler, `/auth/*`), `apps/web` (Faz 5: login yönlendirmesi), `packages/contracts` (`Actor`, `RequestContext`).
- **İlgili:** ADR-0002 (global tablolar, RLS), ADR-0004 (Actor/token scope sözleşmesi), plan.md §2 stack tablosu "Auth" satırı (bu ADR onu günceller).

### Bağlam
Gereksinimler: (1) kurumsal IdP ile OIDC login (Google/Microsoft/Keycloak/Okta), SAML v2; (2) oturum **tenant-scoped** ve **iptal edilebilir** (askıya alma anında etkili); (3) API token'ları (hash + scope) ve servis hesapları aynı `authenticate` yolundan; (4) RLS modeli: kimlik bilgisi doğrulaması tenant tx'i içinde yapılabilmeli; (5) Next.js UI ile Fastify API ayrı origin'lerde (`:3000` / `:4000`), realtime WS (M3) aynı oturumu doğrulamalı; (6) test: IdP'siz integration (in-process mock) ve e2e.

### Karar
1. **OIDC istemcisi `openid-client` v6** (discovery, Authorization Code + PKCE S256, `state`/`nonce` doğrulaması, `id_token` imza doğrulaması). Tek global provider (env); tenant başına IdP v2.
2. **Oturum bizim tablomuzda:** opak sır (32 bayt) → çerez `orbit_sid=<tenantId>.<secret>`; DB'de `sha256` hash; `sessions` RLS'li; kayan idle + absolute TTL; iptal = satır güncelleme. **JWT oturum yok.**
3. **Akış durumu şifreli çerezde** (`jose` JWE `dir`+`A256GCM`, anahtar `AUTH_SECRET`'ten HKDF `info='orbit-auth-flow-v1'`; `iss/aud/exp` doğrulanır): `state`, `nonce`, `code_verifier`, `tenantId`, `returnTo`, 10 dk, `Path=/auth`, `Domain` yok. Sunucu tarafında pre-auth tablo yok → tek-kullanımlık değildir: sızan flow çerezi + yakalanan `code` 10 dk içinde login sağlar (kabul edilen risk; `code` zaten IdP'de tek kullanımlık, çerez HttpOnly+şifreli).
4. **Auth.js kullanılmaz.** Kütüphane sınırı: `OidcPort` arayüzü (`buildAuthorizationUrl`, `exchangeCode`) — `openid-client` bunun tek adaptörü; unit'te fake, integration'da elle yazılmış in-process mock IdP (`jose` `SignJWT` + discovery/jwks/authorize/token, ~100 satır; `oauth2-mock-server` yedek).
5. **API token** ve **servis hesabı** aynı `authenticate()` fonksiyonunda (Bearer); scope daraltması authz'de.
6. **E-posta ile bağlama güven varsayımı:** tek, operatör kontrolündeki IdP; `email_verified` (ya da `OIDC_TRUST_EMAIL`) olmadan e-posta ile bağlama yok. Tenant başına IdP (v2) geldiğinde issuer'lar arası e-posta bağlaması **yapılmaz** (yalnızca `(issuer, subject)`).

### Alternatifler
| Seçenek | Ne verir | Neden reddedildi |
|---|---|---|
| **Auth.js** (`@auth/core` + `@auth/fastify` ya da Next.js tarafında `next-auth`) | Onlarca provider, oturum/adapter altyapısı, UI entegrasyonu | (a) `@auth/fastify` deneysel; (b) DB adapter şeması (`accounts`, `sessions`, `verification_tokens`) tenant-scoped/RLS modelimize uymaz — oturumu zaten kendimiz tutuyoruz, Auth.js'in ana değeri kullanılmaz; (c) Next.js tarafında çalıştırılırsa API ve WS ayrı bir doğrulama katmanı ister (JWT paylaşımı, iki doğruluk kaynağı); (d) OIDC-only ihtiyaç için `openid-client` daha küçük ve standartlara birebir. |
| **Lucia** (stack tablosundaki alternatif) | Oturum kütüphanesi | Proje 2025'te kütüphane olmaktan çıkıp "öğrenme kaynağı"na döndü; zaten önerdiği şey elle yazılan oturum tablosudur — bizim K2. |
| **Keycloak/IdP oturumunu doğrudan kullanmak** (stateless JWT, her istekte imza doğrulama) | Sunucuda oturum yok | İptal edilemez (askıya alma IdP token ömrüne bağlı), tenant-scoped değil, çerezde büyük JWT; API token/servis hesabı için yine kendi tablomuz gerekir. |
| **`@fastify/session` / `@fastify/secure-session`** | Hazır oturum deposu/çerez | Genel amaçlı; tenant id'li hash arama, RLS içinde doğrulama, "oturumlarım"/toplu iptal gibi ihtiyaçlar özel tablo ister; kazanım yok. |
| **Kendi OIDC istemcisi** (`oauth4webapi` üstüne) | Daha az bağımlılık | `openid-client` v6 zaten `oauth4webapi` üstünde; doğrulamaları (nonce, at_hash, JWKS cache) yeniden yazmak risk. |

### Sonuçlar
**Olumlu:** oturum ve tenant modeli bize ait, RLS bozulmaz; askıya alma anında etkili; WS/HTTP/CLI aynı `authenticate()`; stack tablosundaki "SSO'ya açık" korunur (`openid-client` ile herhangi bir OIDC IdP; SAML v2'de ayrı adaptör).
**Olumsuz / kabul edilen:** provider başına "kolay entegrasyon" yok (OIDC dışı sosyal login istenirse ayrı iş); flow çerezi 4 KB sınırı içinde kalmalı (küçük payload); e-posta değişimi/bağlantı kuralları bizde (K15); güvenlik sertleştirme M7-P4'e bağımlı (rate limit, header'lar).
### Doğrulama
In-process mock IdP ile uçtan uca integration (start → IdP → callback → çerez → `/me`); PKCE/state/nonce negatif testleri; suspended üye → aynı istekte 403 (oturum korunur); token hash lookup; RLS izolasyonu (5 tablo) + allowlist raporu (3 global tablo); proxy arkasında `redirect_uri` sabitliği.

---

## 4. Paket yapısı ve bağımlılıklar

```
packages/contracts/                       (YENİ @orbit/contracts — deps: zod)                       [authz planı §4 ile aynı; burada oluşturulur]
  src/index.ts, src/validation.ts (parseOrThrow → ValidationError), src/request-context.ts (Actor, TokenScope, RequestContext, MembershipStatus),
  src/identity.ts (HTTP girdi/çıktı şemaları, event payload şemaları), src/authz.ts (P3'te dolar; şimdi Actor/TokenScope buradan re-export)
packages/modules/identity/                (@orbit/identity — deps: @orbit/core, @orbit/db, @orbit/contracts, zod, drizzle-orm, openid-client ^6, jose ^6,
                                           fastify + @fastify/cookie (http yapıştırıcı tipleri); dev: vitest, postgres, fast-check; mock IdP elle yazılır (test/fixtures/mock-idp.ts),
                                           `oauth2-mock-server` yalnızca fallback)
  package.json, tsconfig.json, vitest.config.ts, vitest.int.config.ts, README.md
  src/index.ts                            createIdentity(deps) → IdentityModule; port tipleri; provisioning port; re-export'lar
  src/domain/
    tenant.ts                             slug/ad kuralları, reserved slug listesi, settings şeması
    user.ts                               e-posta normalizasyonu, ad, kind, profil güncelleme kuralları
    membership.ts                         status makinesi, son-admin kuralı (saf: canDemote/canSuspend/canRemove)
    group.ts                              ad/limit kuralları
    session.ts                            SessionPolicy (ttl/idle/max), isAlive(session, now)
    credentials.ts                        sır üretimi/format (encodeSessionCookie/parse, encodeApiToken/parse, sha256)  — node:crypto, saf
    oidc-claims.ts                        claims → LinkDecision (link by sub / by verified email / create / reject)
  src/application/
    ports.ts                              OidcPort, TenantProvisioningPort, FlowCookieCodec(?)→ infrastructure, Clock/Logger
    auth/ start-login.ts, complete-login.ts, dev-login.ts, logout.ts, authenticate.ts, resolve-context.ts
    tenants.commands.ts, members.commands.ts, groups.commands.ts, api-tokens.commands.ts, service-accounts.commands.ts, users.commands.ts
    queries.ts                            me, members list (keyset), groups, tokens, display resolver, resolveUsers(q)
    read-port.ts                          IdentityReadPort implementasyonu (authz için)
  src/infrastructure/
    drizzle-identity-repository.ts        8 tablo; PG hata eşlemesi (23505→Conflict, 23503→Validation/Conflict)
    openid-client-adapter.ts              OidcPort gerçek adaptörü (discovery cache, PKCE, exchange, claims)
    flow-cookie.ts                        jose JWE encrypt/decrypt (HKDF anahtar), TTL
  src/http/
    routes.ts                             registerIdentityRoutes(app, { db, identity, cookies })  — /auth/*, /me, /members, /groups, /service-accounts, /me/api-tokens
    schemas.ts                            contracts'tan param/body/response
    auth-state.ts                         Fastify tip genişletmeleri: request.auth, request.ctx, route config { auth: 'public' | 'authenticated' | 'member' }
  src/events/                             yalnızca payload builder'ları (consumer yok)
  src/jobs/purge-sessions.ts              purgeExpiredSessions(db, clock) — worker BullMQ job'u çağırır
  test/unit/**, test/integration/** (+ global-setup.ts: orbit_test_identity), test/fixtures/**
packages/db/migrations/0002_identity.sql  + packages/db/src/schema/{tenants,users,user-identities,tenant-members,groups,group-members,sessions,api-tokens}.ts
packages/db/src/rls.ts                    DEFAULT_RLS_ALLOWLIST += tenants, users, user_identities (gerekçe); test güncellemesi
packages/db/src/cli/seed.ts               kaldırılır (kök db:seed api'ye yönlenir, K12)
apps/api/src/plugins/{authenticate,tenant-context}.ts, src/config.ts (AUTH_*/OIDC_*), src/app.ts (deps), src/server.ts, src/cli/{seed,tenant}.ts, package.json (scripts seed/tenant:create, deps @fastify/cookie)
apps/worker/src/main.ts, src/jobs.ts      repeatable job identity.purge-sessions (günlük)
eslint.config.js                          no-restricted-syntax: `schema.users|tenants|userIdentities` üye erişimi packages/modules/identity dışında yasak (K3)
turbo.json / .env.example / .github/workflows/ci.yml  (yeni env'ler; integration mock in-process → CI'da IdP servisi gerekmez)
```

Katman kuralı: `domain/` yalnızca `@orbit/core` + `@orbit/contracts` + `node:crypto`; `application/` port'larla; `infrastructure/` Drizzle/openid-client/jose; `http/` Fastify.

---

## 5. Veri modeli — `packages/db/migrations/0002_identity.sql`

Kurallar `packages/db/CLAUDE.md`. Global tablolarda `tenant_id` yok → "index'in ilk sütunu tenant_id" kuralı uygulanmaz (allowlist gerekçesinde belirtilir). FK'lar RLS'li tablodan global tabloya (`users(id)`, `tenants(id)`) serbest; tenant tabloları arasında **bileşik** `(tenant_id, …)` (ADR-0004 gerekçesi: FK kontrolü RLS'i atlar).

### 5.1 Global — `tenants`, `users`, `user_identities` (RLS yok; allowlist)
```sql
CREATE TABLE tenants (
  id          uuid PRIMARY KEY,
  slug        text NOT NULL CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$'),  -- 3..40, küçük harf; reserved liste uygulamada
  name        text NOT NULL,
  plan        text NOT NULL DEFAULT 'free',
  settings    jsonb NOT NULL DEFAULT '{}',        -- zod: { locale?, timezone?, autoJoinDomains?: [] (v2) }
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz                          -- soft delete (akış v2); login/tenantContext deleted → 404
);
CREATE UNIQUE INDEX tenants_slug ON tenants (slug);                     -- login: slug → tenant

CREATE TABLE users (
  id          uuid PRIMARY KEY,
  kind        text NOT NULL DEFAULT 'user' CHECK (kind IN ('user','service')),
  email       text,                               -- uygulama: trim + ASCII-only doğrulama + toLowerCase(); service hesabında NULL
  name        text NOT NULL,
  avatar_url  text,
  locale      text,
  timezone    text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),   -- updated_at uygulama tarafından yazılır (trigger yok)
  CHECK ((kind = 'user') = (email IS NOT NULL))
);
CREATE UNIQUE INDEX users_email ON users (lower(email)) WHERE email IS NOT NULL;  -- davet/login e-posta araması; citext yerine lower() (K3); CHECK yok (JS/PG locale farkı)

CREATE TABLE user_identities (                    -- OIDC bağlantısı: (issuer, subject) → user
  id            uuid PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  issuer        text NOT NULL,
  subject       text NOT NULL,
  email         text,                             -- IdP'nin son bildirdiği e-posta (tanılama)
  last_login_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issuer, subject)                        -- callback'te tek arama
);
CREATE INDEX user_identities_by_user ON user_identities (user_id);       -- kullanıcının bağlantıları / cascade

GRANT SELECT, INSERT, UPDATE ON tenants, users, user_identities TO orbit_app;   -- DELETE yok: silme akışları v2 (migrator/job)
```
Allowlist gerekçeleri (`DEFAULT_RLS_ALLOWLIST`): `tenants` "kiracı kaydı; tenant_id'si yok, slug ile login öncesi okunur; yalnızca @orbit/identity dokunur, orbit_app DELETE hakkı yok" · `users` "global kullanıcı (ADR-0002 §1): bir kullanıcı birden çok tenant'ta üye; tenant verisine erişim tenant_members join'i ile; yalnızca identity dokunur" · `user_identities` "OIDC (issuer, subject) → user bağlantısı; login öncesi (tenant bağlamı yokken) okunur; PII yalnızca e-posta". `roles-and-rls.test.ts:101` beklenen küme → `['outbox_events','schema_migrations','tenants','user_identities','users']`; ADR-0002 uygulama notlarına satır.

### 5.2 Tenant tabloları (RLS şablonu)
```sql
CREATE TABLE tenant_members (
  tenant_id       uuid NOT NULL REFERENCES tenants (id),
  user_id         uuid NOT NULL REFERENCES users (id),
  status          text NOT NULL CHECK (status IN ('invited','active','suspended')),
  is_tenant_admin boolean NOT NULL DEFAULT false,
  invited_by      uuid, invited_at timestamptz, joined_at timestamptz, suspended_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX tenant_members_by_status ON tenant_members (tenant_id, status, user_id);   -- üye listesi, listActiveMemberIds (authz), davetliler
CREATE INDEX tenant_members_active_admins ON tenant_members (tenant_id) WHERE is_tenant_admin AND status = 'active';  -- son-admin sayımı (index-only count; servis hesapları uygulamada admin olamaz)

CREATE TABLE groups (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants (id),
  name text NOT NULL, description text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)                                                   -- bileşik FK hedefi
);
CREATE UNIQUE INDEX groups_name ON groups (tenant_id, lower(name));      -- ad tekil (büyük/küçük harf duyarsız)

CREATE TABLE group_members (
  tenant_id uuid NOT NULL, group_id uuid NOT NULL, user_id uuid NOT NULL,
  added_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, group_id, user_id),
  FOREIGN KEY (tenant_id, group_id) REFERENCES groups (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id)  REFERENCES tenant_members (tenant_id, user_id) ON DELETE CASCADE   -- üye çıkarılınca grup üyeliği düşer
);
CREATE INDEX group_members_by_user ON group_members (tenant_id, user_id, group_id);   -- getGroupIdsOf (authz sıcak yolu), index-only

CREATE TABLE sessions (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL, user_id uuid NOT NULL,
  secret_hash   text NOT NULL,                     -- sha256(secret) hex
  method        text NOT NULL CHECK (method IN ('oidc','dev')),
  ip inet, user_agent text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,              -- absolute (30 gün)
  revoked_at    timestamptz, revoke_reason text,   -- logout | admin | suspended | max_sessions | rotated
  FOREIGN KEY (tenant_id, user_id) REFERENCES tenant_members (tenant_id, user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX sessions_secret   ON sessions (tenant_id, secret_hash);                 -- authenticate: tek satır
CREATE INDEX sessions_by_user         ON sessions (tenant_id, user_id, expires_at) WHERE revoked_at IS NULL;   -- "oturumlarım", toplu iptal, ≤ 20 canlı oturum kuralı (expires_at ile canlılık süzülür)
CREATE INDEX sessions_by_expiry       ON sessions (tenant_id, expires_at);                  -- purge job

CREATE TABLE api_tokens (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL, user_id uuid NOT NULL,
  name          text NOT NULL,
  secret_hash   text NOT NULL, token_prefix text NOT NULL,   -- prefix: tam token'ın ilk 12 karakteri `orbt_…` (listeleme)
  scopes        text[] NOT NULL CHECK (cardinality(scopes) >= 1 AND scopes <@ ARRAY['read','write','admin']::text[]),
  created_by    uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz, expires_at timestamptz, revoked_at timestamptz,
  FOREIGN KEY (tenant_id, user_id) REFERENCES tenant_members (tenant_id, user_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX api_tokens_secret ON api_tokens (tenant_id, secret_hash);              -- Bearer arama
CREATE INDEX api_tokens_by_user       ON api_tokens (tenant_id, user_id) WHERE revoked_at IS NULL;   -- listeleme, ≤ 50 kuralı
-- 5 tabloya rls.sql şablonu (ENABLE + FORCE + tenant_isolation + GRANT SELECT, INSERT, UPDATE, DELETE TO orbit_app)
```
`-- down`: api_tokens → sessions → group_members → groups → tenant_members → user_identities → users → tenants. Drizzle şema dosyaları aynı PR'da; `drizzle-kit generate` boş diff.

---

## 6. Domain

### 6.1 Tipler (contracts)
```ts
type TokenScope = 'read' | 'write' | 'admin';
type Actor = { userId: string; kind: 'user' | 'api_token' | 'service'; tokenScopes?: readonly TokenScope[] };
type MembershipStatus = 'invited' | 'active' | 'suspended';
type RequestContext = { tenantId: string; tenantSlug: string; requestId: string; actor: Actor; membership: { status: MembershipStatus; isTenantAdmin: boolean } };
type AuthState =                                                     // authenticate() çıktısı (request.auth)
  | { kind: 'session'; tenantId; sessionId; userId; userKind: 'user'|'service'; membership: {...} }
  | { kind: 'api_token'; tenantId; tokenId; userId; userKind; scopes: TokenScope[]; membership: {...} };
type OidcClaims = { issuer: string; subject: string; email: string | null; emailVerified: boolean; name: string | null; avatarUrl: string | null };
```
### 6.2 Kimlik bilgisi biçimleri (`domain/credentials.ts`, saf)
- Sır: `randomBytes(32)` → base64url (43 karakter). Hash: `sha256(secret)` hex (sır yüksek entropili → KDF gerekmez; argon2 yok).
- Oturum çerezi değeri: `<tenantId uuid>.<secret>`; parse: regex, uuid doğrulaması → `{ tenantId, secret }` | null.
- API token: `orbt_<tenantId hex 32>_<secret>`; parse aynı. `token_prefix = token.slice(0, 12)`.
- Çerez: `orbit_sid` (`Secure` iken ad `__Host-orbit_sid`, o zaman `Domain`/`Path=/` sabit), `HttpOnly`, `SameSite=Lax`, `Path=/`, `Max-Age` = kalan absolute TTL; `AUTH_COOKIE_DOMAIN` yalnızca `Secure` değilken (yerel) anlamlı. Çerezle gelen istek 401 aldığında çerez **temizlenir** (ölü çerez 23 gün taşınmasın). `/auth/*`, `/me*`, token uçları `Cache-Control: no-store`.
- Flow çerezi: `orbit_auth`, `Path=/auth`, `Domain` yok, 10 dk, JWE (§3 madde 3). Aynı tarayıcıda paralel iki login → ikincisi birincinin çerezini ezer, birinci `FLOW_INVALID` alır (belgelenir).
- `returnTo`: yalnızca `/` ile başlayan, `//` ve `/\` ile başlamayan, kontrol karakteri içermeyen, ≤ 512 karakter göreli yol; ayrıca `new URL(returnTo, WEB_URL).origin === new URL(WEB_URL).origin`; aksi halde `/`.

### 6.3 Aggregate'ler ve invariant'lar
| Nesne | Invariant (ihlal → hata) |
|---|---|
| `Tenant` | slug regex + reserved (`www, api, app, auth, admin, static, assets, login, health`) (422); tekil (409); ad 1..100; `plan ∈ free\|team\|enterprise`; `deleted_at` dolu → login/tenantContext 404 |
| `User` | e-posta trim+lower, RFC-ish regex, ≤ 254 (422), tekil (409); ad 1..100 (boşsa e-posta yerel kısmı); `kind='service'` ↔ e-posta NULL; profil güncellemesi `name/avatar/locale/timezone` |
| `Membership` | geçişler: `∅→invited` (davet), `invited→active` (doğrulanmış e-posta ile login / dev-login), `active↔suspended`, `*→∅` (çıkarma). **Son aktif admin** askıya alınamaz / çıkarılamaz / düşürülemez (409 `LAST_TENANT_ADMIN`); kendi kendini çıkarma admin için aynı kural. Davetli admin sayılmaz; **servis hesabı admin olamaz** (422) ve sayılmaz. Yarış: demote/suspend/remove komutları tx'te **ilk ifade olarak** (`set_config` sonrası, hiçbir yazımdan önce) `pg_advisory_xact_lock(7265100007, hashtext(tenant_id::text))` alır (iki-int biçim: modül sabiti + tenant; PgBouncer tx modunda güvenli); `40P01` deadlock → 409 + istemci tekrar; promote lock almaz |
| `Group` | ad 1..100, tekil (409); tenant başına ≤ 500 grup, grup başına ≤ 10 000 üye (422); üye adayı `tenant_members` satırı olmalı (`invited`/`active`; `suspended` eklenemez ama mevcut kalır) |
| `Session` | absolute 30 gün, idle 7 gün: `isAlive = !revoked && expires_at > now && last_seen_at + idle > now`; `last_seen_at` yalnızca > 5 dk eski ise ve auth okuma tx'inin **dışında** (`UPDATE … WHERE last_seen_at < eşik`, `onResponse`'ta, hata yutulur) yazılır; kullanıcı×tenant ≤ 20 **canlı** oturum: 21. login en eski canlıyı `max_sessions` ile iptal eder (**yumuşak sınır**: eşzamanlı iki login 21 bırakabilir, kabul); logout = `revoked_at`; login anında tarayıcıda canlı `orbit_sid` varsa o oturum `rotated` |
| `ApiToken` | ad 1..100; scopes boş olamaz, tekil, katalog; `expires_at` gelecekte ve ≤ 2 yıl (opsiyonel; 422); kullanıcı×tenant ≤ 50 aktif (422); yalnızca sahibi (ya da tenant admin — servis hesapları için) iptal eder; `last_used_at` > 60 s eski ise okuma tx'i dışında yazılır |
| `OidcClaims → LinkDecision` (saf) | `(issuer, subject)` bağlantısı varsa → o kullanıcı; yoksa `verified(email)` (K16) → e-postaya göre kullanıcı varsa **bağla** (davet placeholder'ıysa ad/avatar claim'den yazılır), yoksa **yarat + bağla**; doğrulanmamış ve bağlantı yoksa → red `EMAIL_NOT_VERIFIED` (403). E-posta claim'i bağlı kullanıcının e-postasından farklıysa K15 |
| `Login sonucu` | tenant `deleted_at` → start'ta 404; üyelik yok → 403 `NOT_A_MEMBER` (tenant varlığı slug ile zaten biliniyor); `suspended` → 403 `MEMBERSHIP_SUSPENDED`; `invited` → aktive edilir (`joined_at`) + event; `active` → geçer |

### 6.4 `authenticate(credential, now)` → `AuthState | null` (application, DB ile) ve `resolveContext`
```
1. credential = Authorization: Bearer ? parseApiToken (geçersizse çereze DÜŞÜLMEZ) : cookie orbit_sid ? parseSessionCookie : null → null ⇒ 401
2. db.tenant(tenantId, tx, { accessMode: 'read only' }):
   session: SELECT s.*, m.status, m.is_tenant_admin, u.kind, t.slug, t.deleted_at FROM sessions s JOIN tenant_members m USING (tenant_id, user_id)
            JOIN users u ON u.id = s.user_id JOIN tenants t ON t.id = s.tenant_id WHERE s.tenant_id = $t AND s.secret_hash = $h
            → yoksa / !isAlive ⇒ 401 (çerez temizlenir)
   token:   aynı şekil api_tokens üzerinden (expires/revoked) ⇒ 401
3. dokunma (tx dışı, onResponse, koşullu): sessions.last_seen_at (> 5 dk) / api_tokens.last_used_at (> 60 s)
4. resolveContext(auth):
   tenant deleted_at → 403 { reason: 'TENANT_UNAVAILABLE' } (kimliği doğrulanmış özne tenant'ı zaten biliyor; 404 istemciyi şaşırtır)
   membership.status === 'suspended' → 403 { reason: 'MEMBERSHIP_SUSPENDED' } ; 'invited' (teorik) → 403 { reason: 'NOT_A_MEMBER' }
   actor = { userId, kind: userKind === 'service' ? 'service' : auth.kind === 'api_token' ? 'api_token' : 'user', tokenScopes: auth.kind === 'api_token' ? scopes : undefined }
   ctx = { tenantId, tenantSlug, requestId, actor, membership }
```
Tek salt-okunur tenant tx'i (1-2 index'li sorgu; replica'ya taşınabilir); cache yok (üyelik taze — authz planı bunu varsayar). Route auth seviyeleri (§9.1): `public` (1-4 atlanır) · `authenticated` (1-3; `/auth/logout`, `/me`, `/me/sessions*` — askıdaki üye de çıkış yapabilir, `/me` durumu bildirir) · `member` (varsayılan; 1-4).

---

## 7. Application — komutlar, sorgular, port'lar

### 7.1 Bağlam tipleri
`AuthzCtx` ile aynı biçim: `Ctx = { tx: TenantTx; tenantId: string }`, `CommandCtx = Ctx & { actor: Actor; requestId?: string | null }`. Global tablo işlemleri (`tenants` slug araması, `users`/`user_identities`) da aynı tx içinde yapılır (RLS'siz tablolar her tx'te görünür); login öncesi slug araması `db.db` (bağlamsız) ile.

### 7.2 Port'lar
```ts
interface OidcPort {
  buildAuthorizationUrl(p: { state; nonce; codeChallenge; redirectUri; scopes: string[] }): Promise<string>;
  exchangeCode(p: { callbackUrl: URL; codeVerifier; expectedState; expectedNonce; redirectUri }): Promise<OidcClaims>;   // id_token doğrulaması adaptörde
}
interface TenantProvisioningPort { provision(tx: TenantTx, p: { tenantId: string; actorId: string | null }): Promise<void>; }   // authz.provisionTenantDefaults (P3); P2'de no-op + warn
interface FlowCookieCodec { seal(payload: FlowState, ttlSec): Promise<string>; open(token: string): Promise<FlowState | null>; }   // jose JWE
```
authz'ye verilen: `IdentityReadPort { getMembership(tx, userId); getGroupIdsOf(tx, userId); listGroupMemberIds(tx, groupId); listActiveMemberIds(tx) }` — `identity.readPort` (authz planı §7.4 birebir). Ek public okuma: `users.getDisplayMany(tx, ids) → { id, name, avatarUrl, kind }[]` (M9 display resolver, M10, UI; tenant tx içinde yalnızca bu tenant'ın üyeleri, `invited` → sabit placeholder — A4 BG-44), `users.resolve(tx, q) → UserSummary[]` (M4 `assignee = "ahmet"` çözümü; ad/e-posta, ≤ 20 sonuç, aktif üyeler).

### 7.3 Komutlar (zod → invariant → repository → aynı tx `publishToOutbox`)
| Komut | Girdi | Çıktı | Yetki | Event |
|---|---|---|---|---|
| `tenants.create` | `{ slug, name, plan?, admin: { email, name? } }` | `{ tenant, adminUserId }` | CLI / seed (HTTP yok, K4) | `tenant.created`, `user.created`(varsa), `tenant_member.updated` (admin, active) — `TenantProvisioningPort.provision` aynı tx |
| `tenants.update` | `{ name?, settings? }` | `TenantDto` | tenant admin | `tenant.updated { changes }` |
| `auth.startLogin` | `{ tenantSlug, returnTo? }` | `{ redirectUrl, flowCookie }` | public | – |
| `auth.completeLogin` | `{ flow, callbackUrl, ip, userAgent, existingSessionCookie? }` | `Result<{ sessionCookie, returnTo }, LoginRejection>` (fırlatmaz: red de tx'i **commit** eder ki `auth.login_failed` outbox'ta kalsın) | public | `user.created`? `user.updated`? `tenant_member.updated`(invited→active)? `auth.session_revoked`(rotated, varsa) `auth.session_created`; red: `auth.login_failed { reason, email? }` |
| `auth.devLogin` | `{ tenantSlug, email, name? }` | `{ sessionCookie }` | flag (K14) | OIDC ile aynı (method 'dev') |
| `auth.logout` | – | – | session | `auth.session_revoked { reason: 'logout' }` |
| `auth.revokeSession` / `revokeOtherSessions` | `{ sessionId }` / – | – | sahibi (session) | `auth.session_revoked` — yönetici `revokeAllSessions { userId }` A4'te (BL-64) çağıransız ve yetkisiz olduğu için kaldırıldı; gerekirse v2'de `DELETE /members/:userId/sessions` + `assertTenantAdmin` ile |
| `members.invite` | `{ email, name?, isTenantAdmin? }` | `MemberDto` | tenant admin | `user.created`?, `tenant_member.invited { userId, email, isTenantAdmin, invitedBy }` |
| `members.suspend` / `reinstate` | `{ userId }` | `MemberDto` | tenant admin (son admin → 409; suspend advisory lock alır) | `tenant_member.updated { userId, status, isTenantAdmin, previous }` — oturum/token satırları **iptal edilmez** (tenantContext 403 verir; geri alma sorunsuz) |
| `members.setTenantAdmin` | `{ userId, isTenantAdmin }` | `MemberDto` | tenant admin (servis hesabı → 422; demote lock alır) | `tenant_member.updated` |
| `members.remove` | `{ userId }` | – | tenant admin (son admin → 409; lock alır) | önce okunur: `group_members.changed { groupId, removed:[u] }` × n, sonra `tenant_member.removed { userId, removedBy }` — sessions/api_tokens/group_members CASCADE ile silinir; `tenant_member.removed` bunların audit kaydıdır |
| `users.updateProfile` | `{ name?, avatarUrl?, locale?, timezone? }` | `UserDto` | kendisi | `user.updated { userId, changes }` |
| `groups.create/update/delete` | `{ name, description? }` / `{ groupId, … }` / `{ groupId }` | `GroupDto` | tenant admin | `group.created/updated`, `group.deleted { groupId, memberIds }` (silmeden önce okunur) |
| `groups.setMembers` / `addMember` / `removeMember` | `{ groupId, userIds }` (replace) / `{ groupId, userId }` | `{ added, removed }` | tenant admin | `group_members.changed { groupId, added[], removed[], bulk }` (K11; tek komut = tek event; `added ∪ removed` > 500 ise listeler boş + `bulk: true` → authz tenant gen bump; aynı kural `group.deleted.memberIds`) |
| `apiTokens.create` / `list` | `{ name, scopes, expiresAt? }` / – | `{ token: plaintext, dto }` / `ApiTokenDto[]` | yalnızca kendisi (session); servis hesabı adına yalnızca `serviceAccounts.tokens.*` (BL-192) | `api_token.created { tokenId, userId, name, scopes }` |
| `apiTokens.revoke` | `{ tokenId }` | – | sahibi / tenant admin | `api_token.revoked { tokenId }` |
| `serviceAccounts.create` / `remove` | `{ name }` / `{ userId }` | `UserDto`+`MemberDto` | tenant admin | `user.created { kind:'service' }` + `tenant_member.updated(active)`; remove = `members.remove` |
| `serviceAccounts.tokens.list` / `create` / `revoke` | `{ userId }` / `{ userId, name, scopes, expiresAt? }` / `{ userId, tokenId }` | `ApiTokenDto[]` / `{ token, dto }` / – | tenant admin; hedef `kind = 'service'` değilse ya da token `userId`'ye ait değilse 404 (K-07, BL-70) | `apiTokens.*` ile aynı |

Yetki kontrolü application katmanında `assertTenantAdmin(ctx)` (identity'nin kendi üyelik bilgisiyle — authz'ye bağımlılık yok; tenant admin bayrağı identity'nindir). Komut girdi/çıktı zod şemaları `@orbit/contracts/identity` altında adlandırılır (`InviteMemberInput`, `UpdateMemberInput`, `GroupInput`, `SetGroupMembersInput`, `CreateApiTokenInput`, `CreateServiceAccountInput`, `UpdateProfileInput`, `TenantSettingsSchema`; DTO'lar `UserSummary`, `MemberDto`, `GroupDto`, `ApiTokenDto`, `SessionDto`, `MeResponse`) — limitler (ad 100, e-posta 254, scopes katalog, `expiresAt` ≤ 2 yıl) şemalarda. M9 geldiğinde `audit.record(tx, …)` hook noktası komut gövdesinde.

### 7.4 Sorgular
`me` (user + tenant + membership + groupIds + auth kind/scopes), `members.list({ status?, q?, cursor?, limit≤100 })` (keyset `(name, user_id)`), `members.get`, `groups.list/get/listMembers`, `apiTokens.list` (prefix, scopes, lastUsedAt; sır yok), `sessions.listMine`, `users.getDisplayMany`, `users.resolve(q)`.

---

## 8. Event'ler (yayınlanan; identity consumer dinlemez)

| Event | aggregate | Payload (schemaVersion 1) | Tüketiciler |
|---|---|---|---|
| `tenant.created` / `tenant.updated` | `tenant`/tenantId | `{ slug, name, plan }` / `{ changes: FieldChange[] }` | audit |
| `user.created` / `user.updated` | `user`/userId | `{ userId, kind, email, name }` / `{ userId, changes }` | audit, display cache (plan §8.2), notifications |
| `tenant_member.invited` | `tenant_member`/userId | `{ userId, email, isTenantAdmin, invitedBy }` | audit, notifications (v2 davet e-postası) |
| `tenant_member.updated` | `tenant_member`/userId | `{ userId, status, isTenantAdmin, previous: { status, isTenantAdmin } }` | **authz.cache-invalidator**, audit |
| `tenant_member.removed` | `tenant_member`/userId | `{ userId, removedBy }` | **authz.cache-invalidator, authz.referential-cleanup**, audit, notifications (bekleyen job iptali) |
| `group.created` / `group.updated` / `group.deleted` | `group`/groupId | `{ groupId, name }` / `{ changes }` / `{ groupId, name, memberIds, bulk }` (> 500 üye → `memberIds: []`, `bulk: true`) | authz (deleted: cleanup + invalidation; bulk → tenant gen), audit |
| `group_members.changed` | `group`/groupId | `{ groupId, added: userId[], removed: userId[], bulk: boolean }` | **authz.cache-invalidator** (added ∪ removed → ugen; bulk → tenant gen), audit |
| `auth.session_created` / `auth.session_revoked` / `auth.login_failed` | `session`/sessionId (login_failed: `tenant`/tenantId) | `{ sessionId, userId, method, ip?, userAgent? }` / `{ sessionId, userId, reason }` / `{ reason: 'NOT_A_MEMBER'\|'MEMBERSHIP_SUSPENDED'\|'EMAIL_NOT_VERIFIED'\|'FLOW_INVALID', email?, issuer? }` | audit (kategori `auth`) |
| `api_token.created` / `api_token.revoked` | `api_token`/tokenId | `{ tokenId, userId, name, scopes, expiresAt? }` / `{ tokenId, userId, reason }` | audit |

`docs/events.md`: "planlanan" identity satırları kesinleşir; `group_member.added/removed` → `group_members.changed` (K11); authz planı §8.2 consumer satırı ve §7.5 eşleme tablosu buna göre 1 satır değişir (added/removed listeleri → u; `bulk` → t). Payload şemaları `@orbit/contracts/identity`. **Not:** `user.updated` yalnızca komutun çalıştığı tenant'ın outbox'ına yazılır (RLS altında identity kullanıcının diğer tenant'larını sayamaz) → kullanıcı görüntü verisi (ad/avatar) başka modüllerce ya `users.getDisplayMany` ile **canlı** okunur ya da kısa TTL ile cache'lenir (plan §8.2 "1 saat" satırı TTL'dir, invalidation garantisi değildir).

---

## 9. HTTP ve request pipeline

### 9.1 Pipeline (`apps/api/src/app.ts` → `buildApp({ config, db, identity, … })`)
```
1. error-mapper (mevcut)
2. @fastify/cookie
3. authenticate  (onRequest; route config.auth: 'public' | 'authenticated' | 'member' (varsayılan)): 'public' → atla; aksi halde
                 identity.auth.authenticate(credential, now) → request.auth ; yoksa 401 (+ çerez temizleme)
                 çerezle gelen POST/PUT/PATCH/DELETE'te `X-Requested-With: orbit` yoksa 403 (K8); OPTIONS her zaman public
4. tenantContext (preHandler; yalnızca 'member'): identity.auth.resolveContext(auth, requestId) → request.ctx ; 403 (SUSPENDED / TENANT_UNAVAILABLE)
5. modül router'ları (identity: /auth/*, /me*, /tenant, /members, /groups, /service-accounts; P3: authz; …)
```
`/health`, `/auth/oidc/*`, `/auth/dev/login` → `public`; `/auth/logout`, `/me`, `/me/sessions*` → `authenticated`; geri kalan → `member`. Fastify tip genişletmeleri identity `http/auth-state.ts`'de (`FastifyRequest.auth/ctx`, `FastifyContextConfig.auth`; Fastify tipi contracts'a girmez). `BuildAppOptions` → `{ logger?, clock?, version?, config, db, identity }`; `trustProxy: config.TRUST_PROXY`; testte fake'ler. Yanıt başlıkları: auth/me/token uçlarında `Cache-Control: no-store`.

### 9.2 Uçlar
| Metod & yol | auth | Girdi → Çıktı |
|---|---|---|
| `GET /auth/oidc/start?tenant=<slug>&returnTo=<path>` | public | 302 IdP; `Set-Cookie: orbit_auth` (JWE). Slug yok/silik → 404 |
| `GET /auth/oidc/callback?code&state` | public | 302 `WEB_URL + returnTo`; `Set-Cookie: orbit_sid`; flow çerezi silinir. Hata: `WEB_URL/login?error=<code>` (state/nonce/PKCE hatası, `EMAIL_NOT_VERIFIED`, `NOT_A_MEMBER`, `MEMBERSHIP_SUSPENDED`) — API JSON değil, tarayıcı akışı |
| `POST /auth/dev/login` `{ tenant, email, name? }` | public; yalnızca `AUTH_DEV_LOGIN` açıkken **kaydedilir** (K14) | `200 { user, tenant }` + `Set-Cookie` (yerel geliştirme) |
| `POST /auth/logout` | authenticated (session; askıdaki üye de) + CSRF başlığı | 204 + çerez silme |
| `GET /me` | authenticated | `{ user, tenant: { id, slug, name }, membership: { status, isTenantAdmin }, groupIds, auth: { kind, scopes? } }` (askıdaysa `status` bunu söyler) |
| `PATCH /me` | member (session) | profil (`name, avatarUrl, locale, timezone`) |
| `GET /me/sessions` · `DELETE /me/sessions/:id` · `DELETE /me/sessions` (diğerlerini kapat) | authenticated (session) | oturum listesi (ip, ua, lastSeen, current) |
| `GET /me/api-tokens` · `POST /me/api-tokens` `{ name, scopes, expiresAt? }` · `DELETE /me/api-tokens/:id` | session (token ile token yaratılamaz — `admin` scope bile) | POST → `201 { token, id, prefix }` (sır bir kez) |
| `GET /tenant` · `PATCH /tenant` | any / tenant admin | `{ id, slug, name, plan, settings }` |
| `GET /members?status&q&cursor&limit` · `GET /members/:userId` | any (aktif üye) | `MemberDto { user: { id, name, avatarUrl, kind }, status, isTenantAdmin, joinedAt }` — e-posta yalnızca tenant admin'e |
| `POST /members/invite` `{ email, name?, isTenantAdmin? }` | tenant admin | 201 `MemberDto` (`invited`); mevcut üye → 409 |
| `PATCH /members/:userId` `{ status?: 'active'\|'suspended', isTenantAdmin? }` | tenant admin | `MemberDto`; son admin → 409 |
| `DELETE /members/:userId` | tenant admin | 204; son admin → 409 |
| `GET /groups` · `POST /groups` · `PATCH /groups/:id` · `DELETE /groups/:id` | GET any; yazma tenant admin | `GroupDto { id, name, description, memberCount, createdAt }` (`DELETE` → 204; A7a / BL-53: `GET /groups` öğesi `GroupSummaryDto`, `memberCount`'suz) |
| `GET /groups/:id/members` · `PUT /groups/:id/members` `{ userIds }` · `POST …/members` `{ userId }` · `DELETE …/members/:userId` | GET any; yazma tenant admin | `{ added, removed }` |
| `POST /service-accounts` `{ name }` · `GET /service-accounts` · `DELETE /service-accounts/:userId` · `POST /service-accounts/:userId/api-tokens` · `DELETE /service-accounts/:userId/api-tokens/:id` | tenant admin | servis hesabı = `users.kind='service'` + aktif üyelik |

Hata gövdeleri mevcut error-mapper ile; `details.reason` alt kodları (`NOT_A_MEMBER`, `MEMBERSHIP_SUSPENDED`, `TENANT_UNAVAILABLE`, `LAST_TENANT_ADMIN`, `EMAIL_NOT_VERIFIED`, `FLOW_INVALID`, `CSRF_HEADER_REQUIRED`). Durum kodu tablosu (docs/api/README.md'ye): kimlik bilgisi yok/geçersiz/süresi dolmuş/üyelik silinmiş → **401** (+ çerez temizleme) · askıda → **403** `MEMBERSHIP_SUSPENDED` · tenant silik: login start'ta **404** (enumeration), doğrulanmış özne için **403** `TENANT_UNAVAILABLE` · yetki (tenant admin değil) → **403** · son admin → **409**. OpenAPI: route şemaları contracts'tan; zod-openapi üretimi bu adımın **kapsamı dışında** (ayrı küçük iş, M7-P4 ile).

### 9.3 CLI (`apps/api/src/cli/`, uygulama rolü)
- Kural: `apps/api/src` altındaki metin taraması `orbit_migrator|DATABASE_URL_MIGRATOR` yasaklar — CLI dosyaları (yorumlar dahil) bu dizeleri içermez; CLI **`loadConfig()` kullanmaz** (AUTH/OIDC zorunlulukları CLI'ı gereksiz kısıtlar), dar şema: `DATABASE_URL` (+ `LOG_LEVEL`).
- `pnpm tenant:create -- --slug acme --name "Acme" --admin-email a@acme.test [--admin-name]` → `tenants.create` (+ provisioning port; P2'de no-op + warn "authz henüz yok").
- `pnpm tenant:provision -- --slug acme` → yalnızca `TenantProvisioningPort.provision` (P3 sonrası P2'de yaratılmış tenant'lar için; idempotent).
- `pnpm db:seed` (kök → `pnpm --filter @orbit/api seed`): dev tenant `acme` (alice admin, bob, carol, dave aktif; erin davetli; frank askıda; gruplar `qa`={carol}, `dev`={bob,dave}; servis hesabı `ci-bot` + token yalnızca `--with-token` ile stdout'a); idempotent (slug/e-posta varsa atla). `packages/db/src/cli/seed.ts` ve `db:seed` script'i kaldırılır (`db:reset` seed çağırmıyor → güvenli); README/CLAUDE.md komut satırı aynı kalır.

---

## 10. Composition root ve yapılandırma
- `apps/api/src/config.ts` ekleri: `DATABASE_URL` **zorunlu** olur; `REDIS_URL` P3'te; `AUTH_SECRET` (min 32 karakter, zorunlu), `AUTH_COOKIE_SECURE` (bool; varsayılan `NODE_ENV === 'production'`), `AUTH_COOKIE_DOMAIN?` (yalnızca Secure değilken), `TRUST_PROXY` (bool/ip listesi; varsayılan false), `API_PUBLIC_URL` (varsayılan `http://localhost:4000`), `WEB_URL` (varsayılan `http://localhost:3000`), `OIDC_ISSUER?`, `OIDC_CLIENT_ID?`, `OIDC_CLIENT_SECRET?`, `OIDC_REDIRECT_URI?` (varsayılan `${API_PUBLIC_URL}/auth/oidc/callback`), `OIDC_SCOPES` (`openid email profile`), `OIDC_TRUST_EMAIL` (bool, varsayılan false; K16), `AUTH_DEV_LOGIN` (bool, varsayılan false; `production` ile birlikte → boot hatası), `SESSION_TTL_DAYS=30`, `SESSION_IDLE_DAYS=7`. Refine: `AUTH_DEV_LOGIN=false` ise `OIDC_*` zorunlu. `config.test.ts` "tam varsayılan" assert'i güncellenir (varsayılan senaryoda `DATABASE_URL` + `AUTH_SECRET` + `AUTH_DEV_LOGIN=true` verilir; test bizim). Log redaction (`code`, `Authorization`, `Set-Cookie`) M7-P4'te pino `redact` ile — bu adımda auth uçları `request.log`'a sır yazmaz.
- `server.ts`: `createDb`, `createIdentity({ clock, log, oidc: createOpenIdClientAdapter(config) /* lazy discovery + retry, allowInsecureRequests yalnızca prod dışı */, flowCookie: createJweCodec(AUTH_SECRET), sessionPolicy, provisioning: noopProvisioning /* P3: authz.provisionTenantDefaults */ })`, `buildApp({ config, db, identity })`.
- `apps/worker`: BullMQ repeatable job `identity.purge-sessions` (03:00 UTC): `tenants` (global) → her tenant için `db.tenant(t, tx => purge)`; `packages/db` seed script kaldırılınca `apps/worker` etkilenmez.
- `.env.example`: yeni değişkenler (OIDC yorumlu örnek: `OIDC_ISSUER=https://accounts.google.com`), `AUTH_DEV_LOGIN=true` (yerel). `turbo.json test:int.env`: `AUTH_SECRET` **eklenmez** — integration testler sabit test sırrı kullanır; OIDC mock in-process.
- `apps/web` (Faz 5'e not): `/login?tenant=acme` sayfası `GET {API}/auth/oidc/start?tenant=…`'a yönlendirir; API çağrıları `credentials: 'include'` + `X-Requested-With: orbit`; CORS allowlist (`WEB_URL`) M7-P4 (`@fastify/cors`). Bu planda web kodu yok.

---

## 11. Test planı

### 11.1 Unit (`test/unit`, DB/Redis/IdP yok)
| Dosya | Senaryolar |
|---|---|
| `domain/tenant.test.ts`, `user.test.ts` | slug regex/reserved/uzunluk; e-posta normalizasyonu (`Trim@Example.COM` → `trim@example.com`), geçersiz e-posta; servis hesabı e-posta kuralı; fast-check: normalize idempotent |
| `domain/membership.test.ts` | geçiş tablosu (izinli/yasak); son-admin kuralı: 1 aktif admin → suspend/remove/demote 409; 2 admin → serbest; davetli admin sayılmaz |
| `domain/session.test.ts`, `credentials.test.ts` | `isAlive` (absolute/idle/revoked); kayan güncelleme eşiği; çerez/token encode→parse round-trip; bozuk biçimler → null; fast-check: parse(encode(x)) = x |
| `domain/oidc-claims.test.ts` | link by sub; link by verified email; create; `!emailVerified` → red; e-posta değişimi K15 (çakışma/çakışmama) |
| `application/complete-login.test.ts` | fake OidcPort + fake repo + in-memory outbox: state/nonce uyuşmazlığı → `FLOW_INVALID`; üyelik yok → 403 + `auth.login_failed`; suspended → 403; invited → active + `tenant_member.updated` + `auth.session_created` + placeholder ad/avatar claim'den; 21. oturum → en eski `max_sessions`; mevcut çerez → eski oturum `rotated`; `OIDC_TRUST_EMAIL` ile claim'siz e-posta; `returnTo` negatifleri (`//evil`, `/\evil`, mutlak URL, kontrol karakteri, 513 karakter → `/`); provisioning port çağrısı `tenants.create`'te; `callbackUrl` `OIDC_REDIRECT_URI` + query'den kurulur |
| `application/authenticate.test.ts` | Bearer öncelikli, geçersiz Bearer çereze düşmez; süresi dolmuş/idle/revoked → null; `last_seen_at`/`last_used_at` eşikleri (tx dışı dokunma çağrısı); token scope'ları AuthState'e; `resolveContext` 403 nedenleri (`MEMBERSHIP_SUSPENDED`, `TENANT_UNAVAILABLE`); Actor.kind (`service`); yanlış tenant ön ekli token → null |
| `application/commands.test.ts` | her komut tam 1 event (+ öncü okumalar: `members.remove` → group_members.changed × n); `groups.setMembers` diff + `bulk` eşiği (> 500); `apiTokens.create` sır bir kez, hash saklanır, `expiresAt` geçmiş/2 yıl üstü → 422; servis hesabı token'ı yalnızca admin; servis hesabı admin yapılamaz (422) ve son-admin sayımına girmez; suspend oturumları iptal etmez; limitler (20 oturum, 50 token, 500 grup) |
| `infrastructure/flow-cookie.test.ts` | JWE seal/open round-trip; TTL aşımı → null; tamper → null; farklı anahtar / farklı HKDF info → null; `aud/iss` uyuşmazlığı → null |
| `http/plugins.test.ts` (`app.inject` + fake identity) | public route auth'suz geçer; `authenticated` vs `member` seviyeleri (askıdaki üye `/me` 200 + `POST /groups` 403); 401 çerez yok / bozuk çerez → `Set-Cookie` temizleme; 403 CSRF başlığı eksik (çerezli POST ve `/auth/logout`); Bearer ile başlık gerekmez; OPTIONS public; `request.ctx` şekli; `/me` gövdesi; `Set-Cookie` öznitelikleri (`HttpOnly; SameSite=Lax; Path=/` + prod'da `__Host-` ve `Secure`); `Cache-Control: no-store`; tenant admin olmayan `POST /members/invite` → 403; dev-login kapalıyken route yok (404) |
| `apps/api/test/unit/config.test.ts` | yeni env'ler: `AUTH_DEV_LOGIN=true` + production → hata; OIDC eksik + dev-login kapalı → hata; `AUTH_SECRET` kısa → hata; `TRUST_PROXY` parse; migrator taraması aynı (CLI dosyaları dahil) |

### 11.2 Integration (`test/integration`, DB `orbit_test_identity`, gerçek Postgres; Redis gerekmez; IdP: elle yazılmış in-process mock (`jose` `SignJWT`; discovery/jwks/authorize/token/userinfo; `nonce` ve `aud` echo, `code_verifier` doğrulama, `code` tek kullanımlık), rastgele port; `allowInsecureRequests`)
| # | Senaryo | Doğrulama |
|---|---|---|
| 1 | Migration `0002` up/down + `checkRlsCoverage` | 5 tenant tablosu tam RLS; allowlist raporu `['outbox_events','schema_migrations','tenants','user_identities','users']` gerekçeli; `orbit_app` global tablolarda DELETE hakkı yok (negatif); down → tablolar yok |
| 2 | Tenant izolasyonu (tenant_members, groups, group_members, sessions, api_tokens) | A tx'inde B satırı görünmez; B `tenant_id` ile INSERT → 42501; bileşik FK ile B'nin grubuna üye → 23503 |
| 3 | **Session lookup (spec):** login ile oturum → `authenticate` çerezle (doğru tenant) → AuthState; çerezde başka tenant id + aynı sır → 401 (**"yanlış tenant"** kimlik bilgisi düzeyinde); sır değiştirilmiş → 401; `last_seen_at` 5 dk kuralı; idle/absolute aşımı → 401 (`FixedClock`) + çerez temizleme |
| 4 | **Token hash lookup (spec):** `apiTokens.create` → düz metin bir kez; Bearer ile `authenticate` → scopes; hash DB'de, düz metin yok; revoke → 401; expires → 401; A'da üretilen token B ön ekiyle → 401 |
| 5 | **Yanlış tenant → 403 (spec):** kullanıcı yalnızca A'da üye; B için login → 403 `NOT_A_MEMBER` (+ `auth.login_failed`); A'da oturumu varken üyeliği askıya alınır → sonraki istekte 403 `MEMBERSHIP_SUSPENDED` (cache yok; oturum satırı duruyor, `/me` 200 + status), geri alınınca aynı oturum çalışır; üyelik silinir → oturum CASCADE → 401 + çerez temizleme; tenant `deleted_at` → 403 `TENANT_UNAVAILABLE`, login start 404 |
| 6 | **OIDC uçtan uca (mock IdP):** `GET /auth/oidc/start?tenant=acme` → Location + flow çerezi → mock `/authorize` (kullanıcı `alice@acme.test`, email_verified) → `code` → `GET /auth/oidc/callback` (çerezle) → 302 `WEB_URL/…`, `orbit_sid`; `GET /me` → alice; `user_identities` satırı; ikinci login aynı kullanıcı, `last_login_at` güncel; aynı `code` ikinci kez → red |
| 7 | OIDC negatifler | `state` farklı → `FLOW_INVALID`; flow çerezi yok → 400; `email_verified=false` + bağlantı yok → `EMAIL_NOT_VERIFIED` (`OIDC_TRUST_EMAIL=true` + claim yok → geçer); üye olmayan → `NOT_A_MEMBER` + `auth.login_failed` outbox'ta; davetli erin → login sonrası `active`, `tenant_member.updated` outbox'ta, adı claim'den; `redirect_uri` proxy senaryosu: `request.url` farklı host olsa da token isteği `OIDC_REDIRECT_URI` kullanır |
| 8 | **Son-admin yarışı:** 2 admin; iki tx aynı anda diğerini düşürür (`Promise.all`) | tam biri 409 `LAST_TENANT_ADMIN`; sonuçta 1 admin kalır (advisory lock) |
| 9 | `members.remove` | group_members / sessions / api_tokens CASCADE; outbox: `group_members.changed` × n + `tenant_member.removed`; ikinci çağrı 404 |
| 10 | `tenants.create` + provisioning port | fake provisioning aynı tx'te çağrılır; port fırlatırsa tenant satırı yok (rollback); slug çakışması 409; CLI `tenant:create` uçtan uca (child process ya da fonksiyon) |
| 11 | Seed idempotent | iki kez `seed` → aynı satır sayıları |
| 12 | Purge job | süresi geçmiş/iptal oturumlar > 30 gün silinir; aktifler kalır; iki tenant'ta da (tenant döngüsü) |
| 13 | HTTP tam yığın (`apps/api` `buildApp` gerçek DB `orbit_test_api` + fake OIDC) | invite → test harness oturumu (satır + çerez) → `/me` → `POST /groups` (admin) → `PUT /groups/:id/members` → `GET /me` groupIds; CSRF başlığı eksik → 403; `x-request-id`; `Set-Cookie` öznitelikleri |

CI: mevcut job yeterli (in-process mock, yeni servis yok). `pnpm --filter @orbit/identity test` / `test:int` (`orbit_test_identity`); `apps/api` ilk kez `test:int` script'i ve kendi DB adını (`orbit_test_api`; turbo paketleri paralel koşar) alır.

### 11.3 E2E
Playwright login senaryosu web login sayfasıyla (Faz 5); şimdilik API e2e = integration #6/#13. e2e giriş yardımcısı (`apps/web/e2e`, Faz 5): oturum satırını yazıp `context.addCookies` ile çerez verir (HTTP yüzeyi yok); dev-login insanlar için kalır.

---

## 12. Değişecek / oluşacak dosyalar
| Dosya | Değişiklik |
|---|---|
| `docs/modules/M7-identity.plan.md`, `docs/adr/0005-authentication.md`, `docs/adr/README.md`, `docs/events.md` (identity satırları kesinleşir, K11), `docs/api/README.md` (auth başlıkları, CSRF başlığı, hata alt kodları), `docs/modules/M7-authz.md` (identity durumu, veri modeli), `docs/modules/M7-authz.plan.md` (K11 satırı, `tokenScopes` notu), `docs/adr/0002-multi-tenancy-rls.md` (allowlist notu) | dokümantasyon (Adım 0) |
| `packages/contracts/**` (yeni) | Actor/RequestContext/şemalar |
| `packages/db/migrations/0002_identity.sql`, `packages/db/src/schema/*.ts`, `src/rls.ts`, `test/integration/roles-and-rls.test.ts`, `src/cli/seed.ts` (sil), `package.json` | şema + allowlist + seed taşıma |
| `packages/modules/identity/**` (yeni) | modül |
| `apps/api/src/{config,app,server}.ts`, `src/plugins/{authenticate,tenant-context}.ts`, `src/routes/health.ts` (public), `src/cli/{seed,tenant}.ts` (dar config şeması), `package.json`, `test/**`, `vitest.int.config.ts` (yeni, `orbit_test_api`) | pipeline + CLI |
| `apps/worker/src/{main,jobs}.ts` | purge job |
| `eslint.config.js` | global tablo erişim kuralı (K3) |
| kök `package.json` (`db:seed`, `tenant:create`, `tenant:provision`), `.env.example`, `README.md` | komutlar |

Dokunulmayan: `apps/web` (Faz 5), `outbox`/`processed_events`, `apps/worker` consumer listesi (identity consumer'ı yok).

---

## 13. Riskler / açık sorular / onay istenen kararlar

> **Karar (2026-09-14):** 1-20 kabul edildi. Ek: K8 dağıtım kısıtı `docs/api/README.md`'de görünür uyarı bloğu; madde 12 authz planına işlendi.
1. **K1 – Auth.js yerine `openid-client`** (ADR-0005). Stack tablosundaki satır ADR ile güncellenir. Öneri: kabul.
2. **K2/K3 – oturum çerezi ve API token'ın tenant id taşıması**; `sessions`/`api_tokens` RLS'li, global yalnızca `tenants`/`users`/`user_identities`; `citext` yok. Öneri: kabul.
3. **K4 – tenant yaratma yalnızca CLI/seed** (HTTP yok; MVP tek tenant). Alternatif: `POST /tenants` + `BOOTSTRAP_TOKEN` env. Öneri: CLI.
4. **K5/K7 – davet e-postasız davet; callback GET** (Lax çerez yalnızca üst düzey GET'te gelir). Öneri: kabul.
5. **K8 – CSRF tabanı `X-Requested-With: orbit`** (çerezli mutasyonlar, logout dahil); **dağıtım kısıtı: web ve API aynı site** (aksi halde `SameSite=None; Secure`); çift-token + rate limit M7-P4. Öneri: kabul.
6. **K10 – servis hesapları MVP'de minimal** (create/list/remove + token; admin olamaz). Alternatif: v2. Öneri: dahil (küçük, spec'te var).
7. **K11 – `group_members.changed` tek event** (+ `bulk` eşiği 500; events.md + authz planı satırı güncellenir). Öneri: kabul.
8. **K12 – seed/CLI `apps/api/src/cli`'a** (dar config şeması, yasak dizeler yok), `packages/db` seed'i kaldırılır; `pnpm db:seed` korunur; `tenant:create` + `tenant:provision`. Öneri: kabul.
9. **K14 – dev-login** yalnızca yerel geliştirme için (flag + prod'da imkânsız; kapalıyken route kaydedilmez); e2e/integration oturumu doğrudan harness yazar. Öneri: kabul.
10. **`GET /me/tenants` yok** (v2; RLS altında çapraz-tenant listeleme gerektirir — v2'de global `user_tenants` özet tablosu consumer ile). Öneri: kabul.
11. **Oturum ömrü** absolute 30 gün / idle 7 gün / ≤ 20 canlı oturum (yumuşak sınır); token ≤ 50, `expiresAt` ≤ 2 yıl. Öneri: kabul (env ile ayarlanabilir).
12. **authz planı küçük düzeltme:** scope daraltması `actor.kind === 'api_token'` yerine `actor.tokenScopes !== undefined` (servis hesabı token'ı da daralır); M7-authz.plan.md §6.4'e not. Öneri: kabul.
13. **`apps/api` `DATABASE_URL` ve `AUTH_SECRET` zorunlu** olur (health hâlâ DB'siz); `TRUST_PROXY` eklenir. Öneri: kabul.
14. **fast-check** identity'de de (normalize/credential round-trip). Öneri: kabul.
15. **K16 – `OIDC_TRUST_EMAIL`** (claim vermeyen IdP'ler için; varsayılan kapalı) ve e-posta ile bağlamanın "tek operatör IdP'si" varsayımı ADR-0005'te. Öneri: kabul.
16. **Askıya alma oturumu iptal etmez** (403 ile durur; logout/`/me` çalışır); çıkarma CASCADE ile 401. Öneri: kabul.
17. **Mock IdP elle yazılır** (`jose` ile ~100 satır; nonce/aud echo, PKCE doğrulama, tek kullanımlık code); `oauth2-mock-server` yedek. Öneri: kabul.
18. **Flow çerezi tek kullanımlık değil** (sunucu durumu yok; 10 dk pencere; kabul edilen risk, ADR-0005). Öneri: kabul.
19. Risk: 4 KB çerez sınırı — flow çerezi payload'ı ~300 B (JWE ~ 600 B); güvenli.
20. Risk: `openid-client` discovery'nin IdP erişimine bağımlılığı — lazy + retry; IdP kapalıyken health etkilenmez, login 503 `IDP_UNAVAILABLE`.

---

## 14. Uygulama sırası ve doğrulama (onay sonrası)
**Adım 0 (yapıldı, 2026-09-14, kod yok):** §0-§13 → `docs/modules/M7-identity.plan.md`; §3 → `docs/adr/0005-authentication.md` + README satırı; `docs/events.md` identity satırları (K11); `docs/api/README.md` (auth başlıkları/CSRF/alt kodlar + aynı-site uyarı bloğu); `docs/modules/M7-authz.md` durum + identity veri modeli özeti; `docs/modules/M7-authz.plan.md` (K11 satırı, `tokenScopes` notu); ADR-0002 allowlist notu. Commit: `docs(plan): M7 identity modülü planı + ADR-0005`.

**Adım 1+ (`/implement-module identity`, implement-module sırası):**
1. `packages/contracts` + `0002_identity.sql` + Drizzle şemaları + allowlist/test → `pnpm db:migrate`, `db:migrate down 1`, `db:check-rls`
2. `domain/` (tenant/user/membership/group/session/credentials/oidc-claims) + unit + fast-check
3. `infrastructure/` (repository, openid-client adaptörü, JWE codec) → integration #1-#4
4. `application/` (auth akışları, komutlar, sorgular, readPort) + outbox → unit + integration #5-#12
5. `http/` + `apps/api` plugin'leri/config/composition + CLI (`tenant:create`, `seed`) + worker purge job → integration #13, config testleri
6. README, `docs/events.md` kesinleştirme, `docs/modules/M7-authz.md` "Durum"
7. `pnpm typecheck && pnpm lint && pnpm test && pnpm test:int` yeşil; `/review-pr` (security-reviewer: OIDC akışı, çerez bayrakları, hash, RLS): blocker 0

**Kabul kriterleri:** integration #1-#13 yeşil (özellikle spec'in üçü: session, token hash lookup, yanlış tenant → 403) · `db:check-rls` ihlalsiz, 3 global tablo gerekçeli · OIDC mock ile uçtan uca login · askıya alma aynı istekte etkili · son-admin yarış testi · `pnpm db:seed` + `pnpm tenant:create` çalışır · `docs/events.md` güncel · security-reviewer blocker 0.
