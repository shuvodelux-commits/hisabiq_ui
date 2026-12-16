import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  Activity,
  BarChart3,
  BookOpen,
  Building2,
  CheckCircle2,
  CreditCard,
  Database,
  FileText,
  KeyRound,
  LayoutDashboard,
  LifeBuoy,
  LogOut,
  Megaphone,
  MessageSquare,
  Package,
  Receipt,
  RefreshCcw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Users,
  Wrench,
  XCircle,
} from 'lucide-react';
import { Button } from '../components/Button';
import { Input } from '../components/Input';
import { AppSelect } from '../components/AppSelect';
import { Badge } from '../components/Badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../components/Dialog';
import { TableScrollRegion } from '../components/Table';
import {
  createSupportAccessRequest,
  fetchSaasAuditLog,
  type SaasUsageTelemetryRow,
  fetchSaasPayments,
  fetchSaasReportsSummary,
  fetchSaasTenantDetail,
  fetchSaasTenants,
  fetchSupportAccessRequests,
  fetchWorkQueue,
  mintSupportAccessToken,
  operatorLogin,
  operatorLogout,
  restoreOperatorSession,
  revokeSupportAccess,
  startSuperAdminOverride,
  updateSaasTenant,
  verifySaasPayment,
  type SaasAuditRow,
  type SaasOperatorProfile,
  type SaasPaymentRow,
  type SaasReportsSummary,
  type SaasSupportAccessRow,
  type SaasTenantSummary,
  type SaasWorkQueueSummary,
} from './saas-control.ts';
import {
  ConnectedSaasCatalogPanel,
  ConnectedSaasInvoicesPanel,
  ConnectedSaasRefundsPanel,
  ConnectedSaasSimpleResourcePanel,
  ConnectedSaasSmsPanel,
  ConnectedSaasSubscriptionsPanel,
  ConnectedSaasTicketsPanel,
} from './ConnectedSaasOpsPanels.tsx';

function formatBdt(minor: number): string {
  return `৳${(minor / 100).toLocaleString('en-BD', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function statusVariant(status: string): 'default' | 'secondary' | 'outline' | 'destructive' {
  if (status === 'ACTIVE' || status === 'APPROVED' || status === 'PAID' || status === 'COMPLETED') return 'default';
  if (status === 'SUSPENDED' || status === 'REJECTED' || status === 'REVOKED' || status === 'EXPIRED') {
    return 'destructive';
  }
  if (status === 'VERIFICATION_PENDING' || status === 'PENDING' || status === 'GRACE' || status === 'PAST_DUE') {
    return 'secondary';
  }
  return 'outline';
}

interface NavItem {
  to: string;
  label: string;
  perm?: string;
  icon: typeof LayoutDashboard;
}

const NAV_ITEMS: NavItem[] = [
  { to: '/saas/home', label: 'My Work', icon: LayoutDashboard },
  { to: '/saas/tenants', label: 'Businesses', perm: 'tenants.view', icon: Building2 },
  { to: '/saas/subscriptions', label: 'Subscriptions', perm: 'subscriptions.view', icon: RefreshCcw },
  { to: '/saas/invoices', label: 'Invoices', perm: 'invoices.view', icon: FileText },
  { to: '/saas/payments', label: 'Payments', perm: 'payments.view', icon: CreditCard },
  { to: '/saas/refunds', label: 'Refunds', perm: 'payments.refund', icon: Receipt },
  { to: '/saas/plans', label: 'Plans', perm: 'plans.view', icon: Package },
  { to: '/saas/addons', label: 'Add-ons', perm: 'plans.view', icon: Package },
  { to: '/saas/offers', label: 'Offers', perm: 'plans.view', icon: Package },
  { to: '/saas/tickets', label: 'Tickets', perm: 'tickets.view', icon: LifeBuoy },
  { to: '/saas/support', label: 'Support Access', perm: 'support.access', icon: ShieldCheck },
  { to: '/saas/services', label: 'Services', perm: 'services.view', icon: Wrench },
  { to: '/saas/sms', label: 'SMS Admin', perm: 'sms.view', icon: MessageSquare },
  { to: '/saas/data-requests', label: 'Data Requests', perm: 'data.view', icon: Database },
  { to: '/saas/knowledge', label: 'Knowledge Base', perm: 'kb.view', icon: BookOpen },
  { to: '/saas/team', label: 'Platform Team', perm: 'team.view', icon: Users },
  { to: '/saas/announcements', label: 'Announcements', perm: 'announcements.view', icon: Megaphone },
  { to: '/saas/reports', label: 'Reports', perm: 'reports.view', icon: BarChart3 },
  { to: '/saas/audit', label: 'Audit Log', perm: 'audit.view', icon: Activity },
  { to: '/saas/settings', label: 'Settings', perm: 'settings.view', icon: Settings },
];

/**
 * Connected SaaS Control Center (/saas/*) — strictly isolated from shop ERP auth & preview data.
 */
export function ConnectedSaasControlCenter() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [operator, setOperator] = useState<SaasOperatorProfile | null>(null);
  const [booting, setBooting] = useState(true);

  useEffect(() => {
    let cancelled = false;
    void restoreOperatorSession()
      .then((profile) => {
        if (!cancelled) setOperator(profile);
      })
      .finally(() => {
        if (!cancelled) setBooting(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLogout = async () => {
    await operatorLogout();
    setOperator(null);
    navigate('/saas/home', { replace: true });
  };

  if (booting) {
    return (
      <main role="status" className="flex min-h-screen items-center justify-center bg-background text-[13px] text-ink-500">
        Verifying operator session…
      </main>
    );
  }

  if (!operator) {
    return <OperatorLoginScreen onAuthenticated={(op) => setOperator(op)} />;
  }

  const canAccess = (perm?: string) => !perm || operator.isSuperAdmin || operator.permissions.includes(perm);
  const visibleNav = NAV_ITEMS.filter((item) => canAccess(item.perm));

  // Route resolver for all 19 /saas/* screens
  const segments = pathname.split('/').filter(Boolean); // ['saas', section, maybeId]
  const section = segments[1] ?? 'home';
  const paramId = segments[2] ?? '';
  const activeNav = NAV_ITEMS.find((item) => item.to === `/saas/${section}`);
  const sectionAllowed = canAccess(activeNav?.perm);

  return (
    <div data-connected-saas-shell="" className="erp-workspace flex min-h-screen w-full bg-background">
      <aside className="flex w-60 shrink-0 flex-col border-r border-border bg-card">
        <div className="border-b border-border px-4 py-3">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-teal-700">HisabIQ SaaS Control</p>
          <p className="mt-0.5 text-sm font-semibold text-ink">{operator.displayName}</p>
          <p className="text-[11px] text-ink-500">
            {operator.staffCode} · {operator.isSuperAdmin ? 'SUPER_ADMIN' : operator.assignments[0]?.roleId ?? 'STAFF'}
          </p>
        </div>
        <nav className="flex-1 space-y-0.5 overflow-y-auto p-2" aria-label="SaaS Control Navigation">
          {visibleNav.map((item) => {
            const Icon = item.icon;
            const active = pathname === item.to || (item.to !== '/saas/home' && pathname.startsWith(`${item.to}/`));
            return (
              <Link
                key={item.to}
                to={item.to}
                className={`flex items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] transition-colors ${
                  active ? 'bg-primary/10 font-medium text-primary' : 'text-ink-600 hover:bg-surface hover:text-ink'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>
        <div className="border-t border-border p-3">
          <Button type="button" variant="outline" size="sm" className="w-full" onClick={() => void handleLogout()}>
            <LogOut className="mr-1.5 h-3.5 w-3.5" />
            Sign Out Operator
          </Button>
        </div>
      </aside>

      <main className="min-w-0 flex-1 p-5">
        {!sectionAllowed ? (
          <div role="alert" data-saas-access-denied="" className="rounded-xl border border-danger/30 bg-danger-bg p-5 text-[13px] text-danger">
            Access restricted: your operator role does not have permission to view this section.
          </div>
        ) : section === 'home' ? (
          <MyWorkPanel />
        ) : section === 'tenants' && paramId ? (
          <TenantWorkspacePanel tenantId={paramId} />
        ) : section === 'tenants' ? (
          <BusinessesPanel />
        ) : section === 'subscriptions' ? (
          <ConnectedSaasSubscriptionsPanel />
        ) : section === 'invoices' ? (
          <ConnectedSaasInvoicesPanel />
        ) : section === 'payments' ? (
          <PaymentsPanel />
        ) : section === 'refunds' ? (
          <ConnectedSaasRefundsPanel />
        ) : section === 'plans' || section === 'addons' || section === 'offers' ? (
          <ConnectedSaasCatalogPanel view={section} />
        ) : section === 'tickets' ? (
          <ConnectedSaasTicketsPanel />
        ) : section === 'support' ? (
          <SupportAccessQueuePanel operator={operator} />
        ) : section === 'services' ? (
          <ConnectedSaasSimpleResourcePanel
            title="Service Requests"
            resource="services"
            columns={[
              { key: 'service_type', label: 'Type' },
              { key: 'title', label: 'Title' },
              { key: 'status', label: 'Status' },
              { key: 'tenant_id', label: 'Tenant ID' },
            ]}
          />
        ) : section === 'sms' ? (
          <ConnectedSaasSmsPanel />
        ) : section === 'data-requests' ? (
          <ConnectedSaasSimpleResourcePanel
            title="Data Requests"
            resource="data-requests"
            columns={[
              { key: 'kind', label: 'Kind' },
              { key: 'requested_by', label: 'Requested By' },
              { key: 'status', label: 'Status' },
              { key: 'tenant_id', label: 'Tenant ID' },
            ]}
          />
        ) : section === 'knowledge' ? (
          <ConnectedSaasSimpleResourcePanel
            title="Knowledge Base"
            resource="kb"
            columns={[
              { key: 'slug', label: 'Slug' },
              { key: 'title', label: 'Title' },
              { key: 'category', label: 'Category' },
              { key: 'published', label: 'Published' },
            ]}
          />
        ) : section === 'team' ? (
          <ConnectedSaasSimpleResourcePanel
            title="Platform Team"
            resource="team"
            columns={[
              { key: 'staffCode', label: 'Code' },
              { key: 'displayName', label: 'Name' },
              { key: 'email', label: 'Email' },
              { key: 'status', label: 'Status' },
            ]}
          />
        ) : section === 'announcements' ? (
          <ConnectedSaasSimpleResourcePanel
            title="Announcements"
            resource="announcements"
            columns={[
              { key: 'title', label: 'Title' },
              { key: 'severity', label: 'Severity' },
              { key: 'published', label: 'Published' },
            ]}
          />
        ) : section === 'reports' ? (
          <PlatformReportsPanel />
        ) : section === 'audit' ? (
          <AuditLogPanel />
        ) : section === 'settings' ? (
          <ConnectedSaasSimpleResourcePanel
            title="Platform Settings"
            resource="settings"
            columns={[
              { key: 'key', label: 'Key' },
              { key: 'value', label: 'Value' },
            ]}
          />
        ) : (
          <MyWorkPanel />
        )}
      </main>
    </div>
  );
}

function OperatorLoginScreen({ onAuthenticated }: { onAuthenticated: (op: SaasOperatorProfile) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const profile = await operatorLogin(email.trim(), password);
      onAuthenticated(profile);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Operator sign-in failed');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main
      data-saas-operator-login=""
      className="flex min-h-screen items-center justify-center bg-background p-4"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="w-full max-w-md space-y-4 rounded-2xl border border-border bg-card p-6 shadow-card"
      >
        <div className="flex items-center gap-2 text-teal-700">
          <KeyRound className="h-5 w-5" />
          <span className="text-xs font-semibold uppercase tracking-wider">HisabIQ Platform Control</span>
        </div>
        <div>
          <h1 className="text-lg font-semibold text-ink">Platform Operator Sign In</h1>
          <p className="mt-1 text-[12px] text-ink-500">
            Strictly isolated SaaS operator console. Shop owner accounts cannot sign in here.
          </p>
        </div>
        {error && (
          <div role="alert" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
            {error}
          </div>
        )}
        <div>
          <label className="mb-1 block text-[12px] text-ink-600">Operator Email</label>
          <Input
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="admin@hisabiq.com"
            data-saas-login-email=""
          />
        </div>
        <div>
          <label className="mb-1 block text-[12px] text-ink-600">Password</label>
          <Input
            type="password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="••••••••••••"
            data-saas-login-password=""
          />
        </div>
        <Button type="submit" className="w-full" disabled={submitting} data-saas-login-submit="">
          {submitting ? 'Signing in…' : 'Sign In to Control Center'}
        </Button>
      </form>
    </main>
  );
}

function MyWorkPanel() {
  const [queue, setQueue] = useState<SaasWorkQueueSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void fetchWorkQueue()
      .then(setQueue)
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load work queue'));
  }, []);

  return (
    <div className="space-y-4" data-saas-panel="home">
      <h1 className="text-lg font-semibold text-ink">My Work Queue</h1>
      {error && <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[13px] text-danger">{error}</div>}
      {queue && (
        <div className="grid gap-3 md:grid-cols-4">
          {[
            { label: 'Pending Payments', value: queue.pendingPayments, to: '/saas/payments' },
            { label: 'Open Tickets', value: queue.openTickets, to: '/saas/tickets' },
            { label: 'Pending Support Access', value: queue.pendingSupportAccess, to: '/saas/support' },
            { label: 'Pending Refunds', value: queue.pendingRefunds, to: '/saas/refunds' },
            { label: 'At-Risk Subscriptions', value: queue.atRiskSubscriptions, to: '/saas/subscriptions' },
            { label: 'Pending Services', value: queue.pendingServices, to: '/saas/services' },
            { label: 'Data Requests', value: queue.pendingDataRequests, to: '/saas/data-requests' },
          ].map((card) => (
            <Link
              key={card.label}
              to={card.to}
              className="rounded-xl border border-border bg-card p-4 shadow-card transition-colors hover:border-primary/40"
            >
              <p className="text-[12px] text-ink-500">{card.label}</p>
              <p className="mt-1 text-2xl font-semibold text-ink">{card.value}</p>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

function BusinessesPanel() {
  const [tenants, setTenants] = useState<SaasTenantSummary[]>([]);
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setTenants(await fetchSaasTenants(search));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load businesses');
    }
  }, [search]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-4" data-saas-panel="tenants">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-semibold text-ink">Businesses ({tenants.length})</h1>
        <div className="flex gap-2">
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search business or slug…"
            className="w-60"
          />
          <Button type="button" size="sm" variant="outline" onClick={() => void load()}>Search</Button>
        </div>
      </div>
      {error && <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[13px] text-danger">{error}</div>}
      <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-card">
        <table data-erp-table="" className="w-full text-left text-[13px]">
          <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
            <tr>
              <th className="px-3 py-2">Business</th>
              <th className="px-3 py-2">Plan</th>
              <th className="px-3 py-2">Account</th>
              <th className="px-3 py-2">SMS</th>
              <th className="px-3 py-2 text-right">Workspace</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {tenants.map((t) => (
              <tr key={t.id} data-saas-tenant-row={t.id}>
                <td className="px-3 py-2">
                  <div className="font-medium text-ink">{t.businessName}</div>
                  <div data-table-helper="" className="text-[11px] text-ink-500">{t.id}</div>
                </td>
                <td className="px-3 py-2">
                  {t.planName ?? '—'} <Badge variant={statusVariant(t.subscriptionStatus ?? '')}>{t.subscriptionStatus ?? 'NONE'}</Badge>
                </td>
                <td className="px-3 py-2"><Badge variant={statusVariant(t.status)}>{t.status}</Badge></td>
                <td className="px-3 py-2">{t.smsAvailable}</td>
                <td className="px-3 py-2 text-right">
                  <Link to={`/saas/tenants/${t.id}`}>
                    <Button type="button" size="sm" variant="outline">Open</Button>
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function TenantWorkspacePanel({ tenantId }: { tenantId: string }) {
  const [detail, setDetail] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setDetail(await fetchSaasTenantDetail(tenantId));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load tenant workspace');
    }
  }, [tenantId]);

  useEffect(() => {
    void load();
  }, [load]);

  const setAccountStatus = async (accountStatus: 'ACTIVE' | 'SUSPENDED') => {
    setError(null);
    setNotice(null);
    try {
      await updateSaasTenant(tenantId, { accountStatus, reason: `Updated from Control Center to ${accountStatus}` });
      setNotice(`Tenant status updated to ${accountStatus}.`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update status');
    }
  };

  const tenant = (detail?.tenant as Record<string, unknown> | undefined) ?? {};
  const diagnostics = (detail?.diagnostics as Record<string, unknown> | null | undefined) ?? null;
  const usageTelemetry = Array.isArray(detail?.usageTelemetry)
    ? (detail.usageTelemetry as SaasUsageTelemetryRow[])
    : [];
  const showUsageTelemetry = diagnostics !== null || usageTelemetry.length > 0;

  return (
    <div className="space-y-4" data-saas-panel="tenant-workspace">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold text-ink">{String(tenant.business_name ?? tenantId)}</h1>
          <p className="text-[12px] text-ink-500">Tenant ID: {tenantId}</p>
        </div>
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => void setAccountStatus('ACTIVE')}>
            Activate
          </Button>
          <Button type="button" size="sm" variant="destructive" onClick={() => void setAccountStatus('SUSPENDED')}>
            Suspend
          </Button>
        </div>
      </div>
      {error && <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[13px] text-danger">{error}</div>}
      {notice && <div role="status" className="rounded-lg bg-success-bg px-3 py-2 text-[13px] text-success">{notice}</div>}

      {showUsageTelemetry && (
        <section className="space-y-2 rounded-xl border border-border bg-card p-4 shadow-card" data-saas-usage-telemetry="">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-ink">Daily Usage Telemetry & Cloudflare Free-Tier Alerts</h2>
            <span className="text-[11px] text-ink-500">Last 14 metered days</span>
          </div>
          {usageTelemetry.length === 0 ? (
            <p className="text-[12px] text-ink-500">
              No daily metering roll-ups recorded yet for this business. Nightly DO alarm or manual maintenance writes daily rows here.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table data-erp-table="" className="w-full text-left text-[13px]">
                <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
                  <tr>
                    <th className="px-3 py-2">Date</th>
                    <th className="px-3 py-2">Monthly Invoices</th>
                    <th className="px-3 py-2">Products</th>
                    <th className="px-3 py-2">Users</th>
                    <th className="px-3 py-2">Storage (MB)</th>
                    <th className="px-3 py-2">Write Ops</th>
                    <th className="px-3 py-2">Free-Tier Alert</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {usageTelemetry.map((row) => (
                    <tr key={row.usageDate} data-saas-telemetry-row={row.usageDate}>
                      <td className="px-3 py-2 font-medium text-ink">{row.usageDate}</td>
                      <td className="px-3 py-2 text-ink">{row.monthlyInvoices}</td>
                      <td className="px-3 py-2 text-ink">{row.activeProducts}</td>
                      <td className="px-3 py-2 text-ink">{row.activeUsers}</td>
                      <td className="px-3 py-2 text-ink">{row.storageUsedMb.toFixed(2)}</td>
                      <td className="px-3 py-2 text-ink">{row.dailyWriteOps}</td>
                      <td className="px-3 py-2">
                        {row.freeTierAlert ? (
                          <div>
                            <Badge variant="outline" className="border-warning/40 bg-warning-bg text-warning">
                              50% Free-Tier Alert
                            </Badge>
                            {row.alertReason && (
                              <div data-table-helper="" className="text-[11px] text-ink-500">
                                {row.alertReason}
                              </div>
                            )}
                          </div>
                        ) : (
                          <Badge variant="outline" className="border-success/40 bg-success-bg text-success">
                            Healthy
                          </Badge>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {diagnostics && (
        <div className="rounded-xl border border-border bg-card p-4 shadow-card">
          <h2 className="text-sm font-semibold text-ink">Live TenantDO Diagnostics</h2>
          <pre className="mt-2 overflow-x-auto rounded bg-surface p-3 text-[12px] text-ink-700">
            {JSON.stringify(diagnostics, null, 2)}
          </pre>
        </div>
      )}
    </div>
  );
}

function PaymentsPanel() {
  const [rows, setRows] = useState<SaasPaymentRow[]>([]);
  const [rejectTarget, setRejectTarget] = useState<SaasPaymentRow | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRows(await fetchSaasPayments());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load payments');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleApprove = async (payment: SaasPaymentRow) => {
    setError(null);
    setNotice(null);
    try {
      await verifySaasPayment(payment.id, { decision: 'APPROVE' });
      setNotice(`Payment ${payment.paymentNumber} approved and atomically activated.`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Approval failed');
    }
  };

  const handleReject = async () => {
    if (!rejectTarget || !rejectReason.trim()) return;
    setError(null);
    setNotice(null);
    try {
      await verifySaasPayment(rejectTarget.id, { decision: 'REJECT', rejectionReason: rejectReason.trim() });
      setNotice(`Payment ${rejectTarget.paymentNumber} rejected.`);
      setRejectTarget(null);
      setRejectReason('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Rejection failed');
    }
  };

  return (
    <div className="space-y-4" data-saas-panel="payments">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold text-ink">Manual Payment Verification</h1>
        <Button type="button" size="sm" variant="outline" onClick={() => void load()}>Refresh</Button>
      </div>
      {error && <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[13px] text-danger">{error}</div>}
      {notice && <div role="status" className="rounded-lg bg-success-bg px-3 py-2 text-[13px] text-success">{notice}</div>}
      <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-card">
        <table data-erp-table="" className="w-full text-left text-[13px]">
          <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
            <tr>
              <th className="px-3 py-2">Payment #</th>
              <th className="px-3 py-2">Business</th>
              <th className="px-3 py-2">Method / TrxID</th>
              <th className="px-3 py-2">Amount</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2 text-right">Verify</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((p) => (
              <tr key={p.id} data-saas-payment-row={p.id}>
                <td className="px-3 py-2 font-medium">{p.paymentNumber}</td>
                <td className="px-3 py-2">{p.businessName ?? p.tenantId}</td>
                <td className="px-3 py-2">
                  <div>{p.method} · {p.trxId}</div>
                  <div data-table-helper="" className="text-[11px] text-ink-500">{p.senderNumber}</div>
                </td>
                <td className="px-3 py-2 font-medium">{formatBdt(p.amountMinor)}</td>
                <td className="px-3 py-2"><Badge variant={statusVariant(p.status)}>{p.status}</Badge></td>
                <td className="px-3 py-2 text-right">
                  {p.status === 'VERIFICATION_PENDING' && (
                    <div className="inline-flex gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => void handleApprove(p)}
                        data-approve-payment-btn={p.id}
                      >
                        <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
                        Approve
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => setRejectTarget(p)}
                        data-reject-payment-btn={p.id}
                      >
                        <XCircle className="mr-1 h-3.5 w-3.5" />
                        Reject
                      </Button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Dialog open={Boolean(rejectTarget)} onOpenChange={(open) => { if (!open) setRejectTarget(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reject Payment Submission</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="Reason (e.g. TrxID not matched)"
            />
            <div className="flex justify-end gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => setRejectTarget(null)}>Cancel</Button>
              <Button type="button" size="sm" variant="destructive" onClick={() => void handleReject()}>Confirm Reject</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function SupportAccessQueuePanel({ operator }: { operator: SaasOperatorProfile }) {
  const [rows, setRows] = useState<SaasSupportAccessRow[]>([]);
  const [tenants, setTenants] = useState<SaasTenantSummary[]>([]);
  const [tenantId, setTenantId] = useState('');
  const [reason, setReason] = useState('');
  const [ttlMinutes, setTtlMinutes] = useState('60');
  const [overrideMode, setOverrideMode] = useState<'READ_ONLY' | 'READ_WRITE'>('READ_WRITE');
  const [mintedInfo, setMintedInfo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [sa, ts] = await Promise.all([fetchSupportAccessRequests(), fetchSaasTenants()]);
      setRows(sa);
      setTenants(ts);
      if (!tenantId && ts.length > 0) setTenantId(ts[0].id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load support access queue');
    }
  }, [tenantId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRequestReadOnly = async () => {
    if (!tenantId || !reason.trim()) return;
    setError(null);
    setNotice(null);
    try {
      const res = await createSupportAccessRequest({
        tenantId,
        reason: reason.trim(),
        ttlMinutes: Number(ttlMinutes) || 60,
      });
      setNotice(`Read-Only support access requested (${res.id}). Awaiting Shop Owner consent.`);
      setReason('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed');
    }
  };

  const handleSuperOverride = async () => {
    if (!tenantId || !reason.trim()) return;
    setError(null);
    setNotice(null);
    try {
      const res = await startSuperAdminOverride({
        tenantId,
        mode: overrideMode,
        reason: reason.trim(),
        ttlMinutes: Number(ttlMinutes) || 30,
      });
      setMintedInfo(`SUPER_ADMIN ${res.mode} override active (grant ${res.grantId}, expires ${res.expiresAt}). Dual-audited.`);
      setReason('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Override failed');
    }
  };

  const handleMint = async (grantId: string) => {
    setError(null);
    try {
      const res = await mintSupportAccessToken(grantId);
      setMintedInfo(`Minted ${res.mode} support token for tenant ${res.tenantId} (TTL ${res.expiresIn}s).`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to mint support token');
    }
  };

  const handleRevoke = async (grantId: string) => {
    setError(null);
    try {
      await revokeSupportAccess(grantId);
      setNotice('Support access grant revoked.');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to revoke grant');
    }
  };

  return (
    <div className="space-y-4" data-saas-panel="support">
      <h1 className="text-lg font-semibold text-ink">Dual-Audited Support Access Queue</h1>
      {error && <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[13px] text-danger">{error}</div>}
      {notice && <div role="status" className="rounded-lg bg-success-bg px-3 py-2 text-[13px] text-success">{notice}</div>}
      {mintedInfo && (
        <div role="status" data-minted-support-notice="" className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-[13px] text-ink">
          {mintedInfo}
        </div>
      )}

      <div className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-card">
        <div className="grid gap-3 md:grid-cols-4">
          <AppSelect
            label="Business"
            value={tenantId}
            onChange={setTenantId}
            options={tenants.map((t) => ({ value: t.id, label: `${t.businessName} (${t.slug})` }))}
          />
          <Input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Reason for support access…"
            className="md:col-span-2"
            data-support-reason-input=""
          />
          <Input
            type="number"
            value={ttlMinutes}
            onChange={(e) => setTtlMinutes(e.target.value)}
            placeholder="TTL minutes"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={!tenantId || !reason.trim()}
            onClick={() => void handleRequestReadOnly()}
            data-request-ro-btn=""
          >
            Request Owner-Consented Read-Only Access
          </Button>
          {operator.isSuperAdmin && (
            <div className="ml-auto flex items-center gap-2">
              <div className="w-36">
                <AppSelect
                  label="Override Mode"
                  value={overrideMode}
                  onChange={(v: string) => setOverrideMode(v as 'READ_ONLY' | 'READ_WRITE')}
                  options={[
                    { value: 'READ_ONLY', label: 'READ_ONLY' },
                    { value: 'READ_WRITE', label: 'READ_WRITE' },
                  ]}
                />
              </div>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={!tenantId || !reason.trim()}
                onClick={() => void handleSuperOverride()}
                data-super-override-btn=""
              >
                <ShieldAlert className="mr-1.5 h-3.5 w-3.5" />
                SUPER_ADMIN Direct Override
              </Button>
            </div>
          )}
        </div>
      </div>

      <TableScrollRegion scrollRegionLabel="Support access grants" className="rounded-xl border border-border bg-card shadow-card">
        <table data-erp-table="" className="w-full text-left text-[13px]">
          <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
            <tr>
              <th className="px-3 py-2">Business</th>
              <th className="px-3 py-2">Mode & Reason</th>
              <th className="px-3 py-2">Status</th>
              <th data-erp-action-col="" className="sticky right-0 z-10 bg-card px-3 py-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((r) => (
              <tr key={r.id} data-saas-grant-row={r.id}>
                <td className="px-3 py-2 font-medium">{r.businessName ?? r.tenantId}</td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-1.5">
                    <Badge variant={r.accessMode === 'READ_WRITE' ? 'destructive' : 'default'}>{r.accessMode}</Badge>
                    {r.isSuperAdminOverride && <Badge variant="secondary">OVERRIDE</Badge>}
                  </div>
                  <div data-table-helper="" className="mt-1 text-[11px] text-ink-500">{r.reason}</div>
                </td>
                <td className="px-3 py-2"><Badge variant={statusVariant(r.status)}>{r.status}</Badge></td>
                <td data-erp-action-col="" className="sticky right-0 z-10 bg-card px-3 py-2 text-right">
                  {r.status === 'APPROVED' && (
                    <div className="inline-flex flex-nowrap gap-1.5 whitespace-nowrap">
                      {r.staffId === operator.id && (
                        <Button type="button" size="sm" variant="outline" onClick={() => void handleMint(r.id)} data-mint-grant-btn={r.id}>
                          Mint Token
                        </Button>
                      )}
                      <Button type="button" size="sm" variant="destructive" onClick={() => void handleRevoke(r.id)} data-saas-revoke-btn={r.id}>
                        Revoke
                      </Button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScrollRegion>
    </div>
  );
}

function PlatformReportsPanel() {
  const [summary, setSummary] = useState<SaasReportsSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void fetchSaasReportsSummary()
      .then(setSummary)
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load reports'));
  }, []);

  return (
    <div className="space-y-4" data-saas-panel="reports">
      <h1 className="text-lg font-semibold text-ink">Platform Revenue & Operations Reports</h1>
      {error && <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[13px] text-danger">{error}</div>}
      {summary && (
        <div className="grid gap-3 md:grid-cols-4">
          <div className="rounded-xl border border-border bg-card p-4 shadow-card">
            <p className="text-[12px] text-ink-500">Total / Active Tenants</p>
            <p className="mt-1 text-xl font-semibold text-ink">{summary.totalTenants} / {summary.activeTenants}</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-4 shadow-card">
            <p className="text-[12px] text-ink-500">Gross Collected</p>
            <p className="mt-1 text-xl font-semibold text-ink">{formatBdt(summary.grossCollectedMinor)}</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-4 shadow-card">
            <p className="text-[12px] text-ink-500">Refunded</p>
            <p className="mt-1 text-xl font-semibold text-ink">{formatBdt(summary.refundedMinor)}</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-4 shadow-card">
            <p className="text-[12px] text-ink-500">Net Revenue</p>
            <p className="mt-1 text-xl font-semibold text-ink">{formatBdt(summary.netRevenueMinor)}</p>
          </div>
        </div>
      )}
    </div>
  );
}

function AuditLogPanel() {
  const [rows, setRows] = useState<SaasAuditRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRows(await fetchSaasAuditLog());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load audit log');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-4" data-saas-panel="audit">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold text-ink">Platform Audit Log</h1>
        <Button type="button" size="sm" variant="outline" onClick={() => void load()}>Refresh</Button>
      </div>
      {error && <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[13px] text-danger">{error}</div>}
      <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-card">
        <table data-erp-table="" className="w-full text-left text-[13px]">
          <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
            <tr>
              <th className="px-3 py-2">Action</th>
              <th className="px-3 py-2">Actor</th>
              <th className="px-3 py-2">Target</th>
              <th className="px-3 py-2">Timestamp</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((r) => (
              <tr key={r.id} data-saas-audit-action={r.action}>
                <td className="px-3 py-2 font-medium text-ink">{r.action}</td>
                <td className="px-3 py-2">{r.actorName} ({r.actorType})</td>
                <td className="px-3 py-2 text-ink-600">{r.targetType} · {r.targetId ?? '—'}</td>
                <td className="px-3 py-2 text-[12px] text-ink-500">{r.createdAt.slice(0, 19).replace('T', ' ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
