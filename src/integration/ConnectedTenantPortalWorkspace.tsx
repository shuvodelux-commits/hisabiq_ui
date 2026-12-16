import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, CreditCard, HelpCircle, LifeBuoy, ShieldCheck, XCircle } from 'lucide-react';
import { Button } from '../components/Button';
import { Input } from '../components/Input';
import { AppSelect } from '../components/AppSelect';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '../components/Dialog';
import { Badge } from '../components/Badge';
import { TableScrollRegion } from '../components/Table';
import { useUiCopy } from '../i18n/useUiCopy';
import { useSession } from './SessionProvider.tsx';
import {
  createPortalInvoice,
  createPortalTicket,
  decidePortalSupportAccess,
  fetchPortalKb,
  fetchPortalSupportAccess,
  fetchPortalTickets,
  fetchTenantSubscription,
  replyPortalTicket,
  submitPortalPayment,
  type PortalInvoiceRow,
  type PortalKbArticle,
  type PortalSubscriptionOverview,
  type PortalSupportAccessRow,
  type PortalTicketRow,
} from './tenant-portal.ts';

function formatBdt(minor: number): string {
  return `৳${(minor / 100).toLocaleString('en-BD', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function statusVariant(status: string): 'default' | 'secondary' | 'outline' | 'destructive' {
  if (status === 'ACTIVE' || status === 'PAID' || status === 'APPROVED' || status === 'RESOLVED') return 'default';
  if (status === 'EXPIRED' || status === 'SUSPENDED' || status === 'REJECTED' || status === 'REVOKED') {
    return 'destructive';
  }
  if (status === 'GRACE' || status === 'PAST_DUE' || status === 'VERIFICATION_PENDING' || status === 'PENDING') {
    return 'secondary';
  }
  return 'outline';
}

/**
 * Live Subscription Lifecycle Banner mounted inside ConnectedAppShell.
 * Surfaces GRACE/PAST_DUE renewal warnings and EXPIRED read-only status without blocking /app/subscription.
 */
export function SubscriptionLifecycleBanner() {
  const { snapshot } = useSession();
  const { text } = useUiCopy();
  const [overview, setOverview] = useState<PortalSubscriptionOverview | null>(null);
  const accessToken = snapshot.status === 'authenticated' ? snapshot.accessToken : '';

  useEffect(() => {
    if (!accessToken) return;
    let cancelled = false;
    void fetchTenantSubscription(accessToken)
      .then((res) => {
        if (!cancelled) setOverview(res);
      })
      .catch(() => {
        // Non-blocking banner
      });
    return () => {
      cancelled = true;
    };
  }, [accessToken]);

  if (!overview) return null;
  const st = overview.subscription.status;
  if (st !== 'EXPIRED' && st !== 'GRACE' && st !== 'PAST_DUE') return null;

  const isExpired = st === 'EXPIRED';
  return (
    <div
      role="status"
      data-subscription-lifecycle-banner={st}
      className={`mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[13px] ${
        isExpired
          ? 'border-danger/30 bg-danger-bg text-danger'
          : 'border-warning/30 bg-warning-bg text-warning'
      }`}
    >
      <div className="flex items-center gap-2">
        <AlertTriangle className="h-4 w-4 shrink-0" />
        <span>
          {isExpired
            ? text(
                'Subscription expired — workspace is in Read-Only mode. Submit renewal payment to restore full writes.',
                'সাবস্ক্রিপশন মেয়াদোত্তীর্ণ — এখন শুধু দেখার মোড চালু আছে। পূর্ণ অ্যাক্সেস ফিরে পেতে রিনিউ পেমেন্ট জমা দিন।',
              )
            : text(
                `Subscription is in ${st} period (${overview.subscription.graceEndsAt ? `until ${overview.subscription.graceEndsAt.slice(0, 10)}` : 'action needed'}). Renew to avoid read-only mode.`,
                `সাবস্ক্রিপশন ${st} অবস্থায় আছে। রিড-অনলি মোড এড়াতে দ্রুত রিনিউ করুন।`,
              )}
        </span>
      </div>
      <Link to="/app/subscription" className="font-medium underline">
        {text('Manage Subscription', 'সাবস্ক্রিপশন দেখুন')}
      </Link>
    </div>
  );
}

/**
 * Connected /app/subscription — Live Tenant Billing, Plan Renewal, SMS Packs & Manual Payment Submission.
 */
export function ConnectedTenantSubscriptionWorkspace() {
  const { snapshot } = useSession();
  const { text } = useUiCopy();
  const [overview, setOverview] = useState<PortalSubscriptionOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<'invoices' | 'payments' | 'plans' | 'addons'>('invoices');

  // Order form state
  const [selectedPlanCode, setSelectedPlanCode] = useState('PRO');
  const [months, setMonths] = useState('1');
  const [offerCode, setOfferCode] = useState('');
  const [ordering, setOrdering] = useState(false);

  // Payment submission modal
  const [payInvoice, setPayInvoice] = useState<PortalInvoiceRow | null>(null);
  const [payMethod, setPayMethod] = useState<'BKASH' | 'NAGAD' | 'ROCKET' | 'BANK'>('BKASH');
  const [senderNumber, setSenderNumber] = useState('');
  const [trxId, setTrxId] = useState('');
  const [referenceNote, setReferenceNote] = useState('');
  const [submittingPay, setSubmittingPay] = useState(false);

  const accessToken = snapshot.status === 'authenticated' ? snapshot.accessToken : '';
  const isOwner = snapshot.status === 'authenticated' && snapshot.roleName.toLowerCase() === 'owner';

  const load = useCallback(async () => {
    if (!accessToken) return;
    setLoading(true);
    setError(null);
    try {
      const data = await fetchTenantSubscription(accessToken);
      setOverview(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load subscription details');
    } finally {
      setLoading(false);
    }
  }, [accessToken]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleOrderPlan = async () => {
    if (!accessToken) return;
    setOrdering(true);
    setError(null);
    setNotice(null);
    try {
      const res = await createPortalInvoice(accessToken, {
        kind: 'SUBSCRIPTION',
        planCode: selectedPlanCode,
        months: Number(months) || 1,
        ...(offerCode.trim() ? { offerCode: offerCode.trim() } : {}),
      });
      setNotice(`Invoice ${res.invoiceNumber} created (${formatBdt(res.amountMinor)}). Submit payment proof to activate.`);
      setTab('invoices');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create subscription invoice');
    } finally {
      setOrdering(false);
    }
  };

  const handleOrderAddon = async (addonCode: string, kind: 'SMS_PACK' | 'ADDON') => {
    if (!accessToken) return;
    setOrdering(true);
    setError(null);
    setNotice(null);
    try {
      const res = await createPortalInvoice(accessToken, {
        kind,
        addonCode,
        ...(offerCode.trim() ? { offerCode: offerCode.trim() } : {}),
      });
      setNotice(`Invoice ${res.invoiceNumber} created (${formatBdt(res.amountMinor)}).`);
      setTab('invoices');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create add-on invoice');
    } finally {
      setOrdering(false);
    }
  };

  const handleSubmitPayment = async () => {
    if (!payInvoice || !accessToken) return;
    setSubmittingPay(true);
    setError(null);
    setNotice(null);
    try {
      const res = await submitPortalPayment(accessToken, {
        invoiceId: payInvoice.id,
        method: payMethod,
        senderNumber: senderNumber.trim(),
        trxId: trxId.trim(),
        amountMinor: payInvoice.amountMinor,
        ...(referenceNote.trim() ? { referenceNote: referenceNote.trim() } : {}),
      });
      setNotice(`Payment ${res.paymentNumber} submitted for verification.`);
      setPayInvoice(null);
      setSenderNumber('');
      setTrxId('');
      setReferenceNote('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to submit payment');
    } finally {
      setSubmittingPay(false);
    }
  };

  if (loading && !overview) {
    return (
      <div role="status" className="py-10 text-center text-[13px] text-ink-500">
        {text('Loading subscription…', 'সাবস্ক্রিপশন লোড হচ্ছে…')}
      </div>
    );
  }

  return (
    <section data-connected-tenant-subscription="" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-ink">
            {text('My Subscription & Billing', 'আমার সাবস্ক্রিপশন ও বিলিং')}
          </h1>
          <p className="text-[12px] text-ink-500">
            {(overview?.tenant.businessName || (snapshot.status === 'authenticated' ? snapshot.businessName : ''))} · {text('Live Cloudflare Control Plane', 'লাইভ ক্লাউডফ্লেয়ার বিলিং')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link to="/app/support">
            <Button type="button" variant="outline" size="sm">
              <LifeBuoy className="mr-1.5 h-3.5 w-3.5" />
              {text('Support & Access', 'সাপোর্ট ও অ্যাক্সেস')}
            </Button>
          </Link>
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
            {text('Refresh', 'রিফ্রেশ')}
          </Button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-lg border border-success/30 bg-success-bg px-3 py-2 text-[13px] text-success">
          {notice}
        </div>
      )}

      {overview && (
        <>
          <div className="grid gap-3 md:grid-cols-4">
            <div className="rounded-xl border border-border bg-card p-4 shadow-card">
              <p className="text-[12px] text-ink-500">{text('Current Plan', 'বর্তমান প্ল্যান')}</p>
              <p className="mt-1 text-lg font-semibold text-ink" data-portal-plan-code={overview.subscription.plan.code}>
                {overview.subscription.plan.name} ({overview.subscription.plan.code})
              </p>
              <div className="mt-2">
                <Badge variant={statusVariant(overview.subscription.status)} data-portal-sub-status={overview.subscription.status}>
                  {overview.subscription.status}
                </Badge>
              </div>
              {overview.subscription.endsAt && (
                <p className="mt-2 text-[11px] text-ink-500">
                  {text('Renews / Ends:', 'মেয়াদ:')} {overview.subscription.endsAt.slice(0, 10)}
                </p>
              )}
            </div>

            <div className="rounded-xl border border-border bg-card p-4 shadow-card">
              <p className="text-[12px] text-ink-500">{text('Team Capacity', 'স্টাফ সীমা')}</p>
              <p className="mt-1 text-lg font-semibold text-ink">
                {overview.usage.activeUsers} / {overview.usage.maxUsers}
              </p>
              <p className="mt-2 text-[11px] text-ink-500">
                {text('Active users allowed on plan', 'প্ল্যানে অনুমোদিত সক্রিয় ইউজার')}
              </p>
            </div>

            <div className="rounded-xl border border-border bg-card p-4 shadow-card">
              <p className="text-[12px] text-ink-500">{text('SMS Credits', 'এসএমএস ব্যালেন্স')}</p>
              <p className="mt-1 text-lg font-semibold text-ink" data-portal-sms-balance={overview.usage.smsAvailable}>
                {overview.usage.smsAvailable}
              </p>
              <p className="mt-2 text-[11px] text-ink-500">
                {text('Available SMS credits', 'ব্যবহারযোগ্য এসএমএস ক্রেডিট')}
              </p>
            </div>

            <div className="rounded-xl border border-border bg-card p-4 shadow-card">
              <p className="text-[12px] text-ink-500">{text('Active Entitlements', 'সক্রিয় অ্যাড-অন')}</p>
              <p className="mt-1 text-lg font-semibold text-ink">{overview.entitlements.length}</p>
              <p className="mt-2 text-[11px] text-ink-500">
                {overview.entitlements.map((e) => e.featureKey).join(', ') || text('Core ERP features', 'কোর ইআরপি ফিচার')}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap gap-2 border-b border-border pb-2">
            {(
              [
                ['invoices', text('Invoices', 'ইনভয়েস')],
                ['payments', text('Payments', 'পেমেন্ট হিস্ট্রি')],
                ['plans', text('Upgrade / Renew Plan', 'প্ল্যান রিনিউ / আপগ্রেড')],
                ['addons', text('SMS Packs & Add-ons', 'এসএমএস ও অ্যাড-অন')],
              ] as const
            ).map(([k, label]) => (
              <Button
                key={k}
                type="button"
                size="sm"
                variant={tab === k ? 'default' : 'outline'}
                onClick={() => setTab(k)}
              >
                {label}
              </Button>
            ))}
          </div>

          {tab === 'invoices' && (
            <TableScrollRegion
              scrollRegionLabel={text('Billing invoices', 'বিলিং ইনভয়েস')}
              className="rounded-xl border border-border bg-card shadow-card"
            >
              <table data-erp-table="" className="w-full text-left text-[13px]">
                <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
                  <tr>
                    <th className="px-3 py-2">{text('Invoice #', 'ইনভয়েস #')}</th>
                    <th className="px-3 py-2">{text('Description', 'বিবরণ')}</th>
                    <th className="px-3 py-2">{text('Amount', 'পরিমাণ')}</th>
                    <th className="px-3 py-2">{text('Status', 'স্ট্যাটাস')}</th>
                    <th className="px-3 py-2">{text('Due Date', 'শেষ তারিখ')}</th>
                    <th data-erp-action-col="" className="sticky right-0 z-10 bg-card px-3 py-2 text-right">{text('Action', 'অ্যাকশন')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {overview.invoices.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-6 text-center text-[13px] text-ink-500">
                        {text('No billing invoices yet. Order a plan or SMS pack to get started.', 'কোনো বিলিং ইনভয়েস নেই।')}
                      </td>
                    </tr>
                  ) : (
                    overview.invoices.map((inv) => (
                      <tr key={inv.id} data-portal-invoice-row={inv.id}>
                        <td className="px-3 py-2 font-medium text-ink">{inv.invoiceNumber}</td>
                        <td className="px-3 py-2 text-ink">
                          {inv.description}
                          <div data-table-helper="" className="text-[11px] text-ink-500">{inv.kind}</div>
                        </td>
                        <td className="px-3 py-2 font-medium text-ink">{formatBdt(inv.amountMinor)}</td>
                        <td className="px-3 py-2">
                          <Badge variant={statusVariant(inv.status)}>{inv.status}</Badge>
                        </td>
                        <td className="px-3 py-2 text-ink-600">{inv.dueDate}</td>
                        <td data-erp-action-col="" className="sticky right-0 z-10 bg-card px-3 py-2 text-right">
                          {inv.status === 'UNPAID' && isOwner && (
                            <Button
                              type="button"
                              size="sm"
                              className="whitespace-nowrap"
                              onClick={() => setPayInvoice(inv)}
                              data-submit-payment-btn={inv.id}
                            >
                              <CreditCard className="mr-1.5 h-3.5 w-3.5" />
                              {text('Submit Payment', 'পেমেন্ট জমা দিন')}
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </TableScrollRegion>
          )}

          {tab === 'payments' && (
            <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-card">
              <table data-erp-table="" className="w-full text-left text-[13px]">
                <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
                  <tr>
                    <th className="px-3 py-2">{text('Payment #', 'পেমেন্ট #')}</th>
                    <th className="px-3 py-2">{text('Method', 'মাধ্যম')}</th>
                    <th className="px-3 py-2">{text('TrxID / Sender', 'TrxID / প্রেরক')}</th>
                    <th className="px-3 py-2">{text('Amount', 'পরিমাণ')}</th>
                    <th className="px-3 py-2">{text('Status', 'স্ট্যাটাস')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {overview.payments.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-6 text-center text-[13px] text-ink-500">
                        {text('No payment submissions yet.', 'কোনো পেমেন্ট জমা দেওয়া হয়নি।')}
                      </td>
                    </tr>
                  ) : (
                    overview.payments.map((p) => (
                      <tr key={p.id}>
                        <td className="px-3 py-2 font-medium text-ink">{p.paymentNumber}</td>
                        <td className="px-3 py-2">{p.method}</td>
                        <td className="px-3 py-2">
                          <div>{p.trxId}</div>
                          <div data-table-helper="" className="text-[11px] text-ink-500">{p.senderNumber}</div>
                        </td>
                        <td className="px-3 py-2 font-medium">{formatBdt(p.amountMinor)}</td>
                        <td className="px-3 py-2">
                          <Badge variant={statusVariant(p.status)}>{p.status}</Badge>
                          {p.rejectionReason && (
                            <div data-table-helper="" className="mt-1 text-[11px] text-danger">
                              {p.rejectionReason}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}

          {tab === 'plans' && (
            <div className="space-y-4 rounded-xl border border-border bg-card p-4 shadow-card">
              <div className="grid gap-3 md:grid-cols-4">
                {overview.catalog.plans.map((plan) => (
                  <div
                    key={plan.id}
                    className={`rounded-lg border p-3 ${
                      selectedPlanCode === plan.code ? 'border-primary bg-primary/5' : 'border-border'
                    }`}
                  >
                    <p className="text-sm font-semibold text-ink">{plan.name}</p>
                    <p className="mt-1 text-base font-semibold text-ink">{formatBdt(plan.priceMinor)}/mo</p>
                    <p className="mt-1 text-[11px] text-ink-500">Up to {plan.maxUsers} users</p>
                    <Button
                      type="button"
                      size="sm"
                      variant={selectedPlanCode === plan.code ? 'default' : 'outline'}
                      className="mt-3 w-full"
                      onClick={() => setSelectedPlanCode(plan.code)}
                      data-select-plan={plan.code}
                    >
                      {selectedPlanCode === plan.code ? text('Selected', 'নির্বাচিত') : text('Select', 'বাছাই করুন')}
                    </Button>
                  </div>
                ))}
              </div>
              {isOwner ? (
                <div className="flex flex-wrap items-end gap-3 border-t border-border pt-3">
                  <div className="w-36">
                    <label className="mb-1 block text-[12px] text-ink-600">{text('Duration', 'মেয়াদ')}</label>
                    <AppSelect
                      label={text('Duration', 'মেয়াদ')}
                      value={months}
                      onChange={setMonths}
                      options={[
                        { value: '1', label: '1 Month' },
                        { value: '3', label: '3 Months' },
                        { value: '6', label: '6 Months' },
                        { value: '12', label: '12 Months' },
                      ]}
                    />
                  </div>
                  <div className="w-48">
                    <label className="mb-1 block text-[12px] text-ink-600">{text('Promo Code (optional)', 'প্রোমো কোড')}</label>
                    <Input
                      value={offerCode}
                      onChange={(e) => setOfferCode(e.target.value)}
                      placeholder="e.g. LAUNCH20"
                    />
                  </div>
                  <Button
                    type="button"
                    disabled={ordering}
                    onClick={() => void handleOrderPlan()}
                    data-order-plan-btn=""
                  >
                    {ordering ? text('Creating…', 'তৈরি হচ্ছে…') : text('Create Renewal Invoice', 'রিনিউ ইনভয়েস তৈরি করুন')}
                  </Button>
                </div>
              ) : (
                <p className="text-[12px] text-ink-500">
                  {text('Only the Business Owner can create subscription invoices.', 'শুধুমাত্র বিজনেস ওনার সাবস্ক্রিপশন ইনভয়েস তৈরি করতে পারবেন।')}
                </p>
              )}
            </div>
          )}

          {tab === 'addons' && (
            <div className="grid gap-3 md:grid-cols-3">
              {overview.catalog.addons.map((addon) => (
                <div key={addon.id} className="rounded-xl border border-border bg-card p-4 shadow-card">
                  <p className="text-sm font-semibold text-ink">{addon.name}</p>
                  <p className="mt-1 text-base font-semibold text-ink">{formatBdt(addon.priceMinor)}</p>
                  <p className="mt-1 text-[11px] text-ink-500">{addon.kind} · {addon.code}</p>
                  {isOwner && (
                    <Button
                      type="button"
                      size="sm"
                      className="mt-3"
                      disabled={ordering}
                      onClick={() =>
                        void handleOrderAddon(addon.code, addon.kind === 'SMS_PACK' ? 'SMS_PACK' : 'ADDON')
                      }
                    >
                      {text('Order Now', 'অর্ডার করুন')}
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}

      <Dialog
        open={Boolean(payInvoice)}
        onOpenChange={(open) => { if (!open) setPayInvoice(null); }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{text('Submit Manual Payment Proof', 'ম্যানুয়াল পেমেন্ট প্রমাণ জমা দিন')}</DialogTitle>
          </DialogHeader>
          {payInvoice && (
            <div className="space-y-3">
              <p className="text-[13px] text-ink-600">
                {payInvoice.invoiceNumber} · {payInvoice.description} · <strong>{formatBdt(payInvoice.amountMinor)}</strong>
              </p>
              <div>
                <AppSelect
                  label={text('Payment Method', 'পেমেন্ট মাধ্যম')}
                  value={payMethod}
                  onChange={(v: string) => setPayMethod(v as 'BKASH' | 'NAGAD' | 'ROCKET' | 'BANK')}
                  options={[
                    { value: 'BKASH', label: 'bKash' },
                    { value: 'NAGAD', label: 'Nagad' },
                    { value: 'ROCKET', label: 'Rocket' },
                    { value: 'BANK', label: 'Bank Transfer' },
                  ]}
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-ink-600">{text('Sender Number / Account', 'প্রেরকের নম্বর')}</label>
                <Input
                  value={senderNumber}
                  onChange={(e) => setSenderNumber(e.target.value)}
                  placeholder="017XXXXXXXX"
                  data-pay-sender=""
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-ink-600">{text('Transaction ID (TrxID)', 'ট্রানজেকশন আইডি')}</label>
                <Input
                  value={trxId}
                  onChange={(e) => setTrxId(e.target.value)}
                  placeholder="e.g. BKX998877"
                  data-pay-trx=""
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] text-ink-600">{text('Reference Note (optional)', 'নোট')}</label>
                <Input
                  value={referenceNote}
                  onChange={(e) => setReferenceNote(e.target.value)}
                  placeholder="Optional note"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="outline" size="sm" onClick={() => setPayInvoice(null)}>
                  {text('Cancel', 'বাতিল')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={submittingPay || !senderNumber.trim() || !trxId.trim()}
                  onClick={() => void handleSubmitPayment()}
                  data-confirm-pay-submit=""
                >
                  {submittingPay ? text('Submitting…', 'জমা হচ্ছে…') : text('Submit for Verification', 'যাচাইয়ের জন্য জমা দিন')}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

/**
 * Connected /app/support — Live Support Access Consent (Owner Approve/Reject/Revoke), Tickets & Knowledge Base.
 */
export function ConnectedTenantSupportWorkspace() {
  const { snapshot } = useSession();
  const { text } = useUiCopy();
  const [tab, setTab] = useState<'access' | 'tickets' | 'kb'>('access');
  const [grants, setGrants] = useState<PortalSupportAccessRow[]>([]);
  const [tickets, setTickets] = useState<PortalTicketRow[]>([]);
  const [kb, setKb] = useState<PortalKbArticle[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Ticket creation
  const [subject, setSubject] = useState('');
  const [category, setCategory] = useState('POS');
  const [priority, setPriority] = useState<'LOW' | 'NORMAL' | 'HIGH' | 'URGENT'>('NORMAL');
  const [message, setMessage] = useState('');
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});

  const accessToken = snapshot.status === 'authenticated' ? snapshot.accessToken : '';
  const isOwner = snapshot.status === 'authenticated' && snapshot.roleName.toLowerCase() === 'owner';

  const load = useCallback(async () => {
    if (!accessToken) return;
    setLoading(true);
    setError(null);
    try {
      const [sa, tkt, articles] = await Promise.all([
        fetchPortalSupportAccess(accessToken),
        fetchPortalTickets(accessToken),
        fetchPortalKb(accessToken),
      ]);
      setGrants(sa);
      setTickets(tkt);
      setKb(articles);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load support portal');
    } finally {
      setLoading(false);
    }
  }, [accessToken]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleDecide = async (grantId: string, decision: 'APPROVE' | 'REJECT' | 'REVOKE') => {
    if (!accessToken) return;
    setError(null);
    setNotice(null);
    try {
      const res = await decidePortalSupportAccess(accessToken, grantId, decision);
      setNotice(`Support access request ${res.status.toLowerCase()}.`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update support access');
    }
  };

  const handleCreateTicket = async () => {
    if (!accessToken || !subject.trim() || !message.trim()) return;
    setError(null);
    setNotice(null);
    try {
      const res = await createPortalTicket(accessToken, {
        subject: subject.trim(),
        category,
        priority,
        message: message.trim(),
      });
      setNotice(`Ticket ${res.ticketNumber} created.`);
      setSubject('');
      setMessage('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create ticket');
    }
  };

  const handleReply = async (ticketId: string) => {
    const body = (replyDrafts[ticketId] ?? '').trim();
    if (!accessToken || !body) return;
    setError(null);
    try {
      await replyPortalTicket(accessToken, ticketId, body);
      setReplyDrafts((prev) => ({ ...prev, [ticketId]: '' }));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to send reply');
    }
  };

  return (
    <section data-connected-tenant-support="" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-ink">
            {text('Support & Access Control', 'সাপোর্ট ও অ্যাক্সেস কন্ট্রোল')}
          </h1>
          <p className="text-[12px] text-ink-500">
            {text('Approve or revoke time-limited Read-Only support grants, open tickets, and browse help articles.', 'সময়সীমা-ভিত্তিক রিড-অনলি সাপোর্ট অ্যাক্সেস অনুমোদন/বাতিল করুন ও টিকেট খুলুন।')}
          </p>
        </div>
        <Link to="/app/subscription">
          <Button type="button" variant="outline" size="sm">
            {text('My Subscription', 'আমার সাবস্ক্রিপশন')}
          </Button>
        </Link>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[13px] text-danger">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-lg border border-success/30 bg-success-bg px-3 py-2 text-[13px] text-success">
          {notice}
        </div>
      )}

      <div className="flex flex-wrap gap-2 border-b border-border pb-2">
        <Button type="button" size="sm" variant={tab === 'access' ? 'default' : 'outline'} onClick={() => setTab('access')}>
          <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />
          {text(`Support Access (${grants.length})`, `সাপোর্ট অ্যাক্সেস (${grants.length})`)}
        </Button>
        <Button type="button" size="sm" variant={tab === 'tickets' ? 'default' : 'outline'} onClick={() => setTab('tickets')}>
          <LifeBuoy className="mr-1.5 h-3.5 w-3.5" />
          {text(`Tickets (${tickets.length})`, `টিকেট (${tickets.length})`)}
        </Button>
        <Button type="button" size="sm" variant={tab === 'kb' ? 'default' : 'outline'} onClick={() => setTab('kb')}>
          <HelpCircle className="mr-1.5 h-3.5 w-3.5" />
          {text(`Help Articles (${kb.length})`, `হেল্প আর্টিকেল (${kb.length})`)}
        </Button>
      </div>

      {loading && grants.length === 0 && tickets.length === 0 ? (
        <div role="status" className="py-8 text-center text-[13px] text-ink-500">
          {text('Loading support portal…', 'লোড হচ্ছে…')}
        </div>
      ) : tab === 'access' ? (
        <TableScrollRegion
          scrollRegionLabel={text('Support access', 'সাপোর্ট অ্যাক্সেস')}
          className="rounded-xl border border-border bg-card shadow-card"
        >
          <table data-erp-table="" className="w-full text-left text-[13px]">
            <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
              <tr>
                <th className="px-3 py-2">{text('Operator', 'অপারেটর')}</th>
                <th className="px-3 py-2">{text('Mode & Reason', 'মোড ও কারণ')}</th>
                <th className="px-3 py-2">{text('TTL / Expiry', 'মেয়াদ')}</th>
                <th className="px-3 py-2">{text('Status', 'স্ট্যাটাস')}</th>
                <th data-erp-action-col="" className="sticky right-0 z-10 bg-card px-3 py-2 text-right">{text('Owner Action', 'অ্যাকশন')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {grants.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-ink-500">
                    {text('No support access requests for your business.', 'কোনো সাপোর্ট অ্যাক্সেস অনুরোধ নেই।')}
                  </td>
                </tr>
              ) : (
                grants.map((g) => (
                  <tr key={g.id} data-portal-grant-row={g.id}>
                    <td className="px-3 py-2 font-medium text-ink">
                      {g.staffName}
                      <div data-table-helper="" className="text-[11px] text-ink-500">{g.staffCode}</div>
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-1.5">
                        <Badge variant={g.accessMode === 'READ_WRITE' ? 'destructive' : 'default'}>{g.accessMode}</Badge>
                        {g.isSuperAdminOverride && <Badge variant="secondary">SUPER_ADMIN OVERRIDE</Badge>}
                      </div>
                      <div data-table-helper="" className="mt-1 text-[11px] text-ink-600">{g.reason}</div>
                    </td>
                    <td className="px-3 py-2 text-[12px] text-ink-600">
                      {g.ttlMinutes}m {g.expiresAt ? `· until ${g.expiresAt.slice(11, 16)} UTC` : ''}
                    </td>
                    <td className="px-3 py-2">
                      <Badge variant={statusVariant(g.status)}>{g.status}</Badge>
                    </td>
                    <td data-erp-action-col="" className="sticky right-0 z-10 bg-card px-3 py-2 text-right">
                      {isOwner && g.status === 'PENDING' && (
                        <div className="inline-flex flex-nowrap gap-1.5 whitespace-nowrap">
                          <Button
                            type="button"
                            size="sm"
                            onClick={() => void handleDecide(g.id, 'APPROVE')}
                            data-approve-grant-btn={g.id}
                          >
                            <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
                            {text('Approve', 'অনুমোদন')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => void handleDecide(g.id, 'REJECT')}
                            data-reject-grant-btn={g.id}
                          >
                            <XCircle className="mr-1 h-3.5 w-3.5" />
                            {text('Reject', 'প্রত্যাখ্যান')}
                          </Button>
                        </div>
                      )}
                      {isOwner && g.status === 'APPROVED' && (
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          className="whitespace-nowrap"
                          onClick={() => void handleDecide(g.id, 'REVOKE')}
                          data-revoke-grant-btn={g.id}
                        >
                          {text('Revoke Now', 'এখনই বাতিল করুন')}
                        </Button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </TableScrollRegion>
      ) : tab === 'tickets' ? (
        <div className="space-y-4">
          <div className="rounded-xl border border-border bg-card p-4 shadow-card">
            <h2 className="text-sm font-semibold text-ink">{text('Open a Support Ticket', 'নতুন সাপোর্ট টিকেট')}</h2>
            <div className="mt-3 grid gap-3 md:grid-cols-3">
              <Input
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder={text('Subject', 'বিষয়')}
              />
              <AppSelect
                label={text('Category', 'ক্যাটাগরি')}
                value={category}
                onChange={setCategory}
                options={[
                  { value: 'POS', label: 'POS & Sales' },
                  { value: 'BILLING', label: 'Billing & Subscription' },
                  { value: 'INVENTORY', label: 'Inventory & Stock' },
                  { value: 'GENERAL', label: 'General' },
                ]}
              />
              <AppSelect
                label={text('Priority', 'অগ্রাধিকার')}
                value={priority}
                onChange={(v: string) => setPriority(v as 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT')}
                options={[
                  { value: 'LOW', label: 'Low' },
                  { value: 'NORMAL', label: 'Normal' },
                  { value: 'HIGH', label: 'High' },
                  { value: 'URGENT', label: 'Urgent' },
                ]}
              />
            </div>
            <div className="mt-3 flex gap-2">
              <Input
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder={text('Describe your issue…', 'সমস্যার বিবরণ লিখুন…')}
              />
              <Button type="button" size="sm" onClick={() => void handleCreateTicket()}>
                {text('Submit Ticket', 'জমা দিন')}
              </Button>
            </div>
          </div>

          {tickets.map((t) => (
            <div key={t.id} className="rounded-xl border border-border bg-card p-4 shadow-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="text-sm font-semibold text-ink">{t.ticketNumber} · {t.subject}</span>
                  <span className="ml-2 text-[11px] text-ink-500">{t.category} · {t.priority}</span>
                </div>
                <Badge variant={statusVariant(t.status)}>{t.status}</Badge>
              </div>
              <div className="mt-3 space-y-2 border-t border-border pt-2">
                {t.messages.map((m) => (
                  <div key={m.id} className="rounded-lg bg-surface px-3 py-2 text-[12px]">
                    <span className="font-medium text-ink">{m.senderName}</span>
                    <span className="ml-2 text-[11px] text-ink-500">{m.createdAt.slice(0, 16).replace('T', ' ')}</span>
                    <p className="mt-1 text-ink-700">{m.body}</p>
                  </div>
                ))}
                <div className="flex gap-2 pt-1">
                  <Input
                    value={replyDrafts[t.id] ?? ''}
                    onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [t.id]: e.target.value }))}
                    placeholder={text('Write a reply…', 'উত্তর লিখুন…')}
                  />
                  <Button type="button" size="sm" variant="outline" onClick={() => void handleReply(t.id)}>
                    {text('Reply', 'উত্তর দিন')}
                  </Button>
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {kb.length === 0 ? (
            <div className="rounded-xl border border-border bg-card p-6 text-center text-[13px] text-ink-500">
              {text('No help articles published yet.', 'কোনো হেল্প আর্টিকেল এখনো প্রকাশিত হয়নি।')}
            </div>
          ) : (
            kb.map((a) => (
              <div key={a.id} className="rounded-xl border border-border bg-card p-4 shadow-card">
                <p className="text-[11px] uppercase tracking-wider text-ink-500">{a.category}</p>
                <h3 className="mt-1 text-sm font-semibold text-ink">{a.title}</h3>
                {a.titleBn && <p className="font-bn text-[12px] text-ink-500">{a.titleBn}</p>}
                <p className="mt-2 whitespace-pre-wrap text-[13px] text-ink-700">{a.body}</p>
              </div>
            ))
          )}
        </div>
      )}
    </section>
  );
}
