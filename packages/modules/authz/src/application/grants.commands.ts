import { ConflictError, NotFoundError, ValidationError, uuidv7 } from '@orbit/core';
import { GrantInput, ReplaceGrantsInput, parseOrThrow, type GrantDto } from '@orbit/contracts';
import { z } from 'zod';

import {
  assertGrantLimit,
  assertSchemeConditionBudget,
  diffGrants,
  grantKey,
  validateGrantSpec,
  type Grant,
  type GrantSpec,
} from '../domain/scheme.js';
import type { AuthzCtx, AuthzDeps, CommandCtx } from './context.js';
import type { DecisionApi } from './decision.js';
import { toGrantDto } from './dto.js';
import { publishAuthzChanged } from './events.js';
import { assertActorsExist } from './project-authz.commands.js';
import { requireScheme } from './schemes.commands.js';

export interface GrantsApi {
  list(ctx: AuthzCtx, schemeId: string): Promise<GrantDto[]>;
  add(ctx: CommandCtx, schemeId: string, input: GrantInput): Promise<GrantDto>;
  remove(ctx: CommandCtx, schemeId: string, grantId: string): Promise<void>;
  /** Küme değiştirme: eklenen/kaldırılan diff'i (event `grants.replaced`). */
  replace(
    ctx: CommandCtx,
    schemeId: string,
    input: ReplaceGrantsInput,
  ): Promise<{ added: GrantDto[]; removed: GrantDto[] }>;
}

const GrantId = z.uuid();

export function createGrantsApi(deps: AuthzDeps, decisions: DecisionApi): GrantsApi {
  const { repo } = deps;

  /**
   * Grantee id doğrulaması (security review M2): `project_role` → aynı tenant'ın rolü (RLS içinde okuma → başka
   * tenant görünmez); `user` → tenant üyesi (invited dahil); `group` → bu tenant'ta var. Aksi halde 422.
   */
  async function assertGranteesExist(ctx: AuthzCtx, specs: readonly GrantSpec[]): Promise<void> {
    await assertActorsExist(
      deps,
      ctx,
      specs.flatMap((s) =>
        (s.granteeType === 'user' || s.granteeType === 'group') && s.granteeId
          ? [{ type: s.granteeType, id: s.granteeId }]
          : [],
      ),
      'granteeId',
    );
    const roleIds = [
      ...new Set(specs.filter((s) => s.granteeType === 'project_role').map((s) => s.granteeId)),
    ];
    if (roleIds.length === 0) return;
    const roles = await repo.roles.list(ctx);
    const known = new Set(roles.map((role) => role.id));
    const missing = roleIds.filter((id) => id && !known.has(id));
    if (missing.length > 0) {
      throw new ValidationError('Bilinmeyen proje rolü', [
        { path: 'granteeId', message: `Rol bulunamadı: ${missing.join(', ')}`, code: 'not_found' },
      ]);
    }
  }

  function materialize(ctx: CommandCtx, schemeId: string, spec: GrantSpec, at: Date): Grant {
    return {
      id: uuidv7(),
      schemeId,
      permission: spec.permission,
      granteeType: spec.granteeType,
      granteeId: spec.granteeId,
      condition: spec.condition,
      createdAt: at,
      createdBy: ctx.actor.userId,
    };
  }

  return {
    async list(ctx, rawSchemeId) {
      const scheme = await requireScheme(deps, ctx, rawSchemeId);
      return (await repo.grants.listForScheme(ctx, scheme.id)).map(toGrantDto);
    },

    async add(ctx, rawSchemeId, rawInput) {
      await decisions.assertTenantAdmin(ctx, ctx.actor);
      const scheme = await requireScheme(deps, ctx, rawSchemeId, 'lock'); // BL-189: sayı/bütçe denetimi sıralı
      const spec = validateGrantSpec(parseOrThrow(GrantInput, rawInput));
      await assertGranteesExist(ctx, [spec]);
      const current = await repo.grants.listForScheme(ctx, scheme.id);
      assertGrantLimit(current.length, 1);
      assertSchemeConditionBudget([...current, spec]);
      const key = grantKey(spec);
      const duplicate = current.find((grant) => grantKey(grant) === key);
      if (duplicate) {
        throw new ConflictError('Aynı grant zaten var', {
          details: { reason: 'GRANT_EXISTS', grantId: duplicate.id },
        });
      }
      const grant = materialize(ctx, scheme.id, spec, deps.clock.now());
      await repo.grants.insert(ctx, grant); // yarış: permission_grants_unique → 23505 → 409 (repo eşler)
      const dto = toGrantDto(grant);
      await publishAuthzChanged(
        deps,
        ctx,
        { type: 'permission_scheme', id: scheme.id },
        { kind: 'grant.added', schemeId: scheme.id, grant: dto },
        { tenant: true },
      );
      return dto;
    },

    async remove(ctx, rawSchemeId, rawGrantId) {
      await decisions.assertTenantAdmin(ctx, ctx.actor);
      const scheme = await requireScheme(deps, ctx, rawSchemeId);
      const grantId = parseOrThrow(GrantId, rawGrantId, 'Geçersiz grant id');
      const grant = await repo.grants.findById(ctx, scheme.id, grantId);
      if (!grant) throw new NotFoundError('Grant not found');
      await repo.grants.deleteMany(ctx, [grant.id]);
      await publishAuthzChanged(
        deps,
        ctx,
        { type: 'permission_scheme', id: scheme.id },
        { kind: 'grant.removed', schemeId: scheme.id, grant: toGrantDto(grant) },
        { tenant: true },
      );
    },

    async replace(ctx, rawSchemeId, rawInput) {
      await decisions.assertTenantAdmin(ctx, ctx.actor);
      const scheme = await requireScheme(deps, ctx, rawSchemeId, 'lock'); // BL-189
      const input = parseOrThrow(ReplaceGrantsInput, rawInput);
      const specs = input.grants.map(validateGrantSpec);
      await assertGranteesExist(ctx, specs);
      const current = await repo.grants.listForScheme(ctx, scheme.id);
      const { toAdd, toRemove } = diffGrants(current, specs);
      assertGrantLimit(current.length - toRemove.length, toAdd.length);
      const removed = new Set(toRemove);
      assertSchemeConditionBudget([...current.filter((g) => !removed.has(g)), ...toAdd]);
      if (toAdd.length === 0 && toRemove.length === 0) return { added: [], removed: [] };
      const now = deps.clock.now();
      if (toRemove.length > 0)
        await repo.grants.deleteMany(
          ctx,
          toRemove.map((g) => g.id),
        );
      const added: Grant[] = toAdd.map((spec) => materialize(ctx, scheme.id, spec, now));
      await repo.grants.insertMany(ctx, added); // tek statement; yarışta 23505 → 409
      const result = { added: added.map(toGrantDto), removed: toRemove.map(toGrantDto) };
      await publishAuthzChanged(
        deps,
        ctx,
        { type: 'permission_scheme', id: scheme.id },
        { kind: 'grants.replaced', schemeId: scheme.id, ...result },
        { tenant: true },
      );
      return result;
    },
  };
}
