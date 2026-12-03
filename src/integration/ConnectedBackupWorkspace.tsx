import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Download,
  KeyRound,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Upload,
} from 'lucide-react';
import { Badge } from '../components/Badge';
import { Button } from '../components/Button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../components/Dialog';
import { Input } from '../components/Input';
import { useSession } from './SessionProvider.tsx';
import {
  downloadR2BackupSnapshot,
  exportTenantBackup,
  fetchBackupHistory,
  fetchBackupStatus,
  inspectTenantBackup,
  MAX_BACKUP_UPLOAD_BYTES,
  parseR2BackupKey,
  resetTenantBusiness,
  restoreTenantBackup,
  runBackupMaintenance,
  updateBackupSecret,
  type BackupHistoryRowDto,
  type BackupInspectResultDto,
  type BackupStatusDto,
} from './backup-periods-security.ts';

function triggerJsonDownload(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTs(iso: string | null): string {
  if (!iso) return '—';
  return iso.replace('T', ' ').slice(0, 19);
}

function kindBadgeProps(kind: BackupHistoryRowDto['kind']): {
  variant: 'default' | 'secondary' | 'destructive' | 'outline';
  className?: string;
} {
  if (kind === 'RESET') return { variant: 'destructive' };
  if (kind === 'RESTORE' || kind === 'SAFETY_PRE_RESTORE' || kind === 'SAFETY_PRE_RESET') {
    return { variant: 'outline', className: 'border-warning/40 bg-warning-bg text-warning' };
  }
  if (kind === 'AUTO_DAILY' || kind === 'AUTO_WEEKLY') {
    return { variant: 'outline', className: 'border-success/40 bg-success-bg text-success' };
  }
  return { variant: 'secondary' };
}

export function ConnectedBackupWorkspace({ canManage }: { canManage: boolean }) {
  const { snapshot, store } = useSession();
  const token = snapshot.status === 'authenticated' ? snapshot.accessToken : '';
  const businessName = (snapshot.status === 'authenticated' ? snapshot.businessName : '').trim();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [status, setStatus] = useState<BackupStatusDto | null>(null);
  const [history, setHistory] = useState<BackupHistoryRowDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Export state
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [exportNote, setExportNote] = useState('');

  // Backup secret setup/rotation state
  const [secretCurrentPassword, setSecretCurrentPassword] = useState('');
  const [secretCurrentSecret, setSecretCurrentSecret] = useState('');
  const [secretNewSecret, setSecretNewSecret] = useState('');

  // Upload & dry-run inspect state
  const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
  const [uploadedArchive, setUploadedArchive] = useState<Record<string, unknown> | null>(null);
  const [inspectPassphrase, setInspectPassphrase] = useState('');
  const [inspectResult, setInspectResult] = useState<BackupInspectResultDto | null>(null);

  // Restore confirmation dialog
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [restorePassword, setRestorePassword] = useState('');
  const [restorePhrase, setRestorePhrase] = useState('');
  const [restoreNote, setRestoreNote] = useState('');
  const [restoreError, setRestoreError] = useState<string | null>(null);

  // Business Reset confirmation dialog
  const [resetOpen, setResetOpen] = useState(false);
  const [resetPassword, setResetPassword] = useState('');
  const [resetPhrase, setResetPhrase] = useState('');
  const [resetNote, setResetNote] = useState('');
  const [resetError, setResetError] = useState<string | null>(null);

  const openRestoreDialog = () => {
    setRestoreError(null);
    setRestoreOpen(true);
    void store.revalidateAccess().catch(() => undefined);
  };

  const closeRestoreDialog = () => {
    setRestoreOpen(false);
    setRestorePassword('');
    setRestorePhrase('');
    setRestoreNote('');
    setRestoreError(null);
  };

  const openResetDialog = () => {
    setResetError(null);
    setResetOpen(true);
    void store.revalidateAccess().catch(() => undefined);
  };

  const closeResetDialog = () => {
    setResetOpen(false);
    setResetPassword('');
    setResetPhrase('');
    setResetNote('');
    setResetError(null);
  };

  const loadAll = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      const [st, hist] = await Promise.all([fetchBackupStatus(token), fetchBackupHistory(token, 50)]);
      setStatus(st);
      setHistory(hist);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load backup status');
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleExport = async (encryptedMode: boolean) => {
    if (!token) return;
    setError(null);
    setNotice(null);
    if (encryptedMode && exportPassphrase.length < 12) {
      setError('Encrypted backup passphrase must be at least 12 characters.');
      return;
    }
    setBusy(encryptedMode ? 'export-enc' : 'export-plain');
    try {
      const res = await exportTenantBackup(token, {
        passphrase: encryptedMode ? exportPassphrase : undefined,
        note: exportNote || undefined,
      });
      const stamp = res.exportedAt.slice(0, 10);
      const filename = encryptedMode
        ? `hisabiq-encrypted-backup-${stamp}.json`
        : `hisabiq-backup-${stamp}.json`;
      triggerJsonDownload(filename, JSON.stringify(res.archive, null, 2));
      setExportPassphrase('');
      setExportNote('');
      await loadAll();
      setNotice(
        encryptedMode
          ? `Encrypted AES-256-GCM backup downloaded (${res.rowCount} rows, ${formatBytes(res.sizeBytes)}).`
          : `SHA-256 verified JSON backup downloaded (${res.rowCount} rows, ${formatBytes(res.sizeBytes)}).`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backup export failed');
    } finally {
      setBusy(null);
    }
  };

  const handleSaveBackupSecret = async () => {
    if (!token) return;
    setError(null);
    setNotice(null);
    if (!secretCurrentPassword) {
      setError('Owner password is required to configure or rotate the backup secret.');
      return;
    }
    if (secretNewSecret.length < 12) {
      setError('Backup secret must be at least 12 characters.');
      return;
    }
    setBusy('secret');
    try {
      await updateBackupSecret(token, {
        currentPassword: secretCurrentPassword,
        currentSecret: status?.backupSecretConfigured ? secretCurrentSecret : undefined,
        newSecret: secretNewSecret,
      });
      setSecretCurrentPassword('');
      setSecretCurrentSecret('');
      setSecretNewSecret('');
      await loadAll();
      setNotice('Backup encryption secret updated securely.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save backup secret');
    } finally {
      setBusy(null);
    }
  };

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    setError(null);
    setNotice(null);
    setInspectResult(null);
    const inputEl = event.target;
    const file = inputEl.files?.[0];
    if (!file) {
      setUploadedFileName(null);
      setUploadedArchive(null);
      return;
    }
    if (file.size > MAX_BACKUP_UPLOAD_BYTES) {
      setError('Backup file exceeds the 5 MB maximum upload limit.');
      setUploadedFileName(null);
      setUploadedArchive(null);
      inputEl.value = '';
      return;
    }
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        setError('Backup archive must be a valid HisabIQ JSON object.');
        setUploadedFileName(null);
        setUploadedArchive(null);
        inputEl.value = '';
        return;
      }
      setUploadedFileName(file.name);
      setUploadedArchive(parsed as Record<string, unknown>);
    } catch {
      setError('Selected file is not valid JSON.');
      setUploadedFileName(null);
      setUploadedArchive(null);
      inputEl.value = '';
    }
  };

  const handleInspect = async () => {
    if (!token || uploadedArchive === null) return;
    setError(null);
    setNotice(null);
    setBusy('inspect');
    try {
      const res = await inspectTenantBackup(token, {
        archive: uploadedArchive,
        passphrase: inspectPassphrase || undefined,
      });
      setInspectResult(res);
      setNotice(
        res.tenantMatches
          ? `Archive verified: ${res.businessName} (${res.totalRows} rows, schema v${res.schemaVersion}).`
          : `Archive checksum valid, but belongs to a different business (${res.businessName}) and cannot be restored here.`,
      );
    } catch (err) {
      setInspectResult(null);
      setError(err instanceof Error ? err.message : 'Backup inspection failed');
    } finally {
      setBusy(null);
    }
  };

  const handleConfirmRestore = async () => {
    if (!token || uploadedArchive === null) return;
    setRestoreError(null);
    setError(null);
    setNotice(null);
    setBusy('restore');
    try {
      const res = await restoreTenantBackup(token, {
        archive: uploadedArchive,
        passphrase: inspectPassphrase || undefined,
        currentPassword: restorePassword || undefined,
        confirmationPhrase: restorePhrase.trim(),
        note: restoreNote.trim() || undefined,
      });
      closeRestoreDialog();
      setInspectPassphrase('');
      setUploadedArchive(null);
      setUploadedFileName(null);
      setInspectResult(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      await store.revalidateAccess().catch(() => undefined);
      await loadAll();
      setNotice(
        `Atomic restore complete (${res.restoredTables} tables, ${res.restoredRows} rows). A pre-restore safety snapshot was saved to R2.`,
      );
    } catch (err) {
      setRestoreError(err instanceof Error ? err.message : 'Restore failed');
    } finally {
      setBusy(null);
    }
  };

  const handleConfirmReset = async () => {
    if (!token) return;
    setResetError(null);
    setError(null);
    setNotice(null);
    setBusy('reset');
    try {
      const res = await resetTenantBusiness(token, {
        currentPassword: resetPassword || undefined,
        confirmationPhrase: resetPhrase.trim(),
        note: resetNote.trim() || undefined,
      });
      closeResetDialog();
      await store.revalidateAccess().catch(() => undefined);
      await loadAll();
      setNotice(
        `Business data reset complete (${res.wipedTables} operational tables wiped; ${res.preservedUsers} team users & ${res.preservedRoles} roles preserved). Pre-reset safety snapshot saved.`,
      );
    } catch (err) {
      setResetError(err instanceof Error ? err.message : 'Business reset failed');
    } finally {
      setBusy(null);
    }
  };

  const handleRunMaintenance = async () => {
    if (!token) return;
    setError(null);
    setNotice(null);
    setBusy('maintenance');
    try {
      const res = await runBackupMaintenance(token, { force: true });
      await loadAll();
      setNotice(
        res.dailyBackupTaken
          ? `R2 snapshot captured (${res.dailyR2Key ?? 'daily'}) and daily telemetry updated.`
          : 'Maintenance completed (idle day skipped; telemetry updated).',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Maintenance run failed');
    } finally {
      setBusy(null);
    }
  };

  const handleDownloadR2 = async (row: BackupHistoryRowDto) => {
    if (!token || !row.r2Key) return;
    setError(null);
    setNotice(null);
    setBusy(`dl:${row.id}`);
    try {
      const { filename, text } = await downloadR2BackupSnapshot(token, row.r2Key);
      triggerJsonDownload(filename, text);
      setNotice(`Downloaded R2 snapshot ${filename}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to download R2 snapshot');
    } finally {
      setBusy(null);
    }
  };

  const expectedRestorePhrase = `RESTORE ${businessName}`;
  const expectedResetPhrase = `RESET ${businessName}`;

  return (
    <div className="space-y-5" data-connected-backup-workspace="">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-ink">
            Data, Backups & Reset <span className="font-bn text-sm font-normal text-ink-500">ডেটা ও ব্যাকআপ</span>
          </h2>
          <p className="text-[13px] text-ink-500">
            Dual-mode SHA-256 JSON & optional AES-256-GCM backups, rolling 7-day nightly R2 snapshots, dry-run inspect, and Owner step-up recovery.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadAll()}
            disabled={loading || busy !== null}
          >
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            Refresh
          </Button>
          {canManage && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void handleRunMaintenance()}
              disabled={busy !== null}
              data-backup-maintenance-btn=""
            >
              <Archive className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              {busy === 'maintenance' ? 'Running…' : 'Take R2 Snapshot Now'}
            </Button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" data-backup-error="" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" data-backup-notice="" className="rounded-lg border border-success/30 bg-success-bg px-3 py-2 text-[13px] text-success">
          {notice}
        </div>
      )}

      {/* Status summary grid */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-backup-status-grid="">
        <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
          <p className="text-[12px] text-ink-500">SQLite Database Size</p>
          <p className="mt-1 text-base font-semibold text-ink">
            {status ? formatBytes(status.sqliteSizeBytes) : '—'}
          </p>
          <p className="text-[11px] text-ink-500">Schema v{status?.schemaVersion ?? '—'}</p>
        </div>
        <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
          <p className="text-[12px] text-ink-500">Backup Encryption Secret</p>
          <div className="mt-1 flex items-center gap-2">
            <Badge
              variant={status?.backupSecretConfigured ? 'outline' : 'secondary'}
              className={status?.backupSecretConfigured ? 'border-success/40 bg-success-bg text-success' : undefined}
              data-backup-secret-badge=""
            >
              {status?.backupSecretConfigured ? 'Configured' : 'Not set'}
            </Badge>
          </div>
          <p className="mt-1 text-[11px] text-ink-500">AES-256-GCM optional mode</p>
        </div>
        <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
          <p className="text-[12px] text-ink-500">Smart Rolling R2 Retention</p>
          <p className="mt-1 text-[13px] font-medium text-ink">
            {status
              ? `${status.retentionPolicy.dailyDays}d daily · ${status.retentionPolicy.weeklyCount} weekly · ${status.retentionPolicy.safetyCount} safety`
              : '—'}
          </p>
          <p className="text-[11px] text-ink-500">
            {status?.retentionPolicy.skipIdleDays ? 'Skips idle days with 0 writes' : 'Daily cadence'}
          </p>
        </div>
        <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
          <p className="text-[12px] text-ink-500">Last Nightly R2 Backup</p>
          <p className="mt-1 text-[13px] font-medium text-ink">{formatTs(status?.lastDailyBackupAt ?? null)}</p>
          <p className="text-[11px] text-ink-500">Last write: {formatTs(status?.lastWriteAt ?? null)}</p>
        </div>
      </div>

      {/* Dual-Mode Export & Backup Secret */}
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-card">
          <div className="flex items-center gap-2">
            <Download className="h-4 w-4 text-teal-700" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-ink">Download Backup · ব্যাকআপ ডাউনলোড</h3>
          </div>
          <p className="text-[12px] text-ink-500">
            Export a full SHA-256 verified JSON snapshot, or add a passphrase (12+ chars) for AES-256-GCM encryption.
          </p>
          <div className="space-y-2.5">
            <div>
              <label htmlFor="backup-export-note" className="mb-1 block text-[12px] text-ink-600">
                Snapshot note (optional)
              </label>
              <Input
                id="backup-export-note"
                value={exportNote}
                onChange={(e) => setExportNote(e.target.value)}
                placeholder="e.g. Month-end backup before stock audit"
              />
            </div>
            <div>
              <label htmlFor="backup-export-passphrase" className="mb-1 block text-[12px] text-ink-600">
                Encryption passphrase (12+ chars, only for AES-256-GCM)
              </label>
              <Input
                id="backup-export-passphrase"
                type="password"
                autoComplete="off"
                value={exportPassphrase}
                onChange={(e) => setExportPassphrase(e.target.value)}
                placeholder="Optional 12+ character passphrase"
                data-backup-export-passphrase=""
              />
            </div>
            <div className="flex flex-wrap gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                onClick={() => void handleExport(false)}
                disabled={busy !== null}
                data-backup-export-plain-btn=""
              >
                <Download className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                {busy === 'export-plain' ? 'Exporting…' : 'Download SHA-256 JSON'}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleExport(true)}
                disabled={busy !== null || exportPassphrase.length < 12}
                data-backup-export-encrypted-btn=""
              >
                <KeyRound className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                {busy === 'export-enc' ? 'Encrypting…' : 'Download Encrypted (AES-256-GCM)'}
              </Button>
            </div>
          </div>
        </section>

        <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-card">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-teal-700" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-ink">Backup Secret · ব্যাকআপ সিক্রেট</h3>
          </div>
          <p className="text-[12px] text-ink-500">
            {status?.backupSecretConfigured
              ? 'Rotate your tenant backup secret. Requires Owner password and current backup secret.'
              : 'Configure a 12+ character backup secret hash for this business (Owner step-up required).'}
          </p>
          {canManage ? (
            <div className="space-y-2.5">
              <div>
                <label htmlFor="backup-secret-owner-pass" className="mb-1 block text-[12px] text-ink-600">
                  Owner current password
                </label>
                <Input
                  id="backup-secret-owner-pass"
                  type="password"
                  autoComplete="current-password"
                  value={secretCurrentPassword}
                  onChange={(e) => setSecretCurrentPassword(e.target.value)}
                  placeholder="Enter Owner password"
                  data-backup-secret-password=""
                />
              </div>
              {status?.backupSecretConfigured && (
                <div>
                  <label htmlFor="backup-secret-current" className="mb-1 block text-[12px] text-ink-600">
                    Current backup secret
                  </label>
                  <Input
                    id="backup-secret-current"
                    type="password"
                    autoComplete="off"
                    value={secretCurrentSecret}
                    onChange={(e) => setSecretCurrentSecret(e.target.value)}
                    placeholder="Current secret"
                    data-backup-secret-current=""
                  />
                </div>
              )}
              <div>
                <label htmlFor="backup-secret-new" className="mb-1 block text-[12px] text-ink-600">
                  New backup secret (min 12 chars)
                </label>
                <Input
                  id="backup-secret-new"
                  type="password"
                  autoComplete="off"
                  value={secretNewSecret}
                  onChange={(e) => setSecretNewSecret(e.target.value)}
                  placeholder="At least 12 characters"
                  data-backup-secret-new=""
                />
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleSaveBackupSecret()}
                disabled={busy !== null}
                data-backup-secret-save-btn=""
              >
                {busy === 'secret' ? 'Saving…' : status?.backupSecretConfigured ? 'Rotate Backup Secret' : 'Set Backup Secret'}
              </Button>
            </div>
          ) : (
            <p className="text-[12px] text-ink-500">Only users with backup.manage (Owner) can configure or rotate the backup secret.</p>
          )}
        </section>
      </div>

      {/* Dry-Run Inspect & Atomic Restore */}
      <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-card">
        <div className="flex items-center gap-2">
          <Upload className="h-4 w-4 text-teal-700" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-ink">Dry-Run Inspect & Restore · ব্যাকআপ যাচাই ও রিস্টোর</h3>
        </div>
        <p className="text-[12px] text-ink-500">
          Upload a HisabIQ backup JSON (max 5 MB) to verify SHA-256 integrity, schema compatibility, and business ownership before restoring.
        </p>
        <div className="grid gap-3 md:grid-cols-3">
          <div>
            <label htmlFor="backup-file-upload" className="mb-1 block text-[12px] text-ink-600">
              Backup archive (.json)
            </label>
            <input
              ref={fileInputRef}
              id="backup-file-upload"
              type="file"
              accept="application/json,.json"
              onChange={(e) => void handleFileChange(e)}
              className="block h-9 w-full rounded-md border border-border bg-card px-2.5 py-1.5 text-[12px] text-ink file:mr-2 file:rounded file:border-0 file:bg-surface file:px-2 file:py-0.5 file:text-[12px]"
              data-backup-file-input=""
            />
            {uploadedFileName && (
              <p className="mt-1 text-[11px] text-ink-500">Loaded: {uploadedFileName}</p>
            )}
          </div>
          <div>
            <label htmlFor="backup-inspect-passphrase" className="mb-1 block text-[12px] text-ink-600">
              Passphrase (if AES-256-GCM encrypted)
            </label>
            <Input
              id="backup-inspect-passphrase"
              type="password"
              autoComplete="off"
              value={inspectPassphrase}
              onChange={(e) => setInspectPassphrase(e.target.value)}
              placeholder="Leave blank for plaintext JSON"
              data-backup-inspect-passphrase=""
            />
          </div>
          <div className="flex items-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void handleInspect()}
              disabled={uploadedArchive === null || busy !== null}
              data-backup-inspect-btn=""
            >
              {busy === 'inspect' ? 'Inspecting…' : 'Dry-Run Inspect'}
            </Button>
            {canManage && inspectResult?.valid && inspectResult.tenantMatches && (
              <Button
                type="button"
                size="sm"
                variant="destructive"
                onClick={openRestoreDialog}
                disabled={busy !== null}
                data-backup-open-restore-btn=""
              >
                <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                Restore Archive
              </Button>
            )}
          </div>
        </div>

        {inspectResult && (
          <div className="rounded-lg border border-border bg-surface p-3 text-[13px]" data-backup-inspect-result="">
            <div className="flex flex-wrap items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-success" aria-hidden="true" />
              <span className="font-medium text-ink">{inspectResult.businessName}</span>
              <Badge
                variant={inspectResult.tenantMatches ? 'outline' : 'destructive'}
                className={inspectResult.tenantMatches ? 'border-success/40 bg-success-bg text-success' : undefined}
              >
                {inspectResult.tenantMatches ? 'Same Business' : 'Different Business (Blocked)'}
              </Badge>
              <Badge variant="secondary">{inspectResult.encrypted ? 'AES-256-GCM' : 'SHA-256 JSON'}</Badge>
              <Badge variant="secondary">Schema v{inspectResult.schemaVersion}</Badge>
            </div>
            <p className="mt-1.5 text-[12px] text-ink-600">
              Exported: {formatTs(inspectResult.exportedAt)} · Total rows: {inspectResult.totalRows} · SHA-256: {inspectResult.checksumSha256.slice(0, 16)}…
            </p>
          </div>
        )}
      </section>

      {/* Backup History & Self-Serve R2 Downloads */}
      <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-card">
        <h3 className="text-sm font-semibold text-ink">Backup & Recovery History · ব্যাকআপ ইতিহাস</h3>
        <div className="overflow-x-auto">
          <table data-erp-table="" className="w-full text-left text-[13px]">
            <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
              <tr>
                <th className="px-3 py-2">Type</th>
                <th className="px-3 py-2">Created</th>
                <th className="px-3 py-2">Rows & Size</th>
                <th className="px-3 py-2">Actor & Note</th>
                <th className="px-3 py-2 text-right">R2 Snapshot</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border" data-backup-history-body="">
              {history.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-4 text-center text-[12px] text-ink-500">
                    {loading ? 'Loading backup history…' : 'No backup events recorded yet.'}
                  </td>
                </tr>
              ) : (
                history.map((row) => {
                  const downloadable = Boolean(parseR2BackupKey(row.r2Key));
                  const badge = kindBadgeProps(row.kind);
                  return (
                    <tr key={row.id} data-backup-history-row={row.kind}>
                      <td className="px-3 py-2">
                        <Badge variant={badge.variant} className={badge.className}>{row.kind}</Badge>
                        {row.encrypted && (
                          <span data-table-helper="" className="ml-1.5 text-[11px] text-ink-500">
                            Encrypted
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-ink">{formatTs(row.createdAt)}</td>
                      <td className="px-3 py-2 text-ink">
                        <div>{row.rowCount} rows</div>
                        <div data-table-helper="" className="text-[11px] text-ink-500">
                          {formatBytes(row.sizeBytes)} · v{row.schemaVersion}
                        </div>
                      </td>
                      <td className="px-3 py-2 text-ink">
                        <div>{row.actorName ?? row.actorId}</div>
                        {row.note && (
                          <div data-table-helper="" className="text-[11px] text-ink-500">
                            {row.note}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right">
                        {downloadable ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => void handleDownloadR2(row)}
                            disabled={busy !== null}
                            data-backup-r2-download={row.id}
                          >
                            <Download className="mr-1 h-3.5 w-3.5" aria-hidden="true" />
                            {busy === `dl:${row.id}` ? 'Downloading…' : 'Download'}
                          </Button>
                        ) : (
                          <span data-table-helper="" className="text-[11px] text-ink-500">
                            Local only
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Danger Zone: Business Reset */}
      {canManage && (
        <section className="space-y-3 rounded-xl border border-danger/30 bg-danger-bg/40 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-danger">
                <ShieldAlert className="h-4 w-4" aria-hidden="true" />
                <h3 className="text-sm font-semibold">Reset Business Data · ব্যবসা ডেটা রিসেট</h3>
              </div>
              <p className="text-[12px] text-ink-600">
                Wipes all operational transactions, journals, stock, parties, products, drafts, period locks, and sequences while preserving Owner/Team users, Roles, Business/Invoice Settings, and Subscription. An automatic R2 safety snapshot is saved first.
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              onClick={openResetDialog}
              disabled={busy !== null}
              data-backup-open-reset-btn=""
            >
              <AlertTriangle className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              Reset Business Data
            </Button>
          </div>
        </section>
      )}

      {/* Restore Confirmation Dialog */}
      <Dialog
        open={restoreOpen}
        onOpenChange={(open) => {
          if (open) openRestoreDialog();
          else closeRestoreDialog();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Confirm Atomic Backup Restore</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-[13px]">
            {restoreError && (
              <div role="alert" data-restore-error="" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
                {restoreError}
              </div>
            )}
            <p className="text-ink-600">
              This atomically replaces your business database with the inspected backup. A pre-restore safety snapshot is stored in R2 automatically.
            </p>
            <div>
              <label htmlFor="restore-stepup-pass" className="mb-1 block text-[12px] text-ink-600">
                Owner current password
              </label>
              <Input
                id="restore-stepup-pass"
                type="password"
                autoComplete="current-password"
                value={restorePassword}
                onChange={(e) => setRestorePassword(e.target.value)}
                data-restore-password-input=""
              />
            </div>
            <div>
              <label htmlFor="restore-phrase-input" className="mb-1 block text-[12px] text-ink-600">
                Type <span className="font-semibold text-ink">{expectedRestorePhrase}</span> to confirm
              </label>
              <Input
                id="restore-phrase-input"
                autoComplete="off"
                value={restorePhrase}
                onChange={(e) => setRestorePhrase(e.target.value)}
                placeholder={expectedRestorePhrase}
                data-restore-phrase-input=""
              />
            </div>
            <div>
              <label htmlFor="restore-note-input" className="mb-1 block text-[12px] text-ink-600">
                Reason / note (optional)
              </label>
              <Input
                id="restore-note-input"
                value={restoreNote}
                onChange={(e) => setRestoreNote(e.target.value)}
                placeholder="e.g. Recovering from accidental import"
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" size="sm" variant="outline" onClick={closeRestoreDialog} data-restore-cancel-btn="">
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                onClick={() => void handleConfirmRestore()}
                disabled={busy !== null || !businessName || restorePhrase.trim() !== expectedRestorePhrase}
                data-restore-confirm-btn=""
              >
                {busy === 'restore' ? 'Restoring…' : 'Confirm Restore'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Reset Confirmation Dialog */}
      <Dialog
        open={resetOpen}
        onOpenChange={(open) => {
          if (open) openResetDialog();
          else closeResetDialog();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Confirm Business Data Reset</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-[13px]">
            {resetError && (
              <div role="alert" data-reset-error="" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
                {resetError}
              </div>
            )}
            <p className="text-ink-600">
              All sales, purchases, expenses, journals, inventory, parties, and products will be permanently cleared. Team accounts, roles, settings, and subscription remain intact.
            </p>
            <div>
              <label htmlFor="reset-stepup-pass" className="mb-1 block text-[12px] text-ink-600">
                Owner current password
              </label>
              <Input
                id="reset-stepup-pass"
                type="password"
                autoComplete="current-password"
                value={resetPassword}
                onChange={(e) => setResetPassword(e.target.value)}
                data-reset-password-input=""
              />
            </div>
            <div>
              <label htmlFor="reset-phrase-input" className="mb-1 block text-[12px] text-ink-600">
                Type <span className="font-semibold text-ink">{expectedResetPhrase}</span> to confirm
              </label>
              <Input
                id="reset-phrase-input"
                autoComplete="off"
                value={resetPhrase}
                onChange={(e) => setResetPhrase(e.target.value)}
                placeholder={expectedResetPhrase}
                data-reset-phrase-input=""
              />
            </div>
            <div>
              <label htmlFor="reset-note-input" className="mb-1 block text-[12px] text-ink-600">
                Reason / note (optional)
              </label>
              <Input
                id="reset-note-input"
                value={resetNote}
                onChange={(e) => setResetNote(e.target.value)}
                placeholder="e.g. Starting fresh fiscal year"
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" size="sm" variant="outline" onClick={closeResetDialog} data-reset-cancel-btn="">
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                onClick={() => void handleConfirmReset()}
                disabled={busy !== null || !businessName || resetPhrase.trim() !== expectedResetPhrase}
                data-reset-confirm-btn=""
              >
                {busy === 'reset' ? 'Resetting…' : 'Confirm Business Reset'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
