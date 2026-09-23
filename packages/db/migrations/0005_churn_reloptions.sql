-- 0005 — churn tabloları: fillfactor + autovacuum reloptions (BL-05, BL-50)
--
-- Ölçüm (PG 16.10, 200 023 oturum / 300k outbox satırı; kontrollü A/B, rastgele satır seçimi, aralarda VACUUM):
--   sessions.touch (last_seen_at HİÇBİR index'te yok → HOT'a uygun):
--     fillfactor 100 → HOT %0 (1. dalga), sonraki dalgalar %11,6–46,4 arası KARARSIZ; WAL 20 497 kayıt / 3,67 MB
--     fillfactor  90 → HOT %99,9 (5 dalganın beşinde); WAL 8 141 kayıt / 1,45 MB (−%60); heap 35 → 39 MB (+%11)
--   api_tokens.touch (last_used_at indexsiz): %0,1–67 (kararsız) → kararlı %86; WAL −%25 kayıt / −%31 bayt
--   sessions.revoke (revoked_at İNDEKSLİ): ff 100 ve 90'da da HOT 0 — fillfactor buraya bir şey yapmaz.
--   outbox_events.published_at: kısmi index predicate'ini değiştirdiği için HOT İMKÂNSIZ; ff=90 ölçümünde de
--     HOT 0, WAL farkı −%1,5 → outbox'a fillfactor BİLİNÇLİ OLARAK verilmiyor (heap +%10 karşılıksız kalırdı).
--   outbox claim (relay sıcak yolu, 300k backlog): ölü tuple 4 000'de 0,48 ms / 540 buffer; sunucu varsayılanının
--     tetiklediği 64 050 ölü tuple'da 1,60–2,02 ms / 836 buffer (3,6× süre); autovacuum geri kalırsa 58,7 ms.
--     Ölü girdiler tam da claim'in taradığı kısmi index'in başında birikiyor → scale_factor asıl kol.
--   VACUUM throttle: cost_delay 2 ms → 1 ms, 600k ölü tuple'lık VACUUM 13,1 s → 9,7 s (p50, −%26).
--
-- NOT: fillfactor yalnızca BUNDAN SONRA doldurulan sayfaları etkiler (ölçüm: ALTER tek başına HOT'u değiştirmedi;
--   yeniden yazım sonrası 4 445 → 5 001 sayfa ve HOT ~%100). `sessions` 30 günlük retention ile kendiliğinden
--   devrediyor → VACUUM FULL gerekmez; `api_tokens` devretmez (iptal edilenler silinmiyor) → kazanım yeni sayfalarda.
-- NOT: reloptions Drizzle şemasında modellenmez (drizzle-kit storage parametrelerini taşımaz) → tek kaynak bu
--   migration; doğrulama packages/db/test/integration/schema-tuning.test.ts (pg_class.reloptions).
-- ALTER TABLE … SET (…) ShareUpdateExclusive alır, tabloyu yeniden yazmaz (milisaniyeler) → tx içinde güvenli.

-- up
-- ShareUpdateExclusive: okuma/yazmayı engellemez ama çalışan VACUUM/ANALYZE/DDL'in arkasında süresiz bekleyebilir
SET LOCAL lock_timeout = '5s';

ALTER TABLE outbox_events SET (
  autovacuum_vacuum_scale_factor  = 0.01,
  autovacuum_vacuum_threshold     = 1000,
  autovacuum_analyze_scale_factor = 0.02,
  autovacuum_vacuum_cost_delay    = 1
);

-- processed_events SALT INSERT'tir (consumer defteri; UPDATE/DELETE yok) → ölü tuple üretmez, vacuum_scale_factor
-- anlamsız. Gereken görünürlük haritası + istatistik tazeliği: PG13+ insert-vacuum kolu (PK'da Index Only Scan).
-- Asıl sorun retention'ın olmaması (sınırsız büyüme) — reloption onu çözmez, ADR-0003 v2 kalemi.
ALTER TABLE processed_events SET (
  autovacuum_vacuum_insert_scale_factor = 0.05,
  autovacuum_vacuum_insert_threshold    = 1000,
  autovacuum_analyze_scale_factor       = 0.02
);

ALTER TABLE sessions SET (
  fillfactor                      = 90,
  autovacuum_vacuum_scale_factor  = 0.02,
  autovacuum_analyze_scale_factor = 0.05
);

ALTER TABLE api_tokens SET (fillfactor = 90);

-- down
SET LOCAL lock_timeout = '5s';

ALTER TABLE outbox_events RESET (
  autovacuum_vacuum_scale_factor,
  autovacuum_vacuum_threshold,
  autovacuum_analyze_scale_factor,
  autovacuum_vacuum_cost_delay
);

ALTER TABLE processed_events RESET (
  autovacuum_vacuum_insert_scale_factor,
  autovacuum_vacuum_insert_threshold,
  autovacuum_analyze_scale_factor
);

ALTER TABLE sessions RESET (
  fillfactor,
  autovacuum_vacuum_scale_factor,
  autovacuum_analyze_scale_factor
);

ALTER TABLE api_tokens RESET (fillfactor);
