// .claude/hooks/_policy.mjs — commit-guard.config.json'un derlenmesi ve ortak politika yardımcıları
// (K1 architect MAJOR-1: commit-guard.mjs'ten taşındı). Tüketenler: commit-guard, file-guard, content-lint, session-start.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { normPath } from "./_shell.mjs";

export const CONFIG_URL = new URL(
  "./commit-guard.config.json",
  import.meta.url,
);
export const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const lower = (s) => String(s).toLowerCase();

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
    // `git -c <anahtar>=…` izin listesi (K1 M1): anahtar harf duyarsız karşılaştırılır (git config anahtarları gibi)
    gitConfigAllow: (j.gitConfigAllow ?? []).map((p) => rx(p, "i")),
    dangerousCommands: (j.dangerousCommands ?? []).map((d) => ({
      re: rx(d.pattern, d.flags),
      label: d.label,
      scope: d.scope === "raw" ? "raw" : "code", // raw: tırnak içi dahil ham metin (ör. `..` yol kaçışı)
    })),
  };
}

export function loadConfig(url = CONFIG_URL) {
  if (!existsSync(url)) throw new Error(`config yok: ${fileURLToPath(url)}`);
  return compileConfig(JSON.parse(readFileSync(url, "utf8")));
}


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

