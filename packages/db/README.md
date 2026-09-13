# @orbit/db

Postgres erişim katmanı: Drizzle şeması, elle yazılan SQL migration runner'ı, tenant-scoped client (`db.tenant()`), RLS şablonu ve kapsama denetimi.

| Parça                                                                                                                                                                   | Durum                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `src/client.ts` — `createDb(url)` → `{ db, sql, tenant, close }`, `ping()`                                                                                              | ✅ P0.1/P0.2                    |
| `src/tenant.ts` — `withTenant()` / `db.tenant(tenantId \| ctx, tx => …)`: transaction + `set_config('app.tenant_id', $1, true)`; bypass rolü reddi; `currentTenantId()` | ✅ P0.2                         |
| `rls.sql` + `src/rls.ts` — standart policy şablonu (`renderRlsTemplate`), `checkRlsCoverage()`                                                                          | ✅ P0.2                         |
| `src/app-url.ts` — `isAppDatabaseUrl()`: apps için migrator/superuser DSN'i reddi                                                                                       | ✅ P0.2                         |
| `src/migrations/` — `NNNN_<ad>.sql` (`-- up`/`-- down`) runner; `schema_migrations`; advisory lock                                                                      | ✅ P0.1                         |
| `src/cli/` — `db:migrate` (up / down N / status), `db:seed`, `db:reset` (onaylı), `db:check-rls`                                                                        | ✅ P0.1/P0.2                    |
| `test/integration/` — gerçek Postgres (`.env`, `orbit_test`): tenant izolasyonu, roller/RLS sözleşmesi, runner                                                          | ✅ P0.2                         |
| `src/schema/` — Drizzle tabloları                                                                                                                                       | boş (ilk tablolar P0.3 / Faz 1) |
| `outbox_events`, `processed_events`                                                                                                                                     | ⏳ P0.3                         |

Kurallar: [CLAUDE.md](./CLAUDE.md) · Karar: [ADR-0002](../../docs/adr/0002-multi-tenancy-rls.md) · Plan: [P0.2](../../docs/plans/P0.2-tenant-rls.plan.md)

## Roller

| Rol              | Nitelik                                        | Kullanım                                                          |
| ---------------- | ---------------------------------------------- | ----------------------------------------------------------------- |
| `orbit_app`      | RLS'e tabi, tablo sahibi değil, NOBYPASSRLS    | `DATABASE_URL` → api, worker, `db.tenant()`                       |
| `orbit_migrator` | tablo sahibi, CREATEDB, BYPASSRLS, NOSUPERUSER | `DATABASE_URL_MIGRATOR` → yalnızca `db:*` CLI ve test globalSetup |

Roller `infra/postgres/init/01-roles.sql` ile (boş volume'de otomatik) kurulur; mevcut volume için
`docker exec -i orbit-postgres psql -U orbit -d orbit_dev < infra/postgres/init/01-roles.sql`.

## Kullanım

```ts
import { createDb } from '@orbit/db';

const db = createDb({ url: config.DATABASE_URL, applicationName: 'orbit-api' });

// Tenant verisi YALNIZCA burada: transaction + SET LOCAL app.tenant_id
const issues = await db.tenant(ctx.tenantId, (tx) => tx.select().from(issuesTable).limit(50));
```

```bash
docker compose -f infra/docker-compose.yml up -d
pnpm db:migrate            # bekleyenleri uygula (migrator)
pnpm db:migrate status
pnpm db:check-rls          # RLS sözleşmesi denetimi (app rolü)
pnpm --filter @orbit/db test       # unit (DB'siz)
pnpm --filter @orbit/db test:int   # integration — .env'deki DATABASE_URL* (port 5433), orbit_test drop/create
```
