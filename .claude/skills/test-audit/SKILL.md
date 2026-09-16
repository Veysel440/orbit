---
name: test-audit
description: Bir paketin/modülün tüm kaynak kodunu davranış envanteriyle tarar, kapsanmayan dalları sayısal kapsam aracıyla doğrular, eksikleri test-architect'le yazdırır, yavaş ve flaky testleri bulur. "/test-audit <hedef>", "testleri denetle", "hiçbir şey kaçmasın", "coverage", "kapsam raporu", "hangi testler yavaş", "flaky" ifadelerinde kullan. Tek dosya için /write-tests yeter.
---
Hedef: $ARGUMENTS (paket: `@orbit/authz` ya da yol: `packages/modules/authz`; boşsa tüm `packages/modules/*` + `apps/*`)

## 1. Envanter (kod yazmadan)
- `src/**` dosya, export, satır sayısı; `test/**` dosya ve test sayısı (`vitest run --reporter=json` ile).
- `test-architect`'i **envanter modunda** çağır: davranış tablosu + 11 kategori × katman matrisi, her hücre `KAPSANIYOR`/`EKSİK`/`geçerli değil`. Tabloyu bana göster; onay almadan test yazılmaz.

## 2. Sayısal doğrulama
```
pnpm --filter <paket> exec vitest run --coverage --coverage.reporter=text --coverage.reporter=json-summary
```
`@vitest/coverage-v8` yoksa: `pnpm --filter <paket> add -D @vitest/coverage-v8` (bunu ayrı `build(<paket>): …` commit'i yap). Hedef **%100 değil**; hedef "kapsanmayan her dalın listesi ve gerekçesi". `coverage/` git'e girmez (`.gitignore` kontrol).

Envanterdeki `EKSİK` ile coverage'daki kapsanmayan dalları çaprazla: coverage'ın gördüğü ama envanterin görmediği dal varsa envanter eksiktir → ajanı düzelttir.

## 3. Yaz
Onaydan sonra `test-architect` eksikleri yazar: unit → integration → concurrency → property. Paket başına tek seferde; 40+ yeni test gerekiyorsa iki tura böl ve aralarında koştur.

## 4. Hız ve kararlılık
- `pnpm test` ve `pnpm test:int` öncesi/sonrası süre; en yavaş 5 test dosyası (`--reporter=verbose` ya da `--reporter=json` `duration`).
- 3 s üstü integration testi: seed'i `beforeAll`'a al / sorgu azalt / `it.concurrent`; 500 ms üstü unit dosyası: I/O sızıntısı ara.
- Flaky: `pnpm --filter <paket> test:int -- --sequence.shuffle` 3 kez; bir kez bile kırmızı → flaky, sebebi bulunana kadar "geçti" sayılmaz.
- Unit config'ine sızan DB/Redis bağlantısı varsa integration'a taşı.

## 5. Rapor
```
Hedef: @orbit/authz · src 31 dosya / 74 export · test 9 dosya / 410 unit + 188 int
Envanter: 118 davranış · 96 → 118 kapsanıyor · 22 yeni
Coverage (v8): stmt 94 → 98 · branch 81 → 95 · kapsanmayan: effective-loader.ts:88 (Redis timeout dalı — int'te kapsanıyor, unit'te gerekçeli boş)
Kategoriler: 11/11
Süre: unit 1.7 → 1.9 s · int 7.5 → 8.1 s · en yavaş: authz.test.ts#10 (perf ölçümü, bilinçli)
Shuffle: 3/3 · Flaky: 0
Bulunan bug: — · Açık: permission_grants version sütunu yok (yarış testi yazılamadı)
```
Sonra `commit-crafter` ile `test(<kapsam>): …`; coverage bağımlılığı ayrı `build(...)` commit'i.
