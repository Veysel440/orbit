// @orbit/core — PUBLIC API. Saf TypeScript; DB/HTTP/Redis bilmez.

export {
  AppError,
  ConflictError,
  ForbiddenError,
  INTERNAL_ERROR_MESSAGE,
  InternalError,
  NotFoundError,
  RateLimitedError,
  UnauthorizedError,
  UnavailableError,
  ValidationError,
  describeError,
  isAppError,
  toAppError,
  type AppErrorOptions,
  type ErrorCode,
  type SerializedAppError,
  type UnavailableReason,
  type ValidationIssue,
} from './errors.js';
export { cliFailureLines } from './cli.js';

export {
  all,
  andThen,
  err,
  fromPromise,
  fromThrowable,
  isErr,
  isOk,
  map,
  mapErr,
  ok,
  unwrap,
  unwrapOr,
  type Err,
  type Ok,
  type Result,
} from './result.js';

export { isUuid, isUuidV7, uuidv7, uuidv7Timestamp } from './ids.js';

export {
  FixedClock,
  asDbInstant,
  systemClock,
  toIsoUtc,
  type Clock,
  type DbBound,
  type DbInstant,
} from './clock.js';

export {
  REDIS_INSECURE_MESSAGE,
  isSecureRedisUrl,
  loadDotEnv,
  type LoadDotEnvOptions,
} from './env.js';

// --- algoritma çekirdekleri (katalog: .claude/skills/algorithm/references/catalog.md) ---
export {
  decide as gcraDecide,
  emissionIntervalMs as gcraEmissionIntervalMs,
  gcraPolicy,
  toleranceMs as gcraToleranceMs,
  type GcraDecision,
  type GcraPolicy,
} from './algo/gcra.js';

export {
  CURSOR_ERROR_CODES,
  CURSOR_KEY_MAX_PARTS,
  CURSOR_KEY_PART_MAX_LENGTH,
  CURSOR_MAX_LENGTH,
  CURSOR_VERSION,
  createCursorCodec,
  type CursorCodec,
  type CursorError,
  type CursorErrorCode,
  type CursorInput,
  type CursorScope,
  type DecodedCursor,
} from './algo/cursor.js';

export { silentLogger, type Logger } from './logger.js';

export {
  AGGREGATE_TYPE_RE,
  CONSUMER_NAME_RE,
  EVENT_TYPE_RE,
  EventContractError,
  assertDomainEventInput,
  assertEventType,
  consumerAccepts,
  defineConsumer,
  type ConsumerContext,
  type ConsumerDefinition,
  type ConsumerEventTypes,
  type DomainEventInput,
  type EventEnvelope,
  type OutboxPort,
} from './events.js';
