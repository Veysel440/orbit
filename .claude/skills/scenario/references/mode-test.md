# Mod: test — Given/When/Then senaryoları + CSV matris

Amaç: geliştiricinin doğrudan `*.test.ts` dosyasına çevirebileceği, katmanı ve beklenen sonucu belirli senaryolar. Belirsizlik bırakan senaryo işe yaramaz; "muhtemelen 403" yazma, kaynağa bak ve kesin yaz. Kesin yazamıyorsan `GAP`.

## Çıktı 1: `docs/scenarios/<hedef>/test.md`

Bölümler, bu sırayla:

```markdown
# <Hedef> — test senaryoları
Kaynaklar: <okunan plan/ADR/contracts dosyaları, kısa liste>
Evren: references/universe.md (acme / globex / nova)

## Mutlu yol
## Yetki reddi
## Tenant izolasyonu
## Zaman ve sıra (event, cache, session süresi)
## Kenar değerler ve kısıtlar (unique, FK, CASCADE, slug, uzunluk)
## İdempotans ve tekrar
## Bozulma (Redis kapalı, DB tx çakışması, consumer gecikmesi)
## GAP listesi
## Kapsam özeti (tablo: senaryo sayısı / KAPSANIYOR / EKSİK TEST / PLANLANAN)
```

Her bölümde en az iki, en fazla on senaryo. Bir bölüm gerçekten boşsa "Bu hedef için geçerli değil: <sebep>" yaz, uydurma.

## Senaryo biçimi

```markdown
### SCN-authz-T-014 — Viewer kendi yorumunu siler, başkasınınkini silemez
Katman: domain (evaluate) + HTTP
Kaynak: M7-authz.plan.md §6.4 (own kuralı), PERMISSIONS.comment.delete_own / comment.delete_all
Durum: KAPSANIYOR (packages/modules/authz/test/unit/domain.test.ts, matrix satır 88–89)

Given  Deniz (acme, Viewers) ORB projesinde; Default scheme Viewers'a comment.delete_own verir, comment.delete_all vermez
  And  Deniz'in yazdığı bir yorum ve Bob'un yazdığı bir yorum var
When   Deniz kendi yorumunu silmeyi dener
Then   Decision = allow, reason = own
When   Deniz Bob'un yorumunu silmeyi dener
Then   Decision = deny, reason = grant-missing (HTTP: 403, body error.code = "forbidden")
```

Kurallar:
- `Given` satırında aktörün tenant'ı ve rolü **her zaman** yazılır; evrenden gelir.
- `Then` kesin: HTTP kodu + hata kodu, domain'de `Decision` ve `reason`, event'te event adı + payload alanları, DB'de satır durumu.
- Bir senaryoda tek bir davranış. "ve ayrıca" ile büyümeye başlıyorsa böl.
- Negatif senaryoda aktör her zaman "haklı gibi görünen" biridir: süresi yeni dolmuş session, kaldırılmış ama çerezi hâlâ tarayıcıda olan Gökhan, aynı e-posta ama başka tenant'taki alice@globex.test.

## Zaman ve sıra bölümü — event-driven sistem için özel

Bu bölüm Orbit için en değerli olan. Her hedef için şu üç kalıbı mutlaka dene:

1. **Değişiklik → cache → istek**: rol grant'i değişti, `authz.changed` yayınlandı, consumer henüz işlemedi, aynı anda istek geldi. Beklenen: en fazla 1 s eski karar (plan §7.5), sonrası yeni. Test: relay + runner gerçek, `Clock` ile ölçüm.
2. **Kaldırma → dolaşan çerez**: `tenant_member.removed` sonrası Gökhan'ın session'ı; `authenticate` hangi noktada reddeder (session purge job mu, anlık kontrol mü — ADR-0005'e bak, tahmin etme).
3. **Çift yayın**: aynı event iki kez relay edildi (leader değişimi). Consumer idempotent mi; `referential-cleanup` ikinci kez çalışınca ne olur.

## Çıktı 2: `docs/scenarios/<hedef>/matrix.csv`

Mevcut matris CSV'sinin sütunlarını **aynen** kullan (`references/anchoring.md` → matris yeri; başlık satırını oku). Sütunları bilmeden CSV yazma. Yeni satırlar mevcut runner'a Edit aracıyla (dosya sonuna) eklenebilmeli — kabukla (`cat >>`) yazma bash-nudge'da engelli. Mevcut matriste zaten olan kombinasyonu tekrar yazma; matrise `Grep` at.

Matris satırı ile `test.md` senaryosu birbirine `SCN-...` ID'siyle bağlanır: CSV'de bir `scenario_id` sütunu yoksa ekleme, onun yerine `test.md`'de "matrix satır N" referansı ver.

## Katman seçimi

| Davranış | Katman |
|---|---|
| Saf karar (izin var/yok, own, scope) | domain — `evaluate()` unit, ms altı |
| DB'ye dokunan karar (üyelik, grup, scheme yükleme) | application — integration, gerçek Postgres |
| HTTP kodu, çerez, hata gövdesi | HTTP — `app.inject` |
| Event yayını, invalidation, cleanup | worker — integration, gerçek Redis |
| "Başka tenant göremez" | RLS — `db.tenant()` ile doğrudan sorgu; HTTP 404 yetmez, RLS seviyesinde de test et |

Tenant izolasyonu senaryoları **iki katmanda** yazılır: HTTP (404/403) ve RLS (satır dönmez). HTTP tek başına yetmez; RLS bypass'ı yalnızca DB katmanında yakalanır.

## Kapsam özeti

Dosyanın sonunda:

```markdown
## Kapsam özeti
| Bölüm | Senaryo | KAPSANIYOR | EKSİK TEST | PLANLANAN | GAP |
|---|---|---|---|---|---|
| Mutlu yol | 6 | 6 | 0 | 0 | 0 |
...
| Toplam | 41 | 29 | 8 | 3 | 1 |
```

`EKSİK TEST` satırları için tek satır öneri: hangi dosyaya, hangi katmanda.
