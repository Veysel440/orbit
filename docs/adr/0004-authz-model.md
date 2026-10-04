# ADR-0004: Yetkilendirme modeli — kendi permission-scheme motoru (Casbin / CASL / OpenFGA yerine)

- **Durum:** Kabul edildi (2026-09-14, M7-P1 planıyla birlikte)
- **Kapsam:** `packages/modules/authz`, `packages/contracts` (izin kataloğu ve zod şemaları), `apps/api` (route'larda `authz.assert`), `apps/worker` (cache invalidation ve referential-cleanup consumer'ları)
- **İlgili:** [ADR-0001](./0001-modular-monolith.md) (modül sınırları; senkron `authz.can()` istisnası), [ADR-0002](./0002-multi-tenancy-rls.md) (RLS derin savunma), [ADR-0003](./0003-outbox-events.md) (event ile invalidation), [M7 spesifikasyonu](../modules/M7-authz.md), [M7 authz planı](../modules/M7-authz.plan.md)

## Bağlam

Ürün Jira/Azure Boards benzeri: tenant yöneticisi **çalışma zamanında, UI'dan** permission scheme
düzenler, projelere atar, proje rolleri ve gruplar tanımlar. Gereksinimler:

1. **Yönetilebilir veri, kod değil:** izin kuralları tenant'ın verisidir; git'te YAML/DSL değil,
   RLS'li tablolarda durur ve tenant izolasyonuna tabidir.
2. **Transaction tutarlılığı:** grant değişikliği, onun outbox event'i ve (M9) audit kaydı **aynı
   Postgres tx'inde** olmalı; karar verisi ile iş verisi aynı DB'de.
3. **Özne-bağımlı ve öznitelik-bağımlı kurallar:** `assignee`/`reporter` grantee'leri,
   `priority in [low]` gibi issue koşulları (ABAC-lite).
4. **İki sorgu şekli:** nokta kararı `can(actor, perm, scope)` (sıcak yolda p99 < 2 ms) ve **küme**
   kararı `browsableProjects(actor)` (JQL'e `IN (...)` enjeksiyonu, M4) + toplu süzme (bildirim
   alıcıları, M10).
5. **Tek geliştirici, ek altyapı yok:** Postgres + Redis zaten var; yeni servis/deploy istenmiyor.
6. **Test edilebilirlik:** 100+ satırlık izin matrisi hem saf fonksiyona hem tam yığına koşmalı.
7. **İleride ayrıştırılabilirlik:** authz bir gün ayrı servise/harici motora taşınabilmeli.

## Karar

Kendi modelimizi kuruyoruz — **Permission Scheme + Project Role + grantee tipleri + koşul**
(Jira'nın kanıtlanmış modeli):

1. **Veri modeli (authz sahipli, RLS'li):** `project_roles`, `project_role_actors`,
   `permission_schemes`, `permission_grants` (grantee tipleri `anyone_logged_in | user | group |
   project_role | project_lead | assignee | reporter`, `condition jsonb`), `project_permission_schemes`
   (proje → scheme ataması; spec'teki `projects.permission_scheme_id` sütunu yerine authz'nin kendi
   tablosu — M1'e ALTER gerekmez, RESTRICT FK modül içinde kalır). FK'lar bileşik `(tenant_id, x_id)`:
   Postgres'te FK kontrolü RLS'i atladığı için çapraz tenant referansı DB seviyesinde kapatılır.
2. **Saf değerlendirme:** `evaluate(effectiveRules, actor, permission, scope) → Decision` domain'de
   saf fonksiyondur; sırası: üyelik aktif mi → API token scope → tenant admin → `*_own` sahiplik →
   grant'ler (statik + issue'ya bağlı dinamik + koşullar). `Decision.reason` ile `explain()`.
3. **Etkin kural kümesi read-model'i** (kullanıcı, proje) başına; iki katmanlı cache (L1 process içi
   500 ms, L2 Redis 300 s) ve **generation token'larıyla** (tenant / kullanıcı / proje / browse)
   event tabanlı geçersizleme (`authz.changed` + identity/projects event'leri → worker consumer).
4. **Dar arayüz:** `can / canAny / assert / explain / effectivePermissions / browsableProjects /
   filterUsersWithPermission / usersWithPermission`. Çağıranlar bu arayüzü görür; motor ileride
   (ör. OpenFGA) arkadan değiştirilebilir.
5. **Bilinçli senkron istisnalar (ADR-0001 "aynı tx'te zorunlu iş kuralı"):**
   `provisionTenantDefaults()` identity'nin `createTenant` tx'inde; `projectAuthz.initProject()` M1'in
   `createProject` tx'inde (varsayılan scheme'in açık ataması + yaratıcı/lead'in Administrators
   aktörü olması). Diğer tüm yan etkiler consumer'da.
6. **404/403 politikası:** `assert()` reddinde aktör projeyi göremiyorsa (`project.browse` yok) 404,
   görüyorsa 403 (`hideAsNotFound` seçeneği, varsayılan açık). Bkz. [docs/api/README.md](../api/README.md).

## Alternatifler

| Seçenek | Ne verir | Neden reddedildi (bu ürün ve bu ölçek için) |
|---|---|---|
| **Casbin** (`node-casbin`; PERM modeli: `.conf` + policy satırları, RBAC-with-domains, matcher'da ABAC, DB adapter'ları, Redis watcher) | Genel amaçlı kural motoru; tenant = domain; çok adapter | (a) Policy'ler düz `(sub, dom, obj, act)` satırları — "scheme → proje" dolaylılığı ya her proje için satır çoğaltarak (scheme değişince N proje × M grant yeniden yazım) ya da matcher'a özel fonksiyon takarak (DB'ye giden eval) modellenir. (b) Adapter tabloları (`casbin_rule`) `tenant_id` + RLS şablonumuza uymaz; Drizzle+RLS için **özel adapter** yazmak gerekir → zaten veri modelini biz tasarlıyoruz. (c) Enforcer policy setini belleğe yükler; yüzlerce tenant için ya tenant başına enforcer ya `loadFilteredPolicy` + çoklu instance senkronu (watcher) → kendi cache/invalidation tasarımımızdan daha fazla parça. (d) `assignee`/`reporter` ve issue koşulları matcher string DSL'inde (`eval()`) yazılır; tipli değil, zod ile doğrulanmaz. (e) Tersine sorgu (browsable projects) native değil. **Net:** motorun verdiği ~%20 (matcher) için veri modeli, adapter, cache, invalidation yine bizde kalır; ikinci bir dil öğrenilir. |
| **CASL** (`@casl/ability`; JS'te `can(action, subject, conditions)`, MongoDB-benzeri koşul dili, `packRules` ile UI'a taşıma, `@casl/react`) | İzomorfik; UI'da buton gizleme için aynı kurallar | Bir **policy deposu değil, bellek içi kural temsili**: kuralları yine (kullanıcı, proje) başına DB'den kurmak gerekir — bu bizim `effectivePermissions` read-model'imizin ta kendisi; CASL yalnızca son ~40 satırlık `evaluate()`'i değiştirir. Koşul dili (MongoDB query) yönetici girdisi için **fazla geniş** (doğrulaması zor; biz `in` ile sınırlı, zod'lu bir DSL istiyoruz). Backend çekirdeği için katkısı yok; **UI kenarında** (v2) etkin izinleri CASL kuralı olarak paketleyip Next.js'e vermek düşünülebilir — bu ADR'yi etkilemez. |
| **OpenFGA / SpiceDB / Ory Keto / Permify** (Zanzibar: relationship tuple'ları, model DSL, `check` / `listObjects` / `listUsers`, koşullu tuple'lar) | Küresel ölçek, `listObjects` ile browsable projeler native, servisler arası tek otorite | (a) **Ayrı servis + ayrı veri deposu** → ikinci doğruluk kaynağı; tuple yazımı bizim Postgres tx'imizle **atomik değil** (dual-write; outbox ile senkron = kararlar eventual: yeni grant ~300 ms 403, kaldırılan grant ~300 ms açık; tutarlılık token'ları/"zookie" karmaşıklığı). (b) Scheme soyutlaması tuple'lara **düzleştirilir** (proje başına ilişkiler); scheme düzenlemesi = tuple toplu yeniden yazımı. (c) Issue öznitelik koşulları için her `check`'e bağlam geçirmek gerekir (`condition` desteği var ama model karmaşıklaşır). (d) Tek geliştirici için deploy/izleme/yedek/upgrade yükü; her karar ağ turu (~1-3 ms) vs in-process cache (µs). (e) MVP ölçeği (yüzlerce tenant, binlerce kullanıcı, on binlerce issue) Zanzibar ölçeği değil. **Yeniden değerlendirme tetikleyicisi:** authz'nin çok servis tarafından paylaşılması ya da tenant başına > 10k proje/rol ilişkisiyle tersine sorguların pahalanması. Arayüzümüz `check`/`listObjects` ile birebir eşlenebilir tutuldu. |
| **Oso** (Polar dili) | Uygulama içi policy dili, veri filtreleme | Açık kaynak kütüphane bakımdan çekildi (deprecated; Oso Cloud'a geçiş); hosted seçenek OpenFGA ile aynı "ayrı otorite" sorunlarını taşır. |
| **Cerbos** (YAML policy, PDP sidecar) | Policy-as-code, güçlü test aracı | Kurallar **git'teki dosya**; bizim kurallar tenant yöneticisinin runtime verisi. Sidecar + ağ turu. Uymuyor. |
| **Yalnızca Postgres RLS ile yetki** (policy'lerde izin mantığı) | Ek kod yok | RLS satır görünürlüğü içindir; scheme/rol/koşul mantığını policy'ye gömmek okunmaz, test edilmez, `browsableProjects` gibi küme sorularını cevaplamaz. RLS **tenant izolasyonu** için kalır (ADR-0002), yetki için değil. |

## Sonuçlar

**Olumlu**
- Karar verisi iş verisiyle aynı tx ve aynı RLS çemberinde; "grant değişti ama event/audit yok" olamaz.
- `evaluate()` saf → 167 satırlık izin matrisi ms'ler içinde koşar; `explain()` ile yönetici "neden 403?" görebilir.
- Jira modeli kullanıcıya tanıdık; scheme kopyalama/paylaşma doğal.
- Dar arayüz sayesinde motor ileride değiştirilebilir (OpenFGA'ya geçiş = adaptör + tuple senkron consumer'ı; çağıranlar aynı).

**Olumsuz / kabul edilen riskler**
- Doğruluk bize ait: matris testi (saf + tam yığın) + security-reviewer + `explain()` ile telafi.
- Cache staleness ≤ ~1 s (revocation dahil; worker Redis kesintisinde üst sınır L2 TTL 300 s) — ADR-0003
  eventual consistency'si. Oturum/üyelik iptali identity pipeline'ında **her istekte taze** okunur (cache'e girmez).
- Koşul dili bilinçli olarak dar (`in`, alan değerleri **id**); `eq/gt/regex` istekleri v2.
- İzin kataloğu kodda sabit (enum); tenant'a özel yeni permission tanımı yok (Jira'da da yok).
- Global (tenant-genel) izinler MVP dışı: yalnızca `is_tenant_admin` bayrağı; **proje yaratma MVP'de
  yalnızca tenant admin**. `tenant_permissions` v2.
- `provisionTenantDefaults` / `initProject` senkron çağrıları "yan etki consumer'da" kuralının
  belgelenmiş istisnalarıdır (invariant gereği; ADR-0001 §3).

## Doğrulama

- İzin matrisi (`packages/modules/authz/test/fixtures/permission-matrix.csv`, 167 satır) hem saf
  `evaluate()` hem gerçek Postgres + Redis yığınında yeşil; her satır `expected`, `reason` ve
  `assert()` HTTP beklentisini (200/403/404) doğrular.
- `can()` p99 < 2 ms (L1 hit) ölçümü; invalidation ≤ 1 s integration testi (API yolu).
- Her tablo için tenant izolasyonu ve bileşik FK ile çapraz tenant referansının reddi.
- `pnpm db:check-rls` ihlalsiz; security-reviewer raporunda blocker yok.

## Uygulama notları (M7-P3, 2026-09-15)

| Konu | Uygulama |
|---|---|
| Tablolar | `packages/db/migrations/0003_authz.sql`: `project_roles`, `project_role_actors`, `permission_schemes`, `permission_grants` (`permission_grants_unique` `UNIQUE NULLS NOT DISTINCT`, koşul jsonb normalize), `project_permission_schemes` (RESTRICT). Hepsi standart RLS; bileşik FK `(tenant_id, x_id)`; `tenant_id → tenants(id)` FK'sı (0002 `groups` ile tutarlı — planda yoktu). Allowlist değişmedi (`db:check-rls` 16 tablo). |
| Sahiplik | authz tablolarına yalnızca `packages/modules/authz/src/infrastructure/drizzle-authz-repository.ts` dokunur; kaynak taraması testi `packages/db/test/unit/module-table-ownership.test.ts` (identity + authz; ESLint `files` glob'ları yerine — ADR-0005 ile aynı gerekçe) |
| Katalog / sözleşme | `@orbit/contracts` `src/authz.ts`: 24 izin (`PERMISSION_CATALOG`: grup, kapsam sınıfı, `own`, token sınıfı), grantee/koşul/scope/`Decision` şemaları, `AuthzChangedPayloadSchema`; `GrantCondition.in` mutable dizi (zod çıktısıyla aynı) |
| Karar | `domain/effective.ts` `evaluate()` saf; sıra üyelik → token scope (`tokenScopes` VARLIĞI) → tenant admin → `*_own` → statik kurallar → dinamik kurallar; `issue.projectId ≠ scope.projectId` → `ValidationError` (gürültülü) |
| Cache | `application/effective-loader.ts`: L1 `L1Cache` (TTL canlı `deps.l1`; 500 ms) → L2 Redis tek pipeline `[MGET gens; GET data]` → DB; gen'ler hesaptan önce okunur (yarış → eski gen'li değer reddedilir); gen anahtarı yoksa `SET NX GET`. Anahtarlar `orbit:authz:{gen:t|u|p|b, eff, browse}:…` (`keyPrefix` seçeneği; testler `orbit-test:<uuid>:authz`) |
| **Fail-safe** | Redis okuma/yazma hatası ya da bozuk değer → **DB'den hesap + WARN** (30 sn seyreltme), sonuç yalnızca L1'e; asla deny/fail-open (kullanıcı kararı, M7-P3). API istemcisi fail-fast: `enableOfflineQueue:false`, `commandTimeout:50`, `maxRetriesPerRequest:1`, `lazyConnect`; bağlantı hatası boot'u durdurmaz (`apps/api/src/authz.ts`, `server.ts`) |
| Consumer'lar | `authz.cache-invalidator` (`authz.changed`, `tenant_member.updated/removed`, `group_members.changed`, `group.deleted`, planlanan `project.updated/deleted`; eşleme `domain/invalidation.ts`) ve `authz.referential-cleanup` (`group.deleted`, `tenant_member.removed`, `tenant_member.invited`, `project.deleted` → satır temizliği / uzlaştırma + `authz.changed{cleanup}` aynı tx; A6b'deki `authz.changed{role.deleted}` aboneliği A7b'de kalktı — aşağıdaki "Ek karar — A7b"; kural `domain/cleanup.ts`, komut `application/cleanup.commands.ts`, consumer yalnızca parse — A6b BL-91/BG-41). Bozuk payload: invalidator → tenant gen'i + WARN, cleanup → ERROR + retry → DLQ (docs/events.md). Worker'da ayrı Redis bağlantısı (`cacheConnection`) |
| Event'ler | Her komut tam 1 `authz.changed` (roles/schemes/grants/projectAuthz; `roles.delete` de tek event — plan §7.3 "removed listesi" yerine §8.1 şeması esas alındı). Provisioning: `tenant.provisioned` yalnızca satır yaratıldıysa |
| Provisioning | `provisionTenantDefaults(tx, { tenantId, actorId? }, { clock })` düz fonksiyon + `createTenantProvisioningPort` (identity `wireIdentity` ve CLI varsayılanı). Idempotent (ON CONFLICT); Ek B grant seti yalnızca `Default` BU çağrıda yaratıldıysa yazılır; yerleşik rol adı özel rolce kullanılıyorsa 409 (sessiz değil). `pnpm tenant:provision -- --slug acme` P2 tenant'ı için çalıştırıldı |
| Composition root | `apps/api`: `REDIS_URL` zorunlu, `wireAuthz` (identity.readPort + `createStubProjectsPort`), `registerAuthzRoutes` identity router'larından sonra; `apps/worker`: `createAuthzConsumers` |
| Ölçüm (Windows dev, Docker PG/Redis; **eşik yok — kullanıcı kararı**) | `can()` L1 sıcak p99 **0.017 ms** (tx'siz) / **4.6 ms** (gerçek tenant tx dahil) · L2-only p99 **1.8 ms** · soğuk miss p99 **18 ms** · komut → etkili (relay tick + drain + L1 TTL) **514 ms** · worker Redis kesintisinde staleness ≈ L2 TTL (test 2 s, üretim 300 s) · Redis kapalıyken 2 karar 21 ms |
| Test | unit 410 (matris 167 satır saf + application yolu; loader fail-safe/yarış; komutlar; consumer'lar; fast-check) · integration 188 (`orbit_test_authz` + Redis: izolasyon/bileşik FK, kısıtlar, tam yığın matris, invalidation, cleanup, atomiklik, provisioning + migrator tuzağı, ölçüm, Redis kapalı) · apps/api 7 unit + 1 int (HTTP) · apps/worker 2 int (relay+runner ≤ 1 s; DLQ + TTL) |
| Review (2026-09-15) | **security-reviewer: blocker yok.** Uygulanan: M1 `schemes.delete` yarışı (DELETE `is_default=false` koşullu → 0 satır 409; `setDefault` bulunamayan → `NotFoundError`), M2 aktör/grantee id doğrulaması (`user` → tenant üyesi — invited dahil; `group` → `IdentityReadPort.groupExists`; aksi 422; çapraz tenant "uyuyan yetki" kapandı), M3 `getScheme`/`listRoleActors` browse denetimi application'a (imza `CommandCtx`), L1 `PUT …/permission-scheme` önce tenant admin sonra anahtar çözümü (varlık kehaneti yok), L2 `permissions/me` browse edemeyene boş liste, L3 bozuk `authz.changed` payload'ı → tenant gen (güvenli taraf), L4 `deleteMany` tek statement, N1 CHECK kısıt adı Drizzle ile aynı, N2 koşul alanı `max(48)`, N5 worker cache bağlantısı fail-fast (kesintide asılı kalmaz → retry → DLQ). Kabul edilen: L5 okuma uçları tüm üyelere açık (plan §9 kararı), N4 admin demote bayatlığı ≤ L2 TTL (üyelik iptali pipeline'da anında), N7 `role.deleted` removed listesi yok (audit M9). **N3 Redis güven sınırı:** L2 girdisi `isTenantAdmin` taşır — Redis'e yazabilen tenant admin olur; prod'da `rediss://` + AUTH ve güvenilir ağ şart (M7-P4 sertleştirme listesine). **perf-reviewer** (ölçekli EXPLAIN: 5000 üye, 176k grant, 245k aktör): uygulanan #1 `roleProjectIds` DISTINCT alt sorgu + tam anahtar join (213 → 6.9 ms), #3 `permission_grants_by_permission (tenant_id, permission, grantee_type, grantee_id, scheme_id)` (browse sorguları 27.8 → 2.7 ms, seq scan → 0.08 ms), #6 `grants.insertMany` (replace/kopya tek statement), #8 `listRoleActors` tek geçiş Map, #9 soğuk miss bağımsız okumalar `Promise.all` (5-6 sıralı RTT → 2 aşama), #11 invalidator `setMany` (tek pipeline), #12 `findByName` (`lower(name)` index'i), #16 `REDIS_COMMAND_TIMEOUT_MS`, #5 grup id tekilleştirme. |
| Ertelenen (M7-P3) | `explain`/`usersWithPermission` HTTP'ye açılmadı (MVP); OpenAPI üretimi; rate limit / CORS / çift-token CSRF / Redis AUTH-TLS → M7-P4'te **uygulandı** (ADR-0006, ADR-0005 ek karar; authz uçları `admin` rate limit etiketi taşır); `project.*` event şekilleri M1'de kesinleşir; `initProject` çağıranı M1. **Perf (M10 öncesi):** `filterUsersWithPermission` kullanıcı başına `can()` yerine 5 sorgu + bellek içi `evaluate()` (5000 kullanıcıda L1 miss'ler; port'a `getMemberships`/`getGroupIdsOfUsers`), `usersWithPermission` grup üyeleri toplu port, gen üretimi pipeline içinde `SET NX GET` (ilk temas +1..3 RTT), L1 byte bütçesi (giriş sayısı yerine), `listRoleActors` rol bazlı keyset sayfalama, `setDefault` fazladan `FOR UPDATE`. |

## Ek karar — cache tx sınırı ve paylaşımlı Redis erişilebilirliği (A3, 2026-09-24)

Taban denetimi BL-93/106/110/124/144/175/187/188/189; kararlar K-19, K-20, K-49
([`docs/audits/2026-09/kararlar.md`](../audits/2026-09/kararlar.md)); tur kaydı ve önce/sonra ölçümü
[`docs/audits/2026-09/a3.md`](../audits/2026-09/a3.md).

| Konu | Karar |
|---|---|
| **Tx sınırı (K-20) — plan §9 "her handler kendi tx'ini açar" istisnası** | Karar okuma uçları (`GET /projects/:p/permissions/me`, `GET /me/browsable-projects`) **tembel bağlam** `AuthzReadCtx` (`authzReadCtx(tenantId, withTx)`, opak marka) ile çalışır: L1 ve L2 hit tx AÇMAZ; miss'te hesap kısa bir tx'te koşar, her miss ayrı tx (aynı istekte `resolveProjectId` anahtar yolu + `load` iki ayrı snapshot görebilir — kabul). `GET /permissions` (sabit katalog) tx'siz. `DecisionApi`'nin tamamı ve `filterUsersWithPermission` `AuthzLoadCtx` (= `AuthzCtx` ∪ `AuthzReadCtx`) alır (BL-188). |
| **L2 / gen yazımı** | Yalnızca `AuthzReadCtx`'ten ve yalnızca `withTx` çözüldükten SONRA (post-commit): okuma anında eksik gen'ler `SET NX GET` ile üretilir; dönen değer adayımız değilse (araya bump / başka yazar) L2 yazılmaz, sonraki okuma yeniden hesaplar. Tx'i çağıran açmışsa (`AuthzCtx`: komutlar) L2 **okunur**, gen/L2 **yazılmaz** — commit'lenmemiş durum paylaşımlı Redis'e girmez. |
| **Okuma handler kuralı (M1+)** | Okuma handler'ları yetkiyi `AuthzReadCtx` ile, veri tx'inden ÖNCE alır; L2'yi yalnızca bu yol doldurur. Komutlar `CommandCtx` ile (L2 okur, L1 yazar). M10 fan-out `filterUsersWithPermission(readCtx, …)` — miss'ler kısa tx'lerde, L2 dolar (toplu port ERTELENDİ satırında). |
| **Risk kabulü (K-20, "in-tx L1")** | `AuthzCtx` yolunda hesaplanan değer process-içi L1'e yazılır; çağıranın tx'i rollback olursa geri alınan karar en çok L1 TTL'i (500 ms) boyunca aynı process'te servis edilebilir. Bugün tetiklenmez (17 yetki çağrısının hepsi komut başında, mutasyondan önce); paylaşımlı L2'ye asla yazılmaz. Kullanıcı kararı (A3 plan onayı). |
| **Bilinmeyen proje (K-19)** | `ProjectsReadPort.findById` → null ise karar yine hesaplanır (K8: lead yok, varsayılan scheme) ama gen/L2 yazılmaz (yalnızca L1). M1'e kadar stub semantiği: **scheme ataması olan uuid = bilinen proje** (`createStubProjectsPort()` Drizzle repo'yu içeride bağlar; imza aynı). |
| **Gen TTL / K7** | `DEFAULT_GEN_TTL_SEC` 30 gün → **24 saat**; `genTtlSec < l2TtlSec` kurulumda `InternalError` (`buildAuthzDeps`; worker `buildAuthzConsumers` tarafı henüz denetlemiyor — backlog BG-25). |
| **Anahtar kanonikliği (BL-187)** | Tüm cache anahtarlarında tenant/user/project id **küçük harf** (`cache-keys.ts` tek boğaz; loader L1 anahtarı ve project-authz `ProjectId` şeması da). PG `uuid` harf duyarsız, anahtar metni değil — harf varyantı invalidation'dan kaçamaz ve ayrı anahtar üretemez. Eager bağlamda anahtar tenant'ı tutamaktan (`tenantOfHandle`, BG-05). |
| **Boyut (K-49)** | Scheme başına koşul toplamı ≤ `SCHEME_CONDITION_MAX_BYTES` (256 KiB, `@orbit/contracts`; `add`/`replace`/`copyFrom`, yazımdan önce); grant yazan komutlar scheme satırını `FOR NO KEY UPDATE` ile kilitler (sayı + bütçe denetimi sıralı, BL-189). L2 değer tavanı `l2MaxValueBytes` = 2 × bütçe (512 KiB): aşan değer yalnızca L1 + WARN. |
| **Gözlemlenebilirlik (BL-106/110)** | Loader WARN'ları (cache erişilemez, bozuk L2, tavan, katalog dışı izin, atamasız proje) kaynak başına `cacheWarnIntervalMs` aralığıyla seyreltilir, `suppressed` sayısı taşır; `stats.parseErrors`; katalog dışı izinli grant satırı hesapta düşer. DB'de CHECK **bilinçli olarak yok** (M7-P3: katalog kodda genişler, CHECK her katalog değişikliğinde migration ister — `0003_authz.sql:72`); yazma yolu zod ile doğrular, okuma yolu bu süzgeçle savunur. |
| **Ölçüm** | M7-P3 satırındaki "L1 sıcak 4.6 ms (tenant tx dahil)" artık geçersiz (L1/L2 hit tx'siz); önce/sonra sayıları `a3.md`'de. |

## Ek karar — modüller arası referans kilidi ve uzlaştırma (A7b, 2026-10-04)

authz'nin identity'ye ve kendi rollerine olan referansları (`project_role_actors.actor_id`, `permission_grants.grantee_id`)
polimorfik, **FK'sız**dır (modül sınırı + polimorfizm). A7b öncesi yazım yolları referansı kilitsiz doğruluyordu: eşzamanlı
`removeMember` / `deleteGroup` / `roles.delete` commit ettikten ve temizlik çalıştıktan sonra commit eden yazım **yetim**
satır bırakıyordu (yeniden davette eski rol geri gelir — BG-66/68). Karar: FK'yı **satır kilidiyle emüle et**, temizliği
**durumdan türeyen uzlaştırma** yap. Ayrıntı ve ölçümler: [`a7.md`](../audits/2026-09/a7.md) "A7b".

| Konu | Karar |
|---|---|
| **Kanonik kilit sırası** | `S` (permission_schemes) → `R` (project_roles) → `G` (groups) → `M` (tenant_members) → çocuk satırlar (grant / aktör / grup üyeliği). Çok satırlı kilitler `ORDER BY id`. M1 `P` (projects) halkasını bu sıraya **açıkça** ekler (S'den önce ya da sonra — M1 planında karar). Zorlama: `authz/test/unit/application/lock-order.test.ts`, `identity/test/unit/a7b-lock-calls.test.ts`; deadlock'suzluk `authz/test/integration/role-delete.concurrency.test.ts`, `grants-lock-order.concurrency.test.ts`. |
| **Kip ↔ işlem** | **KS** (`FOR KEY SHARE`) = referans kilidi: referans yazan her komut (grants add/replace, copyFrom, setRoleActors, initProject, identity `assertEligible`) referansı KS ile okur — satır tx bitene kadar silinemez, güncellenebilir. **NKU** (`FOR NO KEY UPDATE`) = sayım/bütçe sıralaması: scheme (BL-189) ve grup üyelik yazımları (BG-77 kapasite). **FU** (`FOR UPDATE`) = silme önce kilitler: `roles.delete`, `deleteGroup`, `removeMember` (`OF tenant_members` — `users` global satırı kilitlenmez). Silme FU'yu ilk iş alır; KS sahipleri ebeveynden sonra ebeveyn beklemez → döngü yok. |
| **Port (S1)** | identity `IdentityReadPort.getMemberships(ids, { lock?: 'key_share' })` / `groupsExist(ids, …)` — tür başına tek sorgu (BL-52). `getMembership` kilitsiz kalır (decision / effective-loader sıcak yolu; KS satır başına WAL yazar). Kilit identity portu üzerinden, çağıranın `TenantTx`'inde; authz identity tablolarına dokunmaz. |
| **Uzlaştırma (S2, BG-68)** | `tenant_member.removed` ve `tenant_member.invited` yalnızca tetikler; cleanup güncel üyeliği okur: üyelik varsa yalnızca `created_at < sinceExact` (üyelikten önceki kalıntı) silinir, yoksa sınır **bu tx'in başlangıcı** (BL-201) — **önkoşul:** temizlik tx'i tetikleyicinin (çıkarma) commit'inden sonra açılır (consumer; bugün tek yol) ve hiçbir tx üyeliği ile ona referans veren authz satırını birlikte yazmaz (M1 "rol ile davet" tek tx'te yazarsa ya da senkron temizlik eklenirse sınır üyelik okumasının `statement_timestamp()`'inden alınır — `DbBound` belgesi). Sınır `sinceExact: DbInstant` — `@orbit/core` markalı µs kanonik UTC metni (`to_char(… AT TIME ZONE 'UTC', …)`); karşılaştırma SQL'de (`created_at < $1::text::timestamptz`), JS `Date` ms'e kırpar. Üç `created_at` (`tenant_members`, `project_role_actors`, `permission_grants`) DB `clock_timestamp()` (ifade anı; tx başlangıcı `now()` değil). **Varsayım:** DB saati monoton (NTP geri adımında kalıntı `created_at > since` olabilir → uzlaştırma ve BL-200 ıskalar; kabul, PG16'da monoton SQL saati yok). |
| **Sahte event (BG-67)** | `group.deleted` → grup hâlâ varsa no-op; üyelik hedefleri sınırı porttan aldığı için mevcut üyeliğin satırlarına dokunamaz. `project.deleted` kapısı M1'de (stub port her uuid'yi tanır — backlog). |
| **Rol silme (S3)** | `roles.delete` rolü FU ile kilitler; grant yazıcıları rolü KS ile — `role.deleted` sonrası yetim grant oluşamaz. Cleanup'ın `authz.changed` aboneliği kaldırıldı (no-op tx + defter satırı); `CLEANUP_CAUSES` `role_deleted` değeri yalnızca eski event'ler için şemada. |
| **Kopya (S4, BL-200)** | `schemes.create(copyFrom)` kaynak grantee'lerini sabitler; var olmayan ya da grantee'sinin **önceki üyeliğinden kalan** user grant'i → 422 (kopya yeni damgayla uzlaştırmadan kaçardı). Kalıntı sınırı uzlaştırmayla aynı (`created_at < sinceExact`, SQL'de µs — `grants.residueGranteeIds`). |
| **Grant silme sırası (S5)** | Çok satırlı grant silmeleri iki ifade: önce `SELECT id … ORDER BY id FOR UPDATE` (kilit sırası), sonra `DELETE … WHERE id = ANY($ids)` — replace / roles.delete / cleanup iki satırlı döngü kuramaz (+1 WAL/satır, +1 RTT). Tek ifadeli `IN (SELECT … FOR UPDATE)` biçimi bayat istatistikte LockRows'u yeniden tarıyordu (BL-202) — kullanılmaz. |
| **Kalan pencere (kabul, BG-80)** | İki üyelik event'i de DLQ'dayken (ya da cleanup consumer dururken) aktifleşen kullanıcı kalıntıyı uzlaştırma çalışana kadar kullanabilir; okuma anı filtresi (`created_at >= since`) backlog'da (M1 öncesi: hayır, kullanıcı kararı). Operatör notu `docs/events.md` DLQ. |

`authz.referential-cleanup` abonelikleri (A7b sonrası):

<!-- doc-lock:referential-cleanup-subscriptions — makinece okunur; apps/worker/test/unit/doc-lock.test.ts kodla iki yönlü karşılaştırır -->
- `group.deleted`
- `project.deleted`
- `tenant_member.invited`
- `tenant_member.removed`
<!-- /doc-lock:referential-cleanup-subscriptions -->
