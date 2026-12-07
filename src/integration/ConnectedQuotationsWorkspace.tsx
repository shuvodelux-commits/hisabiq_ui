import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  Copy,
  FileText,
  Lock,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  Search,
  Send,
  ShoppingCart,
  Trash2,
  X,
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
import { ActionMenuItem } from '../components/layout/ActionMenu';
import { SalesWideToolbar } from '../components/sales/SalesWideToolbar';
import {
  SalesMobileMore,
  SalesMobileRecord,
  SalesMobileSummary,
  SalesMobileToolbar,
} from '../components/sales/SalesMobileLayout';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useUiCopy } from '../i18n/useUiCopy';
import { quotationLabel } from '../i18n/quotationCopy';
import { addDays, businessToday } from '../utils/dateRange';
import { useSession } from './SessionProvider.tsx';
import { ApiError } from './errors.ts';
import { generateOperationId } from './operation.ts';
import { formatMinorBdt } from './money-writes.ts';
import { readPosCustomers, readPosProducts } from './sales.ts';
import type { ServerCustomerDirectoryEntry, ServerPosProduct } from './saleMapping.ts';
import {
  formatMinorToTakaInput,
  formatQtyMilli,
  parseQtyInputToMilli,
  parseTakaInputToMinor,
} from './sales-writes.ts';
import { readCatalog, type ServerUnit } from './catalog.ts';
import {
  createRichProduct,
  readRichProduct,
  type ServerProductUnitProfile,
  type ServerRichProduct,
} from './product-rich-import.ts';
import {
  canConvertQuotationToPos,
  canManageQuotations,
  canViewCatalogUnitProfiles,
  canViewQuotationCustomerPhone,
  canViewQuotations,
  computeQuotationLinePreview,
  computeQuotationTotalsPreview,
  createQuotation,
  deleteQuotationDraft,
  duplicateQuotation,
  readQuotationDetail,
  readQuotations,
  transitionQuotationStatus,
  updateQuotation,
  type QuotationLineWriteInput,
  type ServerQuotationDetail,
  type ServerQuotationDisplayStatus,
  type ServerQuotationListItem,
  type ServerQuotationStatusFilter,
  type ServerQuotationSummary,
  type ServerQuotationTransitionTarget,
} from './quotations.ts';

const EMPTY_PERMISSIONS: readonly string[] = [];
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

const STATUS_FILTERS: readonly ServerQuotationStatusFilter[] = [
  'ALL',
  'DRAFT',
  'SENT',
  'ACCEPTED',
  'CONVERTED',
  'DECLINED',
  'EXPIRED',
];

const STATUS_TONE: Record<ServerQuotationDisplayStatus, StatusTone> = {
  DRAFT: 'neutral',
  SENT: 'info',
  ACCEPTED: 'success',
  CONVERTED: 'teal',
  DECLINED: 'danger',
  EXPIRED: 'warning',
};

const STATUS_LABELS: Record<ServerQuotationStatusFilter, { en: string; bn: string }> = {
  ALL: { en: 'All', bn: 'সব' },
  DRAFT: { en: 'Draft', bn: 'খসড়া' },
  SENT: { en: 'Sent', bn: 'পাঠানো' },
  ACCEPTED: { en: 'Accepted', bn: 'গৃহীত' },
  CONVERTED: { en: 'Converted', bn: 'বিক্রিতে রূপান্তরিত' },
  DECLINED: { en: 'Declined', bn: 'বাতিল' },
  EXPIRED: { en: 'Expired', bn: 'মেয়াদ শেষ' },
};

interface DraftLineUnitOption {
  unitId: string;
  unitName: string;
  conversionToBaseMilli: number;
  sellingPriceMinor: number;
}

interface QuotationEditorLine {
  lineKey: string;
  productId: string;
  productName: string;
  unitId: string | null;
  unitName: string;
  baseUnitName: string;
  unitFactorMilli: number;
  qtyText: string;
  secondaryQtyText: string;
  priceText: string;
  discountText: string;
  displayName: string;
  unitOptions: DraftLineUnitOption[];
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.message) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function formatLineQuantityDisplay(
  qtyMilli: number,
  secondaryQtyMilli: number,
  unitName: string,
  baseUnitName?: string,
): string {
  const primary = `${formatQtyMilli(qtyMilli)} ${unitName}`;
  if (secondaryQtyMilli > 0) {
    return `${primary} + ${formatQtyMilli(secondaryQtyMilli)} ${baseUnitName ?? 'Pcs'}`;
  }
  return primary;
}

export function ConnectedQuotationsWorkspace() {
  const { snapshot } = useSession();
  const { language, showHelper, text } = useUiCopy();
  const ql = useCallback((label: string) => quotationLabel(language, label), [language]);
  const isMobile = useMediaQuery('(max-width: 767px)');
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const isAuth = snapshot.status === 'authenticated';
  const identityKey = isAuth ? `${snapshot.tenantId}:${snapshot.userId}:${snapshot.epoch}` : '';
  const permissions = isAuth ? snapshot.permissions : EMPTY_PERMISSIONS;
  const businessName = isAuth ? snapshot.businessName : 'HisabIQ';
  const tokenRef = useRef(isAuth ? snapshot.accessToken : '');
  tokenRef.current = isAuth ? snapshot.accessToken : '';
  const identityRef = useRef(identityKey);
  identityRef.current = identityKey;
  const textRef = useRef(text);
  textRef.current = text;

  const canView = canViewQuotations(permissions);
  const canManage = canManageQuotations(permissions);
  const canConvert = canConvertQuotationToPos(permissions);
  const canViewPhone = canViewQuotationCustomerPhone(permissions);
  const canViewUnits = canViewCatalogUnitProfiles(permissions);
  const canManageCatalog = permissions.includes('catalog.product.manage');

  // List & filter state
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<ServerQuotationStatusFilter>('ALL');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [items, setItems] = useState<ServerQuotationListItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [summary, setSummary] = useState<ServerQuotationSummary>({
    totalCount: 0,
    openCount: 0,
    acceptedCount: 0,
    convertedCount: 0,
    quotedValueMinor: 0,
  });
  const [listLoading, setListLoading] = useState(false);

  // Detail modal state
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detail, setDetail] = useState<ServerQuotationDetail | null>(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Delete draft confirmation dialog state
  const [deleteTarget, setDeleteTarget] = useState<ServerQuotationDetail | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // Editor modal state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingQuote, setEditingQuote] = useState<ServerQuotationDetail | null>(null);
  const [editorPartyId, setEditorPartyId] = useState('');
  const [editorCustomerName, setEditorCustomerName] = useState('');
  const [editorCustomerPhone, setEditorCustomerPhone] = useState('');
  const [editorBusinessDate, setEditorBusinessDate] = useState(() => businessToday());
  const [editorValidUntil, setEditorValidUntil] = useState(() => addDays(businessToday(), 7));
  const [editorDiscountText, setEditorDiscountText] = useState('');
  const [editorNote, setEditorNote] = useState('');
  const [editorLines, setEditorLines] = useState<QuotationEditorLine[]>([]);
  const [editorSaving, setEditorSaving] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);

  // Searchable customer combobox & product combobox state
  const [customers, setCustomers] = useState<ServerCustomerDirectoryEntry[]>([]);
  const [customerQuery, setCustomerQuery] = useState('');
  const [customerDropdownOpen, setCustomerDropdownOpen] = useState(false);
  const [customerHighlightedIdx, setCustomerHighlightedIdx] = useState(0);
  const [customersLoading, setCustomersLoading] = useState(false);
  const customerComboboxRef = useRef<HTMLDivElement>(null);

  const [productQuery, setProductQuery] = useState('');
  const [productOptions, setProductOptions] = useState<ServerPosProduct[]>([]);
  const [productsLoading, setProductsLoading] = useState(false);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const comboboxRef = useRef<HTMLDivElement>(null);
  const suppressNextFocusOpenRef = useRef(false);
  const suppressNextCustomerFocusRef = useRef(false);
  const customerInputRef = useRef<HTMLInputElement>(null);
  const pendingFocusLineKeyRef = useRef<string | null>(null);

  // Quick Add Product inline modal state
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [quickAddName, setQuickAddName] = useState('');
  const [quickAddUnitId, setQuickAddUnitId] = useState('');
  const [quickAddSellingText, setQuickAddSellingText] = useState('');
  const [quickAddPurchaseText, setQuickAddPurchaseText] = useState('');
  const [quickAddBusy, setQuickAddBusy] = useState(false);
  const [quickAddError, setQuickAddError] = useState<string | null>(null);
  const [catalogUnits, setCatalogUnits] = useState<ServerUnit[]>([]);
  const quickAddOpIdRef = useRef<string>(generateOperationId());

  // Idempotency keys & async generation guards
  const createOpIdRef = useRef<string>(generateOperationId());
  const duplicateOpIdRef = useRef<string>(generateOperationId());
  const listGenRef = useRef(0);
  const detailGenRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const productsGenRef = useRef(0);
  const customersGenRef = useRef(0);
  const richAbortMapRef = useRef<Map<string, AbortController>>(new Map());
  const richProductCacheRef = useRef<Map<string, ServerRichProduct>>(new Map());

  const resetCreateOpId = useCallback(() => {
    createOpIdRef.current = generateOperationId();
  }, []);

  // Reset ALL tenant/user-scoped state and abort in-flight operations on identity change
  useEffect(() => {
    listGenRef.current += 1;
    detailGenRef.current += 1;
    productsGenRef.current += 1;
    customersGenRef.current += 1;
    detailAbortRef.current?.abort();
    for (const c of richAbortMapRef.current.values()) c.abort();
    richAbortMapRef.current.clear();
    richProductCacheRef.current.clear();

    setSearch('');
    setStatusFilter('ALL');
    setFromDate('');
    setToDate('');
    setItems([]);
    setNextCursor(null);
    setSummary({
      totalCount: 0,
      openCount: 0,
      acceptedCount: 0,
      convertedCount: 0,
      quotedValueMinor: 0,
    });
    setListLoading(false);

    setDetailOpen(false);
    setDetailLoading(false);
    setDetail(null);
    setDetailBusy(false);
    setDetailError(null);

    setDeleteTarget(null);
    setDeleteBusy(false);
    setDeleteError(null);

    setEditorOpen(false);
    setEditingQuote(null);
    setEditorPartyId('');
    setEditorCustomerName('');
    setEditorCustomerPhone('');
    setEditorBusinessDate(businessToday());
    setEditorValidUntil(addDays(businessToday(), 7));
    setEditorDiscountText('');
    setEditorNote('');
    setEditorLines([]);
    setEditorSaving(false);
    setEditorError(null);

    setCustomers([]);
    setCustomerQuery('');
    setCustomerDropdownOpen(false);
    setCustomerHighlightedIdx(0);
    setCustomersLoading(false);

    setProductQuery('');
    setProductOptions([]);
    setProductsLoading(false);
    setDropdownOpen(false);
    setHighlightedIdx(0);
    pendingFocusLineKeyRef.current = null;

    setQuickAddOpen(false);
    setQuickAddName('');
    setQuickAddUnitId('');
    setQuickAddSellingText('');
    setQuickAddPurchaseText('');
    setQuickAddBusy(false);
    setQuickAddError(null);
    setCatalogUnits([]);

    createOpIdRef.current = generateOperationId();
    duplicateOpIdRef.current = generateOperationId();
    quickAddOpIdRef.current = generateOperationId();
  }, [identityKey]);

  // Abort pending rich-product unit fetches when editor closes
  useEffect(() => {
    if (editorOpen) return;
    for (const c of richAbortMapRef.current.values()) c.abort();
    richAbortMapRef.current.clear();
  }, [editorOpen]);

  // Outside click closes product and customer comboboxes
  useEffect(() => {
    function handleOutside(event: MouseEvent) {
      const target = event.target as Node;
      if (comboboxRef.current && !comboboxRef.current.contains(target)) {
        setDropdownOpen(false);
      }
      if (customerComboboxRef.current && !customerComboboxRef.current.contains(target)) {
        setCustomerDropdownOpen(false);
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  // Advance focus to newly added line's qty input (Transaction Cart Contract)
  useEffect(() => {
    const targetKey = pendingFocusLineKeyRef.current;
    if (!targetKey) return;
    if (!editorLines.some((l) => l.lineKey === targetKey)) {
      pendingFocusLineKeyRef.current = null;
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      const qtyInput = document.querySelector<HTMLInputElement>(
        `[data-quotation-line-qty-key="${targetKey}"]`,
      );
      if (qtyInput) {
        pendingFocusLineKeyRef.current = null;
        qtyInput.focus();
        qtyInput.select();
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [editorLines]);

  // Keep highlighted option scrolled into view
  useEffect(() => {
    if (!dropdownOpen || !productOptions[highlightedIdx]) return;
    const el = document.getElementById(`quotation-product-option-${productOptions[highlightedIdx].id}`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [dropdownOpen, highlightedIdx, productOptions]);

  const loadList = useCallback(
    async (cursor?: string, signal?: AbortSignal) => {
      if (!isAuth || !canView) return;
      if (fromDate && toDate && fromDate > toDate) {
        toast.error(textRef.current('From date cannot be after To date', 'শুরুর তারিখ শেষ তারিখের পর হতে পারবে না'));
        return;
      }
      const expectedId = identityRef.current;
      const gen = ++listGenRef.current;
      setListLoading(true);
      try {
        const res = await readQuotations(
          tokenRef.current,
          {
            ...(search.trim() ? { search: search.trim() } : {}),
            status: statusFilter,
            ...(fromDate ? { fromDate } : {}),
            ...(toDate ? { toDate } : {}),
            ...(cursor ? { cursor } : {}),
            limit: 25,
          },
          signal,
        );
        if (identityRef.current !== expectedId || listGenRef.current !== gen || signal?.aborted) return;
        setItems((prev) => (cursor ? [...prev, ...res.items] : res.items));
        setNextCursor(res.nextCursor);
        setSummary(res.summary);
      } catch (err) {
        if (signal?.aborted || identityRef.current !== expectedId || listGenRef.current !== gen) return;
        toast.error(errorMessage(err, textRef.current('Could not load quotations', 'কোটেশন লোড করা যায়নি')));
      } finally {
        if (identityRef.current === expectedId && listGenRef.current === gen) {
          setListLoading(false);
        }
      }
    },
    [isAuth, canView, search, statusFilter, fromDate, toDate],
  );

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void loadList(undefined, controller.signal);
    }, 120);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [identityKey, loadList]);

  const openDetail = useCallback(
    async (quotationId: string) => {
      if (!isAuth || !canView || !ULID_RE.test(quotationId)) return;
      detailAbortRef.current?.abort();
      const controller = new AbortController();
      detailAbortRef.current = controller;
      const expectedId = identityRef.current;
      const gen = ++detailGenRef.current;

      setDetailOpen(true);
      setDetailLoading(true);
      setDetailError(null);
      setDetail(null);
      duplicateOpIdRef.current = generateOperationId();

      try {
        const loaded = await readQuotationDetail(tokenRef.current, quotationId, controller.signal);
        if (identityRef.current !== expectedId || detailGenRef.current !== gen || controller.signal.aborted) return;
        setDetail(loaded);
      } catch (err) {
        if (controller.signal.aborted || identityRef.current !== expectedId || detailGenRef.current !== gen) return;
        setDetailOpen(false);
        toast.error(errorMessage(err, textRef.current('Could not load quotation details', 'কোটেশনের বিস্তারিত লোড করা যায়নি')));
      } finally {
        if (identityRef.current === expectedId && detailGenRef.current === gen) {
          setDetailLoading(false);
        }
      }
    },
    [isAuth, canView],
  );

  // Deep-link support (?quote=<ulid> from Global Search / Recycle Bin / Sales)
  const deepLinkedQuoteId = searchParams.get('quote');
  useEffect(() => {
    if (!deepLinkedQuoteId || !isAuth || !canView) return;
    if (ULID_RE.test(deepLinkedQuoteId)) {
      void openDetail(deepLinkedQuoteId);
    } else {
      toast.error(textRef.current('Invalid quotation reference in URL.', 'ইউআরএলে কোটেশনের আইডি সঠিক নয়।'));
    }
    const next = new URLSearchParams(searchParams);
    next.delete('quote');
    setSearchParams(next, { replace: true });
  }, [deepLinkedQuoteId, isAuth, canView, openDetail, searchParams, setSearchParams]);

  // Searchable customer directory loader while editor is open (if party.customer.view is granted)
  const loadEditorCustomers = useCallback(
    async (queryText: string, signal?: AbortSignal) => {
      if (!isAuth || !canManage || !canViewPhone) return;
      const expectedId = identityRef.current;
      const gen = ++customersGenRef.current;
      setCustomersLoading(true);
      try {
        const res = await readPosCustomers(
          tokenRef.current,
          {
            ...(queryText.trim() ? { search: queryText.trim() } : {}),
            limit: 30,
          },
          signal,
        );
        if (identityRef.current !== expectedId || customersGenRef.current !== gen || signal?.aborted) return;
        setCustomers(res.data);
        setCustomerHighlightedIdx(0);
      } catch {
        // Non-fatal: walk-in name entry still works
      } finally {
        if (identityRef.current === expectedId && customersGenRef.current === gen) {
          setCustomersLoading(false);
        }
      }
    },
    [isAuth, canManage, canViewPhone],
  );

  useEffect(() => {
    if (!editorOpen || !canViewPhone) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void loadEditorCustomers(customerQuery, controller.signal);
    }, 120);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [editorOpen, canViewPhone, customerQuery, loadEditorCustomers]);

  // Load searchable products while editor is open
  const loadEditorProducts = useCallback(
    async (queryText: string, customerPartyId: string, signal?: AbortSignal) => {
      if (!isAuth || !canManage || !canView) return;
      const expectedId = identityRef.current;
      const gen = ++productsGenRef.current;
      setProductsLoading(true);
      try {
        const res = await readPosProducts(
          tokenRef.current,
          {
            ...(queryText.trim() ? { search: queryText.trim() } : {}),
            ...(customerPartyId ? { customerPartyId } : {}),
            limit: 30,
          },
          signal,
        );
        if (identityRef.current !== expectedId || productsGenRef.current !== gen || signal?.aborted) return;
        setProductOptions(res.items);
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
    [isAuth, canManage, canView],
  );

  useEffect(() => {
    if (!editorOpen) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void loadEditorProducts(productQuery, editorPartyId, controller.signal);
    }, 120);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [editorOpen, productQuery, editorPartyId, loadEditorProducts]);

  // Lazily hydrate product unit profiles (multi-unit + compound Box+Piece entry)
  const hydrateLineUnitProfiles = useCallback(
    async (productId: string) => {
      if (!isAuth || !canViewUnits) return;
      const expectedId = identityRef.current;
      let rich = richProductCacheRef.current.get(productId);
      if (!rich) {
        richAbortMapRef.current.get(productId)?.abort();
        const controller = new AbortController();
        richAbortMapRef.current.set(productId, controller);
        try {
          const res = await readRichProduct(tokenRef.current, productId, controller.signal);
          if (identityRef.current !== expectedId || controller.signal.aborted) return;
          rich = res.data;
          richProductCacheRef.current.set(productId, rich);
        } catch {
          return;
        } finally {
          if (richAbortMapRef.current.get(productId) === controller) {
            richAbortMapRef.current.delete(productId);
          }
        }
      }
      if (!rich || identityRef.current !== expectedId) return;
      const options: DraftLineUnitOption[] = rich.unitProfiles.map((up: ServerProductUnitProfile) => ({
        unitId: up.unitId,
        unitName: up.unitName,
        conversionToBaseMilli: up.conversionToBaseMilli,
        sellingPriceMinor: up.sellingPriceMinor,
      }));
      const baseUnitName = rich.baseUnitName;
      const baseUnitId = rich.baseUnitId;
      setEditorLines((prev) =>
        prev.map((line) => {
          if (line.productId !== productId) return line;
          const resolvedOptions =
            options.length > 0
              ? options
              : [
                  {
                    unitId: baseUnitId,
                    unitName: baseUnitName,
                    conversionToBaseMilli: 1000,
                    sellingPriceMinor: rich.sellingPriceMinor,
                  },
                ];
          const finalOptions =
            line.unitId && !resolvedOptions.some((o) => o.unitId === line.unitId)
              ? [
                  {
                    unitId: line.unitId,
                    unitName: `${line.unitName} (${textRef.current('retired', 'বাতিল')})`,
                    conversionToBaseMilli: line.unitFactorMilli,
                    sellingPriceMinor: parseTakaInputToMinor(line.priceText) ?? rich.sellingPriceMinor,
                  },
                  ...resolvedOptions,
                ]
              : resolvedOptions;
          const matchedOption = line.unitId
            ? finalOptions.find((o) => o.unitId === line.unitId)
            : finalOptions.find((o) => o.unitId === baseUnitId);
          return {
            ...line,
            unitId: line.unitId ?? baseUnitId,
            baseUnitName,
            unitOptions: finalOptions,
            unitFactorMilli: matchedOption ? matchedOption.conversionToBaseMilli : line.unitFactorMilli,
          };
        }),
      );
    },
    [isAuth, canViewUnits],
  );

  const openNewQuotationEditor = () => {
    for (const c of richAbortMapRef.current.values()) c.abort();
    richAbortMapRef.current.clear();
    richProductCacheRef.current.clear();
    const today = businessToday();
    setEditingQuote(null);
    setEditorPartyId('');
    setEditorCustomerName('');
    setEditorCustomerPhone('');
    setCustomerQuery('');
    setCustomerDropdownOpen(false);
    setEditorBusinessDate(today);
    setEditorValidUntil(addDays(today, 7));
    setEditorDiscountText('');
    setEditorNote('');
    setEditorLines([]);
    setProductQuery('');
    setDropdownOpen(false);
    setEditorError(null);
    resetCreateOpId();
    setEditorOpen(true);
  };

  const openRevisionEditor = (source: ServerQuotationDetail) => {
    for (const c of richAbortMapRef.current.values()) c.abort();
    richAbortMapRef.current.clear();
    richProductCacheRef.current.clear();
    setDetailOpen(false);
    setEditingQuote(source);
    setEditorPartyId(source.partyId ?? '');
    setEditorCustomerName(source.customerName);
    setEditorCustomerPhone(canViewPhone ? (source.customerPhone ?? '') : '');
    setCustomerQuery(source.partyId ? source.customerName : '');
    setCustomerDropdownOpen(false);
    setEditorBusinessDate(source.businessDate);
    setEditorValidUntil(source.validUntil);
    setEditorDiscountText(source.discountMinor > 0 ? formatMinorToTakaInput(source.discountMinor) : '');
    setEditorNote(source.note ?? '');
    setEditorLines(
      source.lines.map((l) => ({
        lineKey: generateOperationId(),
        productId: l.productId,
        productName: l.productName,
        unitId: l.unitId,
        unitName: l.unitName,
        baseUnitName: l.unitFactorMilli > 1000 ? '' : l.unitName,
        unitFactorMilli: l.unitFactorMilli,
        qtyText: formatQtyMilli(l.qtyMilli),
        secondaryQtyText: l.secondaryQtyMilli > 0 ? formatQtyMilli(l.secondaryQtyMilli) : '',
        priceText: formatMinorToTakaInput(l.unitPriceMinor),
        discountText: l.lineDiscountMinor > 0 ? formatMinorToTakaInput(l.lineDiscountMinor) : '',
        displayName: l.displayName ?? '',
        unitOptions: l.unitId
          ? [
              {
                unitId: l.unitId,
                unitName: l.unitName,
                conversionToBaseMilli: l.unitFactorMilli,
                sellingPriceMinor: l.unitPriceMinor,
              },
            ]
          : [],
      })),
    );
    setProductQuery('');
    setDropdownOpen(false);
    setEditorError(null);
    setEditorOpen(true);

    const uniqueProductIds = Array.from(new Set(source.lines.map((l) => l.productId)));
    for (const pid of uniqueProductIds) {
      void hydrateLineUnitProfiles(pid);
    }
  };

  const selectCustomerFromSearch = (cust: ServerCustomerDirectoryEntry | null) => {
    resetCreateOpId();
    suppressNextCustomerFocusRef.current = true;
    setCustomerDropdownOpen(false);
    if (cust) {
      setEditorPartyId(cust.id);
      setEditorCustomerName(cust.name);
      setCustomerQuery(cust.name);
      setEditorCustomerPhone(canViewPhone ? (cust.phone ?? '') : '');
    } else {
      setEditorPartyId('');
      setCustomerQuery('');
    }
    queueMicrotask(() => {
      suppressNextCustomerFocusRef.current = false;
    });
  };

  const handleCustomerSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setCustomerDropdownOpen(true);
      setCustomerHighlightedIdx((idx) => (customers.length ? (idx + 1) % customers.length : 0));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setCustomerDropdownOpen(true);
      setCustomerHighlightedIdx((idx) =>
        customers.length ? (idx - 1 + customers.length) % customers.length : 0,
      );
    } else if (event.key === 'Enter') {
      if (event.nativeEvent.isComposing) return;
      if (customerDropdownOpen && customers[customerHighlightedIdx]) {
        event.preventDefault();
        selectCustomerFromSearch(customers[customerHighlightedIdx]);
      }
    } else if (event.key === 'Escape') {
      setCustomerDropdownOpen(false);
    }
  };

  const addProductToDraft = (product: ServerPosProduct) => {
    resetCreateOpId();
    setEditorError(null);
    const cached = richProductCacheRef.current.get(product.id);
    const defaultPriceMinor = product.groupPriceMinor ?? product.sellingPriceMinor;
    const cachedOptions: DraftLineUnitOption[] = cached
      ? cached.unitProfiles.map((up) => ({
          unitId: up.unitId,
          unitName: up.unitName,
          conversionToBaseMilli: up.conversionToBaseMilli,
          sellingPriceMinor: up.sellingPriceMinor,
        }))
      : [];

    const lineKey = generateOperationId();
    pendingFocusLineKeyRef.current = lineKey;
    setEditorLines((prev) => [
      ...prev,
      {
        lineKey,
        productId: product.id,
        productName: product.name,
        unitId: cached ? cached.baseUnitId : null,
        unitName: cached ? cached.baseUnitName : product.unitName,
        baseUnitName: cached ? cached.baseUnitName : product.unitName,
        unitFactorMilli: 1000,
        qtyText: '1',
        secondaryQtyText: '',
        priceText: formatMinorToTakaInput(defaultPriceMinor),
        discountText: '',
        displayName: '',
        unitOptions: cachedOptions,
      },
    ]);

    if (!cached) {
      void hydrateLineUnitProfiles(product.id);
    }

    suppressNextFocusOpenRef.current = true;
    setProductQuery('');
    setDropdownOpen(false);
    queueMicrotask(() => {
      suppressNextFocusOpenRef.current = false;
    });
  };

  const openQuickAddProduct = async () => {
    if (!canManageCatalog) return;
    setQuickAddName(productQuery.trim());
    setQuickAddSellingText('');
    setQuickAddPurchaseText('');
    setQuickAddError(null);
    quickAddOpIdRef.current = generateOperationId();
    setDropdownOpen(false);
    setQuickAddOpen(true);

    if (catalogUnits.length === 0 && tokenRef.current) {
      const expectedId = identityRef.current;
      try {
        const cat = await readCatalog(tokenRef.current);
        if (identityRef.current !== expectedId) return;
        setCatalogUnits(cat.data.units);
        if (cat.data.units[0]) {
          setQuickAddUnitId(cat.data.units[0].id);
        }
      } catch (err) {
        if (identityRef.current !== expectedId) return;
        setQuickAddError(
          errorMessage(err, text('Could not load catalog units. Verify permissions and retry.', 'একক তালিকা লোড করা যায়নি।')),
        );
      }
    } else if (!quickAddUnitId && catalogUnits[0]) {
      setQuickAddUnitId(catalogUnits[0].id);
    }
  };

  const handleQuickAddSave = async () => {
    setQuickAddError(null);
    const trimmedName = quickAddName.trim();
    if (!trimmedName) {
      setQuickAddError(text('Product name is required.', 'পণ্যের নাম লিখুন।'));
      return;
    }
    if (!quickAddUnitId || !ULID_RE.test(quickAddUnitId)) {
      setQuickAddError(text('Select a base unit.', 'একটি মূল একক বাছুন।'));
      return;
    }
    if (!quickAddSellingText.trim()) {
      setQuickAddError(text('Enter selling price.', 'বিক্রয় মূল্য লিখুন।'));
      return;
    }
    const sellingMinor = parseTakaInputToMinor(quickAddSellingText);
    if (sellingMinor === null || sellingMinor < 0) {
      setQuickAddError(text('Enter a valid selling price.', 'সঠিক বিক্রয় মূল্য লিখুন।'));
      return;
    }
    const purchaseMinor = quickAddPurchaseText.trim() ? parseTakaInputToMinor(quickAddPurchaseText) : 0;
    if (purchaseMinor === null || purchaseMinor < 0) {
      setQuickAddError(text('Enter a valid purchase price.', 'সঠিক ক্রয় মূল্য লিখুন।'));
      return;
    }

    const expectedId = identityRef.current;
    setQuickAddBusy(true);
    try {
      const created = await createRichProduct(
        tokenRef.current,
        quickAddOpIdRef.current,
        {
          name: trimmedName,
          nameBn: null,
          productType: 'STANDARD',
          baseUnitId: quickAddUnitId,
          purchasePriceMinor: purchaseMinor,
          sellingPriceMinor: sellingMinor,
          minStockQty: 0,
          brandId: null,
          categoryId: null,
          sku: null,
          barcode: null,
          description: null,
          defaultDiscountType: null,
          defaultDiscountValue: null,
          offerEnabled: false,
          offerPriceMinor: null,
          offerStartDate: null,
          offerEndDate: null,
          tracksExpiry: false,
          tracksSerial: false,
          conversionUnitId: null,
          conversionFactorQty: null,
          usualSupplierId: null,
          minOrderQty: null,
          warrantyMonths: null,
          supplierWarrantyMonths: null,
          unitProfiles: [
            {
              unitId: quickAddUnitId,
              level: 0,
              conversionToBaseMilli: 1000,
              sellingPriceMinor: sellingMinor,
              purchasePriceMinor: purchaseMinor,
              barcode: null,
              isDefaultSale: true,
              isDefaultPurchase: true,
            },
          ],
        },
      );
      if (identityRef.current !== expectedId) return;
      const p = created.data;
      richProductCacheRef.current.set(p.id, p);
      quickAddOpIdRef.current = generateOperationId();
      setQuickAddOpen(false);
      toast.success(text(`Product "${p.name}" added`, `পণ্য "${p.name}" যোগ হয়েছে`));

      const lineKey = generateOperationId();
      pendingFocusLineKeyRef.current = lineKey;
      resetCreateOpId();
      setEditorLines((prev) => [
        ...prev,
        {
          lineKey,
          productId: p.id,
          productName: p.name,
          unitId: p.baseUnitId,
          unitName: p.baseUnitName,
          baseUnitName: p.baseUnitName,
          unitFactorMilli: 1000,
          qtyText: '1',
          secondaryQtyText: '',
          priceText: formatMinorToTakaInput(p.sellingPriceMinor),
          discountText: '',
          displayName: '',
          unitOptions: p.unitProfiles.map((up) => ({
            unitId: up.unitId,
            unitName: up.unitName,
            conversionToBaseMilli: up.conversionToBaseMilli,
            sellingPriceMinor: up.sellingPriceMinor,
          })),
        },
      ]);
      setProductQuery('');
      void loadEditorProducts('', editorPartyId);
    } catch (err) {
      if (identityRef.current !== expectedId) return;
      const msg = errorMessage(err, text('Could not create product', 'পণ্য তৈরি করা যায়নি'));
      setQuickAddError(msg);
      toast.error(msg);
    } finally {
      if (identityRef.current === expectedId) setQuickAddBusy(false);
    }
  };

  const handleProductSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setDropdownOpen(true);
      setHighlightedIdx((idx) => (productOptions.length ? (idx + 1) % productOptions.length : 0));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setDropdownOpen(true);
      setHighlightedIdx((idx) =>
        productOptions.length ? (idx - 1 + productOptions.length) % productOptions.length : 0,
      );
    } else if (event.key === 'Enter') {
      if (event.nativeEvent.isComposing) return;
      if (dropdownOpen && productOptions[highlightedIdx]) {
        event.preventDefault();
        addProductToDraft(productOptions[highlightedIdx]);
      }
    } else if (event.key === 'Escape') {
      setDropdownOpen(false);
    }
  };

  const patchEditorLine = (lineKey: string, partial: Partial<QuotationEditorLine>) => {
    resetCreateOpId();
    setEditorLines((prev) => prev.map((l) => (l.lineKey === lineKey ? { ...l, ...partial } : l)));
  };

  const handleLineUnitChange = (line: QuotationEditorLine, nextUnitId: string) => {
    const chosen = line.unitOptions.find((u) => u.unitId === nextUnitId);
    if (!chosen) return;
    const isBase = chosen.conversionToBaseMilli <= 1000;
    patchEditorLine(line.lineKey, {
      unitId: chosen.unitId,
      unitName: chosen.unitName,
      unitFactorMilli: chosen.conversionToBaseMilli,
      priceText: formatMinorToTakaInput(chosen.sellingPriceMinor),
      ...(isBase ? { secondaryQtyText: '' } : {}),
    });
  };

  const reorderEditorLine = (lineKey: string, delta: number) => {
    resetCreateOpId();
    setEditorLines((prev) => {
      const idx = prev.findIndex((l) => l.lineKey === lineKey);
      const nextIdx = idx + delta;
      if (idx < 0 || nextIdx < 0 || nextIdx >= prev.length) return prev;
      const copy = [...prev];
      [copy[idx], copy[nextIdx]] = [copy[nextIdx], copy[idx]];
      return copy;
    });
  };

  const removeEditorLine = (lineKey: string) => {
    resetCreateOpId();
    setEditorLines((prev) => prev.filter((l) => l.lineKey !== lineKey));
  };

  const computedLines = useMemo(
    () =>
      editorLines.map((line) => {
        const qtyMilli = parseQtyInputToMilli(line.qtyText);
        const secondaryQtyMilli = line.secondaryQtyText.trim()
          ? parseQtyInputToMilli(line.secondaryQtyText)
          : 0;
        const unitPriceMinor = line.priceText.trim() ? parseTakaInputToMinor(line.priceText) : null;
        const lineDiscountMinor = line.discountText.trim()
          ? parseTakaInputToMinor(line.discountText)
          : 0;

        if (
          qtyMilli === null ||
          secondaryQtyMilli === null ||
          unitPriceMinor === null ||
          lineDiscountMinor === null
        ) {
          return {
            lineKey: line.lineKey,
            qtyMilli,
            secondaryQtyMilli,
            unitPriceMinor,
            lineDiscountMinor,
            baseQtyMilli: 0,
            lineTotalMinor: 0,
            netAmountMinor: 0,
            error:
              unitPriceMinor === null
                ? text('Enter a valid unit price.', 'সঠিক একক মূল্য দিন।')
                : text('Check numeric input format.', 'সংখ্যার ফরম্যাট যাচাই করুন।'),
          };
        }

        const preview = computeQuotationLinePreview({
          qtyMilli,
          secondaryQtyMilli,
          unitFactorMilli: line.unitFactorMilli,
          unitPriceMinor,
          lineDiscountMinor,
        });
        return {
          lineKey: line.lineKey,
          qtyMilli,
          secondaryQtyMilli,
          unitPriceMinor,
          lineDiscountMinor,
          ...preview,
        };
      }),
    [editorLines, text],
  );

  const editorDiscountMinor = parseTakaInputToMinor(editorDiscountText);
  const editorTotals = useMemo(
    () =>
      computeQuotationTotalsPreview(
        computedLines.map((c) => ({ netAmountMinor: c.netAmountMinor })),
        editorDiscountMinor ?? 0,
      ),
    [computedLines, editorDiscountMinor],
  );

  const handleSaveEditor = async () => {
    setEditorError(null);

    if (!editorPartyId && !editorCustomerName.trim()) {
      setEditorError(
        text(
          'Select a customer or enter a customer name.',
          'একজন ক্রেতা বাছুন অথবা ক্রেতার নাম লিখুন।',
        ),
      );
      return;
    }
    if (!editorBusinessDate || !editorValidUntil) {
      setEditorError(text('Issue date and Valid until date are required.', 'তারিখ ও মেয়াদ শেষের তারিখ দিন।'));
      return;
    }
    if (editorValidUntil < editorBusinessDate) {
      setEditorError(
        text(
          'Valid until date cannot be earlier than Issue date.',
          'মেয়াদ শেষের তারিখ ইস্যু তারিখের আগে হতে পারবে না।',
        ),
      );
      return;
    }
    if (editorLines.length === 0) {
      setEditorError(ql('Add at least one product.'));
      return;
    }

    const writeLines: QuotationLineWriteInput[] = [];
    for (let i = 0; i < editorLines.length; i += 1) {
      const line = editorLines[i];
      const calc = computedLines[i];
      if (
        !calc ||
        calc.error ||
        calc.qtyMilli === null ||
        calc.secondaryQtyMilli === null ||
        calc.unitPriceMinor === null ||
        calc.lineDiscountMinor === null
      ) {
        setEditorError(`${line.productName}: ${calc?.error ?? text('Invalid line input.', 'পণ্যের তথ্য সঠিক নয়।')}`);
        return;
      }
      writeLines.push({
        productId: line.productId,
        ...(line.unitId ? { unitId: line.unitId } : {}),
        qtyMilli: calc.qtyMilli,
        ...(calc.secondaryQtyMilli > 0 ? { secondaryQtyMilli: calc.secondaryQtyMilli } : {}),
        unitPriceMinor: calc.unitPriceMinor,
        ...(calc.lineDiscountMinor > 0 ? { lineDiscountMinor: calc.lineDiscountMinor } : {}),
        ...(line.displayName.trim() ? { displayName: line.displayName.trim() } : {}),
      });
    }

    if (editorDiscountMinor === null || editorDiscountMinor < 0) {
      setEditorError(
        text(
          'Enter a valid discount amount (max 2 decimals, no commas).',
          'সঠিক ছাড় লিখুন (সর্বোচ্চ ২ দশমিক)।',
        ),
      );
      return;
    }
    if (editorDiscountMinor > editorTotals.subtotalMinor) {
      setEditorError(
        text(
          `Discount cannot exceed subtotal (${formatMinorBdt(editorTotals.subtotalMinor)}).`,
          'ছাড় পণ্যের মোট মূল্যের বেশি হতে পারবে না।',
        ),
      );
      return;
    }

    const expectedId = identityRef.current;
    setEditorSaving(true);
    try {
      const includePhone = canViewPhone || editingQuote === null;
      const payload = {
        partyId: editorPartyId || null,
        customerName: editorCustomerName.trim() || null,
        ...(includePhone ? { customerPhone: editorCustomerPhone.trim() || null } : {}),
        businessDate: editorBusinessDate,
        validUntil: editorValidUntil,
        discountMinor: editorDiscountMinor,
        note: editorNote.trim() || null,
        lines: writeLines,
      };

      const saved = editingQuote
        ? await updateQuotation(tokenRef.current, editingQuote.id, {
            ...payload,
            expectedVersion: editingQuote.version,
          })
        : await createQuotation(tokenRef.current, payload, createOpIdRef.current);

      if (identityRef.current !== expectedId) return;

      resetCreateOpId();
      setEditorOpen(false);
      setEditingQuote(null);
      toast.success(
        text(
          editingQuote ? `Quotation ${saved.number} revised (reset to Draft)` : `Quotation ${saved.number} saved`,
          editingQuote ? `কোটেশন ${saved.number} সংশোধিত হয়েছে (খসড়া)` : `কোটেশন ${saved.number} তৈরি হয়েছে`,
        ),
      );
      await loadList();
      if (identityRef.current !== expectedId) return;
      setDetail(saved);
      setDetailError(null);
      setDetailOpen(true);
    } catch (err) {
      if (identityRef.current !== expectedId) return;
      const msg = errorMessage(err, ql('Cannot save quotation.'));
      setEditorError(msg);
      toast.error(msg);
      if (err instanceof ApiError && err.code === 'VERSION_CONFLICT') {
        void loadList();
      }
    } finally {
      if (identityRef.current === expectedId) setEditorSaving(false);
    }
  };

  const handleTransitionStatus = async (
    targetQuote: ServerQuotationDetail,
    nextStatus: ServerQuotationTransitionTarget,
  ) => {
    const expectedId = identityRef.current;
    setDetailBusy(true);
    setDetailError(null);
    try {
      const updated = await transitionQuotationStatus(tokenRef.current, targetQuote.id, {
        status: nextStatus,
        expectedVersion: targetQuote.version,
      });
      if (identityRef.current !== expectedId) return;
      setDetail(updated);
      toast.success(
        text(
          `Quotation ${updated.number} marked ${updated.displayStatus}`,
          `কোটেশন ${updated.number} — ${STATUS_LABELS[updated.displayStatus].bn}`,
        ),
      );
      await loadList();
    } catch (err) {
      if (identityRef.current !== expectedId) return;
      const msg = errorMessage(err, text('Could not update quotation status', 'অবস্থা পরিবর্তন করা যায়নি'));
      setDetailError(msg);
      toast.error(msg);
      if (err instanceof ApiError && err.code === 'VERSION_CONFLICT') {
        void openDetail(targetQuote.id);
        void loadList();
      }
    } finally {
      if (identityRef.current === expectedId) setDetailBusy(false);
    }
  };

  const handleDuplicate = async (quoteId: string) => {
    const expectedId = identityRef.current;
    setDetailBusy(true);
    setDetailError(null);
    try {
      const copy = await duplicateQuotation(tokenRef.current, quoteId, duplicateOpIdRef.current);
      if (identityRef.current !== expectedId) return;
      duplicateOpIdRef.current = generateOperationId();
      toast.success(
        text(
          `Duplicated as draft ${copy.number}`,
          `কোটেশন কপি ${copy.number} খসড়া হিসেবে তৈরি হয়েছে`,
        ),
      );
      await loadList();
      if (identityRef.current !== expectedId) return;
      setDetail(copy);
      setDetailOpen(true);
    } catch (err) {
      if (identityRef.current !== expectedId) return;
      const msg = errorMessage(err, text('Could not duplicate quotation', 'কোটেশন কপি করা যায়নি'));
      setDetailError(msg);
      toast.error(msg);
    } finally {
      if (identityRef.current === expectedId) setDetailBusy(false);
    }
  };

  const handleConfirmDeleteDraft = async () => {
    if (!deleteTarget) return;
    const expectedId = identityRef.current;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await deleteQuotationDraft(tokenRef.current, deleteTarget.id);
      if (identityRef.current !== expectedId) return;
      const deletedNum = deleteTarget.number;
      setDeleteTarget(null);
      setDetailOpen(false);
      setDetail(null);
      toast.success(
        text(
          `${deletedNum} moved to Recycle Bin (30-day recovery)`,
          `${deletedNum} রিসাইকেল বিনে সরানো হয়েছে (৩০ দিন উদ্ধারযোগ্য)`,
        ),
      );
      await loadList();
    } catch (err) {
      if (identityRef.current !== expectedId) return;
      const msg = errorMessage(err, text('Could not delete draft quotation', 'খসড়া কোটেশন মোছা যায়নি'));
      setDeleteError(msg);
      toast.error(msg);
    } finally {
      if (identityRef.current === expectedId) setDeleteBusy(false);
    }
  };

  const activeFilterCount =
    Number(statusFilter !== 'ALL') + Number(Boolean(fromDate)) + Number(Boolean(toDate));

  const statusLabel = (s: ServerQuotationStatusFilter) =>
    text(STATUS_LABELS[s].en, STATUS_LABELS[s].bn);

  const summaryItems = useMemo(
    () => [
      {
        label: text('Total quotations', 'মোট কোটেশন'),
        value: String(summary.totalCount),
        helper: text('All active quotes', 'সব সক্রিয় কোটেশন'),
      },
      {
        label: text('Open quotations', 'চলমান কোটেশন'),
        value: String(summary.openCount),
        helper: text('Draft or valid Sent', 'খসড়া বা মেয়াদোত্তীর্ণ নয় এমন পাঠানো'),
      },
      {
        label: text('Accepted', 'গৃহীত'),
        value: String(summary.acceptedCount),
        helper: text(`${summary.convertedCount} converted to sale`, `${summary.convertedCount}টি বিক্রিতে রূপান্তরিত`),
      },
      {
        label: text('Quoted value', 'মোট প্রস্তাবিত মূল্য'),
        value: formatMinorBdt(summary.quotedValueMinor),
        helper: text('Non-posting estimates', 'হিসাবে পোস্ট হয় না'),
      },
    ],
    [summary, text],
  );

  if (!canView) {
    return (
      <section
        data-connected-quotations-denied=""
        className="mx-auto max-w-2xl rounded-xl border border-border bg-card p-6 text-center shadow-card"
      >
        <Lock className="mx-auto size-8 text-ink-400" aria-hidden="true" />
        <h1 className="mt-3 text-base font-semibold text-ink">
          {text('Quotations access requires sale view permission', 'কোটেশন দেখার জন্য বিক্রির অনুমতি প্রয়োজন')}
        </h1>
        <p className="mt-1 text-[13px] text-ink-500">
          {text(
            'Ask a business owner or administrator to grant sale.invoice.view.',
            'ব্যবসার মালিক বা অ্যাডমিনের কাছে sale.invoice.view অনুমতি চান।',
          )}
        </p>
      </section>
    );
  }

  const filterControls = (
    <div className="flex flex-wrap items-center gap-1.5">
      <div className="flex flex-wrap gap-1">
        {STATUS_FILTERS.map((s) => (
          <Button
            key={s}
            type="button"
            size="sm"
            variant={statusFilter === s ? 'default' : 'outline'}
            data-quotations-status-filter={s}
            onClick={() => setStatusFilter(s)}
          >
            {statusLabel(s)}
          </Button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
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
        {(activeFilterCount > 0 || search) && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              setSearch('');
              setStatusFilter('ALL');
              setFromDate('');
              setToDate('');
            }}
          >
            {ql('Clear filters')}
          </Button>
        )}
      </div>
    </div>
  );

  return (
    <section
      data-connected-quotations-workspace=""
      aria-label={text('Quotations', 'মূল্য প্রস্তাব')}
      className="sales-mobile-page mx-auto max-w-[1440px] space-y-4"
    >
      <div className="sales-mobile-header">
        <PageHeader
          title="Quotations"
          titleBn="মূল্য প্রস্তাব"
          description={text(
            'Live Cloudflare Worker price estimates · non-posting until converted to POS sale',
            'লাইভ মূল্য প্রস্তাব · পিওএস বিক্রিতে রূপান্তরের আগে স্টক বা খাতায় প্রভাব পড়ে না',
          )}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              {canManage && (
                <Button
                  type="button"
                  size="sm"
                  data-quotations-new-trigger=""
                  onClick={openNewQuotationEditor}
                >
                  <Plus className="size-4" aria-hidden="true" />
                  {ql('New quotation')}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-label={text('Refresh quotations', 'কোটেশন রিফ্রেশ করুন')}
                onClick={() => void loadList()}
              >
                <RefreshCw className={`size-4 ${listLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
              </Button>
            </div>
          }
        />
      </div>

      {/* KPI Strip */}
      {isMobile ? (
        <SalesMobileSummary primary={[0, 3]} items={summaryItems} />
      ) : (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-quotations-kpi-strip="">
          {summaryItems.map((item) => (
            <div key={item.label} className="rounded-xl border border-border bg-card px-4 py-3 shadow-card">
              <p className="text-[12.5px] text-ink-500">{item.label}</p>
              <p className="mt-1 text-lg font-semibold text-ink">{item.value}</p>
              <p className="text-[11px] text-ink-400">{item.helper}</p>
            </div>
          ))}
        </div>
      )}

      {/* List Card */}
      <div className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
        {isMobile ? (
          <SalesMobileToolbar
            search={
              <div className="relative min-w-0 flex-1">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 z-10 size-4 -translate-y-1/2 text-ink-400"
                  aria-hidden="true"
                />
                <Input
                  aria-label={ql('Search quotations')}
                  data-quotations-search=""
                  className="pl-8"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={ql('Search quote, customer or item…')}
                />
              </div>
            }
            filters={filterControls}
            activeCount={activeFilterCount}
            onClear={() => {
              setSearch('');
              setStatusFilter('ALL');
              setFromDate('');
              setToDate('');
            }}
            result={
              <>
                {ql('Showing')} {items.length} {ql('of')} {summary.totalCount}
              </>
            }
          />
        ) : (
          <SalesWideToolbar
            search={
              <div className="relative min-w-[200px] flex-1 sm:max-w-sm">
                <Search
                  className="pointer-events-none absolute top-1/2 left-2.5 z-10 size-4 -translate-y-1/2 text-ink-400"
                  aria-hidden="true"
                />
                <Input
                  aria-label={ql('Search quotations')}
                  data-quotations-search=""
                  className="pl-8"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={ql('Search quote, customer or item…')}
                />
              </div>
            }
            filters={filterControls}
            activeCount={activeFilterCount}
          />
        )}

        {isMobile ? (
          <div className="sales-mobile-quote-records" aria-label={ql('Quotations')}>
            {items.map((q) => (
              <SalesMobileRecord
                key={q.id}
                reference={q.number}
                name={q.customerName}
                date={q.businessDate}
                status={
                  <StatusBadge tone={STATUS_TONE[q.displayStatus]}>
                    {statusLabel(q.displayStatus)}
                  </StatusBadge>
                }
                meta={
                  <>
                    {ql('Valid:')} {q.validUntil} · {q.itemCount} {ql('Items')}
                    {q.convertedSaleNumber ? ` · → ${q.convertedSaleNumber}` : ''}
                  </>
                }
                amount={
                  <>
                    {ql('Total')} <strong className="text-ink">{formatMinorBdt(q.grandTotalMinor)}</strong>
                  </>
                }
                onOpen={() => void openDetail(q.id)}
                actions={
                  <SalesMobileMore label={`${ql('Actions')} ${q.number}`}>
                    {(close) => (
                      <>
                        <ActionMenuItem
                          icon={FileText}
                          onClick={() => {
                            close();
                            void openDetail(q.id);
                          }}
                        >
                          {ql('View')}
                        </ActionMenuItem>
                        {canManage && (
                          <ActionMenuItem
                            icon={Copy}
                            onClick={() => {
                              close();
                              void handleDuplicate(q.id);
                            }}
                          >
                            {ql('Duplicate')}
                          </ActionMenuItem>
                        )}
                      </>
                    )}
                  </SalesMobileMore>
                }
              />
            ))}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table
              data-quotations-table=""
              scrollRegionLabel={text('Quotations list', 'কোটেশন তালিকা')}
            >
              <TableHeader>
                <TableRow>
                  <TableHead>{ql('Quote')}</TableHead>
                  <TableHead>{ql('Customer')}</TableHead>
                  <TableHead>{ql('Date / expiry')}</TableHead>
                  <TableHead className="text-right">{ql('Items')}</TableHead>
                  <TableHead className="text-right">{ql('Total')}</TableHead>
                  <TableHead>{ql('Status')}</TableHead>
                  <TableHead data-erp-action-col="" className="sticky right-0 z-10 bg-card pr-3 text-right">{ql('Actions')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {items.map((q) => (
                  <TableRow key={q.id} data-quotation-row={q.id}>
                    <TableCell>
                      <button
                        type="button"
                        className="font-semibold text-teal-700 hover:underline dark:text-teal-400"
                        onClick={() => void openDetail(q.id)}
                      >
                        {q.number}
                      </button>
                      {q.convertedSaleNumber && (
                        <p data-table-helper="" className="text-teal-700 dark:text-teal-400">
                          → {q.convertedSaleNumber}
                        </p>
                      )}
                    </TableCell>
                    <TableCell>
                      <span className="font-medium text-ink">{q.customerName}</span>
                      <p data-table-helper="" className="text-ink-400">
                        {q.customerPhone || '—'}
                      </p>
                    </TableCell>
                    <TableCell>
                      <p>{q.businessDate}</p>
                      <p data-table-helper="" className="text-ink-500">
                        {ql('Valid:')} {q.validUntil}
                      </p>
                    </TableCell>
                    <TableCell className="text-right">{q.itemCount}</TableCell>
                    <TableCell className="text-right font-semibold">
                      {formatMinorBdt(q.grandTotalMinor)}
                    </TableCell>
                    <TableCell>
                      <StatusBadge tone={STATUS_TONE[q.displayStatus]}>
                        {statusLabel(q.displayStatus)}
                      </StatusBadge>
                    </TableCell>
                    <TableCell data-erp-action-col="" className="sticky right-0 z-10 bg-card pr-3 text-right">
                      <div className="inline-flex flex-nowrap items-center justify-end gap-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="gap-1 whitespace-nowrap"
                          aria-label={ql('View')}
                          title={ql('View')}
                          data-quotation-view={q.id}
                          onClick={() => void openDetail(q.id)}
                        >
                          <FileText className="size-3.5" aria-hidden="true" />
                          <span className="hidden sm:inline">{ql('View')}</span>
                        </Button>
                        {canManage && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="shrink-0"
                            disabled={detailBusy}
                            aria-label={`${ql('Duplicate')} ${q.number}`}
                            title={`${ql('Duplicate')} ${q.number}`}
                            data-quotation-row-duplicate={q.id}
                            onClick={() => void handleDuplicate(q.id)}
                          >
                            <Copy className="size-3.5" aria-hidden="true" />
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}

        {items.length === 0 && (
          <div className="px-4 py-12 text-center text-sm text-ink-500">
            {listLoading ? (
              text('Loading quotations…', 'কোটেশন লোড হচ্ছে…')
            ) : (
              <>
                {ql('No matching quotations.')}{' '}
                {(search || activeFilterCount > 0) && (
                  <button
                    type="button"
                    className="text-teal-700 underline"
                    onClick={() => {
                      setSearch('');
                      setStatusFilter('ALL');
                      setFromDate('');
                      setToDate('');
                    }}
                  >
                    {ql('Clear filters')}
                  </button>
                )}
              </>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs text-ink-500">
          <span>
            {ql('Showing')} {items.length} {ql('of')} {summary.totalCount}
          </span>
          <div className="flex items-center gap-3">
            {nextCursor && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={listLoading}
                data-quotations-load-more=""
                onClick={() => void loadList(nextCursor)}
              >
                {text('Load more', 'আরো দেখুন')}
              </Button>
            )}
            <span>{ql('Prices only · no financial posting')}</span>
          </div>
        </div>
      </div>

      {/* Create / Revise Quotation Editor Dialog */}
      <Dialog
        open={editorOpen}
        onOpenChange={(open) => {
          if (!open) {
            setEditorOpen(false);
            setEditingQuote(null);
            setDropdownOpen(false);
            setCustomerDropdownOpen(false);
          }
        }}
      >
        <DialogContent
          role="dialog"
          aria-label={ql(editingQuote ? 'Edit quotation' : 'New quotation')}
          data-quotation-editor-dialog=""
          className="sales-mobile-dialog max-h-[94vh] w-[calc(100vw-1rem)] overflow-y-auto sm:max-w-4xl"
        >
          <DialogHeader>
            <DialogTitle>
              {ql(editingQuote ? 'Revise quotation' : 'New quotation')}
              {showHelper && (
                <span className="font-bn ml-1.5 text-sm font-normal text-ink-500">· মূল্য প্রস্তাব</span>
              )}
            </DialogTitle>
            <DialogDescription>
              {editingQuote && editingQuote.status !== 'DRAFT'
                ? text(
                    `Revising ${editingQuote.number} (${editingQuote.status}) resets it back to DRAFT. Prices only — no stock or ledger impact.`,
                    `${editingQuote.number} (${editingQuote.status}) সংশোধন করলে তা খসড়া (DRAFT) অবস্থায় ফিরে যাবে।`,
                  )
                : ql('Prices only: quotations do not reserve stock, collect money or post to the Party ledger.')}
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 sm:grid-cols-2">
            <div ref={customerComboboxRef} className="relative space-y-1">
              <label htmlFor="quotation-customer-search" className="text-xs font-medium text-ink">
                {ql('Customer')}
                {showHelper && <span className="font-bn text-ink-400"> · ক্রেতা</span>}
              </label>
              {!canViewPhone ? (
                <>
                  <Input
                    id="quotation-customer-search"
                    aria-label={ql('Choose quotation customer')}
                    value={ql('Walk-in / enter name')}
                    disabled
                  />
                  <p className="text-[11px] text-ink-500">
                    {text(
                      'Customer directory hidden without party.customer.view; enter customer name below.',
                      'party.customer.view অনুমতি না থাকায় তালিকা লুকানো; নিচে ক্রেতার নাম লিখুন।',
                    )}
                  </p>
                </>
              ) : (
                <>
                  <div className="relative">
                    <Search
                      className="pointer-events-none absolute top-1/2 left-3 z-10 size-4 -translate-y-1/2 text-ink-400"
                      aria-hidden="true"
                    />
                    <Input
                      ref={customerInputRef}
                      id="quotation-customer-search"
                      role="combobox"
                      aria-label={ql('Choose quotation customer')}
                      aria-expanded={customerDropdownOpen}
                      aria-controls={customerDropdownOpen ? 'quotation-customer-listbox' : undefined}
                      aria-activedescendant={
                        customerDropdownOpen && customers[customerHighlightedIdx]
                          ? `quotation-customer-option-${customers[customerHighlightedIdx].id}`
                          : undefined
                      }
                      aria-autocomplete="list"
                      data-quotation-customer-search=""
                      clearable
                      placeholder={ql('Walk-in / enter name')}
                      value={customerQuery}
                      onClear={() => {
                        setCustomerQuery('');
                        selectCustomerFromSearch(null);
                        customerInputRef.current?.focus();
                      }}
                      onFocus={() => {
                        if (suppressNextCustomerFocusRef.current) {
                          suppressNextCustomerFocusRef.current = false;
                          return;
                        }
                        setCustomerDropdownOpen(true);
                      }}
                      onClick={() => setCustomerDropdownOpen(true)}
                      onChange={(e) => {
                        setCustomerQuery(e.target.value);
                        setCustomerDropdownOpen(true);
                      }}
                      onKeyDown={handleCustomerSearchKeyDown}
                      className="pl-9"
                    />
                  </div>
                  {customerDropdownOpen && (
                    <div
                      id="quotation-customer-listbox"
                      role="listbox"
                      data-quotation-customer-listbox=""
                      className="absolute right-0 left-0 z-30 mt-1 max-h-56 overflow-y-auto rounded-lg border border-border bg-card shadow-lg"
                    >
                      {editorPartyId && (
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => selectCustomerFromSearch(null)}
                          className="w-full border-b border-border/60 px-3 py-2 text-left text-xs font-medium text-teal-700 hover:bg-muted/60 dark:text-teal-300"
                        >
                          {text('Use as walk-in (unlink saved customer)', 'ওয়াক-ইন হিসেবে রাখুন (সংযুক্ত ক্রেতা সরান)')}
                        </button>
                      )}
                      {customersLoading && customers.length === 0 ? (
                        <div className="px-3 py-3 text-center text-xs text-ink-500">
                          {text('Searching customers…', 'ক্রেতা খোঁজা হচ্ছে…')}
                        </div>
                      ) : customers.length === 0 ? (
                        <div className="px-3 py-3 text-center text-xs text-ink-500">
                          {text('No matching customers. Enter walk-in name manually.', 'কোনো ক্রেতা মেলেনি; নিচে নাম লিখুন।')}
                        </div>
                      ) : (
                        customers.map((cust, idx) => {
                          const active = idx === customerHighlightedIdx;
                          return (
                            <button
                              key={cust.id}
                              id={`quotation-customer-option-${cust.id}`}
                              type="button"
                              role="option"
                              aria-selected={active || cust.id === editorPartyId}
                              data-quotation-customer-option={cust.id}
                              onMouseDown={(e) => e.preventDefault()}
                              onMouseEnter={() => setCustomerHighlightedIdx(idx)}
                              onClick={() => selectCustomerFromSearch(cust)}
                              className={`flex w-full items-center justify-between gap-2 border-b border-border/60 px-3 py-2 text-left text-[13px] last:border-b-0 ${
                                active ? 'bg-teal-50/80 dark:bg-teal-950/40' : 'hover:bg-muted/60'
                              }`}
                            >
                              <span className="truncate font-medium text-ink">{cust.name}</span>
                              {cust.phone && <span className="shrink-0 text-xs text-ink-500">{cust.phone}</span>}
                            </button>
                          );
                        })
                      )}
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="space-y-1">
              <label htmlFor="quotation-customer-name" className="text-xs font-medium text-ink">
                {ql('Customer name')}
              </label>
              <Input
                id="quotation-customer-name"
                aria-label={ql('Quotation customer name')}
                data-quotation-customer-name=""
                value={editorCustomerName}
                maxLength={120}
                onChange={(e) => {
                  resetCreateOpId();
                  setEditorCustomerName(e.target.value);
                  if (editorPartyId) {
                    setEditorPartyId('');
                    setCustomerQuery('');
                  }
                }}
                placeholder={ql('Customer or business name')}
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="quotation-customer-phone" className="text-xs font-medium text-ink">
                {ql('Phone')}
                {showHelper && <span className="font-bn text-ink-400"> · ফোন</span>}
              </label>
              <Input
                id="quotation-customer-phone"
                aria-label={ql('Quotation customer phone')}
                data-quotation-customer-phone=""
                value={editorCustomerPhone}
                disabled={!canViewPhone && editingQuote !== null}
                maxLength={40}
                onChange={(e) => {
                  resetCreateOpId();
                  setEditorCustomerPhone(e.target.value);
                }}
                placeholder={
                  !canViewPhone && editingQuote !== null
                    ? text('Hidden without customer-view permission', 'অনুমতি ছাড়া লুকানো')
                    : ql('Optional')
                }
              />
              {!canViewPhone && editingQuote !== null && (
                <p className="text-[11px] text-ink-500">
                  {text(
                    'Existing customer phone is preserved automatically on save.',
                    'সংরক্ষণের সময় পূর্বের ফোন নম্বর অপরিবর্তিত থাকবে।',
                  )}
                </p>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label htmlFor="quotation-business-date" className="text-xs font-medium text-ink">
                  {ql('Issue date')}
                </label>
                <Input
                  id="quotation-business-date"
                  type="date"
                  aria-label={ql('Quotation issue date')}
                  data-quotation-business-date=""
                  value={editorBusinessDate}
                  onChange={(e) => {
                    resetCreateOpId();
                    setEditorBusinessDate(e.target.value);
                  }}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="quotation-valid-until" className="text-xs font-medium text-ink">
                  {ql('Valid until')}
                </label>
                <Input
                  id="quotation-valid-until"
                  type="date"
                  aria-label={ql('Quotation expiry date')}
                  data-quotation-valid-until=""
                  value={editorValidUntil}
                  onChange={(e) => {
                    resetCreateOpId();
                    setEditorValidUntil(e.target.value);
                  }}
                />
              </div>
            </div>
          </div>

          {/* Searchable Product Combobox + Compound Multi-Unit Line Table */}
          <section className="space-y-2 rounded-xl border border-border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-ink">
                {ql('Items')}
                {showHelper && (
                  <span className="font-bn ml-1 text-xs font-normal text-ink-400">· পণ্যের তালিকা</span>
                )}
              </h3>
              <span className="text-xs text-ink-500">
                {editorLines.length} {ql('rows · POS-style entry')}
              </span>
            </div>

            <div ref={comboboxRef} className="relative">
              <label htmlFor="quotation-product-search" className="mb-1 block text-xs font-medium text-ink-600">
                {text(
                  'Add product (search by name, Bangla, SKU or barcode)',
                  'পণ্য যোগ করুন (নাম, বাংলা, SKU বা বারকোড দিয়ে খুঁজুন)',
                )}
              </label>
              <div className="relative flex items-center gap-2">
                <div className="relative flex-1">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-3 z-10 size-4 -translate-y-1/2 text-ink-400"
                    aria-hidden="true"
                  />
                  <Input
                    ref={searchInputRef}
                    id="quotation-product-search"
                    role="combobox"
                    aria-expanded={dropdownOpen}
                    aria-controls={dropdownOpen ? 'quotation-product-listbox' : undefined}
                    aria-activedescendant={
                      dropdownOpen && productOptions[highlightedIdx]
                        ? `quotation-product-option-${productOptions[highlightedIdx].id}`
                        : undefined
                    }
                    aria-autocomplete="list"
                    data-quotation-product-search=""
                    clearable
                    placeholder={text('Search products… (↑/↓ Enter to add)', 'পণ্য খুঁজুন… (↑/↓ Enter চাপুন)')}
                    value={productQuery}
                    onClear={() => {
                      setProductQuery('');
                      searchInputRef.current?.focus();
                    }}
                    onFocus={() => {
                      if (suppressNextFocusOpenRef.current) {
                        suppressNextFocusOpenRef.current = false;
                        return;
                      }
                      setDropdownOpen(true);
                    }}
                    onClick={() => setDropdownOpen(true)}
                    onChange={(e) => {
                      setProductQuery(e.target.value);
                      setDropdownOpen(true);
                    }}
                    onKeyDown={handleProductSearchKeyDown}
                    className="pl-9"
                  />
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={text('Refresh products', 'পণ্য রিফ্রেশ করুন')}
                  onClick={() => void loadEditorProducts(productQuery, editorPartyId)}
                >
                  <RefreshCw className={`size-4 ${productsLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
                </Button>
              </div>

              {dropdownOpen && (
                <div
                  id="quotation-product-listbox"
                  role="listbox"
                  data-quotation-product-listbox=""
                  className="absolute right-0 left-0 z-30 mt-1 max-h-64 overflow-y-auto rounded-lg border border-border bg-card shadow-lg"
                >
                  {productOptions.length === 0 ? (
                    <div className="space-y-2 px-3 py-4 text-center text-[13px] text-ink-500">
                      <p>
                        {productsLoading
                          ? text('Searching products…', 'পণ্য খোঁজা হচ্ছে…')
                          : text('No matching products found.', 'কোনো পণ্য পাওয়া যায়নি।')}
                      </p>
                      {!productsLoading && canManageCatalog && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          data-quotation-quick-add-product=""
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => void openQuickAddProduct()}
                        >
                          <Plus className="size-3.5" aria-hidden="true" />
                          {productQuery.trim()
                            ? text(`Quick add "${productQuery.trim()}"`, `"${productQuery.trim()}" দ্রুত যোগ করুন`)
                            : text('Quick add product', 'দ্রুত পণ্য যোগ করুন')}
                        </Button>
                      )}
                    </div>
                  ) : (
                    <>
                      {productOptions.map((prod, idx) => {
                        const active = idx === highlightedIdx;
                        const price = prod.groupPriceMinor ?? prod.sellingPriceMinor;
                        return (
                          <button
                            key={prod.id}
                            id={`quotation-product-option-${prod.id}`}
                            type="button"
                            role="option"
                            aria-selected={active}
                            data-quotation-product-option={prod.id}
                            onMouseDown={(e) => e.preventDefault()}
                            onMouseEnter={() => setHighlightedIdx(idx)}
                            onClick={() => addProductToDraft(prod)}
                            className={`flex w-full items-center justify-between gap-3 border-b border-border/60 px-3 py-2 text-left text-[13px] last:border-b-0 ${
                              active ? 'bg-teal-50/80 dark:bg-teal-950/40' : 'hover:bg-muted/60'
                            }`}
                          >
                            <div className="min-w-0">
                              <p className="truncate font-medium text-ink">{prod.name}</p>
                              <p className="text-[11px] text-ink-500">
                                {[prod.sku, prod.categoryName, prod.unitName].filter(Boolean).join(' · ')}
                              </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-2">
                              <StatusBadge
                                tone={
                                  prod.stockStatus === 'IN_STOCK'
                                    ? 'success'
                                    : prod.stockStatus === 'LOW_STOCK'
                                      ? 'warning'
                                      : 'danger'
                                }
                              >
                                {formatQtyMilli(prod.sellableOwnedQty)} {prod.unitName}
                              </StatusBadge>
                              <span className="font-semibold text-ink">{formatMinorBdt(price)}</span>
                            </div>
                          </button>
                        );
                      })}
                      {canManageCatalog && (
                        <div className="sticky bottom-0 border-t border-border bg-card/95 px-3 py-2 backdrop-blur-sm">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="w-full justify-center"
                            data-quotation-quick-add-product=""
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => void openQuickAddProduct()}
                          >
                            <Plus className="size-3.5" aria-hidden="true" />
                            {productQuery.trim()
                              ? text(`Quick add "${productQuery.trim()}"`, `"${productQuery.trim()}" দ্রুত যোগ করুন`)
                              : text('Quick add new product', 'নতুন পণ্য দ্রুত যোগ করুন')}
                          </Button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

            {editorLines.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border py-6 text-center text-xs text-ink-500">
                {text(
                  'No items added yet. Search and pick products above.',
                  'এখনো কোনো পণ্য যোগ হয়নি। উপরের সার্চ থেকে পণ্য বাছুন।',
                )}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <Table
                  data-quotation-editor-lines=""
                  scrollRegionLabel={text('Quotation editor lines', 'কোটেশন এডিটর পণ্য তালিকা')}
                >
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-8">#</TableHead>
                      <TableHead>{ql('Product')}</TableHead>
                      <TableHead className="w-32">{text('Unit', 'ইউনিট')}</TableHead>
                      <TableHead className="w-40">{ql('Qty')}</TableHead>
                      <TableHead className="w-28">{ql('Price')}</TableHead>
                      <TableHead className="w-24">{ql('Discount')}</TableHead>
                      <TableHead className="w-28 text-right">{ql('Amount')}</TableHead>
                      <TableHead className="w-28 text-right">{ql('Actions')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {editorLines.map((line, index) => {
                      const calc = computedLines[index];
                      const hasPackUnit = line.unitFactorMilli > 1000;
                      const smallUnitLabel = line.baseUnitName || text('Base', 'ছোট ইউনিট');
                      return (
                        <TableRow key={line.lineKey} data-quotation-editor-row={line.productId}>
                          <TableCell className="text-ink-500">{index + 1}</TableCell>
                          <TableCell>
                            <div className="font-medium text-ink">{line.productName}</div>
                            {hasPackUnit && calc && !calc.error && (
                              <div data-table-helper="" className="text-ink-500">
                                {text('Base eq:', 'মূল একক:')} {formatQtyMilli(calc.baseQtyMilli)} {smallUnitLabel}
                              </div>
                            )}
                            {calc?.error && (
                              <div data-table-helper="" className="text-danger">
                                {calc.error}
                              </div>
                            )}
                          </TableCell>
                          <TableCell>
                            {line.unitOptions.length > 1 ? (
                              <AppSelect
                                label={text('Select line unit', 'পণ্যের ইউনিট বাছুন')}
                                value={line.unitId ?? ''}
                                options={line.unitOptions.map((u) => ({
                                  value: u.unitId,
                                  label:
                                    u.conversionToBaseMilli > 1000
                                      ? `${u.unitName} (×${formatQtyMilli(u.conversionToBaseMilli)})`
                                      : u.unitName,
                                }))}
                                onChange={(val) => handleLineUnitChange(line, val)}
                              />
                            ) : (
                              <span className="text-xs text-ink-600">{line.unitName}</span>
                            )}
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Input
                                aria-label={`${line.productName} ${line.unitName} qty`}
                                data-quotation-line-qty={line.productId}
                                data-quotation-line-qty-key={line.lineKey}
                                value={line.qtyText}
                                onChange={(e) => patchEditorLine(line.lineKey, { qtyText: e.target.value })}
                                inputMode="decimal"
                                className="w-20"
                              />
                              {hasPackUnit && (
                                <div className="flex items-center gap-1">
                                  <span className="text-xs text-ink-400">+</span>
                                  <Input
                                    aria-label={`${line.productName} ${smallUnitLabel} qty`}
                                    data-quotation-line-secondary-qty={line.productId}
                                    value={line.secondaryQtyText}
                                    onChange={(e) =>
                                      patchEditorLine(line.lineKey, { secondaryQtyText: e.target.value })
                                    }
                                    inputMode="decimal"
                                    placeholder="0"
                                    className="w-16"
                                  />
                                  <span className="text-[11px] text-ink-500">{smallUnitLabel}</span>
                                </div>
                              )}
                            </div>
                          </TableCell>
                          <TableCell>
                            <Input
                              aria-label={`${line.productName} unit price`}
                              data-quotation-line-price={line.productId}
                              value={line.priceText}
                              onChange={(e) => patchEditorLine(line.lineKey, { priceText: e.target.value })}
                              inputMode="decimal"
                            />
                          </TableCell>
                          <TableCell>
                            <Input
                              aria-label={`${line.productName} line discount`}
                              data-quotation-line-discount={line.productId}
                              value={line.discountText}
                              onChange={(e) => patchEditorLine(line.lineKey, { discountText: e.target.value })}
                              inputMode="decimal"
                              placeholder="0"
                            />
                          </TableCell>
                          <TableCell className="text-right font-semibold text-ink">
                            {formatMinorBdt(calc?.netAmountMinor ?? 0)}
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex items-center justify-end gap-1">
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={index === 0}
                                aria-label={text('Move up', 'উপরে নিন')}
                                onClick={() => reorderEditorLine(line.lineKey, -1)}
                              >
                                <ArrowUp className="size-3.5" aria-hidden="true" />
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={index === editorLines.length - 1}
                                aria-label={text('Move down', 'নিচে নিন')}
                                onClick={() => reorderEditorLine(line.lineKey, 1)}
                              >
                                <ArrowDown className="size-3.5" aria-hidden="true" />
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                aria-label={text(`Remove ${line.productName}`, `${line.productName} সরান`)}
                                onClick={() => removeEditorLine(line.lineKey)}
                              >
                                <Trash2 className="size-4 text-rose-600" aria-hidden="true" />
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </section>

          {/* Note & Summary */}
          <div className="grid gap-3 border-t border-border pt-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor="quotation-terms-note" className="text-xs font-medium text-ink">
                {ql('Terms / note')}
                {showHelper && <span className="font-bn text-ink-400"> · শর্ত</span>}
              </label>
              <textarea
                id="quotation-terms-note"
                aria-label={ql('Quotation terms')}
                data-quotation-note=""
                rows={3}
                maxLength={600}
                value={editorNote}
                onChange={(e) => {
                  resetCreateOpId();
                  setEditorNote(e.target.value);
                }}
                className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-teal-500/20"
              />
            </div>

            <div className="space-y-2 rounded-lg bg-ink-50 p-3 text-sm dark:bg-muted/40">
              <div className="flex justify-between">
                <span className="text-ink-500">{ql('Subtotal')}</span>
                <strong data-quotation-editor-subtotal="">{formatMinorBdt(editorTotals.subtotalMinor)}</strong>
              </div>
              <div className="flex items-center justify-between gap-2 text-ink-500">
                <label htmlFor="quotation-invoice-discount">
                  {ql('Discount')}
                  {showHelper && ' · ছাড়'}
                </label>
                <Input
                  id="quotation-invoice-discount"
                  aria-label={ql('Quotation discount')}
                  data-quotation-discount=""
                  inputMode="decimal"
                  className="w-36 text-right"
                  value={editorDiscountText}
                  placeholder="0"
                  onChange={(e) => {
                    resetCreateOpId();
                    setEditorDiscountText(e.target.value);
                  }}
                />
              </div>
              <div className="flex justify-between border-t border-border pt-2 text-base font-semibold text-ink">
                <span>{ql('Total')}</span>
                <span data-quotation-editor-total="">{formatMinorBdt(editorTotals.grandTotalMinor)}</span>
              </div>
            </div>
          </div>

          {editorError && (
            <p role="alert" data-quotation-editor-error="" className="rounded-md bg-danger-bg p-2 text-sm text-danger">
              {editorError}
            </p>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={editorSaving}
              onClick={() => {
                setEditorOpen(false);
                setEditingQuote(null);
              }}
            >
              {ql('Cancel')}
            </Button>
            <Button
              type="button"
              data-quotation-save=""
              disabled={editorSaving}
              onClick={() => void handleSaveEditor()}
            >
              <Check className="size-4" aria-hidden="true" />
              {editorSaving
                ? text('Saving…', 'সংরক্ষণ হচ্ছে…')
                : editingQuote
                  ? text('Save revision', 'সংশোধন সংরক্ষণ')
                  : ql('Save draft')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Quotation Detail & Print Dialog */}
      <Dialog
        open={detailOpen}
        onOpenChange={(open) => {
          if (!open) {
            detailAbortRef.current?.abort();
            setDetailOpen(false);
            setDetailError(null);
          }
        }}
      >
        <DialogContent
          role="dialog"
          aria-label={detail ? `Quotation ${detail.number}` : text('Quotation Details', 'কোটেশন বিস্তারিত')}
          data-quotation-detail-dialog=""
          className="sales-mobile-dialog max-h-[94vh] w-[calc(100vw-1rem)] overflow-y-auto sm:max-w-3xl"
        >
          <style>
            {`@media print {
              body:has([data-quotation-detail-dialog]) { overflow: visible !important; height: auto !important; }
              body:has([data-quotation-detail-dialog]) > :not([data-quotation-detail-dialog]) { display: none !important; }
              [data-quotation-detail-dialog] {
                display: block !important; position: static !important; inset: auto !important;
                width: 100% !important; max-width: none !important; height: auto !important; max-height: none !important;
                transform: none !important; translate: none !important; scale: none !important;
                overflow: visible !important; padding: 0 !important; border: 0 !important; box-shadow: none !important;
              }
              [data-quotation-detail-dialog] > :not(#quotation-print):not(style) { display: none !important; }
              [data-quotation-detail-dialog] #quotation-print {
                position: static !important; inset: auto !important; overflow: visible !important;
                width: 100% !important; padding: 24px !important; color: black !important; background: white !important;
              }
              [data-quotation-detail-dialog] #quotation-print * { color: black !important; background: transparent !important; }
              [data-quotation-detail-dialog] #quotation-print .overflow-x-auto { overflow: visible !important; }
              [data-quotation-detail-dialog] #quotation-print table { min-width: 0 !important; }
              [data-quotation-detail-dialog] #quotation-print thead { display: table-header-group; }
              [data-quotation-detail-dialog] #quotation-print tr { break-inside: avoid; }
            }`}
          </style>
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              <span>{detail ? detail.number : text('Quotation', 'কোটেশন')}</span>
              {detail && (
                <span data-quotation-detail-status="">
                  <StatusBadge tone={STATUS_TONE[detail.displayStatus]}>
                    {statusLabel(detail.displayStatus)}
                  </StatusBadge>
                </span>
              )}
            </DialogTitle>
            <DialogDescription>
              {ql('Quotation preview only — not an invoice or payment request.')}
            </DialogDescription>
          </DialogHeader>

          {detailLoading || !detail ? (
            <p className="py-8 text-center text-sm text-ink-500">{text('Loading…', 'লোড হচ্ছে…')}</p>
          ) : (
            <>
              <div
                id="quotation-print"
                className="space-y-4 rounded-xl border border-border bg-card p-4 text-sm text-ink"
              >
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <strong className="text-lg">{businessName}</strong>
                    <p className="text-xs text-ink-500">
                      {ql('Quotation')}
                      {showHelper && ' · মূল্য প্রস্তাব'}
                    </p>
                  </div>
                  <div className="text-right">
                    <strong>{detail.number}</strong>
                    <p className="text-xs">
                      {ql('Issue:')} {detail.businessDate}
                    </p>
                    <p className="text-xs">
                      {ql('Valid until:')} {detail.validUntil}
                    </p>
                  </div>
                </div>

                <div className="border-t border-border pt-3">
                  <span className="text-xs text-ink-500">{ql('Prepared for')}</span>
                  <p className="font-semibold">{detail.customerName}</p>
                  {detail.customerPhone && <p className="text-xs">{detail.customerPhone}</p>}
                </div>

                <div className="overflow-x-auto">
                  <Table scrollRegionLabel={text('Quotation line items', 'কোটেশন পণ্যের তালিকা')}>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-8">#</TableHead>
                        <TableHead>{ql('Product')}</TableHead>
                        <TableHead className="text-right">{ql('Qty')}</TableHead>
                        <TableHead className="text-right">{ql('Price')}</TableHead>
                        <TableHead className="text-right">{ql('Amount')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {detail.lines.map((line, i) => (
                        <TableRow key={line.id}>
                          <TableCell>{i + 1}</TableCell>
                          <TableCell>
                            <div className="font-medium text-ink">{line.displayName ?? line.productName}</div>
                            {line.lineDiscountMinor > 0 && (
                              <div data-table-helper="" className="text-ink-500">
                                {ql('Discount')}: {formatMinorBdt(line.lineDiscountMinor)}
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="text-right">
                            {formatLineQuantityDisplay(line.qtyMilli, line.secondaryQtyMilli, line.unitName)}
                          </TableCell>
                          <TableCell className="text-right">{formatMinorBdt(line.unitPriceMinor)}</TableCell>
                          <TableCell className="text-right font-semibold">
                            {formatMinorBdt(line.netAmountMinor)}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>

                <div className="ml-auto max-w-xs space-y-1 text-right">
                  <p>
                    {ql('Subtotal')}: {formatMinorBdt(detail.subtotalMinor)}
                  </p>
                  <p>
                    {ql('Discount')}: {formatMinorBdt(detail.discountMinor)}
                  </p>
                  <p className="border-t border-border pt-2 text-lg font-semibold">
                    {ql('Total')}: {formatMinorBdt(detail.grandTotalMinor)}
                  </p>
                </div>

                {detail.note && (
                  <p className="border-t border-border pt-3 text-xs">
                    {ql('Terms:')} {detail.note}
                  </p>
                )}

                <p className="text-[11px] text-ink-500">
                  {ql('Quotation only. No stock reservation or financial posting.')}
                </p>
              </div>

              {detail.status === 'CONVERTED' && detail.convertedSaleId && detail.convertedSaleNumber && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-teal-200 bg-teal-50/70 px-3 py-2 text-xs text-teal-900 dark:border-teal-800/60 dark:bg-teal-950/30 dark:text-teal-200">
                  <div>
                    <p className="font-semibold">
                      {text(
                        `Converted to POS Sale ${detail.convertedSaleNumber}`,
                        `পিওএস বিক্রি ${detail.convertedSaleNumber}-এ রূপান্তরিত হয়েছে`,
                      )}
                    </p>
                    <p className="text-[11px] opacity-90">
                      {text(
                        'Converted quotations stay permanently closed even if the sale is voided; use Duplicate to create a new quote.',
                        'রূপান্তরিত কোটেশন বিক্রি বাতিল হলেও বন্ধ থাকে; নতুন প্রস্তাবের জন্য কপি ব্যবহার করুন।',
                      )}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-quotation-converted-sale-link={detail.convertedSaleId}
                    onClick={() => {
                      const saleId = detail.convertedSaleId;
                      setDetailOpen(false);
                      if (saleId) navigate(`/app/sales?invoice=${encodeURIComponent(saleId)}`);
                    }}
                  >
                    {text('View Sale', 'বিক্রি দেখুন')}
                    <ArrowRight className="ml-1 size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              )}

              {detail.displayStatus === 'EXPIRED' && (
                <div className="rounded-lg border border-amber-300 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 dark:border-amber-700/60 dark:bg-amber-950/30 dark:text-amber-200">
                  {text(
                    `This quotation expired on ${detail.validUntil}. Revise its expiry date or return to Draft before accepting.`,
                    `এই কোটেশনের মেয়াদ ${detail.validUntil} তারিখে শেষ হয়েছে। গ্রহণের আগে মেয়াদ সংশোধন করুন।`,
                  )}
                </div>
              )}

              {detailError && (
                <p role="alert" data-quotation-detail-error="" className="rounded-md bg-danger-bg p-2 text-xs text-danger">
                  {detailError}
                </p>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => window.print()}>
                    <Printer className="size-4" aria-hidden="true" />
                    {ql('Print')}
                  </Button>

                  {canManage && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={detailBusy}
                      data-quotation-duplicate=""
                      onClick={() => void handleDuplicate(detail.id)}
                    >
                      <Copy className="size-4" aria-hidden="true" />
                      {ql('Duplicate')}
                    </Button>
                  )}

                  {canManage && detail.status !== 'DECLINED' && detail.status !== 'CONVERTED' && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={detailBusy}
                      data-quotation-revise=""
                      onClick={() => openRevisionEditor(detail)}
                    >
                      <Pencil className="size-4" aria-hidden="true" />
                      {ql('Revise')}
                    </Button>
                  )}

                  {canManage && detail.status === 'DRAFT' && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={detailBusy}
                      data-quotation-mark-sent=""
                      onClick={() => void handleTransitionStatus(detail, 'SENT')}
                    >
                      <Send className="size-4" aria-hidden="true" />
                      {ql('Mark sent')}
                    </Button>
                  )}

                  {canManage && (detail.status === 'SENT' || detail.status === 'ACCEPTED') && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={detailBusy}
                      data-quotation-return-draft=""
                      onClick={() => void handleTransitionStatus(detail, 'DRAFT')}
                    >
                      {ql('Return to draft')}
                    </Button>
                  )}

                  {canManage && detail.status === 'SENT' && (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={detailBusy}
                        data-quotation-decline=""
                        onClick={() => void handleTransitionStatus(detail, 'DECLINED')}
                      >
                        <X className="size-4" aria-hidden="true" />
                        {ql('Declined')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={detailBusy || detail.displayStatus === 'EXPIRED'}
                        data-quotation-accept=""
                        onClick={() => void handleTransitionStatus(detail, 'ACCEPTED')}
                      >
                        <Check className="size-4" aria-hidden="true" />
                        {ql('Accepted')}
                      </Button>
                    </>
                  )}

                  {canConvert && detail.status === 'ACCEPTED' && (
                    <Button
                      type="button"
                      size="sm"
                      data-quotation-convert-pos=""
                      onClick={() => {
                        const id = detail.id;
                        setDetailOpen(false);
                        navigate(`/app/pos?quotation=${encodeURIComponent(id)}`);
                      }}
                    >
                      <ShoppingCart className="size-4" aria-hidden="true" />
                      {text('Convert to POS Sale', 'পিওএস বিক্রিতে নিন')}
                    </Button>
                  )}

                  {canManage && detail.status === 'DRAFT' && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="text-danger"
                      disabled={detailBusy}
                      data-quotation-delete-trigger=""
                      onClick={() => {
                        setDeleteError(null);
                        setDeleteTarget(detail);
                      }}
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                      {ql('Delete draft')}
                    </Button>
                  )}
                </div>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setDetailOpen(false)}
                >
                  {text('Close', 'বন্ধ করুন')}
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Draft Delete Confirmation Dialog */}
      <Dialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
      >
        <DialogContent
          role="dialog"
          aria-label={ql('Confirm delete quotation')}
          data-quotation-delete-dialog=""
          className="sales-mobile-dialog sm:max-w-md"
        >
          <DialogHeader>
            <DialogTitle>{ql('Delete draft quotation?')}</DialogTitle>
            <DialogDescription>
              {deleteTarget
                ? text(
                    `${deleteTarget.number} will move to Recycle Bin for 30-day recovery.`,
                    `${deleteTarget.number} ৩০ দিনের উদ্ধারের জন্য রিসাইকেল বিনে যাবে।`,
                  )
                : ''}
            </DialogDescription>
          </DialogHeader>
          {deleteError && (
            <p role="alert" className="rounded-md bg-danger-bg p-2 text-sm text-danger">
              {deleteError}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={deleteBusy}
              onClick={() => setDeleteTarget(null)}
            >
              {ql('Cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleteBusy}
              data-quotation-confirm-delete=""
              onClick={() => void handleConfirmDeleteDraft()}
            >
              {deleteBusy ? text('Deleting…', 'মুছে ফেলা হচ্ছে…') : ql('Delete draft')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Inline Quick Add Product Dialog */}
      <Dialog
        open={quickAddOpen}
        onOpenChange={(open) => {
          if (!open && !quickAddBusy) {
            setQuickAddOpen(false);
            setQuickAddError(null);
          }
        }}
      >
        <DialogContent
          role="dialog"
          aria-label={text('Quick add product', 'দ্রুত পণ্য যোগ করুন')}
          data-quotation-quick-add-dialog=""
          className="w-[calc(100vw-1rem)] max-w-md"
        >
          <DialogHeader>
            <DialogTitle>{text('Quick add product', 'দ্রুত পণ্য যোগ করুন')}</DialogTitle>
            <DialogDescription>
              {text(
                'Creates a standard catalog item and adds it straight into this quotation.',
                'একটি নতুন পণ্য তৈরি করে সরাসরি এই কোটেশনে যোগ করা হবে।',
              )}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            <div className="space-y-1">
              <label htmlFor="quotation-quick-add-name" className="text-xs font-medium text-ink">
                {text('Product name', 'পণ্যের নাম')} *
              </label>
              <Input
                id="quotation-quick-add-name"
                data-quotation-quick-add-name=""
                value={quickAddName}
                maxLength={120}
                onChange={(e) => setQuickAddName(e.target.value)}
                placeholder={text('e.g. Premium Basmati Rice', 'যেমন: প্রিমিয়াম বাসমতি চাল')}
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium text-ink">
                {text('Base unit', 'মূল একক')} *
              </label>
              <AppSelect
                label={text('Choose base unit', 'মূল একক বাছুন')}
                value={quickAddUnitId}
                options={catalogUnits.map((u) => ({ value: u.id, label: u.name }))}
                disabled={catalogUnits.length === 0}
                onChange={setQuickAddUnitId}
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label htmlFor="quotation-quick-add-selling" className="text-xs font-medium text-ink">
                  {text('Selling price', 'বিক্রয় মূল্য')} *
                </label>
                <Input
                  id="quotation-quick-add-selling"
                  data-quotation-quick-add-selling=""
                  value={quickAddSellingText}
                  onChange={(e) => setQuickAddSellingText(e.target.value)}
                  inputMode="decimal"
                  placeholder="0.00"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="quotation-quick-add-purchase" className="text-xs font-medium text-ink">
                  {text('Purchase price', 'ক্রয় মূল্য')}
                </label>
                <Input
                  id="quotation-quick-add-purchase"
                  data-quotation-quick-add-purchase=""
                  value={quickAddPurchaseText}
                  onChange={(e) => setQuickAddPurchaseText(e.target.value)}
                  inputMode="decimal"
                  placeholder="0.00"
                />
              </div>
            </div>

            {quickAddError && (
              <div
                role="alert"
                className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-xs text-danger"
              >
                {quickAddError}
              </div>
            )}
          </div>

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={quickAddBusy}
              onClick={() => setQuickAddOpen(false)}
            >
              {ql('Cancel')}
            </Button>
            <Button
              type="button"
              disabled={quickAddBusy}
              data-quotation-quick-add-submit=""
              onClick={() => void handleQuickAddSave()}
            >
              {quickAddBusy
                ? text('Saving…', 'সংরক্ষণ হচ্ছে…')
                : text('Add & insert line', 'তৈরি করে লাইন যোগ করুন')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
