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
  - `authz.referential-cleanup` → her denemede ERROR log (`attempt`, `code: 'VALIDATION'`, `issues[{path, code}]`) +
    `ValidationError` fırlatır → retry (`CONSUMER_MAX_ATTEMPTS`, varsayılan 5; backoff ≈ 0,2 → 0,8 → 3,2 → 12,8 s) → DLQ.
    Temizlik kaybolmaz; DLQ'dan aşağıdaki adımlarla tekrar oynatılır (A6b, K4).
- **Abonelik maliyeti:** runner yalnızca `eventType`'a göre süzer; abone olunan her event için consumer'da bir tenant tx +
  `processed_events` satırı açılır (iş olmasa da). Ölçüm (A6b, `authz.referential-cleanup` × `authz.changed`, yalnızca
  `role.deleted` iş yapar): no-op tx p50 3,1 / p99 5,1 ms (arka plan), `authz.changed` başına defter satırı 1 → 2 (~209 B).
  Yüksek hacimli bir event'e dar amaçla abone olmadan önce bu maliyet tartılır (retention: ADR-0003 v2). A7b'de bu abonelik
  **kaldırıldı**: rol silme ile grant yazımı satır kilidiyle sıralı (`roles.delete` `FOR UPDATE`, grant yazıcıları
  `FOR KEY SHARE`), `role.deleted` sonrası yetim grant oluşamaz.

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

Anahtarlar: stream `orbit:events` (`EVENTS_STREAM_KEY`), DLQ `orbit:events:dlq` (`EVENTS_DLQ_KEY`); consumer group adı =
consumer adı (ör. `authz.referential-cleanup`). Worker log'unda DLQ'ya düşüş: ERROR `consumer handler failed; dead-lettering`
(`consumer`, `eventId`, `attempts`); öncesinde her denemede WARN `consumer handler failed; retrying`.

**Görme ve tekrar oynatma** (Git Bash, repo kökü; yerelde `docker exec orbit-redis redis-cli`; üretimde parolayı argv'ye
koymadan: `export REDISCLI_AUTH='<parola>'` (ya da `--askpass`) + `redis-cli --tls -h <host> -p <port> --user <kullanıcı>` —
parolalı URL `-u` ile verilmez, `ps`/geçmişte görünür):

1. **Gör:** `XLEN orbit:events:dlq` · son kayıtlar `XREVRANGE orbit:events:dlq + - COUNT 10` (alanlar yukarıdaki tablo).
2. **Nedeni gider:** `error` `VALIDATION: …` → payload sözleşme dışı: yayıncı düzeltilir ya da consumer şeması genişletilir
   (deploy) — bu olmadan tekrar oynatma aynı yere düşer. `INTERNAL (…)` / `UNAVAILABLE` → geçici altyapı; düzelince oynat.
3. **Tekrar oynat:** kaydın orijinal alanları `orbit:events`'e yeniden eklenir. Mesaj **tüm** consumer group'larına gider:
   işlemiş olanlar `processed_events` sayesinde `duplicate` (handler çalışmaz); DLQ'ya düşen consumer'ın satırı yok (tx geri
   alındı) → çalışır. (`processed_events` retention'ı eklendiğinde — ADR-0003 v2 — oynatma o pencere içinde yapılmalı.)

   **Sıra ve kapsam (güvenlik):** üyelik temizliği bir **uzlaştırmadır** (A7b, BG-68): `tenant_member.removed` ve
   `tenant_member.invited` yalnızca tetikler; consumer güncel üyeliği okur — üyelik varsa yalnızca üyelik başlamadan ÖNCE
   (`created_at < sinceExact`, µs DB saati), yoksa temizlik tx'inin başlangıcından önce (BL-201) yazılmış user-aktör /
   user-grant kalıntıları silinir. Bu yüzden DLQ'da bir `removed` temizliği varken yeniden davet edilen kullanıcının eski rolleri `invited`
   uzlaştırmasıyla düşer ve geç oynatılan `removed` davetten SONRAKİ atamalara dokunmaz. Kalan pencere: iki event de
   DLQ'dayken (ya da `authz.referential-cleanup` dururken) kullanıcı aktifleşirse kalıntı, uzlaştırma çalışana kadar
   yetki verir — DLQ'yu boşaltmadan yeniden davet etmemek hâlâ iyi pratiktir. `XADD` tüm consumer group'larına gider: orijinal event'ten sonra
   eklenmiş bir consumer onu ilk kez işler — yan etkili consumer (bildirim/webhook) eklendiğinde yalnızca DLQ kaydındaki
   `consumer`'ı çalıştıran bir oynatma aracı gerekir.

   ```bash
   DLQ_ID='<dlq kayıt id>'
   docker exec orbit-redis redis-cli --raw XRANGE orbit:events:dlq "$DLQ_ID" "$DLQ_ID" \
     | node -e 'const l=require("fs").readFileSync(0,"utf8").split("\n");const f=JSON.parse(l[l.indexOf("fields")+1]);process.stdout.write(Object.entries(f).flat().join("\0"))' \
     | xargs -0 docker exec orbit-redis redis-cli XADD orbit:events '*'
   ```

4. **Temizle:** oynatma başarılıysa (ya da kayıt bilinçli olarak bırakılıyorsa) `XDEL orbit:events:dlq "$DLQ_ID"`.
   DLQ kaydı orijinal zarfın tüm alanlarını taşır — `tenant_member.invited` (A7b'den beri `authz.referential-cleanup`
   dinler) e-posta (PII) içerir: kayıt oynatıldıktan ya da bilinçli olarak bırakıldıktan sonra `XDEL` **zorunludur**;
   DLQ süresiz PII deposu değildir (retention: ADR-0003 v2).

**`authz.referential-cleanup` abonelikleri** (A7b; tablodaki "Tüketiciler" sütunuyla aynı):

<!-- doc-lock:referential-cleanup-subscriptions — makinece okunur; apps/worker/test/unit/doc-lock.test.ts kodla iki yönlü karşılaştırır -->
- `group.deleted`
- `project.deleted`
- `tenant_member.invited`
- `tenant_member.removed`
<!-- /doc-lock:referential-cleanup-subscriptions -->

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
| `authz.changed` **(uygulandı, M7-P3)** | authz | `change` (discriminated union: role.created/updated/deleted, role_actors.replaced, scheme.created/updated/deleted, scheme.default_changed, grant.added/removed, grants.replaced, project_scheme.assigned, project.initialized, tenant.provisioned, cleanup) + `invalidate { tenant?, userIds?, projectIds?, browse? }` — şema: `@orbit/contracts` `AuthzChangedPayloadSchema` (`AUTHZ_EVENTS.changed`); aggregate: `permission_scheme` / `project_role` / `project_authz` / `tenant_authz`; yayıncı `packages/modules/authz/src/application/*` (her komut tam 1 event; cleanup komutu — `application/cleanup.commands.ts`, referential-cleanup consumer'ı tetikler — kendi event'ini aynı tx'te yayınlar). `cleanup.cause`: `group_deleted` (grup hâlâ varsa no-op, A7b BG-67) · `member_removed` · `member_invited` (A7b BG-68 uzlaştırma) · `project_deleted` · `role_deleted` (A6b BG-41; **A7b'den beri üretilmez** — rol silme ↔ grant yazımı kilitle sıralı; eski event'ler için şemada) — enum'a değer eklemek geriye uyumlu genişleme, eski consumer `.strict()` uyuşmazlığında tenant gen'i yeniler | authz(`authz.cache-invalidator`), realtime(kick, M3), audit(M9) |
| `tenant.created` / `tenant.updated` | identity | slug, name, plan / changes[] | audit |
| `user.created` / `user.updated` | identity | userId, kind, email, name / userId, changes[] — **yalnızca komutun çalıştığı tenant'ın outbox'ına** yazılır (kullanıcı görüntü verisi canlı okunur ya da kısa TTL ile cache'lenir) | audit, notifications |
| `tenant_member.invited` | identity | userId, email, isTenantAdmin, invitedBy — şema `TenantMemberInvitedPayloadSchema` (A7b) | authz(referential-cleanup: kalıntı uzlaştırma, A7b BG-68), audit, notifications(v2 davet e-postası) |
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

_Durum: altyapı hazır (P0.3); katalogdaki event'ler modüller uygulandıkça `packages/contracts` altında zod şemalarıyla tanımlanır ve buraya link verilir. `authz.changed` **uygulandı** (M7-P3; consumer'lar `authz.cache-invalidator` + `authz.referential-cleanup`, `apps/worker/src/main.ts`'te kayıtlı; plan §8, [M7-authz.plan.md](./modules/M7-authz.plan.md)), identity event'leri **uygulandı** (M7-P2): adlar `@orbit/contracts` `IDENTITY_EVENTS`, payload tipleri `packages/contracts/src/identity.ts` (authz'nin tükettiği beşinin consumer şemaları da orada:
`TenantMemberInvitedPayloadSchema` (A7b), `TenantMemberUpdatedPayloadSchema`, `TenantMemberRemovedPayloadSchema`,
`GroupMembersChangedPayloadSchema`, `GroupDeletedPayloadSchema` — A6b, BL-92), yayıncı `packages/modules/identity/src/application/*` (plan §8, [M7-identity.plan.md](./modules/M7-identity.plan.md)); `project.*` satırları M1 planında onaylanınca kesinleşir (payload alan adları authz consumer'larının beklentisidir)._
