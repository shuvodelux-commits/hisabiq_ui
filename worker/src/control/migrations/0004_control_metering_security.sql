-- Phase 8B-1 (MOD-022): Daily usage metering + refresh session metadata

ALTER TABLE refresh_tokens ADD COLUMN device_label TEXT;
ALTER TABLE refresh_tokens ADD COLUMN user_agent TEXT;
ALTER TABLE refresh_tokens ADD COLUMN last_used_at TEXT;

CREATE TABLE IF NOT EXISTS tenant_usage_daily (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  usage_date TEXT NOT NULL,
  monthly_invoices INTEGER NOT NULL DEFAULT 0,
  active_products INTEGER NOT NULL DEFAULT 0,
  active_users INTEGER NOT NULL DEFAULT 0,
  sqlite_size_bytes INTEGER NOT NULL DEFAULT 0,
  storage_used_mb REAL NOT NULL DEFAULT 0,
  daily_write_ops INTEGER NOT NULL DEFAULT 0,
  free_tier_alert INTEGER NOT NULL DEFAULT 0 CHECK (free_tier_alert IN (0, 1)),
  alert_reason TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, usage_date)
);

CREATE INDEX IF NOT EXISTS idx_tenant_usage_daily_tenant_date
  ON tenant_usage_daily(tenant_id, usage_date DESC);
