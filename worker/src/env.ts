import type { TenantDO } from './tenant/TenantDO.ts';

export interface WorkerEnv {
  ASSETS?: Fetcher;
  CONTROL_DB: D1Database;
  TENANT: DurableObjectNamespace<TenantDO>;
  MEDIA: R2Bucket;
}
