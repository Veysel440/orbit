import { describe, expect, it } from 'vitest';

import { getTableColumns, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';

import { schema } from '../../src/index.js';
import {
  CANONICAL_ID_KEY_RE,
  tenantTxStub,
  withCanonicalUuidArgs,
} from '../../src/testing/index.js';

/**
 * A6a · BG-37 / BL-196 — fake repository sarmalayıcısı Postgres sütun semantiğini taklit eder: `uuid` sütunları harf
 * duyarsız (id anahtarları + konumsal uuid argümanları küçük harfe), `text`/`jsonb` harfi korur (ad, subject, koşul
 * değerleri). Sessiz eksik sarma yerine `TypeError`; değişmeyen nesnenin referansı korunur (ctx / TenantTx kimliği).
 */

const UPPER = '0199ABCD-EF01-7ABC-8DEF-0123456789AB';
const LOWER = UPPER.toLowerCase();

/** Aldığı argümanları kaydeden sahte repository. */
function recorder() {
  const calls: unknown[][] = [];
  const record = (...args: unknown[]): unknown[] => {
    calls.push(args);
    return args;
  };
  return {
    calls,
    repo: {
      roles: { findById: record, insert: record },
      users: { findLink: record },
      nested: { deeper: { call: record } },
    },
  };
}

describe('withCanonicalUuidArgs (BG-37, BL-196)', () => {
  it('lower-cases a positional uuid argument', () => {
    // Arrange
    const { repo, calls } = recorder();

    // Act
    withCanonicalUuidArgs(repo).roles.findById('ctx', UPPER);

    // Assert
    expect(calls[0]).toEqual(['ctx', LOWER]);
  });

  it('keeps a non-uuid positional string verbatim', () => {
    // Arrange
    const { repo, calls } = recorder();

    // Act
    withCanonicalUuidArgs(repo).roles.findById('ctx', 'Backend-TEAM');

    // Assert
    expect(calls[0]).toEqual(['ctx', 'Backend-TEAM']);
  });

  it('lower-cases id-like object keys (id, …Id, …Ids, …By) and keeps text keys verbatim', () => {
    // Arrange
    const { repo, calls } = recorder();
    const row = {
      id: UPPER,
      schemeId: UPPER,
      userIds: [UPPER, 'not-a-uuid'],
      createdBy: UPPER,
      name: UPPER,
      subject: UPPER,
      condition: [{ field: 'status', in: [UPPER] }],
      actors: [{ type: 'user', id: UPPER }],
    };

    // Act
    withCanonicalUuidArgs(repo).roles.insert('ctx', row);

    // Assert
    expect(calls[0]?.[1]).toEqual({
      id: LOWER,
      schemeId: LOWER,
      userIds: [LOWER, 'not-a-uuid'],
      createdBy: LOWER,
      name: UPPER,
      subject: UPPER,
      condition: [{ field: 'status', in: [UPPER] }],
      actors: [{ type: 'user', id: LOWER }],
    });
  });

  it('passes the arguments of a verbatim method unchanged', () => {
    // Arrange
    const { repo, calls } = recorder();

    // Act
    withCanonicalUuidArgs(repo, { verbatimArgs: ['users.findLink'] }).users.findLink(
      'exec',
      'https://idp.test',
      UPPER,
    );

    // Assert
    expect(calls[0]).toEqual(['exec', 'https://idp.test', UPPER]);
  });

  it('throws when a verbatimArgs name is not a method (a typo or rename must not silently drop the exemption)', () => {
    // Arrange
    const { repo } = recorder();

    // Act + Assert
    expect(() => withCanonicalUuidArgs(repo, { verbatimArgs: ['users.findLinks'] })).toThrow(
      /users\.findLinks/,
    );
  });

  it('wraps nested namespaces', () => {
    // Arrange
    const { repo, calls } = recorder();

    // Act
    withCanonicalUuidArgs(repo).nested.deeper.call(UPPER);

    // Assert
    expect(calls[0]).toEqual([LOWER]);
  });

  it('keeps the identity of an unchanged object, a TenantTx handle and a Date', () => {
    // Arrange
    const { repo, calls } = recorder();
    const tx = tenantTxStub(LOWER);
    const ctx = { tx, tenantId: LOWER };
    const at = new Date(0);

    // Act
    withCanonicalUuidArgs(repo).roles.insert(ctx, { projectId: LOWER, at });

    // Assert
    const [passedCtx, passedRow] = calls[0] as [typeof ctx, { at: Date }];
    expect(passedCtx).toBe(ctx);
    expect(passedCtx.tx).toBe(tx);
    expect(passedRow.at).toBe(at);
  });

  it('throws on a non-plain repository instead of silently dropping prototype methods', () => {
    // Arrange
    class ClassRepo {
      findById(id: string): string {
        return id;
      }
    }

    // Act + Assert
    expect(() => withCanonicalUuidArgs({ roles: new ClassRepo() })).toThrow(TypeError);
    expect(() => withCanonicalUuidArgs(new ClassRepo())).toThrow(TypeError);
  });
});

// ---------- anahtar kuralı ↔ Drizzle şeması (A6a delta, mimari MINOR-2) ----------

const ID_LIKE_TEXT_TYPES = new Set(['PgText', 'PgVarchar', 'PgJsonb', 'PgJson', 'PgBytea']);

/** Adı id kuralına uyan ama `text` olan sütunlar — sarmalayıcıdan geçmeyen tablolar (gerekçeli). */
const TEXT_ID_ALLOWLIST: Readonly<Record<string, string>> = {
  'outboxEvents.requestId':
    "outbox fake'i (`createInMemoryOutbox`) repository sarmalayıcısından geçmez; istek id'si opak metin",
};

function schemaColumns(): Array<{ where: string; property: string; columnType: string }> {
  return Object.entries(schema)
    .filter(([, value]) => is(value, PgTable))
    .flatMap(([table, value]) =>
      Object.entries(getTableColumns(value as PgTable)).map(([property, column]) => ({
        where: `${table}.${property}`,
        property,
        columnType: column.columnType,
      })),
    );
}

describe('CANONICAL_ID_KEY_RE matches the Drizzle schema (A6a delta, BL-196 guard)', () => {
  const columns = schemaColumns();

  it('filter control: the schema has uuid and text/jsonb columns', () => {
    // Arrange / Act
    const types = new Set(columns.map((c) => c.columnType));

    // Assert
    expect([...types]).toEqual(expect.arrayContaining(['PgUUID', 'PgText', 'PgJsonb']));
  });

  it('every uuid column property is lower-cased by the wrapper (else fake stays case-sensitive — BG-37)', () => {
    // Arrange / Act
    const missed = columns
      .filter((c) => c.columnType === 'PgUUID' && !CANONICAL_ID_KEY_RE.test(c.property))
      .map((c) => c.where);

    // Assert
    expect(missed).toEqual([]);
  });

  it('no text/jsonb column property is lower-cased by the wrapper (else fake is looser than PG — BL-196)', () => {
    // Arrange / Act
    const overreach = columns
      .filter((c) => ID_LIKE_TEXT_TYPES.has(c.columnType) && CANONICAL_ID_KEY_RE.test(c.property))
      .map((c) => c.where);

    // Assert — izin listesi birebir (fazlası da eksiği de kırmızı: sütun kalkarsa istisna da kalkar)
    expect(overreach.sort()).toEqual(Object.keys(TEXT_ID_ALLOWLIST).sort());
  });
});
