import { ForbiddenError, NotFoundError, ValidationError, uuidv7 } from '@orbit/core';
import {
  API_TOKEN_MAX_TTL_MS,
  CreateApiTokenInput,
  IDENTITY_EVENTS,
  parseOrThrow,
  type ApiTokenDto,
} from '@orbit/contracts';

import {
  encodeApiToken,
  generateSecret,
  hashSecret,
  tokenDisplayPrefix,
} from '../domain/credentials.js';
import { API_TOKEN_LIMIT_PER_USER } from '../domain/group.js';
import { assertCanWrite, assertTenantAdmin, isTenantAdmin, type CommandCtx } from './context.js';
import { toApiTokenDto } from './dto.js';
import { eventFrom } from './events.js';
import type { ApiTokenRecord, IdentityDeps } from './ports.js';

export interface CreatedApiToken {
  /** Düz metin token — YALNIZCA bu yanıtta; DB'de hash. */
  token: string;
  dto: ApiTokenDto;
}

/**
 * Kendi adına (oturumla) ya da tenant admin olarak servis hesabı adına token üretir.
 * Token ile token üretilemez (`admin` scope bile) — çağıran HTTP katmanı `session` şart koşar; burada
 * ayrıca `actor.tokenScopes` doluysa red.
 */
export async function createApiToken(
  deps: IdentityDeps,
  ctx: CommandCtx,
  forUserId: string,
  rawInput: CreateApiTokenInput,
): Promise<CreatedApiToken> {
  if (ctx.actor.tokenScopes !== undefined) {
    throw new ForbiddenError('API token ile yeni token üretilemez', {
      details: { reason: 'SESSION_REQUIRED' },
    });
  }
  const input = parseOrThrow(CreateApiTokenInput, rawInput);
  const now = deps.clock.now();

  const target = await deps.repo.members.find(ctx.tx, forUserId);
  if (!target) throw new NotFoundError('Member not found');
  if (forUserId !== ctx.actor.userId) {
    if (target.user.kind !== 'service') {
      throw new ForbiddenError('Başka bir kullanıcı adına token üretilemez');
    }
    assertTenantAdmin(ctx);
  }
  if (target.status !== 'active') {
    throw new ValidationError('Yalnızca aktif üyeler için token üretilebilir', [
      { path: 'userId', message: `üyelik durumu: ${target.status}` },
    ]);
  }

  let expiresAt: Date | null = null;
  if (input.expiresAt !== undefined) {
    expiresAt = new Date(input.expiresAt);
    if (expiresAt.getTime() <= now.getTime()) {
      throw new ValidationError('Geçersiz son kullanma tarihi', [
        { path: 'expiresAt', message: 'gelecekte olmalı' },
      ]);
    }
    if (expiresAt.getTime() - now.getTime() > API_TOKEN_MAX_TTL_MS) {
      throw new ValidationError('Geçersiz son kullanma tarihi', [
        { path: 'expiresAt', message: 'en çok 2 yıl' },
      ]);
    }
  }

  const active = await deps.repo.apiTokens.countActiveForUser(ctx.tx, forUserId, now);
  if (active >= API_TOKEN_LIMIT_PER_USER) {
    throw new ValidationError('Token sınırı aşıldı', [
      { path: 'name', message: `kullanıcı başına en çok ${API_TOKEN_LIMIT_PER_USER} aktif token` },
    ]);
  }

  const secret = generateSecret();
  const token = encodeApiToken({ tenantId: ctx.tenantId, secret });
  const record: ApiTokenRecord = {
    id: uuidv7(),
    tenantId: ctx.tenantId,
    userId: forUserId,
    name: input.name,
    secretHash: hashSecret(secret),
    tokenPrefix: tokenDisplayPrefix(token),
    scopes: [...new Set(input.scopes)],
    createdBy: ctx.actor.userId,
    createdAt: now,
    lastUsedAt: null,
    expiresAt,
    revokedAt: null,
  };
  await deps.repo.apiTokens.insert(ctx.tx, record);
  await deps.outbox.publish(
    ctx.tx,
    eventFrom(ctx, {
      aggregateType: 'api_token',
      aggregateId: record.id,
      eventType: IDENTITY_EVENTS.apiTokenCreated,
      payload: {
        tokenId: record.id,
        userId: forUserId,
        name: record.name,
        scopes: record.scopes,
        expiresAt: expiresAt?.toISOString() ?? null,
      },
    }),
  );
  return { token, dto: toApiTokenDto(record) };
}

export async function revokeApiToken(
  deps: IdentityDeps,
  ctx: CommandCtx,
  tokenId: string,
): Promise<void> {
  // iptal bir mutasyondur: sızan `read` token sahibinin diğer token'larını iptal edemez (security-auditor Adım 4)
  assertCanWrite(ctx);
  const token = await deps.repo.apiTokens.findById(ctx.tx, tokenId);
  if (!token) throw new NotFoundError('API token not found');
  if (token.userId !== ctx.actor.userId && !isTenantAdmin(ctx)) {
    throw new NotFoundError('API token not found');
  }
  if (token.revokedAt !== null) return;
  await deps.repo.apiTokens.revoke(ctx.tx, tokenId, deps.clock.now());
  await deps.outbox.publish(
    ctx.tx,
    eventFrom(ctx, {
      aggregateType: 'api_token',
      aggregateId: tokenId,
      eventType: IDENTITY_EVENTS.apiTokenRevoked,
      payload: { tokenId, userId: token.userId, reason: 'revoked' },
    }),
  );
}

export async function listApiTokens(
  deps: IdentityDeps,
  ctx: CommandCtx,
  forUserId: string,
): Promise<ApiTokenDto[]> {
  if (forUserId !== ctx.actor.userId) assertTenantAdmin(ctx);
  const rows = await deps.repo.apiTokens.listForUser(ctx.tx, forUserId);
  return rows.map(toApiTokenDto);
}
