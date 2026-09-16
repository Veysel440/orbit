---
name: algorithm
description: Projeye özel bir algoritmayı (rank, issue anahtarı, workflow, link grafiği, JQL, rate limit, cursor, sprint metrikleri, bildirim dedup) katalogdaki karara göre spec → ADR → saf implementasyon → property/yarış testi → ölçüm sırasıyla uygular. "/algorithm <ad>", "algoritma yaz", "sıralama nasıl yapalım", "rate limit ekle", "cursor pagination", "JQL", "workflow motoru", "döngü tespiti" ifadelerinde kullan; katalogda olmayan bir algoritma için önce katalog maddesi yazdırır.
---
Algoritma: $ARGUMENTS (katalog kodu `A1`…`A9` ya da ad; boşsa katalog tablosunu göster ve sor)

Katalog: `.claude/skills/algorithm/references/catalog.md` — önce ilgili maddeyi **tamamen** oku. Karar orada; burada yeniden tartışma. Katalogda yoksa: aynı biçimde (Problem → Karar → Neden → Yerleşim → Şema → Kenarlar → Test → Ölçüm) bir madde taslağı yaz, en az iki alternatifi trade-off'uyla karşılaştır, kullanıcı onaylayınca kataloğa ekle, sonra devam.

## Akış
1. **Bağlam**: hangi modül/milestone (`docs/modules/README.md`), ilgili ADR'ler, `packages/core/src/algo/` altında mevcut çekirdekler, `contracts`'ta ilgili tipler. Katalogdaki "Yerleşim"e göre dosya yollarını netleştir.
2. **ADR taslağı**: `docs/adr/000N-<slug>.md` — katalog maddesini ADR biçimine çevir (Bağlam, Karar, Alternatifler ve neden reddedildi, Sonuçlar, Ölçüm planı). Kod yazmadan **onay iste**.
3. **Saf çekirdek**: `packages/core/src/algo/<ad>.ts` (genel) ya da modül `domain/`: I/O yok, `Clock`/`IdGen` port, `Result` döner, girdi sınırları (boyut/derinlik) fonksiyonun içinde. `architect-reviewer` katman kurallarına uyar.
4. **Adaptör** (varsa): Redis Lua (`infrastructure/redis-*.ts`, `EVALSHA` + yükleme), SQL (`infrastructure/`, parametreli, `db.tenant()`), migration `/new-migration` ile (index'ler katalogdaki gibi; `db-specialist` görüşü).
5. **Test** — `test-architect` çağır; katalogdaki "Test" satırı zorunlu asgari: property (fast-check), yarış (`Promise.allSettled`), kenarlar, kötü niyetli girdi (JQL/cursor için injection/kurcalama korpusu). Saf çekirdek testi `test/unit`, adaptör `test/integration`.
6. **Ölçüm** — `db-specialist`: katalogdaki "Ölçüm" satırı; ölçek seed'i, p50/p95/p99, ≥ 3 koşu; sonucu ADR "Ölçüm" bölümüne ve varsa modül README'ye yaz. Eşik yok, rapor var.
7. **Denetim** — `security-auditor` (özellikle A5 JQL, A6 rate limit, A7 cursor: injection, fail-open/closed, HMAC) + `architect-reviewer`.
8. **Kapanış** — ADR "Durum: uygulandı", katalog maddesine "ADR-00NN, sürüm" notu, `commit-crafter` ile `feat(<kapsam>): <ad> …` (ADR ayrı `docs(adr)` commit'i, koddan önce).

## Kurallar
- Kütüphane kararı katalogda yazıyorsa ona uy (Chevrotain, Rocicorp algoritması); yazmıyorsa **önce saf implementasyon**, kütüphane yalnızca gerekçeyle (boyut, bakım, lisans).
- Kopyalanan referans implementasyon varsa (ör. fractional indexing) lisansı ve kaynağı dosya başına yorum olarak yaz; byte-for-byte uyumluluğu test et.
- Algoritma girdisi her zaman `tenantId` ile anahtarlanır (Redis anahtarı, index, cursor).
- "Şimdilik basit yapalım" ile katalogdan sapma yok; sapma gerekiyorsa ADR'de yazılır ve onay ister.
- Bir tur = bir algoritma. İkisini aynı turda yapma.
