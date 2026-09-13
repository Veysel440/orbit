/**
 * Drizzle şeması — tablo başına bir dosya (`issues.ts`, `projects.ts`, ...), buradan re-export.
 *
 * Kural: şema dosyası, ilgili SQL migration ile AYNI PR'da güncellenir; şema ile DB'nin
 * uyuştuğu `pnpm db:generate` çıktısının boş olmasıyla doğrulanır (CI'da, P0.2+).
 *
 * Faz 0: henüz tablo yok. İlk tablolar P0.3 (`outbox_events`, `processed_events`) ve Faz 1 (M7).
 */
export {};
