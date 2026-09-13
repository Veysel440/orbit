# M8 — Zaman Takibi, Raporlama ve Analitik (Time-Series Engine, Burndown & CFD)

> Paketler: `packages/modules/worklog`, `packages/modules/reporting` · Faz 9 (Faz 8 ile paralel yürütülebilir)
> Tam bölüm (veri modeli, snapshot bakımı, burndown/CFD/velocity/cycle-time algoritmaları, edge case'ler,
> API, test stratejisi, kabul kriterleri, prompt zinciri):
> [docs/plan.md → M8](../plan.md#m8--zaman-takibi-raporlama-ve-analitik-time-series-engine-burndown--cfd)

## Problem
Worklog (kim, ne zaman, kaç saat), tahmin (original/remaining), sprint yönetimi ve
zaman bazlı raporlar: burndown (kalan iş vs zaman), velocity, CFD (her gün her durumda kaç iş),
cycle/lead time, control chart. Bu raporlar "o gün ne durumdaydı" bilgisine ihtiyaç duyar —
mevcut durumdan türetilemez.

## Tasarım kararı
- **Günlük snapshot tablosu** (`issue_daily_snapshots`) + **event-driven artımlı güncelleme.**
  Her issue için her gün bir satır (status, category, points, remaining, sprint). Gece job'u
  eksik günleri doldurur; gün içi event'ler bugünün satırını günceller. CFD/burndown =
  bu tablo üzerinde GROUP BY.
  Alternatif: M9 history'den her seferinde yeniden hesaplamak (doğru ama pahalı) — küçük
  tenantlarda fallback ve snapshot doğrulaması için kullanılır.
- **TimescaleDB** (hypertable + continuous aggregate) v2'de aynı tabloya takılır; şema değişmez.
- **Sprint scope değişikliği** için `sprint_issues` tablosunda `added_at/removed_at` — burndown'da
  "scope change" çizgisi ve velocity'de "committed vs completed" bunu ister.
- Worklog'lar ayrı tablo; `remaining_estimate` otomatik düşer (config: manuel/otomatik).

## Veri modeli
_Plan aşamasında doldurulur (`/plan-module reporting`, `/plan-module worklog`)._

## Algoritmalar
_Plan aşamasında doldurulur._

## Edge case'ler
_Plan aşamasında doldurulur._

## API
_Plan aşamasında doldurulur._

## Test stratejisi
_Plan aşamasında doldurulur._

## Kabul kriterleri
- [ ] Sprint burndown gerçek Jira çıktısıyla aynı mantıkta (scope change çizgili)
- [ ] CFD 1 yıl aralık, 50k issue'da < 500ms
- [ ] Snapshot ↔ history tutarlılık job'u sapma bildiriyor
- [ ] Worklog toplamları denormalize alanla tutarlı (property test)

## Durum
Henüz başlanmadı.
