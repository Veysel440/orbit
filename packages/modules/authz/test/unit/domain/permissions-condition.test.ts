import { ConflictError, EVENT_TYPE_RE, ValidationError } from '@orbit/core';
import {
  PERMISSIONS,
  PERMISSION_CATALOG,
  PermissionSchema,
  permissionMeta,
  scopeCovers,
  type Permission,
} from '@orbit/contracts';
import { describe, expect, it } from 'vitest';

import {
  BUILTIN_ROLES,
  DEFAULT_SCHEME_GRANTS,
  DEFAULT_SCHEME_GRANT_COUNT,
  PERMISSION_CATALOG_ENTRIES,
  conditionKey,
  conditionMatches,
  diffGrants,
  grantKey,
  isIssueScoped,
  isOwnPermission,
  normalizeCondition,
  parseCondition,
  requiredScope,
  tokenScopeAllows,
  validateGrantSpec,
} from '../../../src/index.js';
import { assertRoleDeletable, assertRoleRenameAllowed } from '../../../src/domain/role.js';
import { assertSchemeDeletable } from '../../../src/domain/scheme.js';

describe('permission catalog (plan §6.1)', () => {
  it('24 unique permissions, each classified, names match <group>.<action>', () => {
    expect(PERMISSIONS).toHaveLength(24);
    expect(new Set(PERMISSIONS).size).toBe(24);
    for (const permission of PERMISSIONS) {
      expect(permission).toMatch(/^[a-z]+\.[a-z_]+$/);
      expect(permission).toMatch(EVENT_TYPE_RE);
      const meta = permissionMeta(permission);
      expect(['project', 'issue']).toContain(meta.scopeClass);
      expect(['read', 'write', 'admin']).toContain(meta.tokenScope);
      expect(permission.startsWith(`${meta.group}.`)).toBe(true);
    }
    expect(PermissionSchema.safeParse('issue.edit_own').success).toBe(false); // K3: yok
    expect(PermissionSchema.safeParse('link.manage').success).toBe(false); // K14: issue.link
    expect(PermissionSchema.safeParse('project.view').success).toBe(false); // K5: project.browse
  });

  it('own permissions are exactly the five *_own; project-class = browse/admin/create/board/sprint', () => {
    expect(PERMISSIONS.filter(isOwnPermission)).toEqual([
      'comment.edit_own',
      'comment.delete_own',
      'worklog.edit_own',
      'worklog.delete_own',
      'attachment.delete_own',
    ]);
    expect(PERMISSIONS.filter((p) => !isIssueScoped(p))).toEqual([
      'project.browse',
      'project.admin',
      'issue.create',
      'board.manage',
      'sprint.manage',
    ]);
  });

  it('token scope classes: read ⊂ write ⊂ admin', () => {
    expect(requiredScope('project.browse')).toBe('read');
    expect(requiredScope('issue.edit')).toBe('write');
    expect(requiredScope('board.manage')).toBe('admin');
    expect(tokenScopeAllows(undefined, 'board.manage')).toBe(true);
    expect(tokenScopeAllows(['read'], 'issue.edit')).toBe(false);
    expect(tokenScopeAllows(['write'], 'issue.edit')).toBe(true);
    expect(tokenScopeAllows(['write'], 'sprint.manage')).toBe(false);
    expect(tokenScopeAllows(['admin'], 'sprint.manage')).toBe(true);
    expect(scopeCovers(['read', 'write'], 'write')).toBe(true);
    expect(PERMISSION_CATALOG_ENTRIES.map((e) => e.permission)).toEqual(PERMISSIONS);
    expect(PERMISSION_CATALOG_ENTRIES[0]).toEqual({
      permission: 'project.browse',
      ...PERMISSION_CATALOG['project.browse'],
    });
  });

  it('Default scheme grant set (Ek B) has 46 rows over known permissions; builtin roles are 3', () => {
    expect(DEFAULT_SCHEME_GRANT_COUNT).toBe(46);
    for (const entry of DEFAULT_SCHEME_GRANTS) expect(PERMISSIONS).toContain(entry.permission);
    expect(new Set(DEFAULT_SCHEME_GRANTS.map((e) => e.permission)).size).toBe(24);
    expect(BUILTIN_ROLES.map((r) => r.key)).toEqual(['admin', 'developer', 'viewer']);
  });
});

describe('condition (K4)', () => {
  it('matches: string, array (intersection), missing field, cf: field, AND semantics', () => {
    const attrs = {
      priority: 'low',
      labels: ['a', 'b'],
      'cf:0192a9c6-0000-7000-8000-000000000001': 'x',
    };
    expect(conditionMatches([{ field: 'priority', in: ['low', 'medium'] }], attrs)).toBe(true);
    expect(conditionMatches([{ field: 'priority', in: ['high'] }], attrs)).toBe(false);
    expect(conditionMatches([{ field: 'labels', in: ['b', 'z'] }], attrs)).toBe(true);
    expect(conditionMatches([{ field: 'labels', in: ['z'] }], attrs)).toBe(false);
    expect(conditionMatches([{ field: 'status', in: ['open'] }], attrs)).toBe(false); // alan yok → false
    expect(
      conditionMatches([{ field: 'cf:0192a9c6-0000-7000-8000-000000000001', in: ['x'] }], attrs),
    ).toBe(true);
    expect(
      conditionMatches(
        [
          { field: 'priority', in: ['low'] },
          { field: 'labels', in: ['z'] },
        ],
        attrs,
      ),
    ).toBe(false);
    expect(conditionMatches([], attrs)).toBe(true);
  });

  it('normalization is canonical: sorted fields, sorted+unique values; key equality', () => {
    const a = normalizeCondition([
      { field: 'priority', in: ['medium', 'low', 'low'] },
      { field: 'issue_type', in: ['bug'] },
    ]);
    const b = normalizeCondition([
      { field: 'issue_type', in: ['bug'] },
      { field: 'priority', in: ['low', 'medium'] },
    ]);
    expect(a).toEqual(b);
    expect(a[0]?.field).toBe('issue_type');
    expect(conditionKey(a)).toBe(conditionKey(b));
    expect(conditionKey(a)).not.toBe(conditionKey([{ field: 'priority', in: ['low'] }]));
  });

  it('validation issues carry paths: unknown field, duplicate field, empty in, > 5 clauses, > 50 values', () => {
    const issues = (input: unknown) => {
      try {
        parseCondition(input);
        return [];
      } catch (error) {
        expect(error).toBeInstanceOf(ValidationError);
        return (error as ValidationError).issues.map((i) => i.path);
      }
    };
    expect(issues([{ field: 'colour', in: ['x'] }])).toEqual(['0.field']);
    expect(
      issues([
        { field: 'priority', in: ['x'] },
        { field: 'priority', in: ['y'] },
      ]),
    ).toEqual(['']);
    expect(issues([{ field: 'priority', in: [] }])).toEqual(['0.in']);
    expect(
      issues(
        Array.from({ length: 6 }, (_, i) => ({
          field: `cf:0192a9c6-0000-7000-8000-00000000000${i}`,
          in: ['x'],
        })),
      ),
    ).toEqual(['']);
    expect(
      issues([{ field: 'labels', in: Array.from({ length: 51 }, (_, i) => `v${i}`) }]),
    ).toEqual(['0.in']);
    expect(issues([{ field: 'priority', in: ['x'], extra: 1 }])).toEqual(['0']);
    expect(parseCondition(undefined)).toEqual([]);
    expect(parseCondition(null)).toEqual([]);
  });
});

describe('scheme / role invariants (plan §6.3)', () => {
  it('validateGrantSpec: grantee id rules and issue-class rules', () => {
    const paths = (input: Parameters<typeof validateGrantSpec>[0]) => {
      try {
        validateGrantSpec(input);
        return [];
      } catch (error) {
        return (error as ValidationError).issues.map((i) => i.path);
      }
    };
    expect(paths({ permission: 'issue.edit', granteeType: 'user' })).toEqual(['granteeId']);
    expect(
      paths({
        permission: 'issue.edit',
        granteeType: 'assignee',
        granteeId: '0192a9c6-0000-7000-8000-000000000001',
      }),
    ).toEqual(['granteeId']);
    expect(
      paths({
        permission: 'project.browse',
        granteeType: 'anyone_logged_in',
        condition: [{ field: 'priority', in: ['low'] }],
      }),
    ).toEqual(['condition']);
    expect(paths({ permission: 'board.manage', granteeType: 'assignee' })).toEqual(['granteeType']);
    expect(
      paths({
        permission: 'sprint.manage',
        granteeType: 'reporter',
        condition: [{ field: 'priority', in: ['low'] }],
      }),
    ).toEqual(['condition', 'granteeType']);
    expect(
      validateGrantSpec({
        permission: 'issue.edit',
        granteeType: 'reporter',
        condition: [{ field: 'priority', in: ['medium', 'low'] }],
      }),
    ).toEqual({
      permission: 'issue.edit',
      granteeType: 'reporter',
      granteeId: null,
      condition: [{ field: 'priority', in: ['low', 'medium'] }],
    });
    expect(
      validateGrantSpec({
        permission: 'issue.create',
        granteeType: 'project_role',
        granteeId: '0192a9c6-0000-7000-8000-000000000001',
      }).granteeId,
    ).toBe('0192a9c6-0000-7000-8000-000000000001');
  });

  it('grantKey/diffGrants: set semantics with normalized conditions', () => {
    const base = {
      permission: 'issue.edit' as Permission,
      granteeType: 'reporter' as const,
      granteeId: null,
    };
    const current = [
      {
        ...base,
        id: 'g1',
        schemeId: 's',
        condition: [{ field: 'priority' as const, in: ['low', 'medium'] }],
        createdAt: new Date(),
        createdBy: null,
      },
      { ...base, id: 'g2', schemeId: 's', condition: [], createdAt: new Date(), createdBy: null },
    ];
    const desired = [
      { ...base, condition: [{ field: 'priority' as const, in: ['medium', 'low'] }] }, // aynı (normalize)
      { ...base, condition: [{ field: 'priority' as const, in: ['medium', 'low'] }] }, // tekrar
      { ...base, granteeType: 'assignee' as const, condition: [] }, // yeni
    ];
    const diff = diffGrants(current, desired);
    expect(diff.toAdd).toEqual([{ ...base, granteeType: 'assignee', condition: [] }]);
    expect(diff.toRemove.map((g) => g.id)).toEqual(['g2']);
    expect(grantKey(current[0]!)).toBe(grantKey(desired[0]!));
  });

  it('builtin role: rename/delete → 409; default/assigned scheme delete → 409', () => {
    const now = new Date();
    const admin = {
      id: 'r',
      name: 'Administrators',
      description: null,
      builtinKey: 'admin' as const,
      createdAt: now,
      updatedAt: now,
    };
    expect(() => assertRoleRenameAllowed(admin, 'Bosses')).toThrow(ConflictError);
    expect(() => assertRoleRenameAllowed(admin, 'Administrators')).not.toThrow();
    expect(() => assertRoleRenameAllowed(admin, undefined)).not.toThrow();
    expect(() => assertRoleDeletable(admin)).toThrow(ConflictError);
    expect(() => assertRoleDeletable({ ...admin, builtinKey: null })).not.toThrow();
    const scheme = {
      id: 's',
      name: 'X',
      description: null,
      isDefault: false,
      createdAt: now,
      updatedAt: now,
    };
    expect(() => assertSchemeDeletable({ ...scheme, isDefault: true }, 0)).toThrow(ConflictError);
    expect(() => assertSchemeDeletable(scheme, 2)).toThrow(ConflictError);
    expect(() => assertSchemeDeletable(scheme, 0)).not.toThrow();
  });
});
