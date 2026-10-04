import { describe, expect, expectTypeOf, it } from 'vitest';

import type { GroupDto, GroupSummaryDto } from '../../src/index.js';

/**
 * A7a · BL-53 (K-17, S3-a): `GET /groups` satır başına korelasyonlu `count(*)` taşıyordu → sayfa maliyeti ∝ Σ üye.
 * Sözleşme: liste öğesi `GroupSummaryDto` (sayım yok), detay `GroupDto extends GroupSummaryDto { memberCount }`
 * (`GET /groups/:id`, `POST /groups`, `PATCH /groups/:id`). Tip kilidi derleme zamanında: `expectTypeOf` çalışma
 * zamanında no-op'tur, kırmızı `pnpm --filter @orbit/contracts typecheck`'te görünür. Anahtar paritesi
 * `satisfies Record<keyof X, true>` (eksik anahtar → eksik özellik hatası, fazla anahtar → excess property hatası).
 */

const GROUP_SUMMARY_KEYS = {
  id: true,
  name: true,
  description: true,
  createdAt: true,
} satisfies Record<keyof GroupSummaryDto, true>;

const GROUP_DTO_KEYS = {
  ...GROUP_SUMMARY_KEYS,
  memberCount: true,
} satisfies Record<keyof GroupDto, true>;

const sortedKeys = (object: object): string[] => Object.keys(object).sort();

describe('GroupSummaryDto / GroupDto (BL-53: memberCount only on the detail)', () => {
  it('GroupSummaryDto is exactly { id, name, description, createdAt } without memberCount (compile-time)', () => {
    expectTypeOf<GroupSummaryDto>().toEqualTypeOf<{
      id: string;
      name: string;
      description: string | null;
      createdAt: string;
    }>();
    expectTypeOf<GroupSummaryDto>().not.toHaveProperty('memberCount');
    expect(sortedKeys(GROUP_SUMMARY_KEYS)).toEqual(['createdAt', 'description', 'id', 'name']);
  });

  it('GroupDto extends GroupSummaryDto and adds memberCount: number (compile-time)', () => {
    // `toMatchTypeOf` expect-type 1.2'den beri deprecated; aynı anlamdaki `toExtend` kullanılır
    expectTypeOf<GroupDto>().toExtend<GroupSummaryDto>();
    expectTypeOf<GroupDto['memberCount']>().toEqualTypeOf<number>();
    // tam şekil düz literal ile: expect-type `interface X extends Y` ile `Y & {…}`'i eşit saymaz
    expectTypeOf<GroupDto>().toEqualTypeOf<{
      id: string;
      name: string;
      description: string | null;
      createdAt: string;
      memberCount: number;
    }>();
    expect(sortedKeys(GROUP_DTO_KEYS)).toEqual([
      'createdAt',
      'description',
      'id',
      'memberCount',
      'name',
    ]);
  });
});
