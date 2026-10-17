#!/usr/bin/env node
// .claude/hooks/session-start.mjs — SessionStart(startup|resume|clear|compact): ortam sağlığı → ajan bağlamına.
//
// Bu oturumlarda elle yakalanan sorunları oturum başında söyler (stdout bağlama eklenir):
//   · yol harf farkı (~/desktop ↔ Desktop)          · push bekleyen commit / kalan worktree (Temp kalıntısı)
//   · git kimliği izinli değil                       · orbit-postgres / orbit-redis yok ya da sağlıksız
//   · kalıntı container (compose dışı redis/postgres) · 4000/3000 dinleniyor (açık kalmış pnpm dev)
//   · orbit_dev'de bekleyen migration (0007 olayı)
// `compact` sonrası: tur dosyasının yolu + değişmez kurallar (sıkıştırma sonrası bağlam kaybını telafi eder).
// K1.1 tespit katmanı: kapı kilidi AÇIK → bitiş saatli satır; KAPALI + korunan yolda git değişikliği → yüksek sesli uyarı
// (bağlam + kullanıcıya systemMessage + notify sesi); kilitli migration'da git değişikliği → kilitten bağımsız uyarı (S13).
// FAIL-OPEN, her sonda zaman sınırı (guard.config.json session.probeTimeoutMs). Yazma yapmaz; DB'ye yalnızca SELECT.
// Testler: session-start.test.mjs (collect/render saf, io sahte).
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { connect } from "node:net";
import { join, relative, resolve } from "node:path";

import { loadConfig as loadCommitGuardConfig } from "./_policy.mjs";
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
  toPosix,
} from "./_lib.mjs";
import { handle as notify } from "./notify.mjs";

/**
 * Config yoksa/eksikse varsayılanlar — tek yerde (K1 arch Y4/m4); değerlerin kaynağı guard.config.json. Kapı dosyası
 * listesi kopyalanmaz: `gates.files` yoksa bu da bir uyarıdır (liste bozulmuşsa kontrol sessizce geçmesin).
 */
export const DEFAULTS = {
  devDatabase: "orbit_dev",
  migrations: { dir: "packages/db/migrations", namePattern: "^(\\d{4})_[a-z0-9_]+\\.sql$" },
  session: {
    containers: [],
    devPorts: [4000, 3000],
    probeTimeoutMs: 2500,
    dbContainer: "orbit-postgres",
    dbUser: "orbit_migrator",
    auditDir: "docs/audits",
  },
};
export const settingsOf = (gc = {}) => ({
  dev: gc.devDatabase ?? DEFAULTS.devDatabase,
  mig: { ...DEFAULTS.migrations, ...(gc.migrations ?? {}) },
  gateFiles: Array.isArray(gc.gates?.files) && gc.gates.files.length ? gc.gates.files : null,
  s: { ...DEFAULTS.session, ...(gc.session ?? {}) },
});

export function realIo(root, timeoutMs = DEFAULTS.session.probeTimeoutMs, gc = {}) {
  return {
    root,
    lockState: () => gateLockState(gc),
    notify: (type) => notify({ notification_type: type }, Date.now()),
    run(cmd, args) {
      try {
        return execFileSync(cmd, args, {
          cwd: root,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: timeoutMs,
          windowsHide: true,
        });
      } catch {
        return null;
      }
    },
    realpath(p) {
      try {
        return realpathSync.native(p);
      } catch {
        return p;
      }
    },
    readdir(p) {
      try {
        return readdirSync(p);
      } catch {
        return null;
      }
    },
    read(p) {
      try {
        return readFileSync(p, "utf8");
      } catch {
        return null;
      }
    },
    port(port) {
      return new Promise((done) => {
        const s = connect({ host: "127.0.0.1", port, timeout: 400 });
        const end = (v) => {
          s.destroy();
          done(v);
        };
        s.once("connect", () => end(true));
        s.once("timeout", () => end(false));
        s.once("error", () => end(false));
      });
    },
    latestAudit(dir) {
      let best = null;
      const walk = (d, depth) => {
        let entries;
        try {
          entries = readdirSync(d, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          const p = join(d, e.name);
          if (e.isDirectory() && depth < 3) walk(p, depth + 1);
          else if (e.isFile() && e.name.endsWith(".md")) {
            const t = statSync(p).mtimeMs;
            if (!best || t > best.t) best = { p, t };
          }
        }
      };
      walk(dir, 0);
      return best?.p ?? null;
    },
  };
}

export async function collect(input, io, gc, cg) {
  const f = { source: typeof input?.source === "string" ? input.source : "startup" };
  f.root = io.root;
  f.realRoot = io.realpath(io.root);

  const st = io.run("git", ["status", "--porcelain=v2", "--branch"]);
  if (st !== null) {
    f.branch = /^# branch\.head (.+)$/m.exec(st)?.[1] ?? "?";
    const ab = /^# branch\.ab \+(\d+) -(\d+)$/m.exec(st);
    f.ahead = ab ? Number(ab[1]) : 0;
    f.behind = ab ? Number(ab[2]) : 0;
    f.dirty = st.split("\n").filter((l) => l && !l.startsWith("#")).length;
  }
  const wt = io.run("git", ["worktree", "list", "--porcelain"]);
  if (wt !== null) f.worktrees = (wt.match(/^worktree /gm) ?? []).length;
  const ident = io.run("git", ["var", "GIT_AUTHOR_IDENT"]);
  if (ident !== null) f.email = /<([^>]*)>/.exec(ident)?.[1]?.toLowerCase() ?? null;

  const ps = io.run("docker", ["ps", "-a", "--format", "{{.Names}}|{{.Status}}|{{.Image}}"]);
  f.docker = ps !== null;
  if (ps !== null)
    f.containers = ps
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [name, status, image] = l.split("|");
        return { name, status: status ?? "", image: image ?? "" };
      });

  const { dev, mig, gateFiles, s } = settingsOf(gc);
  f.listening = [];
  for (const p of s.devPorts) if (await io.port(p)) f.listening.push(p);

  // salt okuma oturumu (db-guard'ın orbit_dev politikasıyla aynı reçete)
  const applied = f.docker
    ? io.run("docker", [
        "exec",
        "-e",
        "PGOPTIONS=-c default_transaction_read_only=on",
        s.dbContainer,
        "psql",
        "-U",
        s.dbUser,
        "-d",
        dev,
        "-Atc",
        "SELECT coalesce(max(version), 0) FROM schema_migrations",
      ])
    : null;
  // K1 sec H1/N20: kapı dosyası yok, boş ya da yalnızca yorum/boşluk (import/export satırı yok) → uyarı. Bağdaki
  // `|| exit 2` node açılamazsa yakalar; içi boş modül exit 0 verir, onu yalnızca bu uyarı görür.
  f.brokenGates = (gateFiles ?? ["guard.config.json gates.files (liste yok)"]).filter(
    (name) => !/^\s*(import|export)\b/m.test(io.read(resolve(io.root, ".claude", "hooks", name)) ?? ""),
  );
  f.migApplied = applied === null ? null : Number(applied.trim());
  const files = io.readdir(resolve(io.root, mig.dir));
  if (files) {
    const re = new RegExp(mig.namePattern, "i");
    f.migFiles = files.reduce((m, n) => Math.max(m, Number(re.exec(n)?.[1] ?? 0)), 0);
  }
  if (f.source === "compact") f.turnFile = io.latestAudit(resolve(io.root, s.auditDir));
  f.allowedEmails = (cg?.allowedEmails ?? []).map((e) => e.toLowerCase());
  // K1.1 S13: kilitli migration'lar file-guard'la aynı manifest kaynağından (lockedRef → HEAD → çalışma kopyası)
  const locked =
    lockedMigrationPaths(gc, {
      gitShow: (ref, rel) => io.run("git", ["show", `${ref}:${rel}`]),
      readFile: (p) => io.read(p),
      root: io.root,
    }) ?? [];
  const changed = io.run("git", protectedStatusArgs(gc, locked));
  f.gate = gateWatch(io.lockState(), changed === null ? null : porcelainPaths(changed), locked);
  return f;
}

export function render(f, gc) {
  const out = [];
  const warn = (msg) => out.push(`  ⚠ ${msg}`);
  const { s, dev } = settingsOf(gc);
  const head =
    f.branch !== undefined
      ? `${f.branch}${f.ahead || f.behind ? ` [ahead ${f.ahead}, behind ${f.behind}]` : ""} · değişen ${f.dirty} dosya`
      : "git okunamadı";
  out.push(`[orbit] oturum (${f.source}) · ${head}`);

  if (f.realRoot && f.realRoot !== f.root && f.realRoot.toLowerCase() === f.root.toLowerCase())
    warn(`yol harf farkı: ${f.root} ↔ gerçek ${f.realRoot} (pnpm filter uyarıları; terminalde 'orbit' alias'ı)`);
  if (f.ahead > 0) warn(`push bekleyen ${f.ahead} commit (push kullanıcıya ait)`);
  if (f.worktrees > 1) warn(`kalan worktree: ${f.worktrees - 1} — önceki turdan Temp kalıntısı olabilir (git worktree list)`);
  if (f.email && f.allowedEmails?.length && !f.allowedEmails.includes(f.email))
    warn(`git kimliği izinli değil: ${f.email} — commit atma, kullanıcıya bildir`);

  for (const l of f.gate?.notice?.split("\n") ?? []) warn(l.replace(/^⚠ /, "")); // warn işareti kendisi koyar
  if (f.brokenGates?.length)
    warn(
      `kapı dosyası yok/boş: ${f.brokenGates.join(", ")} — güvenlik kapısı devre dışı olabilir; kullanıcıya bildir, işe başlama`,
    );
  if (f.docker === false) warn("docker yanıt vermiyor — Docker Desktop açık mı?");
  else if (f.containers) {
    for (const name of s.containers) {
      const c = f.containers.find((x) => x.name === name);
      if (!c) warn(`${name} yok`);
      else if (!/^Up\b/.test(c.status) || /unhealthy|starting/i.test(c.status)) warn(`${name}: ${c.status}`);
    }
    const strays = f.containers.filter(
      (c) => /^Up\b/.test(c.status) && /(^|\/)(redis|postgres)(:|$)/i.test(c.image) && !s.containers.includes(c.name),
    );
    if (strays.length) warn(`kalıntı container: ${strays.map((c) => c.name).join(", ")} (kullanıcıya silme komutunu öner)`);
  }
  if (f.listening?.length)
    warn(
      `${f.listening.join("/")} dinleniyor: pnpm dev açık — kapı/ölçüm öncesi kapatılmalı; Claude çalışırken kullanıcı test koşmamalı (BG-89)`,
    );
  if (f.migApplied !== null && f.migApplied !== undefined && f.migFiles > f.migApplied)
    warn(
      `${dev}'de ${f.migFiles - f.migApplied} bekleyen migration (uygulanan ${f.migApplied}, dosya ${f.migFiles}) — elle doğrulamadan önce kullanıcı 'pnpm db:migrate' koşmalı`,
    );

  if (f.source === "compact") {
    out.push("[orbit] bağlam sıkıştırıldı — devam etmeden önce:");
    if (f.turnFile) out.push(`  · tur dosyasını oku: ${toPosix(relative(f.root, f.turnFile))} (son rapor kartı, kararlar S…, açık maddeler)`);
    out.push(
      "  · değişmez kurallar: push kullanıcıda · commit öncesi DUR · kırmızı test yoksa bug kapanmaz · okuma/arama Read/Grep/Glob · orbit_dev'e yazma yok · kapı bash scripts/gate.sh",
    );
  }
  return out.join("\n");
}

export async function handle(input, deps = {}) {
  const gc = deps.guardConfig ?? loadGuardConfig();
  let cg = deps.commitGuardConfig;
  if (!cg) {
    try {
      cg = loadCommitGuardConfig();
    } catch {
      cg = null;
    }
  }
  const root = projectRoot(input, deps.env);
  const io = deps.io ?? realIo(root, settingsOf(gc).s.probeTimeoutMs, gc);
  const f = await collect(input, io, gc, cg);
  if (f.gate.alarm) io.notify("gate_lock_alarm");
  const text = render(f, gc);
  return f.gate.notice ? { action: "context", text, notice: f.gate.notice } : { action: "context", text };
}

if (isMain(import.meta.url)) runHook("session-start", (input) => handle(input));
