# Mimari ilkeler (tüm modüller uyar)

> Kaynak: [docs/plan.md](./plan.md) Bölüm 4. Bu kurallar `CLAUDE.md`'ye de girer; burada
> gerekçeleriyle yazıldı. Karar kayıtları için bkz. [docs/adr/](./adr/).

1. **Modüler monolit.** Tek deploy edilebilir API + worker; modüller yalnızca `index.ts`
   (public API) ve **domain event**'ler üzerinden konuşur. Başka modülün tablosuna doğrudan
   SQL yazılmaz. Mikroservise geçiş sonradan modül sınırlarından yapılır.
   → [ADR-0001](./adr/0001-modular-monolith.md)
2. **Her tablo `tenant_id` taşır** ve Postgres **Row Level Security** açıktır. Uygulama her
   transaction başında `SET LOCAL app.tenant_id = '...'` çalıştırır. Kod hatası yapsa bile
   DB sızdırmaz.
   → [ADR-0002](./adr/0002-multi-tenancy-rls.md)
3. **Yazma yolu: Command → Domain → Repository → Outbox.** Her state değişikliği aynı
   transaction içinde `outbox_events` tablosuna event yazar. Relay worker bunları Redis
   Streams/BullMQ'ya taşır. Bildirim, audit, realtime, webhook, arama indeksi — hepsi
   bu event'leri tüketir. **Hiçbir modül başka modülün servisini "yan etki" için senkron çağırmaz.**
   → [ADR-0003](./adr/0003-outbox-events.md)
4. **Okuma yolu ayrı (CQRS-lite).** Liste/rapor sorguları query handler'larda; domain
   nesneleri hydrate edilmez.
5. **Optimistic concurrency.** `issues.version` integer; her update `WHERE version = ?`
   ile yapılır, çakışmada `409 Conflict` döner; realtime event'lerde version taşınır.
6. **Tüm dış girdi Zod ile doğrulanır**; iç tipler `contracts` paketinden türetilir.
7. **ID'ler UUIDv7** (zaman sıralı, index dostu). İnsan okunur anahtarlar (`PROJ-123`)
   ayrı sütunda.
8. **Idempotent consumer'lar.** Her event `event_id` taşır; consumer `processed_events`
   tablosuna yazar; iki kez işlemez.
9. **Migration'lar elle yazılır, ileri-geri çalışır, veri migration'ı ayrı dosyada.**
10. **Soft delete yok, arşiv var.** Issue silinmez, `archived_at` alır; gerçek silme sadece
    tenant silme akışında.
11. **Zaman her yerde UTC `timestamptz`**; kullanıcı zaman dilimi sadece sunumda.
12. **Feature flag** (basit tablo + cache) — büyük modüller kapalı gelir, açılır.
