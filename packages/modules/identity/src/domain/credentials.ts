import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { isUuid } from '@orbit/core';

/**
 * Kimlik bilgisi biçimleri (ADR-0005 karar 2/5). Saf fonksiyonlar; DB/HTTP bilmez.
 *
 *  - Sır: 32 bayt rastgele → base64url (43 karakter). DB'de yalnızca sha256(secret) hex.
 *  - Oturum çerezi değeri: `<tenantId>.<secret>` — tenant id çerezde taşınır ki doğrulama
 *    `db.tenant(tenantId)` içinde (RLS bozulmadan) yapılabilsin. Tenant id gizli değildir.
 *  - API token: `orbt_<tenantId hex32>_<secret>`; `token_prefix` = ilk 12 karakter (listeleme).
 */

export const SESSION_COOKIE_NAME = 'orbit_sid';
/** `Secure` çerezde `__Host-` ön eki: Domain yok, Path=/ zorunlu → alt alan adlarından çerez atılamaz. */
export const SECURE_SESSION_COOKIE_NAME = '__Host-orbit_sid';
export const FLOW_COOKIE_NAME = 'orbit_auth';
export const API_TOKEN_PREFIX = 'orbt_';
export const TOKEN_DISPLAY_PREFIX_LENGTH = 12;
/** Çerezle gelen mutasyon isteklerinde zorunlu başlık (CSRF tabanı, plan K8). */
export const CSRF_HEADER_NAME = 'x-requested-with';
export const CSRF_HEADER_VALUE = 'orbit';

const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const TENANT_HEX_RE = /^[0-9a-f]{32}$/;

export function generateSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** OIDC `state` / `nonce` / PKCE `code_verifier` için rastgele URL-güvenli değer (43 karakter). */
export function randomUrlToken(): string {
  return randomBytes(32).toString('base64url');
}

/** PKCE S256: base64url(sha256(code_verifier)). */
export function pkceChallenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** Sabit zamanlı karşılaştırma (hash'ler aynı uzunlukta hex). */
export function secretHashEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export interface ParsedCredential {
  tenantId: string;
  secret: string;
}

export function encodeSessionCookie(cred: ParsedCredential): string {
  return `${cred.tenantId}.${cred.secret}`;
}

export function parseSessionCookie(value: string | undefined): ParsedCredential | null {
  if (!value) return null;
  const dot = value.indexOf('.');
  if (dot <= 0) return null;
  const tenantId = value.slice(0, dot);
  const secret = value.slice(dot + 1);
  if (!isUuid(tenantId) || !SECRET_RE.test(secret)) return null;
  return { tenantId, secret };
}

export function encodeApiToken(cred: ParsedCredential): string {
  return `${API_TOKEN_PREFIX}${cred.tenantId.replaceAll('-', '')}_${cred.secret}`;
}

export function parseApiToken(value: string | undefined): ParsedCredential | null {
  if (!value || !value.startsWith(API_TOKEN_PREFIX)) return null;
  const rest = value.slice(API_TOKEN_PREFIX.length);
  const underscore = rest.indexOf('_');
  if (underscore <= 0) return null;
  const hex = rest.slice(0, underscore);
  const secret = rest.slice(underscore + 1);
  if (!TENANT_HEX_RE.test(hex) || !SECRET_RE.test(secret)) return null;
  const tenantId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  if (!isUuid(tenantId)) return null;
  return { tenantId, secret };
}

export function tokenDisplayPrefix(token: string): string {
  return token.slice(0, TOKEN_DISPLAY_PREFIX_LENGTH);
}

/** `Authorization: Bearer <token>` başlığından token'ı ayıklar; biçim uymuyorsa null. */
export function parseBearer(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}
