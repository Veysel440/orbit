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

## Uygulama notları

_M7-P3 uygulaması sonrasında doldurulur (leader/consumer adları, gerçek p99 ölçümleri, sapmalar)._
