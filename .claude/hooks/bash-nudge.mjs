#!/usr/bin/env node
// .claude/hooks/bash-nudge.mjs — PreToolUse(Bash): dosya okuma/arama/yazma için kabuk yerine yerleşik araç.
//
// Neden: A7b'de izin listesinde olmayan cat/sed/grep çağrıları onay bekleyip toplam 27,9 dk takıldı (20,8 dk kritik
// yolda). Read/Grep/Glob/Edit/Write izin istemez, daha hızlıdır ve file-guard + format-file'dan geçer.
// Kural (H1 S5'in mekanik hâli): bir BORU HATTININ İLK komutu cat/head/tail/less/more, grep/egrep/fgrep/rg/ag/ack,
// find/fd/tree, sed, awk ise engellenir ve doğru araç söylenir. Boru içindeki tüketici (`git log | grep x`) serbest.
// Ayrıca `cat > dosya`, `cat <<EOF > dosya`, `echo … > dosya.ts` gibi kabukla dosya yazımı → Write/Edit.
// FAIL-OPEN: iç hatada exit 0. guard.config.json → nudge.enabled=false kapatır. Testler: bash-nudge.test.mjs.
import { bashDequote, cmdName, prepareCommand, rawWords, skipPrefix } from "./_shell.mjs";
import { isMain, loadGuardConfig, runHook } from "./_lib.mjs";

const TOOL_FOR = {
  cat: "Read",
  head: "Read (limit)",
  tail: "Read (offset)",
  less: "Read",
  more: "Read",
  grep: "Grep",
  egrep: "Grep",
  fgrep: "Grep",
  rg: "Grep",
  ag: "Grep",
  ack: "Grep",
  find: "Glob",
  fd: "Glob",
  tree: "Glob",
  awk: "Read/Grep",
  gawk: "Read/Grep",
};
const ECHO_TO_CODE = />{1,2}\s*["']?[^\s"'|;&]+\.(m?[jt]sx?|c[jt]s|json|md|ya?ml|sql|css|html|sh)["']?(\s|$)/i;

/**
 * Boru hattı başlarını döner: [{ word, args }]. Tırnak bilinçli; `|` sonrası tüketiciler dahil edilmez.
 * Baştaki `cd x &&`, env atamaları ve sarmalayıcılar atlanır.
 */
export function pipelineHeads(command) {
  const heads = [];
  let q = null;
  let start = 0;
  let isConsumer = false;
  let gtAt = -2; // son kaçışsız `>` (-2: yok)
  const { text } = prepareCommand(command); // tek ön işleme girişi; heredoc gövdesi komut değildir
  const flush = (end, nextConsumer) => {
    const chunk = text.slice(start, end);
    if (!isConsumer) heads.push(chunk);
    isConsumer = nextConsumer;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (q === '"' && c === "\\") i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      continue;
    }
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === ">") gtAt = i;
    if (c === "|" && gtAt === i - 1) continue; // kaçışsız `>|` yönlendirme, boru değil (K1 arch6 L / sec7 S7-2)
    if (c === "|" && text[i + 1] === "|") {
      flush(i, false);
      start = i + 2;
      i++;
      continue;
    }
    if (c === "|") {
      flush(i, true);
      start = i + 1;
      continue;
    }
    if (c === "&" && text[i + 1] === "&") {
      flush(i, false);
      start = i + 2;
      i++;
      continue;
    }
    if (c === ";" || c === "\n") {
      flush(i, false);
      start = i + 1;
    }
  }
  flush(text.length, false);
  return heads
    .map((h) => {
      // Atamalar + sarmalayıcılar (seçenekleriyle): `_shell.skipPrefix` — kapılarla aynı tablo (K1 arch delta 4 MAJOR-A)
      const words = rawWords(h.trim());
      const { i } = skipPrefix(words, 0, { decode: (w) => bashDequote(w) });
      const rest = words.slice(i).join(" ");
      const head = /^[^\s<>]+/.exec(rest)?.[0] ?? "";
      return { word: cmdName(bashDequote(head)), args: rest.slice(head.length) };
    })
    .filter((h) => h.word && h.word !== "cd");
}

/**
 * Yerleşik aracın karşılığı olmayan kullanımlar (K1 sec L6): `tail -f` (izleme), yalnızca BEGIN bloklu `awk` (dosya
 * okumaz, hesaplar), işlenenleri yalnızca `/dev/*` olan okuma (`head -c 16 /dev/urandom`).
 */
export function noToolEquivalent(word, args) {
  const argv = args.trim().split(/\s+/).filter(Boolean);
  if (word === "tail" && argv.some((a) => /^(-[a-zA-Z0-9]*[fF]|--follow(=.*)?)$/.test(a))) return true;
  if (
    (word === "awk" || word === "gawk") &&
    /^\s*(-[a-zA-Z]+\s+\S+\s+)*['"]\s*BEGIN\s*\{[^'"]*\}\s*['"]\s*$/.test(args) &&
    !/\bsystem\s*\(|\bgetline\b|\|/.test(args) // K1 sec N17: komut çalıştıran BEGIN istisna değil
  )
    return true;
  const operands = argv.filter((a) => !a.startsWith("-") && !/^\d+$/.test(a));
  return operands.length > 0 && operands.every((a) => /^["']?\/dev\//.test(a));
}

export function handle(input, gc = loadGuardConfig()) {
  if (gc?.nudge?.enabled === false) return { action: "allow" };
  if (input?.tool_name !== "Bash") return { action: "allow" };
  const command = String(input?.tool_input?.command ?? "");
  const reasons = [];
  for (const { word, args } of pipelineHeads(command)) {
    if (word === "cat" && /(^|\s)>{1,2}\s*\S/.test(args)) {
      reasons.push("`cat > dosya` / heredoc ile dosya yazma → Write aracı (file-guard + biçimlendirme ondan geçer).");
      continue;
    }
    if (word === "sed") {
      reasons.push(
        /(^|\s)(-[a-zA-Z]*i|--in-place)/.test(args)
          ? "`sed -i` → Edit aracı (file-guard + biçimlendirme ondan geçer)."
          : "`sed` ile okuma → Read aracı (offset/limit ile satır aralığı).",
      );
      continue;
    }
    if (TOOL_FOR[word] && noToolEquivalent(word, args)) continue;
    if (TOOL_FOR[word]) {
      reasons.push(`\`${word}\` → ${TOOL_FOR[word]} aracı (izin istemez, daha hızlı; CLAUDE.md okuma/arama kuralı).`);
      continue;
    }
    if ((word === "echo" || word === "printf") && ECHO_TO_CODE.test(args))
      reasons.push("Kabukla kaynak/yapılandırma dosyası yazma → Write/Edit aracı.");
  }
  if (!reasons.length) return { action: "allow" };
  return { action: "deny", reasons: [...new Set(reasons), "Aynı işi yerleşik araçla şimdi tekrar yap."] };
}

if (isMain(import.meta.url)) runHook("bash-nudge", (input) => handle(input));
