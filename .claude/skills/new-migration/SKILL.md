---
name: new-migration
description: Numaralı, geri alınabilir, kilit-güvenli SQL migration + Drizzle şeması oluşturur; her ifadeyi kilit modu / tablo taraması / yeniden yazma açısından sınıflandırır, büyük tablo için CONCURRENTLY ve NOT VALID desenlerini uygular, PG16'da çalışıp PG18'de anlamını koruyacak şekilde yazar; RLS, allowlist, sahiplik testi, round-trip ve db-specialist kapısı akışa bağlıdır. "/new-migration <açıklama>", "migration ekle", "tablo/sütun/index/kısıt ekle", "sütun tipini değiştir", "NOT NULL yap" ifadelerinde kullan.
---
Açıklama: $ARGUMENTS

Başvuru (önce oku): `.claude/skills/new-migration/references/pg-ddl-guide.md` — kilit modları (§1), satır kilitleri
(§2), **DDL → kilit/tarama/rewrite tablosu (§3)**, kısıt/index kuralları (§4), zaman aşımları (§5), RLS (§7),
SQLSTATE (§10), izleme sorguları (§11), PG18 izleme listesi (§12). Ayrıca `packages/db/migrations/README.md`.

**Temel kural:** commit'lenmiş (push'lanmış) migration **düzenlenmez**; düzeltme yeni migration'dır. Push'lanmamış,
yalnızca yerelde uygulanmış migration değişecekse: `down` → düzenle → `migrations/checksums.json` satırını güncelle → `up`
(runner `schema_migrations.checksum`'ı yeniden yazar). Push'lanmış dosyanın checksum'ı tutmazsa runner hiçbir şey yazmadan
reddeder (BL-177); tek istisna `packages/db/migrations/README.md` "Uygulanmış migration'ın zorunlu düzeltilmesi".

## 0. Ön kontrol (kod yok)
1. `docker compose -f infra/docker-compose.yml ps` → postgres/redis healthy; `git status --short` temiz;
   `pnpm dev` **kapalı** (açık bağlantı DDL kilidini bekletir). Değilse dur ve söyle.
2. Hedef tabloların **bugünkü ve 1 yıllık tahmini boyutunu** yaz (dev'de `SELECT count(*)`, plan dosyasındaki
   tahmin). "Büyük tablo" = mevcut ya da öngörülen > 100k satır veya yüksek churn (`sessions`, `outbox_events`,
   `processed_events`, ileride `issues`, `comments`, `audit_logs`).
3. Değişikliği **ifadelere böl** ve her birini `guide §3` ile sınıflandır; planı yaz:
   ```
   | # | ifade | kilit | tarama | rewrite | büyük tablo mu | desen |
   ```
   ACCESS EXCLUSIVE + tarama/rewrite + büyük tablo üçlüsü varsa aşağıdaki güvenli desene çevir. Planı göster, sonra yaz.

## 1. Dosya(lar)
1. `packages/db/migrations/` son numara + 1 → `NNNN_<slug>.sql`; `-- up` / `-- down` bölümleri.
2. Başlık yorumu (zorunlu):
   ```sql
   -- NNNN_<slug>: <ne ve neden, 1 satır>
   -- kilit: <en katı mod> · tarama: <var/yok> · rewrite: <var/yok> · hedef tablo boyutu: <n>
   -- down: <geri alınabilir | VERİ KAYBI: <ne kaybolur>>
   ```
3. Tx içindeki her ACCESS EXCLUSIVE ifadeden önce: `SET LOCAL lock_timeout = '5s';` (bekleyen DDL arkasında
   SELECT'ler kuyruğa girmesin — `guide §1`). `55P03` alınırsa migration tekrar denenir, kod değişmez.
4. **Tx dışı gereken ifade** (`CREATE INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY`, `REINDEX … CONCURRENTLY`):
   **ayrı dosya**, ilk satır `-- transaction: false`, **tek ifade**, `IF NOT EXISTS`/`IF EXISTS` ile yeniden
   çalıştırılabilir. Tx içindeki `SET LOCAL` burada geçersiz; dosyaya not düş.
5. **Checksum kilidi:** her yeni dosya için `packages/db/migrations/checksums.json`'a `"NNNN_<slug>.sql": "<sha256>"`
   satırı **Edit aracıyla** eklenir (değer: `pnpm --filter @orbit/db test migration-checksum-lock` kırmızı çıktısındaki
   dosya tarafı). Kilitli (uygulanmış) bir satırı DEĞİŞTİRME — test bunu ayrı mesajla reddeder. K1 file-guard: `origin/main`'deki
   manifestte olan migration dosyası ve satırı düzenlenemez/silinemez; manifest kabukla yazılamaz; yeni numara kilitlilerin en
   büyüğünden büyük olmalı.

## 2. Yeni tablo
- `id uuid PRIMARY KEY` (UUIDv7 uygulamada), `tenant_id uuid NOT NULL REFERENCES tenants(id)`,
  `created_at/updated_at timestamptz NOT NULL DEFAULT now()`.
- Tenant tablosuna FK **bileşik**: `FOREIGN KEY (tenant_id, x_id) REFERENCES x(tenant_id, id)` + çocuk tarafta
  `(tenant_id, x_id, …)` ile başlayan **index** (PG FK index'i oluşturmaz — `guide §4`). `ON DELETE` kararı yorumda
  (varsayılan `RESTRICT`; `CASCADE` gerekçeli).
- Tekillik **tenant kapsamlı**: `UNIQUE (tenant_id, …)` (UNIQUE/FK kontrolleri RLS'i atlar, global tekillik sızdırır —
  `guide §7`); NULL'lı anahtarda `NULLS NOT DISTINCT`.
- Uzun text/jsonb'yi UNIQUE/index anahtarına koyma (B-tree tuple sınırı → `54000`, BL-03); gerekiyorsa
  `… GENERATED ALWAYS AS (sha256(…)) STORED` hash sütunu. **`STORED` her zaman açık yazılır** (PG18 varsayılanı VIRTUAL,
  sanal sütun index'lenemez).
- Enum yerine `text + CHECK (col IN (…))` (enum `ADD VALUE` tx'te commit'e kadar kullanılamaz).
- Kısıt adları açık: `chk_<tablo>_<kural>`, `<tablo>_<alanlar>_unique`, `<tablo>_<ref>_fk` — `pg-errors.ts` eşlemesi
  bu adlarla çalışır.
- Churn yüksekse: `WITH (fillfactor = 90, autovacuum_vacuum_scale_factor = …)` ve retention notu.
- Index'lerin her birinin üstüne `-- neden:`; `tenant_id` ilk sütun; keyset için `…, id DESC`; partial adaylar.

## 3. Mevcut tabloda değişiklik — güvenli desenler (`guide §3`)
| İstek | Büyük tabloda desen |
|---|---|
| Sütun ekle | NULL ya da **sabit** DEFAULT ile ekle (rewrite yok). Volatile default/`STORED` generated/identity → yeni sütun + backfill (ayrı job, batch) + sonra default/kısıt |
| NOT NULL yap | `ADD CONSTRAINT chk_x_notnull CHECK (col IS NOT NULL) NOT VALID` → (sonraki migration) `VALIDATE CONSTRAINT` → `ALTER COLUMN col SET NOT NULL` (tarama atlanır) → `DROP CONSTRAINT chk_x_notnull`. `[PG18+]` `NOT NULL … NOT VALID` doğrudan |
| CHECK / FK ekle | `… NOT VALID` → ayrı migration'da `VALIDATE CONSTRAINT` (SHARE UPDATE EXCLUSIVE; yazmaları bloklamaz) |
| Index ekle | ayrı dosya, `-- transaction: false`, `CREATE INDEX CONCURRENTLY IF NOT EXISTS` |
| UNIQUE ekle | `CREATE UNIQUE INDEX CONCURRENTLY` (ayrı dosya) → `ALTER TABLE … ADD CONSTRAINT … UNIQUE USING INDEX` |
| Tip değiştir | yeni sütun + backfill + kod geçişi + eski sütunu düşür (expand/contract); yalnızca binary-coercible ve USING'siz değişim rewrite'sızdır |
| Sütun yeniden adlandır / düşür | kod önce eski adı okumayı bırakır (ayrı commit), sonra migration; `DROP COLUMN` yer geri kazandırmaz |
| Aynı tabloda birden çok değişiklik | tek `ALTER TABLE` ifadesinde birleştir (tek tarama/rewrite) |
| Veri düzeltme/backfill | DDL migration'ına koyma; ayrı, batch'li, tekrar çalıştırılabilir job/CLI; uzun tx yok |

Küçük tablo (dev ve < 100k, churn düşük) için basit form kabul, ama başlık yorumunda boyut ve gerekçe yazılır.

## 4. RLS, yetki, şema
1. `ALTER TABLE … ENABLE ROW LEVEL SECURITY` + tenant politikası (şablon `packages/db/rls.sql`); politika ifadesi
   standart ve STABLE (alt-SELECT yok). `packages/db/src/rls.ts` allowlist'ine tabloyu gerekçesiyle ekle.
2. GRANT en az yetki: `orbit_app`'e SELECT/INSERT/UPDATE; DELETE yalnızca gerekiyorsa; **TRUNCATE ve REFERENCES asla**.
   Yalnızca-ekleme defteri (uygulama yalnızca okur + ekler; ör. M9 `audit_log`): şablondan sonra `REVOKE UPDATE, DELETE`
   + `rls.ts` `APPEND_ONLY_TABLES`'e gerekçe (cascade FK ve TRIGGER da ihlal). Satır kilidi (`FOR KEY SHARE`/`FOR UPDATE`)
   UPDATE hakkı ister — kilitlenecek tablodan UPDATE alınmaz.
3. `packages/db/src/schema/` Drizzle şeması; tablo yalnızca sahibi modülün `infrastructure/` dosyalarından kullanılır.
4. Yeni tablo kanonik kilit sırasında yerini alır (db-specialist C16); ebeveyn kilidi `FOR NO KEY UPDATE`.
5. PG16 uyumu: `transaction_timeout`, `NOT NULL … NOT VALID`, `RETURNING OLD/NEW`, `uuidv7()`, `VIRTUAL`,
   `WITHOUT OVERLAPS`, `NOT ENFORCED` **kullanılmaz**.

## 5. Doğrulama
1. `pnpm db:migrate` → `up`; `down` → `up` (round-trip) — iki yön de hatasız.
2. `pnpm db:check-rls` ihlalsiz; `pnpm --filter @orbit/db test` (migrations-parse, migration-checksum-lock,
   module-table-ownership, rls-table-report) yeşil;
   ilgili modülün `test:int`'i yeşil.
3. psql (salt okunur, `guide §11`):
   ```bash
   docker exec -e PGPASSWORD=orbit_migrator orbit-postgres psql -U orbit_migrator -d orbit_dev -c "SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid; SELECT conrelid::regclass, conname FROM pg_constraint WHERE NOT convalidated;"
   ```
   İlki 0 satır; ikincisinde yalnızca bilerek bırakılan `NOT VALID` kısıtlar (sonraki `VALIDATE` migration'ı planda).
4. Yeni index kullanılabilir mi: `orbit_app` + `app.tenant_id` ile EXPLAIN (küçük tabloda `SET LOCAL enable_seqscan = off`
   yalnızca kanıt için).
5. `pg-errors.ts`: yeni kısıt adları doğru HTTP koduna eşleniyor mu (`guide §10`) — eşleme testi.

## 6. db-specialist kapısı (zorunlu)
`db-specialist` alt-ajanına migration dosya(lar)ını, Drizzle şemasını ve ifade sınıflandırma tablosunu ver; S6
(kilit/rewrite), S7 (FK index), S11 (RLS/tekillik) ve D/E listesini koşsun. `KAPI: DURDU` → düzelt, yeniden çağır.
Rapor özeti: ifade tablosu, kilit süreleri, `[PG18+]` notları.

## 7. Özet
Tablo/index/kısıt/RLS/GRANT listesi · ifade başına kilit ve rewrite · büyük tablo desenleri · `down` veri kaybı
**BÜYÜK HARFLE** · sonraki migration'a bırakılan `VALIDATE`/backfill adımları · commit önerisi `feat(db): …` (migration
ve onu kullanan kod aynı commit'te olabilir; `VALIDATE` migration'ı ayrı commit).
