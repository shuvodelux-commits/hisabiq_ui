import { useCallback, useEffect, useState } from 'react';
import { Button } from '../components/Button';
import { Input } from '../components/Input';
import { AppSelect } from '../components/AppSelect';
import { Badge } from '../components/Badge';
import { TableScrollRegion } from '../components/Table';
import {
  fetchSaasList,
  fetchSaasObject,
  saasApiJson,
  type SaasOperatorProfile,
} from './saas-control.ts';

function formatBdt(minor: number): string {
  return `৳${(minor / 100).toLocaleString('en-BD', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function asStr(v: unknown): string {
  return typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v);
}

function asNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : Number(v ?? 0) || 0;
}

export function ConnectedSaasSubscriptionsPanel() {
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [tenantId, setTenantId] = useState('');
  const [planCode, setPlanCode] = useState('PRO');
  const [status, setStatus] = useState('ACTIVE');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows(await fetchSaasList('subscriptions'));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load subscriptions');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleUpdate = async () => {
    if (!tenantId.trim()) return;
    setError(null);
    setNotice(null);
    try {
      await saasApiJson('PATCH', `/api/v1/saas/subscriptions/${encodeURIComponent(tenantId.trim())}`, { planCode, status });
      setNotice('Subscription updated.');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update subscription');
    }
  };

  return (
    <div className="space-y-4" data-saas-panel="subscriptions">
      <h1 className="text-lg font-semibold text-ink">Subscriptions</h1>
      {error && <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[13px] text-danger">{error}</div>}
      {notice && <div role="status" className="rounded-lg bg-success-bg px-3 py-2 text-[13px] text-success">{notice}</div>}
      <div className="flex flex-wrap items-end gap-2 rounded-xl border border-border bg-card p-3 shadow-card">
        <Input value={tenantId} onChange={(e) => setTenantId(e.target.value)} placeholder="Tenant ID (ULID)" className="w-64" />
        <div className="w-36">
          <AppSelect
            label="Plan"
            value={planCode}
            onChange={setPlanCode}
            options={[
              { value: 'FREE', label: 'FREE' },
              { value: 'COUNTER', label: 'COUNTER' },
              { value: 'PRO', label: 'PRO' },
              { value: 'PLUS', label: 'PLUS' },
            ]}
          />
        </div>
        <div className="w-36">
          <AppSelect
            label="Status"
            value={status}
            onChange={setStatus}
            options={[
              { value: 'ACTIVE', label: 'ACTIVE' },
              { value: 'TRIAL', label: 'TRIAL' },
              { value: 'GRACE', label: 'GRACE' },
              { value: 'EXPIRED', label: 'EXPIRED' },
              { value: 'SUSPENDED', label: 'SUSPENDED' },
            ]}
          />
        </div>
        <Button type="button" size="sm" onClick={() => void handleUpdate()}>Update Subscription</Button>
      </div>
      <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-card">
        <table data-erp-table="" className="w-full text-left text-[13px]">
          <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
            <tr>
              <th className="px-3 py-2">Business</th>
              <th className="px-3 py-2">Plan</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2">Ends At</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((r) => (
              <tr key={asStr(r.id)}>
                <td className="px-3 py-2">
                  <div className="font-medium text-ink">{asStr(r.business_name)}</div>
                  <div data-table-helper="" className="text-[11px] text-ink-500">{asStr(r.tenant_id)}</div>
                </td>
                <td className="px-3 py-2">{asStr(r.plan_name)} ({asStr(r.plan_code)})</td>
                <td className="px-3 py-2"><Badge>{asStr(r.status)}</Badge></td>
                <td className="px-3 py-2 text-ink-600">{asStr(r.ends_at).slice(0, 10) || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ConnectedSaasInvoicesPanel() {
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows(await fetchSaasList('invoices'));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load invoices');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-4" data-saas-panel="invoices">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold text-ink">Platform Invoices</h1>
        <Button type="button" size="sm" variant="outline" onClick={() => void load()}>Refresh</Button>
      </div>
      {error && <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[13px] text-danger">{error}</div>}
      <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-card">
        <table data-erp-table="" className="w-full text-left text-[13px]">
          <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
            <tr>
              <th className="px-3 py-2">Invoice #</th>
              <th className="px-3 py-2">Business</th>
              <th className="px-3 py-2">Description</th>
              <th className="px-3 py-2">Amount</th>
              <th className="px-3 py-2">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((r) => (
              <tr key={asStr(r.id)}>
                <td className="px-3 py-2 font-medium">{asStr(r.invoice_number)}</td>
                <td className="px-3 py-2">{asStr(r.business_name) || asStr(r.tenant_id)}</td>
                <td className="px-3 py-2">{asStr(r.description)}</td>
                <td className="px-3 py-2 font-medium">{formatBdt(asNum(r.amount_minor))}</td>
                <td className="px-3 py-2"><Badge>{asStr(r.status)}</Badge></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ConnectedSaasRefundsPanel() {
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows(await fetchSaasList('refunds'));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load refunds');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const decide = async (id: string, decision: 'COMPLETE' | 'REJECT') => {
    setError(null);
    try {
      await saasApiJson('POST', `/api/v1/saas/refunds/${encodeURIComponent(id)}/process`, { decision });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to process refund');
    }
  };

  return (
    <div className="space-y-4" data-saas-panel="refunds">
      <h1 className="text-lg font-semibold text-ink">Refunds</h1>
      {error && <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[13px] text-danger">{error}</div>}
      <TableScrollRegion scrollRegionLabel="Refund requests" className="rounded-xl border border-border bg-card shadow-card">
        <table data-erp-table="" className="w-full text-left text-[13px]">
          <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
            <tr>
              <th className="px-3 py-2">Refund #</th>
              <th className="px-3 py-2">Amount</th>
              <th className="px-3 py-2">Method</th>
              <th className="px-3 py-2">Status</th>
              <th data-erp-action-col="" className="sticky right-0 z-10 bg-card px-3 py-2 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((r) => (
              <tr key={asStr(r.id)}>
                <td className="px-3 py-2 font-medium">{asStr(r.refund_number)}</td>
                <td className="px-3 py-2">{formatBdt(asNum(r.amount_minor))}</td>
                <td className="px-3 py-2">{asStr(r.method)}</td>
                <td className="px-3 py-2"><Badge>{asStr(r.status)}</Badge></td>
                <td data-erp-action-col="" className="sticky right-0 z-10 bg-card px-3 py-2 text-right">
                  {asStr(r.status) === 'REQUESTED' && (
                    <div className="inline-flex flex-nowrap gap-1.5 whitespace-nowrap">
                      <Button type="button" size="sm" onClick={() => void decide(asStr(r.id), 'COMPLETE')}>Complete</Button>
                      <Button type="button" size="sm" variant="outline" onClick={() => void decide(asStr(r.id), 'REJECT')}>Reject</Button>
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

export function ConnectedSaasCatalogPanel({ view }: { view: 'plans' | 'addons' | 'offers' }) {
  const [catalog, setCatalog] = useState<{
    plans: Array<Record<string, unknown>>;
    addons: Array<Record<string, unknown>>;
    offers: Array<Record<string, unknown>>;
  }>({ plans: [], addons: [], offers: [] });
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const obj = await fetchSaasObject('plans');
      setCatalog({
        plans: Array.isArray(obj.plans) ? (obj.plans as Array<Record<string, unknown>>) : [],
        addons: Array.isArray(obj.addons) ? (obj.addons as Array<Record<string, unknown>>) : [],
        offers: Array.isArray(obj.offers) ? (obj.offers as Array<Record<string, unknown>>) : [],
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load catalog');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const items = view === 'plans' ? catalog.plans : view === 'addons' ? catalog.addons : catalog.offers;

  return (
    <div className="space-y-4" data-saas-panel={view}>
      <h1 className="text-lg font-semibold text-ink capitalize">Platform {view}</h1>
      {error && <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[13px] text-danger">{error}</div>}
      <div className="grid gap-3 md:grid-cols-3">
        {items.map((item) => (
          <div key={asStr(item.id)} className="rounded-xl border border-border bg-card p-4 shadow-card">
            <p className="text-sm font-semibold text-ink">{asStr(item.name)} ({asStr(item.code)})</p>
            {item.price_minor !== undefined && (
              <p className="mt-1 text-base font-semibold text-ink">{formatBdt(asNum(item.price_minor))}</p>
            )}
            {item.discount_value !== undefined && (
              <p className="mt-1 text-sm text-ink-600">
                {asStr(item.discount_type)} · {asNum(item.discount_value)}
              </p>
            )}
            {item.max_users !== undefined && (
              <p className="mt-1 text-[11px] text-ink-500">Max users: {asNum(item.max_users)}</p>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

export function ConnectedSaasTicketsPanel() {
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows(await fetchSaasList('tickets'));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load tickets');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const markStatus = async (id: string, status: string) => {
    setError(null);
    try {
      await saasApiJson('PATCH', `/api/v1/saas/tickets/${encodeURIComponent(id)}`, { status });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update ticket');
    }
  };

  return (
    <div className="space-y-4" data-saas-panel="tickets">
      <h1 className="text-lg font-semibold text-ink">Support Tickets</h1>
      {error && <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[13px] text-danger">{error}</div>}
      <TableScrollRegion scrollRegionLabel="Support tickets" className="rounded-xl border border-border bg-card shadow-card">
        <table data-erp-table="" className="w-full text-left text-[13px]">
          <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
            <tr>
              <th className="px-3 py-2">Ticket #</th>
              <th className="px-3 py-2">Subject</th>
              <th className="px-3 py-2">Priority</th>
              <th className="px-3 py-2">Status</th>
              <th data-erp-action-col="" className="sticky right-0 z-10 bg-card px-3 py-2 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((r) => (
              <tr key={asStr(r.id)}>
                <td className="px-3 py-2 font-medium">{asStr(r.ticket_number)}</td>
                <td className="px-3 py-2">{asStr(r.subject)}</td>
                <td className="px-3 py-2">{asStr(r.priority)}</td>
                <td className="px-3 py-2"><Badge>{asStr(r.status)}</Badge></td>
                <td data-erp-action-col="" className="sticky right-0 z-10 bg-card px-3 py-2 text-right">
                  {asStr(r.status) !== 'RESOLVED' && (
                    <Button type="button" size="sm" variant="outline" className="whitespace-nowrap" onClick={() => void markStatus(asStr(r.id), 'RESOLVED')}>
                      Resolve
                    </Button>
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

export function ConnectedSaasSmsPanel() {
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await fetchSaasObject('sms/overview'));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load SMS overview');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const ledger = Array.isArray(data?.ledger) ? (data.ledger as Array<Record<string, unknown>>) : [];
  return (
    <div className="space-y-4" data-saas-panel="sms">
      <h1 className="text-lg font-semibold text-ink">SMS Admin & Credit Ledger</h1>
      {error && <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[13px] text-danger">{error}</div>}
      <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-card">
        <table data-erp-table="" className="w-full text-left text-[13px]">
          <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
            <tr>
              <th className="px-3 py-2">Kind</th>
              <th className="px-3 py-2">Delta</th>
              <th className="px-3 py-2">Balance After</th>
              <th className="px-3 py-2">Note</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {ledger.map((r) => (
              <tr key={asStr(r.id)}>
                <td className="px-3 py-2">{asStr(r.kind)}</td>
                <td className="px-3 py-2 font-medium">{asNum(r.delta_credits)}</td>
                <td className="px-3 py-2">{asNum(r.balance_after)}</td>
                <td className="px-3 py-2 text-ink-600">{asStr(r.note)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ConnectedSaasSimpleResourcePanel({
  title,
  resource,
  columns,
}: {
  title: string;
  resource: 'services' | 'data-requests' | 'kb' | 'announcements' | 'team' | 'settings';
  columns: Array<{ key: string; label: string }>;
  operator?: SaasOperatorProfile;
}) {
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      if (resource === 'settings') {
        const obj = await fetchSaasObject('settings');
        setRows(Object.entries(obj).map(([key, value]) => ({ id: key, key, value: JSON.stringify(value) })));
      } else {
        setRows(await fetchSaasList(resource));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : `Failed to load ${title}`);
    }
  }, [resource, title]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-4" data-saas-panel={resource}>
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold text-ink">{title}</h1>
        <Button type="button" size="sm" variant="outline" onClick={() => void load()}>Refresh</Button>
      </div>
      {error && <div role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-[13px] text-danger">{error}</div>}
      <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-card">
        <table data-erp-table="" className="w-full text-left text-[13px]">
          <thead className="border-b border-border bg-surface text-[12px] text-ink-500">
            <tr>
              {columns.map((col) => (
                <th key={col.key} className="px-3 py-2">{col.label}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className="px-3 py-6 text-center text-ink-500">
                  No records yet.
                </td>
              </tr>
            ) : (
              rows.map((r, idx) => (
                <tr key={asStr(r.id) || String(idx)}>
                  {columns.map((col) => (
                    <td key={col.key} className="px-3 py-2 text-ink">
                      {typeof r[col.key] === 'object' && r[col.key] !== null
                        ? JSON.stringify(r[col.key])
                        : asStr(r[col.key]) || '—'}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
