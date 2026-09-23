-- 0004 — permission_grants: UNIQUE anahtarını jsonb `condition` yerine `condition_hash`'e taşı (BL-03)
--
-- Sorun: 0003'teki `permission_grants_unique` jsonb `condition` sütununu btree'ye koyuyordu. Btree'nin 2 704 B
--   girdi sınırı, sözleşmenin (contracts/authz.ts: ≤ 5 klausül × 50 değer × 200 karakter ≈ 49 KB) izin verdiği
--   koşullarda aşılıyor ve 54000 → 500 dönüyordu. Ölçüm (PG 16.10): eşik BOYUT değil SIKIŞTIRILABİLİRLİK
--   bağımlı — index girdisi pglz'den geçiyor: 1 klausül × 14 değer × 200 karakter (2 827 B, entropili) 54000
--   verirken 2 × 50 × 36 (4 159 B, uuid) geçiyordu; sözleşme tavanı ise kesin 54000 (49 KB → "index row
--   requires 49464 bytes"). Yani aynı ŞEKİLDEKİ koşul veriye göre ya geçiyor ya 500 veriyordu.
-- Çözüm: sabit 32 baytlık sha256 generated sütunu; UNIQUE aynı adla hash üzerine taşınır.
--   `condition` veri olarak aynen kalır (okuma/filtreleme değişmez). jsonb::text kanonik (anahtar sırası
--   normalize) → aynı koşul, anahtar sırası farklı yazılsa da aynı hash.
--   Hash TEKİLLİK anahtarıdır, güvenlik sınırı değil (çarpışmanın etkisi "iki farklı koşul aynı sayılır" →
--   grant 409/no-op, yetki kazanımı yok); yine de md5 yerine sha256 seçildi (BL-169): kasıtlı md5 çarpışması
--   ucuzdur ve aynı tenant'ta başka bir admin'in grant'ini sessizce bastırabilirdi.
--   `convert_to(…, 'UTF8')` KULLANILAMAZ: stable, PG generated sütunda immutable ifade ister (denendi: "generation
--   expression is not immutable").
--   DİKKAT — ham `condition::text::bytea` de YANLIŞTIR: `text → bytea` için pg_cast'te giriş yok, yani cast I/O
--   cast'idir ve `byteain` metni *bytea escape formatı* olarak AYRIŞTIRIR (bayt kopyası değildir). `jsonb::text`
--   `"`, `\`, LF, CR, TAB için ters bölülü kaçış ürettiğinden ham cast bu değerlerde 22P02 verir (ölçüldü) ve
--   mevcut veride böyle bir satır varsa bu migration hiç uygulanamaz. Bu yüzden ters bölüler önce ikileniyor:
--   çıktı `sha256(convert_to(condition::text,'UTF8'))` ile bayt bayt aynıdır (7 vakada ölçüldü: `"` LF CR TAB
--   `\` çok baytlı UTF-8, `[]`). `chr(92)` biçimi kullanılıyor ki kısıt metni katmanlar arasında bozulmasın.
-- Index boyutu (ölçüm, PG 16.10, 5 000 grant): boş koşulda 584 kB → 816 kB (+%40); 730 B koşulda 6 264 kB →
--   808 kB (−%87). Satır genişliği +33 bayt. Özet md5/text yerine sha256/bytea olması boyutu DEĞİŞTİRMEZ
--   (aynı veri kümesinde 824 kB vs 816 kB — sayfa bölünme gürültüsü): md5'in 32 karakterlik text'i de,
--   sha256'nın 32 baytlık bytea'sı da 33 baytlık varlena'dır.
--
-- DİKKAT — `ADD COLUMN … STORED` tabloyu yeniden yazar ve ACCESS EXCLUSIVE tutar (ölçüm: 46 satır / 43 ms).
--   `permission_grants` tenant başına ≤ ~1 000 satır; büyük kurulumda bakım penceresi gerekir.
-- SAPMA (bilinçli) — packages/db/CLAUDE.md "expand → migrate → contract" kuralı: eski UNIQUE bu migration'da
--   DÜŞÜRÜLÜYOR. Ayrı bir "expand" adımında bırakılamaz, çünkü 54000'in kaynağı tam olarak o kısıttır (iki kısıt
--   bir arada durursa büyük koşul yine reddedilir → düzeltme iş görmez). Bedeli: migration ile uygulama aynı
--   sürümde gitmek zorunda (aşağıdaki `insertIfAbsent` notu); rolling deploy'da kısa bir 42P10 penceresi olur.
-- DİKKAT — `insertIfAbsent` (authz drizzle-authz-repository) `ON CONFLICT (…, condition)` kullanıyordu; UNIQUE
--   taşındığı an bu 42P10 verir (ölçüldü) → hedef aynı değişiklikte `condition_hash`'e çevrilir.

-- up
SET LOCAL lock_timeout = '5s';

ALTER TABLE permission_grants
  ADD COLUMN condition_hash bytea NOT NULL GENERATED ALWAYS AS (sha256(replace(condition::text, chr(92), chr(92) || chr(92))::bytea)) STORED;

ALTER TABLE permission_grants DROP CONSTRAINT permission_grants_unique;

ALTER TABLE permission_grants ADD CONSTRAINT permission_grants_unique
  UNIQUE NULLS NOT DISTINCT (tenant_id, scheme_id, permission, grantee_type, grantee_id, condition_hash);

-- Kaba üst sınır (BL-168): 0004 btree'nin KAZARA uyguladığı ~2,7 KB tavanını kaldırıyor. Asıl (hassas) tavan
--   sözleşmede (`@orbit/contracts` CONDITION_MAX_BYTES = 16 KiB, JSON.stringify baytı); bu CHECK yalnızca
--   şemayı atlayan yazımlar için son hattır (ör. scheme kopyalama `insertMany` yolu, elle SQL).
--   Eşik 24 KiB: `jsonb::text` ayraçlardan sonra boşluk koyar (`, `), yani PG metni aynı değerin JS
--   serileştirmesinden ~250 bayt kadar uzun olabilir — sözleşmeye uyan hiçbir koşulu reddetmesin diye pay var.
--   Bugün kaynak tarafı boş (2 704 B üstü satır 0004 öncesinde zaten yazılamıyordu) → kısıt geriye dönük risksiz.
ALTER TABLE permission_grants
  ADD CONSTRAINT permission_grants_condition_size_check CHECK (octet_length(condition::text) <= 24576);

COMMENT ON COLUMN permission_grants.condition_hash IS
  'UNIQUE anahtarı (BL-03/BL-169): sha256(condition metninin UTF-8 baytları), 32 bayt — jsonb condition btree''nin 2704 B sınırını sözleşme zarfı içinde aşıyordu. Uygulama YAZMAZ (GENERATED ALWAYS).';

-- down
-- UYARI (ölçüldü): bu down TEK YÖNLÜDÜR. Btree sınırını aşan (sıkıştırma sonrası > 2 704 B) tek bir grant
--   koşulu varsa eski UNIQUE kurulamaz ve down 54000 ile durur ("index row size 5776 exceeds btree version 4
--   maximum 2704" — 16 KiB'lık sözleşme tavanıyla ölçüldü). Geri almak
--   gerekirse önce o grant satırları silinmelidir (veri kaybı) — bilinçli tek yönlülük.
--   Çok adımlı geri almada (ör. `down 3`) 0006 ve 0005 ZATEN geri alınmış olur ve zincir burada durur;
--   kurtarma `pnpm db:migrate` (ölçümle doğrulandı).
SET LOCAL lock_timeout = '5s';

ALTER TABLE permission_grants DROP CONSTRAINT permission_grants_condition_size_check;

ALTER TABLE permission_grants DROP CONSTRAINT permission_grants_unique;

ALTER TABLE permission_grants ADD CONSTRAINT permission_grants_unique
  UNIQUE NULLS NOT DISTINCT (tenant_id, scheme_id, permission, grantee_type, grantee_id, condition);

ALTER TABLE permission_grants DROP COLUMN condition_hash;
