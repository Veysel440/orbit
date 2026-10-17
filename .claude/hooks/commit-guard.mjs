#!/usr/bin/env node
// .claude/hooks/commit-guard.mjs — PreToolUse(Bash|PowerShell) kapısı.
//
// Her shell komutunu ÇALIŞMADAN ÖNCE denetler:
//   1. DANGEROUS katı — tüm komut metni: push, reset --hard, db:reset, docker down -v,
//      rm -r, pnpm exec/dlx, node -e, kimlik override… (settings.json deny'ının göremediği
//      biçimler: `pnpm exec git push`, `git -C . push`, `docker compose -f x down -v`).
//   2. `git add`   — hassas dosya (basename regex'i), etkileşimli bayrak; adaylar `git add --dry-run`'dan.
//   3. `git commit` — yasak bayraklar (-a/-i/-o/pathspec/--amend/--no-verify/--author/-C/--fixup/--trailer…),
//      kimlik (git var GIT_AUTHOR_IDENT), stage'de hassas dosya, eklenen satırlarda secret, kapı kilidi kapalıyken
//      stage'de korunan yol (K1.1 delta 3 tespit katmanı; yalnızca dosya adı),
//      Conventional Commits mesaj lint'i (heredoc, -F, -m varyantları).
//   4. `git add` + `git commit` aynı çağrıda → engelle (iki ayrı çağrı).
//   5. Hedef repo (BG-43): hook girdisi `cwd` + sırayla `git -C` yolları; add/commit ile aynı çağrıda `cd` ya da
//      `--git-dir`/`--work-tree`/`GIT_DIR`/`GIT_INDEX_FILE` → engelle (index çözülemez; `git -C <dizin>` kullan).
//   6. Dolaylı çalıştırma (K1): tırnaklı/kaçışlı tek kelime (`"git" push`, `reset "--hard"`) çözülmüş hâliyle yeniden
//      DANGEROUS'tan geçer; değişken / ikame / glob komut adı ya da git alt komutu (`$G push`, `git $(…)`) ve çözülemeyen
//      alt komut engellenir; bilinmeyen alt komut alias ise engellenir; global `git -c` yalnızca izin listesiyle;
//      PowerShell: tırnak dışı backtick soyulur, çağrı operatörü yalnızca literal ile, Start-Process/Invoke-Command yok.
//   7. MSYS yolu (BG-85): Windows'ta `/c/...` → `C:/...` (yalnızca tek harfli sürücü deseni); `-C`, `-F` ve
//      `--pathspec-from-file` değerlerine uygulanır, ardından tüm denetimler aynen koşar.
//
// Tehdit modeli: kaza ve naif enjeksiyon. Diske yazılmış bir betiğin (`bash x.sh`, `node x.mjs`) İÇİNİ göremez —
// bu bir emniyet kemeri, kum havuzu değil; asıl sınır settings.json izinleri + push'un kullanıcıda olması.
//
// Fail-closed (runHook failClosed): config yoksa, hook girdisi JSON değilse, git çıktısı okunamazsa (maxBuffer dahil)
// ya da beklenmeyen iç hata olursa exit 2. exit 0 = geç, exit 2 = engelle (stderr ana ajana gösterilir).
// Kural listeleri: commit-guard.config.json · Ayrıştırıcı: _shell.mjs · Politika: _policy.mjs
// Testler: commit-guard.test.mjs, commit-guard.hardening.test.mjs, commit-guard.short-options.test.mjs, hooks.contract.test.mjs
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { indirectProblems, KNOWN_GIT, PLAIN_SUB } from "./_indirect.mjs";
import {
  commandDir,
  gateLockState,
  isInside,
  isMain,
  loadGuardConfig,
  lockedMigrationPaths,
  protectedPaths,
  runHook,
} from "./_lib.mjs";
import { escapeRe, isForbiddenPath, loadConfig, lower, scanAddedLines } from "./_policy.mjs";
import {
  gitCommand,
  HD_RE,
  hdIndexes,
  MESSAGE_GIT_SUBS,
  isChdir,
  normPath,
  prepareCommand,
  splitSegments,
  tokenize,
  toNativePath,
  withSubstitutions,
} from "./_shell.mjs";

const MAX_BUFFER = 64 * 1024 * 1024;
const GIT_TIMEOUT_MS = 20_000; // settings'teki hook zaman aşımının (30 s) altında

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
  // BG-85: --pathspec-from-file — stdin yasak; dosya komuttan ÖNCE var olmalı (hook komuttan önce koşar); MSYS yolu çevrilir
  const dryArgs = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const m = /^--pathspec-from-file(?:=(.*))?$/.exec(a);
    if (!m) {
      dryArgs.push(a);
      continue;
    }
    const value = m[1] ?? args[++i] ?? "";
    if (value === "-" || value === "") {
      problems.push(
        "`git add --pathspec-from-file=-` (stdin) yasak: yol listesini ayrı adımda bir dosyaya yaz.",
      );
      continue;
    }
    const native = toNativePath(value);
    if (!io.exists(resolve(dir, native))) {
      problems.push(
        `\`--pathspec-from-file=${value}\`: dosya yok — hook komuttan önce koşar; listeyi AYRI bir adımda oluştur, sonra \`git add\`.`,
      );
      continue;
    }
    dryArgs.push(`--pathspec-from-file=${native}`);
  }
  if (problems.length) return problems;

  const dry = io.git(["add", "--dry-run", ...dryArgs], dir);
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
    // K1 sec N4: seçenekte bash kaçışı çözülür (`--no-veri\fy` ≡ `--no-verify`); yol argümanında ters bölü korunur
    const a = args[i].startsWith("-") ? args[i].replace(/\\(.)/g, "$1") : args[i];
    if (a === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const given = eq < 0 ? a : a.slice(0, eq);
      // git uzun seçenek kısaltmasını kabul eder (`--amen` ≡ `--amend`): yasaklı birinin öneki ise o yasaklı sayılır
      const name =
        COMMIT_FORBIDDEN_LONG[given] || given.length < 4
          ? given
          : (Object.keys(COMMIT_FORBIDDEN_LONG).find((f) => f.startsWith(given)) ?? given);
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
  const abs = resolve(dir, toNativePath(file));
  if (abs === root || !isInside(abs, root) || isForbiddenPath(abs, cfg))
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
    problems.push(...checkGateLock(staged, io, dir));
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

/**
 * K1.1 delta 3 (b) — tespit katmanı: kapı kilidi KAPALIYKEN stage'de kilit kapsamındaki yol (protectedAsk ∪ alwaysDeny)
 * varsa commit engellenir; yalnızca dosya adına bakar (kabuk ayrıştırmaz — hangi yoldan yazıldığı fark etmez). `io.gate`
 * yoksa (birim testlerin eski sahte io'su) denetim yok; gerçek io her zaman verir. K1.1 S13: stage'de KİLİTLİ migration
 * (lockedRef manifesti) → kilit durumundan BAĞIMSIZ engel.
 */
function checkGateLock(staged, io, dir) {
  const gate = io.gate?.(dir);
  if (!gate) return [];
  const out = [];
  const lockedSet = new Set((gate.locked ?? []).map((p) => p.toLowerCase()));
  const migHits = staged.filter((s) => lockedSet.has(s.toLowerCase()));
  if (migHits.length)
    out.push(
      `Kilitli migration stage'de (${migHits.join(", ")}) — push'lanmış migration düzenlenmez/silinmez: ` +
        "git reset HEAD -- <dosya>, değişikliği geri al, yeni migration yaz.",
    );
  if (gate.open) return out;
  const prefixes = gate.paths.map((p) => p.toLowerCase());
  const hits = staged.filter((s) => {
    const f = s.toLowerCase();
    return prefixes.some((p) => (p.endsWith("/") ? f.startsWith(p) : f === p));
  });
  if (hits.length)
    out.push(
      `Kapı kilidi: kilit kapalı, stage'de korunan yol (${hits.join(", ")}) — kapı dosyası commit'i kullanıcı kilidi kendi ` +
        "terminalinden açtıktan sonra atılır; açmadıysan bu değişikliği incele (git diff --cached).",
    );
  return out;
}

/** `stdinBody`: commit segmentinin KENDİ heredoc gövdesi (`-F -`; K1 sec3 S7 — önceki komutun gövdesi değil). */
export function checkCommit(args, bodies, cfg, io, dir, stdinBody = bodies[0]) {
  const parsed = parseCommitArgs(args);
  const problems = [...parsed.problems];
  let msg = null;
  if (parsed.file !== null) {
    if (parsed.file === "-") {
      if (stdinBody === undefined || stdinBody === null)
        problems.push(
          "`-F -`: stdin'den mesaj ama heredoc yok — `<<'EOF' … EOF` kullan.",
        );
      else msg = stdinBody;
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
// Dolaylı çalıştırma denetimleri (checkDangerous, checkQuoted*, psStripEscapes, checkPowerShell, checkGit*, KNOWN_GIT)
// _indirect.mjs'te (K1 arch M2).

/**
 * Hook girdisini değerlendirir; problem listesi döner (boş = geç).
 * `root`: komutun çalıştığı dizin (resolveRoot); her git komutunun hedefi = root + sırayla `-C` yolları (BG-43).
 */
export function evaluate(input, cfg, io, root) {
  // K1 sec2 Y2 / sec3 F2 / arch5 F: tek ön işleme girişi (PowerShell'de heredoc ve `\⏎` yok, `\` kaçış değil)
  const sh = { ps: input?.tool_name === "PowerShell" };
  const { text, bodies, quoted } = prepareCommand(input?.tool_input?.command, sh);
  if (!text.trim()) return [];
  const segs = withSubstitutions(splitSegments(text, sh), sh); // `"$(git … commit …)"` da (K1 sec6 S6-2)
  const tokenized = segs.map((s) => tokenize(s.raw, sh));
  const entries = segs.map((s, k) => ({ g: gitCommand(tokenized[k]), raw: s.raw })).filter((e) => e.g);
  const gits = entries.map((e) => e.g);
  // dolaylı çalıştırma (DANGEROUS, heredoc gövdeleri, tırnaklı kelime, komut adı, PowerShell, git -c/kısaltma/alt komut)
  const problems = indirectProblems({ text, segs, bodies, gits, cfg, sh });
  problems.push(...checkMessageHeredocs(entries, bodies, quoted));
  problems.push(...checkCheckoutPaths(entries, io, root));
  const dirOf = (g) => gitDir(g, root);
  for (const g of gits) {
    if (KNOWN_GIT.has(g.sub) || !PLAIN_SUB.test(g.sub)) continue;
    const alias = io.git(["config", "--get", `alias.${g.sub}`], dirOf(g));
    if (alias !== null && alias.trim())
      problems.push(
        `git alias'ı \`git ${g.sub}\` kapıdan geçmez (alias gövdesi denetlenemez) — komutu açık yaz.`,
      );
  }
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
  for (const g of adds) problems.push(...checkAdd(g.args, cfg, io, dirOf(g)));
  for (const e of entries.filter((x) => x.g.sub === "commit")) {
    const own = hdIndexes(e.raw);
    problems.push(...checkCommit(e.g.args, bodies, cfg, io, dirOf(e.g), own.length ? bodies[own[0]] : null));
  }
  return [...new Set(problems)];
}

/** git komutunun hedef dizini: çalışma dizini + sırayla `-C` yolları (BG-43; tek kaynak, K1 arch delta 4 MINOR-D). */
const gitDir = (g, root) => g.chdirs.reduce((d, c) => resolve(d, toNativePath(c)), root);


/** K1 sec3 F1: mesaj heredoc'unda tırnaksız ayraç → bash gövdede `$(…)`/`` ` ``/`${…}` çalıştırır (kapılar görmez). */
export function checkMessageHeredocs(entries, bodies, quoted) {
  const out = [];
  for (const e of entries)
    if (MESSAGE_GIT_SUBS.has(e.g.sub))
      for (const n of hdIndexes(e.raw))
        if (!quoted[n] && /`|\$\(|\$\{/.test(bodies[n] ?? ""))
          out.push(
            "Commit mesajı heredoc'unda tırnaksız ayraç + komut/değişken ikamesi — bash çalıştırır; ayracı tırnakla yaz (`<<'EOF'`).",
          );
  return out;
}

/**
 * K1 sec3 F4: `--`'suz `git checkout <yol>` ve `git checkout <ref> <yol>` çalışma ağacını ezer (`-- .` ile aynı etki).
 * Dal değiştirme biçimleri (`-b`, `-B`, `--track`, `--detach`, `--orphan`) serbest; tek argüman ref değilse yol sayılır.
 * K1 sec4 M1/L1: `-` (= `@{-1}`) konumsal sayılır (`checkout - <yol>` ezer); `--pathspec-from-file` yol listesidir; yalnızca
 * `origin/X` olarak var olan X çalışma ağacında yol da ise git DWIM yapmaz, yolu geri yükler.
 */
export function checkCheckoutPaths(entries, io, root) {
  const out = [];
  const deny = (what) =>
    out.push(`git checkout <yol> (\`--\`'suz: ${what}) çalışma ağacını ezer — yalnızca dal değiştir; dosya geri yükleme kullanıcıya ait.`);
  for (const { g } of entries) {
    if (g.sub !== "checkout" || g.args.includes("--")) continue; // `--` biçimi config kuralında
    // git uzun seçenek öneki (`--pathspec-fr=`) de (K1 sec5: N4 emsali)
    const pathspecFile = (a) => {
      const name = a.split("=")[0];
      return name.length >= "--pathspec-fr".length && "--pathspec-from-file".startsWith(name);
    };
    if (g.args.some(pathspecFile)) {
      deny("--pathspec-from-file");
      continue;
    }
    if (g.args.some((a) => /^(-[bB]|--track|-t|--detach|--orphan)$/.test(a) || /^-[a-zA-Z]*[bB]$/.test(a))) continue;
    const pos = g.args.filter((a) => a === "-" || !a.startsWith("-"));
    if (!pos.length) continue;
    const dir = gitDir(g, root);
    const verify = (r) => io.git(["rev-parse", "--verify", "-q", `${r}^{commit}`], dir) !== null;
    const ref = pos[0] === "-" ? "@{-1}" : pos[0];
    const isRef = verify(ref) || (verify(`origin/${ref}`) && !io.exists(resolve(dir, ref)));
    if (pos.length >= 2 || !isRef) deny(pos.join(" "));
  }
  return out;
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
          // hook zaman aşımı (30 s) ENGEL değil geçiştir — takılan git iç sınırda null → fail-closed yollar (K1 S7 okuması)
          timeout: GIT_TIMEOUT_MS,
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
    exists: (abs) => existsSync(abs),
    // K1.1 (b): okunamazsa (config yok) iç hata → fail-closed (runHook). Kilitli migration listesi hedef repo'dan
    // (worktree dahil); manifest okunamazsa boş (birincil engel file-guard)
    gate(dir = root) {
      const gc = loadGuardConfig();
      const locked = lockedMigrationPaths(gc, {
        gitShow: (ref, rel) => this.git(["show", `${ref}:${rel}`], dir),
        readFile: (p) => this.readFile(p),
        root: dir,
      });
      return { open: gateLockState(gc).open, paths: protectedPaths(gc), locked: locked ?? [] };
    },
  };
}

/** Hook girdisi → karar. Kök: komutun çalıştığı dizin (`_lib.commandDir`: girdi cwd → proje kökü; BG-43). */
export function handle(input, cfg = loadConfig()) {
  const root = commandDir(input);
  const problems = evaluate(input, cfg, realIo(root), root);
  return problems.length ? { action: "deny", reasons: problems } : { action: "allow" };
}

// Kapı: config yok, girdi JSON değil, git çıktısı okunamaz ya da iç hata → exit 2 (fail-closed, K1 arch Y3)
if (isMain(import.meta.url)) runHook("commit-guard", (input) => handle(input), { failClosed: () => true });
