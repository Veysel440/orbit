import { ConflictError, NotFoundError, uuidv7 } from '@orbit/core';
import {
  CreateTenantInput,
  IDENTITY_EVENTS,
  UpdateTenantInput,
  parseOrThrow,
  type TenantDto,
  type TenantMemberUpdatedPayload,
} from '@orbit/contracts';
import type { DbConnection } from '@orbit/db';

import type { Membership } from '../domain/membership.js';
import { assertValidSlug, type Tenant } from '../domain/tenant.js';
import { displayNameFor, type User } from '../domain/user.js';
import { assertTenantAdmin, type CommandCtx } from './context.js';
import { toTenantDto } from './dto.js';
import { eventFrom } from './events.js';
import type { IdentityDeps } from './ports.js';

export interface CreateTenantResult {
  tenant: TenantDto;
  adminUserId: string;
  /** Kullanıcı bu çağrıda yaratıldı mı (e-posta zaten kayıtlıysa mevcut kullanıcı üye yapılır). */
  adminCreated: boolean;
}

/**
 * Tenant yaratma — yalnızca CLI/seed (HTTP yok, plan K4). `tenantId` ÖNCE üretilir ve tüm yazımlar
 * (global `tenants` satırı dahil) `db.tenant(tenantId)` tx'inde yapılır ki RLS WITH CHECK ve outbox
 * GUC'u tutsun; authz varsayılanları `TenantProvisioningPort` ile aynı tx'te (P3'te gerçek).
 */
export async function createTenant(
  deps: IdentityDeps,
  db: DbConnection,
  rawInput: CreateTenantInput,
  actorId: string | null = null,
): Promise<CreateTenantResult> {
  const input = parseOrThrow(CreateTenantInput, rawInput);
  assertValidSlug(input.slug);

  const existing = await deps.repo.tenants.findBySlug(db.db, input.slug);
  if (existing) throw new ConflictError(`Tenant slug "${input.slug}" zaten kullanımda`);

  const tenantId = uuidv7();
  return db.tenant(tenantId, async (tx) => {
    const now = deps.clock.now();
    const tenant: Tenant = {
      id: tenantId,
      slug: input.slug,
      name: input.name,
      plan: input.plan,
      settings: {},
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    await deps.repo.tenants.insert(tx, tenant);

    let admin = await deps.repo.users.findByEmail(tx, input.admin.email);
    let adminCreated = false;
    if (!admin) {
      const user: User = {
        id: uuidv7(),
        kind: 'user',
        email: input.admin.email,
        name: displayNameFor(input.admin.name, input.admin.email),
        avatarUrl: null,
        locale: null,
        timezone: null,
        createdAt: now,
        updatedAt: now,
      };
      await deps.repo.users.insert(tx, user);
      admin = user;
      adminCreated = true;
    }

    const membership: Membership = {
      tenantId,
      userId: admin.id,
      status: 'invited',
      isTenantAdmin: true,
      invitedBy: actorId,
      invitedAt: now,
      joinedAt: null,
      suspendedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await deps.repo.members.insert(tx, membership);

    await deps.provisioning.provision(tx, { tenantId, actorId });

    const ctx = actorId
      ? { actor: { userId: actorId, kind: 'user' as const }, requestId: null }
      : null;
    await deps.outbox.publish(
      tx,
      eventFrom(ctx, {
        aggregateType: 'tenant',
        aggregateId: tenantId,
        eventType: IDENTITY_EVENTS.tenantCreated,
        payload: { slug: tenant.slug, name: tenant.name, plan: tenant.plan },
      }),
    );
    if (adminCreated) {
      await deps.outbox.publish(
        tx,
        eventFrom(ctx, {
          aggregateType: 'user',
          aggregateId: admin.id,
          eventType: IDENTITY_EVENTS.userCreated,
          payload: { userId: admin.id, kind: admin.kind, email: admin.email, name: admin.name },
        }),
      );
    }
    await deps.outbox.publish(
      tx,
      eventFrom(ctx, {
        aggregateType: 'tenant_member',
        aggregateId: admin.id,
        eventType: IDENTITY_EVENTS.memberInvited,
        payload: { userId: admin.id, email: admin.email, isTenantAdmin: true, invitedBy: actorId },
      }),
    );

    return { tenant: toTenantDto(tenant), adminUserId: admin.id, adminCreated };
  });
}

export async function updateTenant(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawInput: UpdateTenantInput,
): Promise<TenantDto> {
  assertTenantAdmin(ctx);
  const input = parseOrThrow(UpdateTenantInput, rawInput);
  const current = await deps.repo.tenants.findById(ctx.tx, ctx.tenantId);
  if (!current) throw new NotFoundError('Tenant not found');

  const now = deps.clock.now();
  const changes: Array<{ field: string; from: unknown; to: unknown }> = [];
  if (input.name !== undefined && input.name !== current.name) {
    changes.push({ field: 'name', from: current.name, to: input.name });
  }
  if (input.settings !== undefined) {
    changes.push({ field: 'settings', from: current.settings, to: input.settings });
  }
  if (changes.length === 0) return toTenantDto(current);

  const updated = await deps.repo.tenants.update(ctx.tx, ctx.tenantId, {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.settings !== undefined ? { settings: input.settings } : {}),
    updatedAt: now,
  });
  if (!updated) throw new NotFoundError('Tenant not found');
  await deps.outbox.publish(
    ctx.tx,
    eventFrom(ctx, {
      aggregateType: 'tenant',
      aggregateId: ctx.tenantId,
      eventType: IDENTITY_EVENTS.tenantUpdated,
      payload: { changes },
    }),
  );
  return toTenantDto(updated);
}

/** Slug ile global okuma — yalnızca CLI/seed (idempotans kontrolü; HTTP yok). */
export async function findTenantBySlug(
  deps: IdentityDeps,
  db: DbConnection,
  slug: string,
): Promise<TenantDto | null> {
  const tenant = await deps.repo.tenants.findBySlug(db.db, slug.trim().toLowerCase());
  return tenant ? toTenantDto(tenant) : null;
}

export async function getTenant(deps: IdentityDeps, ctx: CommandCtx): Promise<TenantDto> {
  const tenant = await deps.repo.tenants.findById(ctx.tx, ctx.tenantId);
  if (!tenant) throw new NotFoundError('Tenant not found');
  return toTenantDto(tenant);
}

/** P3 sonrası: P2'de yaratılmış tenant'lar için authz varsayılanlarını tamamlar (idempotent). */
export async function provisionTenant(
  deps: IdentityDeps,
  db: DbConnection,
  tenantSlug: string,
  actorId: string | null = null,
): Promise<{ tenantId: string }> {
  const tenant = await deps.repo.tenants.findBySlug(db.db, tenantSlug.trim().toLowerCase());
  if (!tenant) throw new NotFoundError('Tenant not found');
  await db.tenant(tenant.id, (tx) =>
    deps.provisioning.provision(tx, { tenantId: tenant.id, actorId }),
  );
  return { tenantId: tenant.id };
}

/** invited→active aktivasyonunda kullanılan yardımcı (finalizeLogin ile aynı payload şekli). */
export function memberUpdatedPayload(
  userId: string,
  next: Pick<Membership, 'status' | 'isTenantAdmin'>,
  previous: Pick<Membership, 'status' | 'isTenantAdmin'>,
): TenantMemberUpdatedPayload {
  return {
    userId,
    status: next.status,
    isTenantAdmin: next.isTenantAdmin,
    previous: { status: previous.status, isTenantAdmin: previous.isTenantAdmin },
  };
}
