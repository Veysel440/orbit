import { NotFoundError, UnauthorizedError, isUuid } from '@orbit/core';
import { parseOrThrow, type RateLimitRouteConfig, type RequestContext } from '@orbit/contracts';
import type { DbConnection, TenantTx } from '@orbit/db';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { commandCtx, type CommandCtx } from '../application/context.js';
import type { AuthzModule } from '../index.js';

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

const RoleIdParams = z.object({ roleId: z.uuid() }).strict();
const SchemeIdParams = z.object({ schemeId: z.uuid() }).strict();
const GrantParams = z.object({ schemeId: z.uuid(), grantId: z.uuid() }).strict();
const ProjectParams = z.object({ projectIdOrKey: z.string().min(1).max(100) }).strict();
const ProjectRoleParams = ProjectParams.extend({ roleId: z.uuid() }).strict();
/** Rate limit etiketi (ADR-0006 §3) — yetki değil, hız kovası; tenant-admin / project.admin yazma uçları. */
const LIMIT_ADMIN = { config: { rateLimit: 'admin' as const } };

/**
 * authz HTTP uçları (plan §9; OpenAPI tag `authz`). Prefix yok. Tümü `member` seviyesi (identity pipeline'ı
 * `request.ctx`'i doldurur); yetki denetimi application katmanında (tenant admin / project.admin / browse).
 * Her handler kendi `db.tenant(ctx, …)` tx'ini açar; gövde/param zod ile (422); AppError → error-mapper.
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

  /** `:projectIdOrKey`: uuid ise id (varlık kontrolü yok — K8), değilse ProjectsReadPort.findByKey (yoksa 404). */
  const resolveProjectId = async (ctx: CommandCtx, idOrKey: string): Promise<string> => {
    if (isUuid(idOrKey)) return idOrKey;
    const project = await authz.deps.projects.findByKey(ctx.tx, idOrKey);
    if (!project) throw new NotFoundError('Project not found');
    return project.id;
  };

  await app.register(async (scope) => {
    scope.addHook('onSend', async (_request, reply) => {
      reply.header('cache-control', 'no-store');
    });

    // ---------- katalog ----------
    scope.get('/permissions', async (request) =>
      withCtx(request, async () => ({ permissions: authz.catalog })),
    );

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
    scope.put('/permission-schemes/:schemeId/grants', LIMIT_ADMIN, async (request) => {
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
    scope.put('/projects/:projectIdOrKey/roles/:roleId/actors', LIMIT_ADMIN, async (request) => {
      const { projectIdOrKey, roleId } = parseOrThrow(ProjectRoleParams, request.params);
      return withCtx(request, async (ctx) => {
        const projectId = await resolveProjectId(ctx, projectIdOrKey);
        return authz.projectAuthz.setRoleActors(ctx, projectId, roleId, request.body as never);
      });
    });
    scope.get('/projects/:projectIdOrKey/permissions/me', async (request) => {
      const { projectIdOrKey } = parseOrThrow(ProjectParams, request.params);
      return withCtx(request, async (ctx) => {
        const projectId = await resolveProjectId(ctx, projectIdOrKey);
        return { permissions: await authz.effectivePermissions(ctx, ctx.actor, projectId) };
      });
    });

    // ---------- me ----------
    scope.get('/me/browsable-projects', async (request) =>
      withCtx(request, (ctx) => authz.browsableProjects(ctx, ctx.actor)),
    );
  });
}
