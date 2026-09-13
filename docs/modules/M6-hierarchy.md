# M6 — Hiyerarşi, Bağımlılıklar ve İlişki Ağacı (Closure Table & DAG Dependency Engine)

> Paket: `packages/modules/hierarchy` · Faz 7 (Faz 6 ile paralel yürütülebilir)
> Tam bölüm (veri modeli, hiyerarşi/rollup/DAG algoritmaları, edge case'ler, API, test stratejisi,
> kabul kriterleri, prompt zinciri): [docs/plan.md → M6](../plan.md#m6--hiyerarşi-bağımlılıklar-ve-i̇lişki-ağacı-closure-table--dag-dependency-engine)

## Problem
Epic → Story → Sub-task ağacı (Azure'da 4-5 seviye, konfigüre edilebilir); "epic'in tüm
alt işleri" ve "tamamlanma %'si" hızlı hesaplanmalı. Ayrıca `blocks / is blocked by` gibi
bağımlılıklar döngü oluşturmamalı; kritik yol ve "bloklanmış" işaretleri çıkarılmalı.

## Tasarım kararı
- **Hiyerarşi için Closure Table.** Her (ata, torun, derinlik) çifti saklanır. "Tüm torunlar"
  tek `WHERE ancestor_id = ?`; "yol" tek `WHERE descendant_id = ? ORDER BY depth`. Yazma
  maliyeti O(derinlik × alt ağaç) ama ağaçlar sığ (≤5) → kabul edilebilir.
  Alternatifler: `ltree` (Postgres extension; move işleminde path rewrite, index iyi ama
  UUID path'ler uzun), recursive CTE only (basit ama her okumada gezme), nested sets
  (insert pahalı). Closure + `parent_id` sütunu (M1'de) ikisinin en iyisi.
- **Bağımlılıklar için ayrı `issue_links` + DAG kontrolü.** Sadece "yönlü ve kısıtlı" link
  tipleri (blocks) için döngü kontrolü; `relates to` gibi simetrik tipler serbest.
- **Rollup'lar (story points toplamı, done %'si) event ile materialize edilir**
  (`issue_rollups`), okuma anlık. Küçük tenantlarda CTE ile hesaplamak da yeter — config.

## Veri modeli
_Plan aşamasında doldurulur (`/plan-module hierarchy`)._

## Algoritmalar
_Plan aşamasında doldurulur._

## Edge case'ler
_Plan aşamasında doldurulur._

## API
_Plan aşamasında doldurulur._

## Test stratejisi
_Plan aşamasında doldurulur._

## Kabul kriterleri
- [ ] Closure tablosu her zaman parent_id ile tutarlı (property test + gece cron doğrulama job'u)
- [ ] Döngülü blocks link'i eklenemiyor, hata mesajı yolu gösteriyor
- [ ] Epic ilerleme çubuğu rollup'tan geliyor, tek sorgu
- [ ] JQL: `parent = X`, `childrenOf(X)`, `blocked = true` çalışıyor (M4 ile)

## Durum
Henüz başlanmadı.
