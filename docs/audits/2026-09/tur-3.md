<!-- docs/audits/2026-09-baseline.md'den bölündü (2026-09-23); gövde satırları değiştirilmedi. -->

> Tur kaydı — **tarihsel**. Tablolardaki `durum` sütunu 2026-09-23 bölmesinde dondu; güncel durum
> yalnızca [`../2026-09-baseline.md` durum tablosunda](../2026-09-baseline.md#durum-tablosu).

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
