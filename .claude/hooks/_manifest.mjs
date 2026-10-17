// .claude/hooks/_manifest.mjs — migration manifesti (checksums.json) okuma ve "yalnızca ekleme" kuralı (K1 arch delta 3 #8:
// file-guard.mjs'ten ayrıldı). Saf: dosya/git okuması bağlamdaki enjekte `ctx.gitShow` / `ctx.readFile` ile.
// Bağlam: { gc.migrations, manifest, namePattern, gitShow, readFile, _locked }. Tüketen: file-guard.
// Testler: file-guard.test.mjs (manifestPairs, applyEdits, kilitli kayıt).
import { basename } from "node:path";

import { toPosix } from "./_shell.mjs";

/**
 * checksums.json'u biçimden bağımsız okur: `{ "0001_x.sql": "<sha>" }`, `{ "0001_x.sql": { … } }` ya da
 * `[{ "file": "0001_x.sql", "sha256": "…" }]`. Dönen: Map(dosya adı küçük harf → kaydın JSON'u); JSON değilse null.
 */
export function manifestPairs(text, namePattern) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  const pairs = new Map();
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const name = Object.values(item).find(
            (v) => typeof v === "string" && namePattern.test(basename(toPosix(v))),
          );
          if (name) {
            pairs.set(basename(toPosix(name)).toLowerCase(), JSON.stringify(item));
            continue;
          }
        }
        visit(item);
      }
      return;
    }
    if (!node || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node)) {
      const base = basename(toPosix(k));
      if (namePattern.test(base)) pairs.set(base.toLowerCase(), JSON.stringify(v));
      else visit(v);
    }
  };
  visit(data);
  return pairs;
}

/** Kilitli küme: lockedRef'teki manifest → yoksa HEAD → yoksa çalışma kopyası. Okunamazsa null (fail-closed). */
export function lockedManifest(ctx) {
  if (ctx._locked !== undefined) return ctx._locked;
  const rel = toPosix(ctx.gc.migrations.manifest);
  const sources = [
    () => ctx.gitShow(ctx.gc.migrations.lockedRef ?? "origin/main", rel),
    () => ctx.gitShow("HEAD", rel),
    () => ctx.readFile(ctx.manifest),
  ];
  for (const read of sources) {
    const text = read();
    if (text === null) continue;
    const pairs = manifestPairs(text, ctx.namePattern);
    if (pairs === null) continue;
    let max = 0;
    for (const name of pairs.keys()) max = Math.max(max, Number(ctx.namePattern.exec(name)?.[1] ?? 0));
    ctx._locked = { pairs, max };
    return ctx._locked;
  }
  ctx._locked = null;
  return null;
}

/** Edit/MultiEdit düzenlemelerini metne uygular; bir old_string bulunamazsa null (araç zaten başarısız olur). */
export function applyEdits(text, edits) {
  let out = text;
  for (const e of edits ?? []) {
    const oldS = String(e?.old_string ?? "");
    const newS = String(e?.new_string ?? "");
    if (!oldS || !out.includes(oldS)) return null;
    out = e.replace_all ? out.split(oldS).join(newS) : out.replace(oldS, () => newS);
  }
  return out;
}

export const pad4 = (n) => String(n).padStart(4, "0");

/** checksums.json yazımı: yalnızca Edit/Write, geçerli JSON, kilitli kayıtlar AYNEN (yalnızca ekleme). */
export function checkManifestWrite(t, ctx, locked) {
  let next;
  if (typeof t.content === "string") next = t.content;
  else if (t.edits) {
    next = applyEdits(ctx.readFile(ctx.manifest) ?? "", t.edits);
    if (next === null) return { decision: "allow" };
  } else
    return {
      decision: "deny",
      reason: "checksums.json yalnızca Edit/Write ile güncellenir (kabuk yönlendirmesi/silme yasak).",
    };
  const pairs = manifestPairs(next, ctx.namePattern);
  if (pairs === null) return { decision: "deny", reason: "checksums.json geçerli JSON olarak kalmalı." };
  for (const [name, entry] of locked.pairs)
    if (pairs.get(name) !== entry)
      return {
        decision: "deny",
        reason: `kilitli migration kaydı değiştirilemez/silinemez: ${name} (yalnızca yeni kayıt eklenebilir).`,
      };
  return { decision: "allow" };
}
