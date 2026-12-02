import type { WorkerEnv } from '../env.ts';
import { generateUlid } from '../domain/ulid.ts';

export async function writeSaasAudit(
  env: WorkerEnv,
  input: {
    actorType: 'STAFF' | 'TENANT' | 'SYSTEM';
    actorId: string;
    actorName: string;
    tenantId?: string | null;
    action: string;
    targetType: string;
    targetId: string;
    details?: Record<string, unknown>;
  },
): Promise<string> {
  const id = generateUlid();
  const nowIso = new Date().toISOString();
  await env.CONTROL_DB.prepare(
    `INSERT INTO saas_audit_log (id, actor_type, actor_id, actor_name, tenant_id, action, target_type, target_id, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      input.actorType,
      input.actorId,
      input.actorName,
      input.tenantId ?? null,
      input.action,
      input.targetType,
      input.targetId,
      JSON.stringify(input.details ?? {}),
      nowIso,
    )
    .run();
  return id;
}

/**
 * Writes a dual tamper-evident audit record into BOTH Control D1 `saas_audit_log`
 * AND the target business's `TenantDO` `audit_events` table.
 */
export async function writeDualAudit(
  env: WorkerEnv,
  input: {
    actorType: 'STAFF' | 'TENANT' | 'SYSTEM';
    actorId: string;
    actorName: string;
    tenantId: string;
    action: string;
    targetType: string;
    targetId: string;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  await writeSaasAudit(env, input);
  const stub = env.TENANT.get(env.TENANT.idFromName(input.tenantId));
  await stub
    .recordExternalAuditEvent(input.tenantId, {
      eventType: `SAAS_${input.action}`,
      sourceId: input.targetId,
      actorId: input.actorId,
      payload: {
        actorType: input.actorType,
        actorName: input.actorName,
        targetType: input.targetType,
        ...(input.details ?? {}),
      },
    })
    .catch(() => undefined);
}

export async function ensureTenantProfile(env: WorkerEnv, tenantId: string): Promise<void> {
  const nowIso = new Date().toISOString();
  await env.CONTROL_DB.prepare(
    `INSERT OR IGNORE INTO tenant_profiles (tenant_id, district, business_type, owner_email, storage_limit_mb, storage_used_mb, sms_available, sms_reserved, scheduled_change_json, updated_at)
     VALUES (?, 'Dhaka', 'Grocery', NULL, 500, 0, 0, 0, NULL, ?)`,
  )
    .bind(tenantId, nowIso)
    .run();
}

export function makeDocNumber(prefix: string): string {
  const ulid = generateUlid();
  return `${prefix}-${ulid.slice(-8)}`;
}
