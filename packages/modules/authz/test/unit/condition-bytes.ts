import { CONDITION_MAX_VALUES, type ConditionField, type GrantCondition } from '@orbit/contracts';

/**
 * `JSON.stringify` UTF-8 bayt uzunluğu TAM `target` olan, sözleşme şemasına uyan koşul (K-49 bütçe testleri).
 * Algoritma `grant-condition-size.test.ts` ile aynı; `fill` (tek ASCII karakter) farklı grant'lerin koşullarını
 * ayırır (grantKey tekilliği) ama bayt sayısını değiştirmez.
 */
const VALUE_MAX_CHARS = 200;
const CF_FIELD = 'cf:01920000-0000-7000-8000-0000000000ff';
const FIELDS: readonly ConditionField[] = ['priority', 'issue_type', 'status', 'labels', CF_FIELD];
const CLAUSE_OVERHEAD = 19; // `{"field":"","in":[]}` (k ≥ 1 değer)
const VALUE_OVERHEAD = 3; // iki tırnak + ayırıcı virgül

function value(len: number, index: number, fill: string): string {
  const suffix = String(index);
  return len > suffix.length ? `${fill.repeat(len - suffix.length)}${suffix}` : fill.repeat(len);
}

export function conditionOfBytes(target: number, fill = 'a'): GrantCondition[] {
  if (fill.length !== 1 || fill.charCodeAt(0) > 0x7f)
    throw new Error('fill tek ASCII karakter olmalı');
  const plan: Array<{ field: ConditionField; lengths: number[] }> = [];
  let size = 2;
  for (const field of FIELDS) {
    if (size >= target) break;
    const open = (plan.length > 0 ? 1 : 0) + CLAUSE_OVERHEAD + field.length;
    if (size + open + VALUE_OVERHEAD + 1 > target) break;
    size += open;
    const lengths: number[] = [];
    while (lengths.length < CONDITION_MAX_VALUES && size < target) {
      const room = target - size - VALUE_OVERHEAD;
      if (room < 1) break;
      const len = Math.min(VALUE_MAX_CHARS, room);
      lengths.push(len);
      size += VALUE_OVERHEAD + len;
    }
    plan.push({ field, lengths });
  }
  if (size !== target) throw new Error(`conditionOfBytes(${target}): ${size} bayt üretildi`);
  return plan.map(({ field, lengths }) => ({
    field,
    in: lengths.map((len, i) => value(len, i, fill)),
  }));
}

export function conditionBytes(condition: readonly GrantCondition[]): number {
  return new TextEncoder().encode(JSON.stringify(condition)).length;
}

/** Farklı grant'ler için ayırıcı dolgu karakterleri (a…z, A…Z). */
export const FILLS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function fillAt(index: number): string {
  const fill = FILLS[index % FILLS.length];
  if (!fill) throw new Error(`fillAt(${index})`);
  return fill;
}
