import type { Logger } from '@orbit/core';
import * as client from 'openid-client';

import type { LoginClaims } from '../domain/oidc-claims.js';
import { idpFailureFields } from '../application/auth/idp-failure.js';
import { OidcExchangeError, type OidcPort } from '../application/ports.js';

export interface OpenIdClientAdapterOptions {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** `http://` issuer'a izin (yalnızca prod dışı: yerel/mock IdP). */
  allowInsecure?: boolean;
  /** Discovery/HTTP zaman aşımı (ms). */
  timeoutMs?: number;
  /** Saat toleransı (sn) — id_token `exp`/`iat`. */
  clockToleranceSeconds?: number;
  log?: Logger;
}

/**
 * `openid-client` v6 adaptörü (ADR-0005 karar 1). Discovery lazy + başarısızlıkta bir sonraki çağrıda
 * tekrar (boot IdP'ye bağımlı değil). Token isteğindeki `redirect_uri` çağıranın verdiği `callbackUrl`'den
 * türetilir (origin'i env'den gelir; K17).
 */
export function createOpenIdClientAdapter(options: OpenIdClientAdapterOptions): OidcPort {
  let configPromise: Promise<client.Configuration> | null = null;

  const discover = (): Promise<client.Configuration> => {
    if (!configPromise) {
      configPromise = (async () => {
        const execute = options.allowInsecure ? [client.allowInsecureRequests] : [];
        const metadata: Partial<client.ClientMetadata> =
          options.clockToleranceSeconds !== undefined
            ? { [client.clockTolerance]: options.clockToleranceSeconds }
            : {};
        return client.discovery(
          new URL(options.issuer),
          options.clientId,
          metadata,
          client.ClientSecretPost(options.clientSecret),
          { execute, timeout: options.timeoutMs ?? 10_000 },
        );
      })();
      configPromise.catch((error) => {
        options.log?.warn(
          { err: error, issuer: options.issuer },
          'oidc discovery failed; will retry',
        );
        configPromise = null;
      });
    }
    return configPromise;
  };

  return {
    async buildAuthorizationUrl(params) {
      const config = await discover();
      const url = client.buildAuthorizationUrl(config, {
        redirect_uri: params.redirectUri,
        scope: params.scopes,
        code_challenge: params.codeChallenge,
        code_challenge_method: 'S256',
        state: params.state,
        nonce: params.nonce,
      });
      return url.toString();
    },

    async exchangeCode(params) {
      const config = await discover();
      try {
        const tokens = await client.authorizationCodeGrant(config, params.callbackUrl, {
          pkceCodeVerifier: params.codeVerifier,
          expectedState: params.expectedState,
          expectedNonce: params.expectedNonce,
          idTokenExpected: true,
        });
        const idToken = tokens.claims();
        if (!idToken) throw new OidcExchangeError('id_token missing');
        // userinfo: e-posta/ad çoğu IdP'de id_token'da da vardır; userinfo başarısızsa id_token'la yetinilir
        let info: Record<string, unknown> = {};
        try {
          info = (await client.fetchUserInfo(config, tokens.access_token, idToken.sub)) as Record<
            string,
            unknown
          >;
        } catch (error) {
          // oauth4webapi hatası `cause.body` ile tam userinfo (PII) taşır → yalnızca sınıflandırma (BL-71)
          options.log?.debug(
            { issuer: options.issuer, ...idpFailureFields(error) },
            'oidc userinfo unavailable; using id_token claims',
          );
        }
        const merged: Record<string, unknown> = { ...idToken, ...info };
        return toLoginClaims(String(idToken.iss), String(idToken.sub), merged);
      } catch (error) {
        if (error instanceof OidcExchangeError) throw error;
        throw new OidcExchangeError('authorization code exchange failed', error);
      }
    },
  };
}

/**
 * Claim adı eşlemesi (`picture` → avatarUrl, `preferred_username` → ad yedeği); yalnızca tip süzer.
 * Değer doğrulaması (protokol/uzunluk/kontrol karakteri) application'da `normalizeLoginClaims` ile —
 * fake port ve dev-login de aynı noktadan geçer (BL-44).
 */
function toLoginClaims(issuer: string, subject: string, c: Record<string, unknown>): LoginClaims {
  const email = typeof c['email'] === 'string' ? c['email'] : null;
  const verified = c['email_verified'];
  const name =
    typeof c['name'] === 'string'
      ? c['name']
      : typeof c['preferred_username'] === 'string'
        ? c['preferred_username']
        : null;
  const picture = typeof c['picture'] === 'string' ? c['picture'] : null;
  return {
    issuer,
    subject,
    email,
    emailVerified: typeof verified === 'boolean' ? verified : verified === 'true' ? true : null,
    name,
    avatarUrl: picture,
  };
}
