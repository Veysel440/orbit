# PostgreSQL DDL ve eşzamanlılık başvurusu (orbit)

Kaynak: **PostgreSQL 18.4 Documentation** (resmî PDF). Bölüm numaraları dokümana aittir. Bu dosya `db-specialist`
ajanı ve `/new-migration` skill'i tarafından okunur; iddialar dokümana dayanır, "neden"ler orbit'e uyarlanmıştır.

> **Sürüm kapısı:** repo bugün **PostgreSQL 16** çalıştırır (`infra/docker-compose.yml` → `postgres:16-alpine`).
> Doküman PG18'dir. Kural: migration ve sorgular **PG16'da çalışmalı ve PG18'de aynı anlamı korumalı**.
> PG17/PG18'e özgü özellik yalnızca `[PG18+]` etiketiyle "yükseltme fırsatı" olarak önerilir, koda girmez.

---

## 1. Tablo düzeyi kilit modları (§13.3.1)

| Mod | Çakıştığı modlar | Kim alır (orbit'te görülenler) |
|---|---|---|
| ACCESS SHARE | yalnızca ACCESS EXCLUSIVE | `SELECT` |
| ROW SHARE | EXCLUSIVE, ACCESS EXCLUSIVE | `SELECT … FOR UPDATE/NO KEY UPDATE/SHARE/KEY SHARE` |
| ROW EXCLUSIVE | SHARE, SHARE ROW EXCL., EXCLUSIVE, ACCESS EXCL. | `INSERT`, `UPDATE`, `DELETE`, `MERGE` |
| SHARE UPDATE EXCLUSIVE | kendisi, SHARE, SHARE ROW EXCL., EXCLUSIVE, ACCESS EXCL. | `VACUUM`, `ANALYZE`, **`CREATE INDEX CONCURRENTLY`**, `REINDEX CONCURRENTLY`, `CREATE STATISTICS`, **`VALIDATE CONSTRAINT`**, `ALTER TABLE SET (fillfactor / autovacuum_*)`, `SET STATISTICS` |
| SHARE | ROW EXCL., SHARE UPDATE EXCL., SHARE ROW EXCL., EXCLUSIVE, ACCESS EXCL. | **`CREATE INDEX` (CONCURRENTLY olmadan)** → yazmaları bloklar |
| SHARE ROW EXCLUSIVE | ROW EXCL. ve üstü + kendisi | `CREATE TRIGGER`, **`ADD FOREIGN KEY` (her iki tabloda)**, trigger enable/disable |
| EXCLUSIVE | ACCESS SHARE hariç hepsi | `REFRESH MATERIALIZED VIEW CONCURRENTLY` |
| ACCESS EXCLUSIVE | hepsi (SELECT dahil) | `DROP TABLE`, `TRUNCATE`, `REINDEX`, `VACUUM FULL`, `CLUSTER`, **ALTER TABLE'ın açıkça belirtilmeyen tüm alt komutları** (`ADD COLUMN`, `ALTER TYPE`, `SET NOT NULL`, `ADD CHECK/UNIQUE/PK`, `ENABLE ROW LEVEL SECURITY`…), `LOCK TABLE` varsayılanı |

Kurallar:
- **Yalnızca ACCESS EXCLUSIVE, düz `SELECT`'i bloklar** (§13.3.1 ipucu). Ama bekleyen bir ACCESS EXCLUSIVE isteği,
  kendisinden **sonra** gelen `SELECT`'leri de kuyrukta bekletir → uzun süren bir sorgu varken atılan kısa bir
  `ALTER TABLE` bile tabloyu okumaya kapatır. Çözüm: `lock_timeout` (§5).
- Tek `ALTER TABLE` içinde birden çok alt komut: **en katı** kilit alınır; ama tarama/yeniden yazma **tek geçişte**
  birleşir (ALTER TABLE Notes).
- Kilit tx sonuna kadar tutulur; savepoint'e geri dönülürse o savepoint'ten sonra alınan kilit bırakılır.

## 2. Satır düzeyi kilitler ve FK etkileşimi (§13.3.2, SELECT)

| Kilit | Ne zaman | Neyi bloklar |
|---|---|---|
| `FOR UPDATE` | `DELETE`, anahtar sütunu değiştiren `UPDATE`, açık `SELECT … FOR UPDATE` | tüm diğer satır kilitleri, **FK'nın `FOR KEY SHARE`'i dahil** |
| `FOR NO KEY UPDATE` | anahtar değiştirmeyen **her** `UPDATE` | `FOR UPDATE`, `FOR NO KEY UPDATE`, `FOR SHARE`; **`FOR KEY SHARE`'i bloklamaz** |
| `FOR SHARE` | açık | yazmaları |
| `FOR KEY SHARE` | FK kontrolü (çocuk satır eklerken ebeveyne) | yalnızca `FOR UPDATE` |

**Orbit sonucu:** bir ebeveyn satırı (ör. `permission_schemes`, `projects`) "kimse değiştirmesin" diye kilitlerken
`FOR UPDATE` değil **`FOR NO KEY UPDATE`** kullan; yoksa o ebeveyne FK'lı çocuk ekleyen her tx (grant, issue)
bekler. `FOR UPDATE` yalnızca satır silinecek ya da anahtarı değişecekse.

## 3. DDL → kilit → tarama/yeniden yazma (ALTER TABLE Notes, CREATE INDEX)

| İşlem | Kilit | Tablo taraması | Yeniden yazma | Güvenli desen (büyük tablo) |
|---|---|---|---|---|
| `ADD COLUMN` (NULL ya da **non-volatile** DEFAULT) | ACCESS EXCL. (anlık) | yok | **yok** (default metadata'da) | doğrudan; `lock_timeout` ile |
| `ADD COLUMN` **volatile** DEFAULT (`clock_timestamp()`, `gen_random_uuid()`) | ACCESS EXCL. | — | **tüm tablo + index'ler** | sütunu NULL/sabit default ile ekle → batch backfill (ayrı job) → sonra default |
| `ADD COLUMN … GENERATED ALWAYS AS (…) STORED` | ACCESS EXCL. | — | **evet** | küçük tablo değilse bakım penceresi ya da expand/contract |
| `ADD COLUMN … GENERATED … VIRTUAL` `[PG18+]` | ACCESS EXCL. | — | hiç | PG16'da yok |
| identity sütunu / kısıtlı domain tipli sütun | ACCESS EXCL. | — | evet | — |
| `DROP COLUMN` | ACCESS EXCL. | yok | yok (alan görünmez olur, yer geri alınmaz) | kod önce okumayı bırakır, sonra drop |
| `ALTER COLUMN TYPE` | ACCESS EXCL. | — | **evet** (binary-coercible + USING yoksa hariç; `text↔varchar` yeniden yazmaz, collation değişirse index yeniden kurulur) | yeni sütun + backfill + swap |
| `SET NOT NULL` | ACCESS EXCL. | **evet** — ancak geçerli bir `CHECK (col IS NOT NULL)` varsa **atlanır** | yok | PG16: `ADD CONSTRAINT … CHECK (col IS NOT NULL) NOT VALID` → `VALIDATE` → `SET NOT NULL` → CHECK'i düşür |
| NOT NULL `NOT VALID` `[PG18+]` | — | — | — | PG18'de NOT NULL da `NOT VALID` olabilir (pg_constraint'te saklanır) |
| `ADD CHECK` | ACCESS EXCL. | **evet** | yok | `NOT VALID` + `VALIDATE` |
| `ADD CHECK … NOT VALID` | ACCESS EXCL. (anlık) | yok | yok | yeni satırlar hemen denetlenir |
| `VALIDATE CONSTRAINT` | **SHARE UPDATE EXCL.** (+ FK ise referans tabloda ROW SHARE) | evet | yok | yazmaları bloklamaz |
| `ADD FOREIGN KEY` | **SHARE ROW EXCL. iki tabloda** | evet | yok | `NOT VALID` + `VALIDATE`; **çocuk tarafa index** (§4) |
| `ADD UNIQUE / PRIMARY KEY` | ACCESS EXCL. | index kurar | — | `CREATE UNIQUE INDEX CONCURRENTLY` (ayrı dosya) → `ADD CONSTRAINT … UNIQUE USING INDEX` |
| `CREATE INDEX` | **SHARE** → yazmalar bekler | evet | — | küçük tabloda kabul; büyükte CONCURRENTLY |
| `CREATE INDEX CONCURRENTLY` | SHARE UPDATE EXCL. | **iki kez** + eski tx'leri bekler | — | ayrı dosya, `-- transaction: false`, tek ifade |
| `DROP INDEX` / `DROP INDEX CONCURRENTLY` | ACCESS EXCL. / SHARE UPDATE EXCL. | — | — | büyükte CONCURRENTLY |
| `ALTER TABLE SET (fillfactor, autovacuum_*)` | SHARE UPDATE EXCL. | yok | yok (fillfactor yalnızca yeni sayfalara) | doğrudan |
| `CREATE TRIGGER` | SHARE ROW EXCL. | yok | yok | — |
| `ENABLE ROW LEVEL SECURITY`, `CREATE/ALTER POLICY` | ACCESS EXCL. (ALTER TABLE) | yok | yok | yeni tabloda sorun değil |
| `ALTER TYPE … ADD VALUE` (enum) | — | — | — | tx içinde çalışır ama **yeni değer commit'e kadar kullanılamaz** → enum yerine `text + CHECK` tercih |

### CREATE INDEX CONCURRENTLY — tuzaklar (CREATE INDEX "Building Indexes Concurrently")
- Tx bloğunda çalışmaz; aynı tabloda aynı anda **tek** CIC.
- Önce "invalid" olarak katalogda oluşur, sonra iki tarama; her taramadan önce tabloyu değiştirmiş tx'lerin,
  sonunda ikinci taramadan eski snapshot'ların bitmesini **bekler** → açık kalmış uzun bir tx (ya da
  `idle in transaction`) CIC'yi sonsuza kadar asabilir.
- Başarısız olursa **INVALID index geride kalır**: sorgularda kullanılmaz ama **yazma maliyeti çıkarmaya ve UNIQUE ise
  tekilliği zorlamaya devam eder**. Kurtarma: `DROP INDEX CONCURRENTLY` + yeniden dene (ya da `REINDEX INDEX
  CONCURRENTLY`). Migration sonrası doğrulama: `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` → 0 satır.
- UNIQUE CIC: ikinci tarama başlarken tekillik diğer tx'lere karşı zorlanmaya başlar; index henüz kullanılabilir
  olmadan başka sorgular unique violation alabilir.
- Partitioned tabloda desteklenmez (partition başına CIC + ebeveynde metadata index).

## 4. Kısıtlar ve index'ler (§5.5, §11)

- **FK, referans veren sütunlarda index oluşturmaz** (§5.5.5). Ebeveyn satır silinir/anahtarı değişirse çocuk tablo
  taranır; `ON DELETE CASCADE` ile bu tarama her silmede olur. Orbit'te bileşik FK `(tenant_id, x_id)` için çocuk
  tarafta `(tenant_id, x_id)` ile başlayan bir index **zorunlu** (ya da gerekçe).
- **Referans bütünlüğü ve UNIQUE/PK kontrolleri RLS'i atlar** (§5.9) → "covert channel": global UNIQUE bir sütun
  (ör. e-posta) başka tenant'taki kaydın varlığını sızdırabilir. Tekillik **tenant kapsamında** olmalı
  (`UNIQUE (tenant_id, …)`), global tekillik yalnızca bilinçli (users.email gibi) ve security notuyla.
- **Çok sütunlu B-tree (§11.3):** eşitlikli öncü sütunlar + ilk eşitliksiz sütundaki aralık taranan kısmı daraltır.
  `[PG18+]` **skip scan**: öncü sütunda koşul yokken de index kullanılabilir — yalnızca öncü sütunun **az sayıda farklı
  değeri** varsa kârlı. Orbit kuralı değişmez: RLS her sorguya `tenant_id =` eklediği için **`tenant_id` ilk sütun**;
  skip scan tenant'ı atlamak için değil, `(tenant_id, status, …)` gibi index'lerde ara sütunu atlamak için fırsat.
  PG18 EXPLAIN ANALYZE index düğümünde "Index Searches" sayısını gösterir.
- **Index tuple boyutu sınırı (§11.9, CREATE INDEX):** B-tree'de tuple azami boyutu aşarsa **INSERT başarısız olur**
  → SQLSTATE `54000 program_limit_exceeded`. Orbit'te BL-03'ün kökü buydu (jsonb koşul UNIQUE'te). Uzun
  metin/jsonb'yi UNIQUE/index anahtarına **doğrudan koyma**; hash sütunu (`sha256`) ya da uzunluk CHECK'i.
- **INCLUDE / index-only scan (§11.9):** yalnızca heap sayfaları visibility map'te all-visible ise kazanç var →
  yüksek churn tablolarda (`sessions`, `outbox_events`) index-only scan beklemek boşuna; `INCLUDE`'u muhafazakâr kullan
  (index şişer, tuple sınırına yaklaşır). İfadeler INCLUDE edilemez.
- **UNIQUE ve NULL:** varsayılan NULL'lar farklı sayılır; `UNIQUE NULLS NOT DISTINCT` (PG15+) grantee gibi NULL'lı
  anahtarlarda gerekli (orbit `permission_grants_unique`).
- **Partial index:** `WHERE revoked_at IS NOT NULL` gibi sabit koşul; sorgunun WHERE'i index koşulunu **mantıksal
  olarak içermeli** (planlayıcı basit çıkarım yapar, parametreli koşulla eşleştirmez).

## 5. Zaman aşımları (§19.11)

| Parametre | Anlam | Orbit |
|---|---|---|
| `statement_timeout` | her ifade için (simple-query'de ifade başına) | api 5 s, worker 30 s (`createDb`) |
| `lock_timeout` | **her kilit edinme denemesi** için; `statement_timeout` ≥ ise anlamsız | migration'larda `SET LOCAL lock_timeout = '5s'`; `postgresql.conf`'a koyma (doküman önermez) |
| `idle_in_transaction_session_timeout` | tx içinde boşta bekleyen oturumu keser; açık tx VACUUM'u da engeller | 10 s |
| `transaction_timeout` **[PG17+]** | tx toplam süresi; PG16'da **yok** | yükseltmede; `postgresql.conf` önerilmez, role/oturum başına |
| `idle_session_timeout` | tx dışı boşta oturum | havuzla birlikte dikkat |

Rol başına ayar önerisi (üretimde): `ALTER ROLE orbit_migrator SET lock_timeout = '5s';` — tüm migration'lar
güvence altına girer.

## 6. Kilitlenme, izolasyon, advisory lock (§13.2, §13.3.4–5)

- **Deadlock** hem tablo hem satır kilidinde olur. Savunma: tüm kod yolları nesneleri **aynı kanonik sırayla**
  kilitler; bir nesnede **ilk alınan kilit gereken en katı mod** olsun (sonradan yükseltme deadlock üretir);
  yakalanırsa `40P01` → tx yeniden denenir.
- Kilit beklemesi deadlock yoksa **sonsuzdur** → uzun tx (kullanıcı girdisi beklerken tx açık tutmak) yasak.
- **Serializable** kullanılırsa `40001 serialization_failure` → **tüm tx** yeniden denenir (uygulama sorumluluğu).
- **Advisory lock:** oturum düzeyi kilit **tx rollback'inden etkilenmez** (rollback sonrası da tutulur, açıkça
  bırakılmalı; aynı kilit tekrar alınabilir, her alma için bir bırakma gerekir); tx düzeyi (`pg_advisory_xact_lock`)
  tx sonunda otomatik bırakılır → orbit'te tercih `xact`. Runner'ın tx-dışı migration için oturum kilidi kullanması
  bu yüzden `finally`'de bırakmayı gerektirir. Anahtarlar int4/int8; orbit sabitleri adlandırılmış ve int4 sınırında.

## 7. RLS (§5.9) — performans ve güvenlik kesişimi

- Politikası olmayan RLS'li tablo **default-deny**. Tablo sahibi RLS'i atlar (`FORCE ROW LEVEL SECURITY` yoksa);
  superuser ve `BYPASSRLS` her zaman atlar (orbit: `orbit_migrator` BYPASSRLS, `orbit_app` değil).
- `TRUNCATE` ve `REFERENCES` RLS'e tabi değil → `orbit_app`'e TRUNCATE hakkı verilmez.
- Politika ifadesi kullanıcının koşullarından **önce** değerlendirilir; yalnızca **leakproof** fonksiyonlar öne
  alınabilir → kullanıcı koşulundaki leakproof olmayan operatörler index koşuluna dönüşmeyebilir. Politika ifadesini
  basit ve STABLE tut (`tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid` → EXPLAIN'de
  `Index Cond`), alt-SELECT'li politika yazma (yarış ve sızıntı riski, §5.9).
- Politikada `USING` verilip `WITH CHECK` verilmezse `USING` her ikisi için geçerli.

## 8. VACUUM, bloat, wraparound (§24.1)

- Açık/boşta tx, ölü satırların temizlenmesini engeller → bloat. `idle_in_transaction_session_timeout` bunu sınırlar.
- Yüksek churn tablolarda tablo başına `autovacuum_vacuum_scale_factor`/`threshold` (orbit 0005). `fillfactor` < 100
  HOT güncellemeleri artırır (`sessions` HOT %0 → %99,9 ölçüldü) — yalnızca güncellenen sütunlar index'te değilse işe yarar.
- `[PG18+]` `autovacuum_vacuum_max_threshold` (sabit ölü satır üst sınırı), eager freeze, `pg_stat_all_tables.total_vacuum_time`.
- Wraparound izleme: `SELECT datname, age(datfrozenxid) FROM pg_database;` — üretim runbook'u için.

## 9. Planlayıcı istatistikleri (§14.1–14.2)

- EXPLAIN'de tahmin/gerçek satır farkı ≫ 10× → önce `ANALYZE`; sütunlar ilişkiliyse (ör. `tenant_id` ile `status`,
  `project_id` ile `workflow_id`) **`CREATE STATISTICS … (dependencies, ndistinct, mcv) ON a, b FROM t`** + `ANALYZE`.
  Oluşturma SHARE UPDATE EXCLUSIVE alır (yazmaları bloklamaz).
- `[PG18+]` EXPLAIN ANALYZE **BUFFERS'ı varsayılan** gösterir; PG16'da `EXPLAIN (ANALYZE, BUFFERS)` açıkça yazılır.
  PG18 ayrıca kesirli satır sayısı ve devre dışı düğüm bilgisi verir.

## 10. SQLSTATE → uygulama eşlemesi (Ek A) — `pg-errors.ts` için

| Kod | Ad | Orbit tepkisi |
|---|---|---|
| 23505 | unique_violation | 409 CONFLICT (kısıt adına göre alan) |
| 23503 | foreign_key_violation | 422 / 404 (bağlama göre; ham metin dışarı sızmaz) |
| 23514 | check_violation | 422 VALIDATION |
| 23502 | not_null_violation | 422 |
| 22P02 | invalid_text_representation | 422 (bytea/uuid cast hatası dahil — G2-a sha256 olayı) |
| 22001 | string_data_right_truncation | 422 |
| 22021 | character_not_in_repertoire | 422 (`text`'te NUL; BL-176). Eşsiz surrogate: `jsonb` 22P02, `text`'e postgres.js U+FFFD yazar (hata yok, sessiz bozulma) — sözleşmede `safeText` durdurur |
| 22P05 | untranslatable_character | 422 (`jsonb` içinde NUL kaçışı; BL-176 — outbox payload, grant koşulu, tenant settings) |
| 54000 | program_limit_exceeded | 422 (index tuple boyutu; BL-03) |
| 54001 | statement_too_complex | 422 |
| 57014 | query_canceled | 503 TIMEOUT (`statement_timeout`) |
| 55P03 | lock_not_available | 503 / migration'da yeniden dene (`lock_timeout`, NOWAIT) |
| 40001 | serialization_failure | tx yeniden dene, sonra 503 |
| 40P01 | deadlock_detected | tx yeniden dene, sonra 503 |
| 25P02 | in_failed_sql_transaction | iç hata (kod hatası) |
| 25006 | read_only_sql_transaction | iç hata (read-only reçete) |
| 53300 | too_many_connections | 503 |
| 42501 | insufficient_privilege | iç hata — rol/GRANT hatası, **alarm** |
| 08006 / 57P01 | connection_failure / admin_shutdown | 503 CONNECTION |

## 11. İzleme sorguları (salt okunur)

```sql
-- geçersiz index (CIC sonrası 0 olmalı)
SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
-- doğrulanmamış kısıt (NOT VALID unutulmuş mu)
SELECT conrelid::regclass, conname FROM pg_constraint WHERE NOT convalidated;
-- FK'sı olup çocuk tarafta index'i olmayan sütunlar (kaba kontrol)
SELECT c.conrelid::regclass, c.conname, c.conkey FROM pg_constraint c
 WHERE c.contype = 'f' AND NOT EXISTS (
   SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid
     AND (i.indkey::int2[])[0:array_length(c.conkey,1)-1] @> c.conkey);
-- kim kimi bloklıyor
SELECT pid, pg_blocking_pids(pid), state, wait_event_type, left(query,80) FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0;
-- boşta tx
SELECT pid, now()-xact_start AS age, left(query,80) FROM pg_stat_activity WHERE state = 'idle in transaction';
-- ölü satır / vacuum
SELECT relname, n_live_tup, n_dead_tup, last_autovacuum FROM pg_stat_user_tables ORDER BY n_dead_tup DESC LIMIT 10;
-- kullanılmayan index
SELECT indexrelname, idx_scan, pg_size_pretty(pg_relation_size(indexrelid)) FROM pg_stat_user_indexes ORDER BY idx_scan LIMIT 10;
-- reloptions
SELECT relname, reloptions FROM pg_class WHERE reloptions IS NOT NULL;
```

## 12. PG18 yükseltme izleme listesi (repo PG16 → 18 geçişinde)

1. **Üretilen sütunlar varsayılan VIRTUAL** (§5.4): `GENERATED ALWAYS AS (…)` yazıp `STORED` demeyen migration
   PG18'de sanal sütun üretir; sanal sütun **index'lenemez**, kullanıcı tanımlı fonksiyon/tip kullanamaz. Orbit
   kuralı: **her zaman `STORED` açıkça yaz** (0004 `condition_hash` UNIQUE'e girdiği için STORED zorunlu).
2. `uuidv7()` yerleşik — orbit ID'yi uygulamada üretiyor; DB default'u opsiyon.
3. `RETURNING OLD/NEW` — outbox/audit için değişiklik farkı tek ifadede.
4. `NOT NULL … NOT VALID`, isimli NOT NULL kısıtları; `CHECK/FK NOT ENFORCED` (**kullanma** — tenant bütünlüğü zorlanmalı).
5. Temporal kısıtlar (`WITHOUT OVERLAPS`, `PERIOD`) — sprint tarih aralıkları (M6) için aday.
6. EXPLAIN ANALYZE BUFFERS varsayılan; "Index Searches"; skip scan.
7. AIO (`io_method`), `effective_io_concurrency` varsayılanı 16.
8. **MD5 parola kimlik doğrulaması kullanımdan kalkıyor** → `infra/postgres/init` rolleri SCRAM ile.
9. `initdb` veri checksum'ları varsayılan açık (pg_upgrade eşleşme ister).
10. AFTER trigger'lar olayın kuyruğa alındığı rolle çalışır (outbox guard trigger'ı rol değiştiren akışta gözden geçir).
11. `VACUUM/ANALYZE` kalıtım çocuklarını da işler (partitioning gelirse).
12. `pg_upgrade` optimizer istatistiklerini korur.
