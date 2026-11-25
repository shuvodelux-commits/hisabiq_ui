import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { WorkerEnv } from '../src/env.ts';
import type { TenantDO } from '../src/tenant/TenantDO.ts';
import { TENANT_MIGRATIONS } from '../src/tenant/migrations.ts';
import type { RpcResult } from '../src/http/envelope.ts';
import { generateUlid, isUlid } from '../src/domain/ulid.ts';
import {
  hashSecret,
  verifySecret,
  needsRehash,
  benchmarkPbkdf2,
  FREE_SAFE_ITERATIONS,
  PAID_RECOMMENDED_ITERATIONS,
} from '../src/auth/pbkdf2.ts';

const workerEnv = env as unknown as WorkerEnv;
const workerExports = exports as unknown as {
  default: { fetch(input: string | Request): Promise<Response> };
};

function tenantStub(tenantId: string): DurableObjectStub<TenantDO> {
  const id = workerEnv.TENANT.idFromName(tenantId);
  return workerEnv.TENANT.get(id);
}

function expectOk<T>(result: RpcResult<T>): T {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`Unexpected RPC error: ${result.error.code} (${result.error.message})`);
  }
  return result.data;
}

function expectErr<T>(result: RpcResult<T>, expectedCode: string, expectedStatus: number): void {
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error(`Expected RPC error ${expectedCode}, but call succeeded`);
  }
  expect(result.error.code).toBe(expectedCode);
  expect(result.error.status).toBe(expectedStatus);
}

describe('Phase 0 (D19): Cloudflare Workers + per-business SQLite TenantDO spike', () => {
  it('1. Happy path: posts a realistic 3-line partial-pay sale atomically, reconciles balanced double-entry + stock, and reports exact SQLite rowsWritten/rowsRead', async () => {
    const tenantId = generateUlid();
    const stub = tenantStub(tenantId);
    const init = expectOk(await stub.initTenant(tenantId));
    expect(init.schemaVersion).toBe(TENANT_MIGRATIONS.length);

    // Seed 3 Bangladeshi retail products (qty x1000, cost x10000 taka = x100 poisha, price x100 poisha)
    const p1 = generateUlid();
    const p2 = generateUlid();
    const p3 = generateUlid();
    expectOk(
      await stub.seedProduct(tenantId, {
        id: p1,
        sku: 'RICE-MINIKET-5KG',
        name: 'Miniket Rice 5kg',
        stockQtyMilli: 50_000, // 50.000 bags
        unitCostSubminor: 3_400_000, // ৳340.0000
        unitPriceMinor: 38_500, // ৳385.00
      }),
    );
    expectOk(
      await stub.seedProduct(tenantId, {
        id: p2,
        sku: 'OIL-SOYBEAN-2L',
        name: 'Soybean Oil 2L',
        stockQtyMilli: 30_000, // 30.000 bottles
        unitCostSubminor: 3_150_000, // ৳315.0000
        unitPriceMinor: 35_000, // ৳350.00
      }),
    );
    expectOk(
      await stub.seedProduct(tenantId, {
        id: p3,
        sku: 'SUGAR-1KG',
        name: 'Loose Sugar',
        stockQtyMilli: 40_000, // 40.000 kg
        unitCostSubminor: 1_185_000, // ৳118.5000
        unitPriceMinor: 13_500, // ৳135.00
      }),
    );

    const operationId = generateUlid();
    // 2.000 bags rice = 77000 poisha (COGS 68000)
    // 1.000 bottle oil = 35000 poisha (COGS 31500)
    // 1.500 kg sugar = 20250 poisha (COGS 17775)
    // Subtotal = 132250 poisha (৳1,322.50); Paid = 100000 (Cash 60000 + bKash 40000); Due = 32250; COGS = 117275
    const result = expectOk(
      await stub.postSpikeSale(tenantId, {
        operationId,
        businessDate: '2026-11-24',
        actorId: generateUlid(),
        customerId: generateUlid(),
        lines: [
          { productId: p1, qtyMilli: 2_000, unitPriceMinor: 38_500 },
          { productId: p2, qtyMilli: 1_000, unitPriceMinor: 35_000 },
          { productId: p3, qtyMilli: 1_500, unitPriceMinor: 13_500 },
        ],
        payments: [
          { accountCode: 'CASH:MAIN', amountMinor: 60_000 },
          { accountCode: 'BANK:BKASH', amountMinor: 40_000 },
        ],
      }),
    );

    expect(result.replayed).toBe(false);
    expect(isUlid(result.saleId)).toBe(true);
    expect(result.invoiceNo).toBe('INV-000001');
    expect(result.subtotalMinor).toBe(132_250);
    expect(result.paidMinor).toBe(100_000);
    expect(result.dueMinor).toBe(32_250);
    expect(result.cogsMinor).toBe(117_275);
    expect(result.journalBalanced).toBe(true);
    expect(result.metrics.rowsWritten).toBeGreaterThan(0);
    expect(result.metrics.rowsRead).toBeGreaterThan(0);

    console.info(
      `[PHASE0-METRIC] 3-line split-pay sale: rowsWritten=${result.metrics.rowsWritten} rowsRead=${result.metrics.rowsRead} sqlStatements=${result.metrics.sqlStatements} durationMs=${result.metrics.durationMs.toFixed(2)}`,
    );

    const snap = expectOk(await stub.getSnapshot(tenantId));
    expect(snap.salesCount).toBe(1);
    expect(snap.saleLinesCount).toBe(3);
    expect(snap.journalEntriesCount).toBe(1);
    expect(snap.journalLinesCount).toBe(6); // CASH + BKASH + AR + SALES_REVENUE + COGS + INVENTORY
    expect(snap.trialBalanceSignedSum).toBe(0);
    expect(snap.stockMovementsCount).toBe(3);
    expect(snap.auditEventsCount).toBe(1);
    expect(snap.outboxEventsCount).toBe(1);
    expect(snap.idempotencyCount).toBe(1);
    expect(snap.productsById[p1].stockQtyMilli).toBe(48_000);
    expect(snap.productsById[p2].stockQtyMilli).toBe(29_000);
    expect(snap.productsById[p3].stockQtyMilli).toBe(38_500);
  });

  it('2. Validation & boundary: rejects invalid ULIDs, non-integer/negative amounts, overpayment, and invalid dates with zero committed rows', async () => {
    const tenantId = generateUlid();
    const stub = tenantStub(tenantId);
    expectOk(await stub.initTenant(tenantId));

    const prodId = generateUlid();
    expectOk(
      await stub.seedProduct(tenantId, {
        id: prodId,
        sku: 'ITEM-VAL-1',
        name: 'Validation Item',
        stockQtyMilli: 10_000,
        unitCostSubminor: 100_000,
        unitPriceMinor: 1_500,
      }),
    );

    expectErr(
      await stub.postSpikeSale(tenantId, {
        operationId: 'not-a-ulid',
        businessDate: '2026-11-24',
        actorId: generateUlid(),
        lines: [{ productId: prodId, qtyMilli: 1_000, unitPriceMinor: 1_500 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 1_500 }],
      }),
      'INVALID_OPERATION_ID',
      400,
    );

    expectErr(
      await stub.postSpikeSale(tenantId, {
        operationId: generateUlid(),
        businessDate: '2026-11-24',
        actorId: generateUlid(),
        lines: [{ productId: prodId, qtyMilli: 1_000, unitPriceMinor: 15.5 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 15 }],
      }),
      'VALIDATION_ERROR',
      400,
    );

    expectErr(
      await stub.postSpikeSale(tenantId, {
        operationId: generateUlid(),
        businessDate: '2026-11-24',
        actorId: generateUlid(),
        lines: [{ productId: prodId, qtyMilli: 1_000, unitPriceMinor: 1_500 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 1_501 }],
      }),
      'OVERPAYMENT_NOT_ALLOWED',
      400,
    );

    expectErr(
      await stub.postSpikeSale(tenantId, {
        operationId: generateUlid(),
        businessDate: '24-11-2026',
        actorId: generateUlid(),
        lines: [{ productId: prodId, qtyMilli: 1_000, unitPriceMinor: 1_500 }],
        payments: [],
      }),
      'VALIDATION_ERROR',
      400,
    );

    expectErr(
      await stub.postSpikeSale(tenantId, {
        operationId: generateUlid(),
        businessDate: '2026-02-31',
        actorId: generateUlid(),
        lines: [{ productId: prodId, qtyMilli: 1_000, unitPriceMinor: 1_500 }],
        payments: [],
      }),
      'VALIDATION_ERROR',
      400,
    );

    // Duplicate productId lines whose cumulative qty exceeds available stock must reject atomically
    expectErr(
      await stub.postSpikeSale(tenantId, {
        operationId: generateUlid(),
        businessDate: '2026-11-24',
        actorId: generateUlid(),
        lines: [
          { productId: prodId, qtyMilli: 6_000, unitPriceMinor: 1_500 },
          { productId: prodId, qtyMilli: 5_000, unitPriceMinor: 1_500 },
        ],
        payments: [],
      }),
      'INSUFFICIENT_STOCK',
      409,
    );

    const snap = expectOk(await stub.getSnapshot(tenantId));
    expect(snap.salesCount).toBe(0);
    expect(snap.journalEntriesCount).toBe(0);
    expect(snap.idempotencyCount).toBe(0);
    expect(snap.productsById[prodId].stockQtyMilli).toBe(10_000);
  });

  it('3. Physical two-tenant isolation + Control D1 separation: Tenant B never sees Tenant A data and cross-tenant DO access fails closed', async () => {
    const tenantA = generateUlid();
    const tenantB = generateUlid();

    await workerEnv.CONTROL_DB.prepare(
      'INSERT INTO tenants (id, slug, business_name, status, created_at) VALUES (?, ?, ?, ?, ?)',
    )
      .bind(tenantA, `shop-a-${tenantA.toLowerCase()}`, 'Dhaka Traders A', 'ACTIVE', '2026-11-24T00:00:00.000Z')
      .run();
    await workerEnv.CONTROL_DB.prepare(
      'INSERT INTO tenants (id, slug, business_name, status, created_at) VALUES (?, ?, ?, ?, ?)',
    )
      .bind(tenantB, `shop-b-${tenantB.toLowerCase()}`, 'Chattogram Mart B', 'ACTIVE', '2026-11-24T00:00:00.000Z')
      .run();

    const stubA = tenantStub(tenantA);
    const stubB = tenantStub(tenantB);
    expectOk(await stubA.initTenant(tenantA));
    expectOk(await stubB.initTenant(tenantB));

    const prodA = generateUlid();
    expectOk(
      await stubA.seedProduct(tenantA, {
        id: prodA,
        sku: 'TENANT-A-ONLY',
        name: 'Secret Tenant A Stock',
        stockQtyMilli: 5_000,
        unitCostSubminor: 500_000,
        unitPriceMinor: 7_500,
      }),
    );
    expectOk(
      await stubA.postSpikeSale(tenantA, {
        operationId: generateUlid(),
        businessDate: '2026-11-24',
        actorId: generateUlid(),
        lines: [{ productId: prodA, qtyMilli: 1_000, unitPriceMinor: 7_500 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 7_500 }],
      }),
    );

    const snapB = expectOk(await stubB.getSnapshot(tenantB));
    expect(snapB.salesCount).toBe(0);
    expect(snapB.journalEntriesCount).toBe(0);
    expect(Object.keys(snapB.productsById)).toHaveLength(0);

    // Cross-tenant access to Tenant A's DO using Tenant B's identity fails closed (403)
    expectErr(await stubA.getSnapshot(tenantB), 'TENANT_MISMATCH', 403);
    expectErr(
      await stubA.postSpikeSale(tenantB, {
        operationId: generateUlid(),
        businessDate: '2026-11-24',
        actorId: generateUlid(),
        lines: [{ productId: prodA, qtyMilli: 1_000, unitPriceMinor: 7_500 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 7_500 }],
      }),
      'TENANT_MISMATCH',
      403,
    );
  });

  it('4. Single-transaction atomicity & rollback: failure mid-transactionSync leaves zero rows committed', async () => {
    const tenantId = generateUlid();
    const stub = tenantStub(tenantId);
    expectOk(await stub.initTenant(tenantId));

    const p1 = generateUlid();
    const p2 = generateUlid();
    expectOk(
      await stub.seedProduct(tenantId, {
        id: p1,
        sku: 'ATOMIC-1',
        name: 'Enough Stock',
        stockQtyMilli: 10_000,
        unitCostSubminor: 200_000,
        unitPriceMinor: 2_500,
      }),
    );
    expectOk(
      await stub.seedProduct(tenantId, {
        id: p2,
        sku: 'ATOMIC-2',
        name: 'Low Stock',
        stockQtyMilli: 500,
        unitCostSubminor: 200_000,
        unitPriceMinor: 2_500,
      }),
    );

    expectErr(
      await stub.postSpikeSale(tenantId, {
        operationId: generateUlid(),
        businessDate: '2026-11-24',
        actorId: generateUlid(),
        lines: [
          { productId: p1, qtyMilli: 2_000, unitPriceMinor: 2_500 },
          { productId: p2, qtyMilli: 1_000, unitPriceMinor: 2_500 },
        ],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 7_500 }],
      }),
      'INSUFFICIENT_STOCK',
      409,
    );

    expectErr(
      await stub.postSpikeSale(tenantId, {
        operationId: generateUlid(),
        businessDate: '2026-11-24',
        actorId: generateUlid(),
        lines: [{ productId: p1, qtyMilli: 1_000, unitPriceMinor: 2_500 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 2_500 }],
        failAfterJournalForTest: true,
      }),
      'INJECTED_ROLLBACK',
      500,
    );

    const snap = expectOk(await stub.getSnapshot(tenantId));
    expect(snap.salesCount).toBe(0);
    expect(snap.saleLinesCount).toBe(0);
    expect(snap.journalEntriesCount).toBe(0);
    expect(snap.journalLinesCount).toBe(0);
    expect(snap.stockMovementsCount).toBe(0);
    expect(snap.auditEventsCount).toBe(0);
    expect(snap.outboxEventsCount).toBe(0);
    expect(snap.idempotencyCount).toBe(0);
    expect(snap.productsById[p1].stockQtyMilli).toBe(10_000);
    expect(snap.productsById[p2].stockQtyMilli).toBe(500);
  });

  it('5. Idempotency: exact retry replays original receipt with 0 writes; payload mismatch returns 409 IDEMPOTENCY_KEY_REUSED', async () => {
    const tenantId = generateUlid();
    const stub = tenantStub(tenantId);
    expectOk(await stub.initTenant(tenantId));

    const p1 = generateUlid();
    expectOk(
      await stub.seedProduct(tenantId, {
        id: p1,
        sku: 'IDEM-1',
        name: 'Idempotent Tea',
        stockQtyMilli: 20_000,
        unitCostSubminor: 400_000,
        unitPriceMinor: 5_000,
      }),
    );

    const operationId = generateUlid();
    const actorId = generateUlid();
    const payload = {
      operationId,
      businessDate: '2026-11-24',
      actorId,
      lines: [{ productId: p1, qtyMilli: 2_000, unitPriceMinor: 5_000 }],
      payments: [{ accountCode: 'CASH:MAIN', amountMinor: 10_000 }],
    };

    const first = expectOk(await stub.postSpikeSale(tenantId, payload));
    const replay = expectOk(await stub.postSpikeSale(tenantId, payload));

    expect(replay.replayed).toBe(true);
    expect(replay.saleId).toBe(first.saleId);
    expect(replay.invoiceNo).toBe(first.invoiceNo);
    expect(replay.subtotalMinor).toBe(first.subtotalMinor);
    expect(replay.metrics.rowsWritten).toBe(0);

    expectErr(
      await stub.postSpikeSale(tenantId, {
        ...payload,
        lines: [{ productId: p1, qtyMilli: 3_000, unitPriceMinor: 5_000 }],
      }),
      'IDEMPOTENCY_KEY_REUSED',
      409,
    );

    const snap = expectOk(await stub.getSnapshot(tenantId));
    expect(snap.salesCount).toBe(1);
    expect(snap.productsById[p1].stockQtyMilli).toBe(18_000);
  });

  it('6. Concurrency: two simultaneous sales racing for limited stock serialize cleanly with zero oversell', async () => {
    const tenantId = generateUlid();
    const stub = tenantStub(tenantId);
    expectOk(await stub.initTenant(tenantId));

    const p1 = generateUlid();
    expectOk(
      await stub.seedProduct(tenantId, {
        id: p1,
        sku: 'RACE-1',
        name: 'Limited Stock Phone',
        stockQtyMilli: 10_000,
        unitCostSubminor: 100_000_000,
        unitPriceMinor: 1_200_000,
      }),
    );

    const [r1, r2] = await Promise.all([
      stub.postSpikeSale(tenantId, {
        operationId: generateUlid(),
        businessDate: '2026-11-24',
        actorId: generateUlid(),
        lines: [{ productId: p1, qtyMilli: 6_000, unitPriceMinor: 1_200_000 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 7_200_000 }],
      }),
      stub.postSpikeSale(tenantId, {
        operationId: generateUlid(),
        businessDate: '2026-11-24',
        actorId: generateUlid(),
        lines: [{ productId: p1, qtyMilli: 6_000, unitPriceMinor: 1_200_000 }],
        payments: [{ accountCode: 'CASH:MAIN', amountMinor: 7_200_000 }],
      }),
    ]);

    const okResults = [r1, r2].filter((r) => r.ok);
    const errResults = [r1, r2].filter((r) => !r.ok);
    expect(okResults).toHaveLength(1);
    expect(errResults).toHaveLength(1);
    if (!errResults[0].ok) {
      expect(errResults[0].error.code).toBe('INSUFFICIENT_STOCK');
      expect(errResults[0].error.status).toBe(409);
    }

    const snap = expectOk(await stub.getSnapshot(tenantId));
    expect(snap.salesCount).toBe(1);
    expect(snap.productsById[p1].stockQtyMilli).toBe(4_000);
    expect(snap.trialBalanceSignedSum).toBe(0);
  });

  it('7. WebCrypto PBKDF2-SHA256: hashes/verifies password & 6-digit PIN safely and benchmarks iteration latency for Free 10ms CPU limit', async () => {
    const encoded = await hashSecret('StrongPass#2026');
    expect(encoded.startsWith(`pbkdf2_sha256$${FREE_SAFE_ITERATIONS}$`)).toBe(true);
    expect(await verifySecret('StrongPass#2026', encoded)).toBe(true);
    expect(await verifySecret('WrongPass#2026', encoded)).toBe(false);
    expect(needsRehash(encoded, FREE_SAFE_ITERATIONS)).toBe(false);
    expect(needsRehash(encoded, PAID_RECOMMENDED_ITERATIONS)).toBe(true);

    const pinEncoded = await hashSecret('482910', { iterations: 25_000 });
    expect(await verifySecret('482910', pinEncoded)).toBe(true);
    expect(await verifySecret('482911', pinEncoded)).toBe(false);
    expect(await verifySecret('', pinEncoded)).toBe(false);
    expect(await verifySecret('482910', 'invalid-format')).toBe(false);
    expect(await verifySecret('482910', 'pbkdf2_sha256$5000$' + 'aa'.repeat(16) + '$' + 'bb'.repeat(32))).toBe(false);
    expect(await verifySecret('482910', 'pbkdf2_sha256$200000$' + 'aa'.repeat(16) + '$' + 'bb'.repeat(32))).toBe(false);
    expect(await verifySecret('482910', 'pbkdf2_sha256$10000.5$' + 'aa'.repeat(16) + '$' + 'bb'.repeat(32))).toBe(false);
    expect(await verifySecret('482910', 'pbkdf2_sha256$10000$zzzz$' + 'bb'.repeat(32))).toBe(false);
    expect(await verifySecret('482910', 'pbkdf2_sha256$10000$' + 'aa'.repeat(8) + '$' + 'bb'.repeat(32))).toBe(false);

    const timings = await benchmarkPbkdf2([10_000, 25_000, 50_000, 100_000]);
    expect(timings).toHaveLength(4);
    for (const sample of timings) {
      expect(sample.verified).toBe(true);
      console.info(
        `[PHASE0-METRIC] PBKDF2-SHA256 iterations=${sample.iterations} hashMs=${sample.hashMs.toFixed(2)} verifyMs=${sample.verifyMs.toFixed(2)}`,
      );
    }
  });

  it('8. HTTP Worker routing, HisabIQ error envelope contract, and R2 MEDIA binding round-trip', async () => {
    const healthRes = await workerExports.default.fetch('https://hisabiq.local/api/v1/health');
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as { data: { ok: boolean; runtime: string; phase: number } };
    expect(healthBody.data.ok).toBe(true);
    expect(healthBody.data.runtime).toBe('cloudflare-workers');
    expect(healthBody.data.phase).toBeGreaterThanOrEqual(0);

    const notFoundRes = await workerExports.default.fetch('https://hisabiq.local/api/v1/does-not-exist');
    expect(notFoundRes.status).toBe(404);
    const errBody = (await notFoundRes.json()) as {
      error: { code: string; message: string; details: Record<string, string>; traceId: string };
    };
    expect(errBody.error.code).toBe('NOT_FOUND');
    expect(errBody.error.message.trim().length).toBeGreaterThan(0);
    expect(typeof errBody.error.details).toBe('object');
    expect(isUlid(errBody.error.traceId)).toBe(true);

    const tenantId = generateUlid();
    const objectKey = `tenants/${tenantId}/invoice-logo.png`;
    const samplePngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await workerEnv.MEDIA.put(objectKey, samplePngBytes, {
      httpMetadata: { contentType: 'image/png' },
    });
    const stored = await workerEnv.MEDIA.get(objectKey);
    expect(stored).not.toBeNull();
    expect(stored?.httpMetadata?.contentType).toBe('image/png');
    const readBytes = new Uint8Array(await stored!.arrayBuffer());
    expect(Array.from(readBytes)).toEqual(Array.from(samplePngBytes));
    await workerEnv.MEDIA.delete(objectKey);
    expect(await workerEnv.MEDIA.get(objectKey)).toBeNull();
  });
});
