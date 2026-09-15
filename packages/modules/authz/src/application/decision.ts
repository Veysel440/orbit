import { ForbiddenError, NotFoundError } from '@orbit/core';
import {
  ActorSchema,
  AuthzScopeSchema,
  PermissionSchema,
  parseOrThrow,
  scopeCovers,
  type Actor,
  type AuthzScope,
  type BrowsableProjectsDto,
  type Decision,
  type EffectivePermissionDto,
  type Permission,
} from '@orbit/contracts';
import { z } from 'zod';

import { effectivePermissionKinds, evaluate } from '../domain/effective.js';
import type { AuthzCtx, AuthzDeps } from './context.js';
import type { EffectiveLoader } from './effective-loader.js';

/**
 * Nokta kararları (plan §7.2). Girdiler zod ile doğrulanır (modüller arası çağrıda da — ilke #6),
 * etkin kurallar loader'dan (cache), karar `evaluate()` (saf). Karar fonksiyonları FIRLATMAZ (assert hariç).
 */
export interface DecisionApi {
  can(ctx: AuthzCtx, actor: Actor, permission: Permission, scope: AuthzScope): Promise<boolean>;
  canAny(
    ctx: AuthzCtx,
    actor: Actor,
    permissions: readonly Permission[],
    scope: AuthzScope,
  ): Promise<boolean>;
  explain(
    ctx: AuthzCtx,
    actor: Actor,
    permission: Permission,
    scope: AuthzScope,
  ): Promise<Decision>;
  /**
   * Red: `permission === 'project.browse'` ∨ aktör projeyi göremiyor → `NotFoundError` (varlık sızdırmamak);
   * görüyor ama izni yok → `ForbiddenError { details: { permission, projectId } }`. `hideAsNotFound:false` → her red 403.
   */
  assert(ctx: AuthzCtx, actor: Actor, permission: Permission, scope: AuthzScope): Promise<void>;
  /** Üyelik + bayrak (identity port'undan TAZE okunur; komutlar nadirdir) + API token'da `admin` scope. */
  isTenantAdmin(ctx: AuthzCtx, actor: Actor): Promise<boolean>;
  assertTenantAdmin(ctx: AuthzCtx, actor: Actor): Promise<void>;
  effectivePermissions(
    ctx: AuthzCtx,
    actor: Actor,
    projectId: string,
  ): Promise<EffectivePermissionDto[]>;
  browsableProjects(ctx: AuthzCtx, actor: Actor): Promise<BrowsableProjectsDto>;
}

const PermissionList = z.array(PermissionSchema).min(1).max(10);

export function createDecisionApi(deps: AuthzDeps, loader: EffectiveLoader): DecisionApi {
  const explain: DecisionApi['explain'] = async (ctx, rawActor, rawPermission, rawScope) => {
    const actor = parseOrThrow(ActorSchema, rawActor, 'Geçersiz aktör');
    const permission = parseOrThrow(PermissionSchema, rawPermission, 'Bilinmeyen izin');
    const scope = parseOrThrow(AuthzScopeSchema, rawScope, 'Geçersiz yetki kapsamı');
    const eff = await loader.load(ctx, actor.userId, scope.projectId);
    return evaluate(eff, actor, permission, scope);
  };

  const can: DecisionApi['can'] = async (ctx, actor, permission, scope) =>
    (await explain(ctx, actor, permission, scope)).allowed;

  const isTenantAdmin: DecisionApi['isTenantAdmin'] = async (ctx, rawActor) => {
    const actor = parseOrThrow(ActorSchema, rawActor, 'Geçersiz aktör');
    const membership = await deps.identity.getMembership(ctx.tx, actor.userId);
    if (!membership || membership.status !== 'active' || !membership.isTenantAdmin) return false;
    return actor.tokenScopes === undefined || scopeCovers(actor.tokenScopes, 'admin');
  };

  return {
    explain,
    can,
    async canAny(ctx, actor, rawPermissions, scope) {
      const permissions = parseOrThrow(PermissionList, rawPermissions, 'Geçersiz izin listesi');
      for (const permission of permissions) {
        if (await can(ctx, actor, permission, scope)) return true;
      }
      return false;
    },
    async assert(ctx, actor, permission, scope) {
      const decision = await explain(ctx, actor, permission, scope);
      if (decision.allowed) return;
      const hide =
        deps.options.hideAsNotFound &&
        (permission === 'project.browse' || !(await can(ctx, actor, 'project.browse', scope)));
      if (hide) throw new NotFoundError('Project not found');
      throw new ForbiddenError('Missing permission', {
        details: { permission, projectId: scope.projectId, reason: decision.reason },
      });
    },
    isTenantAdmin,
    async assertTenantAdmin(ctx, actor) {
      if (!(await isTenantAdmin(ctx, actor))) {
        throw new ForbiddenError('Tenant yöneticisi yetkisi gerekir', {
          details: { reason: 'TENANT_ADMIN_REQUIRED' },
        });
      }
    },
    async effectivePermissions(ctx, rawActor, rawProjectId) {
      const actor = parseOrThrow(ActorSchema, rawActor, 'Geçersiz aktör');
      const projectId = parseOrThrow(z.uuid(), rawProjectId, 'Geçersiz proje id');
      const eff = await loader.load(ctx, actor.userId, projectId);
      // projeyi göremeyen aktöre scheme yapılandırması (hangi izinlerde dinamik grant var) sızmasın: boş liste
      if (!evaluate(eff, actor, 'project.browse', { projectId }).allowed) return [];
      return effectivePermissionKinds(eff, actor);
    },
    async browsableProjects(ctx, rawActor) {
      const actor = parseOrThrow(ActorSchema, rawActor, 'Geçersiz aktör');
      return loader.loadBrowsable(ctx, actor.userId);
    },
  };
}
