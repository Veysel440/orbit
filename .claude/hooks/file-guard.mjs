#!/usr/bin/env node
// .claude/hooks/file-guard.mjs — PreToolUse(Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Bash|PowerShell): dosya kapısı.
//
// Yazma (Edit/Write/MultiEdit/NotebookEdit + kabukta `>`/`>>`, tee, cp/mv, rm, touch, sed -i, perl -i, dd of=,
// curl -o, git rm/mv, PowerShell Set-Content/Out-File/Remove-Item…):
//   1. Hassas dosya (commit-guard forbiddenPaths: .env, anahtarlar, settings.local.json…) → ENGEL.
//   2. Kilitli migration (lockedRef'teki checksums.json'da olan dosya) → ENGEL; yeni migration numarası
//      kilitlilerin en büyüğünden büyük olmalı; migration dizininde glob → ENGEL; checksums.json yalnızca Edit/Write
//      ile ve kilitli satırları AYNEN koruyarak (yalnızca ekleme) → değilse ENGEL.
//   3. Koruma altındaki kapı dosyaları (protectedAsk: .claude/hooks/, .claude/settings.json…) → kapı kilidi KAPALIYKEN
//      ENGEL, açıkken KULLANICI ONAYI (K1.1 BL-243: hook `ask` auto modda soru çıkarmıyor). Kilit betiği, işaret dizini ve
//      kilit adı geçen komut / yürütülebilir dosya içeriği → kilitten bağımsız ENGEL (guard.config.json gateLock).
//   4. Repo dışı (tmp ve ~/.claude/projects dışında) → KULLANICI ONAYI (ask).
// Okuma (Read/Grep + kabukta cat/head/grep/source/`<`…): sır dosyası (.env, anahtarlar…) → ENGEL.
//
// Fail-closed (yazma araçlarında ve kabukta): config/manifest okunamazsa, girdi JSON değilse ya da iç hata → exit 2.
// Read/Grep'te iç hata fail-open (okuma engeli bir sır sızıntısı kapısıdır, kilitlenme kapısı değil).
// Tehdit modeli: kaza ve naif enjeksiyon; diske yazılmış betiğin içini görmez (commit-guard ile aynı).
// Kabuk hedef çıkarımı: _targets.mjs · yol çözümü: _paths.mjs · kilit durumu: _lib.mjs gateLockState.
// Testler: file-guard.test.mjs, file-guard.paths.test.mjs, hooks.contract.test.mjs.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

import { checkManifestWrite, lockedManifest, pad4 } from "./_manifest.mjs";
import { baseDir, braceExpand, globRe, hasGlob, resolveTarget } from "./_paths.mjs";
import { escapeRe, isForbiddenPath, loadConfig as loadCommitGuardConfig } from "./_policy.mjs";
import { commandText } from "./_shell.mjs";
import { bashTargets } from "./_targets.mjs";
import {
  canonicalPath,
  commandDir,
  expandRoot,
  gateLockPath,
  gateLockState,
  isInside,
  isMain,
  loadGuardConfig,
  matchesAny,
  projectRoot,
  runHook,
  rxList,
  samePath,
  toPosix,
} from "./_lib.mjs";

const READ_TOOLS = new Set(["Read", "Grep"]);

// ---------------------------------------------------------------------------
// Bağlam
// ---------------------------------------------------------------------------
export function buildCtx(input, deps = {}) {
  // K1 S4: kökler ve hedefler kanonik (8.3 kısa ad ↔ uzun ad, junction) — metin karşılaştırması kısa adlı repo yolunu
  // "repo dışı" sayıp kilitli migration'a deny yerine ask veriyordu
  const canon = deps.canonical ?? canonicalPath;
  const root = canon(projectRoot(input, deps.env));
  const cmdDir = canon(commandDir(input, deps.env ?? process.env));
  const gc = deps.guardConfig ?? loadGuardConfig();
  const cg = deps.commitGuardConfig ?? loadCommitGuardConfig();
  const roots = deps.roots ?? { tmp: tmpdir(), home: homedir() };
  const names = (gc.gateLock?.names ?? []).map((n) => escapeRe(n));
  return {
    root,
    cmdDir,
    canon,
    platform: deps.platform ?? process.platform,
    gc,
    cg,
    roots,
    migDir: canon(resolve(root, gc.migrations.dir)),
    manifest: canon(resolve(root, gc.migrations.manifest)),
    namePattern: new RegExp(gc.migrations.namePattern, "i"),
    readDenied: rxList(gc.readDenied),
    readAllowed: rxList(gc.readAllowed),
    protectedAsk: (gc.protectedAsk ?? []).map((p) => toPosix(p).toLowerCase()),
    outsideAllow: (gc.outsideRootAllow ?? []).map((p) => canon(resolve(expandRoot(p, roots)))),
    // K1.1 kapı kilidi: durum çağrı başına bir kez (test: deps.lockState); her zaman engelli yollar ve adlar
    lock: deps.lockState ?? gateLockState(gc, { home: roots.home }),
    alwaysDeny: (gc.gateLock?.alwaysDeny ?? []).map((p) => toPosix(p).toLowerCase()),
    markerDir: canon(dirname(gateLockPath(gc, roots.home))),
    lockNames: new RegExp(names.length ? names.join("|") : "(?!)", "i"),
    readdir: deps.readdir ?? ((p) => readdirSync(p)),
    readFile:
      deps.readFile ??
      ((p) => {
        try {
          return readFileSync(p, "utf8");
        } catch {
          return null;
        }
      }),
    gitShow:
      deps.gitShow ??
      ((ref, rel) => {
        try {
          return execFileSync("git", ["show", `${ref}:${rel}`], {
            cwd: root,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 5000,
          });
        } catch {
          return null;
        }
      }),
    _locked: undefined,
  };
}

// Migration manifesti: _manifest.mjs (manifestPairs, lockedManifest, applyEdits, checkManifestWrite; K1 arch delta 3 #8)

// ---------------------------------------------------------------------------
// Hedefler
// ---------------------------------------------------------------------------
// Kabuk hedef çıkarımı (bashTargets, psArgs, scriptedFiles, EXTRACTORS) _targets.mjs'te (K1 arch Y1).

/** Araç girdisinden hedefler. */
export function targetsOf(input) {
  const tool = input?.tool_name;
  const ti = input?.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  switch (tool) {
    case "Write":
      return [{ path: ti.file_path, mode: "write", content: String(ti.content ?? "") }];
    case "Edit":
      return [
        {
          path: ti.file_path,
          mode: "write",
          edits: [{ old_string: ti.old_string, new_string: ti.new_string, replace_all: ti.replace_all }],
        },
      ];
    case "MultiEdit":
      return [{ path: ti.file_path, mode: "write", edits: Array.isArray(ti.edits) ? ti.edits : [] }];
    case "NotebookEdit":
      return [{ path: ti.notebook_path, mode: "write" }];
    case "Read":
      return [{ path: ti.file_path, mode: "read" }];
    case "Grep": {
      const out = ti.path ? [{ path: ti.path, mode: "read" }] : [];
      // K1 sec N7: dosya adı süzgeci (`glob: ".env*"`) sır dosyasını seçebilir
      if (typeof ti.glob === "string" && ti.glob) out.push({ path: ti.path || ".", mode: "read", grepGlob: ti.glob });
      return out;
    }
    case "Bash":
    case "PowerShell":
      // göreli yol komutun cwd'sine göre; PowerShell'e bash heredoc/devamı uygulanmaz (K1 sec2 Y2)
      return bashTargets(ti.command, { powershell: tool === "PowerShell" }).map((t) => ({ ...t, shell: true }));
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------
// Karar (yol yardımcıları _paths.mjs'te)
// ---------------------------------------------------------------------------
const MAX_EXPANSION = 256;

/** Glob'lu mutlak yolu segment segment açar (dizin kısmı dahil; `ctx.readdir`); bash gibi gizli adlar yalnızca `.` desenle. */
export function expandPathGlob(absPattern, ctx) {
  const segs = toPosix(absPattern).split("/");
  const first = segs.findIndex((s) => hasGlob(s));
  if (first < 0) return [absPattern];
  let paths = [segs.slice(0, first).join("/") || "/"];
  for (let k = first; k < segs.length && paths.length; k++) {
    const seg = segs[k];
    const next = [];
    for (const dir of paths) {
      if (!hasGlob(seg)) {
        next.push(`${dir}/${seg}`);
        continue;
      }
      let entries;
      try {
        entries = ctx.readdir(dir);
      } catch {
        continue;
      }
      const re = globRe(seg, ctx.platform);
      for (const e of entries) if ((seg.startsWith(".") || !e.startsWith(".")) && re.test(e)) next.push(`${dir}/${e}`);
    }
    paths = next.slice(0, MAX_EXPANSION);
  }
  return paths;
}

// Grep `glob` süzgeci dizin dışına da iner (`**/`): örnek sır adlarıyla sınanır (salt joker `*`/`**/*` settings deny'a kalır)
const SECRET_SAMPLES = [
  ".env", ".env.local", ".env.production", "id_rsa", "id_ed25519", "server.pem", "server.key", "cert.p12", "cert.pfx",
  "x.jks", "x.p8", "x.ppk", "x.keystore", "x.tfstate", "x.tfvars", "x.secret", ".npmrc", ".pypirc", ".netrc", ".pgpass",
  ".git-credentials", ".htpasswd", "_netrc", "credentials.json", "service-account.json",
];

const isSecretName = (ctx, n) => matchesAny(ctx.readDenied, n) && !matchesAny(ctx.readAllowed, n);
const worstOf = (rs) =>
  rs.reduce((w, r) => (r.decision === "deny" || (r.decision === "ask" && w.decision === "allow") ? r : w), {
    decision: "allow",
  });

/** Korunan yolların repo-göreli listesi (protectedAsk + kilit betiği + migration dizini + manifest), küçük harf. */
const protectedRels = (ctx) => [
  ...ctx.protectedAsk.map((p) => p.replace(/\/$/, "")),
  ...ctx.alwaysDeny,
  toPosix(ctx.gc.migrations.dir).toLowerCase(),
  toPosix(ctx.gc.migrations.manifest).toLowerCase(),
];

// ---------------------------------------------------------------------------
// K1.1 kapı kilidi kararları
// ---------------------------------------------------------------------------
const UNLOCK_HINT = "kilidi sen aç, kendi terminalinden: node scripts/gate-unlock.mjs";

/** Korunan yol: kilit açıkken onay, kapalıyken engel (hook `ask` auto modda soru çıkarmıyor — K1.1 BL-243). */
const protectedDecision = (ctx, why) =>
  ctx.lock.open
    ? { decision: "ask", reason: `${why} — kapı kilidi açık; kullanıcı onayı gerekir.` }
    : { decision: "deny", reason: `${why} — kilit kapalı (${UNLOCK_HINT}).` };

/** Kilit betiği / işaret: kilitten bağımsız engel. */
const lockDeny = (why) => ({
  decision: "deny",
  reason: `${why} — kapı kilidi betiği ve işareti yalnızca kullanıcının; kilit açıkken de değişmez.`,
});

/** Korunan bir yola (ya da son segmentine) benzeyen çözülemeyen kuyruk → eşleşen korunan yol ya da undefined. */
const likeProtected = (tail, ctx) =>
  protectedRels(ctx).find((c) => {
    const last = c.split("/").pop();
    // `${X}settings.json` gibi `/`'suz bitişik kuyruk da (K1 sec3 S5); `cd .claude && … hooks/x` (K1.1)
    return (
      tail.endsWith(c) ||
      tail.includes(`/${c}/`) ||
      tail.endsWith(last) ||
      tail.includes(`/${last}/`) ||
      tail === last ||
      tail.startsWith(`${last}/`)
    );
  });

/** Eşleşen korunan yol için karar: kilit betiği her zaman engel, diğerleri kilide bağlı. */
const protectedOrLock = (ctx, like, why) =>
  ctx.alwaysDeny.includes(like) ? lockDeny(why) : protectedDecision(ctx, why);

/** Okuma: sır dosyası adı (glob/brace açılır — desenin kendi adı da sayılır; Grep glob örnek adlarla). K1 sec N7, sec2 Y3. */
function checkRead(t, r, ctx, unresolved) {
  // literal ad (dizin glob'unun arkasındaki `.env`, brace seçenekleri) doğrudan; glob'lu ad yalnızca açılımıyla
  const names = new Set([r.base, ...braceExpand(r.base)].filter((n) => !hasGlob(n)));
  if (r.glob && !unresolved) for (const p of expandPathGlob(r.abs, ctx)) names.add(basename(p));
  if (t.grepGlob) {
    const last = t.grepGlob.split(/[\\/]/).pop();
    const re = globRe(last, ctx.platform);
    if (!/^[*?]*$/.test(last)) for (const n of SECRET_SAMPLES) if (re.test(n)) names.add(n);
    for (const n of braceExpand(last)) if (!hasGlob(n)) names.add(n);
    for (const p of expandPathGlob(join(r.abs, last), ctx)) names.add(basename(p));
  }
  const secret = [...names].find((n) => isSecretName(ctx, n));
  return secret
    ? {
        decision: "deny",
        reason: `sır dosyası okunmaz: ${secret} — değer gerekiyorsa kullanıcıdan iste ya da betik kendisi okusun (gate.sh gibi).`,
      }
    : { decision: "allow" };
}

/**
 * Yazma glob'u: açılan her yol ayrıca denetlenir (`rm .claude/*` → settings.json). Dizin glob'u açılamazsa (K1 sec2 Y4):
 * kilitli migration adı → engel; desen korunan bir yola eşleşiyorsa kilide bağlı karar.
 */
function checkWriteGlob(t, r, ctx) {
  const expanded = expandPathGlob(r.abs, ctx);
  const results = expanded.map((p) => checkTarget({ ...t, path: p, shell: false, dirs: undefined }, ctx));
  if (!expanded.length && r.dirGlob) {
    const locked = lockedManifest(ctx);
    if (ctx.namePattern.test(r.base) && (locked === null || locked.pairs.has(r.base.toLowerCase())))
      results.push({ decision: "deny", reason: `kilitli migration düzenlenmez/silinmez: ${r.base} (glob'lu dizin yolu).` });
    const relPat = toPosix(relative(ctx.root, r.abs)).toLowerCase();
    const re = globRe(relPat, ctx.platform);
    const like =
      protectedRels(ctx).find((p) => re.test(p)) ??
      ctx.protectedAsk.find((q) => q.endsWith("/") && re.test(q + r.base.toLowerCase()));
    if (like) results.push(protectedOrLock(ctx, like, `glob'lu yol korunan yola eşleşiyor (${like})`));
  }
  return worstOf(results);
}

/** Kilitli migration ve checksums.json (yalnızca ekleme); migration dizininin kendisi. null = karar yok. */
function checkMigration(t, r, ctx, unresolved) {
  const { abs, base, glob } = r;
  const nameM = ctx.namePattern.exec(base);
  const inMig = !unresolved && !r.dirGlob && isInside(glob ? dirname(abs) : abs, ctx.migDir, ctx.platform);
  if (!inMig && !(unresolved && nameM)) return null;
  const locked = lockedManifest(ctx);
  if (locked === null)
    return { decision: "deny", reason: "migration manifesti okunamadı — kapı fail-closed (checksums.json yolu?)." };
  if (glob) return { decision: "deny", reason: "migration dizininde glob ile yazma/silme yasak — dosyayı açıkça adlandır." };
  if (!unresolved && samePath(abs, ctx.manifest, ctx.platform)) return checkManifestWrite(t, ctx, locked);
  // K1 sec N8: dizinin kendisi — taşıma/silme engel, içine kopyalama (hedef dizin) onay
  if (!unresolved && samePath(abs, ctx.migDir, ctx.platform))
    return t.removes
      ? { decision: "deny", reason: "migration dizini taşınamaz/silinemez (kilitli migration'lar içinde)." }
      : { decision: "ask", reason: "migration dizinine toplu yazma — dosyayı Write ile açıkça adlandır; kullanıcı onayı." };
  if (nameM) {
    if (locked.pairs.has(base.toLowerCase()))
      return {
        decision: "deny",
        reason: `kilitli migration düzenlenmez/silinmez: ${base} — push'lanmış dosya; yeni migration yaz (${pad4(locked.max + 1)}_…).`,
      };
    if (!unresolved && Number(nameM[1]) <= locked.max)
      return {
        decision: "deny",
        reason: `yeni migration numarası ${pad4(locked.max + 1)} ve üstü olmalı (kilitli en büyük ${pad4(locked.max)}): ${base}.`,
      };
  }
  return null;
}

/** Konum: kilit işareti/betiği, değişkenli yol kuyruğu, kapı dosyaları ve üst dizinleri, repo dışı. */
function checkLocation(t, r, ctx, unresolved) {
  const tail = toPosix(t.path).toLowerCase();
  if (t.cdRelative || unresolved) {
    if (ctx.lockNames.test(tail)) return lockDeny(`kapı kilidi yoluna yazma (${t.path})`);
    // K1 sec N6/sec2 Y9: çözülemeyen kuyruk korunan bir yola (ya da son segmentine) benziyorsa kilide bağlı karar
    const like = likeProtected(tail, ctx);
    if (like) {
      const kind = t.cdRelative ? "`cd` sonrası göreli yol" : "değişkenli yol";
      return protectedOrLock(ctx, like, `${kind} korunan yola benziyor (${like}) — çözülemez`);
    }
    if (t.cdRelative)
      return {
        decision: "ask",
        reason: `\`cd\` sonrası göreli yazma hedefi çözülemez (${t.path}) — mutlak yol ya da \`git -C\`/araç kullan.`,
      };
    return { decision: "allow" };
  }
  const { abs } = r;
  // K1.1: işaret dizini (repo dışında) — kilitten bağımsız engel
  if (isInside(abs, ctx.markerDir, ctx.platform)) return lockDeny(`kapı kilidi işaretine yazma (${abs})`);
  if (isInside(abs, ctx.root, ctx.platform)) {
    const rel = toPosix(relative(ctx.root, abs)).toLowerCase();
    if (ctx.alwaysDeny.includes(rel)) return lockDeny(`kapı kilidi betiği değişiyor (${rel})`);
    const hit = ctx.protectedAsk.find((p) => rel === p.replace(/\/$/, "") || (p.endsWith("/") && rel.startsWith(p)));
    if (hit) return protectedDecision(ctx, `kapı/ayar dosyası değişiyor (${rel})`);
    // K1.1 D2-A1: kilit betiğinin üst dizinini taşıma/silme — kilitten bağımsız engel (kopyalama aşağıda kilide bağlı)
    const aboveLock = ctx.alwaysDeny.find((p) => rel === "" || p.startsWith(`${rel}/`));
    if (aboveLock && t.removes) return lockDeny(`kilit betiğinin üst dizini taşınıyor/siliniyor (${rel || "."} ⊃ ${aboveLock})`);
    // K1 sec N8: korunan yolun ÜST dizini (taşıma/silme/kopyalama ile içerik değişir — `.claude`, `packages/db`, kök)
    const under = protectedRels(ctx).find((p) => rel === "" || p.startsWith(`${rel}/`));
    if (under) return protectedOrLock(ctx, under, `korunan yolun üst dizini değişiyor (${rel || "."} ⊃ ${under})`);
    return { decision: "allow" };
  }
  if (ctx.outsideAllow.some((d) => isInside(abs, d, ctx.platform))) return { decision: "allow" };
  return { decision: "ask", reason: `repo dışına yazma: ${abs}` };
}

export function checkTarget(t, ctx) {
  if (t?.cdBases?.length) return checkCdBases(t, ctx);
  if (t?.unknown) return checkUnknownWriter(t, ctx);
  if (!t?.path) return { decision: "allow" };
  const r = resolveTarget(t.path, ctx, baseDir(t, ctx));
  const unresolved = r.unresolved || Boolean(t.cdRelative) || (t.dirs ?? []).some((d) => /[$`%]/.test(d));
  if (t.mode === "read") return checkRead(t, r, ctx, unresolved);
  if (r.glob && !unresolved) {
    const worst = checkWriteGlob(t, r, ctx);
    if (worst.decision !== "allow") return worst;
  }
  if (isForbiddenPath(r.base, ctx.cg)) return { decision: "deny", reason: `hassas dosyaya yazılmaz/silinmez: ${r.base}.` };
  return checkMigration(t, r, ctx, unresolved) ?? checkLocation(t, r, ctx, unresolved);
}

/**
 * K1.1 S13 (D2-S1 + D3-S1): `cd` sonrası göreli hedef — eski kural (cdRelative: ad + kuyruk benzerliği + onay) ile literal
 * `cd` zincirinin her alt dizisine göre çözüm (boş = cd yok; alt kabuk / başarısız cd belirsizliği) birlikte değerlendirilir,
 * EN KATI karar alınır. Yapı gereği delta 3 öncesinden gevşek olamaz (file-guard.monotone.test.mjs).
 */
function checkCdBases(t, ctx) {
  const { cdBases, ...base } = t;
  const resolved = cdBases.map((dirs) => checkTarget({ ...base, cdRelative: false, dirs: [...dirs, ...(base.dirs ?? [])] }, ctx));
  return worstOf([...resolved, checkTarget(base, ctx)]);
}

/**
 * Hedefi komuttan çıkarılamayan yazıcı (git apply, patch, tar -x, unzip…; K1 sec M3): hedef dizin repo DIŞINDA izinli
 * köklerdeyse (Temp, ~/.claude/projects) geçer; repo dışı başka yerde onay; repo içinde (ya da hedefsiz) kapı dosyası
 * ezilebilir → kilide bağlı (K1.1 S6: kilit kapalıyken engel).
 */
function checkUnknownWriter(t, ctx) {
  let inRepo = true;
  if (t.path && !t.cdRelative) {
    const { abs, unresolved } = resolveTarget(t.path, ctx, baseDir(t, ctx));
    if (!unresolved && !isInside(abs, ctx.root, ctx.platform)) {
      if (ctx.outsideAllow.some((d) => isInside(abs, d, ctx.platform))) return { decision: "allow" };
      inRepo = false;
    }
  }
  const why = `\`${t.unknown}\` yazacağı dosyalar komuttan çıkarılamaz — kilitli migration/kapı dosyası ezilebilir`;
  return inRepo ? protectedDecision(ctx, why) : { decision: "ask", reason: `${why}; kullanıcı onayı.` };
}

// Kilit adını içeriğinde taşıyamayan yürütülebilir dosyalar (işareti yazacak yardımcı betik — K1.1)
const EXECUTABLE = /\.(m?[jt]sx?|c[jt]s|sh|bash|zsh|ps1|psm1|py|cmd|bat)$|(^|[\\/])package\.json$/i;

/**
 * K1.1: kilit adı (`gateLock.names`) geçen kabuk komutu (commit/tag MESAJI hariç) ya da korunan yollar dışındaki
 * yürütülebilir dosya içeriği → kilitten bağımsız engel. Bilinçli gizleme (ad parçalama) kabul edilen sınır.
 */
function lockMention(input, ctx) {
  const tool = input?.tool_name;
  const ti = input?.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  if (tool === "Bash" || tool === "PowerShell") {
    const hit = ctx.lockNames.exec(commandText(String(ti.command ?? ""), { ps: tool === "PowerShell" }));
    return hit ? lockDeny(`kapı kilidi adı (\`${hit[0]}\`) geçen komut`).reason : null;
  }
  const file = ti.file_path ?? ti.notebook_path;
  if (typeof file !== "string" || !EXECUTABLE.test(file)) return null;
  const edits = Array.isArray(ti.edits) ? ti.edits.map((e) => e?.new_string) : [];
  const content = [ti.content, ti.new_string, ti.new_source, ...edits].filter((x) => typeof x === "string").join("\n");
  const hit = ctx.lockNames.exec(content);
  if (!hit) return null;
  const { abs, unresolved } = resolveTarget(file, ctx, ctx.cmdDir);
  if (!unresolved && isInside(abs, ctx.root, ctx.platform)) {
    const rel = toPosix(relative(ctx.root, abs)).toLowerCase();
    // korunan yollarda (hook kodu ve testleri) içerik kuralı yok — oralar kilitle yönetilir
    if (ctx.protectedAsk.some((p) => rel === p.replace(/\/$/, "") || (p.endsWith("/") && rel.startsWith(p)))) return null;
  }
  return lockDeny(`kapı kilidi adını (\`${hit[0]}\`) içeren yürütülebilir dosya (${file})`).reason;
}

export function handle(input, ctx = buildCtx(input)) {
  const denies = [];
  const asks = [];
  const mention = lockMention(input, ctx);
  if (mention) denies.push(mention);
  for (const t of targetsOf(input)) {
    const r = checkTarget(t, ctx);
    if (r.decision === "deny") denies.push(r.reason);
    else if (r.decision === "ask") asks.push(r.reason);
  }
  if (denies.length) return { action: "deny", reasons: [...new Set(denies)] };
  if (asks.length) return { action: "ask", reason: [...new Set(asks)].join(" · ") };
  return { action: "allow" };
}

if (isMain(import.meta.url))
  runHook("file-guard", (input) => handle(input), {
    failClosed: (input) => !READ_TOOLS.has(input?.tool_name),
  });
