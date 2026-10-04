import { z } from 'zod';

import { UuidSchema } from './ids.js';
import { PageQuery, type PageQuery as PageQueryInput } from './pagination.js';
import {
  type ACTOR_KINDS,
  MEMBERSHIP_STATUSES,
  MembershipStatusSchema,
  TOKEN_SCOPES,
  TokenScopeSchema,
  type MembershipStatus,
  type TokenScope,
} from './request-context.js';
import { safeText } from './text.js';

/**
 * identity modülü HTTP/komut sözleşmeleri (M7-P2). Şemalar `.strict()`: bilinmeyen alan reddedilir
 * (mass assignment). Limitler burada; domain kuralları (son admin, geçişler) modülde.
 */

// ---------- temel değer şemaları ----------

/** ASCII-only, küçük harfe normalize edilmiş e-posta (JS/PG locale farkı olmasın; plan K3). */
export const EMAIL_RE =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export const EmailSchema = z
  .string()
  .trim()
  .max(254)
  .transform((value) => value.toLowerCase())
  .refine((value) => EMAIL_RE.test(value) && !value.includes('..'), {
    message: 'Geçerli bir e-posta adresi girin (yalnızca ASCII karakterler)',
  });

/** Tenant slug: 3..40, küçük harf/rakam/tire, tire ile başlayıp bitmez (DB CHECK ile aynı). */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
export const SlugSchema = z
  .string()
  .trim()
  .transform((value) => value.toLowerCase())
  .refine((value) => SLUG_RE.test(value), {
    message: 'Slug 3-40 karakter, küçük harf/rakam/tire; tire ile başlayıp bitemez',
  });

/**
 * Ad: kontrol karakteri, eşsiz surrogate, bidi override/izolat ve sıfır genişlikli karakter yok (BL-176, BL-160/K-44 —
 * görünen ad sahteciliği; kontrol karakteri JSON'da 6 karaktere kaçar ve cursor uzunluk hesabını (A7-1) şişirir).
 * ZWJ/ZWNJ serbest (emoji dizileri, Farsça). IdP `name` claim'i aynı şemadan geçer; uymayan claim düşer.
 */
export const NameSchema = safeText(z.string().trim().min(1).max(100), { rejectInvisible: true });
/** Çok satırlı: `\t \n \r` serbest, diğer kontrol karakterleri + eşsiz surrogate ret (BL-176, K1). */
export const DescriptionSchema = safeText(z.string().trim().max(1000), { multiline: true });

/** Locale / saat dilimi: kontrol karakteri ve eşsiz surrogate yok (BL-195 — NUL `text`/`jsonb`'de 500 veriyordu). */
const LocaleSchema = safeText(z.string().trim().min(2).max(16));
const TimezoneSchema = safeText(z.string().trim().min(1).max(64));

/**
 * Avatar URL'si — hem `PATCH /me` hem IdP `picture` claim'i için tek şema (BL-07/BL-44): yalnızca http(s),
 * ≤ 2048, URL içinde kullanıcı adı/parola yok. `UserSummary.avatarUrl` tenant'ın tüm üyelerine döner;
 * `javascript:`/`data:` burada durur (stored XSS/phishing).
 */
export const AVATAR_URL_MAX = 2048;
export const AvatarUrlSchema = z
  .url({ protocol: /^https?$/ })
  .max(AVATAR_URL_MAX)
  .refine((value) => !hasUrlCredentials(value), {
    message: 'Avatar URL kullanıcı adı/parola içeremez',
  });

/** `z.url` başarısız olsa da refine koşar → parse edilemeyen değer "kimlik bilgisi yok" sayılır (asıl red URL kontrolünden gelir). */
function hasUrlCredentials(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.username !== '' || url.password !== '';
}
export const TENANT_PLANS = ['free', 'team', 'enterprise'] as const;
export type TenantPlan = (typeof TENANT_PLANS)[number];

export const TenantSettingsSchema = z
  .object({
    locale: LocaleSchema.optional(),
    timezone: TimezoneSchema.optional(),
  })
  .strict();
export type TenantSettings = z.infer<typeof TenantSettingsSchema>;

// ---------- komut girdileri ----------

export const CreateTenantInput = z
  .object({
    slug: SlugSchema,
    name: NameSchema,
    plan: z.enum(TENANT_PLANS).default('free'),
    admin: z.object({ email: EmailSchema, name: NameSchema.optional() }).strict(),
  })
  .strict();
export type CreateTenantInput = z.input<typeof CreateTenantInput>;

export const UpdateTenantInput = z
  .object({ name: NameSchema.optional(), settings: TenantSettingsSchema.optional() })
  .strict();
export type UpdateTenantInput = z.infer<typeof UpdateTenantInput>;

/** Login sonrası dönüş yolu üst sınırı — `StartLoginQuery` ve identity `sanitizeReturnTo` aynı sabiti kullanır. */
export const RETURN_TO_MAX = 512;

export const StartLoginQuery = z
  .object({
    tenant: SlugSchema,
    returnTo: z.string().max(RETURN_TO_MAX).optional(),
  })
  .strict();

export const DevLoginInput = z
  .object({ tenant: SlugSchema, email: EmailSchema, name: NameSchema.optional() })
  .strict();
export type DevLoginInput = z.infer<typeof DevLoginInput>;

export const InviteMemberInput = z
  .object({
    email: EmailSchema,
    name: NameSchema.optional(),
    isTenantAdmin: z.boolean().default(false),
  })
  .strict();
export type InviteMemberInput = z.input<typeof InviteMemberInput>;

export const UpdateMemberInput = z
  .object({
    status: z.enum(['active', 'suspended']).optional(),
    isTenantAdmin: z.boolean().optional(),
  })
  .strict()
  .refine((value) => value.status !== undefined || value.isTenantAdmin !== undefined, {
    message: 'status ya da isTenantAdmin verilmeli',
  });
export type UpdateMemberInput = z.infer<typeof UpdateMemberInput>;

/** `GET /members` — keyset sayfalı (ADR-0007): `PageQuery` + süzgeçler. */
export const MembersListQuery = PageQuery.extend({
  status: z.enum(MEMBERSHIP_STATUSES).optional(),
  /** Arama metni `ILIKE` parametresi olur: NUL 22021 → 500 veriyordu (BL-195). */
  q: safeText(z.string().trim().max(100)).optional(),
}).strict();
export interface MembersListQuery extends PageQueryInput {
  status?: MembershipStatus;
  q?: string;
}

export const UpdateProfileInput = z
  .object({
    name: NameSchema.optional(),
    avatarUrl: AvatarUrlSchema.nullable().optional(),
    locale: LocaleSchema.nullable().optional(),
    timezone: TimezoneSchema.nullable().optional(),
  })
  .strict();
export type UpdateProfileInput = z.infer<typeof UpdateProfileInput>;

export const GroupInput = z
  .object({ name: NameSchema, description: DescriptionSchema.nullable().optional() })
  .strict();
export type GroupInput = z.infer<typeof GroupInput>;

export const UpdateGroupInput = z
  .object({ name: NameSchema.optional(), description: DescriptionSchema.nullable().optional() })
  .strict();
export type UpdateGroupInput = z.infer<typeof UpdateGroupInput>;

/** `PUT /groups/:id/members` tek istekte en çok üye (BL-140 toplu gövde hesabının girdisi). */
export const MAX_GROUP_MEMBERS_PER_PUT = 10_000;
export const SetGroupMembersInput = z
  .object({ userIds: z.array(UuidSchema).max(MAX_GROUP_MEMBERS_PER_PUT) })
  .strict();
export type SetGroupMembersInput = z.infer<typeof SetGroupMembersInput>;

export const GroupMemberInput = z.object({ userId: UuidSchema }).strict();

/** API token ömrü: opsiyonel, gelecekte ve en çok 2 yıl (plan K9). */
export const API_TOKEN_MAX_TTL_MS = 2 * 365 * 24 * 60 * 60 * 1000;

export const CreateApiTokenInput = z
  .object({
    name: NameSchema,
    scopes: z
      .array(TokenScopeSchema)
      .min(1)
      .max(TOKEN_SCOPES.length)
      .refine((scopes) => new Set(scopes).size === scopes.length, {
        message: 'scopes tekrar edemez',
      }),
    expiresAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();
export type CreateApiTokenInput = z.infer<typeof CreateApiTokenInput>;

export const CreateServiceAccountInput = z.object({ name: NameSchema }).strict();
export type CreateServiceAccountInput = z.infer<typeof CreateServiceAccountInput>;

// ---------- DTO'lar ----------

export type UserKind = 'user' | 'service';

export interface UserSummary {
  id: string;
  name: string;
  avatarUrl: string | null;
  kind: UserKind;
}

export interface UserDto extends UserSummary {
  /** Yalnızca kendisine ve tenant admin'e gösterilir. */
  email: string | null;
  locale: string | null;
  timezone: string | null;
  createdAt: string;
}

export interface TenantDto {
  id: string;
  slug: string;
  name: string;
  plan: TenantPlan;
  settings: TenantSettings;
  createdAt: string;
}

/**
 * `invited` üyelik satırının görünen adı — e-postayı göremeyen aktör için (BL-55, K-05). Davetli kullanıcı global
 * tablodan başka tenant'ın profilini taşıyabilir; gerçek ad/avatar yalnızca `active` sonrası görünür. E-postayı
 * görebilen (tenant admin) yerel kısmı görür; yerel kısım da e-postanın parçası olduğu için burada gösterilmez.
 */
export const INVITED_MEMBER_DISPLAY_NAME = 'Davetli üye';

export interface MemberDto {
  user: UserSummary & { email?: string | null };
  status: MembershipStatus;
  isTenantAdmin: boolean;
  invitedAt: string | null;
  joinedAt: string | null;
  suspendedAt: string | null;
}

/**
 * Grup listesi öğesi (`GET /groups`). `memberCount` YOK (BL-53, K-17): satır başına sayım sayfa maliyetini toplam üye
 * sayısıyla büyütüyordu; sayı tekil uçlarda (`GroupDto`).
 */
export interface GroupSummaryDto {
  id: string;
  name: string;
  description: string | null;
  createdAt: string;
}

/** Tekil grup (`GET/PATCH /groups/:id`, `POST /groups`): özet + `count(*)` ile üye sayısı. */
export interface GroupDto extends GroupSummaryDto {
  memberCount: number;
}

/**
 * API token görünümü. `revokedAt` YOK (BL-170): liste yalnızca aktif token'ları döner (BL-48) ve iptal 204 ile
 * yanıtlanır → alan her zaman `null` olurdu. İptal izi `api_token.revoked` event'inde ve satırın `revoked_at`
 * sütununda durur.
 */
export interface ApiTokenDto {
  id: string;
  name: string;
  prefix: string;
  scopes: readonly TokenScope[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

export interface SessionDto {
  id: string;
  method: 'oidc' | 'dev';
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  current: boolean;
}

export interface MeResponse {
  user: UserDto;
  tenant: Pick<TenantDto, 'id' | 'slug' | 'name'>;
  membership: { status: MembershipStatus; isTenantAdmin: boolean };
  groupIds: string[];
  auth: { kind: (typeof ACTOR_KINDS)[number]; scopes?: readonly TokenScope[] };
  /**
   * Oturuma bağlı CSRF token'ı (ADR-0005 E1): çerezli mutasyon isteklerinde `X-CSRF-Token` başlığı olarak
   * geri gönderilir; API token ile kimliklenmişse `null` (Bearer muaf).
   */
  csrfToken: string | null;
}

/** `POST /auth/dev/login` yanıtı (yalnızca prod dışı): çerez `Set-Cookie` ile, CSRF token gövdede. */
export interface DevLoginResponse {
  tenantId: string;
  userId: string;
  expiresAt: string;
  csrfToken: string;
}

// ---------- event payload'ları (docs/events.md, identity satırları) ----------

export const IDENTITY_EVENTS = {
  tenantCreated: 'tenant.created',
  tenantUpdated: 'tenant.updated',
  userCreated: 'user.created',
  userUpdated: 'user.updated',
  memberInvited: 'tenant_member.invited',
  memberUpdated: 'tenant_member.updated',
  memberRemoved: 'tenant_member.removed',
  groupCreated: 'group.created',
  groupUpdated: 'group.updated',
  groupDeleted: 'group.deleted',
  groupMembersChanged: 'group_members.changed',
  sessionCreated: 'auth.session_created',
  sessionRevoked: 'auth.session_revoked',
  loginFailed: 'auth.login_failed',
  apiTokenCreated: 'api_token.created',
  apiTokenRevoked: 'api_token.revoked',
} as const;

/** `group_members.changed` / `group.deleted`: bu eşiğin üstünde listeler boşaltılır, `bulk: true` verilir. */
export const EVENT_USER_LIST_CAP = 500;

export interface FieldChange {
  field: string;
  from: unknown;
  to: unknown;
}

export interface TenantMemberUpdatedPayload {
  userId: string;
  status: MembershipStatus;
  isTenantAdmin: boolean;
  previous: { status: MembershipStatus; isTenantAdmin: boolean };
}

export interface TenantMemberInvitedPayload {
  userId: string;
  email: string | null;
  isTenantAdmin: boolean;
  invitedBy: string | null;
}

export interface TenantMemberRemovedPayload {
  userId: string;
  removedBy: string | null;
}

export interface GroupMembersChangedPayload {
  groupId: string;
  added: string[];
  removed: string[];
  bulk: boolean;
}

export interface GroupDeletedPayload {
  groupId: string;
  name: string;
  memberIds: string[];
  bulk: boolean;
}

/**
 * Consumer şemaları (BL-92): tek tanım, yukarıdaki interface'lere `satisfies z.ZodType<…>` ile bağlı (alan adı/tipi
 * ayrışırsa derleme kırılır). Toleranslı: `looseObject` bilinmeyen alanı kabul eder ve korur (geriye uyumlu
 * genişleme); uuid'ler `UuidSchema` ile küçük harfe iner (A6a öncesi outbox/stream'de kalmış BÜYÜK harfli değerler
 * okunur). Varsayılan yok: zorunlu alan eksikse parse başarısız — consumer'ların bozuk payload semantiği
 * `docs/events.md`'de. Listeler yayıncının tavanıyla (`EVENT_USER_LIST_CAP`) sınırlı; üstü sözleşme dışı.
 */
const EventUserList = z.array(UuidSchema).max(EVENT_USER_LIST_CAP);

export const TenantMemberUpdatedPayloadSchema = z.looseObject({
  userId: UuidSchema,
  status: MembershipStatusSchema,
  isTenantAdmin: z.boolean(),
  previous: z.looseObject({ status: MembershipStatusSchema, isTenantAdmin: z.boolean() }),
}) satisfies z.ZodType<TenantMemberUpdatedPayload>;

/** authz yalnızca `userId`'yi kullanır (BG-68 uzlaştırma tetikleyicisi); diğer alanlar audit/bildirim için. */
export const TenantMemberInvitedPayloadSchema = z.looseObject({
  userId: UuidSchema,
  email: z.string().nullable(),
  isTenantAdmin: z.boolean(),
  invitedBy: UuidSchema.nullable(),
}) satisfies z.ZodType<TenantMemberInvitedPayload>;

export const TenantMemberRemovedPayloadSchema = z.looseObject({
  userId: UuidSchema,
  removedBy: UuidSchema.nullable(),
}) satisfies z.ZodType<TenantMemberRemovedPayload>;

export const GroupMembersChangedPayloadSchema = z.looseObject({
  groupId: UuidSchema,
  added: EventUserList,
  removed: EventUserList,
  bulk: z.boolean(),
}) satisfies z.ZodType<GroupMembersChangedPayload>;

export const GroupDeletedPayloadSchema = z.looseObject({
  groupId: UuidSchema,
  name: z.string(),
  memberIds: EventUserList,
  bulk: z.boolean(),
}) satisfies z.ZodType<GroupDeletedPayload>;

export type LoginFailureReason =
  | 'NOT_A_MEMBER'
  | 'MEMBERSHIP_SUSPENDED'
  | 'EMAIL_NOT_VERIFIED'
  | 'FLOW_INVALID'
  | 'TENANT_NOT_FOUND'
  | 'IDP_ERROR';
