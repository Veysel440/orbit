# M9 — Denetim İzi ve Değişiklik Günlüğü (Audit Trail & Field-Level Diff Engine)

> Paket: `packages/modules/audit` · Faz 3 (M4 `WAS/CHANGED`, M8 cycle-time ve M10 "ne değişti" için önkoşul)
> Tam bölüm (veri modeli, diff motoru, yazma noktası, kullanım noktaları, edge case'ler, API, test
> stratejisi, kabul kriterleri, prompt zinciri):
> [docs/plan.md → M9](../plan.md#m9--denetim-i̇zi-ve-değişiklik-günlüğü-audit-trail--field-level-diff-engine)

## Problem
Her issue değişikliği (kim, ne zaman, hangi alan, eskiden→yeniye) kalıcı olmalı: activity
feed, JQL `WAS/CHANGED`, cycle-time, "kim değiştirdi" soruları. Ayrıca yönetim işlemleri
(izin değişti, kullanıcı silindi) için tenant-seviyesi değiştirilemez audit log.

## Tasarım kararı
- **İki ayrı kayıt:** `issue_history` (kullanıcıya görünen changelog, Jira modeli:
  group + items) ve `audit_log` (güvenlik/uyum, tüm modüller, append-only, hash zincirli).
- **Diff uygulama katmanında** üretilir (actor, request id, transition bağlamı orada
  bilinir). DB trigger'ı sadece "güvenlik ağı" olarak `issues` tablosunda ham
  before/after JSON'unu yakalar (opsiyonel, ağır tenantlarda kapatılır).
- **Tüm değişiklikler tek yerden:** `issues` modülü her save'de `diff(before, after)` çıkarır,
  `issue.updated` event'ine `changes[]` koyar; audit consumer'ı bunu `issue_history`'ye yazar.
  Böylece history yazımı senkron değil ama aynı outbox garantisiyle **en az bir kez** olur.
  Alternatif: history'yi aynı transaction'da yazmak (daha basit, daha güçlü tutarlılık) —
  MVP'de **aynı transaction** öner; event yine yayınlanır. (Karar: aynı tx — JQL `WAS`
  hemen tutarlı olmalı.)
- **Display değerleri saklanır** (`from_display`, `to_display`): kullanıcı silinse, option
  arşivlense bile geçmiş okunabilir kalır.

## Veri modeli
_Plan aşamasında doldurulur (`/plan-module audit`)._

## Diff motoru
_Plan aşamasında doldurulur._

## Edge case'ler
_Plan aşamasında doldurulur._

## API
_Plan aşamasında doldurulur._

## Test stratejisi
_Plan aşamasında doldurulur._

## Kabul kriterleri
- [ ] Replay invariant'ı property testi yeşil
- [ ] Activity feed 10k item'lı issue'da cursor ile < 50ms
- [ ] audit_log uygulama kullanıcısı tarafından değiştirilemez (DB izni testi)
- [ ] Hash zinciri doğrulama job'u çalışıyor, kırılma simülasyonunda alarm

## Durum
Henüz başlanmadı.
