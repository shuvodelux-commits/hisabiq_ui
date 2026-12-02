import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { signAccessToken } from '../auth/jwt.ts';
import { FREE_SAFE_ITERATIONS, hashSecret } from '../auth/pbkdf2.ts';
import { generateUlid } from '../domain/ulid.ts';
import { parseScopeJson, resolveScopedTenants, type StaffRoleId } from '../domain/saasRbac.ts';
import {
  assertExactKeys,
  failValidation,
  optionalString,
  parseLimit,
  requireAssignments,
  requireEmail,
  requireEnum,
  requireNonEmptyString,
  requireSafeInt,
  requireUlid,
} from '../domain/saasValidation.ts';
import { DomainError } from '../http/envelope.ts';
import { requireJwtSecret } from '../http/authMiddleware.ts';
import { readJsonObject } from '../http/tenantGuard.ts';
import {
  assertOperatorPermission,
  requireOperatorAuth,
  type SaasContextVariables,
} from '../http/saasMiddleware.ts';
import { writeDualAudit, writeSaasAudit } from './auditHelper.ts';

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

async function resolveTenantOwnerUserId(env: WorkerEnv, tenantId: string): Promise<{ userId: string; username: string }> {
  const owner = await env.CONTROL_DB.prepare(
    `SELECT m.user_id, u.username
     FROM memberships m JOIN users u ON u.id = m.user_id
     WHERE m.tenant_id = ? AND LOWER(m.role_code) = 'owner' AND m.status = 'ACTIVE'
     ORDER BY m.created_at ASC LIMIT 1`,
  )
    .bind(tenantId)
    .first<{ user_id: string; username: string }>();
  if (!owner) {
    throw new DomainError('NOT_FOUND', 'Target tenant has no active owner account', 404);
  }
  return { userId: owner.user_id, username: owner.username };
}

export function createSaasOpsRoutes(): Hono<{
  Bindings: WorkerEnv;
  Variables: SaasContextVariables;
}> {
  const app = new Hono<{ Bindings: WorkerEnv; Variables: SaasContextVariables }>();

  // ==================== 1. Tickets ====================
  app.get('/api/v1/saas/tickets', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'tickets.view');
    const scoped = resolveScopedTenants(op.assignments, 'tickets.view');
    const sc = buildScopeClause(scoped, 'tk.tenant_id');
    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT tk.*, t.business_name, s.display_name AS assigned_staff_name
       FROM support_tickets tk
       JOIN tenants t ON t.id = tk.tenant_id
       LEFT JOIN platform_staff s ON s.id = tk.assigned_staff_id
       WHERE ${sc.sql}
       ORDER BY tk.updated_at DESC LIMIT 100`,
    )
      .bind(...sc.binds)
      .all();
    return c.json({ data: rows.results });
  });

  app.patch('/api/v1/saas/tickets/:id', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const ticketId = requireUlid(c.req.param('id'), 'id');
    const tk = await c.env.CONTROL_DB.prepare('SELECT id, tenant_id, status FROM support_tickets WHERE id = ?')
      .bind(ticketId)
      .first<{ id: string; tenant_id: string; status: string }>();
    if (!tk) throw new DomainError('NOT_FOUND', 'Ticket not found', 404);

    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['status', 'priority', 'assignedStaffId']));
    if (body.assignedStaffId !== undefined) {
      assertOperatorPermission(op, 'tickets.assign', tk.tenant_id);
    } else {
      assertOperatorPermission(op, 'tickets.edit', tk.tenant_id);
    }

    const nextStatus =
      body.status !== undefined
        ? requireEnum(
            body.status,
            ['OPEN', 'IN_PROGRESS', 'WAITING_CUSTOMER', 'RESOLVED', 'CLOSED'] as const,
            'status',
          )
        : null;
    const nextPriority =
      body.priority !== undefined
        ? requireEnum(body.priority, ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const, 'priority')
        : null;
    const assignedStaffId =
      body.assignedStaffId === undefined
        ? undefined
        : body.assignedStaffId === null
          ? null
          : requireUlid(body.assignedStaffId, 'assignedStaffId');

    const nowIso = new Date().toISOString();
    await c.env.CONTROL_DB.prepare(
      `UPDATE support_tickets
       SET status = COALESCE(?, status),
           priority = COALESCE(?, priority),
           assigned_staff_id = CASE WHEN ? = 1 THEN ? ELSE assigned_staff_id END,
           updated_at = ?
       WHERE id = ?`,
    )
      .bind(
        nextStatus,
        nextPriority,
        assignedStaffId !== undefined ? 1 : 0,
        assignedStaffId ?? null,
        nowIso,
        ticketId,
      )
      .run();

    return c.json({ data: { id: ticketId, updated: true } });
  });

  app.post('/api/v1/saas/tickets/:id/messages', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const ticketId = requireUlid(c.req.param('id'), 'id');
    const tk = await c.env.CONTROL_DB.prepare('SELECT id, tenant_id FROM support_tickets WHERE id = ?')
      .bind(ticketId)
      .first<{ id: string; tenant_id: string }>();
    if (!tk) throw new DomainError('NOT_FOUND', 'Ticket not found', 404);
    assertOperatorPermission(op, 'tickets.edit', tk.tenant_id);

    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['message', 'isInternal']));
    const message = requireNonEmptyString(body.message, 'message', 2000, 1);
    const isInternal = body.isInternal === true ? 1 : 0;

    const msgId = generateUlid();
    const nowIso = new Date().toISOString();
    await c.env.CONTROL_DB.batch([
      c.env.CONTROL_DB.prepare(
        `INSERT INTO ticket_messages (id, ticket_id, sender_type, sender_id, sender_name, body, is_internal, created_at)
         VALUES (?, ?, 'STAFF', ?, ?, ?, ?, ?)`,
      ).bind(msgId, ticketId, op.id, op.displayName, message, isInternal, nowIso),
      c.env.CONTROL_DB.prepare('UPDATE support_tickets SET updated_at = ? WHERE id = ?').bind(nowIso, ticketId),
    ]);

    return c.json({ data: { id: msgId, ticketId, isInternal: Boolean(isInternal), createdAt: nowIso } }, 201);
  });

  // ==================== 2. Support Access Queue & SUPER_ADMIN Override ====================
  app.get('/api/v1/saas/support-access', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'support.access');
    const scoped = resolveScopedTenants(op.assignments, 'support.access');
    const sc = buildScopeClause(scoped, 'r.tenant_id');
    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT r.*, t.business_name, s.display_name AS staff_name, s.staff_code
       FROM support_access_requests r
       JOIN tenants t ON t.id = r.tenant_id
       JOIN platform_staff s ON s.id = r.staff_id
       WHERE ${sc.sql}
       ORDER BY r.created_at DESC LIMIT 100`,
    )
      .bind(...sc.binds)
      .all();
    return c.json({ data: rows.results });
  });

  /**
   * Standard operator requests tenant-consented, time-limited, Read-Only support access.
   * Dual-audited into Control D1 and TenantDO.
   */
  app.post('/api/v1/saas/support-access', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['tenantId', 'ticketId', 'reason', 'ttlMinutes']));
    const tenantId = requireUlid(body.tenantId, 'tenantId');
    assertOperatorPermission(op, 'support.access', tenantId);
    const ticketId = body.ticketId === undefined || body.ticketId === null ? null : requireUlid(body.ticketId, 'ticketId');
    const reason = requireNonEmptyString(body.reason, 'reason', 400, 5);
    const ttlMinutes = body.ttlMinutes === undefined ? 120 : requireSafeInt(body.ttlMinutes, 'ttlMinutes', 5, 480);

    const tenantExists = await c.env.CONTROL_DB.prepare('SELECT id FROM tenants WHERE id = ?')
      .bind(tenantId)
      .first<{ id: string }>();
    if (!tenantExists) throw new DomainError('NOT_FOUND', 'Tenant not found', 404);

    const id = generateUlid();
    const nowIso = new Date().toISOString();
    await c.env.CONTROL_DB.prepare(
      `INSERT INTO support_access_requests (id, tenant_id, ticket_id, staff_id, access_mode, is_super_admin_override, reason, ttl_minutes, status, approved_by_user_id, approved_at, expires_at, revoked_by_id, revoked_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'READ_ONLY', 0, ?, ?, 'PENDING', NULL, NULL, NULL, NULL, NULL, ?, ?)`,
    )
      .bind(id, tenantId, ticketId, op.id, reason, ttlMinutes, nowIso, nowIso)
      .run();

    await writeDualAudit(c.env, {
      actorType: 'STAFF',
      actorId: op.id,
      actorName: op.displayName,
      tenantId,
      action: 'SUPPORT_ACCESS_REQUESTED',
      targetType: 'SUPPORT_ACCESS',
      targetId: id,
      details: { ticketId, reason, ttlMinutes, accessMode: 'READ_ONLY' },
    });

    return c.json({ data: { id, tenantId, accessMode: 'READ_ONLY', status: 'PENDING', ttlMinutes } }, 201);
  });

  /**
   * Mints a short-lived Read-Only ERP access token for an owner-APPROVED support request.
   */
  app.post('/api/v1/saas/support-access/:id/mint-token', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const reqId = requireUlid(c.req.param('id'), 'id');
    const grant = await c.env.CONTROL_DB.prepare(
      `SELECT id, tenant_id, staff_id, access_mode, is_super_admin_override, status, expires_at
       FROM support_access_requests WHERE id = ?`,
    )
      .bind(reqId)
      .first<{
        id: string;
        tenant_id: string;
        staff_id: string;
        access_mode: 'READ_ONLY' | 'READ_WRITE';
        is_super_admin_override: number;
        status: string;
        expires_at: string | null;
      }>();

    if (!grant) throw new DomainError('NOT_FOUND', 'Support access request not found', 404);
    assertOperatorPermission(op, 'support.access', grant.tenant_id);
    if (grant.staff_id !== op.id) {
      throw new DomainError('FORBIDDEN', 'Only the requesting operator can mint a token for this support grant', 403);
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    if (grant.status !== 'APPROVED' || !grant.expires_at || grant.expires_at <= nowIso) {
      throw new DomainError('FORBIDDEN', 'Support access request is not actively approved', 403);
    }

    const remainingSec = Math.max(60, Math.min(900, Math.floor((Date.parse(grant.expires_at) - nowMs) / 1000)));
    const owner = await resolveTenantOwnerUserId(c.env, grant.tenant_id);
    const token = await signAccessToken(
      {
        sub: owner.userId,
        tid: grant.tenant_id,
        sid: grant.id,
        usr: `${op.staffCode}:${op.displayName}`,
        role: 'owner',
        sup: {
          gid: grant.id,
          mode: grant.access_mode,
          staffId: op.id,
          override: grant.is_super_admin_override === 1,
        },
      },
      requireJwtSecret(c.env),
      remainingSec,
    );

    await writeDualAudit(c.env, {
      actorType: 'STAFF',
      actorId: op.id,
      actorName: op.displayName,
      tenantId: grant.tenant_id,
      action: 'SUPPORT_SESSION_STARTED',
      targetType: 'SUPPORT_ACCESS',
      targetId: grant.id,
      details: { mode: grant.access_mode, expiresIn: remainingSec },
    });

    return c.json({
      data: {
        accessToken: token,
        tenantId: grant.tenant_id,
        mode: grant.access_mode,
        expiresIn: remainingSec,
        grantId: grant.id,
      },
    });
  });

  /**
   * SUPER_ADMIN-only direct override (Read-Only or Read-Write) without waiting for owner consent.
   * Strictly rejected (403) for all non-SUPER_ADMIN operators. Dual-audited immediately.
   */
  app.post('/api/v1/saas/support-access/super-admin-override', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    if (!op.isSuperAdmin) {
      throw new DomainError('FORBIDDEN', 'Only SUPER_ADMIN can invoke direct tenant override access', 403);
    }

    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['tenantId', 'mode', 'reason', 'ttlMinutes']));
    const tenantId = requireUlid(body.tenantId, 'tenantId');
    const mode = requireEnum(body.mode, ['READ_ONLY', 'READ_WRITE'] as const, 'mode');
    const reason = requireNonEmptyString(body.reason, 'reason', 400, 5);
    const ttlMinutes = body.ttlMinutes === undefined ? 60 : requireSafeInt(body.ttlMinutes, 'ttlMinutes', 5, 240);

    const owner = await resolveTenantOwnerUserId(c.env, tenantId);
    const grantId = generateUlid();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMinutes * 60_000).toISOString();

    await c.env.CONTROL_DB.prepare(
      `INSERT INTO support_access_requests (id, tenant_id, ticket_id, staff_id, access_mode, is_super_admin_override, reason, ttl_minutes, status, approved_by_user_id, approved_at, expires_at, revoked_by_id, revoked_at, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, 1, ?, ?, 'APPROVED', NULL, ?, ?, NULL, NULL, ?, ?)`,
    )
      .bind(grantId, tenantId, op.id, mode, reason, ttlMinutes, nowIso, expiresAt, nowIso, nowIso)
      .run();

    const ttlSec = Math.min(900, ttlMinutes * 60);
    const accessToken = await signAccessToken(
      {
        sub: owner.userId,
        tid: tenantId,
        sid: grantId,
        usr: `${op.staffCode}:${op.displayName}`,
        role: 'owner',
        sup: {
          gid: grantId,
          mode,
          staffId: op.id,
          override: true,
        },
      },
      requireJwtSecret(c.env),
      ttlSec,
    );

    await writeDualAudit(c.env, {
      actorType: 'STAFF',
      actorId: op.id,
      actorName: op.displayName,
      tenantId,
      action: 'SUPER_ADMIN_OVERRIDE_STARTED',
      targetType: 'SUPPORT_ACCESS',
      targetId: grantId,
      details: { mode, reason, expiresAt },
    });

    return c.json(
      {
        data: {
          grantId,
          tenantId,
          mode,
          override: true,
          accessToken,
          expiresIn: ttlSec,
          expiresAt,
        },
      },
      201,
    );
  });

  app.post('/api/v1/saas/support-access/:id/revoke', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const reqId = requireUlid(c.req.param('id'), 'id');
    const grant = await c.env.CONTROL_DB.prepare('SELECT id, tenant_id, status FROM support_access_requests WHERE id = ?')
      .bind(reqId)
      .first<{ id: string; tenant_id: string; status: string }>();
    if (!grant) throw new DomainError('NOT_FOUND', 'Support access grant not found', 404);
    assertOperatorPermission(op, 'support.access', grant.tenant_id);

    const nowIso = new Date().toISOString();
    await c.env.CONTROL_DB.prepare(
      "UPDATE support_access_requests SET status = 'REVOKED', revoked_by_id = ?, revoked_at = ?, updated_at = ? WHERE id = ?",
    )
      .bind(op.id, nowIso, nowIso, reqId)
      .run();

    await writeDualAudit(c.env, {
      actorType: 'STAFF',
      actorId: op.id,
      actorName: op.displayName,
      tenantId: grant.tenant_id,
      action: 'SUPPORT_ACCESS_REVOKED_BY_STAFF',
      targetType: 'SUPPORT_ACCESS',
      targetId: reqId,
    });

    return c.json({ data: { id: reqId, status: 'REVOKED' } });
  });

  // ==================== 3. Services ====================
  app.get('/api/v1/saas/services', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'services.view');
    const scoped = resolveScopedTenants(op.assignments, 'services.view');
    const sc = buildScopeClause(scoped, 'sr.tenant_id');
    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT sr.*, t.business_name FROM service_requests sr JOIN tenants t ON t.id = sr.tenant_id
       WHERE ${sc.sql} ORDER BY sr.created_at DESC LIMIT 100`,
    )
      .bind(...sc.binds)
      .all();
    return c.json({ data: rows.results });
  });

  app.post('/api/v1/saas/services', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['tenantId', 'serviceType', 'title', 'notes', 'scheduledAt']));
    const tenantId = requireUlid(body.tenantId, 'tenantId');
    assertOperatorPermission(op, 'services.edit', tenantId);
    const serviceType = requireNonEmptyString(body.serviceType, 'serviceType', 60, 2);
    const title = requireNonEmptyString(body.title, 'title', 160, 2);
    const notes = optionalString(body.notes, 'notes', 500);
    const scheduledAt = optionalString(body.scheduledAt, 'scheduledAt', 40);

    const id = generateUlid();
    const nowIso = new Date().toISOString();
    await c.env.CONTROL_DB.prepare(
      `INSERT INTO service_requests (id, tenant_id, service_type, title, notes, status, assigned_staff_id, scheduled_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'REQUESTED', ?, ?, ?, ?)`,
    )
      .bind(id, tenantId, serviceType, title, notes, op.id, scheduledAt, nowIso, nowIso)
      .run();
    return c.json({ data: { id, tenantId, serviceType, title, status: 'REQUESTED' } }, 201);
  });

  app.patch('/api/v1/saas/services/:id', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const id = requireUlid(c.req.param('id'), 'id');
    const row = await c.env.CONTROL_DB.prepare('SELECT id, tenant_id FROM service_requests WHERE id = ?')
      .bind(id)
      .first<{ id: string; tenant_id: string }>();
    if (!row) throw new DomainError('NOT_FOUND', 'Service request not found', 404);
    assertOperatorPermission(op, 'services.edit', row.tenant_id);
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['status', 'notes']));
    const status = requireEnum(
      body.status,
      ['REQUESTED', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'] as const,
      'status',
    );
    const notes = body.notes !== undefined ? optionalString(body.notes, 'notes', 500) : undefined;
    const nowIso = new Date().toISOString();
    await c.env.CONTROL_DB.prepare(
      'UPDATE service_requests SET status = ?, notes = CASE WHEN ? = 1 THEN ? ELSE notes END, updated_at = ? WHERE id = ?',
    )
      .bind(status, notes !== undefined ? 1 : 0, notes ?? null, nowIso, id)
      .run();
    return c.json({ data: { id, status } });
  });

  // ==================== 4. Knowledge Base ====================
  app.get('/api/v1/saas/kb', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'kb.view');
    const rows = await c.env.CONTROL_DB.prepare(
      'SELECT * FROM knowledge_articles ORDER BY updated_at DESC LIMIT 100',
    ).all();
    return c.json({ data: rows.results });
  });

  app.post('/api/v1/saas/kb', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'kb.edit', null);
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['slug', 'title', 'titleBn', 'category', 'body', 'bodyBn', 'published']));
    const slug = requireNonEmptyString(body.slug, 'slug', 80, 2).toLowerCase();
    const title = requireNonEmptyString(body.title, 'title', 160, 2);
    const titleBn = optionalString(body.titleBn, 'titleBn', 160);
    const category = requireNonEmptyString(body.category, 'category', 60, 2);
    const content = requireNonEmptyString(body.body, 'body', 10_000, 5);
    const bodyBn = optionalString(body.bodyBn, 'bodyBn', 10_000);
    const published = body.published === true ? 1 : 0;
    const id = generateUlid();
    const nowIso = new Date().toISOString();
    try {
      await c.env.CONTROL_DB.prepare(
        `INSERT INTO knowledge_articles (id, slug, title, title_bn, category, body, body_bn, published, author_staff_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(id, slug, title, titleBn, category, content, bodyBn, published, op.id, nowIso, nowIso)
        .run();
    } catch {
      throw new DomainError('CONFLICT', `Article slug "${slug}" already exists`, 409);
    }
    return c.json({ data: { id, slug, title, published: Boolean(published) } }, 201);
  });

  // ==================== 5. Announcements (Global Only) ====================
  app.get('/api/v1/saas/announcements', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'announcements.view', null);
    const rows = await c.env.CONTROL_DB.prepare(
      'SELECT * FROM platform_announcements ORDER BY created_at DESC LIMIT 100',
    ).all();
    return c.json({ data: rows.results });
  });

  app.post('/api/v1/saas/announcements', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'announcements.edit', null);
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['title', 'titleBn', 'body', 'bodyBn', 'severity', 'targetPlanCode', 'published']));
    const title = requireNonEmptyString(body.title, 'title', 160, 2);
    const titleBn = optionalString(body.titleBn, 'titleBn', 160);
    const content = requireNonEmptyString(body.body, 'body', 2000, 3);
    const bodyBn = optionalString(body.bodyBn, 'bodyBn', 2000);
    const severity =
      body.severity === undefined
        ? 'INFO'
        : requireEnum(body.severity, ['INFO', 'WARNING', 'CRITICAL'] as const, 'severity');
    const targetPlanCode = optionalString(body.targetPlanCode, 'targetPlanCode', 40);
    const published = body.published === true ? 1 : 0;
    const id = generateUlid();
    const nowIso = new Date().toISOString();

    await c.env.CONTROL_DB.prepare(
      `INSERT INTO platform_announcements (id, title, title_bn, body, body_bn, severity, target_plan_code, published, starts_at, ends_at, author_staff_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
    )
      .bind(id, title, titleBn, content, bodyBn, severity, targetPlanCode, published, op.id, nowIso, nowIso)
      .run();
    return c.json({ data: { id, title, severity, published: Boolean(published) } }, 201);
  });

  // ==================== 6. Data Requests ====================
  app.get('/api/v1/saas/data-requests', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'data.view');
    const scoped = resolveScopedTenants(op.assignments, 'data.view');
    const sc = buildScopeClause(scoped, 'd.tenant_id');
    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT d.*, t.business_name FROM data_requests d JOIN tenants t ON t.id = d.tenant_id
       WHERE ${sc.sql} ORDER BY d.created_at DESC LIMIT 100`,
    )
      .bind(...sc.binds)
      .all();
    return c.json({ data: rows.results });
  });

  app.post('/api/v1/saas/data-requests', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['tenantId', 'kind', 'requestedBy', 'note']));
    const tenantId = requireUlid(body.tenantId, 'tenantId');
    assertOperatorPermission(op, 'data.manage', tenantId);
    const kind = requireEnum(body.kind, ['EXPORT', 'DELETE', 'RECTIFY'] as const, 'kind');
    const requestedBy = requireNonEmptyString(body.requestedBy, 'requestedBy', 120, 2);
    const note = optionalString(body.note, 'note', 400);
    const id = generateUlid();
    const nowIso = new Date().toISOString();
    await c.env.CONTROL_DB.prepare(
      `INSERT INTO data_requests (id, tenant_id, kind, status, requested_by, handled_by_staff_id, note, created_at, updated_at)
       VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)`,
    )
      .bind(id, tenantId, kind, requestedBy, op.id, note, nowIso, nowIso)
      .run();
    return c.json({ data: { id, tenantId, kind, status: 'PENDING' } }, 201);
  });

  app.patch('/api/v1/saas/data-requests/:id', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    const id = requireUlid(c.req.param('id'), 'id');
    const row = await c.env.CONTROL_DB.prepare('SELECT id, tenant_id FROM data_requests WHERE id = ?')
      .bind(id)
      .first<{ id: string; tenant_id: string }>();
    if (!row) throw new DomainError('NOT_FOUND', 'Data request not found', 404);
    assertOperatorPermission(op, 'data.manage', row.tenant_id);
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['status', 'note']));
    const status = requireEnum(body.status, ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'REJECTED'] as const, 'status');
    const note = body.note !== undefined ? optionalString(body.note, 'note', 400) : undefined;
    const nowIso = new Date().toISOString();
    await c.env.CONTROL_DB.prepare(
      'UPDATE data_requests SET status = ?, handled_by_staff_id = ?, note = CASE WHEN ? = 1 THEN ? ELSE note END, updated_at = ? WHERE id = ?',
    )
      .bind(status, op.id, note !== undefined ? 1 : 0, note ?? null, nowIso, id)
      .run();
    return c.json({ data: { id, status } });
  });

  // ==================== 7. Platform Team (Global Only + Last SUPER_ADMIN Guard) ====================
  app.get('/api/v1/saas/team', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'team.view', null);
    const staffRows = await c.env.CONTROL_DB.prepare(
      `SELECT id, staff_code, email, phone, display_name, status, last_active_at, created_at
       FROM platform_staff ORDER BY created_at ASC`,
    ).all<{
      id: string;
      staff_code: string;
      email: string;
      phone: string;
      display_name: string;
      status: string;
      last_active_at: string | null;
      created_at: string;
    }>();
    const assignRows = await c.env.CONTROL_DB.prepare(
      'SELECT staff_id, role_id, scope_json FROM platform_staff_assignments',
    ).all<{ staff_id: string; role_id: StaffRoleId; scope_json: string }>();

    const byStaff = new Map<string, Array<{ roleId: StaffRoleId; scope: 'ALL' | string[] }>>();
    for (const a of assignRows.results) {
      const list = byStaff.get(a.staff_id) ?? [];
      list.push({ roleId: a.role_id, scope: parseScopeJson(a.scope_json) });
      byStaff.set(a.staff_id, list);
    }

    return c.json({
      data: staffRows.results.map((s) => ({
        id: s.id,
        staffCode: s.staff_code,
        email: s.email,
        phone: s.phone,
        displayName: s.display_name,
        status: s.status,
        lastActiveAt: s.last_active_at,
        assignments: byStaff.get(s.id) ?? [],
      })),
    });
  });

  app.post('/api/v1/saas/team', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'team.edit', null);
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['displayName', 'email', 'phone', 'password', 'staffCode', 'assignments']));
    const displayName = requireNonEmptyString(body.displayName, 'displayName', 120, 2);
    const email = requireEmail(body.email, 'email');
    const phone = requireNonEmptyString(body.phone, 'phone', 24, 6);
    const password = requireNonEmptyString(body.password, 'password', 200, 10);
    const staffCode = requireNonEmptyString(body.staffCode, 'staffCode', 32, 2);
    const assignments = requireAssignments(body.assignments);

    if (assignments.some((a) => a.roleId === 'SUPER_ADMIN') && !op.isSuperAdmin) {
      throw new DomainError('FORBIDDEN', 'Only SUPER_ADMIN can assign SUPER_ADMIN role', 403);
    }

    const parsedIter = Number(c.env.PBKDF2_ITERATIONS);
    const iterations =
      Number.isSafeInteger(parsedIter) && parsedIter >= 10_000 && parsedIter <= 100_000
        ? parsedIter
        : FREE_SAFE_ITERATIONS;
    const passwordHash = await hashSecret(password, { iterations });
    const staffId = generateUlid();
    const nowIso = new Date().toISOString();

    const stmts: D1PreparedStatement[] = [
      c.env.CONTROL_DB.prepare(
        `INSERT INTO platform_staff (id, staff_code, email, phone, display_name, password_hash, status, last_active_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', NULL, ?, ?)`,
      ).bind(staffId, staffCode, email, phone, displayName, passwordHash, nowIso, nowIso),
      ...assignments.map((a) =>
        c.env.CONTROL_DB.prepare(
          `INSERT INTO platform_staff_assignments (id, staff_id, role_id, scope_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).bind(generateUlid(), staffId, a.roleId, a.scope === 'ALL' ? 'ALL' : JSON.stringify(a.scope), nowIso),
      ),
    ];

    try {
      await c.env.CONTROL_DB.batch(stmts);
    } catch {
      throw new DomainError('CONFLICT', 'Operator email or staff code already exists', 409);
    }

    await writeSaasAudit(c.env, {
      actorType: 'STAFF',
      actorId: op.id,
      actorName: op.displayName,
      action: 'PLATFORM_STAFF_CREATED',
      targetType: 'PLATFORM_STAFF',
      targetId: staffId,
      details: { email, staffCode, assignments },
    });

    return c.json({ data: { id: staffId, staffCode, email, displayName, status: 'ACTIVE', assignments } }, 201);
  });

  app.patch('/api/v1/saas/team/:id', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'team.edit', null);
    const staffId = requireUlid(c.req.param('id'), 'id');
    const target = await c.env.CONTROL_DB.prepare('SELECT id, status FROM platform_staff WHERE id = ?')
      .bind(staffId)
      .first<{ id: string; status: string }>();
    if (!target) throw new DomainError('NOT_FOUND', 'Operator not found', 404);

    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['status', 'assignments']));
    const nextStatus =
      body.status !== undefined ? requireEnum(body.status, ['ACTIVE', 'DISABLED'] as const, 'status') : undefined;
    const nextAssignments = body.assignments !== undefined ? requireAssignments(body.assignments) : undefined;
    if (nextAssignments?.some((a) => a.roleId === 'SUPER_ADMIN') && !op.isSuperAdmin) {
      throw new DomainError('FORBIDDEN', 'Only SUPER_ADMIN can assign SUPER_ADMIN role', 403);
    }

    if (nextStatus === 'DISABLED' && staffId === op.id) {
      failValidation('You cannot disable your own operator account', 'status');
    }

    // Last active SUPER_ADMIN guard
    const targetIsSuper = await c.env.CONTROL_DB.prepare(
      `SELECT 1 AS ok FROM platform_staff_assignments WHERE staff_id = ? AND role_id = 'SUPER_ADMIN' AND scope_json = 'ALL' LIMIT 1`,
    )
      .bind(staffId)
      .first<{ ok: number }>();

    const removesSuper =
      Boolean(targetIsSuper) &&
      (nextStatus === 'DISABLED' ||
        (nextAssignments !== undefined && !nextAssignments.some((a) => a.roleId === 'SUPER_ADMIN' && a.scope === 'ALL')));

    if (removesSuper) {
      const otherSupers = await c.env.CONTROL_DB.prepare(
        `SELECT COUNT(DISTINCT s.id) AS c
         FROM platform_staff s
         JOIN platform_staff_assignments a ON a.staff_id = s.id
         WHERE s.status = 'ACTIVE' AND s.id != ? AND a.role_id = 'SUPER_ADMIN' AND a.scope_json = 'ALL'`,
      )
        .bind(staffId)
        .first<{ c: number }>();
      if ((otherSupers?.c ?? 0) < 1) {
        throw new DomainError('LAST_SUPER_ADMIN', 'Cannot remove or disable the last active SUPER_ADMIN', 409);
      }
    }

    const nowIso = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [];
    if (nextStatus !== undefined) {
      stmts.push(
        c.env.CONTROL_DB.prepare('UPDATE platform_staff SET status = ?, updated_at = ? WHERE id = ?').bind(
          nextStatus,
          nowIso,
          staffId,
        ),
      );
      if (nextStatus === 'DISABLED') {
        stmts.push(
          c.env.CONTROL_DB.prepare(
            'UPDATE platform_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE staff_id = ?',
          ).bind(nowIso, staffId),
        );
      }
    }
    if (nextAssignments !== undefined) {
      stmts.push(
        c.env.CONTROL_DB.prepare('DELETE FROM platform_staff_assignments WHERE staff_id = ?').bind(staffId),
        ...nextAssignments.map((a) =>
          c.env.CONTROL_DB.prepare(
            `INSERT INTO platform_staff_assignments (id, staff_id, role_id, scope_json, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          ).bind(generateUlid(), staffId, a.roleId, a.scope === 'ALL' ? 'ALL' : JSON.stringify(a.scope), nowIso),
        ),
      );
    }
    if (stmts.length > 0) await c.env.CONTROL_DB.batch(stmts);

    await writeSaasAudit(c.env, {
      actorType: 'STAFF',
      actorId: op.id,
      actorName: op.displayName,
      action: 'PLATFORM_STAFF_UPDATED',
      targetType: 'PLATFORM_STAFF',
      targetId: staffId,
      details: { nextStatus, assignmentsCount: nextAssignments?.length },
    });

    return c.json({ data: { id: staffId, updated: true } });
  });

  // ==================== 8. Platform Settings (Global Only) ====================
  app.get('/api/v1/saas/settings', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'settings.view', null);
    const rows = await c.env.CONTROL_DB.prepare('SELECT key, value_json, updated_at FROM platform_settings').all<{
      key: string;
      value_json: string;
      updated_at: string;
    }>();
    const out: Record<string, unknown> = {};
    for (const r of rows.results) {
      out[r.key] = JSON.parse(r.value_json);
    }
    return c.json({ data: out });
  });

  app.patch('/api/v1/saas/settings', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'settings.edit', null);
    const body = await readJsonObject(c.req.raw);
    assertExactKeys(body, new Set(['key', 'value']));
    const key = requireNonEmptyString(body.key, 'key', 60, 2);
    const nowIso = new Date().toISOString();
    await c.env.CONTROL_DB.prepare(
      `INSERT INTO platform_settings (key, value_json, updated_by_staff_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_by_staff_id = excluded.updated_by_staff_id, updated_at = excluded.updated_at`,
    )
      .bind(key, JSON.stringify(body.value), op.id, nowIso)
      .run();
    await writeSaasAudit(c.env, {
      actorType: 'STAFF',
      actorId: op.id,
      actorName: op.displayName,
      action: 'PLATFORM_SETTING_UPDATED',
      targetType: 'PLATFORM_SETTING',
      targetId: key,
    });
    return c.json({ data: { key, value: body.value } });
  });

  // ==================== 9. Platform Reports (Global Only) ====================
  app.get('/api/v1/saas/reports/summary', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'reports.view', null);

    const [tenantsByStatus, paidRevenue, refundedTotal, pendingPayments] = await Promise.all([
      c.env.CONTROL_DB.prepare(
        'SELECT status, COUNT(*) AS count FROM subscriptions GROUP BY status',
      ).all<{ status: string; count: number }>(),
      c.env.CONTROL_DB.prepare(
        "SELECT COALESCE(SUM(amount_minor), 0) AS total FROM saas_payments WHERE status = 'APPROVED'",
      ).first<{ total: number }>(),
      c.env.CONTROL_DB.prepare(
        "SELECT COALESCE(SUM(amount_minor), 0) AS total FROM saas_refunds WHERE status = 'COMPLETED'",
      ).first<{ total: number }>(),
      c.env.CONTROL_DB.prepare(
        "SELECT COUNT(*) AS c, COALESCE(SUM(amount_minor), 0) AS total FROM saas_payments WHERE status = 'VERIFICATION_PENDING'",
      ).first<{ c: number; total: number }>(),
    ]);

    return c.json({
      data: {
        subscriptionsByStatus: tenantsByStatus.results,
        grossCollectedMinor: paidRevenue?.total ?? 0,
        refundedMinor: refundedTotal?.total ?? 0,
        netRevenueMinor: (paidRevenue?.total ?? 0) - (refundedTotal?.total ?? 0),
        pendingVerificationCount: pendingPayments?.c ?? 0,
        pendingVerificationMinor: pendingPayments?.total ?? 0,
      },
    });
  });

  // ==================== 10. Audit Log ====================
  app.get('/api/v1/saas/audit', requireOperatorAuth, async (c) => {
    const op = c.get('operator');
    assertOperatorPermission(op, 'audit.view');
    const scoped = resolveScopedTenants(op.assignments, 'audit.view');
    const limit = parseLimit(c.req.query('limit'), 50, 100);
    const tenantFilter = c.req.query('tenantId')?.trim();

    if (tenantFilter) {
      const tid = requireUlid(tenantFilter, 'tenantId');
      assertOperatorPermission(op, 'audit.view', tid);
      const rows = await c.env.CONTROL_DB.prepare(
        'SELECT * FROM saas_audit_log WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?',
      )
        .bind(tid, limit)
        .all();
      return c.json({ data: rows.results });
    }

    const sc = buildScopeClause(scoped, 'tenant_id');
    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT * FROM saas_audit_log WHERE ${sc.sql} ORDER BY created_at DESC LIMIT ?`,
    )
      .bind(...sc.binds, limit)
      .all();
    return c.json({ data: rows.results });
  });

  return app;
}
