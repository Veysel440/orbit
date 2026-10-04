import { FixedClock, silentLogger, uuidv7, type Logger } from '@orbit/core';
import type { MembershipStatus, UserKind } from '@orbit/contracts';

import type {
  FlowCookieCodec,
  IdentityRepository,
  OidcPort,
  TenantProvisioningPort,
} from '../../src/application/ports.js';
import type { CommandCtx } from '../../src/application/context.js';
import type { SessionPolicy } from '../../src/domain/session.js';
import type { IdentityModule } from '../../src/index.js';
import {
  createFakeOidcPort,
  createInMemoryDb,
  createInMemoryIdentityRepository,
  createInMemoryOutbox,
  createInMemoryStore,
  createPlainFlowCookieCodec,
  createTestCursorCodec,
  createTestIdentity,
  fakeTx,
  TEST_CSRF_KEY,
  type FakeOidcPort,
  type InMemoryIdentityStore,
  type InMemoryOutbox,
} from '../../src/testing/index.js';

export interface World {
  identity: IdentityModule;
  /** Modülün kullandığı repository (`wrapRepo` verildiyse sarılmış hali). */
  repo: IdentityRepository;
  /** Birleştirilmiş, dondurulmuş politika — değiştirmek için `createWorld({ sessionPolicy })`. */
  sessionPolicy: Readonly<SessionPolicy>;
  /** Modüle verilen flow çerez codec'i (şifrelemesiz) — testler çerezi açıp sahteleyebilsin. */
  flowCookie: FlowCookieCodec;
  store: InMemoryIdentityStore;
  outbox: InMemoryOutbox;
  oidc: FakeOidcPort;
  clock: FixedClock;
  db: ReturnType<typeof createInMemoryDb>;
  tenantId: string;
  tenantSlug: string;
  /** Kullanıcı ekler (global) + üyelik. */
  addUser(input: {
    email?: string | null;
    name?: string;
    kind?: UserKind;
    status?: MembershipStatus;
    isTenantAdmin?: boolean;
  }): string;
  ctxFor(userId: string, overrides?: Partial<CommandCtx>): CommandCtx;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  level: LogLevel;
  obj: object;
  msg: string | undefined;
}

export interface RecordingLogger {
  log: Logger;
  entries: LogEntry[];
  /** Verilen seviyedeki kayıtlar (sıralı). */
  at(level: LogLevel): LogEntry[];
}

/** Kayıt tutan logger: `obj`/`msg` olduğu gibi saklanır — "log'a ne verildi" iddiaları için (BL-71). */
export function createRecordingLogger(): RecordingLogger {
  const entries: LogEntry[] = [];
  const record =
    (level: LogLevel) =>
    (obj: object, msg?: string): void => {
      entries.push({ level, obj, msg });
    };
  return {
    entries,
    log: {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    },
    at: (level) => entries.filter((e) => e.level === level),
  };
}

export interface CountedRepo {
  repo: IdentityRepository;
  calls(): Record<string, number>;
  /** Çağrı argümanları (`tx` hariç). */
  argsOf(method: string): unknown[][];
  /** Tüm çağrılar geliş sırasıyla (`<namespace>.<metot>`) — kilit sırası iddiaları için (A7b). */
  sequence(): string[];
  /** Sayaçları ve argümanları sıfırlar: Arrange komutlarının çağrıları Act'in sayımına karışmasın. */
  reset(): void;
}

/** Repository çağrı sayacı (`createWorld({ wrapRepo })` ile): `<namespace>.<metot>` → çağrı sayısı + argümanlar. */
export function countRepoCalls(repo: IdentityRepository): CountedRepo {
  const counts = new Map<string, number>();
  const args = new Map<string, unknown[][]>();
  const order: string[] = [];
  const wrap = <T extends object>(ns: string, target: T): T =>
    new Proxy(target, {
      get(obj, prop, receiver) {
        const value: unknown = Reflect.get(obj, prop, receiver);
        if (typeof value !== 'function') return value;
        const name = `${ns}.${String(prop)}`;
        return (...callArgs: unknown[]) => {
          counts.set(name, (counts.get(name) ?? 0) + 1);
          order.push(name);
          args.set(name, [...(args.get(name) ?? []), callArgs.slice(1)]);
          return Reflect.apply(value as (...a: unknown[]) => unknown, obj, callArgs);
        };
      },
    });
  return {
    repo: {
      tenants: wrap('tenants', repo.tenants),
      users: wrap('users', repo.users),
      members: wrap('members', repo.members),
      groups: wrap('groups', repo.groups),
      sessions: wrap('sessions', repo.sessions),
      apiTokens: wrap('apiTokens', repo.apiTokens),
    },
    calls: () => Object.fromEntries(counts),
    argsOf: (method) => args.get(method) ?? [],
    sequence: () => [...order],
    reset: () => {
      counts.clear();
      args.clear();
      order.length = 0;
    },
  };
}

export interface CreateWorldOptions {
  trustEmail?: boolean;
  devLogin?: boolean;
  /** Varsayılan `silentLogger`; `createRecordingLogger().log` ile log iddiası. */
  log?: Logger;
  /**
   * OIDC portunu sarar: `(fake) => ({ ...fake, exchangeCode: async () => { throw … } })` gibi. Fake'in
   * `buildAuthorizationUrl`/`issueCode`'u ve `world.oidc.lastRequest` çalışmaya devam eder (kapanış aynı nesne).
   */
  oidc?: (fake: FakeOidcPort) => OidcPort;
  /** `DEFAULT_SESSION_POLICY` üzerine birleştirilir (ör. `{ maxPerUser: 2 }`). */
  sessionPolicy?: Partial<SessionPolicy>;
  /** Tenant provisioning portu (authz M7-P3); verilmezse modülün no-op + warn varsayılanı. */
  provisioning?: TenantProvisioningPort;
  /** Varsayılan `TEST_CSRF_KEY`; kopya iddiası için çağıranın kendi dizisi. */
  csrfKey?: Uint8Array;
  /** In-memory repository'yi modüle vermeden önce sarar (ör. çağrı sayacı); `world.repo` sarılmış halidir. */
  wrapRepo?: (repo: IdentityRepository) => IdentityRepository;
}

export function createWorld(options: CreateWorldOptions = {}): World {
  const store = createInMemoryStore();
  const clock = new FixedClock('2026-09-15T09:00:00.000Z');
  const outbox = createInMemoryOutbox({ clock });
  const oidc = createFakeOidcPort();
  const db = createInMemoryDb();
  const flowCookie = createPlainFlowCookieCodec(() => clock.now());
  const baseRepo = createInMemoryIdentityRepository(store);
  const { identity, repo, sessionPolicy } = createTestIdentity({
    clock,
    log: options.log ?? silentLogger,
    oidc: options.oidc ? options.oidc(oidc) : oidc,
    flowCookie,
    cursors: createTestCursorCodec(),
    csrfKey: options.csrfKey ?? TEST_CSRF_KEY,
    oidcSettings: {
      redirectUri: 'http://localhost:4000/auth/oidc/callback',
      scopes: 'openid email profile',
      trustEmail: options.trustEmail ?? false,
    },
    webUrl: 'http://localhost:3000',
    devLoginEnabled: options.devLogin ?? true,
    repo: options.wrapRepo ? options.wrapRepo(baseRepo) : baseRepo,
    outbox: outbox.port,
    sessionPolicy: options.sessionPolicy,
    provisioning: options.provisioning,
  });

  const tenantId = uuidv7();
  const now = clock.now();
  store.tenants.set(tenantId, {
    id: tenantId,
    slug: 'acme',
    name: 'Acme',
    plan: 'free',
    settings: {},
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  });

  const world: World = {
    identity,
    repo,
    sessionPolicy,
    flowCookie,
    store,
    outbox,
    oidc,
    clock,
    db,
    tenantId,
    tenantSlug: 'acme',
    addUser(input) {
      const id = uuidv7();
      const kind = input.kind ?? 'user';
      const email = kind === 'service' ? null : (input.email ?? `${id.slice(0, 8)}@acme.test`);
      store.users.set(id, {
        id,
        kind,
        email,
        name: input.name ?? `User ${id.slice(0, 4)}`,
        avatarUrl: null,
        locale: null,
        timezone: null,
        createdAt: now,
        updatedAt: now,
      });
      const status = input.status ?? 'active';
      store.members.set(`${tenantId}:${id}`, {
        tenantId,
        userId: id,
        status,
        isTenantAdmin: input.isTenantAdmin ?? false,
        invitedBy: null,
        invitedAt: now,
        joinedAt: status === 'active' ? now : null,
        suspendedAt: status === 'suspended' ? now : null,
        createdAt: now,
        updatedAt: now,
      });
      return id;
    },
    ctxFor(userId, overrides) {
      const member = store.members.get(`${tenantId}:${userId}`);
      const user = store.users.get(userId);
      return {
        tx: fakeTx(tenantId),
        tenantId,
        actor: { userId, kind: user?.kind === 'service' ? 'service' : 'user' },
        membership: {
          status: member?.status ?? 'active',
          isTenantAdmin: member?.isTenantAdmin ?? false,
        },
        requestId: 'req-1',
        ...overrides,
      };
    },
  };
  return world;
}
