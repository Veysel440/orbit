import { err, type Result } from '@orbit/core';
import type { DbConnection } from '@orbit/db';

import { hashSecret, parseSessionCookie } from '../../domain/credentials.js';
import { joinWebUrl } from '../../domain/return-to.js';
import { isTenantActive } from '../../domain/tenant.js';
import { OidcExchangeError, type IdentityDeps } from '../ports.js';
import { finalizeLogin } from './finalize-login.js';
import { idpFailureFields } from './idp-failure.js';
import { normalizeLoginClaims } from './login-claims.js';
import type { LoginRejection, LoginSuccess } from './types.js';

export interface CompleteLoginInput {
  /** `orbit_auth` çerez değeri (JWE); yoksa akış geçersiz. */
  flowCookieValue: string | undefined;
  /** Callback isteğinin ham query string'i (`?code=…&state=…`); redirect_uri env'den kurulur (K17). */
  callbackQuery: string;
  ip: string | null;
  userAgent: string | null;
  /** Tarayıcıdaki mevcut `orbit_sid` (varsa aynı tenant ise rotated). */
  existingSessionCookie?: string | undefined;
}

/** Reddedilen login'in web yönlendirmesi (`WEB_URL/login?error=<reason>`); route `WEB_URL` taşımaz (BG-18). */
export function loginErrorUrl(deps: IdentityDeps, reason: LoginRejection['reason']): string {
  return joinWebUrl(deps.webUrl, `/login?error=${encodeURIComponent(reason)}`);
}

/**
 * OIDC callback: flow çerezi → state ön kontrolü → code exchange (PKCE, nonce, id_token doğrulaması
 * adaptörde) → tenant tx'inde finalizeLogin. Fırlatmaz; red `Result.err` (HTTP katmanı login?error= yönlendirir).
 */
export async function completeLogin(
  deps: IdentityDeps,
  db: DbConnection,
  input: CompleteLoginInput,
): Promise<Result<LoginSuccess, LoginRejection>> {
  const flow = input.flowCookieValue ? await deps.flowCookie.open(input.flowCookieValue) : null;
  if (!flow)
    return err({ reason: 'FLOW_INVALID', message: 'Login akışı bulunamadı ya da süresi doldu' });

  const callbackUrl = new URL(deps.oidcSettings.redirectUri);
  callbackUrl.search = input.callbackQuery.startsWith('?')
    ? input.callbackQuery
    : `?${input.callbackQuery}`;
  const returnedState = callbackUrl.searchParams.get('state');
  if (returnedState !== flow.state) {
    return err({ reason: 'FLOW_INVALID', message: 'state uyuşmuyor' });
  }

  const tenant = await deps.repo.tenants.findById(db.db, flow.tenantId);
  if (!tenant || !isTenantActive(tenant)) {
    return err({ reason: 'TENANT_NOT_FOUND', message: 'Tenant bulunamadı' });
  }

  let claims;
  try {
    // sınır dışı `sub`/`iss` (BL-158) de IdP hatası: tx açılmadan, yazım olmadan IDP_ERROR
    claims = normalizeLoginClaims(
      await deps.oidc.exchangeCode({
        callbackUrl,
        codeVerifier: flow.codeVerifier,
        expectedState: flow.state,
        expectedNonce: flow.nonce,
      }),
    );
  } catch (error) {
    // BL-71: IdP hata nesnesi loglanmaz — oauth4webapi `cause`'u yanıt gövdesi/claims (id_token, e-posta, ad,
    // sub) taşır. Yalnızca sınıflandırma alanları: ad, kütüphane kodu, OAuth `error` kodu.
    const cause = error instanceof OidcExchangeError ? (error.cause ?? error) : error;
    deps.log.warn({ tenantId: tenant.id, ...idpFailureFields(cause) }, 'oidc code exchange failed');
    return err({ reason: 'IDP_ERROR', message: 'Kimlik sağlayıcı yanıtı doğrulanamadı' });
  }

  const existing = parseSessionCookie(input.existingSessionCookie);
  const existingSessionSecretHash =
    existing && existing.tenantId === tenant.id ? hashSecret(existing.secret) : null;

  return db.tenant(tenant.id, (tx) =>
    finalizeLogin(deps, tx, {
      tenant,
      claims,
      method: 'oidc',
      ip: input.ip,
      userAgent: input.userAgent,
      existingSessionSecretHash,
      returnTo: flow.returnTo,
    }),
  );
}
