# M7 — `authz` modülü uygulama planı (M7-P1 çıktısı)

> Kaynak: [M7-authz.md](./M7-authz.md) · [docs/plan.md → M7](../plan.md) (satır 1789-1972) · Kararlar: [ADR-0001](../adr/0001-modular-monolith.md) / [ADR-0002](../adr/0002-multi-tenancy-rls.md) / [ADR-0003](../adr/0003-outbox-events.md) + **[ADR-0004](../adr/0004-authz-model.md)** (§3 bu ADR'nin özeti/taslağıdır; kanonik metin ADR dosyasında)
> Paket: `packages/modules/authz` (`@orbit/authz`) + ilk kez oluşturulan `packages/contracts` (`@orbit/contracts`)
> Önkoşul: Faz 0 tamamlandı (`db.tenant()`, RLS şablonu, outbox/consumer runner). `identity` (M7-P2) ve `projects` (M1) **henüz yok** → bu plan onlara **port** (arayüz) üzerinden bağlanır, kendi başına test edilebilir.
> Bu belge M7-P1'in çıktısıdır; **kod içermez**. Uygulama: `/implement-module authz` (M7-P3), identity (M7-P2) sonrasında.

## Durum
- [x] Plan onaylandı (2026-09-14) — §13'teki 14 kararın tümü kabul; ek cevaplar: **Q3** global izinler v2 (MVP'de proje yaratma yalnızca tenant admin — `docs/api/README.md`'de not), **Q10** koşul alanlarında **id** (ad değil), **Q12** `fast-check` eklenir
- [x] Dokümanlar yazıldı: bu dosya, `docs/adr/0004-authz-model.md`, `docs/adr/README.md`, `docs/events.md`, `docs/api/README.md`, `docs/modules/M7-authz.md` boş bölümleri, skill glob düzeltmesi (K13)
- [x] Uygulama (`/implement-module authz`, M7-P3, 2026-09-15) — `0003_authz.sql` + Drizzle şemaları, `@orbit/contracts` `authz.ts`,
      `packages/modules/authz` (domain/application/infrastructure/events/http/testing), `apps/api` (`REDIS_URL` zorunlu, `wireAuthz`,
      route kaydı, `wireIdentity({ provisioning })`), `apps/worker` (consumer kaydı), `pnpm tenant:provision -- --slug acme`.
      Testler: unit 410 · integration 188 (+ apps/api 7 unit / 1 int HTTP, apps/worker 2 int). **Sapmalar:** (1) tablo sahipliği ESLint
      yerine kaynak taraması testi (`module-table-ownership.test.ts`); (2) HTTP testleri `apps/api/test/`, "≤ 1 s" tam yol testi
      `apps/worker/test/integration/` (paket app'ten import edemez); (3) `roles.delete` tek `authz.changed` (§7.3 "removed listesi" yerine §8.1 şeması);
      (4) provisioning grant setini yalnızca Default'u kendisi yarattıysa yazar; yerleşik ad çakışması 409; (5) p99 **assert edilmez, ölçülür**
      (kullanıcı kararı; ADR-0004 notları); (6) Redis erişilemez → **DB fallback + WARN** (deny değil; kullanıcı kararı); (7) `tenant_id → tenants(id)` FK'sı eklendi.
- [ ] Sıradaki: M7-P4 (rate limit / helmet / CORS / çift-token CSRF / log redaction) ya da M1 projects (`initProject` çağıranı, gerçek `ProjectsReadPort`, `project.*` event'leri)

---

## 0. Bağlam

**Neden şimdi:** Faz 1 = M7 "çekirdek"; issue/workflow/board dahil her modül `authz.can()`/`assert()` çağıracak (ADR-0001 §3), JQL her sorguya `project_id IN (browsableProjects)` enjekte edecek (M4), bildirim fan-out alıcıları `can()` ile süzecek (M10), realtime oda katılımı `can()` ile yapılacak (M3). Bu API'ler ve veri modeli kesinleşmeden diğer modüllerin planı yazılamaz.

**Bu planın kapsamı:** yalnızca `authz` paketi — permission scheme, project role, grant, `can()`/`assert()`/`browsableProjects()`, etkin izin cache'i, `authz.changed` event'i ve invalidation consumer'ı, HTTP admin uçları, izin matrisi testi. `identity` (tenant/user/üyelik/grup/oturum/API token) ayrı planın konusudur (`/plan-module identity`); bu plan identity'den **ne beklediğini** sözleşme olarak sabitler (§7.3, §9).

**Repo tespiti (keşif):** hiçbir `packages/modules/*` paketi yok (README placeholder) → `authz` **ilk gerçek modül** olacak; modül iskeleti, `@orbit/contracts` paketi ve zod→`ValidationError` yardımcıları burada doğar. `apps/api`'de Redis istemcisi yok (worker'da ioredis var). Son migration `0001_outbox.sql`; identity `0002` alacak, authz `0003` (uygulama anında "son + 1").

**Kullanıcının ek istekleri:** (1) Casbin / CASL / OpenFGA değerlendirmesi ve "neden kendi modelimiz" ADR taslağı → §3. (2) İzin matrisi test planı somut: rol × permission × senaryo, 100+ satır CSV → §11.3 + **Ek A (167 satır, tam CSV)**.

---

## 1. Hedef ve garanti seti

| Garanti | Nasıl |
|---|---|
| Tenant sızıntısı yok | 5 tablo da `tenant_id` + `rls.sql` şablonu (ENABLE+FORCE+policy+GRANT). FK'lar **bileşik** `(tenant_id, x_id)` — Postgres'te FK kontrolü RLS'i **atlar**; bileşik FK başka tenant'ın scheme/role'üne referansı DB seviyesinde imkânsız kılar |
| Karar deterministik ve saf | `evaluate(effective, actor, permission, scope)` domain'de saf fonksiyon; DB/Redis bilmez; matris testi bu fonksiyona ve tam yığına iki kez koşar |
| `can()` p99 < 2 ms (cache hit) | L1 in-process (TTL 500 ms) + L2 Redis (TTL 5 dk); hit yolunda DB yok |
| Yetki değişikliği ≤ 1 s içinde etkili | Komut → outbox `authz.changed` → relay (200 ms) → consumer generation token'ını yeniler → L1 TTL 500 ms; toplam tipik < 1 s (boşta; kuyruk birikiminde garanti yok, worker Redis kesintisinde üst sınır L2 TTL 300 s) |
| Değişiklik varsa event vardır | Her komut aynı tx'te `publishToOutbox(tx, authz.changed)`; yan etkiler (cache, temizlik, audit, realtime kick) yalnızca consumer'da |
| 404/403 tutarlı | `assert()`: aktör projeyi göremiyorsa (`project.browse` yok) → `NotFoundError`; görüyor ama izni yok → `ForbiddenError { details: { permission, projectId } }` |
| Yeni tablo RLS'siz kalamaz | `pnpm db:check-rls` (CI) — bu planda allowlist değişmez |

---

## 2. Karar özeti (spec'ten sapmalar ve tasarım tercihleri)

| # | Konu | Karar | Gerekçe / alternatif |
|---|---|---|---|
| K1 | Proje ↔ scheme ilişkisi | **authz sahipli tablo `project_permission_schemes`**; proje yaratılırken **açıkça** o anki varsayılan scheme atanır (`initProject`, M1 aynı tx); satır yoksa (eski/bilinmeyen proje) tenant varsayılanı **güvenlik ağı** olarak kullanılır ve warn loglanır | Spec `projects.permission_scheme_id` (M1 tablosuna sütun) diyor. M1 yok; sütun M1 migration'ında olur, okuma port gerektirir, silme kısıtı (RESTRICT) modül dışına çıkar. Kendi tablomuzla authz kendi başına kurulur, `DELETE scheme` RESTRICT FK ile modül içinde kalır. Açık atama sayesinde "varsayılanı değiştir" yalnızca **yeni** projeleri etkiler (Jira semantiği). **Alternatif (spec):** onaylanırsa M1 planına "sütun + port'a `schemeId` alanı" notu düşülür; bu planda yalnızca §5.5 ve §7 değişir |
| K2 | Diğer modüllere bağımlılık | authz → hiçbir modüle **bağımlı değil**; `IdentityReadPort` ve `ProjectsReadPort` arayüzlerini kendisi tanımlar, composition root gerçek modülleri geçirir (ADR-0001 "deps fabrikası") | Döngü yok: identity → authz (provisioning), projects → authz (assert, creator), authz → port. Faz 1'de projects port'u stub (uuid'yi olduğu gibi kabul eder, lead yok) |
| K3 | `issue.edit_own` yok | Issue'da "kendi" = grantee tipi `assignee`/`reporter`. `*_own` yalnızca alt varlıklar için (comment/worklog/attachment) ve **çağıranın verdiği `scope.ownerId`** ile değerlendirilir | Spec listesindeki `issue.edit_own` ile `issue.edit`+`assignee` grantee'si aynı şeyi iki kez ifade ediyor (spec'in kendi edge-case notu da bunu söylüyor). Jira ile birebir: EDIT_OWN_ISSUES yoktur, "Edit Own Comments" vardır |
| K4 | Koşul (ABAC-lite) dili | `[{ field, in: string[] }]` listesi (VE); `field ∈ priority \| issue_type \| status \| labels \| cf:<uuid>`; yalnızca issue kapsamlı izinlerde | Spec'teki `{"field":"priority","in":["low"]}` biçiminin çoklu hali; `eq/neq/regex` yok (v2). `project.*`, `board.*`, `sprint.*` üzerinde koşul ve `assignee/reporter` grantee'si **reddedilir** (issue yokken anlamsız) |
| K5 | `project.view` (M3 spec) | Tek ad: **`project.browse`**; M3 planında düzeltilir | İki ad iki bug kaynağı |
| K6 | Tenant-genel izinler | MVP'de yalnızca `is_tenant_admin` bayrağı (identity). `project.create`, "browse users" gibi global izinler **v2** (`tenant_permissions`) | Spec'te yok; Jira "global permissions" karşılığı. Açık soru §13 |
| K7 | Cache invalidation | **Generation token'ları** (tenant / kullanıcı / proje / browse; rastgele uuidv7, `SET`), cache **değerinin içinde** taşınır ve okumada karşılaştırılır; DEL/SCAN yok | Pattern silme O(N) ve SCAN gerektirir. Sayaç (`INCR`) yerine token: gen anahtarı tahliye/expire olursa sayaç 1'den başlar ve TTL içindeki eski girdilerle **çakışabilir**; token çakışmaz. Yarış: gen'ler **hesaplamadan önce** okunur, yazılan değer o gen'leri taşır → geç kalan yazma okumada reddedilir |
| K8 | Proje varlığı | `can()` proje varlığını **kontrol etmez** (çağıran modül 404 verir); bilinmeyen `projectId` → lead yok, varsayılan scheme | Faz 1'de projects stub olduğu için zorunlu; ayrıca sorumluluk çağıranda (issue yüklenmişse proje bellidir) |
| K9 | API token scope'ları | MVP sözlüğü `read ⊂ write ⊂ admin`; her permission bir sınıfa bağlı (`requiredScope(permission)`, veri tablosu); scope, tenant admin dahil herkesi **daraltır** | Spec `read:issues` gibi kaynak-şekilli scope'lar örnekliyor; identity'nin planında sözlük genişlerse authz'daki eşleme tablosu (kod değil veri) güncellenir. Scope tanımı identity'de (`api_tokens.scopes`), permission→scope eşlemesi authz'da (§13 açık soru) |
| K10 | Event tasarımı | Tek tip `authz.changed` (schemaVersion 1) + `change` discriminated union + `invalidate` bloğu | Katalogdaki mevcut satırla uyumlu; audit (M9) ve realtime (M3) tek tipe abone olur. Identity kendi event'lerini yayınlar (`tenant_member.*`, `group_member.*`, `group.deleted`), authz **dinler** |
| K11 | Tenant varsayılanları | `provisionTenantDefaults(ctx)` identity'nin `createTenant` komutundan **aynı tx'te** senkron çağrılır (+ `db:seed`) | "Her tenant'ın tam bir varsayılan scheme'i ve 3 yerleşik rolü var" invariant'ı tx içinde sağlanmalı (ADR-0001 "aynı transaction'da zorunlu iş kuralı" istisnası); consumer ile yapılsa ilk 300 ms'de proje yaratılamaz |
| K12 | Proje yaratan → yönetici | `projectAuthz.initProject(ctx, { projectId, creatorId, leadId? })` M1 `createProject` içinden aynı tx'te: o anki varsayılan scheme'i açıkça atar + creator'ı (ve farklıysa lead'i) `Administrators` aktörü yapar | Aksi halde yaratıcı kendi projesini ~300 ms göremez; açık atama K1'in "varsayılan yalnızca yeni projeleri etkiler" semantiğini sağlar |
| K13 | Plan dosyası adı | `docs/modules/M7-authz.plan.md` (README + M7-P1 prompt) — skill'ler `docs/modules/$ARGUMENTS.plan.md` arıyor | Skill'lere `M*-$ARGUMENTS.plan.md` glob'u eklenir (2 satır); onay §13 |
| K14 | Spec'teki `link.manage` | `issue.link` (issue sınıfı; koşul/assignee mümkün) | Bağlantı kurmak issue düzeyinde bir işlemdir (M6) |

---

## 3. ADR-0004 taslağı — Yetkilendirme modeli: kendi permission-scheme motoru (Casbin / CASL / OpenFGA yerine)

> Kanonik metin: [docs/adr/0004-authz-model.md](../adr/0004-authz-model.md) (kabul edildi 2026-09-14). Aşağıdaki kopya M7-P1 çıktısının bütünlüğü için tutulur; değişiklik önce ADR dosyasına yazılır.

- **Durum:** Kabul edildi (2026-09-14, M7-P1 planıyla birlikte). Uygulama notları M7-P3 sonrasında eklenir.
- **Kapsam:** `packages/modules/authz`, `packages/contracts` (izin kataloğu ve zod şemaları), `apps/api` (route'larda `assert`), `apps/worker` (invalidation consumer'ı).
- **İlgili:** ADR-0001 (modül sınırları, senkron `authz.can()` istisnası), ADR-0002 (RLS derin savunma), ADR-0003 (event ile invalidation), M7 spec.

### Bağlam
Ürün Jira/Azure Boards benzeri: tenant yöneticisi **çalışma zamanında, UI'dan** permission scheme düzenler, projelere atar, proje rolleri ve gruplar tanımlar. Gereksinimler:
1. **Yönetilebilir veri, kod değil:** izin kuralları tenant'ın verisidir; git'te YAML/DSL değil, RLS'li tablolarda durur ve tenant izolasyonuna tabidir.
2. **Transaction tutarlılığı:** grant değişikliği, onun outbox event'i ve (M9) audit kaydı **aynı Postgres tx'inde** olmalı; karar verisi ile iş verisi aynı DB'de.
3. **Özne-bağımlı ve öznitelik-bağımlı kurallar:** `assignee`/`reporter` grantee'leri, `priority in [low]` gibi issue koşulları (ABAC-lite).
4. **İki sorgu şekli:** nokta kararı `can(actor, perm, scope)` (sıcak yolda p99 < 2 ms) ve **küme** kararı `browsableProjects(actor)` (JQL'e `IN (...)` enjeksiyonu) + toplu süzme (bildirim alıcıları).
5. **Tek geliştirici, ek altyapı yok:** Postgres + Redis zaten var; yeni servis/deploy istenmiyor.
6. **Test edilebilirlik:** 100+ satırlık izin matrisi hem saf fonksiyona hem tam yığına koşmalı.
7. **İleride ayrıştırılabilirlik:** authz bir gün ayrı servise/harici motora taşınabilmeli.

### Karar
Kendi modelimiz: **Permission Scheme + Project Role + grantee tipleri + koşul** (Jira'nın kanıtlanmış modeli), dört tablo (+ proje-scheme ataması), **saf `evaluate()` fonksiyonu**, (kullanıcı, proje) başına **etkin kural kümesi** read-model'i ve iki katmanlı, generation token'lı (event ile geçersizlenen) cache. Dış dünyaya dar bir arayüz: `can / canAny / assert / explain / effectivePermissions / browsableProjects / filterUsersWithPermission`. Bu arayüz ileride başka bir motorla (ör. OpenFGA) **arkadan** değiştirilebilir; çağıranlar etkilenmez.

### Alternatifler

| Seçenek | Ne verir | Neden reddedildi (bu ürün ve bu ölçek için) |
|---|---|---|
| **Casbin** (`node-casbin`; PERM modeli: `.conf` + policy satırları, RBAC-with-domains, matcher'da ABAC, DB adapter'ları, Redis watcher) | Genel amaçlı kural motoru; tenant = domain; çok adapter | (a) Policy'ler düz `(sub, dom, obj, act)` satırları — "scheme → proje" dolaylılığı ya her proje için satır çoğaltarak (scheme değişince N proje × M grant yeniden yazım) ya da matcher'a özel fonksiyon takarak (DB'ye giden eval) modellenir. (b) Adapter tabloları (`casbin_rule`) `tenant_id` + RLS şablonumuza uymaz; Drizzle+RLS için **özel adapter** yazmak gerekir → zaten veri modelini biz tasarlıyoruz. (c) Enforcer policy setini belleğe yükler; yüzlerce tenant için ya tenant başına enforcer ya `loadFilteredPolicy` + çoklu instance senkronu (watcher) → kendi cache/invalidation tasarımımızdan daha fazla parça. (d) `assignee`/`reporter` ve issue koşulları matcher string DSL'inde (`eval()`) yazılır; tipli değil, zod ile doğrulanmaz. (e) Tersine sorgu (browsable projects) native değil. **Net:** motorun verdiği ~%20 (matcher) için veri modeli, adapter, cache, invalidation yine bizde kalır; ikinci bir dil öğrenilir. |
| **CASL** (`@casl/ability`; JS'te `can(action, subject, conditions)`, MongoDB-benzeri koşul dili, `packRules` ile UI'a taşıma, `@casl/react`) | İzomorfik; UI'da buton gizleme için aynı kurallar | Bir **policy deposu değil, bellek içi kural temsili**: kuralları yine (kullanıcı, proje) başına DB'den kurmak gerekir — bu bizim `effectivePermissions` read-model'imizin ta kendisi; CASL yalnızca son ~40 satırlık `evaluate()`'i değiştirir. Koşul dili (MongoDB query) yönetici girdisi için **fazla geniş** (doğrulaması zor; biz `in` ile sınırlı, zod'lu bir DSL istiyoruz). Backend çekirdeği için katkısı yok; **UI kenarında** (v2) etkin izinleri CASL kuralı olarak paketleyip Next.js'e vermek düşünülebilir — bu ADR'yi etkilemez. |
| **OpenFGA / SpiceDB / Ory Keto / Permify** (Zanzibar: relationship tuple'ları, model DSL, `check` / `listObjects` / `listUsers`, koşullu tuple'lar) | Küresel ölçek, `listObjects` ile browsable projeler native, servisler arası tek otorite | (a) **Ayrı servis + ayrı veri deposu** → ikinci doğruluk kaynağı; tuple yazımı bizim Postgres tx'imizle **atomik değil** (dual-write; outbox ile senkron = kararlar eventual: yeni grant 300 ms 403, kaldırılan grant 300 ms açık; tutarlılık token'ları/"zookie" karmaşıklığı). (b) Scheme soyutlaması tuple'lara **düzleştirilir** (proje başına ilişkiler); scheme düzenlemesi = tuple toplu yeniden yazımı. (c) Issue öznitelik koşulları için her `check`'e bağlam geçirmek gerekir (`condition` desteği var ama model karmaşıklaşır). (d) Tek geliştirici için deploy/izleme/yedek/upgrade yükü; her karar ağ turu (~1-3 ms) vs in-process cache (µs). (e) MVP ölçeği (yüzlerce tenant, binlerce kullanıcı, on binlerce issue) Zanzibar ölçeği değil. **Yeniden değerlendirme tetikleyicisi:** authz'nin çok servis tarafından paylaşılması ya da tenant başına > 10k proje/rol ilişkisiyle tersine sorguların pahalanması. Arayüzümüz `check`/`listObjects` ile birebir eşlenebilir tutuldu. |
| **Oso** (Polar dili) | Uygulama içi policy dili, veri filtreleme | Açık kaynak kütüphane bakımdan çekildi/deprecated (Oso Cloud'a geçiş); hosted seçenek OpenFGA ile aynı "ayrı otorite" sorunlarını taşır. |
| **Cerbos** (YAML policy, PDP sidecar) | Policy-as-code, güçlü test aracı | Kurallar **git'teki dosya**; bizim kurallar tenant yöneticisinin runtime verisi. Sidecar + ağ turu. Uymuyor. |
| **Yalnızca Postgres RLS ile yetki** (policy'lerde izin mantığı) | Ek kod yok | RLS satır görünürlüğü içindir; scheme/rol/koşul mantığını policy'ye gömmek okunmaz, test edilmez, `browsableProjects` gibi küme sorularını cevaplamaz. RLS **tenant izolasyonu** için kalır (ADR-0002), yetki için değil. |

### Sonuçlar
**Olumlu**
- Karar verisi iş verisiyle aynı tx ve aynı RLS çemberinde; "grant değişti ama event/audit yok" olamaz.
- `evaluate()` saf → 167 satırlık matris ms'ler içinde koşar; `explain()` ile yönetici "neden 403?" görebilir.
- Jira modeli kullanıcıya tanıdık; scheme kopyalama/paylaşma doğal.
- Dar arayüz sayesinde motor ileride değiştirilebilir (OpenFGA'ya geçiş = adaptör + tuple senkron consumer'ı; çağıranlar aynı).

**Olumsuz / kabul edilen riskler**
- Doğruluk bize ait: matris testi + security-reviewer + `explain()` ile telafi.
- Cache staleness ≤ ~1 s (revocation dahil) — ADR-0003 eventual consistency'si; oturum/üyelik iptali ise identity pipeline'ında **her istekte taze** okunur (cache'e girmez).
- Koşul dili bilinçli olarak dar (`in`); `eq/gt/regex` istekleri v2.
- İzin kataloğu kodda sabit (enum); tenant'a özel yeni permission tanımı yok (Jira'da da yok).

### Doğrulama
Matris (unit + tam yığın) yeşil · `can()` p99 < 2 ms (L1 hit) ölçümü · invalidation ≤ 1 s integration testi · her tablo için tenant izolasyonu ve bileşik-FK çapraz tenant reddi · security-reviewer raporunda blocker yok.

---

## 4. Paket yapısı ve bağımlılıklar

```
packages/contracts/                      (YENİ paket @orbit/contracts — zod + tipler; deps: zod)
  src/index.ts
  src/validation.ts                      parseOrThrow(schema, input) → ValidationError({path,message,code}[]) — tüm modüllerin ortak zod→AppError köprüsü
  src/request-context.ts                 Actor, TokenScope, RequestContext (identity plugin'leri doldurur; authz okur)
  src/authz.ts                           PERMISSIONS kataloğu, Permission, GranteeType, GrantCondition, IssueAuthzSnapshot, AuthzScope,
                                         AuthzChangedPayload (event sözleşmesi), HTTP girdi/çıktı şemaları
packages/modules/authz/                  (@orbit/authz; deps: @orbit/core, @orbit/db, @orbit/contracts, zod, drizzle-orm, ioredis (cache adaptörü), fastify (route tipleri); dev: vitest, postgres)
  package.json, tsconfig.json, vitest.config.ts, vitest.int.config.ts, README.md
  src/index.ts                           createAuthz(deps) → AuthzModule; port tipleri; re-export contracts tipleri
  src/domain/
    permissions.ts                       katalog meta: scope sınıfı (project|issue), own bayrağı, token scope sınıfı, koşul izni
    condition.ts                         GrantCondition doğrulama + matches(condition, attrs)
    scheme.ts                            PermissionScheme/Grant invariant'ları (saf)
    role.ts                              ProjectRole invariant'ları (builtin koruması)
    effective.ts                         EffectiveRules tipi + evaluate() + Decision
    browse.ts                            browsable hesabı (saf birleştirme)
    errors.ts                            AuthzError alt tipleri? — HAYIR: core AppError'ları kullanılır (Conflict/Validation/NotFound/Forbidden)
  src/application/
    ports.ts                             IdentityReadPort, ProjectsReadPort, AuthzCacheStore
    context.ts                           AuthzCtx, CommandCtx
    decision.ts                          can/canAny/explain/assert/isTenantAdmin/assertTenantAdmin/effectivePermissions
    browsable-projects.ts, users-with-permission.ts
    effective-loader.ts                  cache orkestrasyonu (L1/L2/gen) + DB yükleme
    roles.commands.ts, schemes.commands.ts, grants.commands.ts, project-authz.commands.ts, provisioning.ts
    queries.ts                           list/get sorguları (CQRS-lite, read-model)
  src/infrastructure/
    drizzle-authz-repository.ts          5 tablo; PG hata kodu → AppError eşlemesi (23505→Conflict, 23503→Validation)
    redis-cache-store.ts                 ioredis adaptörü (mget / set EX / SET NX GET / pipeline "gens + data" tek RTT)
    memory-cache-store.ts                in-memory adaptör (unit test + fallback)
    l1-cache.ts                          TTL'li bounded Map
  src/http/
    routes.ts                            registerAuthzRoutes(app, { db, authz, getContext })
    schemas.ts                           (contracts'tan) param/body/response şemaları
  src/events/
    authz-changed.ts                     publish yardımcı: buildAuthzChanged(change, invalidate)
    cache-invalidator.consumer.ts        'authz.cache-invalidator'
    referential-cleanup.consumer.ts      'authz.referential-cleanup'
  test/unit/**, test/integration/** (+ global-setup.ts: orbit_test_authz), test/fixtures/permission-matrix.csv, test/fixtures/world.ts
packages/db/migrations/0003_authz.sql   (numara uygulama anında son+1)
packages/db/src/schema/{project-roles,project-role-actors,permission-schemes,permission-grants,project-permission-schemes}.ts (+ index.ts export)
apps/api: ioredis bağımlılığı, REDIS_URL zorunlu, composition root'ta createAuthz + registerAuthzRoutes
apps/worker: main.ts consumers += authz.consumers (cache store Redis)
```

Modül içi katman kuralı: `domain/` yalnızca `@orbit/core` + `@orbit/contracts` tiplerini görür (DB/HTTP/Redis yok); `application/` port arayüzleriyle konuşur; yalnızca `infrastructure/` Drizzle/ioredis bilir.

---

## 5. Veri modeli — `packages/db/migrations/0003_authz.sql`

Kurallar: `packages/db/CLAUDE.md` (id uuid PK uygulamadan uuidv7; `tenant_id NOT NULL`; `created_at/updated_at timestamptz`; her ikincil index'in ilk sütunu `tenant_id` + gerekçe yorumu; rls.sql şablonu birebir; `-- up` / `-- down`). Aşağıdaki DDL nihai biçimin özetidir; şablon (`renderRlsTemplate`) 5 tabloya da uygulanır. Postgres **16** (compose + CI) → `UNIQUE NULLS NOT DISTINCT` kullanılabilir. Bağlantı tabloları (`project_role_actors`, `project_permission_schemes`) `id`'siz bileşik PK taşır — `processed_events` (0001) emsali.

**Neden bileşik FK `(tenant_id, x_id)`:** Postgres'te FK/RI kontrolleri ve CASCADE eylemleri **RLS'i atlar** (referans edilen tablonun sahibi olarak çalışır). Tek sütunlu `REFERENCES permission_schemes(id)` başka tenant'ın scheme id'sine referans verilmesine izin verirdi (varlık sızdırma + çöp satır). Bileşik FK bunu DB seviyesinde kapatır; CASCADE için `orbit_app`'e ayrıca DELETE hakkı gerekmez (şablon zaten verir). `id uuid PRIMARY KEY` + `UNIQUE (tenant_id, id)`: PK index'i `packages/db/CLAUDE.md`'nin zorunlu kıldığı tek istisna; ek kısıt `tenant_id` ile başlar. Bu gerekçe migration'da yorum olarak yazılır.

### 5.1 `project_roles`
```sql
CREATE TABLE project_roles (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL,
  name         text NOT NULL,                       -- 'Administrators' | 'Developers' | 'Viewers' | özel
  description  text,
  builtin_key  text CHECK (builtin_key IN ('admin','developer','viewer')),  -- NULL = özel rol; yerleşikler silinemez/adı değişmez
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)                            -- bileşik FK hedefi (çapraz tenant referansı DB'de imkânsız)
);
CREATE UNIQUE INDEX project_roles_name    ON project_roles (tenant_id, lower(name));                                  -- ad tenant içinde büyük/küçük harf duyarsız tekil
CREATE UNIQUE INDEX project_roles_builtin ON project_roles (tenant_id, builtin_key) WHERE builtin_key IS NOT NULL;   -- tenant başına en fazla 1 admin/developer/viewer; provisioning ON CONFLICT hedefi
```
### 5.2 `project_role_actors`
```sql
CREATE TABLE project_role_actors (
  tenant_id   uuid NOT NULL,
  project_id  uuid NOT NULL,                        -- FK yok: projects M1'de (çapraz modül); proje silinince cleanup consumer'ı temizler
  role_id     uuid NOT NULL,
  actor_type  text NOT NULL CHECK (actor_type IN ('user','group')),
  actor_id    uuid NOT NULL,                        -- users.id / groups.id (identity; FK yok, cleanup consumer'ı)
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid,
  PRIMARY KEY (tenant_id, project_id, role_id, actor_type, actor_id),
  FOREIGN KEY (tenant_id, role_id) REFERENCES project_roles (tenant_id, id) ON DELETE CASCADE
);
-- "bu kullanıcı/grup hangi projelerde hangi rolde?" (etkin izin, browsable, cleanup) — role_id dahil: index-only scan
CREATE INDEX project_role_actors_by_actor ON project_role_actors (tenant_id, actor_type, actor_id, project_id, role_id);
-- rol silme (cascade) ve "rolün aktörleri" listesi
CREATE INDEX project_role_actors_by_role ON project_role_actors (tenant_id, role_id);
```
### 5.3 `permission_schemes`
```sql
CREATE TABLE permission_schemes (
  id          uuid PRIMARY KEY,
  tenant_id   uuid NOT NULL,
  name        text NOT NULL,
  description text,
  is_default  boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX permission_schemes_name    ON permission_schemes (tenant_id, lower(name));
CREATE UNIQUE INDEX permission_schemes_default ON permission_schemes (tenant_id) WHERE is_default;
-- partial unique "en fazla 1" verir; "tam 1"i uygulama sağlar: varsayılan silinemez (409), is_default doğrudan false yapılamaz,
-- setDefault = mevcut varsayılanı FOR UPDATE kilitle → önce eskiyi false, sonra yeniyi true (tek tx); yarışta 23505 → ConflictError
```
### 5.4 `permission_grants`
```sql
CREATE TABLE permission_grants (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL,
  scheme_id     uuid NOT NULL,
  permission    text NOT NULL,                      -- katalog (contracts); DB CHECK yok (katalog genişleyebilir), uygulama zod ile doğrular
  grantee_type  text NOT NULL CHECK (grantee_type IN ('anyone_logged_in','user','group','project_role','project_lead','assignee','reporter')),
  grantee_id    uuid,                               -- user/group → identity id; project_role → project_roles.id (uygulama doğrular; polimorfik → FK yok; rol silinince grant'ler aynı tx'te silinir)
  condition     jsonb NOT NULL DEFAULT '[]',        -- [{"field":"priority","in":["low","medium"]}] (VE); [] = koşulsuz; domain NORMALİZE eder (field'a göre sıralı, in sıralı+tekil)
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  CHECK (jsonb_typeof(condition) = 'array'),
  CHECK ((grantee_type IN ('user','group','project_role')) = (grantee_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, scheme_id) REFERENCES permission_schemes (tenant_id, id) ON DELETE CASCADE,
  -- aynı scheme'de aynı (permission, grantee, koşul) iki kez olamaz. NULLS NOT DISTINCT (PG15+): grantee_id NULL olan
  -- anyone/lead/assignee/reporter grant'leri de tekil. jsonb eşitliği dizi sırasına duyarlı → normalizasyon şart (yukarıda).
  -- Adlı kısıt: idempotent ekleme için ON CONFLICT ON CONSTRAINT; drizzle-kit ile round-trip eder.
  CONSTRAINT permission_grants_unique UNIQUE NULLS NOT DISTINCT (tenant_id, scheme_id, permission, grantee_type, grantee_id, condition)
);
-- etkin izin sorgusu "scheme'in grant'leri": unique kısıtın ön eki (tenant_id, scheme_id) yeterli; ayrı index yok
-- "bu grup/kullanıcı/rol hangi grant'lerde?" (cleanup, rol silme)
CREATE INDEX permission_grants_by_grantee ON permission_grants (tenant_id, grantee_type, grantee_id) WHERE grantee_id IS NOT NULL;
```
### 5.5 `project_permission_schemes` (K1)
```sql
CREATE TABLE project_permission_schemes (
  tenant_id    uuid NOT NULL,
  project_id   uuid NOT NULL,                       -- FK yok (M1); satır yoksa tenant varsayılanı
  scheme_id    uuid NOT NULL,
  assigned_at  timestamptz NOT NULL DEFAULT now(),
  assigned_by  uuid,
  PRIMARY KEY (tenant_id, project_id),
  FOREIGN KEY (tenant_id, scheme_id) REFERENCES permission_schemes (tenant_id, id) ON DELETE RESTRICT  -- kullanılan scheme silinemez → uygulama 409
);
CREATE INDEX project_permission_schemes_by_scheme ON project_permission_schemes (tenant_id, scheme_id);  -- RESTRICT kontrolü + "scheme kaç projede?" + browsable (scheme→projeler)
```
`-- down`: 5 tablo FK'ların tersi sırada DROP (assignments → grants → actors → schemes → roles). RLS: 5 tabloya şablon; `db:check-rls` allowlist değişmez. Drizzle: `packages/db/src/schema/*.ts` aynı PR'da (bileşik FK `foreignKey({ columns, foreignColumns })`, `unique(...).nullsNotDistinct()`, kısmi/ifadeli unique index'ler `uniqueIndex().on(sql\`lower(name)\`).where(sql\`...\`)`); `drizzle-kit generate` boş diff üretmeli. Yorumla: "yalnızca `@orbit/authz` infrastructure'ı bu tablolara dokunur". Repository PG hata eşlemesi: `23505` → `ConflictError` (ön kontrol mesaj için, catch yarış için), `23503` → `ConflictError` (RESTRICT: scheme kullanımda) / `ValidationError` (var olmayan scheme).

### 5.6 Varsayılan veri (`provisionTenantDefaults`, migration değil)
Roller: `Administrators`(admin), `Developers`(developer), `Viewers`(viewer). Scheme `Default` (`is_default`), grant'ler → **Ek B**. Idempotent: `builtin_key` ve `is_default` partial unique'leri "ikinci çağrı" durumunda ON CONFLICT DO NOTHING ile sessiz geçer; sonuç `{ created: boolean }`.

---

## 6. Domain

### 6.1 İzin kataloğu (`@orbit/contracts` `PERMISSIONS`, 24 adet)
| Grup | Permission | Kapsam sınıfı | `own` | Token sınıfı |
|---|---|---|---|---|
| project | `project.browse` | project | – | read |
| project | `project.admin` | project | – | admin |
| issue | `issue.create` | project | – | write |
| issue | `issue.edit`, `issue.delete`, `issue.transition`, `issue.assign`, `issue.link` | issue | – | write |
| issue | `issue.assignable` ("atanabilir"; özne = hedef kullanıcı) | issue | – | write |
| comment | `comment.add`, `comment.edit_all`, `comment.delete_all` | issue | – | write |
| comment | `comment.edit_own`, `comment.delete_own` | issue | ✓ | write |
| worklog | `worklog.add`, `worklog.edit_all`, `worklog.delete_all` | issue | – | write |
| worklog | `worklog.edit_own`, `worklog.delete_own` | issue | ✓ | write |
| attachment | `attachment.add`, `attachment.delete_all` | issue | – | write |
| attachment | `attachment.delete_own` | issue | ✓ | write |
| board | `board.manage` | project | – | admin |
| sprint | `sprint.manage` | project | – | admin |

- **Kapsam sınıfı `issue`:** koşul ve `assignee/reporter` grantee'si yalnızca burada; `scope.issue` verilmeden yalnızca statik-koşulsuz grant'ler sonuç verir. `issue.create` proje sınıfıdır (issue yok).
- **`own`:** `scope.ownerId` zorunlu; `ownerId !== actor.userId` → `not_owner`; eksikse → `owner_required` (red + warn log; çağıran hatası).
- Katalog testi: 24 ad tekil, her biri sınıflandırılmış, `EVENT_TYPE_RE` benzeri `^[a-z]+\.[a-z_]+$` regex'e uyar.

### 6.2 Tipler (contracts)
```ts
type TokenScope = 'read' | 'write' | 'admin';                      // read ⊂ write ⊂ admin
type Actor = { userId: string; kind: 'user' | 'api_token' | 'service'; tokenScopes?: readonly TokenScope[] };  // identity üretir
type GranteeType = 'anyone_logged_in' | 'user' | 'group' | 'project_role' | 'project_lead' | 'assignee' | 'reporter';
type GrantCondition = { field: 'priority' | 'issue_type' | 'status' | 'labels' | `cf:${string}`; in: readonly string[] };  // 1..5 klausül, her biri 1..50 değer
type IssueAuthzSnapshot = { id: string; projectId: string; assigneeId: string | null; reporterId: string; attrs: Record<string, string | readonly string[]> };
type AuthzScope = { projectId: string; issue?: IssueAuthzSnapshot; ownerId?: string };
type DecisionReason = 'tenant_admin' | 'grant' | 'not_member' | 'token_scope' | 'not_owner' | 'owner_required' | 'no_grant';
type Decision = { allowed: boolean; reason: DecisionReason; rule?: { granteeType: GranteeType; granteeId: string | null; condition: GrantCondition[] } };  // [] = koşulsuz
```
`IssueAuthzSnapshot.attrs` anahtarları koşul `field` adlarıyla aynıdır; issues modülü (M1) issue'dan üretir (`priority`, `issue_type` (id), `status` (id), `labels` (dizi), `cf:<fieldId>` (string/dizi)).

### 6.3 Aggregate'ler ve invariant'lar
| Nesne | Invariant (ihlal → hata) |
|---|---|
| `ProjectRole` | ad 1..100, tenant'ta tekil (409); `builtin_key` dolu ise ad değişmez ve silinemez (409); tenant başına ≤ 100 rol (422) |
| `RoleActor` | `(project, role, type, id)` tekil; `type ∈ user\|group`; (proje, rol) başına ≤ 5000 aktör (422); `userId` aktif üye olmak zorunda değil (davet akışı) ama **değerlendirmede** üyelik şart |
| `PermissionScheme` | ad tekil (409); tenant'ta **tam bir** `is_default` (setDefault tek tx'te iki UPDATE; partial unique son savunma); varsayılan silinemez (409); atanmış scheme silinemez (409, RESTRICT FK son savunma); ≤ 200 scheme; ≤ 1000 grant/scheme |
| `Grant` | `permission` katalogda; `grantee_id` yalnızca `user\|group\|project_role` için (ve zorunlu); `project_role` grantee'si aynı tenant'ın rolüne işaret eder (uygulama sorgusu; rol silinince grant'ler aynı tx'te silinir); `condition` (boş olmayan) ve `assignee/reporter` yalnızca **issue sınıfı** izinlerde (422); `condition` 0..5 klausül, alanlar tekil, değerler 1..50 boş olmayan string; **normalizasyon** (`field`'a göre sıralı, `in` sıralı ve tekil) domain'de, persist öncesi — böylece jsonb eşitliği anlamlıdır; aynı (permission, grantee, condition) tekrar edemez (409, `permission_grants_unique` son savunma) |
| `ProjectSchemeAssignment` | scheme aynı tenant'ta var (422/404); `schemeId = null` → satır silinir (varsayılana dön) |
| `EffectiveRules` (read-model, **cache girdisi**) | `{ membership: 'none'\|'invited'\|'suspended'\|'active', isTenantAdmin, schemeId, isLead, rules: EffectiveRule[] }`; `rules` = aktöre statik olarak uyan grant'ler (anyone/user/group/role/lead; her biri `condition[]` taşır, `[]` = koşulsuz) **+** scheme'in tüm dinamik grant'leri (assignee/reporter). Üyelik/admin bilgisi girdinin **içindedir** → sıcak yolda identity port'una gidilmez (ugen ile geçersizlenir). `tokenScopes` cache'e girmez (aktörden gelir) |

### 6.4 Değerlendirme algoritması — `evaluate(eff, actor, permission, scope): Decision` (saf)
```
1. eff.membership !== 'active'                     → deny(not_member)        (invited/suspended/none; anyone_logged_in bile geçmez)
2. actor.tokenScopes !== undefined && !scopeCovers(actor.tokenScopes, class(permission)) → deny(token_scope)   (tenant admin dahil daraltır; kind'a değil scope VARLIĞINA bakılır — servis hesabı token'ı kind='service' ile gelir, identity planı K10/§13-12)
3. eff.isTenantAdmin                               → allow(tenant_admin)     (own/koşul/grant bakılmaz)
4. own(permission):  scope.ownerId yok → deny(owner_required); ownerId !== actor.userId → deny(not_owner)
5. for rule in eff.rules where rule.permission === permission (statik önce, sonra dinamik):
     dinamik (assignee/reporter): scope.issue yoksa atla; issue.assigneeId/reporterId !== actor.userId ise atla
     rule.condition varsa: scope.issue yoksa atla; !matches(condition, issue.attrs) ise atla
     → allow(grant, rule)
6. deny(no_grant)
```
`matches`: her klausül için `attrs[field]` string ise `in` içinde olmalı; dizi ise **kesişim boş olmamalı**; alan yoksa false; tüm klausüller VE. `scope.issue.projectId !== scope.projectId` → `ValidationError` (çağıran hatası; sessiz red yerine gürültülü).

Sıra gerekçesi: token scope, admin'den önce (M09 satırı); ownership, grant'ten önce (`not_owner` grant olmadan da belirlenir; yalnızca `explain` için anlam farkı). `project.browse` başka izinlerin **ön koşulu değildir** (Jira ile aynı; "atanan ama projeyi göremeyen" olabilir — matris D06/E06 satırları bunu belgeler; UI M1 uçlarında browse ayrıca aranır).

### 6.5 `browsableProjects` (saf birleştirme + 3 sorgu)
Girdi: `membership/isTenantAdmin` (identity port), `groupIds`, `projects = ProjectsReadPort.listAll()` (arşivsiz), authz tabloları.
- admin → `{ all: true }`; üye değil → `{ all: false, projectIds: [] }`
- `schemeIdsStatic` = `project.browse` grant'i `anyone_logged_in` / `user=u` / `group∈G` olan scheme'ler
- `projectIdsViaRole` = `project_role_actors` (u veya G) ⋈ grant(`project.browse`, role) ⋈ projenin scheme'i (`COALESCE(assignment, default)`)
- `schemeIdsViaLead` = `project.browse` → `project_lead` grant'i olan scheme'ler; `projects.leadId === u` olan projeler bunlarla kesişir
- Sonuç = `projects.filter(p → scheme(p) ∈ schemeIdsStatic ∨ p ∈ projectIdsViaRole ∨ (p.leadId===u ∧ scheme(p) ∈ schemeIdsViaLead))`, sıralı uuid[]. Koşullu `project.browse` grant'i **olamaz** (K4) → küme hesabı issue'suz tamdır (M4 için kritik).

---

## 7. Application — komutlar, sorgular, port'lar, cache

### 7.1 Bağlam tipleri
```ts
type AuthzCtx     = { tx: TenantTx; tenantId: string };                            // her çağrı tenant tx'i içinde (RLS)
type CommandCtx   = AuthzCtx & { actor: Actor; requestId?: string | null };         // outbox actorId/requestId için
```
Tüm fonksiyonlar `tx` alır; cache hit yolunda `tx` kullanılmaz ama sözleşme sabittir (çağıran zaten `db.tenant(ctx, tx => ...)` içindedir).

### 7.2 Kararlar / sorgular (public API)
| Fonksiyon | Girdi (zod) | Çıktı | Not |
|---|---|---|---|
| `can(ctx, actor, permission, scope)` | `ActorSchema`, `PermissionSchema`, `AuthzScopeSchema` | `boolean` | `explain().allowed` |
| `canAny(ctx, actor, permissions[], scope)` | 1..10 permission | `boolean` | `edit_all ∨ edit_own` kalıbı |
| `explain(ctx, actor, permission, scope)` | ↑ | `Decision` | test + yönetici tanılama |
| `assert(ctx, actor, permission, scope)` | ↑ | `void` | red: `permission==='project.browse' ∨ !can(browse)` → `NotFoundError('Project not found')`; aksi → `ForbiddenError('Missing permission', { details: { permission, projectId } })`. Modül seçeneği `hideAsNotFound` (varsayılan `true`; spec "config") `false` ise her red 403. Politika `docs/api/README.md`'ye yazılır |
| `isTenantAdmin(ctx, actor)` / `assertTenantAdmin` | | `boolean` / `void` (403) | üyelik+bayrak; token `admin` scope gerekir |
| `effectivePermissions(ctx, actor, projectId)` | | `{ permission, kind: 'always' \| 'conditional' }[]` | `always` = statik koşulsuz kural; `conditional` = yalnızca dinamik/koşullu; token scope süzer. `GET …/permissions/me` (UI düğme gizleme). **M2 notu:** spec'teki `permissions: authz.effective(actor, project)` yerine `hasPermission` koşulu issue-aware `can(ctx, actor, perm, { projectId, issue })` çağırmalı (assignee/koşullu grant'ler ancak issue ile çözülür) — M2 planına taşınır |
| `browsableProjects(ctx, actor)` | | `{ all: true } \| { all: false; projectIds: string[] }` | M4 `IN (...)`; admin için `all` (liste çekmez) |
| `filterUsersWithPermission(ctx, userIds, permission, scope)` | ≤ 5000 kullanıcı | `string[]` | M10 fan-out; kullanıcı başına `effective` (cache), issue-aware |
| `usersWithPermission(ctx, permission, projectId)` | | `{ mode: 'all_active_members' } \| { mode: 'list'; userIds }` | `issue.assignable` seçici; grantee'leri ters çözer (user, group→üyeler, role→aktörler→üyeler, lead); aktif üye süzgeci identity port'uyla; cache yok |
| `roles.list/get`, `schemes.list/get(+grants)`, `projectAuthz.getScheme(projectId)` → `{ schemeId, inherited }`, `projectAuthz.listRoleActors(projectId)` | | read-model DTO'ları | CQRS-lite; sayfalama gerekmez (tenant başına ≤ 200/100) |

### 7.3 Komutlar (her biri: zod → invariant → repository → aynı tx `publishToOutbox('authz.changed')`)
`invalidate` sütunu §8.1 bloğunun kısaltmasıdır: tenant → `{tenant:true}`, users:[…] → `{userIds}`, projects:[…] → `{projectIds, browse:true}`.

| Komut | Girdi | Çıktı | Yetki | `invalidate` |
|---|---|---|---|---|
| `roles.create` | `{ name, description? }` | `RoleDto` | tenant admin | – (etkisi yok) |
| `roles.update` | `{ roleId, name?, description? }` | `RoleDto` | tenant admin | – |
| `roles.delete` | `{ roleId }` | `void` | tenant admin | tenant (aktörler cascade, `project_role` grant'leri aynı tx'te silinir) |
| `projectAuthz.setRoleActors` | `{ projectId, roleId, actors: {type,id}[] }` (replace) | `{ added, removed }` | `project.admin` ∨ tenant admin | projects:[projectId] (+ users: değişen user aktörleri, browse için) |
| `projectAuthz.initProject` | `{ projectId, creatorId, leadId? }` | `{ schemeId, adminUserIds }` | çağıran modül (M1 `createProject`, aynı tx; K1/K12) | projects:[projectId] + users:[creator, lead] — o anki varsayılan scheme'i **açıkça** atar; creator'ı (ve farklıysa lead'i) `Administrators` user aktörü yapar |
| `schemes.create` | `{ name, description?, copyFromSchemeId? }` | `SchemeDto` | tenant admin | – |
| `schemes.update` | `{ schemeId, name?, description? }` | `SchemeDto` | tenant admin | – |
| `schemes.delete` | `{ schemeId }` | `void` | tenant admin | – (atanmamış/varsayılan değil → etkisi yok) |
| `schemes.setDefault` | `{ schemeId }` | `void` | tenant admin | tenant (yalnızca satırsız projeleri — güvenlik ağı — etkiler; nadir işlem) |
| `grants.add` | `{ schemeId, permission, granteeType, granteeId?, condition? }` | `GrantDto` | tenant admin | tenant |
| `grants.remove` | `{ schemeId, grantId }` | `void` | tenant admin | tenant |
| `grants.replace` | `{ schemeId, grants: GrantInput[] }` | `{ added, removed }` | tenant admin | tenant |
| `projectAuthz.assignScheme` | `{ projectId, schemeId \| null }` | `{ schemeId, inherited }` | tenant admin | projects:[projectId] |
| `provisionTenantDefaults(tx, { tenantId, clock, actorId? })` | – | `{ created: boolean; roleIds; defaultSchemeId }` | identity createTenant (aynı tx) / seed | none — **authz instance gerektirmeyen düz fonksiyon** (`@orbit/authz` export); idempotent: `ON CONFLICT` (`project_roles_builtin`, `permission_schemes_default`, `permission_grants_unique`) |

Yetki denetimi **application** katmanında (`assertTenantAdmin` / `assert(project.admin)`), route'ta değil. M9 geldiğinde her komut `audit.record(tx, …)` çağrısı alacak (hook noktası: komut gövdesinde `afterCommit` değil, aynı tx içinde; M9-P3). `roles.delete`: önce aktörler ve `project_role` grant'leri okunur (event `removed` listesi), sonra rol silinir (aktörler CASCADE, grant'ler açık DELETE).

### 7.4 Port'lar (authz tanımlar, composition root doldurur)
```ts
interface IdentityReadPort {
  // A7b: görünüm `{ status, isTenantAdmin, since: Date, sinceExact: DbInstant }` (üyeliğin başladığı an: `since` ms'e kırpılmış, `sinceExact` µs kanonik DB metni — sınırlar SQL'de bununla)
  getMembership(tx, userId): Promise<MembershipView | null>;                      // KİLİTSİZ (sıcak yol)
  // A7b BL-52: tür başına tek sorgu; `{ lock: 'key_share' }` = referans kilidi (FK emülasyonu) — aktör/grantee yazan
  // komutlar kullanır; kanonik sıra S → R → G → M (ADR-0004 "Ek karar — A7b")
  getMemberships(tx, userIds, opts?: { lock?: 'key_share' }): Promise<Map<string, MembershipView>>;
  groupsExist(tx, groupIds, opts?: { lock?: 'key_share' }): Promise<Set<string>>;   // (A7b öncesi `groupExists` tekil)
  getGroupIdsOf(tx, userId): Promise<string[]>;
  listGroupMemberIds(tx, groupId): Promise<string[]>;      // usersWithPermission
  listActiveMemberIds(tx): Promise<string[]>;              // anyone_logged_in → usersWithPermission
}
interface ProjectsReadPort {
  findById(tx, projectId): Promise<{ id: string; key: string; leadId: string | null; archived: boolean } | null>;
  findByKey(tx, key): Promise<… | null>;                   // HTTP :projectIdOrKey
  listAll(tx): Promise<{ id; key; leadId; archived }[]>;   // browsableProjects
}
interface AuthzCacheStore {                                   // ioredis adaptörü + in-memory (unit test); hatalar fırlatılır, loader yakalar (fail-safe)
  mget(keys): Promise<(string|null)[]>;
  set(key, value, ttlSec): Promise<void>;
  setIfAbsent(key, value, ttlSec): Promise<string>;           // SET NX GET → mevcut ya da yeni token (gen üretimi)
  readWithGens(dataKey, genKeys): Promise<{ data: string|null; gens: (string|null)[] }>;   // tek pipeline (1 RTT)
}
```
`IdentityReadPort` metotları (A7b sonrası):

<!-- doc-lock:identity-read-port-methods — makinece okunur; apps/worker/test/unit/doc-lock.test.ts kodla iki yönlü karşılaştırır -->
- `getGroupIdsOf`
- `getMembership`
- `getMemberships`
- `groupsExist`
- `listActiveMemberIds`
- `listGroupMemberIds`
<!-- /doc-lock:identity-read-port-methods -->

Faz 1 stub `ProjectsReadPort`: `findById` → `{ id, key: id, leadId: null, archived: false }` (uuid ise), `findByKey` → null, `listAll` → `[]` (browsable admin dışı boş; M1 ile dolar). Testler `test/fixtures/world.ts` içindeki in-memory fake'leri kullanır.

### 7.5 Cache (etkin kurallar ve browsable)
- **Generation token'ları (Redis):** `orbit:authz:gen:t:{t}` (tenant), `…:gen:u:{t}:{u}` (kullanıcı), `…:gen:p:{t}:{p}` (proje), `…:gen:b:{t}` (browse — proje kapsamlı değişimlerin browsable kümesine etkisi için). Değer = rastgele uuidv7; "bump" = `SET gen <yeni>`; yok → `SET gen <yeni> NX GET` (asla paylaşılan varsayılan kullanılmaz; K7). TTL 30 gün.
- **Veri anahtarları sabittir**, gen'ler **değerin içinde**: `orbit:authz:eff:{t}:{u}:{p}` → `{ gens: { t, u, p }, entry: EffectiveRules }` (TTL 300 s); `orbit:authz:browse:{t}:{u}` → `{ gens: { t, u, b }, result }` (TTL 300 s). Zod ile parse; bozuk/eski gen → miss. Eski-gen çöp anahtarı oluşmaz.
- **Okuma (L1 miss):** tek pipeline `[MGET gen:t,gen:u,gen:p(,gen:b) ; GET eff]` → **1 RTT**; gen'ler eşleşiyorsa hit; değilse **o gen'lerle** hesapla (identity port: `getMembership` + `getGroupIdsOf`; projects port: `findById` (lead); scheme (atama ∨ varsayılan); tek grants sorgusu) → `SET eff EX 300` değer içinde aynı gen'ler. Yarış: hesap sırasında bump olduysa yazılan değer eski gen taşır → sonraki okumada reddedilir, yeniden hesaplanır (kayıp yok, stale servis yok).
- **L1:** process içi `Map` (TTL **500 ms**, yapılandırılabilir; ≤ 20k giriş, ekleme sırasına göre tahliye), anahtar `{t}:{u}:{p}` / `browse:{t}:{u}`. Liste uçlarında N kez `can()` aynı girdiyi L1'den alır (istek başına ayrı memo gerekmez). Sıcak yolda **DB ve Redis yok**. `l1.ttlMs = 0` → L2-only (ölçüm).
- **Invalidation eşlemesi** (`authz.cache-invalidator`, §8.2) — invariant: *her değişiklik, etkilenen her cache girdisinin taşıdığı gen'lerden en az birini yeniler*; eşleme tablosu unit-testlidir:

| Değişiklik | eff için | browse için |
|---|---|---|
| scheme.created/updated (etkisiz) | – | – |
| grant.added/removed, grants.replaced, scheme.deleted, scheme.default_changed, role.deleted, role.created/updated(etkisiz) | **t** | (t) |
| role_actors.replaced(p), project_scheme.assigned(p), initProject(p), project lead değişimi(p), project.deleted(p) | **p** | **b** |
| tenant_member.updated/removed(u), group_members.changed (added ∪ removed her u) | **u** | **u** |
| group_members.changed / group.deleted `bulk: true` (> 500 kullanıcı; listeler boş) | **t** | (t) |
| group.deleted (üyeler artık bilinmiyor; identity payload'a `memberIds` koyarsa → u) | **t** | (t) |
| cleanup (consumer'ın kendi event'i; kural `domain/cleanup.ts` — A6b) | silinen satırlara göre: p / u / t (`member_removed` / `member_invited` uzlaştırması aynı kural — A7b); `role_deleted` A7b'den beri üretilmez | b |

- **Redis erişilemez:** API istemcisi **fail-fast** (`enableOfflineQueue: false`, `commandTimeout: 50 ms`, `maxRetriesPerRequest: 1`; aksi halde ioredis komutları kuyruklar ve istek asılı kalır) → miss gibi davran, DB'den hesapla, `warn` logla, yalnızca L1'e yaz. Karar hiçbir zaman "fail-open" değildir (kaynak DB). Worker tarafı Redis kesintisi → invalidator retry → DLQ → staleness üst sınırı L2 TTL (300 s); belgelenmiş kabul, DLQ alarmı (8.3) ile görünür.
- **Üyelik askıya alma / oturum iptali:** identity pipeline'ında her istekte taze (cache dışı) → anında; authz eff cache'i ≤ ~1 s gecikmeyle takip eder.
- **Gecikme bütçesi:** relay ≤ 200 ms + consumer (BLOCK uyanma, ~ms) + L1 ≤ 500 ms ≈ 750 ms boşta; kuyruk/retry birikiminde garanti yok (belgelenir). L1 API process'inde olduğu için worker onu düşüremez → 500 ms sert taban; test §11.2 #6 API yolundan (relay tick + `runner.drain()` + gerçek L1) ölçer.

---

## 8. Event'ler

### 8.1 Yayınlanan — `authz.changed` (schemaVersion 1)
```ts
aggregateType: 'permission_scheme' | 'project_role' | 'project_authz' | 'tenant_authz'; aggregateId: schemeId | roleId | projectId | tenantId
payload: {
  change:
    | { kind: 'role.created' | 'role.updated' | 'role.deleted'; roleId; name; builtinKey: string | null }
    | { kind: 'role_actors.replaced'; projectId; roleId; added: RoleActor[]; removed: RoleActor[] }
    | { kind: 'scheme.created' | 'scheme.updated' | 'scheme.deleted'; schemeId; name; copiedFrom?: string }
    | { kind: 'scheme.default_changed'; schemeId; previousSchemeId: string }
    | { kind: 'grant.added' | 'grant.removed'; schemeId; grant: GrantDto }
    | { kind: 'grants.replaced'; schemeId; added: GrantDto[]; removed: GrantDto[] }
    | { kind: 'project_scheme.assigned'; projectId; schemeId: string | null; previousSchemeId: string | null }
    | { kind: 'project.initialized'; projectId; schemeId; adminUserIds: string[] }
    | { kind: 'tenant.provisioned'; roleIds: string[]; defaultSchemeId: string }
    | { kind: 'cleanup'; cause: 'group_deleted' | 'member_removed' | 'member_invited' | 'project_deleted' | 'role_deleted'; removedActors: number; removedGrants: number; removedAssignments: number };   // role_deleted: A6b BG-41, A7b'den beri üretilmez (eski event'ler); member_invited: A7b BG-68 uzlaştırma
  invalidate: { tenant?: true; userIds?: string[]; projectIds?: string[]; browse?: true };   // §7.5 eşleme tablosu; boş obje = etkisiz
}
```
`aggregateId` UUID olmak zorunda (`publishToOutbox`); tenant kapsamlı değişimler (`tenant.provisioned`, `cleanup`) `aggregateType: 'tenant_authz'`, `aggregateId: tenantId`. Tüketiciler: `authz.cache-invalidator`, `realtime` (M3, oda kick), `audit` (M9) — `authz.referential-cleanup`'ın `role.deleted` aboneliği (A6b BG-41) A7b'de kalktı (rol silme ↔ grant yazımı satır kilidiyle sıralı; ADR-0004 "Ek karar — A7b"). `docs/events.md` satırı buna göre güncellenir (yayıncı yalnızca **authz**; payload özeti; `packages/contracts/src/authz.ts` `AuthzChangedPayloadSchema`).

### 8.2 Dinlenen (consumer'lar, `apps/worker`)
| Consumer | eventTypes | İş |
|---|---|---|
| `authz.cache-invalidator` | `authz.changed`, `tenant_member.updated`, `tenant_member.removed`, `group_members.changed`, `group.deleted`, `project.updated` (`changes[]` içinde `lead` varsa: eski+yeni lead → u, proje → p+b), `project.deleted` | `invalidate` bloğuna / event türüne göre gen token'larını yeniler (§7.5 tablosu). Redis yan etkisi tx dışı; retry'da tekrar SET zararsız (ekstra miss) |
| `authz.referential-cleanup` | `group.deleted`, `tenant_member.removed`, `tenant_member.invited` (A7b), `project.deleted` (A7b: `authz.changed` aboneliği kalktı) | `project_role_actors` / `permission_grants` (grantee) / `project_permission_schemes` satırlarını siler (ctx.tx), `authz.changed{cleanup}` yayınlar (aynı tx). A7b: `group.deleted` grup hâlâ varsa no-op (BG-67); üyelik event'leri **uzlaştırma** — üyelik varsa yalnızca `created_at < since`, yoksa tx başlangıcından önceki satırlar (BG-68, BL-201). Idempotent (ikinci koşuda 0 satır). A6b (BL-91): consumer yalnızca parse eder, silme + yayın `application/cleanup.commands.ts`'te, invalidation kuralı `domain/cleanup.ts`'te; bozuk payload → ERROR + retry → DLQ (K4) |

Identity event'leri identity planında kesinleşti (2026-09-14, [M7-identity.plan.md](./M7-identity.plan.md) §8): `tenant_member.updated { userId, status, isTenantAdmin, previous }`, `tenant_member.removed { userId, removedBy }`, `group_members.changed { groupId, added[], removed[], bulk }` (K11: added/removed çifti yerine tek event; `bulk: true` → tenant gen), `group.deleted { groupId, name, memberIds, bulk }`. Projects event'leri **öneri** (M1 planında kesinleşir): `project.updated { projectId, changes: FieldChange[] }` (`field: 'lead'`), `project.deleted { projectId }`. Consumer'lar `createAuthzConsumers({ cache, clock, log })` fabrikasından gelir (ConsumerContext'te Redis yok → closure).

---

## 9. HTTP (authz `http/routes.ts`; prefix yok, mevcut `/health` gibi; OpenAPI tag `authz`)

Aktör/tenant `getContext(request): RequestContext` ile alınır (`RequestContext = { tenantId, requestId, actor }`, contracts). Üretimde identity plugin'lerinin doldurduğu `request.ctx`; testte header'dan okuyan fake. Bağlam yoksa `UnauthorizedError`. Her handler: `db.tenant(ctx, tx => …)`; gövde/param `parseOrThrow` (422); PG/Fastify hataları mevcut error-mapper ile.

| Metod & yol | Yetki | Girdi → Çıktı |
|---|---|---|
| `GET /permissions` | aktif üye | katalog `{ permission, group, scopeClass, own, tokenScope }[]` |
| `GET /project-roles` · `POST /project-roles` · `PATCH /project-roles/:roleId` · `DELETE /project-roles/:roleId` | GET üye; diğerleri tenant admin | `RoleInput` → `RoleDto`; builtin silme/ad değişimi 409 |
| `GET /permission-schemes` · `POST /permission-schemes` · `GET /permission-schemes/:schemeId` · `PATCH …/:schemeId` · `DELETE …/:schemeId` | GET üye; yazma tenant admin | `SchemeInput` → `SchemeDto` (+`grants[]`, `projectCount`); silme 409 (varsayılan/atanmış) |
| `PUT /permission-schemes/default` | tenant admin | `{ schemeId }` |
| `POST /permission-schemes/:schemeId/grants` · `DELETE …/grants/:grantId` · `PUT …/grants` | tenant admin | `GrantInput` / `GrantInput[]` → `GrantDto` / `{ added, removed }`; 422 (grantee/koşul kuralları), 409 (tekrar) |
| `GET /projects/:projectIdOrKey/permission-scheme` · `PUT …/permission-scheme` | GET üye+browse; PUT tenant admin | `{ schemeId \| null }` → `{ schemeId, inherited }` |
| `GET /projects/:projectIdOrKey/roles` | `project.browse` | roller + aktörler |
| `PUT /projects/:projectIdOrKey/roles/:roleId/actors` | `project.admin` | `{ actors: { type, id }[] }` → `{ added, removed }` |
| `GET /projects/:projectIdOrKey/permissions/me` | aktif üye (browse şart değil; boş liste dönebilir) | `{ permission, kind }[]` |
| `GET /me/browsable-projects` | aktif üye | `{ all: boolean; projectIds?: string[] }` |

`:projectIdOrKey`: uuid ise id, değilse `ProjectsReadPort.findByKey` (yoksa 404). `usersWithPermission` ve `explain` MVP'de HTTP'ye açılmaz (M1'in atanabilir-kullanıcı ucu ve v2 tanılama ucu kullanır). Sayfalama yok (küçük tablolar). Rate limit / CSRF M7-P4.

**Request pipeline sözleşmesi (identity planına girdi):** `error-mapper → authenticate (session/Bearer → Actor) → tenantContext (tenant çözümü + tenant_members taze okuma; üye değil/askıda → 403/404) → route (db.tenant(ctx) + authz.assert)`. authz bu sıraya yalnızca `request.ctx` şekli ile bağımlıdır.

---

## 10. Composition root değişiklikleri
- `apps/api`: `ioredis` bağımlılığı; `REDIS_URL` **zorunlu** (M7-P3; bugün `optional`); `createDb` + `new Redis(REDIS_URL, { enableOfflineQueue: false, commandTimeout: 50, maxRetriesPerRequest: 1, lazyConnect: true })` (fail-fast, §7.5); `createAuthz({ clock, log, cache: createRedisCacheStore(redis), identity: identityModule.readPort ?? stub, projects: projectsStub, l1: { ttlMs: 500, maxEntries: 20_000 }, hideAsNotFound: true })`; `registerAuthzRoutes(app, { db, authz, getContext })`. Kapanışta `redis.quit()`. `apps/api/test/unit/config.test.ts` kaynak taraması (migrator DSN yasağı) etkilenmez.
- `apps/worker`: `consumers.push(...createAuthzConsumers({ cache: createRedisCacheStore(cacheConnection), clock, log, identity: createIdentityReadPort() }))` (A7b: referans temizliği güncel durumu identity okuma port'undan okur — BG-67/68); `cacheConnection` = ayrı Redis bağlantısı (bloklayan XREADGROUP bağlantısı paylaşılmaz).
- Seed/CLI (identity planı K12): `apps/api/src/cli/{seed,tenant}.ts` **uygulama rolüyle** (`createDb(DATABASE_URL)` → `db.tenant(newTenantId, …)`); `packages/db` seed'i kaldırılır. identity `tenants.create` provisioning'i `TenantProvisioningPort` üzerinden çağırır: P2'de no-op, **P3'te `authz.provisionTenantDefaults` takılır** ve P2'de yaratılmış tenant'lar `pnpm tenant:provision` ile tamamlanır. Migrator bağlantısı `db.tenant()`'ta `RlsBypassRoleError` alır (bu yüzden seed migrator ile çalışamaz).
- identity `createTenant` (M7-P2): `tenantId = uuidv7()` **önce** üretilir, `tenants` (global) satırı ve `provisionTenantDefaults` aynı `db.tenant(tenantId, tx => …)` içinde (WITH CHECK: authz satırlarının `tenant_id` = GUC).

---

## 11. Test planı

### 11.1 Unit (`test/unit`, DB/Redis yok)
| Dosya | Senaryolar |
|---|---|
| `domain/permissions.test.ts` | 24 izin tekil ve sınıflı; token sınıfı kapsama (`read⊂write⊂admin`); `own` listesi; katalogdan `PermissionSchema` türetilir |
| `domain/condition.test.ts` | `matches`: string/dizi/eksik alan, `cf:` alanı, boş kesişim; doğrulama: bilinmeyen alan, tekrar eden alan, boş `in`, > 5 klausül, > 50 değer → `ValidationError` issue path'leri |
| `domain/scheme.test.ts`, `domain/role.test.ts` | §6.3 invariant'larının her satırı (Conflict/Validation ayrımı); `project.browse`+koşul → 422; `assignee` + `board.manage` → 422; builtin rol rename/delete → 409 |
| `domain/evaluate.matrix.test.ts` | **Ek A CSV**, `it.each` (167 satır): `expected` ve `reason` birebir; `http` sütunu `assert()` ile (in-memory dünya); ayrıca `issue.projectId ≠ scope.projectId` → ValidationError |
| `domain/browse.test.ts` | Ek A dünyası için `browsableProjects` beklentileri: alice→all; bob→[P1,P2]; carol→[P1]; ivan→[P2]; judy→[] (admin ama browse yok); dave/erin/frank/grace/kate→[] |
| `application/decision.test.ts` | `assert` 404/403 politikası (browse yok → 404; browse var → 403 + details); `canAny`; `effectivePermissions` `always/conditional` ayrımı ve token süzgeci |
| `application/effective-loader.test.ts` | in-memory cache store ile: L1 hit yolunda repo **ve** port çağrılmaz; gen bump sonrası yeniden hesap; **yarış**: hesap sırasında bump → yazılan değer eski gen taşır, sonraki okuma miss + yeniden hesap; cache store hata → DB + warn, yalnızca L1'e yazılır; L1 TTL sonrası L2; zod'a uymayan L2 değeri → miss; gen anahtarı yokken `SET NX` ile üretim |
| `events/invalidator-map.test.ts` | §7.5 eşleme tablosu: her `change.kind` / dinlenen event → yenilenen gen kümesi; invariant testi: fixture dünyasındaki her (u,p) girdisi için her değişiklik en az bir taşıdığı gen'i yeniler |
| `application/commands.test.ts` | fake repo + in-memory outbox: her komut tam 1 `authz.changed` + doğru `invalidate`; `setRoleActors` diff; `grants.replace` diff; koşul normalizasyonu (`[medium,low]` ≡ `[low,medium]` → 409); `setDefault` eski/yeni sırası; `deleteRole` grant temizliği + `removed` listesi; `initProject` (varsayılan scheme açık atama + creator/lead admin, lead=creator ise tek aktör); yetkisiz aktör → 403; `provisionTenantDefaults` idempotent |
| `application/users-with-permission.test.ts` | anyone → `all_active_members`; role→group→üye çözümü; askıya alınmış üye süzülür |
| `events/*.test.ts` | invalidator: her event türü → doğru gen anahtarları; cleanup: silinen satır sayıları + yayınlanan event |
| `http/routes.test.ts` | `app.inject` + fake `getContext`: 401 (bağlam yok), 403 (admin değil), 404 (bilinmeyen proje anahtarı / browse yok), 422 (geçersiz grant), 409 (tekrar); response şemaları |
| `domain/evaluate.property.test.ts` (**fast-check**, DoD "property ≥ 1"; karar Q12) | grant eklemek izni asla azaltmaz (monotonluk); tenant admin her zaman allow (token scope yoksa); `_own` izin ownerId≠actor iken asla allow; koşul normalizasyonu idempotent ve sıra-bağımsız |

### 11.2 Integration (`test/integration`, DB `orbit_test_authz` — globalSetup `createTestDatabase('orbit_test_authz', { migrate: true })`, gerçek Redis `resolveTestRedisUrl()` ile `orbit-test:<uuidv7>:authz:*` anahtarları, teardown DEL)
| # | Senaryo | Doğrulama |
|---|---|---|
| 1 | Migration `0003` up/down (runner ile) + `checkRlsCoverage` | 5 tablo: tenant_id, ENABLE, FORCE, policy, GRANT; allowlist değişmedi; down → tablolar yok |
| 2 | Tenant izolasyonu (her tablo) | A tx'inde B satırı görünmez; B `tenant_id` ile INSERT → 42501; bileşik FK ile B'nin scheme'ine grant → 23503 |
| 3 | Repository: unique/partial kısıtlar | aynı ad (büyük/küçük harf farkıyla) → 23505→`ConflictError`; ikinci `is_default` → 23505; aynı grant (koşul dahil, `NULLS NOT DISTINCT`: grantee_id NULL olan anyone grant'i iki kez) → 23505; farklı koşul → kabul; scheme kullanımda silme → 23503→409; `provisionTenantDefaults` ikinci çağrı ON CONFLICT sessiz |
| 4 | Effective sorgusu | anyone / user / group(ANY) / role via user / role via group / lead / dinamik grant'ler tek sorguda; index kullanımı `EXPLAIN` ile göz kontrolü (db-architect) |
| 5 | **Tam yığın matris:** Ek A dünyası komutlarla kurulur (roller, scheme'ler, grant'ler, aktörler, atama), identity/projects fake port, gerçek Redis cache → 167 satır `it.each`; her satır `explain()` (expected+reason) **ve** `assert()` (`http` sütunu: 200/403/404) | unit ile aynı sonuçlar; ikinci koşu tamamen cache'ten (repo/port sayaç 0) |
| 6 | **Invalidation ≤ 1 s (API yolu):** gerçek L1 (500 ms) + Redis; `setRoleActors` (bob DEV@P1 kaldır) → relay `tick()` → runner `drain()` → `can(bob, browse, P1)` döngüsü | önce true; komut anından itibaren ≤ 1000 ms içinde false; `gen:p:P1` ve `gen:b` token'ları değişti, `gen:t` değişmedi (diğer projelerin girdisi hit) |
| 7 | Cleanup consumer: `group.deleted{qa}` | qa aktörü ve grup grant'i silindi; `authz.changed{cleanup}` outbox'ta; ikinci teslim 0 satır |
| 8 | Outbox atomikliği | komut içinde repo hatası → grant yok, outbox satırı yok |
| 9 | `provisionTenantDefaults` | 3 rol + Default scheme + Ek B grant seti; ikinci çağrı `created:false`, satır sayıları değişmez; migrator bağlantısıyla çağrı → `RlsBypassRoleError` (seed tuzağı belgelenir) |
| 10 | Performans | 10k `can()` L1 sıcak: p99 < 2 ms (assert); L2-only (L1 kapalı) p99 raporlanır (assert < 10 ms); soğuk miss süresi loglanır |
| 11 | Redis kapalı (bağlantı reddedilir / komut zaman aşımı) | `can()` doğru sonuç + warn; istek ≤ 100 ms ek gecikme (fail-fast ayarları); Redis geri gelince L2 tekrar dolar |
| 12 | HTTP (api `buildApp` + authz route + fake ctx, gerçek DB) | scheme oluştur → grant ekle → projeye ata → `permissions/me` yansıtır; yetkisiz 403/404 gövdeleri `requestId` taşır; `hideAsNotFound:false` ile aynı akış 403 |
| 13 | Worker Redis kesintisi | invalidator DLQ'ya düşer; L2 girdisi TTL (test için 2 s) sonunda yenilenir → staleness üst sınırı belgelenen TTL |

### 11.3 İzin matrisi (Ek A) — yapı
- Dosya: `packages/modules/authz/test/fixtures/permission-matrix.csv`; sütunlar `id,subject,project,permission,issue,owner,expected,reason,http,note` (yükleyici: `readFileSync` + satır/virgül split, tırnak yok → `note` virgül içeremez; `id` tekil — test başlığı). `subject` = `kullanıcı[@token:read|write|admin]`; `issue` = snapshot kısaltması (I1…I7) veya boş; `owner` = `scope.ownerId` kullanıcı adı veya boş; `expected` = `allow|deny`; `reason` = `DecisionReason` (birebir assert edilir); `http` = `assert()` sonucu (`200` = fırlatmaz, `403` = ForbiddenError, `404` = NotFoundError; kural §7.2: red + (permission=browse ∨ özne projeyi göremiyor) → 404).
- Dünya (`test/fixtures/world.ts`): tenant T; kullanıcılar alice (tenant admin), bob, carol, dave, erin, frank (suspended), grace (üye değil), ivan, judy, kate (invited); gruplar `qa`={carol}, `p2-admins`={judy}; projeler **P1** (varsayılan `Default` scheme — atama satırı yok, güvenlik ağı yolu; lead dave), **P2** (`Locked` scheme, açık atama; lead bob), **P3** (`Empty` scheme, açık atama; lead yok), **P9** (port'ta yok); rol aktörleri P1: ADM←frank, DEV←bob, DEV←grace, VWR←grup qa · P2: DEV←ivan, ADM←grup p2-admins · P3: DEV←bob; issue'lar: I1(P1: assignee bob, reporter carol, priority high, issue_type task), I2(P2: ivan, bob, low, bug), I3(P2: erin, carol, high, task), I4(P3: bob, bob, low, bug), I5(P2: –, dave, medium, bug), I6(P2: –, bob, high, task), I7(P2: –, judy, high, **issue_type yok**).
- `Locked` grant'leri: browse→DEV, project_lead · admin→ADM, project_lead · issue.create→DEV · issue.edit→assignee; reporter[priority in low,medium]; ADM · issue.transition→assignee; DEV · issue.delete→reporter · issue.assign→DEV[issue_type in bug] · issue.assignable→anyone · comment.add→anyone · comment.edit_own→anyone · comment.delete_own→assignee · comment.delete_all→project_lead · worklog.add→user:erin · sprint.manage→group:qa · board.manage→ADM. `Default` → Ek B. `Empty` → grant yok.
- Özne→proje browse tablosu (`http` sütununun türetildiği): P1: alice, bob(+tüm token'ları), carol, alice@token'ları ✓ · dave, erin, frank, grace, kate, ivan, judy ✗ · P2: alice, ivan, bob ✓ · diğerleri ✗ · P3: alice ✓, bob ✗ · P9: alice ✓, bob ✗.
- Aile dağılımı (167): A tenant admin 12 · B bob@P1 26 · C carol@P1 (grup→rol) 14 · D dave (lead, reporter) 10 · E erin (dinamik) 17 · F suspended 4 · G üye değil / invited 6 · H ivan@P2 25 · I judy (grup→ADM, browse yok) 10 · J bob@P2 (lead + koşullu reporter) 15 · K Empty scheme 4 · L carol@P2 (grup grantee) 6 · M token scope 12 · N bilinmeyen proje 3 · O ownerId eksik 3.
- Kapsam: 7 grantee tipinin tümü; koşul geçen/geçmeyen/**alan eksik** (H25, fırlatmaz); ADM statik grant'in başarısız reporter koşulunu **yenmesi** (I10); `own` üç sonucu; üyelik 4 durumu; 3 token sınıfı; `issue`'suz çağrıda statik/dinamik ayrımı; admin-ama-browse-yok (tüm redleri 404); lead-ama-grant-yok; stale aktör satırı; 404/403 politikası her red satırında.

### 11.3b E2E (Playwright, Faz 1 sonu / M7-P4)
Yönetici scheme'den `issue.create`'i kaldırır → üyenin "Create" düğmesi kaybolur (≤ 1 s, `permissions/me`); üye olmayan kullanıcı proje URL'sinde 404 görür. (Web tarafı M1 UI'sı ile birlikte; burada yalnızca senaryo rezerve edilir.)

### 11.4 CI
Mevcut tek job yeterli (Postgres 5433 + Redis). `turbo.json` `test:int` env listesi aynı. `pnpm --filter @orbit/authz test` ve `test:int` script'leri.

---

## 12. Değişecek / oluşacak dosyalar
| Dosya | Değişiklik |
|---|---|
| `docs/modules/M7-authz.plan.md` (yeni), `docs/adr/0004-authz-model.md` (yeni), `docs/adr/README.md`, `docs/events.md`, `docs/api/README.md` (404/403 politikası), `docs/modules/M7-authz.md` (boş bölümler §5-§11'e link + özet) | dokümantasyon (onay sonrası ilk commit) |
| `.claude/skills/{plan-module,implement-module}/SKILL.md` | plan yolu `docs/modules/M*-$ARGUMENTS.plan.md` (K13) |
| `packages/contracts/{package.json,tsconfig.json,src/**}` | yeni paket |
| `packages/db/migrations/0003_authz.sql`, `packages/db/src/schema/*.ts` + `index.ts` | 5 tablo |
| `packages/modules/authz/**` | modül (§4) |
| `apps/api/{package.json,src/config.ts,src/app.ts,src/server.ts}` | ioredis, REDIS_URL zorunlu, createAuthz + route kaydı |
| `apps/worker/src/main.ts` | consumer kaydı + cache store |
| `eslint.config.js` | değişmez (derin import kuralı zaten var) |

Dokunulmayan: `outbox`/`processed_events`, `rls.ts` allowlist, `apps/web`.

---

## 13. Riskler / açık sorular / onay istenen kararlar

> **Karar (2026-09-14):** 1-14 kabul edildi. 3 → global izinler v2; MVP'de proje yaratma yalnızca tenant admin (`docs/api/README.md`). 10 → **id**. 12 → `fast-check` eklenir.
1. **K1 – proje↔scheme ilişkisinin sahibi authz** (`project_permission_schemes`) — spec'in `projects.permission_scheme_id` sütununa alternatif. Öneri: authz tablosu.
2. **K3 – `issue.edit_own` kaldırıldı**, issue'da "kendi" = `assignee/reporter` grantee'si; `*_own` yalnızca comment/worklog/attachment. Öneri: kabul.
3. **K6 – global izinler MVP dışı** (yalnızca tenant admin bayrağı; proje yaratma = tenant admin). Alternatif: `tenant.project_create` tek global izin bugünden eklensin (küçük ek: `tenant_permissions` tablosu). Öneri: v2.
4. **K11/K12 – senkron çağrılar** (`provisionTenantDefaults` identity tx'inde, `initProject` M1 tx'inde) — "yan etki consumer'da" kuralının belgelenmiş istisnaları (invariant gereği). Öneri: kabul; ADR-0004'e not.
5. **Cache staleness ≤ ~1 s** (revocation dahil; worker Redis kesintisinde L2 TTL 300 s üst sınır) ve scheme/grant değişimlerinin tenant-genel bump'ı (proje kapsamlı değişimler proje-gen'iyle sınırlı). Öneri: kabul.
6. **`REDIS_URL` api'de zorunlu** olur (M7-P3); api Redis istemcisi fail-fast ayarlı. Öneri: kabul.
7. **Identity/projects event adları ve payload'ları:** identity tarafı kesinleşti (2026-09-14, identity planı §8: `tenant_member.updated/removed`, `group_members.changed{added,removed,bulk}`, `group.deleted{memberIds,bulk}`); projects tarafı (`project.updated{changes:[lead]}`, `project.deleted`) M1 planında kesinleşir.
8. **Migration numarası** 0003 varsayımı (identity 0002'yi alırsa). Uygulama anında "son + 1".
9. **K13 – plan dosyası adı** `M7-authz.plan.md` + skill glob düzeltmesi. Alternatif: `authz.plan.md` (skill'e uyar, README'ye uymaz).
10. Koşul alanı `status`/`issue_type` değerleri **id** mi **ad** mı? Öneri: id (M2/M1 yeniden adlandırmaya dayanıklı); UI adı gösterir. M1/M2 planlarında teyit.
11. `usersWithPermission` büyük tenant'ta (10k üye, anyone grantee) `all_active_members` döner — liste M1/identity tarafında sayfalanır. Kabul.
12. `fast-check` (property test) eklensin mi? DoD "modül başına ≥ 1" diyor; bağımlılık yok. Öneri: ekle (devDep).
13. **K9 – token scope sözlüğü:** MVP `read|write|admin` (authz'da permission→scope veri tablosu). Spec'in `read:issues` biçimi identity planında istenirse tablo genişler, kod değişmez. Öneri: MVP sözlüğü.
14. **K1 devamı – `initProject` sözleşmesi:** M1 `createProject` aynı tx'te `authz.projectAuthz.initProject({ projectId, creatorId, leadId })` çağırır (açık scheme ataması + creator/lead admin). Alternatif: `project.created` consumer'ı (eventual; yaratıcı ~300 ms projeyi göremez). Öneri: senkron.

---

## 14. Uygulama sırası ve doğrulama (onay sonrası)
**Adım 0 (yapıldı, 2026-09-14, kod yok):** §0-§13 → `docs/modules/M7-authz.plan.md`; §3 → `docs/adr/0004-authz-model.md`; `docs/adr/README.md` satırı; `docs/events.md` (`authz.changed` satırı + planlanan identity/projects event'leri); `docs/api/README.md` (404/403 politikası, MVP'de proje yaratma = tenant admin); `docs/modules/M7-authz.md` boş bölümleri; skill glob'u (K13). Commit: `docs(plan): M7 authz modülü planı + ADR-0004`.

**Adım 1+ (`/implement-module authz`, identity M7-P2 sonrası — implement-module sırası):**
1. `packages/contracts` paketi + `0003_authz.sql` + Drizzle şemaları → `pnpm db:migrate` / `db:migrate down 1` / `db:check-rls`
2. `domain/` (katalog, koşul, invariant'lar, `evaluate`, `browse`) + matris unit testi (Ek A) → yeşil
3. `infrastructure/` (repository, cache store'lar, L1) → integration #1-#4
4. `application/` (loader, kararlar, komutlar, provisioning) + outbox → unit + integration #5-#11
5. `events/` consumer'ları + worker kaydı → integration #6-#7
6. `http/` route'lar + api composition root → unit + integration #12
7. README, `docs/events.md` kesinleştirme, `docs/modules/M7-authz.md` "Durum"
8. `pnpm typecheck && pnpm lint && pnpm test && pnpm test:int` yeşil; `/review-pr` (security-reviewer + perf-reviewer): blocker 0

**Kabul kriterleri (M7 spec + bu plan):** Ek A matris iki katmanda yeşil · `can()` p99 < 2 ms (L1 hit) · invalidation ≤ 1 s testi · `db:check-rls` ihlalsiz · 404/403 politikası dokümante ve testli · `docs/events.md` güncel · security-reviewer blocker 0.

---

## Ek A — `permission-matrix.csv` (167 satır)

`http`: `assert()` beklentisi — 200 = fırlatmaz; 404 = red ve (permission `project.browse` ∨ özne projeyi göremiyor); 403 = red ama özne projeyi görüyor (§7.2, `hideAsNotFound: true`).

```csv
id,subject,project,permission,issue,owner,expected,reason,http,note
A01,alice,P1,project.browse,,,allow,tenant_admin,200,tenant admin
A02,alice,P1,project.admin,,,allow,tenant_admin,200,
A03,alice,P1,issue.delete,I1,,allow,tenant_admin,200,
A04,alice,P1,comment.edit_all,I1,,allow,tenant_admin,200,
A05,alice,P1,board.manage,,,allow,tenant_admin,200,
A06,alice,P2,project.browse,,,allow,tenant_admin,200,Locked: ADM browse yok ama admin bypass
A07,alice,P2,issue.edit,I3,,allow,tenant_admin,200,
A08,alice,P2,comment.delete_all,I2,erin,allow,tenant_admin,200,
A09,alice,P3,project.browse,,,allow,tenant_admin,200,Empty scheme
A10,alice,P3,issue.create,,,allow,tenant_admin,200,
A11,alice,P2,comment.edit_own,I2,erin,allow,tenant_admin,200,admin ownership'i de atlar
A12,alice,P1,issue.assignable,,,allow,tenant_admin,200,
B01,bob,P1,project.browse,,,allow,grant,200,DEV user aktörü
B02,bob,P1,project.admin,,,deny,no_grant,403,
B03,bob,P1,issue.create,,,allow,grant,200,
B04,bob,P1,issue.edit,I1,,allow,grant,200,
B05,bob,P1,issue.edit,,,allow,grant,200,statik koşulsuz → issue'suz da allow
B06,bob,P1,issue.delete,I1,,deny,no_grant,403,
B07,bob,P1,issue.transition,I1,,allow,grant,200,
B08,bob,P1,issue.assign,I1,,allow,grant,200,
B09,bob,P1,issue.assignable,,,allow,grant,200,
B10,bob,P1,issue.link,I1,,allow,grant,200,
B11,bob,P1,comment.add,I1,,allow,grant,200,
B12,bob,P1,comment.edit_own,I1,carol,deny,not_owner,403,carol'un yorumu
B13,bob,P1,comment.edit_own,I1,bob,allow,grant,200,
B14,bob,P1,comment.edit_all,I1,carol,deny,no_grant,403,
B15,bob,P1,comment.delete_own,I1,bob,allow,grant,200,
B16,bob,P1,comment.delete_all,I1,carol,deny,no_grant,403,
B17,bob,P1,worklog.add,I1,,allow,grant,200,
B18,bob,P1,worklog.edit_own,I1,bob,allow,grant,200,
B19,bob,P1,worklog.edit_all,I1,carol,deny,no_grant,403,
B20,bob,P1,worklog.delete_own,I1,bob,allow,grant,200,
B21,bob,P1,worklog.delete_all,I1,bob,deny,no_grant,403,delete_own var ama delete_all soruldu
B22,bob,P1,attachment.add,I1,,allow,grant,200,
B23,bob,P1,attachment.delete_own,I1,bob,allow,grant,200,
B24,bob,P1,attachment.delete_all,I1,carol,deny,no_grant,403,
B25,bob,P1,board.manage,,,deny,no_grant,403,
B26,bob,P1,sprint.manage,,,allow,grant,200,
C01,carol,P1,project.browse,,,allow,grant,200,VWR rolü grup qa üzerinden
C02,carol,P1,project.admin,,,deny,no_grant,403,
C03,carol,P1,issue.create,,,deny,no_grant,403,
C04,carol,P1,issue.edit,I1,,deny,no_grant,403,reporter ama Default'ta reporter grantee yok
C05,carol,P1,issue.transition,I1,,deny,no_grant,403,
C06,carol,P1,comment.add,I1,,allow,grant,200,
C07,carol,P1,comment.edit_own,I1,carol,allow,grant,200,
C08,carol,P1,comment.edit_own,I1,bob,deny,not_owner,403,
C09,carol,P1,comment.delete_own,I1,carol,allow,grant,200,
C10,carol,P1,comment.delete_all,I1,bob,deny,no_grant,403,
C11,carol,P1,worklog.add,I1,,deny,no_grant,403,
C12,carol,P1,attachment.add,I1,,allow,grant,200,
C13,carol,P1,attachment.delete_own,I1,carol,allow,grant,200,
C14,carol,P1,sprint.manage,,,deny,no_grant,403,
D01,dave,P1,project.browse,,,deny,no_grant,404,lead ama Default'ta project_lead grant'i yok
D02,dave,P1,project.admin,,,deny,no_grant,404,browse yok → 404
D03,dave,P1,issue.create,,,deny,no_grant,404,
D04,dave,P1,comment.add,I1,,deny,no_grant,404,
D05,dave,P2,project.browse,,,deny,no_grant,404,P2'de lead değil
D06,dave,P2,issue.delete,I5,,allow,grant,200,reporter grantee; browse olmadan delete
D07,dave,P2,issue.edit,I5,,allow,grant,200,reporter + koşul priority medium ∈ {low;medium}
D08,dave,P2,comment.add,I5,,allow,grant,200,anyone_logged_in
D09,dave,P2,issue.assignable,,,allow,grant,200,anyone_logged_in
D10,dave,P2,issue.transition,I5,,deny,no_grant,404,assignee yok; DEV değil; browse yok
E01,erin,P1,project.browse,,,deny,no_grant,404,
E02,erin,P1,comment.add,I1,,deny,no_grant,404,
E03,erin,P2,project.browse,,,deny,no_grant,404,
E04,erin,P2,worklog.add,I3,,allow,grant,200,doğrudan user grantee
E05,erin,P2,worklog.add,I2,,allow,grant,200,user grantee issue'dan bağımsız
E06,erin,P2,issue.edit,I3,,allow,grant,200,assignee
E07,erin,P2,issue.edit,I2,,deny,no_grant,404,I2'de assignee/reporter değil; browse yok
E08,erin,P2,issue.edit,,,deny,no_grant,404,yalnızca dinamik grant → issue şart
E09,erin,P2,issue.transition,I3,,allow,grant,200,assignee
E10,erin,P2,issue.transition,I2,,deny,no_grant,404,
E11,erin,P2,comment.delete_own,I3,erin,allow,grant,200,kendi yorumu + I3 assignee'si
E12,erin,P2,comment.delete_own,I2,erin,deny,no_grant,404,kendi yorumu ama I2 assignee'si değil
E13,erin,P2,comment.edit_own,I2,erin,allow,grant,200,anyone + owner
E14,erin,P2,comment.edit_own,I2,ivan,deny,not_owner,404,
E15,erin,P2,issue.delete,I3,,deny,no_grant,404,reporter carol
E16,erin,P2,issue.assignable,,,allow,grant,200,anyone
E17,erin,P2,worklog.edit_own,I3,erin,deny,no_grant,404,Locked'ta worklog.edit_own yok
F01,frank,P1,project.browse,,,deny,not_member,404,suspended; ADM aktörü olsa da
F02,frank,P1,project.admin,,,deny,not_member,404,
F03,frank,P1,issue.delete,I1,,deny,not_member,404,
F04,frank,P2,comment.add,I2,,deny,not_member,404,anyone_logged_in aktif üyelik ister
G01,grace,P1,project.browse,,,deny,not_member,404,üye değil; stale DEV aktör satırı
G02,grace,P1,issue.create,,,deny,not_member,404,
G03,grace,P2,comment.add,I2,,deny,not_member,404,
G04,kate,P1,project.browse,,,deny,not_member,404,invited ≠ active
G05,kate,P2,comment.add,I2,,deny,not_member,404,
G06,kate,P2,issue.assignable,,,deny,not_member,404,
H01,ivan,P2,project.browse,,,allow,grant,200,DEV
H02,ivan,P2,project.admin,,,deny,no_grant,403,
H03,ivan,P2,issue.create,,,allow,grant,200,
H04,ivan,P2,issue.edit,I2,,allow,grant,200,assignee
H05,ivan,P2,issue.edit,I3,,deny,no_grant,403,
H06,ivan,P2,issue.edit,I5,,deny,no_grant,403,assignee null
H07,ivan,P2,issue.edit,,,deny,no_grant,403,statik grant yok; dinamik issue ister
H08,ivan,P2,issue.transition,I2,,allow,grant,200,assignee ve DEV
H09,ivan,P2,issue.transition,I3,,allow,grant,200,DEV statik
H10,ivan,P2,issue.assign,I2,,allow,grant,200,DEV + koşul issue_type bug
H11,ivan,P2,issue.assign,I3,,deny,no_grant,403,koşul: task
H12,ivan,P2,issue.assign,,,deny,no_grant,403,koşullu grant issue'suz geçmez
H13,ivan,P2,issue.assignable,,,allow,grant,200,
H14,ivan,P2,issue.delete,I2,,deny,no_grant,403,reporter bob
H15,ivan,P2,comment.add,I2,,allow,grant,200,
H16,ivan,P2,comment.delete_own,I2,ivan,allow,grant,200,owner + assignee
H17,ivan,P2,comment.delete_own,I2,erin,deny,not_owner,403,
H18,ivan,P2,comment.delete_all,I2,erin,deny,no_grant,403,yalnızca project_lead
H19,ivan,P2,worklog.add,I2,,deny,no_grant,403,yalnızca erin
H20,ivan,P2,board.manage,,,deny,no_grant,403,
H21,ivan,P2,sprint.manage,,,deny,no_grant,403,
H22,ivan,P2,issue.link,I2,,deny,no_grant,403,Locked'ta issue.link yok
H23,ivan,P2,attachment.add,I2,,deny,no_grant,403,
H24,ivan,P1,project.browse,,,deny,no_grant,404,rol yalnızca P2'de
H25,ivan,P2,issue.assign,I7,,deny,no_grant,403,koşul alanı issue_type snapshot'ta yok → sessiz red
I01,judy,P2,project.browse,,,deny,no_grant,404,ADM ama Locked browse'u DEV/lead'e verir
I02,judy,P2,project.admin,,,allow,grant,200,ADM grup p2-admins üzerinden
I03,judy,P2,issue.edit,I3,,allow,grant,200,ADM statik
I04,judy,P2,issue.edit,,,allow,grant,200,statik → issue'suz allow
I05,judy,P2,board.manage,,,allow,grant,200,
I06,judy,P2,issue.delete,I2,,deny,no_grant,404,admin ama browse yok → politika 404
I07,judy,P2,comment.delete_all,I2,erin,deny,no_grant,404,
I08,judy,P2,sprint.manage,,,deny,no_grant,404,
I09,judy,P1,project.browse,,,deny,no_grant,404,
I10,judy,P2,issue.edit,I7,,allow,grant,200,reporter koşulu (high) başarısız ama ADM statik grant yener
J01,bob,P2,project.browse,,,allow,grant,200,project_lead
J02,bob,P2,project.admin,,,allow,grant,200,project_lead
J03,bob,P2,comment.delete_all,I2,erin,allow,grant,200,project_lead
J04,bob,P2,issue.create,,,deny,no_grant,403,DEV değil
J05,bob,P2,issue.edit,I2,,allow,grant,200,reporter + priority low
J06,bob,P2,issue.edit,I6,,deny,no_grant,403,reporter ama priority high ∉ koşul
J07,bob,P2,issue.edit,I3,,deny,no_grant,403,
J08,bob,P2,issue.delete,I2,,allow,grant,200,reporter koşulsuz
J09,bob,P2,issue.delete,I6,,allow,grant,200,
J10,bob,P2,issue.delete,I3,,deny,no_grant,403,
J11,bob,P2,issue.transition,I2,,deny,no_grant,403,assignee ivan; DEV değil
J12,bob,P2,issue.assignable,,,allow,grant,200,anyone
J13,bob,P2,sprint.manage,,,deny,no_grant,403,
J14,bob,P2,worklog.add,I2,,deny,no_grant,403,
J15,bob,P2,board.manage,,,deny,no_grant,403,ADM değil
K01,bob,P3,project.browse,,,deny,no_grant,404,Empty scheme; DEV aktörü işe yaramaz
K02,bob,P3,issue.create,,,deny,no_grant,404,
K03,bob,P3,issue.edit,I4,,deny,no_grant,404,assignee+reporter ama grant yok
K04,bob,P3,comment.add,I4,,deny,no_grant,404,
L01,carol,P2,sprint.manage,,,allow,grant,200,grup qa doğrudan grantee
L02,carol,P2,project.browse,,,deny,no_grant,404,
L03,carol,P2,issue.delete,I3,,allow,grant,200,reporter
L04,carol,P2,issue.edit,I3,,deny,no_grant,404,reporter ama priority high; browse yok
L05,carol,P2,comment.add,I3,,allow,grant,200,
L06,carol,P2,board.manage,,,deny,no_grant,404,
M01,bob@token:read,P1,project.browse,,,allow,grant,200,
M02,bob@token:read,P1,issue.edit,I1,,deny,token_scope,403,
M03,bob@token:read,P1,comment.add,I1,,deny,token_scope,403,
M04,bob@token:write,P1,issue.edit,I1,,allow,grant,200,
M05,bob@token:write,P1,comment.add,I1,,allow,grant,200,
M06,bob@token:write,P1,sprint.manage,,,deny,token_scope,403,admin sınıfı
M07,bob@token:admin,P1,sprint.manage,,,allow,grant,200,
M08,bob@token:write,P1,issue.delete,I1,,deny,no_grant,403,scope yeter grant yok
M09,alice@token:read,P1,issue.delete,I1,,deny,token_scope,403,scope tenant admin'i de daraltır
M10,alice@token:read,P1,project.browse,,,allow,tenant_admin,200,
M11,alice@token:admin,P3,board.manage,,,allow,tenant_admin,200,
M12,frank@token:admin,P1,project.browse,,,deny,not_member,404,
N01,alice,P9,project.browse,,,allow,tenant_admin,200,bilinmeyen proje: varlık kontrolü yok
N02,bob,P9,project.browse,,,deny,no_grant,404,
N03,bob,P9,issue.create,,,deny,no_grant,404,
O01,bob,P1,comment.edit_own,I1,,deny,owner_required,403,own izin ownerId'siz
O02,alice,P1,comment.edit_own,I1,,allow,tenant_admin,200,admin owner'sız da geçer
O03,carol,P1,attachment.delete_own,I1,,deny,owner_required,403,
```

## Ek B — `Default` scheme grant seti (Jira benzeri; ADM=Administrators, DEV=Developers, VWR=Viewers)
| Permission | Grantee'ler |
|---|---|
| project.browse | ADM, DEV, VWR |
| project.admin | ADM |
| issue.create, issue.edit, issue.transition, issue.assign, issue.assignable, issue.link | ADM, DEV |
| issue.delete | ADM |
| comment.add, comment.edit_own, comment.delete_own | ADM, DEV, VWR |
| comment.edit_all, comment.delete_all | ADM |
| worklog.add, worklog.edit_own, worklog.delete_own | ADM, DEV |
| worklog.edit_all, worklog.delete_all | ADM |
| attachment.add, attachment.delete_own | ADM, DEV, VWR |
| attachment.delete_all | ADM |
| board.manage | ADM |
| sprint.manage | ADM, DEV |

(46 grant satırı; `anyone_logged_in`, `project_lead`, `assignee`, `reporter` varsayılanda **yok** — tenant yöneticisi ekler.)
