import { useCallback, useEffect, useState } from 'react';
import { CalendarClock, Lock, LockOpen, RefreshCw } from 'lucide-react';
import { Badge } from '../components/Badge';
import { Button } from '../components/Button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../components/Dialog';
import { Input } from '../components/Input';
import { useSession } from './SessionProvider.tsx';
import {
  closeAccountingPeriod,
  fetchPeriods,
  reopenAccountingPeriod,
  type PeriodListDto,
} from './backup-periods-security.ts';

function formatTs(iso: string | null): string {
  if (!iso) return '—';
  return iso.replace('T', ' ').slice(0, 19);
}

export function ConnectedPeriodsWorkspace({
  canClose,
  canReopen,
}: {
  canClose: boolean;
  canReopen: boolean;
}) {
  const { snapshot } = useSession();
  const token = snapshot.status === 'authenticated' ? snapshot.accessToken : '';

  const [data, setData] = useState<PeriodListDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Close form
  const [closeDate, setCloseDate] = useState('');
  const [closeNote, setCloseNote] = useState('');

  // Reopen modal
  const [reopenOpen, setReopenOpen] = useState(false);
  const [reopenReason, setReopenReason] = useState('');
  const [reopenRollbackDate, setReopenRollbackDate] = useState('');
  const [reopenError, setReopenError] = useState<string | null>(null);

  const openReopenDialog = () => {
    setReopenError(null);
    setReopenOpen(true);
  };

  const closeReopenDialog = () => {
    setReopenOpen(false);
    setReopenReason('');
    setReopenRollbackDate('');
    setReopenError(null);
  };

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      setData(await fetchPeriods(token));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load accounting periods');
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleClosePeriod = async () => {
    if (!token || !closeDate) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const res = await closeAccountingPeriod(token, {
        lockedThroughDate: closeDate,
        note: closeNote || null,
      });
      setCloseDate('');
      setCloseNote('');
      await load();
      setNotice(`Accounting period closed through ${res.lockedThroughDate}. Postings and voids on or before this date are now locked.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to close accounting period');
    } finally {
      setBusy(false);
    }
  };

  const handleReopenPeriod = async () => {
    if (!token) return;
    setReopenError(null);
    setError(null);
    setNotice(null);
    if (reopenReason.trim().length < 5) {
      setReopenError('Reopen reason must be at least 5 characters.');
      return;
    }
    setBusy(true);
    try {
      const res = await reopenAccountingPeriod(token, {
        reason: reopenReason.trim(),
        newLockedThroughDate: reopenRollbackDate.trim() || null,
      });
      closeReopenDialog();
      await load();
      setNotice(
        res.lockedThroughDate
          ? `Period lock rolled back from ${res.previousLockedThroughDate} to ${res.lockedThroughDate}.`
          : `Accounting period reopened cleanly (previously closed through ${res.previousLockedThroughDate}).`,
      );
    } catch (err) {
      setReopenError(err instanceof Error ? err.message : 'Failed to reopen accounting period');
    } finally {
      setBusy(false);
    }
  };

  const lockedThroughDate = data?.lockedThroughDate ?? null;

  return (
    <div className="space-y-5" data-connected-periods-workspace="">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-ink">
            Accounting Period Locks <span className="font-bn text-sm font-normal text-ink-500">হিসাবকাল লক</span>
          </h2>
          <p className="text-[13px] text-ink-500">
            Freeze closed months or fiscal years against backdated postings, adjustments, cash drawer reopens, and voids. Drafts and master data remain editable.
          </p>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={() => void load()} disabled={loading || busy}>
          <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          Refresh
        </Button>
      </div>

      {error && (
        <div role="alert" data-periods-error="" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" data-periods-notice="" className="rounded-lg border border-success/30 bg-success-bg px-3 py-2 text-[13px] text-success">
          {notice}
        </div>
      )}

      {/* Active Lock Status Banner */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-4 shadow-card" data-periods-status-banner="">
        <div className="flex items-start gap-3">
          {lockedThroughDate ? (
            <Lock className="mt-0.5 h-5 w-5 text-warning" aria-hidden="true" />
          ) : (
            <LockOpen className="mt-0.5 h-5 w-5 text-success" aria-hidden="true" />
          )}
          <div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-ink">Current Period Lock</span>
              <Badge
                variant="outline"
                className={lockedThroughDate ? 'border-warning/40 bg-warning-bg text-warning' : 'border-success/40 bg-success-bg text-success'}
                data-periods-lock-badge=""
              >
                {lockedThroughDate ? `Locked through ${lockedThroughDate}` : 'Open'}
              </Badge>
            </div>
            <p className="mt-1 text-[12px] text-ink-500">
              {lockedThroughDate
                ? `Any journal posting, opening balance, cash session action, stock adjustment, or void dated on or before ${lockedThroughDate} is blocked with 409 PERIOD_LOCKED.`
                : 'No accounting period is currently closed. All dates are open for posting.'}
            </p>
          </div>
        </div>
        {lockedThroughDate && canReopen && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={openReopenDialog}
            disabled={busy}
            data-periods-open-reopen-btn=""
          >
            <LockOpen className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            Reopen Period
          </Button>
        )}
        {lockedThroughDate && !canReopen && (
          <span className="text-[12px] text-ink-500" data-periods-reopen-denied="">
            Requires periods.reopen permission
          </span>
        )}
      </div>

      {/* Close Period Form */}
      {canClose && (
        <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-card">
          <div className="flex items-center gap-2">
            <CalendarClock className="h-4 w-4 text-teal-700" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-ink">Close Accounting Period · হিসাবকাল বন্ধ করুন</h3>
          </div>
          <p className="text-[12px] text-ink-500">
            Make sure all cash sessions on or before the closing date are closed first.
          </p>
          <div className="grid gap-3 md:grid-cols-3">
            <div>
              <label htmlFor="period-close-date" className="mb-1 block text-[12px] text-ink-600">
                Lock through date (YYYY-MM-DD)
              </label>
              <Input
                id="period-close-date"
                type="date"
                value={closeDate}
                onChange={(e) => setCloseDate(e.target.value)}
                data-periods-close-date=""
              />
            </div>
            <div>
              <label htmlFor="period-close-note" className="mb-1 block text-[12px] text-ink-600">
                Closing note (optional)
              </label>
              <Input
                id="period-close-note"
                value={closeNote}
                onChange={(e) => setCloseNote(e.target.value)}
                placeholder="e.g. Monthly VAT & books close"
                data-periods-close-note=""
              />
            </div>
            <div className="flex items-end">
              <Button
                type="button"
                size="sm"
                onClick={() => void handleClosePeriod()}
                disabled={busy || !closeDate}
                data-periods-close-submit=""
              >
                <Lock className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                {busy ? 'Closing…' : 'Close Period'}
              </Button>
            </div>
          </div>
        </section>
      )}

      {/* Period Audit History Table */}
      <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-card">
        <h3 className="text-sm font-semibold text-ink">Period Close & Reopen History · হিসাবকাল ইতিহাস</h3>
        <div className="overflow-x-auto">
          <table data-erp-table="" className="w-full text-left text-[13px]">
            <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
              <tr>
                <th className="px-3 py-2">Locked Through</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Closed By</th>
                <th className="px-3 py-2">Reopen Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border" data-periods-history-body="">
              {!data || data.periods.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-3 py-4 text-center text-[12px] text-ink-500">
                    {loading ? 'Loading accounting periods…' : 'No accounting periods have been closed yet.'}
                  </td>
                </tr>
              ) : (
                data.periods.map((p) => (
                  <tr key={p.id} data-period-row={p.lockedThroughDate}>
                    <td className="px-3 py-2 font-medium text-ink">{p.lockedThroughDate}</td>
                    <td className="px-3 py-2">
                      <Badge
                        variant={p.status === 'CLOSED' ? 'outline' : 'secondary'}
                        className={p.status === 'CLOSED' ? 'border-warning/40 bg-warning-bg text-warning' : undefined}
                      >
                        {p.status}
                      </Badge>
                    </td>
                    <td className="px-3 py-2 text-ink">
                      <div>{p.closedByName ?? p.closedById}</div>
                      <div data-table-helper="" className="text-[11px] text-ink-500">
                        {formatTs(p.closedAt)}{p.note ? ` · ${p.note}` : ''}
                      </div>
                    </td>
                    <td className="px-3 py-2 text-ink">
                      {p.reopenedAt ? (
                        <>
                          <div>{p.reopenedByName ?? p.reopenedById}</div>
                          <div data-table-helper="" className="text-[11px] text-ink-500">
                            {formatTs(p.reopenedAt)}{p.reopenReason ? ` · ${p.reopenReason}` : ''}
                          </div>
                        </>
                      ) : (
                        <span data-table-helper="" className="text-[11px] text-ink-500">—</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Reopen Dialog */}
      <Dialog
        open={reopenOpen}
        onOpenChange={(open) => {
          if (open) openReopenDialog();
          else closeReopenDialog();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reopen Accounting Period</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-[13px]">
            {reopenError && (
              <div role="alert" data-periods-reopen-error="" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
                {reopenError}
              </div>
            )}
            <p className="text-ink-600">
              Reopening writes an immutable <span className="font-medium text-ink">PERIOD_REOPENED</span> audit entry. Leave the rollback date empty to reopen completely, or pick an earlier date to partially roll back the lock.
            </p>
            <div>
              <label htmlFor="period-reopen-reason" className="mb-1 block text-[12px] text-ink-600">
                Mandatory reason (min 5 chars)
              </label>
              <Input
                id="period-reopen-reason"
                value={reopenReason}
                onChange={(e) => setReopenReason(e.target.value)}
                placeholder="e.g. Correcting supplier VAT invoice for October"
                data-periods-reopen-reason=""
              />
            </div>
            <div>
              <label htmlFor="period-reopen-rollback" className="mb-1 block text-[12px] text-ink-600">
                Rollback lock date (optional, must be earlier than {lockedThroughDate})
              </label>
              <Input
                id="period-reopen-rollback"
                type="date"
                value={reopenRollbackDate}
                onChange={(e) => setReopenRollbackDate(e.target.value)}
                data-periods-reopen-rollback=""
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" size="sm" variant="outline" onClick={closeReopenDialog}>
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => void handleReopenPeriod()}
                disabled={busy || reopenReason.trim().length < 5}
                data-periods-reopen-confirm=""
              >
                {busy ? 'Reopening…' : 'Confirm Reopen'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
