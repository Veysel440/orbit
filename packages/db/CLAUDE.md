# packages/db — migration, RLS ve bağlantı kuralları

Kök CLAUDE.md'ye ek olarak bu klasörde geçerli kurallar. Karar: docs/adr/0002-multi-tenancy-rls.md

## Bağlantı ve roller (ihlal etme)
- İki rol: **`orbit_app`** (uygulama; RLS'e tabi, tablo sahibi değil) ve **`orbit_migrator`** (tablo sahibi, BYPASSRLS).
- `DATABASE_URL_MIGRATOR` YALNIZCA `src/cli/*` (migrate/seed/reset) ve `test/integration/*` içinde kullanılır.
  `apps/*` env şemasına migrator alanı EKLEME; testler bunu kaynak taramasıyla kırar.
- Uygulama kodu tenant verisine yalnızca `db.tenant(tenantId | ctx, tx => ...)` içinde dokunur.
  `db.db` ile doğrudan sorgu: tenant tablolarında boş küme görür (RLS) — bu bir hata değil, tasarım.
- `db.tenant()` bağlantı rolü superuser/BYPASSRLS ise `RlsBypassRoleError` fırlatır; bunu yakalayıp geçme.
- Domain event: iş yazımıyla AYNI tenant tx'inde `deps.outbox.publish(tx, input)` — port `OutboxPort<TenantTx>` (`@orbit/core`, tek
  tanım), yayıncı `createOutboxPublisher({ clock })` (yalnızca modül `src/index.ts` bağlar; BL-02). `outbox_events`/`processed_events`
  tablolarına doğrudan sorgu YAZMA (yalnızca `src/outbox.ts`). Yeni event tipi → `docs/events.md`.

## Migration
- Dosya: `migrations/NNNN_<snake_case>.sql`; `-- up` ve `-- down` bölümleri ZORUNLU. Down boş bırakılmaz.
- Numara ardışık (son + 1). Commit'lenmiş migration DÜZENLENMEZ; düzeltme = yeni migration. Runner bunu
  `schema_migrations.checksum` ile zorlar (BL-177); tek istisna prosedürü `migrations/README.md`'de. Yeni migration'ın
  sha256'sı `migrations/checksums.json`'a eklenir (kilit testi `test/unit/migration-checksum-lock.test.ts`).
- Bir migration tek transaction'da çalışır. `CREATE INDEX CONCURRENTLY` gerekiyorsa dosyanın başına
  `-- transaction: false` yaz ve o dosyada TEK ifade bulundur (çoklu ifade implicit transaction'a girer).
- Yalnızca ileri uyumlu değişiklik (expand → migrate → contract). Sütun silme en az 2 release sonra.
- Veri migration'ı şema migration'ından ayrı dosyada, chunk'lı ve resumable (`data-migrations/`, P0.3+).
- `SECURITY DEFINER` fonksiyon yasak (RLS bypass riski). `ALTER DEFAULT PRIVILEGES` kullanma (DB bazlı; açık GRANT yaz).

## Her yeni tenant tablosu
- `id uuid PRIMARY KEY` (uuidv7 uygulamadan gelir, DB default yok), `tenant_id uuid NOT NULL`,
  `created_at timestamptz NOT NULL DEFAULT now()`, gerekiyorsa `updated_at`.
- `rls.sql` şablonunu birebir uygula: ENABLE + FORCE RLS, `tenant_isolation` policy, `GRANT ... TO orbit_app`.
  RLS'siz tablo yalnızca gerekçeli istisna: `DEFAULT_RLS_ALLOWLIST`'e (src/rls.ts) tablo→gerekçe ekle ve ADR'de yaz
  (mevcut: `schema_migrations`, `outbox_events`, global `tenants`, `users`, `user_identities`). Gerekçesiz izin yok.
- **Yalnızca-ekleme defteri** (uygulama yalnızca okur + ekler: `processed_events`, M9 `audit_log`): şablondan sonra aynı
  migration'da `REVOKE UPDATE, DELETE ON <tablo> FROM orbit_app` + `APPEND_ONLY_TABLES`'e (src/rls.ts) tablo→gerekçe;
  cascade/set-null FK ve TRIGGER hakkı yok (db:check-rls ihlal sayar). Temizlik orbit_app ile değil (BG-76).
- **Yalnızca-migrator tablosu** (`schema_migrations`): `orbit_app`'e hiçbir GRANT yok (`MIGRATOR_ONLY_TABLES`).
- Her index'in ilk sütunu `tenant_id`. Index'in gerekçesini yorum satırında yaz.
- Zaman sütunları `timestamptz`; `timestamp` (tz'siz) yasak.
- `pnpm db:check-rls` ihlal vermemeli (CI'da çalışır).

## Drizzle şeması
- `src/schema/<tablo>.ts` — migration ile aynı PR'da güncellenir. `pnpm db:generate` çıktısı (`.drizzle/`,
  git dışı) yalnızca taslak/diff amaçlıdır; oradan kopyalanan SQL elle gözden geçirilip migration'a yazılır.
- Şema ↔ DB uyumu: `drizzle-kit generate` boş diff üretmeli (CI kontrolü P0.3+).

## Komutlar
- `pnpm db:migrate` (up) · `pnpm db:migrate down [N]` · `pnpm db:migrate status` · `pnpm db:check-rls`
- `pnpm db:reset` yıkıcıdır: `ORBIT_CONFIRM_RESET=yes` ister, prod'da çalışmaz, kullanıcı onayı olmadan çalıştırma.
- `pnpm --filter @orbit/db test` (unit, DB'siz) · `pnpm --filter @orbit/db test:int` (gerçek Postgres, `.env`, `orbit_test` DB'si drop/create edilir)
