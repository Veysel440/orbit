import { NotFoundError } from '@orbit/core';
import type { DbConnection } from '@orbit/db';

import { pkceChallenge, randomUrlToken } from '../../domain/credentials.js';
import { sanitizeReturnTo } from '../../domain/return-to.js';
import { isTenantActive, normalizeSlug } from '../../domain/tenant.js';
import type { IdentityDeps } from '../ports.js';

/** Flow çerezi ömrü (plan §3 madde 3). */
export const FLOW_TTL_SECONDS = 10 * 60;

export interface StartLoginInput {
  tenantSlug: string;
  returnTo?: string | undefined;
}

export interface StartLoginOutput {
  redirectUrl: string;
  flowCookieValue: string;
  flowTtlSeconds: number;
}

/**
 * OIDC Authorization Code + PKCE başlangıcı (ADR-0005 karar 1/3). Tenant slug ile çözülür (global
 * okuma, tenant bağlamı yok); state/nonce/code_verifier şifreli çerezde taşınır.
 */
export async function startLogin(
  deps: IdentityDeps,
  db: DbConnection,
  input: StartLoginInput,
): Promise<StartLoginOutput> {
  const tenant = await deps.repo.tenants.findBySlug(db.db, normalizeSlug(input.tenantSlug));
  if (!tenant || !isTenantActive(tenant)) throw new NotFoundError('Tenant not found');

  const state = randomUrlToken();
  const nonce = randomUrlToken();
  const codeVerifier = randomUrlToken();
  const returnTo = sanitizeReturnTo(input.returnTo, deps.webUrl);

  const [redirectUrl, flowCookieValue] = await Promise.all([
    deps.oidc.buildAuthorizationUrl({
      state,
      nonce,
      codeChallenge: pkceChallenge(codeVerifier),
      redirectUri: deps.oidcSettings.redirectUri,
      scopes: deps.oidcSettings.scopes,
    }),
    deps.flowCookie.seal(
      { state, nonce, codeVerifier, tenantId: tenant.id, returnTo },
      FLOW_TTL_SECONDS,
    ),
  ]);

  return { redirectUrl, flowCookieValue, flowTtlSeconds: FLOW_TTL_SECONDS };
}
