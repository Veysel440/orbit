import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { InternalError } from '@orbit/core';

import { drizzleTx, forTenant, schema, tenantOfHandle, type TenantTx } from '../../src/index.js';
import { tenantTxStub } from '../../src/testing/index.js';

/**
 * BL-11 / K-02 — `TenantTx` opak tutamak sözleşmesi (DB'siz). Tutamak yalnızca `tenantId` taşır; Drizzle
 * metotları yoktur, yalnızca `drizzleTx()` (infrastructure) açar ve yalnızca `db.tenant()`'ın ürettiği tutamağı
 * açar. In-memory fake'ler `tenantTxStub()` kullanır. Gerçek tutamak (db.tenant) davranışı:
 * test/integration/tenant-isolation.test.ts "opaque TenantTx handle".
 */

/** Sabit (deterministik) UUIDv7. */
const TENANT = '01926f00-0000-7000-8000-000000000001';

/**
 * Tip düzeyi kilit: `TenantTx` Drizzle sorgu metodu taşımaz. `@ts-expect-error` KULLANILMAZSA
 * (`select` tipte varsa) `pnpm --filter @orbit/db typecheck` "Unused '@ts-expect-error' directive" ile kırılır.
 */
const readSelect = (handle: TenantTx): unknown =>
  // @ts-expect-error — opak tutamakta `select` yok (BL-11); yalnızca drizzleTx(handle) açar
  handle.select;

describe('TenantTx opaque handle (BL-11, unit)', () => {
  it('tenantTxStub carries exactly the given tenantId', () => {
    // Arrange / Act
    const handle = tenantTxStub(TENANT);

    // Assert
    expect(handle.tenantId).toBe(TENANT);
  });

  it('drizzleTx refuses a handle not produced by db.tenant() (stub) with a TypeError naming db.tenant', () => {
    // Arrange
    const stub = tenantTxStub(TENANT);

    // Act
    const unwrap = (): unknown => drizzleTx(stub);

    // Assert
    expect(unwrap).toThrow(TypeError);
    expect(unwrap).toThrow(/db\.tenant/);
  });

  it('drizzleTx refuses a structurally identical plain object (brand cannot be forged by shape)', () => {
    // Arrange
    const forged = Object.freeze({ tenantId: TENANT }) as unknown as TenantTx;

    // Act
    const unwrap = (): unknown => drizzleTx(forged);

    // Assert — mesaj kontrolü: "drizzleTx is not a function" (eksik export) sahte yeşil vermesin
    expect(unwrap).toThrow(TypeError);
    expect(unwrap).toThrow(/db\.tenant/);
  });

  it('serialises to {"tenantId": …} only — no Drizzle internals leak through JSON', () => {
    // Arrange
    const handle = tenantTxStub(TENANT);

    // Act
    const json = JSON.stringify(handle);

    // Assert
    expect(json).toBe(`{"tenantId":"${TENANT}"}`);
  });

  it('is frozen: tenantId cannot be reassigned to another tenant', () => {
    // Arrange
    const handle = tenantTxStub(TENANT);

    // Act
    const frozen = Object.isFrozen(handle);

    // Assert
    expect(frozen).toBe(true);
    expect(() => {
      (handle as { tenantId: string }).tenantId = '01926f00-0000-7000-8000-000000000002';
    }).toThrow(TypeError);
  });

  it('forTenant(table, handle) renders "<table>"."tenant_id" = $1 with the handle tenant as the only param', () => {
    // Arrange
    const handle = tenantTxStub(TENANT);

    // Act
    const { sql, params } = new PgDialect().sqlToQuery(forTenant(schema.sessions, handle));

    // Assert
    expect({ sql, params }).toEqual({ sql: '"sessions"."tenant_id" = $1', params: [TENANT] });
  });

  it('tenantOfHandle: the handle is the single source — case-insensitive match returns the handle tenant, a mismatch is an InternalError naming the call site', () => {
    // Arrange
    const handle = tenantTxStub(TENANT);

    // Act / Assert
    expect(tenantOfHandle(handle)).toBe(TENANT);
    expect(tenantOfHandle(handle, TENANT.toUpperCase())).toBe(TENANT);
    expect(() => tenantOfHandle(handle, '01926f00-0000-7000-8000-000000000002', 'x.ctx')).toThrow(
      InternalError,
    );
    expect(() => tenantOfHandle(handle, '01926f00-0000-7000-8000-000000000002', 'x.ctx')).toThrow(
      /^x\.ctx:/,
    );
  });

  it('type level: the handle exposes no Drizzle query method (select is undefined at runtime too)', () => {
    // Arrange
    const handle = tenantTxStub(TENANT);

    // Act
    const select = readSelect(handle);

    // Assert
    expect(select).toBeUndefined();
  });
});
