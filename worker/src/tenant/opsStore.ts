import { DomainError } from '../http/envelope.ts';
import type { PermissionCode } from '../domain/permissions.ts';
import {
  validateAuditLedgerQuery,
  validateDaybookQuery,
  validateGlobalSearchQuery,
} from '../domain/expenseOpsValidation.ts';
import {
  escapeLike,
  isCashSessionEnabled,
  readTenantBusinessDate,
  requirePerm,
  type MoneyStoreContext,
} from './moneyStore.ts';

// ============================================================================
// 1. Operational Dashboard Summary (MOD-015) — strictly RBAC-scoped per section
//    (Reports / Analytics remain excluded per standing owner rule)
// ============================================================================

export interface DashboardSalesTodayDto {
  invoiceCount: number;
  salesTotalMinor: number;
  collectedMinor: number;
  dueMinor: number;
  grossProfitMinor?: number;
}

export interface DashboardPurchasesTodayDto {
  billCount: number;
  totalMinor?: number;
  dueMinor?: number;
}

export interface DashboardExpensesTodayDto {
  expenseCount: number;
  totalMinor: number;
  paidMinor: number;
  unpaidTotalMinor: number;
}

export interface DashboardMoneyBalancesDto {
  cashTotalMinor: number | null;
  bankTotalMinor: number | null;
  mfsTotalMinor: number | null;
  cashSessionEnabled: boolean;
  cashSessionOpen: boolean;
}

export interface DashboardPartyStandingDto {
  customerReceivableMinor: number | null;
  supplierPayableMinor: number | null;
  expensePayableMinor: number | null;
}

export interface DashboardLowStockItemDto {
  productId: string;
  name: string;
  sku: string | null;
  stockQty: number;
  minStockQty: number;
  unitName: string;
}

export interface DashboardInventoryAlertsDto {
  lowStockCount: number;
  zeroStockCount: number;
  expiringSoonCount: number;
  expiredLotsCount: number;
  lowStockItems: DashboardLowStockItemDto[];
}

export interface DashboardRecentActivityDto {
  kind: 'SALE' | 'PURCHASE' | 'EXPENSE';
  id: string;
  number: string;
  label: string;
  businessDate: string;
  status: string;
  amountMinor?: number;
  createdAt: string;
}

export interface DashboardSummaryDto {
  businessDate: string;
  salesToday: DashboardSalesTodayDto | null;
  purchasesToday: DashboardPurchasesTodayDto | null;
  expensesToday: DashboardExpensesTodayDto | null;
  moneyBalances: DashboardMoneyBalancesDto | null;
  partyStanding: DashboardPartyStandingDto;
  inventoryAlerts: DashboardInventoryAlertsDto | null;
  recentActivity: DashboardRecentActivityDto[];
}

function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function readDashboardSummary(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
): DashboardSummaryDto {
  const today = readTenantBusinessDate(ctx.sql);
  const canViewCost = permissions.has('inventory.cost.view');

  // 1. Sales today
  let salesToday: DashboardSalesTodayDto | null = null;
  if (permissions.has('sale.invoice.view')) {
    const row = ctx.sql
      .exec<{
        cnt: number;
        total: number;
        collected: number;
        due: number;
        cogs: number;
      }>(
        `SELECT COUNT(*) AS cnt,
                COALESCE(SUM(grand_total_minor), 0) AS total,
                COALESCE(SUM(paid_minor), 0) AS collected,
                COALESCE(SUM(due_minor), 0) AS due,
                COALESCE(SUM(cogs_minor), 0) AS cogs
         FROM sales
         WHERE status = 'POSTED' AND business_date = ?`,
        today,
      )
      .one();
    salesToday = {
      invoiceCount: row.cnt,
      salesTotalMinor: row.total,
      collectedMinor: row.collected,
      dueMinor: row.due,
      ...(canViewCost ? { grossProfitMinor: row.total - row.cogs } : {}),
    };
  }

  // 2. Purchases today
  let purchasesToday: DashboardPurchasesTodayDto | null = null;
  if (permissions.has('purchase.bill.view')) {
    const row = ctx.sql
      .exec<{ cnt: number; total: number; due: number }>(
        `SELECT COUNT(*) AS cnt,
                COALESCE(SUM(grand_total_minor), 0) AS total,
                COALESCE(SUM(due_minor), 0) AS due
         FROM purchases
         WHERE status = 'POSTED' AND business_date = ?`,
        today,
      )
      .one();
    purchasesToday = {
      billCount: row.cnt,
      ...(canViewCost ? { totalMinor: row.total, dueMinor: row.due } : {}),
    };
  }

  // 3. Expenses today + total unpaid
  let expensesToday: DashboardExpensesTodayDto | null = null;
  if (permissions.has('expense.record.view')) {
    const todayRow = ctx.sql
      .exec<{ cnt: number; total: number; paid: number }>(
        `SELECT COUNT(*) AS cnt,
                COALESCE(SUM(total_minor), 0) AS total,
                COALESCE(SUM(paid_minor), 0) AS paid
         FROM expenses
         WHERE status = 'POSTED' AND business_date = ?`,
        today,
      )
      .one();
    const unpaidRow = ctx.sql
      .exec<{ unpaid: number }>(
        `SELECT COALESCE(SUM(due_minor), 0) AS unpaid FROM expenses WHERE status = 'POSTED' AND due_minor > 0`,
      )
      .one();
    expensesToday = {
      expenseCount: todayRow.cnt,
      totalMinor: todayRow.total,
      paidMinor: todayRow.paid,
      unpaidTotalMinor: unpaidRow.unpaid,
    };
  }

  // 4. Money balances (Cash / Bank / MFS) + Cash Session status
  let moneyBalances: DashboardMoneyBalancesDto | null = null;
  const canCash = permissions.has('cash.account.view') || permissions.has('money.account.manage');
  const canBank = permissions.has('bank.account.view') || permissions.has('money.account.manage');
  if (canCash || canBank || permissions.has('cash.daily.view')) {
    const cashSessionEnabled = isCashSessionEnabled(ctx.sql);
    const openSession = ctx.sql
      .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM cash_sessions WHERE status = 'OPEN'`)
      .one();

    let cashTotalMinor: number | null = null;
    let bankTotalMinor: number | null = null;
    let mfsTotalMinor: number | null = null;

    if (canCash) {
      const cashRow = ctx.sql
        .exec<{ bal: number }>(
          `SELECT COALESCE(SUM(jl.amount_signed_minor), 0) AS bal
           FROM money_accounts ma
           LEFT JOIN journal_lines jl ON jl.account_code = ma.gl_account_code
           WHERE ma.status = 'ACTIVE' AND ma.type = 'CASH'`,
        )
        .one();
      cashTotalMinor = cashRow.bal;
    }
    if (canBank) {
      const bankRow = ctx.sql
        .exec<{ bal: number }>(
          `SELECT COALESCE(SUM(jl.amount_signed_minor), 0) AS bal
           FROM money_accounts ma
           LEFT JOIN journal_lines jl ON jl.account_code = ma.gl_account_code
           WHERE ma.status = 'ACTIVE' AND ma.type = 'BANK'`,
        )
        .one();
      const mfsRow = ctx.sql
        .exec<{ bal: number }>(
          `SELECT COALESCE(SUM(jl.amount_signed_minor), 0) AS bal
           FROM money_accounts ma
           LEFT JOIN journal_lines jl ON jl.account_code = ma.gl_account_code
           WHERE ma.status = 'ACTIVE' AND ma.type = 'MFS'`,
        )
        .one();
      bankTotalMinor = bankRow.bal;
      mfsTotalMinor = mfsRow.bal;
    }

    moneyBalances = {
      cashTotalMinor,
      bankTotalMinor,
      mfsTotalMinor,
      cashSessionEnabled,
      cashSessionOpen: openSession.cnt > 0,
    };
  }

  // 5. Party & Expense Payable standing (from authoritative GL control accounts)
  let customerReceivableMinor: number | null = null;
  if (permissions.has('party.customer.view')) {
    const ar = ctx.sql
      .exec<{ bal: number }>(`SELECT COALESCE(SUM(amount_signed_minor), 0) AS bal FROM journal_lines WHERE account_code = 'AR'`)
      .one();
    customerReceivableMinor = Math.max(0, ar.bal);
  }
  let supplierPayableMinor: number | null = null;
  if (permissions.has('party.supplier.view')) {
    const ap = ctx.sql
      .exec<{ bal: number }>(`SELECT COALESCE(SUM(amount_signed_minor), 0) AS bal FROM journal_lines WHERE account_code = 'AP'`)
      .one();
    // AP has CREDIT normal side, so negative signed balance = payable owed to suppliers
    supplierPayableMinor = Math.max(0, -ap.bal);
  }
  let expensePayableMinor: number | null = null;
  if (permissions.has('expense.record.view')) {
    const ep = ctx.sql
      .exec<{ bal: number }>(
        `SELECT COALESCE(SUM(amount_signed_minor), 0) AS bal FROM journal_lines WHERE account_code = 'EXPENSE_PAYABLE'`,
      )
      .one();
    expensePayableMinor = Math.max(0, -ep.bal);
  }

  // 6. Inventory alerts
  let inventoryAlerts: DashboardInventoryAlertsDto | null = null;
  if (permissions.has('inventory.stock.view')) {
    const soonDate = addDaysIso(today, 30);
    const counts = ctx.sql
      .exec<{ low_cnt: number; zero_cnt: number }>(
        `SELECT COALESCE(SUM(CASE WHEN stock_qty_milli > 0 AND min_stock_milli > 0 AND stock_qty_milli <= min_stock_milli THEN 1 ELSE 0 END), 0) AS low_cnt,
                COALESCE(SUM(CASE WHEN stock_qty_milli <= 0 THEN 1 ELSE 0 END), 0) AS zero_cnt
         FROM products
         WHERE status = 'ACTIVE'`,
      )
      .one();
    const expiryCounts = ctx.sql
      .exec<{ expired_cnt: number; soon_cnt: number }>(
        `SELECT COALESCE(SUM(CASE WHEN expiry_date < ? THEN 1 ELSE 0 END), 0) AS expired_cnt,
                COALESCE(SUM(CASE WHEN expiry_date >= ? AND expiry_date <= ? THEN 1 ELSE 0 END), 0) AS soon_cnt
         FROM stock_lots
         WHERE status = 'OPEN' AND qty_remaining_milli > 0 AND expiry_date IS NOT NULL`,
        today,
        today,
        soonDate,
      )
      .one();
    const lowItems = ctx.sql
      .exec<{
        id: string;
        name: string;
        sku: string | null;
        stock_qty_milli: number;
        min_stock_milli: number;
        unit_name: string | null;
      }>(
        `SELECT p.id, p.name, p.sku, p.stock_qty_milli, p.min_stock_milli, u.name AS unit_name
         FROM products p
         LEFT JOIN units u ON u.id = p.base_unit_id
         WHERE p.status = 'ACTIVE' AND (p.stock_qty_milli <= 0 OR (p.min_stock_milli > 0 AND p.stock_qty_milli <= p.min_stock_milli))
         ORDER BY p.stock_qty_milli ASC, p.name ASC
         LIMIT 5`,
      )
      .toArray()
      .map((r) => ({
        productId: r.id,
        name: r.name,
        sku: r.sku,
        stockQty: r.stock_qty_milli,
        minStockQty: r.min_stock_milli,
        unitName: r.unit_name ?? 'Piece',
      }));

    inventoryAlerts = {
      lowStockCount: counts.low_cnt,
      zeroStockCount: counts.zero_cnt,
      expiringSoonCount: expiryCounts.soon_cnt,
      expiredLotsCount: expiryCounts.expired_cnt,
      lowStockItems: lowItems,
    };
  }

  // 7. Recent activity across permitted modules (top 10 sorted by createdAt DESC)
  const activity: DashboardRecentActivityDto[] = [];
  if (permissions.has('sale.invoice.view')) {
    const recentSales = ctx.sql
      .exec<{
        id: string;
        invoice_no: string;
        customer_name: string;
        business_date: string;
        status: string;
        grand_total_minor: number;
        created_at: string;
      }>(
        `SELECT id, invoice_no, customer_name, business_date, status, grand_total_minor, created_at
         FROM sales
         ORDER BY created_at DESC, id DESC
         LIMIT 6`,
      )
      .toArray();
    for (const s of recentSales) {
      activity.push({
        kind: 'SALE',
        id: s.id,
        number: s.invoice_no,
        label: s.customer_name,
        businessDate: s.business_date,
        status: s.status,
        amountMinor: s.grand_total_minor,
        createdAt: s.created_at,
      });
    }
  }
  if (permissions.has('purchase.bill.view')) {
    const recentPurchases = ctx.sql
      .exec<{
        id: string;
        number: string;
        supplier_name: string;
        business_date: string;
        status: string;
        grand_total_minor: number;
        created_at: string;
      }>(
        `SELECT id, number, supplier_name, business_date, status, grand_total_minor, created_at
         FROM purchases
         ORDER BY created_at DESC, id DESC
         LIMIT 6`,
      )
      .toArray();
    for (const p of recentPurchases) {
      activity.push({
        kind: 'PURCHASE',
        id: p.id,
        number: p.number,
        label: p.supplier_name,
        businessDate: p.business_date,
        status: p.status,
        ...(canViewCost ? { amountMinor: p.grand_total_minor } : {}),
        createdAt: p.created_at,
      });
    }
  }
  if (permissions.has('expense.record.view')) {
    const recentExpenses = ctx.sql
      .exec<{
        id: string;
        number: string;
        title: string;
        business_date: string;
        status: string;
        total_minor: number;
        created_at: string;
      }>(
        `SELECT id, number, title, business_date, status, total_minor, created_at
         FROM expenses
         ORDER BY created_at DESC, id DESC
         LIMIT 6`,
      )
      .toArray();
    for (const e of recentExpenses) {
      activity.push({
        kind: 'EXPENSE',
        id: e.id,
        number: e.number,
        label: e.title,
        businessDate: e.business_date,
        status: e.status,
        amountMinor: e.total_minor,
        createdAt: e.created_at,
      });
    }
  }

  activity.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));

  return {
    businessDate: today,
    salesToday,
    purchasesToday,
    expensesToday,
    moneyBalances,
    partyStanding: {
      customerReceivableMinor,
      supplierPayableMinor,
      expensePayableMinor,
    },
    inventoryAlerts,
    recentActivity: activity.slice(0, 10),
  };
}

// ============================================================================
// 2. Daybook (MOD-016) — Authoritative Double-Entry Journal Register
// ============================================================================

export interface DaybookLineDto {
  id: string;
  accountCode: string;
  accountName: string;
  amountSignedMinor: number;
}

export interface DaybookEntryDto {
  id: string;
  sourceType: string;
  sourceId: string;
  businessDate: string;
  createdAt: string;
  totalDebitMinor: number;
  totalCreditMinor: number;
  lines: DaybookLineDto[];
}

export interface DaybookDto {
  data: DaybookEntryDto[];
  page: { nextCursor: string | null; hasMore: boolean };
  summary: {
    entryCount: number;
    totalDebitMinor: number;
    totalCreditMinor: number;
  };
}

function readTenantTimezone(sql: SqlStorage): string {
  const row = sql
    .exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'timezone' LIMIT 1")
    .toArray()[0];
  return row?.value || 'Asia/Dhaka';
}

function getTimezoneOffsetMs(utcMs: number, timeZone: string): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(utcMs));
    const map: Record<string, string> = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = p.value;
    }
    const asUtc = Date.UTC(
      Number(map.year),
      Number(map.month) - 1,
      Number(map.day),
      Number(map.hour),
      Number(map.minute),
      Number(map.second),
    );
    return asUtc - utcMs;
  } catch {
    return 0;
  }
}

function localDateStartUtcIso(isoDate: string, timeZone: string): string {
  const naiveUtc = Date.parse(`${isoDate}T00:00:00.000Z`);
  const off1 = getTimezoneOffsetMs(naiveUtc, timeZone);
  const adjusted = naiveUtc - off1;
  const off2 = getTimezoneOffsetMs(adjusted, timeZone);
  return new Date(naiveUtc - off2).toISOString();
}

function localDateEndUtcIso(isoDate: string, timeZone: string): string {
  const nextDate = addDaysIso(isoDate, 1);
  return localDateStartUtcIso(nextDate, timeZone);
}

export function listDaybook(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  rawQuery: Record<string, string | undefined>,
): DaybookDto {
  const hasAuditView = permissions.has('audit.event.view');
  if (!permissions.has('cash.daily.view') && !hasAuditView) {
    throw new DomainError('FORBIDDEN', 'Missing permission: cash.daily.view or audit.event.view', 403);
  }
  const query = validateDaybookQuery(rawQuery);
  const canViewCost = permissions.has('inventory.cost.view');

  const clauses: string[] = [];
  const params: SqlStorageValue[] = [];

  // Strict cost-redaction guard (always enforced when inventory.cost.view is absent)
  if (!canViewCost) {
    clauses.push(
      `je.source_type NOT IN ('PURCHASE', 'PURCHASE_LANDED_COST', 'PURCHASE_VOID', 'PURCHASE_RETURN', 'INVENTORY_ADJUSTMENT', 'STOCK_OPENING', 'OPENING_STOCK_IMPORT', 'WARRANTY_REPLACEMENT')`,
    );
  }

  // Per-module & per-account-type RBAC scoping when caller does not hold audit.event.view
  if (!hasAuditView) {
    const allowedSourceTypes: string[] = [];
    const canCash =
      permissions.has('cash.account.view') ||
      permissions.has('money.account.manage') ||
      permissions.has('cash.daily.view');
    const canBank = permissions.has('bank.account.view') || permissions.has('money.account.manage');

    if (permissions.has('sale.invoice.view')) {
      allowedSourceTypes.push('SALE', 'SALE_VOID', 'SALE_RETURN', 'SALES_RETURN', 'WARRANTY_REFUND', 'WARRANTY_RECOVERY');
      if (canViewCost) {
        allowedSourceTypes.push('WARRANTY_REPLACEMENT');
      }
    }
    if (permissions.has('party.customer.view')) {
      allowedSourceTypes.push('CUSTOMER_PAYMENT', 'CUSTOMER_PAYMENT_VOID', 'OPENING_BALANCE', 'OPENING_BALANCE_REVERSAL');
    }
    if (permissions.has('party.supplier.view')) {
      allowedSourceTypes.push('SUPPLIER_PAYMENT', 'SUPPLIER_PAYMENT_VOID', 'OPENING_BALANCE', 'OPENING_BALANCE_REVERSAL');
    }
    if (permissions.has('expense.record.view')) {
      allowedSourceTypes.push('EXPENSE', 'EXPENSE_PAYMENT', 'EXPENSE_VOID');
    }
    if (permissions.has('purchase.bill.view') && canViewCost) {
      allowedSourceTypes.push('PURCHASE', 'PURCHASE_LANDED_COST', 'PURCHASE_VOID', 'PURCHASE_RETURN');
    }
    if (permissions.has('inventory.stock.view') && canViewCost) {
      allowedSourceTypes.push('INVENTORY_ADJUSTMENT', 'STOCK_OPENING', 'OPENING_STOCK_IMPORT');
    }
    if (canCash || canBank) {
      allowedSourceTypes.push(
        'CASH_SESSION_OPEN',
        'CASH_SESSION_CLOSE_VARIANCE',
        'CASH_SESSION_REOPEN_REVERSAL',
      );
    }
    if (permissions.has('cash.account.view') || canBank) {
      allowedSourceTypes.push('MONEY_ACCOUNT_OPENING', 'MONEY_MOVEMENT');
    }

    const uniqueAllowed = [...new Set(allowedSourceTypes)];
    if (uniqueAllowed.length === 0) {
      return {
        data: [],
        page: { nextCursor: null, hasMore: false },
        summary: { entryCount: 0, totalDebitMinor: 0, totalCreditMinor: 0 },
      };
    }
    clauses.push(`je.source_type IN (${uniqueAllowed.map(() => '?').join(', ')})`);
    params.push(...uniqueAllowed);

    // Prevent BANK/MFS/LOAN account exposure without bank.account.view / money.account.manage
    if (!canBank) {
      clauses.push(
        `NOT EXISTS (SELECT 1 FROM journal_lines jlb WHERE jlb.entry_id = je.id AND (jlb.account_code LIKE 'BANK:%' OR jlb.account_code LIKE 'MFS:%' OR jlb.account_code LIKE 'LOAN:%'))`,
      );
    }
    // Prevent AP exposure for customer-only staff or AR exposure for supplier-only staff on opening balances
    if (!permissions.has('party.supplier.view')) {
      clauses.push(
        `NOT EXISTS (SELECT 1 FROM journal_lines jlap WHERE jlap.entry_id = je.id AND jlap.account_code = 'AP')`,
      );
    }
    if (!permissions.has('party.customer.view') && !permissions.has('sale.invoice.view')) {
      clauses.push(
        `NOT EXISTS (SELECT 1 FROM journal_lines jlar WHERE jlar.entry_id = je.id AND jlar.account_code = 'AR')`,
      );
    }
  }

  if (query.fromDate) {
    clauses.push('je.business_date >= ?');
    params.push(query.fromDate);
  }
  if (query.toDate) {
    clauses.push('je.business_date <= ?');
    params.push(query.toDate);
  }
  if (query.sourceType) {
    clauses.push('je.source_type = ?');
    params.push(query.sourceType);
  }
  if (query.search) {
    const like = `%${escapeLike(query.search.toLowerCase())}%`;
    const costLineGuard = canViewCost ? '' : ` AND jl2.account_code NOT IN ('COGS', 'INVENTORY')`;
    clauses.push(
      `(LOWER(je.source_type) LIKE ? ESCAPE '\\' OR LOWER(je.source_id) LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM journal_lines jl2 WHERE jl2.entry_id = je.id${costLineGuard} AND LOWER(jl2.account_code) LIKE ? ESCAPE '\\'))`,
    );
    params.push(like, like, like);
  }

  const baseWhere = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const summaryLineJoinGuard = canViewCost ? '' : ` AND jl.account_code NOT IN ('COGS', 'INVENTORY')`;

  const summaryRow = ctx.sql
    .exec<{ entry_cnt: number; total_debit: number; total_credit: number }>(
      `SELECT COUNT(DISTINCT je.id) AS entry_cnt,
              COALESCE(SUM(CASE WHEN jl.amount_signed_minor > 0 THEN jl.amount_signed_minor ELSE 0 END), 0) AS total_debit,
              COALESCE(SUM(CASE WHEN jl.amount_signed_minor < 0 THEN -jl.amount_signed_minor ELSE 0 END), 0) AS total_credit
       FROM journal_entries je
       LEFT JOIN journal_lines jl ON jl.entry_id = je.id${summaryLineJoinGuard}
       ${baseWhere}`,
      ...params,
    )
    .one();

  const pageClauses = [...clauses];
  const pageParams = [...params];
  if (query.cursor) {
    const cur = ctx.sql
      .exec<{ business_date: string; id: string }>(
        'SELECT business_date, id FROM journal_entries WHERE id = ? LIMIT 1',
        query.cursor,
      )
      .toArray()[0];
    if (cur) {
      pageClauses.push('(je.business_date < ? OR (je.business_date = ? AND je.id < ?))');
      pageParams.push(cur.business_date, cur.business_date, cur.id);
    } else {
      pageClauses.push('je.id < ?');
      pageParams.push(query.cursor);
    }
  }
  const pageWhere = pageClauses.length > 0 ? `WHERE ${pageClauses.join(' AND ')}` : '';

  const entries = ctx.sql
    .exec<{
      id: string;
      source_type: string;
      source_id: string;
      business_date: string;
      created_at: string;
    }>(
      `SELECT je.id, je.source_type, je.source_id, je.business_date, je.created_at
       FROM journal_entries je
       ${pageWhere}
       ORDER BY je.business_date DESC, je.id DESC
       LIMIT ?`,
      ...pageParams,
      query.limit + 1,
    )
    .toArray();

  const hasMore = entries.length > query.limit;
  const pageEntries = hasMore ? entries.slice(0, query.limit) : entries;
  const nextCursor = hasMore ? pageEntries[pageEntries.length - 1].id : null;

  const glMap = new Map<string, string>();
  const glRows = ctx.sql.exec<{ code: string; name: string }>('SELECT code, name FROM accounts_gl').toArray();
  for (const g of glRows) glMap.set(g.code, g.name);

  const lineFilterSql = canViewCost ? '' : ` AND account_code NOT IN ('COGS', 'INVENTORY')`;
  const data: DaybookEntryDto[] = pageEntries.map((entry) => {
    const lines = ctx.sql
      .exec<{ id: string; account_code: string; amount_signed_minor: number }>(
        `SELECT id, account_code, amount_signed_minor FROM journal_lines WHERE entry_id = ?${lineFilterSql} ORDER BY id ASC`,
        entry.id,
      )
      .toArray();
    let totalDebitMinor = 0;
    let totalCreditMinor = 0;
    const mappedLines: DaybookLineDto[] = lines.map((l) => {
      if (l.amount_signed_minor > 0) totalDebitMinor += l.amount_signed_minor;
      else if (l.amount_signed_minor < 0) totalCreditMinor += -l.amount_signed_minor;
      return {
        id: l.id,
        accountCode: l.account_code,
        accountName: glMap.get(l.account_code) ?? l.account_code,
        amountSignedMinor: l.amount_signed_minor,
      };
    });
    return {
      id: entry.id,
      sourceType: entry.source_type,
      sourceId: entry.source_id,
      businessDate: entry.business_date,
      createdAt: entry.created_at,
      totalDebitMinor,
      totalCreditMinor,
      lines: mappedLines,
    };
  });

  return {
    data,
    page: { nextCursor, hasMore },
    summary: {
      entryCount: summaryRow.entry_cnt,
      totalDebitMinor: summaryRow.total_debit,
      totalCreditMinor: summaryRow.total_credit,
    },
  };
}

// ============================================================================
// 3. Audit Ledger (MOD-016) — Strictly Gated on audit.event.view
// ============================================================================

export interface AuditLedgerEntryDto {
  id: string;
  eventType: string;
  sourceId: string;
  actorId: string;
  actorName: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface AuditLedgerDto {
  data: AuditLedgerEntryDto[];
  page: { nextCursor: string | null; hasMore: boolean };
  summary: { totalMatching: number };
}

export function listAuditLedger(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  rawQuery: Record<string, string | undefined>,
): AuditLedgerDto {
  requirePerm(permissions, 'audit.event.view');
  const query = validateAuditLedgerQuery(rawQuery);
  const timeZone = readTenantTimezone(ctx.sql);

  const clauses: string[] = [];
  const params: SqlStorageValue[] = [];

  if (query.eventType) {
    clauses.push('ae.event_type = ?');
    params.push(query.eventType);
  }
  if (query.actorId) {
    clauses.push('ae.actor_id = ?');
    params.push(query.actorId);
  }
  if (query.fromDate) {
    clauses.push('ae.created_at >= ?');
    params.push(localDateStartUtcIso(query.fromDate, timeZone));
  }
  if (query.toDate) {
    clauses.push('ae.created_at < ?');
    params.push(localDateEndUtcIso(query.toDate, timeZone));
  }
  if (query.search) {
    const like = `%${escapeLike(query.search.toLowerCase())}%`;
    clauses.push(
      `(LOWER(ae.event_type) LIKE ? ESCAPE '\\' OR LOWER(ae.source_id) LIKE ? ESCAPE '\\' OR LOWER(ae.payload_json) LIKE ? ESCAPE '\\')`,
    );
    params.push(like, like, like);
  }

  const baseWhere = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const totalRow = ctx.sql
    .exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM audit_events ae ${baseWhere}`, ...params)
    .one();

  const pageClauses = [...clauses];
  const pageParams = [...params];
  if (query.cursor) {
    const cur = ctx.sql
      .exec<{ created_at: string; id: string }>('SELECT created_at, id FROM audit_events WHERE id = ? LIMIT 1', query.cursor)
      .toArray()[0];
    if (cur) {
      pageClauses.push('(ae.created_at < ? OR (ae.created_at = ? AND ae.id < ?))');
      pageParams.push(cur.created_at, cur.created_at, cur.id);
    } else {
      pageClauses.push('ae.id < ?');
      pageParams.push(query.cursor);
    }
  }
  const pageWhere = pageClauses.length > 0 ? `WHERE ${pageClauses.join(' AND ')}` : '';

  const rows = ctx.sql
    .exec<{
      id: string;
      event_type: string;
      source_id: string;
      actor_id: string;
      actor_name: string | null;
      payload_json: string;
      created_at: string;
    }>(
      `SELECT ae.id, ae.event_type, ae.source_id, ae.actor_id,
              tu.display_name AS actor_name, ae.payload_json, ae.created_at
       FROM audit_events ae
       LEFT JOIN tenant_users tu ON tu.user_id = ae.actor_id
       ${pageWhere}
       ORDER BY ae.created_at DESC, ae.id DESC
       LIMIT ?`,
      ...pageParams,
      query.limit + 1,
    )
    .toArray();

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor = hasMore ? pageRows[pageRows.length - 1].id : null;

  const data: AuditLedgerEntryDto[] = pageRows.map((r) => {
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(r.payload_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }
    return {
      id: r.id,
      eventType: r.event_type,
      sourceId: r.source_id,
      actorId: r.actor_id,
      actorName: r.actor_name,
      payload,
      createdAt: r.created_at,
    };
  });

  return {
    data,
    page: { nextCursor, hasMore },
    summary: { totalMatching: totalRow.cnt },
  };
}

// ============================================================================
// 4. Global Search (MOD-016) — Strictly RBAC-Gated Per Module
// ============================================================================

export interface GlobalSearchDto {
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
  quotations: Array<{
    id: string;
    number: string;
    customerName: string;
    businessDate: string;
    validUntil: string;
    grandTotalMinor: number;
    status: string;
  }>;
  warrantyClaims: Array<{
    id: string;
    number: string;
    customerName: string;
    productName: string;
    serialNo: string | null;
    claimDate: string;
    status: string;
  }>;
  reconciliations: Array<{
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

export function runGlobalSearch(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  rawQuery: Record<string, string | undefined>,
): GlobalSearchDto {
  const { q, limit } = validateGlobalSearchQuery(rawQuery);
  const like = `%${escapeLike(q.toLowerCase())}%`;
  const canViewCost = permissions.has('inventory.cost.view');

  const result: GlobalSearchDto = {
    query: q,
    products: [],
    parties: [],
    sales: [],
    purchases: [],
    expenses: [],
    quotations: [],
    warrantyClaims: [],
    reconciliations: [],
  };

  if (permissions.has('catalog.product.view')) {
    const prods = ctx.sql
      .exec<{
        id: string;
        name: string;
        sku: string | null;
        barcode: string | null;
        unit_price_minor: number;
        purchase_price_minor: number;
        stock_qty_milli: number;
      }>(
        `SELECT id, name, sku, barcode, unit_price_minor, purchase_price_minor, stock_qty_milli
         FROM products
         WHERE LOWER(name) LIKE ? ESCAPE '\\'
            OR LOWER(COALESCE(name_bn, '')) LIKE ? ESCAPE '\\'
            OR LOWER(COALESCE(sku, '')) LIKE ? ESCAPE '\\'
            OR LOWER(COALESCE(barcode, '')) LIKE ? ESCAPE '\\'
         ORDER BY name ASC
         LIMIT ?`,
        like,
        like,
        like,
        like,
        limit,
      )
      .toArray();
    result.products = prods.map((p) => ({
      id: p.id,
      name: p.name,
      sku: p.sku,
      barcode: p.barcode,
      sellingPriceMinor: p.unit_price_minor,
      ...(canViewCost ? { purchasePriceMinor: p.purchase_price_minor } : {}),
      stockQty: p.stock_qty_milli,
    }));
  }

  const allowedPartyRoles: string[] = [];
  if (permissions.has('party.customer.view')) allowedPartyRoles.push('CUSTOMER');
  if (permissions.has('party.supplier.view')) allowedPartyRoles.push('SUPPLIER');
  if (permissions.has('party.vendor.view')) allowedPartyRoles.push('VENDOR');

  if (allowedPartyRoles.length > 0) {
    const placeholders = allowedPartyRoles.map(() => '?').join(', ');
    const partyRows = ctx.sql
      .exec<{ id: string; name: string; phone: string | null; status: string }>(
        `SELECT DISTINCT p.id, p.name, p.phone, p.status
         FROM parties p
         JOIN party_roles pr ON pr.party_id = p.id
         WHERE pr.role IN (${placeholders})
           AND (LOWER(p.name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(p.phone, '')) LIKE ? ESCAPE '\\')
         ORDER BY p.name ASC
         LIMIT ?`,
        ...allowedPartyRoles,
        like,
        like,
        limit,
      )
      .toArray();

    result.parties = partyRows.map((p) => {
      const roles = ctx.sql
        .exec<{ role: string }>(
          `SELECT role FROM party_roles WHERE party_id = ? AND role IN (${placeholders}) ORDER BY role ASC`,
          p.id,
          ...allowedPartyRoles,
        )
        .toArray()
        .map((r) => r.role);
      return {
        id: p.id,
        name: p.name,
        phone: p.phone,
        roles,
        status: p.status,
      };
    });
  }

  if (permissions.has('sale.invoice.view')) {
    const canSearchCustomerPhone = permissions.has('party.customer.view');
    const saleWhere = canSearchCustomerPhone
      ? `LOWER(invoice_no) LIKE ? ESCAPE '\\' OR LOWER(customer_name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(customer_phone, '')) LIKE ? ESCAPE '\\'`
      : `LOWER(invoice_no) LIKE ? ESCAPE '\\' OR LOWER(customer_name) LIKE ? ESCAPE '\\'`;
    const saleParams: SqlStorageValue[] = canSearchCustomerPhone ? [like, like, like, limit] : [like, like, limit];
    result.sales = ctx.sql
      .exec<{
        id: string;
        invoice_no: string;
        customer_name: string;
        business_date: string;
        grand_total_minor: number;
        status: string;
      }>(
        `SELECT id, invoice_no, customer_name, business_date, grand_total_minor, status
         FROM sales
         WHERE ${saleWhere}
         ORDER BY business_date DESC, id DESC
         LIMIT ?`,
        ...saleParams,
      )
      .toArray()
      .map((s) => ({
        id: s.id,
        number: s.invoice_no,
        customerName: s.customer_name,
        businessDate: s.business_date,
        grandTotalMinor: s.grand_total_minor,
        status: s.status,
      }));
  }

  if (permissions.has('purchase.bill.view')) {
    result.purchases = ctx.sql
      .exec<{
        id: string;
        number: string;
        supplier_name: string;
        business_date: string;
        grand_total_minor: number;
        status: string;
      }>(
        `SELECT id, number, supplier_name, business_date, grand_total_minor, status
         FROM purchases
         WHERE LOWER(number) LIKE ? ESCAPE '\\'
            OR LOWER(supplier_name) LIKE ? ESCAPE '\\'
            OR LOWER(COALESCE(supplier_bill_ref, '')) LIKE ? ESCAPE '\\'
         ORDER BY business_date DESC, id DESC
         LIMIT ?`,
        like,
        like,
        like,
        limit,
      )
      .toArray()
      .map((p) => ({
        id: p.id,
        number: p.number,
        supplierName: p.supplier_name,
        businessDate: p.business_date,
        ...(canViewCost ? { grandTotalMinor: p.grand_total_minor } : {}),
        status: p.status,
      }));
  }

  if (permissions.has('expense.record.view')) {
    result.expenses = ctx.sql
      .exec<{
        id: string;
        number: string;
        title: string;
        category_name: string;
        business_date: string;
        total_minor: number;
        status: string;
      }>(
        `SELECT id, number, title, category_name, business_date, total_minor, status
         FROM expenses
         WHERE LOWER(number) LIKE ? ESCAPE '\\'
            OR LOWER(title) LIKE ? ESCAPE '\\'
            OR LOWER(category_name) LIKE ? ESCAPE '\\'
            OR LOWER(COALESCE(payee_name, '')) LIKE ? ESCAPE '\\'
         ORDER BY business_date DESC, id DESC
         LIMIT ?`,
        like,
        like,
        like,
        like,
        limit,
      )
      .toArray()
      .map((e) => ({
        id: e.id,
        number: e.number,
        title: e.title,
        categoryName: e.category_name,
        businessDate: e.business_date,
        totalMinor: e.total_minor,
        status: e.status,
      }));
  }

  if (permissions.has('sale.invoice.view')) {
    const canSearchCustomerPhone = permissions.has('party.customer.view');
    const qtWhere = canSearchCustomerPhone
      ? `(LOWER(number) LIKE ? ESCAPE '\\' OR LOWER(customer_name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(customer_phone, '')) LIKE ? ESCAPE '\\')`
      : `(LOWER(number) LIKE ? ESCAPE '\\' OR LOWER(customer_name) LIKE ? ESCAPE '\\')`;
    const qtParams: SqlStorageValue[] = canSearchCustomerPhone ? [like, like, like, limit] : [like, like, limit];
    const todayDate = readTenantBusinessDate(ctx.sql);
    result.quotations = ctx.sql
      .exec<{
        id: string;
        number: string;
        customer_name: string;
        business_date: string;
        valid_until: string;
        grand_total_minor: number;
        status: string;
      }>(
        `SELECT id, number, customer_name, business_date, valid_until, grand_total_minor, status
         FROM quotations
         WHERE deleted_at IS NULL AND ${qtWhere}
         ORDER BY business_date DESC, id DESC
         LIMIT ?`,
        ...qtParams,
      )
      .toArray()
      .map((q) => ({
        id: q.id,
        number: q.number,
        customerName: q.customer_name,
        businessDate: q.business_date,
        validUntil: q.valid_until,
        grandTotalMinor: q.grand_total_minor,
        status: q.status === 'SENT' && q.valid_until < todayDate ? 'EXPIRED' : q.status,
      }));

    const wcWhere = canSearchCustomerPhone
      ? `(LOWER(number) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(serial_no, '')) LIKE ? ESCAPE '\\' OR LOWER(invoice_number) LIKE ? ESCAPE '\\' OR LOWER(product_name) LIKE ? ESCAPE '\\' OR LOWER(customer_name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(customer_phone, '')) LIKE ? ESCAPE '\\')`
      : `(LOWER(number) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(serial_no, '')) LIKE ? ESCAPE '\\' OR LOWER(invoice_number) LIKE ? ESCAPE '\\' OR LOWER(product_name) LIKE ? ESCAPE '\\' OR LOWER(customer_name) LIKE ? ESCAPE '\\')`;
    const wcParams: SqlStorageValue[] = canSearchCustomerPhone
      ? [like, like, like, like, like, like, limit]
      : [like, like, like, like, like, limit];
    result.warrantyClaims = ctx.sql
      .exec<{
        id: string;
        number: string;
        customer_name: string;
        product_name: string;
        serial_no: string | null;
        claim_date: string;
        status: string;
      }>(
        `SELECT id, number, customer_name, product_name, serial_no, claim_date, status
         FROM warranty_claims
         WHERE ${wcWhere}
         ORDER BY claim_date DESC, id DESC
         LIMIT ?`,
        ...wcParams,
      )
      .toArray()
      .map((w) => ({
        id: w.id,
        number: w.number,
        customerName: w.customer_name,
        productName: w.product_name,
        serialNo: w.serial_no,
        claimDate: w.claim_date,
        status: w.status,
      }));
  }

  const canManageMoney = permissions.has('money.account.manage');
  const canViewCash = canManageMoney || permissions.has('cash.account.view');
  const canViewBank = canManageMoney || permissions.has('bank.account.view');
  if (canViewCash || canViewBank) {
    const allowedAccountTypes: string[] = [];
    if (canViewCash) allowedAccountTypes.push('CASH');
    if (canViewBank) allowedAccountTypes.push('BANK', 'MFS');
    const typePlaceholders = allowedAccountTypes.map(() => '?').join(', ');
    result.reconciliations = ctx.sql
      .exec<{
        id: string;
        number: string;
        account_id: string;
        account_name: string;
        account_type: string;
        from_date: string;
        to_date: string;
        status: string;
      }>(
        `SELECT ar.id, ar.number, ar.account_id, ma.name AS account_name, ma.type AS account_type,
                ar.from_date, ar.to_date, ar.status
         FROM account_reconciliations ar
         JOIN money_accounts ma ON ma.id = ar.account_id
         WHERE ma.type IN (${typePlaceholders})
           AND (
             LOWER(ar.number) LIKE ? ESCAPE '\\'
             OR LOWER(ma.name) LIKE ? ESCAPE '\\'
             OR LOWER(COALESCE(ar.note, '')) LIKE ? ESCAPE '\\'
           )
         ORDER BY ar.to_date DESC, ar.id DESC
         LIMIT ?`,
        ...allowedAccountTypes,
        like,
        like,
        like,
        limit,
      )
      .toArray()
      .map((r) => ({
        id: r.id,
        number: r.number,
        accountId: r.account_id,
        accountName: r.account_name,
        accountType: r.account_type,
        fromDate: r.from_date,
        toDate: r.to_date,
        status: r.status,
      }));
  }

  return result;
}
