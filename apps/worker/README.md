# @orbit/worker

BullMQ worker — composition root. Faz 0'da "boş" worker: `system` kuyruğu + `ping` job'ı.

```
src/
├── main.ts      # giriş: config → Redis (ioredis) → Worker(system) ; SIGINT/SIGTERM
├── config.ts    # zod env (REDIS_URL, WORKER_CONCURRENCY, ...)
└── jobs.ts      # QUEUES, JobHandler/JobContext tipleri, createProcessor(), ping
```

Gelecek (bkz. [ADR-0003](../../docs/adr/0003-outbox-events.md)):

- P0.3: outbox relay (`FOR UPDATE SKIP LOCKED` → Redis Streams) ve `defineConsumer(eventType, handler)`;
  `processed_events` ile idempotency.
- Modül consumer'ları (audit, notifications, realtime, hierarchy rollup, reporting snapshot) `packages/modules/<x>/src/events/` altında tanımlanır, burada kaydedilir.

```bash
pnpm --filter @orbit/worker dev     # Redis gerekir: docker compose -f infra/docker-compose.yml up -d redis
pnpm --filter @orbit/worker test    # Redis gerekmez (processor unit testleri)
```
