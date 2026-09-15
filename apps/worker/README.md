# @orbit/worker

BullMQ worker + **event bus runtime** (ADR-0003) — composition root.

```
src/
├── main.ts                 # giriş: config → db (orbit_app) → Redis (bull / events / authz cache) → relay (leader) + consumer runner (authz consumer'ları) + BullMQ; SIGINT/SIGTERM
├── config.ts               # zod env: DATABASE_URL (zorunlu, migrator adı reddedilir), REDIS_URL, EVENTS_*, RELAY_*, CONSUMER_*
├── jobs.ts                 # BullMQ: QUEUES, createProcessor(), ping
├── identity-jobs.ts        # identity.purge-sessions (günlük 03:00 UTC, upsertJobScheduler): süresi geçmiş oturumlar tenant tenant silinir
└── events/
    ├── streams.ts          # Redis Streams: XGROUP/XADD(MULTI)/XREADGROUP/XAUTOCLAIM/XACK, DLQ, zarf ↔ alanlar (zod)
    ├── relay.ts            # outbox → stream: tx { claim SKIP LOCKED (occurred_at,id) → XADD → markPublished }; pg advisory leader lock
    ├── consumer-runner.ts  # consumer başına group, sıralı; db.tenant { markProcessed → duplicate? ; handler } → XACK; retry → DLQ
    ├── retry.ts            # exponential backoff (200ms ×4, jitter %20), maxAttempts 5
    ├── registry.ts         # registerConsumers(): ad çakışması / sözleşme
    └── sleep.ts
```

## Consumer yazmak (modüller)

```ts
// packages/modules/audit/src/events/issue-history.consumer.ts
import { defineConsumer } from '@orbit/core';
import type { TenantTx } from '@orbit/db';

export const issueHistoryConsumer = defineConsumer<TenantTx, IssueUpdatedPayload>({
  name: 'audit.issue-history',           // = Redis consumer group = processed_events.consumer
  eventTypes: ['issue.updated', 'issue.transitioned'],
  async handle(event, { tx, log, clock }) {
    // tx: event'in tenant'ına bağlı transaction; yazımların + processed_events tek tx'te
    await tx.insert(issueHistory).values({ ... });
  },
});
```

`apps/worker/src/main.ts` içindeki `consumers` listesine ekle. Handler idempotent olmak zorunda DEĞİL (defter var) ama
"payload'a değil güncel duruma güven" (replay/duplicate). Hata → 5 deneme → `orbit:events:dlq`.

Kayıtlı consumer'lar (M7-P3): `authz.cache-invalidator` (`authz.changed` + identity/projects event'leri → Redis gen token'ları; ayrı
`cacheConnection`; Redis kesintisinde DLQ, staleness üst sınırı api L2 TTL 300 s) · `authz.referential-cleanup` (`group.deleted`,
`tenant_member.removed`, `project.deleted` → authz satır temizliği + `authz.changed{cleanup}` aynı tx). Test:
`test/integration/authz-invalidation.test.ts` (komut → relay → runner → etkili ≤ 1 s).

## Garantiler (testli — `test/integration`)

kayıp yok · at-least-once yayın · tam-bir-kez işleme · hata veriyi kirletmez (rollback + DLQ, defterde satır yok) ·
aynı aggregate occurred_at sırası · iki relay instance'ı SKIP LOCKED ile çakışmaz · leader lock · poison mesaj DLQ ·
restart sonrası PEL/XAUTOCLAIM.

```bash
pnpm --filter @orbit/worker dev        # Postgres + Redis gerekir (docker compose)
pnpm --filter @orbit/worker test       # unit (altyapısız)
pnpm --filter @orbit/worker test:int   # gerçek Postgres (orbit_test_worker) + Redis (.env)
```
