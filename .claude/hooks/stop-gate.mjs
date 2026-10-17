#!/usr/bin/env node
// .claude/hooks/stop-gate.mjs — Stop: ana ajan durmadan önce typecheck (ve değişen dosyalarda eslint) yeşil olmalı.
// Yalnızca çalışma ağacında değişmiş/yeni .ts/.tsx dosyası varken çalışır (bu oturumun dokunduğu kod);
// ağaç temizse ya da yalnızca doküman/yapılandırma değiştiyse hiçbir şey yapmaz (~60 ms).
// Kırmızıysa `block` (exit 2) → ajan devam etmek zorunda kalır (stderr'de son satırlar).
// stop_hook_active=true ise (zaten bir kez zorlanmışsa) sonsuz döngüye girmemek için geçer.
// Zaman: guard.config.json stopGate.timeoutMs TOPLAM bütçedir (typecheck + eslint; K1 sec L6) — aşılırsa fail-open
// (Stop'u kilitlemez); settings.json'da hook timeout ≥ 180 s olmalı (bütçe + süreç açılışı). Değişen dosyalarda eslint
// (stopGate.lint, en fazla maxLintFiles; eslint bulunamazsa atlanır). İç hata / JSON olmayan girdi: fail-open.
// K1.1 tespit katmanı (her Stop'ta, stop_hook_active dahil): kapı kilidi AÇIK → bitiş saatli satır (systemMessage);
// KAPALI + korunan yolda git değişikliği → yüksek sesli uyarı (satır + notify sesi); kilitli migration'da git değişikliği →
// kilitten bağımsız yüksek sesli uyarı (K1.1 S13). Kırmızı kapıda uyarı block metnine eklenir.
import { execFileSync, execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import {
  gateLockState,
  gateWatch,
  isMain,
  loadGuardConfig,
  lockedMigrationPaths,
  porcelainPaths,
  projectRoot,
  protectedStatusArgs,
  runHook,
} from "./_lib.mjs";
import { handle as notify } from "./notify.mjs";

export const STOP_DEFAULTS = { lint: true, maxLintFiles: 50, timeoutMs: 170_000 };
const MAX_BUFFER = 16 * 1024 * 1024;
const MIN_LINT_MS = 5_000; // kalan bütçe bundan azsa eslint atlanır
const MAX_LINT_MS = 60_000; // eslint tavanı (değişen dosya sayısı maxLintFiles ile sınırlı)
const timedOut = (e) => e?.code === "ETIMEDOUT" || e?.signal === "SIGTERM";
const outOf = (e) => String(e?.stdout ?? "") + String(e?.stderr ?? "");

/** git status → değişmiş TS dosyaları; git yoksa / repo değilse null (kapı yine çalışır). */
function changedTs(root) {
  try {
    return execFileSync(
      "git",
      ["status", "--porcelain", "--untracked-files=all", "--", "*.ts", "*.tsx", "*.mts", "*.cts"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    )
      .split("\n")
      .map((l) => l.slice(3).trim().split(" -> ").pop())
      .filter(Boolean);
  } catch {
    return null;
  }
}

function eslintBin(root) {
  try {
    const req = createRequire(join(root, "package.json"));
    const pkg = req.resolve("eslint/package.json");
    const b = req(pkg).bin;
    return join(dirname(pkg), typeof b === "string" ? b : b.eslint);
  } catch {
    return null;
  }
}

const git = (root, args) => {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
};

/** Kilit kapsamındaki yollarda (+ kilitli migration'lar) git değişikliği; git okunamazsa null. */
function protectedChanges(root, gc, locked = []) {
  const out = git(root, protectedStatusArgs(gc, locked));
  return out === null ? null : porcelainPaths(out);
}

/** Kilitli migration yolları (file-guard'la aynı manifest kaynağı); okunamazsa null. */
const lockedMigrations = (root, gc) =>
  lockedMigrationPaths(gc, {
    gitShow: (ref, rel) => git(root, ["show", `${ref}:${rel}`]),
    readFile: (p) => {
      try {
        return readFileSync(p, "utf8");
      } catch {
        return null;
      }
    },
    root,
  });

export const realDeps = () => ({
  changedTs,
  eslintBin,
  lockState: (gc) => gateLockState(gc),
  protectedChanges,
  lockedMigrations,
  notify: (type) => notify({ notification_type: type }, Date.now()),
  exists: existsSync,
  now: () => Date.now(),
  typecheck: (root, timeout) =>
    execSync("pnpm typecheck", { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: MAX_BUFFER, timeout }),
  eslint: (root, bin, files, timeout) =>
    execFileSync(process.execPath, [bin, "--no-warn-ignored", "--", ...files], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: MAX_BUFFER,
      timeout,
      shell: false,
    }),
});

export function handle(input, deps = realDeps(), gc = loadGuardConfig()) {
  const root = projectRoot(input, deps.env);
  const locked = deps.lockedMigrations(root, gc) ?? [];
  const watch = gateWatch(deps.lockState(gc), deps.protectedChanges(root, gc, locked), locked);
  if (watch.alarm) deps.notify("gate_lock_alarm");
  const result = typecheckGate(input, deps, gc, root);
  if (!watch.notice) return result;
  if (result.action === "block") return { ...result, text: `${watch.notice}\n${result.text}` };
  return { action: "notice", text: watch.notice };
}

function typecheckGate(input, deps, gc, root) {
  if (input?.stop_hook_active) return { action: "allow" };
  const cfg = { ...STOP_DEFAULTS, ...(gc?.stopGate ?? {}) };
  const changed = deps.changedTs(root);
  if (changed !== null && changed.length === 0) return { action: "allow" };

  const deadline = deps.now() + cfg.timeoutMs;
  const failures = [];
  try {
    deps.typecheck(root, cfg.timeoutMs);
  } catch (e) {
    if (timedOut(e)) return { action: "allow" }; // fail-open: Stop'u zaman aşımıyla kilitleme
    failures.push(["typecheck", outOf(e)]);
  }

  const lintable = (changed ?? []).filter((f) => deps.exists(join(root, f)));
  const remaining = Math.min(deadline - deps.now(), MAX_LINT_MS);
  if (cfg.lint && lintable.length && lintable.length <= cfg.maxLintFiles && remaining >= MIN_LINT_MS) {
    const bin = deps.eslintBin(root);
    if (bin)
      try {
        deps.eslint(root, bin, lintable, remaining);
      } catch (e) {
        if (!timedOut(e)) failures.push(["eslint (değişen dosyalar)", outOf(e)]);
      }
  }

  if (!failures.length) return { action: "allow" };
  const files = changed?.length
    ? `Değişmiş TS dosyaları: ${changed.slice(0, 10).join(", ")}${changed.length > 10 ? ` (+${changed.length - 10})` : ""}\n`
    : "";
  return {
    action: "block",
    text:
      `${failures.map(([n]) => n).join(" + ")} KIRMIZI.\n` +
      files +
      "Hata bu oturumda değiştirdiğin dosyalardan kaynaklanıyorsa düzelt; değilse (önceden kırmızıydı / senin işin değil) " +
      "kullanıcıya bildir ve dur — ikinci Stop'ta kapı geçer. @ts-expect-error / eslint-disable / kod silme ile yeşile boyama.\n" +
      failures.map(([n, out]) => `--- ${n}\n` + out.split("\n").slice(-25).join("\n")).join("\n"),
  };
}

if (isMain(import.meta.url)) runHook("stop-gate", (input) => handle(input));
