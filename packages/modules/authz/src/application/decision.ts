import { ForbiddenError, NotFoundError } from '@orbit/core';
import {
  ActorSchema,
  AuthzScopeSchema,
  PermissionSchema,
  UuidSchema,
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
import { inTx, type AuthzDeps, type AuthzLoadCtx } from './context.js';
import type { EffectiveLoader } from './effective-loader.js';

/**
 * Nokta kararları (plan §7.2). Girdiler zod ile doğrulanır (modüller arası çağrıda da — ilke #6),
 * etkin kurallar loader'dan (cache), karar `evaluate()` (saf). Karar fonksiyonları FIRLATMAZ (assert hariç).
 * Hepsi `AuthzLoadCtx` alır (BL-188): okuma yolu `AuthzReadCtx` ile L1/L2 hit'te tx açmaz ve L2'yi doldurur;
 * komut tx'i (`AuthzCtx`) L2'yi okur, yalnızca L1 yazar (K-20).
 */
export interface DecisionApi {
  can(ctx: AuthzLoadCtx, actor: Actor, permission: Permission, scope: AuthzScope): Promise<boolean>;
  canAny(
    ctx: AuthzLoadCtx,
    actor: Actor,
    permissions: readonly Permission[],
    scope: AuthzScope,
  ): Promise<boolean>;
  explain(
    ctx: AuthzLoadCtx,
    actor: Actor,
    permission: Permission,
    scope: AuthzScope,
  ): Promise<Decision>;
  /**
   * Red: `permission === 'project.browse'` ∨ aktör projeyi göremiyor → `NotFoundError` (varlık sızdırmamak);
   * görüyor ama izni yok → `ForbiddenError { details: { permission, projectId } }`. `hideAsNotFound:false` → her red 403.
   */
  assert(ctx: AuthzLoadCtx, actor: Actor, permission: Permission, scope: AuthzScope): Promise<void>;
  /** Üyelik + bayrak (identity port'undan TAZE okunur; komutlar nadirdir) + API token'da `admin` scope. */
  isTenantAdmin(ctx: AuthzLoadCtx, actor: Actor): Promise<boolean>;
  assertTenantAdmin(ctx: AuthzLoadCtx, actor: Actor): Promise<void>;
  effectivePermissions(
    ctx: AuthzLoadCtx,
    actor: Actor,
    projectId: string,
  ): Promise<EffectivePermissionDto[]>;
  browsableProjects(ctx: AuthzLoadCtx, actor: Actor): Promise<BrowsableProjectsDto>;
}

const PermissionList = z.array(PermissionSchema).min(1).max(10);

export function createDecisionApi(deps: AuthzDeps, loader: EffectiveLoader): DecisionApi {
  /** Dış girdi tek noktada parse edilir (kanonik uuid'ler, BG-39); iç yol yalnızca parse edilmiş değeri görür. */
  const parseInput = (rawActor: Actor, rawPermission: Permission, rawScope: AuthzScope) => ({
    actor: parseOrThrow(ActorSchema, rawActor, 'Geçersiz aktör'),
    permission: parseOrThrow(PermissionSchema, rawPermission, 'Bilinmeyen izin'),
    scope: parseOrThrow(AuthzScopeSchema, rawScope, 'Geçersiz yetki kapsamı'),
  });

  const decide = async (
    ctx: AuthzLoadCtx,
    { actor, permission, scope }: ReturnType<typeof parseInput>,
  ): Promise<Decision> => {
    const eff = await loader.load(ctx, actor.userId, scope.projectId);
    return evaluate(eff, actor, permission, scope);
  };

  const explain: DecisionApi['explain'] = (ctx, actor, permission, scope) =>
    decide(ctx, parseInput(actor, permission, scope));

  const can: DecisionApi['can'] = async (ctx, actor, permission, scope) =>
    (await explain(ctx, actor, permission, scope)).allowed;

  const isTenantAdmin: DecisionApi['isTenantAdmin'] = async (ctx, rawActor) => {
    const actor = parseOrThrow(ActorSchema, rawActor, 'Geçersiz aktör');
    const membership = await inTx(ctx, (txCtx) =>
      deps.identity.getMembership(txCtx.tx, actor.userId),
    );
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
    async assert(ctx, rawActor, rawPermission, rawScope) {
      // tek parse: 403 ayrıntısı (ve audit izi) kanonik projectId taşır — başka modül BÜYÜK harfle çağırsa da (BG-39)
      const input = parseInput(rawActor, rawPermission, rawScope);
      const decision = await decide(ctx, input);
      if (decision.allowed) return;
      const hide =
        deps.options.hideAsNotFound &&
        (input.permission === 'project.browse' ||
          !(await decide(ctx, { ...input, permission: 'project.browse' })).allowed);
      if (hide) throw new NotFoundError('Project not found');
      throw new ForbiddenError('Missing permission', {
        details: {
          permission: input.permission,
          projectId: input.scope.projectId,
          reason: decision.reason,
        },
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
      const projectId = parseOrThrow(UuidSchema, rawProjectId, 'Geçersiz proje id');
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
