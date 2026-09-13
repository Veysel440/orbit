import { defineConsumer, type ConsumerDefinition } from '@orbit/core';
import type { TenantTx } from '@orbit/db';

/** Worker'da çalışan consumer tipi: handler tenant transaction'ı (`db.tenant`) alır. */
export type WorkerConsumer<TPayload = unknown> = ConsumerDefinition<TenantTx, TPayload>;

export class ConsumerRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConsumerRegistryError';
  }
}

/**
 * Composition root için: modüllerin `defineConsumer` ile tanımladığı consumer'ları toplar,
 * ad çakışmasını (aynı consumer group'u iki handler'a bağlamak = sessiz veri kaybı) erken yakalar.
 */
export function registerConsumers(
  definitions: readonly WorkerConsumer[],
): ReadonlyMap<string, WorkerConsumer> {
  const registry = new Map<string, WorkerConsumer>();
  for (const definition of definitions) {
    defineConsumer(definition); // sözleşme doğrulaması (ad, eventTypes, handle)
    if (registry.has(definition.name)) {
      throw new ConsumerRegistryError(`duplicate consumer name "${definition.name}"`);
    }
    registry.set(definition.name, definition);
  }
  return registry;
}
