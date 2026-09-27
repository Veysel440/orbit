import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';

import {
  EVENT_USER_LIST_CAP,
  GroupDeletedPayloadSchema,
  GroupMembersChangedPayloadSchema,
  TenantMemberRemovedPayloadSchema,
  TenantMemberUpdatedPayloadSchema,
  type GroupDeletedPayload,
  type GroupMembersChangedPayload,
  type TenantMemberRemovedPayload,
  type TenantMemberUpdatedPayload,
} from '../../src/index.js';

/**
 * A6b · BL-92: identity event payload şemaları authz'de iki kopyaydı ve contracts interface'lerine bağlı değildi;
 * `gensForEvent` bozuk payload'da `[]` dönüp invalidation'ı sessizce kaybediyordu. Sözleşme: şemalar contracts'ta
 * (`z.looseObject` — bilinmeyen alan kabul edilir ve korunur; `satisfies z.ZodType<XPayload>` ile tipe bağlı; uuid
 * alanları `UuidSchema` → küçük harf; `.default` yok → zorunlu alan eksikse parse başarısız).
 *
 * Tip bağı iki yüzlü: derleme zamanı (`expectTypeOf` + anahtar paritesi `satisfies Record<keyof X, true>`; `pnpm
 * typecheck`) ve çalışma zamanı (sözleşme literal'i parse edilir, eşit döner).
 */
const USER = '0199abcd-ef01-7abc-8def-0123456789ab';
const ADMIN = '0199fedc-ba98-7fed-bcba-fedcba987654';
const GROUP = '0199aaaa-bbbb-7ccc-addd-eeeeffffaaaa';
const OTHER = '0199bbbb-cccc-7ddd-8eee-ffff00001111';

/** Deterministik uuidv7 biçimli id'ler (liste tavanı sınır testleri). */
const uid = (i: number): string => `0199cafe-0000-7000-8000-${i.toString(16).padStart(12, '0')}`;
const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => uid(i));

// ---------- sözleşme literal'leri (derleme zamanında interface'e bağlı) ----------

const memberUpdated = {
  userId: USER,
  status: 'suspended',
  isTenantAdmin: false,
  previous: { status: 'active', isTenantAdmin: true },
} satisfies TenantMemberUpdatedPayload;

const memberRemoved = { userId: USER, removedBy: ADMIN } satisfies TenantMemberRemovedPayload;

const groupMembersChanged = {
  groupId: GROUP,
  added: [USER],
  removed: [OTHER],
  bulk: false,
} satisfies GroupMembersChangedPayload;

const groupDeleted = {
  groupId: GROUP,
  name: 'qa',
  memberIds: [USER, OTHER],
  bulk: false,
} satisfies GroupDeletedPayload;

// ---------- anahtar kümeleri: eksik/fazla anahtar derleme hatası (excess property + Record<keyof>) ----------

const MEMBER_UPDATED_KEYS = {
  userId: true,
  status: true,
  isTenantAdmin: true,
  previous: true,
} satisfies Record<keyof TenantMemberUpdatedPayload, true>;

const MEMBER_UPDATED_PREVIOUS_KEYS = {
  status: true,
  isTenantAdmin: true,
} satisfies Record<keyof TenantMemberUpdatedPayload['previous'], true>;

const MEMBER_REMOVED_KEYS = {
  userId: true,
  removedBy: true,
} satisfies Record<keyof TenantMemberRemovedPayload, true>;

const GROUP_MEMBERS_CHANGED_KEYS = {
  groupId: true,
  added: true,
  removed: true,
  bulk: true,
} satisfies Record<keyof GroupMembersChangedPayload, true>;

const GROUP_DELETED_KEYS = {
  groupId: true,
  name: true,
  memberIds: true,
  bulk: true,
} satisfies Record<keyof GroupDeletedPayload, true>;

const sortedKeys = (object: object): string[] => Object.keys(object).sort();

/** Anahtarı gerçekten olmayan kopya (değeri `undefined` olan anahtar değil — stream'deki JSON'da `undefined` yok). */
const without = (object: object, key: string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));

describe('identity event payload schemas are bound to the contract interfaces (BL-92)', () => {
  it('z.output of every schema extends its contract interface (compile-time; no-op at run time)', () => {
    expectTypeOf<
      z.output<typeof TenantMemberUpdatedPayloadSchema>
    >().toExtend<TenantMemberUpdatedPayload>();
    expectTypeOf<
      z.output<typeof TenantMemberRemovedPayloadSchema>
    >().toExtend<TenantMemberRemovedPayload>();
    expectTypeOf<
      z.output<typeof GroupMembersChangedPayloadSchema>
    >().toExtend<GroupMembersChangedPayload>();
    expectTypeOf<z.output<typeof GroupDeletedPayloadSchema>>().toExtend<GroupDeletedPayload>();
  });

  it.each([
    [
      'tenant_member.updated',
      () => TenantMemberUpdatedPayloadSchema.parse(memberUpdated),
      memberUpdated,
    ],
    [
      'tenant_member.removed',
      () => TenantMemberRemovedPayloadSchema.parse(memberRemoved),
      memberRemoved,
    ],
    [
      'group_members.changed',
      () => GroupMembersChangedPayloadSchema.parse(groupMembersChanged),
      groupMembersChanged,
    ],
    ['group.deleted', () => GroupDeletedPayloadSchema.parse(groupDeleted), groupDeleted],
  ])('parses the full %s contract literal to an equal value', (_, parse, literal) => {
    expect(parse()).toEqual(literal);
  });

  it.each([
    [
      'TenantMemberUpdatedPayloadSchema',
      () => sortedKeys(TenantMemberUpdatedPayloadSchema.shape),
      sortedKeys(MEMBER_UPDATED_KEYS),
    ],
    [
      'TenantMemberUpdatedPayloadSchema.previous',
      () => sortedKeys(TenantMemberUpdatedPayloadSchema.shape.previous.shape),
      sortedKeys(MEMBER_UPDATED_PREVIOUS_KEYS),
    ],
    [
      'TenantMemberRemovedPayloadSchema',
      () => sortedKeys(TenantMemberRemovedPayloadSchema.shape),
      sortedKeys(MEMBER_REMOVED_KEYS),
    ],
    [
      'GroupMembersChangedPayloadSchema',
      () => sortedKeys(GroupMembersChangedPayloadSchema.shape),
      sortedKeys(GROUP_MEMBERS_CHANGED_KEYS),
    ],
    [
      'GroupDeletedPayloadSchema',
      () => sortedKeys(GroupDeletedPayloadSchema.shape),
      sortedKeys(GROUP_DELETED_KEYS),
    ],
  ])('%s declares exactly the keys of its contract interface', (_, schemaKeys, contractKeys) => {
    expect(schemaKeys()).toEqual(contractKeys);
  });
});

describe('identity event payload schemas tolerate forward-compatible and pre-A6a stream messages', () => {
  it.each([
    [
      'tenant_member.updated',
      (value: unknown) => TenantMemberUpdatedPayloadSchema.parse(value),
      memberUpdated,
    ],
    [
      'tenant_member.removed',
      (value: unknown) => TenantMemberRemovedPayloadSchema.parse(value),
      memberRemoved,
    ],
    [
      'group_members.changed',
      (value: unknown) => GroupMembersChangedPayloadSchema.parse(value),
      groupMembersChanged,
    ],
    ['group.deleted', (value: unknown) => GroupDeletedPayloadSchema.parse(value), groupDeleted],
  ])('keeps an unknown top-level field on %s (looseObject)', (_, parse, literal) => {
    // Arrange
    const withFutureField = { ...literal, futureField: { nested: [1, 'x'] } };

    // Act
    const parsed = parse(withFutureField);

    // Assert
    expect(parsed).toEqual(withFutureField);
  });

  it('keeps an unknown field inside tenant_member.updated previous (looseObject)', () => {
    // Arrange
    const payload = {
      ...memberUpdated,
      previous: { ...memberUpdated.previous, suspendedAt: '2026-09-15T10:00:00.000Z' },
    };

    // Act
    const parsed = TenantMemberUpdatedPayloadSchema.parse(payload);

    // Assert
    expect(parsed).toEqual(payload);
  });

  it('parses an old (pre-A6a) tenant_member.updated with an UPPER-case userId and lower-cases it', () => {
    // Arrange — A6a öncesi login aktivasyonu: harf varyantı kanonikleşmeden outbox'a yazılmış mesaj
    const old = {
      userId: USER.toUpperCase(),
      status: 'active',
      isTenantAdmin: false,
      previous: { status: 'invited', isTenantAdmin: false },
    };

    // Act
    const parsed = TenantMemberUpdatedPayloadSchema.parse(old);

    // Assert
    expect(parsed).toEqual({ ...old, userId: USER });
  });

  it('parses an old (pre-A6a) tenant_member.removed with UPPER-case userId/removedBy and lower-cases both', () => {
    // Arrange
    const old = { userId: USER.toUpperCase(), removedBy: ADMIN.toUpperCase() };

    // Act
    const parsed = TenantMemberRemovedPayloadSchema.parse(old);

    // Assert
    expect(parsed).toEqual({ userId: USER, removedBy: ADMIN });
  });

  it('parses an old (pre-A6a) group_members.changed with UPPER-case ids and lower-cases every id', () => {
    // Arrange — A6a öncesi `removeMember`: grup başına removed=[BÜYÜK harfli userId]
    const old = {
      groupId: GROUP.toUpperCase(),
      added: [OTHER.toUpperCase()],
      removed: [USER.toUpperCase()],
      bulk: false,
    };

    // Act
    const parsed = GroupMembersChangedPayloadSchema.parse(old);

    // Assert
    expect(parsed).toEqual({ groupId: GROUP, added: [OTHER], removed: [USER], bulk: false });
  });

  it('parses an old (pre-A6a) group.deleted with UPPER-case ids and lower-cases every id', () => {
    // Arrange
    const old = {
      groupId: GROUP.toUpperCase(),
      name: 'QA',
      memberIds: [USER.toUpperCase(), OTHER.toUpperCase()],
      bulk: false,
    };

    // Act
    const parsed = GroupDeletedPayloadSchema.parse(old);

    // Assert
    expect(parsed).toEqual({ groupId: GROUP, name: 'QA', memberIds: [USER, OTHER], bulk: false });
  });
});

describe('TenantMemberUpdatedPayloadSchema rejects payloads that break the contract (no defaults)', () => {
  it.each<[string, unknown]>([
    ['userId missing', without(memberUpdated, 'userId')],
    ['status missing', without(memberUpdated, 'status')],
    ['isTenantAdmin missing', without(memberUpdated, 'isTenantAdmin')],
    ['previous missing', without(memberUpdated, 'previous')],
    ['previous.status missing', { ...memberUpdated, previous: { isTenantAdmin: true } }],
    ['previous.isTenantAdmin missing', { ...memberUpdated, previous: { status: 'active' } }],
    ['status outside the membership enum', { ...memberUpdated, status: 'deleted' }],
    ['isTenantAdmin as the string "false"', { ...memberUpdated, isTenantAdmin: 'false' }],
    ['userId not a uuid', { ...memberUpdated, userId: 'not-a-uuid' }],
    ['null payload', null],
  ])('rejects %s', (_, payload) => {
    expect(TenantMemberUpdatedPayloadSchema.safeParse(payload).success).toBe(false);
  });
});

describe('TenantMemberRemovedPayloadSchema', () => {
  it('accepts removedBy null (system removal)', () => {
    expect(TenantMemberRemovedPayloadSchema.parse({ userId: USER, removedBy: null })).toEqual({
      userId: USER,
      removedBy: null,
    });
  });

  it.each<[string, unknown]>([
    ['removedBy missing', { userId: USER }],
    ['userId missing', { removedBy: ADMIN }],
    ['removedBy not a uuid', { userId: USER, removedBy: 'system' }],
    ['removedBy as a number', { userId: USER, removedBy: 42 }],
    ['userId not a uuid', { userId: `${USER}0`, removedBy: null }],
  ])('rejects %s', (_, payload) => {
    expect(TenantMemberRemovedPayloadSchema.safeParse(payload).success).toBe(false);
  });
});

describe('GroupMembersChangedPayloadSchema', () => {
  it(`accepts added and removed of exactly EVENT_USER_LIST_CAP (${EVENT_USER_LIST_CAP}) ids each`, () => {
    // Arrange
    const payload = {
      groupId: GROUP,
      added: ids(EVENT_USER_LIST_CAP),
      removed: ids(EVENT_USER_LIST_CAP),
      bulk: false,
    };

    // Act
    const result = GroupMembersChangedPayloadSchema.safeParse(payload);

    // Assert
    expect(result.success).toBe(true);
  });

  it.each<[string, unknown]>([
    ['bulk missing', { groupId: GROUP, added: [USER], removed: [] }],
    ['added missing', { groupId: GROUP, removed: [], bulk: false }],
    ['removed missing', { groupId: GROUP, added: [], bulk: false }],
    ['groupId missing', { added: [USER], removed: [], bulk: false }],
    ['an added id that is not a uuid', { ...groupMembersChanged, added: ['not-a-uuid'] }],
    ['added as a single string instead of a list', { ...groupMembersChanged, added: USER }],
    ['bulk as the string "false"', { ...groupMembersChanged, bulk: 'false' }],
    [
      `added of EVENT_USER_LIST_CAP + 1 (${EVENT_USER_LIST_CAP + 1}) ids`,
      { ...groupMembersChanged, added: ids(EVENT_USER_LIST_CAP + 1) },
    ],
    [
      `removed of EVENT_USER_LIST_CAP + 1 (${EVENT_USER_LIST_CAP + 1}) ids`,
      { ...groupMembersChanged, removed: ids(EVENT_USER_LIST_CAP + 1) },
    ],
  ])('rejects %s', (_, payload) => {
    expect(GroupMembersChangedPayloadSchema.safeParse(payload).success).toBe(false);
  });
});

describe('GroupDeletedPayloadSchema', () => {
  it(`accepts memberIds of exactly EVENT_USER_LIST_CAP (${EVENT_USER_LIST_CAP}) ids`, () => {
    // Arrange
    const payload = { ...groupDeleted, memberIds: ids(EVENT_USER_LIST_CAP) };

    // Act
    const result = GroupDeletedPayloadSchema.safeParse(payload);

    // Assert
    expect(result.success).toBe(true);
  });

  it.each<[string, unknown]>([
    ['name missing', { groupId: GROUP, memberIds: [], bulk: true }],
    ['memberIds missing', { groupId: GROUP, name: 'qa', bulk: false }],
    ['bulk missing', { groupId: GROUP, name: 'qa', memberIds: [USER] }],
    ['groupId not a uuid', { ...groupDeleted, groupId: 'qa' }],
    ['name as a number', { ...groupDeleted, name: 42 }],
    ['a member id that is not a uuid', { ...groupDeleted, memberIds: [USER, 'x'] }],
    [
      `memberIds of EVENT_USER_LIST_CAP + 1 (${EVENT_USER_LIST_CAP + 1}) ids`,
      { ...groupDeleted, memberIds: ids(EVENT_USER_LIST_CAP + 1) },
    ],
  ])('rejects %s', (_, payload) => {
    expect(GroupDeletedPayloadSchema.safeParse(payload).success).toBe(false);
  });
});
