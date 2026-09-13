# M5 — Git, CI/CD ve Entegrasyon Katmanı (Webhook Ingestion & VCS Aggregator)

> Paket: `packages/modules/integrations` · Faz 10
> Tam bölüm (veri modeli, akışlar, provider adapter arayüzü, edge case'ler, API, test stratejisi,
> kabul kriterleri, prompt zinciri): [docs/plan.md → M5](../plan.md#m5--git-cicd-ve-entegrasyon-katmanı-webhook-ingestion--vcs-aggregator)

## Problem
Issue'da "hangi branch, hangi PR, hangi build" görünmeli (Jira dev panel). Commit mesajındaki
`ORB-123 #done #time 2h` gibi "smart commit"ler işlenmeli. Gelen webhook'lar güvenilir,
idempotent, tekrar oynatılabilir olmalı. Dışa da webhook atabilmeliyiz.

## Tasarım kararı
- **Ingest → Normalize → Process** üç aşama. Ham payload önce DB'ye yazılır (`webhook_deliveries`),
  sonra job olarak işlenir. HTTP handler 200 dönmek dışında iş yapmaz (sağlayıcı timeout'ları kısa).
- **Provider adapter arayüzü:** GitHub, GitLab, Bitbucket, Azure Repos aynı `NormalizedEvent`
  tipini üretir.
- **Issue key eşleştirme** regex: `\b([A-Z][A-Z0-9]+-\d+)\b` — commit mesajı, branch adı, PR başlığı/gövdesi.
- **Smart commit** komutları: `#comment <text>`, `#time <duration>`, `#<transition-name>`;
  yalnızca commit author'u tenant'ta eşleşen kullanıcıysa çalışır.
- **Giden webhook'lar:** abonelik (event tipi + JQL filtresi + URL + secret), HMAC-SHA256
  imza, exponential backoff, ölü mektup, teslimat günlüğü.

## Veri modeli
_Plan aşamasında doldurulur (`/plan-module integrations`)._

## Akışlar
_Plan aşamasında doldurulur._

## Provider adapter arayüzü
_Plan aşamasında doldurulur._

## Edge case'ler
_Plan aşamasında doldurulur._

## API
_Plan aşamasında doldurulur._

## Test stratejisi
_Plan aşamasında doldurulur._

## Kabul kriterleri
- [ ] Webhook handler p99 < 100ms (sadece INSERT + enqueue)
- [ ] GitHub push ile `ORB-12 #done` commit'i issue'yu Done'a taşıyor (integration test)
- [ ] Dev panel endpoint'i tek sorguda (N+1 yok)
- [ ] Giden webhook imzası alıcı tarafta doğrulanabiliyor (doküman + örnek kod)

## Durum
Henüz başlanmadı.
