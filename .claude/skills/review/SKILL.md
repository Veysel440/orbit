---
name: review
description: Değişiklikleri mimari (architect-reviewer), güvenlik ve performans ajanlarıyla paralel inceler; tek rapor verir, düzeltmez. "/review", "/review staged", "/review last", "/review <ref>", "/review arch" (yalnızca mimari), "incele", "review et", "gözden geçir", "mimariye uygun mu" ifadelerinde kullan.
---
Kapsam: $ARGUMENTS (boşsa otomatik; `arch` → yalnızca architect-reviewer)

1. Diff'i belirle:
   - `staged` → `git diff --cached` · `working` → `git diff HEAD` · `last` → `git show HEAD` · `<ref>` → `git diff <ref>...HEAD`
   - Boşsa: stage doluysa `staged`, çalışma ağacı kirliyse `working`, temizse `last`.
   `git diff --stat` ile kapsamı yaz; dokunulan dosya listesini ajanlara ver.
2. **Graf ön haritası** (CBM `codebase-memory-mcp`; protokol: `references/cbm-graph.md`). Sunucu bağlıysa:
   - `list_projects` → proje adı (makineye özgü, sabitleme).
   - `detect_changes(project, since=<diff'in base ref'i>, scope=impact, direction=inbound, depth=2, format=json)` → `changed_files`, `impacted` (qn/file/hop), `impacted_modules`. `last` için `since=HEAD~1`, `<ref>` için `since=<ref>`; `staged`/`working` için `since=HEAD` ve değişen dosyaları adım 1'den al (index auto-refresh; emin değilsen `check_index_coverage(paths=…)`).
   - Ajan prompt'larına ekle: dokunulan dosyalar + etkilenen sembol/modül listesi + proje adı + "Grep'ten önce graf yolu; sıfır sonuç ancak pozitif + filtre kontrolüyle; `manage_adr` yok".
   Sunucu yoksa ya da çağrı hata verirse **hiçbir adım durmaz**: bu adımı atla, dokunulan dosya listesini adım 1'den ver, raporda `graf yok, metin taraması` yaz; ajanlar Grep/Glob yoluyla çalışır.
3. **Ajan seçimi** (`arch` verildiyse yalnızca architect-reviewer):
   - **3a · İlk tur:** `architect-reviewer` + `security-auditor` + `db-specialist` (**statik**: kod/SQL/kilit/migration
     okuması, EXPLAIN yok) **paralel**. db **ölçümü** yalnızca tetikleyici varsa ve ayrı istenir: sıcak yol SQL'i
     (liste/karar/`can()` sorguları, repository'de yeni/değişen sorgu), kilit kodu (`FOR UPDATE/SHARE`, advisory, silme
     sırası), migration, havuz/zaman aşımı (`packages/db/src/{client,tenant}.ts`), authz cache anahtarı / L2 pipeline.
     Ölçüm verisi tur başında bir kez `orbit_test_m_<tur>_<ad>` DB'sinde (ana ajan yaratır/siler) üretilir, review
     turlarında yeniden üretilmez, tur sonunda silinir (db-specialist Bölüm 3 #7; şablon DB H2).
   - **3b · Delta review** (bulgu düzeltmesinden sonra): koşan ajanlar = **bulgu açan ajan(lar)** ∪ **delta'nın dokunduğu
     alanın ajanı** — SQL / repository (`infrastructure/**`) / migration / `packages/db/**` / test altyapısı
     (`**/global-setup.ts`, `packages/db/src/testing/**`, `turbo.json` test görevleri, `scripts/gate.sh` test:int kilidi)
     → db-specialist; contracts /
     port (`application/ports.ts`) / modül sınırı (`src/index.ts`, `module.ts`, modüller arası import) → architect-reviewer;
     **güvenlik yolları** → security-auditor **her zaman** (auth/oturum/token, `packages/modules/authz/**`, tenancy/RLS —
     `packages/db/src/{tenant,rls,client}.ts`, `*.sql`, ham SQL, `apps/api/src/plugins/**`, `.claude/hooks/**`,
     `.claude/settings.json`, `scripts/gate.sh`, `scripts/verify/lib.sh`). Her ajana yalnızca delta hunk'ları + ilk
     turdaki kendi bulguları verilir. (A7b: BL-202'yi delta'daki db yakaladı — alan kuralı bunu korur.)
   - **Deney önbelleği:** db/security deneyi (EXPLAIN, kilit/yarış deneyi, kırmızı kanıt) `.claude/logs/experiments.jsonl`'a
     ilgili dosyaların `git hash-object`'i + `checksums.json` + ortamla (db-specialist Bölüm 3 #8) kaydedilir; hepsi
     aynıysa deney yeniden koşulmaz, kayıt anılır.
4. `CLAUDE.md` "Mimari kurallar" bölümünü oku; üç raporun dışında kalan ihlal varsa kendin ekle. Ajan raporlarında **sıfır-kontrolsüz "temiz"** ya da `graf yok, metin taraması` notu olmadan graf adımı atlanmışsa o maddeyi "doğrulanamadı" say ve raporda belirt (KAPI'yı GEÇ yapmaz).
5. Tek rapor: `BLOCKER/CRITICAL n · MAJOR/HIGH n · MINOR/MEDIUM n · ERTELENDİ n · etki: n dosya → m çağıran (k modül)`; bulgular önem sırasıyla, her biri dosya:satır + öneri; üç ajanın aynı bulgusunu birleştir.
   Ölçek eşlemesi: BLOCKER = CRITICAL = Yüksek · MAJOR = HIGH = Orta · MINOR = MEDIUM/LOW = Düşük.
   Son satır **üç raporun en kötü KAPI kararı**: biri `DURDU`/`GEÇMEZ` ise `KAPI: DURDU (kaynak: <ajan>, n bulgu)`; hepsi geçtiyse `KAPI: GEÇ`. `arch` modunda yalnızca architect'in kararı.
6. **Rapor kartı** (≤ 25 satır, `/fix` SKILL.md "Rapor kartı" biçimi): durum + her ajanın kapısı · S kararları (öneri +
   güvenlik etkisi) · sıradaki adım. Ayrıntılı rapor (adım 5) kartın altında ya da tur kaydında.
7. Düzeltme yapma; `manage_adr` çağırma (ADR'ler `docs/adr/`). Bitir: "Düzeltmemi ister misin? (evet → BLOCKER'lardan başlayıp sırayla, her düzeltme sonrası typecheck+test, sonra commit-crafter)".
