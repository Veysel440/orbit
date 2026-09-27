import { UnauthorizedError } from '@orbit/core';
import {
  BULK_BODY_LIMIT_BYTES,
  ProjectIdOrKeySchema,
  UuidSchema,
  parseOrThrow,
  type RateLimitRouteConfig,
  type RequestContext,
} from '@orbit/contracts';
import type { DbConnection, TenantTx } from '@orbit/db';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import {
  authzReadCtx,
  commandCtx,
  type AuthzLoadCtx,
  type AuthzReadCtx,
  type CommandCtx,
} from '../application/context.js';
import type { AuthzModule } from '../module.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** identity pipeline'ı doldurur (apps/api tenant-context plugin'i); şekil @orbit/contracts. */
    ctx?: RequestContext;
  }
  interface FastifyContextConfig {
    /** Rate limit grubu etiketi (ADR-0006 §3; apps/api plugin'i okur). */
    rateLimit?: RateLimitRouteConfig;
  }
}

export interface AuthzRoutesOptions {
  db: DbConnection;
  authz: AuthzModule;
  /** Varsayılan: `request.ctx` (identity plugin'leri). Test: header'dan okuyan fake. */
  getContext?: (request: FastifyRequest) => RequestContext | undefined;
}

const RoleIdParams = z.object({ roleId: UuidSchema }).strict();
const SchemeIdParams = z.object({ schemeId: UuidSchema }).strict();
const GrantParams = z.object({ schemeId: UuidSchema, grantId: UuidSchema }).strict();
/** `ProjectIdOrKeySchema`: kontrol karakteri / eşsiz surrogate yok (`findByKey` → Postgres). */
const ProjectParams = z.object({ projectIdOrKey: ProjectIdOrKeySchema }).strict();
const ProjectRoleParams = ProjectParams.extend({ roleId: UuidSchema }).strict();
/** Rate limit etiketi (ADR-0006 §3) — yetki değil, hız kovası; tenant-admin / project.admin yazma uçları. */
const LIMIT_ADMIN = { config: { rateLimit: 'admin' as const } };
/** Toplu değiştirme uçları (1000 grant / 5000 aktör): global 256 KiB gövde sınırı yerine 512 KiB (BL-140). */
const BULK_ADMIN = { ...LIMIT_ADMIN, bodyLimit: BULK_BODY_LIMIT_BYTES };

/**
 * authz HTTP uçları (plan §9; OpenAPI tag `authz`). Prefix yok. Tümü `member` seviyesi (identity pipeline'ı
 * `request.ctx`'i doldurur); yetki denetimi application katmanında (tenant admin / project.admin / browse).
 * Yazma/listeleme handler'ları kendi `db.tenant(ctx, …)` tx'ini açar; karar okuma uçları (`permissions/me`,
 * `browsable-projects`) tembel bağlamla (tx yalnızca miss'te), `/permissions` (sabit katalog) tx'siz. Gövde/param
 * zod ile (422); AppError → error-mapper.
 */
export async function registerAuthzRoutes(
  app: FastifyInstance,
  options: AuthzRoutesOptions,
): Promise<void> {
  const { db, authz } = options;
  const getContext = options.getContext ?? ((request: FastifyRequest) => request.ctx);

  const withCtx = <T>(
    request: FastifyRequest,
    fn: (ctx: CommandCtx, rc: RequestContext) => Promise<T>,
  ): Promise<T> => {
    const rc = getContext(request);
    if (!rc) throw new UnauthorizedError();
    return db.tenant(rc, (tx: TenantTx) => fn(commandCtx(rc, tx), rc));
  };

  /**
   * Okuma uçları (K-20, BL-144; ADR-0004 "her handler kendi tx'ini açar" istisnası): tx yalnızca cache miss'te,
   * application'ın istediği anda açılır; L1/L2 hit'te hiç açılmaz, L2 yazımı tx commit'lendikten sonra.
   */
  const withReadCtx = <T>(
    request: FastifyRequest,
    fn: (ctx: AuthzReadCtx, rc: RequestContext) => Promise<T>,
  ): Promise<T> => {
    const rc = getContext(request);
    if (!rc) throw new UnauthorizedError();
    return fn(
      authzReadCtx(rc.tenantId, (work) => db.tenant(rc, work)),
      rc,
    );
  };

  const resolveProjectId = (ctx: AuthzLoadCtx, idOrKey: string): Promise<string> =>
    authz.projectAuthz.resolveProjectId(ctx, idOrKey);

  await app.register(async (scope) => {
    scope.addHook('onSend', async (_request, reply) => {
      reply.header('cache-control', 'no-store');
    });

    // ---------- katalog ----------
    // katalog sabit: yalnızca kimlik gerekir, tx/cache yok
    scope.get('/permissions', async (request) => {
      if (!getContext(request)) throw new UnauthorizedError();
      return { permissions: authz.catalog };
    });

    // ---------- roller ----------
    scope.get('/project-roles', async (request) =>
      withCtx(request, (ctx) => authz.roles.list(ctx)),
    );
    scope.post('/project-roles', LIMIT_ADMIN, async (request, reply) => {
      const role = await withCtx(request, (ctx) => authz.roles.create(ctx, request.body as never));
      return reply.code(201).send(role);
    });
    scope.patch('/project-roles/:roleId', LIMIT_ADMIN, async (request) => {
      const { roleId } = parseOrThrow(RoleIdParams, request.params);
      return withCtx(request, (ctx) => authz.roles.update(ctx, roleId, request.body as never));
    });
    scope.delete('/project-roles/:roleId', LIMIT_ADMIN, async (request, reply) => {
      const { roleId } = parseOrThrow(RoleIdParams, request.params);
      await withCtx(request, (ctx) => authz.roles.delete(ctx, roleId));
      return reply.code(204).send();
    });

    // ---------- scheme'ler ----------
    scope.get('/permission-schemes', async (request) =>
      withCtx(request, (ctx) => authz.schemes.list(ctx)),
    );
    scope.post('/permission-schemes', LIMIT_ADMIN, async (request, reply) => {
      const scheme = await withCtx(request, (ctx) =>
        authz.schemes.create(ctx, request.body as never),
      );
      return reply.code(201).send(scheme);
    });
    scope.put('/permission-schemes/default', LIMIT_ADMIN, async (request, reply) => {
      await withCtx(request, (ctx) => authz.schemes.setDefault(ctx, request.body as never));
      return reply.code(204).send();
    });
    scope.get('/permission-schemes/:schemeId', async (request) => {
      const { schemeId } = parseOrThrow(SchemeIdParams, request.params);
      return withCtx(request, (ctx) => authz.schemes.get(ctx, schemeId));
    });
    scope.patch('/permission-schemes/:schemeId', LIMIT_ADMIN, async (request) => {
      const { schemeId } = parseOrThrow(SchemeIdParams, request.params);
      return withCtx(request, (ctx) => authz.schemes.update(ctx, schemeId, request.body as never));
    });
    scope.delete('/permission-schemes/:schemeId', LIMIT_ADMIN, async (request, reply) => {
      const { schemeId } = parseOrThrow(SchemeIdParams, request.params);
      await withCtx(request, (ctx) => authz.schemes.delete(ctx, schemeId));
      return reply.code(204).send();
    });

    // ---------- grant'ler ----------
    scope.post('/permission-schemes/:schemeId/grants', LIMIT_ADMIN, async (request, reply) => {
      const { schemeId } = parseOrThrow(SchemeIdParams, request.params);
      const grant = await withCtx(request, (ctx) =>
        authz.grants.add(ctx, schemeId, request.body as never),
      );
      return reply.code(201).send(grant);
    });
    scope.put('/permission-schemes/:schemeId/grants', BULK_ADMIN, async (request) => {
      const { schemeId } = parseOrThrow(SchemeIdParams, request.params);
      return withCtx(request, (ctx) => authz.grants.replace(ctx, schemeId, request.body as never));
    });
    scope.delete(
      '/permission-schemes/:schemeId/grants/:grantId',
      LIMIT_ADMIN,
      async (request, reply) => {
        const { schemeId, grantId } = parseOrThrow(GrantParams, request.params);
        await withCtx(request, (ctx) => authz.grants.remove(ctx, schemeId, grantId));
        return reply.code(204).send();
      },
    );

    // ---------- proje ----------
    // yetki denetimleri application katmanında (getScheme/listRoleActors: project.browse; assignScheme: tenant admin)
    scope.get('/projects/:projectIdOrKey/permission-scheme', async (request) => {
      const { projectIdOrKey } = parseOrThrow(ProjectParams, request.params);
      return withCtx(request, async (ctx) =>
        authz.projectAuthz.getScheme(ctx, await resolveProjectId(ctx, projectIdOrKey)),
      );
    });
    scope.put('/projects/:projectIdOrKey/permission-scheme', LIMIT_ADMIN, async (request) => {
      const { projectIdOrKey } = parseOrThrow(ProjectParams, request.params);
      return withCtx(request, async (ctx) => {
        // önce yetki, sonra anahtar çözümü: admin olmayan üye bilinmeyen/bilinen anahtarı 404/403 farkından öğrenemez
        await authz.assertTenantAdmin(ctx, ctx.actor);
        const projectId = await resolveProjectId(ctx, projectIdOrKey);
        return authz.projectAuthz.assignScheme(ctx, projectId, request.body as never);
      });
    });
    scope.get('/projects/:projectIdOrKey/roles', async (request) => {
      const { projectIdOrKey } = parseOrThrow(ProjectParams, request.params);
      return withCtx(request, async (ctx) =>
        authz.projectAuthz.listRoleActors(ctx, await resolveProjectId(ctx, projectIdOrKey)),
      );
    });
    scope.put('/projects/:projectIdOrKey/roles/:roleId/actors', BULK_ADMIN, async (request) => {
      const { projectIdOrKey, roleId } = parseOrThrow(ProjectRoleParams, request.params);
      return withCtx(request, async (ctx) => {
        const projectId = await resolveProjectId(ctx, projectIdOrKey);
        return authz.projectAuthz.setRoleActors(ctx, projectId, roleId, request.body as never);
      });
    });
    scope.get('/projects/:projectIdOrKey/permissions/me', async (request) => {
      const { projectIdOrKey } = parseOrThrow(ProjectParams, request.params);
      return withReadCtx(request, async (ctx, rc) => {
        const projectId = await resolveProjectId(ctx, projectIdOrKey);
        return { permissions: await authz.effectivePermissions(ctx, rc.actor, projectId) };
      });
    });

    // ---------- me ----------
    scope.get('/me/browsable-projects', async (request) =>
      withReadCtx(request, (ctx, rc) => authz.browsableProjects(ctx, rc.actor)),
    );
  });
}
