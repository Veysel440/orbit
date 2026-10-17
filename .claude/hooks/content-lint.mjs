#!/usr/bin/env node
// .claude/hooks/content-lint.mjs — PostToolUse(Edit|Write|MultiEdit): eklenen metinde proje kuralları, ANINDA geri bildirim.
//
// Yalnızca YENİ metne bakar (Write: içerik; Edit/MultiEdit: new_string'ler) — dosyadaki eski ihlaller her düzenlemede
// tekrar sayılmaz. Bulgu varsa exit 2: araç zaten koştu, gerekçe ajana gider ve ajan düzeltir (kapı/review'a kalmaz).
//   test   : `.only` (takım daralır) · koşulsuz `.skip/.todo/xit` (ORBIT_MEASURE kapısı dışında yasak)
//   yarış  : *.concurrency.test / *races.test içinde sleep/setTimeout/delay (kapılı yarış deseni kullanılır)
//   ts     : @ts-ignore / @ts-nocheck · açıklamasız @ts-expect-error
//   lint   : gerekçesiz eslint-disable (`-- neden` yok)
//   modül  : packages/modules/<m>/src → başka modülün paketi ya da göreli yolla başka modül · @orbit/<p>/src derin import
//   log    : src altında (cli/ hariç) console.log/info/debug → @orbit/logging
//   sır    : commit-guard'ın secret desenleri (commit anında engellenecek şeyi şimdi söyler)
// Bilinçli istisna: satıra `content-lint-ignore: <gerekçe>` yaz. FAIL-OPEN. Testler: content-lint.test.mjs.
import { readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";

import { escapeRe, loadConfig as loadCommitGuardConfig, scanAddedLines } from "./_policy.mjs";
import { canonicalPath, isInside, isMain, loadGuardConfig, projectRoot, runHook, toPosix } from "./_lib.mjs";

const MAX_FINDINGS = 12;

export function newTextOf(input) {
  const ti = input?.tool_input ?? {};
  if (input?.tool_name === "Write") return String(ti.content ?? "");
  if (input?.tool_name === "Edit") return String(ti.new_string ?? "");
  if (input?.tool_name === "MultiEdit")
    return (Array.isArray(ti.edits) ? ti.edits : []).map((e) => String(e?.new_string ?? "")).join("\n");
  return "";
}

/** Saf denetim: rel = repo köküne göre '/'li yol; text = yeni metin. Dönen: bulgu satırları. */
export function lint(rel, text, ctx) {
  const out = [];
  const isTs = /\.[cm]?tsx?$/.test(rel);
  const isJsTs = /\.[cm]?[jt]sx?$/.test(rel);
  const isTest = /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel);
  const isRace = new RegExp(ctx.gc.concurrencyTestPattern ?? "\\.concurrency\\.test\\.[cm]?tsx?$").test(rel);
  const ignore = ctx.gc.ignoreMarker ?? "content-lint-ignore";
  const lines = text.split(/\r?\n/);
  const add = (n, msg) => out.length < MAX_FINDINGS && out.push(`${rel}:+${n} ${msg}`);

  const modDir = toPosix(ctx.gc.modules?.dir ?? "packages/modules");
  const own = new RegExp(`^${escapeRe(modDir)}/([^/]+)/src/`).exec(rel)?.[1];
  // paylaşılan paketler (contracts/core/db/logging) packages/modules altında olmadığı için ctx.modules'ta yok → serbest
  const scope = ctx.gc.modules?.scope ?? "@orbit/";

  lines.forEach((line, i) => {
    const n = i + 1;
    if (line.includes(ignore)) return;
    if (isJsTs && isTest) {
      if (/\b(describe|it|test|suite|bench)(\.(concurrent|sequential|each\([^)]*\)))?\.only\s*[(`]/.test(line))
        add(n, "`.only` bırakılmış — kaldır (takımın tamamı koşmalı).");
      if (
        /\b(describe|it|test|suite)\.(skip|todo)\s*[(`]|\bx(it|describe|test)\s*\(/.test(line) &&
        !line.includes(ctx.gc.measureGate ?? "ORBIT_MEASURE")
      )
        add(n, "koşulsuz `.skip/.todo/xit` — yalnızca ORBIT_MEASURE kapılı ölçüm testlerinde (kanonik yazım).");
    }
    if (isJsTs && isRace && /\b(setTimeout|setInterval)\s*\(|\b(sleep|delay)\s*\(\s*\d/.test(line))
      add(n, "yarış testinde sleep/setTimeout — kapılı yarış deseni (race-kit) kullan; zamana bağlı test kararsızdır.");
    if (isTs && /@ts-(ignore|nocheck)\b/.test(line)) add(n, "`@ts-ignore/@ts-nocheck` yasak — tipi düzelt.");
    if (isTs && /@ts-expect-error\s*(\*\/)?\s*$/.test(line))
      add(n, "`@ts-expect-error` açıklamasız — neden beklendiğini aynı satıra yaz.");
    if (isJsTs && /eslint-disable(-next-line|-line)?\b/.test(line) && !/eslint-disable[^\n]*\s--\s*\S/.test(line))
      add(n, "gerekçesiz `eslint-disable` — `// eslint-disable-next-line <kural> -- <neden>` biçiminde yaz.");
    if (isJsTs && own) {
      for (const m of line.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g)) {
        const spec = m[1];
        if (spec.startsWith(scope)) {
          const [pkg, ...sub] = spec.slice(scope.length).split("/");
          if (pkg !== own && ctx.modules.has(pkg))
            add(n, `modül sınırı: \`${spec}\` — modüller birbirini import etmez; @orbit/contracts portu/event kullan.`);
          else if (sub[0] === "src")
            add(n, `derin import: \`${spec}\` — yalnızca paket yüzeyi (index / testing).`);
        } else if (spec.startsWith(".")) {
          const target = resolve(ctx.root, dirname(rel), spec);
          const ownRoot = resolve(ctx.root, modDir, own);
          const modsRoot = resolve(ctx.root, modDir);
          if (isInside(target, modsRoot, ctx.platform) && !isInside(target, ownRoot, ctx.platform))
            add(n, `modül sınırı: göreli \`${spec}\` başka modüle uzanıyor — contracts portu/event kullan.`);
        }
      }
    }
    if (
      isJsTs &&
      !isTest &&
      /(^|\/)src\//.test(rel) &&
      !/(^|\/)(cli|scripts?)\//.test(rel) &&
      /\bconsole\.(log|info|debug)\s*\(/.test(line)
    )
      add(n, "`console.log` — @orbit/logging logger'ı kullan (yapılandırılmış, redakte).");
  });

  if (out.length < MAX_FINDINGS)
    for (const p of scanAddedLines(
      lines.filter((l) => !l.includes(ignore)).map((l) => "+" + l),
      ctx.cg,
    ))
      add("?", `${p} — commit kapısı bunu engelleyecek; process.env / yer tutucu kullan.`);
  return out;
}

export function buildCtx(input, deps = {}) {
  // kök ve hedef kanonik (file-guard ile aynı; 8.3 kısa adlı yol "repo dışı" sayılıp lint atlanmasın — K1 arch M2)
  const canon = deps.canonical ?? canonicalPath;
  const root = canon(projectRoot(input, deps.env));
  const gc = deps.guardConfig ?? loadGuardConfig();
  let modules = deps.modules;
  if (!modules) {
    try {
      modules = new Set(
        readdirSync(resolve(root, gc.modules?.dir ?? "packages/modules"), { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name),
      );
    } catch {
      modules = new Set();
    }
  }
  return {
    root,
    canon,
    gc,
    cg: deps.commitGuardConfig ?? loadCommitGuardConfig(),
    modules,
    platform: deps.platform ?? process.platform,
  };
}

export function handle(input, ctx = buildCtx(input)) {
  const fp = input?.tool_input?.file_path;
  if (typeof fp !== "string" || !fp) return { action: "allow" };
  const abs = (ctx.canon ?? ((p) => p))(resolve(ctx.root, fp));
  if (!isInside(abs, ctx.root, ctx.platform)) return { action: "allow" };
  const rel = toPosix(relative(ctx.root, abs));
  if (/(^|\/)(node_modules|dist|\.turbo|\.next|coverage)\//.test(rel)) return { action: "allow" };
  const findings = lint(rel, newTextOf(input), ctx);
  return findings.length ? { action: "feedback", reasons: findings } : { action: "allow" };
}

if (isMain(import.meta.url)) runHook("content-lint", (input) => handle(input));
