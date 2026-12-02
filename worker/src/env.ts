import type { TenantDO } from './tenant/TenantDO.ts';

export interface WorkerEnv {
  ASSETS?: Fetcher;
  CONTROL_DB: D1Database;
  TENANT: DurableObjectNamespace<TenantDO>;
  MEDIA: R2Bucket;
  JWT_SECRET?: string;
  SAAS_BOOTSTRAP_SECRET?: string;
  PBKDF2_ITERATIONS?: string;
  ACCESS_TOKEN_TTL_SECONDS?: string;
  REFRESH_TOKEN_TTL_DAYS?: string;
}
