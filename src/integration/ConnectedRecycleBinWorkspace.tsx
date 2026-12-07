import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, ArchiveRestore, Eye, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { PageHeader } from '../components/PageHeader';
import { Badge } from '../components/Badge';
import { Button } from '../components/Button';
import { Input } from '../components/Input';
import { AppSelect } from '../components/AppSelect';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/Table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/Dialog';
import { useUiCopy } from '../i18n/useUiCopy';
import { useSession } from './SessionProvider.tsx';
import { ApiError } from './errors.ts';
import {
  fetchRecycleBin,
  fetchRecycleBinItem,
  purgeExpiredRecycleBin,
  purgeRecycleBinItem,
  restoreRecycleBinItem,
  type RecycleBinDetailDto,
  type RecycleBinEntryDto,
  type RecycleBinListDto,
  type RecycleEntityKind,
  type RecycleModule,
  type RecycleState,
} from './recycle-offline.ts';

const MODULE_TABS: Array<{ id: 'ALL' | RecycleModule; label: string; bn: string }> = [
  { id: 'ALL', label: 'All modules', bn: 'সব বিভাগ' },
  { id: 'SALES', label: 'Sales', bn: 'বিক্রি' },
  { id: 'PURCHASES', label: 'Purchases', bn: 'ক্রয়' },
  { id: 'PRODUCTS', label: 'Products', bn: 'পণ্য' },
  { id: 'PARTIES', label: 'Parties', bn: 'পার্টি' },
  { id: 'EXPENSES', label: 'Expenses', bn: 'খরচ' },
  { id: 'CATALOG', label: 'Catalog', bn: 'ক্যাটালগ' },
];

const KIND_LABELS: Record<RecycleEntityKind, { en: string; bn: string }> = {
  SALE_DRAFT: { en: 'Sale Draft', bn: 'বিক্রি খসড়া' },
  PURCHASE_DRAFT: { en: 'Purchase Draft', bn: 'ক্রয় খসড়া' },
  QUOTATION: { en: 'Quotation Draft', bn: 'কোটেশন খসড়া' },
  PRODUCT: { en: 'Product', bn: 'পণ্য' },
  PARTY: { en: 'Party', bn: 'পার্টি' },
  EXPENSE_CATEGORY: { en: 'Expense Category', bn: 'খরচের ধরন' },
  CATEGORY: { en: 'Category', bn: 'ক্যাটাগরি' },
  BRAND: { en: 'Brand', bn: 'ব্র্যান্ড' },
  UNIT: { en: 'Unit', bn: 'একক' },
};

const MODULE_LINKS: Record<RecycleModule, string> = {
  SALES: '/app/pos',
  PURCHASES: '/app/purchases/new',
  PRODUCTS: '/app/products',
  PARTIES: '/app/parties',
  EXPENSES: '/app/expenses',
  CATALOG: '/app/products',
};

function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  return iso.replace('T', ' ').slice(0, 16);
}

function errMsg(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.message) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function stateBadgeProps(state: RecycleState): {
  variant: 'outline' | 'secondary' | 'destructive';
  className: string;
} {
  if (state === 'DELETED') {
    return { variant: 'outline', className: 'border-amber-300 bg-amber-50 text-amber-800' };
  }
  if (state === 'RESTORED') {
    return { variant: 'outline', className: 'border-teal-300 bg-teal-50 text-teal-800' };
  }
  if (state === 'EXPIRED') {
    return { variant: 'destructive', className: '' };
  }
  return { variant: 'secondary', className: '' };
}

export function ConnectedRecycleBinWorkspace() {
  const { snapshot } = useSession();
  const { text } = useUiCopy();
  const textRef = useRef(text);
  textRef.current = text;

  const isAuth = snapshot.status === 'authenticated';
  const token = isAuth ? snapshot.accessToken : '';
  const permissions = isAuth ? snapshot.permissions : [];
  const canView = permissions.includes('recovery.view');
  const canRestorePerm = permissions.includes('recovery.restore');
  const canPurgePerm = permissions.includes('recovery.purge');

  const [moduleFilter, setModuleFilter] = useState<'ALL' | RecycleModule>('ALL');
  const [stateFilter, setStateFilter] = useState<'ALL' | RecycleState>('DELETED');
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');

  const [items, setItems] = useState<RecycleBinEntryDto[]>([]);
  const [counts, setCounts] = useState<RecycleBinListDto['counts']>({
    deleted: 0,
    expiringSoon: 0,
    restored: 0,
    purged: 0,
    expired: 0,
  });
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const loadSeqRef = useRef(0);

  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailItem, setDetailItem] = useState<RecycleBinDetailDto | null>(null);

  const [purgeTarget, setPurgeTarget] = useState<RecycleBinEntryDto | null>(null);
  const [purgeConfirmText, setPurgeConfirmText] = useState('');
  const [purgeError, setPurgeError] = useState<string | null>(null);

  const loadList = useCallback(
    async (cursor?: string) => {
      if (!token || !canView) {
        setLoading(false);
        return;
      }
      const seq = ++loadSeqRef.current;
      if (cursor) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await fetchRecycleBin(token, {
          state: stateFilter,
          module: moduleFilter === 'ALL' ? undefined : moduleFilter,
          search: appliedSearch || undefined,
          cursor,
          limit: 50,
        });
        if (seq !== loadSeqRef.current) return;
        setCounts(res.counts);
        setNextCursor(res.nextCursor);
        if (cursor) {
          setItems((prev) => [...prev, ...res.items]);
        } else {
          setItems(res.items);
        }
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setError(errMsg(err, textRef.current('Failed to load Recycle Bin records.', 'রিসাইকেল বিনের তথ্য লোড করা যায়নি।')));
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [token, canView, stateFilter, moduleFilter, appliedSearch],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const handleOpenDetails = async (entry: RecycleBinEntryDto) => {
    if (!token || !canView) return;
    setDetailOpen(true);
    setDetailLoading(true);
    setDetailItem(null);
    setError(null);
    try {
      const full = await fetchRecycleBinItem(token, entry.id);
      setDetailItem(full);
    } catch (err) {
      setError(errMsg(err, text('Failed to load recovery details.', 'বিস্তারিত তথ্য লোড করা যায়নি।')));
      setDetailOpen(false);
    } finally {
      setDetailLoading(false);
    }
  };

  const handleRestore = async (entry: RecycleBinEntryDto) => {
    if (!token || !canRestorePerm) return;
    setBusyId(`restore:${entry.id}`);
    setError(null);
    setNotice(null);
    try {
      await restoreRecycleBinItem(token, entry.id);
      await loadList();
      setNotice(
        text(
          `Restored "${entry.label}" back to its original module.`,
          `"${entry.label}" আগের মডিউলে ফিরিয়ে আনা হয়েছে।`,
        ),
      );
    } catch (err) {
      setError(errMsg(err, text('Could not restore record.', 'তথ্য ফিরিয়ে আনা যায়নি।')));
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmPurge = async () => {
    if (!token || !purgeTarget || !canPurgePerm) return;
    setBusyId(`purge:${purgeTarget.id}`);
    setPurgeError(null);
    setNotice(null);
    try {
      const targetLabel = purgeTarget.label;
      const res = await purgeRecycleBinItem(token, purgeTarget.id);
      setPurgeTarget(null);
      setPurgeConfirmText('');
      await loadList();
      setNotice(
        res.hardDeletedSource
          ? text(
              `Permanently deleted "${targetLabel}" and removed its unreferenced record.`,
              `"${targetLabel}" স্থায়ীভাবে মুছে ফেলা হয়েছে।`,
            )
          : text(
              `Purged "${targetLabel}" from Recycle Bin (audit identity preserved).`,
              `"${targetLabel}" রিসাইকেল বিন থেকে স্থায়ীভাবে মোছা হয়েছে।`,
            ),
      );
    } catch (err) {
      setPurgeError(errMsg(err, text('Permanent delete failed.', 'স্থায়ীভাবে মোছা যায়নি।')));
    } finally {
      setBusyId(null);
    }
  };

  const handlePurgeExpired = async () => {
    if (!token || !canPurgePerm) return;
    setBusyId('purge-expired');
    setError(null);
    setNotice(null);
    try {
      const res = await purgeExpiredRecycleBin(token);
      await loadList();
      setNotice(
        text(
          `Expired cleanup completed: ${res.expiredCount} expired, ${res.purgedPurchaseDrafts} purchase draft(s) purged.`,
          `মেয়াদোত্তীর্ণ পরিষ্কার সম্পন্ন: ${res.expiredCount}টি মেয়াদোত্তীর্ণ, ${res.purgedPurchaseDrafts}টি ক্রয় খসড়া মুছে ফেলা হয়েছে।`,
        ),
      );
    } catch (err) {
      setError(errMsg(err, text('Failed to purge expired entries.', 'মেয়াদোত্তীর্ণ তথ্য পরিষ্কার করা যায়নি।')));
    } finally {
      setBusyId(null);
    }
  };

  if (!canView) {
    return (
      <div className="min-w-0 space-y-4" data-connected-recycle-bin="">
        <PageHeader
          title="Recycle Bin"
          titleBn="রিসাইকেল বিন"
          description="30-day recovery for non-posted drafts and soft-archived master records."
          descriptionBn="অপোস্টেড খসড়া ও আর্কাইভ করা মাস্টার তথ্যের ৩০ দিনের পুনরুদ্ধার।"
        />
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-[13px] text-amber-900"
        >
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-700" aria-hidden="true" />
          <p>
            {text(
              'You do not have permission (recovery.view) to access the Recycle Bin.',
              'রিসাইকেল বিন দেখার অনুমতি (recovery.view) আপনার নেই।',
            )}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-4" data-connected-recycle-bin="">
      <PageHeader
        title={`Recycle Bin (${counts.deleted})`}
        titleBn={`রিসাইকেল বিন (${counts.deleted})`}
        description="Recover deleted drafts and archived master records within 30 days with original identity."
        descriptionBn="মুছে ফেলা খসড়া ও আর্কাইভ করা মাস্টার তথ্য ৩০ দিনের মধ্যে আগের পরিচয়ে ফিরিয়ে আনুন।"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {canPurgePerm && counts.expired > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busyId === 'purge-expired'}
                onClick={() => void handlePurgeExpired()}
              >
                <Trash2 className="mr-1.5 size-3.5" aria-hidden="true" />
                {text('Purge expired', 'মেয়াদ শেষ মুছুন')} ({counts.expired})
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loading}
              onClick={() => void loadList()}
            >
              <RefreshCw className={`mr-1.5 size-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
              {text('Refresh', 'রিফ্রেশ')}
            </Button>
          </div>
        }
      />

      <div
        role="note"
        className="flex items-start gap-2.5 rounded-xl border border-teal-200 bg-teal-50/70 px-3.5 py-2.5 text-xs text-teal-900"
      >
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-teal-700" aria-hidden="true" />
        <p className="min-w-0 leading-relaxed">
          {text(
            '30-day recovery applies only to non-posted drafts and soft-archived master records. Posted invoices, purchases, returns, expenses, payments, and journals are immutable and are corrected strictly via Void or Return.',
            '৩০ দিনের পুনরুদ্ধার কেবল অপোস্টেড খসড়া ও আর্কাইভ করা মাস্টার তথ্যের জন্য। পোস্ট করা বিল, ক্রয়, রিটার্ন, খরচ, পেমেন্ট ও জার্নাল অপরিবর্তনীয় এবং কেবল বাতিল বা রিটার্নের মাধ্যমে সংশোধন হয়।',
          )}
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <div className="rounded-xl border border-border bg-card px-3.5 py-3 shadow-card">
          <p className="text-[11px] font-medium text-ink-500">{text('Recoverable', 'পুনরুদ্ধারযোগ্য')}</p>
          <p className="mt-1 text-lg font-semibold text-ink" data-recycle-count-deleted="">
            {counts.deleted}
          </p>
        </div>
        <div className="rounded-xl border border-border bg-card px-3.5 py-3 shadow-card">
          <p className="text-[11px] font-medium text-ink-500">{text('Expiring ≤ 7d', 'মেয়াদ ≤ ৭ দিন')}</p>
          <p className="mt-1 text-lg font-semibold text-amber-700">{counts.expiringSoon}</p>
        </div>
        <div className="rounded-xl border border-border bg-card px-3.5 py-3 shadow-card">
          <p className="text-[11px] font-medium text-ink-500">{text('Restored', 'ফিরিয়ে আনা')}</p>
          <p className="mt-1 text-lg font-semibold text-teal-700" data-recycle-count-restored="">
            {counts.restored}
          </p>
        </div>
        <div className="rounded-xl border border-border bg-card px-3.5 py-3 shadow-card">
          <p className="text-[11px] font-medium text-ink-500">{text('Expired', 'মেয়াদ শেষ')}</p>
          <p className="mt-1 text-lg font-semibold text-rose-700">{counts.expired}</p>
        </div>
        <div className="rounded-xl border border-border bg-card px-3.5 py-3 shadow-card">
          <p className="text-[11px] font-medium text-ink-500">{text('Purged', 'স্থায়ী মোছা')}</p>
          <p className="mt-1 text-lg font-semibold text-ink-600" data-recycle-count-purged="">
            {counts.purged}
          </p>
        </div>
      </div>

      {notice && (
        <div
          role="status"
          className="rounded-xl border border-teal-200 bg-teal-50 px-3.5 py-2.5 text-[13px] text-teal-900"
        >
          {notice}
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-[13px] text-rose-900"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-rose-600" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      <div role="tablist" aria-label={text('Recycle Bin modules', 'রিসাইকেল বিন বিভাগ')} className="flex flex-wrap gap-1.5 border-b border-border pb-2">
        {MODULE_TABS.map((tab) => {
          const active = moduleFilter === tab.id;
          return (
            <Button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              variant={active ? 'default' : 'ghost'}
              size="sm"
              onClick={() => setModuleFilter(tab.id)}
            >
              {text(tab.label, tab.bn)}
            </Button>
          );
        })}
      </div>

      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setAppliedSearch(searchInput.trim());
        }}
      >
        <div className="min-w-[220px] flex-1">
          <Input
            aria-label={text('Search deleted records', 'মুছে ফেলা তথ্য খুঁজুন')}
            placeholder={text('Search by record name or label…', 'তথ্যের নাম দিয়ে খুঁজুন…')}
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
        </div>
        <Button type="submit" variant="outline" size="sm">
          {text('Search', 'খুঁজুন')}
        </Button>
        <div className="w-48">
          <AppSelect
            label={text('Status', 'অবস্থা')}
            value={stateFilter}
            onChange={(v) => setStateFilter(v as 'ALL' | RecycleState)}
            options={[
              { value: 'DELETED', label: text('Recoverable (Deleted)', 'পুনরুদ্ধারযোগ্য') },
              { value: 'RESTORED', label: text('Restored', 'ফিরিয়ে আনা') },
              { value: 'EXPIRED', label: text('Expired', 'মেয়াদ শেষ') },
              { value: 'PURGED', label: text('Permanently purged', 'স্থায়ীভাবে মোছা') },
              { value: 'ALL', label: text('All statuses', 'সব অবস্থা') },
            ]}
          />
        </div>
      </form>

      <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-card">
        <Table data-erp-table="">
          <TableHeader>
            <TableRow>
              <TableHead>{text('Record', 'তথ্য')}</TableHead>
              <TableHead>{text('Module / Type', 'বিভাগ / ধরন')}</TableHead>
              <TableHead>{text('Deleted / Expires', 'মোছা / মেয়াদ')}</TableHead>
              <TableHead>{text('Status', 'অবস্থা')}</TableHead>
              <TableHead data-erp-action-col="" className="sticky right-0 z-10 bg-card pr-3 text-right">{text('Actions', 'কাজ')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && items.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="py-8 text-center text-ink-500">
                  {text('Loading Recycle Bin…', 'রিসাইকেল বিন লোড হচ্ছে…')}
                </TableCell>
              </TableRow>
            ) : items.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="py-8 text-center text-ink-500">
                  {text('No records match these filters.', 'এই ফিল্টারে কোনো তথ্য পাওয়া যায়নি।')}
                </TableCell>
              </TableRow>
            ) : (
              items.map((entry) => {
                const kindLabel = KIND_LABELS[entry.entityKind];
                const canRestore = canRestorePerm && entry.state === 'DELETED' && entry.daysRemaining > 0;
                const canPurge = canPurgePerm && (entry.state === 'DELETED' || entry.state === 'EXPIRED');
                return (
                  <TableRow key={entry.id} data-recycle-row={entry.id}>
                    <TableCell>
                      <div className="font-medium text-ink">{entry.label}</div>
                      <p data-table-helper="">
                        {text('By', 'দ্বারা')} {entry.deletedByName || entry.deletedById}
                      </p>
                    </TableCell>
                    <TableCell>
                      <div>{text(kindLabel.en, kindLabel.bn)}</div>
                      <p data-table-helper="">{entry.module}</p>
                    </TableCell>
                    <TableCell>
                      <div>{formatDateTime(entry.deletedAt)}</div>
                      <p data-table-helper="">
                        {entry.state === 'DELETED'
                          ? text(
                              `Expires ${formatDateTime(entry.expiresAt)} (${entry.daysRemaining}d left)`,
                              `মেয়াদ ${formatDateTime(entry.expiresAt)} (${entry.daysRemaining} দিন বাকি)`,
                            )
                          : formatDateTime(entry.expiresAt)}
                      </p>
                    </TableCell>
                    <TableCell>
                      {(() => {
                        const badge = stateBadgeProps(entry.state);
                        return (
                          <Badge variant={badge.variant} className={badge.className}>
                            {entry.state === 'DELETED'
                              ? text('Deleted', 'মুছে ফেলা')
                              : entry.state === 'RESTORED'
                                ? text('Restored', 'ফিরিয়ে আনা')
                                : entry.state === 'EXPIRED'
                                  ? text('Expired', 'মেয়াদ শেষ')
                                  : text('Purged', 'স্থায়ী মোছা')}
                          </Badge>
                        );
                      })()}
                    </TableCell>
                    <TableCell data-erp-action-col="" className="sticky right-0 z-10 bg-card pr-3 text-right">
                      <div className="inline-flex flex-nowrap items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="gap-1 whitespace-nowrap"
                          aria-label={text('Details', 'বিস্তারিত')}
                          title={text('Details', 'বিস্তারিত')}
                          onClick={() => void handleOpenDetails(entry)}
                        >
                          <Eye className="size-3.5" aria-hidden="true" />
                          <span className="hidden sm:inline">{text('Details', 'বিস্তারিত')}</span>
                        </Button>
                        {entry.state === 'RESTORED' ? (
                          <Link
                            to={
                              entry.entityKind === 'QUOTATION'
                                ? `/app/quotations?quote=${encodeURIComponent(entry.sourceId)}`
                                : MODULE_LINKS[entry.module]
                            }
                            title={text('Open', 'খুলুন')}
                            className="inline-flex h-9 items-center whitespace-nowrap rounded-md border border-border bg-card px-2.5 text-xs font-medium text-teal-700 hover:bg-ink-50 sm:px-3"
                          >
                            {text('Open', 'খুলুন')}
                          </Link>
                        ) : (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="gap-1 whitespace-nowrap"
                            aria-label={text('Restore', 'ফেরান')}
                            title={text('Restore', 'ফেরান')}
                            disabled={!canRestore || busyId === `restore:${entry.id}`}
                            onClick={() => void handleRestore(entry)}
                          >
                            <ArchiveRestore className="size-3.5" aria-hidden="true" />
                            <span className="hidden sm:inline">{text('Restore', 'ফেরান')}</span>
                          </Button>
                        )}
                        {canPurge && (
                          <Button
                            type="button"
                            variant="destructive"
                            size="sm"
                            className="gap-1 whitespace-nowrap"
                            aria-label={text('Delete permanently', 'স্থায়ী মুছুন')}
                            title={text('Delete permanently', 'স্থায়ী মুছুন')}
                            disabled={busyId === `purge:${entry.id}`}
                            onClick={() => {
                              setPurgeTarget(entry);
                              setPurgeConfirmText('');
                              setPurgeError(null);
                            }}
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                            <span className="hidden sm:inline">{text('Delete permanently', 'স্থায়ী মুছুন')}</span>
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      {nextCursor && (
        <div className="flex justify-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loadingMore}
            onClick={() => void loadList(nextCursor)}
          >
            {loadingMore ? text('Loading…', 'লোড হচ্ছে…') : text('Load more', 'আরও দেখুন')}
          </Button>
        </div>
      )}

      {/* Detail inspection dialog */}
      <Dialog open={detailOpen} onOpenChange={(open) => !open && setDetailOpen(false)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{detailItem?.label || text('Recovery Details', 'পুনরুদ্ধারের বিবরণ')}</DialogTitle>
            <DialogDescription>
              {text(
                'Original source identity and archived snapshot preserved for 30-day recovery.',
                '৩০ দিনের পুনরুদ্ধারের জন্য সংরক্ষিত মূল পরিচয় ও স্ন্যাপশট।',
              )}
            </DialogDescription>
          </DialogHeader>
          {detailLoading || !detailItem ? (
            <p className="py-4 text-[13px] text-ink-500">{text('Loading snapshot…', 'স্ন্যাপশট লোড হচ্ছে…')}</p>
          ) : (
            <div className="space-y-3 text-[13px]">
              <dl className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-ink-50/40 p-3 text-xs">
                <div>
                  <dt className="text-ink-500">{text('Type', 'ধরন')}</dt>
                  <dd className="font-medium text-ink">
                    {text(KIND_LABELS[detailItem.entityKind].en, KIND_LABELS[detailItem.entityKind].bn)}
                  </dd>
                </div>
                <div>
                  <dt className="text-ink-500">{text('State', 'অবস্থা')}</dt>
                  <dd className="font-medium text-ink">{detailItem.state}</dd>
                </div>
                <div>
                  <dt className="text-ink-500">{text('Deleted by', 'মুছেছেন')}</dt>
                  <dd className="font-medium text-ink">{detailItem.deletedByName || detailItem.deletedById}</dd>
                </div>
                <div>
                  <dt className="text-ink-500">{text('Expires at', 'মেয়াদ')}</dt>
                  <dd className="font-medium text-ink">{formatDateTime(detailItem.expiresAt)}</dd>
                </div>
                {detailItem.restoredAt && (
                  <div className="col-span-2">
                    <dt className="text-ink-500">{text('Restored', 'ফিরিয়ে আনা')}</dt>
                    <dd className="font-medium text-teal-700">
                      {detailItem.restoredByName || detailItem.restoredById} · {formatDateTime(detailItem.restoredAt)}
                    </dd>
                  </div>
                )}
              </dl>
              <div>
                <p className="mb-1 text-xs font-medium text-ink-600">{text('Archived payload snapshot', 'আর্কাইভ করা তথ্য')}</p>
                <pre className="max-h-56 overflow-auto rounded-lg border border-border bg-ink-50/60 p-3 text-[11px] text-ink-700">
                  {JSON.stringify(detailItem.snapshot, null, 2)}
                </pre>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDetailOpen(false)}>
              {text('Close', 'বন্ধ')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Owner permanent purge confirmation dialog */}
      <Dialog open={purgeTarget !== null} onOpenChange={(open) => !open && setPurgeTarget(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{text('Delete permanently?', 'স্থায়ীভাবে মুছবেন?')}</DialogTitle>
            <DialogDescription>
              {text(
                'This record can no longer be restored from the Recycle Bin. Type the exact record label below to confirm.',
                'এই তথ্য আর রিসাইকেল বিন থেকে ফেরানো যাবে না। নিশ্চিত করতে নিচে ঠিক একই নাম লিখুন।',
              )}
            </DialogDescription>
          </DialogHeader>
          {purgeTarget && (
            <div className="space-y-3">
              <p className="rounded-md border border-border bg-ink-50 px-3 py-2 text-[13px] font-medium text-ink">
                {purgeTarget.label}
              </p>
              <label className="block space-y-1 text-xs font-medium text-ink-700">
                <span>{text('Type record label to confirm', 'নিশ্চিত করতে নাম লিখুন')}</span>
                <Input
                  aria-label={text('Confirmation text', 'নিশ্চিতকরণের লেখা')}
                  value={purgeConfirmText}
                  onChange={(e) => setPurgeConfirmText(e.target.value)}
                  placeholder={purgeTarget.label}
                />
              </label>
              {purgeError && (
                <p role="alert" className="text-xs text-rose-700">
                  {purgeError}
                </p>
              )}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setPurgeTarget(null)}>
              {text('Cancel', 'বাতিল')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={!purgeTarget || purgeConfirmText !== purgeTarget.label || busyId === `purge:${purgeTarget.id}`}
              onClick={() => void handleConfirmPurge()}
            >
              {text('Delete permanently', 'স্থায়ীভাবে মুছুন')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
