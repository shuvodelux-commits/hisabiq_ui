import { ApiError } from './errors.ts';
import { requestJson } from './http.ts';
import type { ApiRequest } from './http.ts';

/**
 * Phase 6B — Connected MOD-015 Operational Dashboard & MOD-016 Daybook,
 * Audit Ledger, and Global Search adapters + strict runtime decoders.
 *
 * Pure module (zero React/DOM or preview-store imports).
 */

export interface ServerDashboardSalesToday {
  invoiceCount: number;
  salesTotalMinor: number;
  collectedMinor: number;
  dueMinor: number;
  grossProfitMinor?: number;
}

export interface ServerDashboardPurchasesToday {
  billCount: number;
  totalMinor?: number;
  dueMinor?: number;
}

export interface ServerDashboardExpensesToday {
  expenseCount: number;
  totalMinor: number;
  paidMinor: number;
  unpaidTotalMinor: number;
}

export interface ServerDashboardMoneyBalances {
  cashTotalMinor: number | null;
  bankTotalMinor: number | null;
  mfsTotalMinor: number | null;
  cashSessionEnabled: boolean;
  cashSessionOpen: boolean;
}

export interface ServerDashboardPartyStanding {
  customerReceivableMinor: number | null;
  supplierPayableMinor: number | null;
  expensePayableMinor: number | null;
}

export interface ServerDashboardLowStockItem {
  productId: string;
  name: string;
  sku: string | null;
  stockQty: number;
  minStockQty: number;
  unitName: string;
}

export interface ServerDashboardInventoryAlerts {
  lowStockCount: number;
  zeroStockCount: number;
  expiringSoonCount: number;
  expiredLotsCount: number;
  lowStockItems: ServerDashboardLowStockItem[];
}

export interface ServerDashboardRecentActivity {
  kind: 'SALE' | 'PURCHASE' | 'EXPENSE';
  id: string;
  number: string;
  label: string;
  businessDate: string;
  status: string;
  amountMinor?: number;
  createdAt: string;
}

export interface ServerDashboardSummary {
  businessDate: string;
  salesToday: ServerDashboardSalesToday | null;
  purchasesToday: ServerDashboardPurchasesToday | null;
  expensesToday: ServerDashboardExpensesToday | null;
  moneyBalances: ServerDashboardMoneyBalances | null;
  partyStanding: ServerDashboardPartyStanding;
  inventoryAlerts: ServerDashboardInventoryAlerts | null;
  recentActivity: ServerDashboardRecentActivity[];
}

export interface ServerDaybookLine {
  id: string;
  accountCode: string;
  accountName: string;
  amountSignedMinor: number;
}

export interface ServerDaybookEntry {
  id: string;
  sourceType: string;
  sourceId: string;
  businessDate: string;
  createdAt: string;
  totalDebitMinor: number;
  totalCreditMinor: number;
  lines: ServerDaybookLine[];
}

export interface ServerDaybook {
  data: ServerDaybookEntry[];
  page: { nextCursor: string | null; hasMore: boolean };
  summary: {
    entryCount: number;
    totalDebitMinor: number;
    totalCreditMinor: number;
  };
}

export interface ServerAuditLedgerEntry {
  id: string;
  eventType: string;
  sourceId: string;
  actorId: string;
  actorName: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ServerAuditLedger {
  data: ServerAuditLedgerEntry[];
  page: { nextCursor: string | null; hasMore: boolean };
  summary: { totalMatching: number };
}

export interface ServerGlobalSearch {
  query: string;
  products: Array<{
    id: string;
    name: string;
    sku: string | null;
    barcode: string | null;
    sellingPriceMinor: number;
    purchasePriceMinor?: number;
    stockQty: number;
  }>;
  parties: Array<{
    id: string;
    name: string;
    phone: string | null;
    roles: string[];
    status: string;
  }>;
  sales: Array<{
    id: string;
    number: string;
    customerName: string;
    businessDate: string;
    grandTotalMinor: number;
    status: string;
  }>;
  purchases: Array<{
    id: string;
    number: string;
    supplierName: string;
    businessDate: string;
    grandTotalMinor?: number;
    status: string;
  }>;
  expenses: Array<{
    id: string;
    number: string;
    title: string;
    categoryName: string;
    businessDate: string;
    totalMinor: number;
    status: string;
  }>;
  quotations?: Array<{
    id: string;
    number: string;
    customerName: string;
    businessDate: string;
    validUntil: string;
    grandTotalMinor: number;
    status: string;
  }>;
  warrantyClaims?: Array<{
    id: string;
    number: string;
    customerName: string;
    productName: string;
    serialNo: string | null;
    claimDate: string;
    status: string;
  }>;
  reconciliations?: Array<{
    id: string;
    number: string;
    accountId: string;
    accountName: string;
    accountType: string;
    fromDate: string;
    toDate: string;
    status: string;
  }>;
}

export interface DaybookQuery {
  fromDate?: string;
  toDate?: string;
  sourceType?: string;
  search?: string;
  cursor?: string;
  limit?: number;
}

export interface AuditLedgerQuery {
  eventType?: string;
  actorId?: string;
  fromDate?: string;
  toDate?: string;
  search?: string;
  cursor?: string;
  limit?: number;
}

export interface ConnectedSearchOption {
  id: string;
  kind: 'Product' | 'Party' | 'Sale' | 'Purchase' | 'Expense' | 'Quotation' | 'Warranty' | 'Reconciliation';
  kindBn: string;
  label: string;
  helper: string;
  path: string;
}

// --- RBAC Predicates (1:1 with worker/src/tenant/opsStore.ts) ---

export function canViewDaybook(permissions: readonly string[]): boolean {
  return permissions.includes('cash.daily.view') || permissions.includes('audit.event.view');
}

export function canViewAuditLedger(permissions: readonly string[]): boolean {
  return permissions.includes('audit.event.view');
}

export function hasAnyGlobalSearchAccess(permissions: readonly string[]): boolean {
  return (
    permissions.includes('catalog.product.view') ||
    permissions.includes('party.customer.view') ||
    permissions.includes('party.supplier.view') ||
    permissions.includes('party.vendor.view') ||
    permissions.includes('sale.invoice.view') ||
    permissions.includes('purchase.bill.view') ||
    permissions.includes('expense.record.view') ||
    permissions.includes('cash.account.view') ||
    permissions.includes('bank.account.view') ||
    permissions.includes('money.account.manage')
  );
}

// --- Strict Fail-Closed Runtime Decoders ---

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function bad(msg: string): never {
  throw new ApiError('protocol', msg, { status: 502, code: 'CONTRACT_MISMATCH' });
}

function asObj(v: unknown, label: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) bad(`${label} must be an object`);
  return v as Record<string, unknown>;
}

function asStr(v: unknown, label: string): string {
  if (typeof v !== 'string') bad(`${label} must be a string`);
  return v;
}

function asNonEmptyStr(v: unknown, label: string): string {
  const s = asStr(v, label);
  if (!s.trim()) bad(`${label} must be non-empty`);
  return s;
}

function asNullableStr(v: unknown, label: string): string | null {
  if (v === null) return null;
  return asStr(v, label);
}

function asBool(v: unknown, label: string): boolean {
  if (typeof v !== 'boolean') bad(`${label} must be a boolean`);
  return v;
}

function asInt(v: unknown, label: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) bad(`${label} must be a safe integer`);
  return v;
}

function asNonNegInt(v: unknown, label: string): number {
  const n = asInt(v, label);
  if (n < 0) bad(`${label} must be >= 0`);
  return n;
}

function asNullableInt(v: unknown, label: string): number | null {
  if (v === null) return null;
  return asInt(v, label);
}

function asOptionalInt(v: unknown, label: string): number | undefined {
  if (v === undefined) return undefined;
  return asInt(v, label);
}

function asDateStr(v: unknown, label: string): string {
  const s = asStr(v, label);
  if (!DATE_RE.test(s)) bad(`${label} must be YYYY-MM-DD`);
  return s;
}

export function decodeDashboardSummaryEnvelope(raw: unknown): { data: ServerDashboardSummary } {
  const env = asObj(raw, 'dashboardEnvelope');
  const d = asObj(env.data, 'dashboardEnvelope.data');

  let salesToday: ServerDashboardSalesToday | null = null;
  if (d.salesToday !== null) {
    const s = asObj(d.salesToday, 'dashboard.salesToday');
    salesToday = {
      invoiceCount: asNonNegInt(s.invoiceCount, 'dashboard.salesToday.invoiceCount'),
      salesTotalMinor: asNonNegInt(s.salesTotalMinor, 'dashboard.salesToday.salesTotalMinor'),
      collectedMinor: asNonNegInt(s.collectedMinor, 'dashboard.salesToday.collectedMinor'),
      dueMinor: asNonNegInt(s.dueMinor, 'dashboard.salesToday.dueMinor'),
      ...(s.grossProfitMinor !== undefined
        ? { grossProfitMinor: asInt(s.grossProfitMinor, 'dashboard.salesToday.grossProfitMinor') }
        : {}),
    };
  }

  let purchasesToday: ServerDashboardPurchasesToday | null = null;
  if (d.purchasesToday !== null) {
    const p = asObj(d.purchasesToday, 'dashboard.purchasesToday');
    purchasesToday = {
      billCount: asNonNegInt(p.billCount, 'dashboard.purchasesToday.billCount'),
      ...(p.totalMinor !== undefined
        ? { totalMinor: asNonNegInt(p.totalMinor, 'dashboard.purchasesToday.totalMinor') }
        : {}),
      ...(p.dueMinor !== undefined
        ? { dueMinor: asNonNegInt(p.dueMinor, 'dashboard.purchasesToday.dueMinor') }
        : {}),
    };
  }

  let expensesToday: ServerDashboardExpensesToday | null = null;
  if (d.expensesToday !== null) {
    const e = asObj(d.expensesToday, 'dashboard.expensesToday');
    expensesToday = {
      expenseCount: asNonNegInt(e.expenseCount, 'dashboard.expensesToday.expenseCount'),
      totalMinor: asNonNegInt(e.totalMinor, 'dashboard.expensesToday.totalMinor'),
      paidMinor: asNonNegInt(e.paidMinor, 'dashboard.expensesToday.paidMinor'),
      unpaidTotalMinor: asNonNegInt(e.unpaidTotalMinor, 'dashboard.expensesToday.unpaidTotalMinor'),
    };
  }

  let moneyBalances: ServerDashboardMoneyBalances | null = null;
  if (d.moneyBalances !== null) {
    const m = asObj(d.moneyBalances, 'dashboard.moneyBalances');
    moneyBalances = {
      cashTotalMinor: asNullableInt(m.cashTotalMinor, 'dashboard.moneyBalances.cashTotalMinor'),
      bankTotalMinor: asNullableInt(m.bankTotalMinor, 'dashboard.moneyBalances.bankTotalMinor'),
      mfsTotalMinor: asNullableInt(m.mfsTotalMinor, 'dashboard.moneyBalances.mfsTotalMinor'),
      cashSessionEnabled: asBool(m.cashSessionEnabled, 'dashboard.moneyBalances.cashSessionEnabled'),
      cashSessionOpen: asBool(m.cashSessionOpen, 'dashboard.moneyBalances.cashSessionOpen'),
    };
  }

  const ps = asObj(d.partyStanding, 'dashboard.partyStanding');
  const partyStanding: ServerDashboardPartyStanding = {
    customerReceivableMinor: asNullableInt(ps.customerReceivableMinor, 'dashboard.partyStanding.customerReceivableMinor'),
    supplierPayableMinor: asNullableInt(ps.supplierPayableMinor, 'dashboard.partyStanding.supplierPayableMinor'),
    expensePayableMinor: asNullableInt(ps.expensePayableMinor, 'dashboard.partyStanding.expensePayableMinor'),
  };

  let inventoryAlerts: ServerDashboardInventoryAlerts | null = null;
  if (d.inventoryAlerts !== null) {
    const ia = asObj(d.inventoryAlerts, 'dashboard.inventoryAlerts');
    if (!Array.isArray(ia.lowStockItems)) bad('dashboard.inventoryAlerts.lowStockItems must be an array');
    inventoryAlerts = {
      lowStockCount: asNonNegInt(ia.lowStockCount, 'dashboard.inventoryAlerts.lowStockCount'),
      zeroStockCount: asNonNegInt(ia.zeroStockCount, 'dashboard.inventoryAlerts.zeroStockCount'),
      expiringSoonCount: asNonNegInt(ia.expiringSoonCount, 'dashboard.inventoryAlerts.expiringSoonCount'),
      expiredLotsCount: asNonNegInt(ia.expiredLotsCount, 'dashboard.inventoryAlerts.expiredLotsCount'),
      lowStockItems: ia.lowStockItems.map((item, idx) => {
        const it = asObj(item, `dashboard.inventoryAlerts.lowStockItems[${idx}]`);
        return {
          productId: asNonEmptyStr(it.productId, `lowStockItems[${idx}].productId`),
          name: asNonEmptyStr(it.name, `lowStockItems[${idx}].name`),
          sku: asNullableStr(it.sku, `lowStockItems[${idx}].sku`),
          stockQty: asInt(it.stockQty, `lowStockItems[${idx}].stockQty`),
          minStockQty: asNonNegInt(it.minStockQty, `lowStockItems[${idx}].minStockQty`),
          unitName: asNonEmptyStr(it.unitName, `lowStockItems[${idx}].unitName`),
        };
      }),
    };
  }

  if (!Array.isArray(d.recentActivity)) bad('dashboard.recentActivity must be an array');
  const recentActivity: ServerDashboardRecentActivity[] = d.recentActivity.map((item, idx) => {
    const a = asObj(item, `dashboard.recentActivity[${idx}]`);
    const kind = asStr(a.kind, `recentActivity[${idx}].kind`);
    if (kind !== 'SALE' && kind !== 'PURCHASE' && kind !== 'EXPENSE') bad(`recentActivity[${idx}].kind invalid`);
    const amt = asOptionalInt(a.amountMinor, `recentActivity[${idx}].amountMinor`);
    return {
      kind,
      id: asNonEmptyStr(a.id, `recentActivity[${idx}].id`),
      number: asNonEmptyStr(a.number, `recentActivity[${idx}].number`),
      label: asNonEmptyStr(a.label, `recentActivity[${idx}].label`),
      businessDate: asDateStr(a.businessDate, `recentActivity[${idx}].businessDate`),
      status: asNonEmptyStr(a.status, `recentActivity[${idx}].status`),
      ...(amt !== undefined ? { amountMinor: amt } : {}),
      createdAt: asNonEmptyStr(a.createdAt, `recentActivity[${idx}].createdAt`),
    };
  });

  return {
    data: {
      businessDate: asDateStr(d.businessDate, 'dashboard.businessDate'),
      salesToday,
      purchasesToday,
      expensesToday,
      moneyBalances,
      partyStanding,
      inventoryAlerts,
      recentActivity,
    },
  };
}

export function decodeDaybook(raw: unknown): ServerDaybook {
  const o = asObj(raw, 'daybook');
  if (!Array.isArray(o.data)) bad('daybook.data must be an array');
  const page = asObj(o.page, 'daybook.page');
  const summary = asObj(o.summary, 'daybook.summary');

  const data: ServerDaybookEntry[] = o.data.map((entry, idx) => {
    const e = asObj(entry, `daybook.data[${idx}]`);
    if (!Array.isArray(e.lines)) bad(`daybook.data[${idx}].lines must be an array`);
    return {
      id: asNonEmptyStr(e.id, `daybook.data[${idx}].id`),
      sourceType: asNonEmptyStr(e.sourceType, `daybook.data[${idx}].sourceType`),
      sourceId: asNonEmptyStr(e.sourceId, `daybook.data[${idx}].sourceId`),
      businessDate: asDateStr(e.businessDate, `daybook.data[${idx}].businessDate`),
      createdAt: asNonEmptyStr(e.createdAt, `daybook.data[${idx}].createdAt`),
      totalDebitMinor: asNonNegInt(e.totalDebitMinor, `daybook.data[${idx}].totalDebitMinor`),
      totalCreditMinor: asNonNegInt(e.totalCreditMinor, `daybook.data[${idx}].totalCreditMinor`),
      lines: e.lines.map((line, lIdx) => {
        const l = asObj(line, `daybook.data[${idx}].lines[${lIdx}]`);
        return {
          id: asNonEmptyStr(l.id, `lines[${lIdx}].id`),
          accountCode: asNonEmptyStr(l.accountCode, `lines[${lIdx}].accountCode`),
          accountName: asNonEmptyStr(l.accountName, `lines[${lIdx}].accountName`),
          amountSignedMinor: asInt(l.amountSignedMinor, `lines[${lIdx}].amountSignedMinor`),
        };
      }),
    };
  });

  return {
    data,
    page: {
      nextCursor: asNullableStr(page.nextCursor, 'daybook.page.nextCursor'),
      hasMore: asBool(page.hasMore, 'daybook.page.hasMore'),
    },
    summary: {
      entryCount: asNonNegInt(summary.entryCount, 'daybook.summary.entryCount'),
      totalDebitMinor: asNonNegInt(summary.totalDebitMinor, 'daybook.summary.totalDebitMinor'),
      totalCreditMinor: asNonNegInt(summary.totalCreditMinor, 'daybook.summary.totalCreditMinor'),
    },
  };
}

export function decodeAuditLedger(raw: unknown): ServerAuditLedger {
  const o = asObj(raw, 'auditLedger');
  if (!Array.isArray(o.data)) bad('auditLedger.data must be an array');
  const page = asObj(o.page, 'auditLedger.page');
  const summary = asObj(o.summary, 'auditLedger.summary');

  const data: ServerAuditLedgerEntry[] = o.data.map((entry, idx) => {
    const e = asObj(entry, `auditLedger.data[${idx}]`);
    const payload = asObj(e.payload, `auditLedger.data[${idx}].payload`);
    return {
      id: asNonEmptyStr(e.id, `auditLedger.data[${idx}].id`),
      eventType: asNonEmptyStr(e.eventType, `auditLedger.data[${idx}].eventType`),
      sourceId: asNonEmptyStr(e.sourceId, `auditLedger.data[${idx}].sourceId`),
      actorId: asNonEmptyStr(e.actorId, `auditLedger.data[${idx}].actorId`),
      actorName: asNullableStr(e.actorName, `auditLedger.data[${idx}].actorName`),
      payload,
      createdAt: asNonEmptyStr(e.createdAt, `auditLedger.data[${idx}].createdAt`),
    };
  });

  return {
    data,
    page: {
      nextCursor: asNullableStr(page.nextCursor, 'auditLedger.page.nextCursor'),
      hasMore: asBool(page.hasMore, 'auditLedger.page.hasMore'),
    },
    summary: {
      totalMatching: asNonNegInt(summary.totalMatching, 'auditLedger.summary.totalMatching'),
    },
  };
}

export function decodeGlobalSearchEnvelope(raw: unknown): { data: ServerGlobalSearch } {
  const env = asObj(raw, 'globalSearchEnvelope');
  const d = asObj(env.data, 'globalSearchEnvelope.data');
  if (!Array.isArray(d.products)) bad('search.products must be an array');
  if (!Array.isArray(d.parties)) bad('search.parties must be an array');
  if (!Array.isArray(d.sales)) bad('search.sales must be an array');
  if (!Array.isArray(d.purchases)) bad('search.purchases must be an array');
  if (!Array.isArray(d.expenses)) bad('search.expenses must be an array');

  return {
    data: {
      query: asStr(d.query, 'search.query'),
      products: d.products.map((item, idx) => {
        const p = asObj(item, `search.products[${idx}]`);
        const cost = asOptionalInt(p.purchasePriceMinor, `search.products[${idx}].purchasePriceMinor`);
        return {
          id: asNonEmptyStr(p.id, `products[${idx}].id`),
          name: asNonEmptyStr(p.name, `products[${idx}].name`),
          sku: asNullableStr(p.sku, `products[${idx}].sku`),
          barcode: asNullableStr(p.barcode, `products[${idx}].barcode`),
          sellingPriceMinor: asNonNegInt(p.sellingPriceMinor, `products[${idx}].sellingPriceMinor`),
          ...(cost !== undefined ? { purchasePriceMinor: cost } : {}),
          stockQty: asInt(p.stockQty, `products[${idx}].stockQty`),
        };
      }),
      parties: d.parties.map((item, idx) => {
        const p = asObj(item, `search.parties[${idx}]`);
        if (!Array.isArray(p.roles)) bad(`search.parties[${idx}].roles must be an array`);
        return {
          id: asNonEmptyStr(p.id, `parties[${idx}].id`),
          name: asNonEmptyStr(p.name, `parties[${idx}].name`),
          phone: asNullableStr(p.phone, `parties[${idx}].phone`),
          roles: p.roles.map((r, rIdx) => asNonEmptyStr(r, `parties[${idx}].roles[${rIdx}]`)),
          status: asNonEmptyStr(p.status, `parties[${idx}].status`),
        };
      }),
      sales: d.sales.map((item, idx) => {
        const s = asObj(item, `search.sales[${idx}]`);
        return {
          id: asNonEmptyStr(s.id, `sales[${idx}].id`),
          number: asNonEmptyStr(s.number, `sales[${idx}].number`),
          customerName: asNonEmptyStr(s.customerName, `sales[${idx}].customerName`),
          businessDate: asDateStr(s.businessDate, `sales[${idx}].businessDate`),
          grandTotalMinor: asNonNegInt(s.grandTotalMinor, `sales[${idx}].grandTotalMinor`),
          status: asNonEmptyStr(s.status, `sales[${idx}].status`),
        };
      }),
      purchases: d.purchases.map((item, idx) => {
        const p = asObj(item, `search.purchases[${idx}]`);
        const total = asOptionalInt(p.grandTotalMinor, `search.purchases[${idx}].grandTotalMinor`);
        return {
          id: asNonEmptyStr(p.id, `purchases[${idx}].id`),
          number: asNonEmptyStr(p.number, `purchases[${idx}].number`),
          supplierName: asNonEmptyStr(p.supplierName, `purchases[${idx}].supplierName`),
          businessDate: asDateStr(p.businessDate, `purchases[${idx}].businessDate`),
          ...(total !== undefined ? { grandTotalMinor: total } : {}),
          status: asNonEmptyStr(p.status, `purchases[${idx}].status`),
        };
      }),
      expenses: d.expenses.map((item, idx) => {
        const e = asObj(item, `search.expenses[${idx}]`);
        return {
          id: asNonEmptyStr(e.id, `expenses[${idx}].id`),
          number: asNonEmptyStr(e.number, `expenses[${idx}].number`),
          title: asNonEmptyStr(e.title, `expenses[${idx}].title`),
          categoryName: asNonEmptyStr(e.categoryName, `expenses[${idx}].categoryName`),
          businessDate: asDateStr(e.businessDate, `expenses[${idx}].businessDate`),
          totalMinor: asNonNegInt(e.totalMinor, `expenses[${idx}].totalMinor`),
          status: asNonEmptyStr(e.status, `expenses[${idx}].status`),
        };
      }),
      ...('quotations' in d
        ? (() => {
            if (!Array.isArray(d.quotations)) bad('search.quotations must be an array');
            return {
              quotations: d.quotations.map((item, idx) => {
                const q = asObj(item, `search.quotations[${idx}]`);
                return {
                  id: asNonEmptyStr(q.id, `quotations[${idx}].id`),
                  number: asNonEmptyStr(q.number, `quotations[${idx}].number`),
                  customerName: asNonEmptyStr(q.customerName, `quotations[${idx}].customerName`),
                  businessDate: asDateStr(q.businessDate, `quotations[${idx}].businessDate`),
                  validUntil: asDateStr(q.validUntil, `quotations[${idx}].validUntil`),
                  grandTotalMinor: asNonNegInt(q.grandTotalMinor, `quotations[${idx}].grandTotalMinor`),
                  status: asNonEmptyStr(q.status, `quotations[${idx}].status`),
                };
              }),
            };
          })()
        : {}),
      ...('warrantyClaims' in d
        ? (() => {
            if (!Array.isArray(d.warrantyClaims)) bad('search.warrantyClaims must be an array');
            return {
              warrantyClaims: d.warrantyClaims.map((item, idx) => {
                const w = asObj(item, `search.warrantyClaims[${idx}]`);
                return {
                  id: asNonEmptyStr(w.id, `warrantyClaims[${idx}].id`),
                  number: asNonEmptyStr(w.number, `warrantyClaims[${idx}].number`),
                  customerName: asNonEmptyStr(w.customerName, `warrantyClaims[${idx}].customerName`),
                  productName: asNonEmptyStr(w.productName, `warrantyClaims[${idx}].productName`),
                  serialNo: asNullableStr(w.serialNo, `warrantyClaims[${idx}].serialNo`),
                  claimDate: asDateStr(w.claimDate, `warrantyClaims[${idx}].claimDate`),
                  status: asNonEmptyStr(w.status, `warrantyClaims[${idx}].status`),
                };
              }),
            };
          })()
        : {}),
      ...('reconciliations' in d
        ? (() => {
            if (!Array.isArray(d.reconciliations)) bad('search.reconciliations must be an array');
            return {
              reconciliations: d.reconciliations.map((item, idx) => {
                const r = asObj(item, `search.reconciliations[${idx}]`);
                return {
                  id: asNonEmptyStr(r.id, `reconciliations[${idx}].id`),
                  number: asNonEmptyStr(r.number, `reconciliations[${idx}].number`),
                  accountId: asNonEmptyStr(r.accountId, `reconciliations[${idx}].accountId`),
                  accountName: asNonEmptyStr(r.accountName, `reconciliations[${idx}].accountName`),
                  accountType: asNonEmptyStr(r.accountType, `reconciliations[${idx}].accountType`),
                  fromDate: asDateStr(r.fromDate, `reconciliations[${idx}].fromDate`),
                  toDate: asDateStr(r.toDate, `reconciliations[${idx}].toDate`),
                  status: asNonEmptyStr(r.status, `reconciliations[${idx}].status`),
                };
              }),
            };
          })()
        : {}),
    },
  };
}

// --- Typed API Clients ---

export type OpsJsonTransport = <T>(input: ApiRequest, decode: (raw: unknown) => T) => Promise<T>;

export async function fetchDashboardSummary(
  accessToken: string,
  opts?: { signal?: AbortSignal; transport?: OpsJsonTransport },
): Promise<ServerDashboardSummary> {
  const send = opts?.transport ?? requestJson;
  const res = await send(
    { method: 'GET', path: '/api/v1/dashboard/summary', accessToken, signal: opts?.signal },
    decodeDashboardSummaryEnvelope,
  );
  return res.data;
}

export async function fetchDaybook(
  accessToken: string,
  query: DaybookQuery = {},
  opts?: { signal?: AbortSignal; transport?: OpsJsonTransport },
): Promise<ServerDaybook> {
  const send = opts?.transport ?? requestJson;
  const params = new URLSearchParams();
  if (query.fromDate) params.set('fromDate', query.fromDate);
  if (query.toDate) params.set('toDate', query.toDate);
  if (query.sourceType) params.set('sourceType', query.sourceType);
  if (query.search?.trim()) params.set('search', query.search.trim());
  if (query.cursor) params.set('cursor', query.cursor);
  if (query.limit) params.set('limit', String(query.limit));
  const path: `/api/v1/${string}` = params.toString() ? `/api/v1/daybook?${params.toString()}` : '/api/v1/daybook';
  return send({ method: 'GET', path, accessToken, signal: opts?.signal }, decodeDaybook);
}

export async function fetchAuditLedger(
  accessToken: string,
  query: AuditLedgerQuery = {},
  opts?: { signal?: AbortSignal; transport?: OpsJsonTransport },
): Promise<ServerAuditLedger> {
  const send = opts?.transport ?? requestJson;
  const params = new URLSearchParams();
  if (query.eventType?.trim()) params.set('eventType', query.eventType.trim());
  if (query.actorId?.trim()) params.set('actorId', query.actorId.trim());
  if (query.fromDate) params.set('fromDate', query.fromDate);
  if (query.toDate) params.set('toDate', query.toDate);
  if (query.search?.trim()) params.set('search', query.search.trim());
  if (query.cursor) params.set('cursor', query.cursor);
  if (query.limit) params.set('limit', String(query.limit));
  const path: `/api/v1/${string}` = params.toString()
    ? `/api/v1/audit-ledger?${params.toString()}`
    : '/api/v1/audit-ledger';
  return send({ method: 'GET', path, accessToken, signal: opts?.signal }, decodeAuditLedger);
}

export async function fetchGlobalSearch(
  accessToken: string,
  q: string,
  opts?: { limit?: number; signal?: AbortSignal; transport?: OpsJsonTransport },
): Promise<ServerGlobalSearch> {
  const trimmed = q.trim();
  const send = opts?.transport ?? requestJson;
  const params = new URLSearchParams({ q: trimmed });
  if (opts?.limit) params.set('limit', String(opts.limit));
  const res = await send(
    { method: 'GET', path: `/api/v1/search?${params.toString()}`, accessToken, signal: opts?.signal },
    decodeGlobalSearchEnvelope,
  );
  return res.data;
}

function formatTaka(minor: number): string {
  const taka = minor / 100;
  return `৳${taka.toLocaleString('en-US', { minimumFractionDigits: minor % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
}

export function mapGlobalSearchToOptions(data: ServerGlobalSearch): ConnectedSearchOption[] {
  const items: ConnectedSearchOption[] = [];

  for (const p of data.products) {
    const parts = [
      p.sku ? `SKU ${p.sku}` : null,
      formatTaka(p.sellingPriceMinor),
      `Stock ${(p.stockQty / 1000).toLocaleString('en-US', { maximumFractionDigits: 3 })}`,
    ].filter(Boolean);
    items.push({
      id: p.id,
      kind: 'Product',
      kindBn: 'পণ্য',
      label: p.name,
      helper: parts.join(' · '),
      path: `/app/products?q=${encodeURIComponent(p.name)}`,
    });
  }

  for (const party of data.parties) {
    const parts = [party.roles.join(', '), party.phone].filter(Boolean);
    items.push({
      id: party.id,
      kind: 'Party',
      kindBn: 'পার্টি',
      label: party.name,
      helper: parts.join(' · ') || party.status,
      path: `/app/parties?q=${encodeURIComponent(party.name)}`,
    });
  }

  for (const s of data.sales) {
    items.push({
      id: s.id,
      kind: 'Sale',
      kindBn: 'বিক্রি',
      label: `${s.number} · ${s.customerName}`,
      helper: `${s.businessDate} · ${formatTaka(s.grandTotalMinor)} · ${s.status}`,
      path: `/app/sales?invoice=${encodeURIComponent(s.id)}`,
    });
  }

  for (const b of data.purchases) {
    const parts = [
      b.businessDate,
      b.grandTotalMinor !== undefined ? formatTaka(b.grandTotalMinor) : null,
      b.status,
    ].filter(Boolean);
    items.push({
      id: b.id,
      kind: 'Purchase',
      kindBn: 'ক্রয়',
      label: `${b.number} · ${b.supplierName}`,
      helper: parts.join(' · '),
      path: `/app/purchases?purchase=${encodeURIComponent(b.id)}`,
    });
  }

  for (const e of data.expenses) {
    items.push({
      id: e.id,
      kind: 'Expense',
      kindBn: 'খরচ',
      label: `${e.number} · ${e.title}`,
      helper: `${e.categoryName} · ${e.businessDate} · ${formatTaka(e.totalMinor)}`,
      path: `/app/expenses?q=${encodeURIComponent(e.number)}`,
    });
  }

  for (const q of data.quotations ?? []) {
    items.push({
      id: q.id,
      kind: 'Quotation',
      kindBn: 'কোটেশন',
      label: `${q.number} · ${q.customerName}`,
      helper: `${q.businessDate} · ${formatTaka(q.grandTotalMinor)} · ${q.status}`,
      path: `/app/quotations?quote=${encodeURIComponent(q.id)}`,
    });
  }

  for (const w of data.warrantyClaims ?? []) {
    items.push({
      id: w.id,
      kind: 'Warranty',
      kindBn: 'ওয়ারেন্টি',
      label: `${w.number} · ${w.productName}`,
      helper: [w.customerName, w.serialNo, w.claimDate, w.status].filter(Boolean).join(' · '),
      path: `/app/warranty?claim=${encodeURIComponent(w.id)}`,
    });
  }

  for (const r of data.reconciliations ?? []) {
    items.push({
      id: r.id,
      kind: 'Reconciliation',
      kindBn: 'রিকনসিলিয়েশন',
      label: `${r.number} · ${r.accountName}`,
      helper: `${r.fromDate} → ${r.toDate} · ${r.status}`,
      path: `/app/reconciliation?id=${encodeURIComponent(r.id)}`,
    });
  }

  return items;
}
