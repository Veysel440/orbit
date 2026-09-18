# CBM graf yolu — ortak protokol (codebase-memory-mcp)

`architect-reviewer`, `security-auditor`, `db-specialist` ve `/review` için tek kaynak. Ajan
prompt'larındaki kısa kurallar buradan türetilir; Cypher şablonları bu indeks üzerinde
çalıştırılıp doğrulanmıştır (2026-09-18 · 3121 düğüm / 11191 kenar). Sayısal "bugünkü değer"ler
referans içindir, eşik değildir.

## 0. Ön koşul — her koşuda

1. Proje adı makineye özgüdür (`C-Users-…-orbit` biçiminde): `list_projects` ile al, sabitleme.
2. Oturumda bir kez `get_graph_schema(diagnostics=full)`: etiket/kenar/özellik adlarını doğrula;
   sorguyu ezberden yazma (bkz. §3 tuzaklar).
3. Dokunulan dosyalar için `check_index_coverage(paths=[…])`; `parse_partial`/kapsam dışı dosyada
   graf eksik olabilir → o dosya için Grep.
4. **CBM oturumda yoksa hiçbir adım durmaz.** `mcp__codebase-memory-mcp__*` araçları yoksa, sunucu
   `failed` ise, `list_projects` boş dönerse ya da bir çağrı hata verirse: aynı soruyu Grep/Glob ile
   (ajan tanımındaki Grep listesi) cevapla, raporun "denetlenen" satırına **`graf yok, metin taraması`**
   yaz ve devam et. Kullanıcıya "sunucuyu bağla" diye dönüp bekleme; yeniden bağlama (`/mcp`) onun
   kararıdır, tek satırla not düş. Graf, Grep'in **önüne** gelir, yerine geçmez; yokluğu KAPI
   kararını tek başına değiştirmez (sıfır-kontrol §2 Grep sonuçlarına da uygulanır: filtresiz ve bilinen
   literal ile).

## 1. Soru → araç

| Soru | Araç |
|---|---|
| Katman / modül import bağımlılığı | `query_graph` — `(a:File)-[r:IMPORTS]->(b:Module)`, `file_path`, `r.local_name` |
| Kim çağırıyor / neyi çağırıyor | `trace_path(function_name, direction=inbound\|outbound, depth, include_tests)` — ad çakışırsa `qualified_name` ver |
| Literal: dış paket adı, `Date.now`, `process.env`, SQL parçası, config anahtarı, `x.assert(` | `search_code(pattern, regex=true, path_filter, mode=files\|compact\|full)` |
| Diff'in etkisi: değişen dosya → çağıranlar → modüller | `detect_changes(since=<ref> \| base_branch, scope=impact, direction=inbound, depth=2)` |
| Sembol bul, fan-in/fan-out | `search_graph(name_pattern \| qn_pattern, label, min_degree)` |
| Bir dosyanın bildirimleri | `get_file_outline(file_path)` |
| Genel bakış, hotspot, sınır çağrı sayıları, katmanlar | `get_architecture(aspects=["overview"])` |

## 2. Sıfır-sonuç kuralı — zorunlu

Bir `query_graph` / `search_code` / `trace_path` sorgusu **0 sonuç** verdiğinde "temiz" yazmak için
iki kontrol birlikte geçmelidir:

1. **Pozitif kontrol** — aynı sorgu/desen, filtre kaldırılmış (`path_filter` yok, `WHERE`'in
   daraltan yarısı yok): sonuç **> 0** olmalı → desen çalışıyor.
2. **Filtre kontrolü** — aynı filtre, kesin var olan bir literal/şekil (ör. `^import `,
   `export `): sonuç **> 0** olmalı → filtre çalışıyor.

Biri geçmezse sıfır **rapor edilmez**; sorgu düzeltilir ya da Grep'e düşülür. Rapor satırı:
`0 eşleşme · pozitif kontrol N · filtre kontrolü M` (N ve M sayı). Sayısız "temiz" rapor değildir.

## 3. Şema tuzakları — sessizce 0 üretenler

- `File` düğümünde özellik **`file_path`**; `path` yok → `a.path` null → WHERE hiç eşleşmez, hata vermez.
- `IMPORTS` kenarı **`File → Module`** yönlü; `File → File` kenarı yok. `Module` sayısı `File`
  sayısına eşit (dahili dosya başına 1).
- **Dış paketler düğüm değil**: `drizzle-orm`, `ioredis`, `fastify`, `jose`, `node:*` import'u
  kenar üretmez → literal için `search_code`.
- **Workspace paketleri çözülmüş yol** olarak görünür: `@orbit/db` → `packages/db/src/index.ts`.
  `qualified_name CONTAINS '@orbit/db'` boş döner; `b.file_path STARTS WITH 'packages/db/'` kullan.
- **Port / nesne üzerinden metot çağrısı çözülmez**: `deps.authz.assert(…)`, `ports.repo.x(…)`
  CALLS kenarı üretmez → `trace_path` çağıranları **eksik** gösterir (bugün `assert` inbound = 0,
  oysa `project-authz.commands.ts` `.assert(` çağırıyor). Çağıran sayımında `search_code`
  (`\.(assert|can|canAny)\(`) ile tamamla.
- `Table` düğümleri yalnızca migration SQL'inden (`CREATE TABLE`) gelir; TS tarafındaki
  `schema.users` kullanımı tabloya bağlanmaz → tablo sahipliği için `search_code('schema\.<tablo>\b')`.
- `trace_path` hop mesafesi verir, ara kenarı vermez; zincir için `depth=1` ile adım adım.
  Varsayılan `include_tests=false`. Aynı ada sahip birden çok fonksiyonda `status: ambiguous` →
  `qualified_name` ver.
- Cypher lehçesi dar: WHERE'de yalnızca `özellik <op> literal`; özellik–özellik karşılaştırması,
  `+` birleştirme, `split` **yok** (desteklenen: `coalesce, substring, replace, left, right`).
  Değişken uzunluklu yol (`[:CONTAINS_FOLDER*0..6]`) ve `count/DISTINCT/ORDER BY` var. Bu yüzden
  "farklı modül" sorgusu modül başına literal ile çalıştırılır (§4.3).
- `search_code` satır bazlıdır (Grep gibi); çok satırlı desen (`for … { … await …}`) yakalanmaz.

## 4. Doğrulanmış Cypher / arama şablonları

### 4.1 Domain → db / infrastructure (architect BÖLÜM 1 desen 1)
```cypher
MATCH (a:File)-[r:IMPORTS]->(b:Module)
WHERE a.file_path CONTAINS '/src/domain/'
  AND (b.file_path STARTS WITH 'packages/db/' OR b.file_path CONTAINS '/infrastructure/')
RETURN a.file_path, b.file_path, r.local_name
```
Pozitif kontrol: ikinci `AND` satırını kaldır (bugün 116 kenar). Filtre kontrolü:
`search_code('^import ', regex=true, path_filter='/domain/', mode=files)` (bugün 18 dosya).
Dış paket yarısı: `search_code('drizzle|@orbit/db|ioredis|fastify|jose|openid-client|node:fs',
regex=true, path_filter='/domain/')`.

### 4.2 Application → somut infrastructure (desen 3)
```cypher
MATCH (a:File)-[r:IMPORTS]->(b:Module)
WHERE a.file_path CONTAINS '/src/application/' AND b.file_path CONTAINS '/infrastructure/'
RETURN a.file_path, b.file_path, r.local_name
```
`packages/db/` hedefini de eklersen `TenantTx`/`DbConnection`/`DbExecutor` tip import'ları gelir;
bunlar tx-port tipidir, `r.local_name` ile ayır — bulgu kararı architect'in.

### 4.3 Modül sınırı: `<m>` başka modülün içini import ediyor mu (desen 5) — modül başına
```cypher
MATCH (a:File)-[:IMPORTS]->(b:Module)
WHERE a.file_path STARTS WITH 'packages/modules/<m>/' AND b.file_path STARTS WITH 'packages/modules/'
  AND NOT b.file_path STARTS WITH 'packages/modules/<m>/'
RETURN DISTINCT a.file_path, b.file_path
```
Pozitif kontrol: `NOT` satırını kaldır (authz için bugün 326 kenar / 41 hedef). Diff'teki her
modül için ayrı çalıştır.

### 4.4 `testing/` üretimden import ediliyor mu (desen 7)
```cypher
MATCH (a:File)-[r:IMPORTS]->(b:Module)
WHERE b.file_path CONTAINS '/src/testing/' AND a.file_path CONTAINS '/src/'
  AND NOT a.file_path CONTAINS '/src/testing/'
RETURN DISTINCT a.file_path, b.file_path, r.local_name
```
Pozitif kontrol: `a` koşullarını kaldır (bugün 97 kenar / 18 test dosyası).

### 4.5 Modül klasörü altındaki tüm import'lar (klasör hiyerarşisiyle)
```cypher
MATCH (m:Folder)-[:CONTAINS_FOLDER*0..6]->(:Folder)-[:CONTAINS_FILE]->(a:File)-[:IMPORTS]->(b:Module)
WHERE m.file_path STARTS WITH 'packages/modules/' AND NOT substring(m.file_path, 17) CONTAINS '/'
RETURN m.file_path AS module, count(*) AS n ORDER BY module
```

### 4.6 Çağıran analizi
- Fan-in: `trace_path(function_name=<qn>, direction=inbound, depth=3)`; test dahil için
  `include_tests=true`. Hot path mı tek seferlik mi (db-specialist ilke 3): çağıranlar yalnızca
  `cli/`, `provisioning`, `testing/` ise hot path değildir.
- Port-metot boşluğunu kapat: `search_code('\.(assert|can|canAny|explain)\(', regex=true,
  path_filter='/src/application/', mode=compact)` → fonksiyon başına eşleşen satır.

### 4.7 Diff etkisi (/review adım 1'de)
`detect_changes(since=<base ref>, scope=impact, direction=inbound, depth=2, format=json)` →
`changed_files`, `impacted` (qn, file, hop), `impacted_modules`. Dokunulan dosya listesini ve
etkilenen modülleri ajanlara ver; `.md`/config dosyaları da `changed_files`'ta görünür.

### 4.8 Literal denetimleri (Grep listelerinin search_code karşılığı)
`search_code(pattern, regex=true, path_filter=<dizin parçası>, mode=files)`; `path_filter` tek alt
dize kabul eder (`/domain/`, `apps/`, `/infrastructure/`); test dosyalarını ayıklamak sana kalır
(`file_pattern` ile daraltılabilir). Sıfır için §2 uygulanır.

## 5. Kullanılmayanlar

- **`manage_adr` kullanılmaz.** ADR'ler `docs/adr/`'de yaşar; çıktıdaki `adr_present:false` /
  `adr_hint` yoksayılır, ADR yazmaya yönlendirmez.
- `index_repository`, `delete_project`, `ingest_traces`, `compare_graphs`: ajanlar çağırmaz; indeks
  otomatik yenilenir (`auto_index`/`auto_watch`).
