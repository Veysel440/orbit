# Domain event kataloğu

> Kural: event payload'ları **geriye uyumlu** genişler; alan silinmez; her event
> `schemaVersion` alanı taşır. Yeni event ekleyen PR bu dosyayı günceller.
> **UUID'ler küçük harf** (A6a, BG-39): yayıncılar id'yi sözleşme sınırında (`@orbit/contracts` `UuidSchema`) ya da DB'den
> kanonik alır; consumer şemaları da `UuidSchema` ile parse eder → A6a öncesi outbox/stream'de kalmış BÜYÜK harfli
> değerler okunurken küçük harfe çevrilir (payload şekli değişmedi, `schemaVersion` 1). Kırıcı değişiklik =
> `schemaVersion` artışı + consumer'ın iki sürümü de karşılaması.
> **Payload şemaları** (A6b, BL-92): yayıncılar `@orbit/contracts` interface'ine bağlı (identity: `application/events.ts`
> tipli kurucuları tek yayın noktası); consumer'lar aynı interface'e `satisfies z.ZodType<…>` ile bağlı contracts zod
> şemalarıyla parse eder — **toleranslı** (`looseObject`: bilinmeyen alan kabul), varsayılan yok (zorunlu alan eksik =
> bozuk). Kendi event'i olan `authz.changed` `.strict()` şemasında kalır. Bozuk payload ne yapılır → "Tüketim sözleşmesi".
> Altyapı: [ADR-0003 Outbox + event bus](./adr/0003-outbox-events.md) · Uygulama: P0.3 ([plan](./plans/P0.3-outbox-events.plan.md)).

## Zarf (envelope) — `@orbit/core` `EventEnvelope`

Her outbox satırı / stream mesajı bu zarfı taşır (`publishToOutbox` girdisi `DomainEventInput`; `eventId`,
`tenantId`, `occurredAt` altyapı tarafından doldurulur):

```ts
type EventEnvelope<T> = {
  eventId: string;        // uuidv7 — idempotency anahtarı (processed_events), zaman sıralı
  tenantId: string;       // DB DEFAULT: app.tenant_id GUC (sahtelenemez: trigger)
  aggregateType: string;  // 'issue' | 'comment' | 'sprint' … (^[a-z][a-z0-9_]*$)
  aggregateId: string;    // uuid
  eventType: string;      // 'issue.updated' (^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$)
  schemaVersion: number;  // ≥ 1
  payload: T;             // JSON; geriye uyumlu genişler
  actorId: string | null;
  requestId: string | null;
  occurredAt: string;     // ISO-8601 UTC; relay sırası (occurred_at, id)
};
```

Taşıma: `outbox_events` → relay (`FOR UPDATE SKIP LOCKED`, tek leader) → Redis Stream `orbit:events`
(alanlar = zarf alanları, `payload` JSON string, `actorId`/`requestId` boş string = null).

## Tüketim sözleşmesi

- Consumer = `defineConsumer({ name, eventTypes, handle })` (`@orbit/core`); `name` = Redis consumer group =
  `processed_events.consumer`. Modüller `packages/modules/<x>/src/events/` altında tanımlar, `apps/worker/src/main.ts` kaydeder.
- Handler `db.tenant(event.tenantId)` transaction'ı içinde çalışır; `processed_events` satırı aynı tx'te yazılır →
  aynı event ikinci teslimde handler ÇALIŞMAZ. Handler hatası = rollback → retry (backoff) → `maxAttempts` sonra DLQ.
- Sıra: aynı stream, consumer başına sıralı işleme; aynı aggregate'in event'leri `occurredAt` sırasıyla gelir.
  Yine de handler, payload'a değil güncel duruma güvenir (event = tetikleyici).
- **Bozuk payload** (dinlenen tipin payload'ı şemaya uymuyor) sessizce ack'lenmez; consumer ne yapacağını seçer ve
  log'a payload değeri yazmaz (yalnızca `eventId`, `eventType`, `tenantId`, zod yolu + kodu):
  - `authz.cache-invalidator` → fırlatmaz: **tenant gen'i** yenilenir + WARN (güvenli taraf; DLQ yalnızca geciktirirdi).

## DLQ — `orbit:events:dlq`

| Alan | Açıklama |
|---|---|
| `reason` | `handler_error` (maxAttempts tükendi) · `parse_error` (zarf bozuk, poison mesaj) |
| `consumer` | consumer adı |
| `streamId` | orijinal `orbit:events` mesaj id'si |
| `attempts` | yapılan deneme sayısı |
| `error` | son hata mesajı |
| `failedAt` | ISO-8601 |
| `fields` | orijinal mesaj alanları (JSON) — replay için |

Replay: DLQ kaydındaki `fields` yeniden `orbit:events`'e XADD edilir; `processed_events`'te satır olmadığı için handler çalışır.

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
| `authz.changed` **(uygulandı, M7-P3)** | authz | `change` (discriminated union: role.created/updated/deleted, role_actors.replaced, scheme.created/updated/deleted, scheme.default_changed, grant.added/removed, grants.replaced, project_scheme.assigned, project.initialized, tenant.provisioned, cleanup) + `invalidate { tenant?, userIds?, projectIds?, browse? }` — şema: `@orbit/contracts` `AuthzChangedPayloadSchema` (`AUTHZ_EVENTS.changed`); aggregate: `permission_scheme` / `project_role` / `project_authz` / `tenant_authz`; yayıncı `packages/modules/authz/src/application/*` (her komut tam 1 event; cleanup consumer'ı kendi event'ini aynı tx'te yayınlar) | authz(`authz.cache-invalidator`), realtime(kick, M3), audit(M9) |
| `tenant.created` / `tenant.updated` | identity | slug, name, plan / changes[] | audit |
| `user.created` / `user.updated` | identity | userId, kind, email, name / userId, changes[] — **yalnızca komutun çalıştığı tenant'ın outbox'ına** yazılır (kullanıcı görüntü verisi canlı okunur ya da kısa TTL ile cache'lenir) | audit, notifications |
| `tenant_member.invited` | identity | userId, email, isTenantAdmin, invitedBy | audit, notifications(v2 davet e-postası) |
| `tenant_member.updated` | identity | userId, status, isTenantAdmin, previous{status,isTenantAdmin} | authz(cache-invalidator), audit |
| `tenant_member.removed` | identity | userId, removedBy — sessions/api_tokens/group_members CASCADE ile silinir (bu event onların audit kaydıdır) | authz(cache-invalidator, referential-cleanup), audit, notifications(job iptali) |
| `group.created` / `group.updated` / `group.deleted` | identity | groupId, name / changes[] / groupId, name, memberIds[], bulk (> 500 üye → memberIds boş, `bulk: true`) | authz(deleted: cleanup + invalidation; bulk → tenant gen), audit |
| `group_members.changed` | identity | groupId, added[], removed[], bulk (tek komut = tek event; > 500 değişiklik → listeler boş, `bulk: true`) | authz(cache-invalidator: added ∪ removed → kullanıcı gen'i; bulk → tenant gen), audit |
| `auth.session_created` / `auth.session_revoked` / `auth.login_failed` | identity | sessionId, userId, method, ip?, userAgent? / sessionId, userId, reason / reason, email?, issuer? | audit(`auth`) |
| `api_token.created` / `api_token.revoked` | identity | tokenId, userId, name, scopes, expiresAt? / tokenId, userId, reason | audit |
| `project.updated` / `project.deleted` *(planlanan, M1)* | projects | projectId, changes[] (`lead` alanı authz için) | authz(cache-invalidator, referential-cleanup), realtime, audit |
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

_Durum: altyapı hazır (P0.3); katalogdaki event'ler modüller uygulandıkça `packages/contracts` altında zod şemalarıyla tanımlanır ve buraya link verilir. `authz.changed` **uygulandı** (M7-P3; consumer'lar `authz.cache-invalidator` + `authz.referential-cleanup`, `apps/worker/src/main.ts`'te kayıtlı; plan §8, [M7-authz.plan.md](./modules/M7-authz.plan.md)), identity event'leri **uygulandı** (M7-P2): adlar `@orbit/contracts` `IDENTITY_EVENTS`, payload tipleri `packages/contracts/src/identity.ts` (authz'nin tükettiği dördünün consumer şemaları da orada:
`TenantMemberUpdatedPayloadSchema`, `TenantMemberRemovedPayloadSchema`, `GroupMembersChangedPayloadSchema`,
`GroupDeletedPayloadSchema` — A6b, BL-92), yayıncı `packages/modules/identity/src/application/*` (plan §8, [M7-identity.plan.md](./modules/M7-identity.plan.md)); `project.*` satırları M1 planında onaylanınca kesinleşir (payload alan adları authz consumer'larının beklentisidir)._
