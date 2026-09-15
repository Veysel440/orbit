import { uuidv7 } from '@orbit/core';
import {
  GRANTEE_TYPES,
  PERMISSIONS,
  type Actor,
  type GrantCondition,
  type Permission,
} from '@orbit/contracts';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  computeBrowsable,
  evaluate,
  isIssueScoped,
  isOwnPermission,
  normalizeCondition,
  type EffectiveRule,
  type EffectiveRules,
} from '../../../src/index.js';
import {
  EXPECTED_BROWSABLE,
  WORLD_USERS,
  buildWorld,
  groupsOf,
  type WorldUser,
} from '../../../src/testing/index.js';

/** Saf `computeBrowsable` — dünyadan girdiler elle türetilir (loader'dan bağımsız). */
describe('computeBrowsable (pure, plan §6.5)', () => {
  const world = buildWorld();
  const grantsOf = (scheme: keyof typeof world.schemes) => world.schemes[scheme].grants;
  const browseGrants = (scheme: keyof typeof world.schemes) =>
    grantsOf(scheme).filter((g) => g.permission === 'project.browse');

  const inputsFor = (name: WorldUser) => {
    const membership = world.membership[name];
    const myGroups = groupsOf(world, name);
    const staticSchemeIds = new Set<string>();
    const leadSchemeIds = new Set<string>();
    for (const s of ['Default', 'Locked', 'Empty'] as const) {
      for (const g of browseGrants(s)) {
        if (g.granteeType === 'anyone_logged_in') staticSchemeIds.add(world.schemes[s].id);
        if (g.granteeType === 'user' && g.grantee?.type === 'user' && g.grantee.name === name)
          staticSchemeIds.add(world.schemes[s].id);
        if (
          g.granteeType === 'group' &&
          g.grantee?.type === 'group' &&
          myGroups.includes(g.grantee.name)
        )
          staticSchemeIds.add(world.schemes[s].id);
        if (g.granteeType === 'project_lead') leadSchemeIds.add(world.schemes[s].id);
      }
    }
    const roleProjectIds = new Set<string>();
    for (const ra of world.roleActors) {
      const mine =
        (ra.actor.type === 'user' && ra.actor.name === name) ||
        (ra.actor.type === 'group' && myGroups.includes(ra.actor.name));
      if (!mine) continue;
      const scheme = world.projects[ra.project].assignedScheme ?? 'Default';
      if (
        browseGrants(scheme).some(
          (g) =>
            g.granteeType === 'project_role' &&
            g.grantee?.type === 'role' &&
            g.grantee.name === ra.role,
        )
      ) {
        roleProjectIds.add(world.projects[ra.project].id);
      }
    }
    return {
      userId: world.users[name],
      membershipActive: membership?.status === 'active',
      isTenantAdmin: membership?.isTenantAdmin ?? false,
      projects: (['P1', 'P2', 'P3'] as const).map((p) => ({
        id: world.projects[p].id,
        leadId: world.projects[p].lead ? world.users[world.projects[p].lead] : null,
      })),
      assignments: new Map(
        (['P2', 'P3'] as const).map((p) => [
          world.projects[p].id,
          world.schemes[world.projects[p].assignedScheme!].id,
        ]),
      ),
      defaultSchemeId: world.schemes.Default.id,
      staticSchemeIds,
      roleProjectIds,
      leadSchemeIds,
    };
  };

  it.each(WORLD_USERS)('%s', (name) => {
    const result = computeBrowsable(inputsFor(name));
    const expected = EXPECTED_BROWSABLE[name];
    if (expected === 'all') expect(result).toEqual({ all: true });
    else
      expect(result).toEqual({
        all: false,
        projectIds: expected.map((p) => world.projects[p].id).sort(),
      });
  });

  it('no default scheme → projects without assignment are not browsable', () => {
    const input = { ...inputsFor('bob'), defaultSchemeId: null };
    expect(computeBrowsable(input)).toEqual({ all: false, projectIds: [world.projects.P2.id] });
  });
});

// ---------- fast-check property'leri (plan §11.1 evaluate.property, DoD "property ≥ 1") ----------

const uuidArb = fc.constant(null).map(() => uuidv7());
const permissionArb = fc.constantFrom(...PERMISSIONS);
const conditionArb: fc.Arbitrary<GrantCondition[]> = fc
  .uniqueArray(fc.constantFrom('priority', 'issue_type', 'status', 'labels' as const), {
    maxLength: 3,
  })
  .chain((fields) =>
    fc.tuple(
      ...fields.map((field) =>
        fc
          .array(fc.constantFrom('a', 'b', 'c'), { minLength: 1, maxLength: 3 })
          .map((values) => ({ field, in: values })),
      ),
    ),
  )
  .map((clauses) => normalizeCondition(clauses));

function ruleArb(permission: Permission, actorId: string): fc.Arbitrary<EffectiveRule> {
  const granteeTypes = isIssueScoped(permission)
    ? GRANTEE_TYPES
    : (['anyone_logged_in', 'user', 'group', 'project_role', 'project_lead'] as const);
  return fc.record({
    permission: fc.constant(permission),
    granteeType: fc.constantFrom(...granteeTypes),
    granteeId: fc.constantFrom(actorId, null),
    condition: isIssueScoped(permission) ? conditionArb : fc.constant([]),
  });
}

const effArb = (actorId: string): fc.Arbitrary<EffectiveRules> =>
  fc.record({
    membership: fc.constantFrom('none', 'invited', 'suspended', 'active' as const),
    isTenantAdmin: fc.boolean(),
    schemeId: uuidArb,
    isLead: fc.boolean(),
    rules: fc.array(
      permissionArb.chain((p) => ruleArb(p, actorId)),
      { maxLength: 8 },
    ),
  });

const attrsArb = fc.dictionary(
  fc.constantFrom('priority', 'issue_type', 'status', 'labels'),
  fc.oneof(
    fc.constantFrom('a', 'b', 'c'),
    fc.array(fc.constantFrom('a', 'b', 'c'), { maxLength: 3 }),
  ),
);

describe('evaluate properties (fast-check)', () => {
  const projectId = uuidv7();
  const actorId = uuidv7();
  const other = uuidv7();
  const scopeArb = fc.record({
    projectId: fc.constant(projectId),
    issue: fc.option(
      fc.record({
        id: uuidArb,
        projectId: fc.constant(projectId),
        assigneeId: fc.constantFrom(actorId, other, null),
        reporterId: fc.constantFrom(actorId, other),
        attrs: attrsArb,
      }),
      { nil: undefined },
    ),
    ownerId: fc.option(fc.constantFrom(actorId, other), { nil: undefined }),
  });
  const actorArb: fc.Arbitrary<Actor> = fc.oneof(
    fc.constant({ userId: actorId, kind: 'user' as const }),
    fc
      .constantFrom('read', 'write', 'admin' as const)
      .map((s) => ({ userId: actorId, kind: 'api_token' as const, tokenScopes: [s] })),
  );

  it('monotonicity: adding a rule never turns allow into deny', () => {
    fc.assert(
      fc.property(
        effArb(actorId),
        permissionArb,
        scopeArb,
        actorArb,
        permissionArb.chain((p) => ruleArb(p, actorId)),
        (eff, permission, scope, actor, extra) => {
          const before = evaluate(eff, actor, permission, scope);
          const after = evaluate(
            { ...eff, rules: [...eff.rules, extra] },
            actor,
            permission,
            scope,
          );
          if (before.allowed) expect(after.allowed).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('tenant admin (active, no token scope) is always allowed', () => {
    fc.assert(
      fc.property(effArb(actorId), permissionArb, scopeArb, (eff, permission, scope) => {
        const decision = evaluate(
          { ...eff, membership: 'active', isTenantAdmin: true },
          { userId: actorId, kind: 'user' },
          permission,
          scope,
        );
        expect(decision).toEqual({ allowed: true, reason: 'tenant_admin' });
      }),
      { numRuns: 200 },
    );
  });

  it('*_own permission with ownerId ≠ actor is never allowed (unless tenant admin); inactive membership never allowed', () => {
    fc.assert(
      fc.property(
        effArb(actorId),
        permissionArb,
        scopeArb,
        actorArb,
        (eff, permission, scope, actor) => {
          const decision = evaluate(eff, actor, permission, scope);
          if (eff.membership !== 'active')
            expect(decision).toEqual({ allowed: false, reason: 'not_member' });
          if (
            isOwnPermission(permission) &&
            scope.ownerId === other &&
            !eff.isTenantAdmin &&
            eff.membership === 'active'
          ) {
            expect(decision.allowed).toBe(false);
          }
          if (decision.allowed) expect(['tenant_admin', 'grant']).toContain(decision.reason);
          if (decision.reason === 'grant') expect(decision.rule?.granteeType).toBeDefined();
        },
      ),
      { numRuns: 300 },
    );
  });

  it('condition normalization is idempotent and order-independent', () => {
    fc.assert(
      fc.property(conditionArb, fc.infiniteStream(fc.nat()), (condition, seeds) => {
        const shuffled = [...condition]
          .map((c) => ({ field: c.field, in: [...c.in].reverse() }))
          .reverse();
        expect(normalizeCondition(shuffled)).toEqual(condition);
        expect(normalizeCondition(normalizeCondition(condition))).toEqual(condition);
        void seeds;
      }),
      { numRuns: 200 },
    );
  });
});
