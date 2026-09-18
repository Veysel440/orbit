---
name: scenario
description: "Orbit projesi için gerçekçi, repo'ya bağlı senaryolar üretir — üç modda: test senaryoları (Given/When/Then + CSV matris), ürün/kullanım senaryoları (persona, tenant profili, iş akışı hikâyesi) ve seed veri senaryoları (demo tenant/proje/issue/rol verisi). Kullanıcı \"senaryo\", \"test case\", \"edge case\", \"kullanım hikâyesi\", \"persona\", \"demo verisi\", \"seed\", \"fixture\", \"matris\", \"acceptance criteria\" dediğinde veya bir modül (identity, authz, project, issue, board, sprint) için \"neleri test etmeliyim / kimler nasıl kullanır / örnek veri lazım\" sorduğunda bu skill'i kullan — \"senaryo\" kelimesi geçmese bile. /scenario komutu ile de tetiklenir."
---

# /scenario — Orbit senaryo üreticisi

Orbit çok kiracılı (multi-tenant), RLS'li, event-driven bir iş takip platformu (Jira benzeri). Bu skill, plan dosyalarına, ADR'lere, contracts şemalarına ve mevcut test matrislerine **bağlı** senaryolar üretir. Hayal gücü değil, repo gerçeği: izin adları, event adları, rol adları, tablo adları hepsi koddan gelir. Uydurulan hiçbir şey senaryoya girmez; plan'da olmayan bir davranış gerekiyorsa `GAP` olarak işaretlenir.

## Kullanım

```
/scenario <hedef> [mod]
```

- **hedef**: modül (`identity`, `authz`, `project`, `issue`, `board`, `sprint`, `worker`) ya da özellik (`login`, `role-delete`, `provisioning`, `cross-tenant`)
- **mod**: `test` | `product` | `seed` | `all` (varsayılan: sor; kullanıcı bağlamdan belliyse sorma)

Örnekler: `/scenario authz test`, `/scenario issue product`, `/scenario demo seed`, `/scenario identity all`

## Akış — her modda aynı

### 1. Bağlamı topla (yazmadan önce, zorunlu)

`references/anchoring.md` dosyasını oku; hangi kaynağın nerede olduğunu söyler. Hedef modül için en az şunları oku:

- İlgili `docs/modules/M<N>-<modül>.md` (spec) + `.plan.md` (plan) ve uygulama notları olan ADR'ler
- `packages/contracts/src/<modül>.ts` — DTO'lar, katalog sabitleri, event şemaları
- `packages/db/migrations/00NN_<modül>.sql` — tablolar, FK'lar, RLS politikaları, unique kısıtlar
- `docs/events.md` — event adları ve payload'ları
- Mevcut test matrisleri ve integration testleri (`test/integration/`, `test/fixtures/*.csv`) — format ve kapsam
- Hedef modül henüz yazılmamışsa (ör. `issue`, M1 gelmemiş): sadece plan + ADR; her şey `PLANLANAN` etiketiyle yazılır, kod referansı verilmez

Kaynakları okumadan senaryo yazmak bu skill'in tek gerçek hatası. Yanlış izin adı içeren bir senaryo, senaryo olmayandan daha zararlıdır çünkü güven verir.

### 2. Evreni sabitle

Her senaryo seti aynı kurgusal evreni kullanır; böylece test, ürün ve seed senaryoları birbirine referans verebilir. Evren `references/universe.md`'de tanımlıdır: iki tenant, adlı kullanıcılar, roller, projeler. Yeni bir aktör gerekiyorsa evrene ekle, senaryoda geçici isim uydurma.

Evrende her zaman **iki tenant** vardır. Bunun sebebi: tenant izolasyonu Orbit'in ana güvenlik sınırı (ADR-0002, RLS). Her senaryo setinde en az bir "diğer tenant'tan erişim → görünmez/403/404" negatif senaryosu olmak zorunda; tek tenant'lı bir evrende bu yazılamaz.

### 3. Modu uygula

| Mod | Referans | Çıktı |
|---|---|---|
| `test` | `references/mode-test.md` | `docs/scenarios/<hedef>/test.md` + `docs/scenarios/<hedef>/matrix.csv` |
| `product` | `references/mode-product.md` | `docs/scenarios/<hedef>/product.md` |
| `seed` | `references/mode-seed.md` | `docs/scenarios/<hedef>/seed.md` + fixture dosyası (mevcut seed kalıbına uygun) |
| `all` | üçü sırayla: product → test → seed | hepsi; product'taki akışlar test'e, test'teki aktörler seed'e beslenir |

Sadece ilgili referans dosyasını oku; hepsini birden yükleme.

### 4. İzlenebilirlik

Her senaryonun kimliği vardır: `SCN-<hedef>-<mod kısaltması>-<NNN>` (ör. `SCN-authz-T-014`, `SCN-issue-P-003`, `SCN-demo-S-001`). Her senaryo şu alanları taşır:

- **Kaynak**: plan bölümü / ADR / contracts sembolü (ör. `M7-authz.plan.md §6.4`, `ADR-0005`, `PERMISSIONS.issue.transition`)
- **Durum**: `KAPSANIYOR (test/integration/authz.test.ts:42)` | `EKSİK TEST` | `PLANLANAN` | `GAP`
- **Katman**: hangi katmanda doğrulanır — domain (saf `evaluate()`), application, HTTP, worker/consumer, RLS

`GAP` = plan bu durumu tanımlamıyor ama gerçek kullanımda kaçınılmaz. GAP'ler dosyanın sonunda ayrı listelenir; kullanıcı bunları plana taşıyıp taşımayacağına karar verir. GAP icat etmek için değil, gerçekten fark ettiğinde kullan.

### 5. Kapanış

Çıktıyı yazdıktan sonra kullanıcıya üç satırlık özet ver: kaç senaryo, kaç `EKSİK TEST`, kaç `GAP`. Fazlasını anlatma; dosya orada.

## Gerçekçilik kuralları

- **Sıkıcı olan gerçektir.** Senaryolar dramatik değil, günlük olmalı: "Ayşe sprint kapatırken bitmemiş issue'ları sonraki sprint'e taşır" — "hacker tenant'ı ele geçirir" değil. Güvenlik senaryoları negatif test olarak yazılır, film gibi değil.
- **Zaman ve sıra önemli.** Event-driven sistemde "A olur, sonra B olur, arada consumer henüz çalışmamışsa?" sorusu her modda geçerli. Cache invalidation ≤ 1 s penceresi, relay leader değişimi, idempotent tekrar — bunlar senaryo malzemesi.
- **Yetkisi olmayan aktör her akışta bir kez dener.** Viewer düzenlemeye çalışır, başka tenant'ın üyesi URL'i tahmin eder, süresi dolmuş session ile istek gelir.
- **Kenar değerler koddan gelir.** Slug min 3 karakter, session TTL 30 gün / idle 7 gün, rate limit grupları `auth` 5/dk b5 · `read` 600/dk b100 · `write` 120/dk b30 · `admin` 60/dk b20 · tenant 3000/dk b500 (ADR-0006; `apps/api/src/rate-limit/policy.ts`), liste `limit` 1–200 (ADR-0007) — bunları kaynaklardan al, tahmin etme.
- **Dil**: repo dokümantasyonu Türkçe; senaryolar Türkçe, kod/sembol adları olduğu gibi.
- **Format**: Markdown; tablo yalnızca matris için. Bir senaryo 5–12 satır; daha uzunsa ikiye böl.

## Yapmaması gerekenler

- Plan'da olmayan bir uç noktayı, izni, event'i varmış gibi yazmak → `GAP` veya `PLANLANAN` olmalı
- Tek tenant'lı senaryo seti
- Mevcut testin zaten kapsadığı senaryoyu `EKSİK TEST` diye işaretlemek (önce testleri oku)
- ADR'lerde bilinçli ertelenmiş şeyleri (liste: ilgili ADR'nin "Ertelenen" satırı — 0004, 0005; ör. envelope encryption M5, zod-openapi) "test edilmeli" diye listelemek — bunlar bilinçli erteleme; ancak `product` modunda "kullanıcı bunu bekler" notu düşülebilir
- Seed modunda gerçek kişi adı, gerçek şirket adı, gerçek e-posta alan adı kullanmak — evren tamamen kurgusal (`*.example`, `*.test`)
