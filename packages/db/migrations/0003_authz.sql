-- 0003 — authz: project_roles, project_role_actors, permission_schemes, permission_grants, project_permission_schemes
-- Plan: docs/modules/M7-authz.plan.md §5 · Karar: ADR-0004 (permission scheme + project role + koşul; kendi motorumuz)
--
-- Beş tablo da tenant-scoped: standart rls.sql şablonu (ENABLE + FORCE + tenant_isolation + GRANT). Allowlist değişmez.
-- Bileşik FK'lar (tenant_id, x_id): Postgres'te FK/RI kontrolleri ve CASCADE eylemleri RLS'i ATLAR (referans edilen
--   tablonun sahibi olarak çalışır). Tek sütunlu REFERENCES permission_schemes (id) başka tenant'ın scheme id'sine
--   referansı kabul ederdi (varlık sızdırma + çöp satır); bileşik anahtar bunu DB seviyesinde imkânsız kılar.
--   id uuid PRIMARY KEY tek sütunlu kalır (packages/db/CLAUDE.md); UNIQUE (tenant_id, id) bileşik FK hedefi olarak eklenir.
-- project_id ve actor_id/grantee_id için FK YOK: projeler M1'de (çapraz modül), user/group identity'de (polimorfik).
--   Tutarlılık `authz.referential-cleanup` consumer'ı ile (group.deleted / tenant_member.removed / project.deleted).
-- Varsayılan veri (3 yerleşik rol + Default scheme + grant seti) migration DEĞİL: provisionTenantDefaults() (idempotent).
-- updated_at sütunları uygulama tarafından yazılır (trigger yok). Yalnızca @orbit/authz infrastructure'ı bu tablolara dokunur
--   (kaynak taraması testi packages/db/test/unit/module-table-ownership.test.ts).

-- up

CREATE TABLE project_roles (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  name         text NOT NULL,                                                          -- 'Administrators' | 'Developers' | 'Viewers' | özel
  description  text,
  builtin_key  text CHECK (builtin_key IN ('admin', 'developer', 'viewer')),           -- NULL = özel rol; yerleşikler silinemez / adı değişmez
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)                                                                -- bileşik FK hedefi (çapraz tenant referansı DB'de imkânsız)
);
COMMENT ON TABLE project_roles IS 'Proje rolleri (ADR-0004): yerleşik admin/developer/viewer + tenant''ın özel rolleri. Yalnızca @orbit/authz dokunur.';
-- ad tenant içinde büyük/küçük harf duyarsız tekil
CREATE UNIQUE INDEX project_roles_name ON project_roles (tenant_id, lower(name));
-- tenant başına en fazla 1 admin/developer/viewer; provisionTenantDefaults ON CONFLICT hedefi
CREATE UNIQUE INDEX project_roles_builtin ON project_roles (tenant_id, builtin_key) WHERE builtin_key IS NOT NULL;

CREATE TABLE project_role_actors (
  tenant_id   uuid NOT NULL,
  project_id  uuid NOT NULL,                                                           -- FK yok: projects M1'de; proje silinince cleanup consumer'ı temizler
  role_id     uuid NOT NULL,
  actor_type  text NOT NULL CHECK (actor_type IN ('user', 'group')),
  actor_id    uuid NOT NULL,                                                           -- users.id / groups.id (identity; FK yok, cleanup consumer'ı)
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid,
  PRIMARY KEY (tenant_id, project_id, role_id, actor_type, actor_id),
  FOREIGN KEY (tenant_id, role_id) REFERENCES project_roles (tenant_id, id) ON DELETE CASCADE   -- rol silinince aktörleri düşer
);
COMMENT ON TABLE project_role_actors IS 'Proje × rol × aktör (user|group). Etkin izin ve browsable hesabının girdisi.';
-- "bu kullanıcı/grup hangi projelerde hangi rolde?" (etkin izin, browsable, cleanup) — role_id dahil: index-only scan
CREATE INDEX project_role_actors_by_actor ON project_role_actors (tenant_id, actor_type, actor_id, project_id, role_id);
-- rol silme (cascade) ve "rolün aktörleri" listesi
CREATE INDEX project_role_actors_by_role ON project_role_actors (tenant_id, role_id);

CREATE TABLE permission_schemes (
  id          uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenants (id),
  name        text NOT NULL,
  description text,
  is_default  boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)                                                                -- bileşik FK hedefi
);
COMMENT ON TABLE permission_schemes IS 'Permission scheme (Jira modeli): grant kümesi; tenant başına TAM bir varsayılan (uygulama + partial unique).';
-- ad tenant içinde büyük/küçük harf duyarsız tekil
CREATE UNIQUE INDEX permission_schemes_name ON permission_schemes (tenant_id, lower(name));
-- partial unique "en fazla 1 varsayılan" verir; "tam 1"i uygulama sağlar: varsayılan silinemez (409), is_default doğrudan
-- false yapılamaz, setDefault = mevcut varsayılanı FOR UPDATE kilitle → önce eskiyi false, sonra yeniyi true (tek tx);
-- yarışta 23505 → ConflictError. provisionTenantDefaults ON CONFLICT hedefi.
CREATE UNIQUE INDEX permission_schemes_default ON permission_schemes (tenant_id) WHERE is_default;

CREATE TABLE permission_grants (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL,
  scheme_id     uuid NOT NULL,
  permission    text NOT NULL,                                                         -- katalog (@orbit/contracts PERMISSIONS); DB CHECK yok (katalog genişleyebilir), uygulama zod ile doğrular
  grantee_type  text NOT NULL CHECK (grantee_type IN ('anyone_logged_in', 'user', 'group', 'project_role', 'project_lead', 'assignee', 'reporter')),
  grantee_id    uuid,                                                                  -- user/group → identity id; project_role → project_roles.id (uygulama doğrular; polimorfik → FK yok; rol silinince grant'ler aynı tx'te silinir)
  condition     jsonb NOT NULL DEFAULT '[]',                                           -- [{"field":"priority","in":["low","medium"]}] (VE); [] = koşulsuz; domain NORMALİZE eder (field'a göre sıralı, in sıralı+tekil)
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  CHECK (jsonb_typeof(condition) = 'array'),
  CONSTRAINT permission_grants_grantee_id_check CHECK ((grantee_type IN ('user', 'group', 'project_role')) = (grantee_id IS NOT NULL)),   -- adlı: iki sütunlu CHECK'e PG '<tablo>_check' adı verirdi; Drizzle şemasıyla aynı ad
  FOREIGN KEY (tenant_id, scheme_id) REFERENCES permission_schemes (tenant_id, id) ON DELETE CASCADE,
  -- aynı scheme'de aynı (permission, grantee, koşul) iki kez olamaz. NULLS NOT DISTINCT (PG15+): grantee_id NULL olan
  -- anyone/lead/assignee/reporter grant'leri de tekil. jsonb eşitliği dizi sırasına duyarlı → normalizasyon şart (yukarıda).
  -- Adlı kısıt: idempotent ekleme için ON CONFLICT ON CONSTRAINT; drizzle-kit ile round-trip eder.
  CONSTRAINT permission_grants_unique UNIQUE NULLS NOT DISTINCT (tenant_id, scheme_id, permission, grantee_type, grantee_id, condition)
);
COMMENT ON TABLE permission_grants IS 'Grant = (permission, grantee tipi[, grantee id][, koşul]) — scheme''in kural satırları.';
-- etkin izin sorgusu "scheme'in grant'leri": unique kısıtın ön eki (tenant_id, scheme_id) yeterli; ayrı index yok
-- "bu grup/kullanıcı/rol hangi grant'lerde?" (cleanup, rol silme)
CREATE INDEX permission_grants_by_grantee ON permission_grants (tenant_id, grantee_type, grantee_id) WHERE grantee_id IS NOT NULL;
-- browsable: "hangi scheme'lerde X izni şu grantee'ye verilmiş?" (staticSchemeIds / leadSchemeIds / roleProjectIds);
-- scheme_id son anahtar → index-only. Olmadan: tenant'ın TÜM grant'leri taranıyordu (perf review #3: 27.8 → 2.7 ms, seq scan → 0.08 ms)
CREATE INDEX permission_grants_by_permission ON permission_grants (tenant_id, permission, grantee_type, grantee_id, scheme_id);

CREATE TABLE project_permission_schemes (
  tenant_id    uuid NOT NULL,
  project_id   uuid NOT NULL,                                                          -- FK yok (M1); satır yoksa tenant varsayılanı (güvenlik ağı, warn log)
  scheme_id    uuid NOT NULL,
  assigned_at  timestamptz NOT NULL DEFAULT now(),
  assigned_by  uuid,
  PRIMARY KEY (tenant_id, project_id),
  FOREIGN KEY (tenant_id, scheme_id) REFERENCES permission_schemes (tenant_id, id) ON DELETE RESTRICT   -- kullanılan scheme silinemez → uygulama 409
);
COMMENT ON TABLE project_permission_schemes IS 'Proje → scheme ataması (ADR-0004 K1: authz sahipli; projects tablosuna sütun yok). initProject açıkça atar.';
-- RESTRICT kontrolü + "scheme kaç projede?" + browsable (scheme → projeler)
CREATE INDEX project_permission_schemes_by_scheme ON project_permission_schemes (tenant_id, scheme_id);

-- rls.sql şablonu (packages/db/rls.sql) — 5 tablo
ALTER TABLE project_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_roles FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_roles
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_roles TO orbit_app;

ALTER TABLE project_role_actors ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_role_actors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_role_actors
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_role_actors TO orbit_app;

ALTER TABLE permission_schemes ENABLE ROW LEVEL SECURITY;
ALTER TABLE permission_schemes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON permission_schemes
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON permission_schemes TO orbit_app;

ALTER TABLE permission_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE permission_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON permission_grants
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON permission_grants TO orbit_app;

ALTER TABLE project_permission_schemes ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_permission_schemes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON project_permission_schemes
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON project_permission_schemes TO orbit_app;

-- down
DROP TABLE project_permission_schemes;
DROP TABLE permission_grants;
DROP TABLE project_role_actors;
DROP TABLE permission_schemes;
DROP TABLE project_roles;
