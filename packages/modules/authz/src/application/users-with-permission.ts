import {
  PermissionSchema,
  UuidSchema,
  parseOrThrow,
  type AuthzScope,
  type Permission,
} from '@orbit/contracts';
import { z } from 'zod';

import type { AuthzCtx, AuthzDeps, AuthzLoadCtx } from './context.js';
import type { DecisionApi } from './decision.js';

export type UsersWithPermissionResult =
  { mode: 'all_active_members' } | { mode: 'list'; userIds: string[] };

export interface UsersWithPermissionApi {
  /**
   * M10 fan-out: verilen kullanıcıları (≤ 5000) izne göre süzer; kullanıcı başına `effective` (cache),
   * issue-aware. Aktör `kind: 'user'` (token scope yok). `AuthzReadCtx` ile miss'ler kısa tx'lerde koşar ve L2'yi
   * doldurur (BL-188) — worker fan-out'u tek uzun tx tutmasın.
   */
  filterUsersWithPermission(
    ctx: AuthzLoadCtx,
    userIds: readonly string[],
    permission: Permission,
    scope: AuthzScope,
  ): Promise<string[]>;
  /**
   * `issue.assignable` seçici (M1): grantee'leri ters çözer — user, group → üyeler, project_role → aktörler
   * (→ grup üyeleri), project_lead → lead; `anyone_logged_in` → `all_active_members`. Aktif üye süzgeci
   * identity port'uyla; cache yok. Dinamik grantee'ler (assignee/reporter) ve koşullar issue'suz çözülemez → atlanır.
   * Tenant admin'ler otomatik dahil DEĞİLDİR (Jira ile aynı: atanabilirlik grant'e bağlı).
   */
  usersWithPermission(
    ctx: AuthzCtx,
    permission: Permission,
    projectId: string,
  ): Promise<UsersWithPermissionResult>;
}

const UserIdList = z.array(UuidSchema).max(5000);

export function createUsersWithPermissionApi(
  deps: AuthzDeps,
  decisions: DecisionApi,
): UsersWithPermissionApi {
  return {
    async filterUsersWithPermission(ctx, rawUserIds, permission, scope) {
      const userIds = parseOrThrow(UserIdList, rawUserIds, 'Geçersiz kullanıcı listesi');
      const out: string[] = [];
      for (const userId of userIds) {
        if (await decisions.can(ctx, { userId, kind: 'user' }, permission, scope)) out.push(userId);
      }
      return out;
    },

    async usersWithPermission(ctx, rawPermission, rawProjectId) {
      const permission = parseOrThrow(PermissionSchema, rawPermission, 'Bilinmeyen izin');
      const projectId = parseOrThrow(UuidSchema, rawProjectId, 'Geçersiz proje id');
      const assignment = await deps.repo.assignments.get(ctx, projectId);
      const schemeId =
        assignment?.schemeId ?? (await deps.repo.schemes.findDefault(ctx))?.id ?? null;
      if (!schemeId) return { mode: 'list', userIds: [] };

      const grants = await deps.repo.browse.grantsFor(ctx, schemeId, permission);
      if (
        grants.some(
          (grant) => grant.granteeType === 'anyone_logged_in' && grant.condition.length === 0,
        )
      ) {
        return { mode: 'all_active_members' };
      }

      // grantee'leri çöz: grup id'leri tekilleştirilir (grup başına tek listGroupMemberIds), rol aktörleri bir kez
      // Map'lenir (perf review #5). Koşullu ve dinamik grant'ler issue'suz çözülemez → atlanır.
      const candidates = new Set<string>();
      const groupIds = new Set<string>();
      let roleActors: Map<string, Array<{ type: 'user' | 'group'; id: string }>> | null = null;
      const actorsOfRole = async (roleId: string) => {
        if (!roleActors) {
          roleActors = new Map();
          for (const row of await deps.repo.roleActors.listForProject(ctx, projectId)) {
            const list = roleActors.get(row.roleId) ?? [];
            list.push({ type: row.type, id: row.id });
            roleActors.set(row.roleId, list);
          }
        }
        return roleActors.get(roleId) ?? [];
      };
      for (const grant of grants) {
        if (grant.condition.length > 0) continue;
        switch (grant.granteeType) {
          case 'user':
            if (grant.granteeId) candidates.add(grant.granteeId);
            break;
          case 'group':
            if (grant.granteeId) groupIds.add(grant.granteeId);
            break;
          case 'project_role':
            if (grant.granteeId) {
              for (const actor of await actorsOfRole(grant.granteeId)) {
                if (actor.type === 'user') candidates.add(actor.id);
                else groupIds.add(actor.id);
              }
            }
            break;
          case 'project_lead': {
            const project = await deps.projects.findById(ctx.tx, projectId);
            if (project?.leadId) candidates.add(project.leadId);
            break;
          }
          default:
            break; // anyone (koşullu), assignee, reporter → issue gerekir
        }
      }
      for (const groupId of groupIds) {
        for (const id of await deps.identity.listGroupMemberIds(ctx.tx, groupId))
          candidates.add(id);
      }
      if (candidates.size === 0) return { mode: 'list', userIds: [] };
      const active = new Set(await deps.identity.listActiveMemberIds(ctx.tx));
      return { mode: 'list', userIds: [...candidates].filter((id) => active.has(id)).sort() };
    },
  };
}
