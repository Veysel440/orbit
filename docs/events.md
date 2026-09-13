# Domain event kataloğu

> Kural: event payload'ları **geriye uyumlu** genişler; alan silinmez; her event
> `schemaVersion` alanı taşır. Yeni event ekleyen PR bu dosyayı günceller.
> Altyapı: [ADR-0003 Outbox + event bus](./adr/0003-outbox-events.md).

## Zarf (envelope)

Her outbox satırı / stream mesajı şu zarfı taşır (P0.3'te kesinleşir):

```ts
type EventEnvelope<T> = {
  eventId: string;        // uuidv7 — idempotency anahtarı (processed_events)
  tenantId: string;
  aggregateType: string;  // 'issue' | 'comment' | 'sprint' | ...
  aggregateId: string;
  eventType: string;      // 'issue.updated'
  schemaVersion: number;  // 1
  occurredAt: string;     // ISO-8601 UTC
  actorId?: string;
  requestId?: string;
  payload: T;
};
```

## Katalog

| Event | Yayıncı | Payload (özet) | Tüketiciler |
|---|---|---|---|
| `issue.created` | issues | issueId, key, projectId, typeId, statusId, fields, version | audit(tx), notifications, realtime, search-index(v2), hierarchy(rollup), reporting(snapshot) |
| `issue.updated` | issues | issueId, changes[], version | audit(tx), notifications, realtime, hierarchy, reporting, integrations(outbound) |
| `issue.transitioned` | workflow | issueId, from, to, transitionId, changes[] | + hierarchy(is_blocked), reporting |
| `issue.ranked` | boards | issueId, rank, version | realtime |
| `issue.parent_changed` | hierarchy | child, oldParent, newParent | hierarchy(rollup), audit |
| `issue.linked` / `issue.unlinked` | hierarchy | linkId, type, source, target | hierarchy(is_blocked), audit, notifications |
| `comment.created` / `comment.updated` | notifications(comments) | commentId, issueId, mentions[] | notifications, audit, realtime |
| `worklog.added` / `worklog.updated` / `worklog.deleted` | worklog | worklogId, issueId, seconds | issues(denormalize), reporting, notifications |
| `sprint.started` / `sprint.completed` / `sprint.scope_changed` | reporting | sprintId, issueIds | reporting(snapshot), notifications |
| `workflow.published` | workflow | workflowId, version, mapping | workflow(migration job) |
| `authz.changed` | authz/identity | userIds? projectId? | authz(cache), realtime(kick) |
| `vcs.commit_linked` / `vcs.pr_merged` / `vcs.pipeline_finished` | integrations | issueIds, entity | workflow(post-function), notifications, realtime |
| `webhook.received` | integrations | deliveryId | integrations(process) |

## Paylaşılan tipler

```ts
// M1/M9: issue.updated.changes[] elemanı
type FieldChange = {
  field: string;          // 'status' | 'assignee' | 'cf:<field_id>' | 'labels' | ...
  from: unknown;
  to: unknown;
  fromDisplay: string;
  toDisplay: string;
};
```

_Durum: iskelet (Faz 0). Modüller uygulandıkça payload şemaları (zod) `packages/contracts` altına eklenir ve buraya link verilir._
