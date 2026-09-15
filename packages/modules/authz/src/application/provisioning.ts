import { ConflictError, uuidv7, type Clock } from '@orbit/core';
import type { BuiltinRoleKey } from '@orbit/contracts';
import type { TenantTx } from '@orbit/db';

import { DEFAULT_SCHEME_GRANTS, DEFAULT_SCHEME_NAME } from '../domain/defaults.js';
import { BUILTIN_ROLES, type ProjectRole } from '../domain/role.js';
import type { Grant, PermissionScheme } from '../domain/scheme.js';
import type { AuthzCtx } from './context.js';
import { publishAuthzChanged } from './events.js';
import type { AuthzRepository, OutboxPort } from './ports.js';

export interface ProvisionParams {
  tenantId: string;
  actorId?: string | null;
}

export interface ProvisionResult {
  /** Bu çağrıda satır yaratıldı mı (ikinci çağrı: false, satır sayıları değişmez). */
  created: boolean;
  roleIds: Record<BuiltinRoleKey, string>;
  defaultSchemeId: string;
}

export interface ProvisionDeps {
  clock: Clock;
  repo: AuthzRepository;
  outbox: OutboxPort;
}

/**
 * Tenant varsayılanları (plan §5.6, K11; ADR-0004 karar 5): 3 yerleşik rol + `Default` scheme (is_default)
 * + Ek B grant seti. identity `createTenant` ile AYNI tx'te senkron çağrılır (invariant: "her tenant'ın tam
 * bir varsayılan scheme'i ve 3 yerleşik rolü var" tx içinde sağlanmalı) ve `pnpm tenant:provision` ile
 * P2'de yaratılmış tenant'lar için. Idempotent: partial unique'ler (`project_roles_builtin`,
 * `permission_schemes_default`) ve `permission_grants_unique` ON CONFLICT hedefleridir.
 * Grant seti yalnızca scheme BU çağrıda yaratıldıysa yazılır (yöneticinin sonradan kaldırdığı grant'ler geri gelmez).
 */
export async function provisionTenantDefaults(
  tx: TenantTx,
  params: ProvisionParams,
  deps: ProvisionDeps,
): Promise<ProvisionResult> {
  const ctx: AuthzCtx = { tx, tenantId: params.tenantId };
  const now = deps.clock.now();
  const actorId = params.actorId ?? null;

  const roleRows: ProjectRole[] = BUILTIN_ROLES.map((spec) => ({
    id: uuidv7(),
    name: spec.name,
    description: spec.description,
    builtinKey: spec.key,
    createdAt: now,
    updatedAt: now,
  }));
  const rolesInserted = await deps.repo.roles.insertIfAbsent(ctx, roleRows);

  const roleIds = {} as Record<BuiltinRoleKey, string>;
  for (const spec of BUILTIN_ROLES) {
    const role = await deps.repo.roles.findBuiltin(ctx, spec.key);
    if (!role) {
      // yerleşik yok ama ad kullanımda (özel rol aynı adla) → DO NOTHING sessiz geçti; gürültülü bildir
      throw new ConflictError(
        `Yerleşik rol "${spec.name}" oluşturulamadı: ad başka bir rol tarafından kullanılıyor`,
        { details: { reason: 'BUILTIN_ROLE_NAME_TAKEN', builtinKey: spec.key } },
      );
    }
    roleIds[spec.key] = role.id;
  }

  const schemeRow: PermissionScheme = {
    id: uuidv7(),
    name: DEFAULT_SCHEME_NAME,
    description: 'Tenant varsayılanı (provisioning)',
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  };
  const schemeInserted = await deps.repo.schemes.insertDefaultIfAbsent(ctx, schemeRow);
  const defaultScheme = await deps.repo.schemes.findDefault(ctx);
  if (!defaultScheme) {
    throw new ConflictError(
      `Varsayılan scheme oluşturulamadı: "${DEFAULT_SCHEME_NAME}" adı kullanımda ve varsayılan yok`,
      { details: { reason: 'DEFAULT_SCHEME_NAME_TAKEN' } },
    );
  }

  if (schemeInserted) {
    const grants: Grant[] = DEFAULT_SCHEME_GRANTS.flatMap((entry) =>
      entry.roles.map((roleKey) => ({
        id: uuidv7(),
        schemeId: defaultScheme.id,
        permission: entry.permission,
        granteeType: 'project_role' as const,
        granteeId: roleIds[roleKey],
        condition: [],
        createdAt: now,
        createdBy: actorId,
      })),
    );
    await deps.repo.grants.insertIfAbsent(ctx, grants);
  }

  const created = rolesInserted > 0 || schemeInserted;
  if (created) {
    await publishAuthzChanged(
      deps,
      actorId
        ? { tx, tenantId: params.tenantId, actor: { userId: actorId, kind: 'user' } }
        : { tx },
      { type: 'tenant_authz', id: params.tenantId },
      {
        kind: 'tenant.provisioned',
        roleIds: BUILTIN_ROLES.map((spec) => roleIds[spec.key]),
        defaultSchemeId: defaultScheme.id,
      },
      {},
    );
  }
  return { created, roleIds, defaultSchemeId: defaultScheme.id };
}
