#!/usr/bin/env node
// .claude/hooks/tool-timing.mjs — PreToolUse / PostToolUse / PostToolUseFailure (Bash|PowerShell|Agent|Task) süre günlüğü.
//
// Pre: başlangıç anı `.claude/logs/.t/<tool_use_id>`; Post/Failure: `.claude/logs/tool-timing.jsonl`'a tek satır
// `{ ts, tool, cmd0, ms, ok }`. `cmd0` = komutun İLK kelimesi (baştaki `cd <dizin> &&`, env atamaları ve
// `env`/`time`… sarmalayıcıları atlanır, basename, `[A-Za-z0-9._-]{1,40}` değilse `?`); Agent/Task'ta `subagent_type`
// (arka planda başlatılan alt ajanda `ms` yalnızca başlatma süresidir; arka plan Bash'inde bitişe kadar). Komutun geri kalanı, env değerleri ve
// alt ajan brief'i asla yazılmaz.
// FAIL-OPEN: her durumda exit 0 ve boş stdout (PreToolUse'ta exit 2 aracı engellerdi; stdout JSON'u karar sayılır).
// Testler: tool-timing.test.mjs (node --test). Ses/bildirim: notify.mjs.
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const LOG_DIR = fileURLToPath(new URL("../logs/", import.meta.url));
const LOG = join(LOG_DIR, "tool-timing.jsonl");
const STARTS = join(LOG_DIR, ".t");
const MAX_LOG_BYTES = 5 * 1024 * 1024; // aşınca tool-timing.jsonl.1'e döner (tek yedek)
const STALE_MS = 60 * 60 * 1000; // Post'u hiç gelmeyen başlangıç işaretçileri
const SAFE_WORD = /^[A-Za-z0-9._-]{1,40}$/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
// `AD=değer` — değer tek tırnaklı, genişletmesiz çift tırnaklı ya da düz parçalardan oluşur. Kaçış (`\`), `$`
// (ANSI-C `$'…'`, `$(…)`, `$VAR`) ve backtick değeri kabuğun nasıl böleceği belirsiz kılar → atama burada biter ve
// ardından boşluk/sekme gelmediği için ilk kelime `?` olur (değer parçası asla yazılmaz).
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"(?:\\["\\]|[^"\\$`])*"|[^\s'"\\$`])*/;
const WRAPPERS = new Set(["env", "command", "builtin", "exec", "time", "nice", "nohup"]);
// baştaki `cd <dizin> &&` / `cd <dizin>;` — dizin atlanır (yazılmaz), asıl komut ölçülür
const CD_PREFIX = /^cd[ \t]+(?:'[^']*'|"(?:\\["\\]|[^"\\$`])*"|[^\s;&|'"\\$`]+)[ \t]*(?:&&|;)/;

const safe = (value) => (typeof value === "string" && SAFE_WORD.test(value) ? value : "?");

/** Komutun ilk kelimesi (env atamaları + sarmalayıcılar atlanır, basename); güvenli değilse `?` — parça yazılmaz. */
export function firstWord(command) {
  if (typeof command !== "string") return "?";
  let rest = command;
  for (;;) {
    rest = rest.replace(/^[ \t]+/, "");
    const cd = CD_PREFIX.exec(rest);
    if (cd) {
      rest = rest.slice(cd[0].length);
      continue;
    }
    const assignment = ASSIGNMENT.exec(rest);
    if (assignment) {
      rest = rest.slice(assignment[0].length);
      // yalnızca boşluk/sekme ayırıcıdır; `\`, `$`, backtick, `;`, unicode boşluk → beklenmeyen biçim
      if (rest !== "" && !/^[ \t]/.test(rest)) return "?";
      continue;
    }
    const word = /^[^ \t\n;&|()<>]*/.exec(rest)?.[0] ?? "";
    if (WRAPPERS.has(word)) {
      rest = rest.slice(word.length);
      continue;
    }
    return safe(word.split(/[\\/]/).pop());
  }
}

function cmd0Of(input) {
  const tool = input.tool_name;
  const toolInput = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  if (tool === "Bash" || tool === "PowerShell") return firstWord(toolInput.command);
  if (tool === "Agent" || tool === "Task") return safe(toolInput.subagent_type);
  return null;
}

function pruneStale(now) {
  for (const name of readdirSync(STARTS)) {
    try {
      const file = join(STARTS, name);
      if (now - statSync(file).mtimeMs > STALE_MS) unlinkSync(file);
    } catch {
      /* eşzamanlı Post silmiş olabilir */
    }
  }
}

function rotate() {
  try {
    if (statSync(LOG).size > MAX_LOG_BYTES) renameSync(LOG, `${LOG}.1`);
  } catch {
    /* henüz yok */
  }
}

export function handle(input, now) {
  const id = typeof input.tool_use_id === "string" && SAFE_ID.test(input.tool_use_id) ? input.tool_use_id : null;
  if (id === null) return;
  const event = input.hook_event_name;
  if (event === "PreToolUse") {
    mkdirSync(STARTS, { recursive: true });
    pruneStale(now);
    writeFileSync(join(STARTS, id), String(now));
    return;
  }
  if (event !== "PostToolUse" && event !== "PostToolUseFailure") return;
  const marker = join(STARTS, id);
  let start;
  try {
    start = Number(readFileSync(marker, "utf8"));
    unlinkSync(marker);
  } catch {
    return; // Pre koşmadı (hook sonradan eklendi / işaretçi temizlendi)
  }
  if (!Number.isFinite(start)) return;
  const line = {
    ts: new Date(now).toISOString(),
    tool: safe(input.tool_name),
    cmd0: cmd0Of(input),
    ms: Math.max(0, Math.round(now - start)),
    ok: event === "PostToolUse",
  };
  rotate();
  appendFileSync(LOG, JSON.stringify(line) + "\n");
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  // test kancası: iç hatada da exit 0 (tool-timing.test.mjs)
  const fault = process.env.ORBIT_HOOK_TEST_FAULT;
  if (fault === "throw") throw new Error("test fault");
  if (fault === "reject") void Promise.reject(new Error("test fault"));
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return;
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) return;
  handle(input, Date.now());
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) {
  const done = () => process.exit(0);
  process.on("uncaughtException", done);
  process.on("unhandledRejection", done);
  main().then(() => setImmediate(done), done);
}
