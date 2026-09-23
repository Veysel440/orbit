-- transaction: false
-- 0006 — sessions: iptal dalı için kısmi index (BL-49)
--
-- `sessions.purge` iki dal siler: `expires_at < before` (sessions_by_expiry) ve `revoked_at < before`. İkinci dalın
-- index'i yoktu → tek `OR` sorgusu tenant'ın tüm tablosunu tarıyordu (ölçüm: 200 023 satır / 6 776 silinen →
-- Seq Scan 22 442 buffer / 128 ms; yalnız-revoked dalı 4 671 buffer / 21,1 ms). Bu index ile revoked dalı
-- Index Scan 226 buffer / 0,40 ms (52×); iki ayrı DELETE toplamı 128,6 → 19,0 ms (6,8×).
-- Partial: iptal oranı %1,09 → index 32 kB (tüm index'lerin +%0,1). revoke yolunun WAL maliyeti +%13,7 kayıt.
--
-- CONCURRENTLY: düz CREATE INDEX bu ölçekte 30,7 ms ACCESS EXCLUSIVE tutuyor (kabul edilebilir görünür) ama kilidi
--   ALMAK uzun bir okuyucunun arkasına kuyruklanır ve o sırada TÜM sessions okumaları (= her authenticate) bloke
--   olur; build maliyeti satır sayısıyla büyür (~1,5 s @10M). CIC bedeli 55,4 ms → CIC korunur.
-- `-- transaction: false` zorunlu (CIC tx içinde çalışmaz) → runner ifadeleri implicit tx'e sokmasın diye bu
--   dosyada `up` ve `down` BİRER ifadedir.
-- `IF NOT EXISTS` bilinçli olarak YOK: CIC yarıda kalırsa geride INVALID index bırakır; `IF NOT EXISTS` onu
--   sessizce kalıcılaştırırdı. Kurtarma: `DROP INDEX CONCURRENTLY sessions_by_revoked;` sonra `pnpm db:migrate`.

-- up
CREATE INDEX CONCURRENTLY sessions_by_revoked ON sessions (tenant_id, revoked_at) WHERE revoked_at IS NOT NULL;

-- down
DROP INDEX CONCURRENTLY IF EXISTS sessions_by_revoked;
