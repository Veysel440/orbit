# packages/db — migration ve şema kuralları

Kök CLAUDE.md'ye ek olarak bu klasörde geçerli kurallar.

## Migration

- Dosya: `migrations/NNNN_<snake_case>.sql`; `-- up` ve `-- down` bölümleri ZORUNLU. Down boş bırakılmaz.
- Numara ardışık (son + 1). Uygulanmış migration DÜZENLENMEZ; düzeltme = yeni migration.
- Bir migration tek transaction'da çalışır. `CREATE INDEX CONCURRENTLY` gerekiyorsa dosyanın
  başına `-- transaction: false` yaz ve o dosyada başka DDL bulundurma.
- Yalnızca ileri uyumlu değişiklik (expand → migrate → contract). Sütun silme en az 2 release sonra.
- Veri migration'ı şema migration'ından ayrı dosyada, chunk'lı ve resumable (`data-migrations/`, P0.3+).
- `SECURITY DEFINER` fonksiyon yasak (RLS bypass riski).

## Her yeni tablo

- `id uuid PRIMARY KEY` (uuidv7 uygulamadan gelir, DB default yok), `tenant_id uuid NOT NULL`,
  `created_at timestamptz NOT NULL DEFAULT now()`, gerekiyorsa `updated_at`.
- `ALTER TABLE ... ENABLE ROW LEVEL SECURITY; ALTER TABLE ... FORCE ROW LEVEL SECURITY;` + `tenant_isolation`
  policy (`rls.sql` şablonu, P0.2). Global tablolar (`users`, `tenants`) bunun istisnasıdır ve ADR-0002'de listelenir.
- Her index'in ilk sütunu `tenant_id`. Index'in gerekçesini yorum satırında yaz.
- Zaman sütunları `timestamptz`; `timestamp` (tz'siz) yasak.

## Drizzle şeması

- `src/schema/<tablo>.ts` — migration ile aynı PR'da güncellenir. `pnpm db:generate` çıktısı (`.drizzle/`,
  git dışı) yalnızca taslak/diff amaçlıdır; oradan kopyalanan SQL elle gözden geçirilip migration'a yazılır.
- Şema ↔ DB uyumu: `drizzle-kit generate` boş diff üretmeli (CI kontrolü P0.2+).

## Komutlar

- `pnpm db:migrate` (up) · `pnpm db:migrate down [N]` · `pnpm db:migrate status`
- `pnpm db:reset` yıkıcıdır: `ORBIT_CONFIRM_RESET=yes` ister, prod'da çalışmaz, kullanıcı onayı olmadan çalıştırma.
- Bağlantı: migration için `DATABASE_URL_MIGRATOR` (tablo sahibi), uygulama için `DATABASE_URL` (`orbit_app`, sahibi değil).
