import type { LoginFailureReason, MembershipStatus, TokenScope, UserKind } from '@orbit/contracts';

/** `authenticate()` çıktısı — Fastify `request.auth`. Fastify tipleri buraya girmez. */
export type AuthState =
  | {
      kind: 'session';
      tenantId: string;
      tenantSlug: string;
      tenantDeletedAt: Date | null;
      sessionId: string;
      userId: string;
      userKind: UserKind;
      membership: { status: MembershipStatus; isTenantAdmin: boolean };
    }
  | {
      kind: 'api_token';
      tenantId: string;
      tenantSlug: string;
      tenantDeletedAt: Date | null;
      tokenId: string;
      userId: string;
      userKind: UserKind;
      scopes: readonly TokenScope[];
      membership: { status: MembershipStatus; isTenantAdmin: boolean };
    };

export interface Credential {
  /** `orbit_sid` / `__Host-orbit_sid` çerez değeri. */
  cookie?: string | undefined;
  /** `Authorization: Bearer …` başlığından ayıklanmış token. */
  bearer?: string | undefined;
}

export interface AuthenticateResult {
  state: AuthState | null;
  /** İstek çerez sundu ama geçersizdi/öldü → plugin çerezi temizler. */
  clearCookie: boolean;
  /** Kayan `last_seen_at` / `last_used_at` dokunması: auth tx'inin DIŞINDA, yanıt sonrası çağrılır. */
  touch: (() => Promise<void>) | null;
}

export interface LoginRejection {
  reason: LoginFailureReason;
  message: string;
}

export interface LoginSuccess {
  tenantId: string;
  userId: string;
  sessionId: string;
  /** `orbit_sid` çerez değeri (`<tenantId>.<secret>`). */
  sessionCookieValue: string;
  expiresAt: Date;
  /** Çerez `Max-Age` (sn), modülün saatiyle — route saat taşımaz (BG-18). */
  cookieMaxAgeSeconds: number;
  /** Mutlak yönlendirme: `WEB_URL` + flow çerezindeki temizlenmiş `returnTo` (BG-18). */
  redirectUrl: string;
}
