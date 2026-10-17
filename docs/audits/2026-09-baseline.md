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

## Dosya düzeni

Bu dosya yalnızca **özet + tek durum tablosu**dur; durum değişikliği yalnızca aşağıdaki tabloda, hedefli
satır düzenlemesiyle yapılır. Tur kayıtları ve ayrıntı ayrı dosyalarda:

| Dosya | İçerik |
|---|---|
| [`2026-09/tur-1.md`](2026-09/tur-1.md) … [`tur-4.md`](2026-09/tur-4.md) | Dört denetim turu: bulgu tabloları (dosya:satır, kanıt, öneri), ERTELENDİ, "Denetlendi — uygun", test envanteri, tur özeti (BL-01…157) |
| [`2026-09/g1-a.md`](2026-09/g1-a.md) · [`2026-09/g2-a.md`](2026-09/g2-a.md) · [`2026-09/a1.md`](2026-09/a1.md) · [`2026-09/a2.md`](2026-09/a2.md) · [`2026-09/a3.md`](2026-09/a3.md) · [`2026-09/a4.md`](2026-09/a4.md) · [`2026-09/a5.md`](2026-09/a5.md) · [`2026-09/a6.md`](2026-09/a6.md) · [`2026-09/a7.md`](2026-09/a7.md) | Düzeltme turları: kapsam, ölçüm, review kapıları, commit'ler; review'dan açılan BL-158…166 / BL-167…179 / BL-180…183 / BL-184…186 / BL-187…190 / BL-191…192 / BL-193 / BL-195…196 / BL-197…203 |
| [`2026-09/ozet-2026-09-19.md`](2026-09/ozet-2026-09-19.md) | Eski özet (tarihsel): kapılar, ciddiyet sayımı, **ERTELENDİ — konsolide** izleme listesi, triyaj grupları G1–G4, yöntem notları |
| [`2026-09/kararlar.md`](2026-09/kararlar.md) | 43 + 8 karar kalemi: öneri, etki, onay kutusu |
| [`backlog.md`](backlog.md) | `/fix` review'larından gelen LOW kalemler (BL satırı açılmaz), izci kuralıyla kapanır |
| [`.claude/skills/fix/SKILL.md`](../../.claude/skills/fix/SKILL.md) | `/fix <grup\|ID listesi>` kademeli düzeltme protokolü |

Tur dosyalarındaki `durum` sütunları 2026-09-23'te dondu (tarihsel). Yeni tur kaydı `2026-09/<tur>.md` olarak eklenir.

## Özet — 2026-10-04

**246 bulgu** (taban BL-01…157 + düzeltme turları BL-158…246): **kapatıldı 119** · **açık 117** · **ertelendi 9**
(kararla: BL-06/19/73/95/112/114/145/147/149) · **M1 kabul kriteri 1** (BL-108). Açıkların tek ekseni: **Yüksek 3 (BL-224…226
kabul edilen sınır) · Orta 12 (BL-230/234 kabul edilen sınır dahil; BL-244…246 K2) · Düşük 102**. [Karar tablosunun](2026-09/kararlar.md) 49 kalemi de onaylı (2026-09-23). Kapanan
119 (K1.1 1: BL-243; K1 29: BL-205 + açılıp kapanan BL-206…218, BL-220…223, BL-227…229, BL-231…233, BL-235…239; H1 2: BL-113 + plan'da açılıp kapanan BL-204; A7b 7: BL-52 + review/plan deneyinden açılıp kapanan BL-197…202; A7a 4: BL-18/51/53/177; A6b 2: BL-91/92; A6a 4: BL-160/176 + plan K2 ile açılıp kapanan BL-195 + review'dan açılıp kapanan BL-196; A5b 6: BL-132/140/141/159/190 + review'dan açılıp kapanan BL-194; A5a 4: BL-22/139/162 + review'dan açılıp kapanan BL-193; A4 8: BL-55/64/68/69/70/158 + review'dan açılıp kapanan BL-191/192; A3 9: BL-93/106/110/124/144/175 + review'dan açılıp kapanan BL-187…189): BL-17 (protokol, `dbd85ec`) · G1-a 12 (BL-01/04/07/20/21/43/44/67/71/125/142/143) · G2-a 10
(BL-03/05/26/48/49/50/167/168/169/170) · A1 11 (BL-08/10/11/23/54/72/94 + review'dan açılıp kapanan BL-180…183) · A2 9 (BL-02/45/46/47/115 + yan kazanım BL-118 +
review'dan açılıp kapanan BL-184…186).

Bölme sırasında düzeltilen iki sayım: (1) **BL-26** G2-a'da yan kazanım olarak kapanmış ama işaretlenmemişti —
`958b7e4` gerçek migration round-trip testini ekledi (`migration-runner.test.ts:126-177`, `orbit_test_roundtrip`) →
kapatıldı. (2) Eski özetteki "açık Orta 19" G2-a'nın kapattığı 5 Orta'yı düşmemişti; taban açığı Orta 14 + review
kalemleri BL-165/175/176 = **16**.

### M1 kesme çizgisi

**M1 öncesi = evet** (açık bulgu için, ilk eşleşen yeter):
1. tek eksende **Orta** (ya da Yüksek);
2. **güvenlik** kaynaklı (security-auditor, LOW dahil — `kaynak` sütununda `sec`);
3. **test zaman bombası / flaky** (BL-36/42/79/80/90/116/138/153/155/156);
4. **migration / şema** (migration dosyası, Drizzle şeması, migration aracı: BL-13/18/24/25/34/40/171/172/177/178;
   kararı "kabul + ADR notu" olanlar hariç);
5. evet olan bir bulgunun **önkoşulu ya da aynı değişikliği** (BL-11 → BL-54/94, BL-106 → BL-93, BL-144 → BL-124);
6. **kullanıcı kararıyla öne çekilen** (BL-103, K-32 — kademe B kalır).

**Hayır** = geri kalanlar → **izci kuralı**: M1+'da o dosyaya dokunan iş (ya da bir `/fix` turu) bulguyu aynı
değişiklikte kapatır. Ertelenen ve M1 kabul kriterine dönen kalemler M1 öncesi sayılmaz. Bir karar değişirse ilgili satırın M1/kademe
değeri bu kurallarla yeniden hesaplanır.

**M1 plan notları** (bulgu sayımına girmez; M1 tasarımında kontrol edilir): **BG-75** — keyset cursor koşulu
`(lower(name), id) > (…)` RLS altında index koşuluna dönüşmüyor (`lower`/`record_gt` leakproof değil); M1'in ilk keyset
listesi (issues) tasarlanırken sıralama anahtarı leakproof karşılaştırmalı sütunlardan seçilir ve EXPLAIN'de `Index Cond`
doğrulanır (kullanıcı kararı 2026-10-03, A7a).

**M1 öncesi kalan: 31 bulgu** (K1.1: BL-243 aynı turda açılıp kapandı; BL-244…246 açıldı +3 — güvenlik, Orta, K2; K1 sonrası: BL-205 kapandı −1, BL-206…218, BL-220…223, BL-227…229, BL-231…233 ve
BL-235…239 aynı turda açılıp kapandı, BL-219 `orbit_ro` kullanıcı kararıyla evet +1, BL-240…242 güvenlik (S12 yeni yüzey,
K2) evet +3, BL-224…226, BL-230 ve BL-234 kabul edilen sınır — hayır; H1 sonrası: BL-204 aynı turda açılıp
kapandı, BL-113 M1 öncesi değildi, BL-205 güvenlik + kullanıcı kararıyla evet +1; A7b: BL-52 kapandı, BL-27 K-14 değişikliğiyle evet, BL-203 kullanıcı kararıyla evet;
başlangıç 62) — gerekçe (bir bulgu birden çok): güvenlik 7 · Orta 11 · migration/şema 10 · flaky 10 · önkoşul/aynı
değişiklik 0 · kullanıcı kararı 4. **Kademe A 13 · Kademe B 18.** M1 sonrasına (izci) kalan açık: 84 (+ kabul edilen sınırlar BL-224…226, BL-230, BL-234).

**Kademe** ([`/fix`](../../.claude/skills/fix/SKILL.md)): **A** = tek eksende Orta+, tüm güvenlik bulguları, düzeltmesi
yeni migration içerenler (bulgu başına kırmızı test → düzeltme → 3 ajanlı `/review staged` → gerekirse db-specialist
ölçümü → aile başına commit). **B** = geri kalan Düşük/MINOR/LOW hijyen, test ekleme, yeniden adlandırma, belge
(20–30 bulgu tek tur, konuma göre gruplu, yalnızca bulgunun ajanıyla review, tek commit).

### Önerilen tur sırası (M1 öncesi)

| Tur | Kademe | Aile | Bulgular | Karar |
|---|---|---|---|---|
| A1 | A | Tenant izolasyonu — iki hat + kapılar — **tamamlandı** ([a1](2026-09/a1.md)) | BL-11, BL-54, BL-94, BL-08, BL-10, BL-23, BL-72 | K-02/03/04 ✓ |
| A2 | A | Taban port'ları / modül sınırı — **tamamlandı** ([a2](2026-09/a2.md); kalıp: [Yeni modül kalıbı](../modules/README.md#yeni-modül-kalıbı)) | BL-02, BL-45, BL-46, BL-47, BL-115 | — |
| A3 | A | authz Redis/tx yolu — erişilebilirlik — **tamamlandı** ([a3](2026-09/a3.md)) | BL-93, BL-106, BL-124, BL-144, BL-175, BL-110 | K-19/20/49 ✓ |
| A4 | A | identity kimlik/oturum yüzeyi — **tamamlandı** ([a4](2026-09/a4.md)) | BL-55, BL-64, BL-68, BL-69, BL-70, BL-158 | K-05/06/07/42 ✓ |
| A5 | A | api/CLI sertleştirme — **tamamlandı** ([a5](2026-09/a5.md); A5a CLI/boot + A5b HTTP, review'dan BL-193/194) | BL-132, BL-140, BL-141, BL-159, BL-162, BL-22, BL-139, BL-190 (+ izci BG-14, BG-15, BG-40, BG-42, BG-48) | K-10/11/43/46 ✓ · K-34 kısmi |
| A5c | — | commit-guard sertleştirme (mini, A6 öncesi) — **tamamlandı** ([a5 § A5c](2026-09/a5.md)); BL sayıları değişmez | — (izci BG-43 + aynı turda açılıp kapanan BG-58) | — |
| A6 | A | contracts girdi + event payload'ları — **tamamlandı** ([a6](2026-09/a6.md); A6a: plan K2'den BL-195, review'dan BL-196; A6b: review LOW'ları aynı turda, BG-66…72 backlog) | BL-176, BL-160, BL-92, BL-91 (+ izci, M1 öncesi sec: BG-28, BG-29, BG-30, BG-39; + BG-32; kullanıcı ekledi: BG-37 → A6a, BG-41 → A6b) | K-44 ✓ |
| A7 | A | DB: hak/migration + identity sayım/toplu port + üyelik/rol silme yarışları ve kalıntılar — iki alt tur ([a7](2026-09/a7.md)): **A7a tamamlandı** (BL-18, BL-177, BL-51, BL-53; review LOW'ları aynı turda, BG-75/76/77 backlog) · **A7b tamamlandı** (BL-52 + BG-66/67/68/77; plan deneyinden BL-197/198, review'dan BL-199/200/201/202; BG-80…84 backlog) | BL-18, BL-177, BL-51, BL-52, BL-53 (+ izci, M1 öncesi, kullanıcı kararı A6b: BG-66, BG-67, BG-68 — modüller arası kilit/port tasarımı; ucuz güvence: yeniden davet/aktivasyonda eski aktör/grant kalıntıları temizlenir) | K-17 ✓ |
| H1 | A | Süreç ve kapı turu (A7c'den önce) — **tamamlandı** ([h1](2026-09/h1.md)): turbo `test` önbelleği, ölçüm testleri kapısı, bildirim + araç süresi hook'ları, `scripts/gate.sh`, `scripts/verify/lib.sh`, skill/ajan akışları | BL-204 (plan'da açılıp kapandı), BL-113 (kullanıcı ekledi); BG-85 ertelendi (kod değişmedi, geçici çözüm skill'lerde); review'dan BG-86…90 (BG-87 → BL-205, A8) | kullanıcı kararları S1…S8 (2026-10-05) |
| K1 | A | Hook sertleştirme turu (A7c'den önce) — **tamamlandı** ([k1](2026-09/k1.md)): commit-guard (push/commit kapısı atlatma, gh yazma, satır içi kod, BL-205 A8'den taşındı, BG-85), file-guard, db-guard (S11 salt okuma oturumu), `_lib`/`_shell`/`_policy`/`_targets`/`_paths`/`_indirect`/`_psql`/`_manifest`, bash-nudge, content-lint, session-start, stop-gate, settings bağlaması (mutlak yol + `\|\| exit 2`) | BL-205…218, BL-220…223, BL-227…229, BL-231…233, BL-235…239 (açılıp kapandı); BL-219 → K2; BL-224…226, BL-230, BL-234 kabul edilen sınır; BL-240…242 → K2 | kullanıcı kararları S1–S12 + review kapsamı (2026-10-17) |
| K1.1 | A | Kapı dosyası koruması — **tamamlandı 2026-10-17** ([k1-1](2026-09/k1-1.md)): korunan yollar settings `permissions.ask`'te (`Edit(/…)`), `settings.local.json` korunan yollara; auto modda ask etkisiz (canlı) → B kapı kilidi: kilit kapalıyken file-guard `deny`, kilidi kullanıcı açar; delta 3–4: literal `cd` zinciri (karşılaştırmalı test), tespit katmanı (kilit satırı, korunan yol / kilitli migration uyarısı, commit engeli); kapanış canlı testi 6 / 6 engel | BL-243 (kapatıldı, 19f5b9b) · açılan BL-244…246 (K2) | kullanıcı kararları S1–S13 (2026-10-17) |
| K2 | A | Sunucu tarafı salt okuma rolü — `orbit_ro` (SELECT, NOBYPASSRLS; RLS politikaları `TO orbit_app, orbit_ro`; migration + init betiği + ADR; db-guard orbit_dev'de `-U orbit_ro`) + K1 S12 yeni yüzeyi: tırnaklı token'da yönlendirme sanılan `-m "<b>"`, PS tırnak dışı backtick token'ı, `<>` yazma hedefi | BL-219, BL-240…242 | kullanıcı kararı (2026-10-17, S12) |
| H2 | — | Ölçüm altyapısı (H1'den çıkarıldı, kullanıcı kararı 2026-10-05): `orbit_test_bench_tpl` şablon DB + `scripts/bench/` (seed / clone / drop; klon `CREATE DATABASE … TEMPLATE`; yalnızca `^orbit_test_bench_[a-z0-9]+$`, reset-guard deseni; orbit_dev'e asla yazılmaz; seed parametreli — tenant, üye, grant, oturum — ve şema sürümüne bağlı) + int süresi (kritik yol authz paketi; vitest import fazı; db paketinin koşu başına `CREATE DATABASE` + tam migration'ı) | önkoşul BG-86 (bakım DB'si `postgres`); BG-89 (test DB ad soneki); BL-114 / K-25 (ölçek seed'i) ile ilişkisi planda | H1 planı kalem 6 · ara kural: db-specialist Bölüm 3 #7 |
| A7c | A | `removeMember` CASCADE kilit süresi — `sessions` / `api_tokens` FK index'i (mini tur, A7b'den hemen sonra; ölçüm [a7 § A7b](2026-09/a7.md)) | BL-27 — `0008_sessions_by_member` + `0009_api_tokens_by_member`: `CREATE INDEX CONCURRENTLY … (tenant_id, user_id)` (`-- transaction: false`), mevcut kısmi index'lerin YANINA; Drizzle şeması + `migrations/checksums.json` | K-14 değişti (A7c) ✓ |
| A8 | A | Test kilitleri + log maliyeti (+ A7b'den BL-203: rol silme ↔ temizlik aktör satırı kilit sırası; BL-205 K1'e taşındı ve kapandı) | BL-31, BL-79, BL-109, BL-165, BL-203 | K-40/47 ✓ |
| KT | — | **Kapanış taraması (M1 kapısı)** — tüm A turları bittikten sonra sistemin bütününe tek geçişlik bakış; turların arasına düşen boşluklar. **Kod yazılmaz**, yalnızca rapor + backlog kaydı; tarama temiz çıkmadan **M1 başlamaz** — küçük bulgular B1'e, büyükler ayrı tura. Kontrol alanları: kapanış/yeniden başlatma (graceful shutdown), readiness, izlenebilirlik ve uyarılar (DLQ dahil), yedekleme ve geri yükleme, bağımlılık güvenliği (`pnpm audit`, sürüm sabitleme), CI hattı, denetim kaydı (audit log), belge–kod tutarlılığı (ADR, README, `docs/api`, `docs/events`), api/worker açılışında bekleyen migration kontrolü (readiness) | — (rapor) | kullanıcı kararı (2026-09-27, A6a) |
| B1 | B | Flaky/zaman + migration aracı/şema senkronu | BL-36, BL-42, BL-80, BL-90, BL-116, BL-138, BL-153, BL-155, BL-156 · BL-13, BL-24, BL-25, BL-34, BL-40, BL-171, BL-172, BL-178 · authz barrel BL-103 (+ izci: BL-14/15/16/38 aynı `runner`/`outbox`/`parse` dosyaları, BL-100 + BG-01 aynı authz dosya grubu; BG-72 flaky adayı; BG-65 + BG-74 K-34 hata kataloğu) | K-32/35/37/39 ✓ |

**Tahmin: 9 tur** (A 8 × 4–7 bulgu + B 1 × 18–24 bulgu, izci dahil; A1–A4 + A5a bitti → kalan A5b + 4) — eski triyajın ≈ 12 turu, ertelenen ve M1 sonrasına
kalan kalemler çıkınca. A1 ve A2 M1'in kopyalayacağı kalıpları (repository `tenant_id` hattı, `OutboxPort`,
modül `deps` yüzeyi) sabitlediği için önce; A3 paylaşımlı Redis erişilebilirliği.

## Durum tablosu

Sütunlar: `ciddiyet` ajanın etiketi (tek eksen parantez içinde ya da ölçekten) · `kaynak` arch = architect-reviewer,
sec = security-auditor, db = db-specialist, test = test-architect, ana = ana ajan · `durum` `açık` /
`açık · karar: … (K-nn)` (onaylı karar, ayrıntı `kararlar.md`) / `ertelendi` /
`M1 kabul kriteri` / `kapatıldı tarih (tur)` · `tur` bulgunun kaydı (`2026-09/<tur>.md`) · `M1 öncesi` evet ise gerekçe.
Güncelleme: `/fix` turu yalnızca kapattığı satırların `durum`/`hash` hücrelerini değiştirir; yeni Orta+ bulgu
tablonun sonuna yeni `BL-` satırı olarak eklenir.
| ID | paket | ciddiyet | kaynak | durum | hash | tur | M1 öncesi | kademe |
|---|---|---|---|---|---|---|---|---|
| BL-01 | logging | HIGH (Orta) | sec | kapatıldı 2026-09-20 (G1-a) | 13f484c | tur-1 | — | — |
| BL-02 | core+db | MAJOR (Orta) | arch | kapatıldı 2026-09-24 (A2) | 5e8da38 · 5e69b37 | tur-1 | — | — |
| BL-03 | db+contracts | Orta | db | kapatıldı 2026-09-23 (G2-a) | 958b7e4 · a0913b4 | tur-1 | — | — |
| BL-04 | logging | Orta | db | kapatıldı 2026-09-20 (G1-a) | 13f484c | tur-1 | — | — |
| BL-05 | db | Orta | db | kapatıldı 2026-09-23 (G2-a) | 958b7e4 | tur-1 | — | — |
| BL-06 | db | Orta [karar gerekli] | db | ertelendi 2026-09-23 (K-13) | — | tur-1 | hayır | — |
| BL-07 | contracts | MEDIUM (Düşük) | sec | kapatıldı 2026-09-20 (G1-a) | 28e2a77 | tur-1 | — | — |
| BL-08 | db | MEDIUM [karar gerekli] | sec | kapatıldı 2026-09-23 (A1) | e944315 | tur-1 | — | — |
| BL-09 | contracts | MINOR [karar gerekli] | arch | açık · karar: düzelt (K-01) | — | tur-1 | hayır | B |
| BL-10 | db | MINOR / LOW (teyit ×2) | arch+sec | kapatıldı 2026-09-23 (A1) | e944315 | tur-1 | — | — |
| BL-11 | db | MINOR [karar gerekli] | arch | kapatıldı 2026-09-23 (A1) | e944315 | tur-1 | — | — |
| BL-12 | contracts | MINOR | arch | açık | — | tur-1 | hayır | B |
| BL-13 | db+contracts | MINOR | arch | açık | — | tur-1 | **evet** (şema) | B |
| BL-14 | db | MINOR (teyit ×2) | arch | açık | — | tur-1 | hayır | B |
| BL-15 | db | MINOR | arch | açık | — | tur-1 | hayır | B |
| BL-16 | db | MINOR | arch | açık | — | tur-1 | hayır | B |
| BL-17 | protokol | MINOR | arch | kapatıldı 2026-09-19 (protokol) | dbd85ec | tur-1 | — | — |
| BL-18 | db | LOW | sec | kapatıldı 2026-10-04 (A7a) | c74cd27 | tur-1 | **evet** (sec+şema) | A |
| BL-19 | db | LOW [karar gerekli] | sec | ertelendi 2026-09-23 (K-09) | — | tur-1 | hayır | — |
| BL-20 | core | LOW | sec | kapatıldı 2026-09-20 (G1-a) | 13f484c | tur-1 | — | — |
| BL-21 | logging | LOW | sec | kapatıldı 2026-09-20 (G1-a) | 13f484c | tur-1 | — | — |
| BL-22 | db | LOW [karar gerekli] | sec | kapatıldı 2026-09-27 (A5a) | b3348bf | tur-1 | **evet** (sec) | A |
| BL-23 | db | LOW | sec | kapatıldı 2026-09-23 (A1) | e944315 | tur-1 | — | — |
| BL-24 | db | Düşük | db | açık | — | tur-1 | **evet** (şema) | B |
| BL-25 | db | Düşük | db | açık | — | tur-1 | **evet** (şema) | B |
| BL-26 | db | Düşük | db | kapatıldı 2026-09-23 (G2-a yan kazanım) | 958b7e4 | tur-1 | — | — |
| BL-27 | db | Düşük [karar gerekli] | db | açık · karar: iki tam FK index'i (K-14 değişti 2026-10-04, A7c; ölçüm a7.md) | — | tur-1 | **evet** (migration/şema; kullanıcı kararı A7b) | A |
| BL-28 | db | Düşük | db | açık | — | tur-1 | hayır | B |
| BL-29 | core | Düşük (bilgi) | db | açık | — | tur-1 | hayır | B |
| BL-30 | db+worker+identity | Düşük | db | açık | — | tur-1 | hayır | B |
| BL-31 | db | Orta (test boşluğu, risk Y) | test | açık | — | tur-1 | **evet** (Orta) | A |
| BL-32 | contracts | Düşük (test boşluğu, risk O) | test | açık | — | tur-1 | hayır | B |
| BL-33 | core | Düşük (test boşluğu, risk O) | test | açık | — | tur-1 | hayır | B |
| BL-34 | db | Düşük (test boşluğu, risk O) | arch+test | açık | — | tur-1 | **evet** (şema) | B |
| BL-35 | core | Düşük (test boşluğu, risk O) | test | açık | — | tur-1 | hayır | B |
| BL-36 | db | Düşük (flaky adayı) | test | açık | — | tur-1 | **evet** (flaky) | B |
| BL-37 | contracts | Düşük (test boşluğu, risk O) | test | açık | — | tur-1 | hayır | B |
| BL-38 | db | Düşük (test boşluğu, risk O) | test | açık | — | tur-1 | hayır | B |
| BL-39 | contracts | Düşük [karar gerekli] | test | açık · karar: düzelt (K-36) | — | tur-1 | hayır | B |
| BL-40 | db | Düşük [karar gerekli] | test | açık · karar: düzelt (K-37) | — | tur-1 | **evet** (şema) | B |
| BL-41 | db | Düşük [karar gerekli] | test | açık · karar: sil (K-38) | — | tur-1 | hayır | B |
| BL-42 | core | Düşük [karar gerekli] | test | açık · karar: düzelt (K-39) | — | tur-1 | **evet** (flaky) | B |
| BL-43 | identity | HIGH (Orta) | sec | kapatıldı 2026-09-20 (G1-a) | 28e2a77 | tur-2 | — | — |
| BL-44 | identity+contracts | MAJOR / MEDIUM (teyit ×2) | arch+sec | kapatıldı 2026-09-20 (G1-a) | 28e2a77 | tur-2 | — | — |
| BL-45 | identity+api | MAJOR (Orta) | arch | kapatıldı 2026-09-24 (A2) | 5e69b37 | tur-2 | — | — |
| BL-46 | identity | MAJOR (Orta) | arch | kapatıldı 2026-09-24 (A2) | 6617225 | tur-2 | — | — |
| BL-47 | identity | MAJOR (Orta) | arch | kapatıldı 2026-09-24 (A2) | 52c5fed | tur-2 | — | — |
| BL-48 | identity+db | Orta [karar gerekli] | db | kapatıldı 2026-09-23 (G2-a) | c03f7a9 | tur-2 | — | — |
| BL-49 | identity+db | Orta [karar gerekli] | db | kapatıldı 2026-09-23 (G2-a) | 958b7e4 · c03f7a9 | tur-2 | — | — |
| BL-50 | db | Orta | db | kapatıldı 2026-09-23 (G2-a) | 958b7e4 | tur-2 | — | — |
| BL-51 | identity | Orta | db | kapatıldı 2026-10-04 (A7a) | 9e65bf4 | tur-2 | **evet** (Orta) | A |
| BL-52 | identity (→ tur 3 authz) | Orta [kalıp] | db | kapatıldı 2026-10-04 (A7b) | 0a75eb4 | tur-2 | **evet** (Orta) | A |
| BL-53 | identity | Orta [karar gerekli] | db | kapatıldı 2026-10-04 (A7a) · karar K-17 | 689b9f2 | tur-2 | **evet** (Orta) | A |
| BL-54 | identity | MEDIUM [karar gerekli] | sec | kapatıldı 2026-09-23 (A1) | e944315 | tur-2 | — | — |
| BL-55 | identity | MEDIUM [karar gerekli] | sec | kapatıldı 2026-09-25 (A4) | ab1fda9 | tur-2 | **evet** (sec) | A |
| BL-56 | identity+authz+api | MINOR / Düşük (teyit ×2) | arch+db | açık (G2-a: G2-b'ye bırakıldı) | — | tur-2 | hayır | B |
| BL-57 | identity | MINOR | arch | açık | — | tur-2 | hayır | B |
| BL-58 | identity | MINOR | arch | açık | — | tur-2 | hayır | B |
| BL-59 | identity | MINOR | arch | açık | — | tur-2 | hayır | B |
| BL-60 | identity+api | MINOR | arch | açık | — | tur-2 | hayır | B |
| BL-61 | identity | MINOR | arch | açık | — | tur-2 | hayır | B |
| BL-62 | identity+contracts | MINOR | arch | açık | — | tur-2 | hayır | B |
| BL-63 | identity | MINOR | arch | açık | — | tur-2 | hayır | B |
| BL-64 | identity | MINOR / LOW (teyit ×2) | arch+sec | kapatıldı 2026-09-25 (A4) | 7599a83 | tur-2 | **evet** (sec) | A |
| BL-65 | identity+authz | MINOR [karar gerekli] | arch | açık · karar: (a) ADR notu (K-26) | — | tur-2 | hayır | B |
| BL-66 | identity | MINOR | arch | açık | — | tur-2 | hayır | B |
| BL-67 | identity | LOW | sec | kapatıldı 2026-09-20 (G1-a) | 28e2a77 | tur-2 | — | — |
| BL-68 | identity | LOW | sec | kapatıldı 2026-09-25 (A4) | d7224ce | tur-2 | **evet** (sec) | A |
| BL-69 | identity | LOW [karar gerekli] | sec | kapatıldı 2026-09-25 (A4) | 7599a83 | tur-2 | **evet** (sec) | A |
| BL-70 | identity | LOW [karar gerekli] | sec | kapatıldı 2026-09-25 (A4) | 9532303 | tur-2 | **evet** (sec) | A |
| BL-71 | identity | LOW | sec | kapatıldı 2026-09-20 (G1-a) | 28e2a77 | tur-2 | — | — |
| BL-72 | identity | LOW | sec | kapatıldı 2026-09-23 (A1) | e944315 | tur-2 | — | — |
| BL-73 | identity | LOW [karar gerekli] | sec | ertelendi 2026-09-23 (K-08) | — | tur-2 | hayır | — |
| BL-74 | db (tüketici identity) | Düşük | db | açık | — | tur-2 | hayır | B |
| BL-75 | identity | Düşük | db | açık | — | tur-2 | hayır | B |
| BL-76 | db | Düşük [karar gerekli] | db | açık · karar: kabul + ADR notu (K-18) | — | tur-2 | hayır | B |
| BL-77 | identity | Düşük [kalıp] | db | açık | — | tur-2 | hayır | B |
| BL-78 | identity+db | Düşük | db | açık | — | tur-2 | hayır | B |
| BL-79 | identity | Orta (test zaman bombası) [karar gerekli] | test | açık · karar: düzelt (K-40) | — | tur-2 | **evet** (Orta+flaky) | A |
| BL-80 | identity | Düşük (yavaş/flaky adayı) | test | açık | — | tur-2 | **evet** (flaky) | B |
| BL-81 | identity | Düşük (test boşluğu, risk O) | test | açık | — | tur-2 | hayır | B |
| BL-82 | identity | Düşük (test boşluğu, risk O) | test | açık | — | tur-2 | hayır | B |
| BL-83 | identity | Düşük (test boşluğu, risk O) | test | açık | — | tur-2 | hayır | B |
| BL-84 | identity | Düşük (test boşluğu, risk O) | test | açık | — | tur-2 | hayır | B |
| BL-85 | identity | Düşük (test boşluğu, risk O) | test | açık | — | tur-2 | hayır | B |
| BL-86 | identity | Düşük (test boşluğu, risk O) | test | açık | — | tur-2 | hayır | B |
| BL-87 | identity | Düşük (test boşluğu, risk O) | test | açık | — | tur-2 | hayır | B |
| BL-88 | identity+api | Düşük (test boşluğu, risk O) | test | açık | — | tur-2 | hayır | B |
| BL-89 | identity | Düşük [karar gerekli] | test | açık · karar: düzelt (K-41) | — | tur-2 | hayır | B |
| BL-90 | identity | Düşük (flaky adayı) | test | açık | — | tur-2 | **evet** (flaky) | B |
| BL-91 | authz | MAJOR (Orta) | arch | kapatıldı 2026-09-27 (A6b) | ad2d81d | tur-3 | **evet** (Orta) | A |
| BL-92 | authz+contracts | MAJOR / LOW (teyit ×2) | arch+sec | kapatıldı 2026-09-27 (A6b) | 1042e0f | tur-3 | **evet** (Orta+sec) | A |
| BL-93 | authz+api | MEDIUM (Düşük) | sec | kapatıldı 2026-09-24 (A3) | edfbb1d | tur-3 | — | — |
| BL-94 | authz | MEDIUM [karar gerekli] | sec | kapatıldı 2026-09-23 (A1) | e944315 | tur-3 | — | — |
| BL-95 | authz | MINOR [karar gerekli] | arch | ertelendi 2026-09-23 (K-28) | — | tur-3 | hayır | — |
| BL-96 | authz | MINOR | arch | açık | — | tur-3 | hayır | B |
| BL-97 | authz+db | MINOR [karar gerekli] | arch | açık · karar: düzelt (izci) (K-29) | — | tur-3 | hayır | B |
| BL-98 | authz | MINOR (teyit ×2) | arch+db | açık | — | tur-3 | hayır | B |
| BL-99 | authz | MINOR | arch | açık | — | tur-3 | hayır | B |
| BL-100 | authz | MINOR [karar gerekli] | arch | açık · karar: düzelt (K-30) | — | tur-3 | hayır | B |
| BL-101 | authz | MINOR [karar gerekli] | arch | açık · karar: düzelt (K-31) | — | tur-3 | hayır | B |
| BL-102 | authz | MINOR | arch | açık · karar: düzelt (K-01) | — | tur-3 | hayır | B |
| BL-103 | authz | MINOR [karar gerekli] | arch | açık · karar: düzelt (K-32) | — | tur-3 | **evet** (kullanıcı) | B |
| BL-104 | authz+api | MINOR | arch | açık | — | tur-3 | hayır | B |
| BL-105 | authz | MINOR | arch | açık | — | tur-3 | hayır | B |
| BL-106 | authz+api | MINOR / Düşük (teyit ×2) [karar gerekli] | arch+db | kapatıldı 2026-09-24 (A3) | edfbb1d | tur-3 | — | — |
| BL-107 | authz | MINOR | arch | açık | — | tur-3 | hayır | B |
| BL-108 | authz | LOW [karar gerekli] | sec | M1 kabul kriteri (K-12) | — | tur-3 | hayır | — |
| BL-109 | api (authz uçları) | LOW (test boşluğu) | sec | açık | — | tur-3 | **evet** (sec) | A |
| BL-110 | authz | LOW | sec | kapatıldı 2026-09-24 (A3) | edfbb1d | tur-3 | — | — |
| BL-111 | authz | Düşük | db | açık | — | tur-3 | hayır | B |
| BL-112 | authz+db | Düşük [karar gerekli] | db | ertelendi 2026-09-23 (K-24) | — | tur-3 | hayır | — |
| BL-113 | authz | Düşük | db | kapatıldı 2026-10-05 (H1) | 0a8500f | tur-3 | hayır | B |
| BL-114 | authz | Düşük [karar gerekli] | db | ertelendi 2026-09-23 (K-25) | — | tur-3 | hayır | — |
| BL-115 | authz | Orta (test boşluğu, risk Y) | test | kapatıldı 2026-09-24 (A2) | e99cff0 | tur-3 | — | — |
| BL-116 | authz | Düşük (flaky adayı) | test | açık | — | tur-3 | **evet** (flaky) | B |
| BL-117 | authz | Düşük (test boşluğu, risk O) | test | açık | — | tur-3 | hayır | B |
| BL-118 | authz | Düşük (LSP, BL-47 kalıbı) | test | kapatıldı 2026-09-24 (A2 yan kazanım) | e99cff0 | tur-3 | — | — |
| BL-119 | authz+api | Düşük (test boşluğu, risk O) | test | açık | — | tur-3 | hayır | B |
| BL-120 | authz | Düşük (test iddiası boş) | test | açık | — | tur-3 | hayır | B |
| BL-121 | authz | Düşük (test boşluğu, risk O) | test | açık | — | tur-3 | hayır | B |
| BL-122 | authz | Düşük | test | açık | — | tur-3 | hayır | B |
| BL-123 | authz | Düşük (test boşluğu, risk O) | test | açık | — | tur-3 | hayır | B |
| BL-124 | authz+api | Orta [karar gerekli] | db | kapatıldı 2026-09-24 (A3) | edfbb1d | tur-4 | — | — |
| BL-125 | api | MEDIUM (Düşük) | sec | kapatıldı 2026-09-20 (G1-a) | 7067989 | tur-4 | — | — |
| BL-126 | identity+api+worker | MINOR [karar gerekli] | arch | açık · karar: (a) ADR notu (K-26) | — | tur-4 | hayır | B |
| BL-127 | api+worker | MINOR [karar gerekli] | arch | açık · karar: kısmi düzelt (K-33) | — | tur-4 | hayır | B |
| BL-128 | worker | MINOR | arch | açık | — | tur-4 | hayır | B |
| BL-129 | worker+api | MINOR | arch | açık | — | tur-4 | hayır | B |
| BL-130 | api | MINOR | arch | açık | — | tur-4 | hayır | B |
| BL-131 | api | MINOR | arch | açık | — | tur-4 | hayır | B |
| BL-132 | api | MINOR / LOW (teyit ×2) | arch+sec | kapatıldı 2026-09-27 (A5b) | bf49489 | tur-4 | **evet** (sec) | A |
| BL-133 | api | MINOR | arch | açık | — | tur-4 | hayır | B |
| BL-134 | api+authz | MINOR | arch | açık | — | tur-4 | hayır | B |
| BL-135 | worker | MINOR | arch | açık | — | tur-4 | hayır | B |
| BL-136 | api | MINOR [karar gerekli] | arch | açık · karar: düzelt (K-34) | — | tur-4 | hayır | B |
| BL-137 | api+worker | MINOR | arch | açık | — | tur-4 | hayır | B |
| BL-138 | worker | MINOR / Düşük (teyit ×2) [karar gerekli] | arch+db | açık · karar: düzelt (K-35) | — | tur-4 | **evet** (flaky) | B |
| BL-139 | api-cli | LOW / Düşük (teyit ×2) [karar gerekli] | db+sec | kapatıldı 2026-09-27 (A5a) | 4bacc28 | tur-4 | **evet** (sec) | A |
| BL-140 | api | LOW | sec | kapatıldı 2026-09-27 (A5b) | a9e9907 | tur-4 | **evet** (sec) | A |
| BL-141 | api | LOW | sec | kapatıldı 2026-09-27 (A5b) | 0d4da24 | tur-4 | **evet** (sec) | A |
| BL-142 | web (prod bağımlılığı) | LOW | sec | kapatıldı 2026-09-20 (G1-a) | ce3b8ad | tur-4 | — | — |
| BL-143 | db (dev bağımlılığı) | LOW (bilgi) | sec | kapatıldı 2026-09-20 (G1-a) | ce3b8ad | tur-4 | — | — |
| BL-144 | authz+api | Düşük [karar gerekli] | db | kapatıldı 2026-09-24 (A3) | edfbb1d | tur-4 | — | — |
| BL-145 | worker+db | Düşük [karar gerekli] | db | ertelendi 2026-09-23 (K-21) | — | tur-4 | hayır | — |
| BL-146 | worker | Düşük | db | açık | — | tur-4 | hayır | B |
| BL-147 | worker | Düşük [karar gerekli] | db | ertelendi 2026-09-23 (K-22) | — | tur-4 | hayır | — |
| BL-148 | worker | Düşük | db | açık | — | tur-4 | hayır | B |
| BL-149 | worker+infra | Düşük [karar gerekli] | db | ertelendi 2026-09-23 (K-23) | — | tur-4 | hayır | — |
| BL-150 | worker | Düşük | db | açık | — | tur-4 | hayır | B |
| BL-151 | api (test) | Düşük (test boşluğu) | db | açık | — | tur-4 | hayır | B |
| BL-152 | worker | Düşük [hesap] | db | açık | — | tur-4 | hayır | B |
| BL-153 | api+worker (test) | Düşük (flaky — **bugün kırmızı**) |  | açık | — | tur-4 | **evet** (flaky) | B |
| BL-154 | api+worker (test) | Düşük (test boşluğu, risk O) |  | açık | — | tur-4 | hayır | B |
| BL-155 | api+worker (test) | Düşük (paylaşımlı yan etki / gate) |  | açık | — | tur-4 | **evet** (flaky) | B |
| BL-156 | api+worker (test) | Düşük (CI çakışma adayı) |  | açık | — | tur-4 | **evet** (flaky) | B |
| BL-157 | api+worker (test) | Düşük (test boşluğu, risk O) |  | açık | — | tur-4 | hayır | B |
| BL-158 | identity | LOW [karar gerekli] | sec | kapatıldı 2026-09-25 (A4) | d7224ce | g1-a | **evet** (sec) | A |
| BL-159 | api | LOW [karar gerekli] | sec | kapatıldı 2026-09-27 (A5b) · karar K-43 | d9323fe | g1-a | **evet** (sec) | A |
| BL-160 | contracts | LOW [karar gerekli] | sec | kapatıldı 2026-09-27 (A6a) | 5a46184 | g1-a | **evet** (sec) | A |
| BL-161 | core+api | MINOR [karar gerekli] | arch | açık · karar: düzelt (K-45) | — | g1-a | hayır | B |
| BL-162 | api+db | MINOR / LOW [karar gerekli] | arch+sec | kapatıldı 2026-09-27 (A5a) | 1302cd7 | g1-a | **evet** (sec) | A |
| BL-163 | core+logging (test) | MINOR | arch | açık | — | g1-a | hayır | B |
| BL-164 | logging | MINOR | arch | açık | — | g1-a | hayır | B |
| BL-165 | logging | Orta [karar gerekli] | db | açık · karar: düzelt (K-47) | — | g1-a | **evet** (Orta) | A |
| BL-166 | ci | Düşük [karar gerekli] | db | açık · karar: kabul + retry (K-48) | — | g1-a | hayır | B |
| BL-167 | identity (test) | Düşük (flaky) | ana | kapatıldı 2026-09-23 (G2-a) | c03f7a9 | g2-a | — | — |
| BL-168 | contracts+db | — (G2-a kararı, satırsız) | — | kapatıldı 2026-09-23 (G2-a) | 958b7e4 · a0913b4 | g2-a | — | — |
| BL-169 | db | — (G2-a kararı, satırsız) | — | kapatıldı 2026-09-23 (G2-a) | 958b7e4 | g2-a | — | — |
| BL-170 | contracts+identity | — (G2-a kararı, satırsız) | — | kapatıldı 2026-09-23 (G2-a) | a0913b4 | g2-a | — | — |
| BL-171 | db | Düşük | db | açık | — | g2-a | **evet** (şema) | B |
| BL-172 | db (test) | Düşük | db | açık | — | g2-a | **evet** (şema) | B |
| BL-173 | identity | Düşük | db | açık | — | g2-a | hayır | B |
| BL-174 | db+authz | Düşük (bilgi) | db | açık | — | g2-a | hayır | B |
| BL-175 | authz | Orta [karar gerekli] | sec | kapatıldı 2026-09-24 (A3) | c1ebfbf | g2-a | — | — |
| BL-176 | contracts | Orta | sec | kapatıldı 2026-09-27 (A6a) | 5a46184 | g2-a | **evet** (Orta+sec) | A |
| BL-177 | db | Düşük | sec | kapatıldı 2026-10-04 (A7a) | aa93c67 | g2-a | **evet** (sec+şema) | A |
| BL-178 | contracts+db (test) | Düşük | arch | açık | — | g2-a | **evet** (şema) | B |
| BL-179 | identity+authz | Düşük | arch | açık | — | g2-a | hayır | B |
| BL-180 | db (test) | MAJOR (Orta) | arch | kapatıldı 2026-09-23 (A1) | e944315 | a1 | — | — |
| BL-181 | db | MEDIUM (Orta, G2-a emsali) | sec | kapatıldı 2026-09-23 (A1) | e944315 | a1 | — | — |
| BL-182 | db+identity+authz | MEDIUM (Orta, G2-a emsali) | sec+arch | kapatıldı 2026-09-23 (A1) | e944315 | a1 | — | — |
| BL-183 | db | MEDIUM (Orta, G2-a emsali) | sec | kapatıldı 2026-09-23 (A1) | e944315 | a1 | — | — |
| BL-184 | db (testing) | MAJOR (Orta) | arch | kapatıldı 2026-09-24 (A2) | 5e8da38 · 52c5fed | a2 | — | — |
| BL-185 | docs (ADR-0001) | MAJOR (Orta) | arch | kapatıldı 2026-09-24 (A2) | 580d751 | a2 | — | — |
| BL-186 | worker | MAJOR (Orta) | arch | kapatıldı 2026-09-24 (A2) | 23ea0e3 | a2 | — | — |
| BL-187 | authz | HIGH (Orta) | sec | kapatıldı 2026-09-24 (A3) | 5d4dd96 | a3 | — | — |
| BL-188 | authz | MAJOR / Orta (teyit ×2) | arch+db | kapatıldı 2026-09-24 (A3) | edfbb1d | a3 | — | — |
| BL-189 | authz+db | MAJOR / LOW / Düşük (teyit ×3) | arch+sec+db | kapatıldı 2026-09-24 (A3) | c1ebfbf | a3 | — | — |
| BL-190 | authz+api | Orta | db | kapatıldı 2026-09-27 (A5b) | f782a76 | a3 | **evet** (Orta) | A |
| BL-191 | identity | Orta (→ security) | db | kapatıldı 2026-09-25 (A4) | 9532303 | a4 | — | — |
| BL-192 | identity | MAJOR (Orta) | arch | kapatıldı 2026-09-25 (A4) | 9532303 | a4 | — | — |
| BL-193 | db | MEDIUM (tek eksende Düşük; kullanıcı kararıyla iz kaydı için BL) | sec | kapatıldı 2026-09-27 (A5a) | 94e1641 | a5 | — | — |
| BL-194 | api | MEDIUM (BL-159 düzeltmesinin atlatması: IPv4-mapped TRUST_PROXY onaltılık/açık yazım) | sec | kapatıldı 2026-09-27 (A5b) | d9323fe | a5 | — | — |
| BL-195 | contracts+identity | Orta (BL-176 sınıfı: `locale`/`timezone` [profil + tenant settings] ve `GET /members?q=` NUL → 22021/22P05 → 500; plan K2, kırmızı testle 5/5 doğrulandı) | sec | kapatıldı 2026-09-27 (A6a) | 5a46184 | a6 | — | — |
| BL-196 | db (testing) | MAJOR (Orta; arch MAJOR-1 = sec LOW-7 = db D5): `withCanonicalUuidArgs` uuid biçimli HER metni küçültüyordu (`text` subject, `jsonb` koşul değeri, ad) — fake PG'den gevşek, üretimde olmayan sonucu testte yeşil gösterir | arch | kapatıldı 2026-09-27 (A6a) | 44b7eb3 | a6 | — | — |
| BL-197 | authz | Orta (db, ölçüldü E1: 40P01 997 ms, kurban roles.delete → 503): `setRoleActors` ↔ `roles.delete` deadlock — RA satır kilidi → R FU (cascade) → R KS (FK), ilk kilit en katı kip değil | db | kapatıldı 2026-10-04 (A7b) | 6ada8dc | a7 | **evet** (Orta) | A |
| BL-198 | identity | Orta (db, ölçüldü E4c/E5-C): `deleteGroup` / `removeMember` üye ve grup listesini kilitsiz okuyor — eşzamanlı `addGroupMember` `group.deleted.memberIds` ya da `group_members.changed`'den kaçıyor → o kullanıcının cache invalidation'ı atlanıyor | db | kapatıldı 2026-10-04 (A7b) | 247e3e8 | a7 | **evet** (Orta) | A |
| BL-199 | authz+docs | MAJOR (arch): modüller arası kilit protokolü (S → R → G → M, kip ↔ işlem) ve A7b kararları ADR-0004 / M7-authz planında yok — belgeler eski tasarımı (`authz.changed{role.deleted}` aboneliği, tekil `groupExists`) anlatıyor | arch | kapatıldı 2026-10-04 (A7b) | a5172a2 | a7 | **evet** (Orta) | A |
| BL-200 | authz | MEDIUM (Orta; sec MEDIUM-1, OWASP A01): `schemes.create(copyFrom)` grantee'si yeniden davet edilmiş kullanıcının önceki üyelikten kalan user grant'ini kopyalıyor — kopya `clock_timestamp()` ile yeni damga alır, uzlaştırmadan kaçar (kalıcı yetki) | sec | kapatıldı 2026-10-04 (A7b) | 18b456e | a7 | **evet** (Orta, sec) | A |
| BL-201 | authz | Orta (db E10, ölçüldü = sec LOW-1): uzlaştırma üyelik yokken sınırsız siliyordu — okuma ile silme arasında commit eden yeniden davet + yeni grant/aktör de siliniyor (hata kapalı yön) | db | kapatıldı 2026-10-04 (A7b) | ebaa82c | a7 | **evet** (Orta) | A |
| BL-202 | authz | Yüksek (db delta, ölçüldü): A7b'nin İ1 düzeltmesindeki tek ifadeli `DELETE … WHERE id IN (SELECT … ORDER BY id FOR UPDATE)` tenant tahmini bayatken Semi Join'de LockRows'u dış satır başına yeniden tarıyordu — 15k grant'ta `replace` N=1000 3,6 s (önce 6–9 ms), ~20k'da 5 s `statement_timeout` | db | kapatıldı 2026-10-04 (A7b) | 6ada8dc | a7 | **evet** (Yüksek) | A |
| BL-203 | authz | Düşük (sec notu → db; BG-84'ten yükseltildi): `roles.delete` aktör satırlarını rol üzerinden CASCADE, temizlik `deleteByActor` aktör üzerinden siler — aynı kullanıcının aynı rolde birden çok projede satırı varsa sırasız çok satırlı çakışma 40P01; kurban sabit değil (API → 503 RETRY, consumer → retry); 5 ardışık çakışmada teorik DLQ yolu. Düzeltme: iki yol aktör satırlarını PK sırasıyla önceden kilitler; kırmızı yarış testiyle kapanır | db | açık | — | a7 | **evet** (kullanıcı kararı 2026-10-04, A7b) | A |
| BL-204 | ci (turbo) | Orta (H1 plan, kullanıcı; ölçüldü): turbo `test` görevi önbellekte — hash yalnızca paketin kendi dosyalarını kapsıyor (`--dry=json`: `dependencies: []`, 9 `#test` görevi `cache: true`) → bağımlı paket (core/db/contracts) ya da depo taraması testlerinin okuduğu dosyalar (docs/, `packages/modules/*`) değişince **bayat yeşil**; kırmızı test `scripts/test/turbo-cache.test.mjs` | ana | kapatıldı 2026-10-05 (H1) | 1e33418 | h1 | **evet** (Orta) | A |
| BL-205 | claude (commit-guard) | LOW (sec; H1 review MEDIUM-1'in kalan yarısı, BG-87'den yükseltildi): izinli koşucu kalıbı `Bash(node .claude/hooks/*)` — `*` `/` ve `..` ile eşleşir → `node .claude/hooks/../../x.mjs` istemsiz koşar (önceden var, `beda204`). Düzeltme: commit-guard'da izinli koşucu yolunda `..` / repo dışı yol reddi + kalıbı daralt; kırmızı test `commit-guard.test.mjs` + `.claude-check.sh` duman satırı | sec | kapatıldı 2026-10-17 (K1) | 3d64fd1 | h1 | **evet** (sec, kullanıcı kararı 2026-10-05) | A |
| BL-206 | claude (commit-guard) | Orta (sec; K1 kapsamı, K1-RED a): push yasağını aşan biçimler — tırnaklı/kaçışlı/değişkenli komut adı ve git alt komutu, git alias, global `git -c`, `git config` yazma, GIT_*/PAGER ortamı, `eval`, `env -S`, `xargs`, boruya bağlı kabuk, gh yazma; K1 öncesi kapıdan 29/29 geçiyordu | sec | kapatıldı 2026-10-17 (K1) | 3d64fd1 | k1 | **evet** (sec) | A |
| BL-207 | claude (commit-guard) | Orta (sec; K1 kapsamı, K1-RED b): commit kapısını atlayan / geçmişi taşıyan git komutları (commit-tree, update-ref, cherry-pick, revert, am, merge, pull, reset --soft/<rev>, stash…), komut çalıştıran git seçenekleri, `git … --output`, satır içi kod (node/bash/pwsh/cmd/python/…; ara bayrak, data: URL, `/dev/stdin`, awk system, sed e) | sec | kapatıldı 2026-10-17 (K1) | 3d64fd1 | k1 | **evet** (sec) | A |
| BL-208 | claude (file-guard) | Orta (sec; K1 kapsamı): kilitli migration / `checksums.json` (yalnızca ekleme), sır dosyası okuma/yazma, kapı dosyalarına yazma için mekanik koruma yoktu | sec | kapatıldı 2026-10-17 (K1) | 6b313c2 | k1 | **evet** (sec) | A |
| BL-209 | claude (db-guard) | Orta (sec+db; K1 kapsamı): orbit_dev'e yazma, test dışı DB'de DROP/CREATE, rol/sistem, Redis FLUSHALL için mekanik koruma yoktu — S11: orbit_dev'e yalnızca sunucu tarafı salt okuma oturumu | sec, db | kapatıldı 2026-10-17 (K1) | fd64a65 | k1 | **evet** (sec) | A |
| BL-210 | claude (settings) | Orta (sec M5, ölçüldü; önceden var): göreli hook bağı (`node .claude/hooks/x.mjs`) Bash'in kalıcı cwd'si alt dizindeyken bulunamıyor → exit 1 → hook sessizce atlanıyor (commit-guard dahil) | sec | kapatıldı 2026-10-17 (K1) | 244b379 | k1 | **evet** (sec) | A |
| BL-211 | claude (_shell) | Yüksek (sec delta N1; önceden var): heredoc ayrıştırıcısı tırnak/yorum bilmiyor — `echo "<<EOF"` ya da `# <<EOF` arkasındaki satırlar üç kapıdan gizleniyor | sec | kapatıldı 2026-10-17 (K1) | 7eac6fc · 3d64fd1 | k1 | **evet** (sec) | A |
| BL-212 | claude (_shell) | Yüksek (sec delta N2; önceden var): satır devamı (`\⏎`) tüm `[^\n…]` kurallarını kırıyor; `git \⏎commit` commit kapısını atlıyor | sec | kapatıldı 2026-10-17 (K1) | 7eac6fc · 3d64fd1 | k1 | **evet** (sec) | A |
| BL-213 | claude (commit-guard) | Yüksek (sec delta N4; önceden var): git uzun seçenek kısaltması (`--amen`, `--no-verif`, `--har`, `--forc`) ve kaçışlı seçenek (`--no-veri\fy`) tam adı arayan kurallardan geçiyor | sec | kapatıldı 2026-10-17 (K1) | 3d64fd1 | k1 | **evet** (sec) | A |
| BL-214 | claude (commit-guard) | Yüksek (sec delta N5; önceden var): tırnaklı seçenek/komut (`reset "--hard"`, `rm '-rf'`, `docker exec c "rm" "-rf"`) `code` görünümünde boşalıp kurallardan geçiyor | sec | kapatıldı 2026-10-17 (K1) | 3d64fd1 | k1 | **evet** (sec) | A |
| BL-215 | claude (file-guard) | Yüksek (sec delta N6; önceden var): `$PWD/…`, `$HOME/…`, UNC `C$` yazma hedefi "çözülemez" sayılıp onaysız | sec | kapatıldı 2026-10-17 (K1) | 7eac6fc · 6b313c2 | k1 | **evet** (sec) | A |
| BL-216 | claude (file-guard) | Yüksek (sec delta N7; önceden var): glob'lu okuma (`.en?`, `.env*`, `{…}`, dizin glob'u) sır okuma engelinden geçiyor | sec | kapatıldı 2026-10-17 (K1) | 7eac6fc · 6b313c2 | k1 | **evet** (sec) | A |
| BL-217 | claude (file-guard) | Yüksek (sec delta N8; önceden var): korunan yolun üst dizinini taşıma/silme/kopyalama (`mv .claude …`, `cp -r x/. .claude/`) serbest | sec | kapatıldı 2026-10-17 (K1) | 7eac6fc · 6b313c2 | k1 | **evet** (sec) | A |
| BL-218 | claude (commit-guard) | Orta (sec delta N16; önceden var): `pnpm dlx vitest-x` izinli ad önekiyle eşleşip keyfi paket çalıştırıyor | sec | kapatıldı 2026-10-17 (K1) | 3d64fd1 | k1 | **evet** (sec) | A |
| BL-219 | db (rol) / claude (db-guard) | Orta (db + sec; K1 db delta): metin tabanlı db-guard bilinçli gizlemeyle sızar (PGOPTIONS sahteleme, psql değişkeni, DO/EXECUTE, U&, dblink); kalıcı çözüm sunucu tarafı `orbit_ro` rolü — SELECT, NOBYPASSRLS, RLS politikaları `TO orbit_app, orbit_ro`; migration + init betiği + ADR; db-guard orbit_dev'de `-U orbit_ro` ister | db | açık | — | k1 | **evet** (kullanıcı kararı 2026-10-17) | A |
| BL-220 | claude (file-guard) | Yüksek (sec delta 2 Y4; önceden var): yazmada dizin glob'u (`packages/db/migr*/0001_…`, `.claude/h*/…`) kilitli migration ve kapı dosyası korumasını atlıyor | sec | kapatıldı 2026-10-17 (K1) | 7eac6fc · 6b313c2 | k1 | **evet** (sec) | A |
| BL-221 | claude (commit-guard) | Yüksek (sec delta 2 Y8; önceden var): seçenek alt komuttan hemen sonra gelmezse kural tutmuyor (`git clean -q -fdx`, `git checkout -q -- src`, `git branch -d -f`, `git restore --staged -W`) | sec | kapatıldı 2026-10-17 (K1) | 3d64fd1 | k1 | **evet** (sec) | A |
| BL-222 | claude (file-guard) | Orta (sec delta 2 Y10; önceden var): `New-Item -Path <dizin> -Name .env` birleşik hedef görülmüyor | sec | kapatıldı 2026-10-17 (K1) | 7eac6fc · 6b313c2 | k1 | **evet** (sec) | A |
| BL-223 | claude (commit-guard) | Orta (sec delta 2 Y12; önceden var): GIT_AUTHOR/COMMITTER_* ve GIT_DIR/INDEX_FILE kuralları `=` istiyor, büyük/küçük harf duyarlı — `export`, `read`, `Set-Item env:` geçiyor | sec | kapatıldı 2026-10-17 (K1) | 3d64fd1 | k1 | **evet** (sec) | A |
| BL-224 | claude (commit-guard) | Yüksek (sec delta 2 Y5; önceden var — bilinçli gizleme): brace/grup/fonksiyon/alias ile komut adı (`{git,push}`, `f(){ git "$@"; }`, `alias`, `Set-Alias`, `[Diagnostics.Process]::Start`) | sec | açık · kabul edilen sınır (HOOKS.md) | — | k1 | hayır (kullanıcı kararı 2026-10-17: tehdit modeli çizgisi) | A |
| BL-225 | claude (_shell) | Yüksek (sec delta 2 Y6; önceden var — bilinçli gizleme): değer alan bilinmeyen git global seçeneği (`--attr-source HEAD commit …`) alt komutu kaydırıp commit kapısını atlatıyor | sec | açık · kabul edilen sınır (HOOKS.md) | — | k1 | hayır (kullanıcı kararı 2026-10-17) | A |
| BL-226 | claude (db-guard) | Yüksek (sec delta 2 Y7; önceden var — bilinçli gizleme): tırnakla bölünmüş araç adı (`ps''ql`) db-guard ön süzgecinden geçiyor | sec | açık · kabul edilen sınır (HOOKS.md) | — | k1 | hayır (kullanıcı kararı 2026-10-17) | A |
| BL-227 | claude (commit-guard) | Yüksek (sec delta 3 F1; önceden var): commit/tag/notes mesaj heredoc'unda tırnaksız ayraç — bash gövdede `$(…)`/`` ` ``/`${…}` çalıştırıyor, kapı gövdeyi mesaj sayıp denetlemiyordu | sec | kapatıldı 2026-10-17 (K1) | 3d64fd1 | k1 | **evet** (sec) | A |
| BL-228 | claude (_shell) | Yüksek (sec delta 3 F2; önceden var): PowerShell'de `\` kaçış sayılıyordu — `"C:\out\"` tırnağı kapanmıyor, arkadaki komut (push, Remove-Item) üç kapıdan gizleniyordu | sec | kapatıldı 2026-10-17 (K1) | 7eac6fc · 3d64fd1 | k1 | **evet** (sec) | A |
| BL-229 | claude (commit-guard) | Orta (sec delta 3 F4; önceden var): `--`'suz `git checkout <yol>` ve `git checkout <ref> <yol>` çalışma ağacını eziyordu (`-- .` kuralının yan yolu) | sec | kapatıldı 2026-10-17 (K1) | 3d64fd1 | k1 | **evet** (sec) | A |
| BL-230 | claude (_shell, file-guard) | Orta (sec delta 3 S1/S4; önceden var — bilinçli gizleme): commit segmentinde başka komutun heredoc'u (`-m "$(xargs env <<'EOF' …)"`) mesaj sayılıyor; çözülemeyen değişken + glob'lu sır adı (`cat "$D"/.env*`) | sec | açık · kabul edilen sınır (HOOKS.md) | — | k1 | hayır (kullanıcı kararı 2026-10-17: tehdit modeli çizgisi) | A |
| BL-231 | claude (_shell) | Yüksek (sec delta 4 N1; önceden var): segment ayrıştırıcısı yorumu bilmiyordu — `# main'e gönder` satırındaki kesme işareti sonraki satırları (push, commit, psql, `> .env`) üç kapıdan gizliyordu; PowerShell `<#…#>` dahil | sec | kapatıldı 2026-10-17 (K1) | 7eac6fc · 3d64fd1 | k1 | **evet** (sec) | A |
| BL-232 | claude (_shell, PowerShell) | Yüksek (sec delta 4 N2; önceden var): PowerShell here-string (`@'…'@`, `@"…"@`) tanınmıyordu — gövdedeki tek kesme işareti (Türkçe ek: `ADR'ye`) sonraki komutları gizliyordu | sec | kapatıldı 2026-10-17 (K1) | 7eac6fc · 3d64fd1 | k1 | **evet** (sec) | A |
| BL-233 | claude (_shell) | Yüksek (sec delta 4 N3; önceden var): `then`/`do`/`!`/`{` arkasındaki komut çözülmüyordu — `if …; then git commit --amend; fi` commit kapısını, checkout/`-c`/add denetimini, psql oturumunu ve yazma hedefini atlıyordu | sec | kapatıldı 2026-10-17 (K1) | 7eac6fc · 3d64fd1 | k1 | **evet** (sec) | A |
| BL-234 | claude (_shell, commit-guard, file-guard, db-guard) | Orta (sec delta 4 A1–A3 + delta 5/6, db delta 6; önceden var — bilinçli gizleme): tırnaksız mesaj gövdesinde `$\⏎(…)`, `<<$"EOF"` ayracı, PowerShell akıllı tırnak (`‘ ’ “ ”`), `git checkout-index -a --f`; değişkenden/ikameden gelen araç adı (`P=psql; $P …`, `$(which psql) …`, PS `& (gcm psql)`); metin geçiren sanılıp çalıştıran baş (`git -c alias.x='!psql…' x`, `git rebase -x`, `rg --pre`, `man -P`); `"$(case x in a) psql…;; esac)"`; `(( x << 2 ))` heredoc sanılması; file-guard'da başlatıcı arkasındaki okuma (`winpty cat .env`, `script -c 'cat .env'`); extglob `@(#…)`; commit ikamesinde kabuk heredoc'u (`-m "$(bash <<'EOF' … psql … EOF)"`, db delta 8); A4 (PS backtick) arch delta 5 MAJOR-F ile kapandı | sec | açık · kabul edilen sınır (HOOKS.md) | — | k1 | hayır (kullanıcı kararı 2026-10-17: tehdit modeli çizgisi) | A |
| BL-235 | claude (db-guard) | Yüksek (db delta 5 D5-2; önceden var): çift tırnaklı komut ikamesindeki psql (`OUT="$(… psql -d orbit_dev -c 'DELETE …')"`) segment olarak görünmüyor — oturum kuralları hiç koşmuyordu | db | kapatıldı 2026-10-17 (K1) | 7eac6fc · fd64a65 | k1 | **evet** (Yüksek) | A |
| BL-236 | claude (db-guard) | Yüksek (db delta 5 D5-3; önceden var): `pg_restore -C/--create` — `-d` yalnızca DROP/CREATE DATABASE için, veri arşivdeki DB adına (orbit_dev) yüklenir; test adlı `-d` kapıyı geçiriyordu | db | kapatıldı 2026-10-17 (K1) | 7eac6fc · fd64a65 | k1 | **evet** (Yüksek) | A |
| BL-237 | claude (db-guard) | Orta (db delta 5 D5-4; önceden var): başlatıcı listesi allowlist'ti — `powershell -Command`, `eval`, `pnpm exec`, `watch` arkasındaki psql geçiyordu; artık yalnızca metin geçiren baş komutlar serbest (fail-closed) | db | kapatıldı 2026-10-17 (K1) | 7eac6fc · fd64a65 | k1 | **evet** (Orta) | A |
| BL-238 | claude (db-guard) | Orta (db delta 6 D6-4; önceden var — yanlış pozitif): ad/küme kuralları ham metni tarıyordu — commit mesajındaki `createuser`/`DROP DATABASE orbit_dev`/`ALTER SYSTEM`/`pg_ctl` metni commit'i engelliyordu (K1'in kendi commit'i dahil); artık segmentler + mesaj dışı gövdeler, mesajdaki `"$(…)"` ikamesi taranır | db | kapatıldı 2026-10-17 (K1) | fd64a65 | k1 | **evet** (Orta) | A |
| BL-239 | claude (file-guard, commit-guard) | Yüksek (sec delta 6 S6-2; önceden var): çift tırnaklı ikamenin içi yalnızca db-guard'da açılıyordu — `echo "$(cat .env)"`, `X="$(grep … .env)" pnpm …`, PS `"$(Get-Content .env)"` sır okuması ve `"$(git -C . commit …)"` derin denetimden kaçıyordu | sec | kapatıldı 2026-10-17 (K1) | 7eac6fc · 3d64fd1 · 6b313c2 | k1 | **evet** (sec) | A |
| BL-240 | claude (_shell, commit-guard) | Orta (sec delta 7 Y7-a; önceden var — S12 yeni yüzey): `gitCommand` → `stripRedirections` TIRNAKLARI ÇÖZÜLMÜŞ token üzerinde — `git commit -m "feat: x" -m "<b>" -n`'de `<b>` yönlendirme sanılıp atılıyor, `-n` mesaj sayılıyor, no-verify geçiyor | sec | açık · K2 | — | k1 | **evet** (sec) | A |
| BL-241 | claude (_shell, PowerShell) | Orta (sec delta 7 Y7-b; önceden var — S12 yeni yüzey): `tokenize(ps)` tırnak dışı backtick'i düz karakter sayıyor — `` -m "feat: x" -m `"z -n `` biçiminde `-n` gizleniyor (`` `' `` de) | sec | açık · K2 | — | k1 | **evet** (sec) | A |
| BL-242 | claude (_targets, file-guard) | Orta (sec delta 7 Y7-c; önceden var — S12 yeni yüzey): `<>` (oku-yaz) yönlendirmesi yazma hedefi sayılmıyor — `echo x 1<>packages/db/migrations/0001_x.sql` kilitli migration'ı kesmeden ezer | sec | açık · K2 | — | k1 | **evet** (sec) | A |
| BL-243 | claude (settings, file-guard) | HIGH (sec; K1 sonrası canlı test, kullanıcı; OWASP A01/A08, CWE-693/863): korunan yolların (hook kodu, settings, check/kapı betikleri, `.git/`, `.mcp.json`) tek koruması hook `ask` — izin moduna bağlı; `Write .claude/hooks/x.tmp` sorusuz oluştu → Claude kendi kapılarını sessizce gevşetebilirdi; `k1-hooks.mjs` yalnızca hook kararını ölçtüğü için yakalamadı. K1.1: `permissions.ask` eklendi (Accept edits'te soruyor) ama auto mod canlı testinde ne hook `ask` ne `permissions.ask` sordu → B: kapı kilidi — kilit kapalıyken korunan yollara yazma file-guard `deny` (her modda), kilidi yalnızca kullanıcı TTY'den açar (`scripts/gate-unlock.mjs`, ≤ 15 dk); kilit betiği/işareti her zaman `deny`; delta 3–4: literal `cd` zinciri (eski kural taban + alt dizi çözümleri, karşılaştırmalı test), tespit katmanı (kilit satırı, korunan yol / kilitli migration değişikliği uyarısı, commit engeli) — kapanış canlı testi (kilit kapalı, Accept edits + auto, 6 / 6 engel, soru yok) | sec | kapatıldı 2026-10-17 (K1.1) | 19f5b9b | k1.1 | **evet** (sec) | A |
| BL-244 | claude (file-guard, db-guard) | Orta (sec; K1.1 auto mod canlı testi, kullanıcı): hook `ask` auto modda soru çıkarmıyor (BL-243 kanıtı) → kalan `ask` kararları auto modda fiilen `allow`: file-guard repo dışı yazma, migration dizinine toplu yazma, `cd` sonrası göreli hedef, repo dışı bilinmeyen yazıcı; db-guard `pg_ctl`, `pg_terminate_backend`, görünmeyen/opak SQL (`-f`, `\i`, boru, DO/EXECUTE), psql değişkenleri, VACUUM FULL/CLUSTER/REINDEX, lib.sh PG yardımcıları, Redis betiği | sec | açık · K2 | — | k1.1 | **evet** (Orta, sec) | A |
| BL-245 | claude (tespit katmanı: _lib, stop-gate, session-start, commit-guard) | Orta (sec delta 3 M1–M3, arch delta 3 M1; K1.1 S10/S13 kararıyla K2): tespit katmanının kör noktaları — `.git/` ve gitignore'daki `.mcp.json`, `.claude/settings.local.json` git'e görünmez (belgelendi; mekanizma: işaret dizininde özet); (b) rename'i görmüyor (`diff --cached --name-only` yeni adı verir → `--no-renames`, `porcelainPaths` iki taraf); HEAD taşıma (`git checkout <eski sha>`, `git switch`) korunan yolları kilit öncesine döndürür, (a) HEAD'e göre temiz görür (önceden var) | sec | açık · K2 | — | k1.1 | **evet** (sec) | A |
| BL-246 | claude (file-guard, _targets, _shell) | Orta (sec delta 3 M4, delta 4 M1–M2; K1.1 S13 kararıyla K2): kilit açıkken kilit betiğinin üst klasörüne kopyalama (`rsync src/ scripts/`, `cp -rT`) ve repo içi bilinmeyen yazıcı (`git apply`) `ask` → auto modda kilit betiği ezilebilir; tırnaksız komut ikamesi yazma hedefini düşürüyor (`echo x > $(pwd)/…` hedef üretmez → allow; önceden var); `cd` sonrası `$PWD` ve `~`/değişkenli literal `cd` eski kurala (onay) düşüyor (`cd .claude/hooks && echo x > "$PWD/f"`) | sec | açık · K2 | — | k1.1 | **evet** (sec) | A |
