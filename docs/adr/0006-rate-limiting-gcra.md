# ADR-0006: Rate limiting — GCRA (Redis Lua, tek anahtar/tek RTT), grup politikası, fail-open/fail-closed

- **Durum:** Taslak (M7-P4 Adım 0, 2026-09-16; onay bekliyor) — katalog maddesi **A6** (`.claude/skills/algorithm/references/catalog.md`)
- **Kapsam:** `packages/core/src/algo/gcra.ts` (saf çekirdek), `packages/core` `RateLimitedError` (429), `packages/contracts` (`RateLimitGroup`), `apps/api` (`src/rate-limit/*` adaptörler, `plugins/rate-limit.ts`, config), identity/authz route `config.rateLimit` etiketleri
- **İlgili:** [ADR-0002](./0002-multi-tenancy-rls.md) ("noisy neighbour: MVP'de tenant bazlı rate limit"), [ADR-0004](./0004-authz-model.md) (Redis fail-safe ilkesi, L2 cache istemcisi), [ADR-0005](./0005-authentication.md) (kimlik uçları, `TRUST_PROXY`), [docs/plan.md](../plan.md) M7 güvenlik kontrol listesi, [M7-P4 planı](../modules/M7-P4.plan.md)

## Bağlam

Gereksinimler (M7 güvenlik kontrol listesi + katalog A6):

1. **Üç eksen:** aktör (kullanıcı / API token / servis hesabı), tenant toplamı ve uç grubu (kimlik uçları
   çok sıkı, okuma gevşek, yazma orta, yönetim düşük — bir tenant admin'in grant değişikliği tenant
   genelinde cache invalidation tetikler, ucuz değildir).
2. **Burst toleransı, kesin `Retry-After`:** UI bir sayfa açılışında 20-50 istek atar (liste + `permissions/me`
   + roller); sabit pencere "dakika başında 2×" spike'ına izin verir, `Retry-After`'ı ancak pencere sonuna
   göre söyler.
3. **Birden çok API instance:** karar paylaşılan durumda (Redis) verilmeli; ioredis istemcisi zaten var
   (authz L2), **fail-fast** ayarlı (`enableOfflineQueue:false`, `commandTimeout` 50 ms).
4. **Redis düşünce davranış belirli olmalı:** authz'de karar "DB fallback + WARN" (ADR-0004). Rate limit için
   aynı ilke: genel uçlar servis vermeye devam eder, kimlik uçları korunur.
5. Yerel Redis **7** (compose/CI); native GCRA/`CL.THROTTLE` komutu yok (Redis 8.8+ / redis-cell modülü) → Lua.
6. Tek geliştirici; kütüphane (`@fastify/rate-limit`) sabit/kayan pencere sunar, GCRA ve "iki anahtar tek
   RTT" (aktör + tenant) desteklemez.

## Karar

### 1. Algoritma: GCRA (Generic Cell Rate Algorithm), saf çekirdek

`packages/core/src/algo/gcra.ts` — I/O yok, `now` parametre (Clock port çağıranda):

```
Policy   { rate: n istek / period ms, burst: b ≥ 1 }
T        = period / rate                     -- emisyon aralığı (ms)
τ        = (b − 1) · T                       -- tolerans: boş kovadan art arda tam b istek geçer
decide(tat, now, policy) →
  allowed      = now ≥ tat − τ               -- tat: theoretical arrival time (anahtarın tek durumu, ms)
  newTat       = allowed ? max(tat, now) + T : tat
  retryAfterMs = allowed ? 0 : (tat − τ) − now          -- kesin; tahmin değil
  remaining    = allowed ? max(0, floor((now + τ − newTat) / T) + 1) : 0
  resetMs      = max(0, newTat − now)                     -- kova tamamen boşalana kadar
```

Token bucket'la (kapasite b, dolum 1/T) matematiksel olarak aynı davranış, ama **tek sayı** (TAT)
saklanır; iki alan + dolum saati yok. Tamsayı ms aritmetiği; `Result` değil düz değer (hata yolu yok).

### 2. Adaptör: Redis Lua, tek çağrı, aktör + tenant anahtarı birlikte

`apps/api/src/rate-limit/redis-rate-limiter.ts` — ioredis `defineCommand` (EVALSHA, ilk çağrıda yükleme):

- `KEYS[1]` = aktör anahtarı, `KEYS[2]` = tenant anahtarı (opsiyonel); `ARGV` = `now_ms, T₁, τ₁, T₂, τ₂`.
  `now` **API'den** gelir (Clock; deterministik, `FixedClock` ile test edilebilir; instance'lar NTP'li
  varsayılır — skew τ'ya göre önemsiz).
- Her anahtar için `decide`; **hepsi izin veriyorsa** hepsi yazılır (`SET key newTat PX (newTat − now)` —
  TAT geçmişte kaldığında anahtar zaten anlamsız, kendiliğinden düşer), **biri reddediyorsa hiçbiri
  tüketilmez** ve o anahtarın `retryAfterMs`'i döner. Atomik, 1 RTT.
- Anahtarlar (**tenant her anahtarın ilk parçası**, katalog kuralı):
  `orbit:rl:{tenantId}:{actorId}:{group}` · tenant toplamı `orbit:rl:{tenantId}:_all` ·
  **istisna:** kimlik bilgisi olmayan `auth` uçlarında tenant/aktör yoktur → `orbit:rl:ip:{ip}:auth`
  (`request.ip`; `TRUST_PROXY=false` iken `X-Forwarded-For` **yok sayılır**, `true`/CIDR listesinde ilk
  güvenilmeyen hop).
- Aynı istemci (`createApiRedis`, fail-fast) paylaşılır; kapanışta sahibi `server.ts`.

### 3. Politika ve grup tespiti

| Grup | Varsayılan (env `RATE_LIMIT_<GRUP>=<dk>:<burst>`) | Anahtar | Redis kapalı |
|---|---|---|---|
| `auth` | 5/dk, burst 5 | IP (public: `/auth/oidc/start`, `/auth/oidc/callback`, `/auth/dev/login`) · aktör (`POST /me/api-tokens`, `POST /service-accounts/:id/api-tokens`) | **fail-closed → 429**, `Retry-After: 5`, `details.reason = LIMITER_UNAVAILABLE` |
| `read` | 600/dk, burst 100 | aktör | fail-open: instance-yerel in-memory GCRA, politika **×0.5** (N instance ≈ N× gevşeme telafisi) + WARN (30 sn seyreltme) |
| `write` | 120/dk, burst 30 | aktör | aynı |
| `admin` | 60/dk, burst 20 | aktör | aynı |
| tenant toplamı | 3000/dk, burst 500 (`RATE_LIMIT_TENANT`) | tenant (her kimlikli istekte 2. anahtar) | aynı |

Grup tespiti (`plugins/rate-limit.ts`, `onRequest`, **authenticate'ten sonra** — aktör bilinir; `tenantContext`'ten
önce — askıdaki üye de sayılır): route `config.rateLimit` (`'auth' | 'admin' | false`) → yoksa `config.auth === 'public'`
ve yol `/auth/` ile başlıyorsa `auth` → yoksa `GET|HEAD` → `read`, diğer metotlar → `write`. `/health` ve CORS
preflight (`OPTIONS`, cors plugin'i erken yanıtlar) limitsiz. `admin` etiketi identity/authz'nin tenant-admin
uçlarına route tanımında yazılır (`config.auth` ile aynı mekanizma; tip `@orbit/contracts` `RateLimitGroup`).
`RATE_LIMIT_ENABLED=false` (yalnızca prod dışı) plugin'i kapatır.

### 4. HTTP sözleşmesi

- Her sınırlı yanıt: `RateLimit-Limit: <dk başına>` · `RateLimit-Remaining: <kalan burst>` ·
  `RateLimit-Reset: <sn>` · `RateLimit-Policy: <dk>;w=60;burst=<b>` (IETF draft-ietf-httpapi-ratelimit-headers
  ad ailesi). Tenant toplamı sınırladıysa başlıklar o anahtarındır.
- Red: **429** `{ error: { code: 'RATE_LIMITED', message, details: { group, retryAfterMs, scope: 'actor'|'tenant'|'ip' }, requestId } }`
  + `Retry-After: <ceil(retryAfterMs / 1000), min 1>`. Yeni `RateLimitedError` (`@orbit/core`, `httpStatus 429`);
  error-mapper değişmez (AppError yolu). Kod **büyük harf** (repo sözleşmesi; katalogdaki `rate_limited` yerine).
- CORS `exposedHeaders`: `RateLimit-*`, `Retry-After`, `x-request-id` (ADR-0005 ek karar).

### 5. Ön-kimlik trafiği (bilinçli sınır)

Kimlik bilgisi geçersiz istekler (`401`) rate limit'e **ulaşmadan** reddedilir (authenticate önce çalışır);
maliyeti tek index'li hash arama (~1 ms). IP bazlı genel ön-limit v2 (gerekirse `auth` grubunun IP anahtarı
tüm public uçlara genişletilir). `TRUST_PROXY=false` iken proxy arkasında tüm istekler tek IP görünür →
`auth` grubu proxy IP'sinde birleşir; dağıtım kontrol listesi `TRUST_PROXY` ister (ADR-0005 K17).

## Alternatifler

| Seçenek | Ne verir | Neden reddedildi |
|---|---|---|
| **Sabit pencere** (`INCR` + `EXPIRE`) | En basit | Pencere sınırında 2× spike; `Retry-After` pencere sonuna göre kaba; burst kavramı yok |
| **Kayan log** (`ZADD` zaman damgaları) | Kesin sayım | Anahtar başına O(n) bellek ve `ZREMRANGEBYSCORE`; 600/dk × aktör × tenant ölçeğinde pahalı |
| **Kayan pencere sayacı** (iki pencere ağırlıklı) | Yaklaşık düzgün | Yaklaşıktır; `Retry-After` tahmini; burst ayrı ayarlanamaz |
| **Token bucket** (tokens + son dolum) | GCRA ile aynı davranış | İki alan (`HSET`) + dolum hesabı; GCRA aynı şeyi tek sayıyla verir |
| **`@fastify/rate-limit`** | Hazır plugin, Redis store | Sabit pencere; aktör+tenant çift anahtar tek RTT yok; grup/fail-closed politikası dışarıdan yamalanır; 429 gövdesi bizim `AppError` biçimine uymaz |
| **Redis native `CL.THROTTLE` / Redis 8.8 GCRA** | Sunucu tarafı, Lua'sız | Compose/CI Redis 7; modül dağıtımı istemez; Lua ~40 satır |
| **Yalnızca in-memory (instance-yerel)** | Redis'siz | N instance = N× limit; tenant toplamı anlamsız; yalnızca **fallback** olarak kalır |

## Sonuçlar

**Olumlu**
- Tek RTT, tek anahtar/aktör; `Retry-After` kesin; burst ve sürdürülebilir hız ayrı ayarlanır.
- Saf `decide()` property testlenir; Lua aynı formülü uygular ve gerçek Redis'te yarış testiyle doğrulanır.
- Redis kesintisinde davranış belirli: genel uçlar çalışır (gevşek), kimlik uçları kapanır.

**Olumsuz / kabul edilen riskler**
- Redis kesintisinde in-memory fallback instance-yerel → çok instance'ta limit gevşer (×0.5 telafisi kaba).
- Kimlik uçlarında fail-closed: Redis kesintisi = login yok (bilinçli; OIDC akışı ve token üretimi
  kesintide kötüye kullanıma açık kalmasın). İzleme: WARN + `LIMITER_UNAVAILABLE` sayacı.
- Politika değerleri tahmin; ölçüm/üretim verisiyle ayarlanır (env). Tenant başına override M10+.
- 401 floodu rate limit'e girmez (§5).

## Doğrulama

- **Saf çekirdek (unit, fast-check):** rastgele varış dizisinde her `[t_i, t_j]` penceresinde izin
  ≤ `burst + floor(Δ/T) + 1`; aynı anda en fazla `burst`; `≥ T` aralıklı istekler hep geçer; reddin ardından
  `now + retryAfterMs` anında istek geçer; `remaining` monoton (izin sonrası 1 azalır, T geçince 1 artar).
- **Lua (integration, gerçek Redis):** 100 paralel çağrı (`Promise.allSettled`) tam `burst` kadar geçer;
  tenant anahtarı reddedince aktör anahtarı tüketilmez; `PX` sonrası anahtar düşer; TS `decide` ile Lua aynı
  diziye aynı kararları verir.
- **Plugin (unit, `app.inject` + in-memory limiter + FixedClock):** grup tespiti (public auth → IP; GET → read;
  POST → write; `admin` etiketi); 429 gövdesi + `Retry-After` + `RateLimit-*`; `TRUST_PROXY=false` iken
  `X-Forwarded-For` yok sayılır (farklı XFF aynı kova), `true` iken XFF ilk hop ayrı kova; `/health` limitsiz.
- **Redis kapalı (integration):** `GET /groups` 200 + WARN (fallback), `POST /auth/dev/login` 429 `LIMITER_UNAVAILABLE`.
- **Ölçüm (db-specialist raporu, eşik yok):** karar p50/p95/p99 (yerel Redis RTT ~0.3 ms beklenir), Lua CPU
  (`SCRIPT` süresi), 10k istekte plugin ek gecikmesi → bu ADR'nin "Uygulama notları" bölümüne.
