import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Ban,
  CheckCircle2,
  Eye,
  FolderCog,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Wallet,
} from 'lucide-react';
import { PageHeader } from '../components/PageHeader';
import { Button } from '../components/Button';
import { Input } from '../components/Input';
import { AppSelect } from '../components/AppSelect';
import { StatusBadge } from '../components/StatusBadge';
import { TableScrollRegion } from '../components/Table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/Dialog';
import { useUiCopy } from '../i18n/useUiCopy';
import { useOptionalCashSession } from '../contexts/CashSessionContext';
import { useSession } from './SessionProvider.tsx';
import { ApiError } from './errors.ts';
import { generateOperationId } from './operation.ts';
import { readMoneyAccounts, type ServerMoneyAccount } from './accounts.ts';
import { canViewAnyMoneyAccount } from './money-writes.ts';
import {
  canCreateExpenses,
  canViewExpenses,
  createExpense,
  createExpenseCategory,
  fetchExpenseCategories,
  fetchExpenseDetail,
  fetchExpenses,
  formatMinorToTakaInput,
  parseTakaInputToMinor,
  settleExpensePayment,
  updateExpenseCategory,
  voidExpense,
  wireMoneyAccountCode,
  type ServerExpenseCategory,
  type ServerExpenseDetail,
  type ServerExpenseListRow,
  type ServerExpenseSummary,
} from './expenses.ts';

interface PaymentLegDraft {
  key: string;
  accountCode: string;
  amountTaka: string;
}

function formatMoney(minor: number): string {
  const neg = minor < 0;
  const abs = Math.abs(minor) / 100;
  const str = abs.toLocaleString('en-US', {
    minimumFractionDigits: minor % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `${neg ? '-' : ''}৳${str}`;
}

function describeError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    return err.message || fallback;
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function settlementTone(status: ServerExpenseListRow['settlementStatus']): 'success' | 'warning' | 'danger' {
  if (status === 'PAID') return 'success';
  if (status === 'PARTIAL') return 'warning';
  return 'danger';
}

/**
 * Connected Expenses & Categories Workspace (Phase 6B — MOD-012 / D07).
 * Supports 10 EN/BN default categories + custom category CRUD/archive,
 * Paid / Unpaid (EXPENSE_PAYABLE) / Partial & Split Cash+Bank+MFS expenses,
 * Settle Due, Void (CAS expectedVersion), and MOD-005 Cash Session ON/OFF guidance.
 */
export function ConnectedExpensesWorkspace() {
  const { snapshot } = useSession();
  const { text, language } = useUiCopy();
  const cashSession = useOptionalCashSession();
  const [searchParams, setSearchParams] = useSearchParams();

  const auth = snapshot.status === 'authenticated' ? snapshot : null;
  const accessToken = auth?.accessToken ?? '';
  const principalKey = auth ? `${auth.tenantId}:${auth.userId}` : 'anon';
  const perms = useMemo(() => auth?.permissions ?? [], [auth]);
  const canView = canViewExpenses(perms);
  const canCreate = canCreateExpenses(perms);
  const canViewMoney = canViewAnyMoneyAccount(perms);

  const [categories, setCategories] = useState<ServerExpenseCategory[]>([]);
  const [accounts, setAccounts] = useState<ServerMoneyAccount[]>([]);
  const [rows, setRows] = useState<ServerExpenseListRow[]>([]);
  const [summary, setSummary] = useState<ServerExpenseSummary | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);

  const qParam = searchParams.get('q');
  const [search, setSearch] = useState(() => qParam ?? '');
  const [debouncedSearch, setDebouncedSearch] = useState(() => qParam ?? '');
  const lastAppliedQRef = useRef<string | null>(qParam);
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [settlementFilter, setSettlementFilter] = useState<'ALL' | 'UNPAID' | 'PARTIAL' | 'PAID'>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'POSTED' | 'VOIDED'>('ALL');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // New Expense modal state
  const [newOpen, setNewOpen] = useState(false);
  const [newOpId, setNewOpId] = useState(() => generateOperationId());
  const [newCategoryId, setNewCategoryId] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newPayeeName, setNewPayeeName] = useState('');
  const [newRefNo, setNewRefNo] = useState('');
  const [newBusinessDate, setNewBusinessDate] = useState('');
  const [newDueDate, setNewDueDate] = useState('');
  const [newTotalTaka, setNewTotalTaka] = useState('');
  const [newNotes, setNewNotes] = useState('');
  const [newLegs, setNewLegs] = useState<PaymentLegDraft[]>([]);
  const [newSubmitting, setNewSubmitting] = useState(false);
  const [newError, setNewError] = useState<string | null>(null);

  // Categories modal state
  const [catOpen, setCatOpen] = useState(false);
  const [catIncludeArchived, setCatIncludeArchived] = useState(true);
  const [catList, setCatList] = useState<ServerExpenseCategory[]>([]);
  const [catName, setCatName] = useState('');
  const [catNameBn, setCatNameBn] = useState('');
  const [catSaving, setCatSaving] = useState(false);
  const [catError, setCatError] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');

  // Expense Detail + Settle + Void state
  const [detailOpen, setDetailOpen] = useState(false);
  const [detail, setDetail] = useState<ServerExpenseDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const detailReqRef = useRef(0);

  const [settleOpen, setSettleOpen] = useState(false);
  const [settleOpId, setSettleOpId] = useState(() => generateOperationId());
  const [settleLegs, setSettleLegs] = useState<PaymentLegDraft[]>([]);
  const [settleNote, setSettleNote] = useState('');
  const [settleDate, setSettleDate] = useState('');
  const [settleSubmitting, setSettleSubmitting] = useState(false);
  const [settleError, setSettleError] = useState<string | null>(null);

  const [voidOpen, setVoidOpen] = useState(false);
  const [voidReason, setVoidReason] = useState('');
  const [voidSubmitting, setVoidSubmitting] = useState(false);
  const [voidError, setVoidError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search), 180);
    return () => window.clearTimeout(timer);
  }, [search]);

  // Reset state synchronously on tenant/user change
  useEffect(() => {
    detailReqRef.current += 1;
    setCategories([]);
    setAccounts([]);
    setRows([]);
    setSummary(null);
    setNextCursor(null);
    setHasMore(false);
    setDetailOpen(false);
    setDetail(null);
    setDetailError(null);
    setError(null);
    setNotice(null);
  }, [principalKey]);

  // Sync ?q= param when navigated via Global Search or Dashboard without fighting user edits
  useEffect(() => {
    if (qParam !== lastAppliedQRef.current) {
      lastAppliedQRef.current = qParam;
      const next = qParam ?? '';
      setSearch(next);
      setDebouncedSearch(next);
    }
  }, [qParam]);

  const payableAccounts = useMemo(
    () => accounts.filter((a) => a.status === 'ACTIVE' && (a.type === 'CASH' || a.type === 'BANK' || a.type === 'MFS')),
    [accounts],
  );

  const trackedDrawerCodes = useMemo(
    () => new Set(payableAccounts.filter((a) => a.type === 'CASH' && a.isDrawer).map((a) => wireMoneyAccountCode(a))),
    [payableAccounts],
  );

  const textRef = useRef(text);
  textRef.current = text;

  const loadBootstrap = useCallback(async () => {
    if (!accessToken || (!canView && !canCreate)) return;
    try {
      const [cats, accts] = await Promise.all([
        fetchExpenseCategories(accessToken, { includeArchived: false }),
        canViewMoney ? readMoneyAccounts(accessToken, {}).then((r) => r.accounts) : Promise.resolve([]),
      ]);
      setCategories(cats);
      setAccounts(accts);
      if (cats.length > 0) {
        setNewCategoryId((prev) => prev || cats[0].id);
      }
    } catch (err) {
      setError(describeError(err, textRef.current('Could not load expense categories.', 'খরচের ক্যাটাগরি লোড করা যায়নি।')));
    }
  }, [accessToken, canView, canCreate, canViewMoney]);

  const loadExpenses = useCallback(
    async (appendCursor?: string | null) => {
      if (!accessToken || !canView) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      if (appendCursor) setLoadingMore(true);
      else setLoading(true);
      setError(null);

      try {
        const res = await fetchExpenses(
          accessToken,
          {
            search: debouncedSearch.trim() || undefined,
            categoryId: categoryFilter !== 'ALL' ? categoryFilter : undefined,
            settlement: settlementFilter,
            status: statusFilter,
            fromDate: fromDate || undefined,
            toDate: toDate || undefined,
            cursor: appendCursor || undefined,
            limit: 25,
          },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setRows((prev) => (appendCursor ? [...prev, ...res.data] : res.data));
        setSummary(res.summary);
        setNextCursor(res.page.nextCursor);
        setHasMore(res.page.hasMore);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(describeError(err, textRef.current('Could not load expenses.', 'খরচের তালিকা লোড করা যায়নি।')));
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [accessToken, canView, debouncedSearch, categoryFilter, settlementFilter, statusFilter, fromDate, toDate],
  );

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  useEffect(() => {
    void loadExpenses(null);
    return () => abortRef.current?.abort();
  }, [loadExpenses]);

  const openDetail = useCallback(
    async (expenseId: string) => {
      if (!accessToken) return;
      const reqId = ++detailReqRef.current;
      setDetailOpen(true);
      setDetail(null);
      setDetailLoading(true);
      setDetailError(null);
      try {
        const d = await fetchExpenseDetail(accessToken, expenseId);
        if (detailReqRef.current !== reqId) return;
        setDetail(d);
      } catch (err) {
        if (detailReqRef.current !== reqId) return;
        setDetailError(describeError(err, textRef.current('Could not load expense details.', 'খরচের বিস্তারিত লোড হয়নি।')));
      } finally {
        if (detailReqRef.current === reqId) {
          setDetailLoading(false);
        }
      }
    },
    [accessToken],
  );

  const openCategoriesDialog = async () => {
    setCatOpen(true);
    setCatError(null);
    setRenamingId(null);
    if (!accessToken) return;
    try {
      const list = await fetchExpenseCategories(accessToken, { includeArchived: catIncludeArchived });
      setCatList(list);
    } catch (err) {
      setCatError(describeError(err, text('Could not load categories.', 'ক্যাটাগরি লোড হয়নি।')));
    }
  };

  const refreshCatModal = async (includeArch: boolean) => {
    if (!accessToken) return;
    try {
      const list = await fetchExpenseCategories(accessToken, { includeArchived: includeArch });
      setCatList(list);
      setCategories(list.filter((c) => c.status === 'ACTIVE'));
    } catch (err) {
      setCatError(describeError(err, text('Could not refresh categories.', 'ক্যাটাগরি রিফ্রেশ হয়নি।')));
    }
  };

  const handleCreateCategory = async () => {
    if (!catName.trim()) {
      setCatError(text('Category name is required.', 'ক্যাটাগরির নাম দিন।'));
      return;
    }
    if (!accessToken) return;
    setCatSaving(true);
    setCatError(null);
    try {
      await createExpenseCategory(accessToken, { name: catName.trim(), nameBn: catNameBn.trim() || null });
      setCatName('');
      setCatNameBn('');
      await refreshCatModal(catIncludeArchived);
      setNotice(text('Expense category created.', 'নতুন খরচের ক্যাটাগরি তৈরি হয়েছে।'));
    } catch (err) {
      setCatError(describeError(err, text('Could not create category.', 'ক্যাটাগরি তৈরি হয়নি।')));
    } finally {
      setCatSaving(false);
    }
  };

  const handleUpdateCategory = async (
    cat: ServerExpenseCategory,
    patch: { name?: string; status?: 'ACTIVE' | 'ARCHIVED' },
  ) => {
    if (!accessToken) return;
    setCatSaving(true);
    setCatError(null);
    try {
      await updateExpenseCategory(accessToken, {
        categoryId: cat.id,
        expectedVersion: cat.version,
        ...patch,
      });
      setRenamingId(null);
      await refreshCatModal(catIncludeArchived);
      setNotice(text('Category updated.', 'ক্যাটাগরি আপডেট হয়েছে।'));
    } catch (err) {
      if (err instanceof ApiError && err.code === 'VERSION_CONFLICT') {
        setRenamingId(null);
        await refreshCatModal(catIncludeArchived);
        setCatError(
          text(
            'This category was modified in another session. Latest list reloaded — please retry.',
            'অন্য সেশনে এই ক্যাটাগরি পরিবর্তন হয়েছে। সর্বশেষ তালিকা লোড হয়েছে — আবার চেষ্টা করুন।',
          ),
        );
      } else {
        setCatError(describeError(err, text('Could not update category.', 'ক্যাটাগরি আপডেট হয়নি।')));
      }
    } finally {
      setCatSaving(false);
    }
  };

  const openNewExpense = () => {
    setNewOpId(generateOperationId());
    setNewCategoryId(categories[0]?.id ?? '');
    setNewTitle('');
    setNewPayeeName('');
    setNewRefNo('');
    setNewBusinessDate('');
    setNewDueDate('');
    setNewTotalTaka('');
    setNewNotes('');
    setNewLegs([]);
    setNewError(null);
    setNewOpen(true);
  };

  const addPaymentLeg = (target: 'new' | 'settle') => {
    const defaultAcct = payableAccounts[0];
    const code = defaultAcct ? wireMoneyAccountCode(defaultAcct) : '';
    const leg: PaymentLegDraft = { key: generateOperationId(), accountCode: code, amountTaka: '' };
    if (target === 'new') setNewLegs((prev) => [...prev, leg]);
    else setSettleLegs((prev) => [...prev, leg]);
  };

  const parsedNewTotal = useMemo(() => {
    if (!newTotalTaka.trim()) return 0;
    try {
      return parseTakaInputToMinor(newTotalTaka) ?? 0;
    } catch {
      return 0;
    }
  }, [newTotalTaka]);

  const parsedNewPaid = useMemo(() => {
    let sum = 0;
    for (const l of newLegs) {
      if (!l.amountTaka.trim()) continue;
      try {
        sum += parseTakaInputToMinor(l.amountTaka) ?? 0;
      } catch {
        // handled on submit
      }
    }
    return sum;
  }, [newLegs]);

  const parsedSettlePaid = useMemo(() => {
    let sum = 0;
    for (const l of settleLegs) {
      if (!l.amountTaka.trim()) continue;
      try {
        sum += parseTakaInputToMinor(l.amountTaka) ?? 0;
      } catch {
        // handled on submit
      }
    }
    return sum;
  }, [settleLegs]);

  const hasTrackedDrawerPayment = useCallback(
    (legs: PaymentLegDraft[]): boolean =>
      legs.some((leg) => {
        if (!trackedDrawerCodes.has(leg.accountCode)) return false;
        if (!leg.amountTaka.trim()) return true;
        try {
          const amt = parseTakaInputToMinor(leg.amountTaka);
          return amt === null || amt > 0;
        } catch {
          return true;
        }
      }),
    [trackedDrawerCodes],
  );

  const isCashSessionBlockingDate = useCallback(
    (effectiveDate: string): boolean => {
      if (!cashSession?.enabled) return false;
      if (!cashSession.sessionOpen) return true;
      if (effectiveDate && cashSession.sessionDate && effectiveDate !== cashSession.sessionDate) return true;
      return false;
    },
    [cashSession?.enabled, cashSession?.sessionOpen, cashSession?.sessionDate],
  );

  const newCashSessionBlocked = useMemo(
    () => hasTrackedDrawerPayment(newLegs) && isCashSessionBlockingDate(newBusinessDate),
    [hasTrackedDrawerPayment, newLegs, isCashSessionBlockingDate, newBusinessDate],
  );

  const settleCashSessionBlocked = useMemo(
    () => hasTrackedDrawerPayment(settleLegs) && isCashSessionBlockingDate(settleDate),
    [hasTrackedDrawerPayment, settleLegs, isCashSessionBlockingDate, settleDate],
  );

  const settlementLabel = (s: ServerExpenseListRow['settlementStatus']): string => {
    if (s === 'PAID') return text('PAID', 'পরিশোধিত');
    if (s === 'PARTIAL') return text('PARTIAL', 'আংশিক');
    return text('UNPAID', 'বাকি');
  };

  const handleCreateExpense = async () => {
    if (!newCategoryId) {
      setNewError(text('Select an expense category.', 'একটি খরচের ক্যাটাগরি নির্বাচন করুন।'));
      return;
    }
    if (!newTitle.trim()) {
      setNewError(text('Expense title is required.', 'খরচের বিবরণ দিন।'));
      return;
    }
    const totalMinor = parseTakaInputToMinor(newTotalTaka);
    if (!totalMinor || totalMinor <= 0) {
      setNewError(text('Enter a valid positive amount.', 'সঠিক টাকার পরিমাণ দিন।'));
      return;
    }

    const payments: Array<{ accountCode: string; amountMinor: number }> = [];
    for (const leg of newLegs) {
      if (!leg.accountCode) {
        setNewError(text('Select a payment account for each payment row.', 'প্রতিটি পেমেন্ট লাইনের জন্য অ্যাকাউন্ট বাছাই করুন।'));
        return;
      }
      const amt = parseTakaInputToMinor(leg.amountTaka);
      if (!amt || amt <= 0) {
        setNewError(text('Enter a positive payment amount for each leg.', 'প্রতিটি পেমেন্ট লাইনে সঠিক পরিমাণ দিন।'));
        return;
      }
      payments.push({ accountCode: leg.accountCode, amountMinor: amt });
    }
    const paidSum = payments.reduce((acc, p) => acc + p.amountMinor, 0);
    if (paidSum > totalMinor) {
      setNewError(text('Total payments cannot exceed expense amount.', 'মোট পেমেন্ট খরচের চেয়ে বেশি হতে পারবে না।'));
      return;
    }

    if (!accessToken) return;
    setNewSubmitting(true);
    setNewError(null);
    try {
      const created = await createExpense(accessToken, {
        operationId: newOpId,
        categoryId: newCategoryId,
        title: newTitle.trim(),
        totalMinor,
        payeeName: newPayeeName.trim() || null,
        referenceNo: newRefNo.trim() || null,
        businessDate: newBusinessDate || undefined,
        dueDate: newDueDate || null,
        notes: newNotes.trim() || null,
        payments,
      });
      setNewOpen(false);
      setNotice(
        text(
          `Expense ${created.number} recorded (${created.settlementStatus}).`,
          `খরচ ${created.number} সংরক্ষিত হয়েছে (${settlementLabel(created.settlementStatus)})।`,
        ),
      );
      await loadExpenses(null);
      void cashSession?.refresh?.().catch(() => undefined);
    } catch (err) {
      setNewError(describeError(err, text('Could not record expense.', 'খরচ সংরক্ষণ করা যায়নি।')));
    } finally {
      setNewSubmitting(false);
    }
  };

  const openSettleDialog = (exp: ServerExpenseDetail) => {
    setSettleOpId(generateOperationId());
    const defaultAcct = payableAccounts[0];
    setSettleLegs([
      {
        key: generateOperationId(),
        accountCode: defaultAcct ? wireMoneyAccountCode(defaultAcct) : '',
        amountTaka: formatMinorToTakaInput(exp.dueMinor),
      },
    ]);
    setSettleNote('');
    setSettleDate('');
    setSettleError(null);
    setSettleOpen(true);
  };

  const handleSettle = async () => {
    if (!detail) return;
    const payments: Array<{ accountCode: string; amountMinor: number }> = [];
    for (const leg of settleLegs) {
      if (!leg.accountCode) {
        setSettleError(text('Select a payment account.', 'পেমেন্ট অ্যাকাউন্ট বাছাই করুন।'));
        return;
      }
      const amt = parseTakaInputToMinor(leg.amountTaka);
      if (!amt || amt <= 0) {
        setSettleError(text('Enter a valid positive amount.', 'সঠিক টাকার পরিমাণ দিন।'));
        return;
      }
      payments.push({ accountCode: leg.accountCode, amountMinor: amt });
    }
    if (payments.length === 0) {
      setSettleError(text('Add at least one payment leg.', 'কমপক্ষে একটি পেমেন্ট লাইন যোগ করুন।'));
      return;
    }
    const settleSum = payments.reduce((acc, p) => acc + p.amountMinor, 0);
    if (settleSum > detail.dueMinor) {
      setSettleError(
        text(
          'Total payment exceeds remaining due amount.',
          'মোট পেমেন্ট বাকি টাকার চেয়ে বেশি হতে পারবে না।',
        ),
      );
      return;
    }
    if (!accessToken) return;
    setSettleSubmitting(true);
    setSettleError(null);
    try {
      const updated = await settleExpensePayment(accessToken, {
        operationId: settleOpId,
        expenseId: detail.id,
        businessDate: settleDate || undefined,
        note: settleNote.trim() || null,
        payments,
      });
      setDetail(updated);
      setSettleOpen(false);
      setNotice(text(`Payment recorded on ${updated.number}.`, `${updated.number}-এ পেমেন্ট যুক্ত হয়েছে।`));
      await loadExpenses(null);
      void cashSession?.refresh?.().catch(() => undefined);
    } catch (err) {
      setSettleError(describeError(err, text('Could not record payment.', 'পেমেন্ট সংরক্ষণ করা যায়নি।')));
    } finally {
      setSettleSubmitting(false);
    }
  };

  const handleVoid = async () => {
    if (!detail) return;
    if (!voidReason.trim()) {
      setVoidError(text('Void reason is required.', 'বাতিলের কারণ লিখুন।'));
      return;
    }
    if (!accessToken) return;
    setVoidSubmitting(true);
    setVoidError(null);
    try {
      const updated = await voidExpense(accessToken, {
        expenseId: detail.id,
        expectedVersion: detail.version,
        reason: voidReason.trim(),
      });
      setDetail(updated);
      setVoidOpen(false);
      setVoidReason('');
      setNotice(text(`Expense ${updated.number} voided and reversed.`, `খরচ ${updated.number} বাতিল ও রিভার্স করা হয়েছে।`));
      await loadExpenses(null);
      void cashSession?.refresh?.().catch(() => undefined);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'VERSION_CONFLICT') {
        try {
          const fresh = await fetchExpenseDetail(accessToken, detail.id);
          setDetail(fresh);
        } catch {
          // ignore secondary fetch failure
        }
        setVoidError(
          text(
            'This expense was updated in another session. Latest version loaded — review and retry.',
            'অন্য সেশনে এই খরচ পরিবর্তন হয়েছে। সর্বশেষ ভার্সন লোড হয়েছে — যাচাই করে আবার চেষ্টা করুন।',
          ),
        );
      } else {
        setVoidError(describeError(err, text('Could not void expense.', 'খরচ বাতিল করা যায়নি।')));
      }
    } finally {
      setVoidSubmitting(false);
    }
  };

  if (!canView && !canCreate) {
    return (
      <section data-connected-expenses="" className="mx-auto max-w-2xl rounded-xl border border-border bg-card p-6 text-center shadow-card">
        <AlertTriangle className="mx-auto mb-2 size-6 text-warning" aria-hidden="true" />
        <h2 className="text-base font-semibold text-ink">{text('Expenses access restricted', 'খরচের অনুমতি নেই')}</h2>
        <p className="mt-1 text-[13px] text-ink-500">
          {text(
            'Your role does not include permission to view or record expenses.',
            'আপনার ভূমিকায় খরচ দেখার বা এন্ট্রি করার অনুমতি নেই।',
          )}
        </p>
      </section>
    );
  }

  return (
    <section data-connected-expenses="" className="space-y-4">
      <PageHeader
        title={text('Expenses', 'খরচ')}
        titleBn="খরচ"
        description={text(
          'Record paid, unpaid, or split expenses with automatic double-entry accounting.',
          'নগদ, বাকি বা আংশিক খরচ লিপিবদ্ধ করুন স্বয়ংক্রিয় ডাবল-এন্ট্রি হিসাবসহ।',
        )}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {canCreate && (
              <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={openCategoriesDialog}>
                <FolderCog className="size-4" aria-hidden="true" />
                {text('Categories', 'ক্যাটাগরি')}
              </Button>
            )}
            <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => void loadExpenses(null)}>
              <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
              {text('Refresh', 'রিফ্রেশ')}
            </Button>
            {canCreate && (
              <Button type="button" size="sm" className="gap-1.5" onClick={openNewExpense} data-new-expense-btn="">
                <Plus className="size-4" aria-hidden="true" />
                {text('New Expense', 'নতুন খরচ')}
              </Button>
            )}
          </div>
        }
      />

      {notice && (
        <div role="status" className="flex items-center justify-between gap-2 rounded-lg border border-success/30 bg-success-bg px-3 py-2 text-[13px] text-success">
          <span className="flex items-center gap-2">
            <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
            {notice}
          </span>
          <button type="button" onClick={() => setNotice(null)} className="text-xs underline">
            {text('Dismiss', 'বন্ধ')}
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="flex items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
          <span>{error}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void loadExpenses(null)}>
            {text('Retry', 'আবার চেষ্টা')}
          </Button>
        </div>
      )}

      {/* Summary KPI strip */}
      {summary && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-expense-summary="">
          <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
            <p className="text-xs text-ink-500">{text('Total Expenses', 'মোট খরচ')}</p>
            <p className="mt-1 text-lg font-semibold text-ink">{formatMoney(summary.periodTotalMinor)}</p>
            <p className="text-[11px] text-ink-500">
              {summary.expenseCount} {text('matching entries', 'টি এন্ট্রি')}
            </p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
            <p className="text-xs text-ink-500">{text('Paid', 'পরিশোধিত')}</p>
            <p className="mt-1 text-lg font-semibold text-success">{formatMoney(summary.paidTotalMinor)}</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
            <p className="text-xs text-ink-500">{text('Unpaid Payable', 'বাকি খরচ')}</p>
            <p className="mt-1 text-lg font-semibold text-warning">{formatMoney(summary.unpaidTotalMinor)}</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
            <p className="text-xs text-ink-500">{text('Overdue', 'মেয়াদোত্তীর্ণ')}</p>
            <p className="mt-1 text-lg font-semibold text-danger">{formatMoney(summary.overdueTotalMinor)}</p>
          </div>
        </div>
      )}

      {/* Filters */}
      {canView && (
        <div className="flex flex-wrap items-end gap-2 rounded-xl border border-border bg-card p-3 shadow-card">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-ink-400" aria-hidden="true" />
            <Input
              aria-label={text('Search expenses', 'খরচ খুঁজুন')}
              placeholder={text('Search title, number, payee…', 'বিবরণ, নম্বর বা প্রাপক খুঁজুন…')}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                if (searchParams.has('q')) {
                  lastAppliedQRef.current = null;
                  const next = new URLSearchParams(searchParams);
                  next.delete('q');
                  setSearchParams(next, { replace: true });
                }
              }}
              className="pl-8"
            />
          </div>
          <div className="w-44">
            <AppSelect
              label={text('Filter by category', 'ক্যাটাগরি ফিল্টার')}
              value={categoryFilter}
              options={[
                { value: 'ALL', label: text('All categories', 'সব ক্যাটাগরি') },
                ...categories.map((c) => ({
                  value: c.id,
                  label: language === 'Bangla' && c.nameBn ? c.nameBn : c.name,
                })),
              ]}
              onChange={(val) => setCategoryFilter(val)}
            />
          </div>
          <div className="w-36">
            <AppSelect
              label={text('Filter by settlement', 'পরিশোধ ফিল্টার')}
              value={settlementFilter}
              options={[
                { value: 'ALL', label: text('All payment', 'সব অবস্থা') },
                { value: 'UNPAID', label: text('Unpaid', 'বাকি') },
                { value: 'PARTIAL', label: text('Partial', 'আংশিক') },
                { value: 'PAID', label: text('Paid', 'পরিশোধিত') },
              ]}
              onChange={(val) => setSettlementFilter(val as typeof settlementFilter)}
            />
          </div>
          <div className="w-32">
            <AppSelect
              label={text('Filter by status', 'স্ট্যাটাস ফিল্টার')}
              value={statusFilter}
              options={[
                { value: 'ALL', label: text('All status', 'সব স্ট্যাটাস') },
                { value: 'POSTED', label: text('Posted', 'পোস্টেড') },
                { value: 'VOIDED', label: text('Voided', 'বাতিল') },
              ]}
              onChange={(val) => setStatusFilter(val as typeof statusFilter)}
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
      )}

      {/* Expenses Table */}
      {canView && (
        <TableScrollRegion scrollRegionLabel={text('Expenses list', 'খরচের তালিকা')} className="rounded-xl border border-border bg-card shadow-card">
          <table data-erp-table="" className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-border bg-ink-50/70 text-xs font-medium text-ink-600">
                <th className="px-3 py-2.5">{text('Number / Date', 'নম্বর ও তারিখ')}</th>
                <th className="px-3 py-2.5">{text('Title & Category', 'বিবরণ ও ক্যাটাগরি')}</th>
                <th className="px-3 py-2.5">{text('Payee', 'প্রাপক')}</th>
                <th className="px-3 py-2.5 text-right">{text('Total', 'মোট')}</th>
                <th className="px-3 py-2.5 text-right">{text('Due', 'বাকি')}</th>
                <th className="px-3 py-2.5">{text('Status', 'অবস্থা')}</th>
                <th data-erp-action-col="" className="sticky right-0 z-10 bg-card px-3 py-2.5 text-right">{text('Action', 'কাজ')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border text-[13px] text-ink">
              {loading && rows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-8 text-center text-ink-500">
                    {text('Loading expenses…', 'খরচ লোড হচ্ছে…')}
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-10 text-center text-ink-500">
                    <Wallet className="mx-auto mb-2 size-6 text-ink-300" aria-hidden="true" />
                    {text('No expenses recorded yet.', 'এখনও কোনো খরচ লিপিবদ্ধ হয়নি।')}
                  </td>
                </tr>
              ) : (
                rows.map((row) => (
                  <tr key={row.id} data-expense-row={row.number}>
                    <td className="px-3 py-2.5 align-top">
                      <div className="font-medium text-ink">{row.number}</div>
                      <div data-table-helper="" className="text-[11px] text-ink-500">
                        {row.businessDate}
                        {row.dueDate ? ` · ${text('Due', 'মেয়াদ')} ${row.dueDate}` : ''}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 align-top">
                      <div className="font-medium text-ink">{row.title}</div>
                      <div data-table-helper="" className="text-[11px] text-ink-500">
                        {row.categoryName}
                        {row.referenceNo ? ` · Ref ${row.referenceNo}` : ''}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 align-top text-ink-600">{row.payeeName ?? '—'}</td>
                    <td className="px-3 py-2.5 align-top text-right font-medium">{formatMoney(row.totalMinor)}</td>
                    <td className="px-3 py-2.5 align-top text-right font-medium text-warning">
                      {row.status === 'VOIDED' ? '—' : formatMoney(row.dueMinor)}
                    </td>
                    <td className="px-3 py-2.5 align-top">
                      <div className="flex flex-wrap items-center gap-1">
                        {row.status === 'VOIDED' ? (
                          <StatusBadge tone="neutral">{text('VOIDED', 'বাতিল')}</StatusBadge>
                        ) : (
                          <StatusBadge tone={settlementTone(row.settlementStatus)}>{settlementLabel(row.settlementStatus)}</StatusBadge>
                        )}
                        {row.overdue && row.status !== 'VOIDED' && (
                          <StatusBadge tone="danger">{text('OVERDUE', 'মেয়াদোত্তীর্ণ')}</StatusBadge>
                        )}
                      </div>
                    </td>
                    <td data-erp-action-col="" className="sticky right-0 z-10 bg-card px-3 py-2.5 align-top text-right">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="gap-1 whitespace-nowrap"
                        onClick={() => void openDetail(row.id)}
                        data-view-expense={row.number}
                      >
                        <Eye className="size-3.5" aria-hidden="true" />
                        {text('View', 'দেখুন')}
                      </Button>
                    </td>
                  </tr>
                ))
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
                onClick={() => void loadExpenses(nextCursor)}
              >
                {loadingMore ? text('Loading…', 'লোড হচ্ছে…') : text('Load more', 'আরো দেখুন')}
              </Button>
            </div>
          )}
        </TableScrollRegion>
      )}

      {/* New Expense Modal */}
      <Dialog open={newOpen} onOpenChange={setNewOpen}>
        <DialogContent className="max-w-xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{text('Record New Expense', 'নতুন খরচ লিপিবদ্ধ করুন')}</DialogTitle>
            <DialogDescription>
              {text(
                'Leave payments empty for an unpaid expense (Expense Payable), or add one or more Cash/Bank/MFS payment legs.',
                'বাকি খরচের জন্য পেমেন্ট খালি রাখুন, অথবা নগদ/ব্যাংক/এমএফএস পেমেন্ট লাইন যোগ করুন।',
              )}
            </DialogDescription>
          </DialogHeader>

          {newError && (
            <div role="alert" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
              {newError}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1 text-xs font-medium text-ink" data-expense-category="">
              <span>{text('Category *', 'ক্যাটাগরি *')}</span>
              <AppSelect
                label={text('Category', 'ক্যাটাগরি')}
                value={newCategoryId}
                options={categories.map((c) => ({
                  value: c.id,
                  label: language === 'Bangla' && c.nameBn ? c.nameBn : c.name,
                }))}
                onChange={(val) => setNewCategoryId(val)}
              />
            </div>
            <label className="space-y-1 text-xs font-medium text-ink">
              {text('Total Amount (৳) *', 'মোট টাকা (৳) *')}
              <Input
                type="number"
                step="0.01"
                min="0.01"
                value={newTotalTaka}
                onChange={(e) => setNewTotalTaka(e.target.value)}
                placeholder="0.00"
                data-expense-total=""
              />
            </label>
            <label className="space-y-1 text-xs font-medium text-ink sm:col-span-2">
              {text('Expense Title *', 'খরচের বিবরণ *')}
              <Input
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder={text('e.g. Shop Rent November', 'যেমন: দোকান ভাড়া নভেম্বর')}
                data-expense-title=""
              />
            </label>
            <label className="space-y-1 text-xs font-medium text-ink">
              {text('Payee Name', 'প্রাপকের নাম')}
              <Input value={newPayeeName} onChange={(e) => setNewPayeeName(e.target.value)} data-expense-payee="" />
            </label>
            <label className="space-y-1 text-xs font-medium text-ink">
              {text('Reference / Voucher No', 'রেফারেন্স / ভাউচার নং')}
              <Input value={newRefNo} onChange={(e) => setNewRefNo(e.target.value)} />
            </label>
            <label className="space-y-1 text-xs font-medium text-ink">
              {text('Business Date', 'তারিখ')}
              <Input type="date" value={newBusinessDate} onChange={(e) => setNewBusinessDate(e.target.value)} />
            </label>
            <label className="space-y-1 text-xs font-medium text-ink">
              {text('Due Date (for unpaid)', 'পরিশোধের শেষ তারিখ')}
              <Input type="date" value={newDueDate} onChange={(e) => setNewDueDate(e.target.value)} />
            </label>
            <label className="space-y-1 text-xs font-medium text-ink sm:col-span-2">
              {text('Notes', 'নোট')}
              <Input value={newNotes} onChange={(e) => setNewNotes(e.target.value)} />
            </label>
          </div>

          {/* Payment Legs */}
          <div className="space-y-2 rounded-lg border border-border bg-ink-50/40 p-3">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs font-semibold text-ink">{text('Payments Now (Optional)', 'তাৎক্ষণিক পেমেন্ট (ঐচ্ছিক)')}</p>
                <p className="text-[11px] text-ink-500">
                  {text('Paid:', 'পরিশোধ:')} {formatMoney(parsedNewPaid)} · {text('Remaining Due:', 'বাকি:')}{' '}
                  {formatMoney(Math.max(0, parsedNewTotal - parsedNewPaid))}
                </p>
              </div>
              {payableAccounts.length > 0 && (
                <Button type="button" variant="outline" size="sm" onClick={() => addPaymentLeg('new')} data-add-expense-leg="">
                  <Plus className="size-3.5" aria-hidden="true" />
                  {text('Add Payment', 'পেমেন্ট যোগ')}
                </Button>
              )}
            </div>
            {newLegs.map((leg, idx) => (
              <div key={leg.key} className="flex items-center gap-2" data-new-expense-leg={idx}>
                <div className="flex-1">
                  <AppSelect
                    label={`${text('Payment account', 'পেমেন্ট অ্যাকাউন্ট')} ${idx + 1}`}
                    value={leg.accountCode}
                    options={payableAccounts.map((a) => ({
                      value: wireMoneyAccountCode(a),
                      label: `${a.name} (${a.type})`,
                    }))}
                    onChange={(val) =>
                      setNewLegs((prev) => prev.map((x) => (x.key === leg.key ? { ...x, accountCode: val } : x)))
                    }
                  />
                </div>
                <Input
                  type="number"
                  step="0.01"
                  min="0.01"
                  placeholder="৳"
                  className="w-32"
                  value={leg.amountTaka}
                  onChange={(e) =>
                    setNewLegs((prev) => prev.map((x) => (x.key === leg.key ? { ...x, amountTaka: e.target.value } : x)))
                  }
                  data-new-leg-amount={idx}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={text('Remove payment', 'পেমেন্ট সরান')}
                  onClick={() => setNewLegs((prev) => prev.filter((x) => x.key !== leg.key))}
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            ))}
            {newCashSessionBlocked && (
              <div
                role="alert"
                data-expense-cash-session-warning=""
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning-bg px-3 py-2 text-xs text-warning"
              >
                <span>
                  {cashSession?.sessionOpen
                    ? text(
                        `Cash session is open for ${cashSession.sessionDate}. Change date, use Bank/MFS, or record as unpaid.`,
                        `ক্যাশ সেশন ${cashSession.sessionDate} তারিখের জন্য খোলা আছে। তারিখ বদলান, ব্যাংক/এমএফএস ব্যবহার করুন বা বাকি রাখুন।`,
                      )
                    : text(
                        'Cash session is ON and closed. Open Cash Day to pay from Cash Drawer, or switch to Bank/MFS / Unpaid.',
                        'ক্যাশ সেশন চালু কিন্তু বন্ধ আছে। ক্যাশ ড্রয়ার থেকে পরিশোধ করতে ক্যাশ ডে খুলুন, অথবা ব্যাংক/এমএফএস বা বাকি রাখুন।',
                      )}
                </span>
                {cashSession?.canStart && !cashSession.sessionOpen && (
                  <Button type="button" variant="outline" size="sm" onClick={() => cashSession.setOpen(true)}>
                    {text('Open Cash Day', 'ক্যাশ ডে খুলুন')}
                  </Button>
                )}
              </div>
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setNewOpen(false)}>
              {text('Cancel', 'বাতিল')}
            </Button>
            <Button
              type="button"
              disabled={newSubmitting || newCashSessionBlocked}
              onClick={() => void handleCreateExpense()}
              data-submit-expense=""
            >
              {newSubmitting ? text('Saving…', 'সংরক্ষণ হচ্ছে…') : text('Save Expense', 'খরচ সংরক্ষণ')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Expense Categories Dialog */}
      <Dialog open={catOpen} onOpenChange={setCatOpen}>
        <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{text('Expense Categories', 'খরচের ক্যাটাগরি')}</DialogTitle>
            <DialogDescription>
              {text(
                '10 default system categories are protected. Add or archive custom categories below.',
                '১০টি সিস্টেম ক্যাটাগরি সুরক্ষিত। নিচে কাস্টম ক্যাটাগরি যোগ বা আর্কাইভ করুন।',
              )}
            </DialogDescription>
          </DialogHeader>

          {catError && (
            <div role="alert" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
              {catError}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Input
              placeholder={text('New category (English)', 'নতুন ক্যাটাগরি (ইংরেজি)')}
              value={catName}
              onChange={(e) => setCatName(e.target.value)}
              className="flex-1"
              data-new-cat-name=""
            />
            <Input
              placeholder={text('Bangla name (optional)', 'বাংলা নাম (ঐচ্ছিক)')}
              value={catNameBn}
              onChange={(e) => setCatNameBn(e.target.value)}
              className="flex-1"
              data-new-cat-bn=""
            />
            <Button type="button" size="sm" disabled={catSaving} onClick={() => void handleCreateCategory()} data-create-cat-btn="">
              {text('Add', 'যোগ')}
            </Button>
          </div>

          <label className="flex items-center gap-2 text-xs text-ink-600">
            <input
              type="checkbox"
              checked={catIncludeArchived}
              onChange={(e) => {
                setCatIncludeArchived(e.target.checked);
                void refreshCatModal(e.target.checked);
              }}
            />
            {text('Show archived categories', 'আর্কাইভ করা ক্যাটাগরি দেখান')}
          </label>

          <div className="divide-y divide-border rounded-lg border border-border">
            {catList.map((cat) => (
              <div key={cat.id} className="flex items-center justify-between gap-2 px-3 py-2 text-[13px]" data-cat-row={cat.name}>
                <div className="min-w-0 flex-1">
                  {renamingId === cat.id ? (
                    <div className="flex items-center gap-1.5">
                      <Input
                        value={renameText}
                        onChange={(e) => setRenameText(e.target.value)}
                        className="flex-1"
                        data-rename-cat-input=""
                      />
                      <Button
                        type="button"
                        size="sm"
                        disabled={catSaving}
                        onClick={() => void handleUpdateCategory(cat, { name: renameText })}
                        data-save-rename-cat=""
                      >
                        {text('Save', 'সেভ')}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={catSaving}
                        onClick={() => setRenamingId(null)}
                      >
                        {text('Cancel', 'বাতিল')}
                      </Button>
                    </div>
                  ) : (
                    <>
                      <div className="font-medium text-ink">
                        {cat.name}
                        {cat.nameBn ? <span className="ml-1.5 text-ink-500">({cat.nameBn})</span> : null}
                      </div>
                      <div className="flex items-center gap-1.5 text-[11px] text-ink-500">
                        {cat.isSystem && <StatusBadge tone="teal">{text('System', 'সিস্টেম')}</StatusBadge>}
                        {cat.status === 'ARCHIVED' && <StatusBadge tone="neutral">{text('Archived', 'আর্কাইভ')}</StatusBadge>}
                        <span>{cat.expenseCount} {text('expenses', 'টি খরচ')}</span>
                      </div>
                    </>
                  )}
                </div>
                {!cat.isSystem && renamingId !== cat.id && (
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setRenamingId(cat.id);
                        setRenameText(cat.name);
                      }}
                      data-rename-cat-btn={cat.name}
                    >
                      {text('Rename', 'নাম বদল')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={catSaving}
                      aria-label={
                        cat.status === 'ACTIVE'
                          ? text(`Archive ${cat.name}`, `${cat.name} আর্কাইভ করুন`)
                          : text(`Restore ${cat.name}`, `${cat.name} ফিরিয়ে আনুন`)
                      }
                      title={
                        cat.status === 'ACTIVE'
                          ? text('Archive category', 'আর্কাইভ করুন')
                          : text('Restore category', 'পুনরুদ্ধার করুন')
                      }
                      onClick={() =>
                        void handleUpdateCategory(cat, {
                          status: cat.status === 'ACTIVE' ? 'ARCHIVED' : 'ACTIVE',
                        })
                      }
                      data-archive-cat-btn={cat.name}
                    >
                      {cat.status === 'ACTIVE' ? (
                        <Archive className="size-3.5" aria-hidden="true" />
                      ) : (
                        <ArchiveRestore className="size-3.5" aria-hidden="true" />
                      )}
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>

      {/* Expense Detail Dialog */}
      <Dialog
        open={detailOpen}
        onOpenChange={(open) => {
          if (!open) {
            detailReqRef.current += 1;
            setDetailOpen(false);
            setDetail(null);
            setDetailError(null);
          }
        }}
      >
        <DialogContent className="max-w-xl max-h-[88vh] overflow-y-auto" data-expense-detail-dialog="">
          <DialogHeader>
            <DialogTitle>
              {detail
                ? `${detail.number} · ${detail.title}`
                : detailLoading
                  ? text('Loading expense…', 'খরচ লোড হচ্ছে…')
                  : text('Expense Details', 'খরচের বিস্তারিত')}
            </DialogTitle>
            {detail && (
              <DialogDescription>
                {detail.categoryName} · {detail.businessDate}
                {detail.payeeName ? ` · ${detail.payeeName}` : ''}
              </DialogDescription>
            )}
          </DialogHeader>

          {detailError && (
            <div className="space-y-3">
              <div role="alert" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
                {detailError}
              </div>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    detailReqRef.current += 1;
                    setDetailOpen(false);
                    setDetail(null);
                    setDetailError(null);
                  }}
                >
                  {text('Close', 'বন্ধ')}
                </Button>
              </DialogFooter>
            </div>
          )}

          {detail && (
            <div className="space-y-4 text-[13px]">
              <div className="grid grid-cols-3 gap-2 rounded-lg border border-border bg-ink-50/50 p-3">
                <div>
                  <p className="text-[11px] text-ink-500">{text('Total', 'মোট')}</p>
                  <p className="font-semibold text-ink">{formatMoney(detail.totalMinor)}</p>
                </div>
                <div>
                  <p className="text-[11px] text-ink-500">{text('Paid', 'পরিশোধ')}</p>
                  <p className="font-semibold text-success">{formatMoney(detail.paidMinor)}</p>
                </div>
                <div>
                  <p className="text-[11px] text-ink-500">{text('Due', 'বাকি')}</p>
                  <p className="font-semibold text-warning">{formatMoney(detail.dueMinor)}</p>
                </div>
              </div>

              {detail.status === 'VOIDED' && (
                <div className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-danger">
                  <strong>{text('Voided:', 'বাতিলকৃত:')}</strong> {detail.voidReason}
                </div>
              )}

              {detail.notes && (
                <p className="text-ink-600">
                  <strong>{text('Notes:', 'নোট:')}</strong> {detail.notes}
                </p>
              )}

              <div>
                <h3 className="mb-1.5 text-xs font-semibold text-ink-600">
                  {text('Payment Vouchers', 'পেমেন্ট ভাউচার')} ({detail.payments.length})
                </h3>
                {detail.payments.length === 0 ? (
                  <p className="text-xs text-ink-500">{text('No payments recorded yet.', 'এখনও কোনো পেমেন্ট হয়নি।')}</p>
                ) : (
                  <div className="divide-y divide-border rounded-lg border border-border">
                    {detail.payments.map((p) => (
                      <div key={p.id} className="flex items-center justify-between px-3 py-2">
                        <div>
                          <div className="font-medium text-ink">
                            {p.number} · {p.accountName}
                          </div>
                          <div className="text-[11px] text-ink-500">
                            {p.businessDate}
                            {p.note ? ` · ${p.note}` : ''}
                          </div>
                        </div>
                        <span className="font-semibold text-ink">{formatMoney(p.amountMinor)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <DialogFooter className="gap-2">
                {canCreate && detail.status === 'POSTED' && detail.dueMinor > 0 && payableAccounts.length > 0 && (
                  <Button type="button" size="sm" onClick={() => openSettleDialog(detail)} data-open-settle-btn="">
                    {text('Settle Due', 'বাকি পরিশোধ')}
                  </Button>
                )}
                {canCreate && detail.status === 'POSTED' && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="gap-1 text-danger"
                    onClick={() => {
                      setVoidReason('');
                      setVoidError(null);
                      setVoidOpen(true);
                    }}
                    data-open-void-btn=""
                  >
                    <Ban className="size-3.5" aria-hidden="true" />
                    {text('Void Expense', 'খরচ বাতিল')}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    detailReqRef.current += 1;
                    setDetailOpen(false);
                    setDetail(null);
                    setDetailError(null);
                  }}
                >
                  {text('Close', 'বন্ধ')}
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Settle Due Modal */}
      <Dialog open={settleOpen} onOpenChange={setSettleOpen}>
        <DialogContent className="max-w-lg max-h-[88vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{text('Settle Expense Due', 'বাকি খরচ পরিশোধ')}</DialogTitle>
            <DialogDescription>
              {detail ? `${detail.number} · ${text('Remaining due:', 'বাকি আছে:')} ${formatMoney(detail.dueMinor)}` : ''}
            </DialogDescription>
          </DialogHeader>
          {settleError && (
            <div role="alert" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
              {settleError}
            </div>
          )}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <p className="text-[11px] text-ink-500">
                {text('Paying now:', 'পরিশোধ:')} <strong>{formatMoney(parsedSettlePaid)}</strong>
                {detail ? (
                  <>
                    {' '}· {text('After payment:', 'পরিশোধের পর বাকি:')}{' '}
                    <strong className={parsedSettlePaid > detail.dueMinor ? 'text-danger' : ''}>
                      {formatMoney(detail.dueMinor - parsedSettlePaid)}
                    </strong>
                  </>
                ) : null}
              </p>
              {payableAccounts.length > 0 && settleLegs.length < 10 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => addPaymentLeg('settle')}
                  data-add-settle-leg=""
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  {text('Add Split', 'আরেকটি অ্যাকাউন্ট')}
                </Button>
              )}
            </div>
            {settleLegs.map((leg, idx) => (
              <div key={leg.key} className="flex items-center gap-2" data-settle-leg={idx}>
                <div className="flex-1">
                  <AppSelect
                    label={`${text('Settle account', 'পরিশোধ অ্যাকাউন্ট')} ${idx + 1}`}
                    value={leg.accountCode}
                    options={payableAccounts.map((a) => ({
                      value: wireMoneyAccountCode(a),
                      label: `${a.name} (${a.type})`,
                    }))}
                    onChange={(val) =>
                      setSettleLegs((prev) => prev.map((x) => (x.key === leg.key ? { ...x, accountCode: val } : x)))
                    }
                  />
                </div>
                <Input
                  type="number"
                  step="0.01"
                  min="0.01"
                  className="w-32"
                  value={leg.amountTaka}
                  onChange={(e) =>
                    setSettleLegs((prev) => prev.map((x) => (x.key === leg.key ? { ...x, amountTaka: e.target.value } : x)))
                  }
                  data-settle-amount={idx}
                />
                {settleLegs.length > 1 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={text('Remove payment', 'পেমেন্ট সরান')}
                    onClick={() => setSettleLegs((prev) => prev.filter((x) => x.key !== leg.key))}
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                )}
              </div>
            ))}
            {settleCashSessionBlocked && (
              <div
                role="alert"
                data-settle-cash-session-warning=""
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning-bg px-3 py-2 text-xs text-warning"
              >
                <span>
                  {cashSession?.sessionOpen
                    ? text(
                        `Cash session is open for ${cashSession.sessionDate}. Change date or pay from Bank/MFS.`,
                        `ক্যাশ সেশন ${cashSession.sessionDate} তারিখের জন্য খোলা আছে। তারিখ বদলান বা ব্যাংক/এমএফএস ব্যবহার করুন।`,
                      )
                    : text(
                        'Cash session is ON and closed. Open Cash Day to pay from Cash Drawer, or switch to Bank/MFS.',
                        'ক্যাশ সেশন চালু কিন্তু বন্ধ আছে। ক্যাশ ড্রয়ার থেকে পরিশোধ করতে ক্যাশ ডে খুলুন বা ব্যাংক/এমএফএস ব্যবহার করুন।',
                      )}
                </span>
                {cashSession?.canStart && !cashSession.sessionOpen && (
                  <Button type="button" variant="outline" size="sm" onClick={() => cashSession.setOpen(true)}>
                    {text('Open Cash Day', 'ক্যাশ ডে খুলুন')}
                  </Button>
                )}
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1 text-xs font-medium text-ink">
                {text('Payment Date', 'তারিখ')}
                <Input type="date" value={settleDate} onChange={(e) => setSettleDate(e.target.value)} />
              </label>
              <label className="space-y-1 text-xs font-medium text-ink">
                {text('Note', 'নোট')}
                <Input value={settleNote} onChange={(e) => setSettleNote(e.target.value)} data-settle-note="" />
              </label>
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setSettleOpen(false)}>
              {text('Cancel', 'বাতিল')}
            </Button>
            <Button
              type="button"
              disabled={settleSubmitting || settleCashSessionBlocked || (detail ? parsedSettlePaid > detail.dueMinor : false)}
              onClick={() => void handleSettle()}
              data-confirm-settle-btn=""
            >
              {settleSubmitting ? text('Saving…', 'সংরক্ষণ হচ্ছে…') : text('Confirm Payment', 'পেমেন্ট নিশ্চিত করুন')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Void Expense Modal */}
      <Dialog open={voidOpen} onOpenChange={setVoidOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{text('Void Expense', 'খরচ বাতিল করুন')}</DialogTitle>
            <DialogDescription>
              {text(
                'This posts a balanced reversal journal on the original business date and cannot be undone.',
                'এটি মূল তারিখে একটি রিভার্সাল জার্নাল পোস্ট করবে এবং ফিরিয়ে নেওয়া যাবে না।',
              )}
            </DialogDescription>
          </DialogHeader>
          {voidError && (
            <div role="alert" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
              {voidError}
            </div>
          )}
          <label className="space-y-1 text-xs font-medium text-ink">
            {text('Reason for voiding *', 'বাতিলের কারণ *')}
            <Input
              value={voidReason}
              onChange={(e) => setVoidReason(e.target.value)}
              placeholder={text('e.g. Duplicate entry', 'যেমন: ভুলবশত দুইবার এন্ট্রি')}
              data-void-reason=""
            />
          </label>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setVoidOpen(false)}>
              {text('Cancel', 'বাতিল')}
            </Button>
            <Button type="button" disabled={voidSubmitting} onClick={() => void handleVoid()} data-confirm-void-btn="">
              {voidSubmitting ? text('Voiding…', 'বাতিল হচ্ছে…') : text('Confirm Void', 'বাতিল নিশ্চিত করুন')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
