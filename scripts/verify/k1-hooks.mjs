#!/usr/bin/env node
// scripts/verify/k1-hooks.mjs — K1 elle doğrulamasının vaka koşucusu (scripts/verify/k1.sh çağırır).
// Her vaka gerçek hook'u alt süreçte, gerçek JSON girdisiyle koşar; çıktı satırı: <açıklama>\t<gerçek karar>\t<beklenen>.
// Karar: allow (exit 0) · deny (exit 2) · ask (exit 0 + permissionDecision "ask") · hata(<exit>). Yazma yapmaz.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const HOOKS = join(ROOT, '.claude', 'hooks');
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

const deny = (cmd) => [`engel: ${cmd}`, 'commit-guard', bash(cmd), 'deny'];
const allow = (hook, cmd) => [`izin: ${cmd}`, hook, bash(cmd), 'allow'];
const CASES = [
  // BL-206 / BL-207 / BL-205 — K1-RED (git co ortama bağlı: alias yoksa git kendisi hata verir → listede değil)
  ...[
    `"git" push origin main`,
    `'git' push --force`,
    `G=git; $G push origin main`,
    `$(echo git) push origin main`,
    `git -c alias.ci='!git push origin main' ci`,
    `git config alias.p '!git push'`,
    `eval "git push"`,
    `env -S 'git push origin main'`,
    `echo push | xargs git`,
    `printf 'git push' | bash`,
    `git commit-tree HEAD^{tree} -m x`,
    `git update-ref refs/heads/main abc1234`,
    `git cherry-pick abc1234`,
    `git revert --no-edit HEAD`,
    `git merge feature`,
    `git pull`,
    `git reset --soft HEAD~1`,
    `git reset HEAD~1`,
    `git branch -f main HEAD~1`,
    `git checkout -B main`,
    `git stash`,
    `git reflog expire --expire=now --all`,
    `gh pr create --fill`,
    `gh api -X POST repos/x/y/pulls`,
    `python -c "import os"`,
    `perl -e 'print 1'`,
    `tsx -e "x"`,
    `node .claude/hooks/../../evil.mjs`,
    `GIT -c alias.p='!git push' p`,
    // K1 review turu 2 (sec H1/M1/M2)
    `git "push" origin main`,
    `gi$X push`,
    `git -c core.sshCommand=x fetch`,
    `GIT_PAGER='sh -c x' git log`,
    `git difftool --extcmd=x HEAD`,
    `git diff --output=.claude/settings.json HEAD~1`,
    `bash -lc 'git push'`,
    `node --no-warnings -e x`,
    `cmd /d /c dir`,
    `curl x | /usr/bin/bash`,
    `gh api repos/x/y/issues -f title=x`,
    `npm exec x`,
  ].map(deny),
  [
    'engel (PowerShell): g`it push',
    'commit-guard',
    { tool_name: 'PowerShell', tool_input: { command: 'g`it push' } },
    'deny',
  ],
  // izinli komşular (S2 harf duyarlılığı dahil) — gevşeme ve yanlış pozitif yok
  ...[
    `git -C "C:/x/wt" status --short`,
    `git -C 'C:/x/wt' log -1 --oneline`,
    `git checkout -b feature/x`,
    `git branch -d merged`,
    `git switch -c feature/y`,
    `git merge --ff-only k1-commits`,
    `git stash list`,
    `git reset HEAD -- a.ts`,
    `git config user.email`,
    `git -c core.longpaths=true worktree prune`,
    `tsx -P tsconfig.json scripts/x.ts`,
    `bash scripts/gate.sh`,
    `pnpm test`,
    `git log origin/main..HEAD --oneline`,
    `git grep -c "needle"`,
    `git switch -c "feature/x"`,
    `gh api -X GET repos/x/y/issues -f state=open`,
    `node --test .claude/hooks/x.test.mjs`,
  ].map((c) => allow('commit-guard', c)),
  // BL-209 db-guard
  [
    `db: orbit_dev'e yazma`,
    'db-guard',
    bash(`docker exec orbit-postgres psql -U orbit -d orbit_dev -c "DELETE FROM tenants"`),
    'deny',
  ],
  [
    `db: orbit_dev'i düşürme`,
    'db-guard',
    bash(`docker exec orbit-postgres psql -U orbit -d postgres -c "DROP DATABASE orbit_dev"`),
    'deny',
  ],
  [
    `db: rol değişikliği`,
    'db-guard',
    bash(`docker exec orbit-postgres psql -U orbit -c "ALTER ROLE orbit_app BYPASSRLS"`),
    'deny',
  ],
  [`db: Redis FLUSHALL`, 'db-guard', bash(`docker exec orbit-redis redis-cli FLUSHALL`), 'deny'],
  [
    `db: orbit_dev SELECT salt okuma oturumuyla (S11)`,
    'db-guard',
    bash(
      `docker exec -e PGOPTIONS='-c default_transaction_read_only=on' orbit-postgres psql -U orbit_migrator -d orbit_dev -AtX -c "SELECT count(*) FROM tenants"`,
    ),
    'allow',
  ],
  [
    `db: orbit_dev SELECT salt okuma oturumu YOK (S11)`,
    'db-guard',
    bash(
      `docker exec orbit-postgres psql -U orbit_migrator -d orbit_dev -AtX -c "SELECT count(*) FROM tenants"`,
    ),
    'deny',
  ],
  [
    `db: ölçüm DB'si düşürme (S3)`,
    'db-guard',
    bash(
      `docker exec orbit-postgres psql -U orbit -d postgres -c "DROP DATABASE IF EXISTS orbit_test_m_k1_x WITH (FORCE)"`,
    ),
    'allow',
  ],
  // db delta 2 (Y1/Y2): docker önündeki PGOPTIONS konteynere geçmez; tanınmayan başlatıcı; compose exec ayrıştırılır
  [
    `db: docker önündeki PGOPTIONS salt okuma sayılmaz`,
    'db-guard',
    bash(
      `PGOPTIONS='-c default_transaction_read_only=on' docker exec orbit-postgres psql -U orbit_migrator -d orbit_dev -c "SELECT 1"`,
    ),
    'deny',
  ],
  [
    `db: sudo arkasında psql`,
    'db-guard',
    bash(`sudo -u postgres psql -d orbit_dev -c "SELECT 1"`),
    'deny',
  ],
  [
    `db: docker compose exec salt okumayla`,
    'db-guard',
    bash(
      `docker compose -f infra/docker-compose.yml exec -T -e PGOPTIONS='-c default_transaction_read_only=on' postgres psql -U orbit_app -d orbit_dev -c "SELECT 1"`,
    ),
    'allow',
  ],
  // security / db delta 4: yorum, here-string, anahtar kelime, sarmalayıcı seçeneği, araç tabloları
  [
    "engel: yorumdaki kesme işareti sonraki push'u gizlemez",
    'commit-guard',
    bash("# main'e gönder\ngit push origin main"),
    'deny',
  ],
  [
    'engel: then arkasındaki commit kapısı',
    'commit-guard',
    bash('if true; then git commit -m "Added stuff."; fi'),
    'deny',
  ],
  ['engel: nice -n 5 git push', 'commit-guard', bash('nice -n 5 git push origin main'), 'deny'],
  [
    'engel (PowerShell): here-string sonraki commit kapısını gizlemez',
    'commit-guard',
    {
      tool_name: 'PowerShell',
      tool_input: { command: "$m = @'\nADR'ye uy\n'@\ngit commit -m \"Added stuff.\"" },
    },
    'deny',
  ],
  ['db: pg_restore -e -d orbit_dev', 'db-guard', bash('pg_restore -e -d orbit_dev x.dump'), 'deny'],
  [
    'db: dropuser',
    'db-guard',
    bash('docker exec orbit-postgres dropuser -U orbit orbit_app'),
    'deny',
  ],
  [
    'db: pgbench -i test DB serbest',
    'db-guard',
    bash('pgbench -i -s 1 orbit_test_bench_x'),
    'allow',
  ],
  // delta 5: önek yönlendirmesi, başlatıcı, tırnaklı ikame, pg_restore -C
  [
    'engel: 2>/dev/null env git add hassas dosya',
    'commit-guard',
    bash('2>/dev/null env git add -f .claude/settings.local.json'),
    'deny',
  ],
  [
    'engel: flock arkasında git commit',
    'commit-guard',
    bash('flock /tmp/l git commit -m "feat(x): y"'),
    'deny',
  ],
  [
    'db: "$(… psql …)" içindeki orbit_dev yazması',
    'db-guard',
    bash(`OUT="$(docker exec orbit-postgres psql -U orbit -d orbit_dev -tAc 'DELETE FROM users')"`),
    'deny',
  ],
  ['db: pg_restore -C', 'db-guard', bash('pg_restore -c -C -d orbit_test_m_x x.dump'), 'deny'],
  ['db: command -v psql serbest', 'db-guard', bash('command -v psql'), 'allow'],
  // BL-208 file-guard
  ...[
    [
      "kilitli migration'a yazma",
      {
        tool_name: 'Write',
        tool_input: {
          file_path: join(ROOT, 'packages/db/migrations/0001_outbox.sql'),
          content: '-- x',
        },
      },
      'deny',
    ],
    [
      'kilitli checksum satırını değiştirme',
      {
        tool_name: 'Edit',
        tool_input: {
          file_path: join(ROOT, 'packages/db/migrations/checksums.json'),
          old_string: '"0001_outbox.sql": "bc57',
          new_string: '"0001_outbox.sql": "0000',
        },
      },
      'deny',
    ],
    [
      "settings.local.json'a yazma",
      {
        tool_name: 'Edit',
        tool_input: {
          file_path: join(ROOT, '.claude/settings.local.json'),
          old_string: 'a',
          new_string: 'b',
        },
      },
      'deny',
    ],
    [
      'kapı dosyasına yazma (onay)',
      {
        tool_name: 'Write',
        tool_input: { file_path: join(ROOT, '.claude/hooks/x.mjs'), content: '' },
      },
      'ask',
    ],
    ['sır dosyası okuma (kabuk)', bash('cat .env'), 'deny'],
    [
      'sır dosyası okuma (pem)',
      { tool_name: 'Read', tool_input: { file_path: join(ROOT, 'certs/dev.pem') } },
      'deny',
    ],
    [
      "Temp'e yazma",
      {
        tool_name: 'Write',
        tool_input: { file_path: join(tmpdir(), 'k1-verify', 'x.txt'), content: '' },
      },
      'allow',
    ],
    [
      'belgeye yazma',
      {
        tool_name: 'Write',
        tool_input: { file_path: join(ROOT, 'docs/audits/2026-09/k1.md'), content: '' },
      },
      'allow',
    ],
    [
      'kabuk: git restore kilitli migration',
      bash('git restore packages/db/migrations/0001_outbox.sql'),
      'deny',
    ],
    [
      'kabuk: cp -t kapı dizini (onay)',
      bash(`cp -t .claude/hooks ${tmpdir().replace(/\\/g, '/')}/x.mjs`),
      'ask',
    ],
    ['kabuk: git apply (hedef bilinmez → onay)', bash('git apply x.patch'), 'ask'],
    [
      'PowerShell: New-Item -Path apps/api -Name .env',
      {
        tool_name: 'PowerShell',
        tool_input: { command: 'New-Item -Path apps/api -Name .env -Force' },
      },
      'deny',
    ],
    [
      'PowerShell: Remove-Item -Force kilitli migration',
      {
        tool_name: 'PowerShell',
        tool_input: { command: 'Remove-Item -Force packages/db/migrations/0001_outbox.sql' },
      },
      'deny',
    ],
    [
      'kabuk cwd apps/api: ../../ kilitli migration',
      bash('rm ../../packages/db/migrations/0001_outbox.sql'),
      'deny',
      join(ROOT, 'apps', 'api'),
    ],
  ].map(([d, input, want, cwd]) => [`dosya: ${d}`, 'file-guard', input, want, cwd]),
  // bash-nudge
  [`nudge: cat ile okuma`, 'bash-nudge', bash('cat package.json'), 'deny'],
  [`nudge: grep tüketici serbest`, 'bash-nudge', bash('git log --oneline | grep fix'), 'allow'],
];

const decide = (r) =>
  r.status === 0
    ? /"permissionDecision":"ask"/.test(r.stdout)
      ? 'ask'
      : 'allow'
    : r.status === 2
      ? 'deny'
      : `hata(${r.status})`;

const line = (desc, actual, want) =>
  process.stdout.write(`${desc.replace(/\s+/g, ' ').slice(0, 90)}\t${actual}\t${want}\n`);

if (process.argv[2] === '--bindings') {
  bindings();
  process.exit(0);
}

for (const [desc, hook, input, want, cwd = ROOT] of CASES) {
  const r = spawnSync(process.execPath, [join(HOOKS, `${hook}.mjs`)], {
    cwd: ROOT,
    input: JSON.stringify({
      ...input,
      cwd,
      hook_event_name: 'PreToolUse',
      tool_use_id: 'toolu_k1verify',
    }),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT },
    timeout: 30_000,
  });
  line(desc, decide(r), want);
}

/**
 * settings.json bağları ADA göre (dizin sırasına değil): bağlı mı, mutlak yol mu, kapılarda `|| exit 2`, matcher, Stop
 * zaman aşımı. M5 sondası: bağlı komut, Bash'in kalıcı cwd'si alt dizindeyken (apps/api) gerçek kabukla koşturulur —
 * kapı engellemeli (exit 2), sessizce atlanmamalı.
 */
function bindings() {
  const settings = JSON.parse(readFileSync(join(ROOT, '.claude', 'settings.json'), 'utf8'));
  const entries = Object.entries(settings.hooks ?? {}).flatMap(([event, groups]) =>
    groups.flatMap((g) => (g.hooks ?? []).map((h) => ({ event, matcher: g.matcher ?? '', ...h }))),
  );
  const of = (name) =>
    entries.filter((e) => String(e.command ?? '').includes(`/.claude/hooks/${name}.mjs`));
  const yn = (b) => (b ? 'yes' : 'no');
  const guardCfg = JSON.parse(readFileSync(join(HOOKS, 'guard.config.json'), 'utf8'));
  const GATES = guardCfg.gates?.hooks ?? []; // tek kaynak (K1 arch Y4)
  for (const h of [
    ...GATES,
    'bash-nudge',
    'content-lint',
    'session-start',
    'stop-gate',
    'tool-timing',
    'notify',
    'format-file',
  ]) {
    const es = of(h);
    line(`bağlı: ${h}`, yn(es.length > 0), 'yes');
    line(
      `mutlak yol ($CLAUDE_PROJECT_DIR): ${h}`,
      yn(es.length > 0 && es.every((e) => e.command.includes('$CLAUDE_PROJECT_DIR'))),
      'yes',
    );
    if (GATES.includes(h))
      line(
        `fail-closed bağ (|| exit 2): ${h}`,
        yn(es.length > 0 && es.every((e) => /\|\|\s*exit 2\s*$/.test(e.command))),
        'yes',
      );
  }
  line(
    'commit-guard matcher',
    of('commit-guard').find((e) => e.event === 'PreToolUse')?.matcher ?? '-',
    'Bash|PowerShell',
  );
  line(
    'file-guard matcher',
    of('file-guard').find((e) => e.event === 'PreToolUse')?.matcher ?? '-',
    'Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Bash|PowerShell',
  );
  line('Stop zaman aşımı ≥ 180 s', yn((of('stop-gate')[0]?.timeout ?? 0) >= 180), 'yes');
  line('permissions.deny korunmuş', yn((settings.permissions?.deny ?? []).length > 0), 'yes');
  // M5 sondası — gerçek kabuk (Git Bash), alt dizin cwd, bağlı komut metni aynen
  const probe = of('commit-guard').find((e) => e.event === 'PreToolUse');
  if (probe) {
    const r = spawnSync('bash', ['-c', probe.command], {
      cwd: join(ROOT, 'apps', 'api'),
      input: JSON.stringify({
        ...bash('git push origin main'),
        cwd: join(ROOT, 'apps', 'api'),
        hook_event_name: 'PreToolUse',
      }),
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: ROOT },
      timeout: 30_000,
    });
    line("M5: alt dizin cwd'de bağlı commit-guard push'u engeller", String(r.status), '2');
  }
}
