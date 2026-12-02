import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { generateUlid } from '../domain/ulid.ts';
import {
  assertExactKeys,
  failValidation,
  MAX_MONEY_MINOR,
  optionalString,
  requireEnum,
  requireNonEmptyString,
  requireSafeInt,
  requireUlid,
} from '../domain/saasValidation.ts';
import { DomainError } from '../http/envelope.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { assertActiveControlSession, readJsonObject } from '../http/tenantGuard.ts';
import {
  ensureTenantProfile,
  makeDocNumber,
  writeDualAudit,
  writeSaasAudit,
} from './auditHelper.ts';

function assertShopOwner(role: string): void {
  if (role.toUpperCase() !== 'OWNER') {
    throw new DomainError('FORBIDDEN', 'Only the business Owner can perform this billing or support-access action', 403);
  }
}

export function createTenantPortalRoutes(): Hono<{
  Bindings: WorkerEnv;
  Variables: AuthContextVariables;
}> {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  /**
   * GET /api/v1/tenant-portal/subscription
   * Live subscription, plan catalog, entitlements, SMS credits, invoices, payments,
   * payment channel instructions, and active announcements for the authenticated tenant.
   */
  app.get('/api/v1/tenant-portal/subscription', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    await ensureTenantProfile(c.env, auth.tid);

    const sub = await c.env.CONTROL_DB.prepare(
      `SELECT s.id, s.status, s.starts_at, s.ends_at, s.grace_ends_at, s.expiry_note,
              p.id AS plan_id, p.code AS plan_code, p.name AS plan_name, p.price_minor, p.features_json, p.max_users
       FROM subscriptions s
       JOIN plans p ON p.id = s.plan_id
       WHERE s.tenant_id = ?`,
    )
      .bind(auth.tid)
      .first<{
        id: string;
        status: string;
        starts_at: string;
        ends_at: string | null;
        grace_ends_at: string | null;
        expiry_note: string | null;
        plan_id: string;
        plan_code: string;
        plan_name: string;
        price_minor: number;
        features_json: string;
        max_users: number;
      }>();

    const profile = await c.env.CONTROL_DB.prepare(
      `SELECT district, business_type, owner_email, storage_limit_mb, storage_used_mb, sms_available, sms_reserved
       FROM tenant_profiles WHERE tenant_id = ?`,
    )
      .bind(auth.tid)
      .first<{
        district: string;
        business_type: string;
        owner_email: string | null;
        storage_limit_mb: number;
        storage_used_mb: number;
        sms_available: number;
        sms_reserved: number;
      }>();

    const activeUsers = await c.env.CONTROL_DB.prepare(
      "SELECT COUNT(*) AS c FROM memberships WHERE tenant_id = ? AND status = 'ACTIVE'",
    )
      .bind(auth.tid)
      .first<{ c: number }>();

    const [plans, addons, entitlements, invoices, payments, announcements, payChannels] = await Promise.all([
      c.env.CONTROL_DB.prepare(
        "SELECT id, code, name, price_minor, features_json, max_users FROM plans WHERE status = 'ACTIVE' ORDER BY price_minor ASC",
      ).all(),
      c.env.CONTROL_DB.prepare(
        "SELECT id, code, name, kind, price_minor, payload_json FROM saas_addons WHERE status = 'ACTIVE' ORDER BY price_minor ASC",
      ).all(),
      c.env.CONTROL_DB.prepare(
        "SELECT id, feature_key, source, status, expires_at, reason FROM tenant_entitlements WHERE tenant_id = ? AND status = 'ACTIVE' ORDER BY created_at DESC",
      )
        .bind(auth.tid)
        .all(),
      c.env.CONTROL_DB.prepare(
        `SELECT id, invoice_number, kind, plan_id, addon_id, description, amount_minor, currency, status, due_date, paid_at, created_at
         FROM saas_invoices WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 30`,
      )
        .bind(auth.tid)
        .all(),
      c.env.CONTROL_DB.prepare(
        `SELECT id, payment_number, invoice_id, method, sender_number, trx_id, amount_minor, status, rejection_reason, verified_at, created_at
         FROM saas_payments WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 30`,
      )
        .bind(auth.tid)
        .all(),
      c.env.CONTROL_DB.prepare(
        `SELECT id, title, title_bn, body, body_bn, severity, target_plan_code, starts_at, ends_at
         FROM platform_announcements
         WHERE published = 1 AND (target_plan_code IS NULL OR target_plan_code = ?)
         ORDER BY created_at DESC LIMIT 10`,
      )
        .bind(sub?.plan_code ?? 'FREE')
        .all(),
      c.env.CONTROL_DB.prepare("SELECT value_json FROM platform_settings WHERE key = 'payment_channels'").first<{
        value_json: string;
      }>(),
    ]);

    return c.json({
      data: {
        subscription: sub
          ? {
              id: sub.id,
              status: sub.status,
              startsAt: sub.starts_at,
              endsAt: sub.ends_at,
              graceEndsAt: sub.grace_ends_at,
              expiryNote: sub.expiry_note,
              plan: {
                id: sub.plan_id,
                code: sub.plan_code,
                name: sub.plan_name,
                priceMinor: sub.price_minor,
                features: JSON.parse(sub.features_json) as string[],
                maxUsers: sub.max_users,
              },
            }
          : null,
        usage: {
          activeUsers: activeUsers?.c ?? 0,
          storageUsedMb: profile?.storage_used_mb ?? 0,
          storageLimitMb: profile?.storage_limit_mb ?? 500,
          smsAvailable: profile?.sms_available ?? 0,
          smsReserved: profile?.sms_reserved ?? 0,
        },
        entitlements: entitlements.results,
        plans: plans.results.map((p) => ({
          id: p.id,
          code: p.code,
          name: p.name,
          priceMinor: p.price_minor,
          features: JSON.parse(String(p.features_json)) as string[],
          maxUsers: p.max_users,
        })),
        addons: addons.results.map((a) => ({
          id: a.id,
          code: a.code,
          name: a.name,
          kind: a.kind,
          priceMinor: a.price_minor,
          payload: JSON.parse(String(a.payload_json)) as Record<string, unknown>,
        })),
        invoices: invoices.results,
        payments: payments.results,
        announcements: announcements.results,
        paymentChannels: payChannels ? (JSON.parse(payChannels.value_json) as Record<string, string>) : {},
      },
    });
  });

  /**
   * POST /api/v1/tenant-portal/invoices
   * Owner creates an invoice to renew/upgrade a plan or purchase an SMS pack / add-on.
   */
  app.post('/api/v1/tenant-portal/invoices', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true, allowExpiredWrite: true });
    assertShopOwner(auth.role);

    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['kind', 'planCode', 'addonCode', 'months', 'offerCode']));
    const kind = requireEnum(body.kind, ['SUBSCRIPTION', 'SMS_PACK', 'ADDON'] as const, 'kind');
    const months =
      body.months === undefined ? 1 : requireSafeInt(body.months, 'months', 1, 24);
    const offerCode = optionalString(body.offerCode, 'offerCode', 40);

    let planId: string | null = null;
    let addonId: string | null = null;
    let description = '';
    let baseAmount = 0;
    const meta: Record<string, unknown> = { months };

    if (kind === 'SUBSCRIPTION') {
      const planCode = requireNonEmptyString(body.planCode, 'planCode', 40);
      const plan = await c.env.CONTROL_DB.prepare(
        "SELECT id, code, name, price_minor FROM plans WHERE code = ? AND status = 'ACTIVE'",
      )
        .bind(planCode)
        .first<{ id: string; code: string; name: string; price_minor: number }>();
      if (!plan) throw new DomainError('NOT_FOUND', `Plan "${planCode}" not found`, 404);
      planId = plan.id;
      baseAmount = plan.price_minor * months;
      description = `${plan.name} Plan (${months} month${months > 1 ? 's' : ''})`;
      meta.planCode = plan.code;
    } else {
      const addonCode = requireNonEmptyString(body.addonCode, 'addonCode', 40);
      const addon = await c.env.CONTROL_DB.prepare(
        "SELECT id, code, name, kind, price_minor, payload_json FROM saas_addons WHERE code = ? AND status = 'ACTIVE'",
      )
        .bind(addonCode)
        .first<{ id: string; code: string; name: string; kind: string; price_minor: number; payload_json: string }>();
      if (!addon) throw new DomainError('NOT_FOUND', `Add-on "${addonCode}" not found`, 404);
      if (kind === 'SMS_PACK' && addon.kind !== 'SMS_PACK') {
        failValidation(`Add-on "${addonCode}" is not an SMS pack`, 'addonCode');
      }
      if (kind === 'ADDON' && addon.kind === 'SMS_PACK') {
        failValidation(`SMS pack "${addonCode}" must use kind "SMS_PACK"`, 'kind');
      }
      addonId = addon.id;
      baseAmount = addon.price_minor;
      description = addon.name;
      meta.addonCode = addon.code;
      meta.payload = JSON.parse(addon.payload_json);
    }

    let offerId: string | null = null;
    let finalAmount = baseAmount;
    const nowIso = new Date().toISOString();
    const todayDate = nowIso.slice(0, 10);

    if (offerCode) {
      const offer = await c.env.CONTROL_DB.prepare(
        `SELECT id, code, discount_type, discount_value, valid_from, valid_to, max_redemptions, redemptions_count
         FROM saas_offers WHERE code = ? AND status = 'ACTIVE'`,
      )
        .bind(offerCode.toUpperCase())
        .first<{
          id: string;
          code: string;
          discount_type: string;
          discount_value: number;
          valid_from: string;
          valid_to: string;
          max_redemptions: number | null;
          redemptions_count: number;
        }>();
      if (!offer) throw new DomainError('NOT_FOUND', `Offer "${offerCode}" not found`, 404);
      if (todayDate < offer.valid_from || todayDate > offer.valid_to) {
        failValidation('Offer code is outside its valid date window', 'offerCode');
      }
      if (offer.max_redemptions !== null && offer.redemptions_count >= offer.max_redemptions) {
        failValidation('Offer redemption limit reached', 'offerCode');
      }
      offerId = offer.id;
      if (offer.discount_type === 'PERCENT') {
        finalAmount = Math.max(0, Math.round((baseAmount * (100 - offer.discount_value)) / 100));
      } else {
        finalAmount = Math.max(0, baseAmount - offer.discount_value);
      }
      meta.offerCode = offer.code;
    }

    const invoiceId = generateUlid();
    const invoiceNumber = makeDocNumber('SINV');
    const dueDate = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);

    await c.env.CONTROL_DB.prepare(
      `INSERT INTO saas_invoices (id, invoice_number, tenant_id, kind, plan_id, addon_id, offer_id, description, amount_minor, currency, status, due_date, paid_at, meta_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'BDT', 'UNPAID', ?, NULL, ?, ?, ?)`,
    )
      .bind(
        invoiceId,
        invoiceNumber,
        auth.tid,
        kind,
        planId,
        addonId,
        offerId,
        description,
        finalAmount,
        dueDate,
        JSON.stringify(meta),
        nowIso,
        nowIso,
      )
      .run();

    await writeSaasAudit(c.env, {
      actorType: 'TENANT',
      actorId: auth.sub,
      actorName: auth.usr,
      tenantId: auth.tid,
      action: 'INVOICE_CREATED_BY_TENANT',
      targetType: 'SAAS_INVOICE',
      targetId: invoiceId,
      details: { invoiceNumber, kind, amountMinor: finalAmount },
    });

    return c.json(
      {
        data: {
          id: invoiceId,
          invoiceNumber,
          kind,
          description,
          amountMinor: finalAmount,
          currency: 'BDT',
          status: 'UNPAID',
          dueDate,
        },
      },
      201,
    );
  });

  /**
   * POST /api/v1/tenant-portal/payments
   * Owner submits a manual bKash / Nagad / Rocket / Bank payment for an UNPAID invoice.
   * Marks payment & invoice VERIFICATION_PENDING for operator review.
   */
  app.post('/api/v1/tenant-portal/payments', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true, allowExpiredWrite: true });
    assertShopOwner(auth.role);

    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['invoiceId', 'method', 'senderNumber', 'trxId', 'amountMinor', 'referenceNote']));
    const invoiceId = requireUlid(body.invoiceId, 'invoiceId');
    const method = requireEnum(body.method, ['BKASH', 'NAGAD', 'ROCKET', 'BANK'] as const, 'method');
    const senderNumber = requireNonEmptyString(body.senderNumber, 'senderNumber', 40, 6);
    const trxId = requireNonEmptyString(body.trxId, 'trxId', 80, 4);
    const amountMinor = requireSafeInt(body.amountMinor, 'amountMinor', 1, MAX_MONEY_MINOR);
    const referenceNote = optionalString(body.referenceNote, 'referenceNote', 300);

    const inv = await c.env.CONTROL_DB.prepare(
      'SELECT id, tenant_id, amount_minor, status FROM saas_invoices WHERE id = ?',
    )
      .bind(invoiceId)
      .first<{ id: string; tenant_id: string; amount_minor: number; status: string }>();

    if (!inv || inv.tenant_id !== auth.tid) {
      throw new DomainError('NOT_FOUND', 'Invoice not found', 404);
    }
    if (inv.status !== 'UNPAID') {
      throw new DomainError('CONFLICT', `Invoice cannot accept payment in status ${inv.status}`, 409);
    }
    if (amountMinor !== inv.amount_minor) {
      failValidation(`Submitted amount (${amountMinor}) must match invoice amount (${inv.amount_minor})`, 'amountMinor');
    }

    const dupTrx = await c.env.CONTROL_DB.prepare(
      "SELECT id FROM saas_payments WHERE method = ? AND trx_id = ? AND status != 'REJECTED' LIMIT 1",
    )
      .bind(method, trxId)
      .first<{ id: string }>();
    if (dupTrx) {
      throw new DomainError('CONFLICT', 'This transaction ID has already been submitted', 409);
    }

    const paymentId = generateUlid();
    const paymentNumber = makeDocNumber('SPAY');
    const nowIso = new Date().toISOString();

    const claimed = await c.env.CONTROL_DB.prepare(
      "UPDATE saas_invoices SET status = 'VERIFICATION_PENDING', updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'UNPAID'",
    )
      .bind(nowIso, invoiceId, auth.tid)
      .run();
    if (!claimed.meta.changes) {
      throw new DomainError('CONFLICT', 'Invoice is no longer open for payment submission', 409);
    }

    try {
      await c.env.CONTROL_DB.prepare(
        `INSERT INTO saas_payments (id, payment_number, invoice_id, tenant_id, method, sender_number, trx_id, amount_minor, reference_note, status, submitted_by_user_id, verified_by_staff_id, verified_at, rejection_reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'VERIFICATION_PENDING', ?, NULL, NULL, NULL, ?, ?)`,
      )
        .bind(
          paymentId,
          paymentNumber,
          invoiceId,
          auth.tid,
          method,
          senderNumber,
          trxId,
          amountMinor,
          referenceNote,
          auth.sub,
          nowIso,
          nowIso,
        )
        .run();
    } catch (err) {
      await c.env.CONTROL_DB.prepare(
        "UPDATE saas_invoices SET status = 'UNPAID', updated_at = ? WHERE id = ? AND status = 'VERIFICATION_PENDING'",
      )
        .bind(nowIso, invoiceId)
        .run();
      throw err;
    }

    await writeSaasAudit(c.env, {
      actorType: 'TENANT',
      actorId: auth.sub,
      actorName: auth.usr,
      tenantId: auth.tid,
      action: 'MANUAL_PAYMENT_SUBMITTED',
      targetType: 'SAAS_PAYMENT',
      targetId: paymentId,
      details: { paymentNumber, invoiceId, method, trxId, amountMinor },
    });

    return c.json(
      {
        data: {
          id: paymentId,
          paymentNumber,
          invoiceId,
          method,
          senderNumber,
          trxId,
          amountMinor,
          status: 'VERIFICATION_PENDING',
        },
      },
      201,
    );
  });

  /**
   * GET /api/v1/tenant-portal/tickets
   */
  app.get('/api/v1/tenant-portal/tickets', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT id, ticket_number, subject, category, priority, status, created_at, updated_at
       FROM support_tickets WHERE tenant_id = ? ORDER BY updated_at DESC LIMIT 50`,
    )
      .bind(auth.tid)
      .all();
    return c.json({ data: rows.results });
  });

  /**
   * POST /api/v1/tenant-portal/tickets
   */
  app.post('/api/v1/tenant-portal/tickets', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true, allowExpiredWrite: true });

    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['subject', 'category', 'priority', 'message']));
    const subject = requireNonEmptyString(body.subject, 'subject', 160, 3);
    const category = optionalString(body.category, 'category', 60) ?? 'GENERAL';
    const priority =
      body.priority === undefined
        ? 'NORMAL'
        : requireEnum(body.priority, ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const, 'priority');
    const message = requireNonEmptyString(body.message, 'message', 2000, 2);

    const ticketId = generateUlid();
    const ticketNumber = makeDocNumber('TKT');
    const msgId = generateUlid();
    const nowIso = new Date().toISOString();

    await c.env.CONTROL_DB.batch([
      c.env.CONTROL_DB.prepare(
        `INSERT INTO support_tickets (id, ticket_number, tenant_id, subject, category, priority, status, assigned_staff_id, created_by_user_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'OPEN', NULL, ?, ?, ?)`,
      ).bind(ticketId, ticketNumber, auth.tid, subject, category, priority, auth.sub, nowIso, nowIso),
      c.env.CONTROL_DB.prepare(
        `INSERT INTO ticket_messages (id, ticket_id, sender_type, sender_id, sender_name, body, is_internal, created_at)
         VALUES (?, ?, 'TENANT', ?, ?, ?, 0, ?)`,
      ).bind(msgId, ticketId, auth.sub, auth.usr, message, nowIso),
    ]);

    return c.json(
      {
        data: {
          id: ticketId,
          ticketNumber,
          subject,
          category,
          priority,
          status: 'OPEN',
        },
      },
      201,
    );
  });

  /**
   * POST /api/v1/tenant-portal/tickets/:id/messages
   */
  app.post('/api/v1/tenant-portal/tickets/:id/messages', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true, allowExpiredWrite: true });
    const ticketId = requireUlid(c.req.param('id'), 'id');

    const ticket = await c.env.CONTROL_DB.prepare(
      'SELECT id, tenant_id, status FROM support_tickets WHERE id = ?',
    )
      .bind(ticketId)
      .first<{ id: string; tenant_id: string; status: string }>();
    if (!ticket || ticket.tenant_id !== auth.tid) {
      throw new DomainError('NOT_FOUND', 'Ticket not found', 404);
    }

    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['message']));
    const message = requireNonEmptyString(body.message, 'message', 2000, 1);

    const msgId = generateUlid();
    const nowIso = new Date().toISOString();
    await c.env.CONTROL_DB.batch([
      c.env.CONTROL_DB.prepare(
        `INSERT INTO ticket_messages (id, ticket_id, sender_type, sender_id, sender_name, body, is_internal, created_at)
         VALUES (?, ?, 'TENANT', ?, ?, ?, 0, ?)`,
      ).bind(msgId, ticketId, auth.sub, auth.usr, message, nowIso),
      c.env.CONTROL_DB.prepare(
        "UPDATE support_tickets SET status = CASE WHEN status = 'WAITING_CUSTOMER' THEN 'OPEN' ELSE status END, updated_at = ? WHERE id = ?",
      ).bind(nowIso, ticketId),
    ]);

    return c.json({ data: { id: msgId, ticketId, body: message, createdAt: nowIso } }, 201);
  });

  /**
   * GET /api/v1/tenant-portal/support-access
   * Lists pending, active, and recent operator support access requests for this business.
   */
  app.get('/api/v1/tenant-portal/support-access', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT r.id, r.ticket_id, r.staff_id, s.display_name AS staff_name, s.staff_code,
              r.access_mode, r.is_super_admin_override, r.reason, r.ttl_minutes, r.status,
              r.approved_at, r.expires_at, r.revoked_at, r.created_at
       FROM support_access_requests r
       JOIN platform_staff s ON s.id = r.staff_id
       WHERE r.tenant_id = ?
       ORDER BY r.created_at DESC LIMIT 50`,
    )
      .bind(auth.tid)
      .all();
    return c.json({ data: rows.results });
  });

  /**
   * POST /api/v1/tenant-portal/support-access/:id/decide
   * Business Owner approves (time-limited Read-Only), rejects, or revokes an operator support grant.
   * Dual-audited in Control D1 and TenantDO!
   */
  app.post('/api/v1/tenant-portal/support-access/:id/decide', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true, allowExpiredWrite: true });
    assertShopOwner(auth.role);
    const reqId = requireUlid(c.req.param('id'), 'id');

    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['decision']));
    const decision = requireEnum(body.decision, ['APPROVE', 'REJECT', 'REVOKE'] as const, 'decision');

    const reqRow = await c.env.CONTROL_DB.prepare(
      `SELECT id, tenant_id, staff_id, access_mode, is_super_admin_override, ttl_minutes, status
       FROM support_access_requests WHERE id = ?`,
    )
      .bind(reqId)
      .first<{
        id: string;
        tenant_id: string;
        staff_id: string;
        access_mode: string;
        is_super_admin_override: number;
        ttl_minutes: number;
        status: string;
      }>();

    if (!reqRow || reqRow.tenant_id !== auth.tid) {
      throw new DomainError('NOT_FOUND', 'Support access request not found', 404);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (decision === 'APPROVE') {
      if (reqRow.status !== 'PENDING') {
        throw new DomainError('CONFLICT', `Cannot approve request in status ${reqRow.status}`, 409);
      }
      const expiresAt = new Date(nowMs + reqRow.ttl_minutes * 60_000).toISOString();
      await c.env.CONTROL_DB.prepare(
        `UPDATE support_access_requests
         SET status = 'APPROVED', approved_by_user_id = ?, approved_at = ?, expires_at = ?, updated_at = ?
         WHERE id = ?`,
      )
        .bind(auth.sub, nowIso, expiresAt, nowIso, reqId)
        .run();

      await writeDualAudit(c.env, {
        actorType: 'TENANT',
        actorId: auth.sub,
        actorName: auth.usr,
        tenantId: auth.tid,
        action: 'SUPPORT_ACCESS_APPROVED',
        targetType: 'SUPPORT_ACCESS',
        targetId: reqId,
        details: { staffId: reqRow.staff_id, accessMode: reqRow.access_mode, expiresAt },
      });

      return c.json({ data: { id: reqId, status: 'APPROVED', expiresAt } });
    }

    if (decision === 'REJECT') {
      if (reqRow.status !== 'PENDING') {
        throw new DomainError('CONFLICT', `Cannot reject request in status ${reqRow.status}`, 409);
      }
      await c.env.CONTROL_DB.prepare(
        `UPDATE support_access_requests SET status = 'REJECTED', revoked_by_id = ?, revoked_at = ?, updated_at = ? WHERE id = ?`,
      )
        .bind(auth.sub, nowIso, nowIso, reqId)
        .run();

      await writeDualAudit(c.env, {
        actorType: 'TENANT',
        actorId: auth.sub,
        actorName: auth.usr,
        tenantId: auth.tid,
        action: 'SUPPORT_ACCESS_REJECTED',
        targetType: 'SUPPORT_ACCESS',
        targetId: reqId,
        details: { staffId: reqRow.staff_id },
      });

      return c.json({ data: { id: reqId, status: 'REJECTED' } });
    }

    // REVOKE
    if (reqRow.status !== 'APPROVED') {
      throw new DomainError('CONFLICT', `Cannot revoke request in status ${reqRow.status}`, 409);
    }
    await c.env.CONTROL_DB.prepare(
      `UPDATE support_access_requests SET status = 'REVOKED', revoked_by_id = ?, revoked_at = ?, updated_at = ? WHERE id = ?`,
    )
      .bind(auth.sub, nowIso, nowIso, reqId)
      .run();

    await writeDualAudit(c.env, {
      actorType: 'TENANT',
      actorId: auth.sub,
      actorName: auth.usr,
      tenantId: auth.tid,
      action: 'SUPPORT_ACCESS_REVOKED_BY_OWNER',
      targetType: 'SUPPORT_ACCESS',
      targetId: reqId,
      details: { staffId: reqRow.staff_id },
    });

    return c.json({ data: { id: reqId, status: 'REVOKED' } });
  });

  /**
   * GET /api/v1/tenant-portal/kb
   * Published knowledge base articles for shop help center.
   */
  app.get('/api/v1/tenant-portal/kb', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT id, slug, title, title_bn, category, body, body_bn, updated_at
       FROM knowledge_articles WHERE published = 1 ORDER BY updated_at DESC LIMIT 100`,
    ).all();
    return c.json({ data: rows.results });
  });

  return app;
}
