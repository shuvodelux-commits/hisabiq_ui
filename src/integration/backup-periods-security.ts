import { ApiError } from './errors.ts';
import { requestJson } from './http.ts';

/**
 * Phase 8B-2 (MOD-022) — Strict Typed Adapters & Decoders for:
 * - Accounting Period Locks & Permission-Based Reopen (/api/v1/periods/*)
 * - Dual-Mode SHA-256 / AES-256-GCM Backups, Inspect, Restore, Reset & R2 Download (/api/v1/backup/*)
 * - Live Security Overview, Active Sessions, Password & Quick PIN (/api/v1/settings/security/*)
 */

export const MAX_BACKUP_UPLOAD_BYTES = 5 * 1024 * 1024;
const SAFE_R2_TIERS = new Set(['daily', 'weekly', 'safety']);
const SAFE_R2_FILENAME = /^[A-Za-z0-9._-]{4,80}\.json$/;
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export interface AccountingPeriodDto {
  id: string;
  lockedThroughDate: string;
  status: 'CLOSED' | 'REOPENED';
  closedById: string;
  closedByName: string | null;
  closedAt: string;
  note: string | null;
  reopenedById: string | null;
  reopenedByName: string | null;
  reopenedAt: string | null;
  reopenReason: string | null;
}

export interface PeriodListDto {
  lockedThroughDate: string | null;
  periods: AccountingPeriodDto[];
}

export interface ClosePeriodResultDto {
  lockedThroughDate: string;
  period: AccountingPeriodDto;
}

export interface ReopenPeriodResultDto {
  previousLockedThroughDate: string;
  lockedThroughDate: string | null;
}

export interface BackupRetentionPolicyDto {
  dailyDays: number;
  weeklyCount: number;
  safetyCount: number;
  skipIdleDays: boolean;
}

export interface BackupStatusDto {
  schemaVersion: number;
  backupSecretConfigured: boolean;
  r2AutoBackupEnabled: boolean;
  lockedThroughDate: string | null;
  lastWriteAt: string | null;
  lastDailyBackupAt: string | null;
  lastWeeklyBackupKey: string | null;
  sqliteSizeBytes: number;
  retentionPolicy: BackupRetentionPolicyDto;
}

export type BackupHistoryKind =
  | 'MANUAL_EXPORT'
  | 'AUTO_DAILY'
  | 'AUTO_WEEKLY'
  | 'SAFETY_PRE_RESTORE'
  | 'SAFETY_PRE_RESET'
  | 'RESTORE'
  | 'RESET';

export interface BackupHistoryRowDto {
  id: string;
  kind: BackupHistoryKind;
  r2Key: string | null;
  checksumSha256: string | null;
  encrypted: boolean;
  sizeBytes: number;
  rowCount: number;
  schemaVersion: number;
  actorId: string;
  actorName: string | null;
  note: string | null;
  createdAt: string;
}

export interface BackupExportResultDto {
  encrypted: boolean;
  checksumSha256: string;
  sizeBytes: number;
  rowCount: number;
  exportedAt: string;
  archive: unknown;
}

export interface BackupInspectResultDto {
  valid: boolean;
  encrypted: boolean;
  format: string;
  schemaVersion: number;
  tenantId: string;
  tenantMatches: boolean;
  businessName: string;
  exportedAt: string;
  checksumSha256: string;
  totalRows: number;
  tableCounts: Record<string, number>;
}

export interface BackupRestoreResultDto {
  restoredTables: number;
  restoredRows: number;
  checksumSha256: string;
  safetySnapshotKey: string | null;
}

export interface BusinessResetResultDto {
  wipedTables: number;
  preservedUsers: number;
  preservedRoles: number;
  safetySnapshotKey: string | null;
}

export interface MaintenanceRunResultDto {
  dailyBackupTaken: boolean;
  dailyBackupSkippedIdle: boolean;
  dailyR2Key: string | null;
  weeklyBackupTaken: boolean;
  weeklyR2Key: string | null;
  prunedDaily: number;
  prunedWeekly: number;
  telemetry: {
    tenantId: string;
    usageDate: string;
    monthlyInvoices: number;
    activeProducts: number;
    activeUsers: number;
    sqliteSizeBytes: number;
    storageUsedMb: number;
    dailyWriteOps: number;
    freeTierAlert: boolean;
    alertReason: string | null;
  };
}

export interface SecurityOverviewDto {
  userId: string;
  username: string;
  phone: string;
  displayName: string;
  hasPin: boolean;
  activeSessionCount: number;
  currentSessionFamilyId: string;
  isSupportSession: boolean;
  updatedAt: string;
}

export interface SecuritySessionDto {
  familyId: string;
  isCurrent: boolean;
  deviceLabel: string;
  userAgent: string | null;
  startedAt: string;
  lastActiveAt: string;
  expiresAt: string;
}

export interface SessionRevokeResultDto {
  familyId: string;
  revoked: boolean;
  revokedCurrent: boolean;
}

export interface SessionRevokeAllResultDto {
  includeCurrent: boolean;
  revokedCount: number;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function fail(msg: string): never {
  throw new ApiError('protocol', msg);
}

function asStr(v: unknown, field: string): string {
  if (typeof v !== 'string') fail(`Expected string for ${field}`);
  return v;
}

function asNullableStr(v: unknown, field: string): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') fail(`Expected string|null for ${field}`);
  return v;
}

function asNum(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`Expected number for ${field}`);
  return v;
}

function asBool(v: unknown, field: string): boolean {
  if (typeof v !== 'boolean') fail(`Expected boolean for ${field}`);
  return v;
}

function unwrapData(raw: unknown): unknown {
  if (!isObj(raw) || !('data' in raw)) fail('Missing data envelope');
  return raw.data;
}

const VALID_HISTORY_KINDS = new Set<string>([
  'MANUAL_EXPORT',
  'AUTO_DAILY',
  'AUTO_WEEKLY',
  'SAFETY_PRE_RESTORE',
  'SAFETY_PRE_RESET',
  'RESTORE',
  'RESET',
]);

function decodePeriodRow(row: unknown): AccountingPeriodDto {
  if (!isObj(row)) fail('Invalid accounting period row');
  const status = asStr(row.status, 'period.status');
  if (status !== 'CLOSED' && status !== 'REOPENED') fail(`Invalid period status: ${status}`);
  return {
    id: asStr(row.id, 'period.id'),
    lockedThroughDate: asStr(row.lockedThroughDate, 'period.lockedThroughDate'),
    status,
    closedById: asStr(row.closedById, 'period.closedById'),
    closedByName: asNullableStr(row.closedByName, 'period.closedByName'),
    closedAt: asStr(row.closedAt, 'period.closedAt'),
    note: asNullableStr(row.note, 'period.note'),
    reopenedById: asNullableStr(row.reopenedById, 'period.reopenedById'),
    reopenedByName: asNullableStr(row.reopenedByName, 'period.reopenedByName'),
    reopenedAt: asNullableStr(row.reopenedAt, 'period.reopenedAt'),
    reopenReason: asNullableStr(row.reopenReason, 'period.reopenReason'),
  };
}

export function decodePeriodList(raw: unknown): PeriodListDto {
  const d = unwrapData(raw);
  if (!isObj(d) || !Array.isArray(d.periods)) fail('Invalid period list response');
  return {
    lockedThroughDate: asNullableStr(d.lockedThroughDate, 'lockedThroughDate'),
    periods: d.periods.map(decodePeriodRow),
  };
}

export function decodeClosePeriod(raw: unknown): ClosePeriodResultDto {
  const d = unwrapData(raw);
  if (!isObj(d)) fail('Invalid close period response');
  return {
    lockedThroughDate: asStr(d.lockedThroughDate, 'lockedThroughDate'),
    period: decodePeriodRow(d.period),
  };
}

export function decodeReopenPeriod(raw: unknown): ReopenPeriodResultDto {
  const d = unwrapData(raw);
  if (!isObj(d)) fail('Invalid reopen period response');
  return {
    previousLockedThroughDate: asStr(d.previousLockedThroughDate, 'previousLockedThroughDate'),
    lockedThroughDate: asNullableStr(d.lockedThroughDate, 'lockedThroughDate'),
  };
}

export function decodeBackupStatus(raw: unknown): BackupStatusDto {
  const d = unwrapData(raw);
  if (!isObj(d) || !isObj(d.retentionPolicy)) fail('Invalid backup status response');
  const rp = d.retentionPolicy;
  return {
    schemaVersion: asNum(d.schemaVersion, 'schemaVersion'),
    backupSecretConfigured: asBool(d.backupSecretConfigured, 'backupSecretConfigured'),
    r2AutoBackupEnabled: asBool(d.r2AutoBackupEnabled, 'r2AutoBackupEnabled'),
    lockedThroughDate: asNullableStr(d.lockedThroughDate, 'lockedThroughDate'),
    lastWriteAt: asNullableStr(d.lastWriteAt, 'lastWriteAt'),
    lastDailyBackupAt: asNullableStr(d.lastDailyBackupAt, 'lastDailyBackupAt'),
    lastWeeklyBackupKey: asNullableStr(d.lastWeeklyBackupKey, 'lastWeeklyBackupKey'),
    sqliteSizeBytes: asNum(d.sqliteSizeBytes, 'sqliteSizeBytes'),
    retentionPolicy: {
      dailyDays: asNum(rp.dailyDays, 'retentionPolicy.dailyDays'),
      weeklyCount: asNum(rp.weeklyCount, 'retentionPolicy.weeklyCount'),
      safetyCount: asNum(rp.safetyCount, 'retentionPolicy.safetyCount'),
      skipIdleDays: asBool(rp.skipIdleDays, 'retentionPolicy.skipIdleDays'),
    },
  };
}

export function decodeBackupHistory(raw: unknown): BackupHistoryRowDto[] {
  const d = unwrapData(raw);
  if (!Array.isArray(d)) fail('Invalid backup history response');
  return d.map((row) => {
    if (!isObj(row)) fail('Invalid backup history row');
    const kind = asStr(row.kind, 'history.kind');
    if (!VALID_HISTORY_KINDS.has(kind)) fail(`Invalid backup history kind: ${kind}`);
    return {
      id: asStr(row.id, 'history.id'),
      kind: kind as BackupHistoryKind,
      r2Key: asNullableStr(row.r2Key, 'history.r2Key'),
      checksumSha256: asNullableStr(row.checksumSha256, 'history.checksumSha256'),
      encrypted: asBool(row.encrypted, 'history.encrypted'),
      sizeBytes: asNum(row.sizeBytes, 'history.sizeBytes'),
      rowCount: asNum(row.rowCount, 'history.rowCount'),
      schemaVersion: asNum(row.schemaVersion, 'history.schemaVersion'),
      actorId: asStr(row.actorId, 'history.actorId'),
      actorName: asNullableStr(row.actorName, 'history.actorName'),
      note: asNullableStr(row.note, 'history.note'),
      createdAt: asStr(row.createdAt, 'history.createdAt'),
    };
  });
}

export function decodeBackupSecretResult(raw: unknown): { configured: boolean } {
  const d = unwrapData(raw);
  if (!isObj(d)) fail('Invalid backup secret response');
  return { configured: asBool(d.configured, 'configured') };
}

export function decodeBackupExport(raw: unknown): BackupExportResultDto {
  const d = unwrapData(raw);
  if (!isObj(d) || !('archive' in d) || !isObj(d.archive)) fail('Invalid backup export response');
  return {
    encrypted: asBool(d.encrypted, 'encrypted'),
    checksumSha256: asStr(d.checksumSha256, 'checksumSha256'),
    sizeBytes: asNum(d.sizeBytes, 'sizeBytes'),
    rowCount: asNum(d.rowCount, 'rowCount'),
    exportedAt: asStr(d.exportedAt, 'exportedAt'),
    archive: d.archive,
  };
}

export function decodeBackupInspect(raw: unknown): BackupInspectResultDto {
  const d = unwrapData(raw);
  if (!isObj(d) || !isObj(d.tableCounts)) fail('Invalid backup inspect response');
  const tableCounts: Record<string, number> = {};
  for (const [k, v] of Object.entries(d.tableCounts)) {
    tableCounts[k] = asNum(v, `tableCounts.${k}`);
  }
  return {
    valid: asBool(d.valid, 'valid'),
    encrypted: asBool(d.encrypted, 'encrypted'),
    format: asStr(d.format, 'format'),
    schemaVersion: asNum(d.schemaVersion, 'schemaVersion'),
    tenantId: asStr(d.tenantId, 'tenantId'),
    tenantMatches: asBool(d.tenantMatches, 'tenantMatches'),
    businessName: asStr(d.businessName, 'businessName'),
    exportedAt: asStr(d.exportedAt, 'exportedAt'),
    checksumSha256: asStr(d.checksumSha256, 'checksumSha256'),
    totalRows: asNum(d.totalRows, 'totalRows'),
    tableCounts,
  };
}

export function decodeBackupRestore(raw: unknown): BackupRestoreResultDto {
  const d = unwrapData(raw);
  if (!isObj(d)) fail('Invalid backup restore response');
  return {
    restoredTables: asNum(d.restoredTables, 'restoredTables'),
    restoredRows: asNum(d.restoredRows, 'restoredRows'),
    checksumSha256: asStr(d.checksumSha256, 'checksumSha256'),
    safetySnapshotKey: asNullableStr(d.safetySnapshotKey, 'safetySnapshotKey'),
  };
}

export function decodeBusinessReset(raw: unknown): BusinessResetResultDto {
  const d = unwrapData(raw);
  if (!isObj(d)) fail('Invalid business reset response');
  return {
    wipedTables: asNum(d.wipedTables, 'wipedTables'),
    preservedUsers: asNum(d.preservedUsers, 'preservedUsers'),
    preservedRoles: asNum(d.preservedRoles, 'preservedRoles'),
    safetySnapshotKey: asNullableStr(d.safetySnapshotKey, 'safetySnapshotKey'),
  };
}

export function decodeMaintenanceRun(raw: unknown): MaintenanceRunResultDto {
  const d = unwrapData(raw);
  if (!isObj(d) || !isObj(d.telemetry)) fail('Invalid maintenance run response');
  const t = d.telemetry;
  return {
    dailyBackupTaken: asBool(d.dailyBackupTaken, 'dailyBackupTaken'),
    dailyBackupSkippedIdle: asBool(d.dailyBackupSkippedIdle, 'dailyBackupSkippedIdle'),
    dailyR2Key: asNullableStr(d.dailyR2Key, 'dailyR2Key'),
    weeklyBackupTaken: asBool(d.weeklyBackupTaken, 'weeklyBackupTaken'),
    weeklyR2Key: asNullableStr(d.weeklyR2Key, 'weeklyR2Key'),
    prunedDaily: asNum(d.prunedDaily, 'prunedDaily'),
    prunedWeekly: asNum(d.prunedWeekly, 'prunedWeekly'),
    telemetry: {
      tenantId: asStr(t.tenantId, 'telemetry.tenantId'),
      usageDate: asStr(t.usageDate, 'telemetry.usageDate'),
      monthlyInvoices: asNum(t.monthlyInvoices, 'telemetry.monthlyInvoices'),
      activeProducts: asNum(t.activeProducts, 'telemetry.activeProducts'),
      activeUsers: asNum(t.activeUsers, 'telemetry.activeUsers'),
      sqliteSizeBytes: asNum(t.sqliteSizeBytes, 'telemetry.sqliteSizeBytes'),
      storageUsedMb: asNum(t.storageUsedMb, 'telemetry.storageUsedMb'),
      dailyWriteOps: asNum(t.dailyWriteOps, 'telemetry.dailyWriteOps'),
      freeTierAlert: asBool(t.freeTierAlert, 'telemetry.freeTierAlert'),
      alertReason: asNullableStr(t.alertReason, 'telemetry.alertReason'),
    },
  };
}

export function decodeSecurityOverview(raw: unknown): SecurityOverviewDto {
  const d = unwrapData(raw);
  if (!isObj(d)) fail('Invalid security overview response');
  return {
    userId: asStr(d.userId, 'userId'),
    username: asStr(d.username, 'username'),
    phone: asStr(d.phone, 'phone'),
    displayName: asStr(d.displayName, 'displayName'),
    hasPin: asBool(d.hasPin, 'hasPin'),
    activeSessionCount: asNum(d.activeSessionCount, 'activeSessionCount'),
    currentSessionFamilyId: asStr(d.currentSessionFamilyId, 'currentSessionFamilyId'),
    isSupportSession: asBool(d.isSupportSession, 'isSupportSession'),
    updatedAt: asStr(d.updatedAt, 'updatedAt'),
  };
}

export function decodeSecuritySessions(raw: unknown): SecuritySessionDto[] {
  const d = unwrapData(raw);
  if (!Array.isArray(d)) fail('Invalid security sessions response');
  return d.map((row) => {
    if (!isObj(row)) fail('Invalid session row');
    return {
      familyId: asStr(row.familyId, 'session.familyId'),
      isCurrent: asBool(row.isCurrent, 'session.isCurrent'),
      deviceLabel: asStr(row.deviceLabel, 'session.deviceLabel'),
      userAgent: asNullableStr(row.userAgent, 'session.userAgent'),
      startedAt: asStr(row.startedAt, 'session.startedAt'),
      lastActiveAt: asStr(row.lastActiveAt, 'session.lastActiveAt'),
      expiresAt: asStr(row.expiresAt, 'session.expiresAt'),
    };
  });
}

export function decodeSessionRevoke(raw: unknown): SessionRevokeResultDto {
  const d = unwrapData(raw);
  if (!isObj(d)) fail('Invalid session revoke response');
  return {
    familyId: asStr(d.familyId, 'familyId'),
    revoked: asBool(d.revoked, 'revoked'),
    revokedCurrent: asBool(d.revokedCurrent, 'revokedCurrent'),
  };
}

export function decodeSessionRevokeAll(raw: unknown): SessionRevokeAllResultDto {
  const d = unwrapData(raw);
  if (!isObj(d)) fail('Invalid session revoke-all response');
  return {
    includeCurrent: asBool(d.includeCurrent, 'includeCurrent'),
    revokedCount: asNum(d.revokedCount, 'revokedCount'),
  };
}

export function decodePasswordUpdate(raw: unknown): { updated: boolean; otherSessionsRevoked: boolean } {
  const d = unwrapData(raw);
  if (!isObj(d)) fail('Invalid password update response');
  return {
    updated: asBool(d.updated, 'updated'),
    otherSessionsRevoked: asBool(d.otherSessionsRevoked, 'otherSessionsRevoked'),
  };
}

export function decodePinUpdate(raw: unknown): { hasPin: boolean } {
  const d = unwrapData(raw);
  if (!isObj(d)) fail('Invalid PIN update response');
  return { hasPin: asBool(d.hasPin, 'hasPin') };
}

/**
 * Safely parses `backups/{tenantId}/{tier}/{name}` into `{ tier, name }` for self-serve R2 download.
 */
export function parseR2BackupKey(r2Key: string | null): { tier: string; name: string } | null {
  if (!r2Key) return null;
  const parts = r2Key.split('/');
  if (parts.length !== 4 || parts[0] !== 'backups') return null;
  const [, tenantId, tier, name] = parts;
  if (!ULID_RE.test(tenantId)) return null;
  if (!SAFE_R2_TIERS.has(tier) || !SAFE_R2_FILENAME.test(name) || name.includes('..')) return null;
  return { tier, name };
}

// ============================================================================
// Live API Clients
// ============================================================================

export function fetchPeriods(accessToken: string): Promise<PeriodListDto> {
  return requestJson({ method: 'GET', path: '/api/v1/periods', accessToken }, decodePeriodList);
}

export function closeAccountingPeriod(
  accessToken: string,
  input: { lockedThroughDate: string; note?: string | null },
): Promise<ClosePeriodResultDto> {
  const body: Record<string, unknown> = { lockedThroughDate: input.lockedThroughDate };
  if (input.note && input.note.trim()) body.note = input.note.trim();
  return requestJson({ method: 'POST', path: '/api/v1/periods/close', accessToken, body }, decodeClosePeriod);
}

export function reopenAccountingPeriod(
  accessToken: string,
  input: { reason: string; newLockedThroughDate?: string | null },
): Promise<ReopenPeriodResultDto> {
  const body: Record<string, unknown> = { reason: input.reason.trim() };
  if (input.newLockedThroughDate && input.newLockedThroughDate.trim()) {
    body.newLockedThroughDate = input.newLockedThroughDate.trim();
  }
  return requestJson({ method: 'POST', path: '/api/v1/periods/reopen', accessToken, body }, decodeReopenPeriod);
}

export function fetchBackupStatus(accessToken: string): Promise<BackupStatusDto> {
  return requestJson({ method: 'GET', path: '/api/v1/backup/status', accessToken }, decodeBackupStatus);
}

export function fetchBackupHistory(accessToken: string, limit = 50): Promise<BackupHistoryRowDto[]> {
  return requestJson(
    { method: 'GET', path: `/api/v1/backup/history?limit=${limit}`, accessToken },
    decodeBackupHistory,
  );
}

export function updateBackupSecret(
  accessToken: string,
  input: { currentPassword: string; currentSecret?: string; newSecret: string },
): Promise<{ configured: boolean }> {
  const body: Record<string, unknown> = {
    currentPassword: input.currentPassword,
    newSecret: input.newSecret,
  };
  if (input.currentSecret !== undefined && input.currentSecret.length > 0) {
    body.currentSecret = input.currentSecret;
  }
  return requestJson({ method: 'POST', path: '/api/v1/backup/secret', accessToken, body }, decodeBackupSecretResult);
}

export function exportTenantBackup(
  accessToken: string,
  input?: { passphrase?: string; note?: string },
): Promise<BackupExportResultDto> {
  const body: Record<string, unknown> = {};
  if (input?.passphrase && input.passphrase.length > 0) body.passphrase = input.passphrase;
  if (input?.note && input.note.trim().length > 0) body.note = input.note.trim();
  return requestJson({ method: 'POST', path: '/api/v1/backup/export', accessToken, body }, decodeBackupExport);
}

export function inspectTenantBackup(
  accessToken: string,
  input: { archive: unknown; passphrase?: string },
): Promise<BackupInspectResultDto> {
  const body: Record<string, unknown> = { archive: input.archive };
  if (input.passphrase && input.passphrase.length > 0) body.passphrase = input.passphrase;
  return requestJson({ method: 'POST', path: '/api/v1/backup/inspect', accessToken, body }, decodeBackupInspect);
}

export function restoreTenantBackup(
  accessToken: string,
  input: {
    archive: unknown;
    passphrase?: string;
    currentPassword?: string;
    confirmationPhrase: string;
    note?: string;
  },
): Promise<BackupRestoreResultDto> {
  const body: Record<string, unknown> = {
    archive: input.archive,
    confirmationPhrase: input.confirmationPhrase,
  };
  if (input.passphrase && input.passphrase.length > 0) body.passphrase = input.passphrase;
  if (input.currentPassword !== undefined && input.currentPassword.length > 0) {
    body.currentPassword = input.currentPassword;
  }
  if (input.note && input.note.trim().length > 0) body.note = input.note.trim();
  return requestJson({ method: 'POST', path: '/api/v1/backup/restore', accessToken, body }, decodeBackupRestore);
}

export function resetTenantBusiness(
  accessToken: string,
  input: { currentPassword?: string; confirmationPhrase: string; note?: string },
): Promise<BusinessResetResultDto> {
  const body: Record<string, unknown> = { confirmationPhrase: input.confirmationPhrase };
  if (input.currentPassword !== undefined && input.currentPassword.length > 0) {
    body.currentPassword = input.currentPassword;
  }
  if (input.note && input.note.trim().length > 0) body.note = input.note.trim();
  return requestJson({ method: 'POST', path: '/api/v1/backup/reset', accessToken, body }, decodeBusinessReset);
}

export function runBackupMaintenance(
  accessToken: string,
  input?: { force?: boolean },
): Promise<MaintenanceRunResultDto> {
  return requestJson(
    { method: 'POST', path: '/api/v1/backup/maintenance/run', accessToken, body: { force: Boolean(input?.force) } },
    decodeMaintenanceRun,
  );
}

export async function downloadR2BackupSnapshot(
  accessToken: string,
  r2Key: string,
): Promise<{ filename: string; text: string }> {
  if (!accessToken || /\s/.test(accessToken)) {
    throw new ApiError('protocol', 'Missing or invalid access token');
  }
  const parsed = parseR2BackupKey(r2Key);
  if (!parsed) throw new ApiError('protocol', 'Invalid R2 backup path');
  const origin =
    typeof globalThis !== 'undefined' &&
    typeof (globalThis as { location?: { origin?: string } }).location?.origin === 'string' &&
    (globalThis as { location?: { origin?: string } }).location!.origin !== 'null'
      ? (globalThis as { location?: { origin?: string } }).location!.origin!
      : null;
  if (!origin) {
    throw new ApiError('protocol', 'Missing browser origin for same-origin R2 backup download');
  }
  const url = new URL(`/api/v1/backup/r2/${parsed.tier}/${parsed.name}`, origin);
  if (url.origin !== origin) {
    throw new ApiError('protocol', 'Cross-origin R2 backup download blocked');
  }
  let response: Response;
  try {
    response = await fetch(url.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      redirect: 'error',
      credentials: 'omit',
    });
  } catch {
    throw new ApiError('network', 'Network request failed');
  }
  if (!response.ok) {
    let code: string | undefined;
    let message = `Failed to download backup snapshot (${response.status})`;
    let traceId: string | undefined;
    let details: Record<string, string> | undefined;
    try {
      const payload = (await response.json()) as unknown;
      if (isObj(payload) && isObj(payload.error)) {
        const errObj = payload.error;
        if (typeof errObj.code === 'string' && errObj.code) code = errObj.code;
        if (typeof errObj.message === 'string' && errObj.message) message = errObj.message;
        if (typeof errObj.traceId === 'string' && errObj.traceId) traceId = errObj.traceId;
        if (isObj(errObj.details)) {
          const parsedDetails: Record<string, string> = {};
          for (const [k, v] of Object.entries(errObj.details)) {
            if (typeof v === 'string') parsedDetails[k] = v;
          }
          if (Object.keys(parsedDetails).length > 0) details = parsedDetails;
        }
      }
    } catch {
      // Fall back to generic HTTP error message when error body is not JSON.
    }
    throw new ApiError('http', message, {
      status: response.status,
      code,
      details,
      traceId,
    });
  }
  const text = await response.text();
  return { filename: parsed.name, text };
}

export function fetchSecurityOverview(accessToken: string): Promise<SecurityOverviewDto> {
  return requestJson({ method: 'GET', path: '/api/v1/settings/security', accessToken }, decodeSecurityOverview);
}

export function fetchSecuritySessions(accessToken: string): Promise<SecuritySessionDto[]> {
  return requestJson({ method: 'GET', path: '/api/v1/settings/security/sessions', accessToken }, decodeSecuritySessions);
}

export function revokeSecuritySession(accessToken: string, familyId: string): Promise<SessionRevokeResultDto> {
  if (!ULID_RE.test(familyId)) {
    return Promise.reject(new ApiError('protocol', 'Invalid session familyId'));
  }
  return requestJson(
    { method: 'POST', path: `/api/v1/settings/security/sessions/${familyId}/revoke`, accessToken },
    decodeSessionRevoke,
  );
}

export function revokeAllSecuritySessions(
  accessToken: string,
  includeCurrent = false,
): Promise<SessionRevokeAllResultDto> {
  return requestJson(
    {
      method: 'POST',
      path: '/api/v1/settings/security/sessions/revoke-all',
      accessToken,
      body: { includeCurrent },
    },
    decodeSessionRevokeAll,
  );
}

export function changeSecurityPassword(
  accessToken: string,
  input: { currentPassword: string; newPassword: string },
): Promise<{ updated: boolean; otherSessionsRevoked: boolean }> {
  return requestJson(
    {
      method: 'POST',
      path: '/api/v1/settings/security/password',
      accessToken,
      body: { currentPassword: input.currentPassword, newPassword: input.newPassword },
    },
    decodePasswordUpdate,
  );
}

export function updateSecurityPin(
  accessToken: string,
  input: { currentPin?: string; currentPassword?: string; newPin: string },
): Promise<{ hasPin: boolean }> {
  const body: Record<string, unknown> = { newPin: input.newPin };
  if (input.currentPin && input.currentPin.length > 0) body.currentPin = input.currentPin;
  if (input.currentPassword && input.currentPassword.length > 0) body.currentPassword = input.currentPassword;
  return requestJson({ method: 'POST', path: '/api/v1/settings/security/pin', accessToken, body }, decodePinUpdate);
}
