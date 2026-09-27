import { ConflictError, NotFoundError, ValidationError, isUuid } from '@orbit/core';
import {
  AssignSchemeInput,
  InitProjectInput,
  ProjectIdOrKeySchema,
  SetRoleActorsInput,
  UuidSchema,
  parseOrThrow,
  type ProjectRoleActorsDto,
  type ProjectSchemeDto,
  type RoleActor,
} from '@orbit/contracts';

import { assertAssignmentLimit } from '../domain/scheme.js';
import {
  inTx,
  type AuthzCtx,
  type AuthzDeps,
  type AuthzLoadCtx,
  type CommandCtx,
} from './context.js';
import type { DecisionApi } from './decision.js';
import { publishAuthzChanged } from './events.js';
import { requireScheme } from './schemes.commands.js';

export interface ProjectAuthzApi {
  /**
   * http `:projectIdOrKey` → id: uuid ise olduğu gibi (varlık kontrolü yok — K8), değilse
   * `ProjectsReadPort.findByKey` (yoksa 404). Yetki denetimi yapmaz; "önce yetki" sırası BL-101'de.
   */
  resolveProjectId(ctx: AuthzLoadCtx, idOrKey: string): Promise<string>;
  /** `{ schemeId, inherited }` — satır yoksa tenant varsayılanı (`inherited: true`). Yetki: `project.browse` (aktör projeyi göremiyorsa 404). */
  getScheme(ctx: CommandCtx, projectId: string): Promise<ProjectSchemeDto>;
  assignScheme(
    ctx: CommandCtx,
    projectId: string,
    input: AssignSchemeInput,
  ): Promise<ProjectSchemeDto>;
  /** Yetki: `project.browse` (denetim application'da — başka modül doğrudan çağırsa da aktör listesi sızmaz). */
  listRoleActors(ctx: CommandCtx, projectId: string): Promise<ProjectRoleActorsDto[]>;
  /** Replace semantiği; `project.admin` ∨ tenant admin. */
  setRoleActors(
    ctx: CommandCtx,
    projectId: string,
    roleId: string,
    input: SetRoleActorsInput,
  ): Promise<{ added: RoleActor[]; removed: RoleActor[] }>;
  /**
   * M1 `createProject` içinden AYNI tx'te (ADR-0004 karar 5, K1/K12): o anki varsayılan scheme'i AÇIKÇA atar
   * (varsayılanı değiştirmek yalnızca yeni projeleri etkiler — Jira semantiği) + creator'ı (ve farklıysa lead'i)
   * `Administrators` aktörü yapar. Yetki denetimi çağıran modülde.
   */
  initProject(
    ctx: CommandCtx,
    input: InitProjectInput,
  ): Promise<{ schemeId: string; adminUserIds: string[] }>;
}

const actorKey = (actor: RoleActor): string => `${actor.type}:${actor.id}`;

/** user → tenant üyesi (herhangi bir durum), group → bu tenant'ta var; aksi halde 422 (path `actors`). */
export async function assertActorsExist(
  deps: Pick<AuthzDeps, 'identity'>,
  ctx: AuthzCtx,
  actors: readonly RoleActor[],
  path = 'actors',
): Promise<void> {
  const missing: string[] = [];
  for (const actor of actors) {
    const exists =
      actor.type === 'user'
        ? (await deps.identity.getMembership(ctx.tx, actor.id)) !== null
        : await deps.identity.groupExists(ctx.tx, actor.id);
    if (!exists) missing.push(`${actor.type}:${actor.id}`);
  }
  if (missing.length > 0) {
    throw new ValidationError('Bilinmeyen aktör', [
      { path, message: `Bu tenant'ta bulunamadı: ${missing.join(', ')}`, code: 'not_found' },
    ]);
  }
}

export function createProjectAuthzApi(deps: AuthzDeps, decisions: DecisionApi): ProjectAuthzApi {
  const { repo } = deps;

  async function resolveScheme(ctx: AuthzCtx, projectId: string): Promise<ProjectSchemeDto> {
    const assignment = await repo.assignments.get(ctx, projectId);
    if (assignment) return { schemeId: assignment.schemeId, inherited: false };
    const fallback = await repo.schemes.findDefault(ctx);
    if (!fallback) {
      throw new ConflictError(
        'Tenant için varsayılan scheme yok; önce tenant:provision çalıştırın',
        {
          details: { reason: 'NO_DEFAULT_SCHEME' },
        },
      );
    }
    return { schemeId: fallback.id, inherited: true };
  }

  return {
    async resolveProjectId(ctx, rawIdOrKey) {
      // route dışı çağıran (M1 modülü, CLI) da korunur: NUL'lu anahtar port'a (Postgres) ulaşmaz (A6a review)
      const idOrKey = parseOrThrow(ProjectIdOrKeySchema, rawIdOrKey, 'Geçersiz proje anahtarı');
      if (isUuid(idOrKey)) return idOrKey.toLowerCase();
      const project = await inTx(ctx, (txCtx) => deps.projects.findByKey(txCtx.tx, idOrKey));
      if (!project) throw new NotFoundError('Project not found');
      return project.id;
    },

    async getScheme(ctx, rawProjectId) {
      const projectId = parseOrThrow(UuidSchema, rawProjectId, 'Geçersiz proje id');
      await decisions.assert(ctx, ctx.actor, 'project.browse', { projectId });
      return resolveScheme(ctx, projectId);
    },

    async assignScheme(ctx, rawProjectId, rawInput) {
      await decisions.assertTenantAdmin(ctx, ctx.actor);
      const projectId = parseOrThrow(UuidSchema, rawProjectId, 'Geçersiz proje id');
      const input = parseOrThrow(AssignSchemeInput, rawInput);
      const previous = await repo.assignments.get(ctx, projectId);
      if (input.schemeId === null) {
        if (previous) await repo.assignments.delete(ctx, projectId);
      } else {
        const scheme = await requireScheme(deps, ctx, input.schemeId);
        if (previous?.schemeId === scheme.id) return { schemeId: scheme.id, inherited: false };
        // BG-30: yalnızca yeni atama tavana sayılır; var olanın taşınması serbest
        if (!previous) assertAssignmentLimit(await repo.assignments.count(ctx));
        await repo.assignments.upsert(ctx, {
          projectId,
          schemeId: scheme.id,
          assignedBy: ctx.actor.userId,
          at: deps.clock.now(),
        });
      }
      if ((previous?.schemeId ?? null) !== input.schemeId) {
        await publishAuthzChanged(
          deps,
          ctx,
          { type: 'project_authz', id: projectId },
          {
            kind: 'project_scheme.assigned',
            projectId,
            schemeId: input.schemeId,
            previousSchemeId: previous?.schemeId ?? null,
          },
          { projectIds: [projectId], browse: true },
        );
      }
      return resolveScheme(ctx, projectId);
    },

    async listRoleActors(ctx, rawProjectId) {
      const projectId = parseOrThrow(UuidSchema, rawProjectId, 'Geçersiz proje id');
      await decisions.assert(ctx, ctx.actor, 'project.browse', { projectId });
      const [roles, rows] = await Promise.all([
        repo.roles.list(ctx),
        repo.roleActors.listForProject(ctx, projectId),
      ]);
      // tek geçişte rol → aktörler (roller × aktörler süzmesi yerine)
      const byRole = new Map<string, RoleActor[]>();
      for (const row of rows) {
        const list = byRole.get(row.roleId) ?? [];
        list.push({ type: row.type, id: row.id });
        byRole.set(row.roleId, list);
      }
      return roles.map((role) => ({
        roleId: role.id,
        name: role.name,
        builtinKey: role.builtinKey,
        actors: byRole.get(role.id) ?? [],
      }));
    },

    async setRoleActors(ctx, rawProjectId, rawRoleId, rawInput) {
      const projectId = parseOrThrow(UuidSchema, rawProjectId, 'Geçersiz proje id');
      const roleId = parseOrThrow(UuidSchema, rawRoleId, 'Geçersiz rol id');
      const input = parseOrThrow(SetRoleActorsInput, rawInput);
      if (!(await decisions.isTenantAdmin(ctx, ctx.actor))) {
        await decisions.assert(ctx, ctx.actor, 'project.admin', { projectId });
      }
      const role = await repo.roles.findById(ctx, roleId);
      if (!role) throw new NotFoundError('Role not found');

      const desired = new Map<string, RoleActor>();
      for (const actor of input.actors) desired.set(actorKey(actor), actor);
      const current = await repo.roleActors.listForProjectRole(ctx, projectId, roleId);
      const currentKeys = new Set(current.map(actorKey));
      const added = [...desired.values()].filter((actor) => !currentKeys.has(actorKey(actor)));
      const removed = current.filter((actor) => !desired.has(actorKey(actor)));
      if (added.length === 0 && removed.length === 0) return { added: [], removed: [] };
      // aktör kimlikleri identity'ye karşı doğrulanır (security review M2): kullanıcı bu tenant'ın üyesi olmalı
      // (invited dahil — davet akışı, plan §6.3), grup bu tenant'ta var olmalı. Çapraz tenant / bilinmeyen id → 422.
      await assertActorsExist(deps, ctx, added);

      if (removed.length > 0) await repo.roleActors.deleteMany(ctx, projectId, roleId, removed);
      if (added.length > 0) {
        await repo.roleActors.insertMany(ctx, projectId, roleId, added, ctx.actor.userId);
      }
      // değişen KULLANICI aktörlerinin browse girdisi de u gen'i taşır → userIds; gruplar için p+b yeter
      const userIds = [...added, ...removed]
        .filter((actor) => actor.type === 'user')
        .map((actor) => actor.id);
      await publishAuthzChanged(
        deps,
        ctx,
        { type: 'project_authz', id: projectId },
        { kind: 'role_actors.replaced', projectId, roleId, added, removed },
        {
          projectIds: [projectId],
          browse: true,
          ...(userIds.length > 0 ? { userIds: [...new Set(userIds)] } : {}),
        },
      );
      return { added, removed };
    },

    async initProject(ctx, rawInput) {
      const input = parseOrThrow(InitProjectInput, rawInput);
      const scheme = await repo.schemes.findDefault(ctx);
      if (!scheme) {
        throw new ConflictError(
          'Tenant için varsayılan scheme yok; önce tenant:provision çalıştırın',
          {
            details: { reason: 'NO_DEFAULT_SCHEME' },
          },
        );
      }
      const adminRole = await repo.roles.findBuiltin(ctx, 'admin');
      if (!adminRole) {
        throw new ConflictError(
          'Yerleşik Administrators rolü yok; önce tenant:provision çalıştırın',
          {
            details: { reason: 'NO_BUILTIN_ROLE' },
          },
        );
      }
      const now = deps.clock.now();
      await repo.assignments.upsert(ctx, {
        projectId: input.projectId,
        schemeId: scheme.id,
        assignedBy: ctx.actor.userId,
        at: now,
      });
      const adminUserIds = [...new Set([input.creatorId, ...(input.leadId ? [input.leadId] : [])])];
      await repo.roleActors.insertMany(
        ctx,
        input.projectId,
        adminRole.id,
        adminUserIds.map((id) => ({ type: 'user' as const, id })),
        ctx.actor.userId,
      );
      await publishAuthzChanged(
        deps,
        ctx,
        { type: 'project_authz', id: input.projectId },
        {
          kind: 'project.initialized',
          projectId: input.projectId,
          schemeId: scheme.id,
          adminUserIds,
        },
        { projectIds: [input.projectId], browse: true, userIds: adminUserIds },
      );
      return { schemeId: scheme.id, adminUserIds };
    },
  };
}
