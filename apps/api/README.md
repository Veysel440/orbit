# @orbit/api

Fastify 5 HTTP API — composition root. İş kuralı içermez; plugin'leri ve modül router'larını bağlar.

```
src/
├── server.ts          # giriş: config → buildApp → listen; SIGINT/SIGTERM ile kapanış
├── app.ts             # buildApp(): plugin sırası (error-mapper → [authenticate → tenantContext: Faz 1] → routes)
├── config.ts          # zod ile doğrulanmış env (.env repo kökünden yüklenir)
├── plugins/
│   └── error-mapper.ts   # AppError → HTTP (404/401/403/422/409/500); JSON 404; requestId
└── routes/
    └── health.ts         # GET /health (liveness; DB'siz)
```

- `pnpm --filter @orbit/api dev` → http://localhost:4000/health
- `pnpm --filter @orbit/api test` → `app.inject()` ile HTTP'siz unit testler
- Her yanıt `x-request-id` (uuidv7) taşır; istemci header'ı güvenilmez.
- Hata gövdesi: `{ "error": { "code", "message", "details?", "requestId" } }`
