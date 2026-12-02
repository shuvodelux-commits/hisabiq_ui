/**
 * Canonical SaaS Control Center RBAC (MOD-021 / Phase 8A-1).
 * 1:1 server-side mirror of `src/magic-saas/types/saas.ts`, `src/magic-saas/data/saasSeeds.ts`,
 * and `src/magic-saas/utils/saasAccess.ts`.
 */

export type StaffRoleId =
  | 'SUPER_ADMIN'
  | 'OPS_ADMIN'
  | 'FINANCE_MANAGER'
  | 'PAYMENT_VERIFIER'
  | 'SUPPORT_LEAD'
  | 'SUPPORT_ENGINEER'
  | 'MESSAGING_OPERATOR'
  | 'SERVICE_COORDINATOR'
  | 'ANALYST';

export type SaasPermission =
  | 'tenants.view'
  | 'tenants.edit'
  | 'subscriptions.view'
  | 'subscriptions.edit'
  | 'invoices.view'
  | 'invoices.edit'
  | 'payments.view'
  | 'payments.verify'
  | 'payments.refund'
  | 'plans.view'
  | 'plans.edit'
  | 'plans.publish'
  | 'grants.trial'
  | 'grants.issue'
  | 'sms.view'
  | 'sms.edit'
  | 'sms.configure'
  | 'support.access'
  | 'support.diagnostics'
  | 'tickets.view'
  | 'tickets.edit'
  | 'tickets.assign'
  | 'services.view'
  | 'services.edit'
  | 'kb.view'
  | 'kb.edit'
  | 'team.view'
  | 'team.edit'
  | 'announcements.view'
  | 'announcements.edit'
  | 'reports.view'
  | 'reports.export'
  | 'audit.view'
  | 'settings.view'
  | 'settings.edit'
  | 'data.view'
  | 'data.manage';

export interface StaffAssignment {
  roleId: StaffRoleId;
  scope: 'ALL' | string[];
}

export const ALL_SAAS_PERMISSIONS: readonly SaasPermission[] = [
  'tenants.view',
  'tenants.edit',
  'subscriptions.view',
  'subscriptions.edit',
  'invoices.view',
  'invoices.edit',
  'payments.view',
  'payments.verify',
  'payments.refund',
  'plans.view',
  'plans.edit',
  'plans.publish',
  'grants.trial',
  'grants.issue',
  'sms.view',
  'sms.edit',
  'sms.configure',
  'support.access',
  'support.diagnostics',
  'tickets.view',
  'tickets.edit',
  'tickets.assign',
  'services.view',
  'services.edit',
  'kb.view',
  'kb.edit',
  'team.view',
  'team.edit',
  'announcements.view',
  'announcements.edit',
  'reports.view',
  'reports.export',
  'audit.view',
  'settings.view',
  'settings.edit',
  'data.view',
  'data.manage',
] as const;

export const SAAS_ROLE_PERMISSIONS: Record<StaffRoleId, readonly SaasPermission[]> = {
  SUPER_ADMIN: ALL_SAAS_PERMISSIONS,
  OPS_ADMIN: [
    'tenants.view',
    'tenants.edit',
    'subscriptions.edit',
    'grants.trial',
    'announcements.edit',
    'settings.edit',
    'plans.view',
    'sms.view',
    'reports.view',
    'audit.view',
    'data.manage',
    'tickets.view',
    'services.view',
  ],
  FINANCE_MANAGER: [
    'tenants.view',
    'subscriptions.view',
    'invoices.edit',
    'payments.verify',
    'payments.refund',
    'plans.view',
    'grants.issue',
    'reports.export',
    'audit.view',
  ],
  PAYMENT_VERIFIER: ['tenants.view', 'invoices.view', 'payments.verify'],
  SUPPORT_LEAD: [
    'tenants.view',
    'tenants.edit',
    'tickets.assign',
    'tickets.edit',
    'support.access',
    'support.diagnostics',
    'grants.trial',
    'kb.edit',
    'data.manage',
    'sms.view',
    'services.view',
    'audit.view',
  ],
  SUPPORT_ENGINEER: [
    'tenants.view',
    'tickets.edit',
    'support.access',
    'support.diagnostics',
    'kb.view',
    'sms.view',
  ],
  MESSAGING_OPERATOR: ['tenants.view', 'sms.edit', 'sms.configure', 'announcements.view'],
  SERVICE_COORDINATOR: ['tenants.view', 'services.edit', 'tickets.view'],
  ANALYST: [...ALL_SAAS_PERMISSIONS.filter((p) => p.endsWith('.view')), 'reports.export'],
};

export const SAAS_ROLE_IDS = Object.keys(SAAS_ROLE_PERMISSIONS) as StaffRoleId[];

/** Areas whose permissions only apply to all-tenant ('ALL') assignments. */
export const GLOBAL_ONLY_AREAS: ReadonlySet<string> = new Set([
  'team',
  'plans',
  'settings',
  'announcements',
  'reports',
]);

function permArea(p: string): string {
  const dot = p.indexOf('.');
  return dot >= 0 ? p.slice(0, dot) : p;
}

/** Granting any action in an area implicitly grants `<area>.view`. */
export function expandSaasPermissions(perms: readonly SaasPermission[]): Set<string> {
  const expanded = new Set<string>();
  for (const p of perms) {
    expanded.add(p);
    expanded.add(`${permArea(p)}.view`);
  }
  return expanded;
}

export function isValidStaffRoleId(value: unknown): value is StaffRoleId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SAAS_ROLE_PERMISSIONS, value);
}

/**
 * Checks whether an active staff member's assignments grant `permission`.
 * - `tenantId === undefined`: permitted anywhere in the operator's scope.
 * - `tenantId === null`: platform-wide action (requires `scope === 'ALL'`).
 * - `tenantId === '<ulid>'`: specific business (requires `scope === 'ALL'` or inclusion in `scope`).
 */
export function hasStaffPermission(
  assignments: readonly StaffAssignment[],
  permission: SaasPermission,
  tenantId?: string | null,
): boolean {
  const area = permArea(permission);
  return assignments.some((a) => {
    const rolePerms = SAAS_ROLE_PERMISSIONS[a.roleId];
    if (!rolePerms || !expandSaasPermissions(rolePerms).has(permission)) return false;
    if (a.scope === 'ALL') return true;
    if (GLOBAL_ONLY_AREAS.has(area)) return false;
    if (tenantId === undefined) return true;
    if (tenantId === null) return false;
    return a.scope.includes(tenantId);
  });
}

export function isSuperAdmin(assignments: readonly StaffAssignment[]): boolean {
  return assignments.some((a) => a.roleId === 'SUPER_ADMIN' && a.scope === 'ALL');
}

/**
 * Returns `'ALL'` if the operator has global access for `permission`, or an array of
 * allowed tenant ULIDs if scoped (empty array if no access).
 */
export function resolveScopedTenants(
  assignments: readonly StaffAssignment[],
  permission: SaasPermission,
): 'ALL' | string[] {
  const area = permArea(permission);
  const scoped = new Set<string>();
  for (const a of assignments) {
    const rolePerms = SAAS_ROLE_PERMISSIONS[a.roleId];
    if (!rolePerms || !expandSaasPermissions(rolePerms).has(permission)) continue;
    if (a.scope === 'ALL') return 'ALL';
    if (GLOBAL_ONLY_AREAS.has(area)) continue;
    for (const tid of a.scope) scoped.add(tid);
  }
  return [...scoped];
}

export function parseScopeJson(raw: string): 'ALL' | string[] {
  if (raw === 'ALL') return 'ALL';
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) {
      return parsed;
    }
  } catch {
    // Fail closed to empty scope on corrupt JSON
  }
  return [];
}
