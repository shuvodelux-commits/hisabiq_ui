import { DurableObject } from 'cloudflare:workers';
import type { WorkerEnv } from '../env.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import { isValidIanaTimezone } from '../auth/jwt.ts';
import { DEFAULT_GL_ACCOUNTS, SYSTEM_ROLES } from '../domain/permissions.ts';
import { DomainError, type RpcResult } from '../http/envelope.ts';
import { TENANT_MIGRATIONS } from './migrations.ts';

export interface ProvisionTenantInput {
  tenantId: string;
  businessName: string;
  timezone?: string;
  ownerUserId: string;
  ownerUsername: string;
  ownerDisplayName: string;
  ownerRoleCode?: string;
}

export interface MemberAccessView {
  tenantId: string;
  businessName: string;
  timezone: string;
  userId: string;
  username: string;
  displayName: string;
  roleCode: string;
  roleName: string;
  permissions: string[];
  glAccountsCount: number;
  rolesCount: number;
  defaultCashAccountId: string | null;
}

export interface SeedProductInput {
  id: string;
  sku: string;
  name: string;
  stockQtyMilli: number;
  unitCostSubminor: number;
  unitPriceMinor: number;
}

export interface SpikeSaleLineInput {
  productId: string;
  qtyMilli: number;
  unitPriceMinor: number;
}

export interface SpikeSalePaymentInput {
  accountCode: string;
  amountMinor: number;
}

export interface SpikeSaleInput {
  operationId: string;
  businessDate: string;
  actorId: string;
  customerId?: string;
  lines: readonly SpikeSaleLineInput[];
  payments: readonly SpikeSalePaymentInput[];
  failAfterJournalForTest?: boolean;
}

export interface SqlMetrics {
  rowsWritten: number;
  rowsRead: number;
  sqlStatements: number;
  durationMs: number;
}

export interface SpikeSaleReceipt {
  saleId: string;
  invoiceNo: string;
  subtotalMinor: number;
  paidMinor: number;
  dueMinor: number;
  cogsMinor: number;
  journalBalanced: boolean;
  replayed: boolean;
  metrics: SqlMetrics;
}

export interface TenantSnapshot {
  tenantId: string;
  schemaVersion: number;
  salesCount: number;
  saleLinesCount: number;
  journalEntriesCount: number;
  journalLinesCount: number;
  trialBalanceSignedSum: number;
  stockMovementsCount: number;
  auditEventsCount: number;
  outboxEventsCount: number;
  idempotencyCount: number;
  productsById: Record<
    string,
    { id: string; sku: string; name: string; stockQtyMilli: number; unitCostSubminor: number; unitPriceMinor: number }
  >;
}

const BUSINESS_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const encoder = new TextEncoder();

function isValidBusinessDate(value: string): boolean {
  const match = BUSINESS_DATE_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function assertSafeNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a non-negative safe integer`, 400, {
      field,
    });
  }
  return value;
}

function assertSafePositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a positive safe integer`, 400, {
      field,
    });
  }
  return value;
}

function roundHalfUpDiv(numerator: bigint, divisor: bigint): number {
  const result = (numerator + divisor / 2n) / divisor;
  if (result > BigInt(Number.MAX_SAFE_INTEGER) || result < 0n) {
    throw new DomainError('VALIDATION_ERROR', 'Calculated monetary value exceeds safe integer range', 400);
  }
  return Number(result);
}

async function sha256Hex(payload: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(payload));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function canonicalSaleFingerprintInput(input: SpikeSaleInput): string {
  return JSON.stringify({
    businessDate: input.businessDate,
    actorId: input.actorId,
    customerId: input.customerId ?? null,
    lines: input.lines.map((line) => ({
      productId: line.productId,
      qtyMilli: line.qtyMilli,
      unitPriceMinor: line.unitPriceMinor,
    })),
    payments: input.payments.map((payment) => ({
      accountCode: payment.accountCode.trim(),
      amountMinor: payment.amountMinor,
    })),
  });
}

export class TenantDO extends DurableObject<WorkerEnv> {
  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.runMigrations();
    });
  }

  private runMigrations(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )`);
    const applied = new Set<number>(
      sql
        .exec<{ version: number }>('SELECT version FROM schema_migrations')
        .toArray()
        .map((row) => row.version),
    );
    for (const migration of TENANT_MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      this.ctx.storage.transactionSync(() => {
        for (const stmt of migration.statements) {
          sql.exec(stmt);
        }
        sql.exec(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          migration.version,
          migration.name,
          new Date().toISOString(),
        );
      });
    }
  }

  private execTracked<T extends Record<string, SqlStorageValue>>(
    tracker: { rowsRead: number; rowsWritten: number; sqlStatements: number },
    query: string,
    ...bindings: SqlStorageValue[]
  ): T[] {
    const cursor = this.ctx.storage.sql.exec<T>(query, ...bindings);
    const rows = cursor.toArray();
    tracker.rowsRead += cursor.rowsRead;
    tracker.rowsWritten += cursor.rowsWritten;
    tracker.sqlStatements += 1;
    return rows;
  }

  private assertTenantOwner(
    tenantId: string,
    tracker?: { rowsRead: number; rowsWritten: number; sqlStatements: number },
  ): void {
    if (!isUlid(tenantId)) {
      throw new DomainError('INVALID_TENANT_ID', 'Tenant ID must be a valid ULID', 400);
    }
    const rows = tracker
      ? this.execTracked<{ value: string }>(tracker, "SELECT value FROM tenant_meta WHERE key = 'tenant_id'")
      : this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'tenant_id'").toArray();

    if (rows.length === 0) {
      throw new DomainError('TENANT_NOT_INITIALIZED', 'Tenant Durable Object has not been initialized', 404);
    }
    if (rows[0].value !== tenantId) {
      throw new DomainError('TENANT_MISMATCH', 'Cross-tenant access denied', 403);
    }
  }

  private async runRpc<T>(fn: () => Promise<T> | T): Promise<RpcResult<T>> {
    try {
      return { ok: true, data: await fn() };
    } catch (error) {
      if (error instanceof DomainError) {
        return { ok: false, error: error.toRpcError() };
      }
      throw error;
    }
  }

  async initTenant(tenantId: string): Promise<RpcResult<{ tenantId: string; schemaVersion: number }>> {
    return this.runRpc(() => {
      if (!isUlid(tenantId)) {
        throw new DomainError('INVALID_TENANT_ID', 'Tenant ID must be a valid ULID', 400);
      }
      const sql = this.ctx.storage.sql;
      this.ctx.storage.transactionSync(() => {
        const existing = sql
          .exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'tenant_id'")
          .toArray();
        if (existing.length > 0) {
          if (existing[0].value !== tenantId) {
            throw new DomainError('TENANT_MISMATCH', 'Durable Object already bound to another tenant', 403);
          }
          return;
        }
        sql.exec("INSERT INTO tenant_meta (key, value) VALUES ('tenant_id', ?)", tenantId);
        sql.exec("INSERT INTO tenant_meta (key, value) VALUES ('sale_seq', '0')");
      });
      const versionRow = sql
        .exec<{ max_v: number }>('SELECT COALESCE(MAX(version), 0) AS max_v FROM schema_migrations')
        .one();
      return { tenantId, schemaVersion: versionRow.max_v };
    });
  }

  async provisionTenant(
    input: ProvisionTenantInput,
  ): Promise<RpcResult<{ tenantId: string; schemaVersion: number; defaultCashAccountId: string }>> {
    return this.runRpc(() => {
      if (!isUlid(input.tenantId)) {
        throw new DomainError('INVALID_TENANT_ID', 'Tenant ID must be a valid ULID', 400);
      }
      if (!isUlid(input.ownerUserId)) {
        throw new DomainError('VALIDATION_ERROR', 'ownerUserId must be a valid ULID', 400);
      }
      const businessName = input.businessName.trim();
      const ownerUsername = input.ownerUsername.trim();
      const ownerDisplayName = input.ownerDisplayName.trim();
      const timezone = (input.timezone ?? 'Asia/Dhaka').trim();
      const ownerRoleCode = (input.ownerRoleCode ?? 'owner').trim().toLowerCase();

      if (!businessName || businessName.length > 200) {
        throw new DomainError('VALIDATION_ERROR', 'businessName must be 1..200 characters', 400);
      }
      if (!ownerUsername || !ownerDisplayName) {
        throw new DomainError('VALIDATION_ERROR', 'ownerUsername and ownerDisplayName are required', 400);
      }
      if (!isValidIanaTimezone(timezone)) {
        throw new DomainError('VALIDATION_ERROR', 'Invalid IANA timezone', 400);
      }

      const sql = this.ctx.storage.sql;
      const nowIso = new Date().toISOString();
      let defaultCashAccountId = '';

      this.ctx.storage.transactionSync(() => {
        const existing = sql
          .exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'tenant_id'")
          .toArray();
        if (existing.length > 0) {
          if (existing[0].value !== input.tenantId) {
            throw new DomainError('TENANT_MISMATCH', 'Durable Object already bound to another tenant', 403);
          }
          // Already provisioned for this tenant: return idempotently without mutating business_name, timezone, or users.
          const existingCash = sql
            .exec<{ id: string }>("SELECT id FROM money_accounts WHERE code = 'CASH:MAIN' LIMIT 1")
            .toArray();
          if (existingCash.length > 0) {
            defaultCashAccountId = existingCash[0].id;
            return;
          }
        }

        sql.exec("INSERT OR IGNORE INTO tenant_meta (key, value) VALUES ('tenant_id', ?)", input.tenantId);
        sql.exec("INSERT OR IGNORE INTO tenant_meta (key, value) VALUES ('sale_seq', '0')");
        sql.exec("INSERT OR IGNORE INTO tenant_meta (key, value) VALUES ('business_name', ?)", businessName);
        sql.exec("INSERT OR IGNORE INTO tenant_meta (key, value) VALUES ('timezone', ?)", timezone);

        sql.exec(
          `INSERT OR IGNORE INTO business_settings (key, value_json, updated_at)
           VALUES ('business', ?, ?)`,
          JSON.stringify({ businessName, timezone, currency: 'BDT', cashSessionEnabled: false }),
          nowIso,
        );

        // Seed default Bangladeshi Chart of Accounts
        for (const acct of DEFAULT_GL_ACCOUNTS) {
          sql.exec(
            `INSERT OR IGNORE INTO accounts_gl (code, name, kind, normal_side, is_system)
             VALUES (?, ?, ?, ?, 1)`,
            acct.code,
            acct.name,
            acct.kind,
            acct.normalSide,
          );
        }

        // Seed default Main Cash Drawer money account
        const existingCash = sql
          .exec<{ id: string }>("SELECT id FROM money_accounts WHERE code = 'CASH:MAIN'")
          .toArray();
        if (existingCash.length > 0) {
          defaultCashAccountId = existingCash[0].id;
        } else {
          defaultCashAccountId = generateUlid();
          sql.exec(
            `INSERT INTO money_accounts (id, code, name, type, gl_account_code, is_default, status, created_at)
             VALUES (?, 'CASH:MAIN', 'Main Cash', 'CASH', 'CASH:MAIN', 1, 'ACTIVE', ?)`,
            defaultCashAccountId,
            nowIso,
          );
        }

        // Seed default system roles and permissions
        const roleIdByCode = new Map<string, string>();
        for (const roleDef of SYSTEM_ROLES) {
          const found = sql
            .exec<{ id: string }>('SELECT id FROM roles WHERE code = ?', roleDef.code)
            .toArray();
          const roleId = found.length > 0 ? found[0].id : generateUlid();
          roleIdByCode.set(roleDef.code, roleId);
          if (found.length === 0) {
            sql.exec(
              'INSERT INTO roles (id, code, name, is_system, created_at) VALUES (?, ?, ?, 1, ?)',
              roleId,
              roleDef.code,
              roleDef.name,
              nowIso,
            );
          }
          for (const perm of roleDef.permissions) {
            sql.exec(
              'INSERT OR IGNORE INTO role_permissions (role_id, permission_code) VALUES (?, ?)',
              roleId,
              perm,
            );
          }
        }

        const assignedRoleId = roleIdByCode.get(ownerRoleCode);
        if (!assignedRoleId) {
          throw new DomainError('VALIDATION_ERROR', `Unknown role code: ${ownerRoleCode}`, 400);
        }

        sql.exec(
          `INSERT OR IGNORE INTO tenant_users (user_id, username, display_name, role_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?)`,
          input.ownerUserId,
          ownerUsername,
          ownerDisplayName,
          assignedRoleId,
          nowIso,
          nowIso,
        );
      });

      const versionRow = sql
        .exec<{ max_v: number }>('SELECT COALESCE(MAX(version), 0) AS max_v FROM schema_migrations')
        .one();
      return {
        tenantId: input.tenantId,
        schemaVersion: versionRow.max_v,
        defaultCashAccountId,
      };
    });
  }

  async getMemberAccess(tenantId: string, userId: string): Promise<RpcResult<MemberAccessView>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      if (!isUlid(userId)) {
        throw new DomainError('VALIDATION_ERROR', 'userId must be a valid ULID', 400);
      }
      const sql = this.ctx.storage.sql;
      const metaRows = sql
        .exec<{ key: string; value: string }>(
          "SELECT key, value FROM tenant_meta WHERE key IN ('business_name', 'timezone')",
        )
        .toArray();
      const meta = new Map(metaRows.map((r) => [r.key, r.value]));

      const userRows = sql
        .exec<{
          user_id: string;
          username: string;
          display_name: string;
          status: string;
          role_id: string;
          role_code: string;
          role_name: string;
        }>(
          `SELECT u.user_id, u.username, u.display_name, u.status, u.role_id, r.code AS role_code, r.name AS role_name
           FROM tenant_users u
           JOIN roles r ON r.id = u.role_id
           WHERE u.user_id = ?`,
          userId,
        )
        .toArray();

      if (userRows.length === 0) {
        throw new DomainError('FORBIDDEN', 'User is not a member of this business', 403);
      }
      const member = userRows[0];
      if (member.status !== 'ACTIVE') {
        throw new DomainError('ACCOUNT_DISABLED', 'User account is disabled in this business', 403);
      }

      const perms = sql
        .exec<{ permission_code: string }>(
          'SELECT permission_code FROM role_permissions WHERE role_id = ? ORDER BY permission_code',
          member.role_id,
        )
        .toArray()
        .map((r) => r.permission_code);

      const glAccountsCount = sql
        .exec<{ c: number }>('SELECT COUNT(*) AS c FROM accounts_gl')
        .one().c;
      const rolesCount = sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM roles').one().c;
      const cashRow = sql
        .exec<{ id: string }>(
          "SELECT id FROM money_accounts WHERE type = 'CASH' AND is_default = 1 AND status = 'ACTIVE' LIMIT 1",
        )
        .toArray();

      return {
        tenantId,
        businessName: meta.get('business_name') ?? 'HisabIQ Business',
        timezone: meta.get('timezone') ?? 'Asia/Dhaka',
        userId: member.user_id,
        username: member.username,
        displayName: member.display_name,
        roleCode: member.role_code,
        roleName: member.role_name,
        permissions: perms,
        glAccountsCount,
        rolesCount,
        defaultCashAccountId: cashRow[0]?.id ?? null,
      };
    });
  }

  async seedProduct(tenantId: string, product: SeedProductInput): Promise<RpcResult<{ id: string }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      if (!isUlid(product.id)) {
        throw new DomainError('VALIDATION_ERROR', 'Product ID must be a valid ULID', 400);
      }
      assertSafeNonNegativeInt(product.stockQtyMilli, 'stockQtyMilli');
      assertSafeNonNegativeInt(product.unitCostSubminor, 'unitCostSubminor');
      assertSafeNonNegativeInt(product.unitPriceMinor, 'unitPriceMinor');
      this.ctx.storage.sql.exec(
        `INSERT INTO products (id, sku, name, stock_qty_milli, unit_cost_subminor, unit_price_minor)
         VALUES (?, ?, ?, ?, ?, ?)`,
        product.id,
        product.sku.trim(),
        product.name.trim(),
        product.stockQtyMilli,
        product.unitCostSubminor,
        product.unitPriceMinor,
      );
      return { id: product.id };
    });
  }

  async postSpikeSale(tenantId: string, input: SpikeSaleInput): Promise<RpcResult<SpikeSaleReceipt>> {
    return this.runRpc(async () => {
      const startMs = performance.now();
      // Fail closed on cross-tenant requests before spending CPU on validation or SHA-256 hashing.
      this.assertTenantOwner(tenantId);

      if (!isUlid(input.operationId)) {
        throw new DomainError('INVALID_OPERATION_ID', 'operationId must be a valid ULID', 400);
      }
      if (!isUlid(input.actorId)) {
        throw new DomainError('VALIDATION_ERROR', 'actorId must be a valid ULID', 400);
      }
      if (input.customerId !== undefined && !isUlid(input.customerId)) {
        throw new DomainError('VALIDATION_ERROR', 'customerId must be a valid ULID', 400);
      }
      if (!isValidBusinessDate(input.businessDate)) {
        throw new DomainError('VALIDATION_ERROR', 'businessDate must be a valid YYYY-MM-DD calendar date', 400);
      }
    if (!Array.isArray(input.lines) || input.lines.length === 0) {
      throw new DomainError('VALIDATION_ERROR', 'At least one sale line is required', 400);
    }
    for (const line of input.lines) {
      if (!isUlid(line.productId)) {
        throw new DomainError('VALIDATION_ERROR', 'line.productId must be a valid ULID', 400);
      }
      assertSafePositiveInt(line.qtyMilli, 'line.qtyMilli');
      assertSafeNonNegativeInt(line.unitPriceMinor, 'line.unitPriceMinor');
    }
    if (!Array.isArray(input.payments)) {
      throw new DomainError('VALIDATION_ERROR', 'payments must be an array', 400);
    }
    for (const payment of input.payments) {
      if (typeof payment.accountCode !== 'string' || !payment.accountCode.trim()) {
        throw new DomainError('VALIDATION_ERROR', 'payment.accountCode is required', 400);
      }
      assertSafePositiveInt(payment.amountMinor, 'payment.amountMinor');
    }

    const requestHash = await sha256Hex(canonicalSaleFingerprintInput(input));
    const tracker = { rowsRead: 0, rowsWritten: 0, sqlStatements: 0 };

    const coreResult = this.ctx.storage.transactionSync(() => {
      this.assertTenantOwner(tenantId, tracker);

      // 1. Idempotency check
      const existingIdem = this.execTracked<{ request_hash: string; response_json: string }>(
        tracker,
        'SELECT request_hash, response_json FROM idempotency_keys WHERE operation_id = ?',
        input.operationId,
      );
      if (existingIdem.length > 0) {
        if (existingIdem[0].request_hash !== requestHash) {
          throw new DomainError(
            'IDEMPOTENCY_KEY_REUSED',
            'Idempotency key was already used with a different request payload',
            409,
          );
        }
        const stored = JSON.parse(existingIdem[0].response_json) as Omit<
          SpikeSaleReceipt,
          'replayed' | 'metrics'
        >;
        return { ...stored, replayed: true };
      }

      // 2. Validate stock & compute authoritative integer poisha totals
      let subtotalMinor = 0;
      let cogsMinor = 0;
      const computedLines: Array<{
        lineId: string;
        lineNo: number;
        productId: string;
        qtyMilli: number;
        unitPriceMinor: number;
        lineTotalMinor: number;
        unitCostSubminor: number;
        nextStockMilli: number;
      }> = [];

      const stockCache = new Map<string, { stockQtyMilli: number; unitCostSubminor: number }>();

      for (let idx = 0; idx < input.lines.length; idx += 1) {
        const line = input.lines[idx];
        let product = stockCache.get(line.productId);
        if (!product) {
          const rows = this.execTracked<{ stock_qty_milli: number; unit_cost_subminor: number }>(
            tracker,
            'SELECT stock_qty_milli, unit_cost_subminor FROM products WHERE id = ?',
            line.productId,
          );
          if (rows.length === 0) {
            throw new DomainError('PRODUCT_NOT_FOUND', `Product ${line.productId} not found`, 404);
          }
          product = {
            stockQtyMilli: rows[0].stock_qty_milli,
            unitCostSubminor: rows[0].unit_cost_subminor,
          };
          stockCache.set(line.productId, product);
        }

        if (product.stockQtyMilli < line.qtyMilli) {
          throw new DomainError('INSUFFICIENT_STOCK', `Insufficient stock for product ${line.productId}`, 409);
        }

        // Exact integer arithmetic:
        // qty (x1000) * unitPriceMinor (poisha x100) / 1000 -> poisha (half-up)
        const lineTotalMinor = roundHalfUpDiv(BigInt(line.qtyMilli) * BigInt(line.unitPriceMinor), 1_000n);
        // qty (x1000) * unitCostSubminor (taka x10000 = poisha x100) / 100_000 -> poisha (half-up)
        const lineCogsMinor = roundHalfUpDiv(
          BigInt(line.qtyMilli) * BigInt(product.unitCostSubminor),
          100_000n,
        );

        const nextStockMilli = product.stockQtyMilli - line.qtyMilli;
        product.stockQtyMilli = nextStockMilli;

        subtotalMinor += lineTotalMinor;
        cogsMinor += lineCogsMinor;
        if (!Number.isSafeInteger(subtotalMinor) || !Number.isSafeInteger(cogsMinor)) {
          throw new DomainError('VALIDATION_ERROR', 'Invoice total exceeds safe integer range', 400);
        }

        computedLines.push({
          lineId: generateUlid(),
          lineNo: idx + 1,
          productId: line.productId,
          qtyMilli: line.qtyMilli,
          unitPriceMinor: line.unitPriceMinor,
          lineTotalMinor,
          unitCostSubminor: product.unitCostSubminor,
          nextStockMilli,
        });
      }

      const paidMinor = input.payments.reduce((acc, p) => acc + p.amountMinor, 0);
      if (paidMinor > subtotalMinor) {
        throw new DomainError('OVERPAYMENT_NOT_ALLOWED', 'Payments exceed invoice subtotal', 400);
      }
      const dueMinor = subtotalMinor - paidMinor;

      // 3. Build balanced double-entry journal lines (debit positive, credit negative)
      const journalLines: Array<{ accountCode: string; amountSignedMinor: number }> = [];
      for (const payment of input.payments) {
        journalLines.push({ accountCode: payment.accountCode.trim(), amountSignedMinor: payment.amountMinor });
      }
      if (dueMinor > 0) {
        journalLines.push({ accountCode: 'AR', amountSignedMinor: dueMinor });
      }
      if (subtotalMinor > 0) {
        journalLines.push({ accountCode: 'SALES_REVENUE', amountSignedMinor: -subtotalMinor });
      }
      if (cogsMinor > 0) {
        journalLines.push({ accountCode: 'COGS', amountSignedMinor: cogsMinor });
        journalLines.push({ accountCode: 'INVENTORY', amountSignedMinor: -cogsMinor });
      }

      const signedSum = journalLines.reduce((acc, row) => acc + row.amountSignedMinor, 0);
      if (signedSum !== 0) {
        throw new DomainError('UNBALANCED_JOURNAL', 'Journal entry does not balance to zero', 500);
      }

      // 4. Allocate monotonic invoice sequence & persist everything in one atomic transactionSync
      const seqRows = this.execTracked<{ value: string }>(
        tracker,
        "SELECT value FROM tenant_meta WHERE key = 'sale_seq'",
      );
      const nextSeq = (seqRows.length > 0 ? Number(seqRows[0].value) : 0) + 1;
      this.execTracked(
        tracker,
        "INSERT OR REPLACE INTO tenant_meta (key, value) VALUES ('sale_seq', ?)",
        String(nextSeq),
      );

      const nowIso = new Date().toISOString();
      const saleId = generateUlid();
      const invoiceNo = `INV-${String(nextSeq).padStart(6, '0')}`;
      const journalEntryId = generateUlid();

      this.execTracked(
        tracker,
        `INSERT INTO sales (id, invoice_no, business_date, customer_id, subtotal_minor, paid_minor, due_minor, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'POSTED', ?)`,
        saleId,
        invoiceNo,
        input.businessDate,
        input.customerId ?? null,
        subtotalMinor,
        paidMinor,
        dueMinor,
        nowIso,
      );

      for (const line of computedLines) {
        this.execTracked(
          tracker,
          `INSERT INTO sale_lines (id, sale_id, line_no, product_id, qty_milli, unit_price_minor, line_total_minor, unit_cost_subminor)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          line.lineId,
          saleId,
          line.lineNo,
          line.productId,
          line.qtyMilli,
          line.unitPriceMinor,
          line.lineTotalMinor,
          line.unitCostSubminor,
        );
        this.execTracked(
          tracker,
          `INSERT INTO stock_movements (id, product_id, source_type, source_id, qty_delta_milli, unit_cost_subminor, created_at)
           VALUES (?, ?, 'SALE', ?, ?, ?, ?)`,
          generateUlid(),
          line.productId,
          saleId,
          -line.qtyMilli,
          line.unitCostSubminor,
          nowIso,
        );
      }

      // One UPDATE per distinct product avoids redundant SQLite row writes when the same SKU appears on multiple lines.
      for (const [productId, state] of stockCache.entries()) {
        this.execTracked(
          tracker,
          'UPDATE products SET stock_qty_milli = ? WHERE id = ?',
          state.stockQtyMilli,
          productId,
        );
      }

      if (journalLines.length > 0) {
        this.execTracked(
          tracker,
          `INSERT INTO journal_entries (id, source_type, source_id, business_date, created_at)
           VALUES (?, 'SALE', ?, ?, ?)`,
          journalEntryId,
          saleId,
          input.businessDate,
          nowIso,
        );

        for (const jLine of journalLines) {
          this.execTracked(
            tracker,
            `INSERT INTO journal_lines (id, entry_id, account_code, amount_signed_minor)
             VALUES (?, ?, ?, ?)`,
            generateUlid(),
            journalEntryId,
            jLine.accountCode,
            jLine.amountSignedMinor,
          );
        }
      }

      // Phase 0 test-only rollback verification hook (verifies transactionSync rolls back all prior writes)
      if (input.failAfterJournalForTest) {
        throw new DomainError('INJECTED_ROLLBACK', 'Forced failure after journal writes', 500);
      }

      const storedReceipt = {
        saleId,
        invoiceNo,
        subtotalMinor,
        paidMinor,
        dueMinor,
        cogsMinor,
        journalBalanced: true,
      };

      this.execTracked(
        tracker,
        `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
         VALUES (?, 'SALE_POSTED', ?, ?, ?, ?)`,
        generateUlid(),
        saleId,
        input.actorId,
        JSON.stringify({ invoiceNo, subtotalMinor, paidMinor, dueMinor }),
        nowIso,
      );

      this.execTracked(
        tracker,
        `INSERT INTO outbox_events (id, topic, payload_json, status, created_at)
         VALUES (?, 'sale.posted', ?, 'PENDING', ?)`,
        generateUlid(),
        JSON.stringify({ saleId, invoiceNo }),
        nowIso,
      );

      this.execTracked(
        tracker,
        `INSERT INTO idempotency_keys (operation_id, request_hash, status_code, response_json, created_at)
         VALUES (?, ?, 201, ?, ?)`,
        input.operationId,
        requestHash,
        JSON.stringify(storedReceipt),
        nowIso,
      );

      return { ...storedReceipt, replayed: false };
    });

      return {
        ...coreResult,
        metrics: {
          rowsWritten: tracker.rowsWritten,
          rowsRead: tracker.rowsRead,
          sqlStatements: tracker.sqlStatements,
          durationMs: performance.now() - startMs,
        },
      };
    });
  }

  async getSnapshot(tenantId: string): Promise<RpcResult<TenantSnapshot>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const sql = this.ctx.storage.sql;
      const count = (table: string): number =>
        sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM ${table}`).one().c;

      const schemaVersion = sql
        .exec<{ v: number }>('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations')
        .one().v;
      const trialBalanceSignedSum = sql
        .exec<{ s: number }>('SELECT COALESCE(SUM(amount_signed_minor), 0) AS s FROM journal_lines')
        .one().s;
      const productRows = sql
        .exec<{
          id: string;
          sku: string;
          name: string;
          stock_qty_milli: number;
          unit_cost_subminor: number;
          unit_price_minor: number;
        }>('SELECT id, sku, name, stock_qty_milli, unit_cost_subminor, unit_price_minor FROM products')
        .toArray();

      const productsById: TenantSnapshot['productsById'] = {};
      for (const row of productRows) {
        productsById[row.id] = {
          id: row.id,
          sku: row.sku,
          name: row.name,
          stockQtyMilli: row.stock_qty_milli,
          unitCostSubminor: row.unit_cost_subminor,
          unitPriceMinor: row.unit_price_minor,
        };
      }

      return {
        tenantId,
        schemaVersion,
        salesCount: count('sales'),
        saleLinesCount: count('sale_lines'),
        journalEntriesCount: count('journal_entries'),
        journalLinesCount: count('journal_lines'),
        trialBalanceSignedSum,
        stockMovementsCount: count('stock_movements'),
        auditEventsCount: count('audit_events'),
        outboxEventsCount: count('outbox_events'),
        idempotencyCount: count('idempotency_keys'),
        productsById,
      };
    });
  }
}
