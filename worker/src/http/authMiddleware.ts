import type { Context, Next } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { verifyAccessToken, type AccessTokenClaims } from '../auth/jwt.ts';
import { generateUlid } from '../domain/ulid.ts';
import { DomainError } from './envelope.ts';
import { assertActiveControlSession } from './tenantGuard.ts';

export interface AuthContextVariables {
  auth: AccessTokenClaims;
}

export function requireJwtSecret(env: WorkerEnv): string {
  const secret = env.JWT_SECRET;
  if (typeof secret !== 'string' || new TextEncoder().encode(secret).length < 32) {
    throw new DomainError('AUTH_CONFIG_ERROR', 'Authentication signing key is not configured', 500);
  }
  return secret;
}

export async function requireAuth(
  c: Context<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>,
  next: Next,
): Promise<void> {
  const header = c.req.header('Authorization');
  if (!header || !header.startsWith('Bearer ')) {
    throw new DomainError('UNAUTHORIZED', 'Missing or invalid authorization token', 401);
  }
  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    throw new DomainError('UNAUTHORIZED', 'Missing or invalid authorization token', 401);
  }
  const secret = requireJwtSecret(c.env);
  const claims = await verifyAccessToken(token, secret);
  if (!claims) {
    throw new DomainError('UNAUTHORIZED', 'Invalid or expired access token', 401);
  }

  const method = c.req.method.toUpperCase();
  const isWrite = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
  const path = c.req.path;
  const allowExpiredWrite =
    path.startsWith('/api/v1/tenant-portal/') ||
    path.startsWith('/api/v1/auth/') ||
    path === '/api/v1/me';

  if (claims.sup || (isWrite && !allowExpiredWrite)) {
    await assertActiveControlSession(c.env, claims, { isWrite, allowExpiredWrite });
  }

  c.set('auth', claims);
  await next();

  // Dual-audit every successful SUPER_ADMIN write override into both Control D1 and TenantDO
  if (claims.sup?.override && isWrite && c.res.status < 400) {
    const nowIso = new Date().toISOString();
    const auditId = generateUlid();
    const details = { method, path, grantId: claims.sup.gid, status: c.res.status };
    await c.env.CONTROL_DB.prepare(
      `INSERT INTO saas_audit_log (id, actor_type, actor_id, actor_name, tenant_id, action, target_type, target_id, details_json, created_at)
       VALUES (?, 'STAFF', ?, ?, ?, 'SUPER_ADMIN_TENANT_WRITE', 'TENANT_API', ?, ?, ?)`,
    )
      .bind(auditId, claims.sup.staffId, claims.usr, claims.tid, path, JSON.stringify(details), nowIso)
      .run()
      .catch(() => undefined);

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(claims.tid));
    await stub
      .recordExternalAuditEvent(claims.tid, {
        eventType: 'SUPER_ADMIN_OVERRIDE_WRITE',
        sourceId: claims.sup.gid,
        actorId: claims.sup.staffId,
        payload: details,
      })
      .catch(() => undefined);
  }
}
