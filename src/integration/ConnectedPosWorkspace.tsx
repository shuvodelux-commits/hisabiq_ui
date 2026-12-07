import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  FileText,
  FolderOpen,
  Lock,
  Plus,
  Receipt,
  RefreshCw,
  Save,
  Search,
  ShoppingCart,
  Trash2,
  User,
  Wallet,
  WifiOff,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { PageHeader } from '../components/PageHeader';
import { Button } from '../components/Button';
import { Input } from '../components/Input';
import { AppSelect } from '../components/AppSelect';
import { Switch } from '../components/Switch';
import { StatusBadge } from '../components/StatusBadge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/Table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/Dialog';
import { useOptionalCashSession } from '../contexts/CashSessionContext';
import { useUiCopy } from '../i18n/useUiCopy';
import { businessToday } from '../utils/dateRange';
import { useSession } from './SessionProvider.tsx';
import { ApiError } from './errors.ts';
import { generateOperationId } from './operation.ts';
import { readMoneyAccounts, type ServerMoneyAccount } from './accounts.ts';
import { canViewAnyMoneyAccount, formatMinorBdt } from './money-writes.ts';
import {
  enqueueOfflineOperation,
  flushOfflineOutbox,
  getOrCreateTenantDeviceIdentity,
  listOutboxOperations,
  readOfflineSnapshotCache,
} from './offline-idb.ts';
import {
  readPosCustomers,
  readPosCustomerStanding,
  readPosProducts,
  readSaleDrafts,
} from './sales.ts';
import type {
  ServerCustomerDirectoryEntry,
  ServerCustomerStanding,
  ServerNegativeStockPolicy,
  ServerPosProduct,
  ServerSaleDraft,
} from './saleMapping.ts';
import {
  readSaleDraft,
  saveSaleDraft,
  updateSaleDraft,
} from './sale-draft-writes.ts';
import type { ServerSaleDetail } from './sales-invoice-detail.ts';
import {
  canViewSales,
  computeCartLineNetMinor,
  computeCartTotals,
  deleteConnectedSaleDraft,
  formatMinorToTakaInput,
  formatQtyMilli,
  hasAnyPosAccess,
  parseQtyInputToMilli,
  parseTakaInputToMinor,
  postConnectedSale,
  roundHalfUpDiv,
  wireMoneyAccountCode as wireAccountCode,
} from './sales-writes.ts';
import {
  canViewQuotations,
  mapPreviewLineToPosCartLine,
  readQuotationConversionPreview,
  type ServerQuotationConversionPreview,
} from './quotations.ts';
import {
  canViewAvailableSerials,
  readAvailableProductSerials,
  type ServerSerialUnit,
} from './warranty.ts';

const EMPTY_PERMISSIONS: readonly string[] = [];
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

interface PosCartLine {
  lineKey: string;
  productId: string;
  productName: string;
  unitName: string;
  unitId?: string | null;
  unitFactorMilli?: number;
  displayName?: string | null;
  qtyText: string;
  qtyMilli: number;
  priceText: string;
  unitPriceMinor: number;
  discountText: string;
  lineDiscountMinor: number;
  sellableOwnedQty: number;
  tracksSerial: boolean;
  serialUnitIds: string[];
  serialLabels: Record<string, string>;
  quotedUnitPriceMinor?: number;
  currentUnitPriceMinor?: number | null;
  priceChanged?: boolean;
  compoundConverted?: boolean;
  unitFallback?: boolean;
  roundingDeltaMinor?: number;
  discountClamped?: boolean;
  fromQuotation?: boolean;
  blockedReason?: 'PRODUCT_INACTIVE' | 'PRODUCT_MISSING' | null;
}

interface PaymentSplitRow {
  rowKey: string;
  accountCode: string;
  amountText: string;
  amountMinor: number;
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.message) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function stockBadgeStatus(status: ServerPosProduct['stockStatus']): 'success' | 'warning' | 'danger' {
  if (status === 'IN_STOCK') return 'success';
  if (status === 'LOW_STOCK') return 'warning';
  return 'danger';
}

export function ConnectedPosWorkspace() {
  const { snapshot } = useSession();
  const cash = useOptionalCashSession();
  const { text } = useUiCopy();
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

  const canPos = hasAnyPosAccess(permissions);
  const canSeeSales = canViewSales(permissions);
  const canSeeQuotations = canViewQuotations(permissions);
  const canSeeCustomers = permissions.includes('party.customer.view');
  const canSeeMoney = canViewAnyMoneyAccount(permissions);
  const canOfflinePush = permissions.includes('offline.sync.push');
  const tenantId = isAuth ? snapshot.tenantId : '';

  // Browser online state + local IndexedDB offline outbox status (zero extra network calls on load)
  const [isOnline, setIsOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [offlineSnapshotReady, setOfflineSnapshotReady] = useState(false);
  const [offlinePendingCount, setOfflinePendingCount] = useState(0);
  const [offlineSyncing, setOfflineSyncing] = useState(false);

  const refreshOfflineOutboxState = useCallback(async () => {
    const expectedId = identityRef.current;
    if (!tenantId) {
      setOfflineSnapshotReady(false);
      setOfflinePendingCount(0);
      return;
    }
    try {
      const [snap, pending] = await Promise.all([
        readOfflineSnapshotCache(tenantId),
        listOutboxOperations(tenantId, 'PENDING'),
      ]);
      if (identityRef.current !== expectedId) return;
      setOfflineSnapshotReady(Boolean(snap));
      setOfflinePendingCount(pending.length);
    } catch {
      if (identityRef.current !== expectedId) return;
      setOfflineSnapshotReady(false);
      setOfflinePendingCount(0);
    }
  }, [tenantId]);

  useEffect(() => {
    void refreshOfflineOutboxState();
  }, [refreshOfflineOutboxState]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  const handleSyncOfflineQueue = async () => {
    if (!tenantId || !tokenRef.current) return;
    const expectedId = identityRef.current;
    setOfflineSyncing(true);
    try {
      const identity = await getOrCreateTenantDeviceIdentity(tenantId);
      const summary = await flushOfflineOutbox(tokenRef.current, tenantId, identity.deviceKey);
      if (identityRef.current !== expectedId) return;
      await refreshOfflineOutboxState();
      if (identityRef.current !== expectedId) return;
      toast.success(
        text(
          `Synced offline queue: ${summary.appliedCount} applied, ${summary.conflictCount + summary.quarantinedCount} conflict(s).`,
          `অফলাইন কিউ সিঙ্ক সম্পন্ন: ${summary.appliedCount}টি পোস্ট, ${summary.conflictCount + summary.quarantinedCount}টি সমস্যা।`,
        ),
      );
      void loadLookups();
      void loadProducts('', '');
      void cash?.refresh();
    } catch (err) {
      if (identityRef.current !== expectedId) return;
      toast.error(errorMessage(err, text('Could not sync offline queue', 'অফলাইন কিউ সিঙ্ক করা যায়নি')));
    } finally {
      if (identityRef.current === expectedId) setOfflineSyncing(false);
    }
  };

  // Catalog & lookup state
  const [searchQuery, setSearchQuery] = useState('');
  const [products, setProducts] = useState<ServerPosProduct[]>([]);
  const productsRef = useRef(products);
  productsRef.current = products;
  const [negativePolicy, setNegativePolicy] = useState<ServerNegativeStockPolicy>('BLOCK');
  const [productsLoading, setProductsLoading] = useState(false);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const comboboxRef = useRef<HTMLDivElement>(null);
  const productsGenRef = useRef(0);
  const lookupsGenRef = useRef(0);

  const [customers, setCustomers] = useState<ServerCustomerDirectoryEntry[]>([]);
  const [selectedPartyId, setSelectedPartyId] = useState<string>('');
  const [standing, setStanding] = useState<ServerCustomerStanding | null>(null);
  const [accounts, setAccounts] = useState<ServerMoneyAccount[]>([]);

  // Cart & checkout state
  const [lines, setLines] = useState<PosCartLine[]>([]);
  const [businessDate, setBusinessDate] = useState(() => businessToday());
  const [dueDate, setDueDate] = useState('');
  const [invoiceDiscountText, setInvoiceDiscountText] = useState('');
  const [invoiceDiscountMinor, setInvoiceDiscountMinor] = useState(0);
  const [applyRounding, setApplyRounding] = useState(false);
  const [overpaymentMode, setOverpaymentMode] = useState<'CHANGE' | 'ADVANCE'>('CHANGE');
  const [notes, setNotes] = useState('');
  const [payments, setPayments] = useState<PaymentSplitRow[]>([]);

  // Stable Idempotency-Key for sale posting (regenerated only on cart/checkout edit or after success)
  const saleOpIdRef = useRef<string>(generateOperationId());
  const resetSaleOpId = useCallback(() => {
    saleOpIdRef.current = generateOperationId();
  }, []);

  // Drafts state
  const [drafts, setDrafts] = useState<ServerSaleDraft[]>([]);
  const [draftsDialogOpen, setDraftsDialogOpen] = useState(false);
  const [saveDraftDialogOpen, setSaveDraftDialogOpen] = useState(false);
  const [draftLabel, setDraftLabel] = useState('');
  const [activeDraftId, setActiveDraftId] = useState<string | null>(null);
  const [activeDraftVersion, setActiveDraftVersion] = useState<number | null>(null);
  const [draftBusy, setDraftBusy] = useState(false);
  const draftOpIdRef = useRef<string>(generateOperationId());

  // Quotation conversion handoff state (?quotation=<ulid>)
  const [sourceQuotation, setSourceQuotation] = useState<ServerQuotationConversionPreview | null>(null);
  const [quotationLoading, setQuotationLoading] = useState(false);
  const [quotationLoadError, setQuotationLoadError] = useState<string | null>(null);
  const [quotationWalkInConfirmed, setQuotationWalkInConfirmed] = useState(false);
  const quotationGenRef = useRef(0);
  const quotationAbortRef = useRef<AbortController | null>(null);
  const loadedQuotationIdRef = useRef<string | null>(null);

  // Submission & receipt dialog state
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [postedSale, setPostedSale] = useState<ServerSaleDetail | null>(null);

  // Serial picker dialog state
  const [serialPickerLineKey, setSerialPickerLineKey] = useState<string | null>(null);
  const [serialPickerSearch, setSerialPickerSearch] = useState('');
  const [serialPickerItems, setSerialPickerItems] = useState<ServerSerialUnit[]>([]);
  const [serialPickerLoading, setSerialPickerLoading] = useState(false);
  const [serialPickerError, setSerialPickerError] = useState<string | null>(null);
  const serialPickerGenRef = useRef(0);
  const serialPickerAbortRef = useRef<AbortController | null>(null);

  const activeMoneyAccounts = useMemo(
    () => accounts.filter((a) => a.status === 'ACTIVE' && a.type !== 'LOAN'),
    [accounts],
  );
  const accountByWireCode = useMemo(() => {
    const map = new Map<string, ServerMoneyAccount>();
    for (const acct of activeMoneyAccounts) {
      map.set(wireAccountCode(acct), acct);
    }
    return map;
  }, [activeMoneyAccounts]);
  const defaultCashAccount = useMemo(
    () => activeMoneyAccounts.find((a) => a.type === 'CASH') ?? activeMoneyAccounts[0] ?? null,
    [activeMoneyAccounts],
  );

  const totals = useMemo(
    () => computeCartTotals(lines, invoiceDiscountMinor, applyRounding),
    [lines, invoiceDiscountMinor, applyRounding],
  );

  const totalPaidMinor = useMemo(
    () => payments.reduce((sum, p) => sum + p.amountMinor, 0),
    [payments],
  );
  const cashTenderedMinor = useMemo(
    () =>
      payments.reduce((sum, p) => {
        const acct = accountByWireCode.get(p.accountCode);
        return acct?.type === 'CASH' || p.accountCode.startsWith('CASH:') ? sum + p.amountMinor : sum;
      }, 0),
    [payments, accountByWireCode],
  );
  const dueMinor = Math.max(0, totals.grandTotalMinor - totalPaidMinor);
  const overpaidMinor = Math.max(0, totalPaidMinor - totals.grandTotalMinor);
  const changeExceedsCashTendered = overpaidMinor > 0 && overpaidMinor > cashTenderedMinor;
  const effectiveOverpaymentMode: 'CHANGE' | 'ADVANCE' =
    selectedPartyId && changeExceedsCashTendered ? 'ADVANCE' : selectedPartyId ? overpaymentMode : 'CHANGE';

  const hasTrackedCashDrawerPayment = useMemo(
    () =>
      payments.some((p) => {
        if (p.amountMinor <= 0) return false;
        const acct = accountByWireCode.get(p.accountCode);
        return acct ? acct.type === 'CASH' && acct.isDrawer : p.accountCode.startsWith('CASH:');
      }),
    [payments, accountByWireCode],
  );

  const cashBlockedBySession = Boolean(
    hasTrackedCashDrawerPayment &&
      cash &&
      cash.enabled &&
      (!cash.sessionOpen || cash.sessionDate !== businessDate),
  );

  const quotationPartyBlocked = Boolean(
    sourceQuotation &&
      (sourceQuotation.partyStatus === 'INACTIVE' || sourceQuotation.partyStatus === 'MISSING') &&
      !selectedPartyId &&
      !quotationWalkInConfirmed,
  );

  // Reset ALL tenant-scoped workspace state, busy flags & dialogs on identity/tenant change (zero cross-tenant leakage)
  useEffect(() => {
    productsGenRef.current += 1;
    lookupsGenRef.current += 1;
    quotationGenRef.current += 1;
    quotationAbortRef.current?.abort();
    loadedQuotationIdRef.current = null;
    setSearchQuery('');
    setProducts([]);
    setNegativePolicy('BLOCK');
    setProductsLoading(false);
    setDropdownOpen(false);
    setHighlightedIdx(0);
    setCustomers([]);
    setAccounts([]);
    setDrafts([]);
    setDraftsDialogOpen(false);
    setSaveDraftDialogOpen(false);
    setDraftLabel('');
    setDraftBusy(false);
    setSourceQuotation(null);
    setQuotationLoading(false);
    setQuotationLoadError(null);
    setQuotationWalkInConfirmed(false);
    setSubmitting(false);
    setLines([]);
    setSelectedPartyId('');
    setStanding(null);
    setPayments([]);
    setBusinessDate(businessToday());
    setInvoiceDiscountText('');
    setInvoiceDiscountMinor(0);
    setApplyRounding(false);
    setOverpaymentMode('CHANGE');
    setNotes('');
    setDueDate('');
    setActiveDraftId(null);
    setActiveDraftVersion(null);
    setSubmitError(null);
    setPostedSale(null);
    serialPickerAbortRef.current?.abort();
    serialPickerGenRef.current += 1;
    setSerialPickerLineKey(null);
    setSerialPickerSearch('');
    setSerialPickerItems([]);
    setSerialPickerLoading(false);
    setSerialPickerError(null);
    resetSaleOpId();
    draftOpIdRef.current = generateOperationId();
  }, [identityKey, resetSaleOpId]);

  useEffect(() => {
    if (products.length === 0) return;
    const productTrackMap = new Map(products.map((p) => [p.id, p.tracksSerial]));
    setLines((prev) => {
      let changed = false;
      const next = prev.map((line) => {
        const shouldTrack = productTrackMap.get(line.productId);
        if (shouldTrack && !line.tracksSerial) {
          changed = true;
          return { ...line, tracksSerial: true };
        }
        return line;
      });
      return changed ? next : prev;
    });
  }, [products]);

  const stripQuotationParam = useCallback(() => {
    if (!searchParams.has('quotation')) return;
    const next = new URLSearchParams(searchParams);
    next.delete('quotation');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  // Load conversion-preview when navigated with /app/pos?quotation=<ulid>
  const requestedQuotationId = searchParams.get('quotation');
  useEffect(() => {
    if (!requestedQuotationId || !isAuth || !canPos) return;
    if (!ULID_RE.test(requestedQuotationId)) {
      setQuotationLoadError(
        textRef.current('Invalid quotation reference in URL.', 'ইউআরএলে কোটেশনের আইডি সঠিক নয়।'),
      );
      return;
    }
    if (loadedQuotationIdRef.current === requestedQuotationId) return;

    quotationAbortRef.current?.abort();
    const controller = new AbortController();
    quotationAbortRef.current = controller;
    const expectedId = identityRef.current;
    const gen = ++quotationGenRef.current;

    setQuotationLoading(true);
    setQuotationLoadError(null);

    readQuotationConversionPreview(tokenRef.current, requestedQuotationId, controller.signal)
      .then((preview) => {
        if (
          identityRef.current !== expectedId ||
          quotationGenRef.current !== gen ||
          controller.signal.aborted
        ) {
          return;
        }
        loadedQuotationIdRef.current = preview.quotation.id;
        setSourceQuotation(preview);
        setQuotationLoadError(null);
        setQuotationWalkInConfirmed(false);
        setActiveDraftId(null);
        setActiveDraftVersion(null);
        setPayments([]);
        setSubmitError(null);
        resetSaleOpId();

        setSelectedPartyId(
          preview.partyStatus === 'ACTIVE' && preview.quotation.partyId
            ? preview.quotation.partyId
            : '',
        );
        setStanding(null);
        setBusinessDate(businessToday());
        setDueDate('');
        setOverpaymentMode('CHANGE');
        const invDisc = preview.quotation.discountMinor;
        setInvoiceDiscountMinor(invDisc);
        setInvoiceDiscountText(invDisc > 0 ? formatMinorToTakaInput(invDisc) : '');
        setApplyRounding(false);
        setNotes(preview.quotation.note ?? '');
        setLines(
          preview.lines.map((line) => {
            const mapped = mapPreviewLineToPosCartLine(line);
            return {
              lineKey: generateOperationId(),
              productId: mapped.productId,
              productName: mapped.productName,
              unitName: mapped.unitName,
              unitId: mapped.unitId,
              unitFactorMilli: mapped.unitFactorMilli,
              displayName: mapped.displayName,
              qtyMilli: mapped.qtyMilli,
              qtyText: formatQtyMilli(mapped.qtyMilli),
              unitPriceMinor: mapped.unitPriceMinor,
              priceText: formatMinorToTakaInput(mapped.unitPriceMinor),
              lineDiscountMinor: mapped.lineDiscountMinor,
              discountText:
                mapped.lineDiscountMinor > 0 ? formatMinorToTakaInput(mapped.lineDiscountMinor) : '',
              sellableOwnedQty: mapped.sellableOwnedQty,
              quotedUnitPriceMinor: mapped.quotedUnitPriceMinor,
              currentUnitPriceMinor: mapped.currentUnitPriceMinor,
              priceChanged: mapped.priceChanged,
              compoundConverted: mapped.compoundConverted,
              unitFallback: mapped.unitFallback,
              roundingDeltaMinor: mapped.roundingDeltaMinor,
              discountClamped: mapped.discountClamped,
              tracksSerial: productsRef.current.find((p) => p.id === mapped.productId)?.tracksSerial ?? false,
              serialUnitIds: [],
              serialLabels: {},
              fromQuotation: true,
              blockedReason: mapped.blockedReason,
            };
          }),
        );
      })
      .catch((err) => {
        if (
          controller.signal.aborted ||
          identityRef.current !== expectedId ||
          quotationGenRef.current !== gen
        ) {
          return;
        }
        setSourceQuotation(null);
        loadedQuotationIdRef.current = null;
        setQuotationLoadError(
          errorMessage(
            err,
            textRef.current('Could not load quotation for conversion', 'রূপান্তরের জন্য কোটেশন লোড করা যায়নি'),
          ),
        );
      })
      .finally(() => {
        if (identityRef.current === expectedId && quotationGenRef.current === gen) {
          setQuotationLoading(false);
        }
      });

    return () => controller.abort();
  }, [identityKey, requestedQuotationId, isAuth, canPos, resetSaleOpId]);

  // Close product dropdown on outside click
  useEffect(() => {
    function handleOutside(event: MouseEvent) {
      if (comboboxRef.current && !comboboxRef.current.contains(event.target as Node)) {
        setDropdownOpen(false);
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  // Scroll highlighted product option into view on keyboard navigation
  useEffect(() => {
    if (!dropdownOpen || !products[highlightedIdx]) return;
    const el = document.getElementById(`pos-product-option-${products[highlightedIdx].id}`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [dropdownOpen, highlightedIdx, products]);

  // Load customers, money accounts, and saved sale drafts (Promise.allSettled + monotonic generation)
  const loadLookups = useCallback(
    async (signal?: AbortSignal) => {
      if (!isAuth || !canPos) return;
      const expectedId = identityRef.current;
      const gen = ++lookupsGenRef.current;
      const token = tokenRef.current;
      const [custResult, acctResult, draftResult] = await Promise.allSettled([
        canSeeCustomers ? readPosCustomers(token, { limit: 100 }, signal) : Promise.resolve(null),
        canSeeMoney ? readMoneyAccounts(token, {}, signal) : Promise.resolve(null),
        canSeeSales ? readSaleDrafts(token, signal) : Promise.resolve(null),
      ]);
      if (identityRef.current !== expectedId || lookupsGenRef.current !== gen || signal?.aborted) return;

      let firstErr: unknown = null;
      if (custResult.status === 'fulfilled') {
        if (custResult.value) setCustomers(custResult.value.data);
      } else {
        firstErr ??= custResult.reason;
      }
      if (acctResult.status === 'fulfilled') {
        if (acctResult.value) setAccounts(acctResult.value.accounts);
      } else {
        firstErr ??= acctResult.reason;
      }
      if (draftResult.status === 'fulfilled') {
        if (draftResult.value) setDrafts(draftResult.value.data);
      } else {
        firstErr ??= draftResult.reason;
      }
      if (firstErr) {
        toast.error(errorMessage(firstErr, textRef.current('Failed to load POS lookups', 'পিওএস তথ্য লোড ব্যর্থ হয়েছে')));
      }
    },
    [isAuth, canPos, canSeeCustomers, canSeeMoney, canSeeSales],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadLookups(controller.signal);
    return () => controller.abort();
  }, [identityKey, loadLookups]);

  // Load POS products whenever search or selected customer changes (guarded by monotonic generation)
  const loadProducts = useCallback(
    async (queryText: string, customerId: string, signal?: AbortSignal) => {
      if (!isAuth || !canPos) return;
      const expectedId = identityRef.current;
      const gen = ++productsGenRef.current;
      const token = tokenRef.current;
      setProductsLoading(true);
      try {
        const res = await readPosProducts(
          token,
          {
            ...(queryText.trim() ? { search: queryText.trim() } : {}),
            ...(customerId ? { customerPartyId: customerId } : {}),
            limit: 30,
          },
          signal,
        );
        if (identityRef.current !== expectedId || productsGenRef.current !== gen || signal?.aborted) return;
        setProducts(res.items);
        setNegativePolicy(res.negativeStockPolicy);
        setHighlightedIdx(0);
      } catch (err) {
        if (signal?.aborted || identityRef.current !== expectedId || productsGenRef.current !== gen) return;
        toast.error(errorMessage(err, textRef.current('Failed to load products', 'পণ্য লোড করা যায়নি')));
      } finally {
        if (identityRef.current === expectedId && productsGenRef.current === gen) {
          setProductsLoading(false);
        }
      }
    },
    [isAuth, canPos],
  );

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void loadProducts(searchQuery, selectedPartyId, controller.signal);
    }, 120);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [identityKey, searchQuery, selectedPartyId, loadProducts]);

  // Load customer standing when a named customer is chosen (requires party.customer.view)
  useEffect(() => {
    if (!isAuth || !canPos || !canSeeCustomers || !selectedPartyId) {
      setStanding(null);
      setOverpaymentMode('CHANGE');
      return;
    }
    const controller = new AbortController();
    const expectedId = identityRef.current;
    readPosCustomerStanding(tokenRef.current, selectedPartyId, controller.signal)
      .then((res) => {
        if (identityRef.current === expectedId && !controller.signal.aborted) {
          setStanding(res.data);
        }
      })
      .catch(() => {
        if (identityRef.current === expectedId && !controller.signal.aborted) {
          setStanding(null);
        }
      });
    return () => controller.abort();
  }, [identityKey, isAuth, canPos, canSeeCustomers, selectedPartyId]);

  const addProductToCart = useCallback(
    (product: ServerPosProduct) => {
      const unitPrice = product.groupPriceMinor ?? product.sellingPriceMinor;
      resetSaleOpId();
      setSubmitError(null);
      setLines((prev) => {
        const existingIdx = prev.findIndex(
          (l) => !l.fromQuotation && l.productId === product.id && (l.unitId ?? null) === null && (l.unitFactorMilli ?? 1000) === 1000,
        );
        if (existingIdx >= 0) {
          return prev.map((line, idx) => {
            if (idx !== existingIdx) return line;
            const nextQty = line.qtyMilli + 1000;
            return {
              ...line,
              qtyMilli: nextQty,
              qtyText: formatQtyMilli(nextQty),
              sellableOwnedQty: product.sellableOwnedQty,
              tracksSerial: line.tracksSerial || product.tracksSerial,
            };
          });
        }
        return [
          ...prev,
          {
            lineKey: generateOperationId(),
            productId: product.id,
            productName: product.name,
            unitName: product.unitName,
            unitId: null,
            unitFactorMilli: 1000,
            qtyText: '1',
            qtyMilli: 1000,
            priceText: formatMinorToTakaInput(unitPrice),
            unitPriceMinor: unitPrice,
            discountText: '',
            lineDiscountMinor: 0,
            sellableOwnedQty: product.sellableOwnedQty,
            tracksSerial: product.tracksSerial,
            serialUnitIds: [],
            serialLabels: {},
          },
        ];
      });
      setSearchQuery('');
      setDropdownOpen(false);
      searchInputRef.current?.focus();
    },
    [resetSaleOpId],
  );

  const handleProductSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setDropdownOpen(true);
      setHighlightedIdx((idx) => (products.length ? (idx + 1) % products.length : 0));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setDropdownOpen(true);
      setHighlightedIdx((idx) => (products.length ? (idx - 1 + products.length) % products.length : 0));
    } else if (event.key === 'Enter') {
      if (dropdownOpen && products[highlightedIdx]) {
        event.preventDefault();
        addProductToCart(products[highlightedIdx]);
      }
    } else if (event.key === 'Escape') {
      setDropdownOpen(false);
    }
  };

  const updateLineQty = (lineKey: string, raw: string) => {
    resetSaleOpId();
    const parsed = parseQtyInputToMilli(raw);
    setLines((prev) =>
      prev.map((l) =>
        l.lineKey === lineKey
          ? { ...l, qtyText: raw, qtyMilli: parsed !== null ? parsed : l.qtyMilli }
          : l,
      ),
    );
  };

  const updateLinePrice = (lineKey: string, raw: string) => {
    resetSaleOpId();
    const parsed = parseTakaInputToMinor(raw);
    setLines((prev) =>
      prev.map((l) =>
        l.lineKey === lineKey
          ? { ...l, priceText: raw, unitPriceMinor: parsed !== null ? parsed : l.unitPriceMinor }
          : l,
      ),
    );
  };

  const updateLineDiscount = (lineKey: string, raw: string) => {
    resetSaleOpId();
    const parsed = parseTakaInputToMinor(raw);
    setLines((prev) =>
      prev.map((l) =>
        l.lineKey === lineKey
          ? { ...l, discountText: raw, lineDiscountMinor: parsed !== null ? parsed : l.lineDiscountMinor }
          : l,
      ),
    );
  };

  const removeLine = (lineKey: string) => {
    resetSaleOpId();
    setLines((prev) => prev.filter((l) => l.lineKey !== lineKey));
  };

  const applyLineCurrentPrice = (lineKey: string) => {
    resetSaleOpId();
    setLines((prev) =>
      prev.map((l) => {
        if (l.lineKey !== lineKey || l.currentUnitPriceMinor === undefined || l.currentUnitPriceMinor === null) {
          return l;
        }
        return {
          ...l,
          unitPriceMinor: l.currentUnitPriceMinor,
          priceText: formatMinorToTakaInput(l.currentUnitPriceMinor),
        };
      }),
    );
  };

  const applyAllCurrentPrices = () => {
    resetSaleOpId();
    setLines((prev) =>
      prev.map((l) => {
        if (!l.priceChanged || l.currentUnitPriceMinor === undefined || l.currentUnitPriceMinor === null) {
          return l;
        }
        return {
          ...l,
          unitPriceMinor: l.currentUnitPriceMinor,
          priceText: formatMinorToTakaInput(l.currentUnitPriceMinor),
        };
      }),
    );
  };

  const setExactPayment = () => {
    if (!defaultCashAccount) {
      toast.error(text('No active payment account visible for your role', 'আপনার ভূমিকার জন্য কোনো পেমেন্ট অ্যাকাউন্ট নেই'));
      return;
    }
    resetSaleOpId();
    const amt = totals.grandTotalMinor;
    setPayments(
      amt > 0
        ? [
            {
              rowKey: generateOperationId(),
              accountCode: wireAccountCode(defaultCashAccount),
              amountText: formatMinorToTakaInput(amt),
              amountMinor: amt,
            },
          ]
        : [],
    );
  };

  const addPaymentSplit = () => {
    if (!activeMoneyAccounts.length) return;
    resetSaleOpId();
    const usedCodes = new Set(payments.map((p) => p.accountCode));
    const nextAcct =
      activeMoneyAccounts.find((a) => !usedCodes.has(wireAccountCode(a))) ?? activeMoneyAccounts[0];
    const remaining = Math.max(0, totals.grandTotalMinor - totalPaidMinor);
    setPayments((prev) => [
      ...prev,
      {
        rowKey: generateOperationId(),
        accountCode: wireAccountCode(nextAcct),
        amountText: remaining > 0 ? formatMinorToTakaInput(remaining) : '',
        amountMinor: remaining,
      },
    ]);
  };

  const updatePaymentRow = (rowKey: string, patch: { accountCode?: string; amountText?: string }) => {
    resetSaleOpId();
    setPayments((prev) =>
      prev.map((p) => {
        if (p.rowKey !== rowKey) return p;
        const nextText = patch.amountText ?? p.amountText;
        const parsed = patch.amountText !== undefined ? parseTakaInputToMinor(patch.amountText) : p.amountMinor;
        return {
          ...p,
          accountCode: patch.accountCode ?? p.accountCode,
          amountText: nextText,
          amountMinor: parsed !== null ? parsed : p.amountMinor,
        };
      }),
    );
  };

  const removePaymentRow = (rowKey: string) => {
    resetSaleOpId();
    setPayments((prev) => prev.filter((p) => p.rowKey !== rowKey));
  };

  const detachQuotation = useCallback(() => {
    quotationAbortRef.current?.abort();
    loadedQuotationIdRef.current = null;
    setSourceQuotation(null);
    setQuotationLoading(false);
    setQuotationLoadError(null);
    setQuotationWalkInConfirmed(false);
    stripQuotationParam();
  }, [stripQuotationParam]);

  const clearCart = useCallback(() => {
    quotationAbortRef.current?.abort();
    loadedQuotationIdRef.current = null;
    setSourceQuotation(null);
    setQuotationLoading(false);
    setQuotationLoadError(null);
    setQuotationWalkInConfirmed(false);
    stripQuotationParam();
    setLines([]);
    setSelectedPartyId('');
    setStanding(null);
    setPayments([]);
    setInvoiceDiscountText('');
    setInvoiceDiscountMinor(0);
    setApplyRounding(false);
    setOverpaymentMode('CHANGE');
    setNotes('');
    setDueDate('');
    setActiveDraftId(null);
    setActiveDraftVersion(null);
    setSubmitError(null);
    serialPickerAbortRef.current?.abort();
    serialPickerGenRef.current += 1;
    setSerialPickerLineKey(null);
    setSerialPickerSearch('');
    setSerialPickerItems([]);
    setSerialPickerLoading(false);
    setSerialPickerError(null);
    resetSaleOpId();
  }, [resetSaleOpId, stripQuotationParam]);

  const canSeeAvailableSerials = canViewAvailableSerials(permissions);

  const openSerialPicker = useCallback((lineKey: string) => {
    setSerialPickerLineKey(lineKey);
    setSerialPickerSearch('');
    setSerialPickerItems([]);
    setSerialPickerError(null);
  }, []);

  const togglePickerSerial = useCallback(
    (lineKey: string, unit: ServerSerialUnit, requiredCount: number) => {
      resetSaleOpId();
      setSubmitError(null);
      setLines((prev) =>
        prev.map((line) => {
          if (line.lineKey !== lineKey) return line;
          const exists = line.serialUnitIds.includes(unit.id);
          if (exists) {
            const nextIds = line.serialUnitIds.filter((id) => id !== unit.id);
            const nextLabels = { ...line.serialLabels };
            delete nextLabels[unit.id];
            return { ...line, serialUnitIds: nextIds, serialLabels: nextLabels };
          }
          if (line.serialUnitIds.length >= requiredCount) {
            return line;
          }
          return {
            ...line,
            serialUnitIds: [...line.serialUnitIds, unit.id],
            serialLabels: { ...line.serialLabels, [unit.id]: unit.serialNo },
          };
        }),
      );
    },
    [resetSaleOpId],
  );

  const serialPickerTargetLine = useMemo(
    () => (serialPickerLineKey ? lines.find((l) => l.lineKey === serialPickerLineKey) ?? null : null),
    [serialPickerLineKey, lines],
  );
  const serialPickerProductId = serialPickerTargetLine?.productId ?? null;

  useEffect(() => {
    if (!serialPickerLineKey || !serialPickerProductId || !isAuth || !canPos) {
      serialPickerAbortRef.current?.abort();
      setSerialPickerLoading(false);
      return;
    }
    if (!canSeeAvailableSerials) {
      setSerialPickerItems([]);
      setSerialPickerLoading(false);
      setSerialPickerError(
        textRef.current(
          'Your role does not have permission to list available serial numbers.',
          'উপলব্ধ সিরিয়াল নম্বর দেখার অনুমতি আপনার ভূমিকার নেই।',
        ),
      );
      return;
    }
    const controller = new AbortController();
    serialPickerAbortRef.current?.abort();
    serialPickerAbortRef.current = controller;
    const expectedId = identityRef.current;
    const gen = ++serialPickerGenRef.current;
    setSerialPickerLoading(true);
    setSerialPickerError(null);

    const timer = window.setTimeout(() => {
      readAvailableProductSerials(
        tokenRef.current,
        serialPickerProductId,
        { ...(serialPickerSearch.trim() ? { search: serialPickerSearch.trim() } : {}), limit: 200 },
        controller.signal,
      )
        .then((res) => {
          if (identityRef.current !== expectedId || serialPickerGenRef.current !== gen || controller.signal.aborted) {
            return;
          }
          setSerialPickerItems(res.items);
        })
        .catch((err: unknown) => {
          if (identityRef.current !== expectedId || serialPickerGenRef.current !== gen || controller.signal.aborted) {
            return;
          }
          setSerialPickerItems([]);
          setSerialPickerError(
            errorMessage(err, textRef.current('Failed to load available serials', 'সিরিয়াল নম্বর লোড করা যায়নি')),
          );
        })
        .finally(() => {
          if (identityRef.current === expectedId && serialPickerGenRef.current === gen && !controller.signal.aborted) {
            setSerialPickerLoading(false);
          }
        });
    }, 80);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [identityKey, serialPickerLineKey, serialPickerProductId, serialPickerSearch, isAuth, canPos, canSeeAvailableSerials]);

  const validateCartLinesAndDiscounts = ():
    | { error: string }
    | {
        parsedLines: Array<{
          line: PosCartLine;
          qtyMilli: number;
          unitPriceMinor: number;
          lineDiscountMinor: number;
        }>;
        invoiceDiscountMinor: number;
      } => {
    const parsedLines: Array<{
      line: PosCartLine;
      qtyMilli: number;
      unitPriceMinor: number;
      lineDiscountMinor: number;
    }> = [];
    let afterLineDiscount = 0;

    for (const line of lines) {
      const q = parseQtyInputToMilli(line.qtyText);
      if (q === null || q <= 0) {
        return {
          error: text(
            `Enter a valid quantity (> 0) for ${line.productName}.`,
            `${line.productName}-এর জন্য সঠিক পরিমাণ দিন।`,
          ),
        };
      }
      const p = parseTakaInputToMinor(line.priceText);
      if (p === null || p < 0) {
        return {
          error: text(
            `Enter a valid unit price for ${line.productName}.`,
            `${line.productName}-এর জন্য সঠিক মূল্য দিন।`,
          ),
        };
      }
      const d = parseTakaInputToMinor(line.discountText);
      if (d === null || d < 0) {
        return {
          error: text(
            `Enter a valid line discount for ${line.productName} (max 2 decimals, no commas).`,
            `${line.productName}-এর জন্য সঠিক ছাড় দিন।`,
          ),
        };
      }
      const { lineTotalMinor, netMinor } = computeCartLineNetMinor(q, p, d);
      if (d > lineTotalMinor) {
        return {
          error: text(
            `Line discount for ${line.productName} cannot exceed line subtotal (${formatMinorBdt(lineTotalMinor)}).`,
            `${line.productName}-এর ছাড় পণ্যের মোট মূল্যের বেশি হতে পারবে না।`,
          ),
        };
      }
      afterLineDiscount += netMinor;
      parsedLines.push({ line, qtyMilli: q, unitPriceMinor: p, lineDiscountMinor: d });
    }

    const parsedInvDisc = parseTakaInputToMinor(invoiceDiscountText);
    if (parsedInvDisc === null || parsedInvDisc < 0) {
      return {
        error: text(
          'Enter a valid invoice discount (max 2 decimals, no commas).',
          'সঠিক বিল ছাড় দিন (সর্বোচ্চ ২ দশমিক)।',
        ),
      };
    }
    if (parsedInvDisc > afterLineDiscount) {
      return {
        error: text(
          `Invoice discount cannot exceed net subtotal (${formatMinorBdt(afterLineDiscount)}).`,
          'বিল ছাড় মোট মূল্যের বেশি হতে পারবে না।',
        ),
      };
    }

    return { parsedLines, invoiceDiscountMinor: parsedInvDisc };
  };

  // --- Non-Posting Sale Drafts ---
  const buildDraftPayload = (
    labelValue: string,
    validated: {
      parsedLines: Array<{
        line: PosCartLine;
        qtyMilli: number;
        unitPriceMinor: number;
        lineDiscountMinor: number;
      }>;
      invoiceDiscountMinor: number;
    },
  ) => {
    const selectedCustomer = customers.find((c) => c.id === selectedPartyId) ?? null;
    const computed = computeCartTotals(
      validated.parsedLines.map((x) => ({
        qtyMilli: x.qtyMilli,
        unitPriceMinor: x.unitPriceMinor,
        lineDiscountMinor: x.lineDiscountMinor,
      })),
      validated.invoiceDiscountMinor,
      applyRounding,
    );
    return {
      label: labelValue.trim(),
      customerName: selectedCustomer ? selectedCustomer.name : null,
      itemCount: validated.parsedLines.length,
      grandTotalMinor: computed.grandTotalMinor,
      cart: {
        partyId: selectedPartyId || null,
        businessDate,
        dueDate: dueDate || null,
        invoiceDiscountMinor: validated.invoiceDiscountMinor,
        applyRounding,
        notes: notes.trim() || null,
        lines: validated.parsedLines.map((x) => ({
          productId: x.line.productId,
          productName: x.line.productName,
          unitName: x.line.unitName,
          qtyMilli: x.qtyMilli,
          unitPriceMinor: x.unitPriceMinor,
          lineDiscountMinor: x.lineDiscountMinor,
          sellableOwnedQty: x.line.sellableOwnedQty,
        })),
      },
    };
  };

  const openSaveDraftModal = () => {
    if (lines.length === 0) {
      toast.error(text('Add at least one item before saving a draft', 'ড্রাফট সংরক্ষণের আগে কমপক্ষে একটি পণ্য যোগ করুন'));
      return;
    }
    const existing = activeDraftId ? drafts.find((d) => d.id === activeDraftId) : null;
    setDraftLabel(existing?.label ?? `POS Draft ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
    draftOpIdRef.current = generateOperationId();
    setSaveDraftDialogOpen(true);
  };

  const handleSaveDraft = async () => {
    const trimmedLabel = draftLabel.trim();
    if (!trimmedLabel) {
      toast.error(text('Draft label is required', 'ড্রাফটের নাম দিন'));
      return;
    }
    const validated = validateCartLinesAndDiscounts();
    if ('error' in validated) {
      toast.error(validated.error);
      return;
    }
    const expectedId = identityRef.current;
    setDraftBusy(true);
    try {
      const payload = buildDraftPayload(trimmedLabel, validated);
      if (activeDraftId && activeDraftVersion !== null) {
        const res = await updateSaleDraft(tokenRef.current, activeDraftId, {
          ...payload,
          expectedVersion: activeDraftVersion,
        });
        if (identityRef.current !== expectedId) return;
        setActiveDraftVersion(res.data.version);
        toast.success(text('Sale draft updated', 'বিক্রি ড্রাফট আপডেট হয়েছে'));
      } else {
        const res = await saveSaleDraft(tokenRef.current, payload, draftOpIdRef.current);
        if (identityRef.current !== expectedId) return;
        setActiveDraftId(res.data.id);
        setActiveDraftVersion(1);
        resetSaleOpId();
        draftOpIdRef.current = generateOperationId();
        toast.success(text('Sale draft saved (non-posting)', 'বিক্রি ড্রাফট সংরক্ষিত হয়েছে (পোস্ট হয়নি)'));
      }
      setSaveDraftDialogOpen(false);
      const listRes = await readSaleDrafts(tokenRef.current);
      if (identityRef.current !== expectedId) return;
      setDrafts(listRes.data);
    } catch (err) {
      if (identityRef.current !== expectedId) return;
      toast.error(errorMessage(err, text('Could not save draft', 'ড্রাফট সংরক্ষণ ব্যর্থ হয়েছে')));
    } finally {
      if (identityRef.current === expectedId) setDraftBusy(false);
    }
  };

  const handleResumeDraft = async (draftId: string) => {
    const expectedId = identityRef.current;
    setDraftBusy(true);
    try {
      const res = await readSaleDraft(tokenRef.current, draftId);
      if (identityRef.current !== expectedId) return;
      const cart = res.data.cart;
      const rawLines = Array.isArray(cart.lines) ? cart.lines : [];
      const restoredLines: PosCartLine[] = [];
      for (const raw of rawLines) {
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const r = raw as Record<string, unknown>;
          if (typeof r.productId === 'string' && typeof r.qtyMilli === 'number' && typeof r.unitPriceMinor === 'number') {
            const disc = typeof r.lineDiscountMinor === 'number' ? r.lineDiscountMinor : 0;
            restoredLines.push({
              lineKey: generateOperationId(),
              productId: r.productId,
              productName: typeof r.productName === 'string' ? r.productName : 'Product',
              unitName: typeof r.unitName === 'string' ? r.unitName : 'Piece',
              qtyMilli: r.qtyMilli,
              qtyText: formatQtyMilli(r.qtyMilli),
              unitPriceMinor: r.unitPriceMinor,
              priceText: formatMinorToTakaInput(r.unitPriceMinor),
              lineDiscountMinor: disc,
              discountText: disc > 0 ? formatMinorToTakaInput(disc) : '',
              sellableOwnedQty: typeof r.sellableOwnedQty === 'number' ? r.sellableOwnedQty : 0,
              tracksSerial: products.find((p) => p.id === r.productId)?.tracksSerial ?? false,
              serialUnitIds: [],
              serialLabels: {},
            });
          }
        }
      }
      detachQuotation();
      setLines(restoredLines);
      setSelectedPartyId(typeof cart.partyId === 'string' ? cart.partyId : '');
      if (typeof cart.businessDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(cart.businessDate)) {
        setBusinessDate(cart.businessDate);
      }
      setDueDate(typeof cart.dueDate === 'string' ? cart.dueDate : '');
      const invDisc = typeof cart.invoiceDiscountMinor === 'number' ? cart.invoiceDiscountMinor : 0;
      setInvoiceDiscountMinor(invDisc);
      setInvoiceDiscountText(invDisc > 0 ? formatMinorToTakaInput(invDisc) : '');
      setApplyRounding(Boolean(cart.applyRounding));
      setNotes(typeof cart.notes === 'string' ? cart.notes : '');
      setActiveDraftId(res.data.id);
      setActiveDraftVersion(res.data.version);
      setPayments([]);
      resetSaleOpId();
      setDraftsDialogOpen(false);
      toast.success(text(`Resumed draft "${res.data.label}"`, `"${res.data.label}" ড্রাফট চালু হয়েছে`));
    } catch (err) {
      if (identityRef.current !== expectedId) return;
      toast.error(errorMessage(err, text('Could not load draft', 'ড্রাফট লোড করা যায়নি')));
    } finally {
      if (identityRef.current === expectedId) setDraftBusy(false);
    }
  };

  const handleDeleteDraft = async (draftId: string) => {
    const expectedId = identityRef.current;
    setDraftBusy(true);
    try {
      await deleteConnectedSaleDraft(tokenRef.current, draftId);
      if (identityRef.current !== expectedId) return;
      if (activeDraftId === draftId) {
        setActiveDraftId(null);
        setActiveDraftVersion(null);
        resetSaleOpId();
      }
      const listRes = await readSaleDrafts(tokenRef.current);
      if (identityRef.current !== expectedId) return;
      setDrafts(listRes.data);
      toast.success(text('Draft deleted', 'ড্রাফট মুছে ফেলা হয়েছে'));
    } catch (err) {
      if (identityRef.current !== expectedId) return;
      toast.error(errorMessage(err, text('Could not delete draft', 'ড্রাফট মোছা যায়নি')));
    } finally {
      if (identityRef.current === expectedId) setDraftBusy(false);
    }
  };

  // --- Atomic Sale Submission ---
  const handleCompleteSale = async () => {
    setSubmitError(null);
    if (quotationLoading) {
      setSubmitError(
        text(
          'Wait for the quotation conversion preview to finish loading.',
          'কোটেশন কনভার্শন প্রিভিউ লোড হওয়া পর্যন্ত অপেক্ষা করুন।',
        ),
      );
      return;
    }
    if (quotationPartyBlocked) {
      setSubmitError(
        text(
          'Quoted customer is inactive/missing. Select an active customer or confirm Walk-in conversion above.',
          'কোটেশনের ক্রেতা নিষ্ক্রিয়/অপ্রাপ্য। সক্রিয় ক্রেতা নির্বাচন করুন অথবা ওয়াক-ইন হিসেবে নিশ্চিত করুন।',
        ),
      );
      return;
    }
    if (lines.length === 0) {
      setSubmitError(text('Add at least one product to the cart.', 'কার্টে কমপক্ষে একটি পণ্য যোগ করুন।'));
      return;
    }

    const blockedLine = lines.find((l) => l.blockedReason);
    if (blockedLine) {
      setSubmitError(
        text(
          `Remove unavailable/inactive item "${blockedLine.productName}" before completing the sale.`,
          `বিক্রি সম্পন্ন করার আগে নিষ্ক্রিয়/অপ্রাপ্য পণ্য "${blockedLine.productName}" সরিয়ে নিন।`,
        ),
      );
      return;
    }

    const validated = validateCartLinesAndDiscounts();
    if ('error' in validated) {
      setSubmitError(validated.error);
      return;
    }

    const requestedBaseByProduct = new Map<string, { qtyMilli: number; available: number; name: string }>();
    for (const item of validated.parsedLines) {
      const factor = BigInt(item.line.unitFactorMilli ?? 1000);
      const baseQty = roundHalfUpDiv(BigInt(item.qtyMilli) * factor, 1000n);
      const prev = requestedBaseByProduct.get(item.line.productId);
      requestedBaseByProduct.set(item.line.productId, {
        qtyMilli: (prev?.qtyMilli ?? 0) + baseQty,
        available: item.line.sellableOwnedQty,
        name: item.line.productName,
      });
    }
    for (const req of requestedBaseByProduct.values()) {
      if (negativePolicy === 'BLOCK' && req.qtyMilli > req.available) {
        setSubmitError(
          text(
            `Insufficient stock for ${req.name} (requested ${formatQtyMilli(req.qtyMilli)} base units, available ${formatQtyMilli(req.available)}).`,
            `${req.name}-এর পর্যাপ্ত স্টক নেই (চাহিদা ${formatQtyMilli(req.qtyMilli)}, মজুত ${formatQtyMilli(req.available)})।`,
          ),
        );
        return;
      }
    }

    // Strictly validate every payment input (never silently post stale amountMinor when text is malformed)
    const validatedPayments: Array<{ accountCode: string; amountMinor: number }> = [];
    let validatedPaidMinor = 0;
    let validatedCashTenderedMinor = 0;
    for (let i = 0; i < payments.length; i++) {
      const row = payments[i];
      const parsedAmt = parseTakaInputToMinor(row.amountText);
      if (parsedAmt === null || parsedAmt < 0) {
        setSubmitError(
          text(
            `Enter a valid payment amount in row #${i + 1} (max 2 decimals, no commas).`,
            `পেমেন্ট সারি #${i + 1}-এ সঠিক টাকা লিখুন।`,
          ),
        );
        return;
      }
      if (parsedAmt > 0) {
        validatedPayments.push({ accountCode: row.accountCode, amountMinor: parsedAmt });
        validatedPaidMinor += parsedAmt;
        const acct = accountByWireCode.get(row.accountCode);
        if (acct?.type === 'CASH' || row.accountCode.startsWith('CASH:')) {
          validatedCashTenderedMinor += parsedAmt;
        }
      }
    }

    const validatedTotals = computeCartTotals(
      validated.parsedLines.map((x) => ({
        qtyMilli: x.qtyMilli,
        unitPriceMinor: x.unitPriceMinor,
        lineDiscountMinor: x.lineDiscountMinor,
      })),
      validated.invoiceDiscountMinor,
      applyRounding,
    );
    const validatedDueMinor = Math.max(0, validatedTotals.grandTotalMinor - validatedPaidMinor);
    const validatedOverpaidMinor = Math.max(0, validatedPaidMinor - validatedTotals.grandTotalMinor);

    if (!selectedPartyId && validatedDueMinor > 0) {
      setSubmitError(
        text(
          'Walk-in sales must be paid in full. Select a named customer for credit/due sales.',
          'ওয়াক-ইন বিক্রি পুরো পরিশোধ করতে হবে। বাকির জন্য ক্রেতা নির্বাচন করুন।',
        ),
      );
      return;
    }

    if (!selectedPartyId && validatedOverpaidMinor > validatedCashTenderedMinor) {
      setSubmitError(
        text(
          'Walk-in overpayment change cannot exceed cash tendered. Reduce Bank/MFS amount or select a named customer for advance.',
          'ওয়াক-ইন বিক্রিতে ফেরত টাকা নগদ প্রদত্ত টাকার বেশি হতে পারবে না। ব্যাংক/এমএফএস কমান অথবা অগ্রিমের জন্য ক্রেতা নির্বাচন করুন।',
        ),
      );
      return;
    }

    const submitOverpaymentMode: 'CHANGE' | 'ADVANCE' =
      selectedPartyId && validatedOverpaidMinor > validatedCashTenderedMinor
        ? 'ADVANCE'
        : selectedPartyId
          ? overpaymentMode
          : 'CHANGE';

    const usedSerialIdsAcrossLines = new Set<string>();
    const hasSerializedLines = validated.parsedLines.some(
      (x) => x.line.tracksSerial || x.line.serialUnitIds.length > 0,
    );
    for (const x of validated.parsedLines) {
      if (!x.line.tracksSerial && x.line.serialUnitIds.length === 0) continue;
      const factorMilli = BigInt(x.line.unitFactorMilli ?? 1000);
      const totalSubMilli = BigInt(x.qtyMilli) * factorMilli;
      if (totalSubMilli % 1_000_000n !== 0n) {
        setSubmitError(
          text(
            `Serial-tracked item "${x.line.productName}" requires a whole base unit quantity.`,
            `সিরিয়াল-ট্র্যাকড পণ্য "${x.line.productName}"-এর পরিমাণ পূর্ণ সংখ্যা হতে হবে।`,
          ),
        );
        return;
      }
      const expectedSerialCount = Number(totalSubMilli / 1_000_000n);
      if (x.line.serialUnitIds.length !== expectedSerialCount) {
        setSubmitError(
          text(
            `Select ${expectedSerialCount} serial number(s) for "${x.line.productName}" (${x.line.serialUnitIds.length}/${expectedSerialCount} selected).`,
            `"${x.line.productName}"-এর জন্য ${expectedSerialCount}টি সিরিয়াল নম্বর নির্বাচন করুন।`,
          ),
        );
        return;
      }
      for (const sid of x.line.serialUnitIds) {
        if (usedSerialIdsAcrossLines.has(sid)) {
          setSubmitError(
            text(
              'Each serial unit can only be used once in the same sale.',
              'একই সিরিয়াল নম্বর একই বিক্রিতে একবারের বেশি ব্যবহার করা যাবে না।',
            ),
          );
          return;
        }
        usedSerialIdsAcrossLines.add(sid);
      }
    }

    const expectedId = identityRef.current;
    const saleBody = {
      partyId: selectedPartyId || null,
      businessDate,
      dueDate: selectedPartyId && validatedDueMinor > 0 && dueDate ? dueDate : null,
      notes: notes.trim() || null,
      discountMinor: validated.invoiceDiscountMinor,
      applyRounding,
      overpaymentMode: submitOverpaymentMode,
      draftId: activeDraftId,
      ...(sourceQuotation ? { sourceQuotationId: sourceQuotation.quotation.id } : {}),
      lines: validated.parsedLines.map((x) => ({
        productId: x.line.productId,
        qtyMilli: x.qtyMilli,
        ...(x.line.unitId ? { unitId: x.line.unitId } : {}),
        unitPriceMinor: x.unitPriceMinor,
        lineDiscountMinor: x.lineDiscountMinor,
        ...(x.line.displayName ? { displayName: x.line.displayName } : {}),
        ...(x.line.serialUnitIds.length > 0 ? { serialUnitIds: x.line.serialUnitIds } : {}),
      })),
      payments: validatedPayments,
    };

    const queueInIndexedDb = async (includeDraftId: boolean) => {
      if (!isAuth) return;
      const netItemsTotalMinor = validatedTotals.itemsTotalMinor - validatedTotals.lineDiscountTotalMinor;
      const appliedPaidMinor = Math.min(validatedPaidMinor, validatedTotals.grandTotalMinor);
      const queued = await enqueueOfflineOperation(snapshot.tenantId, {
        operationId: saleOpIdRef.current,
        type: 'SALE_CREATE',
        userId: snapshot.userId,
        businessDate,
        payload: {
          partyId: saleBody.partyId,
          businessDate: saleBody.businessDate,
          dueDate: saleBody.dueDate,
          notes: saleBody.notes,
          discountMinor: saleBody.discountMinor,
          applyRounding: saleBody.applyRounding,
          overpaymentMode: saleBody.overpaymentMode,
          ...(includeDraftId && saleBody.draftId ? { draftId: saleBody.draftId } : {}),
          ...(saleBody.sourceQuotationId ? { sourceQuotationId: saleBody.sourceQuotationId } : {}),
          lines: saleBody.lines,
          payments: saleBody.payments,
        },
        clientResultDigest: {
          itemsTotalMinor: netItemsTotalMinor,
          discountMinor: validated.invoiceDiscountMinor,
          grandTotalMinor: validatedTotals.grandTotalMinor,
          paidMinor: appliedPaidMinor,
          dueMinor: validatedDueMinor,
        },
      });
      if (identityRef.current !== expectedId) return;
      clearCart();
      await refreshOfflineOutboxState();
      toast.success(
        text(
          `Offline sale ${queued.documentNumber ?? `#${queued.localSeq}`} queued in browser IndexedDB`,
          `অফলাইন বিক্রি ${queued.documentNumber ?? `#${queued.localSeq}`} ব্রাউজার কিউতে সংরক্ষিত হয়েছে`,
        ),
      );
    };

    setSubmitting(true);
    try {
      if (!isOnline && hasSerializedLines) {
        const offlineSerialMsg = text(
          'Serial-tracked products require an online connection to verify and allocate serial numbers.',
          'সিরিয়াল-ট্র্যাকড পণ্য বিক্রির জন্য অনলাইন সংযোগ প্রয়োজন।',
        );
        setSubmitError(offlineSerialMsg);
        toast.error(offlineSerialMsg);
        return;
      }
      if (!isOnline && sourceQuotation) {
        const offlineQuoteMsg = text(
          'Converting a quotation requires an online connection to lock the quotation atomically. Reconnect or detach the quotation to sell offline.',
          'কোটেশন রূপান্তরের জন্য অনলাইন সংযোগ প্রয়োজন। অফলাইনে বিক্রি করতে সংযোগ দিন অথবা কোটেশন আলাদা করুন।',
        );
        setSubmitError(offlineQuoteMsg);
        toast.error(offlineQuoteMsg);
        return;
      }
      if (!isOnline && offlineSnapshotReady && canOfflinePush) {
        await queueInIndexedDb(false);
        return;
      }
      const sale = await postConnectedSale(tokenRef.current, saleBody, saleOpIdRef.current);
      if (identityRef.current !== expectedId) return;
      setPostedSale(sale);
      clearCart();
      toast.success(text(`Sale ${sale.number} posted`, `বিক্রি ${sale.number} পোস্ট হয়েছে`));
      void loadLookups();
      void loadProducts('', '');
      void cash?.refresh();
    } catch (err) {
      if (identityRef.current !== expectedId) return;
      if (
        err instanceof ApiError &&
        err.kind === 'network' &&
        offlineSnapshotReady &&
        canOfflinePush &&
        !sourceQuotation &&
        !hasSerializedLines
      ) {
        await queueInIndexedDb(true);
        return;
      }
      const msg = errorMessage(err, text('Could not post sale', 'বিক্রি পোস্ট করা যায়নি'));
      setSubmitError(msg);
      toast.error(msg);
    } finally {
      if (identityRef.current === expectedId) setSubmitting(false);
    }
  };

  const customerOptions = useMemo(() => {
    const opts = [
      { value: '', label: text('Walk-in Customer (Cash)', 'ওয়াক-ইন ক্রেতা (নগদ)') },
      ...customers.map((c) => ({
        value: c.id,
        label: c.phone ? `${c.name} · ${c.phone}` : c.name,
      })),
    ];
    if (
      sourceQuotation &&
      sourceQuotation.partyStatus === 'ACTIVE' &&
      sourceQuotation.quotation.partyId &&
      !customers.some((c) => c.id === sourceQuotation.quotation.partyId)
    ) {
      opts.splice(1, 0, {
        value: sourceQuotation.quotation.partyId,
        label: sourceQuotation.quotation.customerPhone
          ? `${sourceQuotation.quotation.customerName} · ${sourceQuotation.quotation.customerPhone}`
          : sourceQuotation.quotation.customerName,
      });
    }
    return opts;
  }, [customers, sourceQuotation, text]);

  const accountOptions = useMemo(
    () =>
      activeMoneyAccounts.map((a) => ({
        value: wireAccountCode(a),
        label: `${a.name} (${a.type})`,
      })),
    [activeMoneyAccounts],
  );

  if (!canPos) {
    return (
      <section
        data-connected-pos-denied=""
        className="mx-auto max-w-2xl rounded-xl border border-border bg-card p-6 text-center shadow-card"
      >
        <Lock className="mx-auto size-8 text-ink-400" aria-hidden="true" />
        <h1 className="mt-3 text-base font-semibold text-ink">
          {text('POS access requires sale creation & view permissions', 'পিওএস ব্যবহারের জন্য বিক্রি তৈরি ও দেখার অনুমতি প্রয়োজন')}
        </h1>
        <p className="mt-1 text-[13px] text-ink-500">
          {text(
            'Ask a business owner or administrator to grant sale.invoice.create and sale.invoice.view.',
            'ব্যবসার মালিক বা অ্যাডমিনের কাছে sale.invoice.create এবং sale.invoice.view অনুমতি চান।',
          )}
        </p>
      </section>
    );
  }

  return (
    <section
      data-connected-pos-workspace=""
      aria-label={text('POS / New Sale', 'পিওএস / নতুন বিক্রি')}
      className="mx-auto max-w-7xl space-y-4"
    >
      <PageHeader
        title={text('POS / New Sale', 'পিওএস / নতুন বিক্রি')}
        description={text(
          'Live Cloudflare Worker POS · Atomic stock, double-entry journal & split payments',
          'লাইভ পিওএস · তাৎক্ষণিক স্টক, ডাবল-এন্ট্রি জার্নাল ও স্প্লিট পেমেন্ট',
        )}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1.5"
              data-pos-drafts-trigger=""
              onClick={() => setDraftsDialogOpen(true)}
            >
              <FolderOpen className="size-4" aria-hidden="true" />
              {text('Drafts', 'ড্রাফট')} ({drafts.length})
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1.5"
              data-pos-save-draft-trigger=""
              onClick={openSaveDraftModal}
            >
              <Save className="size-4" aria-hidden="true" />
              {activeDraftId ? text('Update Draft', 'ড্রাফট আপডেট') : text('Save Draft', 'ড্রাফট সংরক্ষণ')}
            </Button>
            {canSeeSales && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="gap-1.5"
                onClick={() => navigate('/app/sales')}
              >
                <Receipt className="size-4" aria-hidden="true" />
                {text('Sales History', 'বিক্রির তালিকা')}
              </Button>
            )}
          </div>
        }
      />

      {(!isOnline || offlinePendingCount > 0) && (
        <div
          role="status"
          data-pos-offline-banner=""
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-teal-200 bg-teal-50/80 px-4 py-2.5 text-[13px] text-teal-900"
        >
          <div className="flex items-center gap-2">
            <WifiOff className="size-4 shrink-0 text-teal-700" aria-hidden="true" />
            <span>
              {!isOnline
                ? offlineSnapshotReady
                  ? text(
                      'Offline mode active · Sales will queue in browser IndexedDB for authoritative sync on reconnect.',
                      'অফলাইন মোড চালু · বিক্রি ব্রাউজার IndexedDB কিউতে সংরক্ষিত হবে এবং নেট এলে সিঙ্ক হবে।',
                    )
                  : text(
                      'Browser is offline · Authorize this device and download an offline snapshot in Settings → Offline selling to sell offline.',
                      'ব্রাউজার অফলাইন · অফলাইনে বিক্রি করতে সেটিংস → অফলাইন বিক্রি থেকে এই ডিভাইস অনুমোদন ও স্ন্যাপশট ডাউনলোড করুন।',
                    )
                : text(
                    `${offlinePendingCount} queued offline sale${offlinePendingCount === 1 ? '' : 's'} waiting to sync.`,
                    `${offlinePendingCount}টি অফলাইন বিক্রি সিঙ্কের অপেক্ষায় আছে।`,
                  )}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {isOnline && offlinePendingCount > 0 && canOfflinePush && (
              <Button
                type="button"
                size="sm"
                disabled={offlineSyncing}
                onClick={() => void handleSyncOfflineQueue()}
              >
                <RefreshCw className={`mr-1.5 size-3.5 ${offlineSyncing ? 'animate-spin' : ''}`} aria-hidden="true" />
                {offlineSyncing ? text('Syncing…', 'সিঙ্ক হচ্ছে…') : text('Sync now', 'এখনই সিঙ্ক করুন')}
              </Button>
            )}
            <Button type="button" variant="outline" size="sm" onClick={() => navigate('/app/settings/offline')}>
              {text('Offline settings', 'অফলাইন সেটিংস')}
            </Button>
          </div>
        </div>
      )}

      {cashBlockedBySession && (
        <div
          role="alert"
          data-pos-cash-session-warning=""
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50/90 px-4 py-3 text-[13px] text-amber-900 dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-200"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
            <span>
              {text(
                `Cash Day session is enabled and not open for ${businessDate}. Start the Cash Day or use Bank/MFS.`,
                `${businessDate} তারিখের ক্যাশ সেশন খোলা নেই। নগদ বিক্রির জন্য ক্যাশ ডে চালু করুন অথবা ব্যাংক/এমএফএস ব্যবহার করুন।`,
              )}
            </span>
          </div>
          {cash?.setOpen && (
            <Button type="button" size="sm" variant="outline" onClick={() => cash.setOpen(true)}>
              {text('Open Cash Day', 'ক্যাশ ডে খুলুন')}
            </Button>
          )}
        </div>
      )}

      {quotationLoading && (
        <div
          data-pos-quotation-loading=""
          className="flex items-center gap-2 rounded-lg border border-teal-200 bg-teal-50/70 px-3 py-2 text-[12px] text-teal-900 dark:border-teal-800/60 dark:bg-teal-950/30 dark:text-teal-200"
        >
          <RefreshCw className="size-3.5 animate-spin" aria-hidden="true" />
          <span>{text('Loading quotation conversion preview...', 'কোটেশন কনভার্শন প্রিভিউ লোড হচ্ছে...')}</span>
        </div>
      )}

      {quotationLoadError && (
        <div
          data-pos-quotation-error=""
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/30 dark:text-rose-200"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
            {quotationLoadError}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {canSeeQuotations && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => navigate('/app/quotations')}
              >
                {text('Back to Quotations', 'কোটেশনে ফিরুন')}
              </Button>
            )}
            <Button type="button" size="sm" variant="ghost" onClick={detachQuotation}>
              {text('Dismiss', 'বন্ধ করুন')}
            </Button>
          </div>
        </div>
      )}

      {sourceQuotation && (
        <div
          data-pos-quotation-banner={sourceQuotation.quotation.id}
          className="space-y-2 rounded-lg border border-teal-200 bg-teal-50/70 px-3.5 py-2.5 text-[12px] text-teal-950 dark:border-teal-800/60 dark:bg-teal-950/30 dark:text-teal-100"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <FileText className="size-4 shrink-0 text-teal-700 dark:text-teal-300" aria-hidden="true" />
              <span>
                {text('Converting Quotation', 'কোটেশন থেকে বিক্রি')}{' '}
                <strong className="font-semibold">{sourceQuotation.quotation.number}</strong> ·{' '}
                {sourceQuotation.quotation.customerName} · {text('Valid until', 'মেয়াদ')}{' '}
                {sourceQuotation.quotation.validUntil} · {text('Quoted', 'কোটকৃত')}{' '}
                <strong className="font-semibold">
                  {formatMinorBdt(sourceQuotation.quotation.grandTotalMinor)}
                </strong>
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {lines.some(
                (l) =>
                  l.priceChanged &&
                  l.currentUnitPriceMinor !== undefined &&
                  l.currentUnitPriceMinor !== null,
              ) && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-pos-quotation-apply-current-prices=""
                  onClick={applyAllCurrentPrices}
                >
                  {text('Use Current Prices', 'বর্তমান দাম ব্যবহার করুন')}
                </Button>
              )}
              {canSeeQuotations && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    navigate(`/app/quotations?quote=${encodeURIComponent(sourceQuotation.quotation.id)}`)
                  }
                >
                  {text('View Quotation', 'কোটেশন দেখুন')}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-pos-quotation-detach=""
                onClick={detachQuotation}
              >
                <X className="mr-1 size-3.5" aria-hidden="true" />
                {text('Detach Quotation', 'কোটেশন আলাদা করুন')}
              </Button>
            </div>
          </div>

          {sourceQuotation.warnings.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {sourceQuotation.warnings.map((w, wIdx) => {
                const isBlockingWarning =
                  w.code === 'PRODUCT_MISSING' ||
                  w.code === 'PRODUCT_INACTIVE' ||
                  w.code === 'PARTY_MISSING' ||
                  w.code === 'PARTY_INACTIVE' ||
                  w.code === 'UNIT_INVALID';
                return (
                  <div
                    key={`${w.code}:${w.lineId ?? w.productId ?? wIdx}`}
                    data-pos-quotation-warning={w.code}
                    className={
                      isBlockingWarning
                        ? 'inline-flex items-center gap-1.5 rounded-md border border-rose-300 bg-rose-100/80 px-2 py-1 text-[11px] font-medium text-rose-900 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-200'
                        : 'inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-amber-100/80 px-2 py-1 text-[11px] font-medium text-amber-950 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200'
                    }
                  >
                    <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      {w.code}: {w.message}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {quotationPartyBlocked && (
            <div
              data-pos-quotation-party-guard=""
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-rose-300 bg-rose-50 px-2.5 py-2 text-[12px] text-rose-900 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200"
            >
              <span>
                {text(
                  `Original customer "${sourceQuotation.quotation.customerName}" is ${sourceQuotation.partyStatus.toLowerCase()}. Choose an active customer below or explicitly convert as Walk-in.`,
                  `মূল ক্রেতা "${sourceQuotation.quotation.customerName}" বর্তমানে সক্রিয় নন। নিচ থেকে সক্রিয় ক্রেতা বাছুন অথবা ওয়াক-ইন হিসেবে নিশ্চিত করুন।`,
                )}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-pos-confirm-walkin-override=""
                onClick={() => {
                  resetSaleOpId();
                  setQuotationWalkInConfirmed(true);
                }}
              >
                {text('Continue as Walk-in Customer', 'ওয়াক-ইন হিসেবে চালিয়ে যান')}
              </Button>
            </div>
          )}

          {lines.some(
            (l) => l.compoundConverted || l.unitFallback || (l.roundingDeltaMinor && l.roundingDeltaMinor !== 0),
          ) && (
            <div className="text-[11px] text-teal-800 dark:text-teal-200">
              {text(
                'Compound pack quantities or retired units were normalized into POS base/pack units with exact BigInt price adjustments shown per row.',
                'কম্পাউন্ড প্যাক পরিমাণ বা বাতিল ইউনিট পিওএস ইউনিটে রূপান্তর করা হয়েছে এবং প্রয়োজনীয় দাম সমন্বয় সারিতে দেখানো হয়েছে।',
              )}
            </div>
          )}
        </div>
      )}

      {activeDraftId && (
        <div
          data-pos-active-draft-banner=""
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-teal-200 bg-teal-50/70 px-3 py-2 text-[12px] text-teal-900 dark:border-teal-800/60 dark:bg-teal-950/30 dark:text-teal-200"
        >
          <span className="inline-flex items-center gap-1.5">
            <FileText className="size-3.5" aria-hidden="true" />
            {text(
              `Editing saved draft (v${activeDraftVersion ?? 1}). Completing this sale removes the draft automatically.`,
              `সংরক্ষিত ড্রাফট (v${activeDraftVersion ?? 1}) সম্পাদনা চলছে। বিক্রি সম্পন্ন হলে ড্রাফট স্বয়ংক্রিয়ভাবে মুছে যাবে।`,
            )}
          </span>
          <Button type="button" size="sm" variant="ghost" onClick={clearCart}>
            {text('Detach & Clear', 'বাদ দিন')}
          </Button>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        {/* Left column: Searchable Product Combobox + Inline Cart Table */}
        <div className="min-w-0 space-y-4">
          {/* Customer Picker & Live Standing */}
          <div className="rounded-xl border border-border bg-card p-4 shadow-card">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="flex items-center gap-1.5 text-xs font-medium text-ink-600">
                  <User className="size-3.5" aria-hidden="true" />
                  {text('Customer', 'ক্রেতা')}
                </label>
                <AppSelect
                  label={text('Select customer', 'ক্রেতা নির্বাচন করুন')}
                  value={selectedPartyId}
                  options={customerOptions}
                  onChange={(val) => {
                    resetSaleOpId();
                    setSelectedPartyId(val);
                  }}
                  disabled={!canSeeCustomers}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="pos-business-date" className="text-xs font-medium text-ink-600">
                  {text('Business Date', 'ব্যবসায়িক তারিখ')}
                </label>
                <Input
                  id="pos-business-date"
                  type="date"
                  value={businessDate}
                  onChange={(e) => {
                    resetSaleOpId();
                    setBusinessDate(e.target.value);
                  }}
                />
              </div>
            </div>

            {standing && standing.partyId && (
              <div
                data-pos-customer-standing=""
                className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 rounded-lg border border-border bg-muted/40 px-3 py-2 text-[12px]"
              >
                <span className="text-ink-600">
                  {text('Due:', 'বাকি:')}{' '}
                  <strong className="font-semibold text-ink">{formatMinorBdt(standing.dueMinor)}</strong>
                </span>
                <span className="text-ink-600">
                  {text('Advance:', 'অগ্রিম:')}{' '}
                  <strong className="font-semibold text-teal-700">{formatMinorBdt(standing.advanceMinor)}</strong>
                </span>
                {standing.creditLimitMinor !== null && (
                  <span className="text-ink-600">
                    {text('Credit Limit:', 'ক্রেডিট লিমিট:')}{' '}
                    <strong className="font-semibold text-ink">{formatMinorBdt(standing.creditLimitMinor)}</strong>
                  </span>
                )}
                <span className="text-ink-500">
                  {text(`${standing.openInvoices.length} open invoice(s)`, `${standing.openInvoices.length}টি বাকি বিল`)}
                </span>
              </div>
            )}
          </div>

          {/* Searchable Product Combobox + Editable Cart Table */}
          <div className="rounded-xl border border-border bg-card p-4 shadow-card">
            <div ref={comboboxRef} className="relative">
              <label htmlFor="pos-product-search" className="mb-1 block text-xs font-medium text-ink-600">
                {text('Add product (search by name, Bangla, SKU or barcode)', 'পণ্য যোগ করুন (নাম, বাংলা, SKU বা বারকোড দিয়ে খুঁজুন)')}
              </label>
              <div className="relative flex items-center gap-2">
                <div className="relative flex-1">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-400"
                    aria-hidden="true"
                  />
                  <Input
                    ref={searchInputRef}
                    id="pos-product-search"
                    role="combobox"
                    aria-expanded={dropdownOpen}
                    aria-controls={dropdownOpen ? 'pos-product-listbox' : undefined}
                    aria-activedescendant={
                      dropdownOpen && products[highlightedIdx]
                        ? `pos-product-option-${products[highlightedIdx].id}`
                        : undefined
                    }
                    aria-autocomplete="list"
                    placeholder={text('Search products… (↑/↓ Enter to add)', 'পণ্য খুঁজুন… (↑/↓ Enter চাপুন)')}
                    value={searchQuery}
                    onFocus={() => setDropdownOpen(true)}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      setDropdownOpen(true);
                    }}
                    onKeyDown={handleProductSearchKeyDown}
                    className="pl-9 pr-8"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      aria-label={text('Clear search', 'সার্চ মুছুন')}
                      onClick={() => {
                        setSearchQuery('');
                        searchInputRef.current?.focus();
                      }}
                      className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-ink-400 hover:text-ink"
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void loadProducts(searchQuery, selectedPartyId)}
                  aria-label={text('Refresh products', 'পণ্য রিফ্রেশ করুন')}
                >
                  <RefreshCw className={`size-4 ${productsLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
                </Button>
              </div>

              {dropdownOpen && (
                <div
                  id="pos-product-listbox"
                  role="listbox"
                  data-pos-product-listbox=""
                  className="absolute right-0 left-0 z-30 mt-1 max-h-72 overflow-y-auto rounded-lg border border-border bg-card shadow-lg"
                >
                  {products.length === 0 ? (
                    <div className="px-3 py-4 text-center text-[13px] text-ink-500">
                      {productsLoading
                        ? text('Searching products…', 'পণ্য খোঁজা হচ্ছে…')
                        : text('No matching products found.', 'কোনো পণ্য পাওয়া যায়নি।')}
                    </div>
                  ) : (
                    products.map((product, idx) => {
                      const active = idx === highlightedIdx;
                      const price = product.groupPriceMinor ?? product.sellingPriceMinor;
                      return (
                        <button
                          key={product.id}
                          id={`pos-product-option-${product.id}`}
                          type="button"
                          role="option"
                          aria-selected={active}
                          data-pos-product-option={product.id}
                          onMouseEnter={() => setHighlightedIdx(idx)}
                          onClick={() => addProductToCart(product)}
                          className={`flex w-full items-center justify-between gap-3 border-b border-border/60 px-3 py-2 text-left text-[13px] last:border-b-0 ${
                            active ? 'bg-teal-50/80 dark:bg-teal-950/40' : 'hover:bg-muted/60'
                          }`}
                        >
                          <div className="min-w-0">
                            <p className="truncate font-medium text-ink">{product.name}</p>
                            <p className="text-[11px] text-ink-500">
                              {[product.sku, product.categoryName, product.unitName].filter(Boolean).join(' · ')}
                            </p>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <StatusBadge tone={stockBadgeStatus(product.stockStatus)}>
                              {formatQtyMilli(product.sellableOwnedQty)} {product.unitName}
                            </StatusBadge>
                            <span className="font-semibold text-ink">{formatMinorBdt(price)}</span>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            {/* Cart Table */}
            <div className="mt-4 overflow-x-auto">
              {lines.length === 0 ? (
                <div
                  data-pos-empty-cart=""
                  className="rounded-lg border border-dashed border-border py-10 text-center text-[13px] text-ink-500"
                >
                  <ShoppingCart className="mx-auto mb-2 size-7 text-ink-300" aria-hidden="true" />
                  {text('Your POS cart is empty. Search and select a product above.', 'কার্ট খালি। উপরের সার্চ বক্স থেকে পণ্য যোগ করুন।')}
                </div>
              ) : (
                <Table data-erp-table="" data-pos-cart-table="">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-8">#</TableHead>
                      <TableHead>{text('Product', 'পণ্য')}</TableHead>
                      <TableHead className="w-24">{text('Qty', 'পরিমাণ')}</TableHead>
                      <TableHead className="w-28">{text('Price (৳)', 'দর (৳)')}</TableHead>
                      <TableHead className="w-24">{text('Disc (৳)', 'ছাড় (৳)')}</TableHead>
                      <TableHead className="w-28 text-right">{text('Total', 'মোট')}</TableHead>
                      <TableHead className="w-12" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {lines.map((line, index) => {
                      const { netMinor } = computeCartLineNetMinor(
                        line.qtyMilli,
                        line.unitPriceMinor,
                        line.lineDiscountMinor,
                      );
                      const factorMilli = BigInt(line.unitFactorMilli ?? 1000);
                      const lineBaseQtyMilli = roundHalfUpDiv(BigInt(line.qtyMilli) * factorMilli, 1000n);
                      const overStock = lineBaseQtyMilli > line.sellableOwnedQty;
                      return (
                        <TableRow key={line.lineKey} data-pos-cart-row={line.productId}>
                          <TableCell className="text-ink-500">{index + 1}</TableCell>
                          <TableCell>
                            <div className="font-medium text-ink">
                              {line.productName}
                              {line.displayName && line.displayName !== line.productName ? (
                                <span className="ml-1.5 font-normal text-ink-500">({line.displayName})</span>
                              ) : null}
                            </div>
                            <div data-table-helper="" className="text-ink-500">
                              {line.unitName} · {text('Stock:', 'স্টক:')} {formatQtyMilli(line.sellableOwnedQty)}
                              {(line.unitFactorMilli ?? 1000) !== 1000 && (
                                <span className="ml-1">
                                  ({formatQtyMilli(lineBaseQtyMilli)} {text('base', 'বেস')})
                                </span>
                              )}
                              {overStock && (
                                <span className="ml-1.5 font-medium text-amber-700">
                                  ({negativePolicy === 'BLOCK' ? text('Exceeds stock', 'স্টক অতিক্রম') : text('Negative stock', 'নেগেটিভ স্টক')})
                                </span>
                              )}
                            </div>
                            {line.blockedReason && (
                              <div
                                data-table-helper=""
                                data-pos-line-blocked={line.productId}
                                className="mt-0.5 font-medium text-rose-700 dark:text-rose-300"
                              >
                                {line.blockedReason === 'PRODUCT_MISSING'
                                  ? text(
                                      'Product missing from catalog — remove line to post.',
                                      'পণ্যটি ক্যাটালগে নেই — বিক্রি করতে সারিটি সরান।',
                                    )
                                  : text(
                                      'Product inactive — remove line to post.',
                                      'পণ্যটি নিষ্ক্রিয় — বিক্রি করতে সারিটি সরান।',
                                    )}
                              </div>
                            )}
                            {line.priceChanged && line.quotedUnitPriceMinor !== undefined && (
                              <div className="mt-1 flex flex-wrap items-center gap-2">
                                <span
                                  data-table-helper=""
                                  className="font-medium text-amber-800 dark:text-amber-300"
                                >
                                  {text('Quoted:', 'কোট:')}{' '}
                                  {formatMinorBdt(line.quotedUnitPriceMinor)} ·{' '}
                                  {text('Current:', 'বর্তমান:')}{' '}
                                  {line.currentUnitPriceMinor !== undefined && line.currentUnitPriceMinor !== null
                                    ? formatMinorBdt(line.currentUnitPriceMinor)
                                    : text('Unavailable', 'পাওয়া যায়নি')}
                                </span>
                                {line.currentUnitPriceMinor !== undefined &&
                                  line.currentUnitPriceMinor !== null && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      data-pos-use-current-price={line.productId}
                                      disabled={line.unitPriceMinor === line.currentUnitPriceMinor}
                                      onClick={() => applyLineCurrentPrice(line.lineKey)}
                                    >
                                      {line.unitPriceMinor === line.currentUnitPriceMinor
                                        ? text('Current Applied', 'বর্তমান দাম প্রযোজ্য')
                                        : text('Use Current Price', 'বর্তমান দাম দিন')}
                                    </Button>
                                  )}
                              </div>
                            )}
                            {(line.compoundConverted ||
                              line.unitFallback ||
                              line.discountClamped ||
                              (line.roundingDeltaMinor && line.roundingDeltaMinor !== 0)) && (
                              <div data-table-helper="" className="mt-0.5 text-ink-500">
                                {line.compoundConverted
                                  ? text(
                                      'Compound quantity converted into base units.',
                                      'কম্পাউন্ড পরিমাণ বেস ইউনিটে রূপান্তরিত হয়েছে।',
                                    )
                                  : line.unitFallback
                                    ? text(
                                        'Retired pack unit converted to base unit.',
                                        'বাতিল প্যাক ইউনিট বেস ইউনিটে রূপান্তরিত হয়েছে।',
                                      )
                                    : null}
                                {line.roundingDeltaMinor ? (
                                  <span className="ml-1">
                                    ({text('Rounding delta:', 'রাউন্ডিং পার্থক্য:')}{' '}
                                    {line.roundingDeltaMinor > 0 ? '+' : '-'}
                                    {formatMinorBdt(Math.abs(line.roundingDeltaMinor))})
                                  </span>
                                ) : null}
                                {line.discountClamped ? (
                                  <span className="ml-1 font-medium text-amber-700 dark:text-amber-300">
                                    ({text('Line discount capped to converted subtotal', 'ছাড় রূপান্তরিত মূল্যে সমন্বিত')})
                                  </span>
                                ) : null}
                              </div>
                            )}
                            {line.tracksSerial && (
                              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  data-pos-pick-serials={line.productId}
                                  onClick={() => openSerialPicker(line.lineKey)}
                                >
                                  {text(
                                    `Select Serials (${line.serialUnitIds.length}/${Math.max(0, Math.floor(lineBaseQtyMilli / 1000))})`,
                                    `সিরিয়াল বাছুন (${line.serialUnitIds.length}/${Math.max(0, Math.floor(lineBaseQtyMilli / 1000))})`,
                                  )}
                                </Button>
                                {line.serialUnitIds.length > 0 && (
                                  <span data-table-helper="" className="text-ink-500">
                                    {line.serialUnitIds.map((id) => line.serialLabels[id] ?? id).join(', ')}
                                  </span>
                                )}
                              </div>
                            )}
                          </TableCell>
                          <TableCell>
                            <Input
                              aria-label={`${line.productName} qty`}
                              value={line.qtyText}
                              onChange={(e) => updateLineQty(line.lineKey, e.target.value)}
                              inputMode="decimal"
                              data-pos-line-qty={line.productId}
                            />
                          </TableCell>
                          <TableCell>
                            <Input
                              aria-label={`${line.productName} unit price`}
                              value={line.priceText}
                              onChange={(e) => updateLinePrice(line.lineKey, e.target.value)}
                              inputMode="decimal"
                              data-pos-line-price={line.productId}
                            />
                          </TableCell>
                          <TableCell>
                            <Input
                              aria-label={`${line.productName} line discount`}
                              value={line.discountText}
                              onChange={(e) => updateLineDiscount(line.lineKey, e.target.value)}
                              inputMode="decimal"
                              placeholder="0"
                            />
                          </TableCell>
                          <TableCell className="text-right font-medium text-ink">
                            {formatMinorBdt(netMinor)}
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              aria-label={text(`Remove ${line.productName}`, `${line.productName} সরান`)}
                              onClick={() => removeLine(line.lineKey)}
                            >
                              <Trash2 className="size-4 text-rose-600" aria-hidden="true" />
                            </Button>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
            </div>
          </div>
        </div>

        {/* Right column: Totals, Split Payments & 48px Complete Sale CTA */}
        <aside className="space-y-4">
          <div className="rounded-xl border border-border bg-card p-4 shadow-card space-y-3">
            <h2 className="text-sm font-semibold text-ink">{text('Checkout & Payment', 'চেকআউট ও পেমেন্ট')}</h2>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label htmlFor="pos-invoice-discount" className="text-xs font-medium text-ink-600">
                  {text('Invoice Discount (৳)', 'বিল ছাড় (৳)')}
                </label>
                <Input
                  id="pos-invoice-discount"
                  value={invoiceDiscountText}
                  onChange={(e) => {
                    resetSaleOpId();
                    setInvoiceDiscountText(e.target.value);
                    const parsed = parseTakaInputToMinor(e.target.value);
                    if (parsed !== null) setInvoiceDiscountMinor(parsed);
                  }}
                  inputMode="decimal"
                  placeholder="0"
                />
              </div>
              <div className="flex flex-col justify-end pb-1">
                <label className="flex items-center justify-between gap-2 text-xs font-medium text-ink-600">
                  <span>{text('Round to ৳1', '৳১ রাউন্ডিং')}</span>
                  <Switch
                    checked={applyRounding}
                    onCheckedChange={(checked) => {
                      resetSaleOpId();
                      setApplyRounding(checked);
                    }}
                  />
                </label>
              </div>
            </div>

            <dl className="space-y-1.5 border-y border-border py-3 text-[13px]">
              <div className="flex justify-between text-ink-600">
                <dt>{text('Items subtotal', 'পণ্যের মোট')}</dt>
                <dd>{formatMinorBdt(totals.itemsTotalMinor)}</dd>
              </div>
              {totals.lineDiscountTotalMinor + totals.invoiceDiscountMinor > 0 && (
                <div className="flex justify-between text-ink-600">
                  <dt>{text('Total discount', 'মোট ছাড়')}</dt>
                  <dd>−{formatMinorBdt(totals.lineDiscountTotalMinor + totals.invoiceDiscountMinor)}</dd>
                </div>
              )}
              {totals.roundingMinor !== 0 && (
                <div className="flex justify-between text-ink-600">
                  <dt>{text('Rounding', 'রাউন্ডিং')}</dt>
                  <dd>{formatMinorBdt(totals.roundingMinor)}</dd>
                </div>
              )}
              <div className="flex justify-between pt-1 text-base font-semibold text-ink">
                <dt>{text('Grand Total', 'সর্বমোট')}</dt>
                <dd data-pos-grand-total="">{formatMinorBdt(totals.grandTotalMinor)}</dd>
              </div>
            </dl>

            {/* Split Payments */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-600">
                  <Wallet className="size-3.5" aria-hidden="true" />
                  {text('Payments', 'পেমেন্ট')}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-pos-exact-pay=""
                    onClick={setExactPayment}
                    disabled={totals.grandTotalMinor <= 0 || !defaultCashAccount}
                  >
                    {text('Exact', 'পুরো')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-pos-add-split=""
                    onClick={addPaymentSplit}
                    disabled={activeMoneyAccounts.length === 0 || payments.length >= 10}
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    {text('Split', 'ভাগ')}
                  </Button>
                </div>
              </div>

              {payments.length === 0 ? (
                <p className="text-[12px] text-ink-500">
                  {selectedPartyId
                    ? text('No immediate payment (full credit / due sale).', 'কোনো তাৎক্ষণিক পেমেন্ট নেই (সম্পূর্ণ বাকি বিক্রি)।')
                    : text('Click Exact or Split to add a payment.', 'পেমেন্ট যোগ করতে পুরো বা ভাগ চাপুন।')}
                </p>
              ) : (
                <div className="space-y-2">
                  {payments.map((row, idx) => (
                    <div key={row.rowKey} className="grid grid-cols-[minmax(0,1fr)_96px_36px] items-center gap-1.5">
                      <AppSelect
                        label={text(`Payment account ${idx + 1}`, `পেমেন্ট অ্যাকাউন্ট ${idx + 1}`)}
                        value={row.accountCode}
                        options={accountOptions}
                        onChange={(val) => updatePaymentRow(row.rowKey, { accountCode: val })}
                      />
                      <Input
                        aria-label={`Payment amount ${idx + 1}`}
                        value={row.amountText}
                        onChange={(e) => updatePaymentRow(row.rowKey, { amountText: e.target.value })}
                        inputMode="decimal"
                        placeholder="0"
                        data-pos-payment-amount={String(idx)}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={text('Remove payment', 'পেমেন্ট সরান')}
                        onClick={() => removePaymentRow(row.rowKey)}
                      >
                        <X className="size-4 text-ink-500" aria-hidden="true" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}

              <div className="space-y-1 rounded-lg bg-muted/40 px-3 py-2 text-[12px]">
                <div className="flex justify-between text-ink-600">
                  <span>{text('Paid', 'পরিশোধিত')}</span>
                  <strong className="font-semibold text-ink">{formatMinorBdt(totalPaidMinor)}</strong>
                </div>
                <div className="flex justify-between text-ink-600">
                  <span>{text('Due', 'বাকি')}</span>
                  <strong className={`font-semibold ${dueMinor > 0 ? 'text-amber-700' : 'text-ink'}`}>
                    {formatMinorBdt(dueMinor)}
                  </strong>
                </div>
                {overpaidMinor > 0 && (
                  <div className="flex items-center justify-between pt-1 text-teal-700">
                    <span>
                      {selectedPartyId && effectiveOverpaymentMode === 'ADVANCE'
                        ? text('Customer Advance', 'ক্রেতা অগ্রিম')
                        : text('Change Returned', 'ফেরত')}
                    </span>
                    <strong className="font-semibold">{formatMinorBdt(overpaidMinor)}</strong>
                  </div>
                )}
              </div>

              {overpaidMinor > 0 && selectedPartyId && (
                <div className="space-y-1">
                  <label className="text-xs font-medium text-ink-600">
                    {text('Overpayment handling', 'অতিরিক্ত টাকার ধরন')}
                  </label>
                  <AppSelect
                    label={text('Overpayment handling', 'অতিরিক্ত টাকার ধরন')}
                    value={effectiveOverpaymentMode}
                    options={
                      changeExceedsCashTendered
                        ? [{ value: 'ADVANCE', label: text('Keep as customer advance (non-cash excess)', 'ক্রেতার অগ্রিম রাখুন') }]
                        : [
                            { value: 'CHANGE', label: text('Return as cash change', 'নগদ ফেরত দিন') },
                            { value: 'ADVANCE', label: text('Keep as customer advance', 'ক্রেতার অগ্রিম রাখুন') },
                          ]
                    }
                    onChange={(v) => {
                      resetSaleOpId();
                      setOverpaymentMode(v === 'ADVANCE' ? 'ADVANCE' : 'CHANGE');
                    }}
                  />
                </div>
              )}

              {selectedPartyId && dueMinor > 0 && (
                <div className="space-y-1">
                  <label htmlFor="pos-due-date" className="text-xs font-medium text-ink-600">
                    {text('Due Date (optional)', 'বাকি পরিশোধের তারিখ (ঐচ্ছিক)')}
                  </label>
                  <Input
                    id="pos-due-date"
                    type="date"
                    value={dueDate}
                    onChange={(e) => {
                      resetSaleOpId();
                      setDueDate(e.target.value);
                    }}
                  />
                </div>
              )}

              <div className="space-y-1">
                <label htmlFor="pos-notes" className="text-xs font-medium text-ink-600">
                  {text('Notes (optional)', 'নোট (ঐচ্ছিক)')}
                </label>
                <Input
                  id="pos-notes"
                  value={notes}
                  maxLength={500}
                  onChange={(e) => {
                    resetSaleOpId();
                    setNotes(e.target.value);
                  }}
                  placeholder={text('Receipt note…', 'রসিদের নোট…')}
                />
              </div>
            </div>

            {submitError && (
              <div
                role="alert"
                data-pos-submit-error=""
                className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] text-rose-700"
              >
                {submitError}
              </div>
            )}

            <Button
              type="button"
              className="w-full gap-2"
              data-erp-workflow-action="complete"
              data-pos-complete-sale=""
              disabled={submitting || quotationLoading || quotationPartyBlocked || lines.length === 0 || cashBlockedBySession}
              onClick={() => void handleCompleteSale()}
            >
              <CheckCircle2 className="size-4" aria-hidden="true" />
              {submitting
                ? text('Posting Sale…', 'বিক্রি পোস্ট হচ্ছে…')
                : text('Complete Sale', 'বিক্রি সম্পন্ন করুন')}
            </Button>
          </div>
        </aside>
      </div>

      {/* Save / Update Sale Draft Dialog */}
      <Dialog open={saveDraftDialogOpen} onOpenChange={setSaveDraftDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {activeDraftId ? text('Update Sale Draft', 'ড্রাফট আপডেট করুন') : text('Save Sale Draft', 'বিক্রি ড্রাফট সংরক্ষণ')}
            </DialogTitle>
            <DialogDescription>
              {text(
                'Drafts are non-posting and do not affect stock, cash, or customer ledgers.',
                'ড্রাফট পোস্ট হয় না এবং স্টক, ক্যাশ বা ক্রেতার খাতায় কোনো প্রভাব ফেলে না।',
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            <label htmlFor="pos-draft-label" className="text-xs font-medium text-ink-600">
              {text('Draft label', 'ড্রাফটের নাম')}
            </label>
            <Input
              id="pos-draft-label"
              value={draftLabel}
              onChange={(e) => {
                draftOpIdRef.current = generateOperationId();
                setDraftLabel(e.target.value);
              }}
              maxLength={80}
              placeholder={text('e.g. Rahim Counter Hold', 'যেমন: রহিম কাউন্টার হোল্ড')}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setSaveDraftDialogOpen(false)}>
              {text('Cancel', 'বাতিল')}
            </Button>
            <Button type="button" data-pos-confirm-save-draft="" disabled={draftBusy} onClick={() => void handleSaveDraft()}>
              {draftBusy ? text('Saving…', 'সংরক্ষণ হচ্ছে…') : text('Save Draft', 'সংরক্ষণ করুন')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Saved Drafts List Dialog */}
      <Dialog open={draftsDialogOpen} onOpenChange={setDraftsDialogOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{text('Saved POS Drafts', 'সংরক্ষিত পিওএস ড্রাফট')}</DialogTitle>
            <DialogDescription>
              {text('Resume a saved cart or delete obsolete drafts.', 'আগের কার্ট চালু করুন অথবা অপ্রয়োজনীয় ড্রাফট মুছুন।')}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-80 space-y-2 overflow-y-auto py-2">
            {drafts.length === 0 ? (
              <p className="py-6 text-center text-[13px] text-ink-500">
                {text('No saved POS drafts.', 'কোনো সংরক্ষিত ড্রাফট নেই।')}
              </p>
            ) : (
              drafts.map((draft) => (
                <div
                  key={draft.id}
                  data-pos-draft-item={draft.id}
                  className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2"
                >
                  <div className="min-w-0">
                    <p className="truncate text-[13px] font-medium text-ink">{draft.label}</p>
                    <p className="text-[11px] text-ink-500">
                      {draft.customerName ?? text('Walk-in', 'ওয়াক-ইন')} · {draft.itemCount}{' '}
                      {text('item(s)', 'পণ্য')} · {formatMinorBdt(draft.grandTotalMinor)}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={draftBusy}
                      data-pos-resume-draft={draft.id}
                      onClick={() => void handleResumeDraft(draft.id)}
                    >
                      {text('Resume', 'চালু করুন')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={draftBusy}
                      aria-label={text('Delete draft', 'ড্রাফট মুছুন')}
                      onClick={() => void handleDeleteDraft(draft.id)}
                    >
                      <Trash2 className="size-4 text-rose-600" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
              ))
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDraftsDialogOpen(false)}>
              {text('Close', 'বন্ধ করুন')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Posted Sale Receipt Confirmation Dialog */}
      <Dialog open={postedSale !== null} onOpenChange={(open) => !open && setPostedSale(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle data-pos-receipt-title="">
              {text('Sale Posted Successfully', 'বিক্রি সফলভাবে সম্পন্ন হয়েছে')}
            </DialogTitle>
            <DialogDescription>
              {postedSale ? `${postedSale.number} · ${postedSale.customerName}` : ''}
            </DialogDescription>
          </DialogHeader>
          {postedSale && (
            <dl className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-[13px]">
              <div className="flex justify-between">
                <dt className="text-ink-600">{text('Invoice #', 'ইনভয়েস #')}</dt>
                <dd className="font-semibold text-ink" data-pos-receipt-number="">{postedSale.number}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-ink-600">{text('Grand Total', 'সর্বমোট')}</dt>
                <dd className="font-semibold text-ink">{formatMinorBdt(postedSale.grandTotalMinor)}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-ink-600">{text('Paid', 'পরিশোধিত')}</dt>
                <dd className="font-medium text-ink">{formatMinorBdt(postedSale.paidMinor)}</dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-ink-600">{text('Due', 'বাকি')}</dt>
                <dd className="font-medium text-ink">{formatMinorBdt(postedSale.dueMinor)}</dd>
              </div>
              {postedSale.changeMinor > 0 && (
                <div className="flex justify-between text-teal-700">
                  <dt>{text('Change', 'ফেরত')}</dt>
                  <dd className="font-medium">{formatMinorBdt(postedSale.changeMinor)}</dd>
                </div>
              )}
              {postedSale.advanceMinor > 0 && (
                <div className="flex justify-between text-teal-700">
                  <dt>{text('Customer Advance', 'ক্রেতা অগ্রিম')}</dt>
                  <dd className="font-medium">{formatMinorBdt(postedSale.advanceMinor)}</dd>
                </div>
              )}
              {postedSale.sourceQuotationId && (
                <div className="flex justify-between gap-2 text-teal-700 dark:text-teal-300">
                  <dt>{text('Converted from', 'মূল কোটেশন')}</dt>
                  <dd className="font-medium">
                    {postedSale.sourceQuotationNumber ?? postedSale.sourceQuotationId}
                  </dd>
                </div>
              )}
            </dl>
          )}
          <DialogFooter>
            {postedSale && postedSale.sourceQuotationId && canSeeQuotations && (
              <Button
                type="button"
                variant="outline"
                data-pos-receipt-source-quotation=""
                onClick={() => {
                  const qId = postedSale.sourceQuotationId;
                  setPostedSale(null);
                  if (qId) {
                    navigate(`/app/quotations?quote=${encodeURIComponent(qId)}`);
                  }
                }}
              >
                {text(
                  `View ${postedSale.sourceQuotationNumber ?? 'Quotation'}`,
                  `${postedSale.sourceQuotationNumber ?? 'কোটেশন'} দেখুন`,
                )}
              </Button>
            )}
            {postedSale && canSeeSales && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  const id = postedSale.id;
                  setPostedSale(null);
                  navigate(`/app/sales?invoice=${id}`);
                }}
              >
                {text('View Invoice', 'ইনভয়েস দেখুন')}
              </Button>
            )}
            <Button type="button" data-pos-receipt-close="" onClick={() => setPostedSale(null)}>
              {text('New Sale', 'নতুন বিক্রি')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===================== AVAILABLE SERIALS PICKER DIALOG ===================== */}
      <Dialog
        open={Boolean(serialPickerLineKey)}
        onOpenChange={(open) => {
          if (!open) setSerialPickerLineKey(null);
        }}
      >
        <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto" data-pos-serial-picker-dialog="">
          <DialogHeader>
            <DialogTitle>
              {serialPickerTargetLine
                ? text(
                    `Select Serials · ${serialPickerTargetLine.productName}`,
                    `সিরিয়াল বাছুন · ${serialPickerTargetLine.productName}`,
                  )
                : text('Select Serial Numbers', 'সিরিয়াল নম্বর বাছুন')}
            </DialogTitle>
            <DialogDescription>
              {serialPickerTargetLine
                ? (() => {
                    const parsedQ = parseQtyInputToMilli(serialPickerTargetLine.qtyText) ?? serialPickerTargetLine.qtyMilli;
                    const factor = BigInt(serialPickerTargetLine.unitFactorMilli ?? 1000);
                    const reqCount = Math.max(0, Math.floor(roundHalfUpDiv(BigInt(parsedQ) * factor, 1000n) / 1000));
                    return text(
                      `Selected ${serialPickerTargetLine.serialUnitIds.length} of ${reqCount} required serial number(s).`,
                      `${reqCount}টি প্রয়োজনীয় সিরিয়ালের মধ্যে ${serialPickerTargetLine.serialUnitIds.length}টি নির্বাচিত হয়েছে।`,
                    );
                  })()
                : null}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 text-[13px]">
            <Input
              data-pos-serial-search=""
              value={serialPickerSearch}
              onChange={(e) => setSerialPickerSearch(e.target.value)}
              placeholder={text('Search serial number…', 'সিরিয়াল নম্বর খুঁজুন…')}
              aria-label={text('Search serial number', 'সিরিয়াল নম্বর খুঁজুন')}
            />

            {serialPickerLoading ? (
              <div className="py-4 text-center text-[13px] text-ink-500">
                {text('Loading available serials…', 'উপলব্ধ সিরিয়াল লোড হচ্ছে…')}
              </div>
            ) : serialPickerError ? (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[12.5px] text-rose-800 dark:border-rose-800/60 dark:bg-rose-950/30 dark:text-rose-200">
                {serialPickerError}
              </div>
            ) : serialPickerItems.length === 0 ? (
              <div className="rounded-lg border border-border p-4 text-center text-[13px] text-ink-500">
                {text('No available serial units found for this product.', 'এই পণ্যের কোনো উপলব্ধ সিরিয়াল পাওয়া যায়নি।')}
              </div>
            ) : serialPickerTargetLine ? (
              <div className="flex flex-wrap gap-2">
                {serialPickerItems.map((unit) => {
                  const isSelected = serialPickerTargetLine.serialUnitIds.includes(unit.id);
                  const usedElsewhere = lines.some(
                    (l) => l.lineKey !== serialPickerTargetLine.lineKey && l.serialUnitIds.includes(unit.id),
                  );
                  const parsedQ = parseQtyInputToMilli(serialPickerTargetLine.qtyText) ?? serialPickerTargetLine.qtyMilli;
                  const factor = BigInt(serialPickerTargetLine.unitFactorMilli ?? 1000);
                  const reqCount = Math.max(0, Math.floor(roundHalfUpDiv(BigInt(parsedQ) * factor, 1000n) / 1000));
                  const limitReached = !isSelected && serialPickerTargetLine.serialUnitIds.length >= reqCount;
                  return (
                    <Button
                      key={unit.id}
                      type="button"
                      size="sm"
                      variant={isSelected ? 'default' : 'outline'}
                      data-pos-serial-option={unit.id}
                      disabled={usedElsewhere || limitReached}
                      onClick={() => togglePickerSerial(serialPickerTargetLine.lineKey, unit, reqCount)}
                    >
                      {unit.serialNo}
                    </Button>
                  );
                })}
              </div>
            ) : null}
          </div>

          <DialogFooter>
            <Button
              type="button"
              data-pos-serial-done=""
              onClick={() => setSerialPickerLineKey(null)}
            >
              {text('Done', 'সম্পন্ন')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
