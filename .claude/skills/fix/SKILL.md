---
name: fix
description: Taban denetimi bulgularını (docs/audits/2026-09-baseline.md) kademeli protokolle kapatır — Kademe A (Orta+, tüm güvenlik, migration) bulgu başına kırmızı test + üç ajanlı review + aile başına commit; Kademe B (Düşük hijyen/test/belge) 20–30 bulgu tek tur, tek ajanlı review, tek commit. "/fix <grup|ID listesi>" (ör. "/fix A1", "/fix B1", "/fix BL-11,BL-54"), "düzeltme turu", "bulguları kapat", "audit'i kapat" ifadelerinde kullan.
---
Hedef: $ARGUMENTS — tur adı (`A1`…`A8`, `B1` … — baseline "Önerilen tur sırası") ya da `BL-nn` listesi.

**Tek doğruluk kaynağı** `docs/audits/2026-09-baseline.md` → "Durum tablosu" (kademe, M1 öncesi, kaynak, durum);
kararlar `docs/audits/2026-09/kararlar.md`; bulgunun ayrıntısı (dosya:satır, kanıt, öneri) `docs/audits/2026-09/<tur>.md`.

## 0. Kapsamı çöz (kod yok)

1. Hedefi ID listesine çevir; her ID için durum tablosundan `kademe`, `kaynak`, `durum`, `M1 öncesi` oku,
   ayrıntıyı tur dosyasından al. Kademeyi **tahmin etme** — tablodaki değer geçerli.
2. Dışarıda bırak ve söyle: `kapatıldı`, `ertelendi`, `M1 kabul kriteri`, `öneri: ertele`.
3. `açık · öneri: … (K-nn)` olup `kararlar.md`'de onayı `☐` olan kalem varsa **dur**: kalemleri ve önerileri listele,
   onay iste. Onaysız kararı uygulama.
4. A ve B karışıksa iki ayrı tura böl (önce A). Aynı dosyaya dokunan `M1 öncesi = hayır` bulguları ve açık
   `docs/audits/backlog.md` kalemlerini **izci** adayı olarak listele (tura eklemek kullanıcıya sorulmaz; B turuna
   aynı dosyadaysa eklenir, A turuna eklenmez — A'nın review'unu şişirir).
5. Önceki B turundan kalan `(bu commit)` hash hücrelerini gerçek hash'e çevir (bkz. "Audit güncellemesi").
6. Kısa plan yaz: bulgu → aile (commit kapsamı) → kırmızı test fikri → ölçüm gerekir mi. Tur büyükse (A > 7 bulgu)
   bölmeyi öner.

## Kademe A — Orta+ · tüm güvenlik (`kaynak` ∋ `sec`) · yeni migration içeren

Sıra kullanıcının verdiği gibi; **her bulgu için**:
1. `test-architect` **KIRMIZI** testi yazar — kaynak koda dokunmaz; tur dosyasındaki payload/sink/sınır sayılarını
   brief'e taşı; testin bugün neden kırmızı olduğunu çıktıyla göster.
2. Düzelt (CLAUDE.md sırası: migration → domain → repository → application → http). Migration → `/new-migration`
   akışı (commit'lenmiş migration düzenlenmez).
3. Test yeşil → sonraki bulgu. Test sözleşmeyi yanlış sıkılaştırdıysa testi düzelt ve nedenini raporla.

Tur sonu:
4. `/review staged` — üç ajan paralel (architect-reviewer, security-auditor, db-specialist), CBM graf yolu.
   `KAPI: DURDU` → bulguyu düzelt, ilgili ajanı yeniden çağır.
5. **Ölçüm gerekiyorsa** (index, sorgu planı, RTT, bellek, log maliyeti) `db-specialist` önce/sonra ölçer;
   eşik assert edilmez, sayı raporlanır.
6. Doğrulama: `pnpm typecheck && pnpm lint && pnpm format:check && pnpm test && pnpm test:int` (Docker kapalıysa
   "int koşulmadı" — yeşil sayılmaz). Migration varsa `pnpm db:check-rls` + round-trip.
7. Audit güncellemesi (aşağıda) → **aile başına commit** (`fix(identity): …`, `feat(db): …`; audit kaydı ayrı
   `docs(audit): …`).

## Kademe B — Düşük/MINOR/LOW hijyen · test ekleme · yeniden adlandırma · belge

1. Tur 20–30 bulgu; **dosya/modül konumuna göre** grupla (paket → dosya), grup grup ilerle.
2. **Davranış değişiyorsa** önce test (kırmızı → yeşil); **değişmiyorsa** (yeniden adlandırma, taşıma, ölü kod,
   belge, tip daraltma) typecheck + lint + test yeterli — kırmızı test yazdırma.
3. Review **yalnızca bulgunun ajanıyla**: `kaynak` sütunu `arch` → architect-reviewer, `sec` → security-auditor,
   `db` → db-specialist; `test`/`ana` → değişen dosya DB/integration ise db-specialist, değilse architect-reviewer.
   Birden çok ajana düşüyorsa paralel çağır, her ajana **yalnızca kendi bulgularının diff'ini** ver. `/review`
   SKILL.md adım 1–2 (diff + graf ön haritası) aynen uygulanır; adım 3 bu seçimle daralır.
4. Doğrulama: `pnpm typecheck && pnpm lint && pnpm format:check && pnpm test` (+ integration testine dokunulduysa
   `pnpm test:int`).
5. Audit güncellemesi → **tek commit** (`chore(<kapsam>): …` / `test(<kapsam>): …` / `refactor(<kapsam>): …`;
   audit kaydı aynı commit'e girer).

## Review'dan çıkan yeni bulgu

- **Orta ve üstü** (MAJOR/HIGH/Orta, BLOCKER/CRITICAL) → durum tablosunun sonuna yeni `BL-nn` satırı (sıradaki
  numara; `tur` = bu turun adı, `M1 öncesi`/`kademe` baseline kurallarıyla) + ayrıntısı tur kaydında. Aynı turda
  kapatılabiliyorsa kapat, satır yine açılır (`kapatıldı`).
- **LOW/MINOR/Düşük** → `docs/audits/backlog.md`'ye `BG-nn` satırı (tarih, kaynak, konu, dosya, izci tetikleyicisi);
  **BL satırı açılmaz**. Aynı turda kapatılan LOW'lar yalnızca tur kaydında not edilir.

## Audit güncellemesi (belge kuralı)

- `2026-09-baseline.md`'de yalnızca **hedefli hücre değişikliği**: kapanan satırın `durum` =
  `kapatıldı YYYY-AA-GG (<tur>)` ve `hash`; yeni Orta+ satırı; özet sayımları (kapatıldı / açık / M1 öncesi kalan)
  tek satırlık düzeltme. Başka bölüm yeniden yazılmaz.
- `hash`: **A**'da kod commit'leri önce atılır, audit `docs(audit)` commit'i gerçek hash'leri taşır (G1-a/G2-a
  düzeni). **B**'de audit aynı commit'te olduğu için hücre `(bu commit)` yazılır; bir sonraki `/fix`'in adım 0'ı
  bunları `git log -1 --format=%h -- docs/audits/2026-09/<tur>.md` ile gerçek hash'e çevirir.
- Tur kaydı **ayrı dosya**: `docs/audits/2026-09/<tur>.md` (ör. `a1.md`): kapsam · akış · bulgu → düzeltme →
  kanıt (test) → ölçüm tablosu · review kapıları (ajan, sayılar, karar) · review'da aynı turda kapatılanlar ·
  açılan BL / BG kalemleri · commit'ler. Eski tur dosyaları düzenlenmez (tarihsel).
- Karar uygulandıysa `kararlar.md`'de ilgili satıra "uygulandı (<tur>)" notu.
- Commit öncesi bayt taraması: `packages/core/test/unit/source-hygiene.test.ts` docs'u da tarar — `pnpm test` yeşil
  olmadan belge commit'lenmez.

## Commit serisi için worktree (kural)

- Worktree **her zaman repo dışında** açılır (Temp / scratchpad: `git worktree add <temp>/<tur> <dal>`); repo içinde
  (`.wt/` vb.) açılmaz — `.gitignore`'daki `.wt/` yalnızca eski kalıntıyı gizler.
- `.env` gerekiyorsa **dosya kopyalanmaz**: değerler komutun ortam değişkenleriyle verilir
  (`DATABASE_URL=… REDIS_URL=… pnpm test:int`); worktree'ye sır dosyası yazılmaz.
- commit-crafter worktree commit'ini `git -C <worktree> commit` ile atar; commit-guard hedef index'i hook girdisindeki
  `cwd` + `-C` yollarından çözer (BG-43) — ana index'i stage'leme ya da ayrı secret taraması gerekmez. `cd <wt> &&
  git commit`, `--git-dir`/`--work-tree`, `GIT_DIR`/`GIT_INDEX_FILE` kapıda engelli.

## Durma noktaları

- Commit'i ana ajan atmaz: `commit-crafter` (`/commit`). **Commit'ten önce dur**: özet (kapanan ID'ler, test
  sayıları, review kapıları, ölçümler, açılan BL/BG) + HTTP yüzeyine dokunan bulgular için `pnpm dev`'e karşı curl
  komutları (her biri ayrı ```bash bloğunda, beklenen çıktı yorumla); açık "commit at" bekle.
- Tur bitince bir sonraki tura kendiliğinden geçme; önerilen sıradaki sonraki turu söyle ve dur.
- Sorun 2 denemede çözülmezse dur ve sor. Emin olunmayan tasarım kararı: önce `docs/adr/`, yoksa 2–3 seçenek + öneri.
