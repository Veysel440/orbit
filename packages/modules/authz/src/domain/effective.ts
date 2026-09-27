import { ValidationError } from '@orbit/core';
import {
  GrantConditionSchema,
  GranteeTypeSchema,
  PERMISSIONS,
  PermissionSchema,
  UuidSchema,
  type Actor,
  type AuthzScope,
  type Decision,
  type EffectivePermissionDto,
  type Permission,
} from '@orbit/contracts';
import { z } from 'zod';

import { conditionMatches } from './condition.js';
import { isDynamicGrantee } from './scheme.js';
import { isOwnPermission, tokenScopeAllows } from './permissions.js';

/**
 * Etkin kural kümesi read-model'i (plan §6.3 son satır) — (kullanıcı, proje) başına, CACHE GİRDİSİ.
 * `rules` = aktöre statik olarak uyan grant'ler (anyone / user / group / project_role / project_lead —
 * loader eşleştirir, her biri `condition[]` taşır) + scheme'in TÜM dinamik grant'leri (assignee/reporter,
 * issue ile çözülür). Üyelik/admin bilgisi girdinin içindedir → sıcak yolda identity port'una gidilmez.
 * `tokenScopes` cache'e girmez (aktörden gelir).
 */
export const EffectiveRuleSchema = z
  .object({
    permission: PermissionSchema,
    granteeType: GranteeTypeSchema,
    granteeId: UuidSchema.nullable(),
    condition: z.array(GrantConditionSchema),
  })
  .strict();
export type EffectiveRule = z.infer<typeof EffectiveRuleSchema>;

export const EffectiveRulesSchema = z
  .object({
    membership: z.enum(['none', 'invited', 'suspended', 'active']),
    isTenantAdmin: z.boolean(),
    schemeId: UuidSchema.nullable(),
    isLead: z.boolean(),
    rules: z.array(EffectiveRuleSchema),
  })
  .strict();
export type EffectiveRules = z.infer<typeof EffectiveRulesSchema>;
export type EffectiveMembership = EffectiveRules['membership'];

const deny = (reason: Decision['reason']): Decision => ({ allowed: false, reason });

/**
 * Saf karar fonksiyonu (plan §6.4; ADR-0004 karar 2). Sıra:
 *  1. üyelik aktif değil → not_member (invited/suspended/none; anyone_logged_in bile geçmez)
 *  2. token scope sınıfı yetmiyor → token_scope (tenant admin dahil daraltır; scope VARLIĞINA bakılır)
 *  3. tenant admin → allow (own/koşul/grant bakılmaz)
 *  4. `*_own`: ownerId yok → owner_required; ownerId ≠ aktör → not_owner
 *  5. kurallar (statik önce, sonra dinamik): koşul → issue şart + eşleşme; assignee/reporter → issue şart + özne
 *  6. no_grant
 * `project.browse` başka izinlerin ön koşulu DEĞİLDİR (Jira ile aynı); 404/403 politikası application'da.
 */
export function evaluate(
  eff: EffectiveRules,
  actor: Actor,
  permission: Permission,
  scope: AuthzScope,
): Decision {
  if (scope.issue && scope.issue.projectId !== scope.projectId) {
    // çağıran hatası: sessiz red yerine gürültülü
    throw new ValidationError('scope.issue.projectId scope.projectId ile eşleşmiyor', [
      { path: 'issue.projectId', message: 'issue başka bir projeye ait', code: 'mismatch' },
    ]);
  }
  if (eff.membership !== 'active') return deny('not_member');
  if (!tokenScopeAllows(actor.tokenScopes, permission)) return deny('token_scope');
  if (eff.isTenantAdmin) return { allowed: true, reason: 'tenant_admin' };
  if (isOwnPermission(permission)) {
    if (!scope.ownerId) return deny('owner_required');
    if (scope.ownerId !== actor.userId) return deny('not_owner');
  }

  const candidates = eff.rules.filter((rule) => rule.permission === permission);
  const ordered = [
    ...candidates.filter((rule) => !isDynamicGrantee(rule.granteeType)),
    ...candidates.filter((rule) => isDynamicGrantee(rule.granteeType)),
  ];
  const issue = scope.issue;
  for (const rule of ordered) {
    if (isDynamicGrantee(rule.granteeType)) {
      if (!issue) continue;
      const subject = rule.granteeType === 'assignee' ? issue.assigneeId : issue.reporterId;
      if (subject !== actor.userId) continue;
    }
    if (rule.condition.length > 0) {
      if (!issue) continue;
      if (!conditionMatches(rule.condition, issue.attrs)) continue;
    }
    return {
      allowed: true,
      reason: 'grant',
      rule: { granteeType: rule.granteeType, granteeId: rule.granteeId, condition: rule.condition },
    };
  }
  return deny('no_grant');
}

/**
 * `effectivePermissions` (UI düğme gizleme, plan §7.2): `always` = statik koşulsuz kural (ya da tenant admin);
 * `conditional` = yalnızca dinamik/koşullu kural (issue ile çözülür). Token scope süzer; `*_own` sahiplik
 * çalışma zamanında ayrıca aranır (kind kural türünden gelir).
 */
export function effectivePermissionKinds(
  eff: EffectiveRules,
  actor: Actor,
): EffectivePermissionDto[] {
  if (eff.membership !== 'active') return [];
  const out: EffectivePermissionDto[] = [];
  for (const permission of PERMISSIONS) {
    if (!tokenScopeAllows(actor.tokenScopes, permission)) continue;
    if (eff.isTenantAdmin) {
      out.push({ permission, kind: 'always' });
      continue;
    }
    const rules = eff.rules.filter((rule) => rule.permission === permission);
    if (rules.length === 0) continue;
    const always = rules.some(
      (rule) => !isDynamicGrantee(rule.granteeType) && rule.condition.length === 0,
    );
    out.push({ permission, kind: always ? 'always' : 'conditional' });
  }
  return out;
}
