import { ConflictError, ValidationError, type ValidationIssue } from '@orbit/core';
import {
  DYNAMIC_GRANTEE_TYPES,
  GRANTEE_TYPES_WITH_ID,
  MAX_GRANTS_PER_SCHEME,
  SCHEME_CONDITION_MAX_BYTES,
  conditionByteLength,
  type GrantCondition,
  type GrantInput,
  type GranteeType,
  type Permission,
} from '@orbit/contracts';

import { conditionKey, parseCondition } from './condition.js';
import { isIssueScoped } from './permissions.js';

/** Permission scheme (plan §6.3): tenant'ta TAM bir varsayılan; varsayılan/atanmış scheme silinemez. */
export interface PermissionScheme {
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** Persist edilmiş grant. `condition` her zaman normalize (condition.ts). */
export interface Grant {
  id: string;
  schemeId: string;
  permission: Permission;
  granteeType: GranteeType;
  granteeId: string | null;
  condition: GrantCondition[];
  createdAt: Date;
  createdBy: string | null;
}

/** Doğrulanmış + normalize grant tanımı (id'siz). */
export interface GrantSpec {
  permission: Permission;
  granteeType: GranteeType;
  granteeId: string | null;
  condition: GrantCondition[];
}

export const MAX_SCHEMES_PER_TENANT = 200;
/**
 * Proje → şema ataması tavanı (BG-30, K5): M1'e kadar stub "bilinen proje" kümesi = atamalı uuid'ler; tenant admin'in
 * rastgele uuid'lere atamayla bu kümeyi sınırsız büyütmesini keser. Yalnızca YENİ atamada sayılır: DB satırı ≤ tavan
 * (+ eşzamanlı istek kadar). `gen:p` anahtar yüzeyi tavanla değil `admin` rate limit (ADR-0006) × `genTtlSec` (24 sa)
 * ile sınırlı — ata → `schemeId: null` → yeni uuid döngüsü satırı artırmaz, her döngü yeni bir `gen:p` anahtarı yazar.
 * M1'de `projects.findById` 404 kalıcı çözüm.
 */
export const MAX_PROJECT_SCHEME_ASSIGNMENTS_PER_TENANT = 1000;

const WITH_ID: readonly GranteeType[] = GRANTEE_TYPES_WITH_ID;
const DYNAMIC: readonly GranteeType[] = DYNAMIC_GRANTEE_TYPES;

export function granteeTakesId(granteeType: GranteeType): boolean {
  return WITH_ID.includes(granteeType);
}

export function isDynamicGrantee(granteeType: GranteeType): boolean {
  return DYNAMIC.includes(granteeType);
}

/**
 * Grant invariant'ları (plan §6.3 "Grant" satırı; zod şekil doğrulamasından sonra):
 *  - `granteeId` yalnızca user|group|project_role için ve zorunlu; diğerlerinde verilemez
 *  - koşul (boş olmayan) ve assignee/reporter yalnızca ISSUE sınıfı izinlerde (issue yokken anlamsız — K4)
 * `project_role` grantee'sinin aynı tenant'ın rolüne işaret ettiği application katmanında (repo) doğrulanır.
 */
export function validateGrantSpec(input: GrantInput): GrantSpec {
  const issues: ValidationIssue[] = [];
  const takesId = granteeTakesId(input.granteeType);
  if (takesId && !input.granteeId) {
    issues.push({
      path: 'granteeId',
      message: `granteeType=${input.granteeType} için granteeId zorunlu`,
      code: 'required',
    });
  }
  if (!takesId && input.granteeId) {
    issues.push({
      path: 'granteeId',
      message: `granteeType=${input.granteeType} granteeId taşımaz`,
      code: 'not_allowed',
    });
  }
  const condition = parseCondition(input.condition);
  if (!isIssueScoped(input.permission)) {
    if (condition.length > 0) {
      issues.push({
        path: 'condition',
        message: `${input.permission} proje kapsamlıdır; koşul yalnızca issue kapsamlı izinlerde`,
        code: 'not_allowed',
      });
    }
    if (isDynamicGrantee(input.granteeType)) {
      issues.push({
        path: 'granteeType',
        message: `${input.granteeType} grantee'si yalnızca issue kapsamlı izinlerde`,
        code: 'not_allowed',
      });
    }
  }
  if (issues.length > 0) throw new ValidationError('Geçersiz grant', issues);
  return {
    permission: input.permission,
    granteeType: input.granteeType,
    granteeId: takesId ? (input.granteeId ?? null) : null,
    condition,
  };
}

/** Tekillik kimliği: aynı (permission, grantee, normalize koşul) iki kez olamaz (409). */
export function grantKey(
  spec: Pick<GrantSpec, 'permission' | 'granteeType' | 'granteeId' | 'condition'>,
): string {
  return `${spec.permission}|${spec.granteeType}|${spec.granteeId ?? ''}|${conditionKey(spec.condition)}`;
}

export function assertGrantLimit(currentCount: number, adding: number): void {
  if (currentCount + adding > MAX_GRANTS_PER_SCHEME) {
    throw new ValidationError('Grant sınırı aşıldı', [
      {
        path: 'grants',
        message: `Scheme başına en çok ${MAX_GRANTS_PER_SCHEME} grant`,
        code: 'limit',
      },
    ]);
  }
}

/** Bir koşulun bütçe ölçüsü: contracts `conditionByteLength` (şemanın `CONDITION_MAX_BYTES` ölçüsü, BG-32); boş koşul 0. */
export function conditionBytes(condition: readonly GrantCondition[]): number {
  return condition.length === 0 ? 0 : conditionByteLength(condition);
}

/**
 * Scheme başına toplam koşul bütçesi (K-49, BL-175): verilen grant kümesi scheme'in YENİ hâlidir (add: mevcut +
 * yeni; replace: sonuç kümesi; copyFrom: kopyalanan). Aşım → 422; bütçeyi aşan eski scheme'i küçülten replace geçer.
 */
export function assertSchemeConditionBudget(
  grants: readonly { condition: readonly GrantCondition[] }[],
): void {
  const total = grants.reduce((sum, grant) => sum + conditionBytes(grant.condition), 0);
  if (total > SCHEME_CONDITION_MAX_BYTES) {
    throw new ValidationError('Scheme koşul bütçesi aşıldı', [
      {
        path: 'grants',
        message: `Scheme başına koşullar toplamı en çok ${SCHEME_CONDITION_MAX_BYTES} bayt (${total})`,
        code: 'limit',
      },
    ]);
  }
}

export function assertSchemeLimit(currentCount: number): void {
  if (currentCount >= MAX_SCHEMES_PER_TENANT) {
    throw new ValidationError('Scheme sınırı aşıldı', [
      {
        path: 'name',
        message: `Tenant başına en çok ${MAX_SCHEMES_PER_TENANT} scheme`,
        code: 'limit',
      },
    ]);
  }
}

/** Sayım ile yazma arasındaki yarış kabul (rol/şema tavanlarıyla aynı): aşım en çok eşzamanlı istek kadar. */
export function assertAssignmentLimit(currentCount: number): void {
  if (currentCount >= MAX_PROJECT_SCHEME_ASSIGNMENTS_PER_TENANT) {
    throw new ValidationError('Proje şema ataması sınırı aşıldı', [
      {
        path: 'projectId',
        message: `Tenant başına en çok ${MAX_PROJECT_SCHEME_ASSIGNMENTS_PER_TENANT} proje şema ataması`,
        code: 'limit',
      },
    ]);
  }
}

export function assertSchemeDeletable(
  scheme: PermissionScheme,
  assignedProjectCount: number,
): void {
  if (scheme.isDefault) {
    throw new ConflictError('Varsayılan scheme silinemez; önce başka bir scheme varsayılan yapın', {
      details: { reason: 'DEFAULT_SCHEME', schemeId: scheme.id },
    });
  }
  if (assignedProjectCount > 0) {
    throw new ConflictError('Scheme projelere atanmış; önce atamaları değiştirin', {
      details: { reason: 'SCHEME_IN_USE', schemeId: scheme.id, projectCount: assignedProjectCount },
    });
  }
}

/**
 * `grants.replace` diff'i: istenen küme (tekrarlar tekilleştirilir — küme semantiği) ile mevcut grant'ler
 * key üzerinden karşılaştırılır. Sıra korunur (event listeleri deterministik).
 */
export function diffGrants(
  current: readonly Grant[],
  desired: readonly GrantSpec[],
): { toAdd: GrantSpec[]; toRemove: Grant[] } {
  const desiredByKey = new Map<string, GrantSpec>();
  for (const spec of desired) {
    const key = grantKey(spec);
    if (!desiredByKey.has(key)) desiredByKey.set(key, spec);
  }
  const currentKeys = new Set(current.map(grantKey));
  const toAdd = [...desiredByKey.entries()]
    .filter(([key]) => !currentKeys.has(key))
    .map(([, spec]) => spec);
  const toRemove = current.filter((grant) => !desiredByKey.has(grantKey(grant)));
  return { toAdd, toRemove };
}
