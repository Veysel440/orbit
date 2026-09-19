# Taban denetimi — 2026-09 (M7 sonrası, M1 öncesi)

Dört turluk taban denetiminin kaydı. Her tur üç reviewer ajanı (architect-reviewer, security-auditor,
db-specialist) **paralel** + test-architect **envanter modunda** çalışır; düzeltme yapılmaz, bulgular
burada `açık` durumuyla birikir ve sonraki PR'larda kapatılır (`durum` sütunu güncellenir).

Yöntem: CBM graf yolu (`.claude/skills/review/references/cbm-graph.md`) — `list_projects` →
`get_graph_schema` → `query_graph` / `trace_path` / `search_code`, her sıfır için pozitif + filtre
kontrolü; sonra Grep/Read; db-specialist gerçek Postgres 16'da (Docker, `orbit_app` + `app.tenant_id`,
rollback edilen tx'te `generate_series`) EXPLAIN/ölçüm. ADR'de kararlı istisnalar, dev sabitleri ve
M7-P4 "Ertelenen" kalemleri bulgu değildir; bunlar "ERTELENDİ" listesinde izlenir. Şüpheli kararlar
`[karar gerekli]` etiketi taşır.

Ciddiyet ölçeği (üç ajan → tek eksen, `/review` eşlemesi): **Yüksek** = BLOCKER / CRITICAL ·
**Orta** = MAJOR / HIGH / Orta · **Düşük** = MINOR / MEDIUM / LOW / Düşük. Tabloda ajanın kendi
etiketi yazılır, sıralama tek eksene göredir. Kanıt sütunu kaynağı belirtir: `graf:` (CBM),
`grep:`, `read:`, `test:`, `ölçüm:`; parantez içi ajan bulgu numarası (A/S/D/T).

---

## Tur 1/4 — `packages/core` · `packages/contracts` · `packages/db` · `packages/logging` (2026-09-19)

Kapsam: 82 dosya (graf `File` düğümleri). Graf indeksi 3121 düğüm / 11191 kenar.
Kapılar: architect-reviewer **GEÇTİ** (BLOCKER 0 · MAJOR 1 · MINOR 9) · security-auditor **DURDU**
(CRITICAL 0 · HIGH 1 · MEDIUM 2 · LOW 7 · ERTELENDİ 6) · db-specialist **GEÇTİ** (Yüksek 0 · Orta 4 ·
Düşük 7 · ERTELENDİ 5). **Tur kararı: KAPI DURDU (kaynak: security-auditor, 1 HIGH — BL-01).**

Ortam (ölçümler): Windows 11 dev, Docker Desktop PG 16.10 alpine + Redis 7; RTT ≈ 0,30 ms; sayılar
göreli anlamlıdır.

### Bulgular

| ID | paket | ciddiyet | dosya:satır | bulgu | kanıt (graf/grep/test) | öneri | durum |
|---|---|---|---|---|---|---|---|
| BL-01 | logging | HIGH (Orta) | `packages/logging/src/index.ts:40-50,101` | Drizzle `DrizzleQueryError` `params`/`message`/`stack` bağlı değerleri (secret hash, e-posta, IP, OIDC subject) loga yazar; E4 redaction yalnızca `err.detail/internal_query/where` kırpar. Normal yük yolu (57014 → 503) da geçer. | read: `drizzle-orm/errors.js:12-15` (`params: ${params}`, enumerable `this.params`), `pino-std-serializers/lib/err.js:28-37` (enumerable anahtar kopyası); test: `redact.test.ts:77-97` yalnızca üst düzey PostgresError (S-01; ana ajan doğruladı) | `serializeError` sarmalayıcı: `params/parameters/args` → `[Redacted]`, mesaj/stack'teki `params:` satırı kırp; `REDACT_PATHS`'e `err.params`; core `toAppError` ham mesajı yalnızca `cause`'ta tutsun (BL-20) | açık |
| BL-02 | core+db | MAJOR (Orta) | `packages/core/src/events.ts:41-58` · `packages/db/src/outbox.ts:23-31` | Outbox **yayın** port'u taban paketlerde tanımsız (core'da yalnızca tüketici sözleşmesi); `OutboxPort` arayüzü ve `createOutboxAdapter` identity ve authz'de birebir kopya — her yeni modül kopyalayacak | grep: `interface OutboxPort` 2 aynı tanım (`identity/application/ports.ts:264`, `authz/application/ports.ts:62`); adaptör dosyaları bayt-aynı; graf: `publishToOutbox` fan-in 4 (A-01) | core'a `OutboxPort<TTx>`, db'ye `createOutboxPublisher(deps)`; modüller core tipini kullanır; kaynak-tarama: modül içinde `interface OutboxPort` yasak | açık |
| BL-03 | db+contracts | Orta | `packages/db/migrations/0003_authz.sql:84` · `packages/contracts/src/authz.ts:109-120` | `permission_grants_unique` jsonb `condition` sütununu btree'ye koyuyor; sözleşmenin izin verdiği koşul (5 × 50 × 200 kar. ≈ 50 KB) 2 704 B btree sınırını aşınca **54000 → 500**; `pg-errors.ts` 54000'i eşlemiyor | ölçüm: 1 clause × 50 × 64 kar. (3 450 B) → `54000 index row size 3536 exceeds 2704`; 40 × 64 de red; küçük koşul geçti (D-01) | `0004`: `condition_hash text GENERATED ALWAYS AS (md5(condition::text)) STORED` + UNIQUE'i hash'e taşı (aynı kısıt adı) **ya da** Zod toplam boyut ≤ 1 KB; her durumda 54000 → 422/409. **Tur 3 karar önerisi: (b) generated sütun** — eşik verisi (2 050 B sığar / 4 100 B 54000) ve reddedilen alternatifler tur 3 bölümünde | açık (karar önerisi hazır) |
| BL-04 | logging | Orta | `packages/logging/src/index.ts:40-50` | 34 joker redact yolu (`*.k`, `*.*.k`) her log satırında nesneyi yürütüyor; istek başına 2 satır ≈ 70 µs CPU | ölçüm (pino → null, 3 × 100k): 36,1 µs mevcut · 15,8 tek joker · 3,1 jokersiz · 1,6 redact'siz (D-02) | `*.*.k` 16 yolu kaldır; iç içe sırları `err` serializer'ında tek geçişte maskele (BL-01 ile aynı değişiklik); kapsam değişimi security onayı | açık |
| BL-05 | db | Orta | `packages/db/migrations/0001_outbox.sql:29-31` · `packages/db/src/outbox.ts:104-116` | `published_at` güncellemesi partial index predicate'ini değiştirdiği için HOT değil; tabloda autovacuum reloptions yok; partial index ölü girdiyle şişiyor | ölçüm: 2 000 upd / 0 HOT (`pg_stat_xact_user_tables`); 300k satırda claim `Index Scan` ama 6 576 buffer / 23,8 ms, `Heap Fetches 262 732`; `outboxStats` 18,5 ms; index 51 MB vs heap 82 MB (D-03) | `0004_outbox_autovacuum`: `autovacuum_vacuum_scale_factor 0.01, threshold 1000, analyze 0.02, cost_delay 1`; `processed_events` insert scale; retention (ADR-0003 v2) ile birlikte izle | açık |
| BL-06 | db | Orta [karar gerekli] | `packages/db/src/client.ts:65-66` | Drizzle + postgres.js hiç sunucu-tarafı prepared statement kullanmıyor (`unsafe()` `prepare:false` sabitler); `createDb`'deki `prepare:false` yorumu ("PgBouncer için") Drizzle trafiğinde etkisiz; her sorgu parse+plan | ölçüm (3 × 300): Drizzle `execute` p50 0,67–0,78 ms iki ayarda da; raw prepared 0,33; `SELECT 1` 0,30; `pg_prepared_statements`'ta Drizzle sorgusu 0; read: `drizzle-orm/postgres-js/session.js:33,65`, `postgres/src/index.js:122` (D-04) | Şimdi: yorum + ADR-0002 pooler notu düzelt. M1 hot path ölçümünden sonra sürücü kararı (node-postgres / PgBouncer 1.21 `max_prepared_statements`) | açık |
| BL-07 | contracts | MEDIUM (Düşük) | `packages/contracts/src/identity.ts:124` | `avatarUrl: z.url().max(2048)` protokol kısıtı yok — `javascript:`/`data:text/html` saklanır, `UserSummary.avatarUrl` ile tenant'ın tüm üyelerine döner (web'de stored XSS/phishing) | read; grep: `identity/src/application/dto.ts:16` ek doğrulama yok (S-02) | `z.url({ protocol: /^https?$/ })`; IdP `picture` claim'i aynı şemadan (identity turu) | açık |
| BL-08 | db | MEDIUM [karar gerekli] | `packages/db/src/rls.ts:119-121,138` | `checkRlsCoverage` / `pnpm db:check-rls` policy'yi yalnızca **adıyla** doğrular; `USING (true)` gövdeli ya da `WITH CHECK`'siz `tenant_isolation` CI kapısından geçer. Bugünkü 11 tablo `rls.sql` ile birebir — bulgu kapının gücü | grep: `polqual|pg_get_expr|with_check|polcmd` rls.ts → 0; test: `roles-and-rls.test.ts:82-90` gövdeyi yalnızca probe tablosunda sınıyor (S-03) | Sorguya `pg_get_expr(polqual)`, `pg_get_expr(polwithcheck)`, `polcmd='*' AND polpermissive`; kanonik ifade parçasını sabitle ve karşılaştır; teste `USING (true)` negatif senaryosu | açık |
| BL-09 | contracts | MINOR [karar gerekli] | `packages/contracts/src/validation.ts:8` (kullanım sözleşmesi) | `parseOrThrow` aynı şemayla hem http'de hem application'da (ör. `identity/http/routes.ts:305` → `application/groups.ts:39`), bir kez de domain'de (`authz/domain/condition.ts:29`); güven sınırı belirsiz, zod her komutta ×2 | graf: fan-in 39 (application 36 · http 2 · domain 1); grep: identity routes 33 + app 14, authz routes 13 + app 22 (A-02) | Sınır tek yer (öneri: application `rawInput: unknown`); domain'de `parseOrThrow` yasak; karar modül turlarında uygulanır | açık |
| BL-10 | db | MINOR / LOW (teyit ×2) | `packages/db/test/unit/module-table-ownership.test.ts:12-39` · `packages/db/test/unit/no-raw-db.test.ts:14` | Sahiplik taraması `outbox_events`/`processed_events`'i ve `packages/db`/`packages/logging` köklerini kapsamıyor; `no-raw-db` yalnızca `db.(db|sql)` yakalar, `set_config('app.tenant_id')` / `SET app.tenant_id` yazımını (tx ortasında tenant değiştirme) yakalamaz. Bugün ihlal yok, koruma yalnızca konvansiyon | grep: `schema.(outboxEvents|processedEvents)` packages/db dışı 0 · pozitif 14; `set_config(` packages/db dışı 0 · pozitif 75 (A-03 + S-06) | OWNERSHIP'e `packages/db/src/outbox.ts` satırı; `scanRoots = ['apps','packages']`; `RAW_DB_RE`'ye `set_config\s*\(\s*'app\.` ve `SET (LOCAL )?app\.tenant_id`, allowlist `db/src/tenant.ts` | açık |
| BL-11 | db | MINOR [karar gerekli] | `packages/db/src/tenant.ts:7` · `packages/db/src/client.ts:17-31` | `TenantTx` tam yetenekli Drizzle tipi olarak 21 modül dosyasına (14 application) sızıyor; application'da `tx.select()` yazmayı derleyici engellemez, `no-raw-db` yakalamaz | graf: `@orbit/db` local_name `DbConnection` 24 · `TenantTx` 17 · `DbExecutor` 4; grep: SQL çağrısı app/http/events/domain'de 0 · pozitif 23 · filtre 281 (A-04) | Ucuz zorlama: kaynak-tarama testi `(tx|db|executor).(select|insert|update|delete|execute|transaction)(` application/http/events/domain'de yasak; opak brand kararı M1 öncesi | açık |
| BL-12 | contracts | MINOR | `packages/contracts/src/authz.ts:3` · `identity.ts:20-50` | Jenerik `NameSchema`/`DescriptionSchema`/`EmailSchema`/`SlugSchema` identity dosyasında; authz oradan çekiyor; M1 modülleri de çekecek (ubiquitous language bulanır); identity 318 / authz 441 satır | graf: `contracts/src/authz.ts → identity.ts` 2 kenar; read (A-05) | `contracts/src/common.ts` (+ index re-export); identity/authz oradan alır | açık |
| BL-13 | db+contracts | MINOR | `packages/db/src/schema/permission-schemes.ts:49-50,97,101` · `tenants.ts:22` | `GRANTEE_TYPES`/`GRANTEE_TYPES_WITH_ID`/`SLUG_RE` üç kopya (contracts, Drizzle CHECK, migration SQL); senkron testi yok — yeni grantee tipi contracts'a eklenince CHECK 23514 → 500 | grep: db/contracts testlerinde `SLUG_RE|GRANTEE_TYPES` 0; db → contracts bağımlılığı bilinçli 0 (A-06) | `db/test/unit/contract-sync.test.ts` (test-only devDependency): `getTableConfig` CHECK metni + migration SQL ↔ contracts sabitleri | açık |
| BL-14 | db | MINOR (teyit ×2) | `packages/db/src/migrations/runner.ts:148-150` | `describe()` ölü export; adı vitest `describe` ile çakışıyor → graf hotspot listesinde fan-in 62 yanlış pozitif (gerçek çağıran 0) | graf: `trace_path(qualified_name=…runner.describe, inbound, include_tests)` 62 = test dosyalarının `test` sembolü; grep tanım dışı 0 (A-07; db-specialist hot path 4/4 aynı sonuç) | Sil ya da `formatMigration` adıyla `migrate status` çıktısında kullan | açık |
| BL-15 | db | MINOR | `packages/db/src/tenant.ts:42-44,79-81` · `packages/db/src/migrations/parse.ts:51,82` | `as unknown as` ×2, `!` ×3 | read (A-08) | `db.execute<TRow>(sql…)` jeneriği; regex gruplarında guard | açık |
| BL-16 | db | MINOR | `packages/db/src/outbox.ts:27-72` · `rls.ts:102-154` · `migrations/parse.ts:54-103` | 3 fonksiyon > 40 satır; `publishToOutbox` 60-71 zarf eşlemesi `toEnvelope` (74-87) kopyası | read (A-09) | `.returning()` → `toEnvelope(row)`; katalog SQL'i sabit + `toReport`; `splitSections` | açık |
| BL-17 | protokol | MINOR | `.claude/skills/review/references/cbm-graph.md:95-112` | CBM Cypher lehçesinde `NOT … STARTS WITH/CONTAINS` **sessizce 0 satır** döndürüyor (`count(*)` bile boş); şablon 4.3/4.4 ve §2'nin "NOT satırını kaldır" pozitif kontrolü bunu yakalamaz | graf: `a STARTS WITH 'packages/contracts/src/' AND NOT b STARTS WITH 'packages/contracts/'` → 0; olumlu biçim `b STARTS WITH 'packages/core/'` → 9 (A-10; ana ajan yeniden çalıştırıp doğruladı) | §3 tuzağa "WHERE'de NOT desteklenmez → 0" satırı; 4.3/4.4'ü olumlu OR-listesi + `RETURN DISTINCT b.file_path` ve elle dışlama olarak yeniden yaz. Bu turun modül-sınırı kanıtı NOT'suz gruplama sorgusuyla alındı (geçerli) | **kapatıldı** 2026-09-19 — §3 tuzak + 4.3/4.4 NOT'suz (gruplama + istemci tarafı süzme), yeniden doğrulandı (4.4: 8 satır, hepsi `src/testing/*`) |
| BL-18 | db | LOW | `packages/db/migrations/0001_outbox.sql:99` | `processed_events` için `orbit_app`'e UPDATE/DELETE hakkı gereksiz (tek yazıcı `markProcessed` INSERT); uygulama hatasıyla defter silinirse en-az-bir-kez teslimat yan etkiyi yineler | grep: `from(processedEvents)` yalnızca db/test; read `outbox.ts:149-156` (S-04) | Yeni migration `REVOKE UPDATE, DELETE ON processed_events FROM orbit_app`; test: DELETE → 42501 | açık |
| BL-19 | db | LOW [karar gerekli] | `packages/db/migrations/0001_outbox.sql:58-72,81` | `orbit_app` `published_at`'i NULL'a çekebilir → tüm tenant'larda replay; trigger UPDATE dalı bunu zorlamıyor (`outbox.test.ts:232` yorumu "migrator işi" der) | read; test yorumu (S-05) | Trigger UPDATE dalına: `OLD.published_at IS NOT NULL AND NEW.published_at IS NULL AND current_user <> 'orbit_migrator'` → 42501; test | açık |
| BL-20 | core | LOW | `packages/core/src/errors.ts:43-47,165-169` | `AppError.toJSON()` 5xx'te mesajı maskelemiyor; `toAppError` sürücü metnini (`Failed query … params: …`) `InternalError.message`'a kopyalıyor; maske yalnızca `apps/api` error-mapper'da — başka taşıma (DLQ payload, WS) sızdırır | read; grep maske yalnızca `error-mapper.ts:35-41` (S-07; BL-01 ile birleşik) | `httpStatus ≥ 500 → { code, message: 'Internal error' }`; `toAppError` ham mesajı yalnızca `cause`'ta; unit test | açık |
| BL-21 | logging | LOW | `packages/logging/src/index.ts:15-33` · `test/unit/no-secret-log-keys.test.ts:17` | `SECRET_KEYS` tam-anahtar eşleşmesi: `sessionSecret`, `rawToken`, `apiToken`, `x-csrf-token`, `set-cookie` (headers dışı), `proxy-authorization`, `apiKey` ne redaction'da ne kaynak taramasında | read (S-08) | Başlık biçimlerini ekle; tarama regex'i son-ek duyarlı (`\w*(token|secret|password|cookie|authorization|apikey)\w*`) + kimlikleyici izin listesi (`tokenId`, `csrf`) | açık |
| BL-22 | db | LOW [karar gerekli] | `packages/db/src/cli/reset.ts:11-16,22-24` | `db:reset` koruması yalnızca `NODE_ENV=production` + `ORBIT_CONFIRM_RESET`; `NODE_ENV` boşken prod DSN'e `DROP SCHEMA public CASCADE` mümkün; `GRANT USAGE … TO PUBLIC` (init `01-roles.sql:34` yalnızca `orbit_app`) | read (S-09) | DB adı zorunluluğu (`_dev|_test`) — `resolveTestDbUrls` kalıbı; USAGE yalnızca `orbit_app`; saf fonksiyon unit testi | açık |
| BL-23 | db | LOW | `packages/db/src/tenant.ts:38-53` · `packages/db/src/app-url.ts:7` | Rol denetimi tembel: yalnızca `withTenant` içinde; `db.db`/`db.sql` allowlist yolları (relay, seed) ilk `db.tenant()`'a dek bypass DSN'iyle koşabilir; `app-url` heuristiği (`/migrator|^postgres$/`) `orbit`/`admin` süperkullanıcı adını yakalamaz | graf: `createDb` 12 çağıran; boot'ta yalnızca `assertSessionTimeouts` (S-10) | `assertRoleIsSubjectToRls` export + boot'ta `assertSessionTimeouts` yanında çağır (`createDb({ assertRole: true })`); int test | açık |
| BL-24 | db | Düşük | `packages/db/src/migrations/runner.ts:97-105` | tx-dışı migration yolu session advisory lock'u havuz bağlantısına bağlıyor; `max: 1` örtük değişmez (`max > 1`'de lock/unsafe/unlock farklı bağlantılara düşer, `onnotice` susturulmuş) | grep: tüm çağıranlar `max: 1` (`cli/shared.ts:36-42`, `testing/index.ts:104`, `migration-runner.test.ts:41`) (D-05) | `sql.reserve()` ile üç adımı aynı bağlantıda ya da `max` denetimi | açık |
| BL-25 | db | Düşük | `packages/db/migrations/README.md:11-23` | Sıfır-kesinti şablonları eksik: `CREATE INDEX CONCURRENTLY IF NOT EXISTS` + yarım kalan `indisvalid=false` temizliği (kayıt CIC'den ayrı yazılır, `runner.ts:100-101`), `NOT VALID → VALIDATE → SET NOT NULL`, DDL öncesi `lock_timeout`, veri kaybettiren `down` uyarısı | read (D-06; `lock_timeout` ERTELENDİ ile birlikte) | README'ye 4 şablon + büyük tablo listesi (`issues`, `comments`, `audit_logs`, `outbox_events`) | açık |
| BL-26 | db | Düşük | `packages/db/test/integration/migration-runner.test.ts:96-111` | Gerçek 0001–0003 migration'ları için down → up round-trip testi yok (yalnızca sentetik `t1/t2` + CIC); `down` bölümleri hiç koşmadı | test; read `global-setup.ts` yalnızca up (D-07) | Aynı dosyada `orbit_test_runner`'da `migrateUp → migrateDown(3) → migrateUp` (~0,5 s) | açık |
| BL-27 | db | Düşük [karar gerekli] | `packages/db/migrations/0002_identity.sql:125,131,148,154` | FK CASCADE (`tenant_members` → `sessions`/`api_tokens`) partial index'i (`WHERE revoked_at IS NULL`) kullanamıyor → tenant-prefix taraması; üye çıkarma admin işi ama maliyet purge ertelendikçe doğrusal büyür | ölçüm: 200k oturumda RI eşdeğeri 3 864 buffer / 13,6 ms, 199 900 satır süzüldü; uygulama yolları < 0,25 ms (D-08) | Purge tasarımıyla partial'sız `(tenant_id, user_id, expires_at)` ya da kabul + ADR-0005 notu | açık |
| BL-28 | db | Düşük | `packages/db/migrations/0001_outbox.sql:31` | `outbox_events_tenant_occurred (tenant_id, occurred_at)` üretim okuyucusu yok; churn tablosunda ek yazma; retention adayı sorgu bu index'i kullanmıyor (Seq Scan) | ölçüm: `idx_scan` dev 0 / test 2–5; 300k'da 22 MB (D-09) | Retention tasarımında kaldır ya da `(occurred_at) WHERE published_at IS NOT NULL`; şimdi değişiklik yok | açık |
| BL-29 | core | Düşük (bilgi) | `packages/core/src/ids.ts:22-24,50` | `uuidv7()` 1,9 µs/op (iki `randomBytes`), her istek (`genReqId`) + her event; 1 000 rps'te ≈ 2 ms CPU/s — ihmal edilebilir; RFC 9562 Method 1 monotonluk doğru | ölçüm: 1,915 µs vs `randomUUID` 0,044 µs (3 × 200k) (D-10) | Eylem yok; gerekirse entropi havuzu — ADR notu | açık (eylem yok) |
| BL-30 | db+worker+identity | Düşük | `packages/db/src/migrations/runner.ts:19` · `apps/worker/src/events/relay.ts:26` · `packages/modules/identity/src/infrastructure/drizzle-repository.ts:25` | Advisory lock anahtarları üç pakete dağılmış (`7_265_100_001`, `7_265_100_002`, `726_510_007`), merkezi kayıt yok; çakışma yok, tipler doğru | grep (D-11) | `packages/db/src/locks.ts` sabit kayıt defteri (M1'de yeni kilit gelince) | açık |
| BL-31 | db | Orta (test boşluğu, risk Y) | `packages/db/src/testing/index.ts:48-52` | Test DB adı koruması (`DB_NAME_RE` + `_test` zorunluluğu) — dev/prod DB'yi `DROP … WITH (FORCE)`'tan koruyan **tek hat** — hiç test edilmiyor; env eksik hatası (:42-47) de test dışı | test: doğrudan test 0, yalnızca global-setup üzerinden dolaylı `[elle]` (T-01) | DB'siz 3 satırlık unit: `orbit_dev`/`orbit` → fırlatır, `orbit_test_x` → geçer, regex dışı ad → fırlatır | açık |
| BL-32 | contracts | Düşük (test boşluğu, risk O) | `packages/contracts/src/authz.ts:112-130,415-426` | `authz.ts` (~40 dışa açık şema/sabit) paket içinde **0 test**: `GrantConditionSchema` (cf:uuid regex, field ≤ 48, in 1..50/trim), `GrantConditionsSchema` max 5 + alan tekrarı refine, `GrantInput` strict, `ReplaceGrantsInput` 1000/1001, `SetRoleActorsInput` 5000/5001, `AuthzChangeSchema` 10 kolu round-trip, katalog invariantları (24 giriş; `own ⇒ scopeClass issue`) | test: yalnızca authz modül testlerinde dolaylı (payload ×4, katalog ×2) `[elle]` (T-02) | `contracts/test/unit/authz-schemas.test.ts` sınır + strict + refine + katalog invariant testleri | açık |
| BL-33 | core | Düşük (test boşluğu, risk O) | `packages/core/src/errors.ts:117-148` · `test/unit/errors.test.ts:96` | `RateLimitedError` ve `UnavailableError` (reason → mesaj, `retryAfterSeconds` 1/2 varsayılanı, override, details) core'da 0 test; `errors.test.ts:96` sürücü mesajının kopyalanmasını `toBe('boom')` ile **kilitliyor** (BL-20 ile çelişir) | test `[elle]` (T-03; BL-20/S-07 teyidi) | İki hata sınıfı için unit; BL-20 uygulanınca :96 maskeyi assert edecek şekilde güncellenir | açık |
| BL-34 | db | Düşük (test boşluğu, risk O) | `packages/db/src/schema/index.ts:5` · `schema/*.ts` (11) | Drizzle şeması ↔ migration SQL drift testi yok (`schema/index.ts:5` "CI'da, ileride"); şema dosyaları doğrudan test edilmiyor, enum/CHECK kopyaları (builtin/status/scope/method/kind) yalnızca BL-13 ile birlikte yakalanır | test `[elle]` (T-04; BL-13/A-06 teyidi) | `drizzle-kit` diff'i CI'da ya da `getTableConfig` ↔ migration metni testi (BL-13 ile aynı dosya) | açık |
| BL-35 | core | Düşük (test boşluğu, risk O) | `packages/core/src/testing/index.ts:45-54` | `readSources` (kaynak-tarama testlerinin temeli) doğrudan test edilmiyor: `.`-önek/`skipDirs` budaması, yok-kök → `[]`, `extensions`; regresyon 3 mimari testi (`no-raw-db`, `module-table-ownership`, `no-secret-log-keys`) **sessizce zayıflatır** | test `[elle]` (T-05) | tmpdir'de sabit ağaçla unit: budama, uzantı süzgeci, yok-kök | açık |
| BL-36 | db | Düşük (flaky adayı) | `packages/db/test/integration/outbox.test.ts:308-327,367-372` · `migration-runner.test.ts:22,50-120` | Dosya içi sıra bağımlılığı: outbox `before.unpublished > 0` / `count(distinct tenant_id) ≥ 2` önceki testlere dayanır, :316 `claimUnpublished(tx, 1000)` tüm tabloyu yayınlanmış işaretler; runner 7 test zincir + sabit DB adı `orbit_test_runner` + `DROP … WITH (FORCE)` — `--sequence.shuffle` ve paralel CI job'ı kırar | test `[elle]` (T-06) | Testleri kendi verisini yazan/temizleyen bloklara ayır; runner DB adına worker/run son eki | açık |
| BL-37 | contracts | Düşük (test boşluğu, risk O) | `packages/contracts/src/identity.ts:20-59,124` · `test/unit/identity-schemas.test.ts` | Sınır testleri eksik: Email 254/255, Slug 3 ve 40 (yalnızca 2/41 var), Name 100/101 + yalnız-boşluk, Description 1000/1001, `TenantSettingsSchema` strict/locale 2..16, `returnTo` 512, `SetGroupMembersInput` 10 000; `GroupInput`/`UpdateGroupInput`/`UpdateTenantInput`/`DevLoginInput`/`CreateServiceAccountInput` 0 test; `expiresAt` offset'li tarih; `ActorSchema` strict/uuid, `scopeCovers` çok elemanlı | test `[elle]` (T-07) | Sınır çiftleri (`n`/`n+1`) tablo testi; 5 şema için strict + fazladan alan 422 | açık |
| BL-38 | db | Düşük (test boşluğu, risk O) | `packages/db/src/migrations/runner.ts:98-142` · `outbox.ts:40,99,110-115` | Runner: tx-dışı yolda hata → `unlock` finally, 2 eşzamanlı `migrateUp` advisory lock çekişmesi, logger satırları test dışı. Outbox: `schemaVersion` varsayılanı 1 doğrudan assert yok, `claimUnpublished` limit < mevcut, `markPublished` kısmi id eşleşmesi | test `[elle]` (T-08/T-09; BL-24/BL-26 ile birlikte) | migration-runner.test'e çekişme + hata-yolu; outbox.test'e limit/kısmi id senaryoları | açık |
| BL-39 | contracts | Düşük [karar gerekli] | `packages/contracts/src/pagination.ts:54-57` | `pageOf(rows, 0, …)`: satır varken `nextCursor` null — HTTP'den erişilemez (`PageQuery` limit ≥ 1) ama iç çağrıda sessiz | test `[elle]` (T-10) | `limit ≥ 1` invariant'ı assert et ya da `limit = 0` davranışını belgele + test | açık |
| BL-40 | db | Düşük [karar gerekli] | `packages/db/src/migrations/parse.ts:46,77-83` | `-- transaction: maybe` gibi geçersiz değer sessizce yok sayılıyor (tx'li kabul); `TRUE` büyük harf `/i` ile geçiyor ama test yok | test `[elle]` (T-11) | Geçersiz değer → parse hatası; büyük/küçük harf testi | açık |
| BL-41 | db | Düşük [karar gerekli] | `packages/db/src/client.ts` (`ping()`) · `apps/api/src/routes/health.ts:21` | `ping()` 0 test ve repoda çağrılmıyor (health yalnızca yorumda) — ölü API ya da eksik bağlama | grep/test `[elle]` (T-12) | Health'te kullan (DB readiness) ya da sil | açık |
| BL-42 | core | Düşük [karar gerekli] | `packages/core/test/unit/algo/cursor.test.ts:40-47` · `algo/cursor.ts:86` | Property testi `unit: 'grapheme'` ile 200-grapheme parça üretirken kod `part.length` (kod birimi) sınırı uygular; fast-check v4 varsayılan `size: small` sınırı fiilen üretmiyor → sınır test edilmiyor, büyük size'da `RangeError` flake olur | test `[elle]` (T-13) | Üreteci kod-birimi sınırına bağla (`maxLength` kod birimi) ve sınır çiftini açık test et | açık |

### ERTELENDİ — ADR / M7-P4 §9 kararlı, bulgu değil (izleme)

| Kalem | Kaynak | Paket | Not |
|---|---|---|---|
| zod-openapi / OpenAPI üretimi | ADR-0004, ADR-0005 Ertelenen | contracts | — |
| Tenant silme akışı (migrator; `orbit_app` DELETE yok) | ADR-0005 Ertelenen, ADR-0002 notu | db | — |
| `outbox_events` 7 gün retention · `processed_events` retention/partition (PK'da zaman sütunu yok) | ADR-0003 Ölçek v2 | db | BL-05, BL-18, BL-28 ile birlikte tasarla; retention sorgusu bugün Parallel Seq Scan (300k, 10 523 buffer) |
| Pooler'da `set_config('statement_timeout', …, true)` + startup GUC'ların kalkması | ADR-0002 pooler notu, ADR-0005 E6 | db `tenant.ts:72` / `client.ts` | BL-06 sürücü kararıyla ilişkili |
| Dedicated DB router (`tenants.database_dsn`) | ADR-0002 karar 6 v2 | db | — |
| Cursor ters yön `dir`; `COLLATE "C"` (karar B belge notu) | ADR-0007 Açık/v2 | core `algo/cursor.ts` | — |
| `sessions.purge` sınırlı DELETE döngüsü | M7-P4 §9 | identity/worker | `sessions_by_expiry` hazır (ölçüm 2 buffer); BL-27 ile birlikte |
| migrator `lock_timeout` | M7-P4 §9 | db | BL-25 README şablonuyla birlikte |
| worker havuzu `max` yük ölçümü | M7-P4 §9 | worker | `max_connections` 100; api 10 + worker 5 → ≤ 5 çift güvenli |

### Denetlendi — uygun (kanıtla; sonraki turlarda yeniden bakılmaz)

- **Paket yönü (graf, olumlu-liste):** core → workspace 0 (runtime bağımlılığı yok, zod bile yok; pozitif 16 iç kenar) · contracts → core 9, → db/modules/apps 0 (pozitif 26) · db → core 9, → contracts/modules/apps 0 (pozitif 118) · logging → 0 (pino; core yalnızca test devDependency). `core/logger.ts` = port, `@orbit/logging` = pino adaptörü (ikilik değil). `testing/` üretimden import 0 (graf pozitif 97 / grep pozitif 14, filtre 84); derin import `@orbit/*/src` 0 (pozitif 84).
- **RLS/roller (16 tablo):** 11 tenant tablosu `ENABLE` + `FORCE` + `tenant_isolation` + GRANT birebir `rls.sql` (0001:92-99, 0002:157-190, 0003:108-141); allowlist 5 = `DEFAULT_RLS_ALLOWLIST` = ADR-0002/0003/0005 (`roles-and-rls.test.ts:101-107`); `SECURITY DEFINER`/`SET ROLE`/`row_security` migrations 0; `orbit_migrator` core/contracts/logging 0 (pozitif 25); tek sütunlu FK yalnızca global `tenants(id)`/`users(id)`, tenant tabloları arası FK bileşik; `db.tenant()` bypass rolünü reddeder (`tenant.ts:38-53`, test :193-205); `set_config(..., true)` tx-local (test :127-166); `outbox_events` istisnası ADR-0003 ile aynı (DEFAULT GUC + trigger + `GRANT SELECT, INSERT, UPDATE (published_at)`, DELETE yok; `outbox.test.ts:99-235`); global tablolarda DELETE yok; `schema_migrations` GRANT'sız; `db.(db|sql)` packages/db/src 0.
- **Client/tx:** `statement_timeout` / `idle_in_transaction_session_timeout` startup GUC + `assertSessionTimeouts` (`client.ts:83-104`; `timeouts.test.ts` 57014/25P03, ölçüm 1,5 s / 1,0 s); `prepare:false`; `.unsafe(` yalnızca migration/reset/`_test` adlı DB; `renderRlsTemplate` tanımlayıcı allowlist; `app-url.ts` hata mesajında parola yok; `db.tenant()` sarmalayıcı BEGIN + set_config + SELECT + COMMIT p50 1,52–1,62 ms (set_config'siz 0,87; ADR-0002 kabul).
- **core/algo:** `cursor.ts` HMAC-SHA256 (anahtar ≥ 32 B, imza payload'dan önce, `timingSafeEqual`, kanonik base64url ADR-0007 A7-3; property testleri; encode 2,5 µs / decode 6,1 µs); `gcra.ts` TS ↔ Lua tutarlı (`ceil` A6-3; `decide` 0,02 µs; NaN/negatif `tat` → 0); `ids.ts` CSPRNG + 12-bit sayaç; `env.ts` hata metni değer sızdırmaz; `isSecureRedisUrl` ADR-0005 E5.
- **contracts:** `.object(` 44 / `.strict()` 47 → eksik 0; `z.any/unknown/passthrough` 0 (tek `z.record` issues snapshot `attrs`, sunucu üretir); e-posta ≤ 254 ASCII lower, slug 3-40 = DB CHECK, ad ≤ 100, açıklama ≤ 1000, koşul JSONB ≤ 5 × 50 × 200, `PageQuery` limit 1..200 (vars. 50) + cursor ≤ 1024 + strict; `Actor.tenantId` ctx'ten; `scopeCovers` read < write < admin; `expiresAt` opsiyonel = plan K9.
- **Index/şema:** RLS'li tabloların tüm ikincil index'leri `tenant_id` ile başlıyor; prefix-redundant index yok; `NULLS NOT DISTINCT` yalnızca `permission_grants`; partial index 7; JSONB GIN gerekmiyor; CASCADE zinciri derinliği 1; CHECK adlandırma PG/Drizzle varsayılanı (SQLSTATE bazlı eşleme, sorun değil).
- **Test süresi (tek koşu):** core 141 test 0,56–0,62 s · db unit 46 test 0,29 s (`no-raw-db` 19 ms, `module-table-ownership` 4 ms) · contracts 24 test 0,44 s · logging 23 test 0,33 s · **db test:int 46 test 4,70 s** (timeouts 2,5 s tasarım gereği). Unit'e sızan DB/Redis yok.
- **Bağımlılıklar:** core 0 runtime; contracts `zod ^4.6.4`; db `drizzle-orm ^0.45.2`, `postgres ^3.4.9`; logging `pino ^10.3.1`. `pnpm audit` bu turda koşturulmadı (ana ajan notu — tur 4'te).

### Test envanteri (test-architect, envanter modu)

Coverage aracı yok (`@vitest/coverage-v8` kurulu değil) → tüm dal analizi `[elle]` (Read). Unit koşuları
yeşil: core 141 · contracts 24 · db 46 · logging 23; `test:int` bu turda koşulmadı (db-specialist
ölçtü: 46 test 4,70 s).

**Özet:** `kaynak 46 dosya (43 TS + 3 SQL) · doğrudan testli 23 · eksik dal ≈ 95 [elle] (Y 2 / O ≈ 55 /
D ≈ 38) · reviewer bulgusu için test var 0 · kısmen 3 (BL-08 probe tarafı, BL-20 HTTP tarafı, BL-23
withTenant tarafı) · yok 13 · test beklenmez 2 (BL-05, BL-17)`.

| Paket · dosya | Dışa açık | Testli | Test dosyası · tür | Eksik dallar (kısa) | Risk |
|---|---|---|---|---|---|
| core · algo/cursor.ts | 6 + 6 tip | 6 | `algo/cursor.test.ts:49-232` unit+property | decode non-string girdi (:187), encode non-string tenantId/sort (:161,165); property üst sınır grapheme ↔ kod birimi (BL-42) | D |
| core · algo/gcra.ts | 4 | 4 | `algo/gcra.test.ts:63-298` unit+property | `tat=+Infinity` (:72), `nowMs` NaN/kesirli | D |
| core · clock.ts | 3 | 3 | `clock.test.ts:5-58` unit | `set()` geçersiz tarih (:26), `advance(NaN)` | D |
| core · env.ts | 3 | 2 | `env.test.ts:11-75` unit (gerçek FS) | `fileName` seçeneği (:41), kök-durma dalı (:55), `REDIS_INSECURE_MESSAGE` | D |
| core · errors.ts | 11 | 8 | `errors.test.ts:15-105` unit | `RateLimitedError`/`UnavailableError` 0 test; `toJSON` 5xx maskesi (BL-20, BL-33) | O |
| core · events.ts | 8 | 8 | `events.test.ts:14-81` unit | aggregateId non-string (:86), consumer adı 100/101 (:60), eventTypes dizi-olmayan (:116) | D |
| core · ids.ts | 5 | 5 | `ids.test.ts:7-79` unit | `uuidv7(NaN/negatif)` (:36), nil-UUID / sürüm reddi (:13) | D |
| core · index.ts | re-export | dolaylı | — | gcra alias'ları (`gcraDecide` …, :52-59) hiçbir test import etmiyor | D |
| core · logger.ts | 1 | 0 | — | no-op sabit; typecheck yeter | D |
| core · result.ts | 12 | 12 | `result.test.ts:22-116` unit | `unwrap(err(new RangeError))` düz-Error dalı (:49), `fromPromise` non-Error reject | D |
| core · testing/index.ts | 3 | 0 doğrudan | dolaylı: 3 kaynak-tarama testi | `readSources` budama/yok-kök/uzantı (BL-35) | O |
| contracts · authz.ts | ~40 | 0 (paket içi) | dolaylı: authz modül testleri | tüm şema sınırları + katalog invariantları (BL-32) | O |
| contracts · http.ts | 6 sabit | 0 | — | tel adları snapshot adayı | D |
| contracts · identity.ts | 25 | 8 | `identity-schemas.test.ts:31-100` unit | `avatarUrl` (BL-07); sınır çiftleri ve 5 şema 0 test (BL-37) | O |
| contracts · pagination.ts | 7 | 7 | `pagination.test.ts:18-112` unit | `pageOf(rows, 0)` (BL-39) | D |
| contracts · request-context.ts | 7 | 1 | `identity-schemas.test.ts:102-108` | `ActorSchema` strict/uuid (:26-32); `scopeCovers` çok elemanlı (:55) | D |
| contracts · validation.ts | 2 | 2 | `identity-schemas.test.ts:16-28` | dizi indeksli yol `a.0.b` (:20), özel `message` | D |
| db · app-url.ts | 5 | 5 | `app-url.test.ts:5-36` unit | — | D |
| db · cli/{check-rls,migrate,reset}.ts | script | 0 | — | reset koruması (BL-22), `migrate.ts:19` `parseInt` NaN, :30 bilinmeyen komut | O |
| db · cli/shared.ts | 6 | 0 | — | `migratorUrl` "DATABASE_URL'e düşmez" invariantı (:15-25), `appUrl` (:28-34) | D |
| db · client.ts | 4 | 3 | `timeouts.test.ts:38-115` int | `parseGucMs` `h`/`d`/boşluk (:112-122; 5/8 birim), `ping()` (BL-41), `close()` | D |
| db · migrations/parse.ts | 8 | 8 | `migrations-parse.test.ts:29-170` unit | `TRUE` büyük harf, `maybe` sessiz (BL-40), `planUp target < maxApplied`, pad ≥ 10000 | D |
| db · migrations/runner.ts | 7 | 5 | `migration-runner.test.ts:50-120` int | hata → unlock finally (:98-104), eşzamanlı lock, gerçek down (BL-26), `max:1` (BL-24), `describe()` (BL-14), logger satırları (BL-38) | O |
| db · outbox.ts | 6 | 6 | `outbox.test.ts:56-372` int | `schemaVersion` varsayılanı, `claimUnpublished` limit < mevcut, `markPublished` kısmi id (BL-38); BL-18, BL-19 | O |
| db · paths.ts | 1 | dolaylı | `global-setup.ts:8` | — | D |
| db · rls.ts | 9 | 6 | `roles-and-rls.test.ts:93-189` int | `normalizeAllowlist` dizi biçimi (:82-84), `schema` seçeneği (:107), policy gövdesi tüm tablolar (BL-08) | O |
| db · schema/*.ts (11) | 11 tablo | 0 doğrudan | dolaylı: int testleri | şema ↔ migration drift (BL-34), üç kopya (BL-13) | O |
| db · tenant.ts | 4 | 4 | `tenant-isolation.test.ts:30-206` int | rol kontrolü "havuz başına tek sorgu" (:26,38-53) ve başarısız kontrolün cache'lenmemesi (:49-50) assert yok; `config` geçişi (:74); BL-23 | O |
| db · testing/index.ts | 7 | 0 doğrudan | dolaylı: tüm int global-setup | `_test` adı + `DB_NAME_RE` koruması (BL-31); env eksik hatası (:42-47) | **Y** |
| db · migrations 0001–0003 | 16 tablo, 1 trigger | up: global-setup; trigger 5/5 dal `outbox.test.ts:99-235`; GRANT :176-218; RLS `roles-and-rls:117-149` | int | `-- down` hiç koşmadı (BL-26); 0002 CHECK'ler ve bileşik-FK çapraz tenant reddi db paketinde yok (modül testlerinde 23503 ×3, 23505 ×4); 0003 RESTRICT + NULLS NOT DISTINCT (modülde 2 ref.); 54000 (BL-03) 0 ref. | O |
| logging · src/index.ts | 7 | 7 | `redact.test.ts:38-158` unit; `no-secret-log-keys.test.ts:32-51` kaynak-tarama | Drizzle sarmalı (BL-01), son-ek/büyük-harf anahtarlar (BL-21), 3+ seviye derinlik assert yok, "cause zinciri metne düzleşir" iddiası (`index.ts:37`) assert yok | O |

**Reviewer bulgularının test karşılığı** (bugün yakalayan test var mı?):

| Bulgu | Bugün | Önerilen test · beklenen renk |
|---|---|---|
| BL-01 | yok — `redact.test.ts:77-97` üst düzey PostgresError; `apps/api/test/unit/request-logging.test.ts:63-72` düz nesne | logging unit "DrizzleQueryError sarmalı loglanınca bağlı değerler message/stack/params'ta yok" · **KIRMIZI** |
| BL-07 | yok — `avatarUrl` yalnızca fixture `null` | contracts unit "avatarUrl yalnızca http(s); javascript:/data:/file: 422" · **KIRMIZI** |
| BL-08 | kısmen — `roles-and-rls.test.ts:82-90` yalnızca probe qual/with_check; :117-138 diğer tablolar ad ile | db int "her RLS'li tabloda qual + with_check gövdesi rls.sql ile birebir (pg_policies)" · yeşil beklenir; kalıcı koruma rls.ts'de |
| BL-18 | yok — `:141-149` yalnızca global tablolar | db int "orbit_app processed_events'te UPDATE/DELETE hakkı taşımaz (`has_table_privilege`)" · **KIRMIZI** (migration kararı) |
| BL-19 | yok — `outbox.test.ts:232-234` sahibi NULL'a çekiyor, `orbit_app` için assert yok | db int "orbit_app published_at'i NULL'a geri çekemez" · **KIRMIZI** (trigger = migration) |
| BL-10 | yok | kaynak-tarama "outboxEvents/processedEvents yalnızca db/src/outbox.ts" (0 ihlal · pozitif 4) + "`set_config('app.tenant_id'` db dışında yok" (0 · pozitif 2) · yeşil koruma |
| BL-20 | core'da yok; `errors.test.ts:96` kopyayı kilitliyor; HTTP maskesi `error-mapper.test.ts:116` | core unit "InternalError/UnavailableError.toJSON mesajı maskeler" [karar gerekli] |
| BL-21 | yok — `no-secret-log-keys.test.ts:17` tam anahtar; doğrulandı: `sessionSecret`, `apiToken`, `secretHash`, `Authorization` eşleşmiyor | logging unit "son-ek/büyük-harf sır anahtarları sansürlenir ve tarama yakalar" · **KIRMIZI** |
| BL-22 | yok — `reset.ts` script gövdesi, export yok | db unit `assertResetAllowed(env)` çıkarımı [karar gerekli: refactor ya da spawn testi] |
| BL-23 | withTenant tarafı var (`tenant-isolation.test.ts:193-205`); boot tarafı yok (apps turu) | db int "başarısız rol kontrolü cache'lenmez" (:49-50); boot testi tur 4 |
| BL-02 | yok — `interface OutboxPort` iki modülde | kaynak-tarama "modüller OutboxPort tanımlamaz, core'dan import eder" · **KIRMIZI** (önce taşıma) |
| BL-11 | yok — `tx.(select|…)(` application/http/events/domain'de 0 (pozitif infrastructure 2) | kaynak-tarama "tx sorgu çağrıları yalnızca infrastructure'da" · yeşil koruma |
| BL-13 | yok | contracts/db unit "GRANTEE_TYPES ↔ CHECK ↔ 0003:73; SLUG_RE ↔ tenants.ts:22 ↔ 0002:22; enum kümeleri aynı" · yeşil beklenir |
| BL-03 | yok — 54000 repoda 0 referans | authz/db int "sözleşme sınırındaki koşul btree 2 704 B'yi aşınca 54000 → 500" · **KIRMIZI** (index tasarımı) |
| BL-24 | yok — `max:1` üç yerde örtük | db int "max:2 havuzla non-tx migration lock/unsafe/unlock aynı bağlantıda" [karar gerekli] |
| BL-26 | yok — sentetik `t1/t2` | db int "gerçek 0001–0003 down(3) → up; `schema_migrations` 0 → 3; RLS kapsamı ihlalsiz" · yeşil beklenir |

**Yavaş/flaky adayları (kalıp; süre yeniden ölçülmedi):** BL-36 (outbox/runner sıra bağımlılığı, sabit DB
adı); `timeouts.test.ts:69-105` gerçek bekleme 1,0 + 1,5 s ve dört kabul edilen hata kodu (bilinçli,
belgeli); `roles-and-rls.test.ts:151-182` paylaşımlı `orbit_test`'te geçici tablo (paket DB adları
ayrı → çakışma yok); `clock.test.ts:5-16` gerçek saat (NTP geri düzeltmesinde nadir flake, kabul);
`env.test.ts:14-22` gerçek FS + `process.env` (temizlik var, anahtarlar tekil); `cursor.test.ts:40-47`
(BL-42); `redact.test.ts` deterministik.

### Tur özeti

**Sayım:** 42 bulgu (reviewer 30 + test envanteri 12; BL-17 aynı gün kapatıldı → 41 açık) · tek eksende **Yüksek 0 · Orta 7
(BL-01…06, BL-31) · Düşük 35** · `[karar gerekli]` 11 · ERTELENDİ 9 (izleme, bulgu değil). Ajan
etiketleriyle: HIGH 1 · MAJOR 1 · Orta 4 · MEDIUM 2 · MINOR 9 · LOW 7 · Düşük 7 · test boşluğu 12.
Kapılar: arch GEÇTİ · security **DURDU** (BL-01) · db GEÇTİ → **tur KAPI: DURDU**. Reviewer
bulgularının hiçbiri için bugün kırmızıya dönecek test yok (0/16; 3 kısmen).

**En riskli 3:**
1. **BL-01** — üretimde *normal* bir yol (57014 zaman aşımı → 503, bağlantı kopması, beklenmeyen kısıt)
   her seferinde bağlı parametreleri (oturum/token secret hash'i, e-posta, IP, OIDC subject) JSON loga
   üç kez yazar; E4 redaction bu sınıfı kapatmıyor. Tek dosyalık düzeltme (`serializeError`), test
   kırmızıdan yeşile — ilk PR.
2. **BL-03** — sözleşmenin *geçerli* saydığı bir grant koşulu (5 × 50 × 200) DB'de 54000 ile patlar ve
   eşlenmediği için 500 döner: kullanıcıya görünür doğruluk hatası, veri bağımlı (küçük koşullar geçer,
   büyükler geçmez) → ancak ölçekte ortaya çıkar. Migration `0004` (hash sütunu) ya da sözleşme daraltma
   kararı gerekli.
3. **BL-08** — tenant izolasyonu ürünün en yüksek etkili güvenlik özelliği; onu ileri migration'larda
   koruyan mekanik kapı (`db:check-rls`) policy'yi yalnızca *adıyla* doğruluyor. Bugün 11/11 tablo
   doğru; risk gelecekteki ilk elle yazılmış hatalı policy'nin CI'dan geçmesi. Ucuz düzeltme (3 sütun +
   negatif test).

Hemen arkasında: **BL-05** (outbox churn — relay yükü altında partial index/heap şişmesi, ölçüldü) ve
**BL-31** (`_test` DB adı koruması testsiz — dev veritabanını `DROP`'tan koruyan tek satır).

**Reviewer'ların birbirini teyit ettiği bulgular:**
- **BL-10** — architect (A-03) ve security (S-06) bağımsız olarak aynı iki kaynak-tarama boşluğunu
  buldu (`module-table-ownership` outbox tablolarını/`packages/db`'yi kapsamıyor; `no-raw-db`
  `set_config('app.tenant_id')` yazımını yakalamıyor); test-architect "bugün yakalayan test yok" ile
  üçledi.
- **BL-14** — architect (A-07) `runner.describe()` ölü kod + vitest ad çakışması; db-specialist hot
  path analizinde aynı sonuca bağımsız ulaştı (62 fan-in = tamamı vitest `describe`, gerçek 0).
- **BL-01 / BL-20** — security (S-01, S-07) log sızıntısı ve `toAppError` mesaj kopyası; test-architect
  `drizzle-orm/errors.js` biçimini bağımsız doğruladı ve `errors.test.ts:96`'nın kopyalama davranışını
  kilitlediğini gösterdi (BL-33); ana ajan sürücü/serializer kaynağını yeniden okudu.
- **BL-13 / BL-34** — architect (A-06) contracts ↔ Drizzle CHECK ↔ migration üç kopya; test-architect
  şema ↔ migration drift testinin de olmadığını ekledi.
- **BL-11** — architect (A-04) `TenantTx` sızıntısı için önerdiği kaynak-tarama testini test-architect
  bağımsız grep'le doğruladı (application'da SQL çağrısı 0, infrastructure'da pozitif 2).
- **BL-24 / BL-26** — db-specialist (D-05, D-07) runner `max:1` örtük değişmezi ve gerçek `down`'un hiç
  koşmaması; test-architect aynı satırları eksik dal olarak listeledi.
- **BL-17** — architect (A-10) CBM `NOT` tuzağı; ana ajan sorguyu yeniden çalıştırıp doğruladı (0 vs 9).
- **Çelişen yönler (birlikte karar):** BL-04 (db: joker redact yollarını azalt) ↔ BL-01/BL-21 (security:
  redaction kapsamını genişlet). Ortak çözüm ikisini de sağlar: `*.*.k` yollarını kaldırıp iç içe
  sırları ve Drizzle `params`'ı `err` serializer'ında tek geçişte maskelemek (yalnızca hata satırlarında
  maliyet) — security onayıyla.

**Sonraki turlar:** 2/4 `packages/modules/identity` · 3/4 `packages/modules/authz` · 4/4 `apps/api` +
`apps/worker` (+ `pnpm audit`, BL-01 sink'leri `error-mapper.ts:31,64` ve consumer-runner, BL-23 boot
denetimi). BL-17 protokol düzeltmesi 2. turdan önce yapılmalı (şablon 4.3/4.4 modül turlarında
kullanılacak). _(BL-17 aynı gün kapatıldı — `dbd85ec`.)_

---

## Tur 2/4 — `packages/modules/identity` (2026-09-19)

Kapsam: 57 dosya (graf `File` düğümleri; `get_architecture(path=identity)`: 578 düğüm / 2114 kenar /
375 IMPORTS). Tur 1 çapraz bulguları yeniden açılmadı; ilgili yerde "bkz. BL-xx".
Kapılar: architect-reviewer **GEÇTİ** (BLOCKER 0 · MAJOR 4 · MINOR 11) · security-auditor **DURDU**
(CRITICAL 0 · HIGH 1 · MEDIUM 3 · LOW 8 · ERTELENDİ 8) · db-specialist **GEÇTİ** (Yüksek 0 · Orta 6 ·
Düşük 6 · ERTELENDİ 5). **Tur kararı: KAPI DURDU (kaynak: security-auditor, 1 HIGH — BL-43).**

Ortam (ölçümler): tek tenant 50k üye / 200k oturum / 20k token / 50k grup üyeliği (`orbit_test_identity`,
`orbit_app`; test:int ile DB yeniden yaratıldı); 19 EXPLAIN + 5 rollback-tx UPDATE/DELETE + pgbench 11
senaryo × 3 koşu (konteyner içi Unix soket; host TCP'de RTT'ye ≈ 0,30 ms eklenir). Okunan kararlar:
ADR-0005 (1–10, E1–E6, Ertelenen), M7-identity.plan.md K1–K17, §6.2–6.4, §7.3, §9.2, §13; ADR-0002
§Olumsuz "repository kuralı (M1+)".

### Bulgular

| ID | paket | ciddiyet | dosya:satır | bulgu | kanıt (graf/grep/test) | öneri | durum |
|---|---|---|---|---|---|---|---|
| BL-43 | identity | HIGH (Orta) | `packages/modules/identity/src/domain/return-to.ts:14-16` · `src/http/routes.ts:156` | **Açık yönlendirme (CWE-601):** `returnTo=/..//evil.example` (ve `/.//`, `/%2e%2e//`, `/a/..//`) ham ön kontrolleri geçer; WHATWG nokta-segment normalizasyonu pathname'i `//evil.example` yapar, origin kontrolü GEÇER, `sanitizeReturnTo` bunu döner; `joinWebUrl` göreli çözer → login callback'i `https://evil.example/`'a 302. Kurban gerçek IdP'de giriş yapar, `orbit_sid` kurulur, saldırgan sayfasına düşer | read + WHATWG path state; **ana ajan Node'da yeniden üretti**: 4 payload → `sameOrigin: true`, `pathname: //evil.example`, `joined: https://evil.example/`; test: `domain.test.ts:270-281` yalnızca ham `//`/`/\`/mutlak URL (S-01) | `sanitizeReturnTo`: origin kontrolünden sonra `pathname.startsWith('//') → '/'`; `joinWebUrl` origin sabit (yalnızca pathname/search/hash kopyala) + son origin kontrolü; 4 tablo satırı + int test "callback 302 origin === WEB_URL" | açık |
| BL-44 | identity+contracts | MAJOR / MEDIUM (teyit ×2) | `src/infrastructure/openid-client-adapter.ts:100-118` · `src/application/auth/finalize-login.ts:97-98,230-233` | IdP claim'leri dış girdi olarak doğrulanmıyor: `picture` string olduğu sürece `users.avatar_url`'e (protokol/uzunluk/şema yok — `javascript:`/`data:`/MB'lık dize), `name` `slice(0,100)` ile (NameSchema `\p{Cc}` kuralı yok). `UpdateProfileInput` şeması yalnızca `PATCH /me` yolunda; IdP yolu **atlıyor** (BL-07'nin cevabı) | read: `toLoginClaims` string-check, `patch.avatarUrl = claims.avatarUrl`; kolon `users.ts:24` `text`; grep test `picture` → yalnızca `null` fixture (A-01 + S-02) | contracts'ta `AvatarUrlSchema` (`z.url({protocol:/^https?$/}).max(2048)`) + `LoginClaimsInput` (name/avatar `.catch(null)`); adaptör sınırda `parse`; `finalize-login` slice'sız. BL-07 ile tek PR; unit + mock IdP int test (`picture: 'javascript:alert(1)'` → NULL) | açık |
| BL-45 | identity+api | MAJOR (Orta) | `src/index.ts:105` · `apps/api/src/cli/seed.ts:22,37-41,58-62` · `src/http/routes.ts:100,119,151,159` | `IdentityModule.deps` public: seed `deps.repo.members.update(tx, alice, {status:'active', joinedAt…})` ×2 — komut, `assertTransition`, `tenant_member.updated` event'i yok (authz cache-invalidator görmez); http `const { deps } = identity` ile `clock/webUrl/devLoginEnabled`'a uzanıyor; `routes.ts:30` barrel'a tip döngüsü | grep: `\.deps\.(repo|outbox)\b` apps/** 2; read (A-02) | `deps`'i dışa açma; `activateMember` komutu (seed + PATCH tek yol; BL-62 ile); http'ye `IdentityRoutesOptions {clock, webUrl, devLoginEnabled}`; kaynak-tarama: `\.deps\.(repo|outbox)\b` yalnızca modül içi + test | açık |
| BL-46 | identity | MAJOR (Orta) | `src/application/auth/finalize-login.ts:29-218,221-274` · `src/application/api-tokens.ts:33-116` | Anemic domain: `finalizeLogin` 190 satır — oturum tahliye (`:164-172`), üyelik kapısı `suspended/invited` (`:126-152`), K15 e-posta değişimi (`:234-252`), profil senkronu inline; `createApiToken` 83 satır — expiry penceresi/≤ 50 limiti/hedef kuralları inline `ValidationError`. Karşı emsal: `groups.ts` domain `assertGroupCapacity` çağırıyor | read; graf: `finalizeLogin` callee 15 (A-03) | domain `sessionsToEvict`, `loginGate`, `assertTokenExpiry/Capacity` (+ `domain/api-token.ts`, BL-59); handler orkestrasyon (~80 / ~40 satır) | açık |
| BL-47 | identity | MAJOR (Orta) | `src/testing/in-memory.ts:334-342,305-311,136-141,182-186,349-352,423-426` ↔ `src/infrastructure/drizzle-repository.ts:439-460,411-418,212-228,267-273,472-478,553-559` | LSP: fake ile Drizzle farklı sözleşme — `groups.addMembers` FK: Drizzle 23503 → `ValidationError` (422), fake → `ConflictError` (409); tekrar ekleme: Drizzle 23505 → 409, fake sessiz `set`; `groups.update` rename tekilliği (`groups_name`) fake'te yok; `members/sessions/apiTokens.insert` FK fake'te fırlatmaz. Unit testler yarış/kısıt yollarında yalancı | read (A-04) | Fake'i hizala; iki implementasyona ortak sözleşme testi (`describe.each([drizzle, in-memory])`) | açık |
| BL-48 | identity+db | Orta [karar gerekli] | `src/infrastructure/drizzle-repository.ts:600-607` · `src/application/api-tokens.ts:149` · `packages/db/migrations/0002_identity.sql:154` | `apiTokens.listForUser` `revoked_at` süzgeci yok → partial `api_tokens_by_user (… WHERE revoked_at IS NULL)` kullanılamaz, **tenant-geneli Seq Scan**; iptal edilenler hiç silinmediği için liste sınırsız (ADR-0007 "≤ 50" yalnızca aktifler için doğru) | ölçüm: Seq Scan 607 buffer / 1,9 ms, Rows Removed 19 800, 200 satır (150 iptal); `revoked_at IS NULL` ile Index Scan 9 buffer / 0,07 ms; pgbench 3,0 → 0,9 ms (D-01) | DTO iptal edilenleri göstermiyorsa `revoked_at IS NULL` ekle (migration yok); geçmiş gerekiyorsa `(tenant_id,user_id,created_at DESC)` + keyset + retention | açık |
| BL-49 | identity+db | Orta [karar gerekli] | `src/infrastructure/drizzle-repository.ts:538-549` · `src/jobs/purge-sessions.ts:26-28` · `0002_identity.sql:133` | `sessions.purge` `expires_at < $1 OR (revoked_at IS NOT NULL AND revoked_at < $1)` — `revoked_at` dalında index yok → `sessions_by_expiry` ("-- purge job") **hiç kullanılmıyor**, tenant başına tüm tablo Seq Scan → job O(tenant × tablo); `.returning({id})` yalnızca saymak için tüm id'leri taşır | ölçüm: 6 670 satır DELETE Seq Scan 23 569 buffer / 119,7 ms; yalnız `expires_at` dalı Index Scan 2,97 ms; revoked-dalı-yalnız satır %1,7 (D-02; M7-P4 ERTELENDİ "sınırlı DELETE döngüsü" ile aynı PR) | Yalnız `expires_at < before` sil (iptal ≤ 30 g gecikir) **ya da** iki DELETE + `sessions_by_revoked (tenant_id, revoked_at) WHERE revoked_at IS NOT NULL` (`0004`, büyük tabloda CIC); sayı sürücü `count`'undan | açık |
| BL-50 | db | Orta | `0002_identity.sql:112-154` · `drizzle-repository.ts:500-505,581-591,506-523` | `sessions`/`api_tokens` fillfactor 100 + autovacuum varsayılan → `touch`/`revoke` güncellemeleri HOT değil (4 index girdisi + ölü tuple); index toplamı heap'i aşıyor. BL-05 (outbox) ile aynı kalıp | ölçüm (rollback tx, `pg_stat_xact_user_tables`): sessions.touch 5 001 upd → **2 HOT**; api_tokens.touch 2 000 → 3 HOT; revoke 7 001 → 2 HOT; index 59 MB > heap 54 MB @200k (D-03) | `0004_identity_churn_reloptions`: `sessions SET (fillfactor=90, autovacuum_vacuum_scale_factor=0.02, autovacuum_analyze_scale_factor=0.05)`, `api_tokens SET (fillfactor=90)`; down `RESET` | açık |
| BL-51 | identity | Orta | `src/application/groups.ts:79,153,233-235,249-250` · `drizzle-repository.ts:423-430` | `getGroup`/`updateGroup`/`addGroupMember`/`removeGroupMember` sayım ve `includes` için ≤ 10 000 uuid'lik `memberIds` çekiyor (~400 KB @10k yalnızca `.length` için) | ölçüm: 5k üye `memberIds` pgbench 3,3 ms vs `count(*)` 1,1 ms (3×), soğuk 10,7 ms (D-04) | repo `groups.memberCount` (count(*), index-only) + `groups.isMember` (PK); `memberIds` yalnızca `group.deleted` event'i (cap 500) | açık |
| BL-52 | identity (→ tur 3 authz) | Orta [kalıp] | `src/application/read-port.ts:10-20` · `packages/modules/authz/src/application/project-authz.commands.ts:59-63` | `IdentityReadPort` toplu üyelik sunmuyor → authz `assertActorsExist` aktör başına RTT (`SetRoleActorsInput` ≤ 5 000); `getMembership` → `members.find` gereksiz users join | ölçüm: N=50 ardışık `members.find` 17,1–17,7 ms vs tek `user_id = ANY($1)` 1,43 ms (12×) → 5k aktör ≈ 1,7–3 s tek tx; grep 2 çağıran (D-05) | port'a `getMemberships(tx, ids) → Map` (tenant_members ANY, join yok) + `groupsExist(tx, ids)`; authz tur 3'te kullanır | açık |
| BL-53 | identity | Orta [karar gerekli] | `drizzle-repository.ts:359` | `groups.list` satır başına `(SELECT count(*) FROM group_members …)` → sayfa maliyeti ∝ Σ üye (51 grup × 10k ≈ 90 ms) | ölçüm: 10 grup × 5k: SubPlan loops=10, 773 buffer, 8,5–9,5 ms sıcak / 87 ms soğuk; LEFT JOIN alternatifi 38 ms (D-06) | `memberCount`'u liste DTO'sundan çıkar (detayda count) **ya da** denormalize sayaç (CASCADE drift riski) **ya da** kabul + not | açık |
| BL-54 | identity | MEDIUM [karar gerekli] | `drizzle-repository.ts:263,349,414,420,446,492,497,504,510,573,578,587,596` + liste/count sorguları | Repository tenant tablolarında açık `tenant_id` WHERE yok (`sessions.findForAuth` yalnızca `secret_hash`); izolasyon **tek hat RLS**; ADR-0002 §Olumsuz "repository kuralı" M1+ için konmuş, identity öncesinde yazıldı → retrofit kararı. Bugün cross-tenant yol yok (RLS FORCE, test yeşil); BL-08 ile birleşince ileri hatalı policy sessizce açar | graf: `search_code('\.where\(eq\(…\.id,')` 10 eşleşme (6 tenant tablosu, 0 `and(tenantId)`); test: yalnızca RLS izolasyonu `identity.test.ts:64-90` (S-03) | `findForAuth`'lardan başlayarak `and(eq(t.tenantId, ctx))`; BL-11 brand'ı (`TenantTx{tenantId}`) taşıyıcı; kaynak-tarama: infrastructure `where(` içinde `tenantId` zorunlu (global tablolar allowlist) | açık |
| BL-55 | identity | MEDIUM [karar gerekli] | `src/application/members.ts:48-67,114` · `src/application/dto.ts:29-31` | Davet: `users.findByEmail` global → yanıt ve `GET /members` `invited` satırı başka tenant'taki kullanıcının **gerçek ad/avatar/id**'sini döner; admin `POST /members/invite {email, name:'zzz'}` ile hesap varlığı kehaneti + PII | read; test `commands.test.ts:8` yalnızca yeni kullanıcı (S-04) | `invited` durumunda profil placeholder (ad = e-posta yerel kısmı, avatar null) ya da davet yanıtı `{userId, status}`; unit test | açık |
| BL-56 | identity+authz+api | MINOR / Düşük (teyit ×2) | `identity/src/infrastructure/pg-errors.ts:1-55` · `authz/src/infrastructure/pg-errors.ts:23-25,44-49` · `apps/api/src/plugins/infra-errors.ts:22-29` | SQLSTATE → AppError eşlemesi üç kopya; authz kopyası `foreignKeyAsConflict` ile **çoktan ayrıştı**; 23514 tanımlı ama eşlenmiyor (bugün erişilemez); `members.delete`/`groups.removeMembers` sarılmamış (BL-77) | read + diff (A-05 + D-12); BL-02 ile aynı sınıf | `@orbit/db` `pg-errors.ts` tek kaynak (`pgErrorCode`, `translatePgErrors(fn, mapping)`); `infra-errors.ts` aynı yardımcıyı kullanır; 23514 → 422 | açık |
| BL-57 | identity | MINOR | `drizzle-repository.ts:151-623` · `src/application/ports.ts:102-218` | 626 satır / 6 aggregate tek repository; ~40 metotlu tek arayüz; her handler `IdentityDeps.repo` bütününü alır (ISP) | read; ownership testi dizin bazlı → bölme kırmaz (A-06) | `infrastructure/drizzle/{tenants,users,members,groups,sessions,api-tokens}.ts` + birleştirici; aggregate başına port tipi | açık |
| BL-58 | identity | MINOR | `src/http/routes.ts:95-393,30` | 394 satır, 6 kaynak grubu; `import type { IdentityModule } from '../index.js'` iç katman → barrel tip döngüsü | read (A-07) | `http/{auth,me,tenant,members,groups,service-accounts}.routes.ts` + `http/shared.ts`; dar `IdentityRoutesOptions` tipi (BL-45) | açık |
| BL-59 | identity | MINOR | `src/application/tenants.ts:191-202` · `src/domain/group.ts:10` | `memberUpdatedPayload` tenants'ta (members/finalize-login kullanıyor); `API_TOKEN_LIMIT_PER_USER` `group.ts`'te | read (A-08) | `application/events.ts`; `domain/api-token.ts` (BL-46 ile) | açık |
| BL-60 | identity+api | MINOR | `src/application/pagination.ts:38` · `src/domain/session.ts:18` · `src/jobs/purge-sessions.ts:6,22` · `apps/api/src/identity.ts:17` · `users.ts:94` · `finalize-login.ts:183` · `tenants.ts:182` · `dev-login.ts:41` | Tekrar/sihirli değer ×7: `UUID_RE` kopyası (core `isUuid` var), `DAY_MS` ×3, purge retention `30 * DAY_MS` `SessionPolicy` dışında, `limit: 20`, `slice(0, 512)`, `trim().toLowerCase()` (`normalizeSlug` var), `toLowerCase()` (`normalizeEmail` var) | grep/read (A-09) | `isUuid`; adlandırılmış sabitler; `purgeRetentionMs` `SessionPolicy`'ye; normalize fonksiyonları | açık |
| BL-61 | identity | MINOR | `src/application/groups.ts:72-78` · `src/application/tenants.ts:142-148` | `changes[]` diff kalıbı iki komutta elle (6 satır ×2); domain'de `profileChanges` emsali var | read (A-10) | `fieldChanges(current, patch, fields)` domain/core; üç update komutu kullanır | açık |
| BL-62 | identity+contracts | MINOR | `src/domain/membership.ts:18-22` · `src/application/members.ts:134-158` · `contracts/identity.ts:102` | Admin `PATCH /members/:id {status:'active'}` davetliyi `joinedAt` yazmadan aktifleştiriyor; plan §6.3 invited→active yalnızca login/dev-login | read (A-11) | `updateMember`'da reddet **ya da** `activateMember` tek yol + `joinedAt` (BL-45); karar plan sahibinin | açık |
| BL-63 | identity | MINOR | `src/application/service-accounts.ts:66-79` · `src/application/auth/complete-login.ts:31-45,59` · `docs/modules/M7-identity.plan.md:379` | Event dürüstlüğü: servis hesabı `tenant_member.updated` uydurma `previous:{status:'invited'}` (+ `invitedAt/invitedBy`); `auth.login_failed` yalnızca `finalizeLogin` redlerinde — `FLOW_INVALID`/`TENANT_NOT_FOUND`/`IDP_ERROR` event'siz (plan §8 `FLOW_INVALID`'i listeler); `IDENTITY_EVENTS` 16 ↔ `docs/events.md` uyumlu | read; `docs/events.md:75` (A-12) | `previous: null` (tip nullable) ya da `tenant_member.created`; tenant bilinen red dallarında yayınla ya da `docs/events.md` notu | açık |
| BL-64 | identity | MINOR / LOW (teyit ×2) | `src/application/auth/sessions.ts:63-75` · `src/index.ts:115` | `revokeAllSessionsOf` public API'de yetki denetimsiz ("Yönetici" yorumu, `assertTenantAdmin` yok; plan §7.3 sahibi/tenant admin); çağıran 0 → latent BOLA | graf: `trace_path` inbound 0 (include_tests); search_code yalnızca bağlama (A-13 + S-07) | `assertTenantAdmin(ctx)` + route (`DELETE /members/:userId/sessions`) ya da API'den kaldır; unit test | açık |
| BL-65 | identity+authz | MINOR [karar gerekli] | `src/index.ts:91-92` (authz `index.ts:58-59` aynı) · `src/domain/credentials.ts:25-32` | Modül fabrikası varsayılan somut adaptör kuruyor (`createDrizzleIdentityRepository()`, `createOutboxAdapter(clock)`) — "somut adaptör yalnızca composition root" ile çelişir (plan §10 bilinçli); domain `randomBytes` deterministik değil (`Clock` inject, `SecretGen` değil) | read; plan §4/§10 (A-14) | ADR-0001'e "deps fabrikası varsayılanı modül index'inde" notu **ya da** zorunlu enjeksiyon; `SecretGen`/`IdGen` port'u tek karar | açık |
| BL-66 | identity | MINOR | `drizzle-repository.ts:42-43,115,243,448,625` | DB satırı → domain cast'leri doğrulamasız (`row.settings as Tenant['settings']` — `TenantSettingsSchema` var; `row.scopes as TokenScope[]`; `row as IdentityLink`); `addMembers` grup yoksa sessiz `return`; ölü `export type { TenantTx }` | graf: cast taraması (A-15) | `TenantSettingsSchema.safeParse(...).data ?? {}`; `TokenScopeSchema.array()`; `NotFoundError` ya da `currentTenantId(tx)`; 625 sil | açık |
| BL-67 | identity | LOW | `src/domain/return-to.ts:11` · `test/unit/domain.test.ts:277` | Regex'te **literal** NUL/kontrol karakterleri (`[^@-^_^?]` = `\x00-\x1f\x7f`): CBM `parse_partial`, ripgrep dosyayı ikili sayıyor → Grep tabanlı denetimler bu dosyada kör; format/editör karakteri düşürürse kontrol sessizce zayıflar | graf coverage parse_partial; **ana ajan `cat -v` ile doğruladı**; rg "binary file matches" (S-05) | `/[\x00-\x1f\x7f]/` kaçışlı yaz (eslint istisnası kalır); testte `\u0001` | açık |
| BL-68 | identity | LOW | `src/infrastructure/flow-cookie.ts:40` | `jwtDecrypt(value, key, {issuer, audience})` — alg/enc pinlenmemiş; 32 B ham anahtarla `A256KW`/`A256GCMKW`/PBES2 başlıkları da denenir (anahtar bilinmeden başarı yok; hijyen) | read (S-06) | `keyManagementAlgorithms:['dir'], contentEncryptionAlgorithms:['A256GCM']`; negatif test | açık |
| BL-69 | identity | LOW [karar gerekli] | `src/http/routes.ts:205-216` | `PATCH /me` ve `GET /me/sessions` `requireSession` çağırmıyor (Bearer'a açık); plan §9.2 "(session)". Sızan `read` token oturum listesini (IP, UA) okur; `write` token profil değiştirir | read: `requireSession` yalnızca :188,:220,:229 (S-08) | `requireSession(requireAuth(request))` ekle **ya da** planı güncelle; hardening scope testi | açık |
| BL-70 | identity | LOW [karar gerekli] | `src/http/routes.ts:371-391` · `src/application/api-tokens.ts:148` | `service-accounts/:userId/api-tokens` list/revoke hedefin `kind==='service'` olduğunu doğrulamıyor (`createApiToken` doğruluyor); iptalde `:userId` yol parametresi yok sayılıyor → admin insan kullanıcının token meta verisini bu yoldan listeler | read (S-09) | `kind==='service'` yoksa 404; `token.userId !== userId → 404`; unit test | açık |
| BL-71 | identity | LOW | `src/application/auth/complete-login.ts:57-58` | IdP değişim hatası ham nesneyle loglanıyor (`err: cause`) — oauth4webapi `OperationProcessingError.cause = {expected, claims}` (e-posta/ad/sub PII; `SECRET_KEYS` kapsamaz; BL-01 mekanizması) | read (S-10) | `{ tenantId, code, name }` logla, nesneyi değil; log yakalama testi | açık |
| BL-72 | identity | LOW | `drizzle-repository.ts:334` | `hashtext(current_setting('app.tenant_id', true))` GUC yoksa NULL → strict `pg_advisory_xact_lock` sessizce kilit almaz; bugün her çağrı `db.tenant()` içinde | read (S-11) | `missing_ok` kaldır (tenant bağlamı yoksa hata); tx dışı çağrı hata testi | açık |
| BL-73 | identity | LOW [karar gerekli] | `src/http/cookies.ts:49-59` | Flow çerezi `orbit_auth` `__Host-`siz (`Path=/auth`): kardeş alt alan adından çerez atma ile kurban saldırganın akışına/hesabına sokulabilir (login CSRF); ADR-0005 karar 3 yalnızca "Domain yok" | read (S-12) | `__Host-orbit_auth` + `Path=/` **ya da** ADR karar 3'e kabul notu | açık |
| BL-74 | db (tüketici identity) | Düşük | `src/application/auth/authenticate.ts:25-29,68-72` · `packages/db/src/tenant.ts:71-74` | `accessMode: 'read only'` Drizzle'da ayrı `SET TRANSACTION` ifadesi → her kimlikli istekte +1 RTT | pgbench: 1,27–1,29 → 1,41–1,52 ms (+%12–18); `BEGIN READ ONLY` 1,28–1,35 (D-07) | `withTenant`: `set_config('transaction_read_only','on',true)` aynı SELECT'te; config Drizzle'a verilmez | açık |
| BL-75 | identity | Düşük | `src/application/users.ts:53-56` | `/me` users → tenants → group_members ardışık 3 RTT; `findForAuth` zaten users/tenants'a join yapıyor | pgbench 1,10–1,28 vs tek mesaj 0,79–0,84 ms (D-08) | `Promise.all` (pipeline) ya da görüntü alanlarını `AuthState`'e taşı → tek sorgu | açık |
| BL-76 | db | Düşük [karar gerekli] | `0002_identity.sql:116,129` · `src/domain/credentials.ts:39-41` | `secret_hash` hex text (64) → `sessions_secret` 29 MB @200k; index toplamı heap'i aşıyor | ölçüm: 59 MB index / 54 MB heap; bytea 32 B ≈ yarı (D-09) | Şimdi eylem yok; ADR-0005 notu; büyürse `bytea` expand/contract | açık |
| BL-77 | identity | Düşük [kalıp] | `src/application/members.ts:183-198` · `src/application/groups.ts:214-217` · `drizzle-repository.ts:282-288,461-468` | `removeMember` (advisory → tenant_members DELETE → CASCADE group_members) ↔ `setGroupMembers` (group_members → RI tenant_members) ters kilit sırası → deadlock olası; `members.delete`/`groups.removeMembers` `translatePgErrors`'suz → 40P01 → 500 | read (D-10); ERTELENDİ `mapInfrastructureError` 40P01/40001 ile ilişkili | Merkezi 40P01/40001 eşlemesi (ERTELENDİ) ya da repo delete'lerini sar | açık |
| BL-78 | identity+db | Düşük | `drizzle-repository.ts:293` · `src/application/service-accounts.ts:91-97` | `listServiceAccounts` `users.kind='service'` süzgeci global tabloda → maliyet ∝ global users; tenant'a bağlı index kurulamaz | ölçüm: Rows Removed 5 049, 315 buffer, 0,7 ms sıcak / 2,3 ms soğuk @50k (D-11) | Eylem yok (admin, nadir); büyürse `users (id) WHERE kind='service'` partial ya da denormalize | açık |
| BL-79 | identity | Orta (test zaman bombası) [karar gerekli] | `test/integration/harness.ts:69-70` · `src/testing/mock-idp.ts:141` | Mock IdP id_token `iat/exp`'i gerçek `Date.now()` ile; harness **1 yıllık `clockTolerance`** FixedClock (2026-09-15) farkını örtüyor → gerçek saat 2027-09-15'i geçince identity int testleri sebepsiz kırılır | test `[elle]` (T-02) | Mock IdP `iat/exp`'i FixedClock'tan üret ya da tolerance'ı FixedClock–gerçek saat farkından hesapla; sabit tarih yerine göreli | açık |
| BL-80 | identity | Düşük (yavaş/flaky adayı) | `test/unit/flow-cookie.test.ts:19-23` | `seal(flow, 1)` + gerçek `setTimeout(1100)` + jose `Date.now()`: tek unit **1 115 ms** (dosya toplamı; bütçe < 50 ms); saniye taneli `exp` → 1 100 ms sınırda geçer | ölçüm: unit 139 test 1,99 s, bu test 1 115 ms (T-01) | `jwtDecrypt`/`open` `currentDate` seçeneğiyle beklemesiz; FixedClock enjekte | açık |
| BL-81 | identity | Düşük (test boşluğu, risk O) | `src/application/auth/sessions.ts` (6 dışa açık, identity'de **0** test) | `revokeSession` başkasının oturumu → 404 (IDOR), `revokeOtherSessions` mevcut hariç, `listMySessions` sıralama/`current`/idle süzgeci, logout 2. çağrı no-op yalnızca `apps/api` HTTP testlerinde dolaylı (logout) | test `[elle]` (T-03) | `test/unit/sessions.test.ts` — 5 senaryo fake ile | açık |
| BL-82 | identity | Düşük (test boşluğu, risk O) | `src/application/events.ts` · `test/integration/harness.ts` | Outbox satırlarında `actorId`/`requestId` **hiç assert edilmiyor** (harness `outboxEvents`'ten `actor_id` seçmiyor); `capUserList` 500/501 doğrudan test yok | test `[elle]` (T-04) | Harness'a `actor_id/request_id` projeksiyonu; bir komutta `eventFrom` alanları assert | açık |
| BL-83 | identity | Düşük (test boşluğu, risk O) | `src/application/groups.ts` · `src/domain/group.ts` | `updateGroup` **0** test (rename 409, no-op event yok), `getGroup` 0 (`memberCount` değeri hiçbir yerde assert yok — BL-51/BL-53 davranış kilidi), `removeGroupMember` 404 dalı 0, `addGroupMember` çift → 409 0; domain `assertGroupCapacity` 499/500, `assertGroupMemberCapacity` 10 000/10 001 **0** | test `[elle]` (T-05) | Sınır çiftleri + `memberCount` eşitliği (list = detay = gerçek) | açık |
| BL-84 | identity | Düşük (test boşluğu, risk O) | `src/application/members.ts` | `removeMember` **son admin → 409** (`:186-191`) test yok; `invite` servis e-postası → 409; `updateMember` no-op event yok / geçersiz geçiş 422 / `suspendedAt` set-temizle; `getMember` doğrudan 0 | test `[elle]` (T-06) | `commands.test.ts`'e 6 senaryo | açık |
| BL-85 | identity | Düşük (test boşluğu, risk O) | `src/application/tenants.ts` · `src/application/users.ts` | `updateTenant`/`getTenant`/`provisionTenant` **0**; `tenants.create` mevcut admin e-postası → `adminCreated:false`; `updateProfile` identity'de 0 (HTTP yalnızca 200), no-change event yok; `resolveUsers` boş sorgu/limit 20/yalnızca aktif | test `[elle]` (T-07) | Unit senaryolar fake ile; `updateTenant` settings strict + event | açık |
| BL-86 | identity | Düşük (test boşluğu, risk O) | `src/application/api-tokens.ts:48-81,130,148` | **50 token sınırı** 0; 2 yıl tam sınır ±1 ms 0; pasif üye / üye yok / admin olmayan → servis 0; revoke idempotent 2. çağrı event yok 0; `listApiTokens` başkası 403 0 | test `[elle]` (T-08) | `commands.test.ts` sınır tablosu | açık |
| BL-87 | identity | Düşük (test boşluğu, risk O) | `src/infrastructure/drizzle-repository.ts` (≈18/48 metot int'te 0) · `src/infrastructure/pg-errors.ts` (0 doğrudan) | 0 int: `tenants.update`, `users.update` 23505→409, `findManyByIds`, `groups.update` (+23505), `groups.removeMembers`, `sessions.findById/revokeAllForUser`, `purge` iptal dalı, `apiTokens.touch/revoke/listForUser`, `listActiveUserIds`, `likePattern` `%`/`_` kaçışı; `pg-errors` 23503→422, 40P01/40001, iç içe `cause` 0 (BL-56/BL-77 ile) | test `[elle]` (T-09) | Repo sözleşme testi (BL-47 ile aynı paket) + `pg-errors.test.ts` unit | açık |
| BL-88 | identity+api | Düşük (test boşluğu, risk O) | `src/http/routes.ts` · `apps/api/test/**` | HTTP'de hiç çağrılmayan uçlar: `GET/DELETE /me/sessions[/:id]`, `GET/PATCH /tenant`, `POST/DELETE /groups/:id/members[/:userId]`, `POST/DELETE /service-accounts[/:userId]`, `/service-accounts/:userId/api-tokens*` (BL-70), **callback başarı yönlendirmesi** (`:156`, BL-43 sink — `pipeline.test.ts:307-313` yalnızca FLOW_INVALID); `toLoginClaims` varyantları (`preferred_username`, `email_verified:'true'`, `picture`), userinfo → id_token düşüşü, discovery yeniden deneme 0 | test `[elle]` (T-10/T-11) | apps turunda HTTP tablosu; mock IdP `picture` yolu (BL-44) | açık |
| BL-89 | identity | Düşük [karar gerekli] | `test/integration/pagination.test.ts:86-90,106,242` · `identity.test.ts:398` | Int testler "verilen durum"u migrator (`h.truth`) ile yazıyor (`INSERT users/tenant_members/groups/group_members`, `UPDATE sessions`) → RLS `WITH CHECK` yolu ve uygulama invariant'ları seed'de atlanır | test `[elle]` (T-12) | Seed'i uygulama komutlarıyla/`orbit_app` ile yaz ya da "truth yalnızca doğrulama" kuralını harness'a yaz | açık |
| BL-90 | identity | Düşük (flaky adayı) | `test/integration/identity.test.ts:399-400` · `vitest.int.config.ts:13` | `#12 purge` tüm tenant'ları süpürür (`deleted >= 1` toleransı) → dosyalar arası bağ; `fileParallelism:false` ile örtülü; `--sequence.shuffle` hiç koşulmadı; fake outbox `occurredAt: new Date()` (`in-memory.ts:522`, assert edilmiyor) | test `[elle]` (T-13) | Purge testini kendi tenant'ına kilitle (`tenantId` süzgeci ya da ayrı DB); CI'da bir kez shuffle | açık |

### ERTELENDİ — ADR / plan kararlı, bulgu değil (izleme; tur 1 listesine ek)

| Kalem | Kaynak | Not |
|---|---|---|
| Flow çerezi tek kullanımlık değil (sızan çerez + `code` 10 dk) | ADR-0005 karar 3, plan §13 #18 | BL-73 ile birlikte değerlendir |
| `GET /me/tenants` tenant seçici · tenant başına IdP / SAML / `form_post` | ADR-0005 Ertelenen (v2), K7 | — |
| API token `expires_at` opsiyonel | plan K9 | — |
| Envelope encryption (M5/S9) · davet e-postası (M10) · `autoJoinDomains` (v2) | plan §0 kapsam dışı | — |
| `setGroupMembers`/`assertEligible` N+1 · `addMembers` 50 000 parametre | M7-P4 §9 | **ölçüm:** N=50 ardışık 17,5 ms vs `ANY($1)` 1,4 ms (12×) — BL-52 aynı kök, farklı çağıran |
| `sessions.purge` sınırlı DELETE döngüsü | M7-P4 §9 | **ölçüm:** 6 670 satır 119,7 ms Seq Scan — BL-49 ile aynı PR |
| `q` ILIKE araması (`resolveUsers`, `members.list q`) | ADR-0007 uygulama notu (1); M1/M4 kararı (pg_trgm / denormalize) | **ölçüm:** Seq Scan global users, 43,5 ms @50k, LIMIT 20 |
| `listActiveUserIds` (authz `listActiveMemberIds`, M10 toplu karar) | ADR-0004 Perf | **ölçüm:** 48k satır index-only 6,2 ms, ≈ 1,7 MB JSON |

### Denetlendi — uygun (kanıtla)

- **Katman (graf, olumlu-liste):** domain 13 import kenarı (core 5, contracts 7, domain 1), I/O 0; `node:crypto` yalnızca `credentials.ts`/`csrf.ts` (plan §4 kararı); `new Date(` 1 (`session.ts:46`, parametreden türetme — saf); `Date.now|Math.random|randomUUID|process.env|console` domain 0 · pozitif 1 (`testing/mock-idp.ts`). application → infrastructure 0 · pozitif (`packages/db` hedefi) 11 tip kenarı (bkz. BL-11); fastify/zod yalnızca http, drizzle/jose/openid-client yalnızca infrastructure. http'de SQL 0 (19 eşleşme = `db.tenant(` tx sınırı, plan §9). Modül sınırı çapraz 0 (identity→identity 375, authz→authz 326; şablon 4.3 NOT'suz) · pozitif 701. `testing/` üretimden 0 (3 satır hepsi `src/testing/*`) + ESLint `@orbit/*/testing` bariyeri. Composition root dışı adaptör: yalnızca `apps/api/src/identity.ts:46,55,59`, `cli/shared.ts:45`, `worker/identity-jobs.ts:18` + modül fabrikası varsayılanı (BL-65). `@orbit/identity` yalnızca `apps/*`'tan import.
- **S3 zamanlama:** oturum/token `sha256(secret)` hex ile unique index araması (`sessions_secret`, `api_tokens_secret`); sır 32 B CSPRNG; KDF gerekmez (yüksek entropi, plan §6.2); CSRF `csrfTokenMatches` iki taraf SHA-256 → `timingSafeEqual` (`csrf.ts:28-43`). `secretHashEquals` (`credentials.ts:44`) **ölü kod** (fan-in 0) — BL-60 sınıfı, kaldırılabilir.
- **S6 çerez/oturum:** `orbit_sid`/`__Host-orbit_sid` `HttpOnly; SameSite=Lax; Path=/; Secure⇔config; Max-Age=kalan absolute` (`cookies.ts:20-32`); 401'de `clearCookie` yalnızca çerez sunulmuşsa; CSRF yalnızca `kind==='session'` + mutasyon, Bearer öncelikli ve geçersiz Bearer çereze düşmez (`authenticate.test.ts:140`); `csrfToken` yalnızca `/me` + dev-login yanıtında, `SECRET_KEYS`'te; absolute 30 g / idle 7 g / touch 5 dk / ≤ 20 canlı (`session.ts`), touch yanıt kapandıktan sonra ayrı tx; login yeni sır + eski çerez `rotated` (fixation yok, `finalize-login.ts:154-190`); askıya alma 403, çıkarma CASCADE → 401, token `revokedAt/expiresAt` her istekte — ADR karar 2 birebir; `DELETE /me/sessions/:id` yalnızca sahibi, yabancı → 404.
- **OIDC:** PKCE S256 + `state` + `nonce` 32 B (`start-login.ts:35-37`); `expectedState/expectedNonce` adaptörde; `redirect_uri` env + query (K17); flow JWE `dir/A256GCM` HKDF `orbit-auth-flow-v1` + `iss/aud/exp` ≤ 10 dk; IdP hata metni kullanıcıya gitmiyor (`IDP_ERROR` sabit); `allowInsecure` yalnızca prod dışı; `email_verified`/`OIDC_TRUST_EMAIL` K16; e-posta ile bağlama yalnızca doğrulanmış + tek IdP (ADR karar 8); K15 e-posta değişimi çakışmada eski korunur; OIDC `exchangeCode` ve flow `open` `db.tenant()` **öncesinde** (tx içinde ağ yok).
- **Dev login:** route yalnızca `devLoginEnabled` iken kaydolur + fonksiyon içi ikinci kapı; config prod'da `AUTH_DEV_LOGIN=true` → hata (`apps/api/src/config.ts:201-205`); `AUTH_SECRET` ≥ 32 + yer tutucu reddi; public `/auth/*` rate-limit `auth` grubu.
- **B (BOLA):** 23 application fonksiyonunda ilk `await`'ten önce `assertTenantAdmin`/`assertCanWrite`/sahiplik (search_code 26 eşleşme; `assertTenantAdmin` fan-in 15 = search_code 15); okuma uçları plan §9.2 "any"; e-posta yalnızca admin/kendisi (`dto.ts:19-31`), `q` araması yalnızca görebilene (A7-8); son admin `lockAdminGuard` tx'in ilk ifadesi + `countOtherActiveAdmins` (yarış testi #8); servis hesabı admin olamaz; token ile token üretilemez; `read` token iptal edemez (hardening); yabancı token/oturum 404.
- **S1/D/E/H:** `db.db` 6 kullanım hepsi `no-raw-db` allowlist'inde; `set_config`/`BYPASSRLS`/`SET ROLE`/`row_security`/`SECURITY DEFINER`/`_MIGRATOR` src 0 · pozitif 45 · filtre 54; `tenantId` INSERT'lerde ctx'ten; tüm girdi şemaları strict (route param şemaları uuid+strict); `z.any/unknown/passthrough`, `sql.raw`, `offset`, `console.`, `pino(`, `statement_timeout|SET LOCAL`, `rateLimit: false`, `@fastify/cors|helmet` src 0 · pozitif 30 · filtre 54; `sql\`` şablonları parametreli; ILIKE `\ % _` kaçışı; sıralama sabit katalog `LIST_SORTS`; cursor HMAC + tenant + liste + arity + uuid; `log.*` 7 çağrı token/cookie/authorization/headers/code/state/nonce içermiyor (BL-71 hariç); hata gövdelerine `err.message/stack` yok; admin yazma uçları `LIMIT_ADMIN`, token üretimi `LIMIT_AUTH` (13 uç), 4 liste ucu `PageQuery`+`listPage`, `Cache-Control: no-store`. Outbox yalnızca tenant tx'i içinde; payload'lar plan §8 ile birebir.
- **Sorgu ↔ index (RLS predicate'i Index Cond'da):** `findForAuth` 13 buffer / 0,11 ms; `members.find` PK 8; `groupIdsOf` index-only 4; `findByEmail` partial `users_email` (`lower()` strict ispatı geçti); `findLink` unique 4; `listUnrevokedForUser` `sessions_by_user` 8; `countActiveForUser` 9; `countOtherActiveAdmins` `tenant_members_active_admins` 10; `members.list` keyset 10 buffer / 0,10 ms, cursor join sütununa da yazılmış (A7-7 ✓); `groups.listMembers` üç tarama cursor'dan (Heap Fetches 0) 0,8 ms; `groups.list` `groups_name` + Incremental Sort. `finalizeLogin` bağlı-kullanıcı yolu ≈ 8 ifade, tümü index araması; `existingSessionSecretHash` tx dışı; `revokeOtherSessions` ≤ 20 outbox; `removeMember` grup başına ≤ 500 cap; kilit `lockAdminGuard` int4 + tx'in ilk ifadesi; kuyruk tablosu yok. Liste uçları `listPage` (≤ 200), `OFFSET` 0; identity'de cache/Redis yok (0 · pozitif 21).
- **Test süresi (F):** unit 139 test 2,03 s (wall 2,9 s); int 13 test + 1 skip 4,48–4,60 s (4 koşu, global-setup dahil); en yavaş: `#14 groups 250 karışık ad` 334 ms, `#6 OIDC uçtan uca` 176 ms, `#3/4/5 lookup` 174 ms; unit'e sızan DB 0 · pozitif 2; DB adı `orbit_test_identity` (`_test` ✓).
- **Bağımlılıklar (G):** `@fastify/cookie ^11.1.2`, `drizzle-orm ^0.45.2`, `fastify ^5.12.4`, `jose ^6.2.12`, `openid-client ^6.8.8`, `zod ^4.6.4` — `pnpm audit` tur 4'te.

### Test envanteri (test-architect, envanter modu)

Coverage aracı yok → dal analizi `[elle]`. Unit yeşil: 7 dosya · 139 test · 1,99 s (tek test
`flow-cookie` 1 115 ms — BL-80); `test:int` bu turda koşulmadı (db-specialist: 13 + 1 skip, 4,5 s).
BL-43 vektörleri test-architect tarafından da bağımsız çözümlendi (4/4 `//evil.example`).

**Özet:** `kaynak 42 TS dosya · doğrudan testli 30 (apps/api dolaylı 3 · tip/test altyapısı 9) · eksik dal
≈ 140 [elle] (Y 5 / O ≈ 90 / D ≈ 45) · reviewer bulgusu için test var 1 (BL-67) / kısmen 5 (BL-54,
BL-46, BL-49; BL-69 ve BL-73 **ters yönde kilitli**) / yok 16` — bugün kırmızıya dönecek test **0/22**.

| Dosya | Dışa açık | Testli | Test dosyası · tür | Eksik dallar (kısa) | Risk |
|---|---|---|---|---|---|
| domain/credentials.ts | 17 | 13 | `domain.test.ts:35-108` unit+property | `secretHashEquals` 0 test **ve 0 çağıran** (ölü); `randomUrlToken` 0; `parseApiToken` hex/uuid-değil; `parseBearer('Bearer')` | D |
| domain/csrf.ts | 3 | 3 | `csrf.test.ts:14-58` unit+property | 128 tam sınır | D |
| domain/return-to.ts | 2 | 1 | `domain.test.ts:268-281` | **BL-43** 4 vektör; `joinWebUrl` 0; 512 tam sınır; `catch` dalı | **Y** |
| domain/group.ts | 6 | 1 | `domain.test.ts:284-288` | kapasite 499/500, 10 000/10 001 **0** (BL-83) | O |
| domain/membership.ts | 6 | 5 | `domain.test.ts:161-186` | geçiş matrisi 9/5; `details.reason` | D |
| domain/oidc-claims.ts · session.ts · tenant.ts · user.ts | 4 · 8 · 5 · 5 | 2 · 5 · 4 · 3 | `domain.test.ts` | geçersiz e-posta reject; ±1 ms; `isTenantActive`; slug 40/41; `displayNameFor` 100; e-posta 254/255 | D |
| application/auth/start-login · complete-login · dev-login | 4 · 2 · 3 | 2 · 1 · 1 | `login.test.ts` | `?`siz callback; akışta silinen tenant; başka tenant çerezi; FLOW_INVALID/IDP_ERROR outbox yokluğu (BL-63); log `cause` (BL-71) | O |
| application/auth/finalize-login.ts | 3 | 1 | `login.test.ts:102-204`; int `identity.test.ts:92-183` | ✓ aktivasyon (+`joined_at`), NOT_A_MEMBER, SUSPENDED, EMAIL_NOT_VERIFIED, K15 çakışma, rotated, max_sessions · ✗ çakışmasız e-posta değişimi + `changes[email]`, avatar senkronu (BL-44), `touchLink`, tahliye > 1 taşma, UA 512 | O |
| application/auth/authenticate.ts | 3 | 3 | `authenticate.test.ts:66-235` | token `touch()` 0; invited → NOT_A_MEMBER; `actorOf` api_token | D |
| application/auth/sessions.ts | 6 | **0** | dolaylı `apps/api` (yalnızca logout) | BL-81 | O |
| application/api-tokens.ts | 4 | 3 | `commands.test.ts:218-325` | BL-86 | O |
| application/context.ts · dto.ts · events.ts | 6 · 6 · 3 | 3 · 3 · 2 | `commands.test.ts`, `pagination.test.ts` | askıdaki admin → false; `toUserDto(…, false)` ölü parametre; `actorId/requestId` hiç assert yok (BL-82) | O |
| application/groups.ts | 9 | 6 | `commands.test.ts:161-215`; `pagination.test.ts` | BL-83 | O |
| application/members.ts | 5 | 4 | `commands.test.ts:7-158` | BL-84; başka tenant kullanıcısı (BL-55); admin aktivasyonunda `joinedAt` (BL-62) | O |
| application/pagination.ts | 9 | 9 | `pagination.test.ts:255-929` unit+property; int #14–17 | tam; `KeyParts=3` ölü tip | D |
| application/service-accounts.ts · tenants.ts · users.ts | 3 · 6 · 4 | 2 · 1 · 2 | `commands.test.ts`, `csrf.test.ts`, int | `create` event payload (BL-63); BL-85 | O |
| application/ports.ts · read-port.ts · types.ts | 18 · 2 · 5 | tip; 3/5 | `identity.test.ts:336-344` | `listActiveMemberIds`, `groupExists` 0 (authz kendi fake'iyle) | D |
| http/auth-state.ts · cookies.ts · routes.ts | 3 · 7 · 2 | dolaylı (`apps/api`) | pipeline / http / hardening | `domain` seçeneği; `clearSessionCookieOptions`; HTTP'de hiç çağrılmayan uçlar (BL-88) | O |
| infrastructure/drizzle-repository.ts | 3 | ≈30/48 metot | int `identity.test.ts`, `pagination.test.ts` | BL-87; `lockAdminGuard` GUC NULL (BL-72); 23503→422 repo yoluyla hiç | O |
| infrastructure/pg-errors.ts | 4 | **0** doğrudan | dolaylı int 23505 | 23503, 40P01/40001, iç içe `cause`, 5 karakter dışı `code` | O |
| infrastructure/flow-cookie.ts | 1 | 1 | `flow-cookie.test.ts:8-30` | alg/enc pini (BL-68); eksik alanlı payload; 1,1 s bekleme (BL-80) | D |
| infrastructure/openid-client-adapter.ts | 2 | 1 | int (mock IdP) | `toLoginClaims` varyantları + **`picture`** 0 (BL-44); userinfo düşüşü; discovery yeniden deneme | O |
| infrastructure/outbox-adapter.ts · jobs/purge-sessions.ts · index.ts | 1 · 2 · 22 | dolaylı · 1 · dolaylı | int; `helpers.ts` | `retentionMs`, iptal dalı (BL-49); `noopProvisioning` warn; `deps` public (BL-45) | D |
| testing/in-memory.ts · fake-oidc.ts · mock-idp.ts · index.ts | 9 · 3 · 3 · 9 | 0 doğrudan (altyapı) | tüm unit | Drizzle sözleşme farkı 4 nokta (BL-47); ortak sözleşme testi 0; mock IdP `picture` yolu (:149) hiç kullanılmıyor | O |

**Reviewer bulgularının test karşılığı:**

| Bulgu | Bugün | Önerilen test · beklenen renk |
|---|---|---|
| BL-43 | yok — `domain.test.ts:270-281` ham `//`/`/\`; `joinWebUrl` 0; callback başarı yönlendirmesi HTTP'de 0 | unit `it.each([4 vektör]) → '/'` · **KIRMIZI** (doğrulandı); HTTP "callback başarı `Location` origin = WEB_URL" · **KIRMIZI** |
| BL-44 | yok — `picture` hiçbir testte set edilmiyor (mock IdP destekler, `harness.oidcLogin` almaz) | unit login "`picture: 'javascript:…'`/`data:`/5 000 kar. → avatarUrl null" · **KIRMIZI**; adaptör testi mock IdP ile int |
| BL-54 | var (tek hat) — RLS `identity.test.ts:64-90` + HTTP IDOR `hardening.test.ts:198-239` (9 uç → 404) | [karar] "iki hat" seçilirse int "BYPASSRLS bağlantıda `groups.findById(tenantB)` → null" · KIRMIZI |
| BL-55 | yok — `commands.test.ts:8-26` yalnızca yeni kullanıcı | unit "davet: başka tenant kullanıcısı → yanıt gerçek profili taşımaz" · **KIRMIZI** [karar] |
| BL-45 | yok — kaynak-tarama yok; `\.deps\.(repo\|outbox)\b` src'de 4 (`apps/api/src/cli/seed.ts:22,37,58`; **`authz/src/testing/seed.ts:190`**), testlerde 17 | kaynak-tarama "`.deps.repo/outbox` yalnızca `**/test/**` + `src/testing/**`" · **KIRMIZI** (3 ihlal · pozitif 17) |
| BL-46 | kısmen — tahliye (`maxPerUser=2`), kapı, K15 çakışma, expiry geçmiş/3,3 yıl ✓ | 5 unit: çakışmasız e-posta değişimi; 3 taşma sırası; `touchLink`; `+2y`/`+2y+1ms`; 50. token · yeşil beklenir |
| BL-47 | yok — fake yalnızca unit, Drizzle yalnızca int; 4 fark [elle] | int sözleşme paketi `describe.each([inMemory, drizzle])` · **KIRMIZI** (önce fake düzeltmesi) |
| BL-62 | yok — suspended→active var (joinedAt dolu); invited→active admin PATCH 0 | unit "admin `{status:'active'}` → `joinedAt = now`, `previous.status='invited'`" · **KIRMIZI** (`members.ts:151-157` joinedAt yok) |
| BL-63 | yok — servis hesabı event'leri assert edilmez; FLOW_INVALID/IDP_ERROR outbox assert yok | unit "tam 2 event, `previous` gerçek durum" [karar: event şekli]; "IDP_ERROR → `login_failed`" [karar] |
| BL-64 | yok — 0 test, 0 çağıran | [karar] silinirse test gerekmez; kalırsa "admin olmayan → 403" · **KIRMIZI** |
| BL-67 | **var** — `domain.test.ts:277` aynı literal NUL (`od` ile doğrulandı) | kaçışlı yazım `it.each(['\u0000','\u001f','\u007f','\t'])` · yeşil (okunabilirlik) |
| BL-68 | yok — tamper/başka anahtar/expiry/çöp var; alg karışıklığı yok | unit "aynı HKDF anahtarı, `dir`+`A128CBC-HS256` → null" · **KIRMIZI** |
| BL-69 | **ters yönde kilitli** — `hardening.test.ts:308-313` write-Bearer `PATCH /me` → **200** bekler | [karar] `requireSession` çıkarsa :313 → 403 + "`GET /me/sessions` Bearer → 403" |
| BL-70 | yok — `/service-accounts/:userId/api-tokens*` HTTP 0; `create` kind kontrolü ✓ | HTTP "admin `GET /service-accounts/<insan>/api-tokens` → 404; çapraz `DELETE` → 404" · **KIRMIZI** [karar] |
| BL-71 | yok — her yerde `silentLogger` | yakalayan logger ile "IDP_ERROR uyarısı `claims`/`id_token` taşımaz" [BL-01 serializer ile] |
| BL-72 | yok — `#8` yalnızca GUC set'li yol | int "`lockAdminGuard` `app.tenant_id` boşken fırlatır" · **KIRMIZI** [karar: missing_ok=false] |
| BL-73 | **ters yönde kilitli** — `pipeline.test.ts:301-303` `orbit_auth=` + `Path=/auth` | [karar]; değişirse :301 güncellenir |
| BL-48 | yok — `hardening.test.ts:297-300` liste var, iptal edilenin varlığı assert yok; DTO `revokedAt` taşıyor | unit/HTTP "iptal edilen `revokedAt` dolu döner / dönmez" [karar: DTO sözleşmesi] |
| BL-49 | kısmen — `identity.test.ts:380-403` expires dalı + taze korunur; iptal dalı ve `retentionMs` 0 | int "revoked_at < before silinir; ≥ before kalır" · yeşil beklenir |
| BL-51 / BL-53 | yok — `getGroup`/`updateGroup` 0; `memberCount` **değeri** hiçbir yerde assert yok | unit "getGroup.memberCount = üye sayısı = list değeri" · yeşil (davranış kilidi, sonra optimizasyon) |
| BL-52 | yok — readPort 3/5 metot; toplu API yok | tasarım; eklenirse int "`getMemberships(ids)` ≡ tek tek" |
| BL-77 | yok — `translatePgErrors` 0 unit; delete/removeMembers sarılmamış; deadlock int 0 | unit pg-errors "40P01/40001 → RETRY" · yeşil; `identity.concurrency.test.ts` "removeMember ∥ setGroupMembers ×10 → 500 yok" · **KIRMIZI olası** |

**Yavaş/flaky adayları:** BL-80 (`flow-cookie` 1 115 ms gerçek bekleme) · BL-79 (mock IdP `Date.now()` +
1 yıl `clockTolerance` zaman bombası) · BL-90 (`#12 purge` tüm tenant'lar, shuffle hiç koşulmadı) ·
BL-89 (migrator ile "verilen durum" seed'i) · temiz: mock IdP `listen(0)` ephemeral port, sabit test
anahtarları salt-okunur, `ns = uuidv7().slice(-8)`, `#8` yarış advisory lock ile deterministik (pool
`max: 8`), unit `beforeAll` paylaşımı yalnızca salt-okunur.

### Tur özeti

**Sayım:** 48 bulgu (reviewer 36 + test envanteri 12; BL-43…BL-90), hepsi `açık` · tek eksende
**Yüksek 0 · Orta 12 (BL-43…53, BL-79) · Düşük 36** · `[karar gerekli]` 12 · ERTELENDİ 8 (izleme). Ajan
etiketleriyle: HIGH 1 · MAJOR 4 · Orta 6 · MEDIUM 3 · MINOR 11 · LOW 8 · Düşük 6 · test boşluğu/flaky 12
(çift-teyit birleşmeleri: BL-44, BL-56, BL-64). Kapılar: arch GEÇTİ · security **DURDU** (BL-43) · db
GEÇTİ → **tur KAPI: DURDU**. Reviewer bulguları için bugün kırmızıya dönecek test **0/22**; iki bulgu
(BL-69, BL-73) mevcut testlerce **ters yönde kilitli** — karar önce test değişmeli.

**En riskli 3:**
1. **BL-43 (HIGH)** — login callback'inde açık yönlendirme; ön kontroller ham girdiye bakıyor, WHATWG
   normalizasyonu `//host` üretiyor, `joinWebUrl` göreli çözüyor. Ana ajan ve test-architect Node'da
   bağımsız yeniden üretti (4/4). Kurban gerçek IdP'de giriş yapar, `orbit_sid` kurulur, saldırgan
   sayfasına düşer — phishing'in en inandırıcı anı. İki satırlık düzeltme + 4 tablo satırı; **ilk PR**.
2. **BL-44 (MAJOR/MEDIUM, teyit ×2 + BL-07)** — IdP `picture` claim'i şemasız `avatar_url`'e yazılıyor;
   çoğu IdP'de kullanıcı düzenler → `javascript:`/`data:` tenant'ın tüm üyelerine döner (web'de stored
   XSS). `PATCH /me` yolu da protokolsüz (BL-07); iki yol tek `AvatarUrlSchema` ile kapanır.
3. **BL-55 (MEDIUM, karar gerekli)** — bugün canlı davranış: tenant A admin'i davet ile herhangi bir
   e-postanın Orbit hesabı olup olmadığını öğrenir ve başka tenant'taki gerçek ad/avatar/id'yi çeker
   (PII, hesap kehaneti). Latent değil; düzeltme DTO'da tek dal (`invited` → placeholder).

Hemen arkasında: **BL-45** (public `deps` → seed komut/outbox atlıyor; authz seed'i de aynı kalıpta —
kaynak-tarama testi bugün 3 ihlal verir), **BL-49/BL-50** (purge Seq Scan O(tenant × tablo) + churn
HOT'suz; ADR-0003 retention ve M7-P4 purge döngüsüyle tek PR), **BL-79** (2027-09-15'te kırılacak test).

**Reviewer'ların birbirini teyit ettiği bulgular:**
- **BL-44** — architect (A-01, "sınırda parse yok") ve security (S-02, stored XSS) aynı satırları
  bağımsız buldu; test-architect `picture`'ın hiçbir testte set edilmediğini ekledi; tur 1 BL-07'nin
  IdP yarısını kapatır.
- **BL-43** — security bulgusu; ana ajan (Node, 4 payload) ve test-architect (scratch script, 4/4)
  bağımsız yeniden üretti; kod satırları Read ile doğrulandı.
- **BL-56** — architect (A-05) ve db-specialist (D-12) `pg-errors.ts` kopyasını ve authz'nin
  `foreignKeyAsConflict` ile ayrıştığını bağımsız gördü; test-architect 0 doğrudan test ekledi.
- **BL-64** — architect (A-13) ve security (S-07) `revokeAllSessionsOf`'un yetkisiz ve çağıransız
  olduğunu buldu; test-architect 0 test / 0 çağıran.
- **BL-47** — architect LSP bulgusu; test-architect 4 somut farkı satır satır sıraladı.
- **BL-62** — architect (A-11) plan §6.3 sapması; test-architect `joinedAt`'in yazılmadığını
  (`members.ts:151-157`) ve testin kırmızıya döneceğini doğruladı.
- **BL-45** — architect (A-02); test-architect kaynak-tarama denemesinde 3 ihlal (identity seed ×2 +
  **authz seed** `authz/src/testing/seed.ts:190`) buldu → tur 3'e not.
- **BL-49 / BL-52** — db-specialist ölçümleri M7-P4 ERTELENDİ kalemleriyle (purge döngüsü, N+1)
  aynı kökü paylaşıyor; ERTELENDİ satırlarına ölçüm eklendi, yeniden bulgu yapılmadı.
- **Çelişen yön (karar):** BL-69 ve BL-73 — security "sıkılaştır" derken mevcut testler bugünkü
  gevşek davranışı kilitliyor (`hardening.test.ts:313` write-Bearer `PATCH /me` → 200;
  `pipeline.test.ts:301` `Path=/auth`). Plan §9.2 / ADR-0005 karar 3 ile birlikte karar.

**Tur 3'e taşınan notlar:** BL-52 (`IdentityReadPort` toplu üyelik → authz `assertActorsExist`),
BL-45 (authz seed `.deps.repo`), BL-56 (authz `pg-errors` kopyası), BL-65 (authz `index.ts:58-59`
aynı fabrika kalıbı), A-14'teki `SecretGen`/`IdGen` kararı.

---

## Tur 3/4 — `packages/modules/authz` (2026-09-19)

Kapsam: 53 dosya (`get_architecture(path=authz)`: 593 düğüm / 2200 kenar / 326 IMPORTS). Tur 1–2
çaprazları ve bilinen açıklar (`effective-loader.ts` → `l1-cache.ts` M7-P4 "Açık"; `routes.ts` → barrel;
modules→modules kaynak-tarama testi) yeniden açılmadı — "bkz." ve kararlar aşağıda.
Kapılar: architect-reviewer **GEÇTİ** (BLOCKER 0 · MAJOR 2 · MINOR 13) · security-auditor **GEÇTİ**
(CRITICAL 0 · HIGH 0 · MEDIUM 2 · LOW 4 · ERTELENDİ 7) · db-specialist **GEÇTİ** (Yüksek 0 · Orta 0 ·
Düşük 6). **Tur kararı: KAPI GEÇ** (üç turun ilk geçen turu; MEDIUM 2 karar/planlama ister).

Ortam (ölçümler): ölçekli EXPLAIN 17 sorgu (200 scheme / 177 600 grant / 250 000 aktör / 1 500 atama;
RLS aktif, taze istatistik — `orbit_app` ANALYZE yapamadığı için aynı DDL/index/RLS'li temp replika
esas alındı; rollback tx'teki gerçek tablolarda tüm tahminler `rows=1` → 4 sorguda yanlış plan
**istatistik artefaktı, bulgu değil**), `test:int` 2 koşu, zod/heap mikro-benchmark, Redis SCAN/TTL
sayımı. Okunan kararlar: ADR-0004 (1–6, M1–M3/L1–L5/N3–N7, Ertelenen + Perf), M7-authz.plan.md K1–K14,
§6.4, §7.3–7.5, §9, §13; ADR-0006 tablo; ADR-0002 §Olumsuz.

### Özel odaklar — cevaplar (üç ajan)

- **`evaluate()` karar sırası:** tek yerde, `domain/effective.ts:72-102` — üyelik → token scope → tenant
  admin → `*_own` → statik → dinamik, ADR-0004 karar 2 ile birebir; **fail-closed** (bilinmeyen izin/
  aktör/kapsam `parseOrThrow` → 422; `tokenScopes: []` → deny; `issue.projectId ≠ projectId` →
  ValidationError). Application `decision.ts` yalnızca 404/403 politikası (`:86-96`) ekler; tek istisna
  `isTenantAdmin` 1–3. adımları yineler (BL-107). **`*_own` sahiplik kaynağı:** `scope.ownerId` çağıran
  modülden gelir (plan K3); authz HTTP'sinde `scope`/`ownerId`/`issue` alan **uç yok** (`permissions/me`
  yalnızca `projectId`) → BOLA yolu yok; M2 (comments/worklog) planına "ownerId DB satırından yüklenir,
  istemciden alınmaz" notu. Stub `ProjectsPort` izin kazandırmaz (rastgele uuid → varsayılan scheme + aktör
  satırı yok → `no_grant`; `listAll → []`). Matris 167 satır saf + application.
- **Cache generation granülü:** kural **domain'de saf** (`domain/invalidation.ts:21-97`), consumer yalnızca
  GenTarget → anahtar + `setMany`. Eşleme plan §7.5 ile birebir: grants.*/setDefault/role.delete → **t**;
  assignScheme → **p+b**; setRoleActors/initProject → **p+b(+u)**; member updated/removed, group_members
  → **u** (bulk → **t**); group.deleted → u/t; project.deleted → p+b. Ölçüm: bir grant değişikliği = 1
  SET, 1 pipeline, 1 RTT; setRoleActors 3 SET tek pipeline. Anahtarlar 6/6 tenant'lı (`cache-keys.ts`),
  L1 `${tenantId}:${userId}:${projectId}`. Gen yarışı: gen'ler hesaptan önce okunur, eski gen'li yazma
  reddedilir (`effective-loader.ts:215-228`, test `:70`); `SET key val EX ttl NX GET` atomik (Redis 7.4.5).
  Pipeline MULTI değil → `MGET` ile `GET` arasına giren bump okuyucuya eski girdiyi kabul ettirebilir; üst
  sınır L1 500 ms penceresiyle aynı (ADR N4 kabul). Eşleme **katalog değil `switch`** + consumer'da ayrı
  `eventTypes` (BL-96); cleanup invalidation kuralı **consumer'da** (BL-91).
- **`provisionTenantDefaults` idempotans:** iki aggregate tek tx (K11, bulgu değil); invariant **iki
  katta** — DB partial unique (`project_roles_builtin`, `permission_schemes_default`) + `ON CONFLICT DO
  NOTHING`, ve application `findBuiltin`/`findDefault` ile gürültülü 409 (`provisioning.ts:55-85`); ikinci
  çağrı `created:false`, event yok (unit :490, int :433). Paralel çift provisioning: speculative insert →
  DO NOTHING → READ COMMITTED yeni snapshot → `created:false`. 8 statement/round-trip, tek seferlik yol.
  HTTP'de yok. Yerleşik rol silinemez/adı değişmez, varsayılan scheme silinemez, `setDefault` FOR UPDATE.
  Identity bağlantısı `createTenantProvisioningPort` yapısal tip (K2).
- **Fail-safe yolu:** politika **application'da** (`effective-loader.ts:98-115` catch → 30 s seyreltilmiş
  WARN → DB), adaptörler fırlatır (doğru katman). Api Redis `enableOfflineQueue:false`, `commandTimeout`
  50 ms, `maxRetriesPerRequest:1`, `lazyConnect` (`apps/api/src/authz.ts:29-36`); worker aynı profil.
  Fallback'te L1 miss = 4–5 SQL, `writeL2` denenmez; Redis **kapalı** iken ek gecikme ≈ 0 (2 karar 9,6
  ms); Redis **yavaş** iken L1 miss başına +≤ 50 ms tenant tx içinde havuz bağlantısı tutulur (havuz 10:
  200 rps × %20 miss → ~2 bağlantı-saniye/s — fail-fast ayarları üst sınırı koruyor). L2 girdisi
  `EffectiveRulesSchema.strict()` ile şekil-doğrulanır; `__proto__` strict ile reddedilir; **güvenilirlik**
  doğrulanamaz → N3 (prod `rediss://` + AUTH, E5) kabul. Yeniden ölçüm (`#10`, world ölçeği): L1 sıcak p99
  0,015 ms; L2-only p99 **1,18 ms** (P3 1,8); soğuk miss p99 **13,6 ms** (P3 18); `loadRules` 887 grant'lik
  scheme 0,82 ms; `roleProjectIds` 2,1 ms (P3 6,9) — P3 sonuçları geçerli.
- **`permission_grants` jsonb:** normalize/validate domain'de (`condition.ts:21-35`), persist öncesi
  `validateGrantSpec`; koşul güvenlik sınırları uygun (`CONDITION_FIELD_RE` allowlist, `field ≤ 48`, `in`
  1..50 × ≤ 200, ≤ 5 klausül, alan tekrarı refine; `normalizeCondition` deterministik → `__proto__` alan adı
  imkânsız; 54000 gövdeye sızmaz — 500 + error-mapper maskesi). Gerçek dağılım (acme) 46/46 `[]` (5 B);
  containment operatörü yok → GIN gereksiz. **BL-03 karar önerisi** aşağıda. Üçlü `{field,in}` eşlemesi
  tekrarı (BL-99).

### Bulgular

| ID | paket | ciddiyet | dosya:satır | bulgu | kanıt (graf/grep/test) | öneri | durum |
|---|---|---|---|---|---|---|---|
| BL-91 | authz | MAJOR (Orta) | `packages/modules/authz/src/events/referential-cleanup.consumer.ts:36-102` | Events katmanı komut gibi çalışıyor: `handle()` 66 satır — `deps.repo.roleActors.deleteByActor`/`grants.deleteByGrantee`/`assignments.delete` doğrudan, cleanup invalidation kuralı consumer'da (`:61,74-75,86-87`), `publishAuthzChanged` consumer'dan. İkinci tetikleyici (CLI, M1 senkron yol) kuralı yeniden yazar; kural saf test edilemiyor | graf: `publishAuthzChanged` fan-in 15'in tek application-dışı çağıranı; search_code `.delete(` events'te 1 (A-01) | Domain `invalidateForCleanup(cause, ref, removed)` saf; `application/cleanup.commands.ts` (repo + tam 1 event); consumer parse → komut; kaynak-tarama `events/**`'te `.repo.`/`publish` yasak | açık |
| BL-92 | authz+contracts | MAJOR / LOW (teyit ×2) | `src/domain/invalidation.ts:30-45,62-92` · `src/events/referential-cleanup.consumer.ts:17-19` · `src/events/cache-invalidator.consumer.ts:60-66` | Identity event payload zod şemaları authz'de **iki kopya** (`UserIdPayload`/`GroupMembersChangedPayload`/`GroupDeletedPayload` + `GroupDeleted`/`MemberRemoved`), contracts interface'lerine bağlı değil (contracts'ta zod yok — `docs/events.md:94` niyeti); alan adı değişirse derleme susar, `safeParse` fail → `[]` → `debug` → **sessiz invalidation kaybı** (bayat yetki ≤ L2 TTL 300 s); `authz.changed` dalı ise hata → `t` (asimetrik) | grep contracts: payload'lar yalnızca interface, zod 0; read `gensForEvent` fail → `[]` (A-02 + S-04) | contracts'a identity payload şemaları; authz'de `z.ZodType<Payload>` tip bağı, tek tanım; parse hatası → `[{kind:'t'}]` + `warn`; test: contracts tipiyle literal her şemadan geçer, bozuk payload → t | açık |
| BL-93 | authz+api | MEDIUM (Düşük) | `src/application/effective-loader.ts:76-87,99-100,149,210-214` · `src/events/consumers.ts:23` · `src/http/routes.ts:57-63` · `src/infrastructure/stub-projects-port.ts:12-16` | **Kimlikli DoS / Redis şişmesi (CWE-770):** aktif herhangi bir üye (`read` token yeter) rastgele `projectId` ile `GET /projects/<uuid>/permissions/me` → her istek `SET NX gen:p:{t}:{uuid}` **TTL 30 gün** + `eff:` 300 s + WARN + 5 DB sorgusu; `isUuid(idOrKey)` varlık kontrolü yok, stub her uuid'yi proje sayar, `ensureGens` hesaptan **önce** koşar (M1 gerçek port gelse de yazılır). ADR-0006 `read` 600/dk → ≈ 864k kalıcı anahtar/gün/hesap; tenant 3000/dk → ≈ 15 GB/30 gün; Redis limiter/relay/L2 ile **paylaşılıyor** → `auth` fail-closed → login kesintisi (çapraz-tenant). Yetki kazanımı yok | read; grep `DEFAULT_GEN_TTL_SEC`; ölçüm (db): dev L2 13 anahtar, gen TTL ≈ 26 gün kalan (S-01) | `[karar gerekli]` (plan §7.5 "TTL 30 gün"; K7 yalnızca `genTtl ≥ l2Ttl` ister): `DEFAULT_GEN_TTL_SEC = 2 × l2Ttl`; `load()` projeyi port'tan önce çözer, bilinmiyorsa gen/L2 yazmaz (yalnızca L1); WARN seyrelt (BL-106); unit "port bilmiyorsa `setIfAbsent` çağrılmaz" + hardening "100 rastgele projectId → gen anahtar artışı 0" | açık |
| BL-94 | authz | MEDIUM [karar gerekli] | `src/infrastructure/drizzle-authz-repository.ts:119,167,177,192,205,218,311,359,374,410,418,474,482,491,508,525,545,564,596,619,643,682` | 32 `.where(` / **0** tenant filtresi (`tenantId` yalnızca INSERT/ON CONFLICT/join); izolasyon tek hat RLS — **BL-54 kalıbının authz örneği**, aynı karar (tek karar, iki modül) | graf: `.where(eq(x.id,` 6, `eq(x.tenantId` 1 (join); test: yalnızca RLS `authz.test.ts:75` (S-02) | BL-54 ile birlikte: `and(eq(t.tenantId, ctx))` (BL-11 brand taşıyıcı) + kaynak-tarama "infrastructure `where(` içinde `tenantId` zorunlu" | açık |
| BL-95 | authz | MINOR [karar gerekli] | `src/application/users-with-permission.ts:50-116` | Grantee ters çözüm kuralları (anyone koşulsuz → all_active, koşullu/dinamik atlanır, role → aktör → grup, aktif süzgeci) application'da, domain karşılığı yok — `browse.ts` `computeBrowsable` emsalinin aksine; 66 satır | read (A-03) | Domain `resolveGranteeCandidates(...)` saf; ADR-0004 Perf M10 toplu-port refactor'üyle aynı PR (yeniden açma değil, katman notu) | açık |
| BL-96 | authz | MINOR | `src/domain/invalidation.ts:52-97` · `src/events/cache-invalidator.consumer.ts:49-57` | Eşleme 7 `case` `switch` + consumer'da ayrı 7 elemanlı `eventTypes`; iki yer senkron, unutulan event `default → []` sessiz (OCP) | read; test `invalidation.test.ts:291` yalnızca `toContain` (A-04) | `INVALIDATION_HANDLERS: Record<eventType, handler>`; `eventTypes = Object.keys(...)`; eşitlik testi | açık |
| BL-97 | authz+db | MINOR [karar gerekli] | `src/infrastructure/drizzle-authz-repository.ts:105-691` · `src/application/ports.ts:81-185` | 691 satır / 7 ad-alanı tek closure; ~40 metotlu port her fabrikaya bütün (ISP); `module-table-ownership.test.ts` allowlist'i **bu tek dosyayı** adlandırır → bölme allowlist'i değiştirir (BL-57 kalıbı) | read; graf outline 48 sembol (A-05) | `infrastructure/drizzle/{roles,role-actors,schemes,grants,assignments,effective-browse}.ts` + birleştirici; `Pick<AuthzRepository,…>`; allowlist dizin bazlı | açık |
| BL-98 | authz | MINOR (teyit ×2) | `src/application/ports.ts:103,140,183` · `drizzle-authz-repository.ts:210-220,414-420` · `testing/in-memory.ts:339-343,469-471` · `l1-cache.ts:48-50` · `cache-invalidator.consumer.ts:15-21` | Ölü kod: `roleActors.listForRole` ve `grants.count` (port + 2 implementasyon, çağıran 0 — plan sapması 3 "removed listesi" düştü), `L1Cache.delete` çağıran 0, `CacheInvalidatorDeps.clock/log` kullanılmıyor; `browse.grantsFor(permission: string)` `Permission` tipi varken string; **`AuthzCacheStore.mget`** port + 2 impl çağıransız (test-architect eki) | grep çağıran 0 (src+test) (A-06 + D-04 + T) | Sil; deps daralt; `Permission` tipi; ya da "M9 audit için rezerve" yorumu | açık |
| BL-99 | authz | MINOR | `drizzle-authz-repository.ts:57-63,73-79,84-86` · `src/application/dto.ts:25` · `testing/in-memory.ts:594,651` | Aynı `{field, in: [...]}` kopyası ×5 (`toGrant`, `toRule`, `toConditionColumn`, `toGrantDto`, fake ×2), üç nominal tip; DB satırı cast'leri doğrulamasız (`row.permission as Permission`, `row.granteeType as GranteeType`) | read; ADR notu "`GrantCondition.in` mutable" (A-07; BL-66 kalıbı) | Tek `cloneCondition()` (domain) ya da tip eşitliği; `GranteeTypeSchema`/`PermissionSchema` ile daralt | açık |
| BL-100 | authz | MINOR [karar gerekli] | `src/infrastructure/memory-cache-store.ts:5-16` · `src/index.ts:214-217` | Test kancaları (`failNext`, `onCall`, `calls`) üretim infrastructure'ında ve public barrel'da; üretimde bellek fallback kullanılmıyor (fail-safe = DB) → plan §4 "(unit test + fallback)" fiilen test | grep apps/api/src → yalnızca `createRedisCacheStore` (A-08) | `src/testing/memory-cache-store.ts` (+ `@orbit/authz/testing`) ya da saf adaptör kalır, kancalar `withFaults(store)` sarmalayıcısında | açık |
| BL-101 | authz | MINOR [karar gerekli] | `src/http/routes.ts:58-63,60,155` | `resolveProjectId` (`:projectIdOrKey` → id) http'de → PUT permission-scheme'de `assertTenantAdmin` **http'den** çağrılıyor (tek http-taraflı yetki çağrısı) ve application `assignScheme:99` yineliyor; `authz.deps.projects` http'den okunuyor (BL-45 kalıbı); ADR-0004 L1 "önce yetki, sonra anahtar" korunmalı | search_code yetki çağrısı http 1; read (A-09) | `projectAuthz.resolveProjectId(ctx, idOrKey)` application'da (yetki sonrası çözüm); http parse → komut → kod; `deps` http'den okunmaz | açık |
| BL-102 | authz | MINOR | `src/http/routes.ts:80,85,99,104,113,125,131,157,170` | `request.body as never` ×9 — application imzası tipli (`input: RoleInput`) ama gövdede `parseOrThrow` ile ham girdiyi yeniden ayrıştırıyor; cast imzanın yalan söylediğini gösterir | grep 9 (A-10; bkz. BL-09) | BL-09 kararı "sınır application": komut imzası `input: unknown` → cast'ler düşer | açık |
| BL-103 | authz | MINOR [karar gerekli] | `src/index.ts:71-72,161-220` | Public API genişliği: `deps`/`loader` + domain içleri (`diffGrants`, `grantKey`, `EffectiveRulesSchema`, `normalizeCondition`, `BUILTIN_ROLES`…) + `L1Cache`/fake'ler/`createDrizzleAuthzRepository` barrel'dan açık (~60 export) vs ADR-0004 "dar arayüz"; M1+ modülleri `diffGrants`'a bağlanabilir, modül sınırı testi (bilinen eksik) görmez | graf `index.ts` inbound 80 kenar (çoğu test); read (A-11) | Barrel = karar API + port tipleri + provisioning + consumer fabrikaları + routes; yardımcılar `@orbit/authz/testing`; `deps`/`loader` yalnızca testing'den | açık |
| BL-104 | authz+api | MINOR | `src/index.ts:45` · `src/infrastructure/l1-cache.ts:23` · `apps/api/src/authz.ts:48` · `project-authz.commands.ts:80-87,200-207` · `schemes.commands.ts:174-181` | L1 varsayılanı `{ttlMs:500, maxEntries:20_000}` ×3 (composition root `DEFAULT_L1`'i yeniden yazıyor); `ConflictError('…varsayılan scheme yok', {reason:'NO_DEFAULT_SCHEME'})` ×3 | grep (A-12) | `DEFAULT_L1` tek kaynak; domain `noDefaultSchemeError()` | açık |
| BL-105 | authz | MINOR | `provisioning.ts:38-120` · `referential-cleanup.consumer.ts:36-102` · `users-with-permission.ts:50-116` · `events.ts:34-43` · `ports.ts:104-110` · `l1-cache.ts:17-24` · `redis-cache-store.ts:24,37` | Uzun fonksiyon ×3 (82/66/66), 5 parametre ×2 (`publishAuthzChanged` × 15 çağrı, `insertMany`), overload ctor (`options \| number` — sayı biçimi kullanılmıyor), ham `new Error` ×2 | read (A-13) | `ensureBuiltinRoles`/`ensureDefaultScheme`/`seedDefaultGrants`; `{aggregate, change, invalidate}` nesnesi; tek ctor; `UnavailableError('cache')` | açık |
| BL-106 | authz+api | MINOR / Düşük (teyit ×2) [karar gerekli] | `src/application/effective-loader.ts:147-153` · `src/infrastructure/stub-projects-port.ts:12-16` | Stub port her uuid'ye proje döner → `!assignment && project` → `log.warn('proje için scheme ataması yok…')` **her soğuk miss'te, seyreltmesiz** (M1 öncesi tüm projeler atamasız; 500 aktif çift ≈ 100 WARN/dk); `cacheWarn`'daki 30 s seyreltme burada yok; BL-93'ün log bileşeni | read; stub `apps/api/src/authz.ts:47` üretimde; acme 0 atama (A-14 + D-01) | M1'e kadar `debug` ya da tenant+proje başına 30 s seyreltme; M1 `initProject` kapatır | açık |
| BL-107 | authz | MINOR | `src/application/decision.ts:69-74` ↔ `src/domain/effective.ts:72-74` | `isTenantAdmin` evaluate'in 1–3. adımlarını (`status !== 'active' \|\| !isTenantAdmin → false; tokenScopes undefined \|\| scopeCovers(admin)`) application'da yineler — karar sırası **ikinci yer** | read (A-15) | Domain `isTenantAdminActor(membership, actor)`; `evaluate` ve `isTenantAdmin` onu çağırır | açık |
| BL-108 | authz | LOW [karar gerekli] | `src/application/project-authz.commands.ts:197-231` | `initProject` `creatorId`/`leadId` tenant üyeliğine karşı doğrulanmadan `Administrators` aktörü yapılıyor (`assertActorsExist` yalnızca `setRoleActors:173` ve grants'te) — M1 `createProject` istemci `leadId`'sini doğrulamazsa uyuyan yetki; çağıran henüz yok (latent) | read (S-03) | insert öncesi `assertActorsExist(deps, ctx, adminUserIds…, 'leadId')`; unit "üye olmayan leadId → 422" | açık |
| BL-109 | api (authz uçları) | LOW (test boşluğu) | `apps/api/test/integration/hardening.test.ts:210-225,244-318` | IDOR probe listesinde authz yalnızca `GET /permission-schemes/:id`; yazma uçları (`PATCH/DELETE /permission-schemes/{A}`, `…/grants`, `PUT /projects/{A}/roles/{roleA}/actors`, `PUT /permission-schemes/default`) ve `read` token → authz yazma → 403 probe'u yok; kod doğru, regresyon kapısı yok. Test-architect eki: davranış testi olmayan uçlar `PUT /permission-schemes/default`, `PATCH /permission-schemes/:id`, `PUT …/:id/grants` (replace), `PATCH /project-roles/:id` başarı | test: probe listesi (S-05 + T) | 5 yazma ucu (B çerezi + A id'leri → 404) + 2 scope satırı — tur 4 ile | açık |
| BL-110 | authz | LOW | `src/application/effective-loader.ts:216-217,247-248` · `drizzle-authz-repository.ts:57,73` | L2 `safeParse` hatası sessiz (`return null`, WARN yok, `misses` sayılır) → bozuk/kurcalanmış L2 girdisi (N3 sinyali görünmez) **kalıcı** miss = her 500 ms DB; DB satırı `permission` katalogla doğrulanmıyor | read; test `effective-loader.test.ts:89` "corrupt → miss" WARN assert yok (S-06) | Seyreltilmiş `warn` + `stats.parseErrors`; `toRule` bilinmeyen izinli satırı düşürüp `warn` | açık |
| BL-111 | authz | Düşük | `drizzle-authz-repository.ts:275-293,486-497` · `referential-cleanup.consumer.ts:58,72` · `roles.commands.ts:119` | `deleteByGrantee`/`deleteByActor` `RETURNING *`/`role_id` → çağıran yalnızca `.length` (roles.commands sonucu hiç kullanmıyor); 5000 aktörlü kullanıcıda ~100 KB gereksiz sonuç | ölçüm: 6 satır 0,12 ms / 47 satır 0,12 ms (D-02) | `rowCount` / `RETURNING 1` varyantı; `Grant[]` gerekiyorsa ayrı metot | açık |
| BL-112 | authz+db | Düşük [karar gerekli] | `src/application/grants.commands.ts:147-153` · `project-authz.commands.ts:183-193` · `packages/db/src/outbox.ts` | `grants.replaced`/`role_actors.replaced` payload'ı diff taşıyor, sınırsız: ≤ 1000 GrantDto × 2 ≈ 600 KB, ≤ 5000 RoleActor × 2 ≈ 600 KB tek outbox satırı + Redis stream girdisi; outbox'ta payload boyut sınırı yok; ADR diff'i audit (M9) için istiyor | hesap; consumer zod parse 13 KB → p99 0,35 ms ölçüldü, 600 KB ≈ 15 ms tahmin (D-03) | Payload üst sınırı (ör. 256 KB) + aşımda özet (sayı + id listesi) — M9 planında karar | açık |
| BL-113 | authz | Düşük | `test/integration/authz.test.ts:471-539` | `#10 performance` her koşuda 14 200 iterasyon = **5 260 ms** (int süresinin %58'i); assert yok (rapor); gate yok | ölçüm: int 188 test 9,06 s (D-05) | `ORBIT_MEASURE=1` gate ya da CI'da N'i 10× küçült; ölçüm modunda tam N | açık |
| BL-114 | authz | Düşük [karar gerekli] | `src/testing/seed.ts` | 5000 üye / 176k grant ölçek seed'i repoda **yok** (yalnızca 10 kullanıcılı world); P3 perf-review ve bu turun EXPLAIN'leri ad-hoc üretildi → tekrar üretilemez (bu turda test DB'ye kalıcı yazım izin sistemince reddedildi → rollback/temp replika) | read (D-06) | `ORBIT_MEASURE` gate'li `seedScale({users:5000, grants:176k})` (repo `insertMany`, ayrı tenant, teardown) + EXPLAIN raporu testi | açık |
| BL-115 | authz | Orta (test boşluğu, risk Y) | `src/infrastructure/drizzle-authz-repository.ts` (44 metot; int 33 + apps/api 3) · `test/integration/authz.test.ts` | **8 metot gerçek Postgres'te hiç koşmadı:** `schemes.setDefault` (FOR UPDATE + 23505 → 409 yarışı), `roles.delete` (aktör **CASCADE**), `roleActors.deleteByProject`, `schemes.update`, `roles.insert/update` (+ ölü 2); `deleteByActor`/`deleteByGrantee` yalnızca `group`; RLS çapraz UPDATE/DELETE → 0 satır assert'i yok (`#2:75-127` yalnızca okuma 0 + INSERT 42501 + FK 23503); gerçek Redis'te L2-hit (`stats.l2Hits`) int'te hiç assert yok; `lower()` ↔ `toLowerCase()` İ/ı farkı 0 | test `[elle]` (T-01) | int: "setDefault eski false/yeni true; ×5 `allSettled` → tam 1 kazanan", "`roles.delete` → aktör CASCADE", "B ctx'inde `roles.update(A.id)` → null / `deleteMany(A)` → 0" (BL-94 ile), L2-hit assert | açık |
| BL-116 | authz | Düşük (flaky adayı) | `test/unit/application/matrix.app.test.ts:52-70` · `test/integration/authz.test.ts:239-255,#5–#7,#10` | Sıra bağımlılığı: "ikinci geçiş cache'ten" `it.each`'in önce koşmasına bağlı; int `#7` qa grubunu siler (aktör + grant) → `#5` (C01/C06/L01, browsable carol) sonra koşarsa kırılır, `#6` gen'i elle bump'lıyor, `#10` `l1.ttlMs` mutasyonu → `--sequence.shuffle` ile **2 dosya kırmızı beklenir** (hiç koşulmadı) | test `[elle]` (T-02) | Testleri kendi verisini kuran bloklara ayır; CI'da bir kez shuffle (BL-90 ile aynı kalıp) | açık |
| BL-117 | authz | Düşük (test boşluğu, risk O) | `src/domain/scheme.ts` · `src/domain/role.ts` | Üç limit invariant'ı **0 test**: `assertRoleLimit` (100), `assertSchemeLimit` (200), `assertGrantLimit` (1000; replace aritmetiği `current − remove + add`); `diffGrants` sıra korunumu 0; `setRoleActors` > 5000 / `replace` 1000 sınırı application'da 0 | test `[elle]` (T-03) | Sınır çiftleri (`n`/`n+1`) domain unit + replace aritmetiği | açık |
| BL-118 | authz | Düşük (LSP, BL-47 kalıbı) | `test/unit/application/commands.test.ts:395-398` · `src/testing/in-memory.ts` ↔ `drizzle-authz-repository.ts` (`listForProject*`) | Test fake'e özgü aktör sırasını (`[kate, frank]`, ekleme sırası) kilitliyor; Drizzle `(roleId, type, id)` sıralar → `[frank, kate]`; `insertIfAbsent` FK yolu Drizzle'da ham 23503, fake sessiz; ortak sözleşme testi 0 (architect bu turda "LSP temiz" dedi — sıra/FK farkı envanterde çıktı) | test `[elle]` (T-04) | Sırasız karşılaştırma (`arrayContaining`) ya da fake'i Drizzle sırasına hizala; sözleşme testi (BL-47 paketi) | açık |
| BL-119 | authz+api | Düşük (test boşluğu, risk O) | `src/application/provisioning.ts` · `src/index.ts` (`createTenantProvisioningPort`) | Paralel çift provisioning (`allSettled(2×)` → 3/1/46, 1 event) 0; `DEFAULT_SCHEME_NAME_TAKEN` 0; kısmi durumlar (roller var / scheme yok) 0; **`createTenantProvisioningPort` — üretim provisioning yolu (`apps/api/src/identity.ts:73`, `cli/shared.ts:67`) — 0 test**; outbox `actorId` → `actor_id` 0 | test `[elle]` (T-05) | int paralel provisioning; port unit; `DEFAULT_SCHEME_NAME_TAKEN` | açık |
| BL-120 | authz | Düşük (test iddiası boş) | `test/integration/authz.test.ts` `#11` · `test/unit/application/effective-loader.test.ts:104-152` | `#11 "Redis kapalı … recovers when back"` başlığı **geri dönüşü assert etmiyor** (Redis hiç geri gelmiyor); `writeL2` denenmez 0 (Redis store sayaçsız); seyreltme int'te 0 (`cacheWarnIntervalMs:0`); L1 kapalı (`ttlMs=0`) → "L1 çalışır" int'te 0 (unit'te var :104-119, :137-152) | test `[elle]` (T-06) | Başlığı düzelt ya da geri dönüş senaryosu ekle (Redis kapat → aç → L2 yeniden yazılır); seyreltme aralık sınırı | açık |
| BL-121 | authz | Düşük (test boşluğu, risk O) | `src/application/decision.ts` · `src/application/events.ts` | `decision.ts` parse hataları **0** test (`canAny([])`, geçersiz aktör/scope/uuid — 9 hata mesajı testlerde 0 eşleşme); askıdaki/none admin 0 (BL-107); outbox `authzChangedInput` `actorId/requestId` 0 assert (BL-82 kalıbı); `DEFAULT_GEN_TTL_SEC` (2 592 000) ve `genTtlSec/l2TtlSec` değeri hiçbir yerde assert yok (BL-93) | test `[elle]` (T-07) | Parse hata tablosu; admin+suspended → 403; `actor_id` projeksiyonu; TTL invariant testi | açık |
| BL-122 | authz | Düşük | `test/unit/domain/browse-and-property.test.ts:113` | Property testinde `uuidArb = fc.constant(null).map(uuidv7)` → fast-check seed ile **yeniden üretilemez** karşı örnek (uuidv7 gerçek saat/rastgelelik) | test `[elle]` (T-08) | `fc.uuid({ version: 7 })` ya da seed'li üretici | açık |
| BL-123 | authz | Düşük (test boşluğu, risk O) | `src/domain/effective.ts` matris · `src/domain/condition.ts` · `src/application/users-with-permission.ts` | Matris 167 satır 6 adım sırasını ve `*_own`'ı kapsıyor ✓ ama **statik-önce-dinamik sırası yalnızca `rule` içeriğinde** (0 assert; H08 ivan assignee+DEV); `tokenScopes: []`, `kind:'service'`, çok klausüllü koşul, dizi attr (`labels`) matriste yok; `cf:` sınırı 48 / 200 kar. / trim / NFC 0; users-with-permission 3 dal (koşullu statik atlanır, scheme yok, lead'siz) 0 | test `[elle]` (T-09) | Matrise 5 satır + `rule.granteeType` assert'i (H08); condition sınır çiftleri | açık |

**BL-03 karar önerisi (db-specialist, tur 3 verisiyle):** sorun gerçek ve Zod zarfının içinde — tek klausül ×
50 uuid **2 050 B (sığar)**, iki klausül × 35+ uuid ya da tek klausül × ~14 adet 200 karakterlik değer →
**54000** (bugün 500); Zod tavanı 51 387 B; btree sınırı 2 704 B. Mevcut dağılım %100 `[]` (5 B) → hash
sütunu boyut kazandırmaz, gerekçe **tavan kaldırmak**. Öneri **(b) generated sütun**:
`0004_permission_grants_condition_hash.sql` — `ADD COLUMN condition_hash text GENERATED ALWAYS AS
(md5(condition::text)) STORED` (immutable; tablo küçük → düz ALTER, büyük tabloda `-- transaction: false`
+ CONCURRENTLY), `DROP CONSTRAINT permission_grants_unique`, aynı adla `UNIQUE NULLS NOT DISTINCT (tenant_id,
scheme_id, permission, grantee_type, grantee_id, condition_hash)`; Drizzle `generatedAlwaysAs` +
`unique().nullsNotDistinct()`; `insertIfAbsent` ON CONFLICT hedefi `condition` → `condition_hash`
(`drizzle-authz-repository.ts:457-466`); `-- down` tersi. Hash kararlılığı: jsonb text çıktısı kanonik +
`normalizeCondition` dizi sırası sabit → aynı mantıksal koşul aynı hash; `condition` veri olarak kalır. Ek
savunma: Zod serileştirilmiş toplam ≤ 8 KB + `pg-errors` 54000 → `ValidationError` (BL-56 ile). Reddedilen:
(d) yalnızca Zod tavanı ≤ 1,5 KB (meşru `labels in [50 id]` listelerini yasaklar); (a) sha256 (65 B,
gereksiz). → BL-03 satırı bu öneriye işaret eder.

### ERTELENDİ — ADR-0004 Perf / plan kararlı, bulgu değil (izleme; ölçüm eklendi)

| Kalem | Kaynak | Not / ölçüm |
|---|---|---|
| **L1 byte bütçesi** (giriş sayısı yerine) | ADR-0004 Perf | **ölçüm:** 20 000 giriş = 72 MB (10 kural) / 198 MB (46 kural, Default scheme) / 440 MB (115 kural) × 2 cache. **Güvenlik notu (security):** tenant admin 1000 × ~2,6 KB koşullu `anyone_logged_in` grant'i + rastgele projectId (BL-93 vektörü) → eff girdisi ≈ 2,7 MB × sayı bazlı sınır → API process OOM (çapraz-tenant) → **öne alınması önerilir** |
| `filterUsersWithPermission` kullanıcı başına `can()`; `usersWithPermission` grup üyeleri toplu port | ADR-0004 Perf (M10) | **ölçüm:** 5000 kullanıcı ≈ 1,8 s (hepsi L2 hit, p50 0,365 ms) … 36 s (hepsi soğuk, p50 7,2 ms) |
| gen üretimi pipeline içinde `SET NX GET` (ilk temas +1..3 RTT) | ADR-0004 Perf | **ölçüm:** ardışık `SET NX GET` × ~0,37 ms |
| `listRoleActors` rol bazlı keyset sayfalama | ADR-0004 Perf | `listForProject` 125 satır 0,22 ms; ≤ 100 rol × 5000 aktör sınırsız yanıt |
| `setDefault` fazladan `FOR UPDATE` | ADR-0004 Perf | 0,03 ms / 4 buffer |
| `explain` / `usersWithPermission` HTTP'ye açılmadı; `initProject` çağıranı, `project.*` event şekilleri, gerçek `ProjectsReadPort` — M1; OpenAPI | ADR-0004 Ertelenen | doğrulandı: `src/http` 0 · pozitif 29 · filtre 14; `PROJECT_EVENTS` adları `domain/invalidation.ts:19`'da (M1'de contracts'a) |
| Plan §13 karar 5 — grant/scheme değişimi → tenant gen | M7-authz.plan.md | **ölçüm:** 1 SET / 1 RTT; alternatif (scheme → atanmış projelerin p gen'leri) yalnızca ADR notu |
| Redis harness anahtar temizliği | M7-P4 §9 | **ölçüm:** dev Redis'te **66 artık test anahtarı** (4 harness ön eki × 16 gen, TTL ≈ 29 gün; 2 `events` stream'i; toplam Redis 1,18 MB); bu koşu 0 sızıntı |
| `ensureGens` sıralı `await` | ADR "gen üretimi pipeline" | `effective-loader.ts:81-86` |

### Denetlendi — uygun (kanıtla)

- **Katman (graf, olumlu-liste):** domain → db/infrastructure 0 · pozitif 49 · filtre 8; domain'de `Date.now|new Date|Math.random|randomUUID|process.env|console|uuidv7(` 0 · pozitif 9; dış paket literal domain 0 · pozitif 15; application → infrastructure 4 kenar = bilinen `L1Cache` + `TenantTx` tip ×3 (BL-11); http'de SQL 0 (8 eşleşme = application API adları + `db.tenant(` tx sınırı `routes.ts:54`, plan §9); modül sınırı çapraz 0 (4.3 gruplama; pozitif 701); `src/testing/` üretimden 0 (18 satır hepsi testing→testing); tablo sahipliği `schema.`/`.from(` yalnızca `drizzle-authz-repository.ts`; `tx.(select…)(` infrastructure dışı 0 · pozitif 5; composition root dışı adaptör yalnızca fabrika varsayılanları (BL-65 authz'de 3 yer: `index.ts:58-59,99-100`, `events/consumers.ts:29-30`). **Kararlar:** `effective-loader.ts:7` → `l1-cache.ts` için öneri: **port değil** — I/O'suz saf veri yapısı, `Clock` inject, tek implementasyon → dosyayı `application/l1-cache.ts`'e taşı (4.2 kenarı 0 olur; port = overengineering). `routes.ts:8` → barrel tipi: BL-101/BL-103 ile dar `AuthzRoutesOptions`. Modules→modules kaynak-tarama testi: `no-cross-module-import.test.ts` — `from ['"]@orbit/(identity|authz|…)` yalnızca `apps/**` ve testlerde (BL-103 ile anlamlı).
- **Use-case kalıbı ve outbox:** use-case başına dosya korunmuş (roles/schemes/grants/project-authz + decision + provisioning); her komut tam 1 `authz.changed` aynı tx, değişiklik yoksa event yok (atomiklik int :409); `docs/events.md:67` 11 `kind` ↔ contracts `AuthzChangeSchema` uyumlu; consumer'lar `defineConsumer` + `ctx.tx`/`event.tenantId`, idempotans runner'da `markProcessed` aynı tx; cleanup 2. teslim 0 satır → event yok (int :363); invalidator yeniden SET zararsız; payload'larda yalnızca id (PII yok). **LSP:** in-memory fake ↔ Drizzle aynı sözleşme (ad tekilliği `lower()`, builtin/default partial unique → `ConflictError`, FK → `ValidationError`, RESTRICT → `ConflictError IN_USE`, `schemes.delete` `is_default=false` koşulu, CASCADE, sıralama) — BL-47'nin aksine sapma yok.
- **B (BOLA):** 14/14 yazma+browse application fonksiyonunda yetki çağrısı ilk `await` (search_code 17; `assert(browse)` getScheme/listRoleActors, `isTenantAdmin ∨ assert(project.admin)` setRoleActors, diğerleri `assertTenantAdmin` lookup'tan **önce** → varlık kehaneti yok); `initProject`/`provisionTenantDefaults` bilinçli yetkisiz (çağıran modül, HTTP'de yok); okuma uçları yalnızca aktif üye (pipeline `authenticate.ts:130`); `permissions/me` browse edemeyene `[]` (L2); admin token ≠ tenant admin (üyelik bayrağı taze, scope yalnızca daraltır; unit `commands.test.ts:54`). Grantee doğrulaması tenant tx'inde (BL-52 tenant yarısı uygun): `assertActorsExist` `getMembership`/`groupExists`, `project_role` grantee `repo.roles.list(ctx)`; çapraz tenant 422.
- **A/D/E/H sıfır-kontroller:** `BYPASSRLS|SET ROLE|row_security|SECURITY DEFINER|_MIGRATOR` 0 · pozitif 112 · filtre 6; `sql.raw|z.any|passthrough|console.|pino(` 0 · pozitif 28 · filtre 7; `rateLimit: false|@fastify/cors|helmet|statement_timeout|db.(db|sql)|err.message|err.stack|offset|PageQuery` 0 · pozitif 131 · filtre 14; `sql\`` şablonları parametreli (`:135,327,386-387,627`); `.execute` yalnızca `FOR UPDATE`; route param şemaları strict 5/5, contracts girdi 12/12; `looseObject` 8 yalnızca tüketilen iç event payload'ları; mass assignment: `tenantId/createdBy/assignedBy/isBuiltin/isDefault` sunucudan; log 6 çağrı kimlikleyici + `err` (BL-01 sink: `effective-loader.ts:69`, `pg-errors.ts:41-55`); hata gövdeleri sabit mesaj + id; yazma uçları 12/12 `LIMIT_ADMIN`; `cache-control: no-store`; sayfalama yok (küçük tablolar; `listRoleActors` ERTELENDİ). `decision.ts:94` `ForbiddenError.details.reason` (`token_scope`/`no_grant`) istemciye çıkar — security: bilgi sızıntısı değil (yetkili aktörün kendi kararı).
- **Sorgu ↔ index (ölçekli replika):** `loadRules`/`listForScheme`/`grantsFor`/`count` → `permission_grants_unique` ön eki `(tenant_id, scheme_id)`; `staticSchemeIds`/`leadSchemeIds`/`roleProjectIds` → `by_permission` (index-only; `roleProjectIds` BitmapOr `by_actor` + `by_permission` 690 buffer 2,1 ms); `deleteByGrantee` → `by_grantee` partial; `deleteByActor` → `project_role_actors_by_actor` Index Cond (47 satır 0,12 ms); `deleteByProject` PK ön eki (125 satır 0,42 ms); `findById` PK. Boyutlar @177k grant: tablo 25 MB, index'ler 55 MB (2,2×; gerekçeler migration yorumlarında). B5 map-async 0 · pozitif 3 · filtre 181; JSONB `@>|->>|jsonb_path` 0 · pozitif 4 (docs). Consumer event başına: invalidator 0 SQL + 1 pipeline; cleanup 3 SQL + processed_events.
- **Test süresi (F):** unit 410 test 1,64 s; int 188 test 9,06 s (`#10` 5,26 s — BL-113; `#5` 293 ms; `#11` 155 ms); DB adı `orbit_test_authz` ✓; Redis bu koşu 0 sızıntı.
- **Bağımlılıklar (G):** `drizzle-orm ^0.45.2`, `fastify ^5.12.4`, `ioredis ^5.11.1`, `zod ^4.6.4`, `postgres ^3.4.9`, dev `fast-check ^4.10.0` — `pnpm audit` tur 4.
- CBM kapsam: `authz.test.ts` parse_partial :396/:440 (yalnızca test) — etkisi yok.

### Test envanteri (test-architect, envanter modu)

Coverage aracı yok → dal analizi `[elle]`. Unit yeşil: 8 dosya · 410 test · 2,09 s duvar (test 759 ms; en
yavaş dosya `browse-and-property` 241 ms; property "monotonicity" 61 ms); `test:int` bu turda koşulmadı
(db-specialist: 188 test 9,06 s, `#10` 5 260 ms). `--sequence.shuffle` hiç koşulmadı (BL-116). (İlk
envanter denemesi oturum limitine takıldı; ikinci deneme baştan koştu.)

**Özet:** `kaynak 37 TS (src) · doğrudan testli 24 (dolaylı 9 · altyapı/tip 4) · eksik dal ≈ 70 [elle]
(Y 3 / O ≈ 35 / D ≈ 32) · reviewer bulgusu için test var 2 (BL-95, BL-100) / kısmen 5 (BL-94, BL-97,
BL-101, BL-107, BL-110) / yok 12` — bugün kırmızıya dönecek test **0/19**; shuffle ile **2 dosya kırmızı
beklenir**.

| Dosya | Dışa açık | Testli | Test dosyası · tür | Eksik dallar (kısa) | Risk |
|---|---|---|---|---|---|
| domain/effective.ts | 4 + 3 tip | 4 | `evaluate.matrix.test.ts:36-71` (167 satır CSV) + `browse-and-property:162-250` property ×3; aynı CSV `matrix.app` + int `#5` | 6 adım sırası ✓ (M12/M10/A11/O02), `*_own` ✓ (O01/O03, B12/C08/E14/H17), issue≠proje ✓; statik-önce-dinamik yalnızca `rule`'da (BL-123) | D |
| domain/condition.ts | 4 | 4 | `permissions-condition:91-165`; property :252-264 | `cf:` sınırı, 200 kar., trim, NFC 0 (BL-123) | D |
| domain/scheme.ts · role.ts · defaults.ts · permissions.ts · browse.ts | 12 · 6 · 3 · 6 · 2 | 8 · 4 · 3 · 6 · 2 | `permissions-condition`; `browse-and-property:30-108` | `assertGrantLimit`/`assertSchemeLimit`/`assertRoleLimit` **0** (BL-117); `diffGrants` sıra 0; lead eşleşip `leadSchemeIds` boş 0 | O |
| domain/invalidation.ts | 5 + `PROJECT_EVENTS` | 5 | `invalidation.test.ts:27-221` | 7 `case` mutlu yol ✓, `dedupe` ✓; bozuk payload yalnızca memberUpdated `{nope:1}` (:129); contracts tipiyle literal 0 (BL-92) | O |
| application/decision.ts | 8 | 8 | `matrix.app:39-180`; int `#5` | `hideAsNotFound:false` ✓; **parse hataları 0** (BL-121); askıdaki admin 0 (BL-107) | O |
| application/effective-loader.ts | 3 | 3 | `effective-loader.test.ts:14-179` (10); int `#5/#6/#10/#11` | L1/L2/DB ✓, gen yarışı ✓ :70-87 (deterministik), fail-safe ✓; bozuk L2 → WARN/`stats` 0 (BL-110); port bilmiyorsa gen üretimi engellenmiyor (BL-93); `genTtlSec` assert 0; atamasız proje WARN'ı her koşuda üretilip :10-12'de **süzülüyor** (BL-106) | O |
| application/{roles,schemes,grants,project-authz}.commands.ts | 5 · 6 · 4 · 5 | 20/20 | `commands.test.ts:25-487`; int `#3/#6/#8`; `apps/api/test/unit/authz-routes.test.ts` | tam 1 event + no-op'ta event yok ✓; `initProject` ✓ :437-486, üye olmayan leadId 0 (BL-108); `roles.delete` CASCADE yalnızca fake; `add` 23505 yarışı int 0; >5000 / 1000 sınırı 0 (BL-117); outbox `actorId/requestId` 0 (BL-121) | O |
| application/provisioning.ts | 1 | 1 | `commands:489-557`; int `#9:432-468` | ikinci çağrı `created:false` ✓ unit + int; `BUILTIN_ROLE_NAME_TAKEN` ✓; `DEFAULT_SCHEME_NAME_TAKEN` 0, kısmi durum 0, **paralel 0** (BL-119) | O |
| application/users-with-permission.ts | 2 | 2 | `users-with-permission.test.ts:5-69`; int `#5:273-282` | 6/9 dal ✓ (anyone → all, user/group/role/lead, askıda süzgeci, dinamik atlanır, admin dahil değil); koşullu statik atlama / scheme yok / lead'siz 0 (BL-123) | D |
| application/{cache-keys,context,dto,events,ports}.ts | 1 · 2 · 3 · 2 · tip | dolaylı | — | `cacheKeys` ön ek `:` kırpma 0; `authzChangedInput` actorId/requestId 0 | D |
| events/cache-invalidator.consumer.ts | 2 | 2 | `invalidation:240-292`; int `#6`; worker `#6/#13` | t dokunulmaz / p+b+u değişir ✓; `eventTypes` ↔ switch eşitliği 0 (BL-96) | D |
| events/referential-cleanup.consumer.ts | 2 | 2 | `invalidation:294-372` (3 cause); int `#7:362-405` (yalnızca group_deleted) | kural yalnızca `handle()` üzerinden (BL-91); bozuk payload → `warnPayload` 0; `member_removed` `removedGrants=0` dalı 0; `project_deleted` int 0; ikinci teslim ✓ | O |
| events/consumers.ts · index.ts | 3 · 3 fabrika + ~60 re-export | 1 · 2 | `invalidation:243-257`; `helpers.ts:79`; `commands:523-538` | `createTenantProvisioningPort` **0** (BL-119); `DEFAULT_GEN_TTL_SEC` assert 0 | D |
| http/routes.ts | 20 uç | kapsam dışı (apps/api) | `authz-routes.test.ts` 8 unit; `http.test.ts #12`; `hardening:214` tek probe; `rate-limit.test.ts:441-459` 20/20 etiket | davranış testi olmayan uçlar: `PUT /permission-schemes/default`, `PATCH /permission-schemes/:id`, `PUT …/:id/grants`, `PATCH /project-roles/:id` başarı; `resolveProjectId` anahtar → id başarı dalı ve "önce yetki" 0 (BL-101); IDOR yazma probe 0 (BL-109) | O |
| infrastructure/drizzle-authz-repository.ts | 44 metot | 33 int (+3 apps/api) | int `#2/#3/#5–#9` | **8 metot gerçek PG'de hiç** (BL-115); RLS çapraz UPDATE/DELETE 0; L2-hit int assert 0 | **Y** |
| infrastructure/pg-errors.ts | 4 | 0 doğrudan | dolaylı int 23505 ×2, 23503 ×2 | 40P01/40001 → RETRY 0; iç içe `cause` 0; `insertIfAbsent` ×3 sarılmamış (ham PG hatası; ulaşılmaz) | O |
| infrastructure/l1-cache.ts · memory-cache-store.ts | 6 · 9 | 4 · dolaylı | `effective-loader:165-179`; tüm unit | TTL tam sınır (`>=`) 0, aynı anahtar yeniden set → sona taşınma 0, `delete` ölü; `expiresAtMs <=` sınırı 0; `AuthzCacheStore.mget` çağıransız (BL-98'e ek) | D |
| infrastructure/redis-cache-store.ts · outbox-adapter.ts · stub-projects-port.ts | 5 · 1 · 3 | dolaylı int · dolaylı int · 0 | harness; `#6` setMany; `#8` outbox | `readWithGens` gen'siz dal, `setMany([])`, pipeline hata dalı, `null results` 0; stub `findById` uuid-değil 0 | D |
| testing/{in-memory,seed,world,index}.ts | 15 · 3 · 20 · re-export | altyapı | tüm unit + int | fake ↔ Drizzle: `listForProject*` sırası (BL-118), `insertIfAbsent` FK yolu; ortak sözleşme testi 0; oracle `effectiveRulesFor` ↔ loader matrisle ✓ | O |

**Reviewer bulgularının test karşılığı:**

| Bulgu | Bugün | Önerilen test · beklenen renk |
|---|---|---|
| BL-91 | saf test yok — kural yalnızca `handle()` üzerinden (unit 3 cause, int `#7`) | refactor sonrası saf `invalidateForCleanup` unit · yeşil; kaynak-tarama "`events/**`'te `.repo.`/`publish` 0" · **KIRMIZI** (bugün 6 çağrı) |
| BL-92 | yok — literaller tipsiz; bozuk payload tek satır :129; cleanup `warnPayload` 0 | unit "`satisfies TenantMemberRemovedPayload` literal 4 şemadan geçer" · yeşil; karar sonrası "bozuk `groupMembersChanged` → `[{t}]` + WARN" · **KIRMIZI** |
| BL-93 | yok — N01–N03 P9 gen üretiyor, `setIfAbsent` sayılmıyor; `genTtlSec` assert 0 | unit "port bilmiyorsa `setIfAbsent` 0" · **KIRMIZI**; "`DEFAULT_GEN_TTL_SEC ≤ 2×l2TtlSec`" · **KIRMIZI** (2 592 000 vs 600) [karar] |
| BL-94 | tek hat — int `#2:75-127`; çapraz UPDATE/DELETE 0; HTTP yalnızca GET scheme | [karar BL-54] int "B ctx'inde `roles.update(A.id)` → null" · yeşil (RLS); BYPASSRLS bağlantıda **KIRMIZI** |
| BL-108 | yok — `commands:437-486` yalnızca üye creator/lead | unit "`leadId` üye değil → 422" · **KIRMIZI** [karar] |
| BL-109 | yok — `hardening:214` tek GET; scope bloğu authz ucu 0; app-katmanı write-token 403 ✓ `commands:54-63` | hardening 5 yazma ucu × 404 + 2 scope · yeşil beklenir — tur 4 |
| BL-110 | kısmen — bozuk L2 → allow ✓ (:89-101); WARN/`stats` 0; `toRule` bilinmeyen izin 0 | unit "bozuk L2 → 1 WARN + `parseErrors`" · **KIRMIZI**; int "`permission='x.y'` satırı düşürülür" · **KIRMIZI** |
| BL-95 | var (6/9 dal) | refactor sonrası saf unit; 3 ek dal · yeşil |
| BL-96 | yok — :291 `toContain(groupDeleted)` | unit "`eventTypes` ≡ switch anahtarları (7)" · yeşil (kilit) |
| BL-97 | int 33/44; 8 metot hiç PG'de değil (BL-115) | int setDefault yarışı + `roles.delete` CASCADE · yeşil beklenir |
| BL-98 | yok — 4 sembol test 0 (fake'lerde de var); `mget` de çağıransız | sil → test gerekmez [karar] |
| BL-100 | kullanım: `failNext` 5 / `onCall` 4 / `calls` 28 — yalnızca `effective-loader.test.ts`, `matrix.app:52-70`, `users-with-permission:63-68` | taşınırsa 3 dosya import değişir · yeşil |
| BL-101 | kısmen — `NOPE` → 404 (`authz-routes:186`); anahtar → id başarı 0; "önce yetki" 0 | HTTP fake port ile "bob + `PUT /projects/NOPE/permission-scheme` → 403 (404 değil)" · yeşil (kilit) |
| BL-106 | yok — WARN her unit koşusunda üretiliyor, :10-12 süzülüyor | unit "aynı (tenant, proje) 30 s içinde 1 WARN" · **KIRMIZI** [karar] |
| BL-107 | kısmen — write/admin token ✓ `commands:54-72`; askıdaki admin / none 0 | unit "admin+suspended → 403" · yeşil (kod doğru) |
| BL-111 / 112 / 113 / 114 | 0 — payload şekli ✓ boyut 0; `#10` gate 0 (`ORBIT_MEASURE` repoda 0); ölçek seed 0 | [karar] "1000 grant replace → ≤ 256 KB" · **KIRMIZI**; `#10` gate · yeşil |
| Özel: `evaluate` matrisi | 6 adım ✓, `*_own` ✓, issue≠proje ✓ | "H08 → `rule.granteeType='project_role'`" · yeşil (kilit) (BL-123) |
| Özel: provisioning | ikinci çağrı ✓ unit + int; **paralel 0** | int "`allSettled(2× provision)` → 3/1/46, 1 event" · yeşil beklenir (BL-119) |
| Özel: fail-safe `#11` | kararlar ✓, WARN `some` ✓, `cacheErrors>0` ✓; `writeL2` denenmez 0; seyreltme 0; "recovers when back" **assert yok** (BL-120) | başlığı düzelt ya da geri dönüş senaryosu |
| Özel: gen yarışı | var `effective-loader:70-87` — deterministik | — |

**Yavaş/flaky adayları:** BL-116 (sıra bağımlılığı, shuffle 2 dosya) · BL-122 (property seed yeniden
üretilemez) · gerçek saat: harness `FixedClock` ✓, `new Date()` yalnızca fixture zaman damgaları
(`authz.test:119,150,166,376`; `permissions-condition:235-237,251`; `in-memory.ts:88`) — flake değil, kural
ihlali; sabit bekleme authz'de yok (worker `authz-invalidation.test.ts:140,187` gerçek zaman → tur 4) ·
Redis: ön ek `orbit-test:<uuidv7>:authz` tekil ✓, `close()` SCAN+DEL yalnızca `afterAll` → yarıda kesilen
koşu 30 gün TTL'li anahtar bırakır (66 artık; M7-P4 §9 ERTELENDİ) · `#10` tek assert `p99 ≥ 0` (BL-113) ·
LSP: identity fake ↔ gerçek `IdentityReadPort` yapısal aynı (5 metot; `apps/api/src/authz.ts:46`
adaptörsüz → drift derlemede yakalanır), gerçek port sıralı / fake sırasız (tüketiciler Set — etkisiz) ·
determinizm: `buildWorld()` her koşuda yeni uuidv7 (yapı sabit), `seedWorldStore` deterministik.

### Tur özeti

**Sayım:** 33 bulgu (reviewer 24 + test envanteri 9; BL-91…BL-123), hepsi `açık` · tek eksende
**Yüksek 0 · Orta 3 (BL-91, BL-92, BL-115) · Düşük 30** · `[karar gerekli]` 10 (+ BL-93 TTL kararı) ·
ERTELENDİ 9 (izleme, ölçüm eklendi). Ajan etiketleriyle: MAJOR 2 · MEDIUM 2 · MINOR 13 · LOW 3 · Düşük 5 ·
test boşluğu/flaky 9 (çift-teyit birleşmeleri: BL-92, BL-98, BL-106). Kapılar: arch GEÇTİ · security
GEÇTİ · db GEÇTİ → **tur KAPI: GEÇ** (üç turun ilki). Reviewer bulguları için bugün kırmızıya dönecek test
**0/19**; **BL-03 karar önerisi** olgunlaştı (generated `md5` sütunu).

**En riskli 3:**
1. **BL-93 (MEDIUM, karar gerekli)** — kimlikli DoS: `read` token'lı herhangi bir üye rastgele
   `projectId` ile istek başına **30 günlük** Redis gen anahtarı + WARN + 5 DB sorgusu üretir; varlık
   kontrolü yok, stub her uuid'yi proje sayar, `ensureGens` hesaptan önce koşar. ADR-0006 limitleri altında
   ≈ 864k kalıcı anahtar/gün/hesap; Redis limiter/relay ile **paylaşıldığı** için `auth` fail-closed →
   login kesintisi (çapraz-tenant erişilebilirlik). Yetki kazanımı yok; düzeltme küçük (TTL + port kontrolü
   sırası), karar plan §7.5.
2. **BL-92 (MAJOR/LOW, teyit ×2)** — identity event payload şemaları authz'de iki kopya ve contracts
   tipine bağlı değil; alan adı değişirse derleme susar, `safeParse` fail → `[]` → `debug` → **sessiz
   invalidation kaybı** (grup grant'i / admin demotion bayatlığı ≤ 300 s); `authz.changed` dalı hata → `t`
   ile asimetrik. Contracts'a zod şemaları (identity turu ile ortak) + `z.ZodType<Payload>` bağı + hata → `t`.
3. **BL-115 (test boşluğu, risk Y)** — repository'nin 8 metodu gerçek Postgres'te hiç koşmadı:
   `schemes.setDefault` (FOR UPDATE + 23505 → 409 yarışı), `roles.delete` aktör CASCADE, `deleteByProject`;
   RLS çapraz UPDATE/DELETE assert'i yok. Kod doğru görünüyor ama en riskli yollar yalnızca fake'te.

Hemen arkasında: **BL-91** (cleanup consumer komut gibi — kural saf test edilemiyor), **BL-94** (tenant_id
WHERE — BL-54 ile tek karar), **BL-108** (M1'de `createProject` istemci `leadId`'sini doğrulamazsa uyuyan
yetki; bugün latent), ERTELENDİ **L1 byte bütçesi** (security: BL-93 vektörüyle OOM → öne alınmalı).

**Reviewer'ların birbirini teyit ettiği bulgular:**
- **BL-92** — architect (A-02 sözleşme/OCP) ve security (S-04 asimetrik hata modu) aynı satırları
  bağımsız buldu; test-architect contracts tipiyle literal testinin ve bozuk payload testinin (tek satır)
  olmadığını ekledi.
- **BL-98** — architect (A-06) ve db-specialist (D-04) `listForRole`'ü ölü buldu; test-architect
  `AuthzCacheStore.mget`'i ekledi (port + 2 impl, çağıran 0).
- **BL-106** — architect (A-14 stub → WARN) ve db-specialist (D-01 seyreltmesiz WARN) bağımsız; security
  S-01'in log bileşeni; test-architect WARN'ın unit'te üretilip süzüldüğünü gösterdi.
- **BL-93** — security bulgusu; db-specialist dev L2 gen anahtarlarının TTL'ini ölçtü (≈ 26 gün kalan);
  test-architect `setIfAbsent`'in sayılmadığını ve TTL'in hiç assert edilmediğini doğruladı.
- **BL-96 / BL-101 / BL-110 / BL-113** — reviewer bulgusu + test-architect'in "kilit yok / assert yok"
  teyidi.
- **Özel odaklar üç ajanla tutarlı:** `evaluate()` sırası (arch: tek yer; security: fail-closed, BOLA
  yolu yok; test: matris 6 adım ✓); fail-safe (arch: katman doğru; security: ayarlar korunuyor, L2
  şekil-doğrulanıyor; db: Redis kapalı +0 ms, yavaş +≤ 50 ms tx içinde; test: `#11` "recovers" iddiası boş
  → BL-120); provisioning (üçü de idempotans iki katta ✓; test: paralel senaryo 0 → BL-119).
- **Kısmi çelişki:** architect "LSP temiz" (fake ↔ Drizzle sözleşme eşit) derken test-architect
  `listForProject*` sıra farkını ve `insertIfAbsent` FK yolunu buldu (`commands.test.ts:395-398` fake sırasını
  kilitliyor) → BL-118; sözleşme testi (BL-47 paketi) ikisini de kapatır.

**Tur 4'e taşınan notlar:** BL-109 (authz yazma uçları IDOR/scope probe'u — hardening.test), BL-01
sink'leri (`error-mapper.ts:31,64`, consumer-runner), BL-23 boot rol denetimi, BL-45 `.deps.repo`
kaynak-tarama (apps/api seed), BL-65 fabrika kalıbı kararı (üç yer authz + identity), worker
`authz-invalidation.test.ts:140,187` gerçek zaman, `pnpm audit`, Redis harness temizliği (66 anahtar).
