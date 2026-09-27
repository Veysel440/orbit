import { join } from 'node:path';

import {
  BARE_ZOD_UUID_RE,
  readSources,
  stripComments,
  type ScannedFile,
} from '@orbit/core/testing';
import { describe, expect, it } from 'vitest';

import {
  ActorSchema,
  AuthzChangedPayloadSchema,
  AuthzScopeSchema,
  GrantInput,
  RoleActorSchema,
  SetGroupMembersInput,
  UuidSchema,
} from '../../src/index.js';

/**
 * A6a · BG-39 + BG-29: uuid'nin harf varyantı ayrı kimlik gibi davranıyordu (Postgres `uuid` harf duyarsız, JS
 * karşılaştırmaları duyarlı) → diff'ler sahte added+removed üretiyor, fake repo PG'den ayrışıyor. Sözleşme: tek
 * kanonik biçim `UuidSchema = z.uuid().transform(lowercase)`; contracts'taki tüm uuid alanları onu kullanır.
 * Kaynak tarama karşılığı (çıplak `z.uuid()` = 0) bu dosyanın sonunda; authz/identity için
 * `packages/modules/{authz,identity}/test/unit/uuid-schema-scan.test.ts`.
 */
const LOWER = '0199abcd-ef01-7abc-8def-0123456789ab';
const OTHER = '0199fedc-ba98-7fed-bcba-fedcba987654';
const UPPER = LOWER.toUpperCase();
const MIXED = [...LOWER].map((ch, i) => (i % 2 === 0 ? ch.toUpperCase() : ch)).join('');

describe('UuidSchema: canonical lower-case uuid (BG-39)', () => {
  it.each([
    ['an UPPER-case uuid', UPPER],
    ['a mixed-case uuid', MIXED],
    ['an already lower-case uuid', LOWER],
  ])('parses %s to the lower-case form', (_, input) => {
    expect(UuidSchema.parse(input)).toBe(LOWER);
  });

  it.each([
    ['an empty string', ''],
    ['a non-uuid word', 'not-a-uuid'],
    ['a uuid with one extra hex digit', `${LOWER}0`],
    ['a uuid wrapped in braces', `{${LOWER}}`],
    ['a uuid without dashes', LOWER.replace(/-/g, '')],
    ['a number', 42],
    ['null', null],
  ])('rejects %s', (_, input) => {
    expect(UuidSchema.safeParse(input).success).toBe(false);
  });
});

describe('contract schemas canonicalize uuid fields to lower case (BG-39, BG-29)', () => {
  it('RoleActorSchema lower-cases the actor id', () => {
    expect(RoleActorSchema.parse({ type: 'user', id: UPPER })).toEqual({ type: 'user', id: LOWER });
  });

  it('GrantInput lower-cases granteeId', () => {
    // Arrange / Act
    const parsed = GrantInput.parse({
      permission: 'issue.edit',
      granteeType: 'user',
      granteeId: UPPER,
    });

    // Assert
    expect(parsed).toEqual({ permission: 'issue.edit', granteeType: 'user', granteeId: LOWER });
  });

  it('SetGroupMembersInput lower-cases every userId', () => {
    expect(SetGroupMembersInput.parse({ userIds: [UPPER, MIXED] })).toEqual({
      userIds: [LOWER, LOWER],
    });
  });

  it('AuthzScopeSchema lower-cases projectId and ownerId', () => {
    expect(AuthzScopeSchema.parse({ projectId: UPPER, ownerId: OTHER.toUpperCase() })).toEqual({
      projectId: LOWER,
      ownerId: OTHER,
    });
  });

  it('ActorSchema lower-cases userId', () => {
    expect(ActorSchema.parse({ userId: UPPER, kind: 'user' })).toEqual({
      userId: LOWER,
      kind: 'user',
    });
  });

  it('AuthzChangedPayloadSchema (role_actors.replaced) lower-cases projectId, roleId, actor ids and invalidate ids', () => {
    // Arrange
    const payload = {
      change: {
        kind: 'role_actors.replaced',
        projectId: UPPER,
        roleId: OTHER.toUpperCase(),
        added: [{ type: 'user', id: UPPER }],
        removed: [{ type: 'group', id: OTHER.toUpperCase() }],
      },
      invalidate: { projectIds: [UPPER], userIds: [UPPER], browse: true },
    };

    // Act
    const parsed = AuthzChangedPayloadSchema.parse(payload);

    // Assert
    expect(parsed).toEqual({
      change: {
        kind: 'role_actors.replaced',
        projectId: LOWER,
        roleId: OTHER,
        added: [{ type: 'user', id: LOWER }],
        removed: [{ type: 'group', id: OTHER }],
      },
      invalidate: { projectIds: [LOWER], userIds: [LOWER], browse: true },
    });
  });
});

// ---------- kaynak tarama: contracts src'de çıplak `z.uuid()` yok (tek istisna: UuidSchema tanımı) ----------

/** Tanımın kendisi (`export const UuidSchema = z.uuid()…;`) — çok satırlı da olabilir; ilk `;`'e kadar. */
const UUID_SCHEMA_DEFINITION_RE = /\bconst\s+UuidSchema\b[^;]*;/g;

/** Tanım ifadesini (satır sonları korunarak) boşaltır. */
function withoutDefinition(code: string): string {
  return code.replace(UUID_SCHEMA_DEFINITION_RE, (m) => m.replace(/[^\n]/g, ' '));
}

function lineOf(code: string, index: number): number {
  return code.slice(0, index).split('\n').length;
}

/** `<rel>:L<n>` listesi; `exceptDefinition` UuidSchema tanım ifadesini hariç tutar. */
function bareUuidHits(files: readonly ScannedFile[], exceptDefinition: boolean): string[] {
  return files.flatMap(({ rel, text }) => {
    const stripped = stripComments(text);
    const code = exceptDefinition ? withoutDefinition(stripped) : stripped;
    return [...code.matchAll(BARE_ZOD_UUID_RE)].map((m) => `${rel}:L${lineOf(code, m.index)}`);
  });
}

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
const contractsSrc = readSources(repoRoot, ['packages/contracts/src']);

describe('contracts src uses UuidSchema, never a bare z.uuid() (BG-39 source scan)', () => {
  it('positive control: the scanner sees z.uuid() / z.string().uuid() in synthetic code, skips comments, fc.uuid and isUuid', () => {
    // Arrange
    const files: ScannedFile[] = [
      {
        rel: 'packages/contracts/src/x.ts',
        text: [
          'const A = z.object({ id: z.uuid() });',
          'const B = z\n  .uuid()\n  .optional();',
          'const C = z.string().uuid();',
          '// const D = z.uuid(); yorumda',
          'const E = fc.uuid({ version: 7 });',
          'const F = isUuid(value);',
          'export const UuidSchema = z.uuid().transform((v) => v.toLowerCase());',
          'const G = z.string().trim().uuid();',
          'const H = z.uuidv7();',
          'const I = z.guid().optional();',
        ].join('\n'),
      },
    ];

    // Act
    const all = bareUuidHits(files, false);
    const exceptDefinition = bareUuidHits(files, true);

    // Assert
    const at = (line: number) => `packages/contracts/src/x.ts:L${line}`;
    expect({ all, exceptDefinition }).toEqual({
      all: [at(1), at(2), at(5), at(9), at(10), at(11), at(12)],
      exceptDefinition: [at(1), at(2), at(5), at(10), at(11), at(12)],
    });
  });

  it('filter control: the real contracts src is read and, without the exception, has at least one z.uuid()', () => {
    // Arrange / Act
    const hits = bareUuidHits(contractsSrc, false);

    // Assert — tanım en az 1 eşleşme bırakır; sıfır olursa tarayıcı kaynağı okumuyordur
    expect(contractsSrc.length).toBeGreaterThanOrEqual(5);
    expect(hits.length).toBeGreaterThanOrEqual(1);
  });

  it('target: UuidSchema is defined exactly once in contracts src', () => {
    // Arrange / Act
    const definitions = contractsSrc.flatMap(({ rel, text }) =>
      [...stripComments(text).matchAll(UUID_SCHEMA_DEFINITION_RE)].map(() => rel),
    );

    // Assert
    expect(definitions).toHaveLength(1);
  });

  it('real repo: 0 bare z.uuid() in packages/contracts/src outside the UuidSchema definition', () => {
    // Arrange / Act
    const offenders = bareUuidHits(contractsSrc, true);

    // Assert
    expect(offenders).toEqual([]);
  });
});
