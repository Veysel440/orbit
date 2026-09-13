-- Orbit DB rolleri — docker entrypoint (/docker-entrypoint-initdb.d) tarafından yalnızca BOŞ volume'de,
-- superuser (POSTGRES_USER) olarak, POSTGRES_DB (orbit_dev) içinde çalıştırılır. Idempotent: mevcut
-- volume'e elle uygulanabilir:  docker exec -i orbit-postgres psql -U orbit -d orbit_dev < infra/postgres/init/01-roles.sql
-- Karar: docs/adr/0002-multi-tenancy-rls.md
--
--   orbit_migrator  tablo sahibi; migration/seed/reset/veri migration'ı; BYPASSRLS (çapraz-tenant işler için tek kapı)
--   orbit_app       uygulama (api, worker, db.tenant()); sahip DEĞİL, NOBYPASSRLS → RLS her zaman uygulanır
--
-- Şifreler yalnızca yerel geliştirme içindir (docker-compose varsayılanları); prod'da secret yönetiminden gelir.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orbit_migrator') THEN
    CREATE ROLE orbit_migrator LOGIN PASSWORD 'orbit_migrator'
      NOSUPERUSER NOCREATEROLE NOINHERIT NOREPLICATION
      CREATEDB      -- test veritabanlarını (orbit_test*) oluşturabilsin
      BYPASSRLS;    -- veri migration'ı / seed / tenant silme: DB tarafından denetlenen tek RLS kaçışı
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'orbit_app') THEN
    CREATE ROLE orbit_app LOGIN PASSWORD 'orbit_app'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION
      NOBYPASSRLS;  -- açıkça: RLS'e tabi
  END IF;
END
$$;

-- Veritabanının sahibi migrator: PG15+ `public` şeması `pg_database_owner`a aittir → CREATE hakkı sahibe gelir.
-- Uygulama rolü şemada CREATE yapamaz; tablo hakları migration'larda açıkça GRANT edilir (packages/db/rls.sql).
ALTER DATABASE orbit_dev OWNER TO orbit_migrator;

-- Migrator kendi oluşturmadığı bu DB'de public şemasına yazabilsin (sahiplik devri bunu zaten sağlar; açık olsun)
GRANT ALL ON SCHEMA public TO orbit_migrator;
GRANT USAGE ON SCHEMA public TO orbit_app;
