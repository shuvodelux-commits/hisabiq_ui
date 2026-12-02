import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { generateUlid } from '../domain/ulid.ts';
import { hasStaffPermission, resolveScopedTenants, type SaasPermission } from '../domain/saasRbac.ts';
import {
  assertExactKeys,
  escapeSqlLike,
  failValidation,
  MAX_MONEY_MINOR,
  optionalString,
  parseLimit,
  requireEnum,
  requireIsoDate,
  requireNonEmptyString,
  requireSafeInt,
  requireUlid,
} from '../domain/saasValidation.ts';
import { DomainError } from '../http/envelope.ts';
import { readJsonObject } from '../http/tenantGuard.ts';
import {
  assertOperatorPermission,
  requireOperatorAuth,
  type SaasContextVariables,
} from '../http/saasMiddleware.ts';
import { ensureTenantProfile, makeDocNumber, writeSaasAudit } from './auditHelper.ts';

function buildScopeClause(
  scoped: 'ALL' | string[],
  column: string,
): { sql: string; binds: string[] } {
  if (scoped === 'ALL') return { sql: '1=1', binds: [] };
  if (scoped.length === 0) return { sql: '1=0', binds: [] };
  return {
    sql: `${column} IN (${scoped.map(() => '?').join(',')})`,
    binds: scoped,
  };
}

export function createSaasCommerceRoutes(): Hono<{
  Bindings: WorkerEnv;
  Variables: SaasContextVariables;
}> {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: SaasContextVariables }>();

  // ==================== 1. MyWork Queue ====================
  app.get('/api/v1/saas/work-queue', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const countScoped = async (perm: SaasPermission, whereSql: string, table: string): Promise<number> => {
      const scope = resolveScopedTenants(op.assignments, perm);
      if (scope !== 'ALL' && scope.length === 0) return 0;
      const sc = buildScopeClause(scope, 'tenant_id');
      const row = await c.env.CONTROL_DB.prepare(
        `SELECT COUNT(*) AS c FROM ${table} WHERE ${whereSql} AND ${sc.sql}`,
      )
        .bind(...sc.binds)
        .first<{ c: number }>();
      return row?.c ?? 0;
    };

    const [
      pendingPayments,
      openTickets,
      pendingSupport,
      pendingRefunds,
      pendingServices,
      pendingData,
      expiringSubs,
    ] = await Promise.all([
      countScoped('payments.view', "status = 'VERIFICATION_PENDING'", 'saas_payments'),
      countScoped('tickets.view', "status IN ('OPEN','IN_PROGRESS')", 'support_tickets'),
      countScoped('support.access', "status = 'PENDING'", 'support_access_requests'),
      countScoped('payments.refund', "status = 'REQUESTED'", 'saas_refunds'),
      countScoped('services.view', "status IN ('REQUESTED','SCHEDULED')", 'service_requests'),
      countScoped('data.view', "status = 'PENDING'", 'data_requests'),
      countScoped('subscriptions.view', "status IN ('GRACE','PAST_DUE','EXPIRED')", 'subscriptions'),
    ]);

    return c.json({
      data: {
        pendingPayments,
        openTickets,
        pendingSupportAccess: pendingSupport,
        pendingRefunds,
        pendingServices,
        pendingDataRequests: pendingData,
        atRiskSubscriptions: expiringSubs,
      },
    });
  });

  // ==================== 2. Businesses & TenantWorkspace ====================
  app.get('/api/v1/saas/tenants', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'tenants.view');
    const scoped = resolveScopedTenants(op.assignments, 'tenants.view');
    const sc = buildScopeClause(scoped, 't.id');
    const limit = parseLimit(c.req.query('limit'), 50, 100);
    const search = c.req.query('search')?.trim();
    const status = c.req.query('status')?.trim();

    const wheres = [sc.sql];
    const binds: unknown[] = [...sc.binds];
    if (search) {
      const like = `%${escapeSqlLike(search)}%`;
      wheres.push("(t.business_name LIKE ? ESCAPE '\\' OR t.slug LIKE ? ESCAPE '\\')");
      binds.push(like, like);
    }
    if (status) {
      wheres.push('s.status = ?');
      binds.push(status);
    }
    binds.push(limit);

    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT t.id, t.slug, t.business_name, t.status AS account_status, t.created_at,
              s.status AS sub_status, s.ends_at, s.grace_ends_at,
              p.code AS plan_code, p.name AS plan_name, p.max_users,
              tp.district, tp.business_type, tp.sms_available, tp.storage_used_mb, tp.storage_limit_mb,
              (SELECT COUNT(*) FROM memberships m WHERE m.tenant_id = t.id AND m.status = 'ACTIVE') AS active_users
       FROM tenants t
       LEFT JOIN subscriptions s ON s.tenant_id = t.id
       LEFT JOIN plans p ON p.id = s.plan_id
       LEFT JOIN tenant_profiles tp ON tp.tenant_id = t.id
       WHERE ${wheres.join(' AND ')}
       ORDER BY t.created_at DESC
       LIMIT ?`,
    )
      .bind(...binds)
      .all();

    return c.json({ data: rows.results });
  });

  app.get('/api/v1/saas/tenants/:id', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const tenantId = requireUlid(c.req.param('id'), 'id');
    assertOperatorPermission(op, 'tenants.view', tenantId);

    const tenant = await c.env.CONTROL_DB.prepare(
      `SELECT t.id, t.slug, t.business_name, t.status AS account_status, t.created_at,
              s.id AS sub_id, s.status AS sub_status, s.starts_at, s.ends_at, s.grace_ends_at, s.expiry_note,
              p.id AS plan_id, p.code AS plan_code, p.name AS plan_name, p.price_minor, p.max_users, p.features_json
       FROM tenants t
       LEFT JOIN subscriptions s ON s.tenant_id = t.id
       LEFT JOIN plans p ON p.id = s.plan_id
       WHERE t.id = ?`,
    )
      .bind(tenantId)
      .first();

    if (!tenant) throw new DomainError('NOT_FOUND', 'Tenant not found', 404);
    await ensureTenantProfile(c.env, tenantId);

    const [profile, members, entitlements, invoices, tickets] = await Promise.all([
      c.env.CONTROL_DB.prepare('SELECT * FROM tenant_profiles WHERE tenant_id = ?').bind(tenantId).first(),
      c.env.CONTROL_DB.prepare(
        `SELECT m.id, m.user_id, m.role_code, m.status, u.display_name, u.phone, u.username
         FROM memberships m JOIN users u ON u.id = m.user_id
         WHERE m.tenant_id = ? ORDER BY m.created_at ASC`,
      )
        .bind(tenantId)
        .all(),
      c.env.CONTROL_DB.prepare(
        'SELECT * FROM tenant_entitlements WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 30',
      )
        .bind(tenantId)
        .all(),
      c.env.CONTROL_DB.prepare(
        'SELECT * FROM saas_invoices WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 20',
      )
        .bind(tenantId)
        .all(),
      c.env.CONTROL_DB.prepare(
        'SELECT id, ticket_number, subject, priority, status, updated_at FROM support_tickets WHERE tenant_id = ? ORDER BY updated_at DESC LIMIT 20',
      )
        .bind(tenantId)
        .all(),
    ]);

    const canViewInvoices = hasStaffPermission(op.assignments, 'invoices.view', tenantId);
    const canViewTickets = hasStaffPermission(op.assignments, 'tickets.view', tenantId);
    const canViewDiagnostics = hasStaffPermission(op.assignments, 'support.diagnostics', tenantId);

    let diagnostics: Record<string, unknown> | null = null;
    let usageTelemetry: Array<Record<string, unknown>> = [];
    if (canViewDiagnostics) {
      try {
        const stub = c.env.TENANT.get(c.env.TENANT.idFromName(tenantId));
        const diagRes = await stub.getTenantDiagnostics(tenantId);
        if (diagRes.ok) diagnostics = diagRes.data;
      } catch {
        diagnostics = null;
      }
      const usageRows = await c.env.CONTROL_DB.prepare(
        `SELECT usage_date, monthly_invoices, active_products, active_users,
                sqlite_size_bytes, storage_used_mb, daily_write_ops, free_tier_alert, alert_reason, updated_at
         FROM tenant_usage_daily
         WHERE tenant_id = ?
         ORDER BY usage_date DESC
         LIMIT 14`,
      )
        .bind(tenantId)
        .all();
      usageTelemetry = usageRows.results;
    }

    return c.json({
      data: {
        tenant,
        profile,
        members: members.results,
        entitlements: entitlements.results,
        invoices: canViewInvoices ? invoices.results : [],
        tickets: canViewTickets ? tickets.results : [],
        diagnostics,
        usageTelemetry,
      },
    });
  });

  app.patch('/api/v1/saas/tenants/:id', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const tenantId = requireUlid(c.req.param('id'), 'id');
    assertOperatorPermission(op, 'tenants.edit', tenantId);

    const exists = await c.env.CONTROL_DB.prepare('SELECT id FROM tenants WHERE id = ?')
      .bind(tenantId)
      .first<{ id: string }>();
    if (!exists) throw new DomainError('NOT_FOUND', 'Tenant not found', 404);
    await ensureTenantProfile(c.env, tenantId);

    const body = await readJsonObject(c.req.raw);
    assertExactKeys(
      body,
      new Set(['accountStatus', 'district', 'businessType', 'ownerEmail', 'storageLimitMb', 'reason']),
    );
    const nowIso = new Date().toISOString();

    if (body.accountStatus !== undefined) {
      const nextStatus = requireEnum(
        body.accountStatus,
        ['ACTIVE', 'SUSPENDED', 'ARCHIVED'] as const,
        'accountStatus',
      );
      await c.env.CONTROL_DB.prepare('UPDATE tenants SET status = ? WHERE id = ?')
        .bind(nextStatus, tenantId)
        .run();
    }

    const district = body.district !== undefined ? requireNonEmptyString(body.district, 'district', 80) : null;
    const businessType =
      body.businessType !== undefined ? requireNonEmptyString(body.businessType, 'businessType', 60) : null;
    const ownerEmail = body.ownerEmail !== undefined ? optionalString(body.ownerEmail, 'ownerEmail', 160) : undefined;
    const storageLimitMb =
      body.storageLimitMb !== undefined ? requireSafeInt(body.storageLimitMb, 'storageLimitMb', 50, 100_000) : null;

    if (district !== null || businessType !== null || ownerEmail !== undefined || storageLimitMb !== null) {
      await c.env.CONTROL_DB.prepare(
        `UPDATE tenant_profiles
         SET district = COALESCE(?, district),
             business_type = COALESCE(?, business_type),
             owner_email = CASE WHEN ? = 1 THEN ? ELSE owner_email END,
             storage_limit_mb = COALESCE(?, storage_limit_mb),
             updated_at = ?
         WHERE tenant_id = ?`,
      )
        .bind(
          district,
          businessType,
          ownerEmail !== undefined ? 1 : 0,
          ownerEmail ?? null,
          storageLimitMb,
          nowIso,
          tenantId,
        )
        .run();
    }

    await writeSaasAudit(c.env, {
      actorType: 'STAFF',
      actorId: op.id,
      actorName: op.displayName,
      tenantId,
      action: 'TENANT_UPDATED',
      targetType: 'TENANT',
      targetId: tenantId,
      details: body,
    });

    return c.json({ data: { id: tenantId, updated: true } });
  });

  // ==================== 3. Packages, Add-ons & Offers (Global Only) ====================
  app.get('/api/v1/saas/plans', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'plans.view', null);
    const [plans, addons, offers] = await Promise.all([
      c.env.CONTROL_DB.prepare('SELECT * FROM plans ORDER BY price_minor ASC').all(),
      c.env.CONTROL_DB.prepare('SELECT * FROM saas_addons ORDER BY price_minor ASC').all(),
      c.env.CONTROL_DB.prepare('SELECT * FROM saas_offers ORDER BY created_at DESC').all(),
    ]);
    return c.json({
      data: {
        plans: plans.results.map((p) => ({
          ...p,
          features: JSON.parse(String(p.features_json)) as string[],
        })),
        addons: addons.results.map((a) => ({
          ...a,
          payload: JSON.parse(String(a.payload_json)) as Record<string, unknown>,
        })),
        offers: offers.results,
      },
    });
  });

  app.post('/api/v1/saas/plans', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'plans.edit', null);
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['code', 'name', 'priceMinor', 'maxUsers', 'features']));
    const code = requireNonEmptyString(body.code, 'code', 40, 2).toUpperCase();
    const name = requireNonEmptyString(body.name, 'name', 80, 2);
    const priceMinor = requireSafeInt(body.priceMinor, 'priceMinor', 0, MAX_MONEY_MINOR);
    const maxUsers = requireSafeInt(body.maxUsers, 'maxUsers', 1, 500);
    if (!Array.isArray(body.features) || !body.features.every((f) => typeof f === 'string' && f.trim().length > 0)) {
      failValidation('features must be an array of non-empty strings', 'features');
    }

    const id = generateUlid();
    const nowIso = new Date().toISOString();
    try {
      await c.env.CONTROL_DB.prepare(
        `INSERT INTO plans (id, code, name, price_minor, features_json, max_users, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
      )
        .bind(id, code, name, priceMinor, JSON.stringify(body.features), maxUsers, nowIso)
        .run();
    } catch {
      throw new DomainError('CONFLICT', `Plan code "${code}" already exists`, 409);
    }

    await writeSaasAudit(c.env, {
      actorType: 'STAFF',
      actorId: op.id,
      actorName: op.displayName,
      action: 'PLAN_CREATED',
      targetType: 'PLAN',
      targetId: id,
      details: { code, name, priceMinor, maxUsers },
    });

    return c.json({ data: { id, code, name, priceMinor, maxUsers, features: body.features, status: 'ACTIVE' } }, 201);
  });

  app.post('/api/v1/saas/addons', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'plans.edit', null);
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['code', 'name', 'kind', 'priceMinor', 'payload']));
    const code = requireNonEmptyString(body.code, 'code', 40, 2).toUpperCase();
    const name = requireNonEmptyString(body.name, 'name', 100, 2);
    const kind = requireEnum(body.kind, ['FEATURE', 'SMS_PACK', 'USERS', 'STORAGE'] as const, 'kind');
    const priceMinor = requireSafeInt(body.priceMinor, 'priceMinor', 0, MAX_MONEY_MINOR);
    if (typeof body.payload !== 'object' || body.payload === null || Array.isArray(body.payload)) {
      failValidation('payload must be a JSON object', 'payload');
    }

    const id = generateUlid();
    const nowIso = new Date().toISOString();
    try {
      await c.env.CONTROL_DB.prepare(
        `INSERT INTO saas_addons (id, code, name, kind, price_minor, payload_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?)`,
      )
        .bind(id, code, name, kind, priceMinor, JSON.stringify(body.payload), nowIso)
        .run();
    } catch {
      throw new DomainError('CONFLICT', `Add-on code "${code}" already exists`, 409);
    }

    return c.json({ data: { id, code, name, kind, priceMinor, payload: body.payload, status: 'ACTIVE' } }, 201);
  });

  app.post('/api/v1/saas/offers', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'plans.publish', null);
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(
      body,
      new Set(['code', 'name', 'discountType', 'discountValue', 'validFrom', 'validTo', 'maxRedemptions']),
    );
    const code = requireNonEmptyString(body.code, 'code', 40, 2).toUpperCase();
    const name = requireNonEmptyString(body.name, 'name', 100, 2);
    const discountType = requireEnum(body.discountType, ['PERCENT', 'FIXED'] as const, 'discountType');
    const maxDiscount = discountType === 'PERCENT' ? 100 : MAX_MONEY_MINOR;
    const discountValue = requireSafeInt(body.discountValue, 'discountValue', 1, maxDiscount);
    const validFrom = requireIsoDate(body.validFrom, 'validFrom');
    const validTo = requireIsoDate(body.validTo, 'validTo');
    if (validTo < validFrom) failValidation('validTo must be on or after validFrom', 'validTo');
    const maxRedemptions =
      body.maxRedemptions === undefined || body.maxRedemptions === null
        ? null
        : requireSafeInt(body.maxRedemptions, 'maxRedemptions', 1, 100_000);

    const id = generateUlid();
    const nowIso = new Date().toISOString();
    try {
      await c.env.CONTROL_DB.prepare(
        `INSERT INTO saas_offers (id, code, name, discount_type, discount_value, valid_from, valid_to, max_redemptions, redemptions_count, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'ACTIVE', ?)`,
      )
        .bind(id, code, name, discountType, discountValue, validFrom, validTo, maxRedemptions, nowIso)
        .run();
    } catch {
      throw new DomainError('CONFLICT', `Offer code "${code}" already exists`, 409);
    }

    return c.json({ data: { id, code, name, discountType, discountValue, validFrom, validTo, maxRedemptions } }, 201);
  });

  // ==================== 4. Subscriptions & Grants ====================
  app.get('/api/v1/saas/subscriptions', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'subscriptions.view');
    const scoped = resolveScopedTenants(op.assignments, 'subscriptions.view');
    const sc = buildScopeClause(scoped, 's.tenant_id');
    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT s.*, t.business_name, p.code AS plan_code, p.name AS plan_name, p.price_minor, p.max_users
       FROM subscriptions s
       JOIN tenants t ON t.id = s.tenant_id
       JOIN plans p ON p.id = s.plan_id
       WHERE ${sc.sql}
       ORDER BY s.updated_at DESC LIMIT 100`,
    )
      .bind(...sc.binds)
      .all();
    return c.json({ data: rows.results });
  });

  app.patch('/api/v1/saas/subscriptions/:tenantId', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const tenantId = requireUlid(c.req.param('tenantId'), 'tenantId');
    assertOperatorPermission(op, 'subscriptions.edit', tenantId);

    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['planCode', 'status', 'endsAt', 'graceEndsAt', 'expiryNote', 'reason']));
    const sub = await c.env.CONTROL_DB.prepare('SELECT id, plan_id, status FROM subscriptions WHERE tenant_id = ?')
      .bind(tenantId)
      .first<{ id: string; plan_id: string; status: string }>();
    if (!sub) throw new DomainError('NOT_FOUND', 'Subscription not found', 404);

    let nextPlanId = sub.plan_id;
    if (body.planCode !== undefined) {
      const code = requireNonEmptyString(body.planCode, 'planCode', 40);
      const plan = await c.env.CONTROL_DB.prepare('SELECT id FROM plans WHERE code = ?')
        .bind(code)
        .first<{ id: string }>();
      if (!plan) throw new DomainError('NOT_FOUND', `Plan "${code}" not found`, 404);
      nextPlanId = plan.id;
    }

    const nextStatus =
      body.status !== undefined
        ? requireEnum(
            body.status,
            ['TRIAL', 'ACTIVE', 'GRACE', 'PAST_DUE', 'EXPIRED', 'SUSPENDED', 'CANCELLED'] as const,
            'status',
          )
        : sub.status;
    const endsAt = body.endsAt !== undefined ? optionalString(body.endsAt, 'endsAt', 40) : undefined;
    const graceEndsAt =
      body.graceEndsAt !== undefined ? optionalString(body.graceEndsAt, 'graceEndsAt', 40) : undefined;
    const expiryNote =
      body.expiryNote !== undefined ? optionalString(body.expiryNote, 'expiryNote', 300) : undefined;
    const nowIso = new Date().toISOString();

    await c.env.CONTROL_DB.prepare(
      `UPDATE subscriptions
       SET plan_id = ?,
           status = ?,
           ends_at = CASE WHEN ? = 1 THEN ? ELSE ends_at END,
           grace_ends_at = CASE WHEN ? = 1 THEN ? ELSE grace_ends_at END,
           expiry_note = CASE WHEN ? = 1 THEN ? ELSE expiry_note END,
           updated_at = ?
       WHERE tenant_id = ?`,
    )
      .bind(
        nextPlanId,
        nextStatus,
        endsAt !== undefined ? 1 : 0,
        endsAt ?? null,
        graceEndsAt !== undefined ? 1 : 0,
        graceEndsAt ?? null,
        expiryNote !== undefined ? 1 : 0,
        expiryNote ?? null,
        nowIso,
        tenantId,
      )
      .run();

    await writeSaasAudit(c.env, {
      actorType: 'STAFF',
      actorId: op.id,
      actorName: op.displayName,
      tenantId,
      action: 'SUBSCRIPTION_UPDATED',
      targetType: 'SUBSCRIPTION',
      targetId: sub.id,
      details: body,
    });

    return c.json({ data: { tenantId, status: nextStatus, planId: nextPlanId } });
  });

  app.post('/api/v1/saas/grants', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['tenantId', 'featureKey', 'source', 'expiresAt', 'reason']));
    const tenantId = requireUlid(body.tenantId, 'tenantId');
    const source = requireEnum(body.source, ['TRIAL', 'GRANT'] as const, 'source');
    assertOperatorPermission(op, source === 'TRIAL' ? 'grants.trial' : 'grants.issue', tenantId);

    const featureKey = requireNonEmptyString(body.featureKey, 'featureKey', 80, 2);
    const expiresAt = optionalString(body.expiresAt, 'expiresAt', 40);
    const reason = requireNonEmptyString(body.reason, 'reason', 300, 3);
    const id = generateUlid();
    const nowIso = new Date().toISOString();

    await c.env.CONTROL_DB.prepare(
      `INSERT INTO tenant_entitlements (id, tenant_id, feature_key, source, status, expires_at, granted_by_staff_id, reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?)`,
    )
      .bind(id, tenantId, featureKey, source, expiresAt, op.id, reason, nowIso, nowIso)
      .run();

    await writeSaasAudit(c.env, {
      actorType: 'STAFF',
      actorId: op.id,
      actorName: op.displayName,
      tenantId,
      action: 'ENTITLEMENT_GRANTED',
      targetType: 'ENTITLEMENT',
      targetId: id,
      details: { featureKey, source, expiresAt, reason },
    });

    return c.json({ data: { id, tenantId, featureKey, source, status: 'ACTIVE', expiresAt } }, 201);
  });

  // ==================== 5. Invoices ====================
  app.get('/api/v1/saas/invoices', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'invoices.view');
    const scoped = resolveScopedTenants(op.assignments, 'invoices.view');
    const sc = buildScopeClause(scoped, 'i.tenant_id');
    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT i.*, t.business_name
       FROM saas_invoices i JOIN tenants t ON t.id = i.tenant_id
       WHERE ${sc.sql}
       ORDER BY i.created_at DESC LIMIT 100`,
    )
      .bind(...sc.binds)
      .all();
    return c.json({ data: rows.results });
  });

  app.post('/api/v1/saas/invoices', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['tenantId', 'kind', 'description', 'amountMinor', 'dueDate']));
    const tenantId = requireUlid(body.tenantId, 'tenantId');
    assertOperatorPermission(op, 'invoices.edit', tenantId);
    const kind = requireEnum(body.kind, ['SUBSCRIPTION', 'SMS_PACK', 'ADDON', 'SERVICE'] as const, 'kind');
    const description = requireNonEmptyString(body.description, 'description', 200, 2);
    const amountMinor = requireSafeInt(body.amountMinor, 'amountMinor', 1, MAX_MONEY_MINOR);
    const dueDate = requireIsoDate(body.dueDate, 'dueDate');

    const id = generateUlid();
    const invoiceNumber = makeDocNumber('SINV');
    const nowIso = new Date().toISOString();

    await c.env.CONTROL_DB.prepare(
      `INSERT INTO saas_invoices (id, invoice_number, tenant_id, kind, plan_id, addon_id, offer_id, description, amount_minor, currency, status, due_date, paid_at, meta_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, 'BDT', 'UNPAID', ?, NULL, '{}', ?, ?)`,
    )
      .bind(id, invoiceNumber, tenantId, kind, description, amountMinor, dueDate, nowIso, nowIso)
      .run();

    return c.json({ data: { id, invoiceNumber, tenantId, kind, description, amountMinor, status: 'UNPAID' } }, 201);
  });

  // ==================== 6. Manual Payment Verification (Atomic Activation) ====================
  app.get('/api/v1/saas/payments', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'payments.view');
    const scoped = resolveScopedTenants(op.assignments, 'payments.view');
    const sc = buildScopeClause(scoped, 'p.tenant_id');
    const status = c.req.query('status')?.trim();
    const wheres = [sc.sql];
    const binds: unknown[] = [...sc.binds];
    if (status) {
      wheres.push('p.status = ?');
      binds.push(status);
    }

    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT p.*, t.business_name, i.invoice_number, i.kind AS invoice_kind, i.description AS invoice_description
       FROM saas_payments p
       JOIN tenants t ON t.id = p.tenant_id
       JOIN saas_invoices i ON i.id = p.invoice_id
       WHERE ${wheres.join(' AND ')}
       ORDER BY p.created_at DESC LIMIT 100`,
    )
      .bind(...binds)
      .all();
    return c.json({ data: rows.results });
  });

  app.post('/api/v1/saas/payments/:id/verify', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const paymentId = requireUlid(c.req.param('id'), 'id');

    const pay = await c.env.CONTROL_DB.prepare(
      `SELECT p.*, i.kind AS inv_kind, i.plan_id, i.addon_id, i.offer_id, i.meta_json
       FROM saas_payments p JOIN saas_invoices i ON i.id = p.invoice_id
       WHERE p.id = ?`,
    )
      .bind(paymentId)
      .first<{
        id: string;
        payment_number: string;
        invoice_id: string;
        tenant_id: string;
        amount_minor: number;
        status: string;
        inv_kind: string;
        plan_id: string | null;
        addon_id: string | null;
        offer_id: string | null;
        meta_json: string;
      }>();

    if (!pay) throw new DomainError('NOT_FOUND', 'Payment not found', 404);
    assertOperatorPermission(op, 'payments.verify', pay.tenant_id);
    if (pay.status !== 'VERIFICATION_PENDING') {
      throw new DomainError('CONFLICT', `Payment already ${pay.status}`, 409);
    }

    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['decision', 'rejectionReason']));
    const decision = requireEnum(body.decision, ['APPROVE', 'REJECT'] as const, 'decision');
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (decision === 'REJECT') {
      const reason = requireNonEmptyString(body.rejectionReason, 'rejectionReason', 300, 3);
      await c.env.CONTROL_DB.batch([
        c.env.CONTROL_DB.prepare(
          `UPDATE saas_payments SET status = 'REJECTED', verified_by_staff_id = ?, verified_at = ?, rejection_reason = ?, updated_at = ? WHERE id = ?`,
        ).bind(op.id, nowIso, reason, nowIso, paymentId),
        c.env.CONTROL_DB.prepare(
          "UPDATE saas_invoices SET status = 'UNPAID', updated_at = ? WHERE id = ?",
        ).bind(nowIso, pay.invoice_id),
      ]);

      await writeSaasAudit(c.env, {
        actorType: 'STAFF',
        actorId: op.id,
        actorName: op.displayName,
        tenantId: pay.tenant_id,
        action: 'PAYMENT_REJECTED',
        targetType: 'SAAS_PAYMENT',
        targetId: paymentId,
        details: { paymentNumber: pay.payment_number, reason },
      });

      return c.json({ data: { id: paymentId, status: 'REJECTED', rejectionReason: reason } });
    }

    // APPROVE -> atomic CAS claim first so concurrent verification cannot double-activate
    const claimPay = await c.env.CONTROL_DB.prepare(
      `UPDATE saas_payments
       SET status = 'APPROVED', verified_by_staff_id = ?, verified_at = ?, updated_at = ?
       WHERE id = ? AND status = 'VERIFICATION_PENDING'`,
    )
      .bind(op.id, nowIso, nowIso, paymentId)
      .run();
    if (!claimPay.meta.changes) {
      throw new DomainError('CONFLICT', 'Payment has already been verified', 409);
    }

    await ensureTenantProfile(c.env, pay.tenant_id);
    const meta = JSON.parse(pay.meta_json || '{}') as {
      months?: number;
      payload?: { credits?: number; featureKey?: string };
    };
    const stmts: D1PreparedStatement[] = [
      c.env.CONTROL_DB.prepare(
        `UPDATE saas_invoices SET status = 'PAID', paid_at = ?, updated_at = ? WHERE id = ?`,
      ).bind(nowIso, nowIso, pay.invoice_id),
    ];

    if (pay.offer_id) {
      stmts.push(
        c.env.CONTROL_DB.prepare(
          'UPDATE saas_offers SET redemptions_count = redemptions_count + 1 WHERE id = ? AND (max_redemptions IS NULL OR redemptions_count < max_redemptions)',
        ).bind(pay.offer_id),
      );
    }

    let activatedSummary: Record<string, unknown> = { invoiceId: pay.invoice_id };

    if (pay.inv_kind === 'SUBSCRIPTION' && pay.plan_id) {
      const months = typeof meta.months === 'number' && meta.months >= 1 ? meta.months : 1;
      const newEndsAt = new Date(nowMs + months * 30 * 86_400_000).toISOString();
      stmts.push(
        c.env.CONTROL_DB.prepare(
          `UPDATE subscriptions
           SET plan_id = ?, status = 'ACTIVE', starts_at = ?, ends_at = ?, grace_ends_at = NULL, expiry_note = NULL, updated_at = ?
           WHERE tenant_id = ?`,
        ).bind(pay.plan_id, nowIso, newEndsAt, nowIso, pay.tenant_id),
      );
      activatedSummary = { ...activatedSummary, planId: pay.plan_id, subscriptionStatus: 'ACTIVE', endsAt: newEndsAt };
    } else if (pay.inv_kind === 'SMS_PACK' && typeof meta.payload?.credits === 'number' && meta.payload.credits > 0) {
      const credits = meta.payload.credits;
      const prof = await c.env.CONTROL_DB.prepare(
        'SELECT sms_available FROM tenant_profiles WHERE tenant_id = ?',
      )
        .bind(pay.tenant_id)
        .first<{ sms_available: number }>();
      const newBalance = (prof?.sms_available ?? 0) + credits;
      stmts.push(
        c.env.CONTROL_DB.prepare(
          'UPDATE tenant_profiles SET sms_available = ?, updated_at = ? WHERE tenant_id = ?',
        ).bind(newBalance, nowIso, pay.tenant_id),
        c.env.CONTROL_DB.prepare(
          `INSERT INTO sms_ledger (id, tenant_id, delta_credits, balance_after, kind, reference_id, note, actor_id, created_at)
           VALUES (?, ?, ?, ?, 'PURCHASE', ?, ?, ?, ?)`,
        ).bind(
          generateUlid(),
          pay.tenant_id,
          credits,
          newBalance,
          pay.id,
          `Verified SMS pack payment ${pay.payment_number}`,
          op.id,
          nowIso,
        ),
      );
      activatedSummary = { ...activatedSummary, smsCreditsAdded: credits, smsBalanceAfter: newBalance };
    } else if (pay.inv_kind === 'ADDON' && typeof meta.payload?.featureKey === 'string') {
      const entId = generateUlid();
      stmts.push(
        c.env.CONTROL_DB.prepare(
          `INSERT INTO tenant_entitlements (id, tenant_id, feature_key, source, status, expires_at, granted_by_staff_id, reason, created_at, updated_at)
           VALUES (?, ?, ?, 'PURCHASE', 'ACTIVE', NULL, ?, ?, ?, ?)`,
        ).bind(
          entId,
          pay.tenant_id,
          meta.payload.featureKey,
          op.id,
          `Purchased via ${pay.payment_number}`,
          nowIso,
          nowIso,
        ),
      );
      activatedSummary = { ...activatedSummary, entitlementId: entId, featureKey: meta.payload.featureKey };
    }

    await c.env.CONTROL_DB.batch(stmts);

    await writeSaasAudit(c.env, {
      actorType: 'STAFF',
      actorId: op.id,
      actorName: op.displayName,
      tenantId: pay.tenant_id,
      action: 'PAYMENT_APPROVED_AND_ACTIVATED',
      targetType: 'SAAS_PAYMENT',
      targetId: paymentId,
      details: { paymentNumber: pay.payment_number, ...activatedSummary },
    });

    return c.json({ data: { id: paymentId, status: 'APPROVED', activated: activatedSummary } });
  });

  // ==================== 7. Refunds ====================
  app.get('/api/v1/saas/refunds', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'payments.view');
    const scoped = resolveScopedTenants(op.assignments, 'payments.view');
    const sc = buildScopeClause(scoped, 'r.tenant_id');
    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT r.*, t.business_name, p.payment_number
       FROM saas_refunds r
       JOIN tenants t ON t.id = r.tenant_id
       JOIN saas_payments p ON p.id = r.payment_id
       WHERE ${sc.sql}
       ORDER BY r.created_at DESC LIMIT 100`,
    )
      .bind(...sc.binds)
      .all();
    return c.json({ data: rows.results });
  });

  app.post('/api/v1/saas/refunds', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['paymentId', 'amountMinor', 'method', 'reason']));
    const paymentId = requireUlid(body.paymentId, 'paymentId');
    const pay = await c.env.CONTROL_DB.prepare(
      'SELECT id, invoice_id, tenant_id, amount_minor, status FROM saas_payments WHERE id = ?',
    )
      .bind(paymentId)
      .first<{ id: string; invoice_id: string; tenant_id: string; amount_minor: number; status: string }>();
    if (!pay) throw new DomainError('NOT_FOUND', 'Payment not found', 404);
    assertOperatorPermission(op, 'payments.refund', pay.tenant_id);
    if (pay.status !== 'APPROVED') {
      throw new DomainError('CONFLICT', 'Only APPROVED payments can be refunded', 409);
    }
    const amountMinor = requireSafeInt(body.amountMinor, 'amountMinor', 1, pay.amount_minor);
    const existingRefunds = await c.env.CONTROL_DB.prepare(
      "SELECT COALESCE(SUM(amount_minor), 0) AS total FROM saas_refunds WHERE payment_id = ? AND status != 'REJECTED'",
    )
      .bind(paymentId)
      .first<{ total: number }>();
    const alreadyRefunded = existingRefunds?.total ?? 0;
    if (alreadyRefunded + amountMinor > pay.amount_minor) {
      failValidation(
        `Cumulative refund amount (${alreadyRefunded + amountMinor}) exceeds payment amount (${pay.amount_minor})`,
        'amountMinor',
      );
    }
    const method = requireEnum(body.method, ['BKASH', 'NAGAD', 'ROCKET', 'BANK', 'MANUAL'] as const, 'method');
    const reason = requireNonEmptyString(body.reason, 'reason', 300, 3);

    const id = generateUlid();
    const refundNumber = makeDocNumber('SREF');
    const nowIso = new Date().toISOString();

    await c.env.CONTROL_DB.prepare(
      `INSERT INTO saas_refunds (id, refund_number, payment_id, invoice_id, tenant_id, amount_minor, method, reason, status, requested_by_staff_id, processed_by_staff_id, processed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'REQUESTED', ?, NULL, NULL, ?, ?)`,
    )
      .bind(id, refundNumber, paymentId, pay.invoice_id, pay.tenant_id, amountMinor, method, reason, op.id, nowIso, nowIso)
      .run();

    return c.json({ data: { id, refundNumber, status: 'REQUESTED', amountMinor } }, 201);
  });

  app.post('/api/v1/saas/refunds/:id/process', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const refundId = requireUlid(c.req.param('id'), 'id');
    const ref = await c.env.CONTROL_DB.prepare('SELECT * FROM saas_refunds WHERE id = ?')
      .bind(refundId)
      .first<{ id: string; payment_id: string; invoice_id: string; tenant_id: string; amount_minor: number; status: string }>();
    if (!ref) throw new DomainError('NOT_FOUND', 'Refund not found', 404);
    assertOperatorPermission(op, 'payments.refund', ref.tenant_id);
    if (ref.status !== 'REQUESTED') {
      throw new DomainError('CONFLICT', `Refund already ${ref.status}`, 409);
    }

    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['decision']));
    const decision = requireEnum(body.decision, ['COMPLETE', 'REJECT'] as const, 'decision');
    const nowIso = new Date().toISOString();
    const nextStatus = decision === 'COMPLETE' ? 'COMPLETED' : 'REJECTED';

    if (decision === 'COMPLETE') {
      const pay = await c.env.CONTROL_DB.prepare('SELECT amount_minor FROM saas_payments WHERE id = ?')
        .bind(ref.payment_id)
        .first<{ amount_minor: number }>();
      const completed = await c.env.CONTROL_DB.prepare(
        "SELECT COALESCE(SUM(amount_minor), 0) AS total FROM saas_refunds WHERE payment_id = ? AND status = 'COMPLETED'",
      )
        .bind(ref.payment_id)
        .first<{ total: number }>();
      if (!pay || (completed?.total ?? 0) + ref.amount_minor > pay.amount_minor) {
        throw new DomainError('CONFLICT', 'Completing this refund would exceed the original payment amount', 409);
      }
    }

    const claimed = await c.env.CONTROL_DB.prepare(
      "UPDATE saas_refunds SET status = ?, processed_by_staff_id = ?, processed_at = ?, updated_at = ? WHERE id = ? AND status = 'REQUESTED'",
    )
      .bind(nextStatus, op.id, nowIso, nowIso, refundId)
      .run();
    if (!claimed.meta.changes) {
      throw new DomainError('CONFLICT', 'Refund has already been processed', 409);
    }

    if (decision === 'COMPLETE') {
      await c.env.CONTROL_DB.prepare("UPDATE saas_invoices SET status = 'REFUNDED', updated_at = ? WHERE id = ?")
        .bind(nowIso, ref.invoice_id)
        .run();
    }

    await writeSaasAudit(c.env, {
      actorType: 'STAFF',
      actorId: op.id,
      actorName: op.displayName,
      tenantId: ref.tenant_id,
      action: `REFUND_${nextStatus}`,
      targetType: 'SAAS_REFUND',
      targetId: refundId,
    });

    return c.json({ data: { id: refundId, status: nextStatus } });
  });

  // ==================== 8. SMS Admin & Credit Ledger ====================
  app.get('/api/v1/saas/sms/overview', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'sms.view');
    const scoped = resolveScopedTenants(op.assignments, 'sms.view');
    const sc = buildScopeClause(scoped, 'l.tenant_id');
    const [ledger, senders] = await Promise.all([
      c.env.CONTROL_DB.prepare(
        `SELECT l.*, t.business_name FROM sms_ledger l JOIN tenants t ON t.id = l.tenant_id
         WHERE ${sc.sql} ORDER BY l.created_at DESC LIMIT 100`,
      )
        .bind(...sc.binds)
        .all(),
      c.env.CONTROL_DB.prepare(
        `SELECT r.*, t.business_name FROM sms_sender_requests r JOIN tenants t ON t.id = r.tenant_id
         WHERE ${buildScopeClause(scoped, 'r.tenant_id').sql} ORDER BY r.created_at DESC LIMIT 50`,
      )
        .bind(...sc.binds)
        .all(),
    ]);
    return c.json({ data: { ledger: ledger.results, senderRequests: senders.results } });
  });

  app.post('/api/v1/saas/sms/adjust', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['tenantId', 'deltaCredits', 'kind', 'note']));
    const tenantId = requireUlid(body.tenantId, 'tenantId');
    assertOperatorPermission(op, 'sms.edit', tenantId);
    const deltaCredits = requireSafeInt(body.deltaCredits, 'deltaCredits', -100_000, 100_000);
    if (deltaCredits === 0) failValidation('deltaCredits must be non-zero', 'deltaCredits');
    const kind = requireEnum(body.kind, ['GRANT', 'ADJUSTMENT', 'REFUND'] as const, 'kind');
    const note = requireNonEmptyString(body.note, 'note', 300, 3);

    await ensureTenantProfile(c.env, tenantId);
    const prof = await c.env.CONTROL_DB.prepare(
      'SELECT sms_available FROM tenant_profiles WHERE tenant_id = ?',
    )
      .bind(tenantId)
      .first<{ sms_available: number }>();
    const nextBalance = (prof?.sms_available ?? 0) + deltaCredits;
    if (nextBalance < 0) {
      failValidation('SMS balance cannot drop below zero', 'deltaCredits');
    }

    const id = generateUlid();
    const nowIso = new Date().toISOString();
    await c.env.CONTROL_DB.batch([
      c.env.CONTROL_DB.prepare(
        'UPDATE tenant_profiles SET sms_available = ?, updated_at = ? WHERE tenant_id = ?',
      ).bind(nextBalance, nowIso, tenantId),
      c.env.CONTROL_DB.prepare(
        `INSERT INTO sms_ledger (id, tenant_id, delta_credits, balance_after, kind, reference_id, note, actor_id, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      ).bind(id, tenantId, deltaCredits, nextBalance, kind, note, op.id, nowIso),
    ]);

    await writeSaasAudit(c.env, {
      actorType: 'STAFF',
      actorId: op.id,
      actorName: op.displayName,
      tenantId,
      action: 'SMS_CREDITS_ADJUSTED',
      targetType: 'SMS_LEDGER',
      targetId: id,
      details: { deltaCredits, balanceAfter: nextBalance, kind, note },
    });

    return c.json({ data: { id, tenantId, deltaCredits, balanceAfter: nextBalance } }, 201);
  });

  app.post('/api/v1/saas/sms/sender-requests', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['tenantId', 'senderId']));
    const tenantId = requireUlid(body.tenantId, 'tenantId');
    assertOperatorPermission(op, 'sms.configure', tenantId);
    const senderId = requireNonEmptyString(body.senderId, 'senderId', 11, 3);
    const id = generateUlid();
    const nowIso = new Date().toISOString();
    await c.env.CONTROL_DB.prepare(
      `INSERT INTO sms_sender_requests (id, tenant_id, sender_id, status, reviewed_by_staff_id, note, created_at, updated_at)
       VALUES (?, ?, ?, 'PENDING', NULL, NULL, ?, ?)`,
    )
      .bind(id, tenantId, senderId, nowIso, nowIso)
      .run();
    return c.json({ data: { id, tenantId, senderId, status: 'PENDING' } }, 201);
  });

  app.patch('/api/v1/saas/sms/sender-requests/:id', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const id = requireUlid(c.req.param('id'), 'id');
    const reqRow = await c.env.CONTROL_DB.prepare('SELECT id, tenant_id FROM sms_sender_requests WHERE id = ?')
      .bind(id)
      .first<{ id: string; tenant_id: string }>();
    if (!reqRow) throw new DomainError('NOT_FOUND', 'Sender request not found', 404);
    assertOperatorPermission(op, 'sms.configure', reqRow.tenant_id);
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['status', 'note']));
    const status = requireEnum(body.status, ['APPROVED', 'REJECTED'] as const, 'status');
    const note = optionalString(body.note, 'note', 300);
    const nowIso = new Date().toISOString();
    await c.env.CONTROL_DB.prepare(
      'UPDATE sms_sender_requests SET status = ?, reviewed_by_staff_id = ?, note = ?, updated_at = ? WHERE id = ?',
    )
      .bind(status, op.id, note, nowIso, id)
      .run();
    return c.json({ data: { id, status } });
  });

  return app;
}
