import { ForbiddenError, NotFoundError } from '@orbit/core';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  EXPECTED_BROWSABLE,
  WORLD_USERS,
  actorFor,
  scopeFor,
  type MatrixRow,
} from '../../../src/testing/index.js';
import { createHarness, matrix, type Harness } from '../helpers.js';

/**
 * Ek A — APPLICATION yolu: in-memory repository (SQL semantiğinin kopyası) + effective-loader (L1/L2 memory
 * store) + `explain()`/`assert()`. Saf katmanla aynı sonuçlar; ikinci koşu tamamen cache'ten (repo/port sayaç 0).
 */
let h: Harness;

beforeAll(() => {
  h = createHarness();
});

async function httpOf(row: MatrixRow): Promise<200 | 403 | 404> {
  try {
    await h.authz.assert(
      h.ctx(),
      actorFor(h.world, row.subject),
      row.permission,
      scopeFor(h.world, row),
    );
    return 200;
  } catch (error) {
    if (error instanceof NotFoundError) return 404;
    if (error instanceof ForbiddenError) return 403;
    throw error;
  }
}

describe('permission matrix (application path: loader + in-memory repo + cache)', () => {
  it.each(matrix.map((row) => [row.id, row] as const))('%s', async (_id, row) => {
    const decision = await h.authz.explain(
      h.ctx(),
      actorFor(h.world, row.subject),
      row.permission,
      scopeFor(h.world, row),
    );
    expect(decision.allowed, `${row.id}: ${row.note}`).toBe(row.expected === 'allow');
    expect(decision.reason, `${row.id}: ${row.note}`).toBe(row.reason);
    expect(await httpOf(row), `${row.id} http`).toBe(row.http);
  });

  it('second full pass is served from cache (no repo/port calls)', async () => {
    const before = {
      rules: h.store.calls.loadRules,
      membership: h.identityState.calls.getMembership,
      projects: h.projectsState.calls.findById,
    };
    for (const row of matrix) {
      await h.authz.explain(
        h.ctx(),
        actorFor(h.world, row.subject),
        row.permission,
        scopeFor(h.world, row),
      );
    }
    expect(h.store.calls.loadRules).toBe(before.rules);
    expect(h.identityState.calls.getMembership).toBe(before.membership);
    expect(h.projectsState.calls.findById).toBe(before.projects);
    expect(h.authz.loader.stats.misses).toBeGreaterThan(0);
  });

  it('hideAsNotFound:false → every denial is 403', async () => {
    const strict = createHarness({ hideAsNotFound: false });
    const denied = matrix.filter((row) => row.expected === 'deny');
    for (const row of denied) {
      await expect(
        strict.authz.assert(
          strict.ctx(),
          actorFor(strict.world, row.subject),
          row.permission,
          scopeFor(strict.world, row),
        ),
      ).rejects.toBeInstanceOf(ForbiddenError);
    }
  });

  it.each(WORLD_USERS)('browsableProjects(%s) matches the expected set', async (name) => {
    const result = await h.authz.browsableProjects(h.ctx(), h.actor(name));
    const expected = EXPECTED_BROWSABLE[name];
    if (expected === 'all') {
      expect(result).toEqual({ all: true });
    } else {
      expect(result).toEqual({
        all: false,
        projectIds: expected.map((p) => h.world.projects[p].id).sort(),
      });
    }
  });

  it('effectivePermissions distinguishes always vs conditional and filters by token scope', async () => {
    const ivan = await h.authz.effectivePermissions(
      h.ctx(),
      h.actor('ivan'),
      h.world.projects.P2.id,
    );
    const byPerm = Object.fromEntries(ivan.map((p) => [p.permission, p.kind]));
    expect(byPerm['project.browse']).toBe('always'); // DEV statik
    expect(byPerm['issue.edit']).toBe('conditional'); // yalnızca assignee (dinamik)
    expect(byPerm['issue.assign']).toBe('conditional'); // DEV + koşul
    expect(byPerm['issue.transition']).toBe('always'); // DEV statik (assignee de var)
    expect(byPerm['project.admin']).toBeUndefined();

    const readToken = await h.authz.effectivePermissions(
      h.ctx(),
      { userId: h.world.users.ivan, kind: 'api_token', tokenScopes: ['read'] },
      h.world.projects.P2.id,
    );
    expect(readToken.map((p) => p.permission)).toEqual(['project.browse']);

    const admin = await h.authz.effectivePermissions(
      h.ctx(),
      h.actor('alice'),
      h.world.projects.P3.id,
    );
    expect(admin).toHaveLength(24);
    expect(admin.every((p) => p.kind === 'always')).toBe(true);

    const suspended = await h.authz.effectivePermissions(
      h.ctx(),
      h.actor('frank'),
      h.world.projects.P1.id,
    );
    expect(suspended).toEqual([]);
    // browse edemeyen aktör scheme yapılandırmasını öğrenemez (security review L2): erin P2'de assignee grant'i olsa da []
    const erin = await h.authz.effectivePermissions(
      h.ctx(),
      h.actor('erin'),
      h.world.projects.P2.id,
    );
    expect(erin).toEqual([]);
  });

  it('canAny: edit_all ∨ edit_own pattern', async () => {
    const scope = {
      projectId: h.world.projects.P1.id,
      issue: h.world.issues.I1,
      ownerId: h.world.users.bob,
    };
    expect(
      await h.authz.canAny(
        h.ctx(),
        h.actor('bob'),
        ['comment.edit_all', 'comment.edit_own'],
        scope,
      ),
    ).toBe(true);
    expect(
      await h.authz.canAny(
        h.ctx(),
        h.actor('bob'),
        ['comment.edit_all', 'comment.delete_all'],
        scope,
      ),
    ).toBe(false);
  });

  it('assert on denial carries permission + projectId details', async () => {
    await expect(
      h.authz.assert(h.ctx(), h.actor('bob'), 'project.admin', {
        projectId: h.world.projects.P1.id,
      }),
    ).rejects.toMatchObject({
      httpStatus: 403,
      details: {
        permission: 'project.admin',
        projectId: h.world.projects.P1.id,
        reason: 'no_grant',
      },
    });
  });
});
