# @orbit/api

Fastify 5 HTTP API — composition root. İş kuralı içermez; plugin'leri ve modül router'larını bağlar.

```
src/
├── server.ts             # giriş: config → pino → db (orbit_app) → identity → redis (fail-fast) → authz → buildApp → listen; SIGINT/SIGTERM
├── app.ts                # buildApp(): error-mapper → cookie → authenticate (onRequest) → tenantContext (preHandler) → identity + authz router'ları
├── config.ts             # zod env: DATABASE_URL, REDIS_URL (zorunlu), AUTH_SECRET, AUTH_DEV_LOGIN, OIDC_*, WEB_URL, TRUST_PROXY, SESSION_*
├── identity.ts           # wireIdentity(config): openid-client adaptörü, JWE flow çerezi, oturum politikası, provisioning = authz → @orbit/identity
├── authz.ts              # createApiRedis (enableOfflineQueue:false, commandTimeout 50 ms) + wireAuthz: identity.readPort + stub projects port → @orbit/authz
├── plugins/
│   ├── error-mapper.ts   # AppError → HTTP (404/401/403/422/409/500); JSON 404; requestId
│   ├── authenticate.ts   # çerez/Bearer → request.auth; route config.auth: public | authenticated | member; CSRF başlığı; 401 + çerez temizleme
│   └── tenant-context.ts # member seviyesi: request.auth → request.ctx (askıda → 403, tenant silik → 403)
├── routes/health.ts      # GET /health (public, DB'siz)
└── cli/                  # uygulama rolüyle: seed.ts (pnpm db:seed), tenant.ts (pnpm tenant:create / tenant:provision — authz varsayılanları aynı tx'te)
```

- `pnpm --filter @orbit/api dev` → http://localhost:4000/health · identity uçları: `docs/modules/M7-identity.plan.md` §9 · authz uçları
  (`/permissions`, `/project-roles`, `/permission-schemes[/default|/:id/grants]`, `/projects/:idOrKey/{permission-scheme,roles,roles/:roleId/actors,permissions/me}`,
  `/me/browsable-projects`): `docs/modules/M7-authz.plan.md` §9, 404/403 politikası `docs/api/README.md`
- Redis (`REDIS_URL`) authz L2 cache'i içindir; erişilemezse kararlar DB'den hesaplanır (WARN, 30 sn seyreltme) — asla deny/fail-open.
- Yerel giriş: `.env` `AUTH_DEV_LOGIN=true` → `pnpm db:seed` → `POST /auth/dev/login {"tenant":"acme","email":"alice@acme.test"}`
  (yanıt `Set-Cookie: orbit_sid=…` + gövdede `csrfToken`; sonraki isteklerde çerez + mutasyonlarda `X-CSRF-Token: <csrfToken>`)
- Test: `pnpm --filter @orbit/api test` (unit; in-memory identity + authz ile pipeline ve authz route'ları) · `test:int` (gerçek Postgres `orbit_test_api`; authz cache in-memory)
- Her yanıt `x-request-id` (uuidv7) taşır; auth/me/token yanıtları `Cache-Control: no-store`.
- Hata gövdesi: `{ "error": { "code", "message", "details?", "requestId" } }` — durum kodu tablosu: `docs/api/README.md`
