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
   - **Bölme:** kırmızı test işi tahmini yüke (vaka sayısı × katman: unit < int < kapılı yarış) göre birden çok
     test-architect'e **dengeli** bölünür; **tek ajana en fazla 2 aile**; aynı dosyaya yazan iki ajan olmaz.
   - **Brief'e yardımcı kataloğu girer:** `write-tests/references/patterns.md` §11 (race-kit `createGate`/`pauseAfter`/
     `untilPaused`/`settledOrLockWait`, `dbInstantOf`, `anyUuid`, `withCanonicalUuidArgs`, kapılı yarış deseni) —
     ajan bunları yeniden yazmaz; yeni ortak yardımcı doğarsa §11'e eklenir.
2. Düzelt (CLAUDE.md sırası: migration → domain → repository → application → http). Migration → `/new-migration`
   akışı (commit'lenmiş migration düzenlenmez).
3. Test yeşil → sonraki bulgu. Test sözleşmeyi yanlış sıkılaştırdıysa testi düzelt ve nedenini raporla.

Tur sonu:
4. `/review staged` — ilk tur üç ajan paralel (architect-reviewer, security-auditor, db-specialist **statik**), CBM
   graf yolu. `KAPI: DURDU` → bulguyu düzelt, **delta review** (`/review` adım 3b: bulgu açan ajan + delta'nın
   dokunduğu alanın ajanı; güvenlik yolu değiştiyse security her zaman).
5. **Ölçüm yalnızca tetikleyiciyle** (`/review` 3a listesi) `db-specialist` önce/sonra ölçer — ölçüm DB'si ve deney
   kaydı kuralları tek yerde: db-specialist Bölüm 3 #7–8. Eşik assert edilmez, sayı raporlanır.
6. Doğrulama: `bash scripts/gate.sh` (`pnpm dev` kapalı; typecheck · lint · format:check · test · test:int ·
   db:check-rls, adım süreleri). Docker kapalıysa int kırmızı — yeşil sayılmaz; orbit_dev'de bekleyen migration varsa
   kapı durur ("elle doğrulamadan önce pnpm db:migrate"). Migration varsa ayrıca round-trip.
7. Audit güncellemesi (aşağıda) → **aile başına commit** (`fix(identity): …`, `feat(db): …`; audit kaydı ayrı
   `docs(audit): …`).

## Kademe B — Düşük/MINOR/LOW hijyen · test ekleme · yeniden adlandırma · belge

1. Tur 20–30 bulgu; **dosya/modül konumuna göre** grupla (paket → dosya), grup grup ilerle.
2. **Davranış değişiyorsa** önce test (kırmızı → yeşil); **değişmiyorsa** (yeniden adlandırma, taşıma, ölü kod,
   belge, tip daraltma) typecheck + lint + test yeterli — kırmızı test yazdırma.
3. Review **yalnızca bulgunun ajanıyla**: `kaynak` sütunu `arch` → architect-reviewer, `sec` → security-auditor,
   `db` → db-specialist; `test`/`ana` → değişen dosya DB/integration ise db-specialist, değilse architect-reviewer.
   Birden çok ajana düşüyorsa paralel çağır, her ajana **yalnızca kendi bulgularının diff'ini** ver. `/review`
   SKILL.md adım 1–2 (diff + graf ön haritası) aynen uygulanır; adım 3 bu seçimle daralır — **ama** diff `/review`
   3b'deki güvenlik yollarından birine dokunuyorsa (liste orada) security-auditor B turunda da koşar.
4. Doğrulama: `bash scripts/gate.sh` (yalnızca docs/** ve *.md değiştiyse `--profile docs` — betik diff'i denetler).
5. Audit güncellemesi → **tek commit** (`chore(<kapsam>): …` / `test(<kapsam>): …` / `refactor(<kapsam>): …`;
   audit kaydı aynı commit'e girer).

## Kapsam freni

- **Turun kendi diff'inden doğan bulgu** (bu turda yazılan/değişen satır) turda kapanır — ertelenmez.
- **Önceden var olan** (HEAD'de de olan) yeni bulgu: Düşük → BG (izci). **Orta+ sayısı 2'yi geçerse DUR ve sor**
  (tura alma / BL açıp sonraki tura bırakma kararı kullanıcının).
- Sonraki turun ölçümü / deneyi bu turda yapılmaz (yalnızca "sonraki tur için not").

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
  açılan BL / BG kalemleri · **Zaman çizelgesi** (faz başı/sonu: plan, ölçüm, kırmızı testler, düzeltme, review,
  kapı, doğrulama — saat ve süre; `.claude/logs/tool-timing.jsonl` en yavaş araç çağrıları) · commit'ler. Eski tur
  dosyaları düzenlenmez (tarihsel).
- Karar uygulandıysa `kararlar.md`'de ilgili satıra "uygulandı (<tur>)" notu.
- Commit öncesi bayt taraması: `packages/core/test/unit/source-hygiene.test.ts` docs'u da tarar — `pnpm test` yeşil
  olmadan belge commit'lenmez.

## Commit serisi için worktree (kural)

- Worktree **her zaman repo dışında** açılır (Temp / scratchpad: `git worktree add <temp>/<tur> <dal>`); repo içinde
  (`.wt/` vb.) açılmaz — `.gitignore`'daki `.wt/` yalnızca eski kalıntıyı gizler.
- `.env` **kopyalanmaz** ve kabukta source edilmez: worktree'de `cd "<wt>" && bash scripts/gate.sh` — kapı `.env`'i
  olmayan worktree'de ana ağacın `.env`'inden yalnızca test:int anahtarlarını (`DATABASE_URL`, `DATABASE_URL_MIGRATOR`,
  `REDIS_URL`) kendisi okur, değerleri basmaz; worktree'ye sır dosyası yazılmaz. Worktree'de
  `test:int` **yalnızca `bash scripts/gate.sh` ile** koşulur — kapılar arası kilit (`orbit-gate-int.lock`) iki ağacın aynı
  `orbit_test_*` DB'lerini FORCE düşürmesini önler; doğrudan `pnpm test:int` / `pnpm --filter … test:int` kilidi tanımaz
  (BG-89). Bu sırada ana ağaçta da int koşturma.
- commit-crafter worktree commit'ini `git -C <worktree> commit` ile atar; commit-guard hedef index'i hook girdisindeki
  `cwd` + `-C` yollarından çözer (BG-43) — ana index'i stage'leme ya da ayrı secret taraması gerekmez. `cd <wt> &&
  git commit`, `--git-dir`/`--work-tree`, `GIT_DIR`/`GIT_INDEX_FILE` kapıda engelli.
- **Yol biçimi (BG-85, K1'de kapandı):** `git -C` yolu `C:/…` biçiminde tercih edilir (MSYS `/c/…` artık çevrilir;
  `$DEĞİŞKEN`'li yol çözülmez → fail-closed engel); `--pathspec-from-file` dosyası **ayrı bir Bash adımında**
  oluşturulur (hook komuttan önce koşar; dosya yoksa engeller). Ara durumların kapısı worktree'de `bash scripts/gate.sh` (orbit_dev denetimleri otomatik ATLANDI).

## Rapor kartı (her aşamanın sonu)

Her aşama (plan, ölçüm, kırmızı testler, düzeltme, review/delta, kapı, commit) kullanıcıya **≤ 25 satırlık kartla** biter;
ayrıntı tur kaydında, kartta yalnızca:

```
H1 · <aşama> — <tamam | DURDU: neden>
Durum: kapanan <ID'ler> · açık kalan <ID'ler> · M1 öncesi kalan N (Δ)
Kapılar: typecheck ✓ · lint ✓ · format ✓ · test ✓ (N) · int ✓ (N + k skip) · rls ✓ · review <ajan: karar> …
Ölçüm: <tek satır sayı; yoksa "—">
Kararlar: S<n> <soru> → öneri <x> (güvenlik etkisi: gevşeme yok | <ne, nasıl kanıtlanır>)
Sıradaki: <tek adım> — <senden beklenen: onay / komut / yok>
```

Kart kararsız aşamada da yazılır (`Kararlar: —`); kart 25 satırı aşıyorsa ayrıntı tur kaydına taşınır.

## Durma noktaları

- Commit'i ana ajan atmaz: `commit-crafter` (`/commit`). **Commit'ten önce dur**: özet (kapanan ID'ler, test
  sayıları, review kapıları, ölçümler, açılan BL/BG, zaman çizelgesi) + elle doğrulama betiği
  `scripts/verify/<tur>.sh` (`lib.sh` ile: `req`/`reqb`/`login`/`js`/`PG`/`check`; temizlik `cleanup` ile kayıtlı;
  `pnpm dev`'e karşı, tek komut `bash scripts/verify/<tur>.sh` ayrı ```bash bloğunda; sonda `N ✅ · M ❌`); açık
  "commit at" bekle.
- Tur bitince bir sonraki tura kendiliğinden geçme; önerilen sıradaki sonraki turu söyle ve dur.
- Sorun 2 denemede çözülmezse dur ve sor. Emin olunmayan tasarım kararı: önce `docs/adr/`, yoksa 2–3 seçenek + öneri.
