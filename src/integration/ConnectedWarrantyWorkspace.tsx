import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowDownToLine,
  Ban,
  CheckCircle2,
  Lock,
  PackageCheck,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  UserRound,
} from 'lucide-react';
import { toast } from 'sonner';
import { PageHeader } from '../components/PageHeader';
import { Button } from '../components/Button';
import { Input } from '../components/Input';
import { AppSelect } from '../components/AppSelect';
import { StatusBadge, type StatusTone } from '../components/StatusBadge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/Table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/Dialog';
import { MotionTabIndicator, MotionTabList } from '../motion/MotionTabList';
import { useOptionalCashSession } from '../contexts/CashSessionContext';
import { useUiCopy } from '../i18n/useUiCopy';
import { warrantyLabel } from '../i18n/warrantyCopy';
import { businessToday } from '../utils/dateRange';
import { downloadReport, printReport, type Report } from '../utils/reportOutput';
import { useSession } from './SessionProvider.tsx';
import { ApiError } from './errors.ts';
import { generateOperationId } from './operation.ts';
import { readMoneyAccounts, type ServerMoneyAccount } from './accounts.ts';
import { canViewAnyMoneyAccount, formatMinorBdt } from './money-writes.ts';
import { readPurchaseSuppliers, type ServerPurchaseSupplier } from './purchase-suppliers.ts';
import { canViewPurchaseSuppliers } from './purchase-writes.ts';
import {
  formatQtyMilli,
  parseTakaInputToMinor,
  wireMoneyAccountCode,
} from './sales-writes.ts';
import {
  canManageWarranty,
  canRefundWarranty,
  canViewAvailableSerials,
  canViewCustomerPhone,
  canViewWarranty,
  canViewWarrantyCosts,
  createWarrantyClaim,
  listWarrantyClaims,
  lookupWarrantyCandidates,
  moveWarrantyClaim,
  readAvailableProductSerials,
  readWarrantyClaimDetail,
  type ServerAvailableSerialsList,
  type ServerSerialUnit,
  type ServerWarrantyClaimDetail,
  type ServerWarrantyClaimListItem,
  type ServerWarrantyClaimStatus,
  type ServerWarrantyClaimSummary,
  type ServerWarrantyHandling,
  type ServerWarrantyLookupResult,
  type ServerWarrantyRoute,
  type ServerWarrantySaleLineLookupMatch,
  type ServerWarrantySerialLookupMatch,
} from './warranty.ts';

type WarrantyTabId = 'open' | 'supplier' | 'history' | 'all';
type SelectedLookupTarget =
  | { kind: 'serial'; match: ServerWarrantySerialLookupMatch }
  | { kind: 'saleLine'; match: ServerWarrantySaleLineLookupMatch };

const EMPTY_PERMISSIONS: readonly string[] = [];
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const INITIAL_SUMMARY: ServerWarrantyClaimSummary = {
  totalCount: 0,
  openCount: 0,
  receivedCount: 0,
  sentToSupplierCount: 0,
  settledCount: 0,
  rejectedCount: 0,
  activeLoanerCount: 0,
};

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.message) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function isVersionConflictError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.code === 'VERSION_CONFLICT';
}

function claimStatusTone(status: ServerWarrantyClaimStatus): StatusTone {
  switch (status) {
    case 'RECEIVED':
      return 'info';
    case 'SENT_TO_SUPPLIER':
      return 'teal';
    case 'SETTLED':
      return 'success';
    case 'REJECTED':
      return 'danger';
  }
}

export function ConnectedWarrantyWorkspace() {
  const { snapshot } = useSession();
  const cash = useOptionalCashSession();
  const { language, text } = useUiCopy();
  const wl = useCallback((label: string) => warrantyLabel(language, label), [language]);
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const isAuth = snapshot.status === 'authenticated';
  const identityKey = isAuth ? `${snapshot.tenantId}:${snapshot.userId}:${snapshot.epoch}` : '';
  const permissions = isAuth ? snapshot.permissions : EMPTY_PERMISSIONS;

  const tokenRef = useRef(isAuth ? snapshot.accessToken : '');
  tokenRef.current = isAuth ? snapshot.accessToken : '';
  const identityRef = useRef(identityKey);
  identityRef.current = identityKey;
  const textRef = useRef(text);
  textRef.current = text;

  const canView = canViewWarranty(permissions);
  const canManage = canManageWarranty(permissions);
  const canRefund = canRefundWarranty(permissions);
  const canViewCosts = canViewWarrantyCosts(permissions);
  const canViewPhone = canViewCustomerPhone(permissions);
  const canViewAvailSerials = canViewAvailableSerials(permissions);
  const canSeeSuppliers = canViewPurchaseSuppliers(permissions);
  const canSeeMoney = canViewAnyMoneyAccount(permissions);

  // List & filter state
  const [activeTab, setActiveTab] = useState<WarrantyTabId>('open');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | ServerWarrantyClaimStatus>('ALL');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [claims, setClaims] = useState<ServerWarrantyClaimListItem[]>([]);
  const [summary, setSummary] = useState<ServerWarrantyClaimSummary>(INITIAL_SUMMARY);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Reference metadata (accounts + suppliers)
  const [accounts, setAccounts] = useState<ServerMoneyAccount[]>([]);
  const [suppliers, setSuppliers] = useState<ServerPurchaseSupplier[]>([]);

  // Detail & timeline modal state
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailClaim, setDetailClaim] = useState<ServerWarrantyClaimDetail | null>(null);

  // Receive Warranty modal state
  const [receiveOpen, setReceiveOpen] = useState(false);
  const [lookupSerial, setLookupSerial] = useState('');
  const [lookupInvoice, setLookupInvoice] = useState('');
  const [lookupPhone, setLookupPhone] = useState('');
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupResult, setLookupResult] = useState<ServerWarrantyLookupResult | null>(null);
  const [selectedTarget, setSelectedTarget] = useState<SelectedLookupTarget | null>(null);
  const [receiveIssue, setReceiveIssue] = useState('');
  const [receiveHandling, setReceiveHandling] = useState<ServerWarrantyHandling>('SHOP');
  const [receiveCourier, setReceiveCourier] = useState('');
  const [receiveRoute, setReceiveRoute] = useState<ServerWarrantyRoute>('IN_HOUSE');
  const [receiveSupplierId, setReceiveSupplierId] = useState('');
  const [receiveSupplierRef, setReceiveSupplierRef] = useState('');
  const [receiveExpectedDate, setReceiveExpectedDate] = useState('');
  const [receiveClaimDate, setReceiveClaimDate] = useState(() => businessToday());
  const [receiveLoanerUnitId, setReceiveLoanerUnitId] = useState('');
  const [receiveAvailLoaners, setReceiveAvailLoaners] = useState<ServerSerialUnit[]>([]);
  const [receiveLoanersLoading, setReceiveLoanersLoading] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const createOpIdRef = useRef<string>(generateOperationId());
  const rotateCreateOpId = useCallback(() => {
    createOpIdRef.current = generateOperationId();
  }, []);

  // Shared move target & operation guard
  const [actionTarget, setActionTarget] = useState<ServerWarrantyClaimDetail | null>(null);
  const moveOpIdRef = useRef<string>(generateOperationId());
  const rotateMoveOpId = useCallback(() => {
    moveOpIdRef.current = generateOperationId();
  }, []);

  // Send to Supplier modal state
  const [sendOpen, setSendOpen] = useState(false);
  const [sendHandling, setSendHandling] = useState<ServerWarrantyHandling>('SHOP');
  const [sendRoute, setSendRoute] = useState<ServerWarrantyRoute>('SUPPLIER');
  const [sendCourier, setSendCourier] = useState('');
  const [sendSupplierId, setSendSupplierId] = useState('');
  const [sendSupplierRef, setSendSupplierRef] = useState('');
  const [sendExpectedDate, setSendExpectedDate] = useState('');
  const [sendNote, setSendNote] = useState('');
  const [sendBusy, setSendBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);

  // Loaner Issue / Return modal state
  const [loanerOpen, setLoanerOpen] = useState(false);
  const [loanerUnitId, setLoanerUnitId] = useState('');
  const [loanerAvailUnits, setLoanerAvailUnits] = useState<ServerSerialUnit[]>([]);
  const [loanerLoadingUnits, setLoanerLoadingUnits] = useState(false);
  const [loanerNote, setLoanerNote] = useState('');
  const [loanerBusy, setLoanerBusy] = useState(false);
  const [loanerError, setLoanerError] = useState<string | null>(null);

  // Settle Claim modal state
  const [settleOpen, setSettleOpen] = useState(false);
  const [settleType, setSettleType] = useState<'REPAIR' | 'REPLACE' | 'REFUND'>('REPAIR');
  const [settleBusinessDate, setSettleBusinessDate] = useState(() => businessToday());
  const [settleReplacementUnitId, setSettleReplacementUnitId] = useState('');
  const [settleAvailUnits, setSettleAvailUnits] = useState<ServerSerialUnit[]>([]);
  const [settleLoadingUnits, setSettleLoadingUnits] = useState(false);
  const [settleRecoveryText, setSettleRecoveryText] = useState('');
  const [settleRecoveryAccount, setSettleRecoveryAccount] = useState('');
  const [settleRefundText, setSettleRefundText] = useState('');
  const [settleRefundAccount, setSettleRefundAccount] = useState('');
  const [settleRefundCreditText, setSettleRefundCreditText] = useState('');
  const [settleNote, setSettleNote] = useState('');
  const [settleBusy, setSettleBusy] = useState(false);
  const [settleError, setSettleError] = useState<string | null>(null);

  // Reject Claim modal state
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectNote, setRejectNote] = useState('');
  const [rejectBusinessDate, setRejectBusinessDate] = useState(() => businessToday());
  const [rejectBusy, setRejectBusy] = useState(false);
  const [rejectError, setRejectError] = useState<string | null>(null);

  // Generation / abort guards
  const listGenRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const metaGenRef = useRef(0);
  const metaAbortRef = useRef<AbortController | null>(null);
  const detailGenRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const lookupGenRef = useRef(0);
  const lookupAbortRef = useRef<AbortController | null>(null);
  const handledDeepLinkInvoiceRef = useRef<string | null>(null);
  const handledDeepLinkClaimRef = useRef<string | null>(null);

  // Reset ALL tenant-scoped state on tenant/user change
  useEffect(() => {
    listGenRef.current += 1;
    metaGenRef.current += 1;
    detailGenRef.current += 1;
    lookupGenRef.current += 1;
    listAbortRef.current?.abort();
    metaAbortRef.current?.abort();
    detailAbortRef.current?.abort();
    lookupAbortRef.current?.abort();
    handledDeepLinkInvoiceRef.current = null;
    handledDeepLinkClaimRef.current = null;

    setClaims([]);
    setSummary(INITIAL_SUMMARY);
    setNextCursor(null);
    setLoading(false);
    setLoadingMore(false);
    setLoadError(null);
    setAccounts([]);
    setSuppliers([]);

    setDetailOpen(false);
    setDetailLoading(false);
    setDetailError(null);
    setDetailClaim(null);

    setReceiveOpen(false);
    setLookupSerial('');
    setLookupInvoice('');
    setLookupPhone('');
    setLookupLoading(false);
    setLookupError(null);
    setLookupResult(null);
    setSelectedTarget(null);
    setReceiveIssue('');
    setReceiveHandling('SHOP');
    setReceiveCourier('');
    setReceiveRoute('IN_HOUSE');
    setReceiveSupplierId('');
    setReceiveSupplierRef('');
    setReceiveExpectedDate('');
    setReceiveClaimDate(businessToday());
    setReceiveLoanerUnitId('');
    setReceiveAvailLoaners([]);
    setReceiveLoanersLoading(false);
    setCreateBusy(false);
    setCreateError(null);
    rotateCreateOpId();

    setActionTarget(null);
    rotateMoveOpId();
    setSendOpen(false);
    setSendBusy(false);
    setSendError(null);
    setLoanerOpen(false);
    setLoanerBusy(false);
    setLoanerError(null);
    setSettleOpen(false);
    setSettleBusy(false);
    setSettleError(null);
    setRejectOpen(false);
    setRejectBusy(false);
    setRejectError(null);
  }, [identityKey, rotateCreateOpId, rotateMoveOpId]);

  const activeMoneyAccounts = useMemo(
    () => accounts.filter((a) => a.status === 'ACTIVE' && a.type !== 'LOAN'),
    [accounts],
  );
  const activeMoneyOptions = useMemo(
    () =>
      activeMoneyAccounts.map((a) => ({
        value: wireMoneyAccountCode(a),
        label: `${a.name} (${a.type}${a.isDrawer ? ' · Drawer' : ''})`,
      })),
    [activeMoneyAccounts],
  );
  const defaultAccountCode = useMemo(() => {
    const firstNonDrawer = activeMoneyAccounts.find((a) => a.type === 'CASH' && !a.isDrawer);
    const firstCash = activeMoneyAccounts.find((a) => a.type === 'CASH');
    const chosen = firstNonDrawer ?? firstCash ?? activeMoneyAccounts[0];
    return chosen ? wireMoneyAccountCode(chosen) : '';
  }, [activeMoneyAccounts]);

  const supplierOptions = useMemo(
    () => [
      { value: '', label: text('Select supplier (optional)', 'সরবরাহকারী নির্বাচন করুন (ঐচ্ছিক)') },
      ...suppliers.map((s) => ({
        value: s.id,
        label: s.phone ? `${s.name} · ${s.phone}` : s.name,
      })),
    ],
    [suppliers, text],
  );

  // Load metadata (money accounts + suppliers)
  useEffect(() => {
    if (!isAuth || !canView) return;
    metaAbortRef.current?.abort();
    const controller = new AbortController();
    metaAbortRef.current = controller;
    const expectedId = identityRef.current;
    const gen = ++metaGenRef.current;

    if (canSeeMoney) {
      readMoneyAccounts(tokenRef.current, {}, controller.signal)
        .then((res) => {
          if (identityRef.current === expectedId && metaGenRef.current === gen && !controller.signal.aborted) {
            setAccounts(res.accounts);
          }
        })
        .catch(() => {
          if (identityRef.current === expectedId && metaGenRef.current === gen && !controller.signal.aborted) {
            setAccounts([]);
          }
        });
    }
    if (canSeeSuppliers) {
      readPurchaseSuppliers(tokenRef.current, { status: 'ACTIVE', limit: 200 }, controller.signal)
        .then((res) => {
          if (identityRef.current === expectedId && metaGenRef.current === gen && !controller.signal.aborted) {
            setSuppliers(res.data);
          }
        })
        .catch(() => {
          if (identityRef.current === expectedId && metaGenRef.current === gen && !controller.signal.aborted) {
            setSuppliers([]);
          }
        });
    }

    return () => controller.abort();
  }, [identityKey, isAuth, canView, canSeeMoney, canSeeSuppliers]);

  // Load claims list
  const loadClaims = useCallback(
    async (cursor?: string) => {
      if (!isAuth || !canView) return;
      if (fromDate && toDate && fromDate > toDate) {
        setLoadError(textRef.current('From date cannot be after To date.', 'শুরুর তারিখ শেষের তারিখের পরে হতে পারে না।'));
        return;
      }
      if (!cursor) {
        listAbortRef.current?.abort();
      }
      const controller = new AbortController();
      if (!cursor) listAbortRef.current = controller;
      const expectedId = identityRef.current;
      const gen = ++listGenRef.current;

      if (cursor) setLoadingMore(true);
      else setLoading(true);
      setLoadError(null);

      const effectiveStatus: 'ALL' | ServerWarrantyClaimStatus =
        activeTab === 'supplier'
          ? 'SENT_TO_SUPPLIER'
          : activeTab === 'open' && (statusFilter === 'SETTLED' || statusFilter === 'REJECTED')
            ? 'ALL'
            : activeTab === 'history' && (statusFilter === 'RECEIVED' || statusFilter === 'SENT_TO_SUPPLIER')
              ? 'ALL'
              : statusFilter;

      try {
        const res = await listWarrantyClaims(
          tokenRef.current,
          {
            ...(effectiveStatus !== 'ALL' ? { status: effectiveStatus } : {}),
            ...(activeTab === 'open' && effectiveStatus === 'ALL' ? { openOnly: true } : {}),
            ...(searchQuery.trim() ? { search: searchQuery.trim() } : {}),
            ...(fromDate ? { fromDate } : {}),
            ...(toDate ? { toDate } : {}),
            ...(cursor ? { cursor } : {}),
            limit: 40,
          },
          controller.signal,
        );
        if (identityRef.current !== expectedId || (!cursor && listGenRef.current !== gen) || controller.signal.aborted) {
          return;
        }
        setSummary(res.summary);
        setNextCursor(res.nextCursor);
        if (cursor) {
          setClaims((prev) => {
            const seen = new Set(prev.map((x) => x.id));
            const next = [...prev];
            for (const item of res.items) {
              if (!seen.has(item.id)) next.push(item);
            }
            return next;
          });
        } else {
          setClaims(res.items);
        }
      } catch (err: unknown) {
        if (identityRef.current !== expectedId || controller.signal.aborted) return;
        setLoadError(errorMessage(err, textRef.current('Failed to load warranty claims', 'ওয়ারেন্টি ক্লেইম লোড করা যায়নি')));
      } finally {
        if (identityRef.current === expectedId && !controller.signal.aborted) {
          if (cursor) setLoadingMore(false);
          else setLoading(false);
        }
      }
    },
    [isAuth, canView, activeTab, statusFilter, searchQuery, fromDate, toDate],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadClaims();
    }, 100);
    return () => window.clearTimeout(timer);
  }, [identityKey, loadClaims]);

  const visibleClaims = useMemo(() => {
    if (activeTab === 'history') {
      return claims.filter((c) => c.status === 'SETTLED' || c.status === 'REJECTED');
    }
    if (activeTab === 'supplier') {
      return claims.filter((c) => c.status === 'SENT_TO_SUPPLIER');
    }
    if (activeTab === 'open') {
      return claims.filter((c) => c.status === 'RECEIVED' || c.status === 'SENT_TO_SUPPLIER');
    }
    return claims;
  }, [activeTab, claims]);

  // Open claim detail modal
  const openClaimDetail = useCallback(
    async (claimId: string) => {
      if (!isAuth || !canView || !ULID_RE.test(claimId)) return;
      detailAbortRef.current?.abort();
      const controller = new AbortController();
      detailAbortRef.current = controller;
      const expectedId = identityRef.current;
      const gen = ++detailGenRef.current;

      setDetailOpen(true);
      setDetailLoading(true);
      setDetailError(null);
      setDetailClaim(null);

      try {
        const data = await readWarrantyClaimDetail(tokenRef.current, claimId, controller.signal);
        if (identityRef.current !== expectedId || detailGenRef.current !== gen || controller.signal.aborted) {
          return;
        }
        setDetailClaim(data);
      } catch (err: unknown) {
        if (identityRef.current !== expectedId || detailGenRef.current !== gen || controller.signal.aborted) {
          return;
        }
        setDetailError(errorMessage(err, textRef.current('Could not load warranty claim details', 'ওয়ারেন্টি তথ্য লোড করা যায়নি')));
      } finally {
        if (identityRef.current === expectedId && detailGenRef.current === gen && !controller.signal.aborted) {
          setDetailLoading(false);
        }
      }
    },
    [isAuth, canView],
  );

  // Lookup warranty candidates for Receive Warranty modal
  const runLookup = useCallback(
    async (overrides?: { serial?: string; invoiceNumber?: string; phone?: string }) => {
      if (!isAuth || !canView) return;
      const serial = (overrides?.serial ?? lookupSerial).trim();
      const invoiceNumber = (overrides?.invoiceNumber ?? lookupInvoice).trim();
      const phone = canViewPhone ? (overrides?.phone ?? lookupPhone).trim() : '';

      if (!serial && !invoiceNumber && !phone) {
        setLookupError(
          textRef.current(
            canViewPhone
              ? 'Enter a serial number, invoice number, or customer phone to search.'
              : 'Enter a serial number or invoice number to search.',
            canViewPhone
              ? 'খুঁজতে সিরিয়াল নম্বর, বিল নম্বর বা ফোন নম্বর লিখুন।'
              : 'খুঁজতে সিরিয়াল নম্বর বা বিল নম্বর লিখুন।',
          ),
        );
        return;
      }

      lookupAbortRef.current?.abort();
      const controller = new AbortController();
      lookupAbortRef.current = controller;
      const expectedId = identityRef.current;
      const gen = ++lookupGenRef.current;

      setLookupLoading(true);
      setLookupError(null);
      setSelectedTarget(null);
      setCreateError(null);

      try {
        const result = await lookupWarrantyCandidates(
          tokenRef.current,
          {
            ...(serial ? { serial } : {}),
            ...(invoiceNumber ? { invoiceNumber } : {}),
            ...(phone ? { phone } : {}),
          },
          controller.signal,
        );
        if (identityRef.current !== expectedId || lookupGenRef.current !== gen || controller.signal.aborted) {
          return;
        }
        setLookupResult(result);
        const firstEligibleSerial = result.serialMatches.find((m) => !m.activeClaimId);
        const firstEligibleLine = result.saleLineMatches.find((m) => !m.activeClaimId);
        if (firstEligibleSerial) {
          setSelectedTarget({ kind: 'serial', match: firstEligibleSerial });
          setReceiveSupplierId(firstEligibleSerial.supplierPartyId ?? '');
          setReceiveRoute(firstEligibleSerial.supplierPartyId ? 'SUPPLIER' : 'IN_HOUSE');
        } else if (firstEligibleLine) {
          setSelectedTarget({ kind: 'saleLine', match: firstEligibleLine });
          setReceiveSupplierId(firstEligibleLine.supplierPartyId ?? '');
          setReceiveRoute(firstEligibleLine.supplierPartyId ? 'SUPPLIER' : 'IN_HOUSE');
        }
      } catch (err: unknown) {
        if (identityRef.current !== expectedId || lookupGenRef.current !== gen || controller.signal.aborted) {
          return;
        }
        setLookupResult(null);
        setLookupError(errorMessage(err, textRef.current('Warranty lookup failed', 'ওয়ারেন্টি অনুসন্ধান ব্যর্থ হয়েছে')));
      } finally {
        if (identityRef.current === expectedId && lookupGenRef.current === gen && !controller.signal.aborted) {
          setLookupLoading(false);
        }
      }
    },
    [isAuth, canView, canViewPhone, lookupSerial, lookupInvoice, lookupPhone],
  );

  const openReceiveModal = useCallback(
    (initialInvoiceNumber?: string) => {
      if (!canManage) return;
      rotateCreateOpId();
      setReceiveOpen(true);
      setLookupSerial('');
      setLookupInvoice(initialInvoiceNumber ?? '');
      setLookupPhone('');
      setLookupError(null);
      setLookupResult(null);
      setSelectedTarget(null);
      setReceiveIssue('');
      setReceiveHandling('SHOP');
      setReceiveCourier('');
      setReceiveRoute('IN_HOUSE');
      setReceiveSupplierId('');
      setReceiveSupplierRef('');
      setReceiveExpectedDate('');
      setReceiveClaimDate(businessToday());
      setReceiveLoanerUnitId('');
      setReceiveAvailLoaners([]);
      setCreateBusy(false);
      setCreateError(null);
      if (initialInvoiceNumber?.trim()) {
        void runLookup({ serial: '', invoiceNumber: initialInvoiceNumber.trim(), phone: '' });
      }
    },
    [canManage, rotateCreateOpId, runLookup],
  );

  // Load optional available loaners when a Receive target product is picked
  const selectedProductId = selectedTarget?.match.productId ?? null;
  const selectedUnitId = selectedTarget?.kind === 'serial' ? selectedTarget.match.inventoryUnitId : null;
  useEffect(() => {
    if (!receiveOpen || !selectedProductId || !isAuth || !canViewAvailSerials) {
      setReceiveAvailLoaners([]);
      setReceiveLoanerUnitId('');
      return;
    }
    const controller = new AbortController();
    const expectedId = identityRef.current;
    setReceiveLoanersLoading(true);
    readAvailableProductSerials(tokenRef.current, selectedProductId, { limit: 100 }, controller.signal)
      .then((res: ServerAvailableSerialsList) => {
        if (identityRef.current !== expectedId || controller.signal.aborted) return;
        setReceiveAvailLoaners(res.items.filter((u) => u.id !== selectedUnitId));
      })
      .catch(() => {
        if (identityRef.current !== expectedId || controller.signal.aborted) return;
        setReceiveAvailLoaners([]);
      })
      .finally(() => {
        if (identityRef.current === expectedId && !controller.signal.aborted) {
          setReceiveLoanersLoading(false);
        }
      });
    return () => controller.abort();
  }, [receiveOpen, selectedProductId, selectedUnitId, isAuth, canViewAvailSerials]);

  // Handle URL deep links (?invoice=..., ?claim=...)
  const paramInvoice = searchParams.get('invoice');
  const paramClaim = searchParams.get('claim');
  useEffect(() => {
    if (!isAuth || !canView) return;
    if (paramClaim && ULID_RE.test(paramClaim) && handledDeepLinkClaimRef.current !== paramClaim) {
      handledDeepLinkClaimRef.current = paramClaim;
      void openClaimDetail(paramClaim);
      const next = new URLSearchParams(searchParams);
      next.delete('claim');
      setSearchParams(next, { replace: true });
    }
  }, [isAuth, canView, paramClaim, searchParams, setSearchParams, openClaimDetail]);

  useEffect(() => {
    if (!isAuth || !canView) return;
    const trimmed = paramInvoice?.trim() ?? '';
    if (trimmed && handledDeepLinkInvoiceRef.current !== paramInvoice) {
      handledDeepLinkInvoiceRef.current = paramInvoice;
      if (canManage) {
        openReceiveModal(trimmed);
      } else {
        setActiveTab('all');
        setStatusFilter('ALL');
        setSearchQuery(trimmed);
      }
      const next = new URLSearchParams(searchParams);
      next.delete('invoice');
      setSearchParams(next, { replace: true });
    }
  }, [isAuth, canView, canManage, paramInvoice, searchParams, setSearchParams, openReceiveModal]);

  // Create claim submit
  const handleCreateClaim = async () => {
    if (!isAuth || !canManage || createBusy) return;
    setCreateError(null);
    if (!selectedTarget) {
      setCreateError(
        text(
          'Search and select a sold serial or invoice item first.',
          'প্রথমে অনুসন্ধান করে বিক্রিত সিরিয়াল বা বিলের পণ্য নির্বাচন করুন।',
        ),
      );
      return;
    }
    if (selectedTarget.match.activeClaimId) {
      setCreateError(
        text(
          `This item already has an active claim (${selectedTarget.match.activeClaimNumber ?? selectedTarget.match.activeClaimId}).`,
          'এই পণ্যের বিরুদ্ধে ইতোমধ্যে একটি চলমান ক্লেইম রয়েছে।',
        ),
      );
      return;
    }
    const issue = receiveIssue.trim();
    if (!issue) {
      setCreateError(text('Describe the warranty issue reported by the customer.', 'ক্রেতার জানানো সমস্যাটি লিখুন।'));
      return;
    }
    if (receiveExpectedDate && receiveClaimDate && receiveExpectedDate < receiveClaimDate) {
      setCreateError(
        text('Expected return date cannot precede the claim date.', 'সম্ভাব্য ফেরতের তারিখ ক্লেইমের তারিখের আগে হতে পারবে না।'),
      );
      return;
    }

    setCreateBusy(true);
    const expectedId = identityRef.current;
    try {
      const created = await createWarrantyClaim(
        tokenRef.current,
        {
          ...(selectedTarget.kind === 'serial'
            ? {
                inventoryUnitId: selectedTarget.match.inventoryUnitId,
                saleId: selectedTarget.match.saleId,
                ...(selectedTarget.match.saleLineId ? { saleLineId: selectedTarget.match.saleLineId } : {}),
                productId: selectedTarget.match.productId,
              }
            : {
                saleId: selectedTarget.match.saleId,
                saleLineId: selectedTarget.match.saleLineId,
                productId: selectedTarget.match.productId,
              }),
          issueDescription: issue,
          claimDate: receiveClaimDate || null,
          handling: receiveHandling,
          route: receiveRoute,
          courierName: receiveHandling === 'COURIER' && receiveCourier.trim() ? receiveCourier.trim() : null,
          supplierPartyId: receiveRoute !== 'IN_HOUSE' && receiveSupplierId ? receiveSupplierId : null,
          supplierRef: receiveRoute !== 'IN_HOUSE' && receiveSupplierRef.trim() ? receiveSupplierRef.trim() : null,
          expectedDate: receiveExpectedDate || null,
          loanerUnitId: receiveLoanerUnitId || null,
        },
        createOpIdRef.current,
      );
      if (identityRef.current !== expectedId) return;
      rotateCreateOpId();
      setReceiveOpen(false);
      setDetailClaim(created);
      setDetailOpen(true);
      toast.success(
        text(
          `Warranty claim ${created.number} created`,
          `ওয়ারেন্টি ক্লেইম ${created.number} তৈরি হয়েছে`,
        ),
      );
      void loadClaims();
    } catch (err: unknown) {
      if (identityRef.current !== expectedId) return;
      const msg = errorMessage(err, text('Could not create warranty claim', 'ওয়ারেন্টি ক্লেইম তৈরি করা যায়নি'));
      setCreateError(msg);
      toast.error(msg);
    } finally {
      if (identityRef.current === expectedId) setCreateBusy(false);
    }
  };

  // Conflict recovery helper for state transitions
  const refreshTargetAfterConflict = async (
    claimId: string,
    setLocalError: (msg: string) => void,
  ) => {
    const expectedId = identityRef.current;
    try {
      const latest = await readWarrantyClaimDetail(tokenRef.current, claimId);
      if (identityRef.current !== expectedId) return;
      setActionTarget(latest);
      if (detailClaim?.id === claimId) setDetailClaim(latest);
      rotateMoveOpId();
      setLocalError(
        text(
          `Claim was updated elsewhere (now v${latest.version} · ${latest.status}). Reloaded latest state — review and retry.`,
          `ক্লেইমটি অন্য কোথাও আপডেট হয়েছে (বর্তমান সংস্করণ v${latest.version})। সর্বশেষ অবস্থা লোড হয়েছে — যাচাই করে আবার চেষ্টা করুন।`,
        ),
      );
      void loadClaims();
    } catch {
      if (identityRef.current !== expectedId) return;
      setLocalError(text('Claim version conflict. Refresh and try again.', 'সংস্করণ দ্বন্দ্ব হয়েছে। রিফ্রেশ করে আবার চেষ্টা করুন।'));
    }
  };

  // Open action modals
  const openSendModal = (claim: ServerWarrantyClaimDetail) => {
    rotateMoveOpId();
    setActionTarget(claim);
    setSendHandling(claim.handling);
    setSendRoute(claim.route === 'IN_HOUSE' ? 'SUPPLIER' : claim.route);
    setSendCourier(claim.courierName ?? '');
    setSendSupplierId(claim.supplierPartyId ?? '');
    setSendSupplierRef(claim.supplierRef ?? '');
    setSendExpectedDate(claim.expectedDate ?? '');
    setSendNote('');
    setSendBusy(false);
    setSendError(null);
    setSendOpen(true);
  };

  const openLoanerModal = (claim: ServerWarrantyClaimDetail) => {
    rotateMoveOpId();
    setActionTarget(claim);
    setLoanerUnitId('');
    setLoanerAvailUnits([]);
    setLoanerNote('');
    setLoanerBusy(false);
    setLoanerError(null);
    setLoanerOpen(true);

    const hasActiveLoaner = Boolean(claim.loanerUnitId && !claim.loanerReturnedAt);
    if (!hasActiveLoaner && canViewAvailSerials) {
      setLoanerLoadingUnits(true);
      const expectedId = identityRef.current;
      readAvailableProductSerials(tokenRef.current, claim.productId, { limit: 100 })
        .then((res) => {
          if (identityRef.current !== expectedId) return;
          setLoanerAvailUnits(res.items.filter((u) => u.id !== claim.inventoryUnitId));
        })
        .catch(() => {
          if (identityRef.current !== expectedId) return;
          setLoanerAvailUnits([]);
        })
        .finally(() => {
          if (identityRef.current === expectedId) setLoanerLoadingUnits(false);
        });
    } else {
      setLoanerLoadingUnits(false);
    }
  };

  const openSettleModal = (claim: ServerWarrantyClaimDetail) => {
    rotateMoveOpId();
    setActionTarget(claim);
    setSettleType('REPAIR');
    setSettleBusinessDate(businessToday());
    setSettleReplacementUnitId(claim.loanerUnitId && !claim.loanerReturnedAt ? claim.loanerUnitId : '');
    setSettleAvailUnits([]);
    setSettleRecoveryText('');
    setSettleRecoveryAccount(defaultAccountCode);
    setSettleRefundText('');
    setSettleRefundAccount(defaultAccountCode);
    setSettleRefundCreditText('');
    setSettleNote('');
    setSettleBusy(false);
    setSettleError(null);
    setSettleOpen(true);

    if (canViewAvailSerials) {
      setSettleLoadingUnits(true);
      const expectedId = identityRef.current;
      readAvailableProductSerials(tokenRef.current, claim.productId, { limit: 150 })
        .then((res) => {
          if (identityRef.current !== expectedId) return;
          setSettleAvailUnits(res.items.filter((u) => u.id !== claim.inventoryUnitId));
        })
        .catch(() => {
          if (identityRef.current !== expectedId) return;
          setSettleAvailUnits([]);
        })
        .finally(() => {
          if (identityRef.current === expectedId) setSettleLoadingUnits(false);
        });
    } else {
      setSettleLoadingUnits(false);
    }
  };

  const openRejectModal = (claim: ServerWarrantyClaimDetail) => {
    rotateMoveOpId();
    setActionTarget(claim);
    setRejectNote('');
    setRejectBusinessDate(businessToday());
    setRejectBusy(false);
    setRejectError(null);
    setRejectOpen(true);
  };

  // Send to Supplier submit
  const handleSendSubmit = async () => {
    if (!actionTarget || !canManage || sendBusy) return;
    setSendError(null);
    if (sendExpectedDate && sendExpectedDate < actionTarget.claimDate) {
      setSendError(text('Expected date cannot precede claim date.', 'সম্ভাব্য তারিখ ক্লেইমের তারিখের আগে হতে পারবে না।'));
      return;
    }

    setSendBusy(true);
    const expectedId = identityRef.current;
    try {
      const updated = await moveWarrantyClaim(
        tokenRef.current,
        actionTarget.id,
        {
          toStatus: 'SENT_TO_SUPPLIER',
          version: actionTarget.version,
          handling: sendHandling,
          route: sendRoute,
          courierName: sendHandling === 'COURIER' && sendCourier.trim() ? sendCourier.trim() : null,
          supplierPartyId: sendSupplierId || null,
          supplierRef: sendSupplierRef.trim() || null,
          expectedDate: sendExpectedDate || null,
          note: sendNote.trim() || null,
        },
        moveOpIdRef.current,
      );
      if (identityRef.current !== expectedId) return;
      rotateMoveOpId();
      setSendOpen(false);
      setActionTarget(updated);
      setDetailClaim(updated);
      toast.success(text(`${updated.number} sent to supplier`, `${updated.number} সরবরাহকারীর কাছে পাঠানো হয়েছে`));
      void loadClaims();
    } catch (err: unknown) {
      if (identityRef.current !== expectedId) return;
      if (isVersionConflictError(err)) {
        await refreshTargetAfterConflict(actionTarget.id, setSendError);
        return;
      }
      setSendError(errorMessage(err, text('Could not send claim to supplier', 'সরবরাহকারীর কাছে পাঠানো যায়নি')));
    } finally {
      if (identityRef.current === expectedId) setSendBusy(false);
    }
  };

  // Loaner ISSUE / RETURN submit
  const handleLoanerSubmit = async () => {
    if (!actionTarget || !canManage || loanerBusy) return;
    setLoanerError(null);
    const isReturning = Boolean(actionTarget.loanerUnitId && !actionTarget.loanerReturnedAt);
    if (!isReturning && !loanerUnitId) {
      setLoanerError(text('Select an available serial unit to issue as a loaner.', 'ধারে দেওয়ার জন্য একটি উপলব্ধ সিরিয়াল নির্বাচন করুন।'));
      return;
    }

    setLoanerBusy(true);
    const expectedId = identityRef.current;
    try {
      const updated = await moveWarrantyClaim(
        tokenRef.current,
        actionTarget.id,
        {
          toStatus: actionTarget.status,
          version: actionTarget.version,
          loanerAction: isReturning ? 'RETURN' : 'ISSUE',
          ...(isReturning ? {} : { loanerUnitId }),
          note: loanerNote.trim() || null,
        },
        moveOpIdRef.current,
      );
      if (identityRef.current !== expectedId) return;
      rotateMoveOpId();
      setLoanerOpen(false);
      setActionTarget(updated);
      setDetailClaim(updated);
      toast.success(
        text(
          isReturning ? `Loaner returned on ${updated.number}` : `Loaner issued on ${updated.number}`,
          isReturning ? `${updated.number}-এর লোনার ফেরত নেওয়া হয়েছে` : `${updated.number}-এ লোনার দেওয়া হয়েছে`,
        ),
      );
      void loadClaims();
    } catch (err: unknown) {
      if (identityRef.current !== expectedId) return;
      if (isVersionConflictError(err)) {
        await refreshTargetAfterConflict(actionTarget.id, setLoanerError);
        return;
      }
      setLoanerError(errorMessage(err, text('Could not update loaner unit', 'লোনার আপডেট করা যায়নি')));
    } finally {
      if (identityRef.current === expectedId) setLoanerBusy(false);
    }
  };

  // MOD-005 Cash Session drawer guard for Settle modal
  const isAccountDrawerBlocked = useCallback(
    (accountCode: string, targetDate: string) => {
      if (!accountCode || !cash?.enabled) return false;
      const acct = activeMoneyAccounts.find((a) => wireMoneyAccountCode(a) === accountCode);
      if (!acct || acct.type !== 'CASH' || !acct.isDrawer) return false;
      return !cash.sessionOpen || cash.sessionDate !== targetDate;
    },
    [activeMoneyAccounts, cash],
  );

  // Settle Claim submit
  const handleSettleSubmit = async () => {
    if (!actionTarget || !canManage || settleBusy) return;
    setSettleError(null);

    if (settleType === 'REFUND' && !canRefund) {
      setSettleError(text('You do not have permission to issue warranty refunds.', 'ওয়ারেন্টি রিফান্ড দেওয়ার অনুমতি নেই।'));
      return;
    }

    const recoveryMinor = settleRecoveryText.trim() ? parseTakaInputToMinor(settleRecoveryText) : 0;
    if (recoveryMinor === null || recoveryMinor < 0) {
      setSettleError(text('Enter a valid supplier recovery amount.', 'সঠিক সরবরাহকারী রিকভারি পরিমাণ দিন।'));
      return;
    }
    if (recoveryMinor > 0 && !settleRecoveryAccount) {
      setSettleError(text('Select a deposit account for supplier recovery.', 'সরবরাহকারী রিকভারির জন্য অ্যাকাউন্ট বেছে নিন।'));
      return;
    }
    if (recoveryMinor > 0 && isAccountDrawerBlocked(settleRecoveryAccount, settleBusinessDate)) {
      setSettleError(
        text(
          `Cash Day session is not open for ${settleBusinessDate}. Open Cash Day or choose a Bank/MFS account.`,
          `${settleBusinessDate} তারিখের ক্যাশ সেশন খোলা নেই। ক্যাশ ডে খুলুন অথবা ব্যাংক/এমএফএস বেছে নিন।`,
        ),
      );
      return;
    }

    let refundMinor = 0;
    let refundCreditMinor = 0;
    if (settleType === 'REFUND') {
      const parsedRefund = settleRefundText.trim() ? parseTakaInputToMinor(settleRefundText) : 0;
      const parsedCredit =
        actionTarget.customerPartyId !== null && settleRefundCreditText.trim()
          ? parseTakaInputToMinor(settleRefundCreditText)
          : 0;
      if (parsedRefund === null || parsedRefund < 0) {
        setSettleError(text('Enter a valid cash/bank refund amount.', 'সঠিক রিফান্ড পরিমাণ দিন।'));
        return;
      }
      if (parsedCredit === null || parsedCredit < 0) {
        setSettleError(text('Enter a valid customer credit adjustment amount.', 'সঠিক ক্রেতা ক্রেডিট সমন্বয়ের পরিমাণ দিন।'));
        return;
      }
      if (actionTarget.customerPartyId === null && parsedCredit > 0) {
        setSettleError(
          text(
            'Walk-in customers must be refunded directly (store credit is unavailable for walk-in).',
            'ওয়াক-ইন ক্রেতাকে সরাসরি রিফান্ড দিতে হবে (ক্রেডিট রাখা যাবে না)।',
          ),
        );
        return;
      }
      refundMinor = parsedRefund;
      refundCreditMinor = parsedCredit;
      if (refundMinor + refundCreditMinor <= 0) {
        setSettleError(text('Enter a positive refund or customer credit amount.', 'রিফান্ড বা ক্রেডিট পরিমাণ ০-এর বেশি দিন।'));
        return;
      }
      if (refundMinor > 0 && !settleRefundAccount) {
        setSettleError(text('Select a payout account for the warranty refund.', 'রিফান্ড প্রদানের অ্যাকাউন্ট নির্বাচন করুন।'));
        return;
      }
      if (refundMinor > 0 && isAccountDrawerBlocked(settleRefundAccount, settleBusinessDate)) {
        setSettleError(
          text(
            `Cash Day session is not open for ${settleBusinessDate}. Open Cash Day or choose a Bank/MFS payout account.`,
            `${settleBusinessDate} তারিখের ক্যাশ সেশন খোলা নেই। ক্যাশ ডে খুলুন অথবা ব্যাংক/এমএফএস বেছে নিন।`,
          ),
        );
        return;
      }
    }

    const activeLoanerEligible = Boolean(actionTarget.loanerUnitId && !actionTarget.loanerReturnedAt);
    const hasReplaceUnit = Boolean(settleReplacementUnitId);
    const serializedExpected = Boolean(
      actionTarget.inventoryUnitId !== null || settleAvailUnits.length > 0 || activeLoanerEligible,
    );
    if (settleType === 'REPLACE' && serializedExpected && !hasReplaceUnit) {
      setSettleError(
        text(
          'Select a replacement serial unit (or convert the active loaner) for this serialized product.',
          'এই সিরিয়াল-ট্র্যাকড পণ্যের জন্য প্রতিস্থাপন সিরিয়াল নির্বাচন করুন।',
        ),
      );
      return;
    }

    setSettleBusy(true);
    const expectedId = identityRef.current;
    try {
      const updated = await moveWarrantyClaim(
        tokenRef.current,
        actionTarget.id,
        {
          toStatus: 'SETTLED',
          version: actionTarget.version,
          businessDate: settleBusinessDate,
          settlement: settleType,
          settlementNote: settleNote.trim() || null,
          ...(settleType === 'REPLACE' && hasReplaceUnit ? { replacementUnitId: settleReplacementUnitId } : {}),
          ...(recoveryMinor > 0 ? { recoveryMinor, recoveryAccountCode: settleRecoveryAccount } : {}),
          ...(settleType === 'REFUND'
            ? {
                refundMinor,
                ...(refundMinor > 0 ? { refundAccountCode: settleRefundAccount } : {}),
                refundCreditMinor,
              }
            : {}),
        },
        moveOpIdRef.current,
      );
      if (identityRef.current !== expectedId) return;
      rotateMoveOpId();
      setSettleOpen(false);
      setActionTarget(updated);
      setDetailClaim(updated);
      toast.success(text(`Warranty claim ${updated.number} settled`, `ওয়ারেন্টি ক্লেইম ${updated.number} সম্পন্ন হয়েছে`));
      void loadClaims();
      void cash?.refresh();
    } catch (err: unknown) {
      if (identityRef.current !== expectedId) return;
      if (isVersionConflictError(err)) {
        await refreshTargetAfterConflict(actionTarget.id, setSettleError);
        return;
      }
      setSettleError(errorMessage(err, text('Could not settle warranty claim', 'ওয়ারেন্টি ক্লেইম সম্পন্ন করা যায়নি')));
    } finally {
      if (identityRef.current === expectedId) setSettleBusy(false);
    }
  };

  // Reject Claim submit
  const handleRejectSubmit = async () => {
    if (!actionTarget || !canManage || rejectBusy) return;
    setRejectError(null);
    setRejectBusy(true);
    const expectedId = identityRef.current;
    try {
      const updated = await moveWarrantyClaim(
        tokenRef.current,
        actionTarget.id,
        {
          toStatus: 'REJECTED',
          version: actionTarget.version,
          businessDate: rejectBusinessDate,
          settlement: 'REJECTED',
          note: rejectNote.trim() || null,
        },
        moveOpIdRef.current,
      );
      if (identityRef.current !== expectedId) return;
      rotateMoveOpId();
      setRejectOpen(false);
      setActionTarget(updated);
      setDetailClaim(updated);
      toast.success(text(`Warranty claim ${updated.number} rejected`, `ওয়ারেন্টি ক্লেইম ${updated.number} বাতিল করা হয়েছে`));
      void loadClaims();
    } catch (err: unknown) {
      if (identityRef.current !== expectedId) return;
      if (isVersionConflictError(err)) {
        await refreshTargetAfterConflict(actionTarget.id, setRejectError);
        return;
      }
      setRejectError(errorMessage(err, text('Could not reject warranty claim', 'ওয়ারেন্টি ক্লেইম বাতিল করা যায়নি')));
    } finally {
      if (identityRef.current === expectedId) setRejectBusy(false);
    }
  };

  // Export CSV (no preview data, respects redacted fields)
  const handleExportCsv = () => {
    downloadReport(
      'hisabiq-warranty-claims.csv',
      ['Claim', 'Claim Date', 'Customer', 'Phone', 'Invoice', 'Product', 'Serial', 'Status', 'Route', 'Supplier', 'Settlement'],
      visibleClaims.map((c) => [
        c.number,
        c.claimDate,
        c.customerName,
        c.customerPhone ?? '',
        c.invoiceNumber,
        c.productName,
        c.serialNo ?? '',
        c.status,
        c.route,
        c.supplierName ?? '',
        c.settlement ?? '',
      ]),
    );
  };

  const handlePrintClaim = (claim: ServerWarrantyClaimDetail) => {
    const doc: Report = {
      title: claim.number,
      subtitle: `${wl('Warranty')} · ${claim.status}`,
      language,
      headers: [wl('Field'), wl('Value')],
      rows: [
        [wl('Customer'), claim.customerName],
        ...(claim.customerPhone ? [[wl('Phone'), claim.customerPhone]] : []),
        [wl('Invoice'), claim.invoiceNumber],
        [wl('Product'), claim.productName],
        [wl('Serial'), claim.serialNo ?? '—'],
        [wl('Issue'), claim.issueDescription],
        [wl('Status'), claim.status],
        [wl('Handling'), claim.handling],
        [wl('Route'), claim.route],
        [wl('Supplier'), claim.supplierName ?? '—'],
        [wl('Supplier reference'), claim.supplierRef ?? '—'],
        [wl('Expected date'), claim.expectedDate ?? '—'],
        [wl('Resolution'), claim.settlement ?? '—'],
        ...(claim.replacementSerialNo ? [[wl('Final replacement'), claim.replacementSerialNo]] : []),
        ...(claim.replacementCostMinor !== null && canViewCosts
          ? [[text('Replacement Cost', 'প্রতিস্থাপন খরচ'), formatMinorBdt(claim.replacementCostMinor)]]
          : []),
      ],
    };
    if (!printReport(doc)) {
      toast.error(wl('Allow the print popup and try again.'));
    }
  };

  if (!isAuth || !canView) {
    return (
      <section
        data-connected-warranty-denied=""
        className="mx-auto max-w-2xl rounded-xl border border-border bg-card p-6 text-center shadow-card"
      >
        <Lock className="mx-auto size-8 text-ink-400" aria-hidden="true" />
        <h1 className="mt-3 text-base font-semibold text-ink">
          {text('Warranty access requires invoice view permission', 'ওয়ারেন্টি দেখার জন্য বিক্রয় বিল দেখার অনুমতি প্রয়োজন')}
        </h1>
        <p className="mt-1 text-[13px] text-ink-500">
          {text(
            'Ask the business owner to grant sale.invoice.view (and sale.invoice.create to manage claims).',
            'অনুমতির জন্য ব্যবসার মালিকের সাথে যোগাযোগ করুন।',
          )}
        </p>
      </section>
    );
  }

  const tabs: Array<{ id: WarrantyTabId; label: string; count: number }> = [
    { id: 'open', label: wl('Open cases'), count: summary.openCount },
    { id: 'supplier', label: wl('Supplier queue'), count: summary.sentToSupplierCount },
    { id: 'history', label: wl('History'), count: summary.settledCount + summary.rejectedCount },
    { id: 'all', label: text('All claims', 'সব ক্লেইম'), count: summary.totalCount },
  ];

  // Replacement unit select options inside Settle modal
  const replacementSelectOptions = (() => {
    if (!actionTarget) return [];
    const opts: Array<{ value: string; label: string }> = [
      { value: '', label: text('Select replacement serial unit…', 'প্রতিস্থাপন সিরিয়াল বাছুন…') },
    ];
    if (actionTarget.loanerUnitId && !actionTarget.loanerReturnedAt) {
      opts.push({
        value: actionTarget.loanerUnitId,
        label: text(
          `${actionTarget.loanerSerialNo ?? actionTarget.loanerUnitId} (Convert active loaner to permanent replacement)`,
          `${actionTarget.loanerSerialNo ?? actionTarget.loanerUnitId} (চলমান লোনারকে স্থায়ী প্রতিস্থাপন করুন)`,
        ),
      });
    }
    for (const unit of settleAvailUnits) {
      if (unit.id === actionTarget.loanerUnitId) continue;
      opts.push({
        value: unit.id,
        label: `${unit.serialNo} · ${text('Received', 'প্রাপ্ত')} ${unit.receivedDate}`,
      });
    }
    return opts;
  })();

  const settleLoanerBlockedConversion =
    actionTarget !== null && actionTarget.loanerUnitId !== null && actionTarget.loanerReturnedAt === null;

  return (
    <section data-connected-warranty="" className="mx-auto max-w-[1440px] space-y-4">
      <PageHeader
        title="Warranty"
        titleBn="ওয়ারেন্টি"
        description="Receive warranty claims from verified sales, issue loaners, track supplier handoffs, and settle repairs, replacements, or refunds."
        descriptionBn="যাচাইকৃত বিক্রি থেকে ওয়ারেন্টি নিন, সাময়িক পণ্য দিন ও মেরামত বা প্রতিস্থাপন সম্পন্ন করুন।"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => void loadClaims()} disabled={loading}>
              <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
              {text('Refresh', 'রিফ্রেশ')}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={handleExportCsv} disabled={visibleClaims.length === 0}>
              <ArrowDownToLine className="size-4" aria-hidden="true" />
              {wl('Export')}
            </Button>
            {canManage && (
              <Button type="button" size="sm" data-warranty-open-receive="" onClick={() => openReceiveModal()}>
                <Plus className="size-4" aria-hidden="true" />
                {wl('Receive warranty')}
              </Button>
            )}
          </div>
        }
      />

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-border bg-card px-4 py-3 shadow-card">
          <p className="text-[12.5px] text-ink-500">{wl('Open cases')}</p>
          <p className="mt-0.5 text-lg font-semibold text-ink">{summary.openCount}</p>
          <p className="font-bn text-[11px] text-ink-400">
            {text(`${summary.receivedCount} at shop`, `${summary.receivedCount}টি দোকানে`)}
          </p>
        </div>
        <div className="rounded-xl border border-border bg-card px-4 py-3 shadow-card">
          <p className="text-[12.5px] text-ink-500">{wl('With supplier')}</p>
          <p className="mt-0.5 text-lg font-semibold text-teal-700 dark:text-teal-300">{summary.sentToSupplierCount}</p>
          <p className="font-bn text-[11px] text-ink-400">{wl('Supplier queue')}</p>
        </div>
        <div className="rounded-xl border border-border bg-card px-4 py-3 shadow-card">
          <p className="text-[12.5px] text-ink-500">{text('Settled / Rejected', 'সম্পন্ন / বাতিল')}</p>
          <p className="mt-0.5 text-lg font-semibold text-emerald-700 dark:text-emerald-300">
            {summary.settledCount} / {summary.rejectedCount}
          </p>
          <p className="font-bn text-[11px] text-ink-400">{wl('History')}</p>
        </div>
        <div className="rounded-xl border border-border bg-card px-4 py-3 shadow-card">
          <p className="text-[12.5px] text-ink-500">{text('Active loaners', 'চলমান লোনার')}</p>
          <p className="mt-0.5 text-lg font-semibold text-amber-700 dark:text-amber-300">{summary.activeLoanerCount}</p>
          <p className="font-bn text-[11px] text-ink-400">{wl('Still with customers')}</p>
        </div>
      </div>

      {/* Main Table Card */}
      <div className="rounded-xl border border-border bg-card shadow-card">
        <MotionTabList className="flex flex-nowrap gap-1 overflow-x-auto border-b border-border px-3 scrollbar-thin">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={activeTab === t.id}
              data-warranty-tab={t.id}
              onClick={() => {
                setActiveTab(t.id);
                setStatusFilter('ALL');
              }}
              className={`relative flex shrink-0 items-center gap-1.5 px-2.5 py-2.5 text-[13px] font-medium ${
                activeTab === t.id ? 'text-ink' : 'text-ink-500 hover:text-ink'
              }`}
            >
              {t.label}
              <span className="rounded bg-ink-50 px-1.5 text-[10.5px] text-ink-500">{t.count}</span>
              <MotionTabIndicator active={activeTab === t.id} />
            </button>
          ))}
        </MotionTabList>

        <div className="flex flex-col gap-2 border-b border-border p-3 lg:flex-row lg:items-center">
          <div className="relative min-w-0 flex-1 lg:max-w-md">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 z-10 size-4 -translate-y-1/2 text-ink-400" />
            <Input
              data-warranty-search=""
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-8"
              placeholder={wl('Search case, invoice, customer, serial or supplier')}
              aria-label={wl('Search warranty cases')}
            />
          </div>
          <AppSelect
            label={wl('Status')}
            className="w-full lg:w-44"
            value={statusFilter}
            onChange={(val) => {
              const next = val as 'ALL' | ServerWarrantyClaimStatus;
              setStatusFilter(next);
              if (next !== 'ALL') {
                setActiveTab('all');
              }
            }}
            options={[
              { value: 'ALL', label: text('All Statuses', 'সব অবস্থা') },
              { value: 'RECEIVED', label: wl('Received') },
              { value: 'SENT_TO_SUPPLIER', label: wl('Sent to supplier') },
              { value: 'SETTLED', label: text('Settled', 'সম্পন্ন') },
              { value: 'REJECTED', label: wl('Rejected') },
            ]}
          />
          <Input
            type="date"
            aria-label={text('From Date', 'শুরুর তারিখ')}
            className="w-full lg:w-40"
            value={fromDate}
            onChange={(e) => setFromDate(e.target.value)}
          />
          <Input
            type="date"
            aria-label={text('To Date', 'শেষের তারিখ')}
            className="w-full lg:w-40"
            value={toDate}
            onChange={(e) => setToDate(e.target.value)}
          />
        </div>

        {loadError && (
          <div className="m-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[12.5px] text-rose-800 dark:border-rose-800/60 dark:bg-rose-950/30 dark:text-rose-200">
            {loadError}
          </div>
        )}

        <Table data-erp-table="" scrollRegionLabel={wl('Warranty cases')}>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>{wl('Case')}</TableHead>
              <TableHead>{wl('Customer')}</TableHead>
              <TableHead>{wl('Product')}</TableHead>
              <TableHead>{wl('Supplier / route')}</TableHead>
              <TableHead>{wl('Temporary')}</TableHead>
              <TableHead>{wl('Status')}</TableHead>
              <TableHead className="text-right">{wl('Action')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && claims.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="py-10 text-center text-ink-500">
                  {text('Loading warranty claims…', 'ওয়ারেন্টি ক্লেইম লোড হচ্ছে…')}
                </TableCell>
              </TableRow>
            ) : visibleClaims.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="py-10 text-center text-ink-500">
                  <div>{wl('No warranty cases match')}</div>
                  {(searchQuery || statusFilter !== 'ALL' || fromDate || toDate) && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="mt-2"
                      onClick={() => {
                        setSearchQuery('');
                        setStatusFilter('ALL');
                        setFromDate('');
                        setToDate('');
                      }}
                    >
                      {wl('Clear filters')}
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ) : (
              visibleClaims.map((claim) => (
                <TableRow
                  key={claim.id}
                  data-warranty-row={claim.id}
                  className="cursor-pointer"
                  onClick={() => void openClaimDetail(claim.id)}
                >
                  <TableCell>
                    <div className="font-medium text-ink">{claim.number}</div>
                    <div data-table-helper="" className="text-ink-500">
                      {claim.claimDate}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="font-medium text-ink">{claim.customerName}</div>
                    <div data-table-helper="" className="text-ink-500">
                      {claim.customerPhone ? `${claim.customerPhone} · ` : ''}
                      {claim.invoiceNumber}
                    </div>
                  </TableCell>
                  <TableCell className="max-w-[280px]">
                    <div className="truncate font-medium text-ink">{claim.productName}</div>
                    <div data-table-helper="" className="truncate text-ink-500">
                      {claim.serialNo ? `SN ${claim.serialNo} · ` : ''}
                      {claim.issueDescription}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="text-ink-700">{claim.supplierName ?? claim.route}</div>
                    <div data-table-helper="" className="text-ink-500">
                      {claim.supplierRef ? `${claim.supplierRef} · ` : ''}
                      {claim.expectedDate ?? claim.handling}
                    </div>
                  </TableCell>
                  <TableCell>
                    {claim.loanerUnitId ? (
                      <StatusBadge tone={claim.loanerReturnedAt ? 'neutral' : 'warning'}>
                        {claim.loanerReturnedAt
                          ? wl('Returned')
                          : claim.loanerSerialNo
                            ? `On loan (${claim.loanerSerialNo})`
                            : wl('On loan')}
                      </StatusBadge>
                    ) : (
                      <span className="text-ink-400">—</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <StatusBadge tone={claimStatusTone(claim.status)}>
                      {claim.settlement ? `${claim.status} · ${claim.settlement}` : claim.status}
                    </StatusBadge>
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-warranty-view={claim.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        void openClaimDetail(claim.id);
                      }}
                    >
                      {text('Open', 'দেখুন')}
                    </Button>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2.5 text-[12px] text-ink-500">
          <span>
            {wl('Showing')} {visibleClaims.length} {wl('warranty cases')}
          </span>
          {nextCursor && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-warranty-load-more=""
              disabled={loadingMore}
              onClick={() => void loadClaims(nextCursor)}
            >
              {loadingMore ? text('Loading…', 'লোড হচ্ছে…') : text('Load More', 'আরও দেখুন')}
            </Button>
          )}
        </div>
      </div>

      {/* ===================== 1. RECEIVE WARRANTY DIALOG ===================== */}
      <Dialog open={receiveOpen} onOpenChange={setReceiveOpen}>
        <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto" data-warranty-receive-dialog="">
          <DialogHeader>
            <DialogTitle>{wl('Receive warranty')}</DialogTitle>
            <DialogDescription>
              {wl('Find the original sale, verify the product/serial, then record the issue.')}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 text-[13px]">
            {/* Lookup Bar */}
            <div className="rounded-lg border border-border bg-surface-subtle/40 p-3 space-y-2.5">
              <div className="grid gap-2.5 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Serial number')}</label>
                  <Input
                    data-warranty-lookup-serial=""
                    value={lookupSerial}
                    onChange={(e) => setLookupSerial(e.target.value)}
                    placeholder={text('e.g. SN-1001', 'যেমন: SN-1001')}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Invoice')}</label>
                  <Input
                    data-warranty-lookup-invoice=""
                    value={lookupInvoice}
                    onChange={(e) => setLookupInvoice(e.target.value)}
                    placeholder={text('e.g. INV-2026-0001', 'বিল নম্বর')}
                  />
                </div>
                {canViewPhone && (
                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Phone')}</label>
                    <Input
                      data-warranty-lookup-phone=""
                      value={lookupPhone}
                      onChange={(e) => setLookupPhone(e.target.value)}
                      placeholder={text('Customer phone', 'ক্রেতার ফোন')}
                    />
                  </div>
                )}
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-ink-500">
                  {text('Search posted sales and serial records on the server.', 'সার্ভারে পোস্টকৃত বিক্রি ও সিরিয়াল খুঁজুন।')}
                </span>
                <Button
                  type="button"
                  size="sm"
                  data-warranty-lookup-submit=""
                  disabled={lookupLoading}
                  onClick={() => void runLookup()}
                >
                  <Search className="size-3.5" aria-hidden="true" />
                  {lookupLoading ? text('Searching…', 'খোঁজা হচ্ছে…') : text('Lookup', 'খুঁজুন')}
                </Button>
              </div>
              {lookupError && (
                <div className="rounded border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[12px] text-rose-800 dark:border-rose-800/60 dark:bg-rose-950/30 dark:text-rose-200">
                  {lookupError}
                </div>
              )}
            </div>

            {/* Lookup Candidates */}
            {lookupResult && (
              <div className="space-y-2">
                {lookupResult.serialMatches.length === 0 && lookupResult.saleLineMatches.length === 0 ? (
                  <div className="rounded-lg border border-border p-3 text-center text-[12.5px] text-ink-500">
                    {text('No matching sold serial or sale lines found.', 'কোনো মিল পাওয়া যায়নি।')}
                  </div>
                ) : (
                  <>
                    {lookupResult.serialMatches.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[12px] font-medium text-ink-600">
                          {text('Matched Serial Units', 'সিরিয়াল মিল')}
                        </div>
                        <div className="grid gap-1.5">
                          {lookupResult.serialMatches.map((m) => {
                            const selected =
                              selectedTarget?.kind === 'serial' &&
                              selectedTarget.match.inventoryUnitId === m.inventoryUnitId;
                            return (
                              <div
                                key={m.inventoryUnitId}
                                className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border p-2.5 ${
                                  selected ? 'border-teal-600 bg-teal-50/50 dark:bg-teal-950/20' : 'border-border'
                                }`}
                              >
                                <div className="min-w-0">
                                  <div className="font-medium text-ink">
                                    SN {m.serialNo} · {m.displayName}
                                  </div>
                                  <div className="text-[11px] text-ink-500">
                                    {m.invoiceNumber} · {m.customerName}
                                    {m.customerPhone ? ` · ${m.customerPhone}` : ''} · {m.soldDate}
                                  </div>
                                  <div className="mt-1 flex flex-wrap gap-1.5">
                                    <StatusBadge tone={m.customerWarrantyLive ? 'success' : 'neutral'}>
                                      {m.customerWarrantyLive ? text('Customer warranty live', 'ক্রেতা ওয়ারেন্টি চালু') : text('Customer warranty expired/none', 'ক্রেতা ওয়ারেন্টি নেই/শেষ')}
                                    </StatusBadge>
                                    {m.activeClaimId && (
                                      <StatusBadge tone="warning">
                                        {text(`Active claim: ${m.activeClaimNumber ?? ''}`, 'চলমান ক্লেইম আছে')}
                                      </StatusBadge>
                                    )}
                                  </div>
                                </div>
                                {m.activeClaimId ? (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => {
                                      const cid = m.activeClaimId;
                                      if (!cid) return;
                                      setReceiveOpen(false);
                                      void openClaimDetail(cid);
                                    }}
                                  >
                                    {text('View Active Claim', 'চলমান ক্লেইম দেখুন')}
                                  </Button>
                                ) : (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant={selected ? 'default' : 'outline'}
                                    data-warranty-match-serial={m.inventoryUnitId}
                                    onClick={() => {
                                      rotateCreateOpId();
                                      setSelectedTarget({ kind: 'serial', match: m });
                                      setReceiveSupplierId(m.supplierPartyId ?? '');
                                      setReceiveRoute(m.supplierPartyId ? 'SUPPLIER' : 'IN_HOUSE');
                                      setReceiveLoanerUnitId('');
                                      setCreateError(null);
                                    }}
                                  >
                                    {selected ? text('Selected', 'নির্বাচিত') : text('Select', 'বাছুন')}
                                  </Button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {lookupResult.saleLineMatches.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="text-[12px] font-medium text-ink-600">
                          {text('Matched Invoice Lines', 'বিলের পণ্য মিল')}
                        </div>
                        <div className="grid gap-1.5">
                          {lookupResult.saleLineMatches.map((m) => {
                            const selected =
                              selectedTarget?.kind === 'saleLine' &&
                              selectedTarget.match.saleLineId === m.saleLineId;
                            return (
                              <div
                                key={m.saleLineId}
                                className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border p-2.5 ${
                                  selected ? 'border-teal-600 bg-teal-50/50 dark:bg-teal-950/20' : 'border-border'
                                }`}
                              >
                                <div className="min-w-0">
                                  <div className="font-medium text-ink">
                                    {m.displayName} ({formatQtyMilli(m.qtySold)})
                                  </div>
                                  <div className="text-[11px] text-ink-500">
                                    {m.invoiceNumber} · {m.customerName} · {m.soldDate}
                                  </div>
                                </div>
                                {m.activeClaimId ? (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => {
                                      const cid = m.activeClaimId;
                                      if (!cid) return;
                                      setReceiveOpen(false);
                                      void openClaimDetail(cid);
                                    }}
                                  >
                                    {text('View Active Claim', 'চলমান ক্লেইম দেখুন')}
                                  </Button>
                                ) : (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant={selected ? 'default' : 'outline'}
                                    data-warranty-match-line={m.saleLineId}
                                    onClick={() => {
                                      rotateCreateOpId();
                                      setSelectedTarget({ kind: 'saleLine', match: m });
                                      setReceiveSupplierId(m.supplierPartyId ?? '');
                                      setReceiveRoute(m.supplierPartyId ? 'SUPPLIER' : 'IN_HOUSE');
                                      setReceiveLoanerUnitId('');
                                      setCreateError(null);
                                    }}
                                  >
                                    {selected ? text('Selected', 'নির্বাচিত') : text('Select', 'বাছুন')}
                                  </Button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {/* Intake Details */}
            {createError && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[12.5px] text-rose-800 dark:border-rose-800/60 dark:bg-rose-950/30 dark:text-rose-200">
                {createError}
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Issue')} *</label>
                <textarea
                  data-warranty-issue=""
                  rows={3}
                  className="w-full rounded-md border border-input bg-card px-3 py-2 text-[13px] text-ink shadow-xs focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500/20"
                  value={receiveIssue}
                  onChange={(e) => {
                    rotateCreateOpId();
                    setReceiveIssue(e.target.value);
                  }}
                  placeholder={wl('What problem did the customer report?')}
                />
              </div>

              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink">{text('Handling', 'গ্রহণ মাধ্যম')}</label>
                <AppSelect
                  label={text('Handling mode', 'গ্রহণ মাধ্যম')}
                  value={receiveHandling}
                  onChange={(v) => {
                    rotateCreateOpId();
                    setReceiveHandling(v as ServerWarrantyHandling);
                  }}
                  options={[
                    { value: 'SHOP', label: text('Shop Counter', 'দোকান কাউন্টার') },
                    { value: 'COURIER', label: text('Courier', 'কুরিয়ার') },
                  ]}
                />
              </div>

              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink">{text('Claim Date', 'ক্লেইম তারিখ')}</label>
                <Input
                  type="date"
                  value={receiveClaimDate}
                  onChange={(e) => {
                    rotateCreateOpId();
                    setReceiveClaimDate(e.target.value);
                  }}
                />
              </div>

              {receiveHandling === 'COURIER' && (
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[12px] font-medium text-ink">{text('Courier Name', 'কুরিয়ার নাম')}</label>
                  <Input
                    value={receiveCourier}
                    onChange={(e) => {
                      rotateCreateOpId();
                      setReceiveCourier(e.target.value);
                    }}
                    placeholder={text('e.g. Steadfast / Sundarban', 'কুরিয়ারের নাম')}
                  />
                </div>
              )}

              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Route')}</label>
                <AppSelect
                  label={wl('Route')}
                  value={receiveRoute}
                  onChange={(v) => {
                    rotateCreateOpId();
                    setReceiveRoute(v as ServerWarrantyRoute);
                  }}
                  options={[
                    { value: 'IN_HOUSE', label: wl('In-house') },
                    { value: 'SUPPLIER', label: wl('Supplier') },
                    { value: 'MANUFACTURER', label: wl('Manufacturer') },
                  ]}
                />
              </div>

              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Expected date')}</label>
                <Input
                  type="date"
                  value={receiveExpectedDate}
                  onChange={(e) => {
                    rotateCreateOpId();
                    setReceiveExpectedDate(e.target.value);
                  }}
                />
              </div>

              {receiveRoute !== 'IN_HOUSE' && canSeeSuppliers && (
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Supplier / manufacturer')}</label>
                  <AppSelect
                    label={wl('Supplier / manufacturer')}
                    value={receiveSupplierId}
                    onChange={(v) => {
                      rotateCreateOpId();
                      setReceiveSupplierId(v);
                    }}
                    options={supplierOptions}
                  />
                </div>
              )}

              {receiveRoute !== 'IN_HOUSE' && (
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Supplier reference')}</label>
                  <Input
                    value={receiveSupplierRef}
                    onChange={(e) => {
                      rotateCreateOpId();
                      setReceiveSupplierRef(e.target.value);
                    }}
                    placeholder={wl('Supplier warranty ref')}
                  />
                </div>
              )}

              {selectedTarget && canViewAvailSerials && (
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[12px] font-medium text-ink">
                    {text('Optional Temporary Loaner Unit', 'ঐচ্ছিক সাময়িক লোনার ইউনিট')}
                  </label>
                  {receiveLoanersLoading ? (
                    <div className="text-[12px] text-ink-500">{text('Checking available serials…', 'উপলব্ধ সিরিয়াল দেখা হচ্ছে…')}</div>
                  ) : (
                    <AppSelect
                      label={text('Temporary loaner serial unit', 'সাময়িক লোনার সিরিয়াল')}
                      value={receiveLoanerUnitId}
                      onChange={(v) => {
                        rotateCreateOpId();
                        setReceiveLoanerUnitId(v);
                      }}
                      options={[
                        { value: '', label: text('No loaner issued', 'লোনার ছাড়াই গ্রহণ') },
                        ...receiveAvailLoaners.map((u) => ({
                          value: u.id,
                          label: `${u.serialNo} · ${u.receivedDate}`,
                        })),
                      ]}
                    />
                  )}
                </div>
              )}
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setReceiveOpen(false)}>
              {wl('Cancel')}
            </Button>
            <Button
              type="button"
              data-erp-workflow-action="complete"
              data-warranty-create-submit=""
              disabled={createBusy}
              onClick={() => void handleCreateClaim()}
            >
              <ShieldCheck className="size-4" aria-hidden="true" />
              {createBusy ? text('Saving…', 'সংরক্ষণ হচ্ছে…') : wl('Receive warranty')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===================== 2. CLAIM DETAIL & TIMELINE DIALOG ===================== */}
      <Dialog open={detailOpen} onOpenChange={setDetailOpen}>
        <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto" data-warranty-detail-dialog="">
          {detailLoading ? (
            <div className="py-10 text-center text-[13px] text-ink-500">
              {text('Loading claim details…', 'ক্লেইম তথ্য লোড হচ্ছে…')}
            </div>
          ) : detailError ? (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[13px] text-rose-800 dark:border-rose-800/60 dark:bg-rose-950/30 dark:text-rose-200">
              {detailError}
            </div>
          ) : detailClaim ? (
            <>
              <DialogHeader>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <DialogTitle className="flex flex-wrap items-center gap-2">
                      <span>{detailClaim.number}</span>
                      <StatusBadge tone={claimStatusTone(detailClaim.status)}>{detailClaim.status}</StatusBadge>
                      <span className="text-[12px] font-normal text-ink-500">v{detailClaim.version}</span>
                    </DialogTitle>
                    <DialogDescription>
                      {detailClaim.productName}
                      {detailClaim.serialNo ? ` · SN ${detailClaim.serialNo}` : ''} · {detailClaim.invoiceNumber}
                    </DialogDescription>
                  </div>
                </div>
              </DialogHeader>

              <div className="space-y-4 text-[13px]">
                {/* Warranty Coverage Badges */}
                <div className="flex flex-wrap gap-2">
                  <StatusBadge tone={detailClaim.customerWarrantyValid ? 'success' : 'warning'}>
                    {detailClaim.customerWarrantyValid
                      ? text('Customer warranty covered on claim date', 'ক্রেতা ওয়ারেন্টি বৈধ')
                      : text('Outside customer warranty period', 'ক্রেতা ওয়ারেন্টি মেয়াদোত্তীর্ণ')}
                  </StatusBadge>
                  {detailClaim.supplierWarrantyEnd && (
                    <StatusBadge tone={detailClaim.supplierWarrantyValid ? 'teal' : 'neutral'}>
                      {detailClaim.supplierWarrantyValid
                        ? text(`Supplier warranty until ${detailClaim.supplierWarrantyEnd}`, `সরবরাহকারী ওয়ারেন্টি ${detailClaim.supplierWarrantyEnd} পর্যন্ত`)
                        : text(`Supplier warranty ended ${detailClaim.supplierWarrantyEnd}`, `সরবরাহকারী ওয়ারেন্টি শেষ ${detailClaim.supplierWarrantyEnd}`)}
                    </StatusBadge>
                  )}
                </div>

                {/* Key Info Grid */}
                <div className="grid gap-3 rounded-lg border border-border bg-surface-subtle/30 p-3 sm:grid-cols-2">
                  <div>
                    <div className="text-[11px] text-ink-500">{wl('Customer')}</div>
                    <div className="font-medium text-ink">{detailClaim.customerName}</div>
                    <div className="text-[11px] text-ink-500">
                      {wl('Phone')}:{' '}
                      {detailClaim.customerPhone ??
                        (canViewPhone ? '—' : text('Withheld (no customer view role)', 'সংরক্ষিত'))}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-ink-500">{wl('Invoice')} & Dates</div>
                    <div className="font-medium text-ink">{detailClaim.invoiceNumber}</div>
                    <div className="text-[11px] text-ink-500">
                      Sold {detailClaim.soldDate} · Claimed {detailClaim.claimDate}
                    </div>
                  </div>
                  <div className="sm:col-span-2">
                    <div className="text-[11px] text-ink-500">{wl('Issue')}</div>
                    <div className="text-ink">{detailClaim.issueDescription}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-ink-500">{wl('Route')} & {wl('Supplier')}</div>
                    <div className="text-ink">
                      {detailClaim.route} · {detailClaim.handling}
                      {detailClaim.courierName ? ` (${detailClaim.courierName})` : ''}
                    </div>
                    <div className="text-[11px] text-ink-500">
                      {detailClaim.supplierName ?? '—'}
                      {detailClaim.supplierRef ? ` · Ref ${detailClaim.supplierRef}` : ''}
                      {detailClaim.expectedDate ? ` · Due ${detailClaim.expectedDate}` : ''}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-ink-500">{wl('Temporary replacement')}</div>
                    {detailClaim.loanerUnitId ? (
                      <div>
                        <div className="font-medium text-ink">
                          SN {detailClaim.loanerSerialNo ?? detailClaim.loanerUnitId}
                        </div>
                        <div className="text-[11px] text-ink-500">
                          {detailClaim.loanerReturnedAt
                            ? text(`Returned ${detailClaim.loanerReturnedAt.slice(0, 10)}`, 'ফেরত এসেছে')
                            : wl('Still with customer · collect before closing case')}
                        </div>
                      </div>
                    ) : (
                      <div className="text-ink-400">—</div>
                    )}
                  </div>
                  {detailClaim.settlement && (
                    <div className="sm:col-span-2 rounded border border-border bg-card p-2.5 space-y-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-ink">
                          {wl('Resolution')}: {detailClaim.settlement}
                        </span>
                        {detailClaim.replacementSerialNo && (
                          <StatusBadge tone="success">
                            {wl('Final replacement')}: SN {detailClaim.replacementSerialNo}
                          </StatusBadge>
                        )}
                      </div>
                      {detailClaim.settlementNote && (
                        <div className="text-[12px] text-ink-600">{detailClaim.settlementNote}</div>
                      )}
                      {detailClaim.settlement === 'REPLACE' && (
                        <div className="text-[12px] text-ink-600">
                          {text('Replacement Cost', 'প্রতিস্থাপন খরচ')}:{' '}
                          {detailClaim.replacementCostMinor !== null
                            ? formatMinorBdt(detailClaim.replacementCostMinor)
                            : canViewCosts
                              ? '—'
                              : text('Withheld (requires inventory.cost.view)', 'সংরক্ষিত')}
                        </div>
                      )}
                      {detailClaim.recoveryMinor > 0 && (
                        <div className="text-[12px] text-emerald-700 dark:text-emerald-300">
                          {text('Supplier Recovery', 'সরবরাহকারী রিকভারি')}: {formatMinorBdt(detailClaim.recoveryMinor)}
                          {detailClaim.recoveryAccountName ? ` · ${detailClaim.recoveryAccountName}` : ''}
                        </div>
                      )}
                      {(detailClaim.refundMinor > 0 || detailClaim.refundCreditMinor > 0) && (
                        <div className="text-[12px] text-rose-700 dark:text-rose-300">
                          {text('Customer Refund', 'ক্রেতা রিফান্ড')}:{' '}
                          {detailClaim.refundMinor > 0 ? `${formatMinorBdt(detailClaim.refundMinor)} paid` : ''}
                          {detailClaim.refundMinor > 0 && detailClaim.refundCreditMinor > 0 ? ' + ' : ''}
                          {detailClaim.refundCreditMinor > 0
                            ? `${formatMinorBdt(detailClaim.refundCreditMinor)} credit`
                            : ''}
                          {detailClaim.refundAccountName ? ` · ${detailClaim.refundAccountName}` : ''}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Timeline */}
                <div className="rounded-lg border border-border">
                  <div className="border-b border-border bg-surface-subtle/50 px-3 py-2">
                    <p className="text-[12px] font-semibold text-ink">{wl('Case timeline')}</p>
                  </div>
                  <ol className="space-y-0 p-3">
                    {detailClaim.events.map((ev, index) => (
                      <li key={ev.id} className="relative flex gap-3 pb-4 last:pb-0">
                        {index < detailClaim.events.length - 1 && (
                          <span className="absolute left-[7px] top-4 h-[calc(100%-4px)] w-px bg-ink-100" />
                        )}
                        <span className="relative mt-1.5 size-3.5 shrink-0 rounded-full border-2 border-card bg-teal-600 ring-1 ring-teal-200" />
                        <div className="min-w-0">
                          <p className="text-[12.5px] font-medium text-ink">
                            {ev.fromStatus ? `${ev.fromStatus} → ${ev.toStatus}` : ev.toStatus}
                            {ev.actorName ? ` · ${ev.actorName}` : ''}
                          </p>
                          <p className="text-[10.5px] text-ink-400">{ev.createdAt.slice(0, 19).replace('T', ' ')}</p>
                          {ev.note && <p className="mt-1 text-[11.5px] text-ink-600">{ev.note}</p>}
                        </div>
                      </li>
                    ))}
                  </ol>
                </div>
              </div>

              <DialogFooter className="flex flex-wrap justify-between gap-2">
                <div className="flex flex-wrap gap-2">
                  {detailClaim.customerPartyId && canViewPhone && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        const cid = detailClaim.customerPartyId;
                        if (!cid) return;
                        setDetailOpen(false);
                        navigate(`/app/parties?id=${cid}`);
                      }}
                    >
                      <UserRound className="size-3.5" aria-hidden="true" />
                      {wl('Customer')}
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="outline" onClick={() => handlePrintClaim(detailClaim)}>
                    <Printer className="size-3.5" aria-hidden="true" />
                    {wl('Print')}
                  </Button>
                </div>

                {canManage && detailClaim.nextStatuses.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-warranty-open-loaner=""
                      onClick={() => openLoanerModal(detailClaim)}
                    >
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      {detailClaim.loanerUnitId && !detailClaim.loanerReturnedAt
                        ? text('Return Loaner', 'লোনার ফেরত')
                        : wl('Temporary replacement')}
                    </Button>
                    {detailClaim.nextStatuses.includes('SENT_TO_SUPPLIER') && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-warranty-open-send=""
                        onClick={() => openSendModal(detailClaim)}
                      >
                        <Send className="size-3.5" aria-hidden="true" />
                        {wl('Send to supplier')}
                      </Button>
                    )}
                    {detailClaim.nextStatuses.includes('REJECTED') && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="text-rose-700"
                        data-warranty-open-reject=""
                        onClick={() => openRejectModal(detailClaim)}
                      >
                        <Ban className="size-3.5" aria-hidden="true" />
                        {wl('Reject')}
                      </Button>
                    )}
                    {detailClaim.nextStatuses.includes('SETTLED') && (
                      <Button
                        type="button"
                        size="sm"
                        data-warranty-open-settle=""
                        onClick={() => openSettleModal(detailClaim)}
                      >
                        <CheckCircle2 className="size-3.5" aria-hidden="true" />
                        {text('Settle Claim', 'সম্পন্ন করুন')}
                      </Button>
                    )}
                  </div>
                )}
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* ===================== 3. SEND TO SUPPLIER DIALOG ===================== */}
      <Dialog open={sendOpen} onOpenChange={setSendOpen}>
        <DialogContent className="max-w-lg" data-warranty-send-dialog="">
          <DialogHeader>
            <DialogTitle>{wl('Send to supplier')}</DialogTitle>
            <DialogDescription>
              {actionTarget ? `${actionTarget.number} · ${actionTarget.productName}` : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-3 text-[13px] sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Route')}</label>
              <AppSelect
                label={wl('Route')}
                value={sendRoute}
                onChange={(v) => {
                  rotateMoveOpId();
                  setSendRoute(v as ServerWarrantyRoute);
                }}
                options={[
                  { value: 'SUPPLIER', label: wl('Supplier') },
                  { value: 'MANUFACTURER', label: wl('Manufacturer') },
                  { value: 'IN_HOUSE', label: wl('In-house') },
                ]}
              />
            </div>
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink">{text('Handling', 'মাধ্যম')}</label>
              <AppSelect
                label={text('Handling', 'মাধ্যম')}
                value={sendHandling}
                onChange={(v) => {
                  rotateMoveOpId();
                  setSendHandling(v as ServerWarrantyHandling);
                }}
                options={[
                  { value: 'SHOP', label: text('Shop / Hand Carry', 'দোকান কাউন্টার') },
                  { value: 'COURIER', label: text('Courier', 'কুরিয়ার') },
                ]}
              />
            </div>
            {sendHandling === 'COURIER' && (
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[12px] font-medium text-ink">{text('Courier Name', 'কুরিয়ার')}</label>
                <Input
                  value={sendCourier}
                  onChange={(e) => {
                    rotateMoveOpId();
                    setSendCourier(e.target.value);
                  }}
                />
              </div>
            )}
            {canSeeSuppliers && (
              <div className="sm:col-span-2">
                <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Supplier / manufacturer')}</label>
                <AppSelect
                  label={wl('Supplier / manufacturer')}
                  value={sendSupplierId}
                  onChange={(v) => {
                    rotateMoveOpId();
                    setSendSupplierId(v);
                  }}
                  options={supplierOptions}
                />
              </div>
            )}
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink">{wl('External reference')}</label>
              <Input
                data-warranty-send-ref=""
                value={sendSupplierRef}
                onChange={(e) => {
                  rotateMoveOpId();
                  setSendSupplierRef(e.target.value);
                }}
                placeholder={wl('Supplier warranty ref')}
              />
            </div>
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Expected back')}</label>
              <Input
                type="date"
                value={sendExpectedDate}
                onChange={(e) => {
                  rotateMoveOpId();
                  setSendExpectedDate(e.target.value);
                }}
              />
            </div>
            <div className="sm:col-span-2">
              <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Note')}</label>
              <Input
                value={sendNote}
                onChange={(e) => {
                  rotateMoveOpId();
                  setSendNote(e.target.value);
                }}
                placeholder={wl('Optional internal note')}
              />
            </div>
            {sendError && (
              <div className="sm:col-span-2 rounded border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] text-rose-800 dark:border-rose-800/60 dark:bg-rose-950/30 dark:text-rose-200">
                {sendError}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setSendOpen(false)}>
              {wl('Cancel')}
            </Button>
            <Button
              type="button"
              data-warranty-send-submit=""
              disabled={sendBusy}
              onClick={() => void handleSendSubmit()}
            >
              <Send className="size-4" aria-hidden="true" />
              {sendBusy ? text('Sending…', 'পাঠানো হচ্ছে…') : wl('Send')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===================== 4. LOANER ISSUE / RETURN DIALOG ===================== */}
      <Dialog open={loanerOpen} onOpenChange={setLoanerOpen}>
        <DialogContent className="max-w-lg" data-warranty-loaner-dialog="">
          <DialogHeader>
            <DialogTitle>
              {actionTarget?.loanerUnitId && !actionTarget.loanerReturnedAt
                ? text('Return Temporary Loaner', 'সাময়িক লোনার ফেরত নিন')
                : wl('Temporary replacement')}
            </DialogTitle>
            <DialogDescription>
              {actionTarget ? `${actionTarget.number} · ${actionTarget.customerName}` : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-[13px]">
            {actionTarget?.loanerUnitId && !actionTarget.loanerReturnedAt ? (
              <div className="rounded-lg border border-border bg-surface-subtle/40 p-3">
                <div className="font-medium text-ink">
                  {text('Active Loaner Serial:', 'বর্তমান লোনার সিরিয়াল:')}{' '}
                  {actionTarget.loanerSerialNo ?? actionTarget.loanerUnitId}
                </div>
                <p className="mt-1 text-[12px] text-ink-500">
                  {text(
                    'Returning this loaner restores its serial status back to AVAILABLE stock.',
                    'লোনার ফেরত নিলে সিরিয়ালটি আবার বিক্রয়যোগ্য স্টকে ফিরে আসবে।',
                  )}
                </p>
              </div>
            ) : (
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink">
                  {text('Available Serial Units', 'উপলব্ধ সিরিয়াল ইউনিট')}
                </label>
                {loanerLoadingUnits ? (
                  <div className="text-[12px] text-ink-500">{text('Loading available serials…', 'উপলব্ধ সিরিয়াল লোড হচ্ছে…')}</div>
                ) : (
                  <AppSelect
                    label={text('Available loaner serial', 'উপলব্ধ লোনার সিরিয়াল')}
                    value={loanerUnitId}
                    onChange={(v) => {
                      rotateMoveOpId();
                      setLoanerUnitId(v);
                    }}
                    options={[
                      { value: '', label: text('Select loaner serial unit…', 'লোনার সিরিয়াল বাছুন…') },
                      ...loanerAvailUnits.map((u) => ({
                        value: u.id,
                        label: `${u.serialNo} · ${u.receivedDate}`,
                      })),
                    ]}
                  />
                )}
              </div>
            )}

            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Note')}</label>
              <Input
                value={loanerNote}
                onChange={(e) => {
                  rotateMoveOpId();
                  setLoanerNote(e.target.value);
                }}
                placeholder={wl('Optional internal note')}
              />
            </div>

            {loanerError && (
              <div className="rounded border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] text-rose-800 dark:border-rose-800/60 dark:bg-rose-950/30 dark:text-rose-200">
                {loanerError}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setLoanerOpen(false)}>
              {wl('Cancel')}
            </Button>
            {actionTarget?.loanerUnitId && !actionTarget.loanerReturnedAt ? (
              <Button
                type="button"
                data-warranty-loaner-return-submit=""
                disabled={loanerBusy}
                onClick={() => void handleLoanerSubmit()}
              >
                {loanerBusy ? text('Saving…', 'সংরক্ষণ হচ্ছে…') : text('Return Loaner to Stock', 'লোনার ফেরত নিন')}
              </Button>
            ) : (
              <Button
                type="button"
                data-warranty-loaner-submit=""
                disabled={loanerBusy}
                onClick={() => void handleLoanerSubmit()}
              >
                {loanerBusy ? text('Issuing…', 'প্রদান হচ্ছে…') : wl('Issue replacement')}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===================== 5. SETTLE CLAIM DIALOG ===================== */}
      <Dialog open={settleOpen} onOpenChange={setSettleOpen}>
        <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto" data-warranty-settle-dialog="">
          <DialogHeader>
            <DialogTitle>{text('Settle Warranty Claim', 'ওয়ারেন্টি ক্লেইম সম্পন্ন করুন')}</DialogTitle>
            <DialogDescription>
              {actionTarget ? `${actionTarget.number} · ${actionTarget.productName}` : ''}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 text-[13px]">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Outcome')}</label>
                <AppSelect
                  label={wl('Outcome')}
                  value={settleType}
                  onChange={(v) => {
                    rotateMoveOpId();
                    setSettleType(v as 'REPAIR' | 'REPLACE' | 'REFUND');
                    setSettleError(null);
                  }}
                  options={[
                    { value: 'REPAIR', label: text('Repair (restore unit)', 'মেরামত') },
                    { value: 'REPLACE', label: text('Permanent Replace (stock FIFO)', 'স্থায়ী প্রতিস্থাপন') },
                    ...(canRefund ? [{ value: 'REFUND', label: text('Refund / Customer Credit', 'রিফান্ড / ক্রেডিট') }] : []),
                  ]}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink">{text('Settlement Date', 'নিষ্পত্তির তারিখ')}</label>
                <Input
                  type="date"
                  value={settleBusinessDate}
                  onChange={(e) => {
                    rotateMoveOpId();
                    setSettleBusinessDate(e.target.value);
                  }}
                />
              </div>
            </div>

            {settleLoanerBlockedConversion && (
              <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[12px] text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
                {settleType === 'REPLACE'
                  ? text(
                      `Active loaner ${actionTarget?.loanerSerialNo ?? ''} can be converted directly into the permanent replacement below, or selecting a different unit will auto-return the loaner to stock.`,
                      `চলমান লোনার ${actionTarget?.loanerSerialNo ?? ''} সরাসরি স্থায়ী প্রতিস্থাপন হিসেবে রূপান্তর করা যাবে অথবা অন্য ইউনিট নিলে লোনার স্বয়ংক্রিয়ভাবে স্টকে ফিরবে।`,
                    )
                  : text(
                      `Active loaner ${actionTarget?.loanerSerialNo ?? ''} will automatically be returned to AVAILABLE stock when closing this claim.`,
                      `এই ক্লেইম বন্ধ করার সাথে সাথে চলমান লোনার ${actionTarget?.loanerSerialNo ?? ''} স্বয়ংক্রিয়ভাবে স্টকে ফিরে আসবে।`,
                    )}
              </div>
            )}

            {settleType === 'REPLACE' && (() => {
              const showSerialPicker = Boolean(
                actionTarget &&
                  (actionTarget.inventoryUnitId !== null || settleAvailUnits.length > 0 || settleLoanerBlockedConversion),
              );
              return (
                <div className="space-y-2 rounded-lg border border-border bg-surface-subtle/30 p-3">
                  <label className="block text-[12px] font-medium text-ink">
                    {showSerialPicker
                      ? text('Replacement Serial Unit', 'প্রতিস্থাপন সিরিয়াল ইউনিট')
                      : text('Permanent Replacement (FIFO Stock)', 'স্থায়ী প্রতিস্থাপন (FIFO স্টক)')}
                  </label>
                  {settleLoadingUnits ? (
                    <div className="text-[12px] text-ink-500">{text('Loading available units…', 'উপলব্ধ ইউনিট লোড হচ্ছে…')}</div>
                  ) : !showSerialPicker ? (
                    <p className="text-[12px] text-ink-600">
                      {text(
                        'Non-serialized item: permanent replacement consumes 1 base unit from FIFO stock.',
                        'নন-সিরিয়াল পণ্য: স্থায়ী প্রতিস্থাপনে FIFO স্টক থেকে ১টি বেস ইউনিট সমন্বয় হবে।',
                      )}
                    </p>
                  ) : (
                    <>
                      <div data-warranty-replacement-select="">
                        <AppSelect
                          label={text('Replacement serial unit', 'প্রতিস্থাপন সিরিয়াল ইউনিট')}
                          value={settleReplacementUnitId}
                          onChange={(v) => {
                            rotateMoveOpId();
                            setSettleReplacementUnitId(v);
                          }}
                          options={replacementSelectOptions}
                        />
                      </div>
                      {actionTarget?.loanerUnitId && !actionTarget.loanerReturnedAt && (
                        <Button
                          type="button"
                          size="sm"
                          variant={settleReplacementUnitId === actionTarget.loanerUnitId ? 'default' : 'outline'}
                          data-warranty-convert-loaner=""
                          onClick={() => {
                            const lid = actionTarget.loanerUnitId;
                            if (!lid) return;
                            rotateMoveOpId();
                            setSettleReplacementUnitId(lid);
                          }}
                        >
                          {text(
                            `Convert Loaner (${actionTarget.loanerSerialNo ?? 'Loaner'})`,
                            `লোনার রূপান্তর করুন (${actionTarget.loanerSerialNo ?? 'লোনার'})`,
                          )}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              );
            })()}

            {settleType === 'REFUND' && actionTarget && (
              <div className="grid gap-3 rounded-lg border border-border bg-surface-subtle/30 p-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-ink">
                    {text('Cash/Bank/MFS Refund (BDT)', 'নগদ/ব্যাংক/এমএফএস রিফান্ড')}
                  </label>
                  <Input
                    data-warranty-refund-amount=""
                    inputMode="decimal"
                    value={settleRefundText}
                    onChange={(e) => {
                      rotateMoveOpId();
                      setSettleRefundText(e.target.value);
                    }}
                    placeholder="0.00"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-ink">{text('Payout Account', 'পরিশোধ অ্যাকাউন্ট')}</label>
                  <AppSelect
                    label={text('Refund payout account', 'রিফান্ড অ্যাকাউন্ট')}
                    value={settleRefundAccount}
                    onChange={(v) => {
                      rotateMoveOpId();
                      setSettleRefundAccount(v);
                    }}
                    options={
                      activeMoneyOptions.length > 0
                        ? activeMoneyOptions
                        : [{ value: '', label: text('No active accounts', 'সক্রিয় অ্যাকাউন্ট নেই') }]
                    }
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[12px] font-medium text-ink">
                    {text('Customer Receivable Credit (BDT)', 'ক্রেতার বকেয়া সমন্বয় / ক্রেডিট')}
                  </label>
                  <Input
                    data-warranty-refund-credit=""
                    inputMode="decimal"
                    disabled={actionTarget.customerPartyId === null}
                    value={settleRefundCreditText}
                    onChange={(e) => {
                      rotateMoveOpId();
                      setSettleRefundCreditText(e.target.value);
                    }}
                    placeholder={actionTarget.customerPartyId === null ? text('Unavailable for walk-in', 'ওয়াক-ইন প্রযোজ্য নয়') : '0.00'}
                  />
                </div>
                {actionTarget.customerPartyId === null && (
                  <div className="flex items-end text-[11px] text-amber-700 dark:text-amber-300">
                    {text('Walk-in sales require direct Cash/Bank/MFS refund.', 'ওয়াক-ইন বিক্রিতে সরাসরি রিফান্ড দিতে হবে।')}
                  </div>
                )}
              </div>
            )}

            {/* Optional Supplier Recovery */}
            <div className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink">
                  {text('Optional Supplier Recovery (BDT)', 'ঐচ্ছিক সরবরাহকারী রিকভারি (টাকা)')}
                </label>
                <Input
                  data-warranty-recovery-amount=""
                  inputMode="decimal"
                  value={settleRecoveryText}
                  onChange={(e) => {
                    rotateMoveOpId();
                    setSettleRecoveryText(e.target.value);
                  }}
                  placeholder="0.00"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-ink">
                  {text('Recovery Deposit Account', 'রিকভারি অ্যাকাউন্ট')}
                </label>
                <AppSelect
                  label={text('Recovery account', 'রিকভারি অ্যাকাউন্ট')}
                  value={settleRecoveryAccount}
                  onChange={(v) => {
                    rotateMoveOpId();
                    setSettleRecoveryAccount(v);
                  }}
                  options={
                    activeMoneyOptions.length > 0
                      ? activeMoneyOptions
                      : [{ value: '', label: text('No active accounts', 'সক্রিয় অ্যাকাউন্ট নেই') }]
                  }
                />
              </div>
            </div>

            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink">{wl('Note')}</label>
              <Input
                data-warranty-settle-note=""
                value={settleNote}
                onChange={(e) => {
                  rotateMoveOpId();
                  setSettleNote(e.target.value);
                }}
                placeholder={wl('Supplier/manufacturer note, repair details, rejection reason…')}
              />
            </div>

            {settleError && (
              <div className="rounded border border-rose-200 bg-rose-50 px-3 py-2 text-[12.5px] text-rose-800 dark:border-rose-800/60 dark:bg-rose-950/30 dark:text-rose-200">
                {settleError}
              </div>
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setSettleOpen(false)}>
              {wl('Cancel')}
            </Button>
            <Button
              type="button"
              data-erp-workflow-action="complete"
              data-warranty-settle-submit=""
              disabled={settleBusy}
              onClick={() => void handleSettleSubmit()}
            >
              <PackageCheck className="size-4" aria-hidden="true" />
              {settleBusy ? text('Settling…', 'সম্পন্ন হচ্ছে…') : wl('Complete warranty')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===================== 6. REJECT CLAIM DIALOG ===================== */}
      <Dialog open={rejectOpen} onOpenChange={setRejectOpen}>
        <DialogContent className="max-w-md" data-warranty-reject-dialog="">
          <DialogHeader>
            <DialogTitle>{wl('Reject warranty')}</DialogTitle>
            <DialogDescription>
              {actionTarget ? `${actionTarget.number} · ${actionTarget.productName}` : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-[13px]">
            {actionTarget?.loanerUnitId && !actionTarget.loanerReturnedAt && (
              <div className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
                {text(
                  `Active loaner ${actionTarget.loanerSerialNo ?? ''} will automatically be returned to AVAILABLE stock.`,
                  `চলমান লোনার ${actionTarget.loanerSerialNo ?? ''} স্বয়ংক্রিয়ভাবে স্টকে ফিরবে।`,
                )}
              </div>
            )}
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink">{text('Date', 'তারিখ')}</label>
              <Input
                type="date"
                value={rejectBusinessDate}
                onChange={(e) => {
                  rotateMoveOpId();
                  setRejectBusinessDate(e.target.value);
                }}
              />
            </div>
            <div>
              <label className="mb-1 block text-[12px] font-medium text-ink">{text('Rejection Reason', 'বাতিলের কারণ')}</label>
              <Input
                data-warranty-reject-note=""
                value={rejectNote}
                onChange={(e) => {
                  rotateMoveOpId();
                  setRejectNote(e.target.value);
                }}
                placeholder={text('Physical damage / out of warranty / void seal', 'বাতিলের কারণ লিখুন')}
              />
            </div>
            {rejectError && (
              <div className="rounded border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] text-rose-800 dark:border-rose-800/60 dark:bg-rose-950/30 dark:text-rose-200">
                {rejectError}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setRejectOpen(false)}>
              {wl('Cancel')}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="text-rose-700"
              data-warranty-reject-submit=""
              disabled={rejectBusy}
              onClick={() => void handleRejectSubmit()}
            >
              <Ban className="size-4" aria-hidden="true" />
              {rejectBusy ? text('Rejecting…', 'বাতিল হচ্ছে…') : wl('Reject warranty')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
