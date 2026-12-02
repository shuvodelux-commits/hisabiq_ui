import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodePortalKb,
  decodePortalSubscription,
  decodePortalSupportAccess,
  decodePortalTickets,
} from '../src/integration/tenant-portal.ts';
import {
  decodeOperatorProfile,
  decodeSaasAuditLog,
  decodeSaasPayments,
  decodeSaasReportsSummary,
  decodeSaasSupportAccess,
  decodeSaasTenants,
  decodeWorkQueue,
} from '../src/integration/saas-control.ts';
import { resolveConnectedModule } from '../src/integration/moduleRegistry.ts';

test('Phase 8A-2: moduleRegistry marks subscription and support as live', () => {
  assert.equal(resolveConnectedModule('/app/subscription').status, 'live');
  assert.equal(resolveConnectedModule('/app/support').status, 'live');
});

test('Phase 8A-2: tenant-portal strict decoders accept canonical Worker responses and reject malformed payloads', () => {
  const sub = decodePortalSubscription({
    data: {
      subscription: {
        id: 'sub1',
        status: 'ACTIVE',
        startsAt: '2026-12-01T00:00:00.000Z',
        endsAt: '2027-01-01T00:00:00.000Z',
        graceEndsAt: null,
        expiryNote: null,
        plan: { id: 'plan_pro', code: 'PRO', name: 'Pro', priceMinor: 39900, maxUsers: 5, features: ['core.erp'] },
      },
      usage: { activeUsers: 1, smsAvailable: 500, smsReserved: 0, storageUsedMb: 12, storageLimitMb: 1024 },
      entitlements: [{ id: 'ent1', feature_key: 'reports.plus', source: 'PURCHASE', status: 'ACTIVE', expires_at: null }],
      plans: [{ id: 'plan_pro', code: 'PRO', name: 'Pro', priceMinor: 39900, maxUsers: 5, features: ['core.erp'] }],
      addons: [{ id: 'add1', code: 'SMS_500', name: '500 SMS Pack', kind: 'SMS_PACK', priceMinor: 15000, payload: { credits: 500 } }],
      invoices: [
        {
          id: 'inv1',
          invoice_number: 'SINV-001',
          kind: 'SUBSCRIPTION',
          description: 'Pro Plan (1 month)',
          amount_minor: 39900,
          status: 'UNPAID',
          due_date: '2026-12-31',
          paid_at: null,
          created_at: '2026-12-01T00:00:00.000Z',
        },
      ],
      payments: [
        {
          id: 'pay1',
          payment_number: 'SPAY-001',
          invoice_id: 'inv1',
          method: 'BKASH',
          sender_number: '01788000001',
          trx_id: 'BKX12345',
          amount_minor: 39900,
          status: 'VERIFICATION_PENDING',
          rejection_reason: null,
          created_at: '2026-12-01T00:00:00.000Z',
          verified_at: null,
        },
      ],
      announcements: [],
      paymentChannels: {},
    },
  });
  assert.equal(sub.subscription.plan.code, 'PRO');
  assert.equal(sub.usage.maxUsers, 5);
  assert.equal(sub.usage.smsAvailable, 500);
  assert.equal(sub.invoices.length, 1);
  assert.equal(sub.payments.length, 1);
  assert.equal(sub.catalog.plans.length, 1);
  assert.equal(sub.catalog.addons.length, 1);

  assert.throws(() => decodePortalSubscription({ data: { tenant: null } }), /Invalid/);

  const tickets = decodePortalTickets({
    data: [
      {
        id: 'tkt1',
        ticketNumber: 'TKT-001',
        subject: 'Printer setup',
        category: 'POS',
        priority: 'HIGH',
        status: 'OPEN',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        messages: [
          {
            id: 'm1',
            senderType: 'TENANT',
            senderName: 'Owner',
            body: 'Need 80mm help',
            createdAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      },
    ],
  });
  assert.equal(tickets[0].messages.length, 1);

  const grants = decodePortalSupportAccess({
    data: [
      {
        id: 'g1',
        ticketId: null,
        staffName: 'Support Lead',
        staffCode: 'HQ-01',
        accessMode: 'READ_ONLY',
        isSuperAdminOverride: false,
        reason: 'Investigating numbering',
        ttlMinutes: 60,
        status: 'PENDING',
        approvedAt: null,
        expiresAt: null,
        revokedAt: null,
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ],
  });
  assert.equal(grants[0].accessMode, 'READ_ONLY');

  const kb = decodePortalKb({
    data: [
      {
        id: 'kb1',
        slug: 'thermal-setup',
        title: 'Thermal Setup',
        titleBn: 'থার্মাল সেটআপ',
        category: 'POS',
        body: 'Connect USB.',
        bodyBn: null,
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
  });
  assert.equal(kb[0].slug, 'thermal-setup');
});

test('Phase 8A-2: saas-control strict decoders accept canonical Worker responses and reject malformed payloads', () => {
  const op = decodeOperatorProfile({
    id: 'op1',
    email: 'admin@hisabiq.com',
    displayName: 'Super Admin',
    staffCode: 'HQ-001',
    status: 'ACTIVE',
    isSuperAdmin: true,
    assignments: [{ roleId: 'SUPER_ADMIN', scope: 'ALL' }],
    permissions: ['tenants.view', 'payments.verify'],
  });
  assert.equal(op.isSuperAdmin, true);
  assert.throws(() => decodeOperatorProfile(null), /Invalid/);

  const q = decodeWorkQueue({
    data: {
      pendingPayments: 2,
      openTickets: 3,
      pendingSupportAccess: 1,
      pendingRefunds: 0,
      pendingServices: 1,
      pendingDataRequests: 0,
      atRiskSubscriptions: 4,
    },
  });
  assert.equal(q.pendingPayments, 2);

  const tenants = decodeSaasTenants({
    data: [
      {
        id: 't1',
        slug: 'dhaka-traders',
        business_name: 'Dhaka Traders',
        account_status: 'ACTIVE',
        created_at: '2026-12-01T00:00:00.000Z',
        plan_code: 'PRO',
        plan_name: 'Pro',
        sub_status: 'ACTIVE',
        ends_at: '2027-01-01T00:00:00.000Z',
        sms_available: 500,
        district: 'Dhaka',
        business_type: 'Retail',
      },
    ],
  });
  assert.equal(tenants[0].businessName, 'Dhaka Traders');

  const payments = decodeSaasPayments({
    data: [
      {
        id: 'p1',
        payment_number: 'SPAY-001',
        invoice_id: 'inv1',
        invoice_number: 'SINV-001',
        tenant_id: 't1',
        business_name: 'Dhaka Traders',
        method: 'BKASH',
        sender_number: '01788000001',
        trx_id: 'BKX12345',
        amount_minor: 39900,
        status: 'VERIFICATION_PENDING',
        rejection_reason: null,
        created_at: '2026-12-01T00:00:00.000Z',
        verified_at: null,
      },
    ],
  });
  assert.equal(payments[0].trxId, 'BKX12345');

  const sa = decodeSaasSupportAccess({
    data: [
      {
        id: 'g1',
        tenant_id: 't1',
        business_name: 'Dhaka Traders',
        ticket_id: null,
        staff_id: 'op1',
        staff_name: 'Super Admin',
        staff_code: 'HQ-001',
        access_mode: 'READ_WRITE',
        is_super_admin_override: 1,
        reason: 'Emergency fix',
        ttl_minutes: 30,
        status: 'APPROVED',
        approved_at: '2026-12-01T00:00:00.000Z',
        expires_at: '2026-12-01T00:30:00.000Z',
        revoked_at: null,
        created_at: '2026-12-01T00:00:00.000Z',
      },
    ],
  });
  assert.equal(sa[0].isSuperAdminOverride, true);

  const audit = decodeSaasAuditLog({
    data: [
      {
        id: 'a1',
        actor_type: 'STAFF',
        actor_id: 'op1',
        actor_name: 'Super Admin',
        tenant_id: 't1',
        action: 'SUPER_ADMIN_OVERRIDE_STARTED',
        target_type: 'SUPPORT_ACCESS',
        target_id: 'g1',
        details_json: '{}',
        created_at: '2026-12-01T00:00:00.000Z',
      },
    ],
  });
  assert.equal(audit[0].action, 'SUPER_ADMIN_OVERRIDE_STARTED');

  const rep = decodeSaasReportsSummary({
    data: {
      totalTenants: 10,
      activeTenants: 9,
      suspendedTenants: 1,
      grossCollectedMinor: 500000,
      refundedMinor: 25000,
      netRevenueMinor: 475000,
      openTickets: 2,
      pendingPayments: 1,
    },
  });
  assert.equal(rep.netRevenueMinor, 475000);
});
