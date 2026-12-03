import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { resolveConnectedModule } from '../src/integration/moduleRegistry.ts';
import {
  approveOfflineDevice,
  decodeOfflineDeviceList,
  decodeOfflineSnapshot,
  decodeOfflineStatus,
  decodeOfflineUsers,
  decodeRecycleBinDetail,
  decodeRecycleBinList,
  decodeSyncConflictList,
  decodeSyncPullResponse,
  decodeSyncPushResponse,
  decodeSyncStatus,
  fetchRecycleBinItem,
  purgeRecycleBinItem,
  resolveSyncConflict,
  restoreRecycleBinItem,
} from '../src/integration/recycle-offline.ts';
import {
  clearTenantOfflineVault,
  enqueueOfflineOperation,
  flushOfflineOutbox,
  formatOfflineInvoiceNumber,
  getOrCreateTenantDeviceIdentity,
  listOutboxOperations,
  markOutboxResults,
  pruneSyncedOutboxOperations,
  readOfflineSnapshotCache,
  saveOfflineSnapshotCache,
} from '../src/integration/offline-idb.ts';

const VALID_ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const VALID_ULID_2 = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

test('moduleRegistry flips recycle-bin to live for Phase 8C', () => {
  const info = resolveConnectedModule('/app/recycle-bin');
  assert.equal(info.id, 'recycle-bin');
  assert.equal(info.status, 'live');
  assert.equal(info.targetPhase, 'Phase 8C');
});

test('Recycle Bin runtime decoders accept valid payloads and fail closed on malformed data', () => {
  const validEntry = {
    id: VALID_ULID,
    entityKind: 'SALE_DRAFT',
    module: 'SALES',
    sourceId: VALID_ULID_2,
    label: 'Counter Hold #1',
    summary: { itemCount: 2 },
    state: 'DELETED',
    deletedById: VALID_ULID,
    deletedByName: 'Shop Owner',
    deletedAt: '2026-12-01T10:00:00.000Z',
    expiresAt: '2026-12-31T10:00:00.000Z',
    daysRemaining: 29,
    restoredById: null,
    restoredByName: null,
    restoredAt: null,
    purgedById: null,
    purgedByName: null,
    purgedAt: null,
    version: 1,
  };

  const list = decodeRecycleBinList({
    data: {
      items: [validEntry],
      nextCursor: null,
      counts: { deleted: 1, expiringSoon: 0, restored: 0, purged: 0, expired: 0 },
    },
  });
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].entityKind, 'SALE_DRAFT');
  assert.equal(list.counts.deleted, 1);

  const detail = decodeRecycleBinDetail({ data: { ...validEntry, snapshot: { label: 'Counter Hold #1' } } });
  assert.equal(detail.snapshot.label, 'Counter Hold #1');

  // Fail closed on invalid enum / missing counts / bad envelope
  assert.throws(() => decodeRecycleBinList({ data: { items: [{ ...validEntry, entityKind: 'SALE' }], nextCursor: null, counts: { deleted: 1, expiringSoon: 0, restored: 0, purged: 0, expired: 0 } } }));
  assert.throws(() => decodeRecycleBinList({ data: { items: [], nextCursor: null } }));
  assert.throws(() => decodeRecycleBinDetail({ data: null }));
});

test('Offline & Sync runtime decoders validate all DTOs and reject malformed responses', () => {
  const dev = {
    id: VALID_ULID,
    name: 'Main Counter PC',
    status: 'ACTIVE',
    isThisDevice: true,
    platform: 'Chrome / Linux',
    deviceCode: 'D01',
    registeredByName: 'Owner',
    registeredAt: '2026-12-01T10:00:00.000Z',
    requestedAt: null,
    approvedAt: '2026-12-01T10:01:00.000Z',
    approvedByName: 'Owner',
    revokedAt: null,
    revokedByName: null,
    revokeReason: null,
    lastSeenAt: '2026-12-01T10:02:00.000Z',
    quarantinesPushes: false,
    gateInstalled: true,
    gatePersisted: true,
    gateAvailableBytes: 50_000_000,
    storedSnapshotBytes: 4096,
    snapshotUsageBytes: 8192,
    snapshotQuotaBytes: 100_000_000,
    snapshotElapsedMs: 120,
    snapshotReportedAt: '2026-12-01T10:02:00.000Z',
    invoiceBlockStart: 1,
    invoiceBlockSize: 200,
    version: 2,
  };

  const st = decodeOfflineStatus({
    data: {
      tenantId: VALID_ULID,
      device: dev,
      activeDeviceId: VALID_ULID,
      activeDeviceName: 'Main Counter PC',
      activeIsThisDevice: true,
      snapshotBytes: 4096,
      requiredBytes: 10_000_000,
      canRegister: true,
      canApprove: true,
      canRename: true,
      canRevoke: true,
      canForceRevoke: true,
    },
  });
  assert.equal(st.activeIsThisDevice, true);
  assert.equal(st.device?.deviceCode, 'D01');

  const devList = decodeOfflineDeviceList({ data: { devices: [dev], activeDeviceId: VALID_ULID } });
  assert.equal(devList.devices.length, 1);

  const users = decodeOfflineUsers({
    data: {
      deviceId: VALID_ULID,
      users: [{ userId: VALID_ULID, displayName: 'Owner', username: '01700000001' }],
      candidates: [{ userId: VALID_ULID, displayName: 'Owner', username: '01700000001', roleName: 'Owner' }],
    },
  });
  assert.equal(users.candidates[0].roleName, 'Owner');

  const snap = decodeOfflineSnapshot({
    data: {
      takenAt: '2026-12-01T10:02:00.000Z',
      takenByName: 'Owner',
      schemaVersion: 11,
      deviceId: VALID_ULID,
      deviceCode: 'D01',
      invoiceBlockStart: 1,
      invoiceBlockSize: 200,
      cashSessionEnabled: false,
      openCashSessionId: null,
      lockedThroughDate: null,
      includes: { products: true, customers: true, moneyAccounts: true, cost: false, users: true, sales: true },
      products: [
        {
          id: VALID_ULID_2,
          sku: 'RICE-1',
          barcode: null,
          name: 'Miniket Rice',
          nameBn: 'মিনিকেট চাল',
          unitPriceMinor: 8500,
          stockQtyMilli: 10_000,
          minStockMilli: 2_000,
          unitCostSubminor: null,
          version: 1,
        },
      ],
      customers: [
        { id: VALID_ULID_2, name: 'Walk-in', phone: null, isSystemReserved: true, creditLimitMinor: null, version: 1 },
      ],
      moneyAccounts: [{ id: VALID_ULID_2, code: 'CASH:MAIN', name: 'Main Cash', type: 'CASH', isDefault: true }],
      users: [{ id: VALID_ULID, displayName: 'Owner', username: '01700000001', permissions: ['sale.invoice.create'] }],
      recentSales: [],
    },
  });
  assert.equal(snap.products[0].unitCostSubminor, null);
  assert.equal(snap.includes.cost, false);

  const push = decodeSyncPushResponse({
    data: {
      wireVersion: 1,
      serverTime: '2026-12-01T10:05:00.000Z',
      deviceStatus: 'ACTIVE',
      openConflicts: 0,
      results: [
        {
          operationId: VALID_ULID,
          localSeq: 1,
          outcome: 'APPLIED',
          serverSeq: 1,
          documentId: VALID_ULID_2,
          documentNumber: 'INV-000001',
          reasonCode: null,
          message: null,
          conflictId: null,
          divergence: null,
        },
      ],
    },
  });
  assert.equal(push.results[0].outcome, 'APPLIED');

  const pull = decodeSyncPullResponse({
    data: {
      changes: [
        {
          entity: 'PRODUCT',
          id: VALID_ULID_2,
          kind: 'UPSERT',
          entityVersion: 2,
          payload: { name: 'Miniket Rice' },
          changedAt: '2026-12-01T10:06:00.000Z',
        },
      ],
      nextCursor: '2026-12-01T10:06:00.000Z|PRODUCT|' + VALID_ULID_2,
      hasMore: false,
      serverTime: '2026-12-01T10:06:01.000Z',
    },
  });
  assert.equal(pull.changes.length, 1);

  const syncSt = decodeSyncStatus({
    data: {
      wireVersion: 1,
      deviceId: VALID_ULID,
      name: 'Main Counter PC',
      deviceCode: 'D01',
      status: 'ACTIVE',
      lastPushAt: null,
      lastPullAt: null,
      cursor: null,
      appliedCount: 1,
      openConflictCount: 0,
      resolvedConflictCount: 0,
      discardedCount: 0,
      serverTime: '2026-12-01T10:06:01.000Z',
    },
  });
  assert.equal(syncSt.appliedCount, 1);

  const conflicts = decodeSyncConflictList({
    data: {
      items: [
        {
          id: VALID_ULID,
          operationId: VALID_ULID_2,
          opType: 'SALE_CREATE',
          documentNumber: 'INV-OFF-D01-0001',
          deviceId: VALID_ULID,
          deviceName: 'Main Counter PC',
          deviceCode: 'D01',
          deviceCreatedAt: '2026-12-01T10:03:00.000Z',
          businessDate: '2026-12-01',
          recordedById: VALID_ULID,
          recordedByName: 'Owner',
          reasonCode: 'INSUFFICIENT_STOCK',
          reasonMessage: 'Not enough stock',
          localState: null,
          serverState: { stockQtyMilli: 5000 },
          payload: { lines: [] },
          suggestedActions: ['RETRY_AS_IS', 'RETRY_WITH_PATCH', 'DISCARD'],
          status: 'OPEN',
          resolution: null,
          resolutionReason: null,
          resolvedDocumentId: null,
          resolvedDocumentNumber: null,
          resolvedAt: null,
          resolvedByName: null,
          attempts: 1,
          createdAt: '2026-12-01T10:04:00.000Z',
        },
      ],
      nextCursor: null,
    },
  });
  assert.equal(conflicts.items[0].reasonCode, 'INSUFFICIENT_STOCK');

  // Fail closed on invalid enums
  assert.throws(() => decodeOfflineStatus({ data: { ...st, device: { ...dev, status: 'UNKNOWN_STATUS' } } }));
  assert.throws(() =>
    decodeSyncConflictList({
      data: {
        items: [{ ...conflicts.items[0], suggestedActions: ['INVALID_ACTION'] }],
        nextCursor: null,
      },
    }),
  );
  assert.throws(() => decodeSyncPullResponse({ data: { changes: [{ entity: 'USERS', id: VALID_ULID, kind: 'UPSERT', entityVersion: 1, payload: {}, changedAt: 'x' }], nextCursor: null, hasMore: false, serverTime: 'x' } }));
});

test('Client helpers reject malformed ULIDs before issuing network calls', async () => {
  await assert.rejects(() => fetchRecycleBinItem('tok', 'not-a-ulid'));
  await assert.rejects(() => restoreRecycleBinItem('tok', 'bad'));
  await assert.rejects(() => purgeRecycleBinItem('tok', 'bad'));
  await assert.rejects(() => approveOfflineDevice('tok', { deviceId: 'bad' }));
  await assert.rejects(() => resolveSyncConflict('tok', 'bad', { resolution: 'DISCARD', reason: 'test' }));
});

test('Offline IndexedDB vault enforces tenant isolation, monotonic seq, invoice numbers, and flush orchestration', async () => {
  const tenantA = '01ARZ3NDEKTSV4RRFFQ69G5FAA';
  const tenantB = '01ARZ3NDEKTSV4RRFFQ69G5FAB';
  await clearTenantOfflineVault(tenantA);
  await clearTenantOfflineVault(tenantB);

  const idA1 = await getOrCreateTenantDeviceIdentity(tenantA);
  const idA2 = await getOrCreateTenantDeviceIdentity(tenantA);
  const idB1 = await getOrCreateTenantDeviceIdentity(tenantB);
  assert.equal(idA1.deviceKey, idA2.deviceKey);
  assert.notEqual(idA1.deviceKey, idB1.deviceKey);

  assert.equal(formatOfflineInvoiceNumber('D01', 1, 0), 'INV-OFF-D01-0001');
  assert.equal(formatOfflineInvoiceNumber('D01', 201, 4), 'INV-OFF-D01-0205');
  assert.equal(formatOfflineInvoiceNumber(null, null, 0), null);

  const saved = await saveOfflineSnapshotCache(tenantA, {
    takenAt: '2026-12-01T10:00:00.000Z',
    takenByName: 'Owner',
    schemaVersion: 11,
    deviceId: VALID_ULID,
    deviceCode: 'D01',
    invoiceBlockStart: 1,
    invoiceBlockSize: 200,
    cashSessionEnabled: false,
    openCashSessionId: null,
    lockedThroughDate: null,
    includes: { products: true, customers: true, moneyAccounts: true, cost: false, users: true, sales: true },
    products: [],
    customers: [],
    moneyAccounts: [],
    users: [],
    recentSales: [],
  });
  assert.ok(saved.storedBytes > 50);
  assert.ok((await readOfflineSnapshotCache(tenantA)) !== null);
  assert.equal(await readOfflineSnapshotCache(tenantB), null);

  const op1 = await enqueueOfflineOperation(tenantA, {
    type: 'SALE_CREATE',
    userId: VALID_ULID,
    businessDate: '2026-12-01',
    payload: { partyId: null, lines: [], payments: [] },
    clientResultDigest: { itemsTotalMinor: 5000, discountMinor: 0, grandTotalMinor: 5000, paidMinor: 5000, dueMinor: 0 },
  });
  const op2 = await enqueueOfflineOperation(tenantA, {
    type: 'SALE_CREATE',
    userId: VALID_ULID,
    businessDate: '2026-12-01',
    payload: { partyId: null, lines: [], payments: [] },
  });
  assert.equal(op1.localSeq, 1);
  assert.equal(op1.documentNumber, 'INV-OFF-D01-0001');
  assert.equal(op2.localSeq, 2);
  assert.equal(op2.documentNumber, 'INV-OFF-D01-0002');
  assert.equal((await listOutboxOperations(tenantB)).length, 0);

  await markOutboxResults(tenantA, [
    {
      operationId: op1.operationId,
      localSeq: 1,
      outcome: 'APPLIED',
      serverSeq: 10,
      documentId: VALID_ULID_2,
      documentNumber: 'INV-000010',
      reasonCode: null,
      message: null,
      conflictId: null,
      divergence: null,
    },
    {
      operationId: op2.operationId,
      localSeq: 2,
      outcome: 'CONFLICT',
      serverSeq: null,
      documentId: null,
      documentNumber: null,
      reasonCode: 'INSUFFICIENT_STOCK',
      message: 'Out of stock',
      conflictId: VALID_ULID,
      divergence: null,
    },
  ]);

  const pruned = await pruneSyncedOutboxOperations(tenantA);
  assert.equal(pruned, 1);
  const remaining = await listOutboxOperations(tenantA);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].status, 'CONFLICT');

  // Verify flushOfflineOutbox calls /api/v1/sync/push then /api/v1/sync/pull
  const op3 = await enqueueOfflineOperation(tenantA, {
    type: 'CUSTOMER_RECEIPT_RECORD',
    userId: VALID_ULID,
    businessDate: '2026-12-01',
    payload: { customerPartyId: VALID_ULID_2, accountCode: 'CASH:MAIN', amountMinor: 1000 },
  });

  const origFetch = globalThis.fetch;
  const origWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { location: { origin: 'https://hisabiq.test' } };
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/api/v1/sync/push')) {
      return new Response(
        JSON.stringify({
          data: {
            wireVersion: 1,
            serverTime: '2026-12-01T11:00:00.000Z',
            deviceStatus: 'ACTIVE',
            openConflicts: 0,
            results: [
              {
                operationId: op3.operationId,
                localSeq: op3.localSeq,
                outcome: 'APPLIED',
                serverSeq: 11,
                documentId: VALID_ULID_2,
                documentNumber: 'RCP-000011',
                reasonCode: null,
                message: null,
                conflictId: null,
                divergence: null,
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('/api/v1/sync/pull')) {
      const isSecondPage = url.includes('cursor=2026-12-01T11%3A00%3A00.000Z');
      if (!isSecondPage) {
        return new Response(
          JSON.stringify({
            data: {
              changes: [
                {
                  entity: 'PRODUCT',
                  id: VALID_ULID_2,
                  kind: 'UPSERT',
                  entityVersion: 3,
                  payload: { id: VALID_ULID_2, sku: 'RICE-1', name: 'Miniket Rice Updated', unitPriceMinor: 9200, stockQtyMilli: 7_000, unitCostSubminor: null, status: 'ACTIVE' },
                  changedAt: '2026-12-01T11:00:00.000Z',
                },
              ],
              nextCursor: '2026-12-01T11:00:00.000Z|' + VALID_ULID_2,
              hasMore: true,
              serverTime: '2026-12-01T11:00:01.000Z',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            changes: [
              {
                entity: 'PARTY',
                id: VALID_ULID,
                kind: 'UPSERT',
                entityVersion: 2,
                payload: { id: VALID_ULID, name: 'Synced Buyer', phone: '01711223344', status: 'ACTIVE' },
                changedAt: '2026-12-01T11:00:02.000Z',
              },
            ],
            nextCursor: '2026-12-01T11:00:02.000Z|' + VALID_ULID,
            hasMore: false,
            serverTime: '2026-12-01T11:00:03.000Z',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ data: {} }), { status: 404, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  try {
    const summary = await flushOfflineOutbox('test-jwt-token', tenantA, idA1.deviceKey);
    assert.equal(summary.appliedCount, 1);
    assert.equal(summary.conflictCount, 0);
    assert.equal(summary.pulledChanges, 2);
    assert.equal(calls.length, 3);
    assert.ok(calls[0].includes('/api/v1/sync/push'));
    assert.ok(calls[1].includes('/api/v1/sync/pull'));
    assert.ok(calls[2].includes('/api/v1/sync/pull'));

    // Verify pulled PRODUCT & PARTY deltas were merged into snapshot_cache (P1-4)
    const updatedSnap = await readOfflineSnapshotCache(tenantA);
    assert.ok(updatedSnap !== null);
    assert.equal(updatedSnap.products.length, 1);
    assert.equal(updatedSnap.products[0].name, 'Miniket Rice Updated');
    assert.equal(updatedSnap.products[0].unitPriceMinor, 9200);
    assert.equal(updatedSnap.products[0].stockQtyMilli, 7_000);
    assert.equal(updatedSnap.customers.length, 1);
    assert.equal(updatedSnap.customers[0].name, 'Synced Buyer');

    const updatedMeta = await getOrCreateTenantDeviceIdentity(tenantA);
    assert.equal(updatedMeta.lastCursor, '2026-12-01T11:00:02.000Z|' + VALID_ULID);

    // Verify saving a snapshot with a new invoiceBlockStart resets usedInvoiceCount to 0 (P2-6)
    await saveOfflineSnapshotCache(tenantA, {
      ...updatedSnap,
      invoiceBlockStart: 201,
      takenAt: '2026-12-02T08:00:00.000Z',
    });
    const rolledMeta = await getOrCreateTenantDeviceIdentity(tenantA);
    assert.equal(rolledMeta.invoiceBlockStart, 201);
    assert.equal(rolledMeta.usedInvoiceCount, 0);
    const op4 = await enqueueOfflineOperation(tenantA, {
      type: 'SALE_CREATE',
      userId: VALID_ULID,
      businessDate: '2026-12-02',
      payload: { partyId: null, lines: [], payments: [] },
    });
    assert.equal(op4.documentNumber, 'INV-OFF-D01-0201');
  } finally {
    globalThis.fetch = origFetch;
    (globalThis as { window?: unknown }).window = origWindow;
    await clearTenantOfflineVault(tenantA);
    await clearTenantOfflineVault(tenantB);
  }
});

test('Decoders fail closed when snapshot or conflict payload is not an object (P2-6)', () => {
  assert.throws(() =>
    decodeRecycleBinDetail({
      data: {
        id: VALID_ULID,
        entityKind: 'SALE_DRAFT',
        module: 'SALES',
        sourceId: VALID_ULID_2,
        label: 'Bad',
        summary: null,
        state: 'DELETED',
        deletedById: VALID_ULID,
        deletedByName: 'Owner',
        deletedAt: '2026-12-01T10:00:00.000Z',
        expiresAt: '2026-12-31T10:00:00.000Z',
        daysRemaining: 29,
        restoredById: null,
        restoredByName: null,
        restoredAt: null,
        purgedById: null,
        purgedByName: null,
        purgedAt: null,
        version: 1,
        snapshot: null,
      },
    }),
  );
  assert.throws(() =>
    decodeSyncConflictList({
      data: {
        items: [
          {
            id: VALID_ULID,
            operationId: VALID_ULID_2,
            opType: 'SALE_CREATE',
            documentNumber: null,
            deviceId: VALID_ULID,
            deviceName: 'PC',
            deviceCode: 'D01',
            deviceCreatedAt: '2026-12-01T10:00:00.000Z',
            businessDate: '2026-12-01',
            recordedById: VALID_ULID,
            recordedByName: 'Owner',
            reasonCode: 'INSUFFICIENT_STOCK',
            reasonMessage: 'Low stock',
            localState: null,
            serverState: null,
            payload: 'not-an-object',
            suggestedActions: ['DISCARD'],
            status: 'OPEN',
            resolution: null,
            resolutionReason: null,
            resolvedDocumentId: null,
            resolvedDocumentNumber: null,
            resolvedAt: null,
            resolvedByName: null,
            attempts: 1,
            createdAt: '2026-12-01T10:00:00.000Z',
          },
        ],
        nextCursor: null,
      },
    }),
  );
});

test('Phase 8C-2 connected workspaces obey design, RBAC & isolation contracts', () => {
  const root = path.resolve(process.cwd());
  const recycleSrc = readFileSync(path.join(root, 'src/integration/ConnectedRecycleBinWorkspace.tsx'), 'utf8');
  const offlineSrc = readFileSync(path.join(root, 'src/integration/ConnectedOfflineWorkspace.tsx'), 'utf8');
  const posSrc = readFileSync(path.join(root, 'src/integration/ConnectedPosWorkspace.tsx'), 'utf8');
  const shellSrc = readFileSync(path.join(root, 'src/integration/ConnectedAppShell.tsx'), 'utf8');
  const settingsSrc = readFileSync(path.join(root, 'src/integration/ConnectedSettingsWorkspace.tsx'), 'utf8');

  for (const src of [recycleSrc, offlineSrc]) {
    assert.ok(!src.includes('erpDemoStore'), 'Must never import preview erpDemoStore');
    assert.ok(!src.includes('offlinePreview'), 'Must never import synthetic offlinePreview');
    assert.ok(!src.includes('recoveryStore'), 'Must never import preview recoveryStore');
    assert.ok(src.includes('data-erp-table'), 'Must mark tables with data-erp-table');
    assert.ok(src.includes('data-table-helper'), 'Must mark table helpers with data-table-helper');
    assert.ok(!src.includes('font-mono'), 'Must avoid monospace font classes per UI contract');
  }

  // P1-1: Recycle Bin uses explicit recovery.* permissions (never roleName === 'owner')
  assert.ok(recycleSrc.includes("permissions.includes('recovery.view')"));
  assert.ok(recycleSrc.includes("permissions.includes('recovery.restore')"));
  assert.ok(recycleSrc.includes("permissions.includes('recovery.purge')"));
  assert.ok(!recycleSrc.includes("roleName.toLowerCase() === 'owner'"));
  assert.ok(recycleSrc.includes('Expiring ≤ 7d'));

  // P1-2 & P1-3: POS offline digest uses net itemsTotalMinor, capped paidMinor, and preserves draftId on network fallback
  assert.ok(posSrc.includes('validatedTotals.itemsTotalMinor - validatedTotals.lineDiscountTotalMinor'));
  assert.ok(posSrc.includes('Math.min(validatedPaidMinor, validatedTotals.grandTotalMinor)'));
  assert.ok(posSrc.includes('queueInIndexedDb(true)'));
  assert.ok(posSrc.includes('queueInIndexedDb(false)'));

  // P1-5 & P1-6: Offline workspace gates device views, snapshot download, quick sale composer, and inline modal errors
  assert.ok(offlineSrc.includes("permissions.includes('offline.device.view')"));
  assert.ok(offlineSrc.includes("permissions.includes('sale.invoice.create')"));
  assert.ok(offlineSrc.includes('modalError'));

  assert.ok(shellSrc.includes('ConnectedRecycleBinWorkspace'));
  assert.ok(settingsSrc.includes('ConnectedOfflineWorkspace'));
});
