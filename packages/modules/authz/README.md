# @orbit/authz

**Modül:** M7 — permission scheme + project role + koşul (ABAC-lite) motoru, etkin izin cache'i, `authz.changed`
**Spesifikasyon:** [docs/modules/M7-authz.md](../../../docs/modules/M7-authz.md) · **Plan:** [M7-authz.plan.md](../../../docs/modules/M7-authz.plan.md) · **Karar:** [ADR-0004](../../../docs/adr/0004-authz-model.md)
**Durum:** uygulandı (M7-P3, 2026-09-15). Bağımlılık: hiçbir modüle değil — `IdentityReadPort` / `ProjectsReadPort` port'larını kendisi tanımlar (K2); composition root gerçek modülleri geçirir (projects M1'e kadar `createStubProjectsPort`).

```
src/
├── index.ts                    PUBLIC: createAuthz(options) → { can, canAny, explain, assert, isTenantAdmin, assertTenantAdmin,
│                               effectivePermissions, browsableProjects, filterUsersWithPermission, usersWithPermission, roles, schemes,
│                               grants, projectAuthz, catalog, provisionTenantDefaults }; düz `provisionTenantDefaults`,
│                               `createTenantProvisioningPort`, `createAuthzConsumers` — deps/repo/outbox dışa açılmaz; Drizzle +
│                               createOutboxPublisher YALNIZCA burada bağlanır
├── module.ts                   İÇ: buildAuthzDeps(options, adapters) + buildAuthzModule(deps) + buildAuthzConsumers(options, adapters)
│                               (adaptör bağlama burada) — index ve testing ortak kullanır
├── domain/                     saf: permissions (katalog sorguları), condition (normalize / matches), role, scheme (grant invariant'ları, diff),
│                               effective (EffectiveRules + evaluate — karar sırası §6.4), browse (küme cebiri), invalidation (event → gen), cleanup
│                               (temizlik → invalidation), defaults (Ek B)
├── application/                ports, context (AuthzCtx/CommandCtx/AuthzReadCtx), effective-loader (L1 → L2 gen token'ları → DB;
│                               FAIL-SAFE; L2 yazımı post-commit), l1-cache, decision (404/403 politikası), users-with-permission,
│                               roles/schemes/grants/project-authz komutları (her biri aynı tx'te tam 1 `authz.changed`), provisioning,
│                               cleanup.commands (referans temizliği; kural domain/cleanup)
├── infrastructure/             drizzle-authz-repository (5 tablo; tek dokunan dosya), redis-cache-store (ioredis), memory-cache-store,
│                               stub-projects-port (M1'e kadar: atamalı proje = bilinen), pg-errors
├── events/                     authz.cache-invalidator, authz.referential-cleanup — yalnızca parse → application (CleanupCommands /
│                               AuthzCacheStore); repo/outbox görmez (BL-91, `events-layer-scan.test.ts`)
├── http/routes.ts              registerAuthzRoutes(app, { db, authz }) — /permissions, /project-roles, /permission-schemes[/default|/:id/grants],
│                               /projects/:idOrKey/{permission-scheme,roles,roles/:roleId/actors,permissions/me}, /me/browsable-projects
└── testing/                    @orbit/authz/testing: createTestAuthz (→ authz, repo, outbox), buildTestAuthzConsumers,
                                provisionTenantDefaultsWith, in-memory repo/db, fake identity/projects port'ları, Ek A dünyası (buildWorld,
                                effectiveRulesFor oracle'ı, loadMatrix), seedWorldStore / seedWorldWithCommands
```

## Karar (özet)

`evaluate(effectiveRules, actor, permission, scope)` saf: üyelik aktif → API token scope (`tokenScopes` varlığı; tenant admin'i de
daraltır) → tenant admin → `*_own` sahiplik (`scope.ownerId`) → statik kurallar (anyone / user / group / project_role / project_lead;
koşul varsa issue şart) → dinamik kurallar (assignee / reporter; issue şart) → `no_grant`. `project.browse` başka izinlerin ön koşulu
değildir; `assert()` reddinde projeyi göremeyen aktör **404**, gören **403** (`hideAsNotFound`, [docs/api/README.md](../../../docs/api/README.md)).

## Cache (plan §7.5)

(kullanıcı, proje) başına `EffectiveRules`: L1 process içi 500 ms → L2 Redis (tek pipeline, generation token'ları `gen:t|u|p|b`
değerin içinde) → DB. Invalidation: komut → `authz.changed{invalidate}` → worker `authz.cache-invalidator` gen bump → ≤ ~1 s
(ölçüm: 514 ms). **Fail-safe:** Redis erişilemezse DB'den hesap + WARN, yalnızca L1'e yazılır; asla deny/fail-open.

## Diğer modüller için

- `authz.assert(ctx, actor, permission, { projectId, issue?, ownerId? })` route/handler'larda; `browsableProjects` (M4 JQL `IN`),
  `filterUsersWithPermission` (M10), `usersWithPermission` (`issue.assignable`, M1)
- `projectAuthz.initProject(ctx, { projectId, creatorId, leadId? })` — M1 `createProject` ile AYNI tx'te (ADR-0004 karar 5)
- `provisionTenantDefaults` — identity `createTenant` ile aynı tx'te (`createTenantProvisioningPort`); `pnpm tenant:provision`
- Event'ler: `authz.changed` ([docs/events.md](../../../docs/events.md)); dinlenen: `tenant_member.*`, `group_members.changed`, `group.deleted`, `project.*` (M1)

## Test

- `pnpm --filter @orbit/authz test` — 410 unit: Ek A matrisi (167) saf + application yolu, loader (fail-safe, yarış, gen), komutlar, consumer'lar, fast-check
- `pnpm --filter @orbit/authz test:int` — 188 integration (`orbit_test_authz` + Redis): izolasyon/bileşik FK, kısıtlar, tam yığın matris,
  invalidation, cleanup, atomiklik, provisioning (+ migrator tuzağı), ölçüm (p50/p95/p99 raporu — eşik yok), Redis kapalı
