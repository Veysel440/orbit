#!/usr/bin/env node
// .claude/hooks/commit-guard.mjs — PreToolUse(Bash|PowerShell) kapısı.
//
// Her shell komutunu ÇALIŞMADAN ÖNCE denetler:
//   1. DANGEROUS katı — tüm komut metni: push, reset --hard, db:reset, docker down -v,
//      rm -r, pnpm exec/dlx, node -e, kimlik override… (settings.json deny'ının göremediği
//      biçimler: `pnpm exec git push`, `git -C . push`, `docker compose -f x down -v`).
//   2. `git add`   — hassas dosya (basename regex'i), etkileşimli bayrak; adaylar `git add --dry-run`'dan.
//   3. `git commit` — yasak bayraklar (-a/-i/-o/pathspec/--amend/--no-verify/--author/-C/--fixup/--trailer…),
//      kimlik (git var GIT_AUTHOR_IDENT), stage'de hassas dosya, eklenen satırlarda secret,
//      Conventional Commits mesaj lint'i (heredoc, -F, -m varyantları).
//   4. `git add` + `git commit` aynı çağrıda → engelle (iki ayrı çağrı).
//   5. Hedef repo (BG-43): hook girdisi `cwd` + sırayla `git -C` yolları; add/commit ile aynı çağrıda `cd` ya da
//      `--git-dir`/`--work-tree`/`GIT_DIR`/`GIT_INDEX_FILE` → engelle (index çözülemez; `git -C <dizin>` kullan).
//
// Fail-closed: config yoksa, hook girdisi JSON değilse, git çıktısı okunamazsa (maxBuffer dahil)
// ya da beklenmeyen iç hata olursa exit 2. exit 0 = geç, exit 2 = engelle (stderr ana ajana gösterilir).
// Kural listeleri: .claude/hooks/commit-guard.config.json · Testler: commit-guard.test.mjs (node --test)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const CONFIG_URL = new URL(
  "./commit-guard.config.json",
  import.meta.url,
);
const MAX_BUFFER = 64 * 1024 * 1024;
const HD_MARK = "␟"; // ␟ — heredoc gövdesi işaretçisi (komut metninde geçmesi beklenmeyen, kontrol dışı karakter)
const HD = (n) => `${HD_MARK}HD${n}${HD_MARK}`;
const HD_RE = new RegExp(`${HD_MARK}HD(\\d+)${HD_MARK}`);
const HD_ONLY_RE = new RegExp(`^${HD_MARK}HD\\d+${HD_MARK}$`);
const IS_WIN = process.platform === "win32";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lower = (s) => String(s).toLowerCase();

export function compileConfig(j) {
  const rx = (p, f) => new RegExp(p, f ?? "");
  return {
    allowedEmails: (j.allowedEmails ?? []).map(lower),
    blockedDomains: (j.blockedDomains ?? []).map(lower),
    botAddress: j.botAddressPattern ? rx(j.botAddressPattern, "i") : null,
    subjectMax: j.subjectMax ?? 60,
    bodyMax: j.bodyMax ?? 72,
    types: j.types ?? [
      "feat",
      "fix",
      "refactor",
      "perf",
      "test",
      "docs",
      "chore",
      "build",
      "ci",
    ],
    forbiddenPaths: (j.forbiddenPaths ?? []).map((p) => rx(p, "i")),
    exemptPaths: (j.exemptPaths ?? []).map((p) => rx(p, "i")),
    placeholderValues: (j.placeholderValues ?? []).map(lower),
    exemptValuePrefixes: (j.exemptValuePrefixes ?? []).map(lower),
    secretPatterns: (j.secretPatterns ?? []).map((s) => ({
      re: rx(s.pattern, (s.flags ?? "").replace("g", "") + "g"), // satırdaki TÜM eşleşmeler (matchAll)
      label: s.label,
      valueGroup: s.valueGroup ?? 0,
    })),
    dangerousCommands: (j.dangerousCommands ?? []).map((d) => ({
      re: rx(d.pattern, d.flags),
      label: d.label,
    })),
  };
}

export function loadConfig(url = CONFIG_URL) {
  if (!existsSync(url)) throw new Error(`config yok: ${fileURLToPath(url)}`);
  return compileConfig(JSON.parse(readFileSync(url, "utf8")));
}

// ---------------------------------------------------------------------------
// Komut ayrıştırma (shell'e yakın, tam shell değil)
// ---------------------------------------------------------------------------
/** Heredoc gövdelerini komuttan çıkarır; yerine tek satırlık HD işaretçisi koyar. */
export function stripHeredocs(cmd) {
  const bodies = [];
  const re =
    /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1([^\n]*)\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|\)|;|&|\||$)/g;
  const text = cmd.replace(re, (_m, q, delim, rest, body) => {
    bodies.push(body);
    return `<<${q}${delim}${q} ${HD(bodies.length - 1)}${rest}`;
  });
  return { text, bodies };
}

/**
 * Komutu tırnak bilinciyle segmentlere böler (\n ; && || | & ( ) ` $( ayırıcı).
 * `code`: tırnak içi metin boşaltılmış hâli — komut ikamesi ($( ya da `) içeren tırnaklı
 * metin ise kod sayılıp korunur. DANGEROUS regex'leri `code` üzerinde çalışır.
 */
export function splitSegments(text) {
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
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (q === '"' && ch === "\\" && i + 1 < text.length) {
        raw += ch + text[i + 1];
        quoted += ch + text[i + 1];
        i++;
        continue;
      }
      raw += ch;
      if (ch === q) {
        q = null;
        code += flushQuoted() + ch;
      } else quoted += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      raw += ch;
      code += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      raw += ch + text[i + 1];
      code += ch + text[i + 1];
      i++;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      push();
      i++;
      continue;
    }
    if (ch === "&" && (text[i - 1] === ">" || text[i + 1] === ">")) {
      raw += ch; // yönlendirme: 2>&1, &>
      code += ch;
      continue;
    }
    if ("\n;|&()`".includes(ch)) {
      push();
      continue;
    }
    raw += ch;
    code += ch;
  }
  if (q) code += flushQuoted(); // kapanmamış tırnak
  push();
  return segs;
}

/** Tek segmenti argv'ye çevirir (tırnaklar çözülür). */
export function tokenize(raw) {
  const out = [];
  let cur = null;
  const add = (s) => {
    cur = (cur ?? "") + s;
  };
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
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

const WRAPPERS = new Set([
  "command",
  "builtin",
  "exec",
  "env",
  "nice",
  "time",
  "nohup",
  "sudo",
  "doas",
  "noglob",
]);
const GIT_GLOBAL_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--super-prefix",
  "--config-env",
]);

/** Env atamalarını ve sarmalayıcıları soyar. */
export function stripPrefix(tokens) {
  const t = [...tokens];
  for (;;) {
    if (!t.length) break;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0])) {
      t.shift();
      continue;
    }
    if (WRAPPERS.has(t[0])) {
      t.shift();
      if (t[0] === "--") t.shift();
      continue;
    }
    if (t[0] === "timeout") {
      t.shift();
      if (/^-/.test(t[0] ?? "")) t.shift();
      t.shift();
      continue;
    }
    break;
  }
  return t;
}

/** Yönlendirme (`> f`, `2>&1`, `>/dev/null`) ve heredoc (`<<EOF` + gövde işaretçisi) token'larını atar. */
export function stripRedirections(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (/^(\d*[<>]{1,3}|&>|>&)(&\d+)?$/.test(t)) {
      if (!/&\d+$/.test(t)) i++; // hedef ayrı token
      continue;
    }
    if (/^(\d*[<>]{1,3}|&>)\S+/.test(t) || HD_ONLY_RE.test(t)) continue;
    out.push(t);
  }
  return out;
}

/**
 * Segment bir git komutuysa { sub, args, chdirs, redirect } döner; değilse null.
 * `chdirs`: sırayla uygulanan `-C` yolları; `redirect`: `--git-dir`/`--work-tree` verildi (hedef index belirsiz).
 */
export function gitCommand(tokens) {
  const t = stripRedirections(stripPrefix(tokens));
  if (!t.length || !/^(.*[\\/])?git(\.exe)?$/i.test(t[0])) return null;
  const chdirs = [];
  let redirect = false;
  let i = 1;
  while (i < t.length) {
    const a = t[i];
    if (GIT_GLOBAL_WITH_VALUE.has(a)) {
      if (a === "-C") chdirs.push(t[i + 1] ?? "");
      if (a === "--git-dir" || a === "--work-tree") redirect = true;
      i += 2;
      continue;
    }
    if (/^(--git-dir|--work-tree)=/.test(a)) redirect = true;
    if (/^-C.+/.test(a)) chdirs.push(a.slice(2));
    if (
      /^(--git-dir|--work-tree|--namespace|--exec-path|--config-env)=/.test(
        a,
      ) ||
      /^-[Cc].+/.test(a) ||
      /^--?[a-z]/.test(a)
    ) {
      i++;
      continue;
    }
    break;
  }
  if (i >= t.length) return null;
  return { sub: t[i].toLowerCase(), args: t.slice(i + 1), chdirs, redirect };
}

const CD_RE = /^(cd|chdir|pushd|popd|set-location|sl|push-location|pop-location)$/i;

/** Segment çalışma dizinini değiştiriyor mu (`cd`, `pushd`, `Set-Location` …)? */
export const isChdir = (tokens) => CD_RE.test(stripPrefix(tokens)[0] ?? "");

// ---------------------------------------------------------------------------
// Yol / secret yardımcıları
// ---------------------------------------------------------------------------
export const normPath = (p) =>
  String(p)
    .replace(/^["']|["']$/g, "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");

export function isForbiddenPath(p, cfg) {
  const base = normPath(p).split("/").filter(Boolean).pop() ?? "";
  if (!base) return false;
  return (
    cfg.forbiddenPaths.some((re) => re.test(base)) &&
    !cfg.exemptPaths.some((re) => re.test(base))
  );
}

/** Muafiyet yalnızca yakalanan DEĞERE bakar: yer tutucu içerir ya da muaf önekle (process.env.) başlar. */
const isPlaceholder = (val, cfg) => {
  const v = lower(val);
  return (
    cfg.placeholderValues.some((p) => v.includes(p)) ||
    cfg.exemptValuePrefixes.some((p) => v.startsWith(p))
  );
};

/** Eklenen (+) satırlarda secret arar; satır başına tek bulgu, satırdaki TÜM eşleşmeler maskelenir. */
export function scanAddedLines(lines, cfg) {
  const problems = [];
  for (const l of lines) {
    const labels = [];
    let masked = l;
    for (const s of cfg.secretPatterns) {
      for (const m of l.matchAll(s.re)) {
        const val = s.valueGroup ? m[s.valueGroup] : null;
        if (val && isPlaceholder(val, cfg)) continue;
        if (!labels.includes(s.label)) labels.push(s.label);
        masked = masked.split(m[0]).join(`${m[0].slice(0, 6)}…***`);
      }
    }
    if (labels.length) problems.push(`Olası ${labels.join(" + ")}: ${masked.length > 90 ? masked.slice(0, 90) + "…" : masked}`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// git add
// ---------------------------------------------------------------------------
export function checkAdd(args, cfg, io, dir) {
  const problems = [];
  for (const a of args) {
    if (
      ["--patch", "--interactive", "--edit"].includes(a) ||
      (/^-[a-zA-Z]+$/.test(a) && /[pie]/.test(a.slice(1)))
    )
      problems.push(
        `\`git add ${a}\` etkileşimli — Bash'te çalışmaz; dosyaları açık listeyle ekle.`,
      );
  }
  for (const a of args)
    if (!a.startsWith("-") && isForbiddenPath(a, cfg))
      problems.push(
        `Hassas dosya stage edilmek üzere: ${a} — .gitignore'a ekle, komuttan çıkar.`,
      );
  if (problems.length) return problems;

  const dry = io.git(["add", "--dry-run", ...args], dir);
  if (dry === null)
    return [
      "`git add --dry-run` başarısız (pathspec eşleşmedi, dosya ignore'da ya da git hatası) — komutun kendisi de başarısız olurdu; kapı fail-closed.",
    ];
  const seen = new Set();
  for (const line of dry.split("\n")) {
    const m = /^add ['"](.+)['"]\s*$/.exec(line.trim());
    if (!m) continue;
    const p = normPath(m[1]);
    if (!seen.has(p) && isForbiddenPath(p, cfg)) {
      seen.add(p);
      problems.push(
        `Hassas dosya stage edilmek üzere: ${p} — .gitignore'a ekle, komuttan çıkar.`,
      );
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// git commit
// ---------------------------------------------------------------------------
const COMMIT_FORBIDDEN_LONG = {
  "--amend": "`--amend` yasak: yeni commit at.",
  "--no-verify": "`--no-verify` yasak.",
  "--all":
    "`-a/--all` yasak: dosyaları `git add <dosya>` ile stage et; kapı yalnızca stage'i tarar.",
  "--include": "`-i/--include` yasak: önce `git add`.",
  "--only": "`-o/--only` yasak: önce `git add`.",
  "--interactive": "`--interactive` etkileşimli — Bash'te çalışmaz.",
  "--patch": "`-p/--patch` etkileşimli — Bash'te çalışmaz.",
  "--edit": "`-e/--edit` editör açar — Bash'te takılır.",
  "--reuse-message":
    "`-C/--reuse-message` yasak: mesajı -m ya da heredoc ile yaz.",
  "--reedit-message":
    "`-c/--reedit-message` yasak: mesajı -m ya da heredoc ile yaz.",
  "--fixup": "`--fixup` yasak (rebase gerektirir).",
  "--squash": "`--squash` yasak (rebase gerektirir).",
  "--template": "`-t/--template` yasak: mesajı -m ya da heredoc ile yaz.",
  "--trailer":
    "`--trailer` yasak: trailer'ı mesaj gövdesine yaz (Co-authored-by zaten yasak).",
  "--author": "`--author` yasak: commit kullanıcının kendi kimliğiyle atılır.",
  "--pathspec-from-file": "`--pathspec-from-file` yasak: önce `git add`.",
};
const COMMIT_FORBIDDEN_SHORT = {
  a: COMMIT_FORBIDDEN_LONG["--all"],
  i: COMMIT_FORBIDDEN_LONG["--include"],
  o: COMMIT_FORBIDDEN_LONG["--only"],
  n: COMMIT_FORBIDDEN_LONG["--no-verify"],
  p: COMMIT_FORBIDDEN_LONG["--patch"],
  e: COMMIT_FORBIDDEN_LONG["--edit"],
  C: COMMIT_FORBIDDEN_LONG["--reuse-message"],
  c: COMMIT_FORBIDDEN_LONG["--reedit-message"],
  t: COMMIT_FORBIDDEN_LONG["--template"],
};
const COMMIT_LONG_WITH_VALUE = new Set([
  "--message",
  "--file",
  "--reuse-message",
  "--reedit-message",
  "--template",
  "--author",
  "--date",
  "--trailer",
  "--cleanup",
  "--fixup",
  "--squash",
  "--pathspec-from-file",
  "--untracked-files",
]);

/** Commit argümanlarını çözer: { problems, msgParts, file, positional }. */
export function parseCommitArgs(args) {
  const problems = [];
  const msgParts = [];
  const positional = [];
  let file = null;
  const seen = new Set();
  const forbid = (key, text) => {
    if (!seen.has(key)) {
      seen.add(key);
      problems.push(text);
    }
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      const inline = eq < 0 ? null : a.slice(eq + 1);
      if (COMMIT_FORBIDDEN_LONG[name])
        forbid(name, COMMIT_FORBIDDEN_LONG[name]);
      let value = inline;
      if (COMMIT_LONG_WITH_VALUE.has(name) && inline === null)
        value = args[++i] ?? "";
      if (name === "--message") msgParts.push(value ?? "");
      if (name === "--file") file = value ?? "";
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let k = 1; k < a.length; k++) {
        const f = a[k];
        if (COMMIT_FORBIDDEN_SHORT[f]) forbid(f, COMMIT_FORBIDDEN_SHORT[f]);
        if ("mFCct".includes(f)) {
          const attached = a.slice(k + 1);
          const v = attached !== "" ? attached : (args[++i] ?? "");
          if (f === "m") msgParts.push(v);
          if (f === "F") file = v;
          break;
        }
        if (f === "u" || f === "S") break; // -u[mode], -S[keyid]: isteğe bağlı bitişik değer
      }
      continue;
    }
    positional.push(a);
  }
  if (positional.length)
    problems.push(
      `Pathspec/konumsal argüman yasak (${positional.join(" ")}): önce \`git add <dosya>\`, sonra argümansız commit.`,
    );
  return { problems, msgParts, file, positional };
}

function substituteHeredoc(part, bodies) {
  const m = HD_RE.exec(part);
  return m ? (bodies[Number(m[1])] ?? "") : part;
}

/** `-F <dosya>`: git gibi komut dizinine göre çözülür; yalnızca o dizinin repo'su (toplevel) içinden okunur. */
function readMessageFile(file, cfg, io, dir) {
  const top = io.git(["rev-parse", "--show-toplevel"], dir);
  if (top === null)
    return { error: `\`-F ${file}\`: komut dizini bir git deposu değil.` };
  const root = resolve(top.trim());
  const abs = resolve(dir, file);
  const prefix = root.endsWith(sep) ? root : root + sep;
  const inside = IS_WIN
    ? abs.toLowerCase().startsWith(prefix.toLowerCase())
    : abs.startsWith(prefix);
  if (!inside || isForbiddenPath(abs, cfg))
    return {
      error: `\`-F ${file}\`: yalnızca repo içi, hassas olmayan bir mesaj dosyası okunabilir.`,
    };
  const text = io.readFile(abs);
  if (text === null) return { error: `\`-F ${file}\`: dosya okunamadı.` };
  return { text };
}

export function lintMessage(msg, cfg) {
  const problems = [];
  const text = msg.replace(/\r/g, "");
  if (/^\s*(co-authored-by|generated-by|signed-off-by:\s*claude)/im.test(text))
    problems.push("Commit mesajında ortak-yazar / AI trailer'ı yasak.");
  const lines = text.split("\n");
  const subject = (lines[0] ?? "").trim();
  const re = new RegExp(
    `^(${cfg.types.map(escapeRe).join("|")})(\\([a-z0-9][a-z0-9,/._-]*\\))?!?: \\S`,
  );
  if (!re.test(subject))
    problems.push(
      `Başlık Conventional Commits değil (satır 1, ${subject.length} kr): \`<tip>(<kapsam>): <başlık>\` bekleniyor; tipler: ${cfg.types.join(", ")}.`,
    );
  if (subject.length > cfg.subjectMax)
    problems.push(`Başlık ${subject.length} karakter (> ${cfg.subjectMax}).`);
  if (/[.!?…]$/.test(subject)) problems.push("Başlık noktalama ile bitmemeli.");
  if (lines.length > 1 && lines[1].trim() !== "")
    problems.push("Başlık ile gövde arasında boş satır olmalı.");
  const longIdx = lines.findIndex(
    (l, i) =>
      i >= 2 &&
      l.length > cfg.bodyMax &&
      !/^(BREAKING CHANGE:|Refs:|https?:\/\/|\s*- .*https?:)/.test(l),
  );
  if (longIdx >= 0)
    problems.push(
      `Gövde satırı ${cfg.bodyMax}'yi aşıyor (satır ${longIdx + 1}, ${lines[longIdx].length} kr).`,
    );
  if (/!:/.test(subject) && !/^BREAKING CHANGE:/m.test(text))
    problems.push("`!` var ama `BREAKING CHANGE:` footer'ı yok.");
  return problems;
}

const identEmail = (io, which, dir) => {
  const s = io.git(["var", which], dir);
  if (s === null) return null;
  const m = /<([^>]*)>/.exec(s);
  return m ? lower(m[1].trim()) : null;
};

export function checkIdentity(cfg, io, dir) {
  const problems = [];
  const author = identEmail(io, "GIT_AUTHOR_IDENT", dir);
  const committer = identEmail(io, "GIT_COMMITTER_IDENT", dir);
  if (!author || !committer)
    return [
      "git kimliği çözümlenemedi (user.name / user.email tanımlı mı?) — kullanıcıdan tanımlamasını iste, commit atma.",
    ];
  if (!cfg.allowedEmails.length)
    return [
      "config allowedEmails boş — kapı fail-closed; commit-guard.config.json'u doldur.",
    ];
  for (const email of new Set([author, committer])) {
    const dom = email.split("@")[1] ?? "";
    if (cfg.blockedDomains.includes(dom))
      problems.push(`Kurum e-postasıyla commit yasak: ${email}`);
    else if (cfg.botAddress?.test(email))
      problems.push(`Bot/noreply adresiyle commit yasak: ${email}`);
    else if (!cfg.allowedEmails.includes(email))
      problems.push(
        `Beklenmeyen e-posta: ${email} (izinli: ${cfg.allowedEmails.join(", ")})`,
      );
  }
  return problems;
}

export function checkStage(cfg, io, dir) {
  const problems = [];
  const names = io.git(["diff", "--cached", "--name-only", "-z"], dir);
  if (names === null)
    problems.push("Stage listesi okunamadı — kapı fail-closed.");
  else {
    const staged = names.split("\0").filter(Boolean);
    if (!staged.length)
      problems.push("Stage'de değişiklik yok — önce `git add <dosya>`.");
    for (const p of staged)
      if (isForbiddenPath(p, cfg))
        problems.push(`Hassas dosya stage'de: ${p} → git reset HEAD -- ${p}`);
  }
  const diff = io.git(
    ["diff", "--cached", "-U0", "--no-color", "--no-ext-diff", "--no-textconv"],
    dir,
  );
  if (diff === null)
    problems.push(
      "Stage diff'i okunamadı (çok büyük ya da git hatası) — kapı fail-closed; commit'i böl.",
    );
  else
    problems.push(
      ...scanAddedLines(
        diff
          .split("\n")
          .filter((l) => l.startsWith("+") && !l.startsWith("+++")),
        cfg,
      ),
    );
  return problems;
}

export function checkCommit(args, bodies, cfg, io, dir) {
  const parsed = parseCommitArgs(args);
  const problems = [...parsed.problems];
  let msg = null;
  if (parsed.file !== null) {
    if (parsed.file === "-") {
      if (!bodies.length)
        problems.push(
          "`-F -`: stdin'den mesaj ama heredoc yok — `<<'EOF' … EOF` kullan.",
        );
      else msg = bodies[0];
    } else {
      const r = readMessageFile(parsed.file, cfg, io, dir);
      if (r.error) problems.push(r.error);
      else msg = r.text;
    }
  } else if (parsed.msgParts.length) {
    msg = parsed.msgParts.map((p) => substituteHeredoc(p, bodies)).join("\n\n");
  } else
    problems.push(
      "Commit mesajı yok (-m ya da -F): editör açılır, Bash'te takılır.",
    );
  if (msg !== null) problems.push(...lintMessage(msg, cfg));
  problems.push(...checkIdentity(cfg, io, dir));
  problems.push(...checkStage(cfg, io, dir));
  return problems;
}

// ---------------------------------------------------------------------------
// Değerlendirme
// ---------------------------------------------------------------------------
export function checkDangerous(code, cfg) {
  return cfg.dangerousCommands
    .filter((d) => d.re.test(code))
    .map((d) => `Tehlikeli/dolaylı komut: ${d.label}.`);
}

/**
 * Hook girdisini değerlendirir; problem listesi döner (boş = geç).
 * `root`: komutun çalıştığı dizin (resolveRoot); her git komutunun hedefi = root + sırayla `-C` yolları (BG-43).
 */
export function evaluate(input, cfg, io, root) {
  const cmd = String(input?.tool_input?.command ?? "").replace(/\r\n?/g, "\n");
  if (!cmd.trim()) return [];
  const { text, bodies } = stripHeredocs(cmd);
  const segs = splitSegments(text);
  const problems = checkDangerous(segs.map((s) => s.code).join("\n"), cfg);
  const tokenized = segs.map((s) => tokenize(s.raw));
  const gits = tokenized.map(gitCommand).filter(Boolean);
  const adds = gits.filter((g) => g.sub === "add");
  const commits = gits.filter((g) => g.sub === "commit");
  if (adds.length && commits.length)
    problems.push(
      "`git add` ve `git commit` aynı Bash çağrısında — iki ayrı çağrı yap; kapı stage'i commit anında doğrular.",
    );
  if (!adds.length && !commits.length) return [...new Set(problems)];
  // Alt kabuk / `cd -` / değişkenli hedef izlenemez → hedef dizin yalnızca `git -C` ile verilir (fail-closed).
  if (tokenized.some(isChdir))
    problems.push(
      "`cd`/`pushd`/`Set-Location` ile `git add/commit` aynı çağrıda — kapı hedef index'i çözemez; `git -C <dizin>` kullan.",
    );
  if ([...adds, ...commits].some((g) => g.redirect))
    problems.push(
      "`--git-dir`/`--work-tree` ile `git add/commit` yasak — kapı başka bir index'i tarar; `git -C <dizin>` kullan.",
    );
  const dirOf = (g) => g.chdirs.reduce((d, c) => resolve(d, c), root);
  for (const g of adds) problems.push(...checkAdd(g.args, cfg, io, dirOf(g)));
  for (const g of commits)
    problems.push(...checkCommit(g.args, bodies, cfg, io, dirOf(g)));
  return [...new Set(problems)];
}

export function realIo(root) {
  return {
    git: (args, cwd = root) => {
      try {
        return execFileSync("git", args, {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          maxBuffer: MAX_BUFFER,
        });
      } catch {
        return null;
      }
    },
    readFile: (abs) => {
      try {
        return readFileSync(abs, "utf8");
      } catch {
        return null;
      }
    },
  };
}

/** Komutun çalıştığı dizin: hook girdisindeki `cwd` önce (worktree'de açılmış kabuk), sonra proje kökü (BG-43). */
export function resolveRoot(input) {
  return resolve(input?.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd());
}

function fail(lines) {
  process.stderr.write(
    "[commit-guard] ENGELLENDİ\n" +
      lines.map((p) => " - " + p).join("\n") +
      "\n",
  );
  process.exit(2);
}

async function main() {
  process.on("uncaughtException", (e) =>
    fail([`iç hata (fail-closed): ${e?.stack ?? e}`]),
  );
  process.on("unhandledRejection", (e) =>
    fail([`iç hata (fail-closed): ${e}`]),
  );
  let raw = "";
  for await (const c of process.stdin) raw += c;
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    fail(["hook girdisi JSON değil (fail-closed)."]);
  }
  const root = resolveRoot(input);
  const cfg = loadConfig();
  const problems = evaluate(input, cfg, realIo(root), root);
  if (problems.length) fail(problems);
  process.exit(0);
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]).toLowerCase() ===
    fileURLToPath(import.meta.url).toLowerCase();
if (isMain) main();
