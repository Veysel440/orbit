import { z } from 'zod';

import { UuidSchema } from './ids.js';
import { DescriptionSchema, NameSchema } from './identity.js';
import type { TokenScope } from './request-context.js';
import { safeText } from './text.js';

/**
 * authz modülü sözleşmeleri (M7-P3, ADR-0004, plan §6). İzin kataloğu kodda sabittir (tenant'a özel
 * permission tanımı yok — Jira'da da yok); grant/koşul/scope şekilleri ve `authz.changed` payload'ı burada.
 * Şemalar `.strict()`: bilinmeyen alan reddedilir. Domain kuralları (invariant'lar) modülde.
 */

// ---------- izin kataloğu (plan §6.1; 24 izin) ----------

export const PERMISSION_GROUPS = [
  'project',
  'issue',
  'comment',
  'worklog',
  'attachment',
  'board',
  'sprint',
] as const;
export type PermissionGroup = (typeof PERMISSION_GROUPS)[number];

/** `project`: issue bağlamı olmadan tam karar; `issue`: koşul ve assignee/reporter grantee'si yalnızca burada. */
export type PermissionScopeClass = 'project' | 'issue';

export interface PermissionMeta {
  group: PermissionGroup;
  scopeClass: PermissionScopeClass;
  /** `*_own`: `scope.ownerId` zorunlu; sahibi olmayan aktör reddedilir. */
  own: boolean;
  /** API token'ın taşıması gereken en düşük scope (read ⊂ write ⊂ admin). */
  tokenScope: TokenScope;
}

const project = (tokenScope: TokenScope): PermissionMeta => ({
  group: 'project',
  scopeClass: 'project',
  own: false,
  tokenScope,
});
const issueScoped = (group: PermissionGroup, own = false): PermissionMeta => ({
  group,
  scopeClass: 'issue',
  own,
  tokenScope: 'write',
});

export const PERMISSION_CATALOG = {
  'project.browse': project('read'),
  'project.admin': project('admin'),
  'issue.create': { group: 'issue', scopeClass: 'project', own: false, tokenScope: 'write' },
  'issue.edit': issueScoped('issue'),
  'issue.delete': issueScoped('issue'),
  'issue.transition': issueScoped('issue'),
  'issue.assign': issueScoped('issue'),
  'issue.link': issueScoped('issue'),
  /** "atanabilir": özne = hedef kullanıcı (usersWithPermission ile ters çözülür). */
  'issue.assignable': issueScoped('issue'),
  'comment.add': issueScoped('comment'),
  'comment.edit_all': issueScoped('comment'),
  'comment.delete_all': issueScoped('comment'),
  'comment.edit_own': issueScoped('comment', true),
  'comment.delete_own': issueScoped('comment', true),
  'worklog.add': issueScoped('worklog'),
  'worklog.edit_all': issueScoped('worklog'),
  'worklog.delete_all': issueScoped('worklog'),
  'worklog.edit_own': issueScoped('worklog', true),
  'worklog.delete_own': issueScoped('worklog', true),
  'attachment.add': issueScoped('attachment'),
  'attachment.delete_all': issueScoped('attachment'),
  'attachment.delete_own': issueScoped('attachment', true),
  'board.manage': { group: 'board', scopeClass: 'project', own: false, tokenScope: 'admin' },
  'sprint.manage': { group: 'sprint', scopeClass: 'project', own: false, tokenScope: 'admin' },
} as const satisfies Record<string, PermissionMeta>;

export type Permission = keyof typeof PERMISSION_CATALOG;
export const PERMISSIONS = Object.keys(PERMISSION_CATALOG) as readonly Permission[];
export const PermissionSchema = z.enum(PERMISSIONS as [Permission, ...Permission[]]);

export function permissionMeta(permission: Permission): PermissionMeta {
  return PERMISSION_CATALOG[permission];
}

// ---------- grantee / koşul ----------

export const GRANTEE_TYPES = [
  'anyone_logged_in',
  'user',
  'group',
  'project_role',
  'project_lead',
  'assignee',
  'reporter',
] as const;
export type GranteeType = (typeof GRANTEE_TYPES)[number];
export const GranteeTypeSchema = z.enum(GRANTEE_TYPES);

/** `grantee_id` taşıyan tipler (DB CHECK ile aynı). */
export const GRANTEE_TYPES_WITH_ID = ['user', 'group', 'project_role'] as const;
/** Issue'ya bağlı ("dinamik") grantee'ler: yalnızca `scope.issue` ile ve yalnızca issue sınıfı izinlerde. */
export const DYNAMIC_GRANTEE_TYPES = ['assignee', 'reporter'] as const;

export const CONDITION_FIELDS = ['priority', 'issue_type', 'status', 'labels'] as const;
export const CONDITION_FIELD_RE =
  /^(priority|issue_type|status|labels|cf:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
export type ConditionField = (typeof CONDITION_FIELDS)[number] | `cf:${string}`;
export const CONDITION_MAX_CLAUSES = 5;
export const CONDITION_MAX_VALUES = 50;

export const GrantConditionSchema = z
  .object({
    field: z
      .string()
      .max(48)
      .regex(CONDITION_FIELD_RE, 'Koşul alanı priority | issue_type | status | labels | cf:<uuid>')
      .transform((value) => value as ConditionField),
    /**
     * Değerler **id**'dir (status/issue_type adı değil; ADR-0004). Tek satır: kontrol karakteri ve eşsiz surrogate
     * yok — koşul `jsonb`'ye yazılır, NUL/eşsiz surrogate orada 22P05/22P02 → 500 veriyordu (BL-176).
     */
    in: z
      .array(safeText(z.string().trim().min(1).max(200)))
      .min(1)
      .max(CONDITION_MAX_VALUES),
  })
  .strict();

/**
 * Koşulun serileştirilmiş üst sınırı (BL-168). Klausül/değer sayıları tek başına ~49 KB'lık bir zarfa izin
 * veriyordu; 0004'ten önce btree'nin 2 704 B girdi sınırı bunu KAZARA kapatıyordu (54000 → 500). Artık tavan
 * açık: koşul authz L1/L2 cache'ine (L2 Redis rate limiter ile paylaşımlı) kural başına kopyalanarak akıyor.
 */
export const CONDITION_MAX_BYTES = 16 * 1024;
/**
 * Scheme başına TOPLAM koşul baytı (K-49, BL-175): grant başına tavan × `MAX_GRANTS_PER_SCHEME` 16 MB'lık bir
 * scheme'e izin veriyordu; o yük L1/L2 (paylaşımlı Redis), outbox payload'ı ve yanıtlara kopyalanır. Aynı ölçü.
 */
export const SCHEME_CONDITION_MAX_BYTES = 16 * CONDITION_MAX_BYTES;
/** Savunma katmanı: bugünkü şema yapısal olarak derinlik 3 üretir (dizi → nesne → dizi → dize). */
export const CONDITION_MAX_DEPTH = 4;
/** `details.reason` (emsal: `CURSOR_INVALID`) — istemci "koşulu küçült" mesajını kod üzerinden ayırt eder. */
export const CONDITION_TOO_LARGE = 'CONDITION_TOO_LARGE';

/** `[]` = koşulsuz. Klausüller VE ile bağlanır; alanlar tekil. Sıra domain'de normalize edilir. */
export const GrantConditionsSchema = z
  .array(GrantConditionSchema)
  .max(CONDITION_MAX_CLAUSES)
  .refine((clauses) => new Set(clauses.map((c) => c.field)).size === clauses.length, {
    message: 'Aynı koşul alanı birden çok kez verilemez',
  })
  .superRefine((clauses, ctx) => {
    const bytes = conditionByteLength(clauses);
    if (bytes > CONDITION_MAX_BYTES) {
      ctx.addIssue({
        code: 'custom',
        message: `Koşul en çok ${CONDITION_MAX_BYTES} bayt olabilir (${bytes})`,
        params: { reason: CONDITION_TOO_LARGE },
      });
    }
    if (jsonDepth(clauses) > CONDITION_MAX_DEPTH) {
      ctx.addIssue({
        code: 'custom',
        message: `Koşul en çok ${CONDITION_MAX_DEPTH} seviye derinlikte olabilir`,
        params: { reason: CONDITION_TOO_LARGE },
      });
    }
  });

const utf8 = new TextEncoder();

/**
 * Koşulun bütçe ölçüsü: kompakt JSON'un UTF-8 baytı (BG-32 — contracts şeması ile domain `conditionBytes` tek ölçü;
 * domain boş koşulu 0 sayar). `TextEncoder` (Node + tarayıcı) — `Buffer` bu paketi Node'a bağlardı; contracts ileride
 * `apps/web` paketine giriyor (`next.config.ts` `transpilePackages` notu).
 */
export function conditionByteLength(clauses: readonly GrantCondition[]): number {
  return utf8.encode(JSON.stringify(clauses)).length;
}

/** Dizi/nesne iç içe geçme derinliği; ilkel değer 1. */
function jsonDepth(value: unknown, depth = 1): number {
  if (Array.isArray(value)) {
    return value.reduce<number>((max, item) => Math.max(max, jsonDepth(item, depth + 1)), depth);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).reduce<number>(
      (max, item) => Math.max(max, jsonDepth(item, depth + 1)),
      depth,
    );
  }
  return depth;
}

export interface GrantCondition {
  field: ConditionField;
  /** Değerler id; zod çıktısıyla aynı şekil (mutable dizi) — domain normalize eder. */
  in: string[];
}

// ---------- karar girdileri ----------

/** Issue snapshot'ı: `attrs` anahtarları koşul `field` adlarıdır (issues modülü üretir; değerler id). */
export const IssueAuthzSnapshotSchema = z
  .object({
    id: UuidSchema,
    projectId: UuidSchema,
    assigneeId: UuidSchema.nullable(),
    reporterId: UuidSchema,
    attrs: z.record(z.string(), z.union([z.string(), z.array(z.string()).readonly()])),
  })
  .strict();
export type IssueAuthzSnapshot = z.infer<typeof IssueAuthzSnapshotSchema>;

export const AuthzScopeSchema = z
  .object({
    projectId: UuidSchema,
    issue: IssueAuthzSnapshotSchema.optional(),
    /** `*_own` izinler için alt varlığın sahibi (comment/worklog/attachment yazarı). */
    ownerId: UuidSchema.optional(),
  })
  .strict();
export type AuthzScope = z.infer<typeof AuthzScopeSchema>;

export const DECISION_REASONS = [
  'tenant_admin',
  'grant',
  'not_member',
  'token_scope',
  'not_owner',
  'owner_required',
  'no_grant',
] as const;
export type DecisionReason = (typeof DECISION_REASONS)[number];

export interface DecisionRule {
  granteeType: GranteeType;
  granteeId: string | null;
  /** `[]` = koşulsuz. */
  condition: GrantCondition[];
}

export interface Decision {
  allowed: boolean;
  reason: DecisionReason;
  /** `reason === 'grant'` iken izni veren kural (explain / tanılama). */
  rule?: DecisionRule;
}

// ---------- HTTP / komut girdileri ----------

export const RoleInput = z
  .object({ name: NameSchema, description: DescriptionSchema.optional() })
  .strict();
export type RoleInput = z.infer<typeof RoleInput>;

export const UpdateRoleInput = z
  .object({ name: NameSchema.optional(), description: DescriptionSchema.nullable().optional() })
  .strict();
export type UpdateRoleInput = z.infer<typeof UpdateRoleInput>;

export const SchemeInput = z
  .object({
    name: NameSchema,
    description: DescriptionSchema.optional(),
    /** Verilirse grant'ler bu scheme'den kopyalanır. */
    copyFromSchemeId: UuidSchema.optional(),
  })
  .strict();
export type SchemeInput = z.infer<typeof SchemeInput>;

export const UpdateSchemeInput = z
  .object({ name: NameSchema.optional(), description: DescriptionSchema.nullable().optional() })
  .strict();
export type UpdateSchemeInput = z.infer<typeof UpdateSchemeInput>;

export const SetDefaultSchemeInput = z.object({ schemeId: UuidSchema }).strict();
export type SetDefaultSchemeInput = z.infer<typeof SetDefaultSchemeInput>;

export const GrantInput = z
  .object({
    permission: PermissionSchema,
    granteeType: GranteeTypeSchema,
    granteeId: UuidSchema.optional(),
    condition: GrantConditionsSchema.optional(),
  })
  .strict();
export type GrantInput = z.infer<typeof GrantInput>;

export const MAX_GRANTS_PER_SCHEME = 1000;
export const ReplaceGrantsInput = z
  .object({ grants: z.array(GrantInput).max(MAX_GRANTS_PER_SCHEME) })
  .strict();
export type ReplaceGrantsInput = z.infer<typeof ReplaceGrantsInput>;

/** `null` → atama satırı silinir (tenant varsayılanına dön). */
export const AssignSchemeInput = z.object({ schemeId: UuidSchema.nullable() }).strict();
export type AssignSchemeInput = z.infer<typeof AssignSchemeInput>;

export const ROLE_ACTOR_TYPES = ['user', 'group'] as const;
export type RoleActorType = (typeof ROLE_ACTOR_TYPES)[number];
export const RoleActorSchema = z
  .object({ type: z.enum(ROLE_ACTOR_TYPES), id: UuidSchema })
  .strict();
export type RoleActor = z.infer<typeof RoleActorSchema>;

export const MAX_ACTORS_PER_PROJECT_ROLE = 5000;
export const SetRoleActorsInput = z
  .object({ actors: z.array(RoleActorSchema).max(MAX_ACTORS_PER_PROJECT_ROLE) })
  .strict();
export type SetRoleActorsInput = z.infer<typeof SetRoleActorsInput>;

/**
 * `:projectIdOrKey` — uuid ya da proje anahtarı (M1 anahtar regex'i gelene kadar serbest). Kontrol karakteri / eşsiz
 * surrogate yok: anahtar `ProjectsReadPort.findByKey` ile Postgres'e gider (NUL → 22021 → 500). Route ve application
 * (`resolveProjectId`) aynı şemayı kullanır — başka modül/CLI de korunur (A6a review).
 */
export const ProjectIdOrKeySchema = safeText(z.string().min(1).max(100));

/** M1 `createProject` aynı tx'te çağırır (ADR-0004 karar 5). */
export const InitProjectInput = z
  .object({ projectId: UuidSchema, creatorId: UuidSchema, leadId: UuidSchema.optional() })
  .strict();
export type InitProjectInput = z.infer<typeof InitProjectInput>;

// ---------- DTO'lar ----------

export const BUILTIN_ROLE_KEYS = ['admin', 'developer', 'viewer'] as const;
export type BuiltinRoleKey = (typeof BUILTIN_ROLE_KEYS)[number];

export interface RoleDto {
  id: string;
  name: string;
  description: string | null;
  builtinKey: BuiltinRoleKey | null;
  createdAt: string;
  updatedAt: string;
}

export const GrantDtoSchema = z
  .object({
    id: UuidSchema,
    schemeId: UuidSchema,
    permission: PermissionSchema,
    granteeType: GranteeTypeSchema,
    granteeId: UuidSchema.nullable(),
    condition: z.array(GrantConditionSchema),
    createdAt: z.string(),
  })
  .strict();
export type GrantDto = z.infer<typeof GrantDtoSchema>;

export interface SchemeDto {
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  /** `GET /permission-schemes/:id` ile dolar. */
  grants?: GrantDto[];
  /** Açık atama sayısı (varsayılan üzerinden gelen projeler sayılmaz). */
  projectCount?: number;
}

export interface ProjectRoleActorsDto {
  roleId: string;
  name: string;
  builtinKey: BuiltinRoleKey | null;
  actors: RoleActor[];
}

/** `inherited: true` → atama satırı yok, tenant varsayılanı kullanılıyor. */
export interface ProjectSchemeDto {
  schemeId: string;
  inherited: boolean;
}

/** `always`: statik koşulsuz kural; `conditional`: yalnızca dinamik (assignee/reporter) ya da koşullu kural. */
export interface EffectivePermissionDto {
  permission: Permission;
  kind: 'always' | 'conditional';
}

export type BrowsableProjectsDto = { all: true } | { all: false; projectIds: string[] };

export interface PermissionCatalogEntryDto extends PermissionMeta {
  permission: Permission;
}

// ---------- event: authz.changed (plan §8.1, docs/events.md) ----------

export const AUTHZ_EVENTS = { changed: 'authz.changed' } as const;

export const AuthzInvalidateSchema = z
  .object({
    tenant: z.literal(true).optional(),
    userIds: z.array(UuidSchema).optional(),
    projectIds: z.array(UuidSchema).optional(),
    browse: z.literal(true).optional(),
  })
  .strict();
export type AuthzInvalidate = z.infer<typeof AuthzInvalidateSchema>;

const RoleChange = z
  .object({
    kind: z.enum(['role.created', 'role.updated', 'role.deleted']),
    roleId: UuidSchema,
    name: z.string(),
    builtinKey: z.enum(BUILTIN_ROLE_KEYS).nullable(),
  })
  .strict();
const RoleActorsReplaced = z
  .object({
    kind: z.literal('role_actors.replaced'),
    projectId: UuidSchema,
    roleId: UuidSchema,
    added: z.array(RoleActorSchema),
    removed: z.array(RoleActorSchema),
  })
  .strict();
const SchemeChange = z
  .object({
    kind: z.enum(['scheme.created', 'scheme.updated', 'scheme.deleted']),
    schemeId: UuidSchema,
    name: z.string(),
    copiedFrom: UuidSchema.optional(),
  })
  .strict();
const SchemeDefaultChanged = z
  .object({
    kind: z.literal('scheme.default_changed'),
    schemeId: UuidSchema,
    previousSchemeId: UuidSchema,
  })
  .strict();
const GrantChange = z
  .object({
    kind: z.enum(['grant.added', 'grant.removed']),
    schemeId: UuidSchema,
    grant: GrantDtoSchema,
  })
  .strict();
const GrantsReplaced = z
  .object({
    kind: z.literal('grants.replaced'),
    schemeId: UuidSchema,
    added: z.array(GrantDtoSchema),
    removed: z.array(GrantDtoSchema),
  })
  .strict();
const ProjectSchemeAssigned = z
  .object({
    kind: z.literal('project_scheme.assigned'),
    projectId: UuidSchema,
    schemeId: UuidSchema.nullable(),
    previousSchemeId: UuidSchema.nullable(),
  })
  .strict();
const ProjectInitialized = z
  .object({
    kind: z.literal('project.initialized'),
    projectId: UuidSchema,
    schemeId: UuidSchema,
    adminUserIds: z.array(UuidSchema),
  })
  .strict();
const TenantProvisioned = z
  .object({
    kind: z.literal('tenant.provisioned'),
    roleIds: z.array(UuidSchema),
    defaultSchemeId: UuidSchema,
  })
  .strict();
/**
 * `role_deleted` artık üretilmez (A7b S3: rol silme ↔ grant yazımı kilitle sıralı, temizlik gerekmez) — stream'de / DLQ'da
 * kalmış eski event'ler parse edilsin diye şemada kalır. `member_invited` (A7b BG-68): yeniden davette kalıntı uzlaştırma.
 */
export const CLEANUP_CAUSES = [
  'group_deleted',
  'member_removed',
  'member_invited',
  'project_deleted',
  'role_deleted',
] as const;
export type CleanupCause = (typeof CLEANUP_CAUSES)[number];
const Cleanup = z
  .object({
    kind: z.literal('cleanup'),
    cause: z.enum(CLEANUP_CAUSES),
    removedActors: z.number().int().nonnegative(),
    removedGrants: z.number().int().nonnegative(),
    removedAssignments: z.number().int().nonnegative(),
  })
  .strict();

export const AuthzChangeSchema = z.discriminatedUnion('kind', [
  RoleChange,
  RoleActorsReplaced,
  SchemeChange,
  SchemeDefaultChanged,
  GrantChange,
  GrantsReplaced,
  ProjectSchemeAssigned,
  ProjectInitialized,
  TenantProvisioned,
  Cleanup,
]);
export type AuthzChange = z.infer<typeof AuthzChangeSchema>;

export const AuthzChangedPayloadSchema = z
  .object({ change: AuthzChangeSchema, invalidate: AuthzInvalidateSchema })
  .strict();
export type AuthzChangedPayload = z.infer<typeof AuthzChangedPayloadSchema>;

export const AUTHZ_AGGREGATE_TYPES = [
  'permission_scheme',
  'project_role',
  'project_authz',
  'tenant_authz',
] as const;
export type AuthzAggregateType = (typeof AUTHZ_AGGREGATE_TYPES)[number];
