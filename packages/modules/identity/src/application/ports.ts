import type { Clock, CursorCodec, DbInstant, Logger, OutboxPort } from '@orbit/core';
import type { MembershipStatus, TokenScope, UserKind } from '@orbit/contracts';
import type { GlobalExecutor, TenantTx } from '@orbit/db';

import type { Group } from '../domain/group.js';
import type { Membership } from '../domain/membership.js';
import type { LoginClaims } from '../domain/oidc-claims.js';
import type { SessionPolicy, SessionRevokeReason } from '../domain/session.js';
import type { Tenant } from '../domain/tenant.js';
import type { User } from '../domain/user.js';

/**
 * Application katmanının dış dünyaya açılan kapıları (ADR-0001 "deps fabrikası", DI container yok).
 * Gerçek adaptörler `infrastructure/`, fake'ler `test/` altında.
 */

export interface IdentityLink {
  id: string;
  userId: string;
  issuer: string;
  subject: string;
  email: string | null;
  lastLoginAt: Date | null;
  createdAt: Date;
}

export interface MemberWithUser extends Membership {
  user: User;
}

/**
 * Üyelik özeti (A7b, BL-52): users join'i yok. `since` = `tenant_members.created_at` (DB `clock_timestamp()`, ms'e
 * kırpılmış `Date` — yalnızca kaba karşılaştırma); `sinceExact` aynı anın µs kanonik UTC metni (`DbInstant`) — kesin sınır
 * SQL'de bununla karşılaştırılır.
 */
export interface MembershipState {
  userId: string;
  status: MembershipStatus;
  isTenantAdmin: boolean;
  since: Date;
  sinceExact: DbInstant;
}

/** Yeni üyelik: `createdAt` DB'de damgalanır (`clock_timestamp()`, A7b S2) — çağıranın saati yazılmaz. */
export type NewMembership = Omit<Membership, 'createdAt'>;

/** Referans kilidi (FK emülasyonu, A7b): `FOR KEY SHARE` — satır tx bitene kadar silinemez, güncellenebilir. */
export interface ReferenceLockOption {
  lock?: 'key_share';
}

export interface SessionRecord {
  id: string;
  tenantId: string;
  userId: string;
  secretHash: string;
  method: 'oidc' | 'dev';
  ip: string | null;
  userAgent: string | null;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  revokeReason: string | null;
}

export interface ApiTokenRecord {
  id: string;
  tenantId: string;
  userId: string;
  name: string;
  secretHash: string;
  tokenPrefix: string;
  scopes: TokenScope[];
  createdBy: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

/** authenticate() join sonucu: kimlik bilgisiyle birlikte üyelik, kullanıcı türü ve tenant durumu. */
export interface AuthLookup {
  membership: { status: MembershipStatus; isTenantAdmin: boolean };
  user: { kind: UserKind };
  tenant: { slug: string; deletedAt: Date | null };
}

/** Keyset liste parametreleri (ADR-0007): `after*` = cursor'dan çözülen sıralama anahtarı; `limit` = sayfa + 1. */
export interface MembersListParams {
  status?: MembershipStatus;
  /** `users.kind` süzgeci (servis hesapları listesi). */
  kind?: UserKind;
  /**
   * ad (ve `searchEmail` ise e-posta) içinde arama (ILIKE). `invited` satırın adı aranmaz (BL-55: DTO'da gerçek ad
   * görünmez) — davetli yalnızca e-postayla (`searchEmail`) eşleşir.
   */
  q?: string;
  /**
   * E-posta sütunu aramaya dahil mi — yalnızca e-postayı görebilen aktör için `true`: gizli e-posta
   * `q` ile parça parça kurulamasın (arama kehaneti; security-auditor A7 MEDIUM).
   */
  searchEmail?: boolean;
  /** keyset: bu user_id'den sonrası (`ORDER BY user_id`). */
  afterUserId?: string;
  limit: number;
}

export interface GroupsListParams {
  /** keyset: `(lower(name), id) > (nameKey, id)`. */
  after?: { nameKey: string; id: string };
  limit: number;
}

export interface GroupMembersListParams {
  afterUserId?: string;
  limit: number;
}

/**
 * Liste satırı: `nameKey` = DB'nin `lower(name)` değeri — cursor anahtarı WHERE ile aynı fonksiyondan gelir.
 * Üye sayısı YOK (BL-53): satır başına sayım sayfayı toplam üye sayısıyla büyütür; sayı `groups.memberCount` ile tekil uçta.
 */
export interface GroupListRow extends Group {
  nameKey: string;
}

/** `purgeBatch` sonucu: bu turda silinen satır sayısı ve "elverişli satır kalmadı" bilgisi. */
export interface SessionPurgeBatch {
  deleted: number;
  /** İki dalda da limitten az satır silindi → tenant için temizlik bitti. */
  done: boolean;
}

export interface IdentityRepository {
  tenants: {
    /** Global okuma: tenant bağlamı gerekmez (login öncesi). */
    findBySlug(exec: GlobalExecutor, slug: string): Promise<Tenant | null>;
    findById(exec: GlobalExecutor, id: string): Promise<Tenant | null>;
    /** Silinmemiş tüm tenant'lar (purge job gibi tenant tenant yürüyen işler için). */
    listActive(exec: GlobalExecutor): Promise<Array<Pick<Tenant, 'id' | 'slug'>>>;
    insert(tx: TenantTx, tenant: Tenant): Promise<void>;
    update(
      tx: TenantTx,
      id: string,
      patch: { name?: string; settings?: Tenant['settings']; updatedAt: Date },
    ): Promise<Tenant | null>;
  };
  users: {
    findById(exec: GlobalExecutor, id: string): Promise<User | null>;
    findByEmail(exec: GlobalExecutor, email: string): Promise<User | null>;
    insert(tx: TenantTx, user: User): Promise<void>;
    update(
      tx: TenantTx,
      id: string,
      patch: Partial<Pick<User, 'name' | 'avatarUrl' | 'locale' | 'timezone' | 'email'>> & {
        updatedAt: Date;
      },
    ): Promise<User | null>;
    findLink(exec: GlobalExecutor, issuer: string, subject: string): Promise<IdentityLink | null>;
    insertLink(tx: TenantTx, link: IdentityLink): Promise<void>;
    touchLink(
      tx: TenantTx,
      id: string,
      patch: { email: string | null; lastLoginAt: Date },
    ): Promise<void>;
  };
  members: {
    /** `lock: 'update'` → `FOR UPDATE OF tenant_members` (users satırı kilitlenmez; removeMember, A7b). */
    find(tx: TenantTx, userId: string, opts?: { lock?: 'update' }): Promise<MemberWithUser | null>;
    /**
     * Toplu üyelik özeti (BL-52): tek `user_id = ANY` sorgusu, users join'siz, `ORDER BY user_id` (kilitler bu sırayla);
     * üye olmayan / başka tenant'ın id'si dönmez; boş liste → [] (sorgu yok).
     */
    states(
      tx: TenantTx,
      userIds: readonly string[],
      opts?: ReferenceLockOption,
    ): Promise<MembershipState[]>;
    /**
     * Bu tenant'ın verilen kullanıcılara ait üyelikleri (her durum), kullanıcıyla join; üye olmayan / başka tenant'ın
     * kullanıcısı dönmez (BG-44 — görüntü verisi global `users`'tan değil üyelikten okunur). Sıra vaat edilmez.
     */
    findManyByUserIds(tx: TenantTx, userIds: readonly string[]): Promise<MemberWithUser[]>;
    insert(tx: TenantTx, membership: NewMembership): Promise<void>;
    update(
      tx: TenantTx,
      userId: string,
      patch: Partial<Pick<Membership, 'status' | 'isTenantAdmin' | 'joinedAt' | 'suspendedAt'>> & {
        updatedAt: Date;
      },
    ): Promise<Membership | null>;
    delete(tx: TenantTx, userId: string): Promise<boolean>;
    list(tx: TenantTx, params: MembersListParams): Promise<MemberWithUser[]>;
    /** Aktif + admin + kind='user' olan, verilen kullanıcı dışındaki üye sayısı. */
    countOtherActiveAdmins(tx: TenantTx, excludeUserId: string): Promise<number>;
    /** Son-admin invariant'ı için tx-scoped advisory lock; tx'in İLK yazımından önce çağrılır. */
    lockAdminGuard(tx: TenantTx): Promise<void>;
    listActiveUserIds(tx: TenantTx): Promise<string[]>;
  };
  groups: {
    /**
     * `lock: 'no_key_update'` → üyelik yazımları grup satırında sıralı (BG-77 kapasite); `'update'` → deleteGroup
     * (üye listesi silmeyle tutarlı, BL-198). Sıra: G → M (kanonik S → R → G → M).
     */
    findById(
      tx: TenantTx,
      id: string,
      opts?: { lock?: 'update' | 'no_key_update' },
    ): Promise<Group | null>;
    /** Var olan grup id'leri (`ORDER BY id`, küçük harf); boş liste → []. */
    existingIds(
      tx: TenantTx,
      ids: readonly string[],
      opts?: ReferenceLockOption,
    ): Promise<string[]>;
    /** `ORDER BY lower(name), id` — keyset (unique index `groups_name`). */
    list(tx: TenantTx, params: GroupsListParams): Promise<GroupListRow[]>;
    /** Grup üyeleri + üyelik + kullanıcı tek sorguda (N+1 yok), `ORDER BY user_id` keyset. */
    listMembers(
      tx: TenantTx,
      groupId: string,
      params: GroupMembersListParams,
    ): Promise<MemberWithUser[]>;
    count(tx: TenantTx): Promise<number>;
    insert(tx: TenantTx, group: Group): Promise<void>;
    update(
      tx: TenantTx,
      id: string,
      patch: { name?: string; description?: string | null; updatedAt: Date },
    ): Promise<Group | null>;
    delete(tx: TenantTx, id: string): Promise<boolean>;
    /**
     * Üye listesi `ORDER BY user_id` (≤ 10 000) — replace diff'i ve read-port tam liste; `group.deleted` event'i
     * `limit: EVENT_USER_LIST_CAP + 1` ile (A7a S4). Sayım için değil (BL-51).
     */
    memberIds(tx: TenantTx, groupId: string, opts?: { limit?: number }): Promise<string[]>;
    /** `count(*)` (index-only, satır taşımaz) — detay DTO'su ve kapasite kontrolü (BL-51). */
    memberCount(tx: TenantTx, groupId: string): Promise<number>;
    /** Tek üyelik kontrolü (PK / `group_members_by_user`). */
    isMember(tx: TenantTx, groupId: string, userId: string): Promise<boolean>;
    groupIdsOf(tx: TenantTx, userId: string): Promise<string[]>;
    addMembers(
      tx: TenantTx,
      groupId: string,
      userIds: readonly string[],
      addedBy: string | null,
      at: Date,
    ): Promise<void>;
    removeMembers(tx: TenantTx, groupId: string, userIds: readonly string[]): Promise<void>;
  };
  sessions: {
    insert(tx: TenantTx, session: SessionRecord): Promise<void>;
    findForAuth(
      tx: TenantTx,
      secretHash: string,
    ): Promise<{ session: SessionRecord; lookup: AuthLookup } | null>;
    findById(tx: TenantTx, id: string): Promise<SessionRecord | null>;
    /** `last_seen_at` yalnızca eşikten eskiyse güncellenir (koşullu UPDATE). */
    touch(tx: TenantTx, id: string, lastSeenAt: Date, ifOlderThan: Date): Promise<void>;
    revoke(tx: TenantTx, id: string, reason: SessionRevokeReason, at: Date): Promise<boolean>;
    /** Kullanıcının `exceptId` dışındaki canlı oturumlarını iptal eder; iptal edilen id'leri döner. */
    revokeAllForUser(
      tx: TenantTx,
      userId: string,
      reason: SessionRevokeReason,
      at: Date,
      exceptId: string,
    ): Promise<string[]>;
    /** revoked_at IS NULL AND expires_at > now — idle süzgeci uygulamada. */
    listUnrevokedForUser(tx: TenantTx, userId: string, now: Date): Promise<SessionRecord[]>;
    /**
     * Süresi geçmiş (`expires_at < before`) ve iptal edilmiş (`revoked_at < before`) oturumların EN ÇOK `limit`
     * satırlık bir turunu siler. İki dal AYRI ifadelerdir: tek `OR` sorgusu iptal dalında index kullanamıyordu
     * (BL-49; `sessions_by_expiry` + `sessions_by_revoked`). Döngü ÇAĞIRANDA (`jobs/purge-sessions.ts`) ve her
     * tur kendi tx'inde → kilitler ve xmin ufku tur başına serbest kalır, yarıda kesilen temizlik sonraki
     * koşuda kaldığı yerden devam eder.
     */
    purgeBatch(tx: TenantTx, before: Date, limit: number): Promise<SessionPurgeBatch>;
  };
  apiTokens: {
    insert(tx: TenantTx, token: ApiTokenRecord): Promise<void>;
    findForAuth(
      tx: TenantTx,
      secretHash: string,
    ): Promise<{ token: ApiTokenRecord; lookup: AuthLookup } | null>;
    findById(tx: TenantTx, id: string): Promise<ApiTokenRecord | null>;
    touch(tx: TenantTx, id: string, lastUsedAt: Date, ifOlderThan: Date): Promise<void>;
    revoke(tx: TenantTx, id: string, at: Date): Promise<ApiTokenRecord | null>;
    listForUser(tx: TenantTx, userId: string): Promise<ApiTokenRecord[]>;
    countActiveForUser(tx: TenantTx, userId: string, now: Date): Promise<number>;
    /**
     * Kullanıcı başına token kapasitesi için tx-scoped advisory lock (BG-21); `countActiveForUser`'dan önce çağrılır.
     * Tenant anahtarı tutamaktan (BL-72 kalıbı), GUC'tan değil.
     */
    lockCapacity(tx: TenantTx, userId: string): Promise<void>;
  };
}

/** OIDC istemci kapısı — tek adaptör `openid-client`; testte fake / in-process mock IdP. */
export interface OidcPort {
  buildAuthorizationUrl(params: {
    state: string;
    nonce: string;
    codeChallenge: string;
    redirectUri: string;
    scopes: string;
  }): Promise<string>;
  /** `callbackUrl` = OIDC_REDIRECT_URI + gelen query (request.url'den DEĞİL — plan K17). */
  exchangeCode(params: {
    callbackUrl: URL;
    codeVerifier: string;
    expectedState: string;
    expectedNonce: string;
  }): Promise<LoginClaims>;
}

export class OidcExchangeError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'OidcExchangeError';
  }
}

export interface FlowState {
  state: string;
  nonce: string;
  codeVerifier: string;
  tenantId: string;
  returnTo: string;
}

/** Şifreli (JWE) akış çerezi kodlayıcısı; `open` bozuk/süresi dolmuş değerde null döner. */
export interface FlowCookieCodec {
  seal(flow: FlowState, ttlSeconds: number): Promise<string>;
  open(value: string): Promise<FlowState | null>;
}

/** authz.provisionTenantDefaults (M7-P3) için port; P2'de no-op + warn. */
export interface TenantProvisioningPort {
  provision(tx: TenantTx, params: { tenantId: string; actorId: string | null }): Promise<void>;
}

export interface OidcSettings {
  redirectUri: string;
  /** Boşlukla ayrılmış scope'lar; varsayılan `openid email profile`. */
  scopes: string;
  /** `email_verified` claim'i vermeyen IdP'ler için operatör onayı (plan K16). */
  trustEmail: boolean;
}

export interface IdentityDeps {
  clock: Clock;
  log: Logger;
  repo: IdentityRepository;
  outbox: OutboxPort<TenantTx>;
  /** Liste cursor'ları (ADR-0007): composition root `HKDF(AUTH_SECRET, 'orbit-cursor-v1')`; testte sabit anahtar. */
  cursors: CursorCodec;
  /** Oturuma bağlı CSRF token anahtarı (ADR-0005 E1): `HKDF(AUTH_SECRET, 'orbit-csrf-v1')`, ≥ 32 bayt. */
  csrfKey: Uint8Array;
  oidc: OidcPort;
  flowCookie: FlowCookieCodec;
  provisioning: TenantProvisioningPort;
  sessionPolicy: SessionPolicy;
  oidcSettings: OidcSettings;
  /** Login sonrası dönüş origin'i (returnTo yalnızca bu origin altında). */
  webUrl: string;
  /** `POST /auth/dev/login` (yalnızca prod dışı; kapalıyken route kaydedilmez). */
  devLoginEnabled: boolean;
}
