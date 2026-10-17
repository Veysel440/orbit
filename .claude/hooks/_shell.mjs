// .claude/hooks/_shell.mjs — hook'ların ortak kabuk ayrıştırıcıları (K1 architect MAJOR-1: commit-guard.mjs'ten taşındı).
// Shell'e yakın, tam shell değil: ön işleme (prepareCommand: CRLF, PowerShell here-string/backtick, heredoc), yorum,
// segment, token, önek (skipPrefix: yönlendirme, anahtar kelime, atama, sarmalayıcı) soyma, git komutu, komut adı çözümleme.
// Tüketenler: commit-guard, _indirect, _targets, _psql, _paths, _manifest, _policy (normPath), _lib (toPosix), db-guard,
// bash-nudge. Saf modül (I/O yok);
// kapı kararı vermez. Testler: _shell.test.mjs (doğrudan, tablolu) + tüketici testleri.
export const HD_MARK = "␟"; // ␟ — heredoc gövdesi işaretçisi (komut metninde geçmesi beklenmeyen, kontrol dışı karakter)
export const HD = (n) => `${HD_MARK}HD${n}${HD_MARK}`;
export const HD_RE = new RegExp(`${HD_MARK}HD(\\d+)${HD_MARK}`);
export const HD_ONLY_RE = new RegExp(`^${HD_MARK}HD\\d+${HD_MARK}$`);
/** Heredoc gövdesi / `-m` metni MESAJ olan git alt komutları (komut değildir) — tek kaynak (K1 arch7 R3). */
export const MESSAGE_GIT_SUBS = new Set(["commit", "tag", "notes"]);
/** Metindeki heredoc işaretçilerinin gövde indeksleri (sırayla). */
export const hdIndexes = (raw) => [...String(raw).matchAll(new RegExp(HD_RE.source, "g"))].map((m) => Number(m[1]));

/**
 * Heredoc gövdelerini komuttan çıkarır (yerine tek satırlık HD işaretçisi) ve satır devamını (`\⏎`) birleştirir.
 * K1 sec N1/N2: `<<` yalnızca tırnak ve yorum DIŞINDA heredoc'tur (`echo "<<EOF"`, `# <<EOF` gövde açmaz); `$(…)` içinde
 * (çift tırnaklı ikame dahil) gerçektir. Kapanış satırı GEVŞEK tanınır (baştaki boşluk, ardından `)`/`;`/`&`/`|`) — kapı
 * gövdeyi bash'ten erken bitirirse yalnızca fazladan denetler (güvenli yön). Kapanmayan heredoc metnin sonuna kadar
 * gövdedir (bash ile aynı). Gövde satırlarında devam birleştirilmez (kapanış ham satırla aranır — yine güvenli yön).
 */
export function stripHeredocs(cmd) {
  const bodies = [];
  const quoted = []; // gövde başına: ayraç tırnaklı/kaçışlı mı (tırnaksızsa bash gövdede `$(…)`/`` ` ``/`${}` açar)
  const lines = String(cmd).split("\n");
  const out = [];
  // açık bağlamlar: "'" | '"' | "$'" (ANSI-C) | "$(" | "$((" (aritmetik) | "${" | "(" | "`"
  const stack = [];
  let line = ""; // birikmekte olan mantıksal satır (devamlar birleşir)
  let pending = []; // bu mantıksal satırda açılan heredoc ayraçları (sırayla)
  for (let li = 0; li < lines.length; li++) {
    const src = lines[li];
    let comment = false;
    let continued = false;
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      const top = stack.at(-1);
      if (comment || top === "'") {
        line += c;
        if (top === "'" && c === "'") stack.pop();
        continue;
      }
      if (c === "\\") {
        if (i === src.length - 1 && li < lines.length - 1 && top !== "$'") {
          continued = true; // satır devamı: `\` ve ⏎ düşer
          break;
        }
        line += c + (src[i + 1] ?? "");
        i++;
        continue;
      }
      line += c;
      if (top === "$'") {
        if (c === "'") stack.pop();
        continue;
      }
      if (top === '"') {
        if (c === '"') stack.pop();
        else if (c === "`") stack.push("`");
        else if (c === "$" && src[i + 1] === "(") openDollarParen(src, i, stack, (s) => (line += s), (n) => (i += n));
        else if (c === "$" && src[i + 1] === "{") {
          line += "{";
          i++;
          stack.push("${");
        }
        continue;
      }
      if (top === "${") {
        if (c === "}") stack.pop();
        else if (c === "'" || c === '"') stack.push(c);
        continue;
      }
      // kod bağlamı: üst düzey, `$(…)`, `$((…))`, `(…)` ya da `` `…` `` içi
      if (c === "'" || c === '"') stack.push(c);
      else if (c === "$" && src[i + 1] === "'") {
        line += "'";
        i++;
        stack.push("$'");
      } else if (c === "$" && src[i + 1] === "(") openDollarParen(src, i, stack, (s) => (line += s), (n) => (i += n));
      else if (c === "$" && src[i + 1] === "{") {
        line += "{";
        i++;
        stack.push("${");
      } else if (c === "(") stack.push("(");
      else if (c === ")" && top === "$((" && src[i + 1] === ")") {
        line += ")";
        i++;
        stack.pop();
      } else if (c === ")" && (top === "(" || top === "$(")) stack.pop();
      else if (c === "`") {
        if (top === "`") stack.pop();
        else stack.push("`");
      } else if (c === "#" && (i === 0 || /[\s;&|()]/.test(src[i - 1]))) comment = true; // bash'ten GENİŞ (K1 db5 D5-5)
      else if (c === "<" && src[i + 1] === "<" && src[i + 2] === "<") {
        line += "<<"; // here-string: heredoc değil (K1 sec2 Y1)
        i += 2;
      } else if (c === "<" && src[i + 1] === "<" && top !== "$((") {
        // ayraç: TAM kelime, bash gibi tırnakları çözülmüş (`E"O"F` ≡ `EOF`, `EOF-1`)
        const m = /^<<(-?)[ \t]*((?:[^\s;&|<>()'"\\]|'[^']*'|"[^"]*"|\\.)+)/.exec(src.slice(i));
        if (!m) continue;
        // `$'E'` ANSI-C ayraç bash'te `E` (K1 sec3 S2); tırnaklı/kaçışlı ayraçta gövde açılmaz (F1 için `quoted`)
        const delim = m[2].startsWith("$'") ? tokenize(m[2])[0] : bashDequote(m[2]);
        line = line.slice(0, -1) + `<<${m[1]}${m[2]} ${HD(bodies.length + pending.length)}`;
        pending.push(delim);
        quoted.push(/['"\\]/.test(m[2]));
        i += m[0].length - 1;
      }
    }
    if (continued) continue;
    out.push(line);
    line = "";
    li = readBodies(lines, li, pending, out, bodies);
    pending = [];
  }
  if (line) out.push(line);
  return { text: out.join("\n"), bodies, quoted };
}

/**
 * `li` satırında açılan heredoc'ların gövdelerini sonraki HAM satırlardan sırayla okur (`bodies`'e ekler); kapanış
 * satırının kalanı (`EOF)` → `)`) komut metnine (`out`) döner. Okunan son satırın indeksini döner.
 */
function readBodies(lines, li, delims, out, bodies) {
  for (const delim of delims) {
    const end = new RegExp(`^[ \\t]*${delim.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*(?=$|[);&|])`);
    const body = [];
    while (li + 1 < lines.length && !end.test(lines[li + 1])) body.push(lines[++li]);
    if (li + 1 < lines.length) {
      const after = lines[++li].replace(end, "");
      if (after.trim()) out.push(after);
    }
    bodies.push(body.join("\n"));
  }
  return li;
}

/** `$(` ya da aritmetik `$((` bağlamını açar (ikisi de satıra yazılır). */
function openDollarParen(src, i, stack, emit, advance) {
  if (src[i + 2] === "(") {
    emit("((");
    advance(2);
    stack.push("$((");
  } else {
    emit("(");
    advance(1);
    stack.push("$(");
  }
}

/**
 * Kapıların TEK ön işleme girişi (K1 arch delta 5 MAJOR-F): CRLF → LF; PowerShell'de here-string düz tırnağa, backtick
 * kaçışı soyulur (heredoc / `\⏎` yok); bash'te heredoc gövdeleri ayrılır ve satır devamı birleşir. commit-guard, db-guard,
 * `_targets` (file-guard) ve bash-nudge aynı metni görür. Dönen: { text, bodies, quoted }.
 */
export function prepareCommand(cmd, { ps = false } = {}) {
  const c = String(cmd ?? "").replace(/\r\n?/g, "\n");
  return ps ? { text: psStripEscapes(psHereStrings(c)), bodies: [], quoted: [] } : stripHeredocs(c);
}

/** Ardından yeni kelime başlayan (kaçışsız) karakter — yorum `#`'i yalnızca bunlardan sonra (K1 sec5 R1: `\s` değil). */
export const WORD_BREAK = /[ \t\n;&|(]/;

/**
 * `i`'de yorum başlıyorsa bitiş indeksi, değilse null. `wordStart`: çağıranın kaçış/bağlam bilen kelime başı kararı
 * (bash'in yorum kümesinin ALT kümesi olmalı — fazlası komut gizler; K1 sec5 R1/R2). `#` satır sonuna kadar
 * (`untilBacktick`: bash backtick ikamesinin içinde kapanış backtick'ine kadar); PowerShell'de `<#…#>` (kapanmazsa metin
 * sonu). Tek yorum kuralı — splitSegments ve psStripEscapes kullanır (K1 sec4 N1).
 */
export function commentEnd(text, i, { ps = false, wordStart = false, untilBacktick = false } = {}) {
  if (text[i] === "#" && wordStart) {
    const nl = text.indexOf("\n", i);
    const bt = untilBacktick ? text.indexOf("`", i) : -1;
    const ends = [nl, bt].filter((x) => x >= 0);
    return ends.length ? Math.min(...ends) : text.length;
  }
  if (ps && text[i] === "<" && text[i + 1] === "#") {
    const close = text.indexOf("#>", i + 2);
    return close < 0 ? text.length : close + 2;
  }
  return null;
}

/** PowerShell kaçışı (`` ` ``) TIRNAK DIŞINDA harf/rakam önünde etkisizdir (`` g`it `` ≡ `git`) → soyulur. Çift tırnak
 * içinde özel anlamı (`` `u{…} ``, `` `n ``) korunur — oradaki kaçış çağrı operatörü denetimine takılır (K1 sec N11).
 * Yorum olduğu gibi kopyalanır (içindeki tırnak tırnak açmaz; splitSegments onu atar). Tırnak dışı kaçış ÇİFT olarak
 * işlenir — `` `" `` / `` `' `` tırnak açmaz (K1 sec6 S6-1); kelime başı splitSegments gibi durumla (`ws`) izlenir. */
export function psStripEscapes(cmd) {
  let out = "";
  let q = null;
  let ws = true;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      out += c;
      if (c === q) q = null;
      else if (q === '"' && c === "`" && i + 1 < cmd.length) out += cmd[++i];
      continue;
    }
    const end = commentEnd(cmd, i, { ps: true, wordStart: ws });
    if (end !== null) {
      out += cmd.slice(i, end);
      i = end - 1;
      continue;
    }
    if (c === "`" && i + 1 < cmd.length) {
      const n = cmd[++i];
      if (n !== "\n") out += /[A-Za-z0-9_.-]/.test(n) ? n : c + n; // backtick⏎ = satır devamı (K1 sec N2)
      if (n !== "\n") ws = false;
      continue;
    }
    if (c === "'" || c === '"') q = c;
    out += c;
    ws = WORD_BREAK.test(c);
  }
  return out;
}

/**
 * PowerShell here-string'ini (`@'⏎…⏎'@`, `@"⏎…⏎"@`; kapanış satır başında) eşdeğer düz tırnaklı dizgeye çevirir: gövdedeki
 * `'` → `''`, `"` → `` `" `` (K1 sec4 N2: gövdedeki tek kesme işareti sonraki komutları tırnağa gömüyordu). `@"` gövdesindeki
 * `$(…)` çift tırnak içinde kalır (db-guard `quotedSubstitutions` açar). Yalnızca KOD bağlamındaki `@'`/`@"` + ⏎ çevrilir —
 * yorumda ya da dizgede geçen `@'` dokunulmaz (K1 sec5 R4). Kapanmayan here-string PS'te ayrıştırma hatasıdır (olduğu gibi).
 */
export function psHereStrings(cmd) {
  const s = String(cmd);
  let out = "";
  let q = null;
  let ws = true;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      out += c;
      if (q === '"' && c === "`" && i + 1 < s.length) out += s[++i];
      else if (c === q) q = null;
      continue;
    }
    const end = commentEnd(s, i, { ps: true, wordStart: ws });
    if (end !== null) {
      out += s.slice(i, end);
      i = end - 1;
      continue;
    }
    if (c === "`" && i + 1 < s.length) {
      out += c + s[++i]; // tırnak dışı kaçış çifti atomik — `` `" `` tırnak açmaz (K1 sec6 S6-1)
      const continuation = s[i] === "\n"; // `` `⏎ `` satır devamı: sonraki satır başı ifade başıdır (K1 S8 kontrolü LOW-1)
      ws = continuation;
      escaped = !continuation;
      continue;
    }
    // here-string yalnızca İFADE BAŞINDA: kelime sonu / `= + , {` (`"a"+@'` — K1 sec7 S7-1), tür dönüşümü `[string]@'`,
    // parametre `-Value:@'`; kelimeye eklenmiş `a@'`, `a-@'`, `a.@'`, `ş@'` dizgedir (K1 sec6 S6-4 / sec8 S8-1); kaçışlı
    // önceki karakter ifade başı değildir (`` x`(@' `` — Y7-e)
    const before = s.slice(Math.max(0, i - 64), i);
    const atExpr =
      i === 0 ||
      (!escaped && (/[\s;&|(=+,{]$/.test(before) || /\[[\w.]+\]$/.test(before) || /(^|\s)-[A-Za-z]\w*:$/.test(before)));
    escaped = false;
    const open = c === "@" && atExpr ? /^@(['"])[ \t]*\n/.exec(s.slice(i, i + 256)) : null;
    const close = open ? s.indexOf(`\n${open[1]}@`, i + open[0].length - 1) : -1;
    if (open && close >= 0) {
      out += hereStringLiteral(open[1], s.slice(i + open[0].length, Math.max(close, i + open[0].length)));
      i = close + 2; // kapanış `@`
      ws = false;
      continue;
    }
    if (c === "'" || c === '"') q = c;
    out += c;
    ws = WORD_BREAK.test(c);
  }
  return out;
}

/** Here-string gövdesi → eşdeğer düz dizge: `'` → `''`; `"` → `` `" `` (var olan `` `X `` kaçışı korunur — K1 sec5 R3). */
function hereStringLiteral(q, body) {
  if (q === "'") return `'${body.replace(/'/g, "''")}'`;
  const escaped = body.replace(/`[\s\S]|"/g, (m) => (m === '"' ? '`"' : m));
  return `"${/(^|[^`])(``)*`$/.test(escaped) ? `${escaped} ` : escaped}"`; // tek sondaki backtick kapanışı kaçırmasın
}

/**
 * Komut gibi denetlenmesi gereken heredoc gövdeleri (K1 sec2 Y1): commit/tag/notes MESAJI olmayan her gövde. Ayrıştırıcı
 * bir satırı yanlışlıkla gövde sanırsa bile o satır kurallardan geçer (güvenli yön; veri gövdesinde yanlış pozitif olabilir).
 */
export function commandBodies(text, bodies) {
  const out = [];
  for (const s of splitSegments(text)) {
    const idx = hdIndexes(s.raw);
    if (!idx.length) continue;
    const g = gitCommand(tokenize(s.raw));
    if (g && MESSAGE_GIT_SUBS.has(g.sub)) continue;
    for (const n of idx) if (bodies[n]) out.push(bodies[n]);
  }
  return out;
}

/**
 * Komutu tırnak bilinciyle segmentlere böler (\n ; && || | & ( ) ` $( ayırıcı).
 * `code`: tırnak içi metin boşaltılmış hâli — komut ikamesi ($( ya da `) içeren tırnaklı
 * metin ise kod sayılıp korunur. DANGEROUS regex'leri `code` üzerinde çalışır.
 * `ps`: PowerShell — `\` kaçış değil (`"C:\out\"` tırnağı kapatır), çift tırnak içinde kaçış backtick; `$'` ve backtick
 * ayırıcı değil (K1 sec3 F2). Yorumlar (`#…`, PS `<#…#>`) segmentlere girmez (K1 sec4 N1); PS here-string'i çağıran
 * önce `psHereStrings` ile düz tırnağa çevirir.
 */
export function splitSegments(text, { ps = false } = {}) {
  const esc = ps ? "`" : "\\";
  const segs = [];
  let raw = "";
  let code = "";
  let quoted = "";
  let q = null;
  const flushQuoted = () => {
    const keep = /\$\(|`/.test(quoted) ? quoted : "";
    quoted = "";
    return keep;
  };
  const push = () => {
    if (raw.trim()) segs.push({ raw, code });
    raw = "";
    code = "";
  };
  // yorum yalnızca kaçışsız kelime başında (`ws`), `${…}` dışında (`brace`); bash backtick içinde kapanışa kadar (K1 sec5 R1)
  let ws = true;
  let brace = 0;
  let inBacktick = false;
  let opAt = -2; // son kaçışsız, tırnaksız `<`/`>` (-2: yok — i=0'da `opAt === i - 1` tutmasın) (yönlendirme işlecinin devamı `&`/`|` — K1 sec7 S7-2)
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      // çift tırnak ve ANSI-C `$'…'` içinde `\` sonraki karakteri kaçırır (`$'\''` tırnağı kapatmaz — K1 sec2 Y1)
      if ((q === '"' || q === "$'") && ch === esc && i + 1 < text.length) {
        raw += ch + text[i + 1];
        quoted += ch + text[i + 1];
        i++;
        continue;
      }
      raw += ch;
      if (ch === (q === "$'" ? "'" : q)) {
        q = null;
        code += flushQuoted() + ch;
      } else quoted += ch;
      continue;
    }
    if (!ps && ch === "$" && (text[i + 1] === "'" || text[i + 1] === "{")) {
      if (text[i + 1] === "'") q = "$'";
      else brace++;
      raw += ch + text[i + 1];
      code += ch + text[i + 1];
      ws = false;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      raw += ch;
      code += ch;
      ws = false;
      continue;
    }
    if (ch === esc && i + 1 < text.length) {
      raw += ch + text[i + 1];
      code += ch + text[i + 1];
      ws = false; // `a\ #`: kaçışlı boşluk kelimeyi bitirmez
      i++;
      continue;
    }
    // K1 sec4 N1: yorum (kelime başı `#`, PS `<#…#>`) segmente girmez — içindeki tırnak sonraki satırı yutmaz
    const end = commentEnd(text, i, { ps, wordStart: ws && brace === 0, untilBacktick: inBacktick });
    if (end !== null) {
      i = end - 1;
      continue;
    }
    if (brace > 0 && ch === "}") brace--;
    if (ch === "$" && text[i + 1] === "(") {
      push();
      ws = true;
      i++;
      continue;
    }
    const afterOp = opAt === i - 1;
    if ((ch === "&" && (afterOp || text[i + 1] === ">")) || (ch === "|" && afterOp && text[i - 1] === ">")) {
      raw += ch; // yönlendirme: 2>&1, <&0, &>, >| (K1 arch6 L / sec6 S6-7: boru ya da arka plan değil)
      code += ch;
      ws = false;
      continue;
    }
    if ((ps ? "\n;|&()" : "\n;|&()`").includes(ch)) {
      if (ch === "`") inBacktick = !inBacktick;
      push();
      // `$(x)#` ve kapanış backtick'i sonrası `#` kelimenin devamı (K1 sec6 S6-3); açılış backtick'i yeni komut başlatır
      ws = ch === ")" ? false : ch === "`" ? inBacktick : true;
      continue;
    }
    raw += ch;
    code += ch;
    ws = ch === " " || ch === "\t";
    if (ch === "<" || ch === ">") opAt = i;
  }
  if (q) code += flushQuoted(); // kapanmamış tırnak
  push();
  return segs;
}

/**
 * Çift tırnak İÇİNDEKİ komut ikamelerinin içeriği (`"$(…)"`, bash'te `` "`…`" ``) — splitSegments tırnaklı metni bölmez,
 * bu komutlar segment olarak görünmez (K1 db5 D5-2: `OUT="$(psql … -c 'DELETE …')"`). Tırnak dışındaki `$(` zaten
 * segment ayırıcıdır. İç içe ikameler çağıranın yinelemesiyle açılır. Tek tırnak ve ANSI-C `$'…'` içi taranmaz. Yorum
 * bilmez — çağıran SEGMENT (`splitSegments().raw`, yorumsuz) verir (K1 db6 D6-1: yorumdaki `'` tırnak durumunu kaydırıyordu).
 */
export function quotedSubstitutions(text, { ps = false } = {}) {
  const esc = ps ? "`" : "\\";
  const out = [];
  let q = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q === "'") {
      if (c === "'") q = null;
      continue;
    }
    if (!ps && !q && c === "$" && text[i + 1] === "'") {
      for (i += 2; i < text.length && text[i] !== "'"; i++) if (text[i] === "\\") i++; // `$'a\'b'`
      continue;
    }
    if (c === esc) {
      i++;
      continue;
    }
    if (q === '"' && c === "$" && text[i + 1] === "(") {
      const end = closingParen(text, i + 2, esc);
      out.push(text.slice(i + 2, end));
      i = end;
    } else if (q === '"' && !ps && c === "`") {
      const end = text.indexOf("`", i + 1);
      out.push(text.slice(i + 1, end < 0 ? text.length : end));
      i = end < 0 ? text.length : end;
    } else if (c === '"') q = q ? null : '"';
    else if (!q && c === "'") q = "'";
  }
  return out;
}

/**
 * Komutun ÇALIŞAN metni (K1.1): hazırlanmış metnin segmentleri (yorumsuz) + mesaj dışı heredoc gövdeleri; commit/tag/notes
 * MESAJI komut değildir → yalnızca içindeki `"$(…)"` ikameleri. Ad taraması içindir (`.orbit-gate` geçen komut) — commit
 * mesajında adı geçmek komutu engellemez.
 */
export function commandText(command, { ps = false } = {}) {
  const { text, bodies } = prepareCommand(command, { ps });
  const parts = [];
  for (const s of splitSegments(text, { ps })) {
    const g = gitCommand(tokenize(s.raw, { ps }));
    parts.push(...(g && MESSAGE_GIT_SUBS.has(g.sub) ? quotedSubstitutions(s.raw, { ps }) : [s.raw]));
  }
  return [...parts, ...commandBodies(text, bodies)].join("\n");
}

/**
 * Segmentler + çift tırnaklı ikamelerin (`"$(…)"`) iç segmentleri, iç içe 4 düzeye kadar (K1 sec6 S6-2: `echo "$(cat .env)"`,
 * `"$(git -C . commit …)"` file-guard ve commit-guard'dan gizleniyordu; db-guard kendi yinelemesini yapar).
 */
export function withSubstitutions(segs, opts = {}, depth = 0) {
  const inner = depth < 4 ? segs.flatMap((s) => quotedSubstitutions(s.raw, opts).flatMap((sub) => splitSegments(sub, opts))) : [];
  return inner.length ? [...segs, ...withSubstitutions(inner, opts, depth + 1)] : segs;
}

/**
 * `from`'dan itibaren dengeli kapanış parantezinin indeksi (iç tırnaklar atlanır); yoksa metin sonu. `esc`: kaçış karakteri
 * (bash `\`, PowerShell backtick — K1 arch7 R2: PS'te `C:\)` kapanıştır).
 */
function closingParen(text, from, esc = "\\") {
  let depth = 1;
  let q = null;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === esc && q === '"') i++;
      else if (c === q) q = null;
    } else if (c === esc) i++; // `\)` kapanış değil (K1 arch6 MINOR-O)
    else if (c === "'" || c === '"') q = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return text.length;
}

/** Tek segmenti argv'ye çevirir (tırnaklar çözülür). `ps`: PowerShell — `\` düz, çift tırnakta backtick kaçış. */
export function tokenize(raw, { ps = false } = {}) {
  const out = [];
  let cur = null;
  const add = (s) => {
    cur = (cur ?? "") + s;
  };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ps && ch === '"') {
      let s = "";
      i++;
      while (i < raw.length && raw[i] !== '"') {
        if (raw[i] === "`" && i + 1 < raw.length) i++;
        s += raw[i++];
      }
      add(s);
      continue;
    }
    if (ps && (ch === "\\" || ch === "$")) {
      add(ch);
      continue;
    }
    if (ch === "$" && raw[i + 1] === "'") {
      // ANSI-C: `\x` kaçışı (`\n`, `\t`, `\'`…) çözülür
      let s = "";
      i += 2;
      while (i < raw.length && raw[i] !== "'") {
        if (raw[i] === "\\" && i + 1 < raw.length) {
          const n = raw[++i];
          s += n === "n" ? "\n" : n === "t" ? "\t" : n;
        } else s += raw[i];
        i++;
      }
      add(s);
      continue;
    }
    if (ch === "'") {
      let j = raw.indexOf("'", i + 1);
      if (j < 0) j = raw.length;
      add(raw.slice(i + 1, j));
      i = j;
      continue;
    }
    if (ch === '"') {
      let s = "";
      i++;
      while (i < raw.length && raw[i] !== '"') {
        if (
          raw[i] === "\\" &&
          i + 1 < raw.length &&
          '"\\$`'.includes(raw[i + 1])
        ) {
          s += raw[i + 1];
          i += 2;
        } else s += raw[i++];
      }
      add(s);
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length) {
      // Shell'e özel karakter kaçışı çözülür; `apps\api\.env` gibi Windows yolu ise ters bölü korunur
      // (bash'te böyle bir yol zaten çalışmaz; kapı için fail-closed yorum).
      const n = raw[i + 1];
      add(/[\s"'$`\\;&|()<>*?[\]#~=%{}!^]/.test(n) ? n : "\\" + n);
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur !== null) out.push(cur);
      cur = null;
      continue;
    }
    add(ch);
  }
  if (cur !== null) out.push(cur);
  return out;
}

/**
 * Komut adı normalleştirme (tek kaynak, K1 arch m2): yol ve `.exe`/`.cmd` soyulur, küçük harf (Git Bash NTFS'te komut
 * adını harf duyarsız bulur: `ENV`, `/usr/bin/env` ≡ `env`).
 */
export const cmdName = (word) =>
  String(word ?? "")
    .split(/[\\/]/)
    .pop()
    .toLowerCase()
    .replace(/\.(exe|cmd)$/, "");

export const GIT_GLOBAL_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--super-prefix",
  "--config-env",
]);

// Sarmalayıcı → kendi seçenekleri (değer alan / bayrak; `positional`: seçeneklerden sonra komuttan önceki argüman sayısı).
// Liste dışı seçenek `unknown` (çağıran fail-closed): değer alıp almadığı bilinmez, komut adı kayabilir (K1 arch delta 4
// MAJOR-A: `nice -n 5 git commit` commit kapısını atlıyordu). Kısa değer bitişik de olabilir (`-n5`, `-oL`, `-uA`).
const WRAPPER_OPTS = {
  timeout: { value: ["-k", "--kill-after", "-s", "--signal"], flag: ["--foreground", "--preserve-status", "-v", "--verbose"], positional: 1 },
  stdbuf: { value: ["-i", "--input", "-o", "--output", "-e", "--error"], flag: [] },
  command: { value: [], flag: ["-p", "-v", "-V"] },
  builtin: { value: [], flag: [] },
  noglob: { value: [], flag: [] },
  nohup: { value: [], flag: [] },
  exec: { value: ["-a"], flag: ["-c", "-l"] },
  env: {
    value: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"],
    flag: ["-i", "--ignore-environment", "-", "-0", "--null", "-v", "--debug"],
  },
  nice: { value: ["-n", "--adjustment"], flag: [] },
  time: { value: ["-f", "--format", "-o", "--output"], flag: ["-p", "-v", "--verbose", "--portability", "-a", "--append", "-q", "--quiet"] },
  sudo: {
    value: ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from", "-D", "--chdir", "-r", "--role", "-t", "--type", "-U", "--other-user", "-T", "--command-timeout"],
    flag: ["-E", "--preserve-env", "-H", "--set-home", "-i", "--login", "-n", "--non-interactive", "-s", "--shell", "-k", "-K", "-b", "-S", "--stdin", "-P", "-A"],
  },
  doas: { value: ["-u", "-C"], flag: ["-n", "-s", "-L"] },
};

/** Komut sarmalayıcıları (WRAPPER_OPTS'tan türetilir — tek kaynak). */
export const WRAPPERS = new Set(Object.keys(WRAPPER_OPTS));

export const SHELLS = new Set(["sh", "bash", "ash", "dash", "zsh", "ksh"]);
// Arkasındaki komutu kesin ÇALIŞTIRAN başlatıcılar (seçenekleri kapıca çözülmez) — `launcherClass` "certain"
export const LAUNCHERS = new Set([
  ...SHELLS, ...WRAPPERS, "su", "runuser", "winpty", "docker", "docker-compose", "podman", "kubectl", "ssh", "xargs",
  "setsid", "flock", "chroot", "script", "unbuffer", "ionice", "chrt", "taskset", "watch", "parallel",
]);
const EXEC_HEADS = new Set([
  "eval", "source", ".", "pwsh", "powershell", "cmd", "iex", "invoke-expression", "invoke-command", "icm",
  "start-process", "saps", "npx", "bunx",
  // K1 sec7 S7-4: Windows / konteyner / izleme başlatıcıları
  "wsl", "start", "trap", "gosu", "su-exec", "nsenter", "runas", "nerdctl", "strace", "busybox",
]);
const PKG_RUNNERS = new Set(["pnpm", "npm", "yarn", "bun"]);
// paket yöneticisinin değer alan global seçenekleri (`npm --prefix x exec …`, `pnpm --filter x exec …`)
const RUNNER_VALUE_OPTS = new Set(["--prefix", "-C", "--dir", "--filter", "-F", "--workspace", "-w", "--cwd"]);

/** Paket yöneticisinin seçeneklerden sonraki ilk konumsal argümanı `exec|dlx|x` mi (K1 sec7 S7-4)? */
function runnerExec(toks, i) {
  for (let k = i + 1; k < toks.length; k++) {
    if (RUNNER_VALUE_OPTS.has(toks[k])) k++;
    else if (!toks[k].startsWith("-")) return /^(exec|dlx|x)$/.test(toks[k]);
  }
  return false;
}

/**
 * Baş komutun (skipPrefix sonrası `toks[i]`) başlatıcı sınıfı — tek kaynak (K1 arch7 R1):
 *   null      — baş yok (yalnızca atama/yönlendirme)
 *   "mention" — adı yalnızca metin olarak geçirir (MENTION_ONLY; `git` dahil)
 *   "certain" — arkasındaki metni kesin çalıştırır (LAUNCHERS, EXEC_HEADS, `pnpm exec|dlx|x` …)
 *   "other"   — bilinmeyen baş (`gh`, `node`, `pnpm test` …)
 * Kararı tüketici verir: db-guard psql/pg_* için certain → engel, other → onay; commit-guard git YAZMA alt komutu için
 * certain + other → engel (somut `git <yazma>` kelime dizisi, yanlış pozitif dar).
 */
export function launcherClass(toks, i, { ps = false } = {}) {
  if (toks[i] === undefined) return null;
  const head = cmdName(toks[i]);
  // PowerShell'de `select` = Select-Object (`{ … }` betik bloğunu çalıştırır) — bash anahtar kelimeleri orada metin
  // geçiren değildir (K1 sec8 S8-2)
  if (MENTION_ONLY.has(head) && !(ps && BASH_LIST_HEADS.has(head))) return "mention";
  const runner = PKG_RUNNERS.has(head) && runnerExec(toks, i);
  return LAUNCHERS.has(head) || EXEC_HEADS.has(head) || runner ? "certain" : "other";
}

// Bir komut ADINI yalnızca metin olarak geçirebilen (çalıştırmayan) baş komutlar (K1 db5 D5-4, arch delta 6 MAJOR-L)
export const MENTION_ONLY = new Set([
  "echo", "printf", "which", "where", "whereis", "type", "git", "rg", "grep", "cat", "ls", "man", "test", "[", "[[", "true",
  "export", "local", "declare", "readonly", "typeset", // atama: ikame ayrıca ayrıştırılır (K1 db6 D6-3)
  "for", "case", "select", // bash liste/desen: `for t in psql pg_dump` çalıştırmaz (K1 db7 Y5) — yalnızca bash'te
  "write-output", "write-host", "get-command", "gcm", "get-help", "select-string",
]);
// PowerShell'de metin geçiren SAYILMAYANLAR: `select`/`where` = Select-Object/Where-Object betik bloğu çalıştırır; `for`/`case`
// bash'e özgü (K1 sec8 S8-2)
const BASH_LIST_HEADS = new Set(["for", "case", "select", "where"]);

// Komut konumundaki kabuk anahtar kelimeleri (tırnaksız ham kelime; `;`/`\n` segment ayırıcısından sonra gelirler).
// `function <ad>` adıyla birlikte atlanır; `time` sarmalayıcı tablosunda.
export const SHELL_KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "coproc"]);

// Yönlendirme dilbilgisi (tek kaynak — skipPrefix, stripRedirections; K1 arch delta 6 MAJOR-L/MINOR-N): `[n|{ad}]` +
// `<` `<<` `<<<` `>` `>>` `&>` `&>>` `>&` `>|` `<>`. REDIR_OP: işleç tek başına (hedef sonraki kelime; `>&2`, `2>&-` hedefsiz
// — grup 3); REDIR_JOINED: hedef bitişik (`2>/dev/null`, `{fd}>f`, `<x.sql`).
const REDIR_HEAD = String.raw`^(\d*|\{\w+\})(<{1,3}|>{1,2}|&>>?|>&|<&|>\||<>)`; // `<&` K1 sec6 S6-7
export const REDIR_OP = new RegExp(`${REDIR_HEAD}(&\\d+|-)?$`);
export const REDIR_JOINED = new RegExp(`${REDIR_HEAD}\\S+`);

/**
 * Baş öneki tek kaynaktan atlar (K1 arch delta 4 MAJOR-A / delta 5 MAJOR-E — stripPrefix, gitCommand, `_indirect.headOf`,
 * `_psql`, bash-nudge, `_targets`): yönlendirmeler, kabuk anahtar kelimeleri, env atamaları, sarmalayıcılar (+ kendi
 * seçenekleri ve konumsal argümanları). `decode`: ham kelimeyi çözer (tırnaklı hâl için).
 * Dönen: { i (komutun indeksi), ops (sırayla: {set}|{unset}|{clear}|{chdir} env/dizin işlemleri, {describe} = `command -v`
 * komutu çalıştırmaz), wrappers: [{ name, at }],
 * redirs (önekteki yönlendirme kelimeleri, hedefleriyle), unknown (ilk tanınmayan sarmalayıcı seçeneği) }.
 */
export function skipPrefix(words, i = 0, { decode = (w) => w } = {}) {
  const ops = [];
  const wrappers = [];
  const redirs = [];
  let unknown = null;
  for (;;) {
    const w = words[i];
    if (w === undefined) break;
    const op = REDIR_OP.exec(w);
    if (op) {
      const n = op[3] ? 1 : 2;
      redirs.push(...words.slice(i, i + n));
      i += n;
      continue;
    }
    if (REDIR_JOINED.test(w) || HD_ONLY_RE.test(w)) {
      redirs.push(w);
      i++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(w)) {
      ops.push({ set: decode(w) }); // `A=1`, `A+=1`, `A[0]=x`
      i++;
      continue;
    }
    if (SHELL_KEYWORDS.has(w) || w === "function") {
      i += w === "function" ? 2 : 1; // K1 sec4 N3: `then git commit …` — anahtar kelime komut değil
      continue;
    }
    const name = cmdName(decode(w));
    const spec = WRAPPER_OPTS[name];
    if (!spec) break;
    wrappers.push({ name, at: i });
    i = wrapperArgs(words, i + 1, name, spec, decode, ops, (o) => (unknown ??= `${name} ${o}`));
  }
  // türetilmiş bayraklar tek yerde (K1 arch8 G2): `env -S` komut dizgesi, `command -v` çalıştırmaz
  const split = ops.some((o) => o.split !== undefined);
  const describe = ops.some((o) => o.describe);
  return { i, ops, wrappers, redirs, unknown, split, describe };
}

/** Sarmalayıcının seçenekleri + konumsal argümanları; komutun indeksini döner. env işlemleri `ops`'a yazılır. */
function wrapperArgs(words, i, name, spec, decode, ops, onUnknown) {
  while (i < words.length && /^-/.test(words[i])) {
    const o = decode(words[i]);
    if (o === "--") return i + 1 + (spec.positional ?? 0);
    const eq = o.startsWith("--") ? o.indexOf("=") : -1;
    const n = eq > 0 ? o.slice(0, eq) : o;
    const joined = !o.startsWith("--") && o.length > 2 && spec.value.includes(o.slice(0, 2)) ? o.slice(0, 2) : null;
    if (spec.value.includes(n) || joined) {
      const v = joined ? o.slice(2) : eq > 0 ? o.slice(eq + 1) : decode(words[i + 1] ?? "");
      if (name === "env" && ["-u", "--unset"].includes(joined ?? n)) ops.push({ unset: v });
      if (name === "env" && ["-S", "--split-string"].includes(joined ?? n)) ops.push({ split: v }); // komut dizgesi
      // K1 sec5 R5: `env -C` / `sudo -D` = `cd` (göreli hedef ve git -C eşdeğeri çözülemez)
      if ((name === "env" && ["-C", "--chdir"].includes(joined ?? n)) || (name === "sudo" && ["-D", "--chdir"].includes(joined ?? n)))
        ops.push({ chdir: v });
      i += joined || eq > 0 ? 1 : 2;
    } else if (spec.flag.includes(n) || (name === "nice" && /^-\d+$/.test(n))) {
      if (name === "env" && (n === "-i" || n === "--ignore-environment" || n === "-")) ops.push({ clear: true });
      if (name === "command" && (n === "-v" || n === "-V")) ops.push({ describe: true }); // komutu çalıştırmaz, yolunu yazar
      i++;
    } else {
      onUnknown(o);
      i++;
    }
  }
  return i + (spec.positional ?? 0);
}

/** Env atamalarını, yönlendirmeleri ve sarmalayıcıları (kendi seçenekleriyle) soyar. */
export function stripPrefix(tokens) {
  return tokens.slice(skipPrefix(tokens).i);
}

/** Yönlendirme (`> f`, `2>&1`, `>/dev/null`) ve heredoc (`<<EOF` + gövde işaretçisi) token'larını atar. */
export function stripRedirections(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const op = REDIR_OP.exec(t);
    if (op) {
      if (!op[3]) i++; // hedef ayrı token
      continue;
    }
    if (REDIR_JOINED.test(t) || HD_ONLY_RE.test(t)) continue;
    out.push(t);
  }
  return out;
}

/**
 * Segment bir git komutuysa { sub, subIndex, args, chdirs, configs, redirect } döner; değilse null.
 * `chdirs`: sırayla uygulanan `-C` yolları; `configs`: global `-c <anahtar>=<değer>` değerleri (K1 M1, ayrı ya da
 * bitişik `-ckey=v`); `redirect`: `--git-dir`/`--work-tree` verildi (hedef index belirsiz); `subIndex`: alt komutun
 * önek/yönlendirme soyulmuş token dizisindeki yeri. `stripped`: çağıran önek/yönlendirmeyi zaten soydu (ham kelimelerle
 * hizalı kalmak için; çözülmüş `">"` yeniden yönlendirme sayılmaz).
 */
export function gitCommand(tokens, { stripped = false } = {}) {
  const t = stripped ? tokens : stripRedirections(stripPrefix(tokens));
  if (!t.length || !/^(.*[\\/])?git(\.exe)?$/i.test(t[0])) return null;
  const chdirs = [];
  const configs = [];
  let redirect = false;
  let i = 1;
  while (i < t.length) {
    const a = t[i];
    if (GIT_GLOBAL_WITH_VALUE.has(a)) {
      if (a === "-C") chdirs.push(t[i + 1] ?? "");
      if (a === "-c") configs.push(t[i + 1] ?? "");
      if (a === "--git-dir" || a === "--work-tree") redirect = true;
      i += 2;
      continue;
    }
    if (/^(--git-dir|--work-tree)=/.test(a)) redirect = true;
    if (/^-C.+/.test(a)) chdirs.push(a.slice(2));
    if (/^-c.+/.test(a)) configs.push(a.slice(2));
    if (
      /^(--git-dir|--work-tree|--namespace|--exec-path|--config-env)=/.test(
        a,
      ) ||
      /^-[Cc].+/.test(a) ||
      /^--?[a-zA-Z]/.test(a) // K1 sec N3: büyük harfli global seçenek (`-P`) de seçenek — alt komut sanılmaz
    ) {
      i++;
      continue;
    }
    break;
  }
  if (i >= t.length) return null;
  return { sub: t[i].toLowerCase(), subIndex: i, args: t.slice(i + 1), chdirs, configs, redirect };
}

const CD_RE = /^(cd|chdir|pushd|popd|set-location|sl|push-location|pop-location)$/i;

/** Segment çalışma dizinini değiştiriyor mu (`cd`, `pushd`, `Set-Location` …)? */
export const isChdir = (tokens) => CD_RE.test(stripPrefix(tokens)[0] ?? "") || chdirPrefix(tokens);

/** Önekte dizin değiştiren sarmalayıcı var mı (`env -C x …`, `sudo -D x …` — K1 sec5 R5)? */
export const chdirPrefix = (tokens) => skipPrefix(tokens).ops.some((o) => o.chdir !== undefined);

/** `\` → `/` (Windows yolu karşılaştırma/glob için). */
export const toPosix = (p) => String(p).replace(/\\/g, "/");

export const normPath = (p) =>
  String(p)
    .replace(/^["']|["']$/g, "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");

/**
 * BG-85: Git Bash'in `/c/Users/...` yolunu Windows'ta `C:/Users/...` yapar (git.exe ve node `resolve` bunu anlamaz).
 * Yalnızca TEK harfli sürücü deseni: `/tmp`, `/cc/x`, `//server/x` dokunulmadan kalır (fail-closed yorumlanır).
 */
export function toNativePath(p, platform = process.platform) {
  const s = String(p);
  if (platform !== "win32") return s;
  const m = /^\/([a-zA-Z])(\/|$)/.exec(s);
  return m ? `${m[1].toUpperCase()}:/${s.slice(m[0].length)}` : s;
}

/** Segmenti ham kelimelere böler (tırnaklar ve kaçışlar KORUNUR). `ps`: kaçış karakteri backtick. */
export function rawWords(raw, { ps = false } = {}) {
  const esc = ps ? "`" : "\\";
  const out = [];
  let cur = "";
  let has = false;
  let q = null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (q) {
      cur += c;
      if (q === '"' && c === esc && i + 1 < raw.length) cur += raw[++i];
      else if (c === q) q = null;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      cur += c;
      has = true;
      continue;
    }
    if (c === esc && i + 1 < raw.length) {
      cur += c + raw[++i];
      has = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (has) out.push(cur);
      cur = "";
      has = false;
      continue;
    }
    cur += c;
    has = true;
  }
  if (has) out.push(cur);
  return out;
}

/** Bash'in komut adına yaptığı gibi: tırnaklar kalkar, `\x` → `x`. `ps`: `\` düz, kaçış backtick. */
export function bashDequote(w, { ps = false } = {}) {
  let out = "";
  let q = null;
  for (let i = 0; i < w.length; i++) {
    const c = w[i];
    if (q) {
      if (c === q) q = null;
      else if (ps && q === '"' && c === "`" && i + 1 < w.length) out += w[++i];
      else if (!ps && q === '"' && c === "\\" && i + 1 < w.length && '"\\$`'.includes(w[i + 1])) out += w[++i];
      else out += c;
      continue;
    }
    if (c === "'" || c === '"') q = c;
    else if (c === (ps ? "`" : "\\") && i + 1 < w.length) out += w[++i];
    else out += c;
  }
  return out;
}
