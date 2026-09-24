# Orbit

Jira / Azure Boards benzeri, çok kiracılı (multi-tenant), proje bazlı iş takip platformu.
Modüler monolit (`apps/api` + `apps/worker`), event-driven (transactional outbox → Redis),
frontend Next.js. Uçtan uca TypeScript.

- Yol haritası ve modül planları: [docs/plan.md](./docs/plan.md)
- Mimari ilkeler: [docs/architecture-principles.md](./docs/architecture-principles.md)
- Karar kayıtları: [docs/adr/](./docs/adr/)
- Modül spesifikasyonları: [docs/modules/](./docs/modules/)
- Domain event kataloğu: [docs/events.md](./docs/events.md)
- Claude Code çalışma disiplini: [CLAUDE.md](./CLAUDE.md), `.claude/skills`, `.claude/agents`

## Hızlı başlangıç

```bash
pnpm install
cp .env.example .env
docker compose -f infra/docker-compose.yml up -d   # Postgres 16 (host :5433), Redis 7 (:6379), Mailpit (:8025)
pnpm db:migrate                                    # orbit_migrator rolüyle (DATABASE_URL_MIGRATOR)
pnpm db:seed                                       # dev tenant `acme` + kullanıcılar/gruplar (uygulama rolüyle; idempotent)
pnpm dev                                           # api :4000, web :3000, worker
```

`pnpm dev` turbo'nun strict env modunda koşar: shell'den verilen değişken (ör. `AUTH_DEV_LOGIN=false pnpm dev`) göreve geçmez, `.env` geçerli olur — env ile oynanacaksa `AUTH_DEV_LOGIN=false pnpm --filter @orbit/api dev`.

Yerel giriş (IdP'siz): `.env` `AUTH_DEV_LOGIN=true` iken
`curl -c c.txt -X POST localhost:4000/auth/dev/login -H 'content-type: application/json' -d '{"tenant":"acme","email":"alice@acme.test"}'`
→ `curl -b c.txt localhost:4000/me`. Gerçek OIDC için `OIDC_ISSUER/OIDC_CLIENT_ID/OIDC_CLIENT_SECRET` ve
`GET /auth/oidc/start?tenant=acme` ([ADR-0005](./docs/adr/0005-authentication.md), [docs/api/README.md](./docs/api/README.md)).
Yeni tenant: `pnpm tenant:create --slug <slug> --name <ad> --admin-email <e-posta>` (authz varsayılanları — 3 yerleşik rol +
`Default` permission scheme — aynı tx'te yazılır; eski tenant'lar için `pnpm tenant:provision --slug <slug>`). Yetki uçları:
`curl -b c.txt localhost:4000/permissions`, `curl -b c.txt localhost:4000/me/browsable-projects` ([ADR-0004](./docs/adr/0004-authz-model.md)).

DB rolleri (`orbit_app` = uygulama, RLS'e tabi; `orbit_migrator` = tablo sahibi) boş volume'de otomatik kurulur.
Daha önce oluşturulmuş bir volume varsa: `docker compose -f infra/docker-compose.yml down -v` ile sıfırla
ya da `docker exec -i orbit-postgres psql -U orbit -d orbit_dev < infra/postgres/init/01-roles.sql` uygula.
Bkz. [ADR-0002](./docs/adr/0002-multi-tenancy-rls.md).

Kontroller: `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test` (unit),
`pnpm test:int` (gerçek Postgres — `.env`'deki `DATABASE_URL*`; paket başına `orbit_test*` DB'leri), `pnpm db:check-rls`,
`pnpm test:e2e` (playwright). Tek paket: `pnpm --filter @orbit/<paket> test`.

## Yapı

```
apps/        api (Fastify), worker (BullMQ), web (Next.js)
packages/    core (AppError, Result, uuidv7, Clock), db (Drizzle, migrations, RLS),
             modules/* (M1..M10 iş modülleri), contracts (zod), ui (React)
infra/       docker-compose.yml, k8s (v2)
docs/        plan, adr, modules, events
```

Gereksinimler: Node ≥ 22, pnpm ≥ 10, Docker.
