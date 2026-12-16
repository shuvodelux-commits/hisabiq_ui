import { useCallback, useEffect, useState } from 'react';
import { KeyRound, LogOut, MonitorSmartphone, RefreshCw, ShieldCheck } from 'lucide-react';
import { Badge } from '../components/Badge';
import { Button } from '../components/Button';
import { Input } from '../components/Input';
import { TableScrollRegion } from '../components/Table';
import { useSession } from './SessionProvider.tsx';
import {
  changeSecurityPassword,
  fetchSecurityOverview,
  fetchSecuritySessions,
  revokeAllSecuritySessions,
  revokeSecuritySession,
  updateSecurityPin,
  type SecurityOverviewDto,
  type SecuritySessionDto,
} from './backup-periods-security.ts';

function formatTs(iso: string | null): string {
  if (!iso) return '—';
  return iso.replace('T', ' ').slice(0, 19);
}

export function ConnectedSecurityWorkspace() {
  const { snapshot } = useSession();
  const token = snapshot.status === 'authenticated' ? snapshot.accessToken : '';

  const [overview, setOverview] = useState<SecurityOverviewDto | null>(null);
  const [sessions, setSessions] = useState<SecuritySessionDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Change password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  // Quick PIN state
  const [pinAuthMode, setPinAuthMode] = useState<'pin' | 'password'>('password');
  const [currentPin, setCurrentPin] = useState('');
  const [pinCurrentPassword, setPinCurrentPassword] = useState('');
  const [newPin, setNewPin] = useState('');

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      const [ov, sess] = await Promise.all([fetchSecurityOverview(token), fetchSecuritySessions(token)]);
      setOverview(ov);
      setSessions(sess);
      setPinAuthMode(ov.hasPin ? 'pin' : 'password');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load security settings');
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRevokeOne = async (familyId: string) => {
    if (!token) return;
    setError(null);
    setNotice(null);
    setBusy(`revoke:${familyId}`);
    try {
      await revokeSecuritySession(token, familyId);
      await load();
      setNotice('Device session revoked immediately.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke session');
    } finally {
      setBusy(null);
    }
  };

  const handleRevokeOthers = async () => {
    if (!token) return;
    setError(null);
    setNotice(null);
    setBusy('revoke-others');
    try {
      const res = await revokeAllSecuritySessions(token, false);
      await load();
      setNotice(`Signed out ${res.revokedCount} other active device session${res.revokedCount === 1 ? '' : 's'}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to sign out other devices');
    } finally {
      setBusy(null);
    }
  };

  const handleChangePassword = async () => {
    if (!token) return;
    setError(null);
    setNotice(null);
    if (newPassword.length < 8) {
      setError('New password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('New password and confirmation do not match.');
      return;
    }
    setBusy('password');
    try {
      await changeSecurityPassword(token, { currentPassword, newPassword });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      await load();
      setNotice('Password updated and all other active device sessions were signed out.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update password');
    } finally {
      setBusy(null);
    }
  };

  const handleUpdatePin = async () => {
    if (!token) return;
    setError(null);
    setNotice(null);
    if (!/^\d{6}$/.test(newPin)) {
      setError('Quick PIN must be exactly 6 numeric digits.');
      return;
    }
    const useCurrentPin = Boolean(overview?.hasPin && pinAuthMode === 'pin');
    if (useCurrentPin && !/^\d{6}$/.test(currentPin)) {
      setError('Enter your current 6-digit PIN or switch to password verification.');
      return;
    }
    if (!useCurrentPin && !pinCurrentPassword) {
      setError('Account password confirmation is required.');
      return;
    }
    setBusy('pin');
    try {
      await updateSecurityPin(token, {
        currentPin: useCurrentPin ? currentPin : undefined,
        currentPassword: useCurrentPin ? undefined : pinCurrentPassword,
        newPin,
      });
      setCurrentPin('');
      setPinCurrentPassword('');
      setNewPin('');
      await load();
      setNotice('6-digit Quick PIN updated securely.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update Quick PIN');
    } finally {
      setBusy(null);
    }
  };

  const isSupport = Boolean(overview?.isSupportSession);
  const formsDisabled = isSupport || !overview;

  return (
    <div className="space-y-5" data-connected-security-workspace="">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-ink">
            Account Security & Active Sessions <span className="font-bn text-sm font-normal text-ink-500">অ্যাকাউন্ট ও নিরাপত্তা</span>
          </h2>
          <p className="text-[13px] text-ink-500">
            Manage active signed-in devices, change your password, and set up or rotate your 6-digit Quick PIN.
          </p>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={() => void load()} disabled={loading || busy !== null}>
          <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          Refresh
        </Button>
      </div>

      {isSupport && (
        <div role="status" className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[13px] text-ink">
          Support override session active — password, Quick PIN, and session revocation are disabled for support tokens.
        </div>
      )}
      {error && (
        <div role="alert" data-security-error="" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" data-security-notice="" className="rounded-lg border border-success/30 bg-success-bg px-3 py-2 text-[13px] text-success">
          {notice}
        </div>
      )}

      {/* Account Overview Strip */}
      <div className="grid gap-3 sm:grid-cols-3" data-security-overview="">
        <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
          <p className="text-[12px] text-ink-500">Signed-In Account</p>
          <p className="mt-1 text-sm font-semibold text-ink">{overview?.displayName ?? '—'}</p>
          <p className="text-[11px] text-ink-500">{overview?.phone ?? overview?.username ?? '—'}</p>
        </div>
        <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
          <p className="text-[12px] text-ink-500">6-Digit Quick PIN</p>
          <div className="mt-1">
            <Badge
              variant={overview?.hasPin ? 'outline' : 'secondary'}
              className={overview?.hasPin ? 'border-success/40 bg-success-bg text-success' : undefined}
              data-security-pin-badge=""
            >
              {overview?.hasPin ? 'Enabled' : 'Not configured'}
            </Badge>
          </div>
          <p className="mt-1 text-[11px] text-ink-500">Protected by 5-attempt lockout</p>
        </div>
        <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
          <p className="text-[12px] text-ink-500">Active Sessions</p>
          <p className="mt-1 text-base font-semibold text-ink" data-security-session-count="">
            {overview?.activeSessionCount ?? sessions.length}
          </p>
          <p className="text-[11px] text-ink-500">Live refresh token families</p>
        </div>
      </div>

      {/* Active Sessions Table */}
      <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <MonitorSmartphone className="h-4 w-4 text-teal-700" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-ink">Active Devices & Sessions · লগইন করা ডিভাইস</h3>
          </div>
          {!isSupport && sessions.filter((s) => !s.isCurrent).length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void handleRevokeOthers()}
              disabled={busy !== null}
              data-security-revoke-others-btn=""
            >
              <LogOut className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              {busy === 'revoke-others' ? 'Signing out…' : 'Sign Out Other Devices'}
            </Button>
          )}
        </div>
        <TableScrollRegion scrollRegionLabel="Active sessions">
          <table data-erp-table="" className="w-full text-left text-[13px]">
            <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
              <tr>
                <th className="px-3 py-2">Device</th>
                <th className="px-3 py-2">Started</th>
                <th className="px-3 py-2">Last Active</th>
                <th data-erp-action-col="" className="sticky right-0 z-10 bg-card px-3 py-2 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border" data-security-sessions-body="">
              {sessions.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-3 py-4 text-center text-[12px] text-ink-500">
                    {loading ? 'Loading active sessions…' : 'No active refresh sessions found.'}
                  </td>
                </tr>
              ) : (
                sessions.map((sess) => (
                  <tr key={sess.familyId} data-security-session-row={sess.familyId}>
                    <td className="px-3 py-2 text-ink">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{sess.deviceLabel}</span>
                        {sess.isCurrent && (
                          <Badge variant="outline" className="border-success/40 bg-success-bg text-success">
                            Current
                          </Badge>
                        )}
                      </div>
                      {sess.userAgent && (
                        <div data-table-helper="" className="max-w-md truncate text-[11px] text-ink-500">
                          {sess.userAgent}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2 text-ink">{formatTs(sess.startedAt)}</td>
                    <td className="px-3 py-2 text-ink">{formatTs(sess.lastActiveAt)}</td>
                    <td data-erp-action-col="" className="sticky right-0 z-10 bg-card px-3 py-2 text-right">
                      {!isSupport && !sess.isCurrent ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="whitespace-nowrap"
                          onClick={() => void handleRevokeOne(sess.familyId)}
                          disabled={busy !== null}
                          data-security-revoke-btn={sess.familyId}
                        >
                          {busy === `revoke:${sess.familyId}` ? 'Revoking…' : 'Revoke'}
                        </Button>
                      ) : (
                        <span data-table-helper="" className="whitespace-nowrap text-[11px] text-ink-500">
                          {sess.isCurrent ? 'This device' : 'Read-only'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </TableScrollRegion>
      </section>

      {/* Password & Quick PIN Cards */}
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-card">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-teal-700" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-ink">Change Password · পাসওয়ার্ড পরিবর্তন</h3>
          </div>
          <p className="text-[12px] text-ink-500">
            Changing your password immediately revokes all other active sessions across devices.
          </p>
          <div className="space-y-2.5">
            <div>
              <label htmlFor="sec-current-password" className="mb-1 block text-[12px] text-ink-600">
                Current password
              </label>
              <Input
                id="sec-current-password"
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                disabled={formsDisabled}
                data-security-current-password=""
              />
            </div>
            <div>
              <label htmlFor="sec-new-password" className="mb-1 block text-[12px] text-ink-600">
                New password (min 8 chars)
              </label>
              <Input
                id="sec-new-password"
                type="password"
                autoComplete="new-password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                disabled={formsDisabled}
                data-security-new-password=""
              />
            </div>
            <div>
              <label htmlFor="sec-confirm-password" className="mb-1 block text-[12px] text-ink-600">
                Confirm new password
              </label>
              <Input
                id="sec-confirm-password"
                type="password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                disabled={formsDisabled}
                data-security-confirm-password=""
              />
            </div>
            <Button
              type="button"
              size="sm"
              onClick={() => void handleChangePassword()}
              disabled={formsDisabled || busy !== null || !currentPassword || newPassword.length < 8}
              data-security-password-submit=""
            >
              {busy === 'password' ? 'Updating…' : 'Update Password'}
            </Button>
          </div>
        </section>

        <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-card">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-teal-700" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-ink">6-Digit Quick PIN · কুইক পিন</h3>
          </div>
          <p className="text-[12px] text-ink-500">
            {overview?.hasPin
              ? 'Update your Quick PIN using either your current 6-digit PIN or your account password.'
              : 'Set a 6-digit Quick PIN for fast POS unlock (requires your account password).'}
          </p>
          {overview?.hasPin && (
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant={pinAuthMode === 'pin' ? 'default' : 'outline'}
                onClick={() => {
                  setPinAuthMode('pin');
                  setPinCurrentPassword('');
                }}
                disabled={formsDisabled}
                data-security-pin-mode-pin=""
              >
                Verify with Current PIN
              </Button>
              <Button
                type="button"
                size="sm"
                variant={pinAuthMode === 'password' ? 'default' : 'outline'}
                onClick={() => {
                  setPinAuthMode('password');
                  setCurrentPin('');
                }}
                disabled={formsDisabled}
                data-security-pin-mode-password=""
              >
                Verify with Password
              </Button>
            </div>
          )}
          <div className="space-y-2.5">
            {overview?.hasPin && pinAuthMode === 'pin' ? (
              <div>
                <label htmlFor="sec-current-pin" className="mb-1 block text-[12px] text-ink-600">
                  Current 6-digit PIN
                </label>
                <Input
                  id="sec-current-pin"
                  type="password"
                  autoComplete="off"
                  inputMode="numeric"
                  maxLength={6}
                  value={currentPin}
                  onChange={(e) => setCurrentPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  disabled={formsDisabled}
                  data-security-current-pin=""
                />
              </div>
            ) : (
              <div>
                <label htmlFor="sec-pin-password" className="mb-1 block text-[12px] text-ink-600">
                  Current account password
                </label>
                <Input
                  id="sec-pin-password"
                  type="password"
                  autoComplete="current-password"
                  value={pinCurrentPassword}
                  onChange={(e) => setPinCurrentPassword(e.target.value)}
                  disabled={formsDisabled}
                  data-security-pin-password=""
                />
              </div>
            )}
            <div>
              <label htmlFor="sec-new-pin" className="mb-1 block text-[12px] text-ink-600">
                New 6-digit PIN
              </label>
              <Input
                id="sec-new-pin"
                type="password"
                autoComplete="off"
                inputMode="numeric"
                maxLength={6}
                value={newPin}
                onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="6 digits"
                disabled={formsDisabled}
                data-security-new-pin=""
              />
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void handleUpdatePin()}
              disabled={formsDisabled || busy !== null || newPin.length !== 6}
              data-security-pin-submit=""
            >
              {busy === 'pin' ? 'Saving…' : overview?.hasPin ? 'Update Quick PIN' : 'Enable Quick PIN'}
            </Button>
          </div>
        </section>
      </div>
    </div>
  );
}
