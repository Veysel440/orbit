import { readFileSync } from 'node:fs';

import { uuidv7 } from '@orbit/core';
import type {
  Actor,
  AuthzScope,
  BuiltinRoleKey,
  DecisionReason,
  GrantCondition,
  GranteeType,
  IssueAuthzSnapshot,
  MembershipStatus,
  Permission,
  TokenScope,
} from '@orbit/contracts';

import { DEFAULT_SCHEME_GRANTS } from '../domain/defaults.js';
import type { EffectiveRule, EffectiveRules } from '../domain/effective.js';
import { normalizeCondition } from '../domain/condition.js';
import type { ProjectRef } from '../application/ports.js';

/**
 * İzin matrisi dünyası (plan §11.3 / Ek A). Aynı dünya üç katmanda kullanılır: saf `evaluate()`
 * (`effectiveRulesFor` oracle'ı), in-memory repo (unit) ve gerçek Postgres+Redis (integration).
 * Adlar → uuid eşlemesi `buildWorld()` ile üretilir; integration seed'i provisioning'in yarattığı
 * rol/scheme id'lerini dünyaya geri yazar (`world.roles[X].id`).
 */

export const WORLD_USERS = [
  'alice',
  'bob',
  'carol',
  'dave',
  'erin',
  'frank',
  'grace',
  'ivan',
  'judy',
  'kate',
] as const;
export type WorldUser = (typeof WORLD_USERS)[number];
export const WORLD_GROUPS = ['qa', 'p2-admins'] as const;
export type WorldGroup = (typeof WORLD_GROUPS)[number];
export const WORLD_ROLES = ['ADM', 'DEV', 'VWR'] as const;
export type WorldRole = (typeof WORLD_ROLES)[number];
export const WORLD_SCHEMES = ['Default', 'Locked', 'Empty'] as const;
export type WorldScheme = (typeof WORLD_SCHEMES)[number];
export const WORLD_PROJECTS = ['P1', 'P2', 'P3', 'P9'] as const;
export type WorldProject = (typeof WORLD_PROJECTS)[number];
export const WORLD_ISSUES = ['I1', 'I2', 'I3', 'I4', 'I5', 'I6', 'I7'] as const;
export type WorldIssue = (typeof WORLD_ISSUES)[number];

export type WorldGrantee =
  | { type: 'role'; name: WorldRole }
  | { type: 'user'; name: WorldUser }
  | { type: 'group'; name: WorldGroup };

export interface WorldGrant {
  permission: Permission;
  granteeType: GranteeType;
  grantee?: WorldGrantee;
  condition?: GrantCondition[];
}

export type WorldActor = { type: 'user'; name: WorldUser } | { type: 'group'; name: WorldGroup };

export interface World {
  tenantId: string;
  users: Record<WorldUser, string>;
  membership: Record<WorldUser, { status: MembershipStatus; isTenantAdmin: boolean } | null>;
  groups: Record<WorldGroup, { id: string; members: WorldUser[] }>;
  roles: Record<WorldRole, { id: string; name: string; builtinKey: BuiltinRoleKey }>;
  schemes: Record<
    WorldScheme,
    { id: string; name: string; isDefault: boolean; grants: WorldGrant[] }
  >;
  projects: Record<
    WorldProject,
    {
      id: string;
      key: string;
      lead: WorldUser | null;
      /** null → atama satırı yok (tenant varsayılanı; güvenlik ağı yolu). */
      assignedScheme: WorldScheme | null;
      /** false → ProjectsReadPort bilmez (P9). */
      inPort: boolean;
    }
  >;
  roleActors: Array<{ project: WorldProject; role: WorldRole; actor: WorldActor }>;
  issues: Record<WorldIssue, IssueAuthzSnapshot>;
}

const role = (name: WorldRole): WorldGrantee => ({ type: 'role', name });
const user = (name: WorldUser): WorldGrantee => ({ type: 'user', name });
const group = (name: WorldGroup): WorldGrantee => ({ type: 'group', name });

const ROLE_KEY: Record<WorldRole, BuiltinRoleKey> = {
  ADM: 'admin',
  DEV: 'developer',
  VWR: 'viewer',
};
const ROLE_BY_KEY: Record<BuiltinRoleKey, WorldRole> = {
  admin: 'ADM',
  developer: 'DEV',
  viewer: 'VWR',
};
const ROLE_NAME: Record<WorldRole, string> = {
  ADM: 'Administrators',
  DEV: 'Developers',
  VWR: 'Viewers',
};

/** `Locked` scheme grant'leri (plan §11.3). */
export const LOCKED_GRANTS: WorldGrant[] = [
  { permission: 'project.browse', granteeType: 'project_role', grantee: role('DEV') },
  { permission: 'project.browse', granteeType: 'project_lead' },
  { permission: 'project.admin', granteeType: 'project_role', grantee: role('ADM') },
  { permission: 'project.admin', granteeType: 'project_lead' },
  { permission: 'issue.create', granteeType: 'project_role', grantee: role('DEV') },
  { permission: 'issue.edit', granteeType: 'assignee' },
  {
    permission: 'issue.edit',
    granteeType: 'reporter',
    condition: [{ field: 'priority', in: ['low', 'medium'] }],
  },
  { permission: 'issue.edit', granteeType: 'project_role', grantee: role('ADM') },
  { permission: 'issue.transition', granteeType: 'assignee' },
  { permission: 'issue.transition', granteeType: 'project_role', grantee: role('DEV') },
  { permission: 'issue.delete', granteeType: 'reporter' },
  {
    permission: 'issue.assign',
    granteeType: 'project_role',
    grantee: role('DEV'),
    condition: [{ field: 'issue_type', in: ['bug'] }],
  },
  { permission: 'issue.assignable', granteeType: 'anyone_logged_in' },
  { permission: 'comment.add', granteeType: 'anyone_logged_in' },
  { permission: 'comment.edit_own', granteeType: 'anyone_logged_in' },
  { permission: 'comment.delete_own', granteeType: 'assignee' },
  { permission: 'comment.delete_all', granteeType: 'project_lead' },
  { permission: 'worklog.add', granteeType: 'user', grantee: user('erin') },
  { permission: 'sprint.manage', granteeType: 'group', grantee: group('qa') },
  { permission: 'board.manage', granteeType: 'project_role', grantee: role('ADM') },
];

/** Ek B (`Default`) → WorldGrant listesi. */
export const DEFAULT_GRANTS: WorldGrant[] = DEFAULT_SCHEME_GRANTS.flatMap((entry) =>
  entry.roles.map((key) => ({
    permission: entry.permission,
    granteeType: 'project_role' as const,
    grantee: role(ROLE_BY_KEY[key]),
  })),
);

export function buildWorld(): World {
  const id = (): string => uuidv7();
  const users = Object.fromEntries(WORLD_USERS.map((name) => [name, id()])) as Record<
    WorldUser,
    string
  >;
  const active = { status: 'active' as const, isTenantAdmin: false };
  const issue = (
    project: WorldProject,
    assignee: WorldUser | null,
    reporter: WorldUser,
    attrs: Record<string, string>,
    projects: World['projects'],
  ): IssueAuthzSnapshot => ({
    id: id(),
    projectId: projects[project].id,
    assigneeId: assignee ? users[assignee] : null,
    reporterId: users[reporter],
    attrs,
  });

  const projects: World['projects'] = {
    P1: { id: id(), key: 'P1', lead: 'dave', assignedScheme: null, inPort: true },
    P2: { id: id(), key: 'P2', lead: 'bob', assignedScheme: 'Locked', inPort: true },
    P3: { id: id(), key: 'P3', lead: null, assignedScheme: 'Empty', inPort: true },
    P9: { id: id(), key: 'P9', lead: null, assignedScheme: null, inPort: false },
  };

  return {
    tenantId: id(),
    users,
    membership: {
      alice: { status: 'active', isTenantAdmin: true },
      bob: active,
      carol: active,
      dave: active,
      erin: active,
      frank: { status: 'suspended', isTenantAdmin: false },
      grace: null,
      ivan: active,
      judy: active,
      kate: { status: 'invited', isTenantAdmin: false },
    },
    groups: {
      qa: { id: id(), members: ['carol'] },
      'p2-admins': { id: id(), members: ['judy'] },
    },
    roles: {
      ADM: { id: id(), name: ROLE_NAME.ADM, builtinKey: ROLE_KEY.ADM },
      DEV: { id: id(), name: ROLE_NAME.DEV, builtinKey: ROLE_KEY.DEV },
      VWR: { id: id(), name: ROLE_NAME.VWR, builtinKey: ROLE_KEY.VWR },
    },
    schemes: {
      Default: { id: id(), name: 'Default', isDefault: true, grants: DEFAULT_GRANTS },
      Locked: { id: id(), name: 'Locked', isDefault: false, grants: LOCKED_GRANTS },
      Empty: { id: id(), name: 'Empty', isDefault: false, grants: [] },
    },
    projects,
    roleActors: [
      { project: 'P1', role: 'ADM', actor: { type: 'user', name: 'frank' } },
      { project: 'P1', role: 'DEV', actor: { type: 'user', name: 'bob' } },
      { project: 'P1', role: 'DEV', actor: { type: 'user', name: 'grace' } },
      { project: 'P1', role: 'VWR', actor: { type: 'group', name: 'qa' } },
      { project: 'P2', role: 'DEV', actor: { type: 'user', name: 'ivan' } },
      { project: 'P2', role: 'ADM', actor: { type: 'group', name: 'p2-admins' } },
      { project: 'P3', role: 'DEV', actor: { type: 'user', name: 'bob' } },
    ],
    issues: {
      I1: issue('P1', 'bob', 'carol', { priority: 'high', issue_type: 'task' }, projects),
      I2: issue('P2', 'ivan', 'bob', { priority: 'low', issue_type: 'bug' }, projects),
      I3: issue('P2', 'erin', 'carol', { priority: 'high', issue_type: 'task' }, projects),
      I4: issue('P3', 'bob', 'bob', { priority: 'low', issue_type: 'bug' }, projects),
      I5: issue('P2', null, 'dave', { priority: 'medium', issue_type: 'bug' }, projects),
      I6: issue('P2', null, 'bob', { priority: 'high', issue_type: 'task' }, projects),
      I7: issue('P2', null, 'judy', { priority: 'high' }, projects),
    },
  };
}

// ---------- yardımcılar ----------

export function granteeId(world: World, grantee: WorldGrantee | undefined): string | null {
  if (!grantee) return null;
  switch (grantee.type) {
    case 'role':
      return world.roles[grantee.name].id;
    case 'user':
      return world.users[grantee.name];
    case 'group':
      return world.groups[grantee.name].id;
  }
}

export function actorId(world: World, actor: WorldActor): string {
  return actor.type === 'user' ? world.users[actor.name] : world.groups[actor.name].id;
}

export function groupsOf(world: World, name: WorldUser): WorldGroup[] {
  return WORLD_GROUPS.filter((g) => world.groups[g].members.includes(name));
}

export function projectRef(world: World, name: WorldProject): ProjectRef {
  const project = world.projects[name];
  return {
    id: project.id,
    key: project.key,
    leadId: project.lead ? world.users[project.lead] : null,
    archived: false,
  };
}

/** `bob@token:read` → aktör (`kind: 'api_token'`), `alice` → oturum (`kind: 'user'`). */
export function parseSubject(subject: string): { user: WorldUser; tokenScopes?: TokenScope[] } {
  const [name, token] = subject.split('@');
  if (!name || !WORLD_USERS.includes(name as WorldUser))
    throw new Error(`bilinmeyen özne: ${subject}`);
  if (!token) return { user: name as WorldUser };
  const scope = token.replace(/^token:/, '') as TokenScope;
  return { user: name as WorldUser, tokenScopes: [scope] };
}

export function actorFor(world: World, subject: string): Actor {
  const parsed = parseSubject(subject);
  return parsed.tokenScopes
    ? { userId: world.users[parsed.user], kind: 'api_token', tokenScopes: parsed.tokenScopes }
    : { userId: world.users[parsed.user], kind: 'user' };
}

export interface MatrixRow {
  id: string;
  subject: string;
  project: WorldProject;
  permission: Permission;
  issue: WorldIssue | '';
  owner: WorldUser | '';
  expected: 'allow' | 'deny';
  reason: DecisionReason;
  http: 200 | 403 | 404;
  note: string;
}

/** `permission-matrix.csv` yükleyici (tırnak yok; `note` virgül içeremez). */
export function loadMatrix(csvPath: string): MatrixRow[] {
  const lines = readFileSync(csvPath, 'utf8').trim().split(/\r?\n/);
  const header = lines.shift();
  if (header !== 'id,subject,project,permission,issue,owner,expected,reason,http,note') {
    throw new Error(`matris başlığı beklenen değil: ${header}`);
  }
  return lines.map((line) => {
    const [id, subject, project, permission, issue, owner, expected, reason, http, ...note] =
      line.split(',');
    return {
      id: id ?? '',
      subject: subject ?? '',
      project: project as WorldProject,
      permission: permission as Permission,
      issue: (issue ?? '') as WorldIssue | '',
      owner: (owner ?? '') as WorldUser | '',
      expected: expected as 'allow' | 'deny',
      reason: reason as DecisionReason,
      http: Number(http) as 200 | 403 | 404,
      note: note.join(','),
    };
  });
}

export function scopeFor(
  world: World,
  row: Pick<MatrixRow, 'project' | 'issue' | 'owner'>,
): AuthzScope {
  const scope: AuthzScope = { projectId: world.projects[row.project].id };
  if (row.issue) scope.issue = world.issues[row.issue];
  if (row.owner) scope.ownerId = world.users[row.owner];
  return scope;
}

/**
 * Saf oracle: dünya → (kullanıcı, proje) etkin kurallar. Repository/loader'dan BAĞIMSIZ ikinci uygulama —
 * SQL/in-memory ile ayrışırsa matris testi yakalar.
 */
export function effectiveRulesFor(
  world: World,
  name: WorldUser,
  projectName: WorldProject,
): EffectiveRules {
  const membership = world.membership[name];
  const project = world.projects[projectName];
  const schemeName: WorldScheme = project.assignedScheme ?? 'Default';
  const scheme = world.schemes[schemeName];
  if (!membership || membership.status !== 'active') {
    return {
      membership: membership?.status ?? 'none',
      isTenantAdmin: membership?.isTenantAdmin ?? false,
      schemeId: scheme.id,
      isLead: false,
      rules: [],
    };
  }
  const isLead = project.inPort && project.lead === name;
  const myGroups = groupsOf(world, name);
  const myRoles = new Set(
    world.roleActors
      .filter(
        (ra) =>
          ra.project === projectName &&
          ((ra.actor.type === 'user' && ra.actor.name === name) ||
            (ra.actor.type === 'group' && myGroups.includes(ra.actor.name))),
      )
      .map((ra) => ra.role),
  );
  const rules: EffectiveRule[] = scheme.grants
    .filter((grant) => {
      switch (grant.granteeType) {
        case 'anyone_logged_in':
        case 'assignee':
        case 'reporter':
          return true;
        case 'user':
          return grant.grantee?.type === 'user' && grant.grantee.name === name;
        case 'group':
          return grant.grantee?.type === 'group' && myGroups.includes(grant.grantee.name);
        case 'project_lead':
          return isLead;
        case 'project_role':
          return grant.grantee?.type === 'role' && myRoles.has(grant.grantee.name);
      }
    })
    .map((grant) => ({
      permission: grant.permission,
      granteeType: grant.granteeType,
      granteeId: granteeId(world, grant.grantee),
      condition: normalizeCondition(grant.condition ?? []),
    }));
  return {
    membership: 'active',
    isTenantAdmin: membership.isTenantAdmin,
    schemeId: scheme.id,
    isLead,
    rules,
  };
}

/** Beklenen browsable kümeleri (plan §11.1 `domain/browse.test.ts`). */
export const EXPECTED_BROWSABLE: Record<WorldUser, 'all' | WorldProject[]> = {
  alice: 'all',
  bob: ['P1', 'P2'],
  carol: ['P1'],
  dave: [],
  erin: [],
  frank: [],
  grace: [],
  ivan: ['P2'],
  judy: [],
  kate: [],
};
