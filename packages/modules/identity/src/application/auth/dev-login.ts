import { NotFoundError, type Result } from '@orbit/core';
import type { DbConnection } from '@orbit/db';

import { hashSecret, parseSessionCookie } from '../../domain/credentials.js';
import { sanitizeReturnTo } from '../../domain/return-to.js';
import { isTenantActive, normalizeSlug } from '../../domain/tenant.js';
import type { IdentityDeps } from '../ports.js';
import { finalizeLogin } from './finalize-login.js';
import { normalizeLoginClaims } from './login-claims.js';
import type { LoginRejection, LoginSuccess } from './types.js';

export const DEV_LOGIN_ISSUER = 'urn:orbit:dev-login';

export interface DevLoginInput {
  tenantSlug: string;
  email: string;
  name?: string | undefined;
  ip: string | null;
  userAgent: string | null;
  existingSessionCookie?: string | undefined;
}

/**
 * IdP'siz yerel geliştirme girişi (plan K14): yalnızca `devLoginEnabled` iken (route zaten kaydedilmez).
 * OIDC ile AYNI finalizeLogin yolundan geçer → üyelik şartı, oturum sınırı, event'ler aynı.
 */
export async function devLogin(
  deps: IdentityDeps,
  db: DbConnection,
  input: DevLoginInput,
): Promise<Result<LoginSuccess, LoginRejection>> {
  if (!deps.devLoginEnabled) throw new NotFoundError('Route not found');
  const tenant = await deps.repo.tenants.findBySlug(db.db, normalizeSlug(input.tenantSlug));
  if (!tenant || !isTenantActive(tenant)) throw new NotFoundError('Tenant not found');

  const existing = parseSessionCookie(input.existingSessionCookie);
  const claims = normalizeLoginClaims({
    issuer: DEV_LOGIN_ISSUER,
    subject: input.email.toLowerCase(),
    email: input.email,
    emailVerified: true,
    name: input.name ?? null,
    avatarUrl: null,
  });
  return db.tenant(tenant.id, (tx) =>
    finalizeLogin(deps, tx, {
      tenant,
      claims,
      method: 'dev',
      ip: input.ip,
      userAgent: input.userAgent,
      existingSessionSecretHash:
        existing && existing.tenantId === tenant.id ? hashSecret(existing.secret) : null,
      returnTo: sanitizeReturnTo(undefined, deps.webUrl),
    }),
  );
}
