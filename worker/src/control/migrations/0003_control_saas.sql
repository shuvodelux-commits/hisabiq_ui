-- Phase 8A-1 (MOD-021): SaaS Control Center, isolated operator auth, 9-role scoped RBAC,
-- manual payment verification, plans/add-ons/offers/entitlements, SMS credit ledger,
-- support access queue & dual-audited overrides, tickets, services, KB, announcements, data requests.

-- 1. Upgrade subscriptions CHECK constraint to include GRACE and EXPIRED
CREATE TABLE IF NOT EXISTS subscriptions_v2 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL UNIQUE REFERENCES tenants(id),
  plan_id TEXT NOT NULL REFERENCES plans(id),
  status TEXT NOT NULL CHECK (status IN ('TRIAL', 'ACTIVE', 'GRACE', 'PAST_DUE', 'EXPIRED', 'SUSPENDED', 'CANCELLED')),
  starts_at TEXT NOT NULL,
  ends_at TEXT,
  grace_ends_at TEXT,
  expiry_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO subscriptions_v2 (id, tenant_id, plan_id, status, starts_at, ends_at, grace_ends_at, expiry_note, created_at, updated_at)
SELECT id, tenant_id, plan_id, status, starts_at, ends_at, NULL, NULL, created_at, updated_at
FROM subscriptions;

DROP TABLE subscriptions;
ALTER TABLE subscriptions_v2 RENAME TO subscriptions;
CREATE INDEX IF NOT EXISTS idx_subscriptions_status ON subscriptions(status);

-- 2. Tenant SaaS profile & SMS balance metadata (1:1 with tenants)
CREATE TABLE IF NOT EXISTS tenant_profiles (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id),
  district TEXT NOT NULL DEFAULT 'Dhaka',
  business_type TEXT NOT NULL DEFAULT 'Grocery',
  owner_email TEXT,
  storage_limit_mb INTEGER NOT NULL DEFAULT 500 CHECK (storage_limit_mb > 0),
  storage_used_mb INTEGER NOT NULL DEFAULT 0 CHECK (storage_used_mb >= 0),
  sms_available INTEGER NOT NULL DEFAULT 0 CHECK (sms_available >= 0),
  sms_reserved INTEGER NOT NULL DEFAULT 0 CHECK (sms_reserved >= 0),
  scheduled_change_json TEXT,
  updated_at TEXT NOT NULL
);

-- 3. Strictly isolated platform operator identity & RBAC
CREATE TABLE IF NOT EXISTS platform_staff (
  id TEXT PRIMARY KEY,
  staff_code TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  phone TEXT NOT NULL,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  last_active_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_staff_assignments (
  id TEXT PRIMARY KEY,
  staff_id TEXT NOT NULL REFERENCES platform_staff(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL CHECK (role_id IN (
    'SUPER_ADMIN', 'OPS_ADMIN', 'FINANCE_MANAGER', 'PAYMENT_VERIFIER',
    'SUPPORT_LEAD', 'SUPPORT_ENGINEER', 'MESSAGING_OPERATOR',
    'SERVICE_COORDINATOR', 'ANALYST'
  )),
  scope_json TEXT NOT NULL DEFAULT 'ALL',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_platform_staff_assignments_staff ON platform_staff_assignments(staff_id);

CREATE TABLE IF NOT EXISTS platform_refresh_tokens (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  staff_id TEXT NOT NULL REFERENCES platform_staff(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_platform_refresh_tokens_family ON platform_refresh_tokens(family_id);
CREATE INDEX IF NOT EXISTS idx_platform_refresh_tokens_staff ON platform_refresh_tokens(staff_id);

CREATE TABLE IF NOT EXISTS platform_login_attempts (
  attempt_key TEXT PRIMARY KEY,
  failed_count INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT,
  updated_at TEXT NOT NULL
);

-- 4. Catalog: Add-ons, Offers, Entitlements
CREATE TABLE IF NOT EXISTS saas_addons (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('FEATURE', 'SMS_PACK', 'USERS', 'STORAGE')),
  price_minor INTEGER NOT NULL CHECK (price_minor >= 0),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS saas_offers (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  discount_type TEXT NOT NULL CHECK (discount_type IN ('PERCENT', 'FIXED')),
  discount_value INTEGER NOT NULL CHECK (discount_value > 0),
  valid_from TEXT NOT NULL,
  valid_to TEXT NOT NULL,
  max_redemptions INTEGER,
  redemptions_count INTEGER NOT NULL DEFAULT 0 CHECK (redemptions_count >= 0),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tenant_entitlements (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  feature_key TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('PLAN', 'PURCHASE', 'TRIAL', 'GRANT')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'EXPIRED', 'REVOKED')),
  expires_at TEXT,
  granted_by_staff_id TEXT REFERENCES platform_staff(id),
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tenant_entitlements_tenant ON tenant_entitlements(tenant_id, status);

-- 5. Billing: Invoices, Manual Payments, Refunds
CREATE TABLE IF NOT EXISTS saas_invoices (
  id TEXT PRIMARY KEY,
  invoice_number TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  kind TEXT NOT NULL CHECK (kind IN ('SUBSCRIPTION', 'SMS_PACK', 'ADDON', 'SERVICE')),
  plan_id TEXT REFERENCES plans(id),
  addon_id TEXT REFERENCES saas_addons(id),
  offer_id TEXT REFERENCES saas_offers(id),
  description TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor >= 0),
  currency TEXT NOT NULL DEFAULT 'BDT',
  status TEXT NOT NULL DEFAULT 'UNPAID' CHECK (status IN ('UNPAID', 'VERIFICATION_PENDING', 'PAID', 'VOID', 'REFUNDED')),
  due_date TEXT NOT NULL,
  paid_at TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_saas_invoices_tenant ON saas_invoices(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_saas_invoices_status ON saas_invoices(status);

CREATE TABLE IF NOT EXISTS saas_payments (
  id TEXT PRIMARY KEY,
  payment_number TEXT NOT NULL UNIQUE,
  invoice_id TEXT NOT NULL REFERENCES saas_invoices(id),
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  method TEXT NOT NULL CHECK (method IN ('BKASH', 'NAGAD', 'ROCKET', 'BANK', 'MANUAL')),
  sender_number TEXT NOT NULL,
  trx_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  reference_note TEXT,
  status TEXT NOT NULL DEFAULT 'VERIFICATION_PENDING' CHECK (status IN ('VERIFICATION_PENDING', 'APPROVED', 'REJECTED')),
  submitted_by_user_id TEXT,
  verified_by_staff_id TEXT REFERENCES platform_staff(id),
  verified_at TEXT,
  rejection_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_saas_payments_status ON saas_payments(status, created_at);
CREATE INDEX IF NOT EXISTS idx_saas_payments_tenant ON saas_payments(tenant_id);

CREATE TABLE IF NOT EXISTS saas_refunds (
  id TEXT PRIMARY KEY,
  refund_number TEXT NOT NULL UNIQUE,
  payment_id TEXT NOT NULL REFERENCES saas_payments(id),
  invoice_id TEXT NOT NULL REFERENCES saas_invoices(id),
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  method TEXT NOT NULL CHECK (method IN ('BKASH', 'NAGAD', 'ROCKET', 'BANK', 'MANUAL')),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED', 'APPROVED', 'COMPLETED', 'REJECTED')),
  requested_by_staff_id TEXT NOT NULL REFERENCES platform_staff(id),
  processed_by_staff_id TEXT REFERENCES platform_staff(id),
  processed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 6. SMS Credit Ledger & Sender ID Requests
CREATE TABLE IF NOT EXISTS sms_ledger (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  delta_credits INTEGER NOT NULL,
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  kind TEXT NOT NULL CHECK (kind IN ('PURCHASE', 'GRANT', 'USAGE', 'ADJUSTMENT', 'REFUND')),
  reference_id TEXT,
  note TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sms_ledger_tenant ON sms_ledger(tenant_id, created_at);

CREATE TABLE IF NOT EXISTS sms_sender_requests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  sender_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  reviewed_by_staff_id TEXT REFERENCES platform_staff(id),
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 7. Operations: Tickets, Support Access Queue, Services, KB, Announcements, Data Requests, Settings, Audit
CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  ticket_number TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  subject TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'GENERAL',
  priority TEXT NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('LOW', 'NORMAL', 'HIGH', 'URGENT')),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'IN_PROGRESS', 'WAITING_CUSTOMER', 'RESOLVED', 'CLOSED')),
  assigned_staff_id TEXT REFERENCES platform_staff(id),
  created_by_user_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_support_tickets_tenant ON support_tickets(tenant_id, status);

CREATE TABLE IF NOT EXISTS ticket_messages (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  sender_type TEXT NOT NULL CHECK (sender_type IN ('TENANT', 'STAFF', 'SYSTEM')),
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  body TEXT NOT NULL,
  is_internal INTEGER NOT NULL DEFAULT 0 CHECK (is_internal IN (0, 1)),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ticket_messages_ticket ON ticket_messages(ticket_id, created_at);

CREATE TABLE IF NOT EXISTS support_access_requests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  ticket_id TEXT REFERENCES support_tickets(id),
  staff_id TEXT NOT NULL REFERENCES platform_staff(id),
  access_mode TEXT NOT NULL DEFAULT 'READ_ONLY' CHECK (access_mode IN ('READ_ONLY', 'READ_WRITE')),
  is_super_admin_override INTEGER NOT NULL DEFAULT 0 CHECK (is_super_admin_override IN (0, 1)),
  reason TEXT NOT NULL,
  ttl_minutes INTEGER NOT NULL DEFAULT 120 CHECK (ttl_minutes >= 5 AND ttl_minutes <= 480),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'REVOKED', 'EXPIRED')),
  approved_by_user_id TEXT,
  approved_at TEXT,
  expires_at TEXT,
  revoked_by_id TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_support_access_tenant ON support_access_requests(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_support_access_staff ON support_access_requests(staff_id, status);

CREATE TABLE IF NOT EXISTS service_requests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  service_type TEXT NOT NULL,
  title TEXT NOT NULL,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED')),
  assigned_staff_id TEXT REFERENCES platform_staff(id),
  scheduled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_articles (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  title_bn TEXT,
  category TEXT NOT NULL,
  body TEXT NOT NULL,
  body_bn TEXT,
  published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
  author_staff_id TEXT NOT NULL REFERENCES platform_staff(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_announcements (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  title_bn TEXT,
  body TEXT NOT NULL,
  body_bn TEXT,
  severity TEXT NOT NULL DEFAULT 'INFO' CHECK (severity IN ('INFO', 'WARNING', 'CRITICAL')),
  target_plan_code TEXT,
  published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
  starts_at TEXT,
  ends_at TEXT,
  author_staff_id TEXT NOT NULL REFERENCES platform_staff(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS data_requests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  kind TEXT NOT NULL CHECK (kind IN ('EXPORT', 'DELETE', 'RECTIFY')),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'REJECTED')),
  requested_by TEXT NOT NULL,
  handled_by_staff_id TEXT REFERENCES platform_staff(id),
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_by_staff_id TEXT REFERENCES platform_staff(id),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS saas_audit_log (
  id TEXT PRIMARY KEY,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('STAFF', 'TENANT', 'SYSTEM')),
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  tenant_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_saas_audit_created ON saas_audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_saas_audit_tenant ON saas_audit_log(tenant_id, created_at DESC);

-- 8. Seed canonical plans (FREE, COUNTER, PRO, PLUS), SMS add-on packs, and default payment instructions
INSERT OR IGNORE INTO plans (id, code, name, price_minor, features_json, max_users, status, created_at) VALUES
  ('01J0000000000000000000FREE', 'FREE', 'Free', 0, '["core.erp"]', 1, 'ACTIVE', '2026-12-01T00:00:00.000Z'),
  ('01J0000000000000000COUNTER', 'COUNTER', 'Counter', 19900, '["core.erp","counter.templates","counter.barcodes","notifications.sms"]', 2, 'ACTIVE', '2026-12-01T00:00:00.000Z'),
  ('01J00000000000000000000PRO', 'PRO', 'Pro', 39900, '["core.erp","counter.templates","counter.barcodes","notifications.sms","sales.quotations","interface.links","reports.medium","finance.reconciliation"]', 3, 'ACTIVE', '2026-12-01T00:00:00.000Z'),
  ('01J0000000000000000000PLUS', 'PLUS', 'Plus', 59900, '["core.erp","counter.templates","counter.barcodes","notifications.sms","sales.quotations","sales.online","interface.links","interface.details","reports.premium","finance.reconciliation","warranty.claims"]', 5, 'ACTIVE', '2026-12-01T00:00:00.000Z');

INSERT OR IGNORE INTO saas_addons (id, code, name, kind, price_minor, payload_json, status, created_at) VALUES
  ('01J000000000000000SMS00500', 'SMS_500', '500 SMS Credit Pack', 'SMS_PACK', 25000, '{"credits":500}', 'ACTIVE', '2026-12-01T00:00:00.000Z'),
  ('01J000000000000000SMS02000', 'SMS_2000', '2,000 SMS Credit Pack', 'SMS_PACK', 85000, '{"credits":2000}', 'ACTIVE', '2026-12-01T00:00:00.000Z'),
  ('01J000000000000000RPT0PLUS', 'REPORTS_PLUS', 'Reports Plus Add-on', 'FEATURE', 15000, '{"featureKey":"reports.plus"}', 'ACTIVE', '2026-12-01T00:00:00.000Z');

INSERT OR IGNORE INTO platform_settings (key, value_json, updated_by_staff_id, updated_at) VALUES
  ('payment_channels', '{"bkash":"01700-000000 (Merchant)","nagad":"01700-000000 (Merchant)","rocket":"01700-0000001","bank":"DBBL Corporate A/C 101-110-00001"}', NULL, '2026-12-01T00:00:00.000Z'),
  ('trial_days_default', '14', NULL, '2026-12-01T00:00:00.000Z'),
  ('grace_days_default', '7', NULL, '2026-12-01T00:00:00.000Z');
