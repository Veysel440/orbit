# @orbit/identity

**Modül:** M7 — tenants, users, üyelik, gruplar, OIDC login, oturumlar, API token'ları, servis hesapları
**Spesifikasyon:** [docs/modules/M7-authz.md](../../../docs/modules/M7-authz.md) · **Plan:** [M7-identity.plan.md](../../../docs/modules/M7-identity.plan.md) · **Karar:** [ADR-0005](../../../docs/adr/0005-authentication.md)
**Durum:** uygulandı (M7-P2, 2026-09-15). Sıradaki: `/implement-module authz` (M7-P3) — `TenantProvisioningPort`'a `authz.provisionTenantDefaults` bağlanır.

```
src/
├── index.ts                 PUBLIC: createIdentity(options) → { auth, tenants, members, groups, apiTokens, serviceAccounts, users,
│                            readPort } (deps/repo/outbox/jobs dışa açılmaz; Drizzle + createOutboxPublisher burada bağlanır),
│                            createIdentityJobs (worker)
├── module.ts                İÇ: buildIdentityDeps(options, adapters) + buildIdentityModule(deps) + buildIdentityJobs(deps) — index ve
│                            testing ortak kullanır
├── domain/                  saf kurallar: credentials (çerez/token biçimi, sha256, PKCE), tenant (slug), user (e-posta), membership
│                            (geçişler, son-admin), session (TTL/idle), oidc-claims (bağlama kararı), return-to, group
├── application/             ports (IdentityRepository, OidcPort, FlowCookieCodec, TenantProvisioningPort; outbox = core OutboxPort),
│                            auth/ (startLogin, completeLogin, devLogin, finalizeLogin, authenticate, resolveContext, sessions),
│                            tenants, members, groups, api-tokens, service-accounts, users(me), read-port (authz için)
├── infrastructure/          drizzle-repository (8 tablo; PG hata → AppError), openid-client-adapter, flow-cookie (jose JWE)
├── http/                    routes (/auth/*, /me*, /tenant, /members, /groups, /service-accounts), cookies, auth-state (request.auth/ctx tipleri)
├── jobs/purge-sessions.ts   worker: süresi geçmiş oturum temizliği (tenant tenant, RLS içinde)
└── testing/                 @orbit/identity/testing: createTestIdentity (→ identity, jobs, repo, outbox, sessionPolicy), in-memory repo/db, fake OIDC,
                             in-process mock IdP, issueTestSession
```

## Kimlik akışı (özet)

- **OIDC:** `GET /auth/oidc/start?tenant=<slug>` → PKCE + state + nonce → flow durumu şifreli çerezde (`orbit_auth`, 10 dk, `/auth`)
  → IdP → `GET /auth/oidc/callback` → `openid-client` exchange → (issuer, subject) bağlantısı ya da doğrulanmış e-posta ile bağlama
  → üyelik (davetli → aktif) → oturum → `orbit_sid=<tenantId>.<secret>` çerezi → `WEB_URL + returnTo`.
- **Kimlik doğrulama:** Bearer `orbt_<tenantId>_<secret>` öncelikli; yoksa çerez. Tek salt-okunur `db.tenant(tenantId)` tx'i
  (oturum/token + üyelik + kullanıcı + tenant). Üyelik her istekte taze; askıya alma → `member` seviyesinde 403.
- **Route seviyeleri:** `public` · `authenticated` (`/auth/logout`, `/me`, `/me/sessions*`) · `member` (varsayılan; `request.ctx`).
- **CSRF:** `SameSite=Lax` + çerezli mutasyonlarda oturuma bağlı `X-CSRF-Token` (HMAC(sessionId); `/me` ve dev-login yanıtında `csrfToken`; ADR-0005 E1); Bearer ve GET/HEAD/OPTIONS muaf; web ve API aynı site olmalı ([docs/api/README.md](../../../docs/api/README.md)).
- **Dev login:** `POST /auth/dev/login` yalnızca `AUTH_DEV_LOGIN=true` (prod'da imkânsız); OIDC ile aynı `finalizeLogin` yolu.

## Diğer modüller için API

- `identity.readPort` → authz: `getMembership`, `getGroupIdsOf`, `listGroupMemberIds`, `listActiveMemberIds`
- `identity.users.getDisplayMany(exec, ids)` (ad/avatar; M9 display resolver, M10), `identity.users.resolve(ctx, q)` (M4)
- `identity.tenants.create(db, …)` / `findBySlug(db, slug)` (CLI/seed), `provision` (P3 sonrası), `members.activate` (seed),
  `createIdentityJobs({ clock, log }).purgeExpiredSessions` (worker job)
- Event'ler: `tenant.*`, `user.*`, `tenant_member.invited/updated/removed`, `group.*`, `group_members.changed`, `auth.*`, `api_token.*` ([docs/events.md](../../../docs/events.md))

## Test

- `pnpm --filter @orbit/identity test` — 75 unit (domain, login akışı, authenticate, komutlar, JWE çerez; fast-check)
- `pnpm --filter @orbit/identity test:int` — gerçek Postgres `orbit_test_identity` + in-process mock IdP (gerçek `openid-client`):
  tenant izolasyonu, OIDC uçtan uca, session/token lookup, askıya alma/çıkarma, son-admin yarışı, gruplar, purge
