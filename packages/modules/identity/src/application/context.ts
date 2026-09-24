import { ForbiddenError } from '@orbit/core';
import {
  scopeCovers,
  type Actor,
  type MembershipInfo,
  type RequestContext,
} from '@orbit/contracts';
import { tenantOfHandle, type TenantTx } from '@orbit/db';

/** Tenant tx'i + tenant id — her repository çağrısı bu bağlam içinde (RLS). */
export interface Ctx {
  tx: TenantTx;
  tenantId: string;
}

/** Komut bağlamı: kim (actor), hangi üyelikle, hangi istek. */
export interface CommandCtx extends Ctx {
  actor: Actor;
  membership: MembershipInfo;
  requestId?: string | null;
}

export function commandCtx(request: RequestContext, tx: TenantTx): CommandCtx {
  return {
    tx,
    tenantId: tenantOfHandle(tx, request.tenantId),
    actor: request.actor,
    membership: request.membership,
    requestId: request.requestId,
  };
}

/**
 * Tenant admin denetimi identity'nin kendisinde (bayrak identity'nindir; authz'ye bağımlılık yok).
 * API token ile gelen istekte ayrıca `admin` scope gerekir.
 */
export function isTenantAdmin(ctx: Pick<CommandCtx, 'actor' | 'membership'>): boolean {
  if (!ctx.membership.isTenantAdmin || ctx.membership.status !== 'active') return false;
  if (ctx.actor.tokenScopes !== undefined && !scopeCovers(ctx.actor.tokenScopes, 'admin')) {
    return false;
  }
  return true;
}

export function assertTenantAdmin(ctx: Pick<CommandCtx, 'actor' | 'membership'>): void {
  if (!isTenantAdmin(ctx)) {
    throw new ForbiddenError('Tenant yöneticisi yetkisi gerekir', {
      details: { reason: 'TENANT_ADMIN_REQUIRED' },
    });
  }
}

/** Yazma izni: API token `write` ya da `admin` scope taşımalı; oturumda kısıt yok. */
export function assertCanWrite(ctx: Pick<CommandCtx, 'actor'>): void {
  if (ctx.actor.tokenScopes !== undefined && !scopeCovers(ctx.actor.tokenScopes, 'write')) {
    throw new ForbiddenError('API token yazma yetkisi taşımıyor', {
      details: { reason: 'TOKEN_SCOPE' },
    });
  }
}
