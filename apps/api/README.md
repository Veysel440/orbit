# @orbit/api

Fastify 5 HTTP API — composition root. İş kuralı içermez; plugin'leri ve modül router'larını bağlar.

```
src/
├── server.ts             # giriş: config → pino → db (orbit_app) → identity → buildApp → listen; SIGINT/SIGTERM ile kapanış
├── app.ts                # buildApp(): error-mapper → cookie → authenticate (onRequest) → tenantContext (preHandler) → modül router'ları
├── config.ts             # zod env: DATABASE_URL, AUTH_SECRET, AUTH_DEV_LOGIN, OIDC_*, WEB_URL, TRUST_PROXY, SESSION_* (.env kökten)
├── identity.ts           # wireIdentity(config): openid-client adaptörü, JWE flow çerezi, oturum politikası → @orbit/identity
├── plugins/
│   ├── error-mapper.ts   # AppError → HTTP (404/401/403/422/409/500); JSON 404; requestId
│   ├── authenticate.ts   # çerez/Bearer → request.auth; route config.auth: public | authenticated | member; CSRF başlığı; 401 + çerez temizleme
│   └── tenant-context.ts # member seviyesi: request.auth → request.ctx (askıda → 403, tenant silik → 403)
├── routes/health.ts      # GET /health (public, DB'siz)
└── cli/                  # uygulama rolüyle: seed.ts (pnpm db:seed), tenant.ts (pnpm tenant:create / tenant:provision)
```

- `pnpm --filter @orbit/api dev` → http://localhost:4000/health · identity uçları: `docs/modules/M7-identity.plan.md` §9
- Yerel giriş: `.env` `AUTH_DEV_LOGIN=true` → `pnpm db:seed` → `POST /auth/dev/login {"tenant":"acme","email":"alice@acme.test"}`
  (yanıt `Set-Cookie: orbit_sid=…`; sonraki isteklerde çerez + mutasyonlarda `X-Requested-With: orbit`)
- Test: `pnpm --filter @orbit/api test` (unit; in-memory identity ile pipeline) · `test:int` (gerçek Postgres `orbit_test_api`)
- Her yanıt `x-request-id` (uuidv7) taşır; auth/me/token yanıtları `Cache-Control: no-store`.
- Hata gövdesi: `{ "error": { "code", "message", "details?", "requestId" } }` — durum kodu tablosu: `docs/api/README.md`
