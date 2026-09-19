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
| BL-03 | db+contracts | Orta | `packages/db/migrations/0003_authz.sql:84` · `packages/contracts/src/authz.ts:109-120` | `permission_grants_unique` jsonb `condition` sütununu btree'ye koyuyor; sözleşmenin izin verdiği koşul (5 × 50 × 200 kar. ≈ 50 KB) 2 704 B btree sınırını aşınca **54000 → 500**; `pg-errors.ts` 54000'i eşlemiyor | ölçüm: 1 clause × 50 × 64 kar. (3 450 B) → `54000 index row size 3536 exceeds 2704`; 40 × 64 de red; küçük koşul geçti (D-01) | `0004`: `condition_hash text GENERATED ALWAYS AS (md5(condition::text)) STORED` + UNIQUE'i hash'e taşı (aynı kısıt adı) **ya da** Zod toplam boyut ≤ 1 KB; her durumda 54000 → 422/409 | açık |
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
kullanılacak).
