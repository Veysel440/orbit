import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  CONDITION_MAX_BYTES,
  CONDITION_MAX_VALUES,
  GRANTEE_TYPES_WITH_ID,
  GrantInput,
  MAX_ACTORS_PER_PROJECT_ROLE,
  MAX_GRANTS_PER_SCHEME,
  PERMISSIONS,
  ROLE_ACTOR_TYPES,
  ReplaceGrantsInput,
  SCHEME_CONDITION_MAX_BYTES,
  SetRoleActorsInput,
  type GrantCondition,
} from '../../src/authz.js';
import {
  BODY_LIMIT_BYTES,
  BULK_BODY_LIMIT_BYTES,
  PAYLOAD_TOO_LARGE,
  type PayloadTooLargeDetails,
} from '../../src/http.js';
import { MAX_GROUP_MEMBERS_PER_PUT, SetGroupMembersInput } from '../../src/identity.js';

/**
 * A5b · BL-140 — HTTP gövde sınırları ile sözleşme limitleri arasındaki bütçe (a5.md "BL-140 ↔ A3 koşul bütçesi").
 * Global `bodyLimit` (256 KiB) üç toplu ucu (`PUT …/grants`, `PUT …/roles/:roleId/actors`, `PUT /groups/:id/members`)
 * meşru en büyük gövdelerinde 413'e düşürmemeli → bu uçlar route düzeyinde `BULK_BODY_LIMIT_BYTES` (512 KiB) taşır.
 *
 * Sayılar elle yazılmaz: sözleşme sabitlerinden (MAX_*, koşul bütçesi, en uzun izin/grantee adı) GERÇEK kompakt JSON
 * üretilir ve şemadan geçirilir (şemanın kabul etmediği bir gövde "meşru" sayılmaz). Birisi MAX_* ya da koşul
 * bütçesini artırırsa en büyük gövde `BULK_BODY_LIMIT_BYTES`'ı aşar → bu dosya kırmızı olur (route sınırı birlikte
 * yeniden hesaplanmalı). Varsayım: istemci kompakt JSON gönderir (boşluk / `\uXXXX` kaçışı yok).
 */

const utf8Bytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length;

/** Deterministik UUIDv7 biçimli kimlik (sürüm 7, varyant 8): `z.uuid()` kabul eder. */
const uuidAt = (i: number): string => `019957d0-0000-7000-8000-${i.toString(16).padStart(12, '0')}`;

const longest = (values: readonly string[]): string =>
  values.reduce((best, value) => (value.length > best.length ? value : best), '');

/** Örnek koşul alanları (4 sabit + 1 özel alan); contracts `CONDITION_FIELDS` export'unu gölgelemez. */
const SAMPLE_CONDITION_FIELDS = [
  'priority',
  'issue_type',
  'status',
  'labels',
  'cf:019957d0-0000-7000-8000-0000000000ff',
] as const;
const MAX_VALUE_LENGTH = 200;

/**
 * Serileştirilmiş hâli TAM `target` bayt olan geçerli koşul (5 alan × ≤ 50 değer × ≤ 200 ASCII karakter).
 * Her alan 1 karakterlik tohum değerle açılır; 200'lük değerlerle doldurulur; kalan 4..202 bayt tek kısa değerle,
 * 1..3 bayt bir tohumun uzatılmasıyla kapatılır.
 */
function conditionOfBytes(target: number): GrantCondition[] {
  const clauses: GrantCondition[] = SAMPLE_CONDITION_FIELDS.map((field, i) => ({
    field,
    in: [String.fromCharCode(97 + i)],
  }));
  const size = (): number => utf8Bytes(clauses);
  if (size() > target) throw new Error(`conditionOfBytes: ${target} B tohum boyutundan küçük`);
  let serial = 0;
  const value = (length: number): string => String(serial++).padEnd(length, 'x').slice(0, length);
  for (;;) {
    const remaining = target - size();
    if (remaining === 0) return clauses;
    const open = clauses.find((c) => c.in.length < CONDITION_MAX_VALUES);
    if (remaining >= 4 && open) {
      // `,"<değer>"` = uzunluk + 3
      open.in.push(value(Math.min(MAX_VALUE_LENGTH, remaining - 3)));
      continue;
    }
    const seed = clauses.find((c) => c.in[0]!.length + remaining <= MAX_VALUE_LENGTH);
    if (!seed) throw new Error(`conditionOfBytes: ${target} B kapasiteyi aşıyor`);
    seed.in[0] = seed.in[0]!.padEnd(seed.in[0]!.length + remaining, 'y');
  }
}

/** En büyük meşru `PUT /permission-schemes/:id/grants` gövdesi (replace). */
function worstReplaceGrantsBody(): { grants: Array<Record<string, unknown>> } {
  const permission = longest(PERMISSIONS);
  const granteeType = longest(GRANTEE_TYPES_WITH_ID);
  const fullConditions = Math.floor(SCHEME_CONDITION_MAX_BYTES / CONDITION_MAX_BYTES);
  const remainder = SCHEME_CONDITION_MAX_BYTES - fullConditions * CONDITION_MAX_BYTES;
  const full = conditionOfBytes(CONDITION_MAX_BYTES);
  const partial = remainder > 0 ? conditionOfBytes(remainder) : [];
  return {
    grants: Array.from({ length: MAX_GRANTS_PER_SCHEME }, (_, i) => ({
      permission,
      granteeType,
      granteeId: uuidAt(i),
      // koşulsuz grant'te de `"condition":[]` (alanı atlamaktan 15 B büyük)
      condition: i < fullConditions ? full : i === fullConditions ? partial : [],
    })),
  };
}

function worstRoleActorsBody(): { actors: Array<{ type: string; id: string }> } {
  const type = longest(ROLE_ACTOR_TYPES);
  return {
    actors: Array.from({ length: MAX_ACTORS_PER_PROJECT_ROLE }, (_, i) => ({
      type,
      id: uuidAt(i),
    })),
  };
}

/** `SetGroupMembersInput` üst sınırı contracts sabiti `MAX_GROUP_MEMBERS_PER_PUT`; aşağıdaki ±1 testi şemayı ona kilitler. */
const groupMembersBody = (count: number): { userIds: string[] } => ({
  userIds: Array.from({ length: count }, (_, i) => uuidAt(i)),
});

describe('BL-140: HTTP body limits vs. contract limits (worst-case compact JSON)', () => {
  it('exposes the limits as contract constants: 256 KiB global, 512 KiB bulk, PAYLOAD_TOO_LARGE code', () => {
    // Assert
    expect({ BODY_LIMIT_BYTES, BULK_BODY_LIMIT_BYTES, PAYLOAD_TOO_LARGE }).toEqual({
      BODY_LIMIT_BYTES: 256 * 1024,
      BULK_BODY_LIMIT_BYTES: 512 * 1024,
      PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
    });
  });

  it('types the 413 details as PayloadTooLargeDetails { limitBytes: number } (arch MINOR-2)', () => {
    // Arrange
    const details: PayloadTooLargeDetails = { limitBytes: BODY_LIMIT_BYTES };

    // Assert
    expectTypeOf<PayloadTooLargeDetails>().toEqualTypeOf<{ limitBytes: number }>();
    expect(details).toEqual({ limitBytes: 262_144 });
  });

  it('conditionOfBytes builds a schema-valid condition of exactly CONDITION_MAX_BYTES (builder self-check)', () => {
    // Arrange + Act
    const condition = conditionOfBytes(CONDITION_MAX_BYTES);

    // Assert
    expect(utf8Bytes(condition)).toBe(CONDITION_MAX_BYTES);
    expect(
      GrantInput.safeParse({
        permission: 'issue.edit',
        granteeType: 'user',
        granteeId: uuidAt(1),
        condition,
      }).success,
    ).toBe(true);
  });

  it('largest legitimate PUT …/grants body (MAX_GRANTS_PER_SCHEME grants, full scheme condition budget) passes ReplaceGrantsInput, exceeds the global limit and fits the bulk limit', () => {
    // Arrange
    const body = worstReplaceGrantsBody();

    // Act
    const parsed = ReplaceGrantsInput.safeParse(body);
    const bytes = utf8Bytes(body);
    const conditionBytes = body.grants.reduce(
      (sum, g) => sum + ((g['condition'] as unknown[]).length ? utf8Bytes(g['condition']) : 0), // `[]` bütçeye girmez
      0,
    );
    const summary = `PUT grants: ${bytes} B (grants ${body.grants.length}, koşul toplamı ${conditionBytes} B) · global ${BODY_LIMIT_BYTES} · bulk ${BULK_BODY_LIMIT_BYTES}`;

    // Assert
    expect(parsed.success, summary).toBe(true);
    expect(conditionBytes, summary).toBeLessThanOrEqual(SCHEME_CONDITION_MAX_BYTES);
    expect(bytes, summary).toBeGreaterThan(BODY_LIMIT_BYTES);
    expect(bytes, summary).toBeLessThanOrEqual(BULK_BODY_LIMIT_BYTES);
  });

  it('largest legitimate PUT …/roles/:roleId/actors body (MAX_ACTORS_PER_PROJECT_ROLE actors) passes SetRoleActorsInput, exceeds the global limit and fits the bulk limit', () => {
    // Arrange
    const body = worstRoleActorsBody();

    // Act
    const parsed = SetRoleActorsInput.safeParse(body);
    const bytes = utf8Bytes(body);
    const summary = `PUT actors: ${bytes} B (actors ${body.actors.length}) · global ${BODY_LIMIT_BYTES} · bulk ${BULK_BODY_LIMIT_BYTES}`;

    // Assert
    expect(parsed.success, summary).toBe(true);
    expect(bytes, summary).toBeGreaterThan(BODY_LIMIT_BYTES);
    expect(bytes, summary).toBeLessThanOrEqual(BULK_BODY_LIMIT_BYTES);
  });

  it('largest legitimate PUT /groups/:id/members body (MAX_GROUP_MEMBERS_PER_PUT user ids) passes SetGroupMembersInput, exceeds the global limit and fits the bulk limit', () => {
    // Arrange
    const body = groupMembersBody(MAX_GROUP_MEMBERS_PER_PUT);

    // Act
    const parsed = SetGroupMembersInput.safeParse(body);
    const bytes = utf8Bytes(body);
    const summary = `PUT members: ${bytes} B (userIds ${body.userIds.length}) · global ${BODY_LIMIT_BYTES} · bulk ${BULK_BODY_LIMIT_BYTES}`;

    // Assert
    expect(parsed.success, summary).toBe(true);
    expect(bytes, summary).toBeGreaterThan(BODY_LIMIT_BYTES);
    expect(bytes, summary).toBeLessThanOrEqual(BULK_BODY_LIMIT_BYTES);
  });

  it('the bulk maxima are the schema maxima: one more element is rejected (a raised MAX_* must re-run this budget)', () => {
    // Arrange
    const grants = worstReplaceGrantsBody().grants;
    const extraGrant = { permission: 'issue.edit', granteeType: 'user', granteeId: uuidAt(99_999) };
    const actors = worstRoleActorsBody().actors;

    // Act + Assert
    expect(ReplaceGrantsInput.safeParse({ grants: [...grants, extraGrant] }).success).toBe(false);
    expect(
      SetRoleActorsInput.safeParse({ actors: [...actors, { type: 'user', id: uuidAt(99_999) }] })
        .success,
    ).toBe(false);
    expect(
      SetGroupMembersInput.safeParse(groupMembersBody(MAX_GROUP_MEMBERS_PER_PUT + 1)).success,
    ).toBe(false);
  });

  it('a single largest legitimate grant (POST …/grants, GrantInput with a CONDITION_MAX_BYTES condition) fits the global limit', () => {
    // Arrange
    const body = {
      permission: longest(PERMISSIONS),
      granteeType: longest(GRANTEE_TYPES_WITH_ID),
      granteeId: uuidAt(0),
      condition: conditionOfBytes(CONDITION_MAX_BYTES),
    };

    // Act
    const parsed = GrantInput.safeParse(body);
    const bytes = utf8Bytes(body);
    const summary = `POST grant: ${bytes} B · global ${BODY_LIMIT_BYTES}`;

    // Assert
    expect(parsed.success, summary).toBe(true);
    expect(bytes, summary).toBeLessThanOrEqual(BODY_LIMIT_BYTES);
  });
});
