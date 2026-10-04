// @orbit/db — PUBLIC API

export {
  createDb,
  ping,
  type CreateDbOptions,
  type Database,
  type DbConnection,
  type DbExecutor,
  type Schema,
  assertSessionTimeouts,
  parseGucMs,
} from './client.js';

export {
  APP_DATABASE_URL_MESSAGE,
  FORBIDDEN_APP_DB_ROLE_RE,
  assertAppDatabaseUrl,
  databaseUrlUsername,
  isAppDatabaseUrl,
} from './app-url.js';

export { anyUuid, createdBefore, dbInstant } from './sql-helpers.js';

export {
  RlsBypassRoleError,
  assertAppRole,
  currentTenantId,
  drizzleExecutor,
  drizzleTx,
  forTenant,
  resolveTenantId,
  tenantOfHandle,
  withTenant,
  type DrizzleTx,
  type GlobalExecutor,
  type TenantRef,
  type TenantTx,
  type TenantTxConfig,
} from './tenant.js';

export {
  claimUnpublished,
  createOutboxPublisher,
  markProcessed,
  markPublished,
  outboxStats,
  publishToOutbox,
  toEnvelope,
  type OutboxStats,
  type ProcessedEventKey,
  type PublishDeps,
} from './outbox.js';

export {
  APP_ROLE,
  DEFAULT_RLS_ALLOWLIST,
  MIGRATOR_ROLE,
  RLS_TEMPLATE_PATH,
  TENANT_POLICY_NAME,
  TENANT_POLICY_EXPR,
  checkRlsCoverage,
  normalizeAllowlist,
  renderRlsTemplate,
  rlsViolations,
  type RlsAllowlist,
  type RlsCoverageOptions,
  type RlsTableReport,
} from './rls.js';

export {
  MigrationChecksumError,
  MigrationParseError,
  MigrationPlanError,
  parseMigration,
  parseMigrationFileName,
  planDown,
  planUp,
  validateSequence,
  type ChecksumDrift,
  type Migration,
} from './migrations/parse.js';

export {
  loadMigrations,
  migrateDown,
  migrateUp,
  migrationStatus,
  type MigrationLogger,
  type MigrationRunOptions,
  type MigrationStatus,
} from './migrations/runner.js';

export { MIGRATIONS_DIR } from './paths.js';

export * as schema from './schema/index.js';
