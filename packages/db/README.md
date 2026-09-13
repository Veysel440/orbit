# @orbit/db

Postgres erişim katmanı: Drizzle şeması, elle yazılan SQL migration runner'ı, (P0.2'de) tenant-scoped client ve RLS şablonu.

| Parça                                                                                                      | Durum                           |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `src/client.ts` — `createDb(url)` → `{ db, sql, close }`, `ping()`                                         | ✅ P0.1                         |
| `src/migrations/` — `NNNN_<ad>.sql` (`-- up`/`-- down`) runner; `schema_migrations` tablosu; advisory lock | ✅ P0.1                         |
| `src/cli/` — `db:migrate` (up / down N / status), `db:seed`, `db:reset` (onaylı)                           | ✅ P0.1                         |
| `src/schema/` — Drizzle tabloları                                                                          | boş (ilk tablolar P0.3 / Faz 1) |
| `db.tenant(tenantId, fn)` — transaction + `SET LOCAL app.tenant_id`                                        | ⏳ P0.2                         |
| `rls.sql` — standart policy şablonu, `orbit_app` / `orbit_migrator` rolleri                                | ⏳ P0.2                         |
| `outbox_events`, `processed_events`                                                                        | ⏳ P0.3                         |

Kurallar: [CLAUDE.md](./CLAUDE.md) · Karar: [ADR-0002](../../docs/adr/0002-multi-tenancy-rls.md)

```bash
docker compose -f infra/docker-compose.yml up -d
pnpm db:migrate            # bekleyenleri uygula
pnpm db:migrate status
pnpm --filter @orbit/db test   # unit (parse/plan); integration testleri P0.2 ile testcontainers üzerinde
```
