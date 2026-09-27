import { ForbiddenError, NotFoundError, uuidv7 } from '@orbit/core';
import {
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
import {
  assertTokenCapacity,
  assertTokenExpiry,
  assertTokenHolderActive,
} from '../domain/api-token.js';
import { assertCanWrite, isTenantAdmin, type CommandCtx } from './context.js';
import { toApiTokenDto } from './dto.js';
import { eventFrom } from './events.js';
import type { ApiTokenRecord, IdentityDeps, MemberWithUser } from './ports.js';
import { requireServiceAccount } from './service-accounts.js';

export interface CreatedApiToken {
  /** Düz metin token — YALNIZCA bu yanıtta; DB'de hash. */
  token: string;
  dto: ApiTokenDto;
}

// Token yüzeyi tek yollu (BL-192): `apiTokens.*` yalnızca aktörün kendisi, `serviceAccounts.tokens.*` yalnızca servis
// hesabı. Başka bir kullanıcı adına üretme/listeleme dalı yok; sahip her iki yolda da DB'den gelen üye satırıdır
// (kanonik `userId`, BL-191).

/** Kendi adına token (oturumla). Token ile token üretilemez (`admin` scope bile). */
export async function createApiToken(
  deps: IdentityDeps,
  ctx: CommandCtx,
  rawInput: CreateApiTokenInput,
): Promise<CreatedApiToken> {
  assertNotTokenActor(ctx);
  const self = await deps.repo.members.find(ctx.tx, ctx.actor.userId);
  if (!self) throw new NotFoundError('Member not found');
  return issueToken(deps, ctx, self, rawInput);
}

export async function listApiTokens(deps: IdentityDeps, ctx: CommandCtx): Promise<ApiTokenDto[]> {
  const rows = await deps.repo.apiTokens.listForUser(ctx.tx, ctx.actor.userId);
  return rows.map(toApiTokenDto);
}

/** `/me/api-tokens/:id`: sahibi ya da tenant admin (plan §7.3). */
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
  await revokeTokenRecord(deps, ctx, token);
}

// ---------- servis hesabı token uçları (K-07, BL-70) ----------
// `/service-accounts/:userId/api-tokens*`: hedef `requireServiceAccount`'tan; iptalde token yoldaki hesaba ait olmalı.

export async function listServiceAccountTokens(
  deps: IdentityDeps,
  ctx: CommandCtx,
  userId: string,
): Promise<ApiTokenDto[]> {
  const account = await requireServiceAccount(deps, ctx, userId);
  const rows = await deps.repo.apiTokens.listForUser(ctx.tx, account.userId);
  return rows.map(toApiTokenDto);
}

export async function createServiceAccountToken(
  deps: IdentityDeps,
  ctx: CommandCtx,
  userId: string,
  rawInput: CreateApiTokenInput,
): Promise<CreatedApiToken> {
  assertNotTokenActor(ctx);
  const account = await requireServiceAccount(deps, ctx, userId);
  return issueToken(deps, ctx, account, rawInput);
}

export async function revokeServiceAccountToken(
  deps: IdentityDeps,
  ctx: CommandCtx,
  userId: string,
  tokenId: string,
): Promise<void> {
  assertCanWrite(ctx);
  const account = await requireServiceAccount(deps, ctx, userId);
  const token = await deps.repo.apiTokens.findById(ctx.tx, tokenId);
  if (!token || token.userId !== account.userId) throw new NotFoundError('API token not found');
  await revokeTokenRecord(deps, ctx, token);
}

// ---------- çekirdek (yetkisiz; çağıran sahibi doğrulamış olmalı) ----------

async function issueToken(
  deps: IdentityDeps,
  ctx: CommandCtx,
  holder: MemberWithUser,
  rawInput: CreateApiTokenInput,
): Promise<CreatedApiToken> {
  const input = parseOrThrow(CreateApiTokenInput, rawInput);
  const now = deps.clock.now();
  assertTokenHolderActive(holder.status);
  const expiresAt = input.expiresAt !== undefined ? new Date(input.expiresAt) : null;
  assertTokenExpiry(expiresAt, now);
  // sayım → ekleme arası yarışsız (BG-21): eşzamanlı üretimler sahibin kilidinde sıraya girer
  await deps.repo.apiTokens.lockCapacity(ctx.tx, holder.userId);
  assertTokenCapacity(await deps.repo.apiTokens.countActiveForUser(ctx.tx, holder.userId, now));

  const secret = generateSecret();
  const token = encodeApiToken({ tenantId: ctx.tenantId, secret });
  const record: ApiTokenRecord = {
    id: uuidv7(),
    tenantId: ctx.tenantId,
    userId: holder.userId,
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
        userId: holder.userId,
        name: record.name,
        scopes: record.scopes,
        expiresAt: expiresAt?.toISOString() ?? null,
      },
    }),
  );
  return { token, dto: toApiTokenDto(record) };
}

async function revokeTokenRecord(
  deps: IdentityDeps,
  ctx: CommandCtx,
  token: ApiTokenRecord,
): Promise<void> {
  if (token.revokedAt !== null) return;
  await deps.repo.apiTokens.revoke(ctx.tx, token.id, deps.clock.now());
  await deps.outbox.publish(
    ctx.tx,
    eventFrom(ctx, {
      aggregateType: 'api_token',
      aggregateId: token.id,
      eventType: IDENTITY_EVENTS.apiTokenRevoked,
      payload: { tokenId: token.id, userId: token.userId, reason: 'revoked' },
    }),
  );
}

/** Token ile token üretilemez (`admin` scope bile) — yetki yükseltme yolu yok. */
function assertNotTokenActor(ctx: CommandCtx): void {
  if (ctx.actor.tokenScopes !== undefined) {
    throw new ForbiddenError('API token ile yeni token üretilemez', {
      details: { reason: 'SESSION_REQUIRED' },
    });
  }
}
