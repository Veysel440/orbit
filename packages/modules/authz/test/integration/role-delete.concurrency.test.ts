import { NotFoundError, isAppError, uuidv7 } from '@orbit/core';
import type { TenantTx } from '@orbit/db';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { AuthzRepository } from '../../src/testing/index.js';
import {
  backendPid,
  createHarness,
  deferred,
  pgCode,
  untilBlockedOrSettled,
  type Deferred,
  type GateOpenedBy,
  type Harness,
} from './harness.js';

/**
 * A7b · BG-66 (değişmez, S3 şartı) + BL-197 — gerçek Postgres (orbit_app + RLS), iki ayrı havuz (`h.db` / `h.peer()`).
 *
 * BG-66: `grantee_id` polimorfik (FK yok); `grants.add/replace` ve `schemes.create(copyFrom)` rolü kilitsiz okuyordu →
 * eşzamanlı `roles.delete` commit'inden sonra yazılan grant YETİM kalır (BG-41 consumer'ı yalnızca pencereyi daraltıyordu;
 * A7b'de o abonelik kalkar). Değişmez: cleanup consumer ÇALIŞTIRILMADAN, yarışın her sonucunda `permission_grants`'ta
 * silinen role ait satır 0; yazım ya başarılı (sonra silme siler) ya 422/404; 40P01/40001 yok.
 * Sözleşme: yazım `roles.existingIds(…, { lock: 'key_share' })`, silme `roles.findById(…, { lock: 'update' })`.
 *
 * BL-197: `setRoleActors` RA DELETE → (roles.delete: R DELETE → CASCADE RA bekler) → RA INSERT (FK → R KEY SHARE bekler)
 * = döngü → 40P01. Sözleşme: setRoleActors yetki denetiminden sonra rolü KEY SHARE ile okur → roles.delete'in FOR
 * UPDATE'i baştan bekler.
 *
 * Kapı (sleep yok): dekore repository bir adımda `await gate` ile durur ve pid'ini bildirir; karşı komut AYRI havuzda
 * başlar; kapı, karşı oturum durana (`pg_blocking_pids`) ya da karşı komut bitene kadar (hangisi önce) açılmaz.
 * `openedBy` her testte assert edilir: `deadline` = araya girme kanıtsız tur.
 */
let h: Harness;
const tenants: string[] = [];

beforeAll(async () => {
  h = await createHarness();
});

afterEach(async () => {
  for (const tenantId of tenants.splice(0)) await h.deleteTenant(tenantId);
});

afterAll(async () => {
  await h.close();
});

interface Arena {
  tenantId: string;
  admin: string;
  roleId: string;
  schemeId: string;
}

const cmd = (a: Pick<Arena, 'tenantId' | 'admin'>, tx: TenantTx) => ({
  tx,
  tenantId: a.tenantId,
  actor: { userId: a.admin, kind: 'user' as const },
  requestId: 'a7b-race',
});

/** Taze tenant + tenant admin (fake identity) + özel rol R + boş şema S (komutlarla, orbit_app). */
async function arena(): Promise<Arena> {
  const tenantId = await h.createTenantRow();
  tenants.push(tenantId);
  const admin = uuidv7();
  h.identity.members.set(`${tenantId}:${admin}`, { status: 'active', isTenantAdmin: true });
  const ids = await h.db.tenant(tenantId, async (tx) => {
    const c = cmd({ tenantId, admin }, tx);
    const role = await h.authz.roles.create(c, { name: 'Racing' });
    const scheme = await h.authz.schemes.create(c, { name: 'Race' });
    return { roleId: role.id, schemeId: scheme.id };
  });
  return { tenantId, admin, ...ids };
}

/** Tek kullanımlık kapı: ilk geçişte pid bildirir ve açılana kadar bekler; sonraki geçişler beklemez. */
interface Gate {
  held: Deferred<number>;
  open: Deferred<void>;
  pass(tx: TenantTx): Promise<void>;
}

function gate(): Gate {
  const held = deferred<number>();
  const open = deferred<void>();
  let used = false;
  return {
    held,
    open,
    async pass(tx) {
      if (used) return;
      used = true;
      held.resolve(await backendPid(tx));
      await open.promise;
    },
  };
}

const DEADLOCK = new Set(['40P01', '40001']);

function classify(result: PromiseSettledResult<unknown>): string {
  if (result.status === 'fulfilled') return 'ok';
  const error: unknown = result.reason;
  const code = pgCode(error);
  if (code !== null && DEADLOCK.has(code)) return `deadlock ${code}`;
  if (error instanceof NotFoundError) return 'not-found';
  if (isAppError(error) && error.httpStatus < 500) return `4xx ${error.code}`;
  return `unexpected ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
}

const acceptable = (o: string) => o === 'ok' || o === 'not-found' || o === '4xx VALIDATION';

/**
 * İlk komutu başlatır; kapıya varınca (ya da kapıya varmadan bitince) ikinciyi AYRI havuzda başlatır; ilerleme
 * koşulundan sonra kapıyı açar. Sonuç: kapının açılma nedeni + iki komutun sınıfı + ham sonuçlar.
 */
async function race(g: Gate, first: () => Promise<unknown>, second: () => Promise<unknown>) {
  const a = first();
  a.catch(() => undefined);
  const pid = await Promise.race([
    g.held.promise,
    a.then(
      () => null,
      () => null,
    ),
  ]);
  const b = second();
  b.catch(() => undefined);
  const openedBy: GateOpenedBy | 'not-reached' =
    pid === null ? 'not-reached' : await untilBlockedOrSettled(h.truth, pid, b);
  g.open.resolve();
  const settled = await Promise.allSettled([a, b]);
  return { openedBy, outcomes: settled.map(classify), settled };
}

async function orphanGrants(a: Arena): Promise<number> {
  const [row] = await h.truth<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM permission_grants
     WHERE tenant_id = ${a.tenantId} AND grantee_type = 'project_role' AND grantee_id = ${a.roleId}`;
  return row?.n ?? -1;
}

async function roleRows(a: Arena): Promise<number> {
  const [row] = await h.truth<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM project_roles WHERE tenant_id = ${a.tenantId} AND id = ${a.roleId}`;
  return row?.n ?? -1;
}

/** Değişmez özeti: kapı kanıtlı açıldı, yetim yok, rol silindi, deadlock / beklenmeyen hata yok. */
async function invariant(a: Arena, r: Awaited<ReturnType<typeof race>>) {
  return {
    gateOpenedByCondition: r.openedBy === 'blocked' || r.openedBy === 'settled',
    orphans: await orphanGrants(a),
    roleLeft: await roleRows(a),
    deadlocks: r.outcomes.filter((o) => o.startsWith('deadlock')),
    unexpected: r.outcomes.filter((o) => !acceptable(o)),
  };
}

const INVARIANT = {
  gateOpenedByCondition: true,
  orphans: 0,
  roleLeft: 0,
  deadlocks: [],
  unexpected: [],
};

const roleGrant = (roleId: string) => ({
  permission: 'issue.create' as const,
  granteeType: 'project_role' as const,
  granteeId: roleId,
});

describe('BG-66: a grant write racing roles.delete leaves no orphan project_role grant (cleanup consumer not run)', () => {
  it('grants.add first (held before its INSERT), roles.delete arrives on another pool: no grant of the deleted role remains, no 40P01/40001', async () => {
    // Arrange
    const a = await arena();
    const g = gate();
    const paused: AuthzRepository = {
      ...h.repo,
      grants: {
        ...h.repo.grants,
        async insert(ctx, grant) {
          await g.pass(ctx.tx);
          return h.repo.grants.insert(ctx, grant);
        },
      },
    };
    const writer = h.withRepo(paused);

    // Act
    const r = await race(
      g,
      () =>
        h.db.tenant(a.tenantId, (tx) =>
          writer.grants.add(cmd(a, tx), a.schemeId, roleGrant(a.roleId)),
        ),
      () => h.peer().tenant(a.tenantId, (tx) => h.authz.roles.delete(cmd(a, tx), a.roleId)),
    );

    // Assert
    expect(await invariant(a, r), JSON.stringify(r.outcomes)).toEqual(INVARIANT);
  });

  it('roles.delete first (held after deleting the role’s grants), grants.add arrives on another pool: no grant of the deleted role remains (the write waits and gets 422/404, or commits first and is deleted)', async () => {
    // Arrange
    const a = await arena();
    const g = gate();
    const paused: AuthzRepository = {
      ...h.repo,
      grants: {
        ...h.repo.grants,
        async deleteByGrantee(...args: Parameters<AuthzRepository['grants']['deleteByGrantee']>) {
          const removed = await h.repo.grants.deleteByGrantee(...args);
          await g.pass(args[0].tx);
          return removed;
        },
      },
    };
    const deleter = h.withRepo(paused);

    // Act
    const r = await race(
      g,
      () => h.db.tenant(a.tenantId, (tx) => deleter.roles.delete(cmd(a, tx), a.roleId)),
      () =>
        h
          .peer()
          .tenant(a.tenantId, (tx) =>
            h.authz.grants.add(cmd(a, tx), a.schemeId, roleGrant(a.roleId)),
          ),
    );

    // Assert
    expect(await invariant(a, r), JSON.stringify(r.outcomes)).toEqual(INVARIANT);
  });

  it('grants.replace first (held before its INSERT), roles.delete arrives on another pool: no grant of the deleted role remains, no 40P01/40001', async () => {
    // Arrange
    const a = await arena();
    const g = gate();
    const paused: AuthzRepository = {
      ...h.repo,
      grants: {
        ...h.repo.grants,
        async insertMany(ctx, grants) {
          await g.pass(ctx.tx);
          return h.repo.grants.insertMany(ctx, grants);
        },
      },
    };
    const writer = h.withRepo(paused);

    // Act
    const r = await race(
      g,
      () =>
        h.db.tenant(a.tenantId, (tx) =>
          writer.grants.replace(cmd(a, tx), a.schemeId, { grants: [roleGrant(a.roleId)] }),
        ),
      () => h.peer().tenant(a.tenantId, (tx) => h.authz.roles.delete(cmd(a, tx), a.roleId)),
    );

    // Assert
    expect(await invariant(a, r), JSON.stringify(r.outcomes)).toEqual(INVARIANT);
  });

  it('schemes.create copying a scheme that grants the role (held before copying the grants), roles.delete arrives on another pool: no grant of the deleted role remains in source or copy', async () => {
    // Arrange
    const a = await arena();
    await h.db.tenant(a.tenantId, (tx) =>
      h.authz.grants.add(cmd(a, tx), a.schemeId, roleGrant(a.roleId)),
    );
    const g = gate();
    const paused: AuthzRepository = {
      ...h.repo,
      grants: {
        ...h.repo.grants,
        async insertMany(ctx, grants) {
          await g.pass(ctx.tx);
          return h.repo.grants.insertMany(ctx, grants);
        },
      },
    };
    const copier = h.withRepo(paused);

    // Act
    const r = await race(
      g,
      () =>
        h.db.tenant(a.tenantId, (tx) =>
          copier.schemes.create(cmd(a, tx), { name: 'Copy', copyFromSchemeId: a.schemeId }),
        ),
      () => h.peer().tenant(a.tenantId, (tx) => h.authz.roles.delete(cmd(a, tx), a.roleId)),
    );

    // Assert
    expect(await invariant(a, r), JSON.stringify(r.outcomes)).toEqual(INVARIANT);
  });
});

describe('BL-197: setRoleActors ∥ roles.delete on the same role never deadlocks', () => {
  it('setRoleActors held after deleting its removed actor rows, roles.delete arrives and waits for it: both finish without 40P01 (or setRoleActors 404) and no actor row of the role remains', async () => {
    // Arrange — RA(P, R) = [u1, u2] → istenen [u1, u3]: removed u2, added u3
    const a = await arena();
    const [u1, u2, u3] = [uuidv7(), uuidv7(), uuidv7()];
    for (const u of [u1, u2, u3])
      h.identity.members.set(`${a.tenantId}:${u}`, { status: 'active', isTenantAdmin: false });
    const projectId = uuidv7();
    await h.db.tenant(a.tenantId, (tx) =>
      h.authz.projectAuthz.setRoleActors(cmd(a, tx), projectId, a.roleId, {
        actors: [
          { type: 'user', id: u1 },
          { type: 'user', id: u2 },
        ],
      }),
    );
    const g = gate();
    const paused: AuthzRepository = {
      ...h.repo,
      roleActors: {
        ...h.repo.roleActors,
        async deleteMany(ctx, project, role, actors) {
          await h.repo.roleActors.deleteMany(ctx, project, role, actors);
          await g.pass(ctx.tx);
        },
      },
    };
    const writer = h.withRepo(paused);

    // Act
    const r = await race(
      g,
      () =>
        h.db.tenant(a.tenantId, (tx) =>
          writer.projectAuthz.setRoleActors(cmd(a, tx), projectId, a.roleId, {
            actors: [
              { type: 'user', id: u1 },
              { type: 'user', id: u3 },
            ],
          }),
        ),
      () => h.peer().tenant(a.tenantId, (tx) => h.authz.roles.delete(cmd(a, tx), a.roleId)),
    );

    // Assert
    const [ra] = await h.truth<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM project_role_actors WHERE tenant_id = ${a.tenantId} AND role_id = ${a.roleId}`;
    expect(
      {
        openedBy: r.openedBy,
        codes: r.settled.map((s) => (s.status === 'rejected' ? pgCode(s.reason) : null)),
        unexpected: r.outcomes.filter((o) => !acceptable(o)),
        roleActorsLeft: ra?.n,
      },
      JSON.stringify(r.outcomes),
    ).toEqual({ openedBy: 'blocked', codes: [null, null], unexpected: [], roleActorsLeft: 0 });
  });
});

describe('grants.replace reports only the grants it actually deleted (A7b, E2c)', () => {
  it('a grant deleted by a concurrent roles.delete between replace’s read and its DELETE is neither in replace’s `removed` nor in its event; deleteMany returns []', async () => {
    // Arrange — S: g1 (project_role R) + anyone comment.add; replace yalnızca comment.add'i ister → toRemove [g1]
    const a = await arena();
    const g1 = await h.db.tenant(a.tenantId, (tx) =>
      h.authz.grants.add(cmd(a, tx), a.schemeId, roleGrant(a.roleId)),
    );
    await h.db.tenant(a.tenantId, (tx) =>
      h.authz.grants.add(cmd(a, tx), a.schemeId, {
        permission: 'comment.add',
        granteeType: 'anyone_logged_in',
      }),
    );
    const g = gate();
    const deleteManyReturned: unknown[] = [];
    const paused: AuthzRepository = {
      ...h.repo,
      grants: {
        ...h.repo.grants,
        async listForScheme(ctx, schemeId) {
          const rows = await h.repo.grants.listForScheme(ctx, schemeId);
          await g.pass(ctx.tx);
          return rows;
        },
        async deleteMany(ctx, ids) {
          const deleted = await h.repo.grants.deleteMany(ctx, ids);
          deleteManyReturned.push(deleted);
          return deleted;
        },
      },
    };
    const writer = h.withRepo(paused);

    // Act
    const r = await race(
      g,
      () =>
        h.db.tenant(a.tenantId, (tx) =>
          writer.grants.replace(cmd(a, tx), a.schemeId, {
            grants: [{ permission: 'comment.add', granteeType: 'anyone_logged_in' }],
          }),
        ),
      () => h.peer().tenant(a.tenantId, (tx) => h.authz.roles.delete(cmd(a, tx), a.roleId)),
    );

    // Assert — önce silme commit'ledi (kapı `settled`); replace'in DELETE'i g1'i bulamaz
    const replaced = r.settled[0];
    const removed =
      replaced?.status === 'fulfilled'
        ? (replaced.value as { removed: Array<{ id: string }> }).removed.map((x) => x.id)
        : replaced?.reason;
    const eventsListingG1 = (await h.outboxEvents(a.tenantId)).filter((e) => {
      const change = (e.payload as { change: { kind: string; removed?: Array<{ id: string }> } })
        .change;
      return (
        change.kind === 'grants.replaced' && (change.removed ?? []).some((x) => x.id === g1.id)
      );
    }).length;
    expect({
      openedBy: r.openedBy,
      outcomes: r.outcomes,
      removed,
      deleteManyReturned,
      eventsListingG1,
    }).toEqual({
      openedBy: 'settled',
      outcomes: ['ok', 'ok'],
      removed: [],
      deleteManyReturned: [[]],
      eventsListingG1: 0,
    });
  });
});
