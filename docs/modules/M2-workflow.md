# M2 — İş Akışları ve Durum Yönetimi (Finite State Machine & Workflow Engine)

> Paket: `packages/modules/workflow` · Faz 4
> Tam bölüm (veri modeli, motor algoritması, registry, edge case'ler, API, test stratejisi, kabul
> kriterleri, prompt zinciri): [docs/plan.md → M2](../plan.md#m2--i̇ş-akışları-ve-durum-yönetimi-finite-state-machine--workflow-engine)

## Problem
Her proje/issue tipi farklı durumlar ve geçişler ister. Geçişlerin koşulu (kim yapabilir),
doğrulayıcısı (hangi alanlar dolu olmalı) ve son işlemleri (assignee'yi değiştir, resolution
set et, webhook at) olmalı. Workflow değişince mevcut issue'lar bozulmamalı.

## Tasarım kararı
- Workflow **versiyonlanır ve yayınlandıktan sonra immutable**. Issue `workflow_version_id`
  taşır. Yeni versiyon yayınlanınca "status mapping" ile migration job'u çalışır.
- Koşul/validator/post-function'lar **JSON DSL** ile tanımlanır, kodda **registry** ile
  genişletilir (plugin noktası). XState gibi kütüphane yerine kendi hafif motorumuz: durum
  DB'de, kütüphane makine tanımını runtime'da üretemez.
- Status'ler **kategori** taşır (`TODO | IN_PROGRESS | DONE`) → tahta sütunları, raporlar ve
  `resolved_at` bu kategoriye bakar.

## Veri modeli
_Plan aşamasında doldurulur (`/plan-module workflow`)._

## Motor algoritması
_Plan aşamasında doldurulur._

## Edge case'ler
_Plan aşamasında doldurulur._

## API
_Plan aşamasında doldurulur._

## Test stratejisi
_Plan aşamasında doldurulur._

## Kabul kriterleri
- [ ] Varsayılan workflow seed'i (To Do → In Progress → In Review → Done) her yeni projede
- [ ] Koşul/validator/post-function registry'sine yeni tip eklemek tek dosya
- [ ] Workflow yayınlama migration'ı 10k issue'yu 1 dk altında taşıyor
- [ ] `resolved_at` DONE kategorisiyle tutarlı (property test)

## Durum
Henüz başlanmadı.
