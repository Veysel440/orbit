# A3 ölçümü — authz önbellek / transaction yüzü

A3 denetim turunun ([docs/audits/2026-09/a3.md](../../../docs/audits/2026-09/a3.md)) önce/sonra ölçüm betiği.
Kapsadığı bulgular:

| Bulgu  | Ölçülen                                                                                        |
| ------ | ---------------------------------------------------------------------------------------------- |
| BL-124 | Redis yavaş-ama-canlıyken route transaction'ının Redis RTT'si boyunca bağlantı tutması (havuz) |
| BL-144 | Sıcak yol (L1/L2 hit) başına SQL ifadesi ve transaction sayısı                                 |
| BL-93  | Rastgele `projectId` ile Redis anahtar/bellek büyümesi                                         |
| BL-106 | Atamasız proje uyarısının (WARN) istek başına basılması                                        |
| BL-187 | Aynı UUID'nin harf varyantlarının ayrı önbellek anahtarı üretmesi                              |

Betik **eşik assert etmez** — yalnızca sayı üretir (proje kuralı: ölç, assert etme; eşik kararı sonra birlikte).
Aynı betik düzeltmeden önce (`once`) ve sonra (`sonra`) koşulur, karşılaştırma araçları yan yana medyan verir.

## Ön koşullar

- `docker compose -f infra/docker-compose.yml up -d` (orbit-postgres + orbit-redis sağlıklı).
- Repo kökünde `.env` (`DATABASE_URL`, `DATABASE_URL_MIGRATOR`, `REDIS_URL`); `pnpm install` yapılmış.
- Redis **mantıksal DB 11** boş olmalı (`A3_REDIS_DB` ile değiştirilebilir). Boş değilse betik hiçbir şeye
  dokunmadan hata verir. Dev verisi (Redis DB 0, `orbit_dev`) kullanılmaz.
- Betik kendi Postgres DB'sini kurar: `orbit_test_a3measure` (drop → create → migration'lar; sonda drop). Aynı adı
  kullanan başka bir iş aynı anda koşmamalı.

## Koşma

```bash
bash tools/measure/a3/run.sh <etiket>      # ör. once | sonra; ~5,5 dk/koşu (tam matris)
```

`run.sh` repo kökünü kendi konumundan bulur, `apps/api` içinden `tsx measure.mts` çalıştırır (paket çözümü
`@orbit/*`, `postgres`, `ioredis` apps/api'nin bağımlılıklarından), sonunda `table.mjs` ile tabloyu basar. Çıktılar
sonuç dizinine yazılır (varsayılan `tools/measure/a3/results/`, `.gitignore`'da — sonuç JSON'ları repoya girmez):

| Dosya                               | İçerik                                       |
| ----------------------------------- | -------------------------------------------- |
| `results-<etiket>-<ISO zaman>.json` | Koşunun tüm sayıları (karşılaştırma girdisi) |
| `stdout-<etiket>.json`              | Aynı JSON (stdout)                           |
| `log-<etiket>.txt`                  | İlerleme günlüğü (stderr)                    |

Kısa duman koşusu (~45 sn; kurulum + M1 c=1 + M1-warm + M2 50 istek): `A3_RTTS=0 A3_CONC=1 A3_M2_N=50 bash tools/measure/a3/run.sh smoke`.

### Ortam değişkenleri

| Değişken         | Varsayılan                    | Anlamı                                                                              |
| ---------------- | ----------------------------- | ----------------------------------------------------------------------------------- |
| `A3_LABEL`       | `once`                        | Sonuç etiketi (`run.sh`'nin 1. argümanı önceliklidir)                               |
| `A3_RTTS`        | `0,30,45,60`                  | M1'de uygulanan Redis RTT'leri (ms, toplam gidiş-dönüş)                             |
| `A3_CONC`        | `1,10,40`                     | M1 eşzamanlılık düzeyleri (istek sayısı c=1: 150, c=10: 400, c=40: 800; diğer: 300) |
| `A3_M2_N`        | `1000`                        | M2'deki rastgele `projectId` isteği sayısı                                          |
| `A3_USERS`       | `40`                          | Üye sayısı (+1 ayrı "saldırgan" üye M2 için)                                        |
| `A3_PROJECTS`    | `20`                          | Scheme + developer rolü atanmış proje sayısı                                        |
| `A3_REDIS_DB`    | `11`                          | Kullanılan Redis mantıksal DB'si (başta boş olmalı)                                 |
| `A3_SKIP_M1`     | —                             | Doluysa M1 ve M1-warm atlanır                                                       |
| `A3_SKIP_M2`     | —                             | Doluysa M2 ve M2-EK atlanır                                                         |
| `A3_OUT`         | `tools/measure/a3/results/`   | Sonuç dizini (table/agg/compare da buradan okur)                                    |
| `A3_REPO`        | betiğin konumundan `../../..` | Repo kökü (normalde verilmez)                                                       |
| `A3_AUTH_SECRET` | koşu başına rastgele          | `AUTH_SECRET`; verilmezse `randomBytes(32)` (sabit sır yok)                         |

## Karşılaştırma ve özet

Argüman bir etiketse sonuç dizinindeki o etiketin **tüm** koşuları alınır; virgülle ayrılmış `.json` listesi de
verilebilir.

```bash
node tools/measure/a3/table.mjs once sonra            # her etiketin en son koşusu, ham tablo
node tools/measure/a3/agg.mjs sonra                   # bir etiketin koşuları: medyan [min-maks]
node tools/measure/a3/compare.mjs once sonra          # M1 önce → sonra, medyan [aralık]
node tools/measure/a3/compare.mjs once sonra "p50,rps,havuz dolu %"   # sütun seçimi
node tools/measure/a3/compare-warm.mjs once sonra     # sıcak yol (cold / L1 / L2) önce → sonra
```

Denetim turunda her durum için 3 koşu alınıp medyan raporlandı.

## Ölçüm yöntemi

- **Yığın:** apps/api'nin üretim kablolaması (`loadConfig` → `createDb` → `wireIdentity` → `createApiRedis` →
  `wireAuthz` → `buildApp`), istekler `fastify.inject` ile. Rate limit plugin'i bağlanmaz (`deps.rateLimit` yok).
- **Proxy'ler** (`proxy-worker.mjs`, ayrı worker thread — uygulamanın event loop'unu etkilemez):
  - Redis proxy'si her yöne RTT/2 gecikme uygular (hedef = **toplam gidiş-dönüş**); ölçülen PING p50 sonuçta
    `rttMeasured`. RESP komutlarını ad bazında ve istemci→sunucu "burst" sayısını (~RTT) sayar.
  - PG proxy'si **gecikmesizdir**; wire protokolünü ayrıştırıp ifade sayısını, BEGIN→COMMIT transaction süresini,
    tx içi ifade sayısını ve tx içi "idle in transaction" süresini (sunucu `ReadyForQuery 'T'` → istemcinin sonraki
    mesajı) ölçer. Oturum/API token tabloları (`sessions`, `api_tokens`) etiketli tx'ler kimlik tx'i, geri kalanı
    route (authz) tx'i sayılır.
- **`db.tenant` sarmalayıcısı:** her çağrıda çağrı → callback girişi (havuz kuyruğu + BEGIN + `set_config`) → gövde
  sonu → commit zaman damgası. `ref` string ise kimlik tx'i, nesne (RequestContext) ise route tx'i.
- **`pg_stat_activity` örneklemesi** 5 ms'de bir, proxy'siz ayrı bağlantıdan (`application_name = 'a3-measure'`);
  "havuz dolu %" = `idle in transaction + active ≥ 10` örneklerinin payı.
- **Matris:**
  - **M1 (soğuk yük):** her RTT × c × {atanmış proje, rastgele uuid}; her hücre önce Redis anahtarlarını siler ve
    L1 TTL'i (500 ms) kadar bekler.
  - **M1-warm (sıcak yol):** RTT 0 ve 45'te her üye için aynı istek art arda (cold → L1 hit), 600 ms sonra tekrar (L2 hit).
  - **M2:** `A3_M2_N` rastgele `projectId`, read-scope API token'lı tek üye, c=10; anahtar sayısı/TTL/`MEMORY USAGE`
    ve ADR-0006 `read`/`tenant` sınırıyla kararlı durum projeksiyonu.
  - **M2-EK:** atanmış tek projenin 50 harf varyantı (her istekten önce L1 temizlenir); `gen:p`/`eff` anahtar sayısı.

## Beklenen çıktı (A3 sonrası referans)

Windows 11 + Docker Desktop, PG 16.15, Redis 7.4.11, havuz 10, `commandTimeout` 50 ms; 3 koşunun medyanı. **Mutlak
değerler Docker Desktop'a özgüdür; oranlar anlamlıdır.** Eşik değildir — sapma bir inceleme sebebidir, hata değil.

| Ölçü                                       | Önce (A3 öncesi)   | Sonra (A3) |
| ------------------------------------------ | ------------------ | ---------- |
| RTT 45 / c=10 route tx p50                 | 127–174 ms         | ≈ 28–34 ms |
| RTT 45 / c=10 havuz dolu %                 | 83–87              | 2–5        |
| RTT 45 / c=40 istek/s                      | 53–66              | 153–156    |
| L1 hit: SQL / transaction (istek başı)     | 8 / 2              | 5 / 1      |
| M2 1000 rastgele `projectId`: yeni anahtar | 2002               | 0          |
| M2 WARN                                    | 1000               | 0          |
| M2 `gen` TTL                               | 30 gün             | 24 saat    |
| M2-EK 50 harf varyantı: `gen:p` / `eff`    | (50 / 50, çıkarım) | 1 / 1      |

## Temizlik

Sonda (hata olsa da, `finally`): RTT sıfırlanır, uygulama ve istemciler kapanır, Redis DB `A3_REDIS_DB`'de yalnızca
`orbit:authz:*` silinir (günlükte `silinen=<n> kalan=<n>`), `orbit_test_a3measure` `DROP DATABASE … WITH (FORCE)` ile
düşürülür, proxy worker kapanır. Sonuç dizini silinmez.

## İç yüzey bağımlılıkları (imza değişirse kırılır)

Betik üretim kodu değildir; apps/api'nin `src/*.ts` dosyalarını dinamik `import()` ile yükler (statik derin import
yasağı — ADR-0001 — dışında kalır). Aşağıdakiler değişirse `measure.mts` başındaki küçük tipler ve çağrılar
güncellenmelidir:

- `apps/api/src/config.ts` → `loadConfig(env)` ve `DATABASE_URL`, `DB_STATEMENT_TIMEOUT_MS`,
  `DB_IDLE_IN_TX_TIMEOUT_MS`, `REDIS_COMMAND_TIMEOUT_MS` alanları
- `@orbit/db` → `createDb({ url, max, applicationName, statementTimeoutMs, idleInTransactionTimeoutMs })`,
  `db.tenant(ref, fn, cfg)` — **ref sınıflaması:** string = kimlik tx'i, nesne = route tx'i
- `@orbit/db/testing` → `createTestDatabase(name, { migrate })`, `resolveTestRedisUrl()`
- `apps/api/src/identity.ts` → `wireIdentity({ config, log })` → `{ identity, cookies, identityHttp }`;
  `identity.tenants.create(db, { slug, name, admin })`
- `apps/api/src/authz.ts` → `createApiRedis(config)`, `wireAuthz({ config, log, identity, redis })`; modülün
  `loader.stats` / `loader.clearL1()` alanları (yoksa `loader` sütunu `null`)
- `apps/api/src/app.ts` → `buildApp({ logger, deps: { db, identity, authz, cookies, identityHttp } })`
- `apps/api/src/rate-limit/policy.ts` → `DEFAULT_RATE_LIMIT_POLICY.read.{perMinute,burst}`, `.tenant.perMinute`
- HTTP uçları: `POST /auth/dev/login`, `POST /members/invite`, `GET|POST /permission-schemes`,
  `GET /project-roles`, `PUT /projects/:id/permission-scheme`, `PUT /projects/:id/roles/:roleId/actors`,
  `POST /me/api-tokens`, `GET /projects/:id/permissions/me`
- Redis anahtar öneki `orbit:authz:` ve tür önekleri (`gen:p:`, `gen:u:`, `gen:t:`, `gen:b:`, `eff:`, `browse:`)

## Dosyalar

| Dosya              | Rol                                                   |
| ------------------ | ----------------------------------------------------- |
| `run.sh`           | Tek komutla koşu + tablo                              |
| `measure.mts`      | Ana betik (kurulum, M1, M1-warm, M2, M2-EK, temizlik) |
| `proxy-worker.mjs` | Redis/PG sayan-geciktiren proxy'ler (worker thread)   |
| `lib.mjs`          | Sonuç dizini ve koşu dosyası çözümü (ortak)           |
| `table.mjs`        | Tek koşunun ham tablosu                               |
| `agg.mjs`          | Bir etiketin koşularının medyan [aralık] özeti        |
| `compare.mjs`      | M1 önce → sonra                                       |
| `compare-warm.mjs` | Sıcak yol önce → sonra                                |
