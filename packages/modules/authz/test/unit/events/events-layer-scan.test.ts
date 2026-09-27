import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { readSources, stripComments, type ScannedFile } from '@orbit/core/testing';
import { describe, expect, it } from 'vitest';

/**
 * A6b · BL-91 (source scan): the authz events layer only parses and delegates — consumers do not reach into the
 * repository or the outbox and do not publish (`publish…(`); both live in application commands (`cleanup.commands.ts`)
 * and the adapters are wired in `module.ts` (A6b review, arch MINOR-1). The adapter rule is a word match
 * (`repo` / `outbox`), independent of call style (`deps.repo.x`, `const { repo } = deps; repo.x`).
 * Comments are stripped; `src/testing/**` is out of scope (not under `src/events`).
 */
const REPO_RE = /\b(?:repo|outbox)\b/g;
const PUBLISH_RE = /\bpublish\w*\s*\(/g;

function hits(files: readonly ScannedFile[], re: RegExp): string[] {
  return files.flatMap(({ rel, text }) => {
    const code = stripComments(text);
    return [...code.matchAll(re)].map(
      (m) => `${rel}:L${code.slice(0, m.index).split('\n').length}`,
    );
  });
}

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..', '..', '..');
const eventsSources = readSources(repoRoot, ['packages/modules/authz/src/events']);
const COMMANDS_REL = 'packages/modules/authz/src/application/cleanup.commands.ts';

describe('authz events layer has no repository access and no publishing (BL-91 source scan)', () => {
  it('positive control: the regexes see repo/outbox (any call style) and publish…( in code, not in comments or delegation', () => {
    // Arrange
    const files: ScannedFile[] = [
      {
        rel: 'packages/modules/authz/src/events/x.ts',
        text: [
          'await deps.repo.grants.deleteByGrantee(ctx, "group", id);',
          'await publishAuthzChanged(deps, ctx, aggregate, change, invalidate);',
          'await deps.outbox.publish (ctx.tx, input);',
          '// await deps.repo.roleActors.deleteByActor(ctx, actor); publishAuthzChanged(',
          '/* deps.repo.assignments.delete(ctx, id) */',
          'await deps.cleanup.run(authzCtx(ctx.tx, event.tenantId), target);',
          'const republished = 1;',
          'const { repo } = deps; await repo.grants.deleteByGrantee(ctx, "group", id);',
          'const reposition = deps.repository;',
        ].join('\n'),
      },
    ];

    // Act
    const found = { repo: hits(files, REPO_RE), publish: hits(files, PUBLISH_RE) };

    // Assert
    expect(found).toEqual({
      repo: [
        'packages/modules/authz/src/events/x.ts:L1',
        'packages/modules/authz/src/events/x.ts:L3',
        'packages/modules/authz/src/events/x.ts:L8',
        'packages/modules/authz/src/events/x.ts:L8',
      ],
      publish: [
        'packages/modules/authz/src/events/x.ts:L2',
        'packages/modules/authz/src/events/x.ts:L3',
      ],
    });
  });

  it('filter control: the scan reads every src/events consumer file (and nothing from testing/)', () => {
    // Act
    const scopedRels = eventsSources.map(({ rel }) => rel).sort();

    // Assert
    expect(scopedRels).toEqual(
      expect.arrayContaining([
        'packages/modules/authz/src/events/cache-invalidator.consumer.ts',
        'packages/modules/authz/src/events/referential-cleanup.consumer.ts',
      ]),
    );
    expect(scopedRels.filter((rel) => rel.includes('/testing/'))).toEqual([]);
  });

  it('positive control (real code): cleanup.commands.ts exists and both regexes match in it (the logic moved there)', () => {
    // Arrange
    const abs = join(repoRoot, ...COMMANDS_REL.split('/'));
    expect(
      existsSync(abs),
      `${COMMANDS_REL} must exist (BL-91: cleanup repository calls + publish move to application)`,
    ).toBe(true);
    const commands: ScannedFile = { rel: COMMANDS_REL, text: readFileSync(abs, 'utf8') };

    // Act
    const found = {
      repo: hits([commands], REPO_RE).length,
      publish: hits([commands], PUBLISH_RE).length,
    };

    // Assert
    expect(found.repo, 'positive: repo in cleanup.commands.ts').toBeGreaterThan(0);
    expect(found.publish, 'positive: publish…( in cleanup.commands.ts').toBeGreaterThan(0);
  });

  it('positive control (real code): the adapters are wired in module.ts (repo/outbox word match > 0)', () => {
    // Arrange
    const moduleRel = 'packages/modules/authz/src/module.ts';
    const text = readFileSync(join(repoRoot, ...moduleRel.split('/')), 'utf8');

    // Act / Assert
    expect(hits([{ rel: moduleRel, text }], REPO_RE).length).toBeGreaterThan(0);
  });

  it('real repo: 0 repo/outbox matches in src/events/**', () => {
    // Act / Assert
    expect(hits(eventsSources, REPO_RE)).toEqual([]);
  });

  it('real repo: 0 publish…( matches in src/events/**', () => {
    // Act / Assert
    expect(hits(eventsSources, PUBLISH_RE)).toEqual([]);
  });
});
