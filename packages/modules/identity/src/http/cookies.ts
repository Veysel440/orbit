import type { CookieSerializeOptions } from '@fastify/cookie';

import {
  FLOW_COOKIE_NAME,
  SECURE_SESSION_COOKIE_NAME,
  SESSION_COOKIE_NAME,
} from '../domain/credentials.js';

export interface CookieSettings {
  /** Prod'da true → `__Host-` ön eki, `Secure`. Yerelde (http) false. */
  secure: boolean;
  /** Yalnızca `secure=false` iken anlamlı (yerel); `__Host-` çerezde Domain olamaz. */
  domain?: string | undefined;
}

export function sessionCookieName(settings: CookieSettings): string {
  return settings.secure ? SECURE_SESSION_COOKIE_NAME : SESSION_COOKIE_NAME;
}

export function sessionCookieOptions(
  settings: CookieSettings,
  maxAgeSeconds: number,
): CookieSerializeOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: settings.secure,
    maxAge: maxAgeSeconds,
    ...(settings.secure || !settings.domain ? {} : { domain: settings.domain }),
  };
}

export function clearSessionCookieOptions(settings: CookieSettings): CookieSerializeOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: settings.secure,
    ...(settings.secure || !settings.domain ? {} : { domain: settings.domain }),
  };
}

export function flowCookieName(): string {
  return FLOW_COOKIE_NAME;
}

/** Flow çerezi: yalnızca /auth altında, Domain yok, kısa ömür (ADR-0005 karar 3). */
export function flowCookieOptions(
  settings: CookieSettings,
  ttlSeconds: number,
): CookieSerializeOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: '/auth',
    secure: settings.secure,
    maxAge: ttlSeconds,
  };
}

export function clearFlowCookieOptions(settings: CookieSettings): CookieSerializeOptions {
  return { httpOnly: true, sameSite: 'lax', path: '/auth', secure: settings.secure };
}
