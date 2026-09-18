# M7 — Güvenlik, İzinler ve Çoklu Kiracılık (Hierarchical RBAC/ABAC & Multi-Tenancy)

> Paketler: `packages/modules/identity`, `packages/modules/authz` · Faz 1 (çekirdek; her şey buna bağımlı)
> Tam bölüm (veri modeli, yetki değerlendirme algoritması, request pipeline, güvenlik kontrol listesi,
> edge case'ler, API, test stratejisi, kabul kriterleri, prompt zinciri):
> [docs/plan.md → M7](../plan.md#m7--güvenlik-i̇zinler-ve-çoklu-kiracılık-hierarchical-rbacabac--multi-tenancy)
> İlgili ADR: [0002-multi-tenancy-rls](../adr/0002-multi-tenancy-rls.md)

## Problem
Bir DB'de yüzlerce müşteri (tenant); birinin verisi diğerine asla sızmamalı. Tenant içinde
proje bazlı roller, grup üyelikleri, "assignee kendi issue'sunu düzenleyebilir" gibi
özne-bağımlı kurallar, issue seviyesinde gizlilik (security level). Yetki kontrolü hem tekil
(`can?`) hem toplu (JQL'de "görebildiği projeler") hızlı olmalı.

## Tasarım kararı
- **Tenancy: shared DB + shared schema + `tenant_id` + Postgres RLS.** Basit operasyon,
  düşük maliyet, RLS ile derin savunma. Büyük müşteriler için "dedicated DB" yolu
  connection router ile sonradan açılabilir (tenant → DSN eşlemesi).
  Alternatifler: schema-per-tenant (migration ×N, connection pool sorunu), DB-per-tenant
  (en izole, en pahalı).
- **Yetki modeli: Permission Scheme (Jira) + Project Role + koşul (ABAC-lite).**
  Grant = (permission, grantee). Grantee tipleri: `user`, `group`, `project_role`,
  `assignee`, `reporter`, `project_lead`, `anyone_logged_in`. Koşullar issue bağlamında
  değerlendirilir ("assignee" grant'i sadece o issue için geçerli).
- **Etkin izin seti cache'i:** (user, project) → `Set<permission>` (Redis, TTL 5dk +
  event ile invalidation). Issue-bağımlı grant'ler cache'lenmez, runtime'da bakılır.
- **Issue security levels** (v2): `issue_security_schemes`, `security_levels`, `issues.security_level_id`;
  JQL'e ek filtre.
- Authn: OIDC (Auth.js) + kendi `sessions` tablosu; API token (hash'li), service account.
  SAML v2.

## Veri modeli
**authz** (plan §5, [M7-authz.plan.md](./M7-authz.plan.md)): `project_roles` (yerleşik `admin|developer|viewer` + özel),
`project_role_actors` (proje × rol × user|group), `permission_schemes` (tenant başına tam 1 varsayılan),
`permission_grants` (permission × grantee tipi `anyone_logged_in|user|group|project_role|project_lead|assignee|reporter`
× koşul `[{field, in}]`), `project_permission_schemes` (proje → scheme; **spec'teki `projects.permission_scheme_id`
yerine authz sahipli tablo**, ADR-0004). Hepsi RLS'li; FK'lar bileşik `(tenant_id, x_id)`; grant tekilliği
`UNIQUE NULLS NOT DISTINCT`. Varsayılan roller/scheme `provisionTenantDefaults()` ile (migration değil).
**identity** (plan §5, [M7-identity.plan.md](./M7-identity.plan.md), [ADR-0005](../adr/0005-authentication.md)): global
(RLS allowlist, gerekçeli) `tenants`, `users` (`kind user|service`, e-posta `lower()` tekil, `citext` yok), `user_identities`
(`(issuer, subject)` → user); tenant-scoped (RLS) `tenant_members` (`invited|active|suspended`, `is_tenant_admin`),
`groups`, `group_members`, `sessions` (`secret_hash`, absolute/idle TTL), `api_tokens` (`secret_hash`, `scopes`). Oturum çerezi ve
API token tenant id taşır → doğrulama tenant tx'i içinde. Migration `0002_identity.sql` (authz `0003`).

## Yetki değerlendirme algoritması
Saf `evaluate(effectiveRules, actor, permission, scope) → Decision` (plan §6.4): üyelik aktif mi → API token
scope → tenant admin (her şeyi geçer) → `*_own` sahiplik (`scope.ownerId`) → grant'ler (statik: anyone/user/group/
project_role/project_lead; dinamik: assignee/reporter yalnızca `scope.issue` ile; koşullar issue öznitelikleri
üzerinde, değerler **id**). `Decision.reason ∈ tenant_admin|grant|not_member|token_scope|not_owner|owner_required|no_grant`.
Etkin kural kümesi (kullanıcı, proje) başına cache'lenir: L1 process içi 500 ms + Redis 300 s, generation
token'larıyla event tabanlı geçersizleme (plan §7.5). `browsableProjects()` küme hesabı issue'suz tamdır çünkü
`project.browse` koşul alamaz (M4 için kritik). Katalog: 24 izin (plan §6.1); `issue.edit_own` yok, `link.manage`
→ `issue.link`, `project.view` (M3) → `project.browse`.

## Request pipeline
`error-mapper → @fastify/cookie → authenticate (onRequest: çerez `orbit_sid` | Bearer `orbt_…` → tek salt-okunur tenant tx'i:
oturum/token + üyelik + kullanıcı + tenant → request.auth; yoksa 401; çerezli mutasyonda `X-CSRF-Token` = HMAC(sessionId) şart — M7-P4 E1, eski `X-Requested-With` kalktı) →
tenantContext (preHandler: askıda → 403, tenant silik → 403; request.ctx = { tenantId, tenantSlug, requestId, actor, membership })
→ route: db.tenant(ctx, tx => … authz.assert(ctx, actor, perm, scope) …)`. Route seviyeleri `public | authenticated | member`.
Kimlik mantığı identity'de (`identity.auth.authenticate/resolveContext`), Fastify yapıştırıcısı `apps/api/src/plugins/`
(identity planı §9.1). authz yalnızca `request.ctx` şekline bağımlıdır (`@orbit/contracts`).

## Edge case'ler
Plan §2 ve §6.4: `project.browse` diğer izinlerin ön koşulu değildir ("atanan ama projeyi göremeyen" olabilir; UI
browse'u ayrıca arar); admin-ama-browse-yok kullanıcı tüm redlerde 404 alır (politika); üye olmayan/askıdaki
kullanıcının stale rol aktörü satırı etkisizdir; `anyone_logged_in` aktif üyelik ister; koşul alanı snapshot'ta yoksa
sessiz red (fırlatmaz); `*_own` izin `ownerId`'siz → `owner_required`; token scope tenant admin'i de daraltır;
`can()` proje varlığını kontrol etmez (çağıran 404 verir); grup silme / üyelik kaldırma / proje silme →
`authz.referential-cleanup` consumer'ı; varsayılan scheme değişimi yalnızca satırsız (eski) projeleri etkiler.

## API
Plan §7.2-7.3 (modül API'si) ve §9 (HTTP): `GET /permissions` · CRUD `/project-roles` · CRUD `/permission-schemes`
(+ `PUT /permission-schemes/default`, `/permission-schemes/:id/grants`) · `GET|PUT /projects/:idOrKey/permission-scheme`
· `GET /projects/:idOrKey/roles`, `PUT /projects/:idOrKey/roles/:roleId/actors` · `GET /projects/:idOrKey/permissions/me`
· `GET /me/browsable-projects`. 404/403 politikası: [docs/api/README.md](../api/README.md). Modüller arası:
`can / canAny / assert / explain / effectivePermissions / browsableProjects / filterUsersWithPermission /
usersWithPermission / projectAuthz.initProject / provisionTenantDefaults`.

## Test stratejisi
Plan §11: izin matrisi `test/fixtures/permission-matrix.csv` (**167 satır**; sütunlar `id,subject,project,permission,
issue,owner,expected,reason,http,note`; 10 kullanıcı × 3 scheme, 7 grantee tipi, token scope'ları, `own` durumları)
hem saf `evaluate()` hem gerçek Postgres + Redis yığınında; repository/RLS/bileşik-FK integration testleri;
invalidation ≤ 1 s (API yolu); `can()` p99 < 2 ms (L1) ölçümü; fast-check property testleri (monotonluk, admin,
own); HTTP `app.inject` testleri.

## Kabul kriterleri
- [x] Yeni tablo eklendiğinde RLS policy yoksa CI fail (`pnpm db:check-rls`; 0003 ile 16 tablo, ihlal yok)
- [x] İzin matrisi testi yeşil (saf + application yolu + tam yığın: 167 × 3); `can()` L1 sıcak p99 0.017 ms / gerçek tx ile 4.6 ms, L2-only 1.8 ms — **eşik assert'i yok, ölçüm** (ADR-0004 uygulama notları)
- [x] Yetkisiz kaynak 404/403 policy'si dokümante ([docs/api/README.md](../api/README.md)) ve matris `http` sütunuyla testli (+ `hideAsNotFound:false` testi)
- [x] Yetki değişikliği ≤ 1 s içinde etkili (`apps/worker/test/integration/authz-invalidation.test.ts`: relay + runner + gerçek L1 → 514 ms)
- [x] security-reviewer subagent raporunda blocker yok (2026-09-15; 3 Medium + 5 Low bulgu uygulandı — ADR-0004 uygulama notları "Review" satırı); perf-reviewer bulguları (9) uygulandı, kalanlar M10 öncesi ertelendi

## Durum
- **identity:** uygulandı (M7-P2, 2026-09-15) → [M7-identity.plan.md](./M7-identity.plan.md) Durum, [ADR-0005](../adr/0005-authentication.md) uygulama notları; `packages/modules/identity`, `packages/contracts`, migration `0002_identity.sql`.
- **authz:** uygulandı (M7-P3, 2026-09-15) → [M7-authz.plan.md](./M7-authz.plan.md) Durum, [ADR-0004](../adr/0004-authz-model.md) uygulama notları; `packages/modules/authz`, `packages/contracts/src/authz.ts`, migration `0003_authz.sql`. Sıradaki: M7-P4 (güvenlik sertleştirme) ya da M1 projects (`initProject` çağıranı, gerçek `ProjectsReadPort`).
