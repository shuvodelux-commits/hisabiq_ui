import { ApiError } from './errors.ts';
import { requestJson } from './http.ts';

/**
 * Phase 8C-2 (MOD-020) — Strict Typed Adapters & Runtime Decoders for:
 * - Source-Specific 30-Day Recycle Bin (/api/v1/recycle-bin*)
 * - Single-Writer Offline Device Authorization & Snapshot (/api/v1/offline/*)
 * - Authoritative Sync Push/Pull/Status & Typed Conflict Resolution (/api/v1/sync/*)
 */

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export const RECYCLE_ENTITY_KINDS = [
  'SALE_DRAFT',
  'PURCHASE_DRAFT',
  'QUOTATION',
  'PRODUCT',
  'PARTY',
  'EXPENSE_CATEGORY',
  'CATEGORY',
  'BRAND',
  'UNIT',
] as const;
export type RecycleEntityKind = (typeof RECYCLE_ENTITY_KINDS)[number];

export const RECYCLE_MODULES = ['SALES', 'PURCHASES', 'PRODUCTS', 'PARTIES', 'EXPENSES', 'CATALOG'] as const;
export type RecycleModule = (typeof RECYCLE_MODULES)[number];

export const RECYCLE_STATES = ['DELETED', 'RESTORED', 'PURGED', 'EXPIRED'] as const;
export type RecycleState = (typeof RECYCLE_STATES)[number];

export type OfflineDeviceStatus = 'REGISTERED' | 'PENDING_APPROVAL' | 'ACTIVE' | 'DRAINING' | 'REVOKED';
export type SyncOpType = 'SALE_CREATE' | 'CUSTOMER_RECEIPT_RECORD';
export type SyncOutcome = 'APPLIED' | 'DUPLICATE' | 'CONFLICT' | 'QUARANTINED';
export type SyncConflictStatus = 'OPEN' | 'RESOLVED' | 'DISCARDED';
export type SyncConflictResolution = 'RETRY_AS_IS' | 'RETRY_WITH_PATCH' | 'DISCARD';
export type SyncConflictReasonCode =
  | 'INSUFFICIENT_STOCK'
  | 'PERIOD_LOCKED'
  | 'CASH_SESSION_REQUIRED'
  | 'ENTITY_NOT_FOUND'
  | 'ENTITY_INACTIVE'
  | 'VALIDATION_ERROR'
  | 'DEVICE_QUARANTINED'
  | 'PERMISSION_DENIED'
  | 'PAYLOAD_MISMATCH'
  | 'REPLAY_FAILED';

const RECYCLE_KIND_SET = new Set<string>(RECYCLE_ENTITY_KINDS);
const RECYCLE_MODULE_SET = new Set<string>(RECYCLE_MODULES);
const RECYCLE_STATE_SET = new Set<string>(RECYCLE_STATES);
const DEVICE_STATUS_SET = new Set<string>(['REGISTERED', 'PENDING_APPROVAL', 'ACTIVE', 'DRAINING', 'REVOKED']);
const OP_TYPE_SET = new Set<string>(['SALE_CREATE', 'CUSTOMER_RECEIPT_RECORD']);
const OUTCOME_SET = new Set<string>(['APPLIED', 'DUPLICATE', 'CONFLICT', 'QUARANTINED']);
const CONFLICT_STATUS_SET = new Set<string>(['OPEN', 'RESOLVED', 'DISCARDED']);
const RESOLUTION_SET = new Set<string>(['RETRY_AS_IS', 'RETRY_WITH_PATCH', 'DISCARD']);
const REASON_SET = new Set<string>([
  'INSUFFICIENT_STOCK',
  'PERIOD_LOCKED',
  'CASH_SESSION_REQUIRED',
  'ENTITY_NOT_FOUND',
  'ENTITY_INACTIVE',
  'VALIDATION_ERROR',
  'DEVICE_QUARANTINED',
  'PERMISSION_DENIED',
  'PAYLOAD_MISMATCH',
  'REPLAY_FAILED',
]);

export interface RecycleBinEntryDto {
  id: string;
  entityKind: RecycleEntityKind;
  module: RecycleModule;
  sourceId: string;
  label: string;
  summary: Record<string, unknown> | null;
  state: RecycleState;
  deletedById: string;
  deletedByName: string | null;
  deletedAt: string;
  expiresAt: string;
  daysRemaining: number;
  restoredById: string | null;
  restoredByName: string | null;
  restoredAt: string | null;
  purgedById: string | null;
  purgedByName: string | null;
  purgedAt: string | null;
  version: number;
}

export interface RecycleBinDetailDto extends RecycleBinEntryDto {
  snapshot: Record<string, unknown>;
}

export interface RecycleBinListDto {
  items: RecycleBinEntryDto[];
  nextCursor: string | null;
  counts: {
    deleted: number;
    expiringSoon: number;
    restored: number;
    purged: number;
    expired: number;
  };
}

export interface RecycleBinPurgeResultDto {
  entry: RecycleBinEntryDto;
  hardDeletedSource: boolean;
}

export interface RecycleBinPurgeExpiredDto {
  expiredCount: number;
  purgedPurchaseDrafts: number;
  purgedQuotations?: number;
}

export interface OfflineDeviceDto {
  id: string;
  name: string;
  status: OfflineDeviceStatus;
  isThisDevice: boolean;
  platform: string;
  deviceCode: string | null;
  registeredByName: string;
  registeredAt: string;
  requestedAt: string | null;
  approvedAt: string | null;
  approvedByName: string | null;
  revokedAt: string | null;
  revokedByName: string | null;
  revokeReason: string | null;
  lastSeenAt: string | null;
  quarantinesPushes: boolean;
  gateInstalled: boolean;
  gatePersisted: boolean;
  gateAvailableBytes: number | null;
  storedSnapshotBytes: number | null;
  snapshotUsageBytes: number | null;
  snapshotQuotaBytes: number | null;
  snapshotElapsedMs: number | null;
  snapshotReportedAt: string | null;
  invoiceBlockStart: number | null;
  invoiceBlockSize: number | null;
  version: number;
}

export interface OfflineStatusDto {
  tenantId: string;
  device: OfflineDeviceDto | null;
  activeDeviceId: string | null;
  activeDeviceName: string | null;
  activeIsThisDevice: boolean;
  snapshotBytes: number;
  requiredBytes: number;
  canRegister: boolean;
  canApprove: boolean;
  canRename: boolean;
  canRevoke: boolean;
  canForceRevoke: boolean;
}

export interface OfflineDeviceListDto {
  devices: OfflineDeviceDto[];
  activeDeviceId: string | null;
}

export interface OfflineDeviceUsersDto {
  deviceId: string;
  users: Array<{ userId: string; displayName: string; username: string }>;
  candidates: Array<{ userId: string; displayName: string; username: string; roleName: string }>;
}

export interface OfflineSnapshotProductDto {
  id: string;
  sku: string | null;
  barcode: string | null;
  name: string;
  nameBn: string | null;
  unitPriceMinor: number;
  stockQtyMilli: number;
  minStockMilli: number;
  unitCostSubminor: number | null;
  version: number;
}

export interface OfflineSnapshotCustomerDto {
  id: string;
  name: string;
  phone: string | null;
  isSystemReserved: boolean;
  creditLimitMinor: number | null;
  version: number;
}

export interface OfflineSnapshotMoneyAccountDto {
  id: string;
  code: string;
  name: string;
  type: string;
  isDefault: boolean;
}

export interface OfflineSnapshotUserDto {
  id: string;
  displayName: string;
  username: string;
  permissions: string[];
}

export interface OfflineSnapshotSaleDto {
  id: string;
  number: string;
  businessDate: string;
  customerName: string;
  grandTotalMinor: number;
  paidMinor: number;
  dueMinor: number;
  status: string;
}

export interface OfflineSnapshotDto {
  takenAt: string;
  takenByName: string;
  schemaVersion: number;
  deviceId: string;
  deviceCode: string | null;
  invoiceBlockStart: number | null;
  invoiceBlockSize: number | null;
  cashSessionEnabled: boolean;
  openCashSessionId: string | null;
  lockedThroughDate: string | null;
  includes: {
    products: boolean;
    customers: boolean;
    moneyAccounts: boolean;
    cost: boolean;
    users: boolean;
    sales: boolean;
  };
  products: OfflineSnapshotProductDto[];
  customers: OfflineSnapshotCustomerDto[];
  moneyAccounts: OfflineSnapshotMoneyAccountDto[];
  users: OfflineSnapshotUserDto[];
  recentSales: OfflineSnapshotSaleDto[];
}

export interface ClientResultDigestInput {
  itemsTotalMinor?: number;
  discountMinor?: number;
  grandTotalMinor?: number;
  paidMinor?: number;
  dueMinor?: number;
}

export interface SyncOperationInput {
  operationId: string;
  localSeq: number;
  type: SyncOpType;
  payload: Record<string, unknown>;
  context: {
    userId: string;
    businessDate: string;
    deviceCreatedAt: string;
  };
  documentNumber?: string | null;
  clientResultDigest?: ClientResultDigestInput | null;
}

export interface SyncOperationResultDto {
  operationId: string;
  localSeq: number;
  outcome: SyncOutcome;
  serverSeq: number | null;
  documentId: string | null;
  documentNumber: string | null;
  reasonCode: SyncConflictReasonCode | null;
  message: string | null;
  conflictId: string | null;
  divergence: Record<string, number> | null;
}

export interface SyncPushResponseDto {
  wireVersion: number;
  serverTime: string;
  deviceStatus: OfflineDeviceStatus;
  results: SyncOperationResultDto[];
  openConflicts: number;
}

export interface SyncPullChangeDto {
  entity: 'PRODUCT' | 'PARTY';
  id: string;
  kind: 'UPSERT' | 'ARCHIVED';
  entityVersion: number;
  payload: Record<string, unknown>;
  changedAt: string;
}

export interface SyncPullResponseDto {
  changes: SyncPullChangeDto[];
  nextCursor: string | null;
  hasMore: boolean;
  serverTime: string;
}

export interface SyncStatusDto {
  wireVersion: number;
  deviceId: string;
  name: string;
  deviceCode: string | null;
  status: OfflineDeviceStatus;
  lastPushAt: string | null;
  lastPullAt: string | null;
  cursor: string | null;
  appliedCount: number;
  openConflictCount: number;
  resolvedConflictCount: number;
  discardedCount: number;
  serverTime: string;
}

export interface SyncConflictDto {
  id: string;
  operationId: string;
  opType: SyncOpType;
  documentNumber: string | null;
  deviceId: string;
  deviceName: string;
  deviceCode: string | null;
  deviceCreatedAt: string;
  businessDate: string;
  recordedById: string;
  recordedByName: string;
  reasonCode: SyncConflictReasonCode;
  reasonMessage: string;
  localState: Record<string, unknown> | null;
  serverState: Record<string, unknown> | null;
  payload: Record<string, unknown>;
  suggestedActions: SyncConflictResolution[];
  status: SyncConflictStatus;
  resolution: SyncConflictResolution | null;
  resolutionReason: string | null;
  resolvedDocumentId: string | null;
  resolvedDocumentNumber: string | null;
  resolvedAt: string | null;
  resolvedByName: string | null;
  attempts: number;
  createdAt: string;
}

export interface SyncConflictListDto {
  items: SyncConflictDto[];
  nextCursor: string | null;
}

// ==================== Strict Runtime Decode Helpers ====================

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(msg: string): never {
  throw new ApiError('protocol', msg);
}

function unwrapData(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw) || !isRecord(raw.data)) fail('Expected { data: object } envelope');
  return raw.data;
}

function reqStr(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== 'string') fail(`Expected string at ${key}`);
  return v;
}

function optStr(obj: Record<string, unknown>, key: string): string | null {
  const v = obj[key];
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') fail(`Expected nullable string at ${key}`);
  return v;
}

function reqNum(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`Expected finite number at ${key}`);
  return v;
}

function optNum(obj: Record<string, unknown>, key: string): number | null {
  const v = obj[key];
  if (v === null || v === undefined) return null;
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`Expected nullable number at ${key}`);
  return v;
}

function reqBool(obj: Record<string, unknown>, key: string): boolean {
  const v = obj[key];
  if (typeof v !== 'boolean') fail(`Expected boolean at ${key}`);
  return v;
}

function optRecord(obj: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const v = obj[key];
  if (v === null || v === undefined) return null;
  if (!isRecord(v)) fail(`Expected nullable object at ${key}`);
  return v;
}

function reqEnum<T extends string>(obj: Record<string, unknown>, key: string, set: ReadonlySet<string>): T {
  const v = reqStr(obj, key);
  if (!set.has(v)) fail(`Unexpected enum value "${v}" at ${key}`);
  return v as T;
}

function optEnum<T extends string>(obj: Record<string, unknown>, key: string, set: ReadonlySet<string>): T | null {
  const v = optStr(obj, key);
  if (v === null) return null;
  if (!set.has(v)) fail(`Unexpected enum value "${v}" at ${key}`);
  return v as T;
}

function assertUlid(id: string, field: string): string {
  const trimmed = id.trim();
  if (!ULID_RE.test(trimmed)) {
    throw new ApiError('http', `Invalid ${field}`, { status: 400, code: 'VALIDATION_ERROR' });
  }
  return trimmed;
}

function withDeviceKeyQuery(basePath: `/api/v1/${string}`, deviceKey?: string | null, extra?: URLSearchParams): `/api/v1/${string}` {
  const qs = extra ? new URLSearchParams(extra) : new URLSearchParams();
  if (deviceKey && deviceKey.trim()) {
    qs.set('deviceKey', deviceKey.trim());
  }
  const suffix = qs.toString();
  return (suffix ? `${basePath}?${suffix}` : basePath) as `/api/v1/${string}`;
}

// ==================== Recycle Bin Decoders ====================

export function decodeRecycleBinEntry(raw: unknown): RecycleBinEntryDto {
  if (!isRecord(raw)) fail('Invalid RecycleBinEntry');
  return {
    id: reqStr(raw, 'id'),
    entityKind: reqEnum<RecycleEntityKind>(raw, 'entityKind', RECYCLE_KIND_SET),
    module: reqEnum<RecycleModule>(raw, 'module', RECYCLE_MODULE_SET),
    sourceId: reqStr(raw, 'sourceId'),
    label: reqStr(raw, 'label'),
    summary: optRecord(raw, 'summary'),
    state: reqEnum<RecycleState>(raw, 'state', RECYCLE_STATE_SET),
    deletedById: reqStr(raw, 'deletedById'),
    deletedByName: optStr(raw, 'deletedByName'),
    deletedAt: reqStr(raw, 'deletedAt'),
    expiresAt: reqStr(raw, 'expiresAt'),
    daysRemaining: reqNum(raw, 'daysRemaining'),
    restoredById: optStr(raw, 'restoredById'),
    restoredByName: optStr(raw, 'restoredByName'),
    restoredAt: optStr(raw, 'restoredAt'),
    purgedById: optStr(raw, 'purgedById'),
    purgedByName: optStr(raw, 'purgedByName'),
    purgedAt: optStr(raw, 'purgedAt'),
    version: reqNum(raw, 'version'),
  };
}

export function decodeRecycleBinDetail(raw: unknown): RecycleBinDetailDto {
  const d = unwrapData(raw);
  const base = decodeRecycleBinEntry(d);
  if (!isRecord(d.snapshot)) fail('Expected recycle bin snapshot object');
  return { ...base, snapshot: d.snapshot };
}

export function decodeRecycleBinList(raw: unknown): RecycleBinListDto {
  const d = unwrapData(raw);
  if (!Array.isArray(d.items)) fail('Expected items array');
  if (!isRecord(d.counts)) fail('Expected counts object');
  return {
    items: d.items.map(decodeRecycleBinEntry),
    nextCursor: optStr(d, 'nextCursor'),
    counts: {
      deleted: reqNum(d.counts, 'deleted'),
      expiringSoon: reqNum(d.counts, 'expiringSoon'),
      restored: reqNum(d.counts, 'restored'),
      purged: reqNum(d.counts, 'purged'),
      expired: reqNum(d.counts, 'expired'),
    },
  };
}

// ==================== Offline & Sync Decoders ====================

export function decodeOfflineDevice(raw: unknown): OfflineDeviceDto {
  if (!isRecord(raw)) fail('Invalid OfflineDeviceDto');
  return {
    id: reqStr(raw, 'id'),
    name: reqStr(raw, 'name'),
    status: reqEnum<OfflineDeviceStatus>(raw, 'status', DEVICE_STATUS_SET),
    isThisDevice: reqBool(raw, 'isThisDevice'),
    platform: reqStr(raw, 'platform'),
    deviceCode: optStr(raw, 'deviceCode'),
    registeredByName: reqStr(raw, 'registeredByName'),
    registeredAt: reqStr(raw, 'registeredAt'),
    requestedAt: optStr(raw, 'requestedAt'),
    approvedAt: optStr(raw, 'approvedAt'),
    approvedByName: optStr(raw, 'approvedByName'),
    revokedAt: optStr(raw, 'revokedAt'),
    revokedByName: optStr(raw, 'revokedByName'),
    revokeReason: optStr(raw, 'revokeReason'),
    lastSeenAt: optStr(raw, 'lastSeenAt'),
    quarantinesPushes: reqBool(raw, 'quarantinesPushes'),
    gateInstalled: reqBool(raw, 'gateInstalled'),
    gatePersisted: reqBool(raw, 'gatePersisted'),
    gateAvailableBytes: optNum(raw, 'gateAvailableBytes'),
    storedSnapshotBytes: optNum(raw, 'storedSnapshotBytes'),
    snapshotUsageBytes: optNum(raw, 'snapshotUsageBytes'),
    snapshotQuotaBytes: optNum(raw, 'snapshotQuotaBytes'),
    snapshotElapsedMs: optNum(raw, 'snapshotElapsedMs'),
    snapshotReportedAt: optStr(raw, 'snapshotReportedAt'),
    invoiceBlockStart: optNum(raw, 'invoiceBlockStart'),
    invoiceBlockSize: optNum(raw, 'invoiceBlockSize'),
    version: reqNum(raw, 'version'),
  };
}

export function decodeOfflineStatus(raw: unknown): OfflineStatusDto {
  const d = unwrapData(raw);
  return {
    tenantId: reqStr(d, 'tenantId'),
    device: d.device === null ? null : decodeOfflineDevice(d.device),
    activeDeviceId: optStr(d, 'activeDeviceId'),
    activeDeviceName: optStr(d, 'activeDeviceName'),
    activeIsThisDevice: reqBool(d, 'activeIsThisDevice'),
    snapshotBytes: reqNum(d, 'snapshotBytes'),
    requiredBytes: reqNum(d, 'requiredBytes'),
    canRegister: reqBool(d, 'canRegister'),
    canApprove: reqBool(d, 'canApprove'),
    canRename: reqBool(d, 'canRename'),
    canRevoke: reqBool(d, 'canRevoke'),
    canForceRevoke: reqBool(d, 'canForceRevoke'),
  };
}

export function decodeOfflineDeviceList(raw: unknown): OfflineDeviceListDto {
  const d = unwrapData(raw);
  if (!Array.isArray(d.devices)) fail('Expected devices array');
  return {
    devices: d.devices.map(decodeOfflineDevice),
    activeDeviceId: optStr(d, 'activeDeviceId'),
  };
}

export function decodeOfflineUsers(raw: unknown): OfflineDeviceUsersDto {
  const d = unwrapData(raw);
  if (!Array.isArray(d.users) || !Array.isArray(d.candidates)) fail('Expected users and candidates arrays');
  return {
    deviceId: reqStr(d, 'deviceId'),
    users: d.users.map((u) => {
      if (!isRecord(u)) fail('Invalid offline user entry');
      return {
        userId: reqStr(u, 'userId'),
        displayName: reqStr(u, 'displayName'),
        username: reqStr(u, 'username'),
      };
    }),
    candidates: d.candidates.map((c) => {
      if (!isRecord(c)) fail('Invalid candidate entry');
      return {
        userId: reqStr(c, 'userId'),
        displayName: reqStr(c, 'displayName'),
        username: reqStr(c, 'username'),
        roleName: reqStr(c, 'roleName'),
      };
    }),
  };
}

export function decodeOfflineSnapshot(raw: unknown): OfflineSnapshotDto {
  const d = unwrapData(raw);
  if (!isRecord(d.includes)) fail('Expected snapshot.includes');
  if (
    !Array.isArray(d.products) ||
    !Array.isArray(d.customers) ||
    !Array.isArray(d.moneyAccounts) ||
    !Array.isArray(d.users) ||
    !Array.isArray(d.recentSales)
  ) {
    fail('Expected snapshot collection arrays');
  }
  return {
    takenAt: reqStr(d, 'takenAt'),
    takenByName: reqStr(d, 'takenByName'),
    schemaVersion: reqNum(d, 'schemaVersion'),
    deviceId: reqStr(d, 'deviceId'),
    deviceCode: optStr(d, 'deviceCode'),
    invoiceBlockStart: optNum(d, 'invoiceBlockStart'),
    invoiceBlockSize: optNum(d, 'invoiceBlockSize'),
    cashSessionEnabled: reqBool(d, 'cashSessionEnabled'),
    openCashSessionId: optStr(d, 'openCashSessionId'),
    lockedThroughDate: optStr(d, 'lockedThroughDate'),
    includes: {
      products: reqBool(d.includes, 'products'),
      customers: reqBool(d.includes, 'customers'),
      moneyAccounts: reqBool(d.includes, 'moneyAccounts'),
      cost: reqBool(d.includes, 'cost'),
      users: reqBool(d.includes, 'users'),
      sales: reqBool(d.includes, 'sales'),
    },
    products: d.products.map((p) => {
      if (!isRecord(p)) fail('Invalid snapshot product');
      return {
        id: reqStr(p, 'id'),
        sku: optStr(p, 'sku'),
        barcode: optStr(p, 'barcode'),
        name: reqStr(p, 'name'),
        nameBn: optStr(p, 'nameBn'),
        unitPriceMinor: reqNum(p, 'unitPriceMinor'),
        stockQtyMilli: reqNum(p, 'stockQtyMilli'),
        minStockMilli: reqNum(p, 'minStockMilli'),
        unitCostSubminor: optNum(p, 'unitCostSubminor'),
        version: reqNum(p, 'version'),
      };
    }),
    customers: d.customers.map((c) => {
      if (!isRecord(c)) fail('Invalid snapshot customer');
      return {
        id: reqStr(c, 'id'),
        name: reqStr(c, 'name'),
        phone: optStr(c, 'phone'),
        isSystemReserved: reqBool(c, 'isSystemReserved'),
        creditLimitMinor: optNum(c, 'creditLimitMinor'),
        version: reqNum(c, 'version'),
      };
    }),
    moneyAccounts: d.moneyAccounts.map((a) => {
      if (!isRecord(a)) fail('Invalid snapshot money account');
      return {
        id: reqStr(a, 'id'),
        code: reqStr(a, 'code'),
        name: reqStr(a, 'name'),
        type: reqStr(a, 'type'),
        isDefault: reqBool(a, 'isDefault'),
      };
    }),
    users: d.users.map((u) => {
      if (!isRecord(u) || !Array.isArray(u.permissions)) fail('Invalid snapshot user');
      return {
        id: reqStr(u, 'id'),
        displayName: reqStr(u, 'displayName'),
        username: reqStr(u, 'username'),
        permissions: u.permissions.filter((perm): perm is string => typeof perm === 'string'),
      };
    }),
    recentSales: d.recentSales.map((s) => {
      if (!isRecord(s)) fail('Invalid snapshot sale');
      return {
        id: reqStr(s, 'id'),
        number: reqStr(s, 'number'),
        businessDate: reqStr(s, 'businessDate'),
        customerName: reqStr(s, 'customerName'),
        grandTotalMinor: reqNum(s, 'grandTotalMinor'),
        paidMinor: reqNum(s, 'paidMinor'),
        dueMinor: reqNum(s, 'dueMinor'),
        status: reqStr(s, 'status'),
      };
    }),
  };
}

export function decodeSyncPushResponse(raw: unknown): SyncPushResponseDto {
  const d = unwrapData(raw);
  if (!Array.isArray(d.results)) fail('Expected sync push results array');
  return {
    wireVersion: reqNum(d, 'wireVersion'),
    serverTime: reqStr(d, 'serverTime'),
    deviceStatus: reqEnum<OfflineDeviceStatus>(d, 'deviceStatus', DEVICE_STATUS_SET),
    openConflicts: reqNum(d, 'openConflicts'),
    results: d.results.map((r) => {
      if (!isRecord(r)) fail('Invalid sync result row');
      let divergence: Record<string, number> | null = null;
      if (r.divergence !== null && r.divergence !== undefined) {
        if (!isRecord(r.divergence)) fail('Invalid divergence map');
        divergence = {};
        for (const [k, val] of Object.entries(r.divergence)) {
          if (typeof val === 'number' && Number.isFinite(val)) divergence[k] = val;
        }
      }
      return {
        operationId: reqStr(r, 'operationId'),
        localSeq: reqNum(r, 'localSeq'),
        outcome: reqEnum<SyncOutcome>(r, 'outcome', OUTCOME_SET),
        serverSeq: optNum(r, 'serverSeq'),
        documentId: optStr(r, 'documentId'),
        documentNumber: optStr(r, 'documentNumber'),
        reasonCode: optEnum<SyncConflictReasonCode>(r, 'reasonCode', REASON_SET),
        message: optStr(r, 'message'),
        conflictId: optStr(r, 'conflictId'),
        divergence,
      };
    }),
  };
}

export function decodeSyncPullResponse(raw: unknown): SyncPullResponseDto {
  const d = unwrapData(raw);
  if (!Array.isArray(d.changes)) fail('Expected sync pull changes array');
  return {
    nextCursor: optStr(d, 'nextCursor'),
    hasMore: reqBool(d, 'hasMore'),
    serverTime: reqStr(d, 'serverTime'),
    changes: d.changes.map((c) => {
      if (!isRecord(c) || !isRecord(c.payload)) fail('Invalid sync pull change');
      const entity = reqStr(c, 'entity');
      if (entity !== 'PRODUCT' && entity !== 'PARTY') fail(`Unexpected pull entity ${entity}`);
      const kind = reqStr(c, 'kind');
      if (kind !== 'UPSERT' && kind !== 'ARCHIVED') fail(`Unexpected pull kind ${kind}`);
      return {
        entity,
        id: reqStr(c, 'id'),
        kind,
        entityVersion: reqNum(c, 'entityVersion'),
        payload: c.payload,
        changedAt: reqStr(c, 'changedAt'),
      };
    }),
  };
}

export function decodeSyncStatus(raw: unknown): SyncStatusDto {
  const d = unwrapData(raw);
  return {
    wireVersion: reqNum(d, 'wireVersion'),
    deviceId: reqStr(d, 'deviceId'),
    name: reqStr(d, 'name'),
    deviceCode: optStr(d, 'deviceCode'),
    status: reqEnum<OfflineDeviceStatus>(d, 'status', DEVICE_STATUS_SET),
    lastPushAt: optStr(d, 'lastPushAt'),
    lastPullAt: optStr(d, 'lastPullAt'),
    cursor: optStr(d, 'cursor'),
    appliedCount: reqNum(d, 'appliedCount'),
    openConflictCount: reqNum(d, 'openConflictCount'),
    resolvedConflictCount: reqNum(d, 'resolvedConflictCount'),
    discardedCount: reqNum(d, 'discardedCount'),
    serverTime: reqStr(d, 'serverTime'),
  };
}

export function decodeSyncConflict(raw: unknown): SyncConflictDto {
  if (!isRecord(raw)) fail('Invalid SyncConflictDto');
  if (!Array.isArray(raw.suggestedActions)) fail('Expected suggestedActions array');
  const suggestedActions: SyncConflictResolution[] = [];
  for (const a of raw.suggestedActions) {
    if (typeof a !== 'string' || !RESOLUTION_SET.has(a)) fail(`Invalid suggestedAction ${String(a)}`);
    suggestedActions.push(a as SyncConflictResolution);
  }
  return {
    id: reqStr(raw, 'id'),
    operationId: reqStr(raw, 'operationId'),
    opType: reqEnum<SyncOpType>(raw, 'opType', OP_TYPE_SET),
    documentNumber: optStr(raw, 'documentNumber'),
    deviceId: reqStr(raw, 'deviceId'),
    deviceName: reqStr(raw, 'deviceName'),
    deviceCode: optStr(raw, 'deviceCode'),
    deviceCreatedAt: reqStr(raw, 'deviceCreatedAt'),
    businessDate: reqStr(raw, 'businessDate'),
    recordedById: reqStr(raw, 'recordedById'),
    recordedByName: reqStr(raw, 'recordedByName'),
    reasonCode: reqEnum<SyncConflictReasonCode>(raw, 'reasonCode', REASON_SET),
    reasonMessage: reqStr(raw, 'reasonMessage'),
    localState: optRecord(raw, 'localState'),
    serverState: optRecord(raw, 'serverState'),
    payload: isRecord(raw.payload) ? raw.payload : fail('Expected conflict payload object'),
    suggestedActions,
    status: reqEnum<SyncConflictStatus>(raw, 'status', CONFLICT_STATUS_SET),
    resolution: optEnum<SyncConflictResolution>(raw, 'resolution', RESOLUTION_SET),
    resolutionReason: optStr(raw, 'resolutionReason'),
    resolvedDocumentId: optStr(raw, 'resolvedDocumentId'),
    resolvedDocumentNumber: optStr(raw, 'resolvedDocumentNumber'),
    resolvedAt: optStr(raw, 'resolvedAt'),
    resolvedByName: optStr(raw, 'resolvedByName'),
    attempts: reqNum(raw, 'attempts'),
    createdAt: reqStr(raw, 'createdAt'),
  };
}

export function decodeSyncConflictList(raw: unknown): SyncConflictListDto {
  const d = unwrapData(raw);
  if (!Array.isArray(d.items)) fail('Expected conflicts items array');
  return {
    items: d.items.map(decodeSyncConflict),
    nextCursor: optStr(d, 'nextCursor'),
  };
}

// ==================== Recycle Bin API Calls ====================

export async function fetchRecycleBin(
  accessToken: string,
  params: {
    state?: RecycleState | 'ALL';
    entityKind?: RecycleEntityKind;
    module?: RecycleModule;
    search?: string;
    cursor?: string;
    limit?: number;
  } = {},
): Promise<RecycleBinListDto> {
  const qs = new URLSearchParams();
  if (params.state) qs.set('state', params.state);
  if (params.entityKind) qs.set('entityKind', params.entityKind);
  if (params.module) qs.set('module', params.module);
  if (params.search && params.search.trim()) qs.set('search', params.search.trim());
  if (params.cursor) qs.set('cursor', params.cursor);
  if (params.limit) qs.set('limit', String(params.limit));
  const suffix = qs.toString();
  const path = (suffix ? `/api/v1/recycle-bin?${suffix}` : '/api/v1/recycle-bin') as `/api/v1/${string}`;
  return requestJson({ method: 'GET', path, accessToken }, decodeRecycleBinList);
}

export async function fetchRecycleBinItem(accessToken: string, id: string): Promise<RecycleBinDetailDto> {
  const safeId = assertUlid(id, 'recycleBinId');
  return requestJson({ method: 'GET', path: `/api/v1/recycle-bin/${safeId}`, accessToken }, decodeRecycleBinDetail);
}

export async function archiveToRecycleBin(
  accessToken: string,
  input: { entityKind: RecycleEntityKind; sourceId: string; reason?: string },
): Promise<RecycleBinEntryDto> {
  return requestJson(
    {
      method: 'POST',
      path: '/api/v1/recycle-bin/archive',
      accessToken,
      body: {
        entityKind: input.entityKind,
        sourceId: input.sourceId,
        ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      },
    },
    (raw) => decodeRecycleBinEntry(unwrapData(raw)),
  );
}

export async function restoreRecycleBinItem(accessToken: string, id: string): Promise<RecycleBinEntryDto> {
  const safeId = assertUlid(id, 'recycleBinId');
  return requestJson(
    { method: 'POST', path: `/api/v1/recycle-bin/${safeId}/restore`, accessToken },
    (raw) => decodeRecycleBinEntry(unwrapData(raw)),
  );
}

export async function purgeRecycleBinItem(accessToken: string, id: string): Promise<RecycleBinPurgeResultDto> {
  const safeId = assertUlid(id, 'recycleBinId');
  return requestJson({ method: 'DELETE', path: `/api/v1/recycle-bin/${safeId}`, accessToken }, (raw) => {
    const d = unwrapData(raw);
    return {
      entry: decodeRecycleBinEntry(d.entry),
      hardDeletedSource: reqBool(d, 'hardDeletedSource'),
    };
  });
}

export async function purgeExpiredRecycleBin(accessToken: string): Promise<RecycleBinPurgeExpiredDto> {
  return requestJson({ method: 'POST', path: '/api/v1/recycle-bin/purge-expired', accessToken }, (raw) => {
    const d = unwrapData(raw);
    return {
      expiredCount: reqNum(d, 'expiredCount'),
      purgedPurchaseDrafts: reqNum(d, 'purgedPurchaseDrafts'),
      ...(typeof d.purgedQuotations === 'number' ? { purgedQuotations: reqNum(d, 'purgedQuotations') } : {}),
    };
  });
}

// ==================== Offline Device & Sync API Calls ====================

export async function fetchOfflineStatus(accessToken: string, deviceKey?: string | null): Promise<OfflineStatusDto> {
  return requestJson(
    { method: 'GET', path: withDeviceKeyQuery('/api/v1/offline/status', deviceKey), accessToken },
    decodeOfflineStatus,
  );
}

export async function fetchOfflineDevices(
  accessToken: string,
  deviceKey?: string | null,
): Promise<OfflineDeviceListDto> {
  return requestJson(
    { method: 'GET', path: withDeviceKeyQuery('/api/v1/offline/devices', deviceKey), accessToken },
    decodeOfflineDeviceList,
  );
}

export async function registerOfflineDevice(
  accessToken: string,
  input: { publicKey: string; name: string; platform: string; deviceKey?: string },
): Promise<OfflineDeviceDto> {
  return requestJson(
    {
      method: 'POST',
      path: '/api/v1/offline/devices/register',
      accessToken,
      body: {
        publicKey: input.publicKey,
        name: input.name,
        platform: input.platform,
        ...(input.deviceKey ? { deviceKey: input.deviceKey } : {}),
      },
    },
    (raw) => decodeOfflineDevice(unwrapData(raw)),
  );
}

export async function requestOfflineDevice(accessToken: string, deviceKey: string): Promise<OfflineDeviceDto> {
  return requestJson(
    { method: 'POST', path: '/api/v1/offline/devices/request', accessToken, body: { deviceKey } },
    (raw) => decodeOfflineDevice(unwrapData(raw)),
  );
}

export async function reportOfflineGate(
  accessToken: string,
  input: { deviceKey: string; installed: boolean; persisted: boolean; availableBytes: number | null },
): Promise<OfflineDeviceDto> {
  return requestJson(
    { method: 'POST', path: '/api/v1/offline/devices/gate', accessToken, body: input },
    (raw) => decodeOfflineDevice(unwrapData(raw)),
  );
}

export async function approveOfflineDevice(
  accessToken: string,
  input: { deviceId: string; name?: string },
  deviceKey?: string | null,
): Promise<OfflineDeviceDto> {
  const safeId = assertUlid(input.deviceId, 'deviceId');
  return requestJson(
    {
      method: 'POST',
      path: withDeviceKeyQuery('/api/v1/offline/devices/approve', deviceKey),
      accessToken,
      body: {
        deviceId: safeId,
        ...(input.name?.trim() ? { name: input.name.trim() } : {}),
      },
    },
    (raw) => decodeOfflineDevice(unwrapData(raw)),
  );
}

export async function renameOfflineDevice(
  accessToken: string,
  input: { deviceId: string; name: string },
  deviceKey?: string | null,
): Promise<OfflineDeviceDto> {
  const safeId = assertUlid(input.deviceId, 'deviceId');
  return requestJson(
    {
      method: 'POST',
      path: withDeviceKeyQuery('/api/v1/offline/devices/rename', deviceKey),
      accessToken,
      body: { deviceId: safeId, name: input.name },
    },
    (raw) => decodeOfflineDevice(unwrapData(raw)),
  );
}

export async function revokeOfflineDevice(
  accessToken: string,
  input: { deviceId: string; drainFirst: boolean; reason?: string },
  deviceKey?: string | null,
): Promise<OfflineDeviceDto> {
  const safeId = assertUlid(input.deviceId, 'deviceId');
  return requestJson(
    {
      method: 'POST',
      path: withDeviceKeyQuery('/api/v1/offline/devices/revoke', deviceKey),
      accessToken,
      body: {
        deviceId: safeId,
        drainFirst: input.drainFirst,
        ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      },
    },
    (raw) => decodeOfflineDevice(unwrapData(raw)),
  );
}

export async function forceRevokeOfflineDevice(
  accessToken: string,
  input: { deviceId: string; password: string; reason: string },
  deviceKey?: string | null,
): Promise<OfflineDeviceDto> {
  const safeId = assertUlid(input.deviceId, 'deviceId');
  return requestJson(
    {
      method: 'POST',
      path: withDeviceKeyQuery('/api/v1/offline/devices/force-revoke', deviceKey),
      accessToken,
      body: { deviceId: safeId, password: input.password, reason: input.reason },
    },
    (raw) => decodeOfflineDevice(unwrapData(raw)),
  );
}

export async function replaceOfflineWriter(
  accessToken: string,
  input: { deviceId: string; name?: string; forceOldDevice: boolean; password?: string; reason?: string },
  deviceKey?: string | null,
): Promise<OfflineDeviceDto> {
  const safeId = assertUlid(input.deviceId, 'deviceId');
  return requestJson(
    {
      method: 'POST',
      path: withDeviceKeyQuery('/api/v1/offline/devices/replace-writer', deviceKey),
      accessToken,
      body: {
        deviceId: safeId,
        forceOldDevice: input.forceOldDevice,
        ...(input.name?.trim() ? { name: input.name.trim() } : {}),
        ...(input.password !== undefined ? { password: input.password } : {}),
        ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      },
    },
    (raw) => decodeOfflineDevice(unwrapData(raw)),
  );
}

export async function fetchOfflineUsers(accessToken: string, deviceId: string): Promise<OfflineDeviceUsersDto> {
  const safeId = assertUlid(deviceId, 'deviceId');
  return requestJson({ method: 'GET', path: `/api/v1/offline/${safeId}/offline-users`, accessToken }, decodeOfflineUsers);
}

export async function updateOfflineUsers(
  accessToken: string,
  deviceId: string,
  userIds: string[],
): Promise<OfflineDeviceUsersDto> {
  const safeId = assertUlid(deviceId, 'deviceId');
  return requestJson(
    { method: 'PUT', path: `/api/v1/offline/${safeId}/offline-users`, accessToken, body: { userIds } },
    decodeOfflineUsers,
  );
}

export async function fetchOfflineSnapshot(accessToken: string, deviceKey: string): Promise<OfflineSnapshotDto> {
  return requestJson(
    { method: 'GET', path: withDeviceKeyQuery('/api/v1/offline/snapshot', deviceKey), accessToken },
    decodeOfflineSnapshot,
  );
}

export async function reportOfflineSnapshot(
  accessToken: string,
  input: {
    deviceKey: string;
    storedBytes: number;
    usageBytes: number | null;
    quotaBytes: number | null;
    elapsedMs: number;
  },
): Promise<OfflineDeviceDto> {
  return requestJson(
    { method: 'POST', path: '/api/v1/offline/snapshot/report', accessToken, body: input },
    (raw) => decodeOfflineDevice(unwrapData(raw)),
  );
}

export async function pushSyncOperations(
  accessToken: string,
  input: {
    wireVersion?: number;
    deviceKey: string;
    operations: SyncOperationInput[];
    queueEmpty?: boolean;
  },
): Promise<SyncPushResponseDto> {
  return requestJson(
    {
      method: 'POST',
      path: '/api/v1/sync/push',
      accessToken,
      body: {
        wireVersion: input.wireVersion ?? 1,
        deviceKey: input.deviceKey,
        operations: input.operations,
        ...(input.queueEmpty !== undefined ? { queueEmpty: input.queueEmpty } : {}),
      },
    },
    decodeSyncPushResponse,
  );
}

export async function pullSyncChanges(
  accessToken: string,
  deviceKey: string,
  params: { cursor?: string | null; limit?: number } = {},
): Promise<SyncPullResponseDto> {
  const qs = new URLSearchParams();
  if (params.cursor) qs.set('cursor', params.cursor);
  if (params.limit) qs.set('limit', String(params.limit));
  return requestJson(
    { method: 'GET', path: withDeviceKeyQuery('/api/v1/sync/pull', deviceKey, qs), accessToken },
    decodeSyncPullResponse,
  );
}

export async function fetchSyncStatus(accessToken: string, deviceKey?: string | null): Promise<SyncStatusDto> {
  return requestJson(
    { method: 'GET', path: withDeviceKeyQuery('/api/v1/sync/status', deviceKey), accessToken },
    decodeSyncStatus,
  );
}

export async function fetchSyncConflicts(
  accessToken: string,
  params: { status?: SyncConflictStatus | 'ALL'; cursor?: string; limit?: number } = {},
): Promise<SyncConflictListDto> {
  const qs = new URLSearchParams();
  if (params.status) qs.set('status', params.status);
  if (params.cursor) qs.set('cursor', params.cursor);
  if (params.limit) qs.set('limit', String(params.limit));
  const suffix = qs.toString();
  const path = (suffix ? `/api/v1/sync/conflicts?${suffix}` : '/api/v1/sync/conflicts') as `/api/v1/${string}`;
  return requestJson({ method: 'GET', path, accessToken }, decodeSyncConflictList);
}

export async function resolveSyncConflict(
  accessToken: string,
  conflictId: string,
  input: { resolution: SyncConflictResolution; reason?: string; patch?: Record<string, unknown> },
): Promise<SyncConflictDto> {
  const safeId = assertUlid(conflictId, 'conflictId');
  return requestJson(
    {
      method: 'POST',
      path: `/api/v1/sync/conflicts/${safeId}/resolve`,
      accessToken,
      body: {
        resolution: input.resolution,
        ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        ...(input.patch !== undefined ? { patch: input.patch } : {}),
      },
    },
    (raw) => decodeSyncConflict(unwrapData(raw)),
  );
}
