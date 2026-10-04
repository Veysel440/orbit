/**
 * Drizzle şeması — tablo başına bir dosya, buradan re-export.
 *
 * Kural: şema dosyası, ilgili SQL migration ile AYNI PR'da güncellenir; şema ile DB'nin
 * uyuştuğu `pnpm db:generate` çıktısının boş olmasıyla doğrulanır (CI'da, ileride).
 *
 * Sahiplik: identity tabloları (tenants, users, user_identities, tenant_members, groups, group_members,
 * sessions, api_tokens) yalnızca @orbit/identity infrastructure'ından sorgulanır (ADR-0001 veri sahipliği;
 * kaynak taraması testi packages/db/test/unit/module-table-ownership.test.ts).
 */
export { outboxEvents, type OutboxEventInsert, type OutboxEventRow } from './outbox-events.js';
export { processedEvents, type ProcessedEventRow } from './processed-events.js';
export { tenants, type TenantInsert, type TenantRow } from './tenants.js';
export {
  userIdentities,
  users,
  type UserIdentityInsert,
  type UserIdentityRow,
  type UserInsert,
  type UserRow,
} from './users.js';
export { tenantMembers, type TenantMemberInsert, type TenantMemberRow } from './tenant-members.js';
export {
  GROUP_MEMBERS_GROUP_FK,
  groupMembers,
  groups,
  type GroupInsert,
  type GroupMemberRow,
  type GroupRow,
} from './groups.js';
export { sessions, type SessionInsert, type SessionRow } from './sessions.js';
export { apiTokens, type ApiTokenInsert, type ApiTokenRow } from './api-tokens.js';
// authz (0003_authz.sql) — yalnızca @orbit/authz infrastructure'ı sorgular (ADR-0004)
export {
  projectRoleActors,
  projectRoles,
  type ProjectRoleActorInsert,
  type ProjectRoleActorRow,
  type ProjectRoleInsert,
  type ProjectRoleRow,
} from './project-roles.js';
export {
  permissionGrants,
  permissionSchemes,
  projectPermissionSchemes,
  type GrantConditionColumn,
  type GranteeTypeColumn,
  type PermissionGrantInsert,
  type PermissionGrantRow,
  type PermissionSchemeInsert,
  type PermissionSchemeRow,
  type ProjectPermissionSchemeInsert,
  type ProjectPermissionSchemeRow,
} from './permission-schemes.js';
