// @orbit/db — PUBLIC API

export {
  createDb,
  ping,
  type CreateDbOptions,
  type Database,
  type DbConnection,
  type Schema,
} from './client.js';

export {
  MigrationParseError,
  MigrationPlanError,
  parseMigration,
  parseMigrationFileName,
  planDown,
  planUp,
  validateSequence,
  type Migration,
} from './migrations/parse.js';

export {
  appliedVersions,
  ensureMigrationsTable,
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
