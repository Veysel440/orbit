# M1 — Dinamik Şema ve Esnek Veri Modeli (Hybrid JSONB & Schema Validation)

> Paketler: `packages/modules/fields`, `packages/modules/issues`, `packages/modules/projects` · Faz 2
> Tam bölüm (veri modeli, algoritmalar, edge case'ler, API, test stratejisi, kabul kriterleri,
> prompt zinciri): [docs/plan.md → M1](../plan.md#m1--dinamik-şema-ve-esnek-veri-modeli-hybrid-jsonb--schema-validation)

## Problem
Jira'da her issue tipinin farklı alanları var; kullanıcılar runtime'da yeni alan tanımlar.
Her yeni alan için `ALTER TABLE` yapılamaz (multi-tenant, binlerce alan). Ama tamamen şemasız
gidersen filtreleme/sıralama/validasyon çöker.

## Tasarım kararı: Hybrid
- **Sistem alanları** (summary, status, assignee, priority, created…) → gerçek sütunlar. Hızlı,
  index'li, FK'lı.
- **Özel alanlar** → `issues.custom_fields JSONB` (`{ "<field_id>": value }`). Anahtar olarak
  field **id** kullan, ad değil (ad değişebilir).
- **Sık filtrelenen özel alanlar** → `issue_field_index` tablosu (EAV benzeri, sadece
  "indexable=true" işaretli alanlar için). JSONB'den event ile senkron tutulur.
  Alternatif: Postgres *generated column* + expression index — tenant başına alan sayısı azsa yeterli.
- **Validasyon** → alan tanımlarından derlenmiş Zod şeması (tenant+issue_type başına, cache'li).

**Neden EAV değil (Jira'nın yaptığı gibi)?** EAV okumada N join gerektirir, JSONB tek satırda
tüm alanı verir. Neden sadece JSONB değil? Sıralama/aralık sorguları JSONB'de yavaş ve tip
belirsiz. Hybrid ikisini de alır.

## Veri modeli
_Plan aşamasında doldurulur (`/plan-module fields`)._

## Algoritmalar
_Plan aşamasında doldurulur._

## Edge case'ler
_Plan aşamasında doldurulur._

## API yüzeyi
_Plan aşamasında doldurulur._

## Test stratejisi
_Plan aşamasında doldurulur._

## Kabul kriterleri
- [ ] Tenant admin UI olmadan API ile alan tanımlayıp bir issue'ya değer yazabiliyor
- [ ] `GET /issue-types/:id/schema/create` frontend form üretmeye yeten JSON Schema dönüyor
- [ ] 100 paralel issue create → 100 farklı key, boşluk yok
- [ ] Indexable numeric alan üzerinde `ORDER BY` index kullanıyor (EXPLAIN ile doğrulandı)
- [ ] Şema evrimi tablosundaki 8 senaryonun integration testi var

## Durum
Henüz başlanmadı.
