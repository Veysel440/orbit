import type { Clock } from '@orbit/core';
import { publishToOutbox } from '@orbit/db';

import type { OutboxPort } from '../application/ports.js';

/** `publishToOutbox` (ADR-0003) — tenant tx'i içinde; tenant_id GUC'tan. */
export function createOutboxAdapter(clock: Clock): OutboxPort {
  return {
    publish: (tx, input) => publishToOutbox(tx, input, { clock }),
  };
}
