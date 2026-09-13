-- Standart tenant RLS şablonu — her tenant tablosuna migration içinde birebir uygulanır.
-- `<table>` yerine tablo adını koy (/new-migration skill'i ve renderRlsTemplate() bunu yapar).
-- Karar ve gerekçe: docs/adr/0002-multi-tenancy-rls.md
--
--  * ENABLE + FORCE: tablo sahibi (orbit_migrator) dahil herkese uygulanır; yalnızca BYPASSRLS/superuser atlar.
--  * current_setting('app.tenant_id', true): ayar yoksa NULL → hiçbir satır geçmez ("tenant set edilmemişse boş küme").
--  * NULLIF(..., ''): boş string ''::uuid cast hatasına dönüşmesin; yine boş küme.
--  * WITH CHECK: INSERT/UPDATE ile başka tenant'a satır yazılamaz.
--  * GRANT: uygulama rolü sahip olmadığı için hakları açıkça verilir (ALTER DEFAULT PRIVILEGES DB-bazlı; kullanılmaz).

ALTER TABLE <table> ENABLE ROW LEVEL SECURITY;
ALTER TABLE <table> FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON <table>
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON <table> TO orbit_app;
