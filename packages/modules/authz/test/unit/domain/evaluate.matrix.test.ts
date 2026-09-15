import { ValidationError } from '@orbit/core';
import { describe, expect, it } from 'vitest';

import { evaluate } from '../../../src/index.js';
import {
  actorFor,
  buildWorld,
  effectiveRulesFor,
  parseSubject,
  scopeFor,
  type MatrixRow,
} from '../../../src/testing/index.js';
import { matrix } from '../helpers.js';

/**
 * Ek A izin matrisi — SAF katman: `effectiveRulesFor` oracle'ı (repository'den bağımsız ikinci uygulama)
 * + `evaluate()`. `expected`, `reason` ve `http` (assert politikası emülasyonu) birebir.
 */
const world = buildWorld();

function decide(row: MatrixRow) {
  const { user } = parseSubject(row.subject);
  const eff = effectiveRulesFor(world, user, row.project);
  const actor = actorFor(world, row.subject);
  const scope = scopeFor(world, row);
  const decision = evaluate(eff, actor, row.permission, scope);
  const browse = evaluate(eff, actor, 'project.browse', { projectId: scope.projectId });
  const http = decision.allowed
    ? 200
    : row.permission === 'project.browse' || !browse.allowed
      ? 404
      : 403;
  return { decision, http };
}

describe('permission matrix (pure evaluate, 167 rows)', () => {
  it('has 167 unique rows', () => {
    expect(matrix).toHaveLength(167);
    expect(new Set(matrix.map((r) => r.id)).size).toBe(167);
  });

  it.each(matrix.map((row) => [row.id, row] as const))('%s', (_id, row) => {
    const { decision, http } = decide(row);
    expect(decision.allowed, `${row.id}: ${row.note}`).toBe(row.expected === 'allow');
    expect(decision.reason, `${row.id}: ${row.note}`).toBe(row.reason);
    expect(http, `${row.id} http`).toBe(row.http);
    if (decision.reason === 'grant') expect(decision.rule).toBeDefined();
  });

  it('issue.projectId ≠ scope.projectId → ValidationError (çağıran hatası)', () => {
    const eff = effectiveRulesFor(world, 'bob', 'P1');
    expect(() =>
      evaluate(eff, actorFor(world, 'bob'), 'issue.edit', {
        projectId: world.projects.P1.id,
        issue: world.issues.I2, // P2'nin issue'su
      }),
    ).toThrow(ValidationError);
  });

  it('grant decisions expose the winning rule (explain)', () => {
    const eff = effectiveRulesFor(world, 'ivan', 'P2');
    const d = evaluate(eff, actorFor(world, 'ivan'), 'issue.assign', {
      projectId: world.projects.P2.id,
      issue: world.issues.I2,
    });
    expect(d).toMatchObject({
      allowed: true,
      reason: 'grant',
      rule: { granteeType: 'project_role', condition: [{ field: 'issue_type', in: ['bug'] }] },
    });
  });
});
