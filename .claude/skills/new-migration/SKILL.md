---
name: new-migration
description: Numaralı, geri alınabilir SQL migration dosyası oluşturur; RLS allowlist, sahiplik testi ve db-specialist incelemesi akışa bağlıdır
---
Açıklama: $ARGUMENTS

1. packages/db/migrations/ içindeki son numarayı bul, +1 ver.
2. `NNNN_<slug>.sql` oluştur: `-- up` ve `-- down` bölümleri. Tx dışı ifade gerekiyorsa (`CREATE INDEX CONCURRENTLY`)
   dosya başına `-- transaction: false` (bkz. packages/db/migrations/README.md); böyle bir dosya tek ifade içerir.
3. Her yeni tabloda: id uuid pk (uuidv7), tenant_id uuid not null, created_at/updated_at timestamptz;
   tenant tablosuna FK bileşik: `FOREIGN KEY (tenant_id, x_id) REFERENCES x(tenant_id, id)`.
4. RLS: `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` + tenant policy (şablon: packages/db/rls.sql) ve
   `packages/db/src/rls.ts` allowlist'ine tabloyu gerekçesiyle ekle. `pnpm db:check-rls` yeşil olmalı.
5. Gerekli index'leri gerekçesiyle yorum satırında yaz (`tenant_id` ilk sütun; keyset için `…, id DESC`).
6. packages/db/src/schema/ altında Drizzle şemasını güncelle; tablo yalnızca sahibi modülün `infrastructure/`
   dosyalarından kullanılır — `pnpm --filter @orbit/db test` (module-table-ownership + rls testleri) yeşil olmalı.
7. `pnpm db:migrate` çalıştır, hata varsa düzelt; `down` gerçekten çalışıyor mu (up→down→up round-trip) doğrula.
8. `db-specialist` alt-ajanına migration'ı incelet: index/partial index, `lock_timeout`, büyük tabloda
   `-- transaction: false` gereksinimi, `ON DELETE` kararı, `down`'ın veri kaybı uyarısı. `KAPI: DURDU` ise düzelt.

Mevcut (commit'lenmiş) migration DÜZENLENMEZ; düzeltme yeni bir migration'dır.
