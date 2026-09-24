import { normalizeEmail, type User } from './user.js';

/** OIDC/IdP'den (ya da dev-login'den) gelen normalize kimlik iddiaları. */
export interface LoginClaims {
  issuer: string;
  subject: string;
  email: string | null;
  /** `email_verified` claim'i; IdP vermediyse `null`. */
  emailVerified: boolean | null;
  name: string | null;
  avatarUrl: string | null;
}

/**
 * E-posta ile bağlama güveni (plan K16): claim `true` ise doğrulanmış; claim yoksa yalnızca operatör
 * `trustEmail` dediyse (claim'i vermeyen IdP'ler, ör. Entra ID) doğrulanmış sayılır.
 */
export function isEmailVerified(
  claims: Pick<LoginClaims, 'email' | 'emailVerified'>,
  trustEmail: boolean,
): boolean {
  if (!claims.email) return false;
  if (claims.emailVerified === true) return true;
  if (claims.emailVerified === null) return trustEmail;
  return false;
}

export type LinkDecision =
  /** (issuer, subject) bağlantısı zaten var. */
  | { kind: 'linked'; userId: string }
  /** Bağlantı yok; doğrulanmış e-posta mevcut bir kullanıcıya ait → bağla. */
  | { kind: 'link_by_email'; userId: string; email: string }
  /** Bağlantı yok, e-posta kimseye ait değil → kullanıcı yarat + bağla. */
  | { kind: 'create'; email: string }
  | { kind: 'reject'; reason: 'EMAIL_NOT_VERIFIED' };

/** Saf karar: hangi kullanıcıya bağlanacak? (plan §6.3 `OidcClaims → LinkDecision`). */
export function decideLink(params: {
  claims: LoginClaims;
  linkedUserId: string | null;
  userIdByEmail: string | null;
  trustEmail: boolean;
}): LinkDecision {
  if (params.linkedUserId) return { kind: 'linked', userId: params.linkedUserId };
  const email = normalizeEmail(params.claims.email);
  if (!email || !isEmailVerified({ ...params.claims, email }, params.trustEmail)) {
    return { kind: 'reject', reason: 'EMAIL_NOT_VERIFIED' };
  }
  if (params.userIdByEmail) return { kind: 'link_by_email', userId: params.userIdByEmail, email };
  return { kind: 'create', email };
}

export interface ClaimsProfileSync {
  patch: { name?: string; avatarUrl?: string | null };
  /** Uygulanabilecek yeni e-posta; çakışma (başka kullanıcının adresi) kontrolü çağıranda — K15. */
  emailCandidate: string | null;
}

/**
 * IdP claim'leri → profil senkronu (plan K15): ad değiştiyse (ilk e-posta bağlantısında davet placeholder'ının
 * üzerine her zaman) ve avatar; e-posta yalnızca doğrulanmış, insan hesabı ve mevcut adresten farklıysa ADAY olur.
 * Claim'ler `normalizeLoginClaims`'ten geçmiş olmalı (kırpma/şema burada yok).
 */
export function profileSyncFromClaims(params: {
  user: Pick<User, 'kind' | 'name' | 'avatarUrl' | 'email'>;
  claims: Pick<LoginClaims, 'name' | 'avatarUrl' | 'emailVerified'>;
  normalizedEmail: string | null;
  trustEmail: boolean;
  overwriteName: boolean;
}): ClaimsProfileSync {
  const { user, claims, normalizedEmail } = params;
  const patch: ClaimsProfileSync['patch'] = {};
  if (claims.name && (params.overwriteName || user.name !== claims.name)) patch.name = claims.name;
  if (claims.avatarUrl && claims.avatarUrl !== user.avatarUrl) patch.avatarUrl = claims.avatarUrl;
  const emailCandidate =
    normalizedEmail &&
    user.kind === 'user' &&
    normalizedEmail !== user.email &&
    isEmailVerified(
      { email: normalizedEmail, emailVerified: claims.emailVerified },
      params.trustEmail,
    )
      ? normalizedEmail
      : null;
  return { patch, emailCandidate };
}
