import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  Building2,
  Package,
  Receipt,
  ReceiptText,
  RefreshCw,
  Settings as SettingsIcon,
  ShieldCheck,
  ShoppingCart,
  Users,
  Wallet,
} from 'lucide-react';
import { Button } from '../components/Button';
import { StatusBadge } from '../components/StatusBadge';
import { useUiCopy } from '../i18n/useUiCopy';
import { useSession } from './SessionProvider.tsx';
import { ApiError } from './errors.ts';
import { hasAnyPartiesAccess } from './party-writes.ts';
import { hasAnyMoneyAccess } from './money-writes.ts';
import { hasAnyPosAccess, hasAnySalesAccess } from './sales-writes.ts';
import { hasAnyPurchasesAccess } from './purchase-writes.ts';
import { hasAnyExpensesAccess } from './expenses.ts';
import {
  canViewAuditLedger,
  canViewDaybook,
  fetchDashboardSummary,
  type ServerDashboardSummary,
} from './ops.ts';

function formatMoney(minor: number): string {
  const neg = minor < 0;
  const abs = Math.abs(minor) / 100;
  const str = abs.toLocaleString('en-US', {
    minimumFractionDigits: minor % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `${neg ? '-' : ''}৳${str}`;
}

function hasAnySettingsAccess(permissions: readonly string[]): boolean {
  return (
    permissions.includes('settings.setting.view') ||
    permissions.includes('user.account.view') ||
    permissions.includes('user.role.view') ||
    permissions.includes('sale.invoice.view')
  );
}

function hasAnyProductsAccess(permissions: readonly string[]): boolean {
  return (
    permissions.includes('catalog.product.view') ||
    permissions.includes('inventory.stock.view') ||
    permissions.includes('catalog.unit.manage') ||
    permissions.includes('catalog.brand.manage') ||
    permissions.includes('catalog.category.manage')
  );
}

/**
 * Connected Operational Dashboard Workspace (Phase 6B — MOD-015).
 * Live metrics from GET /api/v1/dashboard/summary, strictly RBAC-scoped per section.
 * Reports/Analytics remain excluded per standing owner rule.
 */
export function ConnectedDashboardWorkspace() {
  const { snapshot } = useSession();
  const { text } = useUiCopy();
  const navigate = useNavigate();

  const auth = snapshot.status === 'authenticated' ? snapshot : null;
  const accessToken = auth?.accessToken ?? '';
  const principalKey = auth ? `${auth.tenantId}:${auth.userId}` : 'anon';

  const [summary, setSummary] = useState<ServerDashboardSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setSummary(null);
    setError(null);
  }, [principalKey]);

  const textRef = useRef(text);
  textRef.current = text;

  const load = useCallback(async () => {
    if (!accessToken) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const data = await fetchDashboardSummary(accessToken, { signal: controller.signal });
      if (!controller.signal.aborted) setSummary(data);
    } catch (err) {
      if (controller.signal.aborted) return;
      setError(
        err instanceof ApiError
          ? err.message
          : textRef.current('Could not load dashboard metrics.', 'ড্যাশবোর্ডের তথ্য লোড করা যায়নি।'),
      );
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [accessToken]);

  useEffect(() => {
    void load();
    return () => abortRef.current?.abort();
  }, [load]);

  if (!auth) return null;

  const perms = auth.permissions;
  const canOpenPos = hasAnyPosAccess(perms);
  const canOpenSales = hasAnySalesAccess(perms);
  const canOpenPurchases = hasAnyPurchasesAccess(perms);
  const canOpenExpenses = hasAnyExpensesAccess(perms);
  const canOpenDaybook = canViewDaybook(perms);
  const canOpenAudit = canViewAuditLedger(perms);
  const canOpenSettings = hasAnySettingsAccess(perms);
  const canOpenProducts = hasAnyProductsAccess(perms);
  const canOpenParties = hasAnyPartiesAccess(perms);
  const canOpenFinance = hasAnyMoneyAccess(perms);

  return (
    <section
      aria-label={text('Live business workspace', 'লাইভ ব্যবসার ওয়ার্কস্পেস')}
      data-connected-dashboard=""
      className="mx-auto max-w-6xl space-y-5"
    >
      <header className="rounded-xl border border-border bg-card p-5 shadow-card">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <p className="inline-flex items-center gap-1.5 text-xs font-medium text-teal-700">
              <ShieldCheck className="size-4" aria-hidden="true" />
              {text('Connected live workspace · Isolated database active', 'সংযুক্ত লাইভ ওয়ার্কস্পেস · আলাদা ডেটাবেস চালু')}
            </p>
            <h1 className="text-xl font-semibold text-ink">{auth.businessName}</h1>
            <p className="text-[13px] text-ink-500">
              {auth.displayName} · {auth.roleName} · {auth.username}
              {summary ? ` · ${summary.businessDate}` : ''}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => void load()}>
              <RefreshCw className={`size-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
              {text('Refresh', 'রিফ্রেশ')}
            </Button>
            {canOpenPos && (
              <Button type="button" size="sm" className="gap-1.5" onClick={() => navigate('/app/pos')}>
                <ShoppingCart className="size-4" aria-hidden="true" />
                {text('POS / New Sale', 'পিওএস / নতুন বিক্রি')}
              </Button>
            )}
            {canOpenSales && (
              <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => navigate('/app/sales')}>
                <Receipt className="size-4" aria-hidden="true" />
                {text('Sales & Returns', 'বিক্রি ও রিটার্ন')}
              </Button>
            )}
            {canOpenPurchases && (
              <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => navigate('/app/purchases')}>
                <ReceiptText className="size-4" aria-hidden="true" />
                {text('Purchases & Returns', 'ক্রয় ও রিটার্ন')}
              </Button>
            )}
            {canOpenExpenses && (
              <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => navigate('/app/expenses')}>
                <Wallet className="size-4" aria-hidden="true" />
                {text('Expenses', 'খরচ')}
              </Button>
            )}
            {canOpenProducts && (
              <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => navigate('/app/products')}>
                <Package className="size-4" aria-hidden="true" />
                {text('Products & Inventory', 'পণ্য ও স্টক')}
              </Button>
            )}
            {canOpenParties && (
              <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => navigate('/app/parties')}>
                <Users className="size-4" aria-hidden="true" />
                {text('Parties & Ledgers', 'পার্টি ও লেজার')}
              </Button>
            )}
            {canOpenFinance && (
              <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => navigate('/app/finance')}>
                <Wallet className="size-4" aria-hidden="true" />
                {text('Finance & Counter', 'ফাইন্যান্স ও কাউন্টার')}
              </Button>
            )}
            {canOpenDaybook && (
              <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => navigate('/app/daybook')}>
                <BookOpen className="size-4" aria-hidden="true" />
                {text('Daybook', 'ডে-বুক')}
              </Button>
            )}
            {canOpenAudit && (
              <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => navigate('/app/audit-ledger')}>
                <ShieldCheck className="size-4" aria-hidden="true" />
                {text('Audit Ledger', 'অডিট লেজার')}
              </Button>
            )}
            {canOpenSettings && (
              <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={() => navigate('/app/settings')}>
                <SettingsIcon className="size-4" aria-hidden="true" />
                {text('Business settings', 'ব্যবসার সেটিংস')}
              </Button>
            )}
          </div>
        </div>
      </header>

      {error && (
        <div role="alert" className="flex items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
          <span>{error}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
            {text('Retry', 'আবার চেষ্টা')}
          </Button>
        </div>
      )}

      {summary && (
        <>
          {/* Today Operational KPI Cards */}
          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4" data-dashboard-kpis="">
            {summary.salesToday && (
              <div className="rounded-xl border border-border bg-card p-4 shadow-card" data-dash-sales="">
                <p className="text-xs font-medium text-ink-500">{text('Sales Today', 'আজকের বিক্রি')}</p>
                <p className="mt-1 text-xl font-semibold text-ink">{formatMoney(summary.salesToday.salesTotalMinor)}</p>
                <p className="mt-1 text-[11px] text-ink-500">
                  {summary.salesToday.invoiceCount} {text('invoices', 'টি বিল')} · {text('Collected', 'আদায়')}{' '}
                  {formatMoney(summary.salesToday.collectedMinor)} · {text('Due', 'বাকি')}{' '}
                  {formatMoney(summary.salesToday.dueMinor)}
                </p>
                {summary.salesToday.grossProfitMinor !== undefined && (
                  <p className="mt-1 text-[11px] font-medium text-success" data-dash-gross-profit="">
                    {text('Est. Gross Profit:', 'আনুমানিক লাভ:')} {formatMoney(summary.salesToday.grossProfitMinor)}
                  </p>
                )}
              </div>
            )}

            {summary.purchasesToday && (
              <div className="rounded-xl border border-border bg-card p-4 shadow-card" data-dash-purchases="">
                <p className="text-xs font-medium text-ink-500">{text('Purchases Today', 'আজকের ক্রয়')}</p>
                <p className="mt-1 text-xl font-semibold text-ink">
                  {summary.purchasesToday.totalMinor !== undefined
                    ? formatMoney(summary.purchasesToday.totalMinor)
                    : `${summary.purchasesToday.billCount} ${text('bills', 'টি বিল')}`}
                </p>
                <p className="mt-1 text-[11px] text-ink-500">
                  {summary.purchasesToday.billCount} {text('bills', 'টি বিল')}
                  {summary.purchasesToday.dueMinor !== undefined
                    ? ` · ${text('Due', 'বাকি')} ${formatMoney(summary.purchasesToday.dueMinor)}`
                    : ''}
                </p>
              </div>
            )}

            {summary.expensesToday && (
              <div className="rounded-xl border border-border bg-card p-4 shadow-card" data-dash-expenses="">
                <p className="text-xs font-medium text-ink-500">{text('Expenses Today', 'আজকের খরচ')}</p>
                <p className="mt-1 text-xl font-semibold text-ink">{formatMoney(summary.expensesToday.totalMinor)}</p>
                <p className="mt-1 text-[11px] text-ink-500">
                  {summary.expensesToday.expenseCount} {text('entries', 'টি এন্ট্রি')} · {text('Total Unpaid', 'মোট বাকি')}{' '}
                  {formatMoney(summary.expensesToday.unpaidTotalMinor)}
                </p>
              </div>
            )}

            {summary.moneyBalances && (
              <div className="rounded-xl border border-border bg-card p-4 shadow-card" data-dash-money="">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-medium text-ink-500">{text('Money Balances', 'নগদ ও ব্যাংক ব্যালেন্স')}</p>
                  <StatusBadge tone={summary.moneyBalances.cashSessionEnabled ? (summary.moneyBalances.cashSessionOpen ? 'success' : 'warning') : 'neutral'}>
                    {summary.moneyBalances.cashSessionEnabled
                      ? summary.moneyBalances.cashSessionOpen
                        ? text('Cash Open', 'ক্যাশ খোলা')
                        : text('Cash Closed', 'ক্যাশ বন্ধ')
                      : text('Session OFF', 'সেশন বন্ধ')}
                  </StatusBadge>
                </div>
                <div className="mt-2 space-y-1 text-[13px]">
                  {summary.moneyBalances.cashTotalMinor !== null && (
                    <div className="flex justify-between">
                      <span className="text-ink-500">{text('Cash', 'ক্যাশ')}</span>
                      <span className="font-semibold text-ink">{formatMoney(summary.moneyBalances.cashTotalMinor)}</span>
                    </div>
                  )}
                  {summary.moneyBalances.bankTotalMinor !== null && (
                    <div className="flex justify-between">
                      <span className="text-ink-500">{text('Bank', 'ব্যাংক')}</span>
                      <span className="font-semibold text-ink">{formatMoney(summary.moneyBalances.bankTotalMinor)}</span>
                    </div>
                  )}
                  {summary.moneyBalances.mfsTotalMinor !== null && (
                    <div className="flex justify-between">
                      <span className="text-ink-500">{text('MFS', 'এমএফএস')}</span>
                      <span className="font-semibold text-ink">{formatMoney(summary.moneyBalances.mfsTotalMinor)}</span>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Standing + Inventory Alerts + Recent Activity */}
          <div className="grid gap-4 lg:grid-cols-3">
            {/* Receivables & Payables */}
            {(summary.partyStanding.customerReceivableMinor !== null ||
              summary.partyStanding.supplierPayableMinor !== null ||
              summary.partyStanding.expensePayableMinor !== null) && (
              <div className="rounded-xl border border-border bg-card p-4 shadow-card space-y-2.5" data-dash-standing="">
                <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
                  <Building2 className="size-4 text-teal-600" aria-hidden="true" />
                  {text('Receivables & Payables', 'পাওনা ও দেনা')}
                </h2>
                {summary.partyStanding.customerReceivableMinor !== null && (
                  <div className="flex items-center justify-between text-[13px]">
                    <span className="text-ink-600">{text('Customer Receivable (AR)', 'ক্রেতার বাকি (AR)')}</span>
                    <span className="font-semibold text-teal-700">
                      {formatMoney(summary.partyStanding.customerReceivableMinor)}
                    </span>
                  </div>
                )}
                {summary.partyStanding.supplierPayableMinor !== null && (
                  <div className="flex items-center justify-between text-[13px]">
                    <span className="text-ink-600">{text('Supplier Payable (AP)', 'সরবরাহকারীর পাওনা (AP)')}</span>
                    <span className="font-semibold text-warning">
                      {formatMoney(summary.partyStanding.supplierPayableMinor)}
                    </span>
                  </div>
                )}
                {summary.partyStanding.expensePayableMinor !== null && (
                  <div className="flex items-center justify-between text-[13px]">
                    <span className="text-ink-600">{text('Expense Payable', 'বাকি খরচ')}</span>
                    <span className="font-semibold text-danger">
                      {formatMoney(summary.partyStanding.expensePayableMinor)}
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* Inventory Alerts */}
            {summary.inventoryAlerts && (
              <div className="rounded-xl border border-border bg-card p-4 shadow-card space-y-2.5" data-dash-inventory="">
                <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
                  <AlertTriangle className="size-4 text-warning" aria-hidden="true" />
                  {text('Inventory Alerts', 'স্টক সতর্কতা')}
                </h2>
                <div className="flex flex-wrap gap-1.5">
                  <StatusBadge tone="warning">
                    {text('Low stock:', 'কম স্টক:')} {summary.inventoryAlerts.lowStockCount}
                  </StatusBadge>
                  <StatusBadge tone="danger">
                    {text('Out of stock:', 'স্টক শূন্য:')} {summary.inventoryAlerts.zeroStockCount}
                  </StatusBadge>
                  <StatusBadge tone="info">
                    {text('Expiring soon:', 'শীঘ্র মেয়াদোত্তীর্ণ:')} {summary.inventoryAlerts.expiringSoonCount}
                  </StatusBadge>
                  <StatusBadge tone="danger">
                    {text('Expired lots:', 'মেয়াদোত্তীর্ণ লট:')} {summary.inventoryAlerts.expiredLotsCount}
                  </StatusBadge>
                </div>
                {summary.inventoryAlerts.lowStockItems.length > 0 && (
                  <ul className="divide-y divide-border text-[13px]">
                    {summary.inventoryAlerts.lowStockItems.map((item) => (
                      <li key={item.productId} className="flex items-center justify-between py-1.5">
                        <span className="truncate font-medium text-ink">{item.name}</span>
                        <span className="shrink-0 text-xs text-danger">
                          {(item.stockQty / 1000).toLocaleString('en-US', { maximumFractionDigits: 3 })} {item.unitName}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* Recent Activity */}
            <div className="rounded-xl border border-border bg-card p-4 shadow-card space-y-2.5" data-dash-activity="">
              <h2 className="text-sm font-semibold text-ink">{text('Recent Activity', 'সাম্প্রতিক কার্যক্রম')}</h2>
              {summary.recentActivity.length === 0 ? (
                <p className="text-[13px] text-ink-500">{text('No recent activity yet.', 'এখনও কোনো কার্যক্রম নেই।')}</p>
              ) : (
                <ul className="divide-y divide-border text-[13px]">
                  {summary.recentActivity.map((act) => {
                    const targetPath =
                      act.kind === 'SALE'
                        ? `/app/sales?invoice=${encodeURIComponent(act.id)}`
                        : act.kind === 'PURCHASE'
                          ? `/app/purchases?purchase=${encodeURIComponent(act.id)}`
                          : `/app/expenses?q=${encodeURIComponent(act.number)}`;
                    const kindLabel =
                      act.kind === 'SALE'
                        ? text('Sale', 'বিক্রি')
                        : act.kind === 'PURCHASE'
                          ? text('Purchase', 'ক্রয়')
                          : text('Expense', 'খরচ');
                    const statusLabel =
                      act.status === 'VOIDED'
                        ? text('Voided', 'বাতিল')
                        : text('Posted', 'পোস্টেড');
                    return (
                      <li key={`${act.kind}:${act.id}`} className="py-1.5">
                        <button
                          type="button"
                          onClick={() => navigate(targetPath)}
                          className="flex w-full items-center justify-between gap-2 text-left hover:text-teal-700"
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium text-ink">
                              {act.number} · {act.label}
                            </span>
                            <span className="block text-[11px] text-ink-500">
                              {kindLabel} · {act.businessDate} · {statusLabel}
                            </span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1 font-medium text-ink">
                            {act.amountMinor !== undefined ? formatMoney(act.amountMinor) : ''}
                            <ArrowUpRight className="size-3.5 text-ink-400" aria-hidden="true" />
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
