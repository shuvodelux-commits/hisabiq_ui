import { ApiError } from './errors.ts';
import { requestJson } from './http.ts';

/**
 * Phase 8A-2 (MOD-021) — Strictly isolated SaaS Control Center operator adapter + decoders.
 *
 * Security invariant:
 * - Operator tokens (`aud: 'saas-operator'`) are NEVER stored in or read from shop ERP session storage.
 * - Access token lives in module memory only; refresh token lives under a dedicated sessionStorage key.
 * - Single-flight refresh automatically rotates on 401 and wipes on failure.
 */

const OPERATOR_REFRESH_KEY = 'hisabiq.saas.operator.refresh.v1';

export interface SaasOperatorAssignment {
  roleId: string;
  scope: 'ALL' | string[];
}

export interface SaasOperatorProfile {
  id: string;
  email: string;
  displayName: string;
  staffCode: string;
  status: string;
  isSuperAdmin: boolean;
  assignments: SaasOperatorAssignment[];
  permissions: string[];
}

export interface SaasWorkQueueSummary {
  pendingPayments: number;
  openTickets: number;
  pendingSupportAccess: number;
  pendingRefunds: number;
  pendingServices: number;
  pendingDataRequests: number;
  atRiskSubscriptions: number;
}

export interface SaasTenantSummary {
  id: string;
  slug: string;
  businessName: string;
  status: string;
  createdAt: string;
  planCode: string | null;
  planName: string | null;
  subscriptionStatus: string | null;
  endsAt: string | null;
  smsAvailable: number;
  district: string | null;
  businessType: string | null;
}

export interface SaasPaymentRow {
  id: string;
  paymentNumber: string;
  invoiceId: string;
  invoiceNumber: string | null;
  tenantId: string;
  businessName: string | null;
  method: string;
  senderNumber: string;
  trxId: string;
  amountMinor: number;
  status: string;
  rejectionReason: string | null;
  createdAt: string;
  verifiedAt: string | null;
}

export interface SaasSupportAccessRow {
  id: string;
  tenantId: string;
  businessName: string | null;
  ticketId: string | null;
  staffId: string;
  staffName: string | null;
  staffCode: string | null;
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

export interface SaasAuditRow {
  id: string;
  actorType: string;
  actorId: string;
  actorName: string;
  tenantId: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  detailsJson: string;
  createdAt: string;
}

export interface SaasReportsSummary {
  totalTenants: number;
  activeTenants: number;
  suspendedTenants: number;
  grossCollectedMinor: number;
  refundedMinor: number;
  netRevenueMinor: number;
  openTickets: number;
  pendingPayments: number;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function invalid(msg: string): never {
  throw new ApiError('protocol', msg);
}

function asStr(v: unknown, field: string): string {
  if (typeof v !== 'string') invalid(`Invalid SaaS contract: ${field}`);
  return v;
}

function asNullableStr(v: unknown, field: string): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') invalid(`Invalid SaaS contract: ${field}`);
  return v;
}

function asNum(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) invalid(`Invalid SaaS contract: ${field}`);
  return v;
}

function unwrapData(raw: unknown): unknown {
  if (!isObj(raw) || !('data' in raw)) invalid('Missing data envelope in SaaS response');
  return raw.data;
}

export function decodeOperatorProfile(raw: unknown): SaasOperatorProfile {
  if (!isObj(raw)) invalid('Invalid operator profile');
  const assignments: SaasOperatorAssignment[] = Array.isArray(raw.assignments)
    ? raw.assignments.map((a) => {
        if (!isObj(a)) invalid('Invalid assignment');
        const scope =
          a.scope === 'ALL'
            ? 'ALL'
            : Array.isArray(a.scope)
              ? a.scope.filter((x): x is string => typeof x === 'string')
              : [];
        return { roleId: asStr(a.roleId, 'assignment.roleId'), scope };
      })
    : [];
  const permissions = Array.isArray(raw.permissions)
    ? raw.permissions.filter((p): p is string => typeof p === 'string')
    : [];
  return {
    id: asStr(raw.id, 'operator.id'),
    email: asStr(raw.email, 'operator.email'),
    displayName: asStr(raw.displayName, 'operator.displayName'),
    staffCode: asStr(raw.staffCode, 'operator.staffCode'),
    status: asStr(raw.status ?? 'ACTIVE', 'operator.status'),
    isSuperAdmin: Boolean(raw.isSuperAdmin),
    assignments,
    permissions,
  };
}

export function decodeWorkQueue(raw: unknown): SaasWorkQueueSummary {
  const d = unwrapData(raw);
  if (!isObj(d)) invalid('Invalid work-queue response');
  return {
    pendingPayments: asNum(d.pendingPayments, 'pendingPayments'),
    openTickets: asNum(d.openTickets, 'openTickets'),
    pendingSupportAccess: asNum(d.pendingSupportAccess, 'pendingSupportAccess'),
    pendingRefunds: asNum(d.pendingRefunds, 'pendingRefunds'),
    pendingServices: asNum(d.pendingServices, 'pendingServices'),
    pendingDataRequests: asNum(d.pendingDataRequests, 'pendingDataRequests'),
    atRiskSubscriptions: asNum(d.atRiskSubscriptions, 'atRiskSubscriptions'),
  };
}

export function decodeSaasTenants(raw: unknown): SaasTenantSummary[] {
  const d = unwrapData(raw);
  if (!Array.isArray(d)) invalid('Invalid tenants list');
  return d.map((row) => {
    if (!isObj(row)) invalid('Invalid tenant row');
    return {
      id: asStr(row.id, 'tenant.id'),
      slug: asStr(row.slug, 'tenant.slug'),
      businessName: asStr(row.business_name ?? row.businessName, 'tenant.businessName'),
      status: asStr(row.account_status ?? row.status, 'tenant.status'),
      createdAt: asStr(row.created_at ?? row.createdAt, 'tenant.createdAt'),
      planCode: asNullableStr(row.plan_code ?? row.planCode, 'tenant.planCode'),
      planName: asNullableStr(row.plan_name ?? row.planName, 'tenant.planName'),
      subscriptionStatus: asNullableStr(
        row.sub_status ?? row.subscription_status ?? row.subscriptionStatus,
        'tenant.subscriptionStatus',
      ),
      endsAt: asNullableStr(row.ends_at ?? row.endsAt, 'tenant.endsAt'),
      smsAvailable: asNum(row.sms_available ?? row.smsAvailable ?? 0, 'tenant.smsAvailable'),
      district: asNullableStr(row.district, 'tenant.district'),
      businessType: asNullableStr(row.business_type ?? row.businessType, 'tenant.businessType'),
    };
  });
}

export function decodeSaasPayments(raw: unknown): SaasPaymentRow[] {
  const d = unwrapData(raw);
  if (!Array.isArray(d)) invalid('Invalid payments list');
  return d.map((row) => {
    if (!isObj(row)) invalid('Invalid payment row');
    return {
      id: asStr(row.id, 'payment.id'),
      paymentNumber: asStr(row.payment_number ?? row.paymentNumber, 'payment.paymentNumber'),
      invoiceId: asStr(row.invoice_id ?? row.invoiceId, 'payment.invoiceId'),
      invoiceNumber: asNullableStr(row.invoice_number ?? row.invoiceNumber, 'payment.invoiceNumber'),
      tenantId: asStr(row.tenant_id ?? row.tenantId, 'payment.tenantId'),
      businessName: asNullableStr(row.business_name ?? row.businessName, 'payment.businessName'),
      method: asStr(row.method, 'payment.method'),
      senderNumber: asStr(row.sender_number ?? row.senderNumber, 'payment.senderNumber'),
      trxId: asStr(row.trx_id ?? row.trxId, 'payment.trxId'),
      amountMinor: asNum(row.amount_minor ?? row.amountMinor, 'payment.amountMinor'),
      status: asStr(row.status, 'payment.status'),
      rejectionReason: asNullableStr(row.rejection_reason ?? row.rejectionReason, 'payment.rejectionReason'),
      createdAt: asStr(row.created_at ?? row.createdAt, 'payment.createdAt'),
      verifiedAt: asNullableStr(row.verified_at ?? row.verifiedAt, 'payment.verifiedAt'),
    };
  });
}

export function decodeSaasSupportAccess(raw: unknown): SaasSupportAccessRow[] {
  const d = unwrapData(raw);
  if (!Array.isArray(d)) invalid('Invalid support access list');
  return d.map((row) => {
    if (!isObj(row)) invalid('Invalid support access row');
    const modeRaw = asStr(row.access_mode ?? row.accessMode, 'sa.accessMode');
    if (modeRaw !== 'READ_ONLY' && modeRaw !== 'READ_WRITE') invalid(`Invalid accessMode: ${modeRaw}`);
    return {
      id: asStr(row.id, 'sa.id'),
      tenantId: asStr(row.tenant_id ?? row.tenantId, 'sa.tenantId'),
      businessName: asNullableStr(row.business_name ?? row.businessName, 'sa.businessName'),
      ticketId: asNullableStr(row.ticket_id ?? row.ticketId, 'sa.ticketId'),
      staffId: asStr(row.staff_id ?? row.staffId, 'sa.staffId'),
      staffName: asNullableStr(row.staff_name ?? row.staffName, 'sa.staffName'),
      staffCode: asNullableStr(row.staff_code ?? row.staffCode, 'sa.staffCode'),
      accessMode: modeRaw,
      isSuperAdminOverride: Boolean(row.is_super_admin_override ?? row.isSuperAdminOverride),
      reason: asStr(row.reason, 'sa.reason'),
      ttlMinutes: asNum(row.ttl_minutes ?? row.ttlMinutes, 'sa.ttlMinutes'),
      status: asStr(row.status, 'sa.status'),
      approvedAt: asNullableStr(row.approved_at ?? row.approvedAt, 'sa.approvedAt'),
      expiresAt: asNullableStr(row.expires_at ?? row.expiresAt, 'sa.expiresAt'),
      revokedAt: asNullableStr(row.revoked_at ?? row.revokedAt, 'sa.revokedAt'),
      createdAt: asStr(row.created_at ?? row.createdAt, 'sa.createdAt'),
    };
  });
}

export function decodeSaasAuditLog(raw: unknown): SaasAuditRow[] {
  const d = unwrapData(raw);
  if (!Array.isArray(d)) invalid('Invalid SaaS audit list');
  return d.map((row) => {
    if (!isObj(row)) invalid('Invalid audit row');
    return {
      id: asStr(row.id, 'audit.id'),
      actorType: asStr(row.actor_type ?? row.actorType, 'audit.actorType'),
      actorId: asStr(row.actor_id ?? row.actorId, 'audit.actorId'),
      actorName: asStr(row.actor_name ?? row.actorName, 'audit.actorName'),
      tenantId: asNullableStr(row.tenant_id ?? row.tenantId, 'audit.tenantId'),
      action: asStr(row.action, 'audit.action'),
      targetType: asStr(row.target_type ?? row.targetType, 'audit.targetType'),
      targetId: asNullableStr(row.target_id ?? row.targetId, 'audit.targetId'),
      detailsJson: asStr(row.details_json ?? row.detailsJson ?? '{}', 'audit.detailsJson'),
      createdAt: asStr(row.created_at ?? row.createdAt, 'audit.createdAt'),
    };
  });
}

export function decodeSaasReportsSummary(raw: unknown): SaasReportsSummary {
  const d = unwrapData(raw);
  if (!isObj(d)) invalid('Invalid platform reports summary');
  return {
    totalTenants: asNum(d.totalTenants, 'totalTenants'),
    activeTenants: asNum(d.activeTenants, 'activeTenants'),
    suspendedTenants: asNum(d.suspendedTenants, 'suspendedTenants'),
    grossCollectedMinor: asNum(d.grossCollectedMinor, 'grossCollectedMinor'),
    refundedMinor: asNum(d.refundedMinor, 'refundedMinor'),
    netRevenueMinor: asNum(d.netRevenueMinor, 'netRevenueMinor'),
    openTickets: asNum(d.openTickets, 'openTickets'),
    pendingPayments: asNum(d.pendingPayments, 'pendingPayments'),
  };
}

// ==================== Isolated Operator Session Store ====================

let memAccessToken: string | null = null;
let inflightRefresh: Promise<SaasOperatorProfile | null> | null = null;

function readRefreshToken(): string | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(OPERATOR_REFRESH_KEY) : null;
  } catch {
    return null;
  }
}

function writeRefreshToken(token: string | null): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    if (token) sessionStorage.setItem(OPERATOR_REFRESH_KEY, token);
    else sessionStorage.removeItem(OPERATOR_REFRESH_KEY);
  } catch {
    // ignore storage errors in restricted contexts
  }
}

export function clearOperatorSession(): void {
  memAccessToken = null;
  writeRefreshToken(null);
}

export async function operatorLogin(email: string, password: string): Promise<SaasOperatorProfile> {
  const raw = await requestJson(
    {
      method: 'POST',
      path: '/api/v1/saas/auth/login',
      body: { email, password },
    },
    (v) => v,
  );
  const d = unwrapData(raw);
  if (!isObj(d)) invalid('Invalid operator login response');
  const nextAccess = asStr(d.accessToken, 'accessToken');
  const nextRefresh = asStr(d.refreshToken, 'refreshToken');
  const profile = decodeOperatorProfile(d.operator);
  memAccessToken = nextAccess;
  writeRefreshToken(nextRefresh);
  return profile;
}

export async function operatorRefresh(): Promise<SaasOperatorProfile | null> {
  if (inflightRefresh) return inflightRefresh;
  const rt = readRefreshToken();
  if (!rt) {
    clearOperatorSession();
    return null;
  }
  inflightRefresh = (async () => {
    try {
      const raw = await requestJson(
        {
          method: 'POST',
          path: '/api/v1/saas/auth/refresh',
          body: { refreshToken: rt },
        },
        (v) => v,
      );
      const d = unwrapData(raw);
      if (!isObj(d)) invalid('Invalid operator refresh response');
      const nextAccess = asStr(d.accessToken, 'accessToken');
      const nextRefresh = asStr(d.refreshToken, 'refreshToken');
      const profile = decodeOperatorProfile(d.operator);
      memAccessToken = nextAccess;
      writeRefreshToken(nextRefresh);
      return profile;
    } catch {
      clearOperatorSession();
      return null;
    } finally {
      inflightRefresh = null;
    }
  })();
  return inflightRefresh;
}

export async function restoreOperatorSession(): Promise<SaasOperatorProfile | null> {
  if (memAccessToken) {
    try {
      const raw = await requestJson(
        {
          method: 'GET',
          path: '/api/v1/saas/auth/me',
          accessToken: memAccessToken,
        },
        (v) => v,
      );
      return decodeOperatorProfile(unwrapData(raw));
    } catch {
      // fall through to refresh
    }
  }
  return operatorRefresh();
}

export async function operatorLogout(): Promise<void> {
  const token = memAccessToken;
  clearOperatorSession();
  if (token) {
    try {
      await requestJson({ method: 'POST', path: '/api/v1/saas/auth/logout', accessToken: token }, () => undefined);
    } catch {
      // best-effort logout
    }
  }
}

export async function saasApiJson(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: `/api/v1/saas/${string}`,
  body?: unknown,
): Promise<unknown> {
  if (!memAccessToken) {
    const refreshed = await operatorRefresh();
    if (!refreshed || !memAccessToken) {
      throw new ApiError('http', 'Operator session expired', { status: 401 });
    }
  }
  try {
    return await requestJson({ method, path, accessToken: memAccessToken, body }, (v) => v);
  } catch (err) {
    if (err instanceof ApiError && err.kind === 'http' && err.status === 401) {
      const refreshed = await operatorRefresh();
      if (refreshed && memAccessToken) {
        return requestJson({ method, path, accessToken: memAccessToken, body }, (v) => v);
      }
    }
    throw err;
  }
}

// ==================== Typed Endpoint Helpers ====================

export async function fetchWorkQueue(): Promise<SaasWorkQueueSummary> {
  return decodeWorkQueue(await saasApiJson('GET', '/api/v1/saas/work-queue'));
}

export async function fetchSaasTenants(search?: string, status?: string): Promise<SaasTenantSummary[]> {
  const params = new URLSearchParams();
  if (search?.trim()) params.set('search', search.trim());
  if (status && status !== 'ALL') params.set('status', status);
  const qs = params.toString();
  const path = (qs ? `/api/v1/saas/tenants?${qs}` : '/api/v1/saas/tenants') as `/api/v1/saas/${string}`;
  return decodeSaasTenants(await saasApiJson('GET', path));
}

export interface SaasUsageTelemetryRow {
  usageDate: string;
  monthlyInvoices: number;
  activeProducts: number;
  activeUsers: number;
  sqliteSizeBytes: number;
  storageUsedMb: number;
  dailyWriteOps: number;
  freeTierAlert: boolean;
  alertReason: string | null;
  updatedAt: string;
}

export function decodeSaasUsageTelemetry(raw: unknown): SaasUsageTelemetryRow[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) invalid('Invalid usageTelemetry list');
  return raw.map((row) => {
    if (!isObj(row)) invalid('Invalid usageTelemetry row');
    const rawAlert = row.free_tier_alert !== undefined ? row.free_tier_alert : row.freeTierAlert;
    let freeTierAlert: boolean;
    if (typeof rawAlert === 'boolean') {
      freeTierAlert = rawAlert;
    } else if (rawAlert === 0 || rawAlert === 1) {
      freeTierAlert = rawAlert === 1;
    } else if (rawAlert === undefined || rawAlert === null) {
      freeTierAlert = false;
    } else {
      invalid('Invalid usageTelemetry.freeTierAlert');
    }
    return {
      usageDate: asStr(row.usage_date ?? row.usageDate, 'usageTelemetry.usageDate'),
      monthlyInvoices: asNum(row.monthly_invoices ?? row.monthlyInvoices ?? 0, 'usageTelemetry.monthlyInvoices'),
      activeProducts: asNum(row.active_products ?? row.activeProducts ?? 0, 'usageTelemetry.activeProducts'),
      activeUsers: asNum(row.active_users ?? row.activeUsers ?? 0, 'usageTelemetry.activeUsers'),
      sqliteSizeBytes: asNum(row.sqlite_size_bytes ?? row.sqliteSizeBytes ?? 0, 'usageTelemetry.sqliteSizeBytes'),
      storageUsedMb: asNum(row.storage_used_mb ?? row.storageUsedMb ?? 0, 'usageTelemetry.storageUsedMb'),
      dailyWriteOps: asNum(row.daily_write_ops ?? row.dailyWriteOps ?? 0, 'usageTelemetry.dailyWriteOps'),
      freeTierAlert,
      alertReason: asNullableStr(row.alert_reason ?? row.alertReason, 'usageTelemetry.alertReason'),
      updatedAt: asStr(row.updated_at ?? row.updatedAt ?? '', 'usageTelemetry.updatedAt'),
    };
  });
}

export async function fetchSaasTenantDetail(tenantId: string): Promise<Record<string, unknown>> {
  const raw = await saasApiJson('GET', `/api/v1/saas/tenants/${encodeURIComponent(tenantId)}`);
  const d = unwrapData(raw);
  if (!isObj(d)) invalid('Invalid tenant detail');
  return {
    ...d,
    usageTelemetry: decodeSaasUsageTelemetry(d.usageTelemetry),
  };
}

export async function updateSaasTenant(
  tenantId: string,
  body: Record<string, unknown>,
): Promise<void> {
  await saasApiJson('PATCH', `/api/v1/saas/tenants/${encodeURIComponent(tenantId)}`, body);
}

export async function fetchSaasPayments(status?: string): Promise<SaasPaymentRow[]> {
  const path = (
    status && status !== 'ALL' ? `/api/v1/saas/payments?status=${encodeURIComponent(status)}` : '/api/v1/saas/payments'
  ) as `/api/v1/saas/${string}`;
  return decodeSaasPayments(await saasApiJson('GET', path));
}

export async function verifySaasPayment(
  paymentId: string,
  body: { decision: 'APPROVE' } | { decision: 'REJECT'; rejectionReason: string },
): Promise<Record<string, unknown>> {
  const raw = await saasApiJson('POST', `/api/v1/saas/payments/${encodeURIComponent(paymentId)}/verify`, body);
  const d = unwrapData(raw);
  if (!isObj(d)) invalid('Invalid payment verification response');
  return d;
}

export async function fetchSupportAccessRequests(): Promise<SaasSupportAccessRow[]> {
  return decodeSaasSupportAccess(await saasApiJson('GET', '/api/v1/saas/support-access'));
}

export async function createSupportAccessRequest(body: {
  tenantId: string;
  reason: string;
  ttlMinutes: number;
  ticketId?: string;
}): Promise<{ id: string }> {
  const raw = await saasApiJson('POST', '/api/v1/saas/support-access', body);
  const d = unwrapData(raw);
  if (!isObj(d)) invalid('Invalid support request response');
  return { id: asStr(d.id, 'id') };
}

export async function mintSupportAccessToken(
  grantId: string,
): Promise<{ accessToken: string; tenantId: string; mode: string; expiresIn: number; grantId: string }> {
  const raw = await saasApiJson('POST', `/api/v1/saas/support-access/${encodeURIComponent(grantId)}/mint-token`);
  const d = unwrapData(raw);
  if (!isObj(d)) invalid('Invalid mint token response');
  return {
    accessToken: asStr(d.accessToken, 'accessToken'),
    tenantId: asStr(d.tenantId, 'tenantId'),
    mode: asStr(d.mode, 'mode'),
    expiresIn: asNum(d.expiresIn, 'expiresIn'),
    grantId: asStr(d.grantId, 'grantId'),
  };
}

export async function startSuperAdminOverride(body: {
  tenantId: string;
  mode: 'READ_ONLY' | 'READ_WRITE';
  reason: string;
  ttlMinutes: number;
}): Promise<{ grantId: string; accessToken: string; mode: string; expiresAt: string }> {
  const raw = await saasApiJson('POST', '/api/v1/saas/support-access/super-admin-override', body);
  const d = unwrapData(raw);
  if (!isObj(d)) invalid('Invalid override response');
  return {
    grantId: asStr(d.grantId, 'grantId'),
    accessToken: asStr(d.accessToken, 'accessToken'),
    mode: asStr(d.mode, 'mode'),
    expiresAt: asStr(d.expiresAt, 'expiresAt'),
  };
}

export async function revokeSupportAccess(grantId: string): Promise<void> {
  await saasApiJson('POST', `/api/v1/saas/support-access/${encodeURIComponent(grantId)}/revoke`);
}

export async function fetchSaasAuditLog(tenantId?: string): Promise<SaasAuditRow[]> {
  const path = (
    tenantId ? `/api/v1/saas/audit?tenantId=${encodeURIComponent(tenantId)}` : '/api/v1/saas/audit'
  ) as `/api/v1/saas/${string}`;
  return decodeSaasAuditLog(await saasApiJson('GET', path));
}

export async function fetchSaasReportsSummary(): Promise<SaasReportsSummary> {
  return decodeSaasReportsSummary(await saasApiJson('GET', '/api/v1/saas/reports/summary'));
}

export async function fetchSaasList(resource: string): Promise<Array<Record<string, unknown>>> {
  const raw = await saasApiJson('GET', `/api/v1/saas/${resource}` as `/api/v1/saas/${string}`);
  const d = unwrapData(raw);
  if (!Array.isArray(d)) invalid(`Invalid list response for ${resource}`);
  return d.filter(isObj);
}

export async function fetchSaasObject(resource: string): Promise<Record<string, unknown>> {
  const raw = await saasApiJson('GET', `/api/v1/saas/${resource}` as `/api/v1/saas/${string}`);
  const d = unwrapData(raw);
  if (!isObj(d)) invalid(`Invalid object response for ${resource}`);
  return d;
}
