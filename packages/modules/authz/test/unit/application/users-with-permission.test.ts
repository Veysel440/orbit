import { describe, expect, it } from 'vitest';

import { createHarness } from '../helpers.js';

describe('usersWithPermission / filterUsersWithPermission', () => {
  it('anyone_logged_in → all_active_members (Locked: issue.assignable)', async () => {
    const h = createHarness();
    expect(
      await h.authz.usersWithPermission(h.ctx(), 'issue.assignable', h.world.projects.P2.id),
    ).toEqual({
      mode: 'all_active_members',
    });
  });

  it('resolves user, group, role (user + group actors), lead grantees; suspended members filtered', async () => {
    const h = createHarness();
    const p2 = h.world.projects.P2.id;
    // worklog.add → user:erin
    expect(await h.authz.usersWithPermission(h.ctx(), 'worklog.add', p2)).toEqual({
      mode: 'list',
      userIds: [h.world.users.erin],
    });
    // sprint.manage → group qa (carol)
    expect(await h.authz.usersWithPermission(h.ctx(), 'sprint.manage', p2)).toEqual({
      mode: 'list',
      userIds: [h.world.users.carol],
    });
    // project.admin → ADM (grup p2-admins → judy) + project_lead (bob)
    expect(await h.authz.usersWithPermission(h.ctx(), 'project.admin', p2)).toEqual({
      mode: 'list',
      userIds: [h.world.users.bob, h.world.users.judy].sort(),
    });
    // Default @ P1: issue.create → ADM(frank: suspended → süzülür), DEV(bob, grace: üye değil → süzülür)
    expect(
      await h.authz.usersWithPermission(h.ctx(), 'issue.create', h.world.projects.P1.id),
    ).toEqual({
      mode: 'list',
      userIds: [h.world.users.bob],
    });
    // Empty: kimse
    expect(
      await h.authz.usersWithPermission(h.ctx(), 'comment.add', h.world.projects.P3.id),
    ).toEqual({ mode: 'list', userIds: [] });
    // dinamik/koşullu grant'ler issue'suz çözülemez: issue.delete → reporter → boş
    expect(await h.authz.usersWithPermission(h.ctx(), 'issue.delete', p2)).toEqual({
      mode: 'list',
      userIds: [],
    });
  });

  it('filterUsersWithPermission is issue-aware and uses the cache per user', async () => {
    const h = createHarness();
    const p2 = h.world.projects.P2.id;
    const all = Object.values(h.world.users);
    const editors = await h.authz.filterUsersWithPermission(h.ctx(), all, 'issue.edit', {
      projectId: p2,
      issue: h.world.issues.I2,
    });
    // I2: assignee ivan, reporter bob (priority low → koşul geçer), ADM judy, tenant admin alice
    expect(editors.sort()).toEqual(
      [h.world.users.alice, h.world.users.bob, h.world.users.ivan, h.world.users.judy].sort(),
    );
    const before = h.store.calls.loadRules;
    await h.authz.filterUsersWithPermission(h.ctx(), all, 'issue.transition', {
      projectId: p2,
      issue: h.world.issues.I2,
    });
    expect(h.store.calls.loadRules).toBe(before); // L1
  });
});
