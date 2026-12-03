import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../src/integration/errors.ts';
import {
  changeSecurityPassword,
  closeAccountingPeriod,
  decodeBackupExport,
  decodeBackupHistory,
  decodeBackupInspect,
  decodeBackupRestore,
  decodeBackupSecretResult,
  decodeBackupStatus,
  decodeBusinessReset,
  decodeClosePeriod,
  decodeMaintenanceRun,
  decodePasswordUpdate,
  decodePeriodList,
  decodePinUpdate,
  decodeReopenPeriod,
  decodeSecurityOverview,
  decodeSecuritySessions,
  decodeSessionRevoke,
  decodeSessionRevokeAll,
  downloadR2BackupSnapshot,
  parseR2BackupKey,
  reopenAccountingPeriod,
  revokeSecuritySession,
  updateSecurityPin,
} from '../src/integration/backup-periods-security.ts';
import { decodeSaasUsageTelemetry } from '../src/integration/saas-control.ts';

test('Phase 8B-2: strict MOD-022 Period decoders validate canonical shapes & reject malformed data', () => {
  const list = decodePeriodList({
    data: {
      lockedThroughDate: '2026-10-31',
      periods: [
        {
          id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          lockedThroughDate: '2026-10-31',
          status: 'CLOSED',
          closedById: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
          closedByName: 'Shop Owner',
          closedAt: '2026-11-01T00:00:00.000Z',
          note: 'Monthly close',
          reopenedById: null,
          reopenedByName: null,
          reopenedAt: null,
          reopenReason: null,
        },
      ],
    },
  });
  assert.equal(list.lockedThroughDate, '2026-10-31');
  assert.equal(list.periods.length, 1);
  assert.equal(list.periods[0].status, 'CLOSED');

  const closed = decodeClosePeriod({
    data: {
      lockedThroughDate: '2026-11-30',
      period: { ...list.periods[0], lockedThroughDate: '2026-11-30' },
    },
  });
  assert.equal(closed.lockedThroughDate, '2026-11-30');

  const reopened = decodeReopenPeriod({
    data: { previousLockedThroughDate: '2026-11-30', lockedThroughDate: '2026-10-31' },
  });
  assert.equal(reopened.previousLockedThroughDate, '2026-11-30');
  assert.equal(reopened.lockedThroughDate, '2026-10-31');

  assert.throws(() =>
    decodePeriodList({
      data: { lockedThroughDate: null, periods: [{ ...list.periods[0], status: 'BOGUS' }] },
    }),
  );
  assert.throws(() => decodeClosePeriod({ wrong: true }));
});

test('Phase 8B-2: strict MOD-022 Backup, Inspect, Restore, Reset, Maintenance & R2 Key parser', () => {
  const status = decodeBackupStatus({
    data: {
      schemaVersion: 10,
      backupSecretConfigured: true,
      r2AutoBackupEnabled: true,
      lockedThroughDate: '2026-10-31',
      lastWriteAt: '2026-11-01T10:00:00.000Z',
      lastDailyBackupAt: '2026-11-01T02:00:00.000Z',
      lastWeeklyBackupKey: '2026-W44',
      sqliteSizeBytes: 65536,
      retentionPolicy: { dailyDays: 7, weeklyCount: 4, safetyCount: 3, skipIdleDays: true },
    },
  });
  assert.equal(status.schemaVersion, 10);
  assert.equal(status.retentionPolicy.dailyDays, 7);

  const hist = decodeBackupHistory({
    data: [
      {
        id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        kind: 'AUTO_DAILY',
        r2Key: 'backups/01ARZ3NDEKTSV4RRFFQ69G5FAV/daily/2026-11-01.json',
        checksumSha256: 'abc123',
        encrypted: false,
        sizeBytes: 4096,
        rowCount: 42,
        schemaVersion: 10,
        actorId: 'SYSTEM_ALARM',
        actorName: 'Nightly R2 Auto-Backup',
        note: 'Rolling 7-day snapshot',
        createdAt: '2026-11-01T02:00:00.000Z',
      },
    ],
  });
  assert.equal(hist.length, 1);
  assert.equal(hist[0].kind, 'AUTO_DAILY');

  assert.deepEqual(parseR2BackupKey(hist[0].r2Key), { tier: 'daily', name: '2026-11-01.json' });
  assert.equal(parseR2BackupKey('backups/01ARZ3NDEKTSV4RRFFQ69G5FAV/daily/..evil.json'), null);
  assert.equal(parseR2BackupKey('backups/not-ulid/daily/2026-11-01.json'), null);
  assert.equal(parseR2BackupKey('backups/01ARZ3NDEKTSV4RRFFQ69G5FAV/unknown/2026-11-01.json'), null);
  assert.equal(parseR2BackupKey(null), null);

  assert.equal(decodeBackupSecretResult({ data: { configured: true } }).configured, true);

  const exp = decodeBackupExport({
    data: {
      encrypted: true,
      checksumSha256: 'deadbeef',
      sizeBytes: 1024,
      rowCount: 15,
      exportedAt: '2026-11-01T00:00:00.000Z',
      archive: { format: 'hisabiq-encrypted-backup', version: 1 },
    },
  });
  assert.equal(exp.encrypted, true);

  const insp = decodeBackupInspect({
    data: {
      valid: true,
      encrypted: false,
      format: 'hisabiq-tenant-backup',
      schemaVersion: 10,
      tenantId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      tenantMatches: true,
      businessName: 'Dhaka Traders',
      exportedAt: '2026-11-01T00:00:00.000Z',
      checksumSha256: 'deadbeef',
      totalRows: 55,
      tableCounts: { products: 5, sales: 10 },
    },
  });
  assert.equal(insp.tableCounts.products, 5);

  const restored = decodeBackupRestore({
    data: {
      restoredTables: 12,
      restoredRows: 55,
      checksumSha256: 'deadbeef',
      safetySnapshotKey: 'backups/01ARZ3NDEKTSV4RRFFQ69G5FAV/safety/2026-11-01.json',
    },
  });
  assert.equal(restored.restoredRows, 55);

  const reset = decodeBusinessReset({
    data: {
      wipedTables: 35,
      preservedUsers: 3,
      preservedRoles: 7,
      safetySnapshotKey: 'backups/01ARZ3NDEKTSV4RRFFQ69G5FAV/safety/2026-11-01.json',
    },
  });
  assert.equal(reset.preservedUsers, 3);

  const maint = decodeMaintenanceRun({
    data: {
      dailyBackupTaken: true,
      dailyBackupSkippedIdle: false,
      dailyR2Key: 'backups/01ARZ3NDEKTSV4RRFFQ69G5FAV/daily/2026-11-01.json',
      weeklyBackupTaken: true,
      weeklyR2Key: 'backups/01ARZ3NDEKTSV4RRFFQ69G5FAV/weekly/2026-W44.json',
      prunedDaily: 1,
      prunedWeekly: 0,
      telemetry: {
        tenantId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        usageDate: '2026-11-01',
        monthlyInvoices: 12,
        activeProducts: 25,
        activeUsers: 3,
        sqliteSizeBytes: 65536,
        storageUsedMb: 0.06,
        dailyWriteOps: 150,
        freeTierAlert: false,
        alertReason: null,
      },
    },
  });
  assert.equal(maint.telemetry.activeProducts, 25);

  assert.throws(() => decodeBackupHistory({ data: [{ kind: 'HACKED' }] }));
  assert.throws(() => decodeBackupExport({ data: { encrypted: false } }));
});

test('Phase 8B-2: strict MOD-022 Security & SaaS usageTelemetry decoders + negative bounds', () => {
  const ov = decodeSecurityOverview({
    data: {
      userId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      username: '01711111111',
      phone: '01711111111',
      displayName: 'Shop Owner',
      hasPin: true,
      activeSessionCount: 2,
      currentSessionFamilyId: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
      isSupportSession: false,
      updatedAt: '2026-11-01T00:00:00.000Z',
    },
  });
  assert.equal(ov.hasPin, true);

  const sessions = decodeSecuritySessions({
    data: [
      {
        familyId: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
        isCurrent: true,
        deviceLabel: 'Chrome on Windows',
        userAgent: 'Mozilla/5.0 Chrome/126.0',
        startedAt: '2026-11-01T00:00:00.000Z',
        lastActiveAt: '2026-11-01T01:00:00.000Z',
        expiresAt: '2026-12-01T00:00:00.000Z',
      },
    ],
  });
  assert.equal(sessions[0].deviceLabel, 'Chrome on Windows');

  assert.equal(
    decodeSessionRevoke({ data: { familyId: '01ARZ3NDEKTSV4RRFFQ69G5FAW', revoked: true, revokedCurrent: false } }).revoked,
    true,
  );
  assert.equal(decodeSessionRevokeAll({ data: { includeCurrent: false, revokedCount: 2 } }).revokedCount, 2);
  assert.equal(decodePasswordUpdate({ data: { updated: true, otherSessionsRevoked: true } }).otherSessionsRevoked, true);
  assert.equal(decodePinUpdate({ data: { hasPin: true } }).hasPin, true);

  const tel = decodeSaasUsageTelemetry([
    {
      usage_date: '2026-12-02',
      monthly_invoices: 18,
      active_products: 40,
      active_users: 4,
      sqlite_size_bytes: 131072,
      storage_used_mb: 0.13,
      daily_write_ops: 60000,
      free_tier_alert: 1,
      alert_reason: 'Daily write ops exceeded 50% of Workers Free cap',
      updated_at: '2026-12-02T02:00:00.000Z',
    },
  ]);
  assert.equal(tel.length, 1);
  assert.equal(tel[0].freeTierAlert, true);
  assert.equal(tel[0].dailyWriteOps, 60000);
  assert.deepEqual(decodeSaasUsageTelemetry(undefined), []);
  assert.deepEqual(decodeSaasUsageTelemetry(null), []);

  // Negative telemetry checks: non-array, string "0" boolean coercion, invalid numeric field
  assert.throws(() => decodeSaasUsageTelemetry({ notArray: true }), ApiError);
  assert.throws(
    () =>
      decodeSaasUsageTelemetry([
        { usage_date: '2026-12-02', free_tier_alert: '0' },
      ]),
    ApiError,
  );
  assert.throws(
    () =>
      decodeSaasUsageTelemetry([
        { usage_date: '2026-12-02', daily_write_ops: 'not-a-number' },
      ]),
    ApiError,
  );
});

test('Phase 8B-2: HTTP adapters validate ULIDs, tokens, origins & parse structured R2 errors', async () => {
  const originalFetch = globalThis.fetch;
  const originalLocation = (globalThis as { location?: unknown }).location;
  const calls: Array<{ url: string; method: string; body: string | null }> = [];

  try {
    // Missing origin fails closed for R2 download
    Object.defineProperty(globalThis, 'location', { value: undefined, configurable: true, writable: true });
    await assert.rejects(
      () => downloadR2BackupSnapshot('valid.jwt.token', 'backups/01ARZ3NDEKTSV4RRFFQ69G5FAV/daily/2026-11-01.json'),
      (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
    );

    // Invalid token / traversal R2 key fail closed before fetch
    Object.defineProperty(globalThis, 'location', {
      value: { origin: 'https://app.hisabiq.test' },
      configurable: true,
      writable: true,
    });
    await assert.rejects(
      () => downloadR2BackupSnapshot('bad token with space', 'backups/01ARZ3NDEKTSV4RRFFQ69G5FAV/daily/2026-11-01.json'),
      (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
    );
    await assert.rejects(
      () => downloadR2BackupSnapshot('valid.jwt.token', 'backups/01ARZ3NDEKTSV4RRFFQ69G5FAV/daily/../secret.json'),
      (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
    );

    // revokeSecuritySession rejects non-ULID familyId before hitting network
    await assert.rejects(
      () => revokeSecuritySession('valid.jwt.token', '../etc/passwd'),
      (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
    );

    // Stub fetch for structured R2 error envelope & happy path + mutating adapter payloads
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : null;
      calls.push({ url, method, body });

      if (url.endsWith('/api/v1/backup/r2/daily/missing.json')) {
        return new Response(
          JSON.stringify({
            error: {
              code: 'BACKUP_NOT_FOUND',
              message: 'Backup snapshot not found in R2',
              traceId: 'trace-r2-404',
            },
          }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/backup/r2/daily/2026-11-01.json')) {
        return new Response('{"format":"hisabiq-tenant-backup"}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/v1/periods/close')) {
        return new Response(
          JSON.stringify({
            data: {
              lockedThroughDate: '2026-10-31',
              period: {
                id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
                lockedThroughDate: '2026-10-31',
                status: 'CLOSED',
                closedById: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
                closedByName: 'Owner',
                closedAt: '2026-11-01T00:00:00.000Z',
                note: 'Oct close',
                reopenedById: null,
                reopenedByName: null,
                reopenedAt: null,
                reopenReason: null,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/periods/reopen')) {
        return new Response(
          JSON.stringify({ data: { previousLockedThroughDate: '2026-10-31', lockedThroughDate: null } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/settings/security/password')) {
        return new Response(
          JSON.stringify({ data: { updated: true, otherSessionsRevoked: true } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/v1/settings/security/pin')) {
        return new Response(
          JSON.stringify({ data: { hasPin: true } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 500 });
    }) as typeof fetch;

    // Structured Worker 404 error propagates code, message, traceId
    await assert.rejects(
      () => downloadR2BackupSnapshot('valid.jwt.token', 'backups/01ARZ3NDEKTSV4RRFFQ69G5FAV/daily/missing.json'),
      (err: unknown) =>
        err instanceof ApiError &&
        err.kind === 'http' &&
        err.status === 404 &&
        err.code === 'BACKUP_NOT_FOUND' &&
        err.message === 'Backup snapshot not found in R2' &&
        err.traceId === 'trace-r2-404',
    );

    // Happy-path R2 download
    const dl = await downloadR2BackupSnapshot(
      'valid.jwt.token',
      'backups/01ARZ3NDEKTSV4RRFFQ69G5FAV/daily/2026-11-01.json',
    );
    assert.equal(dl.filename, '2026-11-01.json');
    assert.equal(dl.text, '{"format":"hisabiq-tenant-backup"}');

    // Mutating adapters send strict bodies
    await closeAccountingPeriod('valid.jwt.token', { lockedThroughDate: '2026-10-31', note: '  Oct close  ' });
    await reopenAccountingPeriod('valid.jwt.token', { reason: '  Audit fix  ', newLockedThroughDate: null });
    await reopenAccountingPeriod('valid.jwt.token', { reason: 'Partial rollback', newLockedThroughDate: '2026-09-30' });
    await changeSecurityPassword('valid.jwt.token', { currentPassword: 'OldPassword#1', newPassword: 'NewPassword#2' });
    await updateSecurityPin('valid.jwt.token', { currentPin: '123456', newPin: '654321' });

    const closeCall = calls.find((c) => c.url.endsWith('/periods/close'));
    assert.ok(closeCall?.body);
    assert.deepEqual(JSON.parse(closeCall.body), { lockedThroughDate: '2026-10-31', note: 'Oct close' });
    const reopenCalls = calls.filter((c) => c.url.endsWith('/periods/reopen'));
    assert.equal(reopenCalls.length, 2);
    assert.ok(reopenCalls[0].body);
    assert.ok(reopenCalls[1].body);
    assert.deepEqual(JSON.parse(reopenCalls[0].body), { reason: 'Audit fix' });
    assert.deepEqual(JSON.parse(reopenCalls[1].body), {
      reason: 'Partial rollback',
      newLockedThroughDate: '2026-09-30',
    });
    const pinCall = calls.find((c) => c.url.endsWith('/security/pin'));
    assert.ok(pinCall?.body);
    assert.deepEqual(JSON.parse(pinCall.body), { currentPin: '123456', newPin: '654321' });
  } finally {
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, 'location', { value: originalLocation, configurable: true, writable: true });
  }
});
