import type { WorkerEnv } from '../env.ts';
import type { AccessTokenClaims } from '../auth/jwt.ts';
import { verifySecret } from '../auth/pbkdf2.ts';
import { DomainError, type RpcResult } from './envelope.ts';

const STEPUP_MAX_FAILED = 5;
const STEPUP_LOCKOUT_MS = 15 * 60 * 1000;
const DEFAULT_MAX_JSON_BYTES = 64 * 1024;

export function unwrapRpc<T>(result: RpcResult<T>): T {
  if (result.ok) return result.data;
  throw new DomainError(
    result.error.code,
    result.error.message,
    result.error.status,
    result.error.details,
  );
}

/**
 * Reads and parses a JSON object request body with a strict byte-size ceiling
 * to protect Workers isolates against unbounded memory exhaustion.
 */
export async function readJsonObject(
  request: Request,
  maxBytes = DEFAULT_MAX_JSON_BYTES,
): Promise<Record<string, unknown>> {
  const declaredLength = request.headers.get('content-length');
  if (declaredLength !== null) {
    const numeric = Number(declaredLength);
    if (Number.isFinite(numeric) && numeric > maxBytes) {
      throw new DomainError('PAYLOAD_TOO_LARGE', 'Request payload exceeds maximum allowed size', 413);
    }
  }

  let rawText: string;
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new DomainError('PAYLOAD_TOO_LARGE', 'Request payload exceeds maximum allowed size', 413);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    rawText = new TextDecoder().decode(merged);
  } else {
    rawText = await request.text();
    if (new TextEncoder().encode(rawText).byteLength > maxBytes) {
      throw new DomainError('PAYLOAD_TOO_LARGE', 'Request payload exceeds maximum allowed size', 413);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new DomainError('VALIDATION_ERROR', 'Request body must be valid JSON', 400);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new DomainError('VALIDATION_ERROR', 'Request body must be a JSON object', 400);
  }
  return parsed as Record<string, unknown>;
}

export interface ActiveControlSessionOptions {
  /** Whether the current HTTP request mutates ERP state (POST/PUT/PATCH/DELETE). */
  isWrite?: boolean;
  /** Allow writes when subscription is EXPIRED (used by /api/v1/tenant-portal/* renewal & support routes). */
  allowExpiredWrite?: boolean;
}

/**
 * Verifies against Control D1 that the JWT's user (or audited SaaS support/override grant),
 * tenant, membership, AND subscription lifecycle allow the requested operation.
 *
 * Subscription lifecycle (Phase 8A-1 / MOD-021):
 * - ACTIVE / TRIAL / GRACE / PAST_DUE: full ERP access
 * - EXPIRED: automatic read-only mode (GET/HEAD & tenant-portal writes allowed; ERP writes -> 402 SUBSCRIPTION_EXPIRED)
 * - SUSPENDED / CANCELLED (or tenant status !== ACTIVE): full lockout -> 403 TENANT_SUSPENDED / SUBSCRIPTION_INACTIVE
 *
 * Support Access Tokens (`claims.sup`):
 * - Standard operator grant (`mode === 'READ_ONLY'`): strictly read-only (writes -> 403 SUPPORT_READ_ONLY);
 *   verified live against `support_access_requests` (APPROVED & unexpired) and active `platform_staff`.
 * - `SUPER_ADMIN` override (`override === true`): verified live against active `platform_staff` with
 *   `SUPER_ADMIN` (`ALL` scope) and active grant row; permitted in READ_ONLY or READ_WRITE mode.
 */
export async function assertActiveControlSession(
  env: WorkerEnv,
  claims: AccessTokenClaims,
  options: ActiveControlSessionOptions = {},
): Promise<void> {
  const isWrite = Boolean(options.isWrite);
  const nowIso = new Date().toISOString();

  if (claims.sup) {
    if (isWrite && claims.sup.mode === 'READ_ONLY') {
      throw new DomainError(
        'SUPPORT_READ_ONLY',
        'Support access session is strictly read-only',
        403,
      );
    }

    const grant = await env.CONTROL_DB.prepare(
      `SELECT r.status AS grant_status,
              r.expires_at AS grant_expires_at,
              r.access_mode AS grant_mode,
              r.is_super_admin_override AS is_override,
              r.tenant_id AS grant_tenant_id,
              r.staff_id AS grant_staff_id,
              s.status AS staff_status,
              t.status AS tenant_status
       FROM support_access_requests r
       JOIN platform_staff s ON s.id = r.staff_id
       JOIN tenants t ON t.id = r.tenant_id
       WHERE r.id = ?`,
    )
      .bind(claims.sup.gid)
      .first<{
        grant_status: string;
        grant_expires_at: string | null;
        grant_mode: string;
        is_override: number;
        grant_tenant_id: string;
        grant_staff_id: string;
        staff_status: string;
        tenant_status: string;
      }>();

    if (
      !grant ||
      grant.grant_status !== 'APPROVED' ||
      grant.staff_status !== 'ACTIVE' ||
      grant.grant_tenant_id !== claims.tid ||
      grant.grant_staff_id !== claims.sup.staffId ||
      (grant.grant_expires_at !== null && grant.grant_expires_at <= nowIso)
    ) {
      throw new DomainError('FORBIDDEN', 'Support access grant is inactive, revoked, or expired', 403);
    }
    if (grant.grant_mode === 'READ_ONLY' && isWrite) {
      throw new DomainError('SUPPORT_READ_ONLY', 'Support access session is strictly read-only', 403);
    }
    if (claims.sup.override) {
      if (grant.is_override !== 1) {
        throw new DomainError('FORBIDDEN', 'Invalid super-admin override grant', 403);
      }
      const superRole = await env.CONTROL_DB.prepare(
        `SELECT 1 AS ok FROM platform_staff_assignments
         WHERE staff_id = ? AND role_id = 'SUPER_ADMIN' AND scope_json = 'ALL' LIMIT 1`,
      )
        .bind(claims.sup.staffId)
        .first<{ ok: number }>();
      if (!superRole) {
        throw new DomainError('FORBIDDEN', 'Super-admin override requires active SUPER_ADMIN role', 403);
      }
    } else if (grant.tenant_status !== 'ACTIVE') {
      throw new DomainError('TENANT_SUSPENDED', 'Business account is suspended', 403);
    }
    return;
  }

  const row = await env.CONTROL_DB.prepare(
    `SELECT u.status AS user_status,
            t.status AS tenant_status,
            m.status AS member_status,
            s.status AS sub_status,
            s.ends_at AS sub_ends_at,
            s.grace_ends_at AS sub_grace_ends_at
     FROM memberships m
     JOIN users u ON u.id = m.user_id
     JOIN tenants t ON t.id = m.tenant_id
     LEFT JOIN subscriptions s ON s.tenant_id = t.id
     WHERE m.user_id = ? AND m.tenant_id = ?`,
  )
    .bind(claims.sub, claims.tid)
    .first<{
      user_status: string;
      tenant_status: string;
      member_status: string;
      sub_status: string | null;
      sub_ends_at: string | null;
      sub_grace_ends_at: string | null;
    }>();

  if (!row || row.user_status !== 'ACTIVE' || row.member_status !== 'ACTIVE') {
    throw new DomainError('FORBIDDEN', 'Account or business membership is not active', 403);
  }
  if (row.tenant_status !== 'ACTIVE') {
    throw new DomainError('TENANT_SUSPENDED', 'Business account is suspended or archived', 403);
  }
  if (row.sub_status === 'SUSPENDED' || row.sub_status === 'CANCELLED') {
    throw new DomainError('SUBSCRIPTION_INACTIVE', 'Business subscription is not active', 403);
  }
  const isExpired =
    row.sub_status === 'EXPIRED' ||
    ((row.sub_status === 'GRACE' || row.sub_status === 'PAST_DUE') &&
      row.sub_grace_ends_at !== null &&
      row.sub_grace_ends_at <= nowIso);

  if (isExpired && isWrite && !options.allowExpiredWrite) {
    throw new DomainError(
      'SUBSCRIPTION_EXPIRED',
      'Subscription has expired. Business is in read-only mode until renewed.',
      402,
    );
  }
}

/**
 * Enforces plans.max_users against active Control D1 memberships before adding
 * or re-enabling a staff member.
 */
export async function assertPlanUserCapacity(env: WorkerEnv, tenantId: string): Promise<void> {
  const row = await env.CONTROL_DB.prepare(
    `SELECT p.max_users AS max_users,
            (SELECT COUNT(*) FROM memberships WHERE tenant_id = ? AND status = 'ACTIVE') AS active_users
     FROM subscriptions s
     JOIN plans p ON p.id = s.plan_id
     WHERE s.tenant_id = ?`,
  )
    .bind(tenantId, tenantId)
    .first<{ max_users: number; active_users: number }>();

  if (row && row.active_users >= row.max_users) {
    throw new DomainError(
      'PLAN_LIMIT_EXCEEDED',
      `Active team limit (${row.max_users}) reached for the current plan`,
      403,
    );
  }
}

export function requireRawSecretString(
  raw: unknown,
  field: string,
  minLen = 1,
  maxLen = 200,
): string {
  if (typeof raw !== 'string' || raw.length < minLen || raw.length > maxLen) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be ${minLen}..${maxLen} characters`, 400, { field });
  }
  return raw;
}

export async function assertAttemptNotLocked(
  env: WorkerEnv,
  attemptKey: string,
  lockedMessage = 'Too many failed verification attempts. Please wait 15 minutes.',
): Promise<void> {
  const nowMs = Date.now();
  const lockRow = await env.CONTROL_DB.prepare(
    'SELECT failed_count, locked_until FROM login_attempts WHERE attempt_key = ?',
  )
    .bind(attemptKey)
    .first<{ failed_count: number; locked_until: string | null }>();
  if (lockRow?.locked_until && Date.parse(lockRow.locked_until) > nowMs) {
    throw new DomainError('ACCOUNT_LOCKED', lockedMessage, 429);
  }
}

export async function recordAttemptFailureOrLock(
  env: WorkerEnv,
  attemptKey: string,
  lockedMessage = 'Too many failed verification attempts. Please wait 15 minutes.',
): Promise<void> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const lockUntilIso = new Date(nowMs + STEPUP_LOCKOUT_MS).toISOString();
  const updated = await env.CONTROL_DB.prepare(
    `INSERT INTO login_attempts (attempt_key, failed_count, locked_until, updated_at)
     VALUES (?, 1, NULL, ?)
     ON CONFLICT(attempt_key) DO UPDATE SET
       failed_count = CASE
         WHEN login_attempts.locked_until IS NOT NULL AND login_attempts.locked_until <= excluded.updated_at THEN 1
         ELSE login_attempts.failed_count + 1
       END,
       locked_until = CASE
         WHEN (
           CASE
             WHEN login_attempts.locked_until IS NOT NULL AND login_attempts.locked_until <= excluded.updated_at THEN 1
             ELSE login_attempts.failed_count + 1
           END
         ) >= ? THEN ?
         ELSE NULL
       END,
       updated_at = excluded.updated_at
     RETURNING failed_count`,
  )
    .bind(attemptKey, nowIso, STEPUP_MAX_FAILED, lockUntilIso)
    .first<{ failed_count: number }>();

  if ((updated?.failed_count ?? 0) >= STEPUP_MAX_FAILED) {
    throw new DomainError('ACCOUNT_LOCKED', lockedMessage, 429);
  }
}

export async function clearAttemptLockout(env: WorkerEnv, attemptKey: string): Promise<void> {
  await env.CONTROL_DB.prepare('DELETE FROM login_attempts WHERE attempt_key = ?')
    .bind(attemptKey)
    .run();
}

/**
 * Verifies the caller's own password for step-up operations (role change,
 * disabling/enabling a staff account, backup/reset, credential rotation) with atomic lockout protection in Control D1.
 */
export async function verifyCallerStepUpPassword(
  env: WorkerEnv,
  userId: string,
  confirmPassword: unknown,
  opts?: { field?: string; mismatchStatus?: number; mismatchCode?: string },
): Promise<void> {
  const field = opts?.field ?? 'confirmPassword';
  if (typeof confirmPassword !== 'string' || confirmPassword.length < 1 || confirmPassword.length > 200) {
    throw new DomainError('STEP_UP_REQUIRED', 'Current password confirmation is required', 400, {
      field,
    });
  }

  const attemptKey = `stepup:${userId}`;
  const lockMsg = 'Too many failed password confirmations. Please wait 15 minutes.';
  await assertAttemptNotLocked(env, attemptKey, lockMsg);

  const user = await env.CONTROL_DB.prepare(
    'SELECT password_hash, status FROM users WHERE id = ?',
  )
    .bind(userId)
    .first<{ password_hash: string; status: string }>();

  if (!user || user.status !== 'ACTIVE') {
    throw new DomainError('FORBIDDEN', 'Account is not active', 403);
  }

  const valid = await verifySecret(confirmPassword, user.password_hash);
  if (!valid) {
    await recordAttemptFailureOrLock(env, attemptKey, lockMsg);
    throw new DomainError(
      opts?.mismatchCode ?? 'INVALID_CONFIRM_PASSWORD',
      'Password confirmation did not match',
      opts?.mismatchStatus ?? 403,
      { field },
    );
  }

  await clearAttemptLockout(env, attemptKey);
}
