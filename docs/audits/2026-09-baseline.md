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
