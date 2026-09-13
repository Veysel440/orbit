---
name: new-migration
description: Numaralı, geri alınabilir SQL migration dosyası oluşturur
---
Açıklama: $ARGUMENTS

1. packages/db/migrations/ içindeki son numarayı bul, +1 ver.
2. `NNNN_<slug>.sql` oluştur: `-- up` ve `-- down` bölümleri.
3. Her yeni tabloda: id uuid pk (uuidv7), tenant_id uuid not null, created_at/updated_at timestamptz.
4. RLS: `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` + tenant policy ekle (packages/db/rls.sql şablonu).
5. Gerekli index'leri gerekçesiyle yorum satırında yaz.
6. packages/db/src/schema/ altında Drizzle şemasını güncelle.
7. `pnpm db:migrate` çalıştır, hata varsa düzelt.
