import { ConflictError, NotFoundError, ValidationError, uuidv7 } from '@orbit/core';
import {
  GrantInput,
  ReplaceGrantsInput,
  UuidSchema,
  parseOrThrow,
  type GrantDto,
} from '@orbit/contracts';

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
import type { NewGrant } from './ports.js';
import type { DecisionApi } from './decision.js';
import { toGrantDto } from './dto.js';
import { publishAuthzChanged } from './events.js';
import { describeMissing, grantReferences, pinReferences } from './references.js';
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

export function createGrantsApi(deps: AuthzDeps, decisions: DecisionApi): GrantsApi {
  const { repo } = deps;

  /**
   * Grantee id doğrulaması (security review M2) + sabitleme (A7b BG-66): `project_role` → aynı tenant'ın rolü, `group` →
   * bu tenant'ta var, `user` → tenant üyesi (invited dahil); hepsi `FOR KEY SHARE` (scheme kilidinden sonra, kanonik sıra
   * S → R → G → M) — eşzamanlı roles.delete / deleteGroup / removeMember yetim grant bırakamaz. Aksi halde 422.
   */
  async function assertGranteesExist(ctx: AuthzCtx, specs: readonly GrantSpec[]): Promise<void> {
    const { missing } = await pinReferences(deps, ctx, grantReferences(specs));
    if (missing.roles.length > 0) {
      throw new ValidationError('Bilinmeyen proje rolü', [
        {
          path: 'granteeId',
          message: `Rol bulunamadı: ${missing.roles.join(', ')}`,
          code: 'not_found',
        },
      ]);
    }
    const actors = describeMissing(missing);
    if (actors.length > 0) {
      throw new ValidationError('Bilinmeyen aktör', [
        {
          path: 'granteeId',
          message: `Bu tenant'ta bulunamadı: ${actors.join(', ')}`,
          code: 'not_found',
        },
      ]);
    }
  }

  /** Yazılacak grant (`createdAt` DB'de damgalanır — A7b S2). */
  function materialize(ctx: CommandCtx, schemeId: string, spec: GrantSpec): NewGrant {
    return {
      id: uuidv7(),
      schemeId,
      permission: spec.permission,
      granteeType: spec.granteeType,
      granteeId: spec.granteeId,
      condition: spec.condition,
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
      // yarış: permission_grants_unique → 23505 → 409 (repo eşler); `createdAt` DB'den (A7b S2)
      const grant = await repo.grants.insert(ctx, materialize(ctx, scheme.id, spec));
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
      const grantId = parseOrThrow(UuidSchema, rawGrantId, 'Geçersiz grant id');
      const grant = await repo.grants.findById(ctx, scheme.id, grantId);
      if (!grant) throw new NotFoundError('Grant not found');
      // eşzamanlı silinmişse event yazılmaz (gerçekten silinen id'ler)
      if ((await repo.grants.deleteMany(ctx, [grant.id])).length === 0) {
        throw new NotFoundError('Grant not found');
      }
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
      // `removed` = GERÇEKTEN silinenler (E2c): eşzamanlı roles.delete / temizlik bir satırı önce silmiş olabilir
      const deletedIds = new Set(
        toRemove.length > 0
          ? await repo.grants.deleteMany(
              ctx,
              toRemove.map((g) => g.id),
            )
          : [],
      );
      const removedGrants = toRemove.filter((g) => deletedIds.has(g.id));
      // tek statement; yarışta 23505 → 409
      const added: Grant[] = await repo.grants.insertMany(
        ctx,
        toAdd.map((spec) => materialize(ctx, scheme.id, spec)),
      );
      const result = { added: added.map(toGrantDto), removed: removedGrants.map(toGrantDto) };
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
