// .claude/hooks/_targets.mjs — kabuk komutunun okuduğu / yazdığı yolların çıkarımı (K1 arch Y1: file-guard'dan ayrıldı).
// Saf (I/O yok), karar vermez. Hedef: { path, mode: "read" | "write", unknown?, cdRelative?, dirs?, removes? }
//   removes    — hedef silinir/taşınır (rm, mv kaynağı, Remove-Item, git rm/mv): dizinin kendisi korunuyorsa engel (K1 N8)
//   unknown    — yazacağı dosyalar komuttan çıkarılamayan yazıcı (git apply, tar -x…); path varsa hedef dizin
//   cdRelative — aynı komutta herhangi bir `cd` sonrası göreli yol (eski kural: ad + kuyruk benzerliği + onay)
//   cdBases    — K1.1 S13: literal `cd` hedeflerinin TÜM alt dizileri (boş = cd yok dahil; alt kabuk / başarısız cd hangi
//                `cd`'lerin etkili olduğunu belirsiz kılar); file-guard her birini çözer, eski kuralla birlikte en katıyı alır
//   dirs       — `git -C` yolları (göreli hedef bunlara göre çözülür)
// Yeni yazıcı: EXTRACTORS tablosuna satır. Tüketen: file-guard. Testler: file-guard.test.mjs, file-guard.paths.test.mjs.
import { basename, dirname } from "node:path";

import {
  chdirPrefix,
  cmdName,
  commandBodies,
  gitCommand,
  isChdir,
  prepareCommand,
  splitSegments,
  stripPrefix,
  stripRedirections,
  tokenize,
  toPosix,
  withSubstitutions,
} from "./_shell.mjs";

export const SINK = /^(\/dev\/(null|stdout|stderr|tty|fd\/\d+)|nul|con)$/i;
// `--output=x`, `--outputFile.junit=x`, `--out-dir x` … — herhangi bir aracın dosya çıktısı seçeneği (K1 H1)
const OUTPUT_OPT =
  /^--(output(-?(file|document|directory|dir))?|out-?(file|dir)|outdir|log-?file|report-?file)(\.[\w-]+)?(?:=(.*))?$/i;
const ABS_OR_HOME = /^([A-Za-z]:[\\/]|[\\/]|~)/;
// PowerShell .NET dosya yazımı: hedef ifade içinde → bilinmez yazıcı (K1 sec N10)
const DOTNET_WRITE = /\[(System\.)?IO\.(File|Directory)\]::(Write|Append|Copy|Move|Delete|Replace|Create|Open)\w*/i;

/** sed/grep/rg/awk/perl: betik/desen argümanını atlayıp dosya argümanlarını döner. */
export function scriptedFiles(args) {
  const files = [];
  let scriptGiven = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (["-e", "-f", "--expression", "--file", "--regexp"].includes(a)) {
      scriptGiven = true;
      i++;
      continue;
    }
    if (/^(-e|-f).+|^--(expression|file|regexp)=/.test(a)) {
      scriptGiven = true;
      continue;
    }
    if (a.startsWith("-")) continue;
    files.push(a);
  }
  return scriptGiven ? files : files.slice(1);
}

// ---------------------------------------------------------------------------
// PowerShell parametreleri (K1 sec M3/N10): önek kabul edilir (`-Pat` ≡ `-Path`); anahtar (`-Force`) yolu yutmaz
// ---------------------------------------------------------------------------
const PS_PATH = ["-path", "-literalpath", "-pspath", "-filepath", "-destination", "-destinationpath", "-newname", "-outfile"];
const PS_VALUE = [
  "-value", "-encoding", "-itemtype", "-type", "-name", "-include", "-exclude", "-filter", "-erroraction",
  "-warningaction", "-credential", "-stream", "-delimiter", "-totalcount", "-tail", "-head", "-first", "-last",
  "-readcount", "-inputobject", "-width", "-target", "-outvariable", "-errorvariable", "-uri", "-method", "-body",
];
const PS_SWITCH = ["-recurse", "-force", "-whatif", "-confirm", "-passthru", "-nonewline", "-append", "-noclobber", "-raw", "-wait", "-container"];
const PS_ALIAS = { "-lp": "-literalpath", "-ea": "-erroraction", "-wa": "-warningaction", "-ov": "-outvariable", "-ev": "-errorvariable" };
const PS_ALL = [...PS_PATH, ...PS_VALUE, ...PS_SWITCH];

/** Parametre adı → tam ad; belirsiz önek yol alabiliyorsa "?path", yoksa (anahtar olabilir) "?switch". */
export function psName(raw) {
  const n = raw.toLowerCase();
  if (PS_ALL.includes(n)) return n;
  if (PS_ALIAS[n]) return PS_ALIAS[n];
  const cands = PS_ALL.filter((f) => f.startsWith(n));
  if (cands.length === 1) return cands[0];
  if (cands.some((c) => PS_PATH.includes(c))) return "?path";
  return "?switch"; // bilinmeyen ya da anahtar olabilen önek: sonraki kelimeyi yutmaz (konumsal kalır → yazıcıda hedef)
}

/** PowerShell argümanları → { params: Map(tam ad → değerler), positional } (`-Ad:değer`, `a,b` listeleri çözülür). */
export function psArgs(args) {
  const params = new Map();
  const positional = [];
  const list = (v) =>
    String(v ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  const put = (k, vs) => params.set(k, [...(params.get(k) ?? []), ...vs]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^-[a-z]/i.test(a)) {
      const colon = a.indexOf(":");
      const name = psName(colon < 0 ? a : a.slice(0, colon));
      if (colon >= 0) put(name, list(a.slice(colon + 1)));
      else if (PS_SWITCH.includes(name) || name === "?switch") put(name, []);
      else put(name, list(args[++i]));
      continue;
    }
    positional.push(...list(a));
  }
  return { params, positional };
}
const psGet = (ps, names) => names.flatMap((n) => ps.params.get(n) ?? []);

// ---------------------------------------------------------------------------
// Çıkarıcılar: c = { cmd, args, nonOpt, toks, write, read, unknown }
// ---------------------------------------------------------------------------
const writeAll = (c) => c.nonOpt.forEach(c.write);
const removeAll = (c) => c.nonOpt.forEach(c.remove);
const readAll = (c) => c.nonOpt.forEach(c.read);

/**
 * cp/mv/install/rsync/scp: `-t DİZİN` / `--target-directory=DİZİN`, yoksa son konumsal argüman hedef. Hedef dizin olabilir →
 * kaynağın adıyla da (`dizin/<kaynak adı>`) denetlenir (fazla yaklaşım; dosya hedefinde zararsız).
 */
const copyLike = (srcMode) => (c) => {
  let dest;
  const rest = [];
  for (let i = 0; i < c.args.length; i++) {
    const a = c.args[i];
    if (a === "-t" || a === "--target-directory") dest = c.args[++i];
    else if (/^--target-directory=/.test(a)) dest = a.slice(a.indexOf("=") + 1);
    else if (/^-t./.test(a)) dest = a.slice(2);
    else if (!a.startsWith("-")) rest.push(a);
  }
  if (dest === undefined) {
    if (rest.length < 2) return;
    dest = rest.pop();
  }
  c.write(dest);
  for (const src of rest) {
    (srcMode === "write" ? c.remove : c.read)(src);
    c.write(`${dest.replace(/[\\/]+$/, "")}/${basename(toPosix(src))}`);
  }
};

function tar(c) {
  const flags = c.args.filter((a) => a.startsWith("-") || /^[a-zA-Z]+$/.test(a)).join(" ");
  const extract = /(^|\s)(-[a-zA-Z]*x|x[a-zA-Z]*(\s|$)|--extract|--get)/.test(flags);
  const fi = c.args.findIndex((a) => /^-[a-zA-Z]*f$/.test(a) || a === "--file");
  const file = fi >= 0 ? c.args[fi + 1] : c.args.find((a) => /^--file=/.test(a))?.slice(7);
  const ci = c.args.findIndex((a) => a === "-C" || a === "--directory");
  if (extract) {
    c.read(file);
    c.unknown("tar -x", ci >= 0 ? c.args[ci + 1] : undefined);
  } else if (/(^|\s)(-[a-zA-Z]*[cru]|[cru][a-zA-Z]*(\s|$)|--create|--append|--update)/.test(flags)) c.write(file);
}

function unarchive(c) {
  if (c.cmd === "unzip" && c.args.some((a) => /^-[a-zA-Z]*[lvt]/.test(a))) return; // listeleme/test
  const di = c.args.findIndex((a) => a === "-d" || /^-(destinationpath|o)$/i.test(a));
  const inline = c.args.find((a) => /^-o./.test(a) && c.cmd.startsWith("7z"));
  c.unknown(c.cmd, di >= 0 ? c.args[di + 1] : inline?.slice(2));
}

function git(c) {
  const g = gitCommand(c.toks);
  if (!g) return;
  // `git -C <dizin>`: göreli hedef o dizine göre (K1 sec N9)
  const w = (p) => c.write(p, g.chdirs);
  const r = (p) => c.read(p, g.chdirs);
  const ga = g.args;
  const nonOpt = ga.filter((a) => !a.startsWith("-"));
  const dashdash = ga.indexOf("--");
  const afterDashDash = dashdash >= 0 ? ga.slice(dashdash + 1) : [];
  if (["rm", "mv"].includes(g.sub)) nonOpt.forEach((p) => c.remove(p, g.chdirs));
  if (["clone", "init"].includes(g.sub)) nonOpt.forEach(w);
  if (g.sub === "worktree" && ga[0] === "add") nonOpt.slice(1).forEach(w);
  // checkout: ref mi yol mu ayırt edilmez → tüm konumsal argümanlar yazma hedefi (dal adı repo içi var olmayan yol → izin)
  if (g.sub === "checkout") nonOpt.forEach(w);
  if (g.sub === "restore" && (!ga.includes("--staged") || ga.some((a) => /^(-W|--worktree)$/.test(a))))
    (dashdash >= 0 ? afterDashDash : nonOpt).forEach(w);
  // okuma komutunun dosya çıktısı (`format-patch -o`, `archive -o`) ve okuma kaynakları (K1 sec H1)
  for (let i = 0; i < ga.length; i++) {
    if (ga[i] === "-o" && (g.sub === "format-patch" || g.sub === "archive")) w(ga[i + 1]);
    if (ga[i] === "--contents") r(ga[i + 1]);
    if (/^--contents=/.test(ga[i])) r(ga[i].slice(11));
  }
  if (ga.includes("--no-index")) nonOpt.forEach(r);
  if (["apply", "am"].includes(g.sub) && !ga.some((a) => /^--(check|stat|numstat|summary|cached)$/.test(a)))
    c.unknown(`git ${g.sub}`);
}

const PATHS = ["-path", "-literalpath", "-pspath", "-filepath", "?path"];

/** PowerShell yazıcı cmdlet'i: yol parametreleri + TÜM konumsal argümanlar hedef (K1 sec N10 — fazla yaklaşım güvenli yön). */
function psWriter(c) {
  const ps = psArgs(c.args);
  const removes = /^(remove-item|ri|del|erase|rd|rmdir)$/.test(c.cmd);
  const paths = [...psGet(ps, [...PATHS, "-outfile"]), ...ps.positional];
  paths.forEach(removes ? c.remove : c.write);
  // K1 sec2 Y10: New-Item -Path <dizin> -Name <ad> → <dizin>/<ad>
  if (/^(new-item|ni)$/.test(c.cmd))
    for (const n of psGet(ps, ["-name"])) for (const d of paths.length ? paths : ["."]) c.write(`${d.replace(/[\\/]+$/, "")}/${n}`);
}
function psReader(c) {
  const ps = psArgs(c.args);
  [...psGet(ps, PATHS), ...ps.positional].forEach(c.read);
}
function psCopyMove(c) {
  const ps = psArgs(c.args);
  const named = psGet(ps, ["-path", "-literalpath", "-pspath"]);
  const src = named.length ? named : ps.positional.slice(0, 1);
  const rest = named.length ? ps.positional : ps.positional.slice(1);
  const dest = psGet(ps, ["-destination", "-destinationpath", "-newname"])[0] ?? rest[0];
  const moves = /^(move|mi|move-item|rename-item|ren|rni)$/.test(c.cmd);
  src.forEach(moves ? c.remove : c.read);
  psGet(ps, ["?path"]).forEach(c.write); // belirsiz önekli yol: kaynak mı hedef mi bilinmez → yazma
  rest.slice(dest === rest[0] ? 1 : 0).forEach(c.write);
  if (dest && /^(rename-item|ren|rni)$/.test(c.cmd)) {
    for (const s of src) c.write(`${dirname(toPosix(s))}/${dest}`); // -NewName kaynağın dizininde
  } else if (dest) {
    c.write(dest);
    for (const s of src) c.write(`${dest.replace(/[\\/]+$/, "")}/${basename(toPosix(s))}`);
  }
}
function psWebOut(c) {
  psGet(psArgs(c.args), ["-outfile"]).forEach(c.write);
}

const table = (names, fn) => Object.fromEntries(names.split(" ").map((n) => [n, fn]));
export const EXTRACTORS = {
  ...table("tee truncate touch mkdir", writeAll),
  ...table("rm unlink shred rmdir", removeAll),
  ...table("cp install rsync scp", copyLike("read")),
  mv: copyLike("write"),
  ln: (c) => c.nonOpt.length && c.write(c.nonOpt.at(-1)),
  patch: (c) => !c.args.includes("--dry-run") && c.unknown("patch"),
  tar,
  ...table("unzip 7z 7za expand-archive", unarchive),
  ...table("sed perl", (c) =>
    scriptedFiles(c.args).forEach(
      c.args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place")) ? c.write : c.read,
    ),
  ),
  ...table("grep egrep fgrep rg awk gawk", (c) => scriptedFiles(c.args).forEach(c.read)),
  ...table("cat head tail less more nl strings xxd od base64 source .", readAll),
  dd: (c) => {
    for (const a of c.args) {
      if (/^of=/.test(a)) c.write(a.slice(3));
      if (/^if=/.test(a)) c.read(a.slice(3));
    }
  },
  ...table("curl wget", (c) => {
    for (let i = 0; i < c.args.length; i++)
      if (["-o", "--output", "-O", "--output-document"].includes(c.args[i]) && c.args[i + 1] && c.args[i + 1] !== "-")
        c.write(c.args[i + 1]);
  }),
  eslint: (c) => c.args.forEach((a, i) => a === "-o" && c.write(c.args[i + 1])),
  git,
  ...table(
    "set-content add-content out-file new-item remove-item clear-content tee-object export-csv export-clixml " +
      "start-transcript ni ri del erase sc ac md rd rmdir",
    psWriter,
  ),
  ...table("copy-item move-item rename-item cpi mi ren rni copy move", psCopyMove),
  ...table("get-content gc type import-csv import-clixml", psReader),
  ...table("invoke-webrequest iwr invoke-restmethod irm", psWebOut),
};

const LITERAL_CD = /^(cd|chdir|pushd|set-location|sl|push-location)$/;

/**
 * K1.1 D2-S1: literal dizin değiştirme hedefi — `cd x`, `cd -P x`, `pushd x`, `Set-Location [-Path|-LiteralPath] x`.
 * Tek konumsal argüman; değişkenli/glob'lu, `~`, `-`, argümansız, popd/Pop-Location → null (çözülemez).
 */
export function literalCdTarget(toks) {
  const argv = stripPrefix(toks);
  if (!LITERAL_CD.test(cmdName(argv[0]))) return null;
  const pos = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (/^-(path|literalpath|lp)$/i.test(a)) pos.push(argv[++i]);
    else if (a !== "--" && !/^-[PLe@]+$/.test(a)) pos.push(a);
  }
  const p = pos.length === 1 ? pos[0] : null;
  return p && p !== "-" && !p.startsWith("-") && !p.startsWith("~") && !/[$`%*?[{]/.test(p) ? p : null;
}

/** Kabuk komutunun yazdığı / okuduğu yollar (en iyi çaba; tırnaklar çözülür, değişkenli yollar ham kalır). */
export function bashTargets(command, { powershell = false } = {}) {
  const out = [];
  // tek ön işleme girişi (K1 arch5 F): PowerShell'de heredoc / `\⏎` yok, backtick soyulur; bash'te mesaj dışı heredoc
  // gövdesi komut gibi (sec2 Y1)
  const { text, bodies } = prepareCommand(command, { ps: powershell });
  for (const body of commandBodies(text, bodies)) out.push(...bashTargets(body));
  if (DOTNET_WRITE.test(text)) out.push({ path: null, mode: "write", unknown: "[IO.File]::…" });
  let afterCd = false; // herhangi bir dizin değişikliği oldu → eski kural (K1 arch M2)
  let cds = []; // literal `cd` hedefleri, sırayla; çözülemeyen `cd` sonrası null (yalnızca eski kural)
  for (const seg of withSubstitutions(splitSegments(text, { ps: powershell }), { ps: powershell })) {
    const toks = tokenize(seg.raw, { ps: powershell });
    if (isChdir(toks)) {
      afterCd = true; // sonraki göreli yollar komutun cwd'sine göre çözülemez (K1 arch M2)
      const lit = chdirPrefix(toks) ? null : literalCdTarget(toks);
      cds = lit !== null && cds !== null ? [...cds, lit] : null;
      // `env -C x tee y` segmentin kendi hedefi de dizin değişikliğinden sonra (K1 sec5 R5); düz `cd` hedef üretmez
      if (!chdirPrefix(toks)) continue;
    }
    const segStart = out.length;
    for (let i = 0; i < toks.length; i++) {
      const w = /^(\d*|&|\{\w+\})(>\||>>?)(.*)$/.exec(toks[i]); // `>|` önce (K1 arch6 L: `|` hedef sanılıyordu)
      if (w) {
        const target = w[3] || toks[i + 1] || "";
        if (target && !target.startsWith("&") && !SINK.test(target)) out.push({ path: target, mode: "write" });
        continue;
      }
      const r = /^(\d*)<(?![<(])(.*)$/.exec(toks[i]);
      if (r) {
        const src = r[2] || toks[i + 1] || "";
        if (src && !SINK.test(src)) out.push({ path: src, mode: "read" });
      }
    }
    const argv = stripRedirections(stripPrefix(toks)); // gitCommand ile aynı sıra (K1 arch5 E)
    if (!argv.length) continue;
    const cmd = cmdName(argv[0]);
    const args = argv.slice(1);
    const push = (mode, extra) => (p, dirs) =>
      p && out.push({ path: p, mode, ...(Array.isArray(dirs) && dirs.length ? { dirs } : {}), ...extra });
    const c = {
      cmd,
      args,
      toks,
      nonOpt: args.filter((a) => !a.startsWith("-")),
      write: push("write"),
      remove: push("write", { removes: true }),
      read: push("read"),
      unknown: (label, dest) => out.push({ path: dest ?? null, mode: "write", unknown: label }),
    };
    for (let i = 0; i < args.length; i++) {
      const m = OUTPUT_OPT.exec(args[i]);
      if (m) c.write(m[6] !== undefined ? m[6] : args[i + 1]);
    }
    EXTRACTORS[cmd]?.(c);
    if (afterCd)
      for (const t of out.slice(segStart)) {
        if (!t.path || ABS_OR_HOME.test(t.path) || /[$`%]/.test(t.path)) continue;
        t.cdRelative = true;
        if (cds !== null && cds.length <= MAX_CD_CHAIN) t.cdBases = subsequences(cds);
      }
  }
  return out;
}

const MAX_CD_CHAIN = 4; // 2^4 = 16 çözüm; üstünde yalnızca eski kural (cdRelative)

/** Dizinin tüm alt dizileri, sıra korunarak (boş dahil). */
const subsequences = (xs) =>
  xs.reduce((acc, x) => [...acc, ...acc.map((s) => [...s, x])], [[]]);
