import { ConflictError, NotFoundError, uuidv7 } from '@orbit/core';
import {
  RoleInput,
  UpdateRoleInput,
  UuidSchema,
  parseOrThrow,
  type RoleDto,
} from '@orbit/contracts';

import {
  assertRoleDeletable,
  assertRoleLimit,
  assertRoleRenameAllowed,
  type ProjectRole,
} from '../domain/role.js';
import type { AuthzCtx, AuthzDeps, CommandCtx } from './context.js';
import type { DecisionApi } from './decision.js';
import { toRoleDto } from './dto.js';
import { publishAuthzChanged } from './events.js';

export interface RolesApi {
  list(ctx: AuthzCtx): Promise<RoleDto[]>;
  get(ctx: AuthzCtx, roleId: string): Promise<RoleDto>;
  create(ctx: CommandCtx, input: RoleInput): Promise<RoleDto>;
  update(ctx: CommandCtx, roleId: string, input: UpdateRoleInput): Promise<RoleDto>;
  delete(ctx: CommandCtx, roleId: string): Promise<void>;
}

/** Yetki denetimi application katmanında (tenant admin), route'ta değil (plan §7.3). */
export function createRolesApi(deps: AuthzDeps, decisions: DecisionApi): RolesApi {
  const { repo } = deps;

  async function requireRole(
    ctx: AuthzCtx,
    rawRoleId: string,
    lock?: 'update',
  ): Promise<ProjectRole> {
    const roleId = parseOrThrow(UuidSchema, rawRoleId, 'Geçersiz rol id');
    const role = await repo.roles.findById(ctx, roleId, lock ? { lock } : undefined);
    if (!role) throw new NotFoundError('Role not found');
    return role;
  }

  async function assertNameFree(ctx: AuthzCtx, name: string, exceptId?: string): Promise<void> {
    // tek index'li sorgu (lower(name)); PG lower() ile JS toLowerCase() farkı (İ/ı) unique index'e kalır → 409
    const clash = await repo.roles.findByName(ctx, name);
    if (clash && clash.id !== exceptId) {
      throw new ConflictError(`"${name}" adlı rol zaten var`, {
        details: { reason: 'ROLE_NAME_TAKEN', roleId: clash.id },
      });
    }
  }

  return {
    async list(ctx) {
      return (await repo.roles.list(ctx)).map(toRoleDto);
    },
    async get(ctx, roleId) {
      return toRoleDto(await requireRole(ctx, roleId));
    },

    async create(ctx, rawInput) {
      await decisions.assertTenantAdmin(ctx, ctx.actor);
      const input = parseOrThrow(RoleInput, rawInput);
      assertRoleLimit(await repo.roles.count(ctx));
      await assertNameFree(ctx, input.name);
      const now = deps.clock.now();
      const role: ProjectRole = {
        id: uuidv7(),
        name: input.name,
        description: input.description ?? null,
        builtinKey: null,
        createdAt: now,
        updatedAt: now,
      };
      await repo.roles.insert(ctx, role);
      await publishAuthzChanged(
        deps,
        ctx,
        { type: 'project_role', id: role.id },
        { kind: 'role.created', roleId: role.id, name: role.name, builtinKey: null },
        {},
      );
      return toRoleDto(role);
    },

    async update(ctx, rawRoleId, rawInput) {
      await decisions.assertTenantAdmin(ctx, ctx.actor);
      const input = parseOrThrow(UpdateRoleInput, rawInput);
      const role = await requireRole(ctx, rawRoleId);
      assertRoleRenameAllowed(role, input.name);
      const patch: { name?: string; description?: string | null } = {};
      if (input.name !== undefined && input.name !== role.name) {
        await assertNameFree(ctx, input.name, role.id);
        patch.name = input.name;
      }
      if (input.description !== undefined && input.description !== role.description) {
        patch.description = input.description;
      }
      if (Object.keys(patch).length === 0) return toRoleDto(role);
      const updated = await repo.roles.update(ctx, role.id, {
        ...patch,
        updatedAt: deps.clock.now(),
      });
      if (!updated) throw new NotFoundError('Role not found');
      await publishAuthzChanged(
        deps,
        ctx,
        { type: 'project_role', id: role.id },
        {
          kind: 'role.updated',
          roleId: role.id,
          name: updated.name,
          builtinKey: updated.builtinKey,
        },
        {},
      );
      return toRoleDto(updated);
    },

    /**
     * Rol satırı ÖNCE `FOR UPDATE` (BG-66): grant/aktör yazımı rolü `FOR KEY SHARE` ile sabitler — ya önce commit eder
     * (aşağıdaki DELETE onu da görür) ya rolü bulamaz (422/404); yetim grant kalmaz. Aktörler CASCADE ile,
     * `project_role` grant'leri açık DELETE ile aynı tx'te düşer; tenant gen'i yenilenir.
     */
    async delete(ctx, rawRoleId) {
      await decisions.assertTenantAdmin(ctx, ctx.actor);
      const role = await requireRole(ctx, rawRoleId, 'update');
      assertRoleDeletable(role);
      await repo.grants.deleteByGrantee(ctx, 'project_role', role.id);
      const deleted = await repo.roles.delete(ctx, role.id);
      if (!deleted) throw new NotFoundError('Role not found');
      await publishAuthzChanged(
        deps,
        ctx,
        { type: 'project_role', id: role.id },
        { kind: 'role.deleted', roleId: role.id, name: role.name, builtinKey: role.builtinKey },
        { tenant: true },
      );
    },
  };
}
