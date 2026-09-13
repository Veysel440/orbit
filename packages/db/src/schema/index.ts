/**
 * Drizzle şeması — tablo başına bir dosya, buradan re-export.
 *
 * Kural: şema dosyası, ilgili SQL migration ile AYNI PR'da güncellenir; şema ile DB'nin
 * uyuştuğu `pnpm db:generate` çıktısının boş olmasıyla doğrulanır (CI'da, ileride).
 */
export { outboxEvents, type OutboxEventInsert, type OutboxEventRow } from './outbox-events.js';
export { processedEvents, type ProcessedEventRow } from './processed-events.js';
