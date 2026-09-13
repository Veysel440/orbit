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
pnpm db:migrate
pnpm dev                                           # api :4000, web :3000, worker
```

Kontroller: `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test` (unit),
`pnpm test:int` (testcontainers), `pnpm test:e2e` (playwright).
Tek paket: `pnpm --filter @orbit/<paket> test`.

## Yapı

```
apps/        api (Fastify), worker (BullMQ), web (Next.js)
packages/    core (AppError, Result, uuidv7, Clock), db (Drizzle, migrations, RLS),
             modules/* (M1..M10 iş modülleri), contracts (zod), ui (React)
infra/       docker-compose.yml, k8s (v2)
docs/        plan, adr, modules, events
```

Gereksinimler: Node ≥ 22, pnpm ≥ 10, Docker.
