#!/usr/bin/env node
// scripts/verify/json.mjs — doğrulama betikleri için EVAL'SİZ JSON yol çıkarıcı (stdin → stdout).
//
//   printf '%s' "$BODY" | node scripts/verify/json.mjs '<ifade>'
//
// İfade = yol [| işlem]*. Yol parçaları:
//   .alan            nesne alanı                     .error.code
//   [N]              dizi öğesi                      .items[0].id
//   [*]              diziyi eşle — SONRAKİ parçalar yalnızca `.alan` / `[N]` olabilir ve öğe başına uygulanır
//                    (`[*]` sonrası süzgeç / ikinci `[*]` sözdizimi hatası)      .items[*].user.id
//   [alan=değer]     ilk eşleşen öğe (alan noktalı yol olabilir)  .items[user.email=bob@acme.test].status
//   [?alan=değer]    eşleşen TÜM öğeler (dizi)       .items[?status=active]
// İşlemler:
//   |len             dizi / metin uzunluğu ("filtre sayısı": .items[?status=active]|len)
//   |has:<değer>     dizide içerme → true/false     .items[*].user.id|has:<uuid>
//   |json            JSON olarak yaz (nesne/dizi zaten JSON yazılır)
// Çıktı: metin olduğu gibi, sayı/bool String, nesne/dizi JSON; bulunamayan → `<yok>`. Karşılaştırma `String(x) === değer`.
// Eksik veri kanıt değildir: dizi olmayan yerde `|has:`/`|len` ve öğelerinin TÜMÜ eksik bir `[*]` eşlemesi → `<yok>`
// (olumsuz kontrol veri yokken yeşil yanmaz). Yalnızca nesnenin KENDİ alanları okunur (`__proto__` → `<yok>`).
// `|` ve `]` değer içinde kullanılamaz.
// Çıkış: 0; ifade sözdizimi hatası ya da stdin JSON değilse 2 (stderr'de neden).
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MISSING = '<yok>';
const TOKEN = /\.([A-Za-z_$][\w$-]*)|\[(\d+)\]|\[(\*)\]|\[(\?)?([A-Za-z_$][\w$.-]*)=([^\]]*)\]/y;

/** Yalnızca kendi alanı (prototip zinciri yok). */
const own = (v, key) =>
  v !== null && typeof v === 'object' && Object.hasOwn(v, key) ? v[key] : undefined;

const getPath = (value, dotted) => dotted.split('.').reduce(own, value);

export function parse(expr) {
  const bar = expr.indexOf('|');
  const path = bar < 0 ? expr : expr.slice(0, bar);
  const ops = bar < 0 ? [] : expr.slice(bar + 1).split('|');
  const steps = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < path.length) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(path);
    if (!m) throw new SyntaxError(`ifade çözülemedi (konum ${at}): ${path.slice(at)}`);
    if (m[1] !== undefined) steps.push({ kind: 'key', key: m[1] });
    else if (m[2] !== undefined) steps.push({ kind: 'key', key: Number(m[2]) });
    else if (m[3] !== undefined) steps.push({ kind: 'map' });
    else steps.push({ kind: m[4] ? 'filter' : 'find', field: m[5], value: m[6] });
  }
  // sözdizimi kuralı veriden bağımsız: [*] sonrası yalnızca .alan / [N]
  const mapAt = steps.findIndex((s) => s.kind === 'map');
  if (mapAt >= 0 && steps.slice(mapAt + 1).some((s) => s.kind !== 'key'))
    throw new SyntaxError('[*] sonrası yalnızca .alan / [N] (süzgeç ya da ikinci [*] belirsiz)');
  for (const op of ops)
    if (!(op === 'len' || op === 'json' || op.startsWith('has:')))
      throw new SyntaxError(`bilinmeyen işlem: |${op}`);
  return { steps, ops };
}

export function evaluate(root, expr) {
  const { steps, ops } = parse(expr);
  let cur = root;
  let many = false; // [*] sonrası: cur = öğe dizisi, parçalar öğe başına
  for (const s of steps) {
    if (s.kind === 'key') {
      const pick = (v) => own(v, s.key);
      cur = many ? cur.map(pick) : pick(cur);
    } else if (s.kind === 'map') {
      if (!Array.isArray(cur)) return MISSING;
      many = true;
    } else {
      if (!Array.isArray(cur)) return MISSING;
      const hit = (el) => String(getPath(el, s.field)) === s.value;
      cur = s.kind === 'find' ? cur.find(hit) : cur.filter(hit);
    }
  }
  // öğelerin tümü eksikse eşleme kanıt değildir (alan adı değişti / gövde hata döndü)
  if (many && cur.length > 0 && cur.every((x) => x === undefined)) return MISSING;
  let json = false;
  for (const op of ops) {
    if (op === 'json') {
      json = true;
      continue;
    }
    if (!(Array.isArray(cur) || (op === 'len' && typeof cur === 'string'))) return MISSING;
    if (op === 'len') cur = cur.length;
    else {
      const needle = op.slice('has:'.length);
      cur = cur.some((x) => String(x) === needle);
    }
  }
  if (cur === undefined) return MISSING;
  if (json || (cur !== null && typeof cur === 'object')) return JSON.stringify(cur);
  return String(cur);
}

async function main() {
  const expr = process.argv[2];
  if (expr === undefined) {
    process.stderr.write("kullanım: json.mjs '<ifade>' < gövde.json\n");
    process.exit(2);
  }
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let root;
  try {
    root = JSON.parse(raw);
  } catch {
    process.stderr.write(`json.mjs: stdin JSON değil (${raw.slice(0, 60)})\n`);
    process.exit(2);
  }
  try {
    process.stdout.write(evaluate(root, expr));
  } catch (error) {
    process.stderr.write(`json.mjs: ${error.message}\n`);
    process.exit(2);
  }
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) await main();
