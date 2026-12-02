import { ApiError } from './errors.ts';
import { requestJson } from './http.ts';

/**
 * Phase 8A-2 (MOD-021) — Connected Tenant Billing & Support Portal adapter + strict decoders.
 * Pure module (zero React/DOM or preview-store imports).
 */

export type TenantSubscriptionStatus =
  | 'ACTIVE'
  | 'TRIAL'
  | 'GRACE'
  | 'PAST_DUE'
  | 'EXPIRED'
  | 'SUSPENDED'
  | 'CANCELLED';

export interface PortalPlanInfo {
  id: string;
  code: string;
  name: string;
  priceMinor: number;
  maxUsers: number;
  features: string[];
}

export interface PortalAddonCatalogItem {
  id: string;
  code: string;
  name: string;
  kind: string;
  priceMinor: number;
  payload: Record<string, unknown>;
}

export interface PortalSubscriptionOverview {
  tenant: { id: string; businessName: string; status: string };
  subscription: {
    status: TenantSubscriptionStatus;
    startsAt: string;
    endsAt: string | null;
    graceEndsAt: string | null;
    expiryNote: string | null;
    plan: PortalPlanInfo;
  };
  usage: {
    activeUsers: number;
    maxUsers: number;
    smsAvailable: number;
    storageUsedMb: number;
    storageLimitMb: number;
  };
  entitlements: Array<{
    id: string;
    featureKey: string;
    source: string;
    status: string;
    expiresAt: string | null;
  }>;
  invoices: PortalInvoiceRow[];
  payments: PortalPaymentRow[];
  catalog: {
    plans: PortalPlanInfo[];
    addons: PortalAddonCatalogItem[];
  };
}

export interface PortalInvoiceRow {
  id: string;
  invoiceNumber: string;
  kind: string;
  description: string;
  amountMinor: number;
  status: string;
  dueDate: string;
  paidAt: string | null;
  createdAt: string;
}

export interface PortalPaymentRow {
  id: string;
  paymentNumber: string;
  invoiceId: string;
  method: string;
  senderNumber: string;
  trxId: string;
  amountMinor: number;
  status: string;
  rejectionReason: string | null;
  createdAt: string;
  verifiedAt: string | null;
}

export interface PortalTicketRow {
  id: string;
  ticketNumber: string;
  subject: string;
  category: string;
  priority: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  messages: Array<{
    id: string;
    senderType: string;
    senderName: string;
    body: string;
    createdAt: string;
  }>;
}

export interface PortalSupportAccessRow {
  id: string;
  ticketId: string | null;
  staffName: string;
  staffCode: string;
  accessMode: 'READ_ONLY' | 'READ_WRITE';
  isSuperAdminOverride: boolean;
  reason: string;
  ttlMinutes: number;
  status: string;
  approvedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface PortalKbArticle {
  id: string;
  slug: string;
  title: string;
  titleBn: string | null;
  category: string;
  body: string;
  bodyBn: string | null;
  updatedAt: string;
}

export interface PortalExecutor {
  <T>(run: (accessToken: string) => Promise<T>): Promise<T>;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function invalid(msg: string): never {
  throw new ApiError('protocol', msg);
}

function asStr(v: unknown, field: string): string {
  if (typeof v !== 'string') invalid(`Invalid portal contract: ${field}`);
  return v;
}

function asNullableStr(v: unknown, field: string): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') invalid(`Invalid portal contract: ${field}`);
  return v;
}

function asNum(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) invalid(`Invalid portal contract: ${field}`);
  return v;
}

function unwrapData(raw: unknown): unknown {
  if (!isObj(raw) || !('data' in raw)) invalid('Missing data envelope in portal response');
  return raw.data;
}

function parsePlan(v: unknown): PortalPlanInfo {
  if (!isObj(v)) invalid('Invalid plan object');
  const featuresRaw = v.features;
  const features = Array.isArray(featuresRaw)
    ? featuresRaw.filter((f): f is string => typeof f === 'string')
    : [];
  return {
    id: asStr(v.id, 'plan.id'),
    code: asStr(v.code, 'plan.code'),
    name: asStr(v.name, 'plan.name'),
    priceMinor: asNum(v.priceMinor ?? v.price_minor, 'plan.priceMinor'),
    maxUsers: asNum(v.maxUsers ?? v.max_users, 'plan.maxUsers'),
    features,
  };
}

function parseAddon(v: unknown): PortalAddonCatalogItem {
  if (!isObj(v)) invalid('Invalid addon object');
  let payload: Record<string, unknown> = {};
  if (isObj(v.payload)) {
    payload = v.payload;
  } else if (typeof v.payload_json === 'string') {
    try {
      const parsed = JSON.parse(v.payload_json) as unknown;
      if (isObj(parsed)) payload = parsed;
    } catch {
      payload = {};
    }
  }
  return {
    id: asStr(v.id, 'addon.id'),
    code: asStr(v.code, 'addon.code'),
    name: asStr(v.name, 'addon.name'),
    kind: asStr(v.kind, 'addon.kind'),
    priceMinor: asNum(v.priceMinor ?? v.price_minor, 'addon.priceMinor'),
    payload,
  };
}

function parseInvoice(v: unknown): PortalInvoiceRow {
  if (!isObj(v)) invalid('Invalid portal invoice');
  return {
    id: asStr(v.id, 'invoice.id'),
    invoiceNumber: asStr(v.invoiceNumber ?? v.invoice_number, 'invoice.invoiceNumber'),
    kind: asStr(v.kind, 'invoice.kind'),
    description: asStr(v.description, 'invoice.description'),
    amountMinor: asNum(v.amountMinor ?? v.amount_minor, 'invoice.amountMinor'),
    status: asStr(v.status, 'invoice.status'),
    dueDate: asStr(v.dueDate ?? v.due_date, 'invoice.dueDate'),
    paidAt: asNullableStr(v.paidAt ?? v.paid_at, 'invoice.paidAt'),
    createdAt: asStr(v.createdAt ?? v.created_at, 'invoice.createdAt'),
  };
}

function parsePayment(v: unknown): PortalPaymentRow {
  if (!isObj(v)) invalid('Invalid portal payment');
  return {
    id: asStr(v.id, 'payment.id'),
    paymentNumber: asStr(v.paymentNumber ?? v.payment_number, 'payment.paymentNumber'),
    invoiceId: asStr(v.invoiceId ?? v.invoice_id, 'payment.invoiceId'),
    method: asStr(v.method, 'payment.method'),
    senderNumber: asStr(v.senderNumber ?? v.sender_number, 'payment.senderNumber'),
    trxId: asStr(v.trxId ?? v.trx_id, 'payment.trxId'),
    amountMinor: asNum(v.amountMinor ?? v.amount_minor, 'payment.amountMinor'),
    status: asStr(v.status, 'payment.status'),
    rejectionReason: asNullableStr(v.rejectionReason ?? v.rejection_reason, 'payment.rejectionReason'),
    createdAt: asStr(v.createdAt ?? v.created_at, 'payment.createdAt'),
    verifiedAt: asNullableStr(v.verifiedAt ?? v.verified_at, 'payment.verifiedAt'),
  };
}

const SUBSCRIPTION_STATUSES = new Set<TenantSubscriptionStatus>([
  'ACTIVE',
  'TRIAL',
  'GRACE',
  'PAST_DUE',
  'EXPIRED',
  'SUSPENDED',
  'CANCELLED',
]);

function asSubscriptionStatus(v: unknown): TenantSubscriptionStatus {
  const s = asStr(v, 'subscription.status');
  if (!SUBSCRIPTION_STATUSES.has(s as TenantSubscriptionStatus)) {
    invalid(`Invalid subscription status: ${s}`);
  }
  return s as TenantSubscriptionStatus;
}

function asAccessMode(v: unknown): 'READ_ONLY' | 'READ_WRITE' {
  const s = asStr(v, 'accessMode');
  if (s !== 'READ_ONLY' && s !== 'READ_WRITE') invalid(`Invalid accessMode: ${s}`);
  return s;
}

export function decodePortalSubscription(raw: unknown): PortalSubscriptionOverview {
  const d = unwrapData(raw);
  if (!isObj(d) || !isObj(d.subscription) || !isObj(d.usage)) {
    invalid('Invalid tenant-portal subscription payload');
  }
  const plan = parsePlan(d.subscription.plan);
  const entitlements = Array.isArray(d.entitlements)
    ? d.entitlements.map((e) => {
        if (!isObj(e)) invalid('Invalid entitlement row');
        return {
          id: asStr(e.id, 'ent.id'),
          featureKey: asStr(e.featureKey ?? e.feature_key, 'ent.featureKey'),
          source: asStr(e.source, 'ent.source'),
          status: asStr(e.status, 'ent.status'),
          expiresAt: asNullableStr(e.expiresAt ?? e.expires_at, 'ent.expiresAt'),
        };
      })
    : [];
  const rawPlans = Array.isArray(d.plans)
    ? d.plans
    : isObj(d.catalog) && Array.isArray(d.catalog.plans)
      ? d.catalog.plans
      : [];
  const rawAddons = Array.isArray(d.addons)
    ? d.addons
    : isObj(d.catalog) && Array.isArray(d.catalog.addons)
      ? d.catalog.addons
      : [];
  const tenantObj = isObj(d.tenant)
    ? {
        id: asStr(d.tenant.id, 'tenant.id'),
        businessName: asStr(d.tenant.businessName ?? d.tenant.business_name, 'tenant.businessName'),
        status: asStr(d.tenant.status, 'tenant.status'),
      }
    : { id: '', businessName: '', status: 'ACTIVE' };

  return {
    tenant: tenantObj,
    subscription: {
      status: asSubscriptionStatus(d.subscription.status),
      startsAt: asStr(d.subscription.startsAt ?? d.subscription.starts_at, 'subscription.startsAt'),
      endsAt: asNullableStr(d.subscription.endsAt ?? d.subscription.ends_at, 'subscription.endsAt'),
      graceEndsAt: asNullableStr(d.subscription.graceEndsAt ?? d.subscription.grace_ends_at, 'subscription.graceEndsAt'),
      expiryNote: asNullableStr(d.subscription.expiryNote ?? d.subscription.expiry_note, 'subscription.expiryNote'),
      plan,
    },
    usage: {
      activeUsers: asNum(d.usage.activeUsers, 'usage.activeUsers'),
      maxUsers: typeof d.usage.maxUsers === 'number' ? d.usage.maxUsers : plan.maxUsers,
      smsAvailable: asNum(d.usage.smsAvailable, 'usage.smsAvailable'),
      storageUsedMb: asNum(d.usage.storageUsedMb, 'usage.storageUsedMb'),
      storageLimitMb: asNum(d.usage.storageLimitMb, 'usage.storageLimitMb'),
    },
    entitlements,
    invoices: Array.isArray(d.invoices) ? d.invoices.map(parseInvoice) : [],
    payments: Array.isArray(d.payments) ? d.payments.map(parsePayment) : [],
    catalog: {
      plans: rawPlans.map(parsePlan),
      addons: rawAddons.map(parseAddon),
    },
  };
}

export function decodePortalTickets(raw: unknown): PortalTicketRow[] {
  const d = unwrapData(raw);
  if (!Array.isArray(d)) invalid('Invalid portal tickets array');
  return d.map((row) => {
    if (!isObj(row)) invalid('Invalid portal ticket');
    const msgs = Array.isArray(row.messages)
      ? row.messages.map((m) => {
          if (!isObj(m)) invalid('Invalid ticket message');
          return {
            id: asStr(m.id, 'msg.id'),
            senderType: asStr(m.senderType ?? m.sender_type, 'msg.senderType'),
            senderName: asStr(m.senderName ?? m.sender_name, 'msg.senderName'),
            body: asStr(m.body, 'msg.body'),
            createdAt: asStr(m.createdAt ?? m.created_at, 'msg.createdAt'),
          };
        })
      : [];
    return {
      id: asStr(row.id, 'ticket.id'),
      ticketNumber: asStr(row.ticketNumber ?? row.ticket_number, 'ticket.ticketNumber'),
      subject: asStr(row.subject, 'ticket.subject'),
      category: asStr(row.category, 'ticket.category'),
      priority: asStr(row.priority, 'ticket.priority'),
      status: asStr(row.status, 'ticket.status'),
      createdAt: asStr(row.createdAt ?? row.created_at, 'ticket.createdAt'),
      updatedAt: asStr(row.updatedAt ?? row.updated_at, 'ticket.updatedAt'),
      messages: msgs,
    };
  });
}

export function decodePortalSupportAccess(raw: unknown): PortalSupportAccessRow[] {
  const d = unwrapData(raw);
  if (!Array.isArray(d)) invalid('Invalid support access array');
  return d.map((row) => {
    if (!isObj(row)) invalid('Invalid support access row');
    return {
      id: asStr(row.id, 'sa.id'),
      ticketId: asNullableStr(row.ticketId ?? row.ticket_id, 'sa.ticketId'),
      staffName: asStr(row.staffName ?? row.staff_name ?? 'Platform Staff', 'sa.staffName'),
      staffCode: asStr(row.staffCode ?? row.staff_code ?? '', 'sa.staffCode'),
      accessMode: asAccessMode(row.accessMode ?? row.access_mode),
      isSuperAdminOverride: Boolean(row.isSuperAdminOverride ?? row.is_super_admin_override),
      reason: asStr(row.reason, 'sa.reason'),
      ttlMinutes: asNum(row.ttlMinutes ?? row.ttl_minutes, 'sa.ttlMinutes'),
      status: asStr(row.status, 'sa.status'),
      approvedAt: asNullableStr(row.approvedAt ?? row.approved_at, 'sa.approvedAt'),
      expiresAt: asNullableStr(row.expiresAt ?? row.expires_at, 'sa.expiresAt'),
      revokedAt: asNullableStr(row.revokedAt ?? row.revoked_at, 'sa.revokedAt'),
      createdAt: asStr(row.createdAt ?? row.created_at, 'sa.createdAt'),
    };
  });
}

export function decodePortalKb(raw: unknown): PortalKbArticle[] {
  const d = unwrapData(raw);
  if (!Array.isArray(d)) invalid('Invalid KB array');
  return d.map((row) => {
    if (!isObj(row)) invalid('Invalid KB row');
    return {
      id: asStr(row.id, 'kb.id'),
      slug: asStr(row.slug, 'kb.slug'),
      title: asStr(row.title, 'kb.title'),
      titleBn: asNullableStr(row.titleBn ?? row.title_bn, 'kb.titleBn'),
      category: asStr(row.category, 'kb.category'),
      body: asStr(row.body, 'kb.body'),
      bodyBn: asNullableStr(row.bodyBn ?? row.body_bn, 'kb.bodyBn'),
      updatedAt: asStr(row.updatedAt ?? row.updated_at, 'kb.updatedAt'),
    };
  });
}

export async function fetchTenantSubscription(accessToken: string): Promise<PortalSubscriptionOverview> {
  return requestJson({ method: 'GET', path: '/api/v1/tenant-portal/subscription', accessToken }, decodePortalSubscription);
}

export async function createPortalInvoice(
  accessToken: string,
  body:
    | { kind: 'SUBSCRIPTION'; planCode: string; months: number; offerCode?: string }
    | { kind: 'SMS_PACK' | 'ADDON'; addonCode: string; offerCode?: string },
): Promise<{ id: string; invoiceNumber: string; amountMinor: number }> {
  return requestJson(
    {
      method: 'POST',
      path: '/api/v1/tenant-portal/invoices',
      accessToken,
      body,
    },
    (raw) => {
      const d = unwrapData(raw);
      if (!isObj(d)) invalid('Invalid invoice creation response');
      return {
        id: asStr(d.id, 'id'),
        invoiceNumber: asStr(d.invoiceNumber, 'invoiceNumber'),
        amountMinor: asNum(d.amountMinor, 'amountMinor'),
      };
    },
  );
}

export async function submitPortalPayment(
  accessToken: string,
  body: {
    invoiceId: string;
    method: 'BKASH' | 'NAGAD' | 'ROCKET' | 'BANK';
    senderNumber: string;
    trxId: string;
    amountMinor: number;
    referenceNote?: string;
  },
): Promise<{ id: string; paymentNumber: string; status: string }> {
  return requestJson(
    {
      method: 'POST',
      path: '/api/v1/tenant-portal/payments',
      accessToken,
      body,
    },
    (raw) => {
      const d = unwrapData(raw);
      if (!isObj(d)) invalid('Invalid payment submission response');
      return {
        id: asStr(d.id, 'id'),
        paymentNumber: asStr(d.paymentNumber, 'paymentNumber'),
        status: asStr(d.status, 'status'),
      };
    },
  );
}

export async function fetchPortalTickets(accessToken: string): Promise<PortalTicketRow[]> {
  return requestJson({ method: 'GET', path: '/api/v1/tenant-portal/tickets', accessToken }, decodePortalTickets);
}

export async function createPortalTicket(
  accessToken: string,
  body: { subject: string; category: string; priority: 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT'; message: string },
): Promise<{ id: string; ticketNumber: string }> {
  return requestJson(
    {
      method: 'POST',
      path: '/api/v1/tenant-portal/tickets',
      accessToken,
      body,
    },
    (raw) => {
      const d = unwrapData(raw);
      if (!isObj(d)) invalid('Invalid ticket creation response');
      return { id: asStr(d.id, 'id'), ticketNumber: asStr(d.ticketNumber, 'ticketNumber') };
    },
  );
}

export async function replyPortalTicket(accessToken: string, ticketId: string, message: string): Promise<void> {
  await requestJson(
    {
      method: 'POST',
      path: `/api/v1/tenant-portal/tickets/${encodeURIComponent(ticketId)}/messages`,
      accessToken,
      body: { message },
    },
    () => undefined,
  );
}

export async function fetchPortalSupportAccess(accessToken: string): Promise<PortalSupportAccessRow[]> {
  return requestJson({ method: 'GET', path: '/api/v1/tenant-portal/support-access', accessToken }, decodePortalSupportAccess);
}

export async function decidePortalSupportAccess(
  accessToken: string,
  grantId: string,
  decision: 'APPROVE' | 'REJECT' | 'REVOKE',
): Promise<{ id: string; status: string }> {
  return requestJson(
    {
      method: 'POST',
      path: `/api/v1/tenant-portal/support-access/${encodeURIComponent(grantId)}/decide`,
      accessToken,
      body: { decision },
    },
    (raw) => {
      const d = unwrapData(raw);
      if (!isObj(d)) invalid('Invalid support decision response');
      return { id: asStr(d.id, 'id'), status: asStr(d.status, 'status') };
    },
  );
}

export async function fetchPortalKb(accessToken: string): Promise<PortalKbArticle[]> {
  return requestJson({ method: 'GET', path: '/api/v1/tenant-portal/kb', accessToken }, decodePortalKb);
}
