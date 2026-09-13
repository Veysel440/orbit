# M4 — Arama, Sorgulama ve Filtreleme Motoru (JQL/WIQL AST Compiler & Search Engine)

> Paket: `packages/modules/search` · Faz 6 (M9 `WAS`/`CHANGED` için önkoşul)
> Tam bölüm (grammar, AST ve pipeline, field registry, operatör→SQL tablosu, pagination, autocomplete,
> kaydedilmiş filtreler, edge case'ler, test stratejisi, kabul kriterleri, prompt zinciri):
> [docs/plan.md → M4](../plan.md#m4--arama-sorgulama-ve-filtreleme-motoru-jqlwiql-ast-compiler--search-engine)

## Problem
Kullanıcı `project = ORB AND assignee = currentUser() AND "Story Points" > 5 ORDER BY created DESC`
yazar; bu güvenli, parametreli, tenant+yetki filtreli SQL'e dönmeli. Özel alanlar, fonksiyonlar,
tarih aritmetiği, tarihsel operatörler (`WAS`, `CHANGED`) ve autocomplete desteklenmeli.

## Tasarım kararı
- **Klasik compiler pipeline:** Lexer → Parser (recursive descent / Pratt) → AST → Semantic
  analyzer (alan çözümleme, tip kontrolü, operatör uyumu) → Planner (hangi kaynak: Postgres /
  OpenSearch) → SQL builder (Kysely/Drizzle ile **yalnızca bind parametreleri**).
- **Field registry** tek doğruluk kaynağı: sistem alanları (sütun) + özel alanlar (M1
  `field_definitions`) runtime'da birleşir; her alan `{type, sqlExpr, allowedOps, sortable}` taşır.
- **Her sorguya zorunlu enjeksiyon:** `tenant_id = ?` ve `project_id IN (browse yetkili projeler)`.
  Bu, AST'ye değil, compiler'ın son aşamasına eklenir; kullanıcı atlatamaz.
- MVP'de Postgres yeter (FTS `tsvector` + GIN, JSONB, issue_field_index). OpenSearch v2'de,
  aynı AST'den ikinci backend olarak üretilir (`~` ve büyük tenantlar için).
- `WAS`/`CHANGED` → M9 `issue_history_items` üzerinde `EXISTS` alt sorgusu.

## Grammar (EBNF)
_Plan aşamasında doldurulur (`/plan-module search`)._

## AST ve pipeline
_Plan aşamasında doldurulur._

## Edge case'ler
_Plan aşamasında doldurulur._

## API
_Plan aşamasında doldurulur._

## Test stratejisi
_Plan aşamasında doldurulur._

## Kabul kriterleri
- [ ] String interpolation ile SQL üreten satır YOK (grep + security-reviewer)
- [ ] Tenant ve proje yetki filtresi her sorguda (integration test)
- [ ] `WAS`/`CHANGED` M9 ile çalışıyor
- [ ] Autocomplete 3 bağlamda (alan/operatör/değer) doğru öneri
- [ ] 200k issue'da p95 < 100ms (tipik sorgular)

## Durum
Henüz başlanmadı.
