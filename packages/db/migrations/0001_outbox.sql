-- 0001 — Transactional outbox + idempotent consumer defteri (ADR-0003, docs/plans/P0.3-outbox-events.plan.md)
--
-- outbox_events: RLS YOK — bilinçli ve belgelenmiş istisna (ADR-0002/0003). Relay (apps/worker, orbit_app rolü,
-- BYPASSRLS yok) tüm tenant'ların yayınlanmamış satırlarını TEK sorguda okumak zorundadır. Telafi kontrolleri:
--   1) tenant_id DEFAULT'u app.tenant_id GUC'undan gelir; tenant bağlamı yoksa NOT NULL hatası
--   2) outbox_events_tenant_guard trigger'ı: INSERT'te tenant_id = app.tenant_id şart (başka tenant adına yazma yok),
--      UPDATE'te iş sütunları değişmez (yalnızca published_at) — tablo sahibi için bile
--   3) orbit_app hakları: SELECT, INSERT, UPDATE (yalnızca published_at sütunu); DELETE yok
--   4) packages/db/src/rls.ts DEFAULT_RLS_ALLOWLIST'te gerekçesiyle listelenir; db:check-rls "izinli" olarak raporlar
-- processed_events: standart tenant RLS (consumer daima db.tenant(event.tenantId) içinde çalışır).

-- up
CREATE TABLE outbox_events (
  id              uuid PRIMARY KEY,                                                   -- event_id (uuidv7, zaman sıralı)
  tenant_id       uuid NOT NULL DEFAULT NULLIF(current_setting('app.tenant_id', true), '')::uuid,
  aggregate_type  text NOT NULL,
  aggregate_id    uuid NOT NULL,
  event_type      text NOT NULL,                                                      -- 'issue.updated'
  schema_version  integer NOT NULL DEFAULT 1,
  payload         jsonb NOT NULL,
  actor_id        uuid,
  request_id      text,
  occurred_at     timestamptz NOT NULL DEFAULT now(),
  published_at    timestamptz                                                         -- NULL = relay henüz yayınlamadı
);
COMMENT ON TABLE outbox_events IS 'Transactional outbox (ADR-0003). RLS yok: relay tüm tenantları okur; tenant_id GUC default + trigger + sütun bazlı GRANT ile korunur.';

-- Relay claim taraması: yalnızca yayınlanmamış satırlar, (occurred_at, id) sırasıyla → partial index sıralamayı da karşılar
CREATE INDEX outbox_events_unpublished ON outbox_events (occurred_at, id) WHERE published_at IS NULL;
-- Gözlem / retention (tenant başına yaş)
CREATE INDEX outbox_events_tenant_occurred ON outbox_events (tenant_id, occurred_at);

CREATE FUNCTION outbox_events_tenant_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  current_tenant uuid := NULLIF(current_setting('app.tenant_id', true), '')::uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_tenant IS NULL THEN
      -- tenant_id verilmemişse NOT NULL kısıtı (23502) konuşsun; açıkça verilmişse bağlamsız yazmayı reddet
      IF NEW.tenant_id IS NULL THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'outbox_events: app.tenant_id is not set; inserting with an explicit tenant_id is not allowed'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.tenant_id IS DISTINCT FROM current_tenant THEN
      RAISE EXCEPTION 'outbox_events: tenant_id % does not match app.tenant_id %', NEW.tenant_id, current_tenant
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF NEW.published_at IS NOT NULL THEN
      RAISE EXCEPTION 'outbox_events: published_at must be NULL on insert'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: yalnızca published_at değişebilir (relay); iş sütunları herkes için değişmez
  IF NEW.id             IS DISTINCT FROM OLD.id
  OR NEW.tenant_id      IS DISTINCT FROM OLD.tenant_id
  OR NEW.aggregate_type IS DISTINCT FROM OLD.aggregate_type
  OR NEW.aggregate_id   IS DISTINCT FROM OLD.aggregate_id
  OR NEW.event_type     IS DISTINCT FROM OLD.event_type
  OR NEW.schema_version IS DISTINCT FROM OLD.schema_version
  OR NEW.payload        IS DISTINCT FROM OLD.payload
  OR NEW.actor_id       IS DISTINCT FROM OLD.actor_id
  OR NEW.request_id     IS DISTINCT FROM OLD.request_id
  OR NEW.occurred_at    IS DISTINCT FROM OLD.occurred_at THEN
    RAISE EXCEPTION 'outbox_events: rows are immutable except published_at'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER outbox_events_tenant_guard
  BEFORE INSERT OR UPDATE ON outbox_events
  FOR EACH ROW EXECUTE FUNCTION outbox_events_tenant_guard();

GRANT SELECT, INSERT ON outbox_events TO orbit_app;
GRANT UPDATE (published_at) ON outbox_events TO orbit_app;   -- relay'in tek meşru yazımı; diğer sütunlar/DELETE yok

CREATE TABLE processed_events (
  tenant_id    uuid NOT NULL,
  consumer     text NOT NULL,                       -- ConsumerDefinition.name (= Redis consumer group)
  event_id     uuid NOT NULL,                       -- outbox_events.id
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, consumer, event_id)       -- idempotency: aynı consumer aynı event'i bir kez işler
);
COMMENT ON TABLE processed_events IS 'Idempotent consumer defteri (ADR-0003): handler ile aynı tenant transactionında yazılır.';

ALTER TABLE processed_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE processed_events FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON processed_events
  USING      (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON processed_events TO orbit_app;

-- down
DROP TABLE processed_events;
DROP TABLE outbox_events;
DROP FUNCTION outbox_events_tenant_guard();
