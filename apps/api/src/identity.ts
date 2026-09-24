import { hkdfSync } from 'node:crypto';

import { createCursorCodec, systemClock, type Logger } from '@orbit/core';
import { createTenantProvisioningPort } from '@orbit/authz';
import {
  createIdentity,
  createJweFlowCookieCodec,
  createOpenIdClientAdapter,
  type CookieSettings,
  type IdentityModule,
  type OidcPort,
  type TenantProvisioningPort,
} from '@orbit/identity';

import type { IdentityHttpSettings } from './app.js';
import type { ApiConfig } from './config.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** ADR-0007 §2: cursor HMAC anahtarı — flow çerezi (`orbit-auth-flow-v1`) ve CSRF türevlerinden bağımsız. */
const CURSOR_HKDF_INFO = 'orbit-cursor-v1';
/** ADR-0005 E1: oturuma bağlı CSRF token anahtarı (aynı sırdan ayrı amaç). */
const CSRF_HKDF_INFO = 'orbit-csrf-v1';

/** `AUTH_SECRET`'ten amaç bağlı 32 baytlık anahtar (HKDF-SHA256; `info` amacı ayırır, tuz yok). */
export function deriveKey(authSecret: string, info: string): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', authSecret, '', info, 32));
}

export interface IdentityWiringOptions {
  config: ApiConfig;
  log: Logger;
  /** Varsayılan: authz `createTenantProvisioningPort` (M7-P3, ADR-0004 karar 5) — createTenant ile AYNI tx'te. */
  provisioning?: TenantProvisioningPort;
  /** Test: OIDC port sahtesi. */
  oidc?: OidcPort;
}

/** Config → identity modülü (composition root yardımcısı; server.ts ve CLI'lar kullanır). */
export function wireIdentity(options: IdentityWiringOptions): {
  identity: IdentityModule;
  cookies: CookieSettings;
  identityHttp: IdentityHttpSettings;
} {
  const { config, log } = options;
  const oidc =
    options.oidc ??
    (config.OIDC_ISSUER && config.OIDC_CLIENT_ID && config.OIDC_CLIENT_SECRET
      ? createOpenIdClientAdapter({
          issuer: config.OIDC_ISSUER,
          clientId: config.OIDC_CLIENT_ID,
          clientSecret: config.OIDC_CLIENT_SECRET,
          allowInsecure: config.NODE_ENV !== 'production',
          log,
        })
      : devOnlyOidc());

  const identity = createIdentity({
    clock: systemClock,
    log,
    oidc,
    flowCookie: createJweFlowCookieCodec(config.AUTH_SECRET),
    cursors: createCursorCodec(deriveKey(config.AUTH_SECRET, CURSOR_HKDF_INFO)),
    csrfKey: deriveKey(config.AUTH_SECRET, CSRF_HKDF_INFO),
    oidcSettings: {
      redirectUri: config.OIDC_REDIRECT_URI,
      scopes: config.OIDC_SCOPES,
      trustEmail: config.OIDC_TRUST_EMAIL,
    },
    webUrl: config.WEB_URL,
    devLoginEnabled: config.AUTH_DEV_LOGIN,
    sessionPolicy: {
      ttlMs: config.SESSION_TTL_DAYS * DAY_MS,
      idleMs: config.SESSION_IDLE_DAYS * DAY_MS,
    },
    provisioning: options.provisioning ?? createTenantProvisioningPort({ clock: systemClock, log }),
  });

  const cookies: CookieSettings = {
    secure: config.AUTH_COOKIE_SECURE,
    domain: config.AUTH_COOKIE_DOMAIN,
  };
  // modüle verilen değerlerin AYNISI route'lara (dev-login çift kapısı tutarlı kalsın)
  const identityHttp: IdentityHttpSettings = {
    webUrl: config.WEB_URL,
    devLoginEnabled: config.AUTH_DEV_LOGIN,
  };
  return { identity, cookies, identityHttp };
}

/** OIDC yapılandırılmadıysa (yalnızca AUTH_DEV_LOGIN=true ile mümkün) OIDC uçları anlamlı hata verir. */
function devOnlyOidc(): OidcPort {
  return {
    async buildAuthorizationUrl() {
      throw new Error('OIDC yapılandırılmadı (OIDC_ISSUER / OIDC_CLIENT_ID / OIDC_CLIENT_SECRET)');
    },
    async exchangeCode() {
      throw new Error('OIDC yapılandırılmadı');
    },
  };
}
