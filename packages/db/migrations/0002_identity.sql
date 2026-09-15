-- 0002 — identity: tenants, users, user_identities (GLOBAL), tenant_members, groups, group_members, sessions, api_tokens
-- Plan: docs/modules/M7-identity.plan.md §5 · Kararlar: ADR-0002 (global tablolar), ADR-0005 (kimlik doğrulama)
--
-- Global tablolar (RLS YOK, DEFAULT_RLS_ALLOWLIST'te gerekçeli): tenants, users, user_identities.
--   * tenant_id'leri yoktur: bir kullanıcı birden çok tenant'ta üye olabilir; (issuer, subject) → kullanıcı
--     bağlantısı yalnızca global tabloda tekil tutulabilir; slug ve OIDC bağlantısı login ÖNCESİ (tenant bağlamı
--     yokken) okunur. Telafi: orbit_app'e DELETE hakkı yok; yalnızca @orbit/identity infrastructure'ı dokunur
--     (kaynak taraması testi packages/db/test/unit/identity-table-ownership + security-reviewer). Silme akışları (tenant soft→hard) v2, migrator ile.
-- Tenant tabloları: standart rls.sql şablonu. sessions/api_tokens RLS'lidir: oturum çerezi ve API token tenant id
--   taşır → doğrulama db.tenant(tenantId) içinde yapılır (ADR-0005 karar 2/5).
-- Bileşik FK'lar (tenant_id, x_id): FK/RI kontrolleri RLS'i ATLAR (referans edilen tablonun sahibi olarak çalışır);
--   bileşik anahtar başka tenant'ın satırına referansı DB seviyesinde imkânsız kılar (ADR-0004 gerekçesi).
-- id uuid PRIMARY KEY tek sütunlu (packages/db/CLAUDE.md); UNIQUE (tenant_id, id) bileşik FK hedefi olarak eklenir.
-- updated_at sütunları uygulama tarafından yazılır (trigger yok).

-- up

-- ---------- GLOBAL ----------

CREATE TABLE tenants (
  id          uuid PRIMARY KEY,
  slug        text NOT NULL CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$'),   -- 3..40, küçük harf; reserved liste uygulamada
  name        text NOT NULL,
  plan        text NOT NULL DEFAULT 'free',
  settings    jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz                                                              -- soft delete (akış v2)
);
COMMENT ON TABLE tenants IS 'Kiracı kaydı (GLOBAL, RLS yok — ADR-0002 §1). Yalnızca @orbit/identity dokunur.';
-- login: slug → tenant (global tablo; tenant_id kuralı uygulanmaz)
CREATE UNIQUE INDEX tenants_slug ON tenants (slug);

CREATE TABLE users (
  id          uuid PRIMARY KEY,
  kind        text NOT NULL DEFAULT 'user' CHECK (kind IN ('user', 'service')),
  email       text,                                                                     -- uygulama: ASCII-only + toLowerCase(); servis hesabında NULL
  name        text NOT NULL,
  avatar_url  text,
  locale      text,
  timezone    text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'user') = (email IS NOT NULL))
);
COMMENT ON TABLE users IS 'Global kullanıcı (RLS yok — ADR-0002 §1): tenant verisine erişim tenant_members üzerinden.';
-- davet/login e-posta araması; citext yerine lower() normalizasyonu (JS/PG locale farkı için CHECK yok)
CREATE UNIQUE INDEX users_email ON users (lower(email)) WHERE email IS NOT NULL;

CREATE TABLE user_identities (
  id            uuid PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  issuer        text NOT NULL,
  subject       text NOT NULL,
  email         text,                                                                   -- IdP'nin son bildirdiği e-posta (tanılama)
  last_login_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issuer, subject)                                                              -- OIDC callback: tek arama
);
COMMENT ON TABLE user_identities IS 'OIDC bağlantısı (issuer, subject) → user (GLOBAL, RLS yok). Login öncesi okunur.';
-- kullanıcının bağlantıları / cascade
CREATE INDEX user_identities_by_user ON user_identities (user_id);

GRANT SELECT, INSERT, UPDATE ON tenants, users, user_identities TO orbit_app;   -- DELETE yok (silme akışları v2, migrator)

-- ---------- TENANT (RLS) ----------

CREATE TABLE tenant_members (
  tenant_id        uuid NOT NULL REFERENCES tenants (id),
  user_id          uuid NOT NULL REFERENCES users (id),
  status           text NOT NULL CHECK (status IN ('invited', 'active', 'suspended')),
  is_tenant_admin  boolean NOT NULL DEFAULT false,
  invited_by       uuid,
  invited_at       timestamptz,
  joined_at        timestamptz,
  suspended_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);
COMMENT ON TABLE tenant_members IS 'Tenant üyeliği: invited → active ↔ suspended; son aktif admin korunur (uygulama + advisory lock).';
-- üye listesi (status süzgeci), listActiveMemberIds (authz), davetliler
CREATE INDEX tenant_members_by_status ON tenant_members (tenant_id, status, user_id);
-- son-admin sayımı (index-only count); servis hesapları uygulamada admin olamaz
CREATE INDEX tenant_members_active_admins ON tenant_members (tenant_id) WHERE is_tenant_admin AND status = 'active';

CREATE TABLE groups (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenants (id),
  name         text NOT NULL,
  description  text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)                                                                -- bileşik FK hedefi
);
-- ad tenant içinde büyük/küçük harf duyarsız tekil
CREATE UNIQUE INDEX groups_name ON groups (tenant_id, lower(name));

CREATE TABLE group_members (
  tenant_id   uuid NOT NULL,
  group_id    uuid NOT NULL,
  user_id     uuid NOT NULL,
  added_by    uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, group_id, user_id),
  FOREIGN KEY (tenant_id, group_id) REFERENCES groups (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id)  REFERENCES tenant_members (tenant_id, user_id) ON DELETE CASCADE   -- üye çıkarılınca grup üyeliği düşer
);
-- getGroupIdsOf (authz sıcak yolu), index-only scan
CREATE INDEX group_members_by_user ON group_members (tenant_id, user_id, group_id);

CREATE TABLE sessions (
  id             uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL,
  user_id        uuid NOT NULL,
  secret_hash    text NOT NULL,                                                         -- sha256(secret) hex; düz sır yalnızca çerezde
  method         text NOT NULL CHECK (method IN ('oidc', 'dev')),
  ip             inet,
  user_agent     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,                                                  -- absolute TTL
  revoked_at     timestamptz,
  revoke_reason  text,                                                                  -- logout | admin | max_sessions | rotated
  FOREIGN KEY (tenant_id, user_id) REFERENCES tenant_members (tenant_id, user_id) ON DELETE CASCADE
);
COMMENT ON TABLE sessions IS 'Tenant-scoped opak oturumlar (ADR-0005). Çerez: orbit_sid=<tenantId>.<secret>; arama tenant tx içinde.';
-- authenticate: tek satır arama
CREATE UNIQUE INDEX sessions_secret ON sessions (tenant_id, secret_hash);
-- "oturumlarım", toplu iptal, ≤ N canlı oturum kuralı (expires_at ile canlılık süzülür)
CREATE INDEX sessions_by_user ON sessions (tenant_id, user_id, expires_at) WHERE revoked_at IS NULL;
-- purge job
CREATE INDEX sessions_by_expiry ON sessions (tenant_id, expires_at);

CREATE TABLE api_tokens (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL,
  user_id       uuid NOT NULL,
  name          text NOT NULL,
  secret_hash   text NOT NULL,
  token_prefix  text NOT NULL,                                                          -- tam token'ın ilk 12 karakteri (listeleme)
  scopes        text[] NOT NULL CHECK (cardinality(scopes) >= 1 AND scopes <@ ARRAY['read', 'write', 'admin']::text[]),
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  expires_at    timestamptz,
  revoked_at    timestamptz,
  FOREIGN KEY (tenant_id, user_id) REFERENCES tenant_members (tenant_id, user_id) ON DELETE CASCADE
);
COMMENT ON TABLE api_tokens IS 'API token: orbt_<tenantId>_<secret>; DB''de yalnızca sha256 hash; scopes read|write|admin.';
-- Bearer arama
CREATE UNIQUE INDEX api_tokens_secret ON api_tokens (tenant_id, secret_hash);
-- listeleme, ≤ N aktif token kuralı
CREATE INDEX api_tokens_by_user ON api_tokens (tenant_id, user_id) WHERE revoked_at IS NULL;

-- rls.sql şablonu (packages/db/rls.sql) — 5 tenant tablosu
ALTER TABLE tenant_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_members FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_members
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_members TO orbit_app;

ALTER TABLE groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE groups FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON groups
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON groups TO orbit_app;

ALTER TABLE group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE group_members FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON group_members
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON group_members TO orbit_app;

ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sessions
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions TO orbit_app;

ALTER TABLE api_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_tokens FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON api_tokens
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON api_tokens TO orbit_app;

-- down
DROP TABLE api_tokens;
DROP TABLE sessions;
DROP TABLE group_members;
DROP TABLE groups;
DROP TABLE tenant_members;
DROP TABLE user_identities;
DROP TABLE users;
DROP TABLE tenants;
