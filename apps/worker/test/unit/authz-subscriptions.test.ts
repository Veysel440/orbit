import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  REFERENTIAL_CLEANUP_NAME,
  createAuthzConsumers,
  createMemoryCacheStore,
} from '@orbit/authz';
import { createFakeIdentityPort, createFakeIdentityState } from '@orbit/authz/testing';
import { FixedClock, silentLogger } from '@orbit/core';
import { createIdentityReadPort } from '@orbit/identity';
import { describe, expect, it } from 'vitest';

import { registerConsumers } from '../../src/events/registry.js';

/**
 * A7b — worker'ın authz abonelikleri, üretim fabrikası (`createAuthzConsumers`) + worker kaydı (`registerConsumers`)
 * üzerinden. Sözleşme (a7b-spec "Consumer abonelikleri"): `authz.referential-cleanup` → `group.deleted`,
 * `tenant_member.removed`, `tenant_member.invited` (BG-68, yeni), `project.deleted`; `authz.changed` aboneliği KALDIRILDI
 * (S3 — BG-66'nın kilit çözümü `role_deleted` yolunu gereksiz kılar). Kompozisyon: `identity: createIdentityReadPort()`.
 */
const clock = new FixedClock('2026-09-15T10:00:00.000Z');

const cleanupConsumer = () => {
  const registry = registerConsumers(
    createAuthzConsumers({
      cache: createMemoryCacheStore(clock),
      clock,
      log: silentLogger,
      identity: createFakeIdentityPort(createFakeIdentityState()),
    }),
  );
  const consumer = registry.get(REFERENTIAL_CLEANUP_NAME);
  if (!consumer) throw new Error(`${REFERENTIAL_CLEANUP_NAME} kayıtlı değil`);
  return consumer;
};

describe('worker authz subscriptions (A7b)', () => {
  it('authz.referential-cleanup subscribes to group.deleted, project.deleted, tenant_member.invited and tenant_member.removed — and no longer to authz.changed', () => {
    // Arrange
    const consumer = cleanupConsumer();

    // Act
    const eventTypes = consumer.eventTypes === '*' ? ['*'] : [...consumer.eventTypes].sort();

    // Assert
    expect(eventTypes).toEqual([
      'group.deleted',
      'project.deleted',
      'tenant_member.invited',
      'tenant_member.removed',
    ]);
  });

  it('worker composition: @orbit/identity exports createIdentityReadPort() whose port offers the batch lookups getMemberships and groupsExist', () => {
    // Arrange / Act
    const port = createIdentityReadPort();

    // Assert
    expect({
      getMemberships: typeof port.getMemberships,
      groupsExist: typeof port.groupsExist,
      getMembership: typeof port.getMembership,
    }).toEqual({ getMemberships: 'function', groupsExist: 'function', getMembership: 'function' });
  });

  it('worker composition root (src/main.ts) passes identity: createIdentityReadPort() to createAuthzConsumers (source scan — main.ts boots on import)', () => {
    // Arrange
    const source = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'main.ts'), 'utf8');

    // Act
    const call = /createAuthzConsumers\(\{([\s\S]*?)\}\)/.exec(source)?.[1] ?? '';

    // Assert
    expect({
      importsFactory:
        /import\s*\{[^}]*\bcreateIdentityReadPort\b[^}]*\}\s*from\s*'@orbit\/identity'/.test(
          source,
        ),
      passesPort: /\bidentity:\s*createIdentityReadPort\(\)/.test(call),
    }).toEqual({ importsFactory: true, passesPort: true });
  });
});
