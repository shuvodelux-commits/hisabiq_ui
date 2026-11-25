import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import {
  assertActiveControlSession,
  assertPlanUserCapacity,
  readJsonObject,
  unwrapRpc,
  verifyCallerStepUpPassword,
} from '../http/tenantGuard.ts';
import { DomainError } from '../http/envelope.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import { normalizeBangladeshPhone } from '../auth/jwt.ts';
import { FREE_SAFE_ITERATIONS, hashSecret } from '../auth/pbkdf2.ts';

function resolvePbkdf2Iterations(env: WorkerEnv): number {
  const raw = env.PBKDF2_ITERATIONS;
  if (!raw) return FREE_SAFE_ITERATIONS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 10_000 || parsed > 100_000) {
    return FREE_SAFE_ITERATIONS;
  }
  return parsed;
}

export function createTeamRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  router.get('/api/v1/users', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.listUsers(auth.tid, auth.sub));
    return c.json({ data });
  });

  router.post('/api/v1/users', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const body = await readJsonObject(c.req.raw);

    const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
    const phoneRaw = typeof body.phone === 'string' ? body.phone : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const roleId = typeof body.roleId === 'string' ? body.roleId : '';

    if (body.email !== undefined && body.email !== null && typeof body.email !== 'string') {
      throw new DomainError('VALIDATION_ERROR', 'email must be a string or null', 400, { field: 'email' });
    }
    const emailRaw = typeof body.email === 'string' ? body.email.trim().toLowerCase() : null;

    if (displayName.length < 1 || displayName.length > 120) {
      throw new DomainError('VALIDATION_ERROR', 'displayName must be 1..120 characters', 400, { field: 'displayName' });
    }
    const phone = normalizeBangladeshPhone(phoneRaw);
    if (!phone) {
      throw new DomainError('VALIDATION_ERROR', 'Enter a valid Bangladesh mobile number (01XXXXXXXXX)', 400, {
        field: 'phone',
      });
    }
    if (password.length < 8 || password.length > 200) {
      throw new DomainError('VALIDATION_ERROR', 'Password must be 8..200 characters', 400, { field: 'password' });
    }
    if (!isUlid(roleId)) {
      throw new DomainError('VALIDATION_ERROR', 'roleId must be a valid ULID', 400, { field: 'roleId' });
    }
    if (emailRaw !== null && emailRaw.length > 0) {
      if (emailRaw.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) {
        throw new DomainError('VALIDATION_ERROR', 'Invalid email format', 400, { field: 'email' });
      }
    }
    const email = emailRaw && emailRaw.length > 0 ? emailRaw : null;

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    // 1. Validate caller permission, role existence, and delegation ceiling in TenantDO before writing Control D1
    const precheck = unwrapRpc(await stub.validateAddTenantUser(auth.tid, auth.sub, roleId));

    // 2. Enforce plan active-user limit before creating credentials
    await assertPlanUserCapacity(c.env, auth.tid);

    // 3. Fast pre-check for duplicate phone/username before spending PBKDF2 CPU
    const existingPhone = await c.env.CONTROL_DB.prepare(
      'SELECT id FROM users WHERE phone = ? OR username = ? LIMIT 1',
    )
      .bind(phone, phone)
      .first<{ id: string }>();
    if (existingPhone) {
      throw new DomainError('PHONE_ALREADY_REGISTERED', 'An account with this mobile number already exists', 409, {
        field: 'phone',
      });
    }

    const userId = generateUlid();
    const membershipId = generateUlid();
    const nowIso = new Date().toISOString();
    const passwordHash = await hashSecret(password, { iterations: resolvePbkdf2Iterations(c.env) });

    // 4. Insert Control D1 identity + membership first so UNIQUE(phone/username) races fail cleanly with zero ghost DO rows
    try {
      await c.env.CONTROL_DB.batch([
        c.env.CONTROL_DB.prepare(
          `INSERT INTO users (id, phone, username, display_name, password_hash, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
        ).bind(userId, phone, phone, displayName, passwordHash, nowIso, nowIso),
        c.env.CONTROL_DB.prepare(
          `INSERT INTO memberships (id, user_id, tenant_id, role_code, status, is_default, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'ACTIVE', 1, ?, ?)`,
        ).bind(membershipId, userId, auth.tid, precheck.roleCode, nowIso, nowIso),
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('UNIQUE')) {
        throw new DomainError('PHONE_ALREADY_REGISTERED', 'An account with this mobile number already exists', 409, {
          field: 'phone',
        });
      }
      throw error;
    }

    // 5. Materialize tenant_users in TenantDO; compensate Control D1 rows cleanly if TenantDO rejects
    let added;
    try {
      added = unwrapRpc(
        await stub.addTenantUser(auth.tid, auth.sub, {
          userId,
          username: phone,
          displayName,
          email,
          phone,
          roleId,
        }),
      );
    } catch (error) {
      await c.env.CONTROL_DB.batch([
        c.env.CONTROL_DB.prepare('DELETE FROM memberships WHERE id = ?').bind(membershipId),
        c.env.CONTROL_DB.prepare('DELETE FROM users WHERE id = ?').bind(userId),
      ]).catch(() => undefined);
      throw error;
    }

    return c.json({ data: added.user }, 201);
  });

  router.patch('/api/v1/users/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const targetUserId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);

    const displayName = typeof body.displayName === 'string' ? body.displayName : '';
    const roleId = typeof body.roleId === 'string' ? body.roleId : '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));

    const check = unwrapRpc(await stub.checkUserUpdateTarget(auth.tid, auth.sub, targetUserId, roleId));
    let stepUpVerified = false;
    if (check.roleChanged) {
      await verifyCallerStepUpPassword(c.env, auth.sub, body.confirmPassword);
      stepUpVerified = true;
    }

    const updated = unwrapRpc(
      await stub.updateTenantUser(auth.tid, auth.sub, targetUserId, {
        displayName,
        roleId,
        stepUpVerified,
      }),
    );

    // Note: displayName is strictly tenant-scoped (stored in TenantDO.tenant_users); never mutate global CONTROL_DB.users.display_name.
    if (updated.roleChanged) {
      const nowIso = new Date().toISOString();
      await c.env.CONTROL_DB.batch([
        c.env.CONTROL_DB.prepare(
          'UPDATE memberships SET role_code = ?, updated_at = ? WHERE user_id = ? AND tenant_id = ?',
        ).bind(updated.newRoleCode, nowIso, targetUserId, auth.tid),
        c.env.CONTROL_DB.prepare(
          'UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND tenant_id = ? AND revoked_at IS NULL',
        ).bind(nowIso, targetUserId, auth.tid),
      ]);
    }

    return c.json({ data: updated.user });
  });

  router.post('/api/v1/users/:id/disabled', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const targetUserId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);

    if (typeof body.disabled !== 'boolean') {
      throw new DomainError('VALIDATION_ERROR', 'disabled must be a boolean', 400, { field: 'disabled' });
    }

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    // Verify permission, target existence, delegation hierarchy, and last-owner protection BEFORE step-up password check
    const targetCheck = unwrapRpc(
      await stub.checkUserDisableTarget(auth.tid, auth.sub, targetUserId, body.disabled),
    );

    if (!body.disabled && targetCheck.currentStatus !== 'ACTIVE') {
      await assertPlanUserCapacity(c.env, auth.tid);
    }

    await verifyCallerStepUpPassword(c.env, auth.sub, body.confirmPassword);

    const user = unwrapRpc(
      await stub.setTenantUserDisabled(auth.tid, auth.sub, targetUserId, body.disabled, true),
    );

    const memberStatus = body.disabled ? 'DISABLED' : 'ACTIVE';
    const nowIso = new Date().toISOString();
    const statements = [
      c.env.CONTROL_DB.prepare(
        'UPDATE memberships SET status = ?, updated_at = ? WHERE user_id = ? AND tenant_id = ?',
      ).bind(memberStatus, nowIso, targetUserId, auth.tid),
    ];
    if (body.disabled) {
      statements.push(
        c.env.CONTROL_DB.prepare(
          'UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND tenant_id = ? AND revoked_at IS NULL',
        ).bind(nowIso, targetUserId, auth.tid),
      );
    }
    await c.env.CONTROL_DB.batch(statements);

    return c.json({ data: user });
  });

  router.get('/api/v1/roles', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.listRoles(auth.tid, auth.sub));
    return c.json({ data });
  });

  router.post('/api/v1/roles', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const body = await readJsonObject(c.req.raw);

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(
      await stub.createRole(auth.tid, auth.sub, {
        name: typeof body.name === 'string' ? body.name : '',
        permissions: Array.isArray(body.permissions) ? (body.permissions as string[]) : [],
        cashRefundPerReturnMinor:
          body.cashRefundPerReturnMinor === undefined
            ? undefined
            : (body.cashRefundPerReturnMinor as number | null),
        cashRefundPerDayMinor:
          body.cashRefundPerDayMinor === undefined
            ? undefined
            : (body.cashRefundPerDayMinor as number | null),
      }),
    );
    return c.json({ data }, 201);
  });

  router.patch('/api/v1/roles/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const roleId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(
      await stub.updateRole(auth.tid, auth.sub, roleId, {
        name: body.name === undefined ? undefined : typeof body.name === 'string' ? body.name : '',
        permissions:
          body.permissions === undefined
            ? undefined
            : Array.isArray(body.permissions)
              ? (body.permissions as string[])
              : [],
        cashRefundPerReturnMinor:
          body.cashRefundPerReturnMinor === undefined
            ? undefined
            : (body.cashRefundPerReturnMinor as number | null),
        cashRefundPerDayMinor:
          body.cashRefundPerDayMinor === undefined
            ? undefined
            : (body.cashRefundPerDayMinor as number | null),
      }),
    );
    return c.json({ data });
  });

  return router;
}
