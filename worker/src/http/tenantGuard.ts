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

/**
 * Verifies against Control D1 that the JWT's user, tenant, membership, AND
 * subscription are all active right now (matching Phase 1A loadActiveMembership).
 */
export async function assertActiveControlSession(
  env: WorkerEnv,
  claims: AccessTokenClaims,
): Promise<void> {
  const row = await env.CONTROL_DB.prepare(
    `SELECT u.status AS user_status,
            t.status AS tenant_status,
            m.status AS member_status,
            s.status AS sub_status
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
    }>();

  if (!row || row.user_status !== 'ACTIVE' || row.tenant_status !== 'ACTIVE' || row.member_status !== 'ACTIVE') {
    throw new DomainError('FORBIDDEN', 'Account or business membership is not active', 403);
  }
  if (row.sub_status === 'SUSPENDED' || row.sub_status === 'CANCELLED') {
    throw new DomainError('SUBSCRIPTION_INACTIVE', 'Business subscription is not active', 403);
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

/**
 * Verifies the caller's own password for step-up operations (role change,
 * disabling/enabling a staff account) with atomic lockout protection in Control D1.
 */
export async function verifyCallerStepUpPassword(
  env: WorkerEnv,
  userId: string,
  confirmPassword: unknown,
): Promise<void> {
  if (typeof confirmPassword !== 'string' || confirmPassword.length < 1 || confirmPassword.length > 200) {
    throw new DomainError('STEP_UP_REQUIRED', 'Current password confirmation is required', 400, {
      field: 'confirmPassword',
    });
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const attemptKey = `stepup:${userId}`;

  const lockRow = await env.CONTROL_DB.prepare(
    'SELECT failed_count, locked_until FROM login_attempts WHERE attempt_key = ?',
  )
    .bind(attemptKey)
    .first<{ failed_count: number; locked_until: string | null }>();
  if (lockRow?.locked_until && Date.parse(lockRow.locked_until) > nowMs) {
    throw new DomainError(
      'ACCOUNT_LOCKED',
      'Too many failed password confirmations. Please wait 15 minutes.',
      429,
    );
  }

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
      throw new DomainError(
        'ACCOUNT_LOCKED',
        'Too many failed password confirmations. Please wait 15 minutes.',
        429,
      );
    }
    throw new DomainError('INVALID_CONFIRM_PASSWORD', 'Password confirmation did not match', 403, {
      field: 'confirmPassword',
    });
  }

  await env.CONTROL_DB.prepare('DELETE FROM login_attempts WHERE attempt_key = ?')
    .bind(attemptKey)
    .run();
}
