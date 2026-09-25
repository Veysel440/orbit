// @orbit/authz/testing — test yardımcıları (unit: in-memory; integration/e2e: dünya + komutla seed)

export {
  createFakeIdentityPort,
  createFakeIdentityState,
  createFakeProjectsPort,
  createFakeProjectsState,
  createInMemoryAuthzRepository,
  createInMemoryAuthzStore,
  createInMemoryDb,
  fakeTx,
  resolveTenant,
  tenantOf,
  type FakeIdentityState,
  type FakeProjectsState,
  type InMemoryAuthzStore,
} from './in-memory.js';
// outbox fake'i tek kopya (BL-02): @orbit/db/testing; burada kolaylık yeniden dışa açımı
export { createInMemoryOutbox, type InMemoryOutbox } from '@orbit/db/testing';
export {
  buildTestAuthzConsumers,
  createTestAuthz,
  createTestTenantProvisioningPort,
  provisionTenantDefaultsWith,
  type CreateTestAuthzOptions,
  type TestAuthz,
} from './factory.js';
export type { AuthzRepository } from '../application/ports.js';
export { authzReadCtx, type AuthzReadCtx } from '../application/context.js';
export { seedWorldPorts, seedWorldStore, seedWorldWithCommands } from './seed.js';
export {
  DEFAULT_GRANTS,
  EXPECTED_BROWSABLE,
  LOCKED_GRANTS,
  WORLD_GROUPS,
  WORLD_ISSUES,
  WORLD_PROJECTS,
  WORLD_ROLES,
  WORLD_SCHEMES,
  WORLD_USERS,
  actorFor,
  actorId,
  buildWorld,
  effectiveRulesFor,
  granteeId,
  groupsOf,
  loadMatrix,
  parseSubject,
  projectRef,
  scopeFor,
  type MatrixRow,
  type World,
  type WorldActor,
  type WorldGrant,
  type WorldGrantee,
  type WorldGroup,
  type WorldIssue,
  type WorldProject,
  type WorldRole,
  type WorldScheme,
  type WorldUser,
} from './world.js';
