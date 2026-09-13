# migrations/

Elle yazılan, numaralı, geri alınabilir SQL migration'lar. `/new-migration <açıklama>` skill'i ile oluştur.

```
0001_outbox.sql
0002_identity.sql
...
```

Dosya biçimi:

```sql
-- transaction: false     -- opsiyonel; yalnızca CREATE INDEX CONCURRENTLY gibi tx dışı komutlar için
-- up
CREATE TABLE ... ;
-- down
DROP TABLE ... ;
```

Kurallar (bkz. ../CLAUDE.md): numaralar 0001'den ardışık; `-- up` ve `-- down` zorunlu; uygulanmış
migration düzenlenmez, yeni migration yazılır; her tablo `tenant_id` + RLS policy taşır.
Bu klasörde `.sql` dışındaki dosyalar (bu README gibi) runner tarafından yok sayılır.
