---
name: write-tests
description: Verilen dosya/modül/komut için eksik testleri test-architect alt-ajanıyla yazar — unit, integration (compose Postgres+Redis), concurrency, property; hepsi yeşil ve hızlı. "/write-tests <hedef>", "test yaz", "testini yaz", "bunun testi var mı", "edge case ekle", "yarış testi" ifadelerinde kullan. Tam kapsam denetimi için /test-audit.
---
Hedef: $ARGUMENTS (paket adı, `packages/modules/<m>/src/application/x.ts` gibi yol, ya da "M7-P4'te değişen dosyalar")

## Akış
1. **Hedefi netleştir.** Yol verilmemişse `git diff --name-only` / `git diff --cached --name-only` ile bu turda değişen `src/**` dosyalarını hedef al. Boşsa sor.
2. **Kalıpları yükle.** `.claude/skills/write-tests/references/patterns.md` dosyasını oku ve `test-architect`'e "önce bunu oku" diye ilet.
3. **test-architect alt-ajanını çağır**, ona ver:
   - hedef dosya/dizin listesi
   - ilgili plan (`docs/modules/M<N>-<m>.plan.md`) test planı bölümü ve ADR referansları
   - bu turda bilinen davranış değişiklikleri / plandan sapmalar
   - Docker'ın ayakta olup olmadığı (`docker compose -f infra/docker-compose.yml ps`) — kapalıysa integration yazılır ama "koşulmadı" raporlanır
4. **Envanter tablosunu bana göster** (ajan yazmaya başlamadan önce döner). 20+ eksik davranış varsa onay iste; azsa devam.
5. Ajan testleri yazar, koşturur (`pnpm --filter <paket> test`, `test:int`, `--sequence.shuffle`), raporlar.
6. Ajan **bug** bulduysa: testi kırmızı bırakır, ben sana bildiririm; kodu düzeltmek senin kararın. Düzeltme sonrası testi tekrar koştururum.
7. Yeşilse `commit-crafter` ile `test(<kapsam>): …` commit'i öner (ayrı commit; kod değişikliğiyle karıştırma — bug düzeltmesi varsa `fix(...)` + test aynı commit).

## Kabul ölçütü (raporda hepsi görünmeli)
- Envanter: n davranış, m yeni test, sıfır `EKSİK` kalanı (kalanlar gerekçeli)
- 11 kategori dolu ya da gerekçeli boş
- unit < 500 ms/dosya, integration < 3 s/test; toplam süre önce/sonra
- shuffle 3/3 geçti
- `it.skip` / `it.todo` yok
