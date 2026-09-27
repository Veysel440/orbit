import { z } from 'zod';

import { UuidSchema } from './ids.js';

/**
 * İstek bağlamı sözleşmesi (M7). identity plugin'leri doldurur (`request.ctx`), authz ve diğer
 * modüller okur. Fastify tipleri buraya girmez; yalnızca saf veri.
 */

export const TOKEN_SCOPES = ['read', 'write', 'admin'] as const;
/** API token scope'ları: read ⊂ write ⊂ admin (authz planı K9). */
export type TokenScope = (typeof TOKEN_SCOPES)[number];
export const TokenScopeSchema = z.enum(TOKEN_SCOPES);

export const ACTOR_KINDS = ['user', 'api_token', 'service'] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

/**
 * Yetki değerlendirmesinin öznesi. `tokenScopes` yalnızca API token ile gelen isteklerde dolu;
 * authz scope daraltmasını `tokenScopes !== undefined` ile yapar (servis hesabı token'ı `kind: 'service'`).
 */
export interface Actor {
  userId: string;
  kind: ActorKind;
  tokenScopes?: readonly TokenScope[];
}

export const ActorSchema = z
  .object({
    userId: UuidSchema,
    kind: z.enum(ACTOR_KINDS),
    tokenScopes: z.array(TokenScopeSchema).readonly().optional(),
  })
  .strict();

export const MEMBERSHIP_STATUSES = ['invited', 'active', 'suspended'] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];
export const MembershipStatusSchema = z.enum(MEMBERSHIP_STATUSES);

export interface MembershipInfo {
  status: MembershipStatus;
  isTenantAdmin: boolean;
}

/** `request.ctx` — tenant tx'leri `db.tenant(ctx, …)` ile açılır (`{ tenantId }` şekli TenantRef'e uyar). */
export interface RequestContext {
  tenantId: string;
  tenantSlug: string;
  requestId: string;
  actor: Actor;
  membership: MembershipInfo;
}

/** Bir scope'un permission sınıfını kapsayıp kapsamadığı (read ⊂ write ⊂ admin). */
export function scopeCovers(scopes: readonly TokenScope[], required: TokenScope): boolean {
  const rank: Record<TokenScope, number> = { read: 1, write: 2, admin: 3 };
  const best = scopes.reduce((max, scope) => Math.max(max, rank[scope]), 0);
  return best >= rank[required];
}
