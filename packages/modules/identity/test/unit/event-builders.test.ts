import { join } from 'node:path';

import type { DomainEventInput } from '@orbit/core';
import { readSources, stripComments, type ScannedFile } from '@orbit/core/testing';
import {
  EVENT_USER_LIST_CAP,
  GroupDeletedPayloadSchema,
  GroupMembersChangedPayloadSchema,
  IDENTITY_EVENTS,
  TenantMemberRemovedPayloadSchema,
  TenantMemberUpdatedPayloadSchema,
  type GroupDeletedPayload,
  type GroupMembersChangedPayload,
  type TenantMemberRemovedPayload,
  type TenantMemberUpdatedPayload,
} from '@orbit/contracts';
import fc from 'fast-check';
import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  groupDeletedEvent,
  groupMembersChangedEvent,
  memberRemovedEvent,
  memberUpdatedEvent,
} from '../../src/application/events.js';

/**
 * A6b · BL-92: authz'nin invalidation/cleanup'ı dinlediği dört identity event'i (`tenant_member.updated`,
 * `tenant_member.removed`, `group.deleted`, `group_members.changed`) yayıncı tarafında tipe bağlı değildi
 * (satır içi literal / tipsiz payload; `groupMembersChangedEvent` dönüş tipi satır içi). Sözleşme: tek yayın noktası
 * `src/application/events.ts`'teki tipli kurucular (`DomainEventInput<XPayload>`); ürettikleri payload contracts
 * şemasından (`@orbit/contracts` `XPayloadSchema`) aynen geçer. Kaynak tarama: kuruculardan başka yerde bu dört
 * `IDENTITY_EVENTS.*` anahtarı geçmez.
 */

const ADMIN = '0199fedc-ba98-7fed-bcba-fedcba987654';
const USER = '0199abcd-ef01-7abc-8def-0123456789ab';
const OTHER = '0199bbbb-cccc-7ddd-8eee-ffff00001111';
const GROUP = '0199aaaa-bbbb-7ccc-addd-eeeeffffaaaa';

const ctx = { actor: { userId: ADMIN, kind: 'user' as const }, requestId: 'req-1' };

/** Deterministik uuidv7 biçimli id havuzları (liste tavanı; eklenen/çıkarılan ayrık). */
const uid = (i: number): string => `0199cafe-0000-7000-8000-${i.toString(16).padStart(12, '0')}`;
const ADDED_POOL = Array.from({ length: 600 }, (_, i) => uid(i));
const REMOVED_POOL = Array.from({ length: 600 }, (_, i) => uid(10_000 + i));

// ---------- kaynak tarama: tek yayın noktası ----------

const PKG_ROOT = join(import.meta.dirname, '..', '..');
const BUILDERS_FILE = 'src/application/events.ts';

/** Tüm `src/**` (testing dahil) — yalnızca bağımlılık/üretim dizinleri atlanır. */
const identitySrc = readSources(PKG_ROOT, ['src'], {
  skipDirs: new Set(['node_modules', 'dist']),
});

/** `IDENTITY_EVENTS.x`, `IDENTITY_EVENTS\n  .x` ve `IDENTITY_EVENTS['x']`; `memberUpdatedAt` gibi uzantılar eşleşmez. */
const BUILDER_EVENT_KEY_RE =
  /\bIDENTITY_EVENTS\s*(?:\.\s*|\[\s*['"`])(?:memberInvited|memberUpdated|memberRemoved|groupDeleted|groupMembersChanged)\b/g;

/** Ham event tipi metni (sabit atlatma yolu): `'tenant_member.updated'` vb. */
const RAW_EVENT_TYPE_RE =
  /(['"`])(?:tenant_member\.(?:updated|removed)|group\.deleted|group_members\.changed)\1/g;

/** `<rel>:L<n>` listesi — yorumlar atlanır (satır numaraları korunur). */
function hits(files: readonly ScannedFile[], re: RegExp): string[] {
  return files.flatMap(({ rel, text }) => {
    const code = stripComments(text);
    return [...code.matchAll(re)].map(
      (m) => `${rel}:L${code.slice(0, m.index).split('\n').length}`,
    );
  });
}

describe('identity event builders are the single publishing point for authz-relevant events (BL-92 source scan)', () => {
  it('positive control: the scanner matches dot, multi-line and bracket access and skips comments and look-alike keys', () => {
    // Arrange
    const files: ScannedFile[] = [
      {
        rel: 'src/x.ts',
        text: [
          'eventType: IDENTITY_EVENTS.memberUpdated,',
          'eventType: IDENTITY_EVENTS\n  .groupDeleted,',
          "eventType: IDENTITY_EVENTS['memberRemoved'],",
          '// eventType: IDENTITY_EVENTS.groupMembersChanged, yorumda',
          'eventType: IDENTITY_EVENTS.memberUpdatedAt,',
          'eventType: IDENTITY_EVENTS.groupUpdated,',
          "const raw = 'group_members.changed';",
        ].join('\n'),
      },
    ];

    // Act
    const keyHits = hits(files, BUILDER_EVENT_KEY_RE);
    const rawHits = hits(files, RAW_EVENT_TYPE_RE);

    // Assert
    expect({ keyHits, rawHits }).toEqual({
      keyHits: ['src/x.ts:L1', 'src/x.ts:L2', 'src/x.ts:L4'],
      rawHits: ['src/x.ts:L8'],
    });
  });

  it('filter control: identity src is read, events.ts has ≥ 1 match and the whole src has > 0', () => {
    // Arrange / Act
    const all = hits(identitySrc, BUILDER_EVENT_KEY_RE);
    const inBuilders = all.filter((hit) => hit.startsWith(`${BUILDERS_FILE}:`));

    // Assert — sıfır olursa tarayıcı kaynağı okumuyordur
    expect(identitySrc.some((file) => file.rel === BUILDERS_FILE)).toBe(true);
    expect(inBuilders.length).toBeGreaterThanOrEqual(1);
    expect(all.length).toBeGreaterThan(0);
  });

  it('target: IDENTITY_EVENTS.memberInvited|memberUpdated|memberRemoved|groupDeleted|groupMembersChanged appear only in src/application/events.ts', () => {
    // Arrange / Act
    const outside = hits(identitySrc, BUILDER_EVENT_KEY_RE).filter(
      (hit) => !hit.startsWith(`${BUILDERS_FILE}:`),
    );

    // Assert
    expect(outside).toEqual([]);
  });

  it('bypass guard: no raw event-type string for these four events anywhere in identity src', () => {
    expect(hits(identitySrc, RAW_EVENT_TYPE_RE)).toEqual([]);
  });
});

// ---------- kurucular: sözleşmeye uygun payload + doğru zarf alanları ----------

describe('identity event builders produce contract-valid events (BL-92)', () => {
  it('builders are typed with the contract payload interfaces (compile-time; no-op at run time)', () => {
    expectTypeOf(memberUpdatedEvent).parameter(1).toEqualTypeOf<TenantMemberUpdatedPayload>();
    expectTypeOf(memberUpdatedEvent).returns.toEqualTypeOf<
      DomainEventInput<TenantMemberUpdatedPayload>
    >();
    expectTypeOf(memberRemovedEvent).parameter(1).toEqualTypeOf<TenantMemberRemovedPayload>();
    expectTypeOf(memberRemovedEvent).returns.toEqualTypeOf<
      DomainEventInput<TenantMemberRemovedPayload>
    >();
    // A6b review (arch MINOR-2): kurucu üye listesini ham alır, tavanı (`bulk`) kendisi uygular
    expectTypeOf(groupDeletedEvent)
      .parameter(1)
      .toEqualTypeOf<{ groupId: string; name: string; memberIds: readonly string[] }>();
    expectTypeOf(groupDeletedEvent).returns.toEqualTypeOf<DomainEventInput<GroupDeletedPayload>>();
    expectTypeOf(groupMembersChangedEvent).returns.toEqualTypeOf<
      DomainEventInput<GroupMembersChangedPayload>
    >();
  });

  it('memberUpdatedEvent builds a tenant_member.updated on the member aggregate whose payload passes the contract schema', () => {
    // Arrange
    const payload = {
      userId: USER,
      status: 'suspended',
      isTenantAdmin: false,
      previous: { status: 'active', isTenantAdmin: true },
    } satisfies TenantMemberUpdatedPayload;

    // Act
    const event = memberUpdatedEvent(ctx, payload);

    // Assert
    expect(event).toEqual({
      aggregateType: 'tenant_member',
      aggregateId: USER,
      eventType: IDENTITY_EVENTS.memberUpdated,
      payload,
      actorId: ADMIN,
      requestId: 'req-1',
    });
    expect(TenantMemberUpdatedPayloadSchema.parse(event.payload)).toEqual(payload);
  });

  it.each<[string, string | null]>([
    ['removed by an admin', ADMIN],
    ['removed by the system (removedBy null)', null],
  ])(
    'memberRemovedEvent (%s) builds a tenant_member.removed whose payload passes the contract schema',
    (_, removedBy) => {
      // Arrange
      const payload = { userId: USER, removedBy } satisfies TenantMemberRemovedPayload;

      // Act
      const event = memberRemovedEvent(ctx, payload);

      // Assert
      expect(event).toEqual({
        aggregateType: 'tenant_member',
        aggregateId: USER,
        eventType: IDENTITY_EVENTS.memberRemoved,
        payload,
        actorId: ADMIN,
        requestId: 'req-1',
      });
      expect(TenantMemberRemovedPayloadSchema.parse(event.payload)).toEqual(payload);
    },
  );

  it('groupDeletedEvent builds a group.deleted on the group aggregate whose payload passes the contract schema', () => {
    // Arrange
    const payload = {
      groupId: GROUP,
      name: 'qa',
      memberIds: [USER, OTHER],
      bulk: false,
    } satisfies GroupDeletedPayload;

    // Act
    const event = groupDeletedEvent(ctx, { groupId: GROUP, name: 'qa', memberIds: [USER, OTHER] });

    // Assert
    expect(event).toEqual({
      aggregateType: 'group',
      aggregateId: GROUP,
      eventType: IDENTITY_EVENTS.groupDeleted,
      payload,
      actorId: ADMIN,
      requestId: 'req-1',
    });
    expect(GroupDeletedPayloadSchema.parse(event.payload)).toEqual(payload);
  });

  it('groupMembersChangedEvent builds a group_members.changed on the group aggregate whose payload passes the contract schema', () => {
    // Arrange / Act
    const event = groupMembersChangedEvent(ctx, GROUP, [USER], [OTHER]);

    // Assert
    const payload = { groupId: GROUP, added: [USER], removed: [OTHER], bulk: false };
    expect(event).toEqual({
      aggregateType: 'group',
      aggregateId: GROUP,
      eventType: IDENTITY_EVENTS.groupMembersChanged,
      payload,
      actorId: ADMIN,
      requestId: 'req-1',
    });
    expect(GroupMembersChangedPayloadSchema.parse(event.payload)).toEqual(payload);
  });

  it(`groupMembersChangedEvent with EVENT_USER_LIST_CAP + 1 (${EVENT_USER_LIST_CAP + 1}) changes empties both lists, sets bulk and still passes the contract schema`, () => {
    // Arrange
    const added = ADDED_POOL.slice(0, 300);
    const removed = REMOVED_POOL.slice(0, EVENT_USER_LIST_CAP + 1 - 300);

    // Act
    const event = groupMembersChangedEvent(ctx, GROUP, added, removed);

    // Assert
    const payload = { groupId: GROUP, added: [], removed: [], bulk: true };
    expect(event.payload).toEqual(payload);
    expect(GroupMembersChangedPayloadSchema.parse(event.payload)).toEqual(payload);
  });

  it(`groupMembersChangedEvent with exactly EVENT_USER_LIST_CAP (${EVENT_USER_LIST_CAP}) changes keeps both lists and passes the contract schema`, () => {
    // Arrange
    const added = ADDED_POOL.slice(0, 300);
    const removed = REMOVED_POOL.slice(0, EVENT_USER_LIST_CAP - 300);

    // Act
    const event = groupMembersChangedEvent(ctx, GROUP, added, removed);

    // Assert
    const payload = { groupId: GROUP, added, removed, bulk: false };
    expect(event.payload).toEqual(payload);
    expect(GroupMembersChangedPayloadSchema.parse(event.payload)).toEqual(payload);
  });

  it('property: for any added/removed sizes the groupMembersChangedEvent payload passes the contract schema and bulk ⇔ size > cap', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: ADDED_POOL.length }),
        fc.integer({ min: 0, max: REMOVED_POOL.length }),
        (addedCount, removedCount) => {
          // Arrange
          const added = ADDED_POOL.slice(0, addedCount);
          const removed = REMOVED_POOL.slice(0, removedCount);
          const bulk = addedCount + removedCount > EVENT_USER_LIST_CAP;

          // Act
          const event = groupMembersChangedEvent(null, GROUP, added, removed);

          // Assert
          expect(GroupMembersChangedPayloadSchema.parse(event.payload)).toEqual({
            groupId: GROUP,
            added: bulk ? [] : added,
            removed: bulk ? [] : removed,
            bulk,
          });
        },
      ),
      { numRuns: 100 },
    );
  });

  // A6b review (arch MINOR-2): tavanı unutan çağıran sözleşme dışı (DLQ'ya düşen, tekrar oynatılamayan) event üretemez
  it('property: for any member count the groupDeletedEvent payload passes the contract schema and bulk ⇔ count > cap', () => {
    const pool = [...ADDED_POOL, ...REMOVED_POOL];
    fc.assert(
      fc.property(fc.integer({ min: 0, max: pool.length }), (count) => {
        // Arrange
        const memberIds = pool.slice(0, count);
        const bulk = count > EVENT_USER_LIST_CAP;

        // Act
        const event = groupDeletedEvent(null, { groupId: GROUP, name: 'qa', memberIds });

        // Assert
        expect(GroupDeletedPayloadSchema.parse(event.payload)).toEqual({
          groupId: GROUP,
          name: 'qa',
          memberIds: bulk ? [] : memberIds,
          bulk,
        });
      }),
      { numRuns: 100 },
    );
  });
});
