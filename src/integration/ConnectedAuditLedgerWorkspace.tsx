import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, RefreshCw, Search, ShieldCheck } from 'lucide-react';
import { PageHeader } from '../components/PageHeader';
import { Button } from '../components/Button';
import { Input } from '../components/Input';
import { StatusBadge } from '../components/StatusBadge';
import { useUiCopy } from '../i18n/useUiCopy';
import { useSession } from './SessionProvider.tsx';
import { ApiError } from './errors.ts';
import {
  canViewAuditLedger,
  fetchAuditLedger,
  type ServerAuditLedgerEntry,
} from './ops.ts';

/**
 * Connected Audit Ledger Workspace (Phase 6B — MOD-016).
 * Strictly gated on audit.event.view; reads immutable audit events from GET /api/v1/audit-ledger.
 */
export function ConnectedAuditLedgerWorkspace() {
  const { snapshot } = useSession();
  const { text } = useUiCopy();

  const auth = snapshot.status === 'authenticated' ? snapshot : null;
  const accessToken = auth?.accessToken ?? '';
  const principalKey = auth ? `${auth.tenantId}:${auth.userId}` : 'anon';
  const perms = useMemo(() => auth?.permissions ?? [], [auth]);
  const allowed = canViewAuditLedger(perms);

  const [rows, setRows] = useState<ServerAuditLedgerEntry[]>([]);
  const [totalMatching, setTotalMatching] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [eventType, setEventType] = useState('');
  const [debouncedEventType, setDebouncedEventType] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search);
      setDebouncedEventType(eventType);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [search, eventType]);

  useEffect(() => {
    setRows([]);
    setTotalMatching(0);
    setNextCursor(null);
    setHasMore(false);
    setExpanded({});
    setError(null);
  }, [principalKey]);

  const textRef = useRef(text);
  textRef.current = text;

  const load = useCallback(
    async (cursor?: string | null) => {
      if (!accessToken || !allowed) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      if (cursor) setLoadingMore(true);
      else setLoading(true);
      setError(null);

      try {
        const res = await fetchAuditLedger(
          accessToken,
          {
            eventType: debouncedEventType.trim() || undefined,
            search: debouncedSearch.trim() || undefined,
            fromDate: fromDate || undefined,
            toDate: toDate || undefined,
            cursor: cursor || undefined,
            limit: 30,
          },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setRows((prev) => (cursor ? [...prev, ...res.data] : res.data));
        setTotalMatching(res.summary.totalMatching);
        setNextCursor(res.page.nextCursor);
        setHasMore(res.page.hasMore);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(
          err instanceof ApiError
            ? err.message
            : textRef.current('Could not load audit ledger.', 'অডিট লেজার লোড করা যায়নি।'),
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [accessToken, allowed, debouncedEventType, debouncedSearch, fromDate, toDate],
  );

  useEffect(() => {
    void load(null);
    return () => abortRef.current?.abort();
  }, [load]);

  if (!allowed) {
    return (
      <section data-connected-audit-ledger="" className="mx-auto max-w-2xl rounded-xl border border-border bg-card p-6 text-center shadow-card">
        <AlertTriangle className="mx-auto mb-2 size-6 text-warning" aria-hidden="true" />
        <h2 className="text-base font-semibold text-ink">{text('Audit Ledger restricted', 'অডিট লেজারের অনুমতি নেই')}</h2>
        <p className="mt-1 text-[13px] text-ink-500">
          {text(
            'Your role does not include audit.event.view permission.',
            'আপনার ভূমিকায় audit.event.view অনুমতি নেই।',
          )}
        </p>
      </section>
    );
  }

  return (
    <section data-connected-audit-ledger="" className="space-y-4">
      <PageHeader
        title={text('Audit Ledger', 'অডিট লেজার')}
        titleBn="অডিট খাতা"
        description={text(
          'Immutable server-recorded trail of business, financial, and security actions.',
          'ব্যবসা, হিসাব ও নিরাপত্তার সব কাজের অপরিবর্তনীয় সার্ভার রেকর্ড।',
        )}
        actions={
          <div className="flex items-center gap-2">
            <StatusBadge tone="teal">
              {totalMatching} {text('events', 'টি ইভেন্ট')}
            </StatusBadge>
            <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => void load(null)}>
              <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
              {text('Refresh', 'রিফ্রেশ')}
            </Button>
          </div>
        }
      />

      {error && (
        <div role="alert" className="flex items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
          <span>{error}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void load(null)}>
            {text('Retry', 'আবার চেষ্টা')}
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-end gap-2 rounded-xl border border-border bg-card p-3 shadow-card">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-ink-400" aria-hidden="true" />
          <Input
            aria-label={text('Search audit events', 'অডিট খুঁজুন')}
            placeholder={text('Search event type, source ID, or payload…', 'ইভেন্ট, আইডি বা তথ্য খুঁজুন…')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-8"
          />
        </div>
        <Input
          aria-label={text('Exact event type', 'ইভেন্ট টাইপ')}
          placeholder={text('Event type (e.g. EXPENSE_POSTED)', 'ইভেন্ট টাইপ')}
          value={eventType}
          onChange={(e) => setEventType(e.target.value)}
          className="w-56"
        />
        <Input
          type="date"
          aria-label={text('From date', 'শুরুর তারিখ')}
          value={fromDate}
          onChange={(e) => setFromDate(e.target.value)}
          className="w-36"
        />
        <Input
          type="date"
          aria-label={text('To date', 'শেষ তারিখ')}
          value={toDate}
          onChange={(e) => setToDate(e.target.value)}
          className="w-36"
        />
      </div>

      <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-card">
        <table data-erp-table="" className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-border bg-ink-50/70 text-xs font-medium text-ink-600">
              <th className="w-8 px-3 py-2.5" aria-label={text('Expand', 'খুলুন')} />
              <th className="px-3 py-2.5">{text('Timestamp', 'সময়')}</th>
              <th className="px-3 py-2.5">{text('Event Type', 'ইভেন্ট')}</th>
              <th className="px-3 py-2.5">{text('Actor', 'ব্যবহারকারী')}</th>
              <th className="px-3 py-2.5">{text('Summary', 'সংক্ষেপ')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border text-[13px] text-ink">
            {loading && rows.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-3 py-8 text-center text-ink-500">
                  {text('Loading audit events…', 'অডিট ইভেন্ট লোড হচ্ছে…')}
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-3 py-10 text-center text-ink-500">
                  <ShieldCheck className="mx-auto mb-2 size-6 text-ink-300" aria-hidden="true" />
                  {text('No audit events found.', 'কোনো অডিট ইভেন্ট পাওয়া যায়নি।')}
                </td>
              </tr>
            ) : (
              rows.map((ev) => {
                const isOpen = Boolean(expanded[ev.id]);
                const summaryPairs = Object.entries(ev.payload)
                  .slice(0, 3)
                  .map(([k, v]) => `${k}: ${typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}`)
                  .join(' · ');
                return (
                  <Fragment key={ev.id}>
                    <tr className="hover:bg-ink-50/50" data-audit-row={ev.eventType}>
                      <td className="px-3 py-2.5 align-top">
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          aria-label={text('Toggle audit payload', 'বিস্তারিত দেখুন')}
                          onClick={() => setExpanded((prev) => ({ ...prev, [ev.id]: !prev[ev.id] }))}
                          className="rounded p-1 text-ink-500 hover:bg-ink-100 hover:text-ink"
                        >
                          {isOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                        </button>
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <div className="font-medium text-ink">{ev.createdAt.slice(0, 10)}</div>
                        <div data-table-helper="" className="text-[11px] text-ink-500">
                          {(() => {
                            const d = new Date(ev.createdAt);
                            return Number.isNaN(d.getTime())
                              ? ev.createdAt.slice(11, 19)
                              : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
                          })()}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <StatusBadge tone="ink">{ev.eventType}</StatusBadge>
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <div className="font-medium text-ink">{ev.actorName ?? ev.actorId.slice(0, 10)}</div>
                        <div data-table-helper="" className="text-[11px] text-ink-500">
                          {ev.sourceId.slice(0, 12)}…
                        </div>
                      </td>
                      <td className="px-3 py-2.5 align-top text-ink-600">{summaryPairs || '—'}</td>
                    </tr>
                    {isOpen && (
                      <tr className="bg-ink-50/40">
                        <td colSpan={5} className="px-6 py-2.5">
                          <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-2.5 font-sans text-xs text-ink">
                            {JSON.stringify(ev.payload, null, 2)}
                          </pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })
            )}
          </tbody>
        </table>
        {hasMore && (
          <div className="border-t border-border p-3 text-center">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loadingMore}
              onClick={() => void load(nextCursor)}
            >
              {loadingMore ? text('Loading…', 'লোড হচ্ছে…') : text('Load more', 'আরো দেখুন')}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
