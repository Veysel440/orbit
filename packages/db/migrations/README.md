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
Bu klasörde `.sql` dışındaki dosyalar (bu README, `checksums.json`) runner tarafından yok sayılır.

## Checksum (BL-177)

Runner uygulanan her dosyanın sha256'sını `schema_migrations.checksum`'a yazar (tüm dosya; yalnızca baştaki BOM atılır
ve CRLF → LF — yorum ve boşluk değişikliği de farktır). `pnpm db:migrate` / `down` önce okur, doğrular ve planlar; uygulanmış
bir dosyanın checksum'ı tutmuyorsa ya da plan hatalıysa **DB'ye hiçbir şey yazmadan** (`MigrationChecksumError` /
`MigrationPlanError`) durur. `pnpm db:migrate status` salt okunurdur (boş DB'de defter tablosunu bile yaratmaz); değişmiş
satırı `DEĞİŞTİ` olarak iki hash'le basar ve 1 ile çıkar.

- **`checksums.json`** her dosyanın sha256'sını sabitler; `packages/db/test/unit/migration-checksum-lock.test.ts` dosyalarla
  birebir karşılaştırır. Taze DB'ler (CI, `createTestDatabase`, yeni ortam) düzenlenmiş dosyayı sessizce uygulardı → düzenleme
  PR'da yakalanır. **Yeni migration eklerken** satırını ekle (değer: kilit testinin kırmızı çıktısındaki dosya tarafı);
  uygulanmış satırı değiştirmek yalnızca aşağıdaki istisna prosedürüyle.
- Checksum'ı olmayan satırlar (BL-177 öncesi uygulanmış) ilk `up`/`down`'da o anki dosyayla doldurulur ve
  `checksum recorded: <dosya>` satırı basılır — **ilk görüşte güven**: bu kayıttan önceki bir düzenleme yakalanamaz
  (G2-a'daki 0004 düzenlemesi böyle; dev DB o turda `down 3 → up` ile eşitlenmişti). Eşzamanlı başka bir runner aynı satırı
  farklı checksum'la kaydetmişse doldurma reddedilir.
- Sütun eski DB'ye runner tarafından eklenir: önce katalog (`pg_attribute`) bakılır, yalnızca sütun yoksa advisory
  kilidin altında `lock_timeout 5s` ile `ALTER TABLE … ADD COLUMN` (sütun varken ALTER koşmaz — koşulsuz ALTER her
  koşuda ACCESS EXCLUSIVE alırdı). `schema_migrations`'ta `orbit_app`'in hiçbir hakkı olamaz (`db:check-rls`
  `MIGRATOR_ONLY_TABLES`).
- **Eşzamanlı iki `db:migrate` desteklenmez** (önceden de böyleydi): okuma ve plan advisory kilit dışında; boş DB'de
  kaybeden `23505` (`pg_type_typname_nsp_index`) ya da `42P07` ile **hiçbir şey yazmadan** düşer → yeniden koş (BG-79).
- Uyuşmazlığın normal çözümü: dosyayı uygulandığı hâline geri al (`git log -p -- <dosya>`), istenen değişikliği **yeni
  migration** olarak yaz.

## Uygulanmış migration'ın zorunlu düzeltilmesi (istisna prosedürü)

Yalnızca yeni migration'ın işe yaramadığı durumlar için. CLI komutu yoktur; adımlar elle ve kayıtlı yapılır.

**Ne zaman:**

1. Dosya push'lanmamış, yalnızca kendi yerel/test DB'nde uygulanmış → prosedür gerekmez: `pnpm db:migrate down` →
   düzenle → `checksums.json`'daki satırını güncelle → `pnpm db:migrate` (runner checksum'ı yeniden yazar; push'lanmamış
   satırın güncellenmesi istisna sayılmaz).
2. Dosya push'lanmış ve **(a)** boş bir DB'de artık uygulanamıyor (sözdizimi, PG sürümü) ya da **(b)** içinden
   kaldırılması gereken bir sır/kişisel veri var, **ve** düzeltilmiş dosyanın uygulanmış DB'lerde sonucu değiştirmediği
   kanıtlanıyor: düzeltilmiş dosyayla boş DB'de kurulan şema, mevcut DB'nin şemasıyla aynı
   (`pg_dump --schema-only` farkı boş; haklar dahil). Sonucu değiştiren her düzeltme yeni migration'dır.

**Kim:** DB'nin sahibi rol `orbit_migrator` ile, değişikliği yazan dışında ikinci bir kişinin onayıyla (PR review;
prod'da operasyon sorumlusu). `orbit_app`'in `schema_migrations`'ta hakkı yoktur.

**Adımlar:**

0. Koşul **2b** ise ÖNCE sır döndürülür/iptal edilir: push'lanmış değer git geçmişinde ve her klonda kalır, ele geçmiş
   sayılır — dosya düzenlemesi yalnızca hijyendir.
1. PR: dosya değişikliği + `checksums.json`'daki satırın yeni değeri + gerekçe (koşul 2a/2b) + eşdeğerlik kanıtı.
2. Etkilenen her DB'de `pnpm db:migrate status` → `DEĞİŞTİ` satırındaki `kayıtlı` ve `dosya` sha256'larını not et.
3. Onaylı SQL — karşılaştır-ve-değiştir; çıktı tam `UPDATE 1` değilse `ROLLBACK`:

   ```sql
   BEGIN;
   SELECT pg_advisory_xact_lock(7265100001);  -- runner'ın kilidi (MIGRATION_LOCK_KEY): eşzamanlı migrate yok
   UPDATE schema_migrations
      SET checksum = '<dosya sha256>'
    WHERE version = <N> AND checksum = '<kayıtlı sha256>';
   COMMIT;
   ```

4. `pnpm db:migrate status` → satır artık `DEĞİŞTİ` değil, çıkış 0; `pnpm db:check-rls` temiz.
5. Kayıt: o anki tur kaydına (ör. `docs/audits/2026-09/a7.md`; tur yoksa PR açıklamasına) tarih, DB, versiyon, eski →
   yeni sha256, gerekçe ve onaylayan. **2b'de eski sha256 yazılmaz** ("kayıtlı hash sır içeren sürüme ait — kaydedilmedi").
   Asıl koruma adım 0'daki rotasyondur: eski hash `checksums.json`'ın geçmişinde, PR diff'inde ve `status` çıktısında
   zaten görünür (dosyanın geri kalanı bilindiği için düşük entropili bir sır ona karşı çevrimdışı denenebilir); kayda
   yazmamak yalnızca yeni bir kopya üretmemektir. Git geçmişi temizlenecekse `checksums.json`'ın eski sürümleri de kapsama
   girer.
