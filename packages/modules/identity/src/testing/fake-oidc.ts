import { randomBytes } from 'node:crypto';

import {
  OidcExchangeError,
  type FlowCookieCodec,
  type FlowState,
  type OidcPort,
} from '../application/ports.js';
import type { LoginClaims } from '../domain/oidc-claims.js';

export interface FakeOidcPort extends OidcPort {
  /** IdP'nin "bu kullanıcı giriş yaptı" demesi: tek kullanımlık code üretir. */
  issueCode(claims: LoginClaims, state?: string): string;
  /** Son `buildAuthorizationUrl` çağrısındaki state/nonce (test kolaylığı). */
  lastRequest: { state: string; nonce: string; codeChallenge: string; redirectUri: string } | null;
  issuer: string;
}

/**
 * OidcPort sahtesi: gerçek IdP/ağ yok. `exchangeCode` state'i callbackUrl'den doğrular, code'u tek kullanımlık
 * tüketir, claims'i döner. Nonce id_token'a gömülemediği için `expectedNonce` yalnızca varlık kontrolü.
 */
export function createFakeOidcPort(issuer = 'https://idp.test'): FakeOidcPort {
  const codes = new Map<string, { claims: LoginClaims; state: string | undefined }>();
  const port: FakeOidcPort = {
    issuer,
    lastRequest: null,
    async buildAuthorizationUrl(params) {
      port.lastRequest = {
        state: params.state,
        nonce: params.nonce,
        codeChallenge: params.codeChallenge,
        redirectUri: params.redirectUri,
      };
      const url = new URL(`${issuer}/authorize`);
      url.searchParams.set('state', params.state);
      url.searchParams.set('nonce', params.nonce);
      url.searchParams.set('code_challenge', params.codeChallenge);
      url.searchParams.set('redirect_uri', params.redirectUri);
      url.searchParams.set('scope', params.scopes);
      return url.toString();
    },
    async exchangeCode(params) {
      const code = params.callbackUrl.searchParams.get('code');
      const state = params.callbackUrl.searchParams.get('state');
      if (state !== params.expectedState) throw new OidcExchangeError('state mismatch');
      if (!params.expectedNonce) throw new OidcExchangeError('nonce missing');
      const issued = code ? codes.get(code) : undefined;
      if (!issued) throw new OidcExchangeError('invalid or reused code');
      codes.delete(code!);
      if (issued.state !== undefined && issued.state !== state) {
        throw new OidcExchangeError('code was issued for another state');
      }
      return { ...issued.claims, issuer };
    },
    issueCode(claims, state) {
      const code = randomBytes(16).toString('hex');
      codes.set(code, { claims, state });
      return code;
    },
  };
  return port;
}

/** Şifrelemesiz flow çerezi (unit test): JSON + süre. */
export function createPlainFlowCookieCodec(now: () => Date = () => new Date()): FlowCookieCodec {
  return {
    async seal(flow, ttlSeconds) {
      return Buffer.from(
        JSON.stringify({ ...flow, exp: now().getTime() + ttlSeconds * 1000 }),
        'utf8',
      ).toString('base64url');
    },
    async open(value) {
      try {
        const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as FlowState & {
          exp: number;
        };
        if (parsed.exp <= now().getTime()) return null;
        const { exp: _exp, ...flow } = parsed;
        return flow;
      } catch {
        return null;
      }
    },
  };
}
