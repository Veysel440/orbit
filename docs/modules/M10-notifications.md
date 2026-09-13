# M10 — Bildirim ve Bahsetme Motoru (Mention Parsing & Notification Fan-Out Pipeline)

> Paket: `packages/modules/notifications` (comments + watchers + pipeline) · Faz 8 (Faz 9 ile paralel yürütülebilir)
> Tam bölüm (veri modeli, pipeline, edge case'ler, API, test stratejisi, kabul kriterleri, prompt zinciri):
> [docs/plan.md → M10](../plan.md#m10--bildirim-ve-bahsetme-motoru-mention-parsing--notification-fan-out-pipeline)

## Problem
"Beni assign ettiler", "yorumda @mention edildim", "izlediğim issue Done oldu" → in-app,
e-posta, Slack/Teams, push. Alıcı kümesi dinamik (assignee, reporter, watchers, mention,
proje rolü); kullanıcı tercihleri ve sessiz saatler var; 10 dakikada 30 düzenleme tek e-posta
olmalı (digest/coalesce); alıcı issue'yu göremiyorsa bildirim gitmemeli.

## Tasarım kararı
- **Rich text = TipTap/ProseMirror JSON; mention = node** (`{type:'mention', attrs:{id, label}}`).
  Parsing düz metin regex'i değil, AST gezisi → yanlış pozitif yok. Markdown girdisi
  (API) için `@[Ad](user:uuid)` sözdizimi → aynı node'a normalize edilir.
- **Notification scheme (Jira):** event tipi → alıcı kuralları (`assignee`, `reporter`,
  `watchers`, `mentioned`, `project_role:X`, `group:Y`, `user:Z`). Tenant varsayılanı + proje
  override.
- **Üç aşamalı pipeline:** `resolve` (alıcıları hesapla, dedupe, actor'ü çıkar, **yetki
  filtresi**) → `deliver` (kanal başına job) → `render/send`. Her aşama BullMQ, idempotency
  key = `notif:<event_id>:<user_id>:<channel>`.
- **Coalescing:** kullanıcı+issue başına 2 dk pencere (BullMQ delayed job, jobId sabit);
  e-posta tek gövdede "3 değişiklik". In-app anlık.
- **Watchers** ayrı tablo; otomatik watch (oluşturan, yorum yapan, mention edilen — tercih).

## Veri modeli
_Plan aşamasında doldurulur (`/plan-module notifications`)._

## Pipeline
_Plan aşamasında doldurulur._

## Edge case'ler
_Plan aşamasında doldurulur._

## API
_Plan aşamasında doldurulur._

## Test stratejisi
_Plan aşamasında doldurulur._

## Kabul kriterleri
- [ ] Yetki filtresi olmadan hiçbir alıcıya bildirim gitmiyor (integration test + security review)
- [ ] Coalesce: 2 dk içinde 10 düzenleme → 1 e-posta, "10 changes" gövdesi
- [ ] Idempotency: event replay'inde duplicate yok
- [ ] Unsubscribe tek tık, imza doğrulamalı

## Durum
Henüz başlanmadı.
