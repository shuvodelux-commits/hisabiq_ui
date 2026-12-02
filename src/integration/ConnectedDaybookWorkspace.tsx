import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, BookOpen, ChevronDown, ChevronRight, RefreshCw, Search } from 'lucide-react';
import { PageHeader } from '../components/PageHeader';
import { Button } from '../components/Button';
import { Input } from '../components/Input';
import { AppSelect } from '../components/AppSelect';
import { StatusBadge } from '../components/StatusBadge';
import { useUiCopy } from '../i18n/useUiCopy';
import { useSession } from './SessionProvider.tsx';
import { ApiError } from './errors.ts';
import {
  canViewDaybook,
  fetchDaybook,
  type ServerDaybookEntry,
} from './ops.ts';

const SOURCE_TYPES = [
  '',
  'SALE',
  'SALE_VOID',
  'SALE_RETURN',
  'PURCHASE',
  'PURCHASE_LANDED_COST',
  'PURCHASE_VOID',
  'PURCHASE_RETURN',
  'EXPENSE',
  'EXPENSE_PAYMENT',
  'EXPENSE_VOID',
  'CUSTOMER_PAYMENT',
  'CUSTOMER_PAYMENT_VOID',
  'SUPPLIER_PAYMENT',
  'SUPPLIER_PAYMENT_VOID',
  'MONEY_MOVEMENT',
  'MONEY_ACCOUNT_OPENING',
  'OPENING_BALANCE',
  'CASH_SESSION_OPEN',
  'CASH_SESSION_CLOSE_VARIANCE',
  'INVENTORY_ADJUSTMENT',
] as const;

function formatMoney(minor: number): string {
  const neg = minor < 0;
  const abs = Math.abs(minor) / 100;
  const str = abs.toLocaleString('en-US', {
    minimumFractionDigits: minor % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `${neg ? '-' : ''}৳${str}`;
}

/**
 * Connected Daybook Workspace (Phase 6B — MOD-016).
 * Displays authoritative, RBAC-scoped double-entry journal entries from GET /api/v1/daybook.
 */
export function ConnectedDaybookWorkspace() {
  const { snapshot } = useSession();
  const { text } = useUiCopy();

  const auth = snapshot.status === 'authenticated' ? snapshot : null;
  const accessToken = auth?.accessToken ?? '';
  const principalKey = auth ? `${auth.tenantId}:${auth.userId}` : 'anon';
  const perms = useMemo(() => auth?.permissions ?? [], [auth]);
  const allowed = canViewDaybook(perms);

  const [entries, setEntries] = useState<ServerDaybookEntry[]>([]);
  const [summary, setSummary] = useState<{ entryCount: number; totalDebitMinor: number; totalCreditMinor: number } | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [sourceType, setSourceType] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search), 180);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    setEntries([]);
    setSummary(null);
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
        const res = await fetchDaybook(
          accessToken,
          {
            search: debouncedSearch.trim() || undefined,
            sourceType: sourceType || undefined,
            fromDate: fromDate || undefined,
            toDate: toDate || undefined,
            cursor: cursor || undefined,
            limit: 25,
          },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setEntries((prev) => (cursor ? [...prev, ...res.data] : res.data));
        setSummary(res.summary);
        setNextCursor(res.page.nextCursor);
        setHasMore(res.page.hasMore);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(
          err instanceof ApiError
            ? err.message
            : textRef.current('Could not load daybook entries.', 'ডে-বুক লোড করা যায়নি।'),
        );
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [accessToken, allowed, debouncedSearch, sourceType, fromDate, toDate],
  );

  useEffect(() => {
    void load(null);
    return () => abortRef.current?.abort();
  }, [load]);

  if (!allowed) {
    return (
      <section data-connected-daybook="" className="mx-auto max-w-2xl rounded-xl border border-border bg-card p-6 text-center shadow-card">
        <AlertTriangle className="mx-auto mb-2 size-6 text-warning" aria-hidden="true" />
        <h2 className="text-base font-semibold text-ink">{text('Daybook access restricted', 'ডে-বুকের অনুমতি নেই')}</h2>
        <p className="mt-1 text-[13px] text-ink-500">
          {text(
            'Your role requires cash.daily.view or audit.event.view to inspect the daybook.',
            'ডে-বুক দেখার জন্য cash.daily.view অথবা audit.event.view অনুমতি প্রয়োজন।',
          )}
        </p>
      </section>
    );
  }

  const isBalanced = summary ? summary.totalDebitMinor === summary.totalCreditMinor : true;

  return (
    <section data-connected-daybook="" className="space-y-4">
      <PageHeader
        title={text('Daybook', 'ডে-বুক')}
        titleBn="দৈনিক লেনদেন"
        description={text(
          'Authoritative double-entry journal register scoped to your role permissions.',
          'আপনার অনুমতি অনুযায়ী অনুমোদিত ডাবল-এন্ট্রি জার্নাল খাতা।',
        )}
        actions={
          <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => void load(null)}>
            <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            {text('Refresh', 'রিফ্রেশ')}
          </Button>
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

      {summary && (
        <div className="grid gap-3 sm:grid-cols-3" data-daybook-summary="">
          <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
            <p className="text-xs text-ink-500">{text('Matching Journal Entries', 'মোট জার্নাল এন্ট্রি')}</p>
            <p className="mt-1 text-lg font-semibold text-ink">{summary.entryCount}</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
            <p className="text-xs text-ink-500">{text('Total Debit', 'মোট ডেবিট')}</p>
            <p className="mt-1 text-lg font-semibold text-ink">{formatMoney(summary.totalDebitMinor)}</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
            <div className="flex items-center justify-between">
              <p className="text-xs text-ink-500">{text('Total Credit', 'মোট ক্রেডিট')}</p>
              <StatusBadge tone={isBalanced ? 'success' : 'danger'}>
                {isBalanced ? text('Balanced', 'সমতা ঠিক') : text('Imbalance', 'অসমতা')}
              </StatusBadge>
            </div>
            <p className="mt-1 text-lg font-semibold text-ink">{formatMoney(summary.totalCreditMinor)}</p>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-end gap-2 rounded-xl border border-border bg-card p-3 shadow-card">
        <div className="relative min-w-[200px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-ink-400" aria-hidden="true" />
          <Input
            aria-label={text('Search daybook', 'ডে-বুক খুঁজুন')}
            placeholder={text('Search source type, ID, or GL account…', 'সোর্স টাইপ, আইডি বা অ্যাকাউন্ট খুঁজুন…')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-8"
          />
        </div>
        <div className="w-48">
          <AppSelect
            label={text('Filter source type', 'ধরন বাছুন')}
            value={sourceType}
            onChange={setSourceType}
            options={[
              { value: '', label: text('All sources', 'সব ধরনের লেনদেন') },
              ...SOURCE_TYPES.filter(Boolean).map((st) => ({ value: st, label: st })),
            ]}
          />
        </div>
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
              <th className="px-3 py-2.5">{text('Date', 'তারিখ')}</th>
              <th className="px-3 py-2.5">{text('Source Type', 'ধরন')}</th>
              <th className="px-3 py-2.5">{text('Accounts', 'অ্যাকাউন্টসমূহ')}</th>
              <th className="px-3 py-2.5 text-right">{text('Debit', 'ডেবিট')}</th>
              <th className="px-3 py-2.5 text-right">{text('Credit', 'ক্রেডিট')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border text-[13px] text-ink">
            {loading && entries.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-3 py-8 text-center text-ink-500">
                  {text('Loading daybook…', 'ডে-বুক লোড হচ্ছে…')}
                </td>
              </tr>
            ) : entries.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-3 py-10 text-center text-ink-500">
                  <BookOpen className="mx-auto mb-2 size-6 text-ink-300" aria-hidden="true" />
                  {text('No journal entries match the current filter.', 'কোনো জার্নাল এন্ট্রি পাওয়া যায়নি।')}
                </td>
              </tr>
            ) : (
              entries.map((entry) => {
                const isOpen = Boolean(expanded[entry.id]);
                return (
                  <Fragment key={entry.id}>
                    <tr className="hover:bg-ink-50/50" data-daybook-row={entry.sourceType}>
                      <td className="px-3 py-2.5 align-top">
                        <button
                          type="button"
                          aria-expanded={isOpen}
                          aria-label={text('Toggle journal lines', 'জার্নাল লাইন দেখুন')}
                          onClick={() => setExpanded((prev) => ({ ...prev, [entry.id]: !prev[entry.id] }))}
                          className="rounded p-1 text-ink-500 hover:bg-ink-100 hover:text-ink"
                        >
                          {isOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                        </button>
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <div className="font-medium text-ink">{entry.businessDate}</div>
                        <div data-table-helper="" className="text-[11px] text-ink-500">
                          {(() => {
                            const d = new Date(entry.createdAt);
                            return Number.isNaN(d.getTime())
                              ? entry.createdAt.slice(11, 19)
                              : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
                          })()}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 align-top">
                        <StatusBadge tone="teal">{entry.sourceType}</StatusBadge>
                        <div data-table-helper="" className="mt-0.5 text-[11px] text-ink-500">
                          {entry.sourceId.slice(0, 12)}…
                        </div>
                      </td>
                      <td className="px-3 py-2.5 align-top text-ink-600">
                        {entry.lines.map((l) => l.accountName).join(' · ')}
                      </td>
                      <td className="px-3 py-2.5 align-top text-right font-medium">
                        {formatMoney(entry.totalDebitMinor)}
                      </td>
                      <td className="px-3 py-2.5 align-top text-right font-medium">
                        {formatMoney(entry.totalCreditMinor)}
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="bg-ink-50/40">
                        <td colSpan={6} className="px-6 py-2.5">
                          <div className="space-y-1 text-xs">
                            {entry.lines.map((l) => (
                              <div key={l.id} className="flex items-center justify-between gap-2 border-b border-border/60 py-1 last:border-b-0">
                                <span>
                                  <span className="font-medium text-ink">{l.accountName}</span>{' '}
                                  <span className="text-[11px] text-ink-500">({l.accountCode})</span>
                                </span>
                                <span className={l.amountSignedMinor > 0 ? 'font-medium text-teal-700' : 'font-medium text-warning'}>
                                  {l.amountSignedMinor > 0
                                    ? `${text('DR', 'ডেবিট')} ${formatMoney(l.amountSignedMinor)}`
                                    : `${text('CR', 'ক্রেডিট')} ${formatMoney(-l.amountSignedMinor)}`}
                                </span>
                              </div>
                            ))}
                          </div>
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
