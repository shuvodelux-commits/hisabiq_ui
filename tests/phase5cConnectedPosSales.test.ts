import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveConnectedModule } from '../src/integration/moduleRegistry.ts';
import {
  canCreateSale,
  canCreateSalesReturn,
  canViewPosProducts,
  canViewSaleCosts,
  canViewSales,
  canViewSalesReturns,
  computeCartLineNetMinor,
  computeCartTotals,
  decodeDeleteSaleDraftReceipt,
  decodeSalesReturnEnvelope,
  deleteConnectedSaleDraft,
  formatMinorToTakaInput,
  formatQtyMilli,
  hasAnyPosAccess,
  hasAnySalesAccess,
  parseQtyInputToMilli,
  parseTakaInputToMinor,
  postConnectedSale,
  postConnectedSalesReturn,
  voidConnectedSale,
  wireMoneyAccountCode,
} from '../src/integration/sales-writes.ts';

const ULID_A = '01J00000000000000000000001';
const ULID_B = '01J00000000000000000000002';
const ULID_C = '01J00000000000000000000003';
const ULID_D = '01J00000000000000000000004';
const ULID_E = '01J00000000000000000000005';
const ULID_F = '01J00000000000000000000006';

function withMockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  fn: () => Promise<void>,
): Promise<void> {
  const prevFetch = globalThis.fetch;
  const prevLocation = (globalThis as { location?: unknown }).location;
  (globalThis as { location?: unknown }).location = { origin: 'https://hisabiq.local' };
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return Promise.resolve(handler(url, init));
  }) as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = prevFetch;
    if (prevLocation === undefined) delete (globalThis as { location?: unknown }).location;
    else (globalThis as { location?: unknown }).location = prevLocation;
  });
}

test('Phase 5C moduleRegistry activates /app/pos, /app/sales, /app/purchases, /app/expenses, and /app/quotations while keeping /app/vendors pending', () => {
  assert.equal(resolveConnectedModule('/app/pos').status, 'live');
  assert.equal(resolveConnectedModule('/app/sales').status, 'live');
  assert.equal(resolveConnectedModule('/app/purchases').status, 'live');
  assert.equal(resolveConnectedModule('/app/expenses').status, 'live');
  assert.equal(resolveConnectedModule('/app/quotations').status, 'live');
  assert.equal(resolveConnectedModule('/app/vendors').status, 'pending');
});

test('Phase 5C permission predicates enforce strict RBAC gating', () => {
  assert.equal(hasAnyPosAccess([]), false);
  assert.equal(hasAnyPosAccess(['sale.invoice.view']), false);
  assert.equal(hasAnyPosAccess(['sale.invoice.create']), false);
  assert.equal(hasAnyPosAccess(['sale.invoice.create', 'sale.invoice.view']), true);
  assert.equal(canViewPosProducts(['sale.invoice.create']), false);
  assert.equal(canViewPosProducts(['sale.invoice.view']), true);
  assert.equal(canCreateSale(['sale.invoice.create']), true);
  assert.equal(canViewSales(['sale.invoice.view']), true);
  assert.equal(canCreateSalesReturn(['sale.return.create']), true);
  assert.equal(canViewSalesReturns(['sale.return.create']), false);
  assert.equal(canViewSalesReturns(['sale.invoice.view']), true);
  assert.equal(canViewSalesReturns(['catalog.product.view']), false);
  assert.equal(hasAnySalesAccess(['catalog.product.view']), false);
  assert.equal(hasAnySalesAccess(['sale.return.create']), false);
  assert.equal(hasAnySalesAccess(['sale.invoice.view']), true);
  assert.equal(canViewSaleCosts(['inventory.cost.view']), true);
  assert.equal(canViewSaleCosts(['sale.invoice.view']), false);
  assert.equal(wireMoneyAccountCode({ id: ULID_A, type: 'CASH' }), `CASH:${ULID_A}`);
  assert.equal(wireMoneyAccountCode({ id: ULID_B, type: 'BANK' }), `BANK:${ULID_B}`);
  assert.equal(wireMoneyAccountCode({ id: ULID_C, type: 'MFS' }), `BANK:${ULID_C}`);
});

test('Phase 5C exact integer poisha and scale-3 quantity math has zero float drift', () => {
  assert.equal(parseTakaInputToMinor(''), 0);
  assert.equal(parseTakaInputToMinor('125'), 12_500);
  assert.equal(parseTakaInputToMinor('125.5'), 12_550);
  assert.equal(parseTakaInputToMinor('19.99'), 1_999);
  assert.equal(parseTakaInputToMinor('-5'), null);
  assert.equal(parseTakaInputToMinor('12.345'), null);
  assert.equal(formatMinorToTakaInput(12_550), '125.50');
  assert.equal(formatMinorToTakaInput(12_500), '125');

  assert.equal(parseQtyInputToMilli('2'), 2_000);
  assert.equal(parseQtyInputToMilli('1.25'), 1_250);
  assert.equal(parseQtyInputToMilli('0.125'), 125);
  assert.equal(parseQtyInputToMilli('1.2345'), null);
  assert.equal(formatQtyMilli(2_500), '2.5');
  assert.equal(formatQtyMilli(2_000), '2');
  assert.equal(formatQtyMilli(-1_250), '−1.25');

  assert.deepEqual(computeCartLineNetMinor(1_500, 10_000, 500), {
    lineTotalMinor: 15_000,
    netMinor: 14_500,
  });

  const rounded = computeCartTotals(
    [
      { qtyMilli: 1_000, unitPriceMinor: 10_060, lineDiscountMinor: 0 },
      { qtyMilli: 2_000, unitPriceMinor: 5_000, lineDiscountMinor: 100 },
    ],
    500,
    true,
  );
  assert.equal(rounded.itemsTotalMinor, 20_060);
  assert.equal(rounded.lineDiscountTotalMinor, 100);
  assert.equal(rounded.invoiceDiscountMinor, 500);
  assert.equal(rounded.roundingMinor, 40);
  assert.equal(rounded.grandTotalMinor, 19_500);
});

test('Phase 5C strict write adapters validate requests, attach Idempotency-Key, and fail closed on corrupt responses', async () => {
  const sampleSale = {
    id: ULID_A,
    number: 'INV-000001',
    partyId: ULID_B,
    isWalkIn: false,
    customerName: 'Karim',
    customerPhone: '01711000000',
    customerGuardianName: null,
    customerAddress: null,
    businessDate: '2026-11-28',
    dueDate: null,
    status: 'POSTED',
    notes: null,
    lines: [
      {
        id: ULID_C,
        productId: ULID_D,
        productName: 'Rice',
        displayName: null,
        unitName: 'Piece',
        qty: 2_000,
        unitPriceMinor: 8_000,
        lineDiscountMinor: 0,
        lineTotalMinor: 16_000,
        discountShareMinor: 0,
        netAmountMinor: 16_000,
        source: 'OWN_STOCK',
        vendorPartyId: null,
        vendorName: null,
        isProvisionalCost: false,
        tracksSerial: false,
        allocations: [],
      },
    ],
    payments: [
      {
        id: ULID_E,
        accountCode: `CASH:${ULID_F}`,
        accountName: 'Main Cash',
        accountType: 'CASH',
        amountMinor: 16_000,
      },
    ],
    itemsTotalMinor: 16_000,
    discountMinor: 0,
    grandTotalMinor: 16_000,
    paidMinor: 16_000,
    dueMinor: 0,
    changeMinor: 0,
    advanceMinor: 0,
    ageing: 'NOT_DUE',
    version: 1,
    presentation: null,
    receipts: [],
    warnings: [],
    originMode: 'ONLINE',
    originDeviceName: null,
    originDeviceCode: null,
    deviceCreatedAt: null,
  };

  let capturedOpKey = '';
  let capturedSaleBody: Record<string, unknown> | null = null;
  await withMockFetch(
    (url, init) => {
      const headers = new Headers(init?.headers);
      capturedOpKey = headers.get('Idempotency-Key') ?? '';
      if (url.endsWith('/api/v1/sales') && init?.method === 'POST') {
        capturedSaleBody = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify({ data: sampleSale }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith(`/api/v1/sales/${ULID_A}/void`)) {
        return new Response(JSON.stringify({ data: { ...sampleSale, status: 'VOIDED', version: 2 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith(`/api/v1/sales/drafts/${ULID_B}`) && init?.method === 'DELETE') {
        return new Response(JSON.stringify({ data: { deleted: true, id: ULID_B } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/v1/sales-returns') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            data: {
              id: ULID_F,
              number: 'SR-000001',
              saleId: ULID_A,
              saleNumber: 'INV-000001',
              partyId: ULID_B,
              customerName: 'Karim',
              businessDate: '2026-11-28',
              reason: 'DAMAGED',
              note: null,
              returnValueMinor: 8_000,
              refundMinor: 3_000,
              creditMinor: 5_000,
              refundAccountCode: `CASH:${ULID_E}`,
              refundAccountName: 'Main Cash',
              approvedByName: null,
              lines: [
                {
                  id: ULID_E,
                  saleLineId: ULID_C,
                  productId: ULID_D,
                  productName: 'Rice',
                  unitName: 'Piece',
                  qty: 1_000,
                  valueMinor: 8_000,
                },
              ],
              createdAt: '2026-11-28T10:00:00.000Z',
            },
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    },
    async () => {
      const posted = await postConnectedSale(
        'tok-valid',
        {
          partyId: ULID_B,
          businessDate: '2026-11-28',
          applyRounding: false,
          lines: [{ productId: ULID_D, qtyMilli: 2_000, unitPriceMinor: 8_000 }],
          payments: [{ accountCode: 'CASH:MAIN', amountMinor: 16_000 }],
        },
        ULID_E,
      );
      assert.equal(posted.number, 'INV-000001');
      assert.equal(capturedOpKey, ULID_E);
      assert.equal(capturedSaleBody?.applyRounding, false, 'applyRounding: false must be serialized explicitly');

      const voided = await voidConnectedSale('tok-valid', ULID_A, {
        expectedVersion: 1,
        reason: 'Wrong bill',
      });
      assert.equal(voided.status, 'VOIDED');

      await assert.rejects(() =>
        voidConnectedSale('tok-valid', ULID_A, {
          expectedVersion: 1,
          reason: 'x'.repeat(251),
        }),
      );
      await assert.rejects(() =>
        postConnectedSale(
          'tok-valid',
          {
            partyId: ULID_B,
            businessDate: '2026-11-28',
            lines: [{ productId: ULID_D, qtyMilli: 1_000, unitPriceMinor: 900_000_000_001 }],
            payments: [],
          },
          ULID_E,
        ),
      );

      const deleted = await deleteConnectedSaleDraft('tok-valid', ULID_B);
      assert.equal(deleted.deleted, true);

      const ret = await postConnectedSalesReturn(
        'tok-valid',
        {
          saleId: ULID_A,
          reason: 'DAMAGED',
          refundMinor: 3_000,
          refundAccountCode: 'CASH:MAIN',
          lines: [{ saleLineId: ULID_C, qty: 1_000 }],
        },
        ULID_D,
      );
      assert.equal(ret.number, 'SR-000001');
      assert.equal(ret.creditMinor, 5_000);
    },
  );

  // Fail-closed decoder checks
  assert.throws(() => decodeDeleteSaleDraftReceipt({ data: { deleted: true, id: ULID_A } }, ULID_B));
  assert.throws(() => decodeSalesReturnEnvelope({ data: { id: ULID_A } }));
});

test('Phase 5C connected POS & Sales workspaces NEVER import preview/demo stores', () => {
  for (const rel of [
    'src/integration/sales-writes.ts',
    'src/integration/ConnectedPosWorkspace.tsx',
    'src/integration/ConnectedSalesWorkspace.tsx',
  ]) {
    const src = readFileSync(rel, 'utf8');
    assert.equal(/erpDemoStore|demoData|mockData|previewStore/.test(src), false, `${rel} must not import preview stores`);
  }
});
