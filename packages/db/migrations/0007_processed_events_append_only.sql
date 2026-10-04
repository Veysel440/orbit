-- 0007_processed_events_append_only: orbit_app'ten processed_events UPDATE/DELETE hakkını geri al (BL-18)
-- kilit: tablo kilidi yok (yalnızca katalogda AccessShare) · tarama: yok · rewrite: yok · hedef tablo boyutu: dev 18 satır
--   (yüksek churn adayı: event × consumer başına bir satır, retention yok — BG-76)
-- down: geri alınabilir (0001'deki hakları birebir geri verir: orbit_app=arwd)
--
-- Neden: idempotent consumer defterinin (ADR-0003) tek yazıcısı markProcessed'tir (packages/db/src/outbox.ts,
--   INSERT … ON CONFLICT DO NOTHING RETURNING → INSERT + SELECT yeter). Uygulama hatasıyla silinen ya da değişen satır
--   en-az-bir-kez teslimatta yan etkiyi yineler; rol bunu yapamamalı. db:check-rls APPEND_ONLY_TABLES kuralı
--   (packages/db/src/rls.ts) hakkın geri gelmesini ihlal sayar.
-- Yan etki: satır kilidi (FOR KEY SHARE / FOR UPDATE) de UPDATE hakkı ister → processed_events uygulamadan kilitlenmez
--   (bugün kilitleyen yol yok). A7b'nin kilitleyeceği tablolar (project_roles, permission_schemes, tenant_members,
--   groups, group_members) etkilenmez; roles-and-rls.test.ts bunu pinler.
-- Temizlik (retention, ADR-0003 v2) orbit_app ile değil: ayrı bir rol ya da sahibin (migrator) yaptığı bir iş;
--   SECURITY DEFINER fonksiyonu yasak (packages/db/CLAUDE.md, db:check-rls).
-- Ölçüm (PG 16.15, geri alınan tx, pg_locks): REVOKE 0,31 ms; açık consumer INSERT tx'i REVOKE'u, açık REVOKE tx'i
--   consumer INSERT'ini beklemedi. lock_timeout yalnızca sigorta.

-- up
SET LOCAL lock_timeout = '5s';

REVOKE UPDATE, DELETE ON processed_events FROM orbit_app;

-- down
SET LOCAL lock_timeout = '5s';

GRANT UPDATE, DELETE ON processed_events TO orbit_app;
