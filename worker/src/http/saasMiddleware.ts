import type { Context, Next } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { verifyOperatorToken, type OperatorTokenClaims } from '../auth/jwt.ts';
import {
  hasStaffPermission,
  isSuperAdmin,
  parseScopeJson,
  type SaasPermission,
  type StaffAssignment,
  type StaffRoleId,
} from '../domain/saasRbac.ts';
import { DomainError } from './envelope.ts';
import { requireJwtSecret } from './authMiddleware.ts';

export interface OperatorPrincipal {
  claims: OperatorTokenClaims;
  id: string;
  staffCode: string;
  email: string;
  phone: string;
  displayName: string;
  assignments: StaffAssignment[];
  isSuperAdmin: boolean;
}

export interface SaasContextVariables {
  operator: OperatorPrincipal;
}

export async function loadActiveOperator(
  env: WorkerEnv,
  staffId: string,
): Promise<Omit<OperatorPrincipal, 'claims'> | null> {
  const staff = await env.CONTROL_DB.prepare(
    `SELECT id, staff_code, email, phone, display_name, status
     FROM platform_staff
     WHERE id = ?`,
  )
    .bind(staffId)
    .first<{
      id: string;
      staff_code: string;
      email: string;
      phone: string;
      display_name: string;
      status: string;
    }>();

  if (!staff || staff.status !== 'ACTIVE') return null;

  const rows = await env.CONTROL_DB.prepare(
    `SELECT role_id, scope_json
     FROM platform_staff_assignments
     WHERE staff_id = ?
     ORDER BY created_at ASC`,
  )
    .bind(staff.id)
    .all<{ role_id: StaffRoleId; scope_json: string }>();

  const assignments: StaffAssignment[] = rows.results.map((r) => ({
    roleId: r.role_id,
    scope: parseScopeJson(r.scope_json),
  }));

  return {
    id: staff.id,
    staffCode: staff.staff_code,
    email: staff.email,
    phone: staff.phone,
    displayName: staff.display_name,
    assignments,
    isSuperAdmin: isSuperAdmin(assignments),
  };
}

export async function requireOperatorAuth(
  c: Context<{ Bindings: WorkerEnv; Variables: SaasContextVariables }>,
  next: Next,
): Promise<void> {
  const header = c.req.header('Authorization');
  if (!header || !header.startsWith('Bearer ')) {
    throw new DomainError('UNAUTHORIZED', 'Missing or invalid operator authorization token', 401);
  }
  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    throw new DomainError('UNAUTHORIZED', 'Missing or invalid operator authorization token', 401);
  }
  const secret = requireJwtSecret(c.env);
  const claims = await verifyOperatorToken(token, secret);
  if (!claims) {
    throw new DomainError('UNAUTHORIZED', 'Invalid or expired operator access token', 401);
  }
  const staff = await loadActiveOperator(c.env, claims.sub);
  if (!staff) {
    throw new DomainError('FORBIDDEN', 'Operator account is disabled or not found', 403);
  }
  c.set('operator', { ...staff, claims });
  await next();
}

export function assertOperatorPermission(
  operator: OperatorPrincipal,
  permission: SaasPermission,
  tenantId?: string | null,
): void {
  if (!hasStaffPermission(operator.assignments, permission, tenantId)) {
    throw new DomainError(
      'FORBIDDEN',
      `Operator lacks required permission "${permission}"`,
      403,
    );
  }
}
