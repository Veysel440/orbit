import { AuthzInvalidateSchema, type AuthzInvalidate, type CleanupCause } from '@orbit/contracts';
import fc from 'fast-check';
import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  invalidateForCleanup,
  type CleanupRemoved,
  type CleanupTarget,
} from '../../../src/domain/cleanup.js';

/**
 * A6b · BL-91: the referential-cleanup invalidation rule is pure (domain) — it used to live inside the consumer
 * (`referential-cleanup.consumer.ts:62, :75-76, :87-88`) and could not be tested without a repository.
 * Rule: nothing removed → `null` (no event); otherwise the invalidate block per cause (BG-41 adds `role_deleted` → `{}`:
 * the role's actors went with the role (CASCADE), `role.deleted` already bumped the tenant gen, and a grant to a role
 * nobody holds grants no effective permission).
 */
const GROUP = '0199aaaa-0000-7000-8000-000000000001';
const USER = '0199aaaa-0000-7000-8000-000000000002';
const PROJECT = '0199aaaa-0000-7000-8000-000000000003';
const ROLE = '0199aaaa-0000-7000-8000-000000000004';

const removed = (actors: number, grants: number, assignments: number): CleanupRemoved => ({
  actors,
  grants,
  assignments,
});
const NOTHING = removed(0, 0, 0);

describe('invalidateForCleanup (BL-91: pure cleanup invalidation rule)', () => {
  it.each<[string, CleanupTarget, CleanupRemoved, AuthzInvalidate | null]>([
    [
      'group_deleted with removed rows → tenant gen (former members unknown)',
      { cause: 'group_deleted', groupId: GROUP },
      removed(1, 1, 0),
      { tenant: true },
    ],
    [
      'group_deleted with nothing removed → null',
      { cause: 'group_deleted', groupId: GROUP },
      NOTHING,
      null,
    ],
    [
      'member_removed with actors only → the user gen',
      { cause: 'member_removed', userId: USER },
      removed(2, 0, 0),
      { userIds: [USER] },
    ],
    [
      'member_removed with nothing removed → null',
      { cause: 'member_removed', userId: USER },
      NOTHING,
      null,
    ],
    [
      'project_deleted with actors and the assignment → project gen + browse gen',
      { cause: 'project_deleted', projectId: PROJECT },
      removed(2, 0, 1),
      { projectIds: [PROJECT], browse: true },
    ],
    [
      'project_deleted with nothing removed → null',
      { cause: 'project_deleted', projectId: PROJECT },
      NOTHING,
      null,
    ],
    [
      'role_deleted with an orphan grant removed → empty invalidate (no gen bump)',
      { cause: 'role_deleted', roleId: ROLE },
      removed(0, 1, 0),
      {},
    ],
    [
      'role_deleted with nothing removed → null',
      { cause: 'role_deleted', roleId: ROLE },
      NOTHING,
      null,
    ],
  ])('%s', (_, target, counts, expected) => {
    // Arrange (table row)

    // Act
    const invalidate = invalidateForCleanup(target, counts);

    // Assert
    expect(invalidate).toEqual(expected);
  });

  it('member_removed with at least one removed user grant also bumps the tenant gen (the grant set changed)', () => {
    // Arrange
    const target: CleanupTarget = { cause: 'member_removed', userId: USER };

    // Act
    const invalidate = invalidateForCleanup(target, removed(0, 1, 0));

    // Assert
    expect(invalidate).toEqual({ userIds: [USER], tenant: true });
  });

  it('project_deleted with only the scheme assignment removed (no actors) still invalidates project + browse', () => {
    // Arrange
    const target: CleanupTarget = { cause: 'project_deleted', projectId: PROJECT };

    // Act
    const invalidate = invalidateForCleanup(target, removed(0, 0, 1));

    // Assert
    expect(invalidate).toEqual({ projectIds: [PROJECT], browse: true });
  });

  it('role_deleted returns an empty object, not null, when grants were removed (the cleanup event is still published)', () => {
    // Arrange
    const target: CleanupTarget = { cause: 'role_deleted', roleId: ROLE };

    // Act
    const invalidate = invalidateForCleanup(target, removed(0, 3, 0));

    // Assert
    expect(invalidate).not.toBeNull();
    expect(invalidate).toEqual({});
  });
});

describe('invalidateForCleanup — property (every cause, every count)', () => {
  const targetArb: fc.Arbitrary<CleanupTarget> = fc.oneof(
    fc.uuid({ version: 7 }).map((groupId): CleanupTarget => ({ cause: 'group_deleted', groupId })),
    fc.uuid({ version: 7 }).map((userId): CleanupTarget => ({ cause: 'member_removed', userId })),
    fc
      .uuid({ version: 7 })
      .map((projectId): CleanupTarget => ({ cause: 'project_deleted', projectId })),
    fc.uuid({ version: 7 }).map((roleId): CleanupTarget => ({ cause: 'role_deleted', roleId })),
  );
  const countsArb = fc.record({
    actors: fc.nat({ max: 10_000 }),
    grants: fc.nat({ max: 10_000 }),
    assignments: fc.nat({ max: 1 }),
  });

  it('the result is null exactly when the total removed is 0', () => {
    fc.assert(
      fc.property(targetArb, countsArb, (target, counts) => {
        // Act
        const invalidate = invalidateForCleanup(target, counts);

        // Assert
        const total = counts.actors + counts.grants + counts.assignments;
        expect(invalidate === null).toBe(total === 0);
      }),
      { numRuns: 100 },
    );
  });

  it('a non-null result is a valid authz.changed invalidate block (strict contract schema, ids unchanged)', () => {
    fc.assert(
      fc.property(targetArb, countsArb, (target, counts) => {
        // Act
        const invalidate = invalidateForCleanup(target, counts);

        // Assert
        if (invalidate === null) return;
        expect(AuthzInvalidateSchema.parse(invalidate)).toEqual(invalidate);
      }),
      { numRuns: 100 },
    );
  });

  // A6b review (arch NIT-4): domain hedefleri ile contracts `CLEANUP_CAUSES` iki yönlü bağlı (derleme zamanı)
  it('CleanupTarget causes equal the contract CleanupCause union (compile-time; no-op at run time)', () => {
    expectTypeOf<CleanupTarget['cause']>().toEqualTypeOf<CleanupCause>();
  });
});
