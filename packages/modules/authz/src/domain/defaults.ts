import type { BuiltinRoleKey, Permission } from '@orbit/contracts';

/** Varsayılan scheme adı (provisionTenantDefaults). */
export const DEFAULT_SCHEME_NAME = 'Default';

const ALL: readonly BuiltinRoleKey[] = ['admin', 'developer', 'viewer'];
const ADM_DEV: readonly BuiltinRoleKey[] = ['admin', 'developer'];
const ADM: readonly BuiltinRoleKey[] = ['admin'];

/**
 * `Default` scheme grant seti (plan Ek B; Jira benzeri). 46 satır; `anyone_logged_in`, `project_lead`,
 * `assignee`, `reporter` varsayılanda YOK — tenant yöneticisi ekler.
 */
export const DEFAULT_SCHEME_GRANTS: ReadonlyArray<{
  permission: Permission;
  roles: readonly BuiltinRoleKey[];
}> = [
  { permission: 'project.browse', roles: ALL },
  { permission: 'project.admin', roles: ADM },
  { permission: 'issue.create', roles: ADM_DEV },
  { permission: 'issue.edit', roles: ADM_DEV },
  { permission: 'issue.transition', roles: ADM_DEV },
  { permission: 'issue.assign', roles: ADM_DEV },
  { permission: 'issue.assignable', roles: ADM_DEV },
  { permission: 'issue.link', roles: ADM_DEV },
  { permission: 'issue.delete', roles: ADM },
  { permission: 'comment.add', roles: ALL },
  { permission: 'comment.edit_own', roles: ALL },
  { permission: 'comment.delete_own', roles: ALL },
  { permission: 'comment.edit_all', roles: ADM },
  { permission: 'comment.delete_all', roles: ADM },
  { permission: 'worklog.add', roles: ADM_DEV },
  { permission: 'worklog.edit_own', roles: ADM_DEV },
  { permission: 'worklog.delete_own', roles: ADM_DEV },
  { permission: 'worklog.edit_all', roles: ADM },
  { permission: 'worklog.delete_all', roles: ADM },
  { permission: 'attachment.add', roles: ALL },
  { permission: 'attachment.delete_own', roles: ALL },
  { permission: 'attachment.delete_all', roles: ADM },
  { permission: 'board.manage', roles: ADM },
  { permission: 'sprint.manage', roles: ADM_DEV },
];

/** Ek B'deki satır sayısı (test: 46). */
export const DEFAULT_SCHEME_GRANT_COUNT = DEFAULT_SCHEME_GRANTS.reduce(
  (sum, entry) => sum + entry.roles.length,
  0,
);
