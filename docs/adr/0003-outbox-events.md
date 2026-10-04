# ADR-0003: Transactional outbox + Redis event bus, idempotent consumer'lar

- **Durum:** Kabul edildi (2026-09-13)
- **Kapsam:** `packages/core` (event zarfı, bus arayüzü), `packages/db` (`outbox_events`, `processed_events`), `apps/worker` (relay + consumer'lar), tüm modüllerin `events/` klasörü
- **İlgili:** [Mimari ilkeler #3, #8](../architecture-principles.md), [ADR-0001](./0001-modular-monolith.md), [docs/events.md](../events.md), Faz 0 P0.3

## Bağlam

Bir issue güncellemesinin en az altı yan etkisi var: history/audit, bildirim, realtime
yayını, giden webhook, arama indeksi, hiyerarşi rollup'ı ve rapor snapshot'ı. Bunları
komut handler'ında senkron çağırmak:

- handler'ı 6 modüle bağımlı kılar (ADR-0001'i ihlal eder),
- yanıt süresini yan etkilerin toplamına çıkarır (e-posta, webhook HTTP çağrısı),
- kısmi başarısızlık üretir: DB commit oldu ama bildirim gitmedi (ya da tersi).

"Önce commit, sonra Redis'e publish" (dual write) da güvenli değil: commit ile publish
arasında process ölürse event kaybolur; publish önce yapılırsa commit rollback olabilir.

Gereksinimler: **DB'deki her state değişikliği için tam olarak bir event kaydı** (kayıp yok),
consumer'ların **en az bir kez** teslimatla başa çıkması, event sırasının aynı aggregate için
korunması, ve bunun testcontainers ile test edilebilmesi.

## Karar

1. **Transactional outbox.** Her state değişikliği, iş verisiyle **aynı transaction'da**
   `outbox_events` tablosuna yazılır:
   ```sql
   CREATE TABLE outbox_events (
     id             uuid PRIMARY KEY,          -- uuidv7 = event_id, zaman sıralı
     tenant_id      uuid NOT NULL,
     aggregate_type text NOT NULL, aggregate_id uuid NOT NULL,
     event_type     text NOT NULL,             -- 'issue.updated'
     schema_version int  NOT NULL DEFAULT 1,
     payload        jsonb NOT NULL,
     occurred_at    timestamptz NOT NULL DEFAULT now(),
     published_at   timestamptz                -- null = henüz relay edilmedi
   );
   CREATE INDEX outbox_unpublished ON outbox_events (occurred_at) WHERE published_at IS NULL;
   ```
   API: `outbox.publish(tx, event)` — sadece INSERT; Redis'e dokunmaz.
2. **Relay worker** (`apps/worker`): her 200ms `published_at IS NULL` satırlarını
   `FOR UPDATE SKIP LOCKED` ile (batch 500) çeker, Redis Streams'e (`events:<tenant>` veya tek
   `events` stream'i, `XADD`) yazar, `published_at = now()` işaretler. Birden fazla relay
   instance'ı `SKIP LOCKED` sayesinde çakışmadan çalışır. Polling yerine `LISTEN/NOTIFY`
   ile uyandırma v2 optimizasyonu.
3. **Consumer modeli:** `defineConsumer(name, eventType, handler)`; her consumer kendi
   consumer group'u ile (Redis Streams `XREADGROUP`) okur. Bir consumer'ın yavaşlığı
   diğerini etkilemez; her consumer bağımsız offset taşır.
4. **Idempotency zorunlu:** her event `event_id` taşır. Consumer, handler'ı çalıştırdığı
   transaction'da `processed_events (consumer, event_id, processed_at)` tablosuna yazar;
   PK çakışması → event daha önce işlenmiş → atla. Handler'ın kendi DB yazımları aynı
   transaction'da olduğundan "işlendi ama kaydedilmedi" durumu yok.
5. **Sıra garantisi:** aynı aggregate'in event'leri `occurred_at` + uuidv7 ile sıralı yazılır;
   relay tek batch'i sıralı gönderir. Consumer tarafında tam sıra garantisi *verilmez*
   (paralel worker'lar); sıraya duyarlı consumer'lar (`is_blocked`, rollup) event'i tetikleyici
   olarak kullanıp güncel durumu DB'den yeniden okur (event payload'ına değil, kaynağa güvenir).
6. **Hata yönetimi:** handler hata atarsa event ACK edilmez; BullMQ/Streams retry (5 deneme,
   exponential backoff), sonra dead-letter (`events:dlq`). DLQ boyutu > 0 alarm (8.3).
7. **Event sözleşmesi:** payload'lar `schemaVersion` taşır, geriye uyumlu genişler, alan
   silinmez; katalog `docs/events.md`'de zorunlu güncellenir.
8. **Senkron istisnası (bilinçli):** issue history yazımı (M9) *aynı transaction'da* yapılır
   çünkü JQL `WAS` anında tutarlı olmalı. Bu, "yan etki consumer'da" kuralının tek istisnasıdır
   ve M9 ADR'sinde ayrıca gerekçelendirilir; event yine yayınlanır.

## Alternatifler

| Seçenek | Değerlendirme |
|---|---|
| **Senkron servis çağrıları** (`notifications.send()` handler içinde) | Modül bağımlılığı, gecikme, kısmi başarısızlık. Reddedildi (ADR-0001). |
| **Dual write** (commit + `PUBLISH`) | Event kaybı / hayalet event. Reddedildi. |
| **CDC (Debezium, wal2json)** | Doğru ve outbox'sız çalışır ama ek altyapı (Kafka Connect / Debezium server), tek geliştirici için ağır. Outbox tablosu zaten CDC ile de okunabilir → ileride geçiş mümkün. |
| **Postgres `LISTEN/NOTIFY` tek başına** | Bağlantı koparsa bildirim kaybolur, payload 8KB sınırı, consumer group yok. Sadece relay'i uyandırmak için v2'de kullanılabilir. |
| **BullMQ'ya doğrudan job ekleme (outbox yok)** | Yine dual write. BullMQ'yu relay *sonrası* iş kuyruğu olarak kullanıyoruz (zamanlanmış/gecikmeli job'lar: coalesce, rebalance, digest); event taşıma katmanı Redis Streams. |
| **Kafka / NATS JetStream** | Daha güçlü stream semantiği; MVP için Redis zaten cache/pubsub/queue için var, ek sistem eklemiyoruz. Bus arayüzü (`EventBus`) soyut → ileride değiştirilebilir. |

## Sonuçlar

**Olumlu**
- "DB'de değişiklik varsa event vardır" garantisi; consumer'lar yeniden oynatılabilir
  (`published_at` sıfırlanarak replay).
- Modüller birbirini tanımaz; yeni yan etki = yeni consumer dosyası, mevcut kod değişmez.
- Test: outbox tablosu integration testte doğrudan assert edilir ("transition → 1 outbox satırı,
  payload şu"); consumer'lar in-memory bus ile unit test edilir.

**Olumsuz / kabul edilen riskler**
- **Gecikme:** relay periyodu (200ms) + consumer → realtime yayını ~300ms. Kabul kriteri
  (< 300ms) bunu hedefler; metrik `occurred_at → published_at` izlenir, > 5s alarm.
- **En az bir kez** teslimat → her consumer idempotent olmak zorunda; `processed_events`
  tablosu büyür → 30 gün sonra partition drop.
- **Outbox tablosu büyür:** `published_at IS NOT NULL AND occurred_at < now() - 7d` satırları
  gece job'u ile silinir (ya da aylık partition).
- Consumer'da sıra garantisi olmaması → payload'a değil güncel duruma güvenme disiplini;
  review-pr bunu kontrol eder.
- Eventual consistency UI'da görünür (bildirim sayacı birkaç yüz ms geç) — kabul.

## Doğrulama (P0.3 kabul kriterleri)

- Unit: `outbox.publish` transaction rollback'te satır bırakmaz; `defineConsumer` aynı
  `event_id`'yi ikinci kez almayı atlar.
- Integration (testcontainers Postgres + Redis): insert → relay → stream'de mesaj; relay
  process'i öldürülüp yeniden başlatılınca kayıp/duplicate yok; iki relay instance'ı
  `SKIP LOCKED` ile aynı satırı işlemiyor.

## Uygulama notları (P0.3, 2026-09-13)

| Konu | Uygulama |
|---|---|
| Tablolar | `migrations/0001_outbox.sql`: `outbox_events` (+ partial index `(occurred_at, id) WHERE published_at IS NULL`), `processed_events` (PK `tenant_id, consumer, event_id`, standart RLS). `processed_events` yalnızca-ekleme defteridir: `orbit_app` yalnızca SELECT + INSERT (`0007`, BL-18; `db:check-rls` `APPEND_ONLY_TABLES`); temizlik (v2 retention, BG-76) `orbit_app` ile değil, ayrı bir rol ya da sahibin (migrator) partition DROP / silme işiyle. |
| **`outbox_events` RLS istisnası** | Relay tüm tenant'ları tek sorguda okumalı; worker `orbit_app` ile bağlanır (BYPASSRLS yok, ADR-0002 P0.2 şartı). Telafi: `tenant_id DEFAULT = app.tenant_id` GUC (bağlam yoksa NOT NULL 23502), `outbox_events_tenant_guard` trigger (INSERT: tenant eşleşmeli; UPDATE: iş sütunları herkes için değişmez), sütun bazlı `GRANT UPDATE (published_at)` + DELETE yok, `DEFAULT_RLS_ALLOWLIST`'te gerekçeli (db:check-rls "izinli" satırı basar). Reddedilenler: SECURITY DEFINER fonksiyon, relay için bypass rolü, GUC kaçışlı policy. |
| Yazma | `publishToOutbox(tx, input, { clock })` (`@orbit/db`): sözleşme doğrulaması (`assertDomainEventInput`), uuidv7 `eventId`, `tenant_id` DB'den (`RETURNING`). |
| Relay | `apps/worker/src/events/relay.ts`: tx { `claimUnpublished` (SKIP LOCKED, `ORDER BY occurred_at, id`, batch 500) → `XADD` (MULTI/EXEC, batch atomik, `MAXLEN ~`) → `markPublished` } her 200 ms. **Leader lock**: `pg_try_advisory_lock(7265100002)` ayrılmış session bağlantısında; standby 1 s'de bir dener. Sıra garantisi = tek yayıncı + sıralı claim; SKIP LOCKED çift-leader'da bile çift yayını engeller. |
| Consumer runner | `consumer-runner.ts`: consumer = group; `consumerId = hostname:pid`; başlangıçta own-PEL, periyodik `XAUTOCLAIM` (≥30 s idle), sonra `XREADGROUP BLOCK`. Mesaj: `db.tenant(event.tenantId) { markProcessed → duplicate? ; handler }` → `XACK`. **Retry sahipliği runner'da** (in-process backoff 200 ms ×4 ile, jitter %20, 5 deneme) → DLQ (`orbit:events:dlq`, `reason=handler_error`) + XACK. Poison mesaj → DLQ (`parse_error`). Consumer başına sıralı işleme (concurrency 1). DLQ kaydının `error` alanı ve `stats.lastError` **`describeError` özeti**dir (AppError kodu + cause zinciri sınıf adı/SQLSTATE, ör. `INTERNAL (DrizzleQueryError ← PostgresError 57014)`; sürücü mesajı/bağlı değer yok — BL-20, G1-a); tam hata `eventId` ile worker logunda (maskeli `err`), `fields` orijinal payload'ı taşır (operatör-only). |
| Garantiler (testli) | Kayıp yok (XADD öncesi çökme → rollback → tekrar); at-least-once (XADD sonrası çökme → duplicate); tam-bir-kez işleme (`processed_events` aynı tx); hata veriyi kirletmez (rollback, DLQ, defterde satır yok); sıra (aynı aggregate occurred_at). `apps/worker/test/integration`. |
| Karar #5'e ek | Consumer başına sıralı işleme sayesinde aynı aggregate'in event'leri `occurred_at` sırasıyla **teslim edilir** (test: ordering). "Payload'a değil güncel duruma güven" disiplini yine geçerli (replay/duplicate). |
| Ölçek (v2) | Tenant-hash shard'lı stream'ler + shard başına leader; consumer paralelliği aggregate bazlı partition ile. `outbox_events` retention (yayınlananları 7 gün sonra sil) ve `processed_events` partition drop job'ları. |
