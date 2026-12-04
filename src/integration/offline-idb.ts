import { generateOperationId } from './operation.ts';
import {
  pullSyncChanges,
  pushSyncOperations,
  type ClientResultDigestInput,
  type OfflineSnapshotDto,
  type SyncOpType,
  type SyncOperationInput,
  type SyncOperationResultDto,
  type SyncPullChangeDto,
  type SyncPushResponseDto,
} from './recycle-offline.ts';

/**
 * Phase 8C-2 (MOD-020) — Tenant-Scoped Browser IndexedDB Offline Vault & Outbox Queue.
 *
 * Stores:
 *  - device_meta: persistent per-tenant device identity (deviceKey, publicKey, monotonic localSeq, cursor, invoice block)
 *  - snapshot_cache: latest downloaded POS snapshot (zero password/PIN hashes)
 *  - outbox_ops: queued offline POS sales & customer receipts keyed by ULID operationId
 *
 * Uses native browser `indexedDB` in the browser and falls back cleanly to a tenant-scoped
 * in-memory Map when `indexedDB` is absent (e.g. Node unit tests).
 */

const DB_PREFIX = 'hisabiq-offline-v1:';
const DB_VERSION = 1;
const STORE_META = 'device_meta';
const STORE_SNAPSHOT = 'snapshot_cache';
const STORE_OUTBOX = 'outbox_ops';
const META_KEY = 'primary';
const SNAPSHOT_KEY = 'latest';
const MAX_PUSH_BATCH = 200;

export interface OfflineDeviceMetaRecord {
  key: string;
  tenantId: string;
  deviceKey: string;
  publicKey: string;
  nextLocalSeq: number;
  lastCursor: string | null;
  deviceCode: string | null;
  invoiceBlockStart: number | null;
  invoiceBlockSize: number | null;
  usedInvoiceCount: number;
  lastSnapshotAt: string | null;
  updatedAt: string;
}

export type OutboxEntryStatus = 'PENDING' | 'SYNCED' | 'CONFLICT';

export interface OutboxOperationRecord {
  operationId: string;
  tenantId: string;
  localSeq: number;
  type: SyncOpType;
  payload: Record<string, unknown>;
  context: {
    userId: string;
    businessDate: string;
    deviceCreatedAt: string;
  };
  documentNumber: string | null;
  clientResultDigest: ClientResultDigestInput | null;
  queuedAt: string;
  status: OutboxEntryStatus;
  lastOutcome: SyncOperationResultDto['outcome'] | null;
  lastDocumentId: string | null;
  lastDocumentNumber: string | null;
  lastConflictId: string | null;
  lastReasonCode: SyncOperationResultDto['reasonCode'];
  lastMessage: string | null;
}

interface MemoryVault {
  meta: OfflineDeviceMetaRecord | null;
  snapshot: OfflineSnapshotDto | null;
  outbox: Map<string, OutboxOperationRecord>;
}

const memoryVaults = new Map<string, MemoryVault>();

function getMemoryVault(tenantId: string): MemoryVault {
  let vault = memoryVaults.get(tenantId);
  if (!vault) {
    vault = { meta: null, snapshot: null, outbox: new Map() };
    memoryVaults.set(tenantId, vault);
  }
  return vault;
}

function hasNativeIndexedDb(): boolean {
  return typeof globalThis !== 'undefined' && typeof globalThis.indexedDB !== 'undefined' && globalThis.indexedDB !== null;
}

function randomHex(byteLen: number): string {
  const bytes = new Uint8Array(byteLen);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < byteLen; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function openTenantDb(tenantId: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.open(`${DB_PREFIX}${tenantId}`, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_SNAPSHOT)) {
        db.createObjectStore(STORE_SNAPSHOT, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
        db.createObjectStore(STORE_OUTBOX, { keyPath: 'operationId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB offline vault'));
  });
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export function detectDevicePlatformLabel(): string {
  if (typeof navigator === 'undefined') return 'Browser / Web';
  const ua = navigator.userAgent || '';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Chrome\//.test(ua)
      ? 'Chrome'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser';
  const os = /Android/i.test(ua)
    ? 'Android'
    : /iPhone|iPad|iPod/i.test(ua)
      ? 'iOS'
      : /Windows/i.test(ua)
        ? 'Windows'
        : /Mac OS X/i.test(ua)
          ? 'macOS'
          : /Linux/i.test(ua)
            ? 'Linux'
            : 'Web';
  return `${browser} / ${os}`;
}

export async function getOrCreateTenantDeviceIdentity(tenantId: string): Promise<OfflineDeviceMetaRecord> {
  const nowIso = new Date().toISOString();
  if (!hasNativeIndexedDb()) {
    const vault = getMemoryVault(tenantId);
    if (!vault.meta) {
      const rand = randomHex(16);
      vault.meta = {
        key: META_KEY,
        tenantId,
        deviceKey: `dev_${rand}`,
        publicKey: `hisabiq-web-key-${randomHex(24)}`,
        nextLocalSeq: 1,
        lastCursor: null,
        deviceCode: null,
        invoiceBlockStart: null,
        invoiceBlockSize: null,
        usedInvoiceCount: 0,
        lastSnapshotAt: null,
        updatedAt: nowIso,
      };
    }
    return { ...vault.meta };
  }

  const db = await openTenantDb(tenantId);
  try {
    const tx = db.transaction(STORE_META, 'readwrite');
    const store = tx.objectStore(STORE_META);
    const existing = (await idbReq(store.get(META_KEY))) as OfflineDeviceMetaRecord | undefined;
    if (existing && existing.deviceKey && existing.publicKey) {
      await txDone(tx);
      return existing;
    }
    const created: OfflineDeviceMetaRecord = {
      key: META_KEY,
      tenantId,
      deviceKey: `dev_${randomHex(16)}`,
      publicKey: `hisabiq-web-key-${randomHex(24)}`,
      nextLocalSeq: 1,
      lastCursor: null,
      deviceCode: null,
      invoiceBlockStart: null,
      invoiceBlockSize: null,
      usedInvoiceCount: 0,
      lastSnapshotAt: null,
      updatedAt: nowIso,
    };
    await idbReq(store.put(created));
    await txDone(tx);
    return created;
  } finally {
    db.close();
  }
}

export async function updateTenantDeviceMeta(
  tenantId: string,
  patch: Partial<
    Pick<
      OfflineDeviceMetaRecord,
      'lastCursor' | 'deviceCode' | 'invoiceBlockStart' | 'invoiceBlockSize' | 'usedInvoiceCount' | 'lastSnapshotAt'
    >
  >,
): Promise<OfflineDeviceMetaRecord> {
  const current = await getOrCreateTenantDeviceIdentity(tenantId);
  const updated: OfflineDeviceMetaRecord = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  if (!hasNativeIndexedDb()) {
    getMemoryVault(tenantId).meta = updated;
    return { ...updated };
  }
  const db = await openTenantDb(tenantId);
  try {
    const tx = db.transaction(STORE_META, 'readwrite');
    await idbReq(tx.objectStore(STORE_META).put(updated));
    await txDone(tx);
    return updated;
  } finally {
    db.close();
  }
}

export async function saveOfflineSnapshotCache(
  tenantId: string,
  snapshot: OfflineSnapshotDto,
): Promise<{ storedBytes: number }> {
  const serialized = JSON.stringify(snapshot);
  const storedBytes = new TextEncoder().encode(serialized).byteLength;
  const existingMeta = await getOrCreateTenantDeviceIdentity(tenantId);

  if (!hasNativeIndexedDb()) {
    getMemoryVault(tenantId).snapshot = snapshot;
  } else {
    const db = await openTenantDb(tenantId);
    try {
      const tx = db.transaction(STORE_SNAPSHOT, 'readwrite');
      await idbReq(tx.objectStore(STORE_SNAPSHOT).put({ key: SNAPSHOT_KEY, snapshot }));
      await txDone(tx);
    } finally {
      db.close();
    }
  }

  const blockChanged = existingMeta.invoiceBlockStart !== snapshot.invoiceBlockStart;
  await updateTenantDeviceMeta(tenantId, {
    deviceCode: snapshot.deviceCode,
    invoiceBlockStart: snapshot.invoiceBlockStart,
    invoiceBlockSize: snapshot.invoiceBlockSize,
    ...(blockChanged ? { usedInvoiceCount: 0 } : {}),
    lastSnapshotAt: snapshot.takenAt,
  });

  return { storedBytes };
}

export async function readOfflineSnapshotCache(tenantId: string): Promise<OfflineSnapshotDto | null> {
  if (!hasNativeIndexedDb()) {
    return getMemoryVault(tenantId).snapshot;
  }
  const db = await openTenantDb(tenantId);
  try {
    const tx = db.transaction(STORE_SNAPSHOT, 'readonly');
    const row = (await idbReq(tx.objectStore(STORE_SNAPSHOT).get(SNAPSHOT_KEY))) as
      | { key: string; snapshot: OfflineSnapshotDto }
      | undefined;
    await txDone(tx);
    return row?.snapshot ?? null;
  } finally {
    db.close();
  }
}

export async function applyPullChangesToSnapshotCache(
  tenantId: string,
  changes: ReadonlyArray<SyncPullChangeDto>,
): Promise<boolean> {
  if (changes.length === 0) return false;
  const cached = await readOfflineSnapshotCache(tenantId);
  if (!cached) return false;

  const products = [...cached.products];
  const customers = [...cached.customers];

  for (const ch of changes) {
    if (ch.entity === 'PRODUCT') {
      const idx = products.findIndex((p) => p.id === ch.id);
      if (ch.kind === 'ARCHIVED') {
        if (idx >= 0) products.splice(idx, 1);
      } else {
        const p = ch.payload;
        const existing = idx >= 0 ? products[idx] : null;
        const merged = {
          id: ch.id,
          sku: typeof p.sku === 'string' ? p.sku : p.sku === null ? null : (existing?.sku ?? null),
          barcode: existing?.barcode ?? null,
          name: typeof p.name === 'string' ? p.name : (existing?.name ?? ''),
          nameBn: existing?.nameBn ?? null,
          unitPriceMinor:
            typeof p.unitPriceMinor === 'number' && Number.isFinite(p.unitPriceMinor)
              ? p.unitPriceMinor
              : (existing?.unitPriceMinor ?? 0),
          stockQtyMilli:
            typeof p.stockQtyMilli === 'number' && Number.isFinite(p.stockQtyMilli)
              ? p.stockQtyMilli
              : (existing?.stockQtyMilli ?? 0),
          minStockMilli: existing?.minStockMilli ?? 0,
          unitCostSubminor:
            typeof p.unitCostSubminor === 'number' && Number.isFinite(p.unitCostSubminor)
              ? p.unitCostSubminor
              : p.unitCostSubminor === null
                ? null
                : (existing?.unitCostSubminor ?? null),
          version: ch.entityVersion,
        };
        if (idx >= 0) products[idx] = merged;
        else products.push(merged);
      }
    } else if (ch.entity === 'PARTY') {
      const idx = customers.findIndex((c) => c.id === ch.id);
      if (ch.kind === 'ARCHIVED') {
        if (idx >= 0) customers.splice(idx, 1);
      } else {
        const c = ch.payload;
        const existing = idx >= 0 ? customers[idx] : null;
        const merged = {
          id: ch.id,
          name: typeof c.name === 'string' ? c.name : (existing?.name ?? ''),
          phone: typeof c.phone === 'string' ? c.phone : c.phone === null ? null : (existing?.phone ?? null),
          isSystemReserved: existing?.isSystemReserved ?? false,
          creditLimitMinor: existing?.creditLimitMinor ?? null,
          version: ch.entityVersion,
        };
        if (idx >= 0) customers[idx] = merged;
        else customers.push(merged);
      }
    }
  }

  const nextSnapshot: OfflineSnapshotDto = {
    ...cached,
    products,
    customers,
  };

  if (!hasNativeIndexedDb()) {
    getMemoryVault(tenantId).snapshot = nextSnapshot;
  } else {
    const db = await openTenantDb(tenantId);
    try {
      const tx = db.transaction(STORE_SNAPSHOT, 'readwrite');
      await idbReq(tx.objectStore(STORE_SNAPSHOT).put({ key: SNAPSHOT_KEY, snapshot: nextSnapshot }));
      await txDone(tx);
    } finally {
      db.close();
    }
  }
  return true;
}

export function formatOfflineInvoiceNumber(
  deviceCode: string | null,
  invoiceBlockStart: number | null,
  offset: number,
): string | null {
  if (invoiceBlockStart === null || !Number.isSafeInteger(invoiceBlockStart)) return null;
  const num = invoiceBlockStart + offset;
  const prefix = deviceCode ? `INV-OFF-${deviceCode}` : 'INV-OFF';
  return `${prefix}-${String(num).padStart(4, '0')}`;
}

export async function enqueueOfflineOperation(
  tenantId: string,
  input: {
    operationId?: string;
    type: SyncOpType;
    payload: Record<string, unknown>;
    userId: string;
    businessDate: string;
    documentNumber?: string | null;
    clientResultDigest?: ClientResultDigestInput | null;
  },
): Promise<OutboxOperationRecord> {
  const nowIso = new Date().toISOString();
  const operationId = input.operationId?.trim() || generateOperationId();

  if (!hasNativeIndexedDb()) {
    const meta = await getOrCreateTenantDeviceIdentity(tenantId);
    const vault = getMemoryVault(tenantId);
    const localSeq = meta.nextLocalSeq;
    const docNum =
      input.documentNumber !== undefined
        ? input.documentNumber
        : input.type === 'SALE_CREATE'
          ? formatOfflineInvoiceNumber(meta.deviceCode, meta.invoiceBlockStart, meta.usedInvoiceCount)
          : null;
    const nextUsed =
      input.type === 'SALE_CREATE' && meta.invoiceBlockStart !== null
        ? meta.usedInvoiceCount + 1
        : meta.usedInvoiceCount;
    vault.meta = { ...meta, nextLocalSeq: localSeq + 1, usedInvoiceCount: nextUsed, updatedAt: nowIso };
    const record: OutboxOperationRecord = {
      operationId,
      tenantId,
      localSeq,
      type: input.type,
      payload: input.payload,
      context: { userId: input.userId, businessDate: input.businessDate, deviceCreatedAt: nowIso },
      documentNumber: docNum,
      clientResultDigest: input.clientResultDigest ?? null,
      queuedAt: nowIso,
      status: 'PENDING',
      lastOutcome: null,
      lastDocumentId: null,
      lastDocumentNumber: null,
      lastConflictId: null,
      lastReasonCode: null,
      lastMessage: null,
    };
    vault.outbox.set(operationId, record);
    return { ...record };
  }

  await getOrCreateTenantDeviceIdentity(tenantId);
  const db = await openTenantDb(tenantId);
  try {
    const tx = db.transaction([STORE_META, STORE_OUTBOX], 'readwrite');
    const metaStore = tx.objectStore(STORE_META);
    const outboxStore = tx.objectStore(STORE_OUTBOX);
    const meta = (await idbReq(metaStore.get(META_KEY))) as OfflineDeviceMetaRecord;
    const localSeq = meta.nextLocalSeq;
    const docNum =
      input.documentNumber !== undefined
        ? input.documentNumber
        : input.type === 'SALE_CREATE'
          ? formatOfflineInvoiceNumber(meta.deviceCode, meta.invoiceBlockStart, meta.usedInvoiceCount)
          : null;
    const nextUsed =
      input.type === 'SALE_CREATE' && meta.invoiceBlockStart !== null
        ? meta.usedInvoiceCount + 1
        : meta.usedInvoiceCount;

    const record: OutboxOperationRecord = {
      operationId,
      tenantId,
      localSeq,
      type: input.type,
      payload: input.payload,
      context: { userId: input.userId, businessDate: input.businessDate, deviceCreatedAt: nowIso },
      documentNumber: docNum,
      clientResultDigest: input.clientResultDigest ?? null,
      queuedAt: nowIso,
      status: 'PENDING',
      lastOutcome: null,
      lastDocumentId: null,
      lastDocumentNumber: null,
      lastConflictId: null,
      lastReasonCode: null,
      lastMessage: null,
    };
    await idbReq(metaStore.put({ ...meta, nextLocalSeq: localSeq + 1, usedInvoiceCount: nextUsed, updatedAt: nowIso }));
    await idbReq(outboxStore.put(record));
    await txDone(tx);
    return record;
  } finally {
    db.close();
  }
}

export async function listOutboxOperations(
  tenantId: string,
  statusFilter?: OutboxEntryStatus,
): Promise<OutboxOperationRecord[]> {
  let rows: OutboxOperationRecord[];
  if (!hasNativeIndexedDb()) {
    rows = Array.from(getMemoryVault(tenantId).outbox.values()).map((r) => ({ ...r }));
  } else {
    const db = await openTenantDb(tenantId);
    try {
      const tx = db.transaction(STORE_OUTBOX, 'readonly');
      rows = (await idbReq(tx.objectStore(STORE_OUTBOX).getAll())) as OutboxOperationRecord[];
      await txDone(tx);
    } finally {
      db.close();
    }
  }
  rows.sort((a, b) => a.localSeq - b.localSeq);
  return statusFilter ? rows.filter((r) => r.status === statusFilter) : rows;
}

export async function markOutboxResults(tenantId: string, results: SyncOperationResultDto[]): Promise<void> {
  if (results.length === 0) return;
  const byOpId = new Map(results.map((r) => [r.operationId, r]));

  const apply = (row: OutboxOperationRecord, res: SyncOperationResultDto): OutboxOperationRecord => ({
    ...row,
    status: res.outcome === 'APPLIED' || res.outcome === 'DUPLICATE' ? 'SYNCED' : 'CONFLICT',
    lastOutcome: res.outcome,
    lastDocumentId: res.documentId,
    lastDocumentNumber: res.documentNumber,
    lastConflictId: res.conflictId,
    lastReasonCode: res.reasonCode,
    lastMessage: res.message,
  });

  if (!hasNativeIndexedDb()) {
    const outbox = getMemoryVault(tenantId).outbox;
    for (const [opId, res] of byOpId) {
      const existing = outbox.get(opId);
      if (existing) outbox.set(opId, apply(existing, res));
    }
    return;
  }

  const db = await openTenantDb(tenantId);
  try {
    const tx = db.transaction(STORE_OUTBOX, 'readwrite');
    const store = tx.objectStore(STORE_OUTBOX);
    for (const [opId, res] of byOpId) {
      const existing = (await idbReq(store.get(opId))) as OutboxOperationRecord | undefined;
      if (existing) {
        await idbReq(store.put(apply(existing, res)));
      }
    }
    await txDone(tx);
  } finally {
    db.close();
  }
}

export async function pruneSyncedOutboxOperations(tenantId: string): Promise<number> {
  const all = await listOutboxOperations(tenantId);
  const toDelete = all.filter((r) => r.status === 'SYNCED').map((r) => r.operationId);
  if (toDelete.length === 0) return 0;

  if (!hasNativeIndexedDb()) {
    const outbox = getMemoryVault(tenantId).outbox;
    for (const id of toDelete) outbox.delete(id);
    return toDelete.length;
  }

  const db = await openTenantDb(tenantId);
  try {
    const tx = db.transaction(STORE_OUTBOX, 'readwrite');
    const store = tx.objectStore(STORE_OUTBOX);
    for (const id of toDelete) {
      await idbReq(store.delete(id));
    }
    await txDone(tx);
    return toDelete.length;
  } finally {
    db.close();
  }
}

export async function clearTenantOfflineVault(tenantId: string): Promise<void> {
  if (!hasNativeIndexedDb()) {
    memoryVaults.delete(tenantId);
    return;
  }
  const db = await openTenantDb(tenantId);
  try {
    const tx = db.transaction([STORE_META, STORE_SNAPSHOT, STORE_OUTBOX], 'readwrite');
    await idbReq(tx.objectStore(STORE_META).clear());
    await idbReq(tx.objectStore(STORE_SNAPSHOT).clear());
    await idbReq(tx.objectStore(STORE_OUTBOX).clear());
    await txDone(tx);
  } finally {
    db.close();
  }
}

export interface FlushOutboxSummary {
  pushedCount: number;
  appliedCount: number;
  duplicateCount: number;
  conflictCount: number;
  quarantinedCount: number;
  pulledChanges: number;
  deviceStatus: SyncPushResponseDto['deviceStatus'] | null;
  openConflicts: number;
  results: SyncOperationResultDto[];
}

export async function flushOfflineOutbox(
  accessToken: string,
  tenantId: string,
  deviceKey: string,
  options: { queueEmptyIfCleared?: boolean; skipPull?: boolean } = {},
): Promise<FlushOutboxSummary> {
  const pending = await listOutboxOperations(tenantId, 'PENDING');
  const allResults: SyncOperationResultDto[] = [];
  let lastPush: SyncPushResponseDto | null = null;

  if (pending.length === 0) {
    if (options.queueEmptyIfCleared) {
      lastPush = await pushSyncOperations(accessToken, {
        wireVersion: 1,
        deviceKey,
        operations: [],
        queueEmpty: true,
      });
    }
  } else {
    for (let offset = 0; offset < pending.length; offset += MAX_PUSH_BATCH) {
      const slice = pending.slice(offset, offset + MAX_PUSH_BATCH);
      const isLastBatch = offset + MAX_PUSH_BATCH >= pending.length;
      const ops: SyncOperationInput[] = slice.map((item) => ({
        operationId: item.operationId,
        localSeq: item.localSeq,
        type: item.type,
        payload: item.payload,
        context: item.context,
        ...(item.documentNumber ? { documentNumber: item.documentNumber } : {}),
        ...(item.clientResultDigest ? { clientResultDigest: item.clientResultDigest } : {}),
      }));
      const res = await pushSyncOperations(accessToken, {
        wireVersion: 1,
        deviceKey,
        operations: ops,
        queueEmpty: Boolean(options.queueEmptyIfCleared && isLastBatch),
      });
      lastPush = res;
      allResults.push(...res.results);
      await markOutboxResults(tenantId, res.results);
    }
  }

  let pulledChanges = 0;
  if (!options.skipPull && lastPush?.deviceStatus !== 'REVOKED') {
    try {
      const meta = await getOrCreateTenantDeviceIdentity(tenantId);
      let cursor: string | null = meta.lastCursor;
      let pages = 0;
      const MAX_PULL_PAGES = 10;
      while (pages < MAX_PULL_PAGES) {
        pages += 1;
        const pull = await pullSyncChanges(accessToken, deviceKey, { cursor, limit: 200 });
        if (pull.changes.length > 0) {
          await applyPullChangesToSnapshotCache(tenantId, pull.changes);
          pulledChanges += pull.changes.length;
        }
        if (pull.nextCursor && pull.nextCursor !== cursor) {
          cursor = pull.nextCursor;
          await updateTenantDeviceMeta(tenantId, { lastCursor: cursor });
        }
        if (!pull.hasMore || !pull.nextCursor) break;
      }
    } catch {
      // Pull refresh is best-effort if device just transitioned to REVOKED or caller lacks view perms
    }
  }

  let appliedCount = 0;
  let duplicateCount = 0;
  let conflictCount = 0;
  let quarantinedCount = 0;
  for (const r of allResults) {
    if (r.outcome === 'APPLIED') appliedCount += 1;
    else if (r.outcome === 'DUPLICATE') duplicateCount += 1;
    else if (r.outcome === 'QUARANTINED') quarantinedCount += 1;
    else conflictCount += 1;
  }

  return {
    pushedCount: allResults.length,
    appliedCount,
    duplicateCount,
    conflictCount,
    quarantinedCount,
    pulledChanges,
    deviceStatus: lastPush?.deviceStatus ?? null,
    openConflicts: lastPush?.openConflicts ?? 0,
    results: allResults,
  };
}
