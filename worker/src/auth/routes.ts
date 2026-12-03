import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { WorkerEnv } from '../env.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import { DomainError, buildErrorEnvelope } from '../http/envelope.ts';
import {
  requireAuth,
  requireJwtSecret,
  type AuthContextVariables,
} from '../http/authMiddleware.ts';
import {
  FREE_SAFE_ITERATIONS,
  hashSecret,
  needsRehash,
  verifySecret,
} from './pbkdf2.ts';
import {
  generateRefreshToken,
  isValidIanaTimezone,
  normalizeBangladeshPhone,
  normalizeLoginIdentifier,
  sha256Hex,
  signAccessToken,
} from './jwt.ts';

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const DEFAULT_ACCESS_TTL_SECONDS = 900; // 15 minutes
const DEFAULT_REFRESH_TTL_DAYS = 30;
const DEFAULT_PLAN_ID = '01J0000000000000000000PLAN';
const SIX_DIGIT_PIN = /^[0-9]{6}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    throw new DomainError('VALIDATION_ERROR', 'Request body must be valid JSON', 400);
  }
  if (!isRecord(parsed)) {
    throw new DomainError('VALIDATION_ERROR', 'Request body must be a JSON object', 400);
  }
  return parsed;
}

function resolvePbkdf2Iterations(env: WorkerEnv): number {
  const raw = env.PBKDF2_ITERATIONS;
  if (!raw) return FREE_SAFE_ITERATIONS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 10_000 || parsed > 100_000) {
    return FREE_SAFE_ITERATIONS;
  }
  return parsed;
}

function resolveAccessTtlSeconds(env: WorkerEnv): number {
  const raw = env.ACCESS_TOKEN_TTL_SECONDS;
  if (!raw) return DEFAULT_ACCESS_TTL_SECONDS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 60 || parsed > 86_400) {
    return DEFAULT_ACCESS_TTL_SECONDS;
  }
  return parsed;
}

function resolveRefreshTtlMs(env: WorkerEnv): number {
  const raw = env.REFRESH_TOKEN_TTL_DAYS;
  if (!raw) return DEFAULT_REFRESH_TTL_DAYS * 86_400_000;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 90) {
    return DEFAULT_REFRESH_TTL_DAYS * 86_400_000;
  }
  return parsed * 86_400_000;
}

function slugifyBusiness(name: string, tenantId: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return `${base || 'shop'}-${tenantId.slice(-8).toLowerCase()}`;
}

function dummyPbkdf2Hash(iterations: number): string {
  return `pbkdf2_sha256$${iterations}$${'a0'.repeat(16)}$${'b1'.repeat(32)}`;
}

async function checkLockout(db: D1Database, attemptKey: string, nowMs: number): Promise<void> {
  const row = await db
    .prepare('SELECT failed_count, locked_until FROM login_attempts WHERE attempt_key = ?')
    .bind(attemptKey)
    .first<{ failed_count: number; locked_until: string | null }>();
  if (row?.locked_until && Date.parse(row.locked_until) > nowMs) {
    throw new DomainError(
      'ACCOUNT_LOCKED',
      'Too many failed attempts. Please wait 15 minutes before trying again.',
      429,
    );
  }
}

async function recordFailedAttempt(
  db: D1Database,
  attemptKey: string,
  nowMs: number,
): Promise<boolean> {
  const nowIso = new Date(nowMs).toISOString();
  const lockUntilIso = new Date(nowMs + LOCKOUT_MS).toISOString();

  // Atomic SQL increment avoids lost-update races under concurrent brute-force requests.
  const row = await db
    .prepare(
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
       RETURNING failed_count, locked_until`,
    )
    .bind(attemptKey, nowIso, MAX_FAILED_ATTEMPTS, lockUntilIso)
    .first<{ failed_count: number; locked_until: string | null }>();

  return (row?.failed_count ?? 0) >= MAX_FAILED_ATTEMPTS;
}

async function clearFailedAttempts(db: D1Database, attemptKey: string): Promise<void> {
  await db.prepare('DELETE FROM login_attempts WHERE attempt_key = ?').bind(attemptKey).run();
}

async function revokeRefreshFamily(db: D1Database, familyId: string, nowIso: string): Promise<void> {
  await db
    .prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL')
    .bind(nowIso, familyId)
    .run();
}

interface SessionPairInput {
  env: WorkerEnv;
  userId: string;
  username: string;
  tenantId: string;
  roleCode: string;
  familyId?: string;
  request?: Request;
}

function extractDeviceMetadata(req?: Request): { deviceLabel: string; userAgent: string | null } {
  const rawUa = req?.headers.get('user-agent')?.trim() ?? '';
  if (!rawUa) {
    return { deviceLabel: 'Web Browser', userAgent: null };
  }
  const userAgent = rawUa.slice(0, 256);
  const ua = userAgent.toLowerCase();
  const browser = ua.includes('edg/')
    ? 'Edge'
    : ua.includes('chrome/') || ua.includes('crios/')
      ? 'Chrome'
      : ua.includes('firefox/') || ua.includes('fxios/')
        ? 'Firefox'
        : ua.includes('safari/')
          ? 'Safari'
          : 'Browser';
  const os = ua.includes('iphone')
    ? 'iPhone'
    : ua.includes('ipad')
      ? 'iPad'
      : ua.includes('android')
        ? 'Android'
        : ua.includes('windows')
          ? 'Windows'
          : ua.includes('mac os') || ua.includes('macintosh')
            ? 'macOS'
            : ua.includes('linux')
              ? 'Linux'
              : 'Device';
  return { deviceLabel: `${browser} on ${os}`, userAgent };
}

async function issueSessionPair(
  input: SessionPairInput,
): Promise<{ accessToken: string; refreshToken: string; familyId: string }> {
  const secret = requireJwtSecret(input.env);
  const familyId = input.familyId ?? generateUlid();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + resolveRefreshTtlMs(input.env)).toISOString();

  const refreshToken = generateRefreshToken();
  const tokenHash = await sha256Hex(refreshToken);
  const { deviceLabel, userAgent } = extractDeviceMetadata(input.request);

  await input.env.CONTROL_DB.prepare(
    `INSERT INTO refresh_tokens (id, family_id, user_id, tenant_id, token_hash, expires_at, created_at, device_label, user_agent, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      generateUlid(),
      familyId,
      input.userId,
      input.tenantId,
      tokenHash,
      expiresIso,
      nowIso,
      deviceLabel,
      userAgent,
      nowIso,
    )
    .run();

  const accessToken = await signAccessToken(
    {
      sub: input.userId,
      tid: input.tenantId,
      sid: familyId,
      usr: input.username,
      role: input.roleCode,
    },
    secret,
    resolveAccessTtlSeconds(input.env),
    Math.floor(nowMs / 1000),
  );

  return { accessToken, refreshToken, familyId };
}

interface ControlMembershipRow {
  user_id: string;
  username: string;
  user_status: string;
  tenant_id: string;
  tenant_status: string;
  business_name: string;
  role_code: string;
  membership_status: string;
  features_json: string | null;
  subscription_status: string | null;
}

async function loadActiveMembership(
  db: D1Database,
  userId: string,
  tenantId: string,
): Promise<ControlMembershipRow> {
  const row = await db
    .prepare(
      `SELECT
         u.id AS user_id,
         u.username AS username,
         u.status AS user_status,
         t.id AS tenant_id,
         t.status AS tenant_status,
         t.business_name AS business_name,
         m.role_code AS role_code,
         m.status AS membership_status,
         p.features_json AS features_json,
         s.status AS subscription_status
       FROM users u
       JOIN memberships m ON m.user_id = u.id
       JOIN tenants t ON t.id = m.tenant_id
       LEFT JOIN subscriptions s ON s.tenant_id = t.id
       LEFT JOIN plans p ON p.id = s.plan_id
       WHERE u.id = ? AND t.id = ?`,
    )
    .bind(userId, tenantId)
    .first<ControlMembershipRow>();

  if (!row) {
    throw new DomainError('FORBIDDEN', 'No membership found for this business', 403);
  }
  if (row.user_status !== 'ACTIVE' || row.membership_status !== 'ACTIVE') {
    throw new DomainError('ACCOUNT_DISABLED', 'User account is disabled', 403);
  }
  if (row.tenant_status !== 'ACTIVE') {
    throw new DomainError('TENANT_SUSPENDED', 'Business workspace is suspended', 403);
  }
  if (row.subscription_status === 'SUSPENDED' || row.subscription_status === 'CANCELLED') {
    throw new DomainError('SUBSCRIPTION_INACTIVE', 'Business subscription is inactive', 403);
  }
  return row;
}

function parseFeatures(raw: string | null): string[] {
  if (!raw) return ['erp.core'];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string' && item.trim())) {
      return parsed;
    }
  } catch {
    /* Fall back to core feature list if plan metadata is malformed. */
  }
  return ['erp.core'];
}

export function createAuthRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  // POST /api/v1/auth/signup — self-serve BD mobile + password + business name registration
  router.post('/api/v1/auth/signup', async (c) => {
    const body = await readJsonBody(c.req.raw);
    const fullName = typeof body.fullName === 'string' ? body.fullName.trim() : '';
    const businessName = typeof body.businessName === 'string' ? body.businessName.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const phone = normalizeBangladeshPhone(typeof body.phone === 'string' ? body.phone : '');
    const timezone = typeof body.timezone === 'string' && body.timezone.trim() ? body.timezone.trim() : 'Asia/Dhaka';

    if (!fullName || fullName.length > 120) {
      throw new DomainError('VALIDATION_ERROR', 'Full name must be between 1 and 120 characters', 400, {
        field: 'fullName',
      });
    }
    if (!phone) {
      throw new DomainError('VALIDATION_ERROR', 'Enter a valid Bangladesh mobile number (01XXXXXXXXX)', 400, {
        field: 'phone',
      });
    }
    if (password.length < 8 || password.length > 200) {
      throw new DomainError('VALIDATION_ERROR', 'Password must be between 8 and 200 characters', 400, {
        field: 'password',
      });
    }
    if (!businessName || businessName.length > 200) {
      throw new DomainError('VALIDATION_ERROR', 'Business name must be between 1 and 200 characters', 400, {
        field: 'businessName',
      });
    }
    if (!isValidIanaTimezone(timezone)) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid IANA timezone', 400, { field: 'timezone' });
    }

    const existing = await c.env.CONTROL_DB.prepare(
      'SELECT id FROM users WHERE phone = ? OR username = ?',
    )
      .bind(phone, phone)
      .first<{ id: string }>();
    if (existing) {
      throw new DomainError(
        'PHONE_ALREADY_REGISTERED',
        'An account with this mobile number already exists',
        409,
        { field: 'phone' },
      );
    }

    const iterations = resolvePbkdf2Iterations(c.env);
    const passwordHash = await hashSecret(password, { iterations });
    const userId = generateUlid();
    const tenantId = generateUlid();
    const membershipId = generateUlid();
    const subscriptionId = generateUlid();
    const nowIso = new Date().toISOString();
    const slug = slugifyBusiness(businessName, tenantId);

    // Provision TenantDO first; if DO provisioning fails, Control D1 stays completely untouched.
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(tenantId));
    const provisioned = await stub.provisionTenant({
      tenantId,
      businessName,
      timezone,
      ownerUserId: userId,
      ownerUsername: phone,
      ownerDisplayName: fullName,
      ownerRoleCode: 'owner',
    });
    if (!provisioned.ok) {
      return c.json(
        buildErrorEnvelope(provisioned.error.code, provisioned.error.message, provisioned.error.details),
        provisioned.error.status as ContentfulStatusCode,
      );
    }

    // Commit user, tenant, membership, and free_pilot subscription atomically in Control D1 batch.
    try {
      await c.env.CONTROL_DB.batch([
        c.env.CONTROL_DB.prepare(
          `INSERT INTO users (id, phone, username, display_name, password_hash, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
        ).bind(userId, phone, phone, fullName, passwordHash, nowIso, nowIso),
        c.env.CONTROL_DB.prepare(
          `INSERT INTO tenants (id, slug, business_name, status, created_at)
           VALUES (?, ?, ?, 'ACTIVE', ?)`,
        ).bind(tenantId, slug, businessName, nowIso),
        c.env.CONTROL_DB.prepare(
          `INSERT INTO memberships (id, user_id, tenant_id, role_code, status, is_default, created_at, updated_at)
           VALUES (?, ?, ?, 'owner', 'ACTIVE', 1, ?, ?)`,
        ).bind(membershipId, userId, tenantId, nowIso, nowIso),
        c.env.CONTROL_DB.prepare(
          `INSERT INTO subscriptions (id, tenant_id, plan_id, status, starts_at, created_at, updated_at)
           VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?)`,
        ).bind(subscriptionId, tenantId, DEFAULT_PLAN_ID, nowIso, nowIso, nowIso),
      ]);
    } catch (error) {
      const msg = error instanceof Error ? error.message : '';
      if (/UNIQUE/i.test(msg)) {
        throw new DomainError(
          'PHONE_ALREADY_REGISTERED',
          'An account with this mobile number already exists',
          409,
          { field: 'phone' },
        );
      }
      throw error;
    }

    const session = await issueSessionPair({
      env: c.env,
      userId,
      username: phone,
      tenantId,
      roleCode: 'owner',
      request: c.req.raw,
    });

    return c.json(
      {
        data: {
          accessToken: session.accessToken,
          refreshToken: session.refreshToken,
          user: { id: userId, username: phone },
          tenant: { id: tenantId, name: businessName },
        },
      },
      201,
    );
  });

  // POST /api/v1/auth/login — matches src/integration/auth.ts loginPassword verbatim
  router.post('/api/v1/auth/login', async (c) => {
    const body = await readJsonBody(c.req.raw);
    const identifier = normalizeLoginIdentifier(
      typeof body.identifier === 'string' ? body.identifier : '',
    );
    const password = typeof body.password === 'string' ? body.password : '';
    if (!identifier || !password || password.length > 200) {
      throw new DomainError('VALIDATION_ERROR', 'Identifier and password are required', 400);
    }

    const nowMs = Date.now();
    const attemptKey = `pwd:${identifier}`;
    await checkLockout(c.env.CONTROL_DB, attemptKey, nowMs);

    const user = await c.env.CONTROL_DB.prepare(
      'SELECT id, phone, username, password_hash, status FROM users WHERE phone = ? OR username = ?',
    )
      .bind(identifier, identifier)
      .first<{
        id: string;
        phone: string;
        username: string;
        password_hash: string;
        status: string;
      }>();

    const targetIterations = resolvePbkdf2Iterations(c.env);
    // Run PBKDF2 even when user does not exist to prevent timing-based account enumeration.
    const valid = user
      ? await verifySecret(password, user.password_hash)
      : await verifySecret(password, dummyPbkdf2Hash(targetIterations));
    if (!user || !valid) {
      const lockedNow = await recordFailedAttempt(c.env.CONTROL_DB, attemptKey, nowMs);
      if (lockedNow) {
        throw new DomainError(
          'ACCOUNT_LOCKED',
          'Too many failed attempts. Please wait 15 minutes before trying again.',
          429,
        );
      }
      throw new DomainError('INVALID_CREDENTIALS', 'Invalid credentials', 401);
    }

    if (user.status !== 'ACTIVE') {
      throw new DomainError('ACCOUNT_DISABLED', 'User account is disabled', 403);
    }

    await clearFailedAttempts(c.env.CONTROL_DB, attemptKey);

    // Transparent PBKDF2 upgrade when moving from Free (10k) to $5 Workers Paid (100k)
    if (needsRehash(user.password_hash, targetIterations)) {
      const upgradedHash = await hashSecret(password, { iterations: targetIterations });
      await c.env.CONTROL_DB.prepare(
        'UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?',
      )
        .bind(upgradedHash, new Date(nowMs).toISOString(), user.id)
        .run();
    }

    const membership = await c.env.CONTROL_DB.prepare(
      `SELECT m.tenant_id, m.role_code
       FROM memberships m
       JOIN tenants t ON t.id = m.tenant_id
       LEFT JOIN subscriptions s ON s.tenant_id = t.id
       WHERE m.user_id = ?
         AND m.status = 'ACTIVE'
         AND t.status = 'ACTIVE'
         AND (s.status IS NULL OR s.status NOT IN ('SUSPENDED', 'CANCELLED'))
       ORDER BY m.is_default DESC, m.created_at ASC
       LIMIT 1`,
    )
      .bind(user.id)
      .first<{ tenant_id: string; role_code: string }>();

    if (!membership) {
      throw new DomainError('NO_ACTIVE_TENANT', 'No active business workspace found for this user', 403);
    }

    const session = await issueSessionPair({
      env: c.env,
      userId: user.id,
      username: user.username,
      tenantId: membership.tenant_id,
      roleCode: membership.role_code,
      request: c.req.raw,
    });

    return c.json({
      data: {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        user: { id: user.id, username: user.username },
      },
    });
  });

  // POST /api/v1/auth/pin — authenticated 6-digit PIN setup / update
  router.post('/api/v1/auth/pin', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (auth.sup) {
      throw new DomainError('FORBIDDEN', 'Support sessions cannot modify account security credentials', 403);
    }
    const body = await readJsonBody(c.req.raw);
    const newPin = typeof body.newPin === 'string' ? body.newPin : '';
    const currentPin = typeof body.currentPin === 'string' ? body.currentPin : undefined;

    if (!SIX_DIGIT_PIN.test(newPin)) {
      throw new DomainError('VALIDATION_ERROR', 'PIN must be exactly 6 digits', 400, {
        field: 'newPin',
      });
    }

    // Re-verify active user, membership, tenant, and subscription before allowing security mutation.
    await loadActiveMembership(c.env.CONTROL_DB, auth.sub, auth.tid);

    const user = await c.env.CONTROL_DB.prepare('SELECT id, pin_hash FROM users WHERE id = ?')
      .bind(auth.sub)
      .first<{ id: string; pin_hash: string | null }>();
    if (!user) {
      throw new DomainError('ACCOUNT_DISABLED', 'User account is disabled', 403);
    }

    if (user.pin_hash) {
      if (!currentPin) {
        throw new DomainError('CURRENT_PIN_REQUIRED', 'Current PIN is required to change your PIN', 400, {
          field: 'currentPin',
        });
      }
      const nowMs = Date.now();
      const attemptKey = `pin:${user.id}`;
      await checkLockout(c.env.CONTROL_DB, attemptKey, nowMs);

      const matches = await verifySecret(currentPin, user.pin_hash);
      if (!matches) {
        const lockedNow = await recordFailedAttempt(c.env.CONTROL_DB, attemptKey, nowMs);
        if (lockedNow) {
          throw new DomainError(
            'ACCOUNT_LOCKED',
            'Too many failed PIN attempts. Please wait 15 minutes before trying again.',
            429,
          );
        }
        throw new DomainError('INVALID_CREDENTIALS', 'Current PIN is incorrect', 401);
      }
      await clearFailedAttempts(c.env.CONTROL_DB, attemptKey);
    }

    const pinHash = await hashSecret(newPin, { iterations: resolvePbkdf2Iterations(c.env) });
    await c.env.CONTROL_DB.prepare('UPDATE users SET pin_hash = ?, updated_at = ? WHERE id = ?')
      .bind(pinHash, new Date().toISOString(), user.id)
      .run();

    return c.json({ data: { hasPin: true } });
  });

  // POST /api/v1/auth/login/pin — matches src/integration/auth.ts loginPin verbatim
  router.post('/api/v1/auth/login/pin', async (c) => {
    const body = await readJsonBody(c.req.raw);
    const refreshToken = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
    const pin = typeof body.pin === 'string' ? body.pin : '';
    if (!refreshToken || !SIX_DIGIT_PIN.test(pin)) {
      throw new DomainError('VALIDATION_ERROR', 'Refresh token and 6-digit PIN are required', 400);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const tokenHash = await sha256Hex(refreshToken);

    const tokenRow = await c.env.CONTROL_DB.prepare(
      `SELECT id, family_id, user_id, tenant_id, expires_at, used_at, revoked_at
       FROM refresh_tokens WHERE token_hash = ?`,
    )
      .bind(tokenHash)
      .first<{
        id: string;
        family_id: string;
        user_id: string;
        tenant_id: string;
        expires_at: string;
        used_at: string | null;
        revoked_at: string | null;
      }>();

    if (!tokenRow || tokenRow.revoked_at || Date.parse(tokenRow.expires_at) <= nowMs) {
      throw new DomainError('INVALID_REFRESH_TOKEN', 'Session has expired. Sign in with password.', 401);
    }
    if (tokenRow.used_at) {
      await revokeRefreshFamily(c.env.CONTROL_DB, tokenRow.family_id, nowIso);
      throw new DomainError('REFRESH_TOKEN_REUSED', 'Session token reuse detected', 401);
    }

    const attemptKey = `pin:${tokenRow.user_id}`;
    await checkLockout(c.env.CONTROL_DB, attemptKey, nowMs);

    const user = await c.env.CONTROL_DB.prepare(
      'SELECT id, username, pin_hash, status FROM users WHERE id = ?',
    )
      .bind(tokenRow.user_id)
      .first<{ id: string; username: string; pin_hash: string | null; status: string }>();

    if (!user || user.status !== 'ACTIVE') {
      throw new DomainError('ACCOUNT_DISABLED', 'User account is disabled', 403);
    }
    if (!user.pin_hash) {
      throw new DomainError('PIN_NOT_CONFIGURED', 'Quick PIN is not configured for this account', 401);
    }

    const validPin = await verifySecret(pin, user.pin_hash);
    if (!validPin) {
      const lockedNow = await recordFailedAttempt(c.env.CONTROL_DB, attemptKey, nowMs);
      if (lockedNow) {
        throw new DomainError(
          'ACCOUNT_LOCKED',
          'Too many failed PIN attempts. Sign in with password or wait 15 minutes.',
          429,
        );
      }
      throw new DomainError('INVALID_CREDENTIALS', 'Invalid PIN', 401);
    }

    await clearFailedAttempts(c.env.CONTROL_DB, attemptKey);

    const membership = await loadActiveMembership(
      c.env.CONTROL_DB,
      tokenRow.user_id,
      tokenRow.tenant_id,
    );

    // Mark prior refresh token used atomically; concurrent replay revokes the entire token family.
    const marked = await c.env.CONTROL_DB.prepare(
      'UPDATE refresh_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL',
    )
      .bind(nowIso, tokenRow.id)
      .run();
    if (!marked.meta.changes) {
      await revokeRefreshFamily(c.env.CONTROL_DB, tokenRow.family_id, nowIso);
      throw new DomainError('REFRESH_TOKEN_REUSED', 'Session token reuse detected', 401);
    }

    const targetIterations = resolvePbkdf2Iterations(c.env);
    if (needsRehash(user.pin_hash, targetIterations)) {
      const upgradedPinHash = await hashSecret(pin, { iterations: targetIterations });
      await c.env.CONTROL_DB.prepare('UPDATE users SET pin_hash = ?, updated_at = ? WHERE id = ?')
        .bind(upgradedPinHash, nowIso, user.id)
        .run();
    }

    const session = await issueSessionPair({
      env: c.env,
      userId: user.id,
      username: user.username,
      tenantId: membership.tenant_id,
      roleCode: membership.role_code,
      familyId: tokenRow.family_id,
      request: c.req.raw,
    });

    return c.json({
      data: {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        user: { id: user.id, username: user.username },
      },
    });
  });

  // POST /api/v1/auth/refresh — single-use rotating refresh token with replay theft revocation
  router.post('/api/v1/auth/refresh', async (c) => {
    const body = await readJsonBody(c.req.raw);
    const refreshToken = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
    if (!refreshToken) {
      throw new DomainError('VALIDATION_ERROR', 'Refresh token is required', 400);
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const tokenHash = await sha256Hex(refreshToken);

    const tokenRow = await c.env.CONTROL_DB.prepare(
      `SELECT id, family_id, user_id, tenant_id, expires_at, used_at, revoked_at
       FROM refresh_tokens WHERE token_hash = ?`,
    )
      .bind(tokenHash)
      .first<{
        id: string;
        family_id: string;
        user_id: string;
        tenant_id: string;
        expires_at: string;
        used_at: string | null;
        revoked_at: string | null;
      }>();

    if (!tokenRow) {
      throw new DomainError('INVALID_REFRESH_TOKEN', 'Invalid refresh token', 401);
    }
    if (tokenRow.used_at) {
      await revokeRefreshFamily(c.env.CONTROL_DB, tokenRow.family_id, nowIso);
      throw new DomainError('REFRESH_TOKEN_REUSED', 'Refresh token reuse detected; session revoked', 401);
    }
    if (tokenRow.revoked_at || Date.parse(tokenRow.expires_at) <= nowMs) {
      throw new DomainError('INVALID_REFRESH_TOKEN', 'Refresh token expired or revoked', 401);
    }

    const membership = await loadActiveMembership(
      c.env.CONTROL_DB,
      tokenRow.user_id,
      tokenRow.tenant_id,
    );

    const marked = await c.env.CONTROL_DB.prepare(
      'UPDATE refresh_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL',
    )
      .bind(nowIso, tokenRow.id)
      .run();
    if (!marked.meta.changes) {
      await revokeRefreshFamily(c.env.CONTROL_DB, tokenRow.family_id, nowIso);
      throw new DomainError('REFRESH_TOKEN_REUSED', 'Refresh token reuse detected; session revoked', 401);
    }

    const session = await issueSessionPair({
      env: c.env,
      userId: membership.user_id,
      username: membership.username,
      tenantId: membership.tenant_id,
      roleCode: membership.role_code,
      familyId: tokenRow.family_id,
      request: c.req.raw,
    });

    return c.json({
      data: {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        user: { id: membership.user_id, username: membership.username },
      },
    });
  });

  // POST /api/v1/auth/logout — revokes token family, returns 204 No Content per src/integration/auth.ts
  router.post('/api/v1/auth/logout', async (c) => {
    const body = await readJsonBody(c.req.raw);
    const refreshToken = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
    if (!refreshToken) {
      throw new DomainError('VALIDATION_ERROR', 'Refresh token is required', 400);
    }

    const tokenHash = await sha256Hex(refreshToken);
    const tokenRow = await c.env.CONTROL_DB.prepare(
      'SELECT family_id FROM refresh_tokens WHERE token_hash = ?',
    )
      .bind(tokenHash)
      .first<{ family_id: string }>();

    if (tokenRow) {
      await revokeRefreshFamily(c.env.CONTROL_DB, tokenRow.family_id, new Date().toISOString());
    }

    return c.body(null, 204);
  });

  // GET /api/v1/me — matches src/integration/auth.ts decodeMyAccess verbatim
  router.get('/api/v1/me', requireAuth, async (c) => {
    const auth = c.get('auth');
    const membership = await loadActiveMembership(c.env.CONTROL_DB, auth.sub, auth.tid);

    // Derive tenantId strictly from verified JWT (auth.tid) and re-verify inside TenantDO
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const access = await stub.getMemberAccess(auth.tid, auth.sub);
    if (!access.ok) {
      return c.json(
        buildErrorEnvelope(access.error.code, access.error.message, access.error.details),
        access.error.status as ContentfulStatusCode,
      );
    }

    return c.json({
      data: {
        tenantId: access.data.tenantId,
        timezone: access.data.timezone,
        user: {
          id: access.data.userId,
          username: access.data.username,
          displayName: access.data.displayName,
          roleName: access.data.roleName,
        },
        businessName: access.data.businessName,
        permissions: access.data.permissions,
        features: parseFeatures(membership.features_json),
      },
    });
  });

  // GET /api/v1/auth/tenants — list active business memberships for the authenticated active user
  router.get('/api/v1/auth/tenants', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (auth.sup) {
      throw new DomainError('FORBIDDEN', 'Support sessions cannot enumerate other tenant memberships', 403);
    }
    const userRow = await c.env.CONTROL_DB.prepare('SELECT status FROM users WHERE id = ?')
      .bind(auth.sub)
      .first<{ status: string }>();
    if (!userRow || userRow.status !== 'ACTIVE') {
      throw new DomainError('ACCOUNT_DISABLED', 'User account is disabled', 403);
    }

    const rows = await c.env.CONTROL_DB.prepare(
      `SELECT t.id AS tenantId, t.business_name AS businessName, m.role_code AS roleCode, m.is_default AS isDefault
       FROM memberships m
       JOIN tenants t ON t.id = m.tenant_id
       LEFT JOIN subscriptions s ON s.tenant_id = t.id
       WHERE m.user_id = ?
         AND m.status = 'ACTIVE'
         AND t.status = 'ACTIVE'
         AND (s.status IS NULL OR s.status NOT IN ('SUSPENDED', 'CANCELLED'))
       ORDER BY m.is_default DESC, m.created_at ASC`,
    )
      .bind(auth.sub)
      .all<{ tenantId: string; businessName: string; roleCode: string; isDefault: number }>();

    return c.json({
      data: {
        currentTenantId: auth.tid,
        tenants: rows.results.map((r) => ({
          tenantId: r.tenantId,
          businessName: r.businessName,
          roleCode: r.roleCode,
          isDefault: r.isDefault === 1,
        })),
      },
    });
  });

  // POST /api/v1/auth/switch-tenant — revoke previous session family & issue fresh tenant-scoped session
  router.post('/api/v1/auth/switch-tenant', requireAuth, async (c) => {
    const auth = c.get('auth');
    if (auth.sup) {
      throw new DomainError('FORBIDDEN', 'Support sessions cannot switch tenants or mint unrestricted sessions', 403);
    }
    const body = await readJsonBody(c.req.raw);
    const targetTenantId = typeof body.tenantId === 'string' ? body.tenantId.trim() : '';
    if (!isUlid(targetTenantId)) {
      throw new DomainError('VALIDATION_ERROR', 'tenantId must be a valid ULID', 400, {
        field: 'tenantId',
      });
    }

    const membership = await loadActiveMembership(c.env.CONTROL_DB, auth.sub, targetTenantId);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(targetTenantId));
    const memberCheck = await stub.getMemberAccess(targetTenantId, auth.sub);
    if (!memberCheck.ok) {
      return c.json(
        buildErrorEnvelope(memberCheck.error.code, memberCheck.error.message, memberCheck.error.details),
        memberCheck.error.status as ContentfulStatusCode,
      );
    }

    // Revoke previous tenant session family so switching businesses cannot leave stale tokens active.
    await revokeRefreshFamily(c.env.CONTROL_DB, auth.sid, new Date().toISOString());

    const session = await issueSessionPair({
      env: c.env,
      userId: membership.user_id,
      username: membership.username,
      tenantId: membership.tenant_id,
      roleCode: membership.role_code,
      request: c.req.raw,
    });

    return c.json({
      data: {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        user: { id: membership.user_id, username: membership.username },
        tenant: { id: membership.tenant_id, name: memberCheck.data.businessName },
      },
    });
  });

  return router;
}
