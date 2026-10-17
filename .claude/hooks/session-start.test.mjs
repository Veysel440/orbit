// node --test .claude/hooks/session-start.test.mjs — oturum başı ortam sağlığı (io sahte; yazma yok).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { GUARD_CONFIG_URL } from "./_lib.mjs";
import { collect, handle, render } from "./session-start.mjs";

const gc = JSON.parse(readFileSync(GUARD_CONFIG_URL, "utf8"));
const cg = { allowedEmails: ["veysel.tulu20@gmail.com"] };
const ROOT = process.platform === "win32" ? "C:\\Users\\V\\desktop\\orbit" : "/home/v/desktop/orbit";
// orbit_dev sondası salt okuma oturumuyla (db-guard reçetesi); bu anahtar dışındaki psql çağrısı null döner → test kırılır
const MIG_PROBE =
  "docker exec -e PGOPTIONS=-c default_transaction_read_only=on orbit-postgres psql -U orbit_migrator -d orbit_dev -Atc SELECT coalesce(max(version), 0) FROM schema_migrations";

function fakeIo(over = {}) {
  const runs = {
    "git status --porcelain=v2 --branch": "# branch.oid abc\n# branch.head main\n# branch.ab +0 -0\n",
    "git worktree list --porcelain": `worktree ${ROOT}\nHEAD abc\nbranch refs/heads/main\n`,
    "git var GIT_AUTHOR_IDENT": "Veysel Tülü <veysel.tulu20@gmail.com> 1 +0300",
    "docker ps -a --format {{.Names}}|{{.Status}}|{{.Image}}":
      "orbit-postgres|Up 2 hours (healthy)|postgres:16\norbit-redis|Up 2 hours (healthy)|redis:7-alpine\n",
    [MIG_PROBE]: "7\n",
    ...(over.runs ?? {}),
  };
  return {
    root: ROOT,
    calls: [],
    run(cmd, args) {
      const k = [cmd, ...args].join(" ");
      this.calls.push(k);
      return k in runs ? runs[k] : null;
    },
    realpath: (p) => over.realpath ?? p,
    readdir: () => over.files ?? ["0001_outbox.sql", "0007_processed_events_append_only.sql", "checksums.json"],
    port: async (p) => (over.ports ?? []).includes(p),
    latestAudit: () => over.audit ?? null,
    // kapı dosyası içeriği: yorum/boşluktan ibaret (N20) ya da yok → uyarı; normal modül → sessiz
    read: (p) => (over.brokenGate && p.endsWith(over.brokenGate) ? "// boş\n\n" : over.missingGate && p.endsWith(over.missingGate) ? null : 'import x from "./y.mjs";\n'),
  };
}
const text = async (over, source = "startup") => render(await collect({ source }, fakeIo(over), gc, cg), gc);

test("sağlıklı ortam: tek durum satırı, uyarı yok", async () => {
  const t = await text({});
  assert.equal(t.split("\n").length, 1, t);
  assert.match(t, /\[orbit\] oturum \(startup\) · main · değişen 0 dosya/);
});

test("bu oturumlarda elle yakalanan sorunlar uyarı olur", async () => {
  const t = await text({
    realpath: ROOT.replace("desktop", "Desktop"),
    runs: {
      "git status --porcelain=v2 --branch": "# branch.head main\n# branch.ab +6 -0\n1 .M N... a.ts\n",
      "git worktree list --porcelain": `worktree ${ROOT}\nworktree /tmp/h1-wt\n`,
      "git var GIT_AUTHOR_IDENT": "X <x@ethis.tr> 1 +0300",
      "docker ps -a --format {{.Names}}|{{.Status}}|{{.Image}}":
        "orbit-postgres|Up 1 hour (unhealthy)|postgres:16\nelated_moore|Up 11 days|redis:7-alpine\n",
      [MIG_PROBE]: "6\n",
    },
    ports: [4000, 3000],
    brokenGate: "db-guard.mjs",
    missingGate: "_targets.mjs",
  });
  for (const re of [
    /kapı dosyası yok\/boş: db-guard\.mjs, _targets\.mjs/,
    /yol harf farkı/,
    /push bekleyen 6 commit/,
    /kalan worktree: 1/,
    /git kimliği izinli değil: x@ethis\.tr/,
    /orbit-postgres: Up 1 hour \(unhealthy\)/,
    /orbit-redis yok/,
    /kalıntı container: elated_moore/,
    /4000\/3000 dinleniyor/,
    /1 bekleyen migration/,
  ])
    assert.match(t, re);
});

test("docker yoksa tek uyarı; DB sorgusu denenmez", async () => {
  const io = fakeIo({ runs: { "docker ps -a --format {{.Names}}|{{.Status}}|{{.Image}}": null } });
  const t = render(await collect({ source: "resume" }, io, gc, cg), gc);
  assert.match(t, /docker yanıt vermiyor/);
  assert.ok(!io.calls.some((c) => c.startsWith("docker exec")));
});

test("compact: tur dosyası ve değişmez kurallar bağlama eklenir", async () => {
  const t = await text({ audit: ROOT + (process.platform === "win32" ? "\\docs\\audits\\2026-09\\k1.md" : "/docs/audits/2026-09/k1.md") }, "compact");
  assert.match(t, /bağlam sıkıştırıldı/);
  assert.match(t, /docs\/audits\/2026-09\/k1\.md/);
  assert.match(t, /push kullanıcıda/);
});

test("handle: context sonucu döner", async () => {
  const r = await handle({ source: "startup" }, { guardConfig: gc, commitGuardConfig: cg, io: fakeIo({}), env: { CLAUDE_PROJECT_DIR: ROOT } });
  assert.equal(r.action, "context");
});
