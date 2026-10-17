// .claude/hooks/_indirect.mjs — dolaylı çalıştırma tespiti (K1 arch M2: commit-guard.mjs'ten ayrıldı). Saf (I/O yok),
// karar vermez — problem metni döner. Tüketen: commit-guard (evaluate). Testler: commit-guard.hardening.test.mjs,
// commit-guard.short-options.test.mjs, _indirect.test.mjs.
import {
  bashDequote,
  cmdName,
  commandBodies,
  GIT_GLOBAL_WITH_VALUE,
  gitCommand,
  launcherClass,
  rawWords,
  SHELL_KEYWORDS,
  skipPrefix,
  splitSegments,
  stripPrefix,
  tokenize,
} from "./_shell.mjs";

// hasIndirectHead'in komut konumu anahtar kelimeleri — `_shell.SHELL_KEYWORDS` + `time`/`function` (K1 arch delta 5 MINOR-I)
const KEYWORD_RE = new RegExp(
  `^(${[...SHELL_KEYWORDS, "time", "function"].map((k) => k.replace(/[{}!]/g, "\\$&")).join("|")})(?=[ \\t])`,
);

/** Düz git alt komutu (kaçış/ikame/brace yok). */
export const PLAIN_SUB = /^[a-z0-9][a-z0-9_.-]*$/;

/**
 * commit-guard `evaluate`'in dolaylı çalıştırma orkestrasyonu (K1 arch delta 3 #5): DANGEROUS (kod + ham görünüm), mesaj
 * dışı heredoc gövdeleri (sec2 Y1), tırnaklı komut adı/kelime, değişken/glob komut adı, PowerShell, git `-c`/kısaltma,
 * çözülemeyen alt komut (N3).
 */
export function indirectProblems({ text, segs, bodies, gits, cfg, sh }) {
  const problems = checkDangerous(
    segs.map((s) => s.code).join("\n"),
    cfg,
    text, // raw kapsamı: heredoc gövdesi çıkarılmış TAM komut (borular ve tırnaklar dahil)
  );
  for (const body of commandBodies(text, bodies)) {
    const code = splitSegments(body).map((s) => s.code).join("\n");
    for (const p of checkDangerous(code, cfg, body))
      if (!problems.includes(p)) problems.push(`${p} (heredoc gövdesinde — gövde komut gibi denetlenir)`);
  }
  problems.push(...checkQuotedHeads(segs, cfg, sh));
  problems.push(...checkQuotedWords(segs, cfg, problems, sh));
  // K1 arch delta 6 MAJOR-M: komut adı skipPrefix'ten sonra da (`nice $G commit`, `2>/dev/null $G …`, `timeout 5 $G push`)
  const varHead = (s) => {
    const h = headOf(s.raw);
    return h && h.raw !== "[" && h.raw !== "[[" && /[$`*?[]/.test(h.raw);
  };
  if (!sh.ps && (hasIndirectHead(text) || segs.some(varHead)))
    problems.push(
      "Komut adı ya da git alt komutu değişken, komut ikamesi ya da glob (`$X …`, `gi$X …`, `g?t …`, `git $(…)`) — dolaylı çalıştırma; komutu düz yaz.",
    );
  if (sh.ps) problems.push(...checkPowerShell(text, segs));
  problems.push(...checkGitConfigs(gits, cfg), ...checkGitAbbrevs(gits));
  for (const g of gits)
    if (!PLAIN_SUB.test(g.sub))
      problems.push(`git alt komutu çözülemiyor (\`${g.sub}\`: kaçış/ikame/genişletme) — alt komutu düz yaz.`);
  for (const s of segs) {
    const toks = tokenize(s.raw, sh);
    const { i, unknown, split } = skipPrefix(toks);
    // K1 arch delta 4 MAJOR-A: sarmalayıcının tanınmayan seçeneği komut adını kaydırabilir → kapı komutu çözemez
    if (unknown) problems.push(`sarmalayıcı seçeneği tanınmıyor (\`${unknown}\`) — kapı komutu çözemez; sarmalayıcısız yaz.`);
    // K1 arch7 R4: `env -S "…"` komut dizgesidir (config regex'i yedek)
    if (split)
      problems.push("`env -S` / `--split-string` komut dizgesi — kapı içini çözemez; komutu doğrudan yaz.");
    // K1 arch delta 5 MAJOR-E / delta 6 MAJOR-L / arch7 R1: `_shell.launcherClass` — "certain" ve "other" baş (flock, ssh,
    // docker, pnpm exec, PowerShell `% { … }` …) arkasında git YAZMA alt komutu engel (db-guard psql'de "other" → onay)
    const cls = launcherClass(toks, i, sh);
    if (cls === null || cls === "mention") continue;
    const head = cmdName(toks[i]);
    const lg = launcherGits(toks, i, sh);
    problems.push(...checkGitConfigs(lg, cfg), ...checkGitAbbrevs(lg)); // `winpty git -c core.fsmonitor=…` (K1 sec6 S6-5)
    for (const g of lg)
      if (!READ_ONLY_GIT.has(g.sub))
        problems.push(`git ${g.sub} bir başlatıcı arkasında (\`${head}\`) — kapı komutu çözemez; git'i doğrudan çağır.`);
  }
  return problems;
}

/**
 * Başlatıcının argümanlarındaki TÜM git çağrıları (K1 sec6 S6-5/S6-6): `git` adlı her kelime (birim/yol değeri `x:/git`,
 * `A=git` hariç) ve tırnaklı komut dizgeleri (`script -qc 'git push'`, `flock l -c '…'`). Alt komutu bilinen git alt
 * komutu olmayan aday (`-w /git alpine/git status` → `/git`'in "alt komutu" `alpine/git`) değer sayılır, atlanır.
 */
function launcherGits(toks, i, sh) {
  const out = [];
  // yol biçimli aday (`/git`, `alpine/git`) yalnızca bilinen alt komutla; çıplak `git` + bilinmeyen/kaçışlı alt komut
  // (`git c\ommit`, alias `git ci`) da sayılır — READ_ONLY dışında kalır → engel (K1 sec7 S7-3)
  const take = (words, k) => {
    const g = gitCommand(words.slice(k));
    const pathLike = /[\\/]/.test(words[k]);
    if (g?.sub && (!pathLike || KNOWN_GIT.has(g.sub))) out.push(g);
  };
  for (let k = i + 1; k < toks.length; k++) {
    const t = toks[k];
    if (/\s/.test(t)) {
      for (const s of splitSegments(t, sh)) {
        const inner = tokenize(s.raw, sh);
        const j = skipPrefix(inner).i;
        if (cmdName(inner[j]) === "git") take(inner, j);
      }
    } else if (cmdName(t) === "git" && !/[:=]/.test(t)) take(toks, k);
  }
  return out;
}

/** Başlatıcı arkasında serbest olan salt okuma git alt komutları (`docker run alpine/git log`). */
const READ_ONLY_GIT = new Set(
  "status log diff show rev-parse ls-files ls-tree blame grep describe shortlog version cat-file".split(" "),
);

export function checkDangerous(code, cfg, raw = code) {
  return cfg.dangerousCommands
    .filter((d) => d.re.test(d.scope === "raw" ? raw : code))
    .map((d) => `Tehlikeli/dolaylı komut: ${d.label}.`);
}

/** Tırnaklı/kaçışlı komut adı (`"git" push`, `g\it push`) çözülmüş hâliyle DANGEROUS'tan yeniden geçer. */
export function checkQuotedHeads(segs, cfg, sh = {}) {
  const out = [];
  for (const s of segs) {
    const h = headOf(s.raw, sh);
    if (!h || !/["'\\`]/.test(h.raw)) continue;
    const base = cmdName(h.word);
    const synthetic = [base, ...stripPrefix(tokenize(s.raw, sh)).slice(1)].join(" ");
    for (const p of checkDangerous(synthetic, cfg, synthetic))
      out.push(`${p} (tırnaklı/kaçışlı komut adı çözüldü: \`${base}\` — komut adını düz yaz)`);
  }
  return out;
}

/**
 * K1 M1 + sec N5/N14: tırnaklı/kaçışlı TEK kelime (`git "push"`, `git p\ush`, `reset "--hard"`, `rm '-rf'`,
 * `stdbuf git "push"`) çözülmüş hâliyle yeniden DANGEROUS'tan geçer. `code` görünümünde tırnak içi boşaldığı için bu
 * biçimler kaçıyordu. Boşluk içeren tırnaklı metin (commit mesajı, argüman cümlesi) yer tutucu kalır — `code` ile aynı
 * anlam. Zaten bulunan problem tekrar yazılmaz.
 */
export function checkQuotedWords(segs, cfg, found = [], sh = {}) {
  const out = [];
  const marks = sh.ps ? /["'`]/ : /["'\\]/; // PowerShell'de `\` kaçış değil (Windows yolu)
  for (const s of segs) {
    const words = rawWords(s.raw, sh);
    if (!words.some((w) => marks.test(w))) continue;
    const synthetic = words
      .map((w) => {
        if (!marks.test(w)) return w;
        const d = bashDequote(w, sh);
        return d === "" || /\s/.test(d) ? "_" : d;
      })
      .join(" ");
    for (const p of checkDangerous(synthetic, cfg, synthetic))
      if (!found.includes(p) && !out.some((x) => x.startsWith(p)))
        out.push(`${p} (tırnaklı/kaçışlı kelime çözüldü — düz yaz)`);
  }
  return out;
}

const PS_LITERAL = /^([A-Za-z0-9_./\\:~-]+|'[^']*'|"[^"$`]*")$/;
const PS_CALL = /(^|[\s;|({])(&[ \t]*|\.[ \t]+)("[^"]*"|'[^']*'|\([^)]*\)?|\S+)/g;
const PS_INDIRECT_HEADS = new Set(["start", "saps", "start-process", "start-job", "sajb", "start-threadjob", "invoke-command", "icm"]);

/** K1 sec N11: çağrı operatörü (`&`, `. `) yalnızca düz literal ile; Start-Process / Start-Job / Invoke-Command baş komut. */
export function checkPowerShell(text, segs) {
  const out = [];
  for (const m of text.matchAll(PS_CALL))
    if (!PS_LITERAL.test(m[3]))
      out.push(
        "PowerShell çağrı operatörü ifadeyle/değişkenle (`& (…)`, `& $x`, `& \"…$(…)…\"`, kaçışlı ad) — dolaylı çalıştırma; komutu düz yaz.",
      );
  for (const s of segs) {
    const h = headOf(s.raw, { ps: true });
    if (h && PS_INDIRECT_HEADS.has(h.word.toLowerCase()))
      out.push(`PowerShell \`${h.word}\` (Start-Process / Start-Job / Invoke-Command) — dolaylı çalıştırma; komutu düz yaz.`);
  }
  return [...new Set(out)];
}

/** Alt komut başına yıkıcı uzun seçenekler — kısaltmaları (`--har`, `--forc`) tam adla aynı sayılır (K1 sec N4). */
export const DANGEROUS_LONG = {
  reset: ["--hard", "--merge", "--keep", "--soft"],
  checkout: ["--force", "--orphan"],
  switch: ["--force", "--force-create", "--discard-changes", "--orphan"],
  branch: ["--force", "--move", "--copy", "--delete"],
  clean: ["--force"],
  restore: ["--worktree", "--source"],
  stash: ["--include-untracked", "--all"],
};

/** `git <alt> --kısaltma`: git benzersiz öneki tam seçenek sayar; kural regex'leri tam adı arar → kısaltma engellenir. */
export function checkGitAbbrevs(gits) {
  const out = [];
  for (const g of gits)
    for (const raw of g.args) {
      if (!raw.startsWith("--") || raw === "--") continue;
      const given = raw.replace(/\\(.)/g, "$1").split("=")[0];
      const full = (DANGEROUS_LONG[g.sub] ?? []).find((f) => f !== given && f.startsWith(given) && given.length >= 3);
      if (full) out.push(`git uzun seçenek kısaltması \`${given}\` ≡ \`${full}\` — kural tam adı denetler; tam yaz.`);
    }
  return out;
}

/** K1 M1: global `git -c <anahtar>=…` yalnızca izin listesindeki anahtarlarla (pager/editör/alias/hook… dolaylı çalıştırır). */
export function checkGitConfigs(gits, cfg) {
  const out = [];
  for (const g of gits)
    for (const kv of g.configs) {
      const key = kv.split("=")[0].trim();
      if (!key || !cfg.gitConfigAllow.some((re) => re.test(key)))
        out.push(
          `Tehlikeli/dolaylı komut: git -c ${key || "<boş>"} — izin listesi dışı anahtar (alias/core/credential… dolaylı çalıştırma).`,
        );
    }
  return out;
}

/** Bilinen git alt komutları; bunların dışındaki bir alt komut alias olabilir → içeriği denetlenemez. */
export const KNOWN_GIT = new Set(
  (
    "add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore check-mailmap " +
    "check-ref-format checkout cherry cherry-pick citool clean clone column commit commit-graph commit-tree config " +
    "count-objects credential describe diff diff-files diff-index diff-tree difftool fast-export fast-import fetch " +
    "filter-branch filter-repo for-each-ref format-patch fsck gc get-tar-commit-id grep hash-object help " +
    "index-pack init interpret-trailers log ls-files ls-remote ls-tree maintenance merge merge-base merge-file " +
    "merge-tree mktag mktree mv name-rev notes pack-objects prune pull push range-diff read-tree rebase reflog " +
    "remote repack replace request-pull rerere reset restore rev-list rev-parse revert rm shortlog show " +
    "show-branch show-ref sparse-checkout stash status stripspace submodule switch symbolic-ref tag " +
    "unpack-objects update-index update-ref var verify-commit verify-pack verify-tag version whatchanged worktree " +
    "write-tree"
  ).split(" "),
);

/** Komut adı (env atamaları ve sarmalayıcılar atlanmış ilk kelime), ham ve çözülmüş hâliyle. */
export function headOf(raw, opts = {}) {
  const words = rawWords(raw, opts);
  const { i } = skipPrefix(words, 0, { decode: (w) => bashDequote(w, opts) });
  return i < words.length ? { raw: words[i], word: bashDequote(words[i], opts) } : null;
}

/** `i`'den başlayan komut kelimesi (tırnaklar dahil ham; tırnak dışı boşluk ya da ayırıcıda biter). */
function headWordAt(text, i) {
  let q = null;
  let j = i;
  for (; j < text.length; j++) {
    const c = text[j];
    if (q) {
      if (q === '"' && c === "\\") j++;
      else if (c === q) q = null;
      continue;
    }
    if (c === "'" || c === '"') q = c;
    else if (c === "\\") j++;
    else if (/[\s;&|()<>]/.test(c)) break;
  }
  return text.slice(i, j);
}

/** `git` kelimesinden sonra global seçenekleri atlayıp alt komut kelimesine bakar: değişken/ikame/brace/glob → true. */
function indirectGitSub(text, from) {
  let j = from;
  let skipValue = false;
  for (;;) {
    while (j < text.length && (text[j] === " " || text[j] === "\t")) j++;
    if (j >= text.length || /[\n;&|)]/.test(text[j])) return false;
    const w = headWordAt(text, j);
    if (!w) return /[$`(]/.test(text[j]); // `git $(…)`: kelime `$`'da bile başlamadan `(` ile kesilir
    j += w.length;
    if (skipValue) {
      skipValue = false;
      continue;
    }
    const d = bashDequote(w);
    if (GIT_GLOBAL_WITH_VALUE.has(d)) {
      skipValue = true;
      continue;
    }
    if (d.startsWith("-")) continue;
    return /[$`{}*?[]/.test(w) || /^[$`(]/.test(text[j] ?? "");
  }
}

/**
 * Komut konumunda değişken ya da komut ikamesi var mı (`$G push`, `"$CMD" x`, `$(echo git) push`, `` `x` ``)?
 * Tırnak bilinçli; atama değerleri (`x=$(git rev-parse HEAD)`) ve argüman konumu (`echo $(date)`) sayılmaz.
 */
export function hasIndirectHead(text) {
  let q = null;
  let atStart = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (q === '"' && ch === "\\") i++;
      else if (ch === q) q = null;
      continue;
    }
    if (atStart) {
      if (ch === " " || ch === "\t") continue;
      const rest = text.slice(i);
      const asg = /^[A-Za-z_][A-Za-z0-9_]*=/.exec(rest);
      if (asg) {
        let j = i + asg[0].length;
        let qq = null;
        for (; j < text.length; j++) {
          const c = text[j];
          if (qq) {
            if (c === qq) qq = null;
            continue;
          }
          if (c === "'" || c === '"') {
            qq = c;
            continue;
          }
          if (/[ \t\n;&|]/.test(c)) break;
        }
        i = j - 1;
        continue;
      }
      if (ch === "$" || ch === "`") return true;
      if (ch === '"' && text[i + 1] === "$") return true;
      const kw = KEYWORD_RE.exec(rest);
      if (kw) {
        i += kw[0].length - 1;
        continue;
      }
      // K1 M1: kelime İÇİ değişken/ikame/glob (`gi$X push`, `g?t push`, `/usr/bin/g*`) — `[` / `[[` test komutu hariç
      const word = headWordAt(text, i);
      if (word !== "[" && word !== "[[" && /[$`*?[]/.test(word)) return true;
      // K1 sec N3: git alt komutu da komut adı gibi — `git $X`, `git pu$(…)h`, `git $(…)`, `git {a,b}`
      if (/^(.*[\\/])?git(\.exe)?$/i.test(bashDequote(word)) && indirectGitSub(text, i + word.length)) return true;
      atStart = false;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      atStart = true; // ikamenin içi yeni bir komuttur
      i++;
      continue;
    }
    if ("\n;&|(`".includes(ch)) atStart = true;
  }
  return false;
}
