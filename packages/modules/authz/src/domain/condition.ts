import {
  GrantConditionsSchema,
  parseOrThrow,
  type GrantCondition,
  type IssueAuthzSnapshot,
} from '@orbit/contracts';

/**
 * Koşul (ABAC-lite, plan K4): `[{ field, in }]` listesi, klausüller VE ile bağlanır. Yalnızca issue
 * sınıfı izinlerde; `project.*`/`board.*`/`sprint.*` üzerinde koşul reddedilir (scheme.ts).
 */

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Kanonik biçim: `field`'a göre sıralı, `in` tekil + sıralı. jsonb eşitliği (`permission_grants_unique`)
 * dizi sırasına duyarlı olduğu için persist öncesi ZORUNLU; `[medium,low]` ≡ `[low,medium]`.
 */
export function normalizeCondition(clauses: readonly GrantCondition[]): GrantCondition[] {
  return clauses
    .map((clause) => ({ field: clause.field, in: [...new Set(clause.in)].sort(compareStrings) }))
    .sort((a, b) => compareStrings(a.field, b.field));
}

/** Dış girdi → doğrulanmış + normalize koşul. `undefined`/`null` = koşulsuz (`[]`). */
export function parseCondition(input: unknown): GrantCondition[] {
  return normalizeCondition(parseOrThrow(GrantConditionsSchema, input ?? [], 'Geçersiz koşul'));
}

/** Normalize koşulun kimliği (diff / tekillik karşılaştırması). */
export function conditionKey(condition: readonly GrantCondition[]): string {
  return JSON.stringify(normalizeCondition(condition));
}

/**
 * Her klausül için: `attrs[field]` string ise `in` içinde olmalı; dizi ise kesişim boş olmamalı;
 * alan snapshot'ta yoksa → false (sessiz red, fırlatmaz — plan §6.4 / matris H25).
 */
export function conditionMatches(
  condition: readonly GrantCondition[],
  attrs: IssueAuthzSnapshot['attrs'],
): boolean {
  for (const clause of condition) {
    const value = attrs[clause.field];
    if (value === undefined) return false;
    if (typeof value === 'string') {
      if (!clause.in.includes(value)) return false;
    } else if (!value.some((item) => clause.in.includes(item))) {
      return false;
    }
  }
  return true;
}
