# Modül spesifikasyonları

Her modülün spesifikasyonu bu klasörde `M<N>-<ad>.md` olarak durur; `/plan-module <ad>`
komutu bu dosyadan `M<N>-<ad>.plan.md` üretir. Plan dosyaları oturumlar arası hafızadır
(bkz. [plan.md](../plan.md) Bölüm 5.7).

| Modül | Dosya | Paket(ler) | Faz |
|---|---|---|---|
| M1 Dinamik Şema ve Esnek Veri Modeli | [M1-fields.md](./M1-fields.md) | `fields`, `issues`, `projects` | 2 |
| M2 İş Akışları ve Durum Yönetimi (FSM) | [M2-workflow.md](./M2-workflow.md) | `workflow` | 4 |
| M3 Tahta Sıralaması ve Gerçek Zamanlı Senkronizasyon | [M3-board.md](./M3-board.md) | `boards`, `realtime` | 5 |
| M4 Arama / Sorgulama Motoru (JQL AST Compiler) | [M4-jql.md](./M4-jql.md) | `search` | 6 |
| M5 Git, CI/CD ve Entegrasyon Katmanı | [M5-integrations.md](./M5-integrations.md) | `integrations` | 10 |
| M6 Hiyerarşi, Bağımlılıklar ve İlişki Ağacı | [M6-hierarchy.md](./M6-hierarchy.md) | `hierarchy` | 7 |
| M7 Güvenlik, İzinler ve Çoklu Kiracılık | [M7-authz.md](./M7-authz.md) | `identity`, `authz` | 1 |
| M8 Zaman Takibi, Raporlama ve Analitik | [M8-reporting.md](./M8-reporting.md) | `worklog`, `reporting` | 9 |
| M9 Denetim İzi ve Değişiklik Günlüğü | [M9-audit.md](./M9-audit.md) | `audit` | 3 |
| M10 Bildirim ve Bahsetme Motoru | [M10-notifications.md](./M10-notifications.md) | `notifications` | 8 |

## Modül iç yapısı (her `packages/modules/<name>` için standart)

```
<name>/
├── src/
│   ├── index.ts            # PUBLIC API — dışarıya sadece bu açılır
│   ├── domain/             # entity, value object, domain event, saf iş kuralı (DB bilmez)
│   ├── application/        # command/query handler'lar, use-case'ler
│   ├── infrastructure/     # repository (Drizzle), dış servis adaptörleri
│   ├── http/               # Fastify route + zod şemaları
│   └── events/             # bu modülün yayınladığı/dinlediği event handler'lar
├── test/
│   ├── unit/
│   └── integration/        # testcontainers ile gerçek Postgres
└── README.md               # modülün 1 sayfalık özeti
```

Kurallar:
- Paket adı `@orbit/<name>`; diğer modüller yalnızca `@orbit/<name>` (yani `src/index.ts`)
  üzerinden import eder. `@orbit/<name>/src/...` import'u ESLint ile yasaklıdır.
- `domain/` katmanı `@orbit/core` dışında hiçbir şeye bağımlı değildir.
- Yan etkiler yalnızca `events/` altındaki consumer'larda (bkz. [ADR-0003](../adr/0003-outbox-events.md)).
