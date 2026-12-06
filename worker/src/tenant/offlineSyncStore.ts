import { DomainError } from '../http/envelope.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import type { PermissionCode } from '../domain/permissions.ts';
import { sha256Hex } from '../domain/backupCrypto.ts';
import { assertExactKeys, requireIsoDate, requireNonEmptyString } from '../domain/saasValidation.ts';
import {
  isCashSessionEnabled,
  recordCustomerPaymentTx,
  requirePerm,
  type MoneyStoreContext,
} from './moneyStore.ts';
import { postSaleTx, type SaleStoreContext } from './saleStore.ts';
import { CURRENT_SCHEMA_VERSION, readLockedThroughDate, touchTenantWriteTx } from './backupPeriodStore.ts';

/**
 * Phase 8C-1 (MOD-020) — Single-Writer Offline Device Authorization, Offline POS Snapshot,
 * Authoritative Server Sync Replay & Typed Conflict Resolution Store.
 */

export const SYNC_WIRE_VERSION = 1;
export const OFFLINE_INVOICE_BLOCK_SIZE = 200;
export const MAX_SYNC_PUSH_BATCH = 200;

export type OfflineDeviceStatus =
  | 'REGISTERED'
  | 'PENDING_APPROVAL'
  | 'ACTIVE'
  | 'DRAINING'
  | 'REVOKED';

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

export interface OfflineActor {
  userId: string;
  displayName: string;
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

export interface OfflineStatusResponseDto {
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

export interface OfflineDeviceUsersDto {
  deviceId: string;
  users: Array<{ userId: string; displayName: string; username: string }>;
  candidates: Array<{ userId: string; displayName: string; username: string; roleName: string }>;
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
  products: Array<{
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
  }>;
  customers: Array<{
    id: string;
    name: string;
    phone: string | null;
    isSystemReserved: boolean;
    creditLimitMinor: number | null;
    version: number;
  }>;
  moneyAccounts: Array<{
    id: string;
    code: string;
    name: string;
    type: string;
    isDefault: boolean;
  }>;
  users: Array<{
    id: string;
    displayName: string;
    username: string;
    permissions: string[];
  }>;
  recentSales: Array<{
    id: string;
    number: string;
    businessDate: string;
    customerName: string;
    grandTotalMinor: number;
    paidMinor: number;
    dueMinor: number;
    status: string;
  }>;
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

type OfflineDeviceRow = {
  id: string;
  device_key: string;
  public_key: string;
  device_code: string | null;
  name: string;
  platform: string;
  status: OfflineDeviceStatus;
  registered_by_id: string;
  registered_by_name: string;
  registered_at: string;
  requested_at: string | null;
  approved_by_id: string | null;
  approved_by_name: string | null;
  approved_at: string | null;
  revoked_by_id: string | null;
  revoked_by_name: string | null;
  revoked_at: string | null;
  revoke_reason: string | null;
  quarantines_pushes: number;
  gate_installed: number;
  gate_persisted: number;
  gate_available_bytes: number | null;
  stored_snapshot_bytes: number | null;
  snapshot_usage_bytes: number | null;
  snapshot_quota_bytes: number | null;
  snapshot_elapsed_ms: number | null;
  snapshot_reported_at: string | null;
  last_seen_at: string | null;
  last_push_at: string | null;
  last_pull_at: string | null;
  sync_cursor: string | null;
  invoice_block_start: number | null;
  invoice_block_size: number | null;
  version: number;
  updated_at: string;
};

type SyncConflictRow = {
  id: string;
  operation_id: string;
  device_id: string;
  device_name: string;
  device_code: string | null;
  op_type: SyncOpType;
  document_number: string | null;
  device_created_at: string;
  business_date: string;
  recorded_by_id: string;
  recorded_by_name: string;
  reason_code: SyncConflictReasonCode;
  reason_message: string;
  local_state_json: string | null;
  server_state_json: string | null;
  payload_json: string;
  suggested_actions_json: string;
  status: SyncConflictStatus;
  resolution: SyncConflictResolution | null;
  resolution_reason: string | null;
  resolved_document_id: string | null;
  resolved_document_number: string | null;
  resolved_by_id: string | null;
  resolved_by_name: string | null;
  resolved_at: string | null;
  attempts: number;
  created_at: string;
  updated_at: string;
}

function parseJsonObj(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function mapDeviceRow(row: OfflineDeviceRow, currentDeviceKey: string | null): OfflineDeviceDto {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    isThisDevice: Boolean(currentDeviceKey && row.device_key === currentDeviceKey),
    platform: row.platform,
    deviceCode: row.device_code,
    registeredByName: row.registered_by_name,
    registeredAt: row.registered_at,
    requestedAt: row.requested_at,
    approvedAt: row.approved_at,
    approvedByName: row.approved_by_name,
    revokedAt: row.revoked_at,
    revokedByName: row.revoked_by_name,
    revokeReason: row.revoke_reason,
    lastSeenAt: row.last_seen_at,
    quarantinesPushes: row.quarantines_pushes === 1,
    gateInstalled: row.gate_installed === 1,
    gatePersisted: row.gate_persisted === 1,
    gateAvailableBytes: row.gate_available_bytes,
    storedSnapshotBytes: row.stored_snapshot_bytes,
    snapshotUsageBytes: row.snapshot_usage_bytes,
    snapshotQuotaBytes: row.snapshot_quota_bytes,
    snapshotElapsedMs: row.snapshot_elapsed_ms,
    snapshotReportedAt: row.snapshot_reported_at,
    invoiceBlockStart: row.invoice_block_start,
    invoiceBlockSize: row.invoice_block_size,
    version: row.version,
  };
}

function mapConflictRow(row: SyncConflictRow): SyncConflictDto {
  let suggested: SyncConflictResolution[] = ['RETRY_AS_IS', 'DISCARD'];
  try {
    const parsed = JSON.parse(row.suggested_actions_json) as unknown;
    if (Array.isArray(parsed)) suggested = parsed as SyncConflictResolution[];
  } catch {
    // default fallback
  }
  return {
    id: row.id,
    operationId: row.operation_id,
    opType: row.op_type,
    documentNumber: row.document_number,
    deviceId: row.device_id,
    deviceName: row.device_name,
    deviceCode: row.device_code,
    deviceCreatedAt: row.device_created_at,
    businessDate: row.business_date,
    recordedById: row.recorded_by_id,
    recordedByName: row.recorded_by_name,
    reasonCode: row.reason_code,
    reasonMessage: row.reason_message,
    localState: parseJsonObj(row.local_state_json),
    serverState: parseJsonObj(row.server_state_json),
    payload: parseJsonObj(row.payload_json) ?? {},
    suggestedActions: suggested,
    status: row.status,
    resolution: row.resolution,
    resolutionReason: row.resolution_reason,
    resolvedDocumentId: row.resolved_document_id,
    resolvedDocumentNumber: row.resolved_document_number,
    resolvedAt: row.resolved_at,
    resolvedByName: row.resolved_by_name,
    attempts: row.attempts,
    createdAt: row.created_at,
  };
}

function nextMetaInt(sql: SqlStorage, key: string, increment = 1): number {
  const row = sql
    .exec<{ value: string }>('SELECT value FROM tenant_meta WHERE key = ? LIMIT 1', key)
    .toArray()[0];
  const current = row ? Number.parseInt(row.value, 10) || 0 : 0;
  const next = current + increment;
  sql.exec(
    'INSERT INTO tenant_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key,
    String(next),
  );
  return next;
}

function writeOfflineAudit(
  sql: SqlStorage,
  eventType: string,
  entityType: 'offline_device' | 'sync_op' | 'sync_conflict',
  entityId: string,
  actorId: string,
  payload: Record<string, unknown>,
  nowIso: string,
): void {
  sql.exec(
    `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    generateUlid(),
    eventType,
    entityId,
    actorId,
    JSON.stringify({ entityType, ...payload }),
    nowIso,
  );
  touchTenantWriteTx(sql, nowIso);
}

function estimateSnapshotBytes(sql: SqlStorage): number {
  const prodCount = sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM products WHERE status = 'ACTIVE'`).one().c;
  const partyCount = sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM parties WHERE status = 'ACTIVE'`).one().c;
  const saleCount = sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM sales').one().c;
  return 16_384 + prodCount * 512 + partyCount * 384 + Math.min(saleCount, 200) * 256;
}

function findActiveWriter(sql: SqlStorage): OfflineDeviceRow | null {
  return (
    sql
      .exec<OfflineDeviceRow>(
        `SELECT * FROM offline_devices WHERE status IN ('ACTIVE', 'DRAINING') LIMIT 1`,
      )
      .toArray()[0] ?? null
  );
}

function requireDeviceByKey(sql: SqlStorage, deviceKey: string): OfflineDeviceRow {
  const key = requireNonEmptyString(deviceKey, 'deviceKey', 512, 8);
  const row = sql
    .exec<OfflineDeviceRow>('SELECT * FROM offline_devices WHERE device_key = ? LIMIT 1', key)
    .toArray()[0];
  if (!row) {
    throw new DomainError('DEVICE_NOT_REGISTERED', 'Offline device is not registered for this business', 404);
  }
  return row;
}

function requireDeviceById(sql: SqlStorage, deviceId: string): OfflineDeviceRow {
  if (!isUlid(deviceId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid deviceId ULID', 400, { field: 'deviceId' });
  }
  const row = sql
    .exec<OfflineDeviceRow>('SELECT * FROM offline_devices WHERE id = ? LIMIT 1', deviceId)
    .toArray()[0];
  if (!row) {
    throw new DomainError('NOT_FOUND', 'Offline device not found', 404);
  }
  return row;
}

function validateDeviceKeyFormat(raw: unknown, field = 'deviceKey'): string {
  const value = requireNonEmptyString(raw, field, 512, 8);
  if (/\s/.test(value)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must not contain whitespace`, 400, { field });
  }
  return value;
}

function allocateDeviceCodeAndBlock(sql: SqlStorage): { deviceCode: string; blockStart: number; blockSize: number } {
  const seq = nextMetaInt(sql, 'offline_device_seq', 1);
  const deviceCode = `DEV-${String(seq).padStart(2, '0')}`;
  const currentStartRow = sql
    .exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'offline_invoice_block_next' LIMIT 1")
    .toArray()[0];
  const blockStart = currentStartRow ? Number.parseInt(currentStartRow.value, 10) || 1 : 1;
  sql.exec(
    "INSERT INTO tenant_meta (key, value) VALUES ('offline_invoice_block_next', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    String(blockStart + OFFLINE_INVOICE_BLOCK_SIZE),
  );
  return { deviceCode, blockStart, blockSize: OFFLINE_INVOICE_BLOCK_SIZE };
}

// ============================================================================
// 1. OFFLINE DEVICE AUTHORIZATION LIFECYCLE
// ============================================================================

export function getOfflineStatus(
  sql: SqlStorage,
  tenantId: string,
  permissions: ReadonlySet<PermissionCode>,
  currentDeviceKey: string | null,
): OfflineStatusResponseDto {
  requirePerm(permissions, 'offline.device.view');
  const active = findActiveWriter(sql);
  const thisDevice = currentDeviceKey
    ? sql
        .exec<OfflineDeviceRow>('SELECT * FROM offline_devices WHERE device_key = ? LIMIT 1', currentDeviceKey)
        .toArray()[0] ?? null
    : null;
  const snapshotBytes = estimateSnapshotBytes(sql);
  const canManage = permissions.has('offline.device.manage');

  return {
    tenantId,
    device: thisDevice ? mapDeviceRow(thisDevice, currentDeviceKey) : null,
    activeDeviceId: active?.id ?? null,
    activeDeviceName: active?.name ?? null,
    activeIsThisDevice: Boolean(active && currentDeviceKey && active.device_key === currentDeviceKey),
    snapshotBytes,
    requiredBytes: Math.max(snapshotBytes * 4, 2 * 1024 * 1024),
    canRegister: permissions.has('offline.device.view'),
    canApprove: canManage,
    canRename: canManage,
    canRevoke: canManage,
    canForceRevoke: canManage,
  };
}

export function listOfflineDevices(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  currentDeviceKey: string | null,
): { devices: OfflineDeviceDto[]; activeDeviceId: string | null } {
  requirePerm(permissions, 'offline.device.view');
  const rows = sql
    .exec<OfflineDeviceRow>('SELECT * FROM offline_devices ORDER BY registered_at DESC, id DESC')
    .toArray();
  const active = rows.find((r) => r.status === 'ACTIVE' || r.status === 'DRAINING') ?? null;
  return {
    devices: rows.map((r) => mapDeviceRow(r, currentDeviceKey)),
    activeDeviceId: active?.id ?? null,
  };
}

export function registerOfflineDeviceTx(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actor: OfflineActor,
  input: { publicKey: unknown; name: unknown; platform: unknown; deviceKey?: unknown },
): OfflineDeviceDto {
  requirePerm(permissions, 'offline.device.view');
  const publicKey = requireNonEmptyString(input.publicKey, 'publicKey', 2048, 16);
  const deviceKey =
    input.deviceKey !== undefined && input.deviceKey !== null
      ? validateDeviceKeyFormat(input.deviceKey, 'deviceKey')
      : validateDeviceKeyFormat(publicKey.slice(0, 128), 'publicKey');
  const name = requireNonEmptyString(input.name, 'name', 120, 2);
  const platform = requireNonEmptyString(input.platform, 'platform', 200, 1);
  const nowIso = new Date().toISOString();

  const existing = sql
    .exec<OfflineDeviceRow>('SELECT * FROM offline_devices WHERE device_key = ? LIMIT 1', deviceKey)
    .toArray()[0];
  if (existing) {
    if (existing.public_key !== publicKey) {
      throw new DomainError(
        'DEVICE_KEY_MISMATCH',
        'A device with this deviceKey is already registered with a different public key',
        409,
      );
    }
    sql.exec(
      `UPDATE offline_devices SET last_seen_at = ?, updated_at = ? WHERE id = ?`,
      nowIso,
      nowIso,
      existing.id,
    );
    const refreshed = sql.exec<OfflineDeviceRow>('SELECT * FROM offline_devices WHERE id = ?', existing.id).one();
    return mapDeviceRow(refreshed, deviceKey);
  }

  const id = generateUlid();
  sql.exec(
    `INSERT INTO offline_devices (
       id, device_key, public_key, name, platform, status,
       registered_by_id, registered_by_name, registered_at, last_seen_at, version, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'REGISTERED', ?, ?, ?, ?, 1, ?)`,
    id,
    deviceKey,
    publicKey,
    name,
    platform,
    actor.userId,
    actor.displayName,
    nowIso,
    nowIso,
    nowIso,
  );

  writeOfflineAudit(
    sql,
    'offline.device.registered',
    'offline_device',
    id,
    actor.userId,
    { name, platform },
    nowIso,
  );

  const created = sql.exec<OfflineDeviceRow>('SELECT * FROM offline_devices WHERE id = ?', id).one();
  return mapDeviceRow(created, deviceKey);
}

export function requestOfflineWriteTx(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actor: OfflineActor,
  deviceKey: string,
): OfflineDeviceDto {
  requirePerm(permissions, 'offline.device.view');
  const device = requireDeviceByKey(sql, deviceKey);
  if (device.status === 'ACTIVE' || device.status === 'DRAINING') {
    throw new DomainError('DEVICE_ALREADY_ACTIVE', 'Device is already authorized for offline writing', 409);
  }
  if (device.status === 'REVOKED' && device.quarantines_pushes === 1) {
    throw new DomainError(
      'DEVICE_FORCE_REVOKED',
      'Force-revoked devices cannot request offline authorization again. Register a new device key.',
      409,
    );
  }
  const nowIso = new Date().toISOString();
  sql.exec(
    `UPDATE offline_devices
     SET status = 'PENDING_APPROVAL', requested_at = ?, last_seen_at = ?, version = version + 1, updated_at = ?
     WHERE id = ?`,
    nowIso,
    nowIso,
    nowIso,
    device.id,
  );
  writeOfflineAudit(
    sql,
    'offline.device.requested',
    'offline_device',
    device.id,
    actor.userId,
    { name: device.name },
    nowIso,
  );
  const updated = sql.exec<OfflineDeviceRow>('SELECT * FROM offline_devices WHERE id = ?', device.id).one();
  return mapDeviceRow(updated, deviceKey);
}

export function reportOfflineGateTx(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  deviceKey: string,
  input: { installed: unknown; persisted: unknown; availableBytes: unknown },
): OfflineDeviceDto {
  requirePerm(permissions, 'offline.device.view');
  const device = requireDeviceByKey(sql, deviceKey);
  if (device.status === 'REVOKED') {
    throw new DomainError('DEVICE_REVOKED', 'Cannot update storage gate on a revoked device', 409);
  }
  if (device.status === 'ACTIVE' || device.status === 'DRAINING') {
    assertCallerAuthorizedOnDevice(sql, permissions, device.id, actorId);
  }
  if (typeof input.installed !== 'boolean') {
    throw new DomainError('VALIDATION_ERROR', 'installed must be boolean', 400, { field: 'installed' });
  }
  if (typeof input.persisted !== 'boolean') {
    throw new DomainError('VALIDATION_ERROR', 'persisted must be boolean', 400, { field: 'persisted' });
  }
  let availableBytes: number | null = null;
  if (input.availableBytes !== null && input.availableBytes !== undefined) {
    if (
      typeof input.availableBytes !== 'number' ||
      !Number.isSafeInteger(input.availableBytes) ||
      input.availableBytes < 0
    ) {
      throw new DomainError('VALIDATION_ERROR', 'availableBytes must be a non-negative integer or null', 400, {
        field: 'availableBytes',
      });
    }
    availableBytes = input.availableBytes;
  }
  const nowIso = new Date().toISOString();
  sql.exec(
    `UPDATE offline_devices
     SET gate_installed = ?, gate_persisted = ?, gate_available_bytes = ?, last_seen_at = ?, updated_at = ?
     WHERE id = ?`,
    input.installed ? 1 : 0,
    input.persisted ? 1 : 0,
    availableBytes,
    nowIso,
    nowIso,
    device.id,
  );
  const updated = sql.exec<OfflineDeviceRow>('SELECT * FROM offline_devices WHERE id = ?', device.id).one();
  return mapDeviceRow(updated, deviceKey);
}

export function approveOfflineDeviceTx(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actor: OfflineActor,
  currentDeviceKey: string | null,
  input: { deviceId: unknown; name?: unknown },
): OfflineDeviceDto {
  requirePerm(permissions, 'offline.device.manage');
  const device = requireDeviceById(sql, typeof input.deviceId === 'string' ? input.deviceId : '');
  if (device.status === 'REVOKED' && device.quarantines_pushes === 1) {
    throw new DomainError(
      'DEVICE_FORCE_REVOKED',
      'Force-revoked devices cannot be re-approved',
      409,
    );
  }
  const currentActive = findActiveWriter(sql);
  if (currentActive && currentActive.id !== device.id) {
    throw new DomainError(
      'OFFLINE_WRITER_ALREADY_ACTIVE',
      `Device "${currentActive.name}" is already the single authorized offline writer. Revoke or replace it first.`,
      409,
      { activeDeviceId: currentActive.id },
    );
  }
  const nextName =
    input.name !== undefined && input.name !== null
      ? requireNonEmptyString(input.name, 'name', 120, 2)
      : device.name;
  const nowIso = new Date().toISOString();
  const alloc = device.device_code
    ? {
        deviceCode: device.device_code,
        blockStart: device.invoice_block_start ?? 1,
        blockSize: device.invoice_block_size ?? OFFLINE_INVOICE_BLOCK_SIZE,
      }
    : allocateDeviceCodeAndBlock(sql);

  sql.exec(
    `UPDATE offline_devices
     SET name = ?,
         status = 'ACTIVE',
         device_code = ?,
         invoice_block_start = ?,
         invoice_block_size = ?,
         approved_by_id = ?,
         approved_by_name = ?,
         approved_at = ?,
         revoked_by_id = NULL,
         revoked_by_name = NULL,
         revoked_at = NULL,
         revoke_reason = NULL,
         quarantines_pushes = 0,
         version = version + 1,
         updated_at = ?
     WHERE id = ?`,
    nextName,
    alloc.deviceCode,
    alloc.blockStart,
    alloc.blockSize,
    actor.userId,
    actor.displayName,
    nowIso,
    nowIso,
    device.id,
  );

  // Automatically whitelist approving Owner on the device so they can transact offline immediately.
  sql.exec(
    `INSERT OR IGNORE INTO offline_device_users (device_id, user_id, added_by_id, added_at)
     VALUES (?, ?, ?, ?)`,
    device.id,
    actor.userId,
    actor.userId,
    nowIso,
  );

  writeOfflineAudit(
    sql,
    'offline.device.approved',
    'offline_device',
    device.id,
    actor.userId,
    { name: nextName, deviceCode: alloc.deviceCode, invoiceBlockStart: alloc.blockStart },
    nowIso,
  );

  const updated = sql.exec<OfflineDeviceRow>('SELECT * FROM offline_devices WHERE id = ?', device.id).one();
  return mapDeviceRow(updated, currentDeviceKey);
}

export function renameOfflineDeviceTx(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actor: OfflineActor,
  currentDeviceKey: string | null,
  input: { deviceId: unknown; name: unknown },
): OfflineDeviceDto {
  requirePerm(permissions, 'offline.device.manage');
  const device = requireDeviceById(sql, typeof input.deviceId === 'string' ? input.deviceId : '');
  const name = requireNonEmptyString(input.name, 'name', 120, 2);
  const nowIso = new Date().toISOString();
  sql.exec(
    `UPDATE offline_devices SET name = ?, version = version + 1, updated_at = ? WHERE id = ?`,
    name,
    nowIso,
    device.id,
  );
  writeOfflineAudit(
    sql,
    'offline.device.renamed',
    'offline_device',
    device.id,
    actor.userId,
    { previousName: device.name, name },
    nowIso,
  );
  const updated = sql.exec<OfflineDeviceRow>('SELECT * FROM offline_devices WHERE id = ?', device.id).one();
  return mapDeviceRow(updated, currentDeviceKey);
}

function parseOptionalStrictBoolean(value: unknown, field: string, defaultValue: boolean): boolean {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value !== 'boolean') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a boolean`, 400, { field });
  }
  return value;
}

export function revokeOfflineDeviceTx(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actor: OfflineActor,
  currentDeviceKey: string | null,
  input: { deviceId: unknown; drainFirst?: unknown; reason?: unknown },
): OfflineDeviceDto {
  requirePerm(permissions, 'offline.device.manage');
  const device = requireDeviceById(sql, typeof input.deviceId === 'string' ? input.deviceId : '');
  if (device.status === 'REVOKED') {
    throw new DomainError('ALREADY_REVOKED', 'Offline device is already revoked', 409);
  }
  const drainFirst = parseOptionalStrictBoolean(input.drainFirst, 'drainFirst', true);
  if ((device.status === 'ACTIVE' || device.status === 'DRAINING') && !drainFirst) {
    throw new DomainError(
      'DRAIN_OR_FORCE_REVOKE_REQUIRED',
      'An ACTIVE or DRAINING offline writer must drain first (drainFirst: true) or use force-revoke with Owner password so unsynced operations are never stranded',
      409,
    );
  }
  if (device.status === 'DRAINING' && drainFirst) {
    // Idempotent: device is already draining; do not flip prematurely to REVOKED
    return mapDeviceRow(device, currentDeviceKey);
  }

  const nextStatus: OfflineDeviceStatus = device.status === 'ACTIVE' ? 'DRAINING' : 'REVOKED';
  const reason =
    typeof input.reason === 'string' && input.reason.trim()
      ? input.reason.trim().slice(0, 300)
      : nextStatus === 'DRAINING'
        ? 'Draining pending offline queue before revoke'
        : 'Revoked by Owner';
  const nowIso = new Date().toISOString();

  sql.exec(
    `UPDATE offline_devices
     SET status = ?,
         revoked_by_id = ?,
         revoked_by_name = ?,
         revoked_at = ?,
         revoke_reason = ?,
         quarantines_pushes = 0,
         version = version + 1,
         updated_at = ?
     WHERE id = ?`,
    nextStatus,
    actor.userId,
    actor.displayName,
    nextStatus === 'REVOKED' ? nowIso : null,
    reason,
    nowIso,
    device.id,
  );

  writeOfflineAudit(
    sql,
    nextStatus === 'DRAINING' ? 'offline.device.draining' : 'offline.device.revoked',
    'offline_device',
    device.id,
    actor.userId,
    { name: device.name, nextStatus, reason },
    nowIso,
  );

  const updated = sql.exec<OfflineDeviceRow>('SELECT * FROM offline_devices WHERE id = ?', device.id).one();
  return mapDeviceRow(updated, currentDeviceKey);
}

export function forceRevokeOfflineDeviceTx(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actor: OfflineActor,
  currentDeviceKey: string | null,
  input: { deviceId: unknown; reason: unknown },
): OfflineDeviceDto {
  requirePerm(permissions, 'offline.device.manage');
  const device = requireDeviceById(sql, typeof input.deviceId === 'string' ? input.deviceId : '');
  const reason = requireNonEmptyString(input.reason, 'reason', 300, 3);
  const nowIso = new Date().toISOString();

  sql.exec(
    `UPDATE offline_devices
     SET status = 'REVOKED',
         revoked_by_id = ?,
         revoked_by_name = ?,
         revoked_at = ?,
         revoke_reason = ?,
         quarantines_pushes = 1,
         version = version + 1,
         updated_at = ?
     WHERE id = ?`,
    actor.userId,
    actor.displayName,
    nowIso,
    reason,
    nowIso,
    device.id,
  );

  writeOfflineAudit(
    sql,
    'offline.device.force_revoked',
    'offline_device',
    device.id,
    actor.userId,
    { name: device.name, reason, quarantinesPushes: true },
    nowIso,
  );

  const updated = sql.exec<OfflineDeviceRow>('SELECT * FROM offline_devices WHERE id = ?', device.id).one();
  return mapDeviceRow(updated, currentDeviceKey);
}

export function replaceOfflineWriterTx(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actor: OfflineActor,
  currentDeviceKey: string | null,
  input: { deviceId: unknown; name?: unknown; forceOldDevice?: unknown; reason?: unknown },
): OfflineDeviceDto {
  requirePerm(permissions, 'offline.device.manage');
  const target = requireDeviceById(sql, typeof input.deviceId === 'string' ? input.deviceId : '');
  if (target.status === 'REVOKED' && target.quarantines_pushes === 1) {
    throw new DomainError('DEVICE_FORCE_REVOKED', 'Force-revoked device cannot become the offline writer', 409);
  }
  const forceOldDevice = parseOptionalStrictBoolean(input.forceOldDevice, 'forceOldDevice', false);
  const currentActive = findActiveWriter(sql);
  if (currentActive && currentActive.id !== target.id) {
    if (!forceOldDevice) {
      throw new DomainError(
        'OFFLINE_WRITER_ALREADY_ACTIVE',
        `Device "${currentActive.name}" is still ${currentActive.status}. Drain it first or pass forceOldDevice: true with Owner step-up password to quarantine its unsynced pushes.`,
        409,
        { activeDeviceId: currentActive.id },
      );
    }
    const reason = requireNonEmptyString(input.reason, 'reason', 300, 3);
    const nowIso = new Date().toISOString();
    sql.exec(
      `UPDATE offline_devices
       SET status = 'REVOKED',
           revoked_by_id = ?,
           revoked_by_name = ?,
           revoked_at = ?,
           revoke_reason = ?,
           quarantines_pushes = 1,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`,
      actor.userId,
      actor.displayName,
      nowIso,
      reason,
      nowIso,
      currentActive.id,
    );
    writeOfflineAudit(
      sql,
      'offline.device.force_revoked',
      'offline_device',
      currentActive.id,
      actor.userId,
      { replacedByDeviceId: target.id, forceOldDevice: true, reason, quarantinesPushes: true },
      nowIso,
    );
  }

  return approveOfflineDeviceTx(sql, permissions, actor, currentDeviceKey, {
    deviceId: target.id,
    name: input.name,
  });
}

export function getOfflineDeviceUsers(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  deviceId: string,
): OfflineDeviceUsersDto {
  requirePerm(permissions, 'offline.device.view');
  const device = requireDeviceById(sql, deviceId);

  const users = sql
    .exec<{ user_id: string; display_name: string; username: string }>(
      `SELECT u.user_id, u.display_name, u.username
       FROM offline_device_users du
       JOIN tenant_users u ON u.user_id = du.user_id
       WHERE du.device_id = ? AND u.status = 'ACTIVE'
       ORDER BY u.display_name ASC`,
      device.id,
    )
    .toArray()
    .map((r) => ({ userId: r.user_id, displayName: r.display_name, username: r.username }));

  const canViewRoster = permissions.has('offline.device.manage') || permissions.has('user.account.view');
  const candidates = canViewRoster
    ? sql
        .exec<{ user_id: string; display_name: string; username: string; role_name: string }>(
          `SELECT DISTINCT u.user_id, u.display_name, u.username, r.name AS role_name
           FROM tenant_users u
           JOIN roles r ON r.id = u.role_id
           JOIN role_permissions rp ON rp.role_id = r.id
           WHERE u.status = 'ACTIVE' AND rp.permission_code = 'offline.sync.push'
           ORDER BY u.display_name ASC`,
        )
        .toArray()
        .map((r) => ({
          userId: r.user_id,
          displayName: r.display_name,
          username: r.username,
          roleName: r.role_name,
        }))
    : [];

  return { deviceId: device.id, users, candidates };
}

export function setOfflineDeviceUsersTx(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actor: OfflineActor,
  deviceId: string,
  rawUserIds: unknown,
): OfflineDeviceUsersDto {
  requirePerm(permissions, 'offline.device.manage');
  const device = requireDeviceById(sql, deviceId);
  if (!Array.isArray(rawUserIds)) {
    throw new DomainError('VALIDATION_ERROR', 'userIds must be an array of ULIDs', 400, { field: 'userIds' });
  }
  const uniqueIds = Array.from(new Set(rawUserIds.map((u) => (typeof u === 'string' ? u.trim() : ''))));
  for (const uid of uniqueIds) {
    if (!isUlid(uid)) {
      throw new DomainError('VALIDATION_ERROR', `Invalid userId ULID: ${uid}`, 400, { field: 'userIds' });
    }
    const exists = sql
      .exec<{ user_id: string; role_id: string }>(
        `SELECT user_id, role_id FROM tenant_users WHERE user_id = ? AND status = 'ACTIVE' LIMIT 1`,
        uid,
      )
      .toArray()[0];
    if (!exists) {
      throw new DomainError('VALIDATION_ERROR', `Active user not found in tenant: ${uid}`, 400, { field: 'userIds' });
    }
    const canSync = sql
      .exec<{ ok: number }>(
        `SELECT 1 AS ok FROM role_permissions WHERE role_id = ? AND permission_code = 'offline.sync.push' LIMIT 1`,
        exists.role_id,
      )
      .toArray()[0];
    if (!canSync) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `User ${uid} role does not grant offline.sync.push permission`,
        400,
        { field: 'userIds' },
      );
    }
  }

  const nowIso = new Date().toISOString();
  sql.exec('DELETE FROM offline_device_users WHERE device_id = ?', device.id);
  for (const uid of uniqueIds) {
    sql.exec(
      `INSERT INTO offline_device_users (device_id, user_id, added_by_id, added_at)
       VALUES (?, ?, ?, ?)`,
      device.id,
      uid,
      actor.userId,
      nowIso,
    );
  }

  writeOfflineAudit(
    sql,
    'offline.device.users_updated',
    'offline_device',
    device.id,
    actor.userId,
    { userIds: uniqueIds },
    nowIso,
  );

  return getOfflineDeviceUsers(sql, permissions, device.id);
}

// ============================================================================
// 2. OFFLINE POS SNAPSHOT BUILDER & TELEMETRY REPORT
// ============================================================================

export function buildOfflineSnapshot(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actor: OfflineActor,
  deviceKey: string,
): OfflineSnapshotDto {
  requirePerm(permissions, 'offline.sync.push');
  const device = requireDeviceByKey(sql, deviceKey);
  if (device.status !== 'ACTIVE') {
    throw new DomainError(
      'DEVICE_NOT_AUTHORIZED',
      `Only the ACTIVE authorized offline writer can download an offline snapshot (status: ${device.status})`,
      403,
    );
  }
  assertCallerAuthorizedOnDevice(sql, permissions, device.id, actor.userId);

  const canViewProducts = permissions.has('catalog.product.view');
  const canViewCustomers = permissions.has('party.customer.view');
  const canViewCost = permissions.has('inventory.cost.view');
  const canViewCash = permissions.has('cash.account.view');
  const canViewBank = permissions.has('bank.account.view');
  const canViewSales = permissions.has('sale.invoice.view');
  const canViewRoles = permissions.has('user.role.view');
  const nowIso = new Date().toISOString();

  const products = canViewProducts
    ? sql
        .exec<{
          id: string;
          sku: string | null;
          barcode: string | null;
          name: string;
          name_bn: string | null;
          unit_price_minor: number;
          stock_qty_milli: number;
          min_stock_milli: number;
          unit_cost_subminor: number;
          version: number;
        }>(
          `SELECT id, sku, barcode, name, name_bn, unit_price_minor, stock_qty_milli,
                  min_stock_milli, unit_cost_subminor, version
           FROM products
           WHERE status = 'ACTIVE' AND deleted_at IS NULL
           ORDER BY name ASC`,
        )
        .toArray()
        .map((p) => ({
          id: p.id,
          sku: p.sku,
          barcode: p.barcode,
          name: p.name,
          nameBn: p.name_bn,
          unitPriceMinor: p.unit_price_minor,
          stockQtyMilli: p.stock_qty_milli,
          minStockMilli: p.min_stock_milli,
          unitCostSubminor: canViewCost ? p.unit_cost_subminor : null,
          version: p.version,
        }))
    : [];

  const customers = canViewCustomers
    ? sql
        .exec<{
          id: string;
          name: string;
          phone: string | null;
          is_system_reserved: number;
          credit_limit_minor: number | null;
          version: number;
        }>(
          `SELECT DISTINCT p.id, p.name, p.phone, p.is_system_reserved, p.credit_limit_minor, p.version
           FROM parties p
           JOIN party_roles pr ON pr.party_id = p.id
           WHERE p.status = 'ACTIVE' AND pr.role = 'CUSTOMER'
           ORDER BY p.is_system_reserved DESC, p.name ASC`,
        )
        .toArray()
        .map((c) => ({
          id: c.id,
          name: c.name,
          phone: c.phone,
          isSystemReserved: c.is_system_reserved === 1,
          creditLimitMinor: c.credit_limit_minor,
          version: c.version,
        }))
    : [];

  const allowedAcctTypes: string[] = [];
  if (canViewCash) allowedAcctTypes.push('CASH');
  if (canViewBank) allowedAcctTypes.push('BANK', 'MFS');
  const moneyAccounts =
    allowedAcctTypes.length > 0
      ? sql
          .exec<{ id: string; code: string; name: string; type: string; is_default: number }>(
            `SELECT id, code, name, type, is_default
             FROM money_accounts
             WHERE status = 'ACTIVE' AND type IN (${allowedAcctTypes.map(() => '?').join(', ')})
             ORDER BY is_default DESC, name ASC`,
            ...allowedAcctTypes,
          )
          .toArray()
          .map((a) => ({
            id: a.id,
            code: a.code,
            name: a.name,
            type: a.type,
            isDefault: a.is_default === 1,
          }))
      : [];

  const allowedUserRows = sql
    .exec<{ user_id: string; display_name: string; username: string; role_id: string }>(
      `SELECT u.user_id, u.display_name, u.username, u.role_id
       FROM offline_device_users du
       JOIN tenant_users u ON u.user_id = du.user_id
       WHERE du.device_id = ? AND u.status = 'ACTIVE'`,
      device.id,
    )
    .toArray();

  const users = allowedUserRows.map((u) => {
    const exposePerms = canViewRoles || u.user_id === actor.userId;
    const perms = exposePerms
      ? sql
          .exec<{ permission_code: string }>('SELECT permission_code FROM role_permissions WHERE role_id = ?', u.role_id)
          .toArray()
          .map((r) => r.permission_code)
      : [];
    return {
      id: u.user_id,
      displayName: u.display_name,
      username: u.username,
      permissions: perms,
    };
  });

  const recentSales = canViewSales
    ? sql
        .exec<{
          id: string;
          invoice_no: string;
          business_date: string;
          customer_name: string;
          grand_total_minor: number;
          paid_minor: number;
          due_minor: number;
          status: string;
        }>(
          `SELECT id, invoice_no, business_date, customer_name, grand_total_minor, paid_minor, due_minor, status
           FROM sales
           ORDER BY business_date DESC, id DESC
           LIMIT 100`,
        )
        .toArray()
        .map((s) => ({
          id: s.id,
          number: s.invoice_no,
          businessDate: s.business_date,
          customerName: s.customer_name,
          grandTotalMinor: s.grand_total_minor,
          paidMinor: s.paid_minor,
          dueMinor: s.due_minor,
          status: s.status,
        }))
    : [];

  const openSession = sql
    .exec<{ id: string }>(`SELECT id FROM cash_sessions WHERE status = 'OPEN' ORDER BY opened_at DESC LIMIT 1`)
    .toArray()[0];

  sql.exec('UPDATE offline_devices SET last_seen_at = ? WHERE id = ?', nowIso, device.id);

  return {
    takenAt: nowIso,
    takenByName: actor.displayName,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    deviceId: device.id,
    deviceCode: device.device_code,
    invoiceBlockStart: device.invoice_block_start,
    invoiceBlockSize: device.invoice_block_size,
    cashSessionEnabled: isCashSessionEnabled(sql),
    openCashSessionId: openSession?.id ?? null,
    lockedThroughDate: readLockedThroughDate(sql),
    includes: {
      products: canViewProducts,
      customers: canViewCustomers,
      moneyAccounts: allowedAcctTypes.length > 0,
      cost: canViewCost,
      users: true,
      sales: canViewSales,
    },
    products,
    customers,
    moneyAccounts,
    users,
    recentSales,
  };
}

export function reportOfflineSnapshotTx(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  deviceKey: string,
  input: { storedBytes: unknown; usageBytes?: unknown; quotaBytes?: unknown; elapsedMs: unknown },
): OfflineDeviceDto {
  requirePerm(permissions, 'offline.sync.push');
  const device = requireDeviceByKey(sql, deviceKey);
  if (device.status !== 'ACTIVE' && device.status !== 'DRAINING') {
    throw new DomainError(
      'DEVICE_NOT_AUTHORIZED',
      `Only ACTIVE or DRAINING devices can report snapshot telemetry (status: ${device.status})`,
      403,
    );
  }
  assertCallerAuthorizedOnDevice(sql, permissions, device.id, actorId);
  const parseNonNeg = (v: unknown, field: string, nullable: boolean): number | null => {
    if (v === null || v === undefined) {
      if (nullable) return null;
      throw new DomainError('VALIDATION_ERROR', `${field} is required`, 400, { field });
    }
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
      throw new DomainError('VALIDATION_ERROR', `${field} must be a non-negative integer`, 400, { field });
    }
    return v;
  };
  const storedBytes = parseNonNeg(input.storedBytes, 'storedBytes', false)!;
  const usageBytes = parseNonNeg(input.usageBytes, 'usageBytes', true);
  const quotaBytes = parseNonNeg(input.quotaBytes, 'quotaBytes', true);
  const elapsedMs = parseNonNeg(input.elapsedMs, 'elapsedMs', false)!;
  const nowIso = new Date().toISOString();

  sql.exec(
    `UPDATE offline_devices
     SET stored_snapshot_bytes = ?,
         snapshot_usage_bytes = ?,
         snapshot_quota_bytes = ?,
         snapshot_elapsed_ms = ?,
         snapshot_reported_at = ?,
         last_seen_at = ?,
         updated_at = ?
     WHERE id = ?`,
    storedBytes,
    usageBytes,
    quotaBytes,
    elapsedMs,
    nowIso,
    nowIso,
    nowIso,
    device.id,
  );
  const updated = sql.exec<OfflineDeviceRow>('SELECT * FROM offline_devices WHERE id = ?', device.id).one();
  return mapDeviceRow(updated, deviceKey);
}

// ============================================================================
// 3. AUTHORITATIVE SERVER SYNC REPLAY & TYPED CONFLICT RESOLUTION
// ============================================================================

function assertCallerAuthorizedOnDevice(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  deviceId: string,
  userId: string,
): void {
  if (permissions.has('offline.device.manage')) return;
  const allowed = sql
    .exec<{ user_id: string }>(
      'SELECT user_id FROM offline_device_users WHERE device_id = ? AND user_id = ? LIMIT 1',
      deviceId,
      userId,
    )
    .toArray()[0];
  if (!allowed) {
    throw new DomainError(
      'OFFLINE_USER_NOT_AUTHORIZED',
      'User is not authorized to transact offline on this device',
      403,
    );
  }
}

function mapDomainErrorToReason(err: unknown): {
  reasonCode: SyncConflictReasonCode;
  message: string;
  suggestedActions: SyncConflictResolution[];
} {
  if (err instanceof DomainError) {
    const code = err.code.toUpperCase();
    if (code.includes('STOCK') || code === 'INSUFFICIENT_STOCK' || code === 'NEGATIVE_STOCK_DISALLOWED') {
      return {
        reasonCode: 'INSUFFICIENT_STOCK',
        message: err.rawMessage,
        suggestedActions: ['RETRY_AS_IS', 'RETRY_WITH_PATCH', 'DISCARD'],
      };
    }
    if (code === 'PERIOD_LOCKED') {
      return {
        reasonCode: 'PERIOD_LOCKED',
        message: err.rawMessage,
        suggestedActions: ['RETRY_AS_IS', 'RETRY_WITH_PATCH', 'DISCARD'],
      };
    }
    if (code.includes('CASH_SESSION')) {
      return {
        reasonCode: 'CASH_SESSION_REQUIRED',
        message: err.rawMessage,
        suggestedActions: ['RETRY_AS_IS', 'RETRY_WITH_PATCH', 'DISCARD'],
      };
    }
    if (code === 'NOT_FOUND' || code.endsWith('_NOT_FOUND')) {
      return {
        reasonCode: 'ENTITY_NOT_FOUND',
        message: err.rawMessage,
        suggestedActions: ['RETRY_WITH_PATCH', 'DISCARD'],
      };
    }
    if (code.includes('INACTIVE') || code.includes('ARCHIVED')) {
      return {
        reasonCode: 'ENTITY_INACTIVE',
        message: err.rawMessage,
        suggestedActions: ['RETRY_AS_IS', 'DISCARD'],
      };
    }
    if (code === 'FORBIDDEN' || code === 'OFFLINE_USER_NOT_AUTHORIZED') {
      return {
        reasonCode: 'PERMISSION_DENIED',
        message: err.rawMessage,
        suggestedActions: ['DISCARD'],
      };
    }
    if (code === 'VALIDATION_ERROR') {
      return {
        reasonCode: 'VALIDATION_ERROR',
        message: err.rawMessage,
        suggestedActions: ['RETRY_WITH_PATCH', 'DISCARD'],
      };
    }
    return {
      reasonCode: 'REPLAY_FAILED',
      message: err.rawMessage,
      suggestedActions: ['RETRY_AS_IS', 'RETRY_WITH_PATCH', 'DISCARD'],
    };
  }
  return {
    reasonCode: 'REPLAY_FAILED',
    message: err instanceof Error ? err.message : 'Operation replay failed',
    suggestedActions: ['RETRY_AS_IS', 'DISCARD'],
  };
}

function captureServerStateForConflict(
  sql: SqlStorage,
  opType: SyncOpType,
  payload: Record<string, unknown>,
  reasonCode: SyncConflictReasonCode,
): Record<string, unknown> {
  const state: Record<string, unknown> = {
    lockedThroughDate: readLockedThroughDate(sql),
    cashSessionEnabled: isCashSessionEnabled(sql),
  };
  if (opType === 'SALE_CREATE' && Array.isArray(payload.lines)) {
    const productIds = payload.lines
      .map((l) => (l && typeof l === 'object' ? (l as Record<string, unknown>).productId : null))
      .filter((id): id is string => typeof id === 'string' && isUlid(id))
      .slice(0, 20);
    if (productIds.length > 0) {
      const stocks: Record<string, { name: string; stockQtyMilli: number; status: string }> = {};
      for (const pid of productIds) {
        const p = sql
          .exec<{ name: string; stock_qty_milli: number; status: string }>(
            'SELECT name, stock_qty_milli, status FROM products WHERE id = ? LIMIT 1',
            pid,
          )
          .toArray()[0];
        if (p) stocks[pid] = { name: p.name, stockQtyMilli: p.stock_qty_milli, status: p.status };
      }
      state.productStock = stocks;
    }
  }
  if (reasonCode === 'CASH_SESSION_REQUIRED') {
    const open = sql
      .exec<{ id: string; business_date: string }>(
        `SELECT id, business_date FROM cash_sessions WHERE status = 'OPEN' LIMIT 1`,
      )
      .toArray()[0];
    state.openCashSession = open ?? null;
  }
  return state;
}

const ALLOWED_OP_KEYS = new Set([
  'operationId',
  'localSeq',
  'type',
  'payload',
  'context',
  'documentNumber',
  'clientResultDigest',
]);
const ALLOWED_CONTEXT_KEYS = new Set(['userId', 'businessDate', 'deviceCreatedAt']);
const ALLOWED_DIGEST_KEYS = new Set([
  'itemsTotalMinor',
  'discountMinor',
  'grandTotalMinor',
  'paidMinor',
  'dueMinor',
]);

function validatePushOperations(rawOps: unknown): SyncOperationInput[] {
  if (!Array.isArray(rawOps)) {
    throw new DomainError('VALIDATION_ERROR', 'operations must be an array', 400, { field: 'operations' });
  }
  if (rawOps.length > MAX_SYNC_PUSH_BATCH) {
    throw new DomainError(
      'VALIDATION_ERROR',
      `At most ${MAX_SYNC_PUSH_BATCH} operations may be pushed per batch`,
      400,
      { field: 'operations' },
    );
  }
  return rawOps.map((raw, idx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainError('VALIDATION_ERROR', `operations[${idx}] must be an object`, 400, {
        field: `operations[${idx}]`,
      });
    }
    const op = raw as Record<string, unknown>;
    assertExactKeys(op, ALLOWED_OP_KEYS);
    const operationId = typeof op.operationId === 'string' ? op.operationId.trim() : '';
    if (!isUlid(operationId)) {
      throw new DomainError('VALIDATION_ERROR', `operations[${idx}].operationId must be a valid ULID`, 400, {
        field: `operations[${idx}].operationId`,
      });
    }
    if (typeof op.localSeq !== 'number' || !Number.isSafeInteger(op.localSeq) || op.localSeq < 1) {
      throw new DomainError('VALIDATION_ERROR', `operations[${idx}].localSeq must be a positive integer`, 400, {
        field: `operations[${idx}].localSeq`,
      });
    }
    if (op.type !== 'SALE_CREATE' && op.type !== 'CUSTOMER_RECEIPT_RECORD') {
      throw new DomainError(
        'VALIDATION_ERROR',
        `operations[${idx}].type must be SALE_CREATE or CUSTOMER_RECEIPT_RECORD`,
        400,
        { field: `operations[${idx}].type` },
      );
    }
    if (!op.payload || typeof op.payload !== 'object' || Array.isArray(op.payload)) {
      throw new DomainError('VALIDATION_ERROR', `operations[${idx}].payload must be an object`, 400, {
        field: `operations[${idx}].payload`,
      });
    }
    if (!op.context || typeof op.context !== 'object' || Array.isArray(op.context)) {
      throw new DomainError('VALIDATION_ERROR', `operations[${idx}].context must be an object`, 400, {
        field: `operations[${idx}].context`,
      });
    }
    const ctxObj = op.context as Record<string, unknown>;
    assertExactKeys(ctxObj, ALLOWED_CONTEXT_KEYS);
    const userId = typeof ctxObj.userId === 'string' ? ctxObj.userId.trim() : '';
    if (!isUlid(userId)) {
      throw new DomainError('VALIDATION_ERROR', `operations[${idx}].context.userId must be a valid ULID`, 400, {
        field: `operations[${idx}].context.userId`,
      });
    }
    const businessDate = requireIsoDate(ctxObj.businessDate, `operations[${idx}].context.businessDate`);
    const deviceCreatedAt = requireNonEmptyString(
      ctxObj.deviceCreatedAt,
      `operations[${idx}].context.deviceCreatedAt`,
      64,
      10,
    );
    if (Number.isNaN(Date.parse(deviceCreatedAt))) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `operations[${idx}].context.deviceCreatedAt must be a valid ISO-8601 timestamp`,
        400,
        { field: `operations[${idx}].context.deviceCreatedAt` },
      );
    }
    const documentNumber =
      typeof op.documentNumber === 'string' && op.documentNumber.trim()
        ? op.documentNumber.trim().slice(0, 64)
        : null;

    let clientResultDigest: ClientResultDigestInput | null = null;
    if (op.clientResultDigest !== undefined && op.clientResultDigest !== null) {
      if (typeof op.clientResultDigest !== 'object' || Array.isArray(op.clientResultDigest)) {
        throw new DomainError('VALIDATION_ERROR', `operations[${idx}].clientResultDigest must be an object`, 400, {
          field: `operations[${idx}].clientResultDigest`,
        });
      }
      const dObj = op.clientResultDigest as Record<string, unknown>;
      assertExactKeys(dObj, ALLOWED_DIGEST_KEYS);
      for (const k of ['itemsTotalMinor', 'discountMinor', 'grandTotalMinor', 'paidMinor', 'dueMinor'] as const) {
        const val = dObj[k];
        if (val !== undefined && val !== null && (typeof val !== 'number' || !Number.isSafeInteger(val))) {
          throw new DomainError(
            'VALIDATION_ERROR',
            `operations[${idx}].clientResultDigest.${k} must be a safe integer`,
            400,
            { field: `operations[${idx}].clientResultDigest.${k}` },
          );
        }
      }
      clientResultDigest = dObj as ClientResultDigestInput;
    }

    const rawPayload = op.payload as Record<string, unknown>;
    if (
      rawPayload.businessDate !== undefined &&
      rawPayload.businessDate !== null &&
      rawPayload.businessDate !== businessDate
    ) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `operations[${idx}].payload.businessDate must match operations[${idx}].context.businessDate`,
        400,
        { field: `operations[${idx}].payload.businessDate` },
      );
    }
    const { operationId: _nestedOpId, ...restPayload } = rawPayload;
    const normalizedPayload: Record<string, unknown> = {
      ...restPayload,
      businessDate,
    };

    return {
      operationId,
      localSeq: op.localSeq,
      type: op.type,
      payload: normalizedPayload,
      context: { userId, businessDate, deviceCreatedAt },
      documentNumber,
      clientResultDigest,
    };
  });
}

type ReplayPostedInfo = {
  documentId: string;
  documentNumber: string;
  divergence: Record<string, number> | null;
};

type SyncAppliedRow = {
  operation_id: string;
  local_seq: number;
  server_seq: number;
  payload_hash: string;
  outcome: SyncOutcome;
  document_id: string | null;
  document_number: string | null;
  conflict_id: string | null;
  divergence_json: string | null;
};

class ConcurrentPriorOpSentinel extends Error {
  readonly prior: SyncAppliedRow;
  constructor(prior: SyncAppliedRow) {
    super('CONCURRENT_PRIOR_OP');
    this.prior = prior;
  }
}

async function replaySingleDomainOp(
  saleCtx: SaleStoreContext,
  moneyCtx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  opType: SyncOpType,
  operationId: string,
  payload: Record<string, unknown>,
  clientDigest: ClientResultDigestInput | null,
  txHooks?: {
    beforePostInTx?: (sql: SqlStorage) => void;
    afterPostInTx?: (sql: SqlStorage, info: ReplayPostedInfo) => void;
  },
): Promise<ReplayPostedInfo> {
  if (opType === 'SALE_CREATE') {
    let computedInfo: ReplayPostedInfo | null = null;
    const sale = await postSaleTx(saleCtx, permissions, actorId, operationId, payload, {
      beforePostInTx: txHooks?.beforePostInTx,
      afterPostInTx: (sql, detail) => {
        const divergence: Record<string, number> = {};
        if (clientDigest) {
          if (
            typeof clientDigest.grandTotalMinor === 'number' &&
            clientDigest.grandTotalMinor !== detail.grandTotalMinor
          ) {
            divergence.grandTotalMinor = detail.grandTotalMinor - clientDigest.grandTotalMinor;
          }
          if (typeof clientDigest.paidMinor === 'number' && clientDigest.paidMinor !== detail.paidMinor) {
            divergence.paidMinor = detail.paidMinor - clientDigest.paidMinor;
          }
          if (typeof clientDigest.dueMinor === 'number' && clientDigest.dueMinor !== detail.dueMinor) {
            divergence.dueMinor = detail.dueMinor - clientDigest.dueMinor;
          }
        }
        computedInfo = {
          documentId: detail.id,
          documentNumber: detail.number,
          divergence: Object.keys(divergence).length > 0 ? divergence : null,
        };
        txHooks?.afterPostInTx?.(sql, computedInfo);
      },
    });
    return (
      computedInfo ?? {
        documentId: sale.id,
        documentNumber: sale.number,
        divergence: null,
      }
    );
  }

  let payInfo: ReplayPostedInfo | null = null;
  const payment = await recordCustomerPaymentTx(moneyCtx, actorId, permissions, operationId, payload, {
    beforePostInTx: txHooks?.beforePostInTx,
    afterPostInTx: (sql, dto) => {
      payInfo = {
        documentId: dto.id,
        documentNumber: dto.number,
        divergence: null,
      };
      txHooks?.afterPostInTx?.(sql, payInfo);
    },
  });
  return (
    payInfo ?? {
      documentId: payment.id,
      documentNumber: payment.number,
      divergence: null,
    }
  );
}

function buildPriorOpResult(
  sql: SqlStorage,
  transactionSync: <T>(fn: () => T) => T,
  prior: SyncAppliedRow,
  op: SyncOperationInput,
  payloadHash: string,
  deviceId: string,
  actorId: string,
  nowIso: string,
): { result: SyncOperationResultDto; countsAsOpenConflict: boolean } {
  if (prior.payload_hash !== payloadHash) {
    transactionSync(() => {
      writeOfflineAudit(
        sql,
        'sync.op.payload_mismatch',
        'sync_op',
        op.operationId,
        actorId,
        {
          deviceId,
          opType: op.type,
          expectedPayloadHash: prior.payload_hash,
          receivedPayloadHash: payloadHash,
          existingDocumentId: prior.document_id,
        },
        nowIso,
      );
    });
    return {
      result: {
        operationId: op.operationId,
        localSeq: op.localSeq,
        outcome: 'CONFLICT',
        serverSeq: prior.server_seq,
        documentId: prior.document_id,
        documentNumber: prior.document_number,
        reasonCode: 'PAYLOAD_MISMATCH',
        message: 'Same operationId was previously submitted with a different payload',
        conflictId: prior.conflict_id,
        divergence: null,
      },
      countsAsOpenConflict: true,
    };
  }

  if (prior.outcome === 'APPLIED') {
    return {
      result: {
        operationId: op.operationId,
        localSeq: op.localSeq,
        outcome: 'DUPLICATE',
        serverSeq: prior.server_seq,
        documentId: prior.document_id,
        documentNumber: prior.document_number,
        reasonCode: null,
        message: 'Operation already replayed',
        conflictId: null,
        divergence: parseJsonObj(prior.divergence_json) as Record<string, number> | null,
      },
      countsAsOpenConflict: false,
    };
  }

  const linked = prior.conflict_id
    ? sql
        .exec<{ status: SyncConflictStatus; reason_code: SyncConflictReasonCode; reason_message: string }>(
          'SELECT status, reason_code, reason_message FROM sync_conflicts WHERE id = ? LIMIT 1',
          prior.conflict_id,
        )
        .toArray()[0]
    : undefined;
  const isOpen = linked ? linked.status === 'OPEN' : true;
  return {
    result: {
      operationId: op.operationId,
      localSeq: op.localSeq,
      outcome: prior.outcome,
      serverSeq: prior.server_seq,
      documentId: prior.document_id,
      documentNumber: prior.document_number,
      reasonCode: linked?.reason_code ?? (prior.outcome === 'QUARANTINED' ? 'DEVICE_QUARANTINED' : 'REPLAY_FAILED'),
      message:
        linked && linked.status === 'DISCARDED'
          ? 'Operation conflict was discarded by operator'
          : (linked?.reason_message ?? 'Operation is awaiting conflict resolution'),
      conflictId: prior.conflict_id,
      divergence: null,
    },
    countsAsOpenConflict: isOpen,
  };
}

export async function pushSyncOperations(
  deps: {
    sql: SqlStorage;
    transactionSync: <T>(fn: () => T) => T;
    saleCtx: () => SaleStoreContext;
    moneyCtx: () => MoneyStoreContext;
  },
  permissions: ReadonlySet<PermissionCode>,
  actor: OfflineActor,
  input: {
    wireVersion: unknown;
    deviceKey: unknown;
    operations: unknown;
    queueEmpty?: unknown;
  },
): Promise<SyncPushResponseDto> {
  requirePerm(permissions, 'offline.sync.push');
  if (input.wireVersion !== SYNC_WIRE_VERSION) {
    throw new DomainError(
      'UNSUPPORTED_WIRE_VERSION',
      `Sync wireVersion ${String(input.wireVersion)} is not supported (expected ${SYNC_WIRE_VERSION})`,
      400,
      { field: 'wireVersion' },
    );
  }
  const deviceKey = validateDeviceKeyFormat(input.deviceKey, 'deviceKey');
  const device = requireDeviceByKey(deps.sql, deviceKey);
  const ops = validatePushOperations(input.operations).sort((a, b) => a.localSeq - b.localSeq);
  const queueEmpty = parseOptionalStrictBoolean(input.queueEmpty, 'queueEmpty', false);

  const isQuarantined = device.status === 'REVOKED' && device.quarantines_pushes === 1;
  if (!isQuarantined && device.status !== 'ACTIVE' && device.status !== 'DRAINING') {
    throw new DomainError(
      'DEVICE_NOT_AUTHORIZED',
      `Device "${device.name}" is not authorized to push offline operations (status: ${device.status})`,
      403,
    );
  }
  if (!isQuarantined) {
    assertCallerAuthorizedOnDevice(deps.sql, permissions, device.id, actor.userId);
  }

  const payloadHashes = await Promise.all(ops.map((op) => sha256Hex(canonicalJson(op.payload))));

  const results: SyncOperationResultDto[] = [];
  let batchConflicts = 0;
  const nowIso = new Date().toISOString();

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const payloadHash = payloadHashes[i];

    const recordedUserRow = deps.sql
      .exec<{ user_id: string; display_name: string; role_id: string; status: string }>(
        'SELECT user_id, display_name, role_id, status FROM tenant_users WHERE user_id = ? LIMIT 1',
        op.context.userId,
      )
      .toArray()[0];
    const recordedByName = recordedUserRow?.display_name ?? actor.displayName;

    const prior = deps.sql
      .exec<SyncAppliedRow>('SELECT * FROM sync_applied_ops WHERE operation_id = ? LIMIT 1', op.operationId)
      .toArray()[0];

    if (prior) {
      const handled = buildPriorOpResult(
        deps.sql,
        deps.transactionSync,
        prior,
        op,
        payloadHash,
        device.id,
        actor.userId,
        nowIso,
      );
      if (handled.countsAsOpenConflict) batchConflicts += 1;
      results.push(handled.result);
      continue;
    }

    if (isQuarantined) {
      batchConflicts += 1;
      const conflictId = generateUlid();
      let racedPrior: SyncAppliedRow | null = null;
      deps.transactionSync(() => {
        const recheck = deps.sql
          .exec<SyncAppliedRow>('SELECT * FROM sync_applied_ops WHERE operation_id = ? LIMIT 1', op.operationId)
          .toArray()[0];
        if (recheck) {
          racedPrior = recheck;
          return;
        }
        const serverSeq = nextMetaInt(deps.sql, 'sync_server_seq', 1);
        deps.sql.exec(
          `INSERT INTO sync_conflicts (
             id, operation_id, device_id, device_name, device_code, op_type, document_number,
             device_created_at, business_date, recorded_by_id, recorded_by_name,
             reason_code, reason_message, local_state_json, server_state_json, payload_json,
             suggested_actions_json, status, attempts, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DEVICE_QUARANTINED', ?, ?, ?, ?, ?, 'OPEN', 1, ?, ?)`,
          conflictId,
          op.operationId,
          device.id,
          device.name,
          device.device_code,
          op.type,
          op.documentNumber,
          op.context.deviceCreatedAt,
          op.context.businessDate,
          op.context.userId,
          recordedByName,
          'Device was force-revoked; operation quarantined for Owner review',
          op.clientResultDigest ? JSON.stringify(op.clientResultDigest) : null,
          JSON.stringify({ deviceStatus: device.status, revokeReason: device.revoke_reason }),
          JSON.stringify(op.payload),
          JSON.stringify(['RETRY_AS_IS', 'DISCARD']),
          nowIso,
          nowIso,
        );
        deps.sql.exec(
          `INSERT INTO sync_applied_ops (
             operation_id, device_id, local_seq, server_seq, op_type, payload_hash,
             outcome, conflict_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'QUARANTINED', ?, ?)`,
          op.operationId,
          device.id,
          op.localSeq,
          serverSeq,
          op.type,
          payloadHash,
          conflictId,
          nowIso,
        );
        writeOfflineAudit(
          deps.sql,
          'sync.op.quarantined',
          'sync_conflict',
          conflictId,
          actor.userId,
          { deviceId: device.id, recordedById: op.context.userId, operationId: op.operationId, opType: op.type },
          nowIso,
        );
      });
      if (racedPrior) {
        const handled = buildPriorOpResult(
          deps.sql,
          deps.transactionSync,
          racedPrior,
          op,
          payloadHash,
          device.id,
          actor.userId,
          nowIso,
        );
        results.push(handled.result);
        continue;
      }
      results.push({
        operationId: op.operationId,
        localSeq: op.localSeq,
        outcome: 'QUARANTINED',
        serverSeq: null,
        documentId: null,
        documentNumber: null,
        reasonCode: 'DEVICE_QUARANTINED',
        message: 'Device was force-revoked; operation quarantined for Owner review',
        conflictId,
        divergence: null,
      });
      continue;
    }

    try {
      if (!recordedUserRow || recordedUserRow.status !== 'ACTIVE') {
        throw new DomainError(
          'OFFLINE_USER_NOT_AUTHORIZED',
          'Recording user is inactive or does not belong to this business',
          403,
        );
      }
      const whitelisted = deps.sql
        .exec<{ ok: number }>(
          'SELECT 1 AS ok FROM offline_device_users WHERE device_id = ? AND user_id = ? LIMIT 1',
          device.id,
          op.context.userId,
        )
        .toArray()[0];
      if (!whitelisted) {
        throw new DomainError(
          'OFFLINE_USER_NOT_AUTHORIZED',
          'Recording user is not whitelisted for offline operations on this device',
          403,
        );
      }
      const opPerms = new Set<PermissionCode>(
        deps.sql
          .exec<{ permission_code: PermissionCode }>(
            'SELECT permission_code FROM role_permissions WHERE role_id = ?',
            recordedUserRow.role_id,
          )
          .toArray()
          .map((r) => r.permission_code),
      );

      let serverSeq = 0;
      const replayed = await replaySingleDomainOp(
        deps.saleCtx(),
        deps.moneyCtx(),
        opPerms,
        recordedUserRow.user_id,
        op.type,
        op.operationId,
        op.payload,
        op.clientResultDigest ?? null,
        {
          beforePostInTx: (txSql) => {
            const raced = txSql
              .exec<SyncAppliedRow>('SELECT * FROM sync_applied_ops WHERE operation_id = ? LIMIT 1', op.operationId)
              .toArray()[0];
            if (raced) {
              throw new ConcurrentPriorOpSentinel(raced);
            }
            const curDev = txSql
              .exec<{ status: OfflineDeviceStatus }>('SELECT status FROM offline_devices WHERE id = ? LIMIT 1', device.id)
              .toArray()[0];
            if (!curDev || (curDev.status !== 'ACTIVE' && curDev.status !== 'DRAINING')) {
              throw new DomainError('DEVICE_NOT_AUTHORIZED', 'Device is no longer authorized to push', 403);
            }
          },
          afterPostInTx: (txSql, info) => {
            if (op.type === 'SALE_CREATE') {
              txSql.exec(
                `UPDATE sales
                 SET origin_mode = 'OFFLINE',
                     origin_device_name = ?,
                     origin_device_code = ?,
                     device_created_at = ?
                 WHERE id = ?`,
                device.name,
                device.device_code,
                op.context.deviceCreatedAt,
                info.documentId,
              );
            }
            serverSeq = nextMetaInt(txSql, 'sync_server_seq', 1);
            txSql.exec(
              `INSERT INTO sync_applied_ops (
                 operation_id, device_id, local_seq, server_seq, op_type, payload_hash,
                 outcome, document_id, document_number, divergence_json, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, 'APPLIED', ?, ?, ?, ?)`,
              op.operationId,
              device.id,
              op.localSeq,
              serverSeq,
              op.type,
              payloadHash,
              info.documentId,
              info.documentNumber,
              info.divergence ? JSON.stringify(info.divergence) : null,
              nowIso,
            );
            writeOfflineAudit(
              txSql,
              'sync.op.applied',
              'sync_op',
              op.operationId,
              actor.userId,
              {
                deviceId: device.id,
                recordedById: recordedUserRow.user_id,
                opType: op.type,
                documentId: info.documentId,
                documentNumber: info.documentNumber,
                divergence: info.divergence,
              },
              nowIso,
            );
          },
        },
      );

      results.push({
        operationId: op.operationId,
        localSeq: op.localSeq,
        outcome: 'APPLIED',
        serverSeq,
        documentId: replayed.documentId,
        documentNumber: replayed.documentNumber,
        reasonCode: null,
        message: null,
        conflictId: null,
        divergence: replayed.divergence,
      });
    } catch (err) {
      if (err instanceof ConcurrentPriorOpSentinel) {
        const handled = buildPriorOpResult(
          deps.sql,
          deps.transactionSync,
          err.prior,
          op,
          payloadHash,
          device.id,
          actor.userId,
          nowIso,
        );
        if (handled.countsAsOpenConflict) batchConflicts += 1;
        results.push(handled.result);
        continue;
      }

      batchConflicts += 1;
      const mapped = mapDomainErrorToReason(err);
      const conflictId = generateUlid();
      const serverState = captureServerStateForConflict(deps.sql, op.type, op.payload, mapped.reasonCode);

      let racedPrior: SyncAppliedRow | null = null;
      deps.transactionSync(() => {
        const recheck = deps.sql
          .exec<SyncAppliedRow>('SELECT * FROM sync_applied_ops WHERE operation_id = ? LIMIT 1', op.operationId)
          .toArray()[0];
        if (recheck) {
          racedPrior = recheck;
          return;
        }
        const serverSeq = nextMetaInt(deps.sql, 'sync_server_seq', 1);
        deps.sql.exec(
          `INSERT INTO sync_conflicts (
             id, operation_id, device_id, device_name, device_code, op_type, document_number,
             device_created_at, business_date, recorded_by_id, recorded_by_name,
             reason_code, reason_message, local_state_json, server_state_json, payload_json,
             suggested_actions_json, status, attempts, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', 1, ?, ?)`,
          conflictId,
          op.operationId,
          device.id,
          device.name,
          device.device_code,
          op.type,
          op.documentNumber,
          op.context.deviceCreatedAt,
          op.context.businessDate,
          op.context.userId,
          recordedByName,
          mapped.reasonCode,
          mapped.message,
          op.clientResultDigest ? JSON.stringify(op.clientResultDigest) : null,
          JSON.stringify(serverState),
          JSON.stringify(op.payload),
          JSON.stringify(mapped.suggestedActions),
          nowIso,
          nowIso,
        );
        deps.sql.exec(
          `INSERT INTO sync_applied_ops (
             operation_id, device_id, local_seq, server_seq, op_type, payload_hash,
             outcome, conflict_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'CONFLICT', ?, ?)`,
          op.operationId,
          device.id,
          op.localSeq,
          serverSeq,
          op.type,
          payloadHash,
          conflictId,
          nowIso,
        );
        writeOfflineAudit(
          deps.sql,
          'sync.conflict.recorded',
          'sync_conflict',
          conflictId,
          actor.userId,
          {
            deviceId: device.id,
            recordedById: op.context.userId,
            operationId: op.operationId,
            opType: op.type,
            reasonCode: mapped.reasonCode,
          },
          nowIso,
        );
      });

      if (racedPrior) {
        const handled = buildPriorOpResult(
          deps.sql,
          deps.transactionSync,
          racedPrior,
          op,
          payloadHash,
          device.id,
          actor.userId,
          nowIso,
        );
        results.push(handled.result);
        continue;
      }

      results.push({
        operationId: op.operationId,
        localSeq: op.localSeq,
        outcome: 'CONFLICT',
        serverSeq: null,
        documentId: null,
        documentNumber: null,
        reasonCode: mapped.reasonCode,
        message: mapped.message,
        conflictId,
        divergence: null,
      });
    }
  }

  let finalStatus: OfflineDeviceStatus = device.status;
  deps.transactionSync(() => {
    const liveRow = deps.sql
      .exec<{ status: OfflineDeviceStatus }>('SELECT status FROM offline_devices WHERE id = ? LIMIT 1', device.id)
      .toArray()[0];
    const liveStatus: OfflineDeviceStatus = liveRow ? liveRow.status : device.status;
    finalStatus = liveStatus;
    const openDeviceConflicts = deps.sql
      .exec<{ c: number }>(`SELECT COUNT(*) AS c FROM sync_conflicts WHERE device_id = ? AND status = 'OPEN'`, device.id)
      .one().c;
    if (liveStatus === 'DRAINING' && queueEmpty && batchConflicts === 0 && openDeviceConflicts === 0) {
      finalStatus = 'REVOKED';
      deps.sql.exec(
        `UPDATE offline_devices
         SET status = 'REVOKED',
             revoked_at = ?,
             revoke_reason = 'Drain completed cleanly',
             last_push_at = ?,
             last_seen_at = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND status = 'DRAINING'`,
        nowIso,
        nowIso,
        nowIso,
        nowIso,
        device.id,
      );
      writeOfflineAudit(
        deps.sql,
        'offline.device.drain_completed',
        'offline_device',
        device.id,
        actor.userId,
        { name: device.name },
        nowIso,
      );
    } else {
      deps.sql.exec(
        `UPDATE offline_devices SET last_push_at = ?, last_seen_at = ? WHERE id = ?`,
        nowIso,
        nowIso,
        device.id,
      );
    }
  });

  const openConflicts = deps.sql
    .exec<{ c: number }>(`SELECT COUNT(*) AS c FROM sync_conflicts WHERE status = 'OPEN'`)
    .one().c;

  return {
    wireVersion: SYNC_WIRE_VERSION,
    serverTime: nowIso,
    deviceStatus: finalStatus,
    results,
    openConflicts,
  };
}

function parseCompositePullCursor(raw: string): { ts: string; id: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ts: '', id: '' };
  const sep = trimmed.indexOf('|');
  if (sep < 0) return { ts: trimmed, id: '\uffff' };
  return { ts: trimmed.slice(0, sep), id: trimmed.slice(sep + 1) };
}

export function pullSyncChanges(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  actorId: string,
  deviceKey: string,
  query: { cursor?: string; limit?: number },
): SyncPullResponseDto {
  requirePerm(permissions, 'offline.sync.push');
  const device = requireDeviceByKey(sql, deviceKey);
  if (device.status !== 'ACTIVE' && device.status !== 'DRAINING') {
    throw new DomainError('DEVICE_NOT_AUTHORIZED', 'Device is not authorized to pull offline changes', 403);
  }
  assertCallerAuthorizedOnDevice(sql, permissions, device.id, actorId);

  const canViewProducts = permissions.has('catalog.product.view');
  const canViewCost = permissions.has('inventory.cost.view');
  const allowedPartyRoles: string[] = [];
  if (permissions.has('party.customer.view')) allowedPartyRoles.push('CUSTOMER');
  if (permissions.has('party.supplier.view')) allowedPartyRoles.push('SUPPLIER');
  if (permissions.has('party.vendor.view')) allowedPartyRoles.push('VENDOR');

  const rawCursor = query.cursor?.trim() || '';
  const { ts: cursorTs, id: cursorId } = parseCompositePullCursor(rawCursor);
  const limit = Math.min(Math.max(query.limit ?? 200, 1), 500);
  const fetchLimit = limit + 1;
  const nowIso = new Date().toISOString();

  const prodRows = canViewProducts
    ? sql
        .exec<{
          id: string;
          sku: string | null;
          name: string;
          unit_price_minor: number;
          stock_qty_milli: number;
          unit_cost_subminor: number;
          status: string;
          version: number;
          updated_at: string;
        }>(
          `SELECT id, sku, name, unit_price_minor, stock_qty_milli, unit_cost_subminor, status, version, updated_at
           FROM products
           WHERE updated_at > ? OR (updated_at = ? AND id > ?)
           ORDER BY updated_at ASC, id ASC
           LIMIT ?`,
          cursorTs,
          cursorTs,
          cursorId,
          fetchLimit,
        )
        .toArray()
    : [];

  const partyRows =
    allowedPartyRoles.length > 0
      ? sql
          .exec<{
            id: string;
            name: string;
            phone: string | null;
            status: string;
            version: number;
            updated_at: string;
          }>(
            `SELECT DISTINCT p.id, p.name, p.phone, p.status, p.version, p.updated_at
             FROM parties p
             JOIN party_roles pr ON pr.party_id = p.id
             WHERE pr.role IN (${allowedPartyRoles.map(() => '?').join(', ')})
               AND (p.updated_at > ? OR (p.updated_at = ? AND p.id > ?))
             ORDER BY p.updated_at ASC, p.id ASC
             LIMIT ?`,
            ...allowedPartyRoles,
            cursorTs,
            cursorTs,
            cursorId,
            fetchLimit,
          )
          .toArray()
      : [];

  const combined: SyncPullChangeDto[] = [
    ...prodRows.map((p) => ({
      entity: 'PRODUCT' as const,
      id: p.id,
      kind: p.status === 'ACTIVE' ? ('UPSERT' as const) : ('ARCHIVED' as const),
      entityVersion: p.version,
      payload: {
        id: p.id,
        sku: p.sku,
        name: p.name,
        unitPriceMinor: p.unit_price_minor,
        stockQtyMilli: p.stock_qty_milli,
        unitCostSubminor: canViewCost ? p.unit_cost_subminor : null,
        status: p.status,
      },
      changedAt: p.updated_at,
    })),
    ...partyRows.map((c) => ({
      entity: 'PARTY' as const,
      id: c.id,
      kind: c.status === 'ACTIVE' ? ('UPSERT' as const) : ('ARCHIVED' as const),
      entityVersion: c.version,
      payload: {
        id: c.id,
        name: c.name,
        phone: c.phone,
        status: c.status,
      },
      changedAt: c.updated_at,
    })),
  ].sort((a, b) => a.changedAt.localeCompare(b.changedAt) || a.id.localeCompare(b.id));

  const hasMore = combined.length > limit;
  const changes = hasMore ? combined.slice(0, limit) : combined;
  const last = changes.length > 0 ? changes[changes.length - 1] : null;
  const nextCursor = last ? `${last.changedAt}|${last.id}` : rawCursor || null;

  sql.exec(
    'UPDATE offline_devices SET last_pull_at = ?, sync_cursor = ?, last_seen_at = ? WHERE id = ?',
    nowIso,
    nextCursor,
    nowIso,
    device.id,
  );

  return {
    changes,
    nextCursor,
    hasMore,
    serverTime: nowIso,
  };
}

export function getSyncStatus(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  deviceKey: string | null,
): SyncStatusDto {
  requirePerm(permissions, 'offline.device.view');
  const device = deviceKey ? requireDeviceByKey(sql, deviceKey) : findActiveWriter(sql);
  if (!device) {
    throw new DomainError('NOT_FOUND', 'No registered or active offline device found', 404);
  }
  const appliedCount = sql
    .exec<{ c: number }>(
      `SELECT COUNT(*) AS c FROM sync_applied_ops WHERE device_id = ? AND outcome = 'APPLIED'`,
      device.id,
    )
    .one().c;
  const conflictCounts = sql
    .exec<{ status: SyncConflictStatus; c: number }>(
      `SELECT status, COUNT(*) AS c FROM sync_conflicts GROUP BY status`,
    )
    .toArray();
  const cmap = new Map(conflictCounts.map((r) => [r.status, r.c]));

  return {
    wireVersion: SYNC_WIRE_VERSION,
    deviceId: device.id,
    name: device.name,
    deviceCode: device.device_code,
    status: device.status,
    lastPushAt: device.last_push_at,
    lastPullAt: device.last_pull_at,
    cursor: device.sync_cursor,
    appliedCount,
    openConflictCount: cmap.get('OPEN') ?? 0,
    resolvedConflictCount: cmap.get('RESOLVED') ?? 0,
    discardedCount: cmap.get('DISCARDED') ?? 0,
    serverTime: new Date().toISOString(),
  };
}

export function listSyncConflicts(
  sql: SqlStorage,
  permissions: ReadonlySet<PermissionCode>,
  query: { status?: string; limit?: number; cursor?: string },
): { items: SyncConflictDto[]; nextCursor: string | null } {
  requirePerm(permissions, 'offline.device.view');
  const statusFilter = (query.status ?? 'OPEN').toUpperCase();
  if (!['OPEN', 'RESOLVED', 'DISCARDED', 'ALL'].includes(statusFilter)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid conflict status filter', 400, { field: 'status' });
  }
  const cursor = query.cursor?.trim() || null;
  if (cursor && !isUlid(cursor)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid cursor ULID', 400, { field: 'cursor' });
  }
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 100);

  const clauses: string[] = [];
  const params: unknown[] = [];
  if (statusFilter !== 'ALL') {
    clauses.push('status = ?');
    params.push(statusFilter);
  }
  if (cursor) {
    clauses.push('id < ?');
    params.push(cursor);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = sql
    .exec<SyncConflictRow>(`SELECT * FROM sync_conflicts ${where} ORDER BY id DESC LIMIT ?`, ...params, limit + 1)
    .toArray();
  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  return {
    items: sliced.map(mapConflictRow),
    nextCursor: hasMore && sliced.length > 0 ? sliced[sliced.length - 1].id : null,
  };
}

const ALLOWED_SALE_PATCH_KEYS = new Set([
  'businessDate',
  'partyId',
  'sourceQuotationId',
  'lines',
  'payments',
  'discountMinor',
  'applyRounding',
  'overpaymentMode',
  'dueDate',
  'notes',
]);
const ALLOWED_RECEIPT_PATCH_KEYS = new Set([
  'businessDate',
  'customerPartyId',
  'accountCode',
  'amountMinor',
  'note',
  'saleIds',
]);

export async function resolveSyncConflict(
  deps: {
    sql: SqlStorage;
    transactionSync: <T>(fn: () => T) => T;
    saleCtx: () => SaleStoreContext;
    moneyCtx: () => MoneyStoreContext;
  },
  permissions: ReadonlySet<PermissionCode>,
  actor: OfflineActor,
  conflictId: string,
  input: { resolution: unknown; reason?: unknown; patch?: unknown },
): Promise<SyncConflictDto> {
  requirePerm(permissions, 'offline.conflict.resolve');
  if (!isUlid(conflictId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid conflict id ULID', 400, { field: 'id' });
  }
  if (
    input.resolution !== 'RETRY_AS_IS' &&
    input.resolution !== 'RETRY_WITH_PATCH' &&
    input.resolution !== 'DISCARD'
  ) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'resolution must be RETRY_AS_IS, RETRY_WITH_PATCH, or DISCARD',
      400,
      { field: 'resolution' },
    );
  }

  const conflict = deps.sql
    .exec<SyncConflictRow>('SELECT * FROM sync_conflicts WHERE id = ? LIMIT 1', conflictId)
    .toArray()[0];
  if (!conflict) {
    throw new DomainError('NOT_FOUND', 'Sync conflict not found', 404);
  }
  if (conflict.status !== 'OPEN') {
    throw new DomainError('INVALID_STATE', `Sync conflict is already ${conflict.status}`, 409);
  }

  const nowIso = new Date().toISOString();

  if (input.resolution === 'DISCARD') {
    const reason = requireNonEmptyString(input.reason, 'reason', 500, 3);
    deps.transactionSync(() => {
      const cur = deps.sql
        .exec<{ status: SyncConflictStatus }>('SELECT status FROM sync_conflicts WHERE id = ? LIMIT 1', conflict.id)
        .toArray()[0];
      if (!cur || cur.status !== 'OPEN') {
        throw new DomainError('INVALID_STATE', `Sync conflict is already ${cur?.status ?? 'RESOLVED'}`, 409);
      }
      deps.sql.exec(
        `UPDATE sync_conflicts
         SET status = 'DISCARDED',
             resolution = 'DISCARD',
             resolution_reason = ?,
             resolved_by_id = ?,
             resolved_by_name = ?,
             resolved_at = ?,
             updated_at = ?
         WHERE id = ?`,
        reason,
        actor.userId,
        actor.displayName,
        nowIso,
        nowIso,
        conflict.id,
      );
      writeOfflineAudit(
        deps.sql,
        'sync.conflict.discarded',
        'sync_conflict',
        conflict.id,
        actor.userId,
        { operationId: conflict.operation_id, reason },
        nowIso,
      );
    });
    const updated = deps.sql.exec<SyncConflictRow>('SELECT * FROM sync_conflicts WHERE id = ?', conflict.id).one();
    return mapConflictRow(updated);
  }

  // Enforce conflict-type retry guards (P0-3 & NEW-1)
  const appliedRow = deps.sql
    .exec<{ outcome: SyncOutcome }>(
      'SELECT outcome FROM sync_applied_ops WHERE operation_id = ? LIMIT 1',
      conflict.operation_id,
    )
    .toArray()[0];
  const isQuarantined = conflict.reason_code === 'DEVICE_QUARANTINED' || appliedRow?.outcome === 'QUARANTINED';
  if (isQuarantined) {
    requirePerm(permissions, 'offline.device.manage');
  }
  if (conflict.reason_code === 'PERMISSION_DENIED' || conflict.reason_code === 'PAYLOAD_MISMATCH') {
    throw new DomainError(
      'CONFLICT_RETRY_DISALLOWED',
      `Conflicts with reason ${conflict.reason_code} cannot be retried; review and DISCARD instead`,
      409,
    );
  }
  const mappedConflict = mapConflictRow(conflict);
  if (!mappedConflict.suggestedActions.includes(input.resolution)) {
    throw new DomainError(
      'CONFLICT_RETRY_DISALLOWED',
      `Resolution "${input.resolution}" is not permitted for ${conflict.reason_code} conflicts`,
      409,
    );
  }

  const { operationId: _strippedOpId, ...basePayload } = parseJsonObj(conflict.payload_json) ?? {};
  let mergedPayload: Record<string, unknown> = { ...basePayload };
  if (input.resolution === 'RETRY_WITH_PATCH') {
    if (!input.patch || typeof input.patch !== 'object' || Array.isArray(input.patch)) {
      throw new DomainError('VALIDATION_ERROR', 'patch object is required for RETRY_WITH_PATCH', 400, {
        field: 'patch',
      });
    }
    const patchObj = input.patch as Record<string, unknown>;
    assertExactKeys(
      patchObj,
      conflict.op_type === 'SALE_CREATE' ? ALLOWED_SALE_PATCH_KEYS : ALLOWED_RECEIPT_PATCH_KEYS,
    );
    mergedPayload = { ...basePayload, ...patchObj };
  }

  const resolutionReason =
    typeof input.reason === 'string' && input.reason.trim()
      ? input.reason.trim().slice(0, 500)
      : input.resolution === 'RETRY_WITH_PATCH'
        ? 'Retried with operator patch'
        : 'Retried as-is after condition resolved';

  const retryOpId = generateUlid();
  try {
    await replaySingleDomainOp(
      deps.saleCtx(),
      deps.moneyCtx(),
      permissions,
      actor.userId,
      conflict.op_type,
      retryOpId,
      mergedPayload,
      null,
      {
        beforePostInTx: (txSql) => {
          const cur = txSql
            .exec<{ status: SyncConflictStatus }>('SELECT status FROM sync_conflicts WHERE id = ? LIMIT 1', conflict.id)
            .toArray()[0];
          if (!cur || cur.status !== 'OPEN') {
            throw new DomainError('INVALID_STATE', `Sync conflict is already ${cur?.status ?? 'RESOLVED'}`, 409);
          }
        },
        afterPostInTx: (txSql, info) => {
          if (conflict.op_type === 'SALE_CREATE') {
            txSql.exec(
              `UPDATE sales
               SET origin_mode = 'OFFLINE',
                   origin_device_name = ?,
                   origin_device_code = ?,
                   device_created_at = ?
               WHERE id = ?`,
              conflict.device_name,
              conflict.device_code,
              conflict.device_created_at,
              info.documentId,
            );
          }
          txSql.exec(
            `UPDATE sync_conflicts
             SET status = 'RESOLVED',
                 resolution = ?,
                 resolution_reason = ?,
                 payload_json = ?,
                 resolved_document_id = ?,
                 resolved_document_number = ?,
                 resolved_by_id = ?,
                 resolved_by_name = ?,
                 resolved_at = ?,
                 attempts = attempts + 1,
                 updated_at = ?
             WHERE id = ? AND status = 'OPEN'`,
            input.resolution,
            resolutionReason,
            JSON.stringify(mergedPayload),
            info.documentId,
            info.documentNumber,
            actor.userId,
            actor.displayName,
            nowIso,
            nowIso,
            conflict.id,
          );
          txSql.exec(
            `UPDATE sync_applied_ops
             SET outcome = 'APPLIED',
                 document_id = ?,
                 document_number = ?
             WHERE operation_id = ?`,
            info.documentId,
            info.documentNumber,
            conflict.operation_id,
          );
          writeOfflineAudit(
            txSql,
            'sync.conflict.resolved',
            'sync_conflict',
            conflict.id,
            actor.userId,
            {
              operationId: conflict.operation_id,
              resolution: input.resolution,
              resolvedDocumentId: info.documentId,
              resolvedDocumentNumber: info.documentNumber,
            },
            nowIso,
          );
        },
      },
    );

    const updated = deps.sql.exec<SyncConflictRow>('SELECT * FROM sync_conflicts WHERE id = ?', conflict.id).one();
    return mapConflictRow(updated);
  } catch (err) {
    if (err instanceof DomainError && (err.code === 'INVALID_STATE' || err.code === 'FORBIDDEN')) {
      throw err;
    }
    const mapped = mapDomainErrorToReason(err);
    const nextReasonCode: SyncConflictReasonCode = isQuarantined ? 'DEVICE_QUARANTINED' : mapped.reasonCode;
    const nextSuggestedActions: SyncConflictResolution[] = isQuarantined
      ? ['RETRY_AS_IS', 'RETRY_WITH_PATCH', 'DISCARD']
      : mapped.suggestedActions;
    const serverState = captureServerStateForConflict(deps.sql, conflict.op_type, mergedPayload, mapped.reasonCode);
    deps.transactionSync(() => {
      deps.sql.exec(
        `UPDATE sync_conflicts
         SET attempts = attempts + 1,
             reason_code = ?,
             reason_message = ?,
             server_state_json = ?,
             suggested_actions_json = ?,
             updated_at = ?
         WHERE id = ? AND status = 'OPEN'`,
        nextReasonCode,
        mapped.message,
        JSON.stringify(serverState),
        JSON.stringify(nextSuggestedActions),
        nowIso,
        conflict.id,
      );
    });
    throw new DomainError(
      'CONFLICT_RETRY_FAILED',
      `Conflict retry failed (${mapped.reasonCode}): ${mapped.message}`,
      409,
      { reasonCode: mapped.reasonCode },
    );
  }
}
