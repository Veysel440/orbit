import {
  cursorInvalidError,
  decodeCursorOrThrow,
  mapPage,
  pageOf,
  type Page,
  type ParsedPageQuery,
} from '@orbit/contracts';

import type { CommandCtx } from './context.js';
import type { IdentityDeps } from './ports.js';

/**
 * identity liste kataloğu (ADR-0007 §5): her liste = cursor'ın `s` alanı (liste + sıralama) ve anahtar
 * arity'si. `s` liste-nitelikli: başka listenin cursor'ı `SORT_MISMATCH` ile reddedilir (üye/servis
 * hesabı listeleri aynı `user_id` sırasını paylaşsa da). Son anahtar parçası her listede uuid'dir (id tie-break).
 */
export type KeyParts = 1 | 2 | 3;
export type CursorKey<N extends KeyParts> = N extends 1
  ? readonly [string]
  : N extends 2
    ? readonly [string, string]
    : readonly [string, string, string];

export interface ListSpec<N extends KeyParts = KeyParts> {
  readonly sort: string;
  readonly parts: N;
}

export const LIST_SORTS = {
  members: { sort: 'members:user_id:asc', parts: 1 },
  groups: { sort: 'groups:name:asc', parts: 2 },
  groupMembers: { sort: 'group_members:user_id:asc', parts: 1 },
  serviceAccounts: { sort: 'service_accounts:user_id:asc', parts: 1 },
} as const satisfies Record<string, ListSpec>;
export type ListSort = (typeof LIST_SORTS)[keyof typeof LIST_SORTS]['sort'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Cursor'ı bu tenant + liste için çözer (yoksa `undefined`); geçersiz → 422 `CURSOR_INVALID`. Arity codec'te
 * doğrulanır (A7-4); id parçası DB'ye gitmeden uuid şekliyle denetlenir (sunucu tarafı anahtar kayması
 * PG `22P02`/500 yerine 422 `MALFORMED`).
 */
export function cursorKeyOf<N extends KeyParts>(
  deps: IdentityDeps,
  ctx: CommandCtx,
  query: Pick<ParsedPageQuery, 'cursor'>,
  list: ListSpec<N>,
): CursorKey<N> | undefined {
  const key = decodeCursorOrThrow(deps.cursors, query.cursor, {
    tenantId: ctx.tenantId,
    sort: list.sort,
    parts: list.parts,
  });
  if (key === undefined) return undefined;
  if (!UUID_RE.test(key[key.length - 1]!)) {
    throw cursorInvalidError({ code: 'MALFORMED', message: 'cursor anahtarı uuid değil' });
  }
  return key as CursorKey<N>; // arity codec tarafından doğrulandı; tek cast burada
}

export function nextCursorFor<N extends KeyParts>(
  deps: IdentityDeps,
  ctx: CommandCtx,
  list: ListSpec<N>,
  key: CursorKey<N>,
): string {
  return deps.cursors.encode({ tenantId: ctx.tenantId, sort: list.sort, key });
}

export interface ListPageIo<N extends KeyParts, Row, Dto> {
  /** `fetchLimit` = `limit + 1` (fazlalık `hasMore` içindir — `pageOf` invariant'ı burada üretilir). */
  fetch(after: CursorKey<N> | undefined, fetchLimit: number): Promise<Row[]>;
  keyOf(row: Row): CursorKey<N>;
  toDto(row: Row): Dto;
}

/** Keyset sayfa kalıbı: cursor çöz → `limit + 1` çek → kırp → son satırdan `nextCursor` → DTO. */
export async function listPage<N extends KeyParts, Row, Dto>(
  deps: IdentityDeps,
  ctx: CommandCtx,
  list: ListSpec<N>,
  query: ParsedPageQuery,
  io: ListPageIo<N, Row, Dto>,
): Promise<Page<Dto>> {
  const rows = await io.fetch(cursorKeyOf(deps, ctx, query, list), query.limit + 1);
  return mapPage(
    pageOf(rows, query.limit, (last) => nextCursorFor(deps, ctx, list, io.keyOf(last))),
    io.toDto,
  );
}
