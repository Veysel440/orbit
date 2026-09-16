#!/usr/bin/env node
// .claude/hooks/commit-guard.mjs — PreToolUse(Bash) kapısı.
// `git add` ve `git commit` komutlarını ÇALIŞMADAN ÖNCE denetler.
// exit 0 = geç, exit 2 = engelle (stderr ana ajana gösterilir).
// Ayar: .claude/hooks/commit-guard.config.json
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const cfgPath = ".claude/hooks/commit-guard.config.json";
const cfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : {};
const allowedEmails = (cfg.allowedEmails ?? []).map((s) => s.toLowerCase());
const blockedDomains = (cfg.blockedDomains ?? []).map((s) => s.toLowerCase());
const subjectMax = cfg.subjectMax ?? 60;
const bodyMax = cfg.bodyMax ?? 72;
const types = cfg.types ?? ["feat", "fix", "refactor", "perf", "test", "docs", "chore", "build", "ci"];

let raw = "";
for await (const c of process.stdin) raw += c;
let cmd = "";
try {
  cmd = JSON.parse(raw)?.tool_input?.command ?? "";
} catch {
  /* JSON değilse denetlenecek bir şey yok */
}
if (!cmd) process.exit(0);

const isAdd = /(^|[;&|]\s*)git\s+add\b/.test(cmd);
const isCommit = /(^|[;&|]\s*)git\s+commit\b/.test(cmd);
if (!isAdd && !isCommit) process.exit(0);

const problems = [];
const sh = (c) => {
  try {
    return execSync(c, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

// ---- hassas dosyalar ------------------------------------------------------
const FORBIDDEN = /(^|\/)(\.env(\.[^/]*)?|[^/]*\.(pem|key|p12|pfx|jks)|id_rsa[^/]*|id_ed25519[^/]*|[^/]*\.secret|settings\.local\.json)$/i;
const EXEMPT = /(^|\/)\.env\.example$/i;
const badPath = (p) => FORBIDDEN.test(p) && !EXEMPT.test(p);

if (isAdd) {
  const argStr = cmd.replace(/[\s\S]*git\s+add\s*/, "");
  const args = argStr.split(/\s+/).filter(Boolean).filter((a) => !a.startsWith("-"));
  const addsAll = /(^|\s)(\.|-A|--all|-u)(\s|$)/.test(argStr) || args.length === 0;
  const candidates = addsAll
    ? sh("git status --porcelain --untracked-files=all")
        .split("\n")
        .map((l) => l.slice(3).trim().replace(/^.* -> /, ""))
        .filter(Boolean)
    : args;
  for (const p of candidates)
    if (badPath(p)) problems.push(`Hassas dosya stage edilmek üzere: ${p} — .gitignore'a ekle, komuttan çıkar.`);
}

// ---- commit ---------------------------------------------------------------
if (isCommit) {
  if (/--amend\b/.test(cmd)) problems.push("`--amend` yasak: yeni commit at.");
  if (/--no-verify\b/.test(cmd)) problems.push("`--no-verify` yasak.");

  // kimlik
  const email = sh("git config user.email").toLowerCase();
  const name = sh("git config user.name");
  if (!email || !name) {
    problems.push("git user.name / user.email boş — kullanıcıdan tanımlamasını iste, commit atma.");
  } else {
    const dom = email.split("@")[1] ?? "";
    if (blockedDomains.includes(dom)) problems.push(`Kurum e-postasıyla commit yasak: ${email}`);
    if (allowedEmails.length && !allowedEmails.includes(email))
      problems.push(`Beklenmeyen e-posta: ${email} (izinli: ${allowedEmails.join(", ")})`);
  }

  // stage içeriği
  const staged = sh("git diff --cached --name-only").split("\n").filter(Boolean);
  if (!staged.length && !/(^|\s)(-a|--all)(\s|$)/.test(cmd)) problems.push("Stage'de değişiklik yok.");
  for (const p of staged) if (badPath(p)) problems.push(`Hassas dosya stage'de: ${p} → git reset HEAD -- ${p}`);

  const added = sh("git diff --cached -U0")
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"));
  const SECRETS = [
    [/-----BEGIN (RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----/, "özel anahtar"],
    [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/, "GitHub token"],
    [/\bgithub_pat_[A-Za-z0-9_]{40,}/, "GitHub fine-grained token"],
    [/\bsk_(live|test)_[A-Za-z0-9]{16,}/, "Stripe anahtarı"],
    [/\bAKIA[0-9A-Z]{16}\b/, "AWS access key"],
    [/\bxox[baprs]-[A-Za-z0-9-]{10,}/, "Slack token"],
    [/\b(AUTH_SECRET|OIDC_CLIENT_SECRET|SMTP_PASSWORD|JWT_SECRET)\s*=\s*['"]?[A-Za-z0-9+/_\-=]{24,}/, "gerçek görünen secret değeri"],
    [/\bpostgres(ql)?:\/\/[^:\s/]+:[^@\s]{6,}@(?!localhost|127\.0\.0\.1|postgres\b|db\b)/, "uzak DB bağlantı dizesi (şifreli)"],
    [/\bredis(s)?:\/\/[^@\s]*:[^@\s]{6,}@(?!localhost|127\.0\.0\.1|redis\b)/, "uzak Redis bağlantı dizesi (şifreli)"],
  ];
  for (const l of added)
    for (const [re, label] of SECRETS)
      if (re.test(l)) {
        problems.push(`Olası ${label}: ${l.slice(0, 90)}`);
        break;
      }

  // mesaj
  const msg = extractMessage(cmd);
  if (msg !== null) {
    if (/^\s*(co-authored-by|generated-by|signed-off-by:\s*claude)/im.test(msg))
      problems.push("Commit mesajında ortak-yazar / AI trailer'ı yasak.");
    const lines = msg.replace(/\r/g, "").split("\n");
    const subject = lines[0].trim();
    const re = new RegExp(`^(${types.join("|")})(\\([a-z0-9][a-z0-9,/._-]*\\))?!?: \\S`);
    if (!re.test(subject)) problems.push(`Başlık Conventional Commits değil: "${subject}"`);
    if (subject.length > subjectMax) problems.push(`Başlık ${subject.length} karakter (> ${subjectMax}).`);
    if (/[.!?…]$/.test(subject)) problems.push("Başlık noktalama ile bitmemeli.");
    if (lines.length > 1 && lines[1].trim() !== "") problems.push("Başlık ile gövde arasında boş satır olmalı.");
    const long = lines.slice(2).find((l) => l.length > bodyMax && !/^(BREAKING CHANGE:|Refs:|https?:\/\/|\s*- .*https?:)/.test(l));
    if (long) problems.push(`Gövde satırı ${bodyMax}'yi aşıyor: "${long.slice(0, 50)}…"`);
    if (/!:/.test(subject) && !/^BREAKING CHANGE:/m.test(msg))
      problems.push("`!` var ama `BREAKING CHANGE:` footer'ı yok.");
  }
}

if (problems.length) {
  process.stderr.write("[commit-guard] ENGELLENDİ\n" + problems.map((p) => " - " + p).join("\n") + "\n");
  process.exit(2);
}
process.exit(0);

// ---------------------------------------------------------------------------
function extractMessage(c) {
  const hd = c.match(/<<-?\s*['"]?EOF['"]?\r?\n([\s\S]*?)\r?\nEOF/);
  if (hd) return hd[1];
  const f = c.match(/(?:^|\s)(?:-F|--file)[=\s]+["']?([^\s"']+)/);
  if (f && existsSync(f[1])) return readFileSync(f[1], "utf8");
  const parts = [];
  const re = /(?:^|\s)(?:-m|--message)[=\s]+(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+))/g;
  let m;
  while ((m = re.exec(c))) parts.push(m[1] ?? m[2] ?? m[3]);
  return parts.length ? parts.join("\n\n") : null;
}
