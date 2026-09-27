import { describe, expect, it } from 'vitest';

import {
  DescriptionSchema,
  GrantConditionSchema,
  GroupInput,
  NameSchema,
  RoleInput,
} from '../../src/index.js';

/**
 * A6a · BL-176 + BL-160 (K1 + K-44): Postgres'in saklayamadığı / kullanıcıyı yanıltan metin sözleşmede durur.
 *  - NUL (`\u0000`): `text` sütununda 22021, `jsonb`'de (outbox payload, grant koşulu, tenant settings) 22P05 → 500.
 *  - Eşsiz surrogate (`\ud800`): postgres.js UTF-8'e U+FFFD olarak yazar (sessiz bozulma), jsonb `\ud800` kaçışını
 *    reddeder (22P02 — ölçüldü, PG 16.15) → 500.
 *  - Bidi override / zero-width (K-44): YALNIZCA adlarda (`Bob\u202Eexe` → görünen "Bobexe" tersine döner).
 * `DescriptionSchema`: `\t` `\n` `\r` serbest, diğer `\p{Cc}` + eşsiz surrogate ret; bidi/zero-width serbest.
 * `NameSchema`: tüm `\p{Cc}` + eşsiz surrogate + bidi (`\u202A-\u202E`, `\u2066-\u2069`) + `\u200B` `\u200E` `\u200F`
 * `\uFEFF` ret; ZWJ `\u200D` / ZWNJ `\u200C` serbest (emoji dizileri, Farsça). `GrantConditionSchema.in`: tüm `\p{Cc}`
 * (tab/newline dahil) + eşsiz surrogate ret. Ret değerleri kenarda değil ortada: `.trim()` kenardaki
 * `\uFEFF`/`\t`'yi zaten atar, kural onu değil içeriği test etmeli.
 */

const DESCRIPTION_ACCEPTED: Array<[string, string]> = [
  ['a tab', 'a\tb'],
  ['a line feed', 'line 1\nline 2'],
  ['a CRLF pair', 'line 1\r\nline 2'],
  ['a bidi override (K-44 applies to names only)', 'abc\u202Edef'],
  ['a zero-width space (K-44 applies to names only)', 'A\u200BB'],
  ['a valid surrogate pair (emoji)', 'Takım 😀'],
  ['Turkish dotted capital I', 'İstanbul Ekibi'],
];

const DESCRIPTION_REJECTED: Array<[string, string]> = [
  ['a lone NUL', '\u0000'],
  ['NUL inside text', 'x\u0000y'],
  ['BEL (\\u0007)', 'x\u0007y'],
  ['ESC (\\u001b, ANSI sequence)', 'x\u001b[31my'],
  ['vertical tab (\\u000b)', 'a\u000bb'],
  ['form feed (\\u000c)', 'a\u000cb'],
  ['DEL (\\u007f)', 'x\u007fy'],
  ['NEL (\\u0085, C1 control)', 'x\u0085y'],
  ['a lone high surrogate', '\ud800'],
  ['a lone low surrogate', '\udc00'],
  ['a lone high surrogate between letters', 'a\ud800b'],
];

const NAME_ACCEPTED: Array<[string, string]> = [
  ['Turkish dotted capital I', 'İstanbul Ekibi'],
  ['a valid surrogate pair (emoji)', 'Takım 😀'],
  ['a ZWJ emoji sequence (\\u200D)', '👨\u200D👩'],
  ['a ZWNJ inside Persian (\\u200C)', 'می\u200Cخواهم'],
  ['Latin letters with diacritics', 'Ada Ünal'],
];

const NAME_REJECTED: Array<[string, string]> = [
  ['NUL', 'x\u0000y'],
  ['a tab (\\p{Cc})', 'Ada\tLovelace'],
  ['NEL (\\u0085)', 'x\u0085y'],
  ['a lone high surrogate', 'grp\ud800'],
  ['a lone low surrogate', 'grp\udc00'],
  ['LRE (\\u202A)', 'A\u202AB'],
  ['RLE (\\u202B)', 'A\u202BB'],
  ['PDF (\\u202C)', 'A\u202CB'],
  ['LRO (\\u202D)', 'A\u202DB'],
  ['RLO (\\u202E)', 'Bob\u202Eexe'],
  ['LRI (\\u2066)', 'A\u2066B'],
  ['RLI (\\u2067)', 'A\u2067B'],
  ['FSI (\\u2068)', 'A\u2068B'],
  ['PDI (\\u2069)', 'A\u2069B'],
  ['zero-width space (\\u200B)', 'A\u200BB'],
  ['LRM (\\u200E)', 'A\u200EB'],
  ['RLM (\\u200F)', 'A\u200FB'],
  ['BOM / ZWNBSP inside (\\uFEFF)', 'A\uFEFFB'],
];

const CONDITION_VALUE_ACCEPTED: Array<[string, string]> = [
  ['a uuid-like id', '0199abcd-ef01-7abc-8def-0123456789ab'],
  ['a Turkish id', 'İptal'],
  ['a valid surrogate pair (emoji)', 'done 😀'],
];

const CONDITION_VALUE_REJECTED: Array<[string, string]> = [
  ['a lone NUL', '\u0000'],
  ['NUL inside', 'a\u0000b'],
  ['a tab inside', 'a\tb'],
  ['a line feed inside', 'a\nb'],
  ['a carriage return inside', 'a\rb'],
  ['DEL (\\u007f)', 'a\u007fb'],
  ['NEL (\\u0085)', 'a\u0085b'],
  ['a lone high surrogate', 'a\ud800'],
  ['a lone low surrogate', '\udc00b'],
];

describe('DescriptionSchema: tab/newline allowed, other controls and lone surrogates rejected (BL-176, K1)', () => {
  it.each(DESCRIPTION_ACCEPTED)('accepts %s', (_, value) => {
    expect(DescriptionSchema.safeParse(value).success).toBe(true);
  });

  it.each(DESCRIPTION_REJECTED)('rejects %s', (_, value) => {
    expect(DescriptionSchema.safeParse(value).success).toBe(false);
  });
});

describe('NameSchema: controls, lone surrogates, bidi and invisible format characters rejected (BL-176, K-44)', () => {
  it.each(NAME_ACCEPTED)('accepts %s', (_, value) => {
    expect(NameSchema.safeParse(value).success).toBe(true);
  });

  it.each(NAME_REJECTED)('rejects %s', (_, value) => {
    expect(NameSchema.safeParse(value).success).toBe(false);
  });
});

describe('GrantConditionSchema.in: every control character and lone surrogates rejected (BL-176, BL-160)', () => {
  it.each(CONDITION_VALUE_ACCEPTED)('accepts %s', (_, value) => {
    expect(GrantConditionSchema.safeParse({ field: 'status', in: [value] }).success).toBe(true);
  });

  it.each(CONDITION_VALUE_REJECTED)('rejects %s', (_, value) => {
    expect(GrantConditionSchema.safeParse({ field: 'status', in: [value] }).success).toBe(false);
  });
});

// şemaların gerçekten bu değer şemalarını kullandığının kanıtı (yerel `z.string()` kopyası kuralı atlatırdı)
describe('RoleInput / GroupInput wire the safe-text schemas', () => {
  it('RoleInput rejects a description with NUL on the description path', () => {
    // Arrange / Act
    const result = RoleInput.safeParse({ name: 'QA', description: 'x\u0000y' });

    // Assert
    expect(result.success ? [] : result.error.issues.map((i) => i.path.join('.'))).toEqual([
      'description',
    ]);
  });

  it('RoleInput rejects a name with a bidi override on the name path', () => {
    // Arrange / Act
    const result = RoleInput.safeParse({ name: 'Bob\u202Eexe' });

    // Assert
    expect(result.success ? [] : result.error.issues.map((i) => i.path.join('.'))).toEqual([
      'name',
    ]);
  });

  it('GroupInput rejects a name with a lone surrogate on the name path', () => {
    // Arrange / Act
    const result = GroupInput.safeParse({ name: 'grp\ud800' });

    // Assert
    expect(result.success ? [] : result.error.issues.map((i) => i.path.join('.'))).toEqual([
      'name',
    ]);
  });

  it('GroupInput keeps a multi-line description with tabs', () => {
    // Arrange / Act
    const parsed = GroupInput.parse({ name: 'Backend', description: 'line 1\n\tline 2' });

    // Assert
    expect(parsed).toEqual({ name: 'Backend', description: 'line 1\n\tline 2' });
  });
});
