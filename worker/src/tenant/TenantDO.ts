import { DurableObject } from 'cloudflare:workers';
import type { WorkerEnv } from '../env.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import { isValidIanaTimezone } from '../auth/jwt.ts';
import { DEFAULT_GL_ACCOUNTS, ALL_PERMISSIONS, SYSTEM_ROLES } from '../domain/permissions.ts';
import {
  SUPPORTED_TIMEZONES,
  buildDefaultInvoiceSettings,
  buildPermissionCatalogue,
  buildSettingsCatalogue,
  exceedsRefundCap,
  validateInvoiceSettingsPatch,
  type InvoiceSettingsDto,
  type PermissionDescriptor,
  type SettingDescriptor,
} from '../domain/settingsCatalog.ts';
import { DomainError, type RpcResult } from '../http/envelope.ts';
import { assertCatalogKind } from '../domain/catalogValidation.ts';
import {
  decryptBackupPayload,
  encryptBackupPayload,
  isEncryptedBackupEnvelope,
  isoWeekKey,
  validateBackupPassphrase,
} from '../domain/backupCrypto.ts';
import {
  assertPeriodOpenTx,
  buildTenantBackupArchive,
  closePeriodTx,
  collectTenantUsageTelemetry,
  listBackupHistory,
  listPeriods,
  parseAndVerifyArchive,
  readBackupSecretHash,
  readBackupStatus,
  readTenantBusinessName,
  recordBackupHistoryTx,
  reopenPeriodTx,
  resetTenantBusinessTx,
  restoreTenantSnapshotTx,
  setBackupSecretHashTx,
  touchTenantWriteTx,
  type AccountingPeriodRow,
  type BackupHistoryRow,
  type BackupInspectResult,
  type BackupStatusResult,
  type PeriodListResult,
  type TenantBackupArchive,
  type TenantUsageTelemetry,
} from './backupPeriodStore.ts';
import { TENANT_MIGRATIONS } from './migrations.ts';
import {
  catalogManagePermission,
  createCatalogEntryTx,
  ensureDefaultLocation,
  seedDefaultUnitsOnce,
  fullEditCatalogMetadataV1Tx,
  patchCatalogMetadataV1Tx,
  readCatalogLifecycleV1,
  readCatalogMetadataV1,
  readCatalogSettingsUsageV1,
  readLegacyCatalog,
  removeCatalogEntryTx,
  renameCatalogEntryTx,
  type CatalogLifecycleV1View,
  type CatalogMetadataV1View,
  type CatalogSettingsUsageV1View,
  type CatalogStoreContext,
  type LegacyCatalogView,
} from './catalogStore.ts';
import {
  createRichProductTx,
  createSimpleProductTx,
  generateProductBarcodeTx,
  getProductById,
  getProductImageMetaTx,
  getRichProductById,
  importProductsBatchTx,
  listProductsQuery,
  readUnitProfiles,
  replaceProductUnitProfilesTx,
  setProductImageMetaTx,
  setProductStatusTx,
  updateRichProductTx,
  updateSimpleProductTx,
  type ImportBatchReceipt,
  type ProductListQuery,
  type ProductListResult,
  type ProductStoreContext,
  type ProductUnitProfileDto,
  type RichProductDto,
  type ServerProductDto,
} from './productStore.ts';
import {
  createInventoryAdjustmentTx,
  readInventoryAdjustments,
  readInventoryLots,
  readInventoryOverview,
  type InventoryAdjustmentRecordDto,
  type InventoryAdjustmentRowDto,
  type InventoryLotPageDto,
  type InventoryLotsQuery,
  type InventoryMovementDto,
  type InventoryReportQuery,
  type InventoryStockRowDto,
  type InventoryStoreContext,
} from './inventoryStore.ts';
import type { PermissionCode } from '../domain/permissions.ts';
import {
  correctHistoricalPartyOpeningTx,
  createCustomerGroupTx,
  createHistoricalPartyOpeningTx,
  createTradingPartyV2Tx,
  deleteCustomerGroupTx,
  editTradingPartyNamePhoneV2Tx,
  editTradingPartyProfileV2Tx,
  getTradingPartyDetail,
  importTradingPartiesBatchTx,
  listCustomerGroups,
  listTradingParties,
  readHistoricalPartyOpening,
  readPartySetupView,
  readTradingPartyLedger,
  renameCustomerGroupTx,
  setTradingPartyStatusV2Tx,
  type CustomerGroupDto,
  type HistoricalPartyOpeningDto,
  type PartyImportReceiptDto,
  type PartySetupDto,
  type PartyStoreContext,
  type PartyV2MutationReceiptDto,
  type TradingLedgerDto,
  type TradingPartyDto,
  type TradingPartyListResult,
} from './partyStore.ts';
import {
  closeCashDayTx,
  createMoneyAccountTx,
  createMoneyMovementTx,
  getCashDayStatus,
  listCustomerPayments,
  listDailyCashHistory,
  listMoneyAccounts,
  listMoneyMovements,
  listSupplierPayments,
  patchMoneyAccountTx,
  readMoneyAccountStatement,
  recordCustomerPaymentTx,
  recordSupplierPaymentTx,
  reopenCashDayTx,
  startCashDayTx,
  voidCustomerPaymentTx,
  voidSupplierPaymentTx,
  type CashDaySessionDto,
  type CashDayStatusDto,
  type CustomerPaymentDto,
  type CustomerPaymentListDto,
  type DailyCashHistoryDto,
  type MoneyAccountDto,
  type MoneyAccountListDto,
  type MoneyAccountStatementDto,
  type MoneyMovementListDto,
  type MoneyStoreContext,
  type PostedMoneyTransferDto,
  type SupplierPaymentDto,
  type SupplierPaymentListDto,
} from './moneyStore.ts';
import {
  createSaleDraftTx,
  deleteSaleDraftTx,
  listSaleDrafts,
  listSalesInvoices,
  listSalesReturns,
  postSaleTx,
  postSalesReturnTx,
  readCustomerStanding,
  readPosProducts,
  readReturnableSale,
  readSaleDraftDetail,
  readSaleInvoiceDetail,
  readSalesReturnDetail,
  updateSaleDraftTx,
  voidSaleTx,
  type CustomerStandingDto,
  type PosProductListDto,
  type ReturnableSaleDto,
  type SaleDetailDto,
  type SaleDraftDetailDto,
  type SaleDraftDto,
  type SalesInvoicesListDto,
  type SalesReturnDto,
  type SalesReturnHistoryDto,
  type SaleStoreContext,
} from './saleStore.ts';
import {
  createQuotationTx,
  deleteQuotationDraftTx,
  duplicateQuotationTx,
  listQuotations,
  readQuotationConversionPreview,
  readQuotationDetail,
  transitionQuotationStatusTx,
  updateQuotationTx,
  type QuotationConversionPreviewDto,
  type QuotationDetailDto,
  type QuotationListResultDto,
  type QuotationStoreContext,
} from './quotationStore.ts';
import {
  createWarrantyClaimTx,
  listAvailableProductSerials,
  listWarrantyClaims,
  lookupWarrantyCandidates,
  moveWarrantyClaimTx,
  readPurchaseSerialProgress,
  readWarrantyClaimDetail,
  recordPurchaseSerialsTx,
  type AvailableSerialsListDto,
  type PurchaseSerialProgressDto,
  type RecordPurchaseSerialsResultDto,
  type WarrantyClaimDetailDto,
  type WarrantyClaimListResultDto,
  type WarrantyLookupResultDto,
  type WarrantyStoreContext,
} from './warrantyStore.ts';
import {
  addPurchaseLandedCostTx,
  createPurchaseDraftTx,
  listPurchaseDrafts,
  listPurchaseReturns,
  listPurchases,
  postPurchaseReturnTx,
  postPurchaseTx,
  readPurchaseDetail,
  readPurchaseDraftDetail,
  readPurchaseReturnDetail,
  readReturnablePurchase,
  recyclePurchaseDraftTx,
  restorePurchaseDraftTx,
  updatePurchaseDraftTx,
  voidPurchaseTx,
  type PurchaseDetailDto,
  type PurchaseDraftDto,
  type PurchaseListResponseDto,
  type PurchaseReturnDto,
  type PurchaseReturnHistoryDto,
  type ReturnablePurchaseDto,
} from './purchaseStore.ts';
import {
  createExpenseCategoryTx,
  createExpenseTx,
  ensureDefaultExpenseCategories,
  listExpenseCategories,
  listExpenses,
  readExpenseDetail,
  settleExpensePaymentTx,
  updateExpenseCategoryTx,
  voidExpenseTx,
  type ExpenseCategoryDto,
  type ExpenseDetailDto,
  type ExpenseListDto,
} from './expenseStore.ts';
import {
  archiveEligibleEntityTx,
  getRecycleBinEntry,
  listRecycleBinEntries,
  purgeExpiredRecycleBinTx,
  purgeRecycleBinEntryTx,
  restoreRecycleBinEntryTx,
  type RecycleBinDetailDto,
  type RecycleBinEntryDto,
  type RecycleBinListResult,
} from './recycleBinStore.ts';
import {
  approveOfflineDeviceTx,
  buildOfflineSnapshot,
  forceRevokeOfflineDeviceTx,
  getOfflineDeviceUsers,
  getOfflineStatus,
  getSyncStatus,
  listOfflineDevices,
  listSyncConflicts,
  pullSyncChanges,
  pushSyncOperations,
  registerOfflineDeviceTx,
  renameOfflineDeviceTx,
  replaceOfflineWriterTx,
  reportOfflineGateTx,
  reportOfflineSnapshotTx,
  requestOfflineWriteTx,
  resolveSyncConflict,
  revokeOfflineDeviceTx,
  setOfflineDeviceUsersTx,
  type OfflineDeviceDto,
  type OfflineDeviceUsersDto,
  type OfflineSnapshotDto,
  type OfflineStatusResponseDto,
  type SyncConflictDto,
  type SyncPullResponseDto,
  type SyncPushResponseDto,
  type SyncStatusDto,
} from './offlineSyncStore.ts';
import {
  listAuditLedger,
  listDaybook,
  readDashboardSummary,
  runGlobalSearch,
  type AuditLedgerDto,
  type DashboardSummaryDto,
  type DaybookDto,
  type GlobalSearchDto,
} from './opsStore.ts';
import {
  assertReconciliationUploadPermission,
  completeReconciliationTx,
  confirmStatementTx,
  listReconciliations,
  readReconciliationFileMeta,
  readReconciliationWorkspace,
  recordUploadedStatementFileTx,
  removeReconciliationMatchTx,
  reopenReconciliationTx,
  saveReconciliationMatchTx,
  startReconciliationTx,
  type ReconciliationFileMetaDto,
} from './reconciliationStore.ts';
import type {
  ParsedStatementResult,
  ReconciliationListDto,
  ReconciliationStatus,
  ReconciliationWorkspaceDto,
  StatementPreviewDto,
} from '../domain/reconciliationValidation.ts';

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
    const res = await this.runRpc(() => {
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
            `INSERT INTO money_accounts (
               id, code, name, name_norm, type, gl_account_code, is_default, is_drawer, status, version, created_at, updated_at
             ) VALUES (?, 'CASH:MAIN', 'Main Cash', 'main cash', 'CASH', 'CASH:MAIN', 1, 1, 'ACTIVE', 1, ?, ?)`,
            defaultCashAccountId,
            nowIso,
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
            const unlimitedRefund = roleDef.code === 'owner' || roleDef.code === 'manager';
            sql.exec(
              `INSERT INTO roles (id, code, name, is_system, cash_refund_per_return_minor, cash_refund_per_day_minor, created_at)
               VALUES (?, ?, ?, 1, ?, ?, ?)`,
              roleId,
              roleDef.code,
              roleDef.name,
              unlimitedRefund ? null : 0,
              unlimitedRefund ? null : 0,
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

        const ownerPhone = /^01[3-9]\d{8}$/.test(ownerUsername) ? ownerUsername : null;
        sql.exec(
          `INSERT OR IGNORE INTO tenant_users (user_id, username, display_name, email, phone, role_id, status, created_at, updated_at)
           VALUES (?, ?, ?, NULL, ?, ?, 'ACTIVE', ?, ?)`,
          input.ownerUserId,
          ownerUsername,
          ownerDisplayName,
          ownerPhone,
          assignedRoleId,
          nowIso,
          nowIso,
        );

        ensureDefaultLocation(sql, nowIso);
        seedDefaultUnitsOnce(sql, nowIso);
        ensureDefaultExpenseCategories(sql);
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
    if (res.ok) {
      await this.ensureMaintenanceAlarmScheduled();
    }
    return res;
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
          "SELECT id FROM money_accounts WHERE type = 'CASH' AND status = 'ACTIVE' ORDER BY is_drawer DESC, is_default DESC, id ASC LIMIT 1",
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

      assertPeriodOpenTx(this.ctx.storage.sql, input.businessDate, 'post sale');
      touchTenantWriteTx(this.ctx.storage.sql, nowIso);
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

  // ==================== Phase 2A: Settings, Team, Roles & Invoice Settings ====================

  private getActorAuthority(actorId: string): {
    roleId: string;
    roleCode: string;
    permissions: Set<string>;
    cashRefundPerReturnMinor: number | null;
    cashRefundPerDayMinor: number | null;
  } {
    if (!isUlid(actorId)) {
      throw new DomainError('UNAUTHORIZED', 'Invalid actor identity', 401);
    }
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<{
        status: string;
        role_id: string;
        role_code: string;
        cash_refund_per_return_minor: number | null;
        cash_refund_per_day_minor: number | null;
      }>(
        `SELECT u.status, u.role_id, r.code AS role_code,
                r.cash_refund_per_return_minor, r.cash_refund_per_day_minor
         FROM tenant_users u
         JOIN roles r ON r.id = u.role_id
         WHERE u.user_id = ?`,
        actorId,
      )
      .toArray();
    if (rows.length === 0 || rows[0].status !== 'ACTIVE') {
      throw new DomainError('FORBIDDEN', 'Account is not active in this business', 403);
    }
    const actor = rows[0];
    const permRows = sql
      .exec<{ permission_code: string }>(
        'SELECT permission_code FROM role_permissions WHERE role_id = ?',
        actor.role_id,
      )
      .toArray();
    return {
      roleId: actor.role_id,
      roleCode: actor.role_code,
      permissions: new Set(permRows.map((p) => p.permission_code)),
      cashRefundPerReturnMinor: actor.cash_refund_per_return_minor,
      cashRefundPerDayMinor: actor.cash_refund_per_day_minor,
    };
  }

  private assertActorPermission(actorId: string, permission: string): ReturnType<TenantDO['getActorAuthority']> {
    const actor = this.getActorAuthority(actorId);
    if (!actor.permissions.has(permission)) {
      throw new DomainError('FORBIDDEN', `Missing required permission: ${permission}`, 403);
    }
    return actor;
  }

  private assertCanDelegateRole(
    actor: ReturnType<TenantDO['getActorAuthority']>,
    targetRole: {
      code: string;
      permissions: readonly string[];
      cashRefundPerReturnMinor: number | null;
      cashRefundPerDayMinor: number | null;
    },
  ): void {
    if (targetRole.code === 'owner' && actor.roleCode !== 'owner') {
      throw new DomainError('FORBIDDEN', 'Only an Owner can assign the Owner role', 403);
    }
    if (actor.roleCode === 'owner') return;

    for (const perm of targetRole.permissions) {
      if (!actor.permissions.has(perm)) {
        throw new DomainError(
          'FORBIDDEN',
          `Cannot delegate permission you do not hold: ${perm}`,
          403,
        );
      }
    }
    if (
      exceedsRefundCap(targetRole.cashRefundPerReturnMinor, actor.cashRefundPerReturnMinor) ||
      exceedsRefundCap(targetRole.cashRefundPerDayMinor, actor.cashRefundPerDayMinor)
    ) {
      throw new DomainError(
        'FORBIDDEN',
        'Cannot delegate cash refund caps above your own role limit',
        403,
      );
    }
  }

  private assertCanManageTargetUser(
    actor: ReturnType<TenantDO['getActorAuthority']>,
    targetRole: {
      code: string;
      permissions: readonly string[];
      cashRefundPerReturnMinor: number | null;
      cashRefundPerDayMinor: number | null;
    },
  ): void {
    if (targetRole.code === 'owner' && actor.roleCode !== 'owner') {
      throw new DomainError('FORBIDDEN', 'Only an Owner can manage an Owner account', 403);
    }
    if (actor.roleCode === 'owner') return;

    for (const perm of targetRole.permissions) {
      if (!actor.permissions.has(perm)) {
        throw new DomainError(
          'FORBIDDEN',
          'Cannot manage a user or role whose permissions exceed your own authority',
          403,
        );
      }
    }
    if (
      exceedsRefundCap(targetRole.cashRefundPerReturnMinor, actor.cashRefundPerReturnMinor) ||
      exceedsRefundCap(targetRole.cashRefundPerDayMinor, actor.cashRefundPerDayMinor)
    ) {
      throw new DomainError(
        'FORBIDDEN',
        'Cannot manage a user or role whose cash refund cap exceeds your own authority',
        403,
      );
    }
  }

  private writeAudit(
    eventType: string,
    sourceId: string,
    actorId: string,
    payload: unknown,
    nowIso: string,
  ): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      generateUlid(),
      eventType,
      sourceId,
      actorId,
      JSON.stringify(payload),
      nowIso,
    );
    touchTenantWriteTx(this.ctx.storage.sql, nowIso);
  }

  private syncLegacyBusinessSettingsRow(
    patch: { businessName?: string; timezone?: string; cashSessionEnabled?: boolean },
    nowIso: string,
  ): void {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<{ value_json: string }>("SELECT value_json FROM business_settings WHERE key = 'business'")
      .toArray();
    let current: Record<string, unknown> = {
      businessName: 'HisabIQ Business',
      timezone: 'Asia/Dhaka',
      currency: 'BDT',
      cashSessionEnabled: false,
    };
    if (rows.length > 0) {
      try {
        const parsed: unknown = JSON.parse(rows[0].value_json);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          current = { ...current, ...(parsed as Record<string, unknown>) };
        }
      } catch {
        // Keep defaults on malformed legacy JSON
      }
    }
    const next = {
      ...current,
      ...(patch.businessName !== undefined ? { businessName: patch.businessName } : {}),
      ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
      ...(patch.cashSessionEnabled !== undefined ? { cashSessionEnabled: patch.cashSessionEnabled } : {}),
    };
    sql.exec(
      `INSERT INTO business_settings (key, value_json, updated_at)
       VALUES ('business', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      JSON.stringify(next),
      nowIso,
    );
  }

  private readSettingsView(): {
    businessName: string;
    timezone: string;
    supportedTimezones: string[];
    catalogue: SettingDescriptor[];
    values: Record<string, string>;
  } {
    const sql = this.ctx.storage.sql;
    const metaRows = sql
      .exec<{ key: string; value: string }>(
        "SELECT key, value FROM tenant_meta WHERE key IN ('business_name', 'timezone')",
      )
      .toArray();
    const meta = new Map(metaRows.map((r) => [r.key, r.value]));
    const businessName = meta.get('business_name') ?? 'HisabIQ Business';
    const timezone = meta.get('timezone') ?? 'Asia/Dhaka';
    const supportedTimezones: string[] = [...SUPPORTED_TIMEZONES];
    if (!supportedTimezones.includes(timezone)) {
      supportedTimezones.unshift(timezone);
    }

    const catalogue = buildSettingsCatalogue();
    const values: Record<string, string> = {};
    for (const item of catalogue) {
      values[item.key] = item.defaultValue;
    }

    const savedRows = sql
      .exec<{ key: string; value_json: string }>('SELECT key, value_json FROM business_settings')
      .toArray();
    for (const row of savedRows) {
      if (row.key.startsWith('setting:')) {
        const settingKey = row.key.slice('setting:'.length);
        try {
          const parsed: unknown = JSON.parse(row.value_json);
          if (typeof parsed === 'string') {
            values[settingKey] = parsed;
          }
        } catch {
          // Ignore malformed legacy entry
        }
      }
    }

    return {
      businessName,
      timezone,
      supportedTimezones,
      catalogue,
      values,
    };
  }

  private readUserDto(userId: string): {
    id: string;
    username: string;
    displayName: string;
    email: string | null;
    phone: string | null;
    roleId: string;
    roleName: string;
    disabled: boolean;
    hasPassword: boolean;
  } | null {
    const rows = this.ctx.storage.sql
      .exec<{
        user_id: string;
        username: string;
        display_name: string;
        email: string | null;
        phone: string | null;
        role_id: string;
        role_name: string;
        status: string;
      }>(
        `SELECT u.user_id, u.username, u.display_name, u.email, u.phone, u.role_id, r.name AS role_name, u.status
         FROM tenant_users u
         JOIN roles r ON r.id = u.role_id
         WHERE u.user_id = ?`,
        userId,
      )
      .toArray();
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      id: r.user_id,
      username: r.username,
      displayName: r.display_name,
      email: r.email ?? null,
      phone: r.phone ?? (/^01[3-9]\d{8}$/.test(r.username) ? r.username : null),
      roleId: r.role_id,
      roleName: r.role_name,
      disabled: r.status !== 'ACTIVE',
      hasPassword: true,
    };
  }

  private readRoleDto(roleId: string): {
    id: string;
    code: string;
    name: string;
    isSystem: boolean;
    locked: boolean;
    permissions: string[];
    cashRefundPerReturnMinor: number | null;
    cashRefundPerDayMinor: number | null;
    userCount: number;
  } | null {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<{
        id: string;
        code: string;
        name: string;
        is_system: number;
        cash_refund_per_return_minor: number | null;
        cash_refund_per_day_minor: number | null;
      }>(
        'SELECT id, code, name, is_system, cash_refund_per_return_minor, cash_refund_per_day_minor FROM roles WHERE id = ?',
        roleId,
      )
      .toArray();
    if (rows.length === 0) return null;
    const r = rows[0];
    const permissions = sql
      .exec<{ permission_code: string }>(
        'SELECT permission_code FROM role_permissions WHERE role_id = ? ORDER BY permission_code',
        roleId,
      )
      .toArray()
      .map((p) => p.permission_code);
    const userCount = sql
      .exec<{ c: number }>('SELECT COUNT(*) AS c FROM tenant_users WHERE role_id = ?', roleId)
      .one().c;
    const isSystem = r.is_system === 1;
    const unlimitedDefault = r.code === 'owner' || r.code === 'manager';
    return {
      id: r.id,
      code: r.code,
      name: r.name,
      isSystem,
      locked: r.code === 'owner',
      permissions,
      cashRefundPerReturnMinor:
        r.cash_refund_per_return_minor === undefined
          ? (unlimitedDefault ? null : 0)
          : r.cash_refund_per_return_minor,
      cashRefundPerDayMinor:
        r.cash_refund_per_day_minor === undefined
          ? (unlimitedDefault ? null : 0)
          : r.cash_refund_per_day_minor,
      userCount,
    };
  }

  private countActiveOwners(): number {
    return this.ctx.storage.sql
      .exec<{ c: number }>(
        `SELECT COUNT(*) AS c
         FROM tenant_users u
         JOIN roles r ON r.id = u.role_id
         WHERE u.status = 'ACTIVE' AND r.code = 'owner'`,
      )
      .one().c;
  }

  private readInvoiceSettingsView(): InvoiceSettingsDto {
    const sql = this.ctx.storage.sql;
    const nameRows = sql
      .exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'business_name'")
      .toArray();
    const businessName = nameRows.length > 0 ? nameRows[0].value : null;
    const defaults = buildDefaultInvoiceSettings(businessName);

    const rows = sql
      .exec<{ settings_json: string; logo_r2_key: string | null }>(
        'SELECT settings_json, logo_r2_key FROM invoice_settings WHERE id = 1',
      )
      .toArray();
    if (rows.length === 0) return defaults;

    let saved: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(rows[0].settings_json);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        saved = parsed as Record<string, unknown>;
      }
    } catch {
      saved = {};
    }

    return {
      ...defaults,
      ...(saved as Partial<InvoiceSettingsDto>),
      hasLogo: Boolean(rows[0].logo_r2_key),
    };
  }

  async getSettings(tenantId: string, actorId: string): Promise<RpcResult<ReturnType<TenantDO['readSettingsView']>>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'settings.setting.view');
      return this.readSettingsView();
    });
  }

  async updateBusinessProfile(
    tenantId: string,
    actorId: string,
    businessNameRaw: string,
    timezoneRaw: string,
  ): Promise<RpcResult<ReturnType<TenantDO['readSettingsView']>>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'settings.setting.edit');

      const businessName = typeof businessNameRaw === 'string' ? businessNameRaw.trim() : '';
      const timezone = typeof timezoneRaw === 'string' ? timezoneRaw.trim() : '';
      if (businessName.length < 2 || businessName.length > 120) {
        throw new DomainError('VALIDATION_ERROR', 'businessName must be 2..120 characters', 400, {
          field: 'businessName',
        });
      }
      if (!isValidIanaTimezone(timezone)) {
        throw new DomainError('VALIDATION_ERROR', 'Invalid IANA timezone', 400, { field: 'timezone' });
      }

      const nowIso = new Date().toISOString();
      this.ctx.storage.transactionSync(() => {
        const sql = this.ctx.storage.sql;
        sql.exec("INSERT OR REPLACE INTO tenant_meta (key, value) VALUES ('business_name', ?)", businessName);
        sql.exec("INSERT OR REPLACE INTO tenant_meta (key, value) VALUES ('timezone', ?)", timezone);
        this.syncLegacyBusinessSettingsRow({ businessName, timezone }, nowIso);
        this.writeAudit('SETTINGS_BUSINESS_UPDATED', tenantId, actorId, { businessName, timezone }, nowIso);
      });
      return this.readSettingsView();
    });
  }

  async setSettingValue(
    tenantId: string,
    actorId: string,
    keyRaw: string,
    valueRaw: string,
    stepUpVerified = false,
  ): Promise<RpcResult<ReturnType<TenantDO['readSettingsView']>>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const catalogue = buildSettingsCatalogue();
      const descriptor = catalogue.find((item) => item.key === keyRaw);
      if (!descriptor) {
        throw new DomainError('VALIDATION_ERROR', `Unknown setting key: ${String(keyRaw)}`, 400, { field: 'key' });
      }
      for (const perm of descriptor.requires) {
        this.assertActorPermission(actorId, perm);
      }
      if (descriptor.stepUp && !stepUpVerified) {
        throw new DomainError('STEP_UP_REQUIRED', 'Password confirmation is required for this setting', 400);
      }
      if (typeof valueRaw !== 'string' || !descriptor.options.includes(valueRaw)) {
        throw new DomainError('VALIDATION_ERROR', `Invalid value for ${descriptor.key}`, 400, { field: 'value' });
      }

      const nowIso = new Date().toISOString();
      this.ctx.storage.transactionSync(() => {
        if (descriptor.key === 'cash_session_enabled' && valueRaw === 'off') {
          const openSession = this.ctx.storage.sql
            .exec<{ id: string }>("SELECT id FROM cash_sessions WHERE status = 'OPEN' LIMIT 1")
            .toArray()[0];
          if (openSession) {
            throw new DomainError(
              'CASH_SESSION_OPEN',
              'Close the open cash session before disabling daily cash session tracking',
              409,
            );
          }
        }
        this.ctx.storage.sql.exec(
          `INSERT INTO business_settings (key, value_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          `setting:${descriptor.key}`,
          JSON.stringify(valueRaw),
          nowIso,
        );
        if (descriptor.key === 'cash_session_enabled') {
          this.syncLegacyBusinessSettingsRow({ cashSessionEnabled: valueRaw === 'on' }, nowIso);
        }
        this.writeAudit(
          'SETTINGS_VALUE_UPDATED',
          descriptor.key,
          actorId,
          { key: descriptor.key, value: valueRaw },
          nowIso,
        );
      });
      return this.readSettingsView();
    });
  }

  async listUsers(tenantId: string, actorId: string): Promise<
    RpcResult<{
      users: NonNullable<ReturnType<TenantDO['readUserDto']>>[];
      roles: Array<{ id: string; code: string; name: string }>;
    }>
  > {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'user.account.view');
      const sql = this.ctx.storage.sql;
      const userIds = sql
        .exec<{ user_id: string }>('SELECT user_id FROM tenant_users ORDER BY created_at ASC, user_id ASC')
        .toArray()
        .map((r) => r.user_id);
      const users = userIds
        .map((id) => this.readUserDto(id))
        .filter((u): u is NonNullable<typeof u> => u !== null);
      const roles = sql
        .exec<{ id: string; code: string; name: string }>(
          'SELECT id, code, name FROM roles ORDER BY is_system DESC, created_at ASC, name ASC',
        )
        .toArray();
      return { users, roles };
    });
  }

  async validateAddTenantUser(
    tenantId: string,
    actorId: string,
    roleId: string,
  ): Promise<RpcResult<{ roleCode: string }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'user.account.create');
      if (!isUlid(roleId)) {
        throw new DomainError('VALIDATION_ERROR', 'roleId must be a valid ULID', 400, { field: 'roleId' });
      }
      const targetRole = this.readRoleDto(roleId);
      if (!targetRole) {
        throw new DomainError('ROLE_NOT_FOUND', 'Selected role does not exist', 404, { field: 'roleId' });
      }
      this.assertCanDelegateRole(actor, targetRole);
      return { roleCode: targetRole.code };
    });
  }

  async addTenantUser(
    tenantId: string,
    actorId: string,
    input: {
      userId: string;
      username: string;
      displayName: string;
      email: string | null;
      phone: string | null;
      roleId: string;
    },
  ): Promise<RpcResult<{ user: NonNullable<ReturnType<TenantDO['readUserDto']>>; roleCode: string }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);

      if (!isUlid(input.userId) || !isUlid(input.roleId)) {
        throw new DomainError('VALIDATION_ERROR', 'userId and roleId must be valid ULIDs', 400);
      }
      const displayName = input.displayName.trim();
      const username = input.username.trim();
      if (displayName.length < 1 || displayName.length > 120) {
        throw new DomainError('VALIDATION_ERROR', 'displayName must be 1..120 characters', 400, {
          field: 'displayName',
        });
      }

      const sql = this.ctx.storage.sql;
      const nowIso = new Date().toISOString();
      let roleCode = '';

      this.ctx.storage.transactionSync(() => {
        const actor = this.assertActorPermission(actorId, 'user.account.create');
        const targetRole = this.readRoleDto(input.roleId);
        if (!targetRole) {
          throw new DomainError('ROLE_NOT_FOUND', 'Selected role does not exist', 404, { field: 'roleId' });
        }
        this.assertCanDelegateRole(actor, targetRole);
        roleCode = targetRole.code;

        const exists = sql
          .exec<{ ok: number }>('SELECT 1 AS ok FROM tenant_users WHERE user_id = ?', input.userId)
          .toArray();
        if (exists.length > 0) {
          throw new DomainError('USER_ALREADY_MEMBER', 'User already belongs to this business', 409);
        }
        sql.exec(
          `INSERT INTO tenant_users (user_id, username, display_name, email, phone, role_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
          input.userId,
          username,
          displayName,
          input.email,
          input.phone,
          input.roleId,
          nowIso,
          nowIso,
        );
        this.writeAudit(
          'TEAM_USER_CREATED',
          input.userId,
          actorId,
          { username, displayName, roleId: input.roleId, roleCode },
          nowIso,
        );
      });

      const user = this.readUserDto(input.userId);
      if (!user) throw new DomainError('INTERNAL_ERROR', 'Failed to read created user', 500);
      return { user, roleCode };
    });
  }

  async checkUserUpdateTarget(
    tenantId: string,
    actorId: string,
    targetUserId: string,
    requestedRoleId: string,
  ): Promise<RpcResult<{ roleChanged: boolean; currentRoleId: string }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'user.account.edit');
      if (!isUlid(targetUserId) || !isUlid(requestedRoleId)) {
        throw new DomainError('VALIDATION_ERROR', 'userId and roleId must be valid ULIDs', 400);
      }
      const rows = this.ctx.storage.sql
        .exec<{ role_id: string; status: string }>(
          'SELECT role_id, status FROM tenant_users WHERE user_id = ?',
          targetUserId,
        )
        .toArray();
      if (rows.length === 0) {
        throw new DomainError('USER_NOT_FOUND', 'Team member not found in this business', 404);
      }
      const currentRole = this.readRoleDto(rows[0].role_id);
      if (!currentRole) {
        throw new DomainError('ROLE_NOT_FOUND', 'Target user role not found', 404);
      }
      this.assertCanManageTargetUser(actor, currentRole);

      const requestedRole = this.readRoleDto(requestedRoleId);
      if (!requestedRole) {
        throw new DomainError('ROLE_NOT_FOUND', 'Selected role does not exist', 404, { field: 'roleId' });
      }
      const roleChanged = rows[0].role_id !== requestedRoleId;
      if (roleChanged) {
        if (!actor.permissions.has('user.role.manage')) {
          throw new DomainError('FORBIDDEN', 'Missing required permission: user.role.manage', 403);
        }
        this.assertCanDelegateRole(actor, requestedRole);
        if (currentRole.code === 'owner' && requestedRole.code !== 'owner' && rows[0].status === 'ACTIVE') {
          if (this.countActiveOwners() <= 1) {
            throw new DomainError('LAST_OWNER_PROTECTED', 'Business must keep at least one active Owner', 409);
          }
        }
      }
      return { roleChanged, currentRoleId: rows[0].role_id };
    });
  }

  async updateTenantUser(
    tenantId: string,
    actorId: string,
    targetUserId: string,
    input: { displayName: string; roleId: string; stepUpVerified: boolean },
  ): Promise<
    RpcResult<{
      user: NonNullable<ReturnType<TenantDO['readUserDto']>>;
      roleChanged: boolean;
      newRoleCode: string;
    }>
  > {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);

      if (!isUlid(targetUserId) || !isUlid(input.roleId)) {
        throw new DomainError('VALIDATION_ERROR', 'userId and roleId must be valid ULIDs', 400);
      }
      const displayName = input.displayName.trim();
      if (displayName.length < 1 || displayName.length > 120) {
        throw new DomainError('VALIDATION_ERROR', 'displayName must be 1..120 characters', 400, {
          field: 'displayName',
        });
      }

      const sql = this.ctx.storage.sql;
      const nowIso = new Date().toISOString();
      let roleChanged = false;
      let newRoleCode = '';

      this.ctx.storage.transactionSync(() => {
        const actor = this.assertActorPermission(actorId, 'user.account.edit');
        const targetRows = sql
          .exec<{ role_id: string; status: string }>(
            'SELECT role_id, status FROM tenant_users WHERE user_id = ?',
            targetUserId,
          )
          .toArray();
        if (targetRows.length === 0) {
          throw new DomainError('USER_NOT_FOUND', 'Team member not found in this business', 404);
        }
        const target = targetRows[0];
        const currentRole = this.readRoleDto(target.role_id);
        if (!currentRole) {
          throw new DomainError('ROLE_NOT_FOUND', 'Target user role not found', 404);
        }
        this.assertCanManageTargetUser(actor, currentRole);

        const requestedRole = this.readRoleDto(input.roleId);
        if (!requestedRole) {
          throw new DomainError('ROLE_NOT_FOUND', 'Selected role does not exist', 404, { field: 'roleId' });
        }
        newRoleCode = requestedRole.code;
        roleChanged = target.role_id !== input.roleId;

        if (roleChanged) {
          if (!actor.permissions.has('user.role.manage')) {
            throw new DomainError('FORBIDDEN', 'Missing required permission: user.role.manage', 403);
          }
          if (!input.stepUpVerified) {
            throw new DomainError('STEP_UP_REQUIRED', 'Password confirmation is required to change roles', 400);
          }
          this.assertCanDelegateRole(actor, requestedRole);
          if (currentRole.code === 'owner' && requestedRole.code !== 'owner' && target.status === 'ACTIVE') {
            if (this.countActiveOwners() <= 1) {
              throw new DomainError('LAST_OWNER_PROTECTED', 'Business must keep at least one active Owner', 409);
            }
          }
        }

        sql.exec(
          'UPDATE tenant_users SET display_name = ?, role_id = ?, updated_at = ? WHERE user_id = ?',
          displayName,
          input.roleId,
          nowIso,
          targetUserId,
        );
        this.writeAudit(
          roleChanged ? 'TEAM_USER_ROLE_UPDATED' : 'TEAM_USER_RENAMED',
          targetUserId,
          actorId,
          { displayName, roleId: input.roleId, newRoleCode, roleChanged },
          nowIso,
        );
      });

      const user = this.readUserDto(targetUserId);
      if (!user) throw new DomainError('INTERNAL_ERROR', 'Failed to load updated team member', 500);
      return { user, roleChanged, newRoleCode };
    });
  }

  async checkUserDisableTarget(
    tenantId: string,
    actorId: string,
    targetUserId: string,
    disabled: boolean,
  ): Promise<RpcResult<{ ok: true; currentStatus: string }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'user.account.disable');
      if (!isUlid(targetUserId)) {
        throw new DomainError('VALIDATION_ERROR', 'userId must be a valid ULID', 400);
      }
      if (targetUserId === actorId && disabled) {
        throw new DomainError('CANNOT_DISABLE_SELF', 'You cannot disable your own active account', 400);
      }
      const rows = this.ctx.storage.sql
        .exec<{ status: string; role_id: string }>(
          'SELECT status, role_id FROM tenant_users WHERE user_id = ?',
          targetUserId,
        )
        .toArray();
      if (rows.length === 0) {
        throw new DomainError('USER_NOT_FOUND', 'Team member not found in this business', 404);
      }
      const targetRole = this.readRoleDto(rows[0].role_id);
      if (!targetRole) {
        throw new DomainError('ROLE_NOT_FOUND', 'Target user role not found', 404);
      }
      this.assertCanManageTargetUser(actor, targetRole);
      if (disabled && targetRole.code === 'owner' && rows[0].status === 'ACTIVE') {
        if (this.countActiveOwners() <= 1) {
          throw new DomainError('LAST_OWNER_PROTECTED', 'Business must keep at least one active Owner', 409);
        }
      }
      return { ok: true as const, currentStatus: rows[0].status };
    });
  }

  async setTenantUserDisabled(
    tenantId: string,
    actorId: string,
    targetUserId: string,
    disabled: boolean,
    stepUpVerified: boolean,
  ): Promise<RpcResult<NonNullable<ReturnType<TenantDO['readUserDto']>>>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);

      if (!isUlid(targetUserId)) {
        throw new DomainError('VALIDATION_ERROR', 'userId must be a valid ULID', 400);
      }
      if (!stepUpVerified) {
        throw new DomainError('STEP_UP_REQUIRED', 'Password confirmation is required for this action', 400);
      }
      if (targetUserId === actorId && disabled) {
        throw new DomainError('CANNOT_DISABLE_SELF', 'You cannot disable your own active account', 400);
      }

      const sql = this.ctx.storage.sql;
      const nextStatus = disabled ? 'DISABLED' : 'ACTIVE';
      const nowIso = new Date().toISOString();

      this.ctx.storage.transactionSync(() => {
        const actor = this.assertActorPermission(actorId, 'user.account.disable');
        const rows = sql
          .exec<{ status: string; role_id: string }>(
            'SELECT status, role_id FROM tenant_users WHERE user_id = ?',
            targetUserId,
          )
          .toArray();
        if (rows.length === 0) {
          throw new DomainError('USER_NOT_FOUND', 'Team member not found in this business', 404);
        }
        const targetRole = this.readRoleDto(rows[0].role_id);
        if (!targetRole) {
          throw new DomainError('ROLE_NOT_FOUND', 'Target user role not found', 404);
        }
        this.assertCanManageTargetUser(actor, targetRole);

        if (disabled && targetRole.code === 'owner' && rows[0].status === 'ACTIVE') {
          if (this.countActiveOwners() <= 1) {
            throw new DomainError('LAST_OWNER_PROTECTED', 'Business must keep at least one active Owner', 409);
          }
        }

        sql.exec(
          'UPDATE tenant_users SET status = ?, updated_at = ? WHERE user_id = ?',
          nextStatus,
          nowIso,
          targetUserId,
        );
        this.writeAudit(
          disabled ? 'TEAM_USER_DISABLED' : 'TEAM_USER_ENABLED',
          targetUserId,
          actorId,
          { disabled, status: nextStatus },
          nowIso,
        );
      });

      const user = this.readUserDto(targetUserId);
      if (!user) throw new DomainError('INTERNAL_ERROR', 'Failed to load updated team member', 500);
      return user;
    });
  }

  async listRoles(tenantId: string, actorId: string): Promise<
    RpcResult<{
      roles: NonNullable<ReturnType<TenantDO['readRoleDto']>>[];
      catalogue: PermissionDescriptor[];
    }>
  > {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'user.role.view');
      const ids = this.ctx.storage.sql
        .exec<{ id: string }>('SELECT id FROM roles ORDER BY is_system DESC, created_at ASC, name ASC')
        .toArray()
        .map((r) => r.id);
      const roles = ids
        .map((id) => this.readRoleDto(id))
        .filter((r): r is NonNullable<typeof r> => r !== null);
      return {
        roles,
        catalogue: buildPermissionCatalogue(),
      };
    });
  }

  async createRole(
    tenantId: string,
    actorId: string,
    input: {
      name: string;
      permissions: string[];
      cashRefundPerReturnMinor?: number | null;
      cashRefundPerDayMinor?: number | null;
    },
  ): Promise<RpcResult<NonNullable<ReturnType<TenantDO['readRoleDto']>>>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);

      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (name.length < 2 || name.length > 60) {
        throw new DomainError('VALIDATION_ERROR', 'Role name must be 2..60 characters', 400, { field: 'name' });
      }
      const validSet = new Set<string>(ALL_PERMISSIONS);
      if (!Array.isArray(input.permissions) || input.permissions.length === 0) {
        throw new DomainError('VALIDATION_ERROR', 'Select at least one permission', 400, { field: 'permissions' });
      }
      const uniquePerms = Array.from(new Set(input.permissions));
      for (const perm of uniquePerms) {
        if (typeof perm !== 'string' || !validSet.has(perm)) {
          throw new DomainError('VALIDATION_ERROR', `Unknown permission code: ${String(perm)}`, 400, {
            field: 'permissions',
          });
        }
      }
      const perReturn = input.cashRefundPerReturnMinor === undefined ? 0 : input.cashRefundPerReturnMinor;
      const perDay = input.cashRefundPerDayMinor === undefined ? 0 : input.cashRefundPerDayMinor;
      if (perReturn !== null && (!Number.isSafeInteger(perReturn) || perReturn < 0)) {
        throw new DomainError('VALIDATION_ERROR', 'cashRefundPerReturnMinor must be null or >= 0 integer', 400, {
          field: 'cashRefundPerReturnMinor',
        });
      }
      if (perDay !== null && (!Number.isSafeInteger(perDay) || perDay < 0)) {
        throw new DomainError('VALIDATION_ERROR', 'cashRefundPerDayMinor must be null or >= 0 integer', 400, {
          field: 'cashRefundPerDayMinor',
        });
      }

      const roleId = generateUlid();
      const baseSlug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'custom';
      const code = `custom_${baseSlug}_${roleId.slice(-6).toLowerCase()}`;
      const nowIso = new Date().toISOString();

      this.ctx.storage.transactionSync(() => {
        const actor = this.assertActorPermission(actorId, 'user.role.manage');
        this.assertCanDelegateRole(actor, {
          code,
          permissions: uniquePerms,
          cashRefundPerReturnMinor: perReturn,
          cashRefundPerDayMinor: perDay,
        });

        const sql = this.ctx.storage.sql;
        const duplicate = sql
          .exec<{ ok: number }>(
            'SELECT 1 AS ok FROM roles WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1',
            name,
          )
          .toArray();
        if (duplicate.length > 0) {
          throw new DomainError('ROLE_NAME_TAKEN', 'A role with this name already exists', 409, { field: 'name' });
        }

        sql.exec(
          `INSERT INTO roles (id, code, name, is_system, cash_refund_per_return_minor, cash_refund_per_day_minor, created_at)
           VALUES (?, ?, ?, 0, ?, ?, ?)`,
          roleId,
          code,
          name,
          perReturn,
          perDay,
          nowIso,
        );
        for (const perm of uniquePerms) {
          sql.exec('INSERT INTO role_permissions (role_id, permission_code) VALUES (?, ?)', roleId, perm);
        }
        this.writeAudit(
          'TEAM_ROLE_CREATED',
          roleId,
          actorId,
          { code, name, permissionsCount: uniquePerms.length },
          nowIso,
        );
      });

      const role = this.readRoleDto(roleId);
      if (!role) throw new DomainError('INTERNAL_ERROR', 'Failed to read created role', 500);
      return role;
    });
  }

  async updateRole(
    tenantId: string,
    actorId: string,
    roleId: string,
    input: {
      name?: string;
      permissions?: string[];
      cashRefundPerReturnMinor?: number | null;
      cashRefundPerDayMinor?: number | null;
    },
  ): Promise<RpcResult<NonNullable<ReturnType<TenantDO['readRoleDto']>>>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);

      if (!isUlid(roleId)) {
        throw new DomainError('VALIDATION_ERROR', 'roleId must be a valid ULID', 400);
      }
      if (
        input.name === undefined &&
        input.permissions === undefined &&
        input.cashRefundPerReturnMinor === undefined &&
        input.cashRefundPerDayMinor === undefined
      ) {
        throw new DomainError('VALIDATION_ERROR', 'At least one field must be provided to update a role', 400);
      }

      const nowIso = new Date().toISOString();
      this.ctx.storage.transactionSync(() => {
        const actor = this.assertActorPermission(actorId, 'user.role.manage');
        const existing = this.readRoleDto(roleId);
        if (!existing) {
          throw new DomainError('ROLE_NOT_FOUND', 'Role not found', 404);
        }
        if (existing.locked) {
          throw new DomainError('ROLE_LOCKED', 'The Owner role is locked and cannot be modified', 403);
        }
        if (actor.roleCode !== 'owner' && roleId === actor.roleId) {
          throw new DomainError('FORBIDDEN', 'You cannot modify your own role', 403);
        }
        this.assertCanManageTargetUser(actor, existing);

        const nextName = input.name !== undefined ? input.name.trim() : existing.name;
        if (nextName.length < 2 || nextName.length > 60) {
          throw new DomainError('VALIDATION_ERROR', 'Role name must be 2..60 characters', 400, { field: 'name' });
        }

        let nextPerms = existing.permissions;
        if (input.permissions !== undefined) {
          const validSet = new Set<string>(ALL_PERMISSIONS);
          if (!Array.isArray(input.permissions) || input.permissions.length === 0) {
            throw new DomainError('VALIDATION_ERROR', 'Select at least one permission', 400, { field: 'permissions' });
          }
          nextPerms = Array.from(new Set(input.permissions));
          for (const perm of nextPerms) {
            if (typeof perm !== 'string' || !validSet.has(perm)) {
              throw new DomainError('VALIDATION_ERROR', `Unknown permission code: ${String(perm)}`, 400, {
                field: 'permissions',
              });
            }
          }
        }

        const nextPerReturn =
          input.cashRefundPerReturnMinor !== undefined
            ? input.cashRefundPerReturnMinor
            : existing.cashRefundPerReturnMinor;
        const nextPerDay =
          input.cashRefundPerDayMinor !== undefined ? input.cashRefundPerDayMinor : existing.cashRefundPerDayMinor;

        if (nextPerReturn !== null && (!Number.isSafeInteger(nextPerReturn) || nextPerReturn < 0)) {
          throw new DomainError('VALIDATION_ERROR', 'cashRefundPerReturnMinor must be null or >= 0 integer', 400, {
            field: 'cashRefundPerReturnMinor',
          });
        }
        if (nextPerDay !== null && (!Number.isSafeInteger(nextPerDay) || nextPerDay < 0)) {
          throw new DomainError('VALIDATION_ERROR', 'cashRefundPerDayMinor must be null or >= 0 integer', 400, {
            field: 'cashRefundPerDayMinor',
          });
        }

        this.assertCanDelegateRole(actor, {
          code: existing.code,
          permissions: nextPerms,
          cashRefundPerReturnMinor: nextPerReturn,
          cashRefundPerDayMinor: nextPerDay,
        });

        const sql = this.ctx.storage.sql;
        const duplicate = sql
          .exec<{ ok: number }>(
            'SELECT 1 AS ok FROM roles WHERE LOWER(TRIM(name)) = LOWER(?) AND id != ? LIMIT 1',
            nextName,
            roleId,
          )
          .toArray();
        if (duplicate.length > 0) {
          throw new DomainError('ROLE_NAME_TAKEN', 'A role with this name already exists', 409, { field: 'name' });
        }

        sql.exec(
          `UPDATE roles
           SET name = ?, cash_refund_per_return_minor = ?, cash_refund_per_day_minor = ?
           WHERE id = ?`,
          nextName,
          nextPerReturn,
          nextPerDay,
          roleId,
        );
        if (input.permissions !== undefined) {
          sql.exec('DELETE FROM role_permissions WHERE role_id = ?', roleId);
          for (const perm of nextPerms) {
            sql.exec('INSERT INTO role_permissions (role_id, permission_code) VALUES (?, ?)', roleId, perm);
          }
        }
        this.writeAudit(
          'TEAM_ROLE_UPDATED',
          roleId,
          actorId,
          { name: nextName, permissionsCount: nextPerms.length },
          nowIso,
        );
      });

      const updated = this.readRoleDto(roleId);
      if (!updated) throw new DomainError('INTERNAL_ERROR', 'Failed to read updated role', 500);
      return updated;
    });
  }

  async getInvoiceSettings(tenantId: string, actorId: string): Promise<RpcResult<InvoiceSettingsDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'sale.invoice.view');
      return this.readInvoiceSettingsView();
    });
  }

  async updateInvoiceSettings(
    tenantId: string,
    actorId: string,
    rawPatch: Record<string, unknown>,
  ): Promise<RpcResult<InvoiceSettingsDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'settings.setting.edit');

      const patch = validateInvoiceSettingsPatch(rawPatch);
      const current = this.readInvoiceSettingsView();
      const { hasLogo: _ignored, ...baseWithoutLogo } = current;
      const merged = { ...baseWithoutLogo, ...patch };
      const nowIso = new Date().toISOString();

      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          `INSERT INTO invoice_settings (id, settings_json, updated_at)
           VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`,
          JSON.stringify(merged),
          nowIso,
        );
        this.writeAudit('INVOICE_SETTINGS_UPDATED', tenantId, actorId, { keys: Object.keys(patch) }, nowIso);
      });

      return this.readInvoiceSettingsView();
    });
  }

  async assertInvoiceLogoWritePermission(tenantId: string, actorId: string): Promise<RpcResult<{ ok: true }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'settings.setting.edit');
      return { ok: true as const };
    });
  }

  async setInvoiceLogoMeta(
    tenantId: string,
    actorId: string,
    meta: { r2Key: string; mime: string; size: number } | null,
  ): Promise<RpcResult<{ settings: InvoiceSettingsDto; previousR2Key: string | null }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'settings.setting.edit');

      const current = this.readInvoiceSettingsView();
      const { hasLogo: _ignored, ...baseWithoutLogo } = current;
      const nowIso = new Date().toISOString();
      let previousR2Key: string | null = null;

      this.ctx.storage.transactionSync(() => {
        const sql = this.ctx.storage.sql;
        const prevRows = sql
          .exec<{ logo_r2_key: string | null }>('SELECT logo_r2_key FROM invoice_settings WHERE id = 1')
          .toArray();
        previousR2Key = prevRows.length > 0 ? prevRows[0].logo_r2_key : null;

        sql.exec(
          `INSERT INTO invoice_settings (id, settings_json, logo_r2_key, logo_mime, logo_size, updated_at)
           VALUES (1, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             logo_r2_key = excluded.logo_r2_key,
             logo_mime = excluded.logo_mime,
             logo_size = excluded.logo_size,
             updated_at = excluded.updated_at`,
          JSON.stringify(baseWithoutLogo),
          meta ? meta.r2Key : null,
          meta ? meta.mime : null,
          meta ? meta.size : null,
          nowIso,
        );
        this.writeAudit(
          meta ? 'INVOICE_LOGO_UPLOADED' : 'INVOICE_LOGO_DELETED',
          tenantId,
          actorId,
          meta ? { mime: meta.mime, size: meta.size } : { deleted: true },
          nowIso,
        );
      });

      return { settings: this.readInvoiceSettingsView(), previousR2Key };
    });
  }

  async getInvoiceLogoMeta(
    tenantId: string,
    actorId: string,
  ): Promise<RpcResult<{ r2Key: string; mime: string; size: number } | null>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'sale.invoice.view');
      const rows = this.ctx.storage.sql
        .exec<{ logo_r2_key: string | null; logo_mime: string | null; logo_size: number | null }>(
          'SELECT logo_r2_key, logo_mime, logo_size FROM invoice_settings WHERE id = 1',
        )
        .toArray();
      if (rows.length === 0 || !rows[0].logo_r2_key || !rows[0].logo_mime || !rows[0].logo_size) {
        return null;
      }
      return {
        r2Key: rows[0].logo_r2_key,
        mime: rows[0].logo_mime,
        size: rows[0].logo_size,
      };
    });
  }

  // ==================== Phase 3A: Catalog, Products, Multi-Unit D03 & Inventory ====================

  private assertAnyActorPermission(
    actorId: string,
    permissions: readonly string[],
  ): ReturnType<TenantDO['getActorAuthority']> {
    const actor = this.getActorAuthority(actorId);
    if (!permissions.some((p) => actor.permissions.has(p))) {
      throw new DomainError('FORBIDDEN', `Missing required permission (${permissions.join(' or ')})`, 403);
    }
    return actor;
  }

  private getTenantTimezone(): string {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'timezone'")
      .toArray();
    return rows[0]?.value ?? 'Asia/Dhaka';
  }

  private getSettingString(key: string, defaultValue: string): string {
    const rows = this.ctx.storage.sql
      .exec<{ value_json: string }>('SELECT value_json FROM business_settings WHERE key = ?', `setting:${key}`)
      .toArray();
    if (rows.length > 0) {
      try {
        const parsed: unknown = JSON.parse(rows[0].value_json);
        if (typeof parsed === 'string') return parsed;
      } catch {
        // ignore malformed setting
      }
    }
    return defaultValue;
  }

  private getActorDisplayName(actorId: string): string {
    const rows = this.ctx.storage.sql
      .exec<{ display_name: string }>('SELECT display_name FROM tenant_users WHERE user_id = ?', actorId)
      .toArray();
    return rows[0]?.display_name ?? 'Staff';
  }

  private catalogCtx(): CatalogStoreContext {
    return {
      sql: this.ctx.storage.sql,
      transactionSync: <T>(fn: () => T) => this.ctx.storage.transactionSync(fn),
      writeAudit: (eventType, sourceId, actorId, payload, nowIso) =>
        this.writeAudit(eventType, sourceId, actorId, payload, nowIso),
    };
  }

  private productCtx(): ProductStoreContext {
    return {
      sql: this.ctx.storage.sql,
      transactionSync: <T>(fn: () => T) => this.ctx.storage.transactionSync(fn),
      writeAudit: (eventType, sourceId, actorId, payload, nowIso) =>
        this.writeAudit(eventType, sourceId, actorId, payload, nowIso),
      getTimezone: () => this.getTenantTimezone(),
    };
  }

  private inventoryCtx(): InventoryStoreContext {
    return {
      sql: this.ctx.storage.sql,
      transactionSync: <T>(fn: () => T) => this.ctx.storage.transactionSync(fn),
      writeAudit: (eventType, sourceId, actorId, payload, nowIso) =>
        this.writeAudit(eventType, sourceId, actorId, payload, nowIso),
      getTimezone: () => this.getTenantTimezone(),
      getSettingValue: (key, defaultVal) => this.getSettingString(key, defaultVal),
    };
  }

  // --- Catalog RPCs ---

  async getCatalog(tenantId: string, actorId: string): Promise<RpcResult<LegacyCatalogView>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertAnyActorPermission(actorId, [
        'catalog.product.view',
        'catalog.unit.manage',
        'catalog.brand.manage',
        'catalog.category.manage',
        'inventory.stock.view',
      ]);
      seedDefaultUnitsOnce(this.ctx.storage.sql, new Date().toISOString());
      return readLegacyCatalog(this.ctx.storage.sql);
    });
  }

  async createCatalogEntry(
    tenantId: string,
    actorId: string,
    kindRaw: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<LegacyCatalogView>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const kind = assertCatalogKind(kindRaw);
      this.assertActorPermission(actorId, catalogManagePermission(kind));
      createCatalogEntryTx(this.catalogCtx(), actorId, kind, body, false);
      return readLegacyCatalog(this.ctx.storage.sql);
    });
  }

  async renameCatalogEntry(
    tenantId: string,
    actorId: string,
    kindRaw: string,
    entryId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<LegacyCatalogView>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const kind = assertCatalogKind(kindRaw);
      this.assertActorPermission(actorId, catalogManagePermission(kind));
      renameCatalogEntryTx(this.catalogCtx(), actorId, kind, entryId, body);
      return readLegacyCatalog(this.ctx.storage.sql);
    });
  }

  async removeCatalogEntry(
    tenantId: string,
    actorId: string,
    kindRaw: string,
    entryId: string,
  ): Promise<RpcResult<{ outcome: 'DELETED' | 'ARCHIVED' }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const kind = assertCatalogKind(kindRaw);
      this.assertActorPermission(actorId, catalogManagePermission(kind));
      return removeCatalogEntryTx(this.catalogCtx(), actorId, kind, entryId);
    });
  }

  async getCatalogMetadataV1(tenantId: string, actorId: string): Promise<RpcResult<CatalogMetadataV1View>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertAnyActorPermission(actorId, [
        'catalog.product.view',
        'catalog.unit.manage',
        'catalog.brand.manage',
        'catalog.category.manage',
      ]);
      seedDefaultUnitsOnce(this.ctx.storage.sql, new Date().toISOString());
      return readCatalogMetadataV1(this.ctx.storage.sql);
    });
  }

  async createCatalogMetadataV1(
    tenantId: string,
    actorId: string,
    kindRaw: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<CatalogMetadataV1View>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const kind = assertCatalogKind(kindRaw);
      this.assertActorPermission(actorId, catalogManagePermission(kind));
      createCatalogEntryTx(this.catalogCtx(), actorId, kind, body, true);
      return readCatalogMetadataV1(this.ctx.storage.sql);
    });
  }

  async patchCatalogMetadataV1(
    tenantId: string,
    actorId: string,
    kindRaw: string,
    entryId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<CatalogMetadataV1View>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const kind = assertCatalogKind(kindRaw);
      this.assertActorPermission(actorId, catalogManagePermission(kind));
      patchCatalogMetadataV1Tx(this.catalogCtx(), actorId, kind, entryId, body);
      return readCatalogMetadataV1(this.ctx.storage.sql);
    });
  }

  async fullEditCatalogMetadataV1(
    tenantId: string,
    actorId: string,
    kindRaw: string,
    entryId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<CatalogMetadataV1View>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const kind = assertCatalogKind(kindRaw);
      this.assertActorPermission(actorId, catalogManagePermission(kind));
      fullEditCatalogMetadataV1Tx(this.catalogCtx(), actorId, kind, entryId, body);
      return readCatalogMetadataV1(this.ctx.storage.sql);
    });
  }

  async getCatalogLifecycleV1(
    tenantId: string,
    actorId: string,
    kindRaw: string,
  ): Promise<RpcResult<CatalogLifecycleV1View>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertAnyActorPermission(actorId, [
        'catalog.product.view',
        'catalog.unit.manage',
        'catalog.brand.manage',
        'catalog.category.manage',
      ]);
      seedDefaultUnitsOnce(this.ctx.storage.sql, new Date().toISOString());
      return readCatalogLifecycleV1(this.ctx.storage.sql, kindRaw);
    });
  }

  async getCatalogSettingsUsageV1(
    tenantId: string,
    actorId: string,
  ): Promise<RpcResult<CatalogSettingsUsageV1View>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertAnyActorPermission(actorId, [
        'catalog.product.view',
        'catalog.unit.manage',
        'catalog.brand.manage',
        'catalog.category.manage',
      ]);
      return readCatalogSettingsUsageV1(this.ctx.storage.sql);
    });
  }

  // --- Product RPCs ---

  async listProducts(
    tenantId: string,
    actorId: string,
    query: ProductListQuery,
  ): Promise<RpcResult<ProductListResult>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'catalog.product.view');
      return listProductsQuery(this.productCtx(), query, actor.permissions.has('inventory.cost.view'));
    });
  }

  async getProduct(
    tenantId: string,
    actorId: string,
    productId: string,
  ): Promise<RpcResult<ServerProductDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'catalog.product.view');
      return getProductById(this.productCtx(), productId, actor.permissions.has('inventory.cost.view'));
    });
  }

  async createProduct(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<ServerProductDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'catalog.product.manage');
      return createSimpleProductTx(
        this.productCtx(),
        actorId,
        actor.permissions.has('inventory.cost.view'),
        operationId,
        body,
      );
    });
  }

  async updateProduct(
    tenantId: string,
    actorId: string,
    productId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<ServerProductDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'catalog.product.manage');
      return updateSimpleProductTx(
        this.productCtx(),
        actorId,
        actor.permissions.has('inventory.cost.view'),
        productId,
        body,
      );
    });
  }

  async setProductStatus(
    tenantId: string,
    actorId: string,
    productId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<ServerProductDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'catalog.product.manage');
      return setProductStatusTx(
        this.productCtx(),
        actorId,
        actor.permissions.has('inventory.cost.view'),
        productId,
        body,
      );
    });
  }

  async generateProductBarcode(
    tenantId: string,
    actorId: string,
    productId: string,
  ): Promise<RpcResult<{ barcode: string }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'catalog.product.manage');
      return generateProductBarcodeTx(this.productCtx(), actorId, productId);
    });
  }

  async assertProductImageWritePermission(
    tenantId: string,
    actorId: string,
    productId: string,
  ): Promise<RpcResult<{ allowed: true }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'catalog.product.manage');
      // Also verify product exists before writing to R2
      getProductById(this.productCtx(), productId, false);
      return { allowed: true as const };
    });
  }

  async getProductImageMeta(
    tenantId: string,
    actorId: string,
    productId: string,
  ): Promise<RpcResult<{ r2Key: string; mime: string; size: number } | null>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'catalog.product.view');
      return getProductImageMetaTx(this.productCtx(), productId);
    });
  }

  async setProductImageMeta(
    tenantId: string,
    actorId: string,
    productId: string,
    meta: { r2Key: string; mime: string; size: number } | null,
  ): Promise<RpcResult<{ product: ServerProductDto; previousR2Key: string | null }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'catalog.product.manage');
      return setProductImageMetaTx(
        this.productCtx(),
        actorId,
        actor.permissions.has('inventory.cost.view'),
        productId,
        meta,
      );
    });
  }

  async getProductUnitProfiles(
    tenantId: string,
    actorId: string,
    productId: string,
  ): Promise<RpcResult<{ productId: string; unitProfiles: ProductUnitProfileDto[] }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'catalog.product.view');
      getProductById(this.productCtx(), productId, false);
      return {
        productId,
        unitProfiles: readUnitProfiles(
          this.ctx.storage.sql,
          productId,
          actor.permissions.has('inventory.cost.view'),
        ),
      };
    });
  }

  async replaceProductUnitProfiles(
    tenantId: string,
    actorId: string,
    productId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<{ productId: string; version: number; unitProfiles: ProductUnitProfileDto[] }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'catalog.product.manage');
      return replaceProductUnitProfilesTx(
        this.productCtx(),
        actorId,
        actor.permissions.has('inventory.cost.view'),
        productId,
        body,
      );
    });
  }

  async createRichProduct(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<RichProductDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'catalog.product.manage');
      return createRichProductTx(
        this.productCtx(),
        actorId,
        actor.permissions.has('inventory.cost.view'),
        operationId,
        body,
      );
    });
  }

  async getRichProduct(
    tenantId: string,
    actorId: string,
    productId: string,
  ): Promise<RpcResult<RichProductDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'catalog.product.view');
      return getRichProductById(this.productCtx(), productId, actor.permissions.has('inventory.cost.view'));
    });
  }

  async updateRichProduct(
    tenantId: string,
    actorId: string,
    productId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<RichProductDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'catalog.product.manage');
      return updateRichProductTx(
        this.productCtx(),
        actorId,
        actor.permissions.has('inventory.cost.view'),
        productId,
        body,
      );
    });
  }

  async importProductsBatch(
    tenantId: string,
    actorId: string,
    operationId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<ImportBatchReceipt>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'catalog.product.manage');
      return importProductsBatchTx(
        this.productCtx(),
        actorId,
        {
          canManageUnits: actor.permissions.has('catalog.unit.manage'),
          canManageBrands: actor.permissions.has('catalog.brand.manage'),
          canManageCategories: actor.permissions.has('catalog.category.manage'),
          canAdjustStock: actor.permissions.has('inventory.adjustment.create'),
          canViewCost: actor.permissions.has('inventory.cost.view'),
        },
        operationId,
        body,
      );
    });
  }

  // --- Inventory RPCs ---

  async getInventoryOverview(
    tenantId: string,
    actorId: string,
    query: InventoryReportQuery,
  ): Promise<RpcResult<{ stock: InventoryStockRowDto[]; movements: InventoryMovementDto[] }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'inventory.stock.view');
      return readInventoryOverview(this.inventoryCtx(), query, actor.permissions.has('inventory.cost.view'));
    });
  }

  async listInventoryLots(
    tenantId: string,
    actorId: string,
    query: InventoryLotsQuery,
  ): Promise<RpcResult<InventoryLotPageDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'inventory.stock.view');
      return readInventoryLots(this.inventoryCtx(), query, actor.permissions.has('inventory.cost.view'));
    });
  }

  async listInventoryAdjustments(
    tenantId: string,
    actorId: string,
    query: InventoryReportQuery,
  ): Promise<RpcResult<InventoryAdjustmentRowDto[]>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'inventory.stock.view');
      return readInventoryAdjustments(this.inventoryCtx(), query, actor.permissions.has('inventory.cost.view'));
    });
  }

  async createInventoryAdjustment(
    tenantId: string,
    actorId: string,
    operationId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<InventoryAdjustmentRecordDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const actor = this.assertActorPermission(actorId, 'inventory.adjustment.create');
      return createInventoryAdjustmentTx(
        this.inventoryCtx(),
        actorId,
        this.getActorDisplayName(actorId),
        actor.permissions.has('inventory.cost.view'),
        operationId,
        body,
      );
    });
  }

  // --- Phase 4A: Parties V2, Customer Groups, Historical Openings & Role-Isolated Ledgers ---

  private partyCtx(): PartyStoreContext {
    return {
      sql: this.ctx.storage.sql,
      transactionSync: <T>(fn: () => T) => this.ctx.storage.transactionSync(fn),
      writeAudit: (eventType, sourceId, actorId, payload, nowIso) =>
        this.writeAudit(eventType, sourceId, actorId, payload, nowIso),
    };
  }

  private getActorPermissionSet(actorId: string): ReadonlySet<PermissionCode> {
    return this.getActorAuthority(actorId).permissions as ReadonlySet<PermissionCode>;
  }

  async getPartySetup(tenantId: string, actorId: string): Promise<RpcResult<PartySetupDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readPartySetupView(this.partyCtx(), perms);
    });
  }

  async listCustomerGroups(tenantId: string, actorId: string): Promise<RpcResult<CustomerGroupDto[]>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listCustomerGroups(this.partyCtx(), perms);
    });
  }

  async createCustomerGroup(
    tenantId: string,
    actorId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<CustomerGroupDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const keys = Object.keys(body);
      if (keys.length !== 1 || keys[0] !== 'name') {
        throw new DomainError('VALIDATION_ERROR', 'Customer group create body must contain only name', 400);
      }
      const perms = this.getActorPermissionSet(actorId);
      return createCustomerGroupTx(this.partyCtx(), actorId, perms, body.name);
    });
  }

  async renameCustomerGroup(
    tenantId: string,
    actorId: string,
    groupId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<CustomerGroupDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const keys = Object.keys(body);
      const hasExpected = Object.prototype.hasOwnProperty.call(body, 'expectedVersion');
      const hasVersion = Object.prototype.hasOwnProperty.call(body, 'version');
      if (
        keys.length !== 2 ||
        !Object.prototype.hasOwnProperty.call(body, 'name') ||
        (hasExpected && hasVersion) ||
        (!hasExpected && !hasVersion)
      ) {
        throw new DomainError(
          'VALIDATION_ERROR',
          'Customer group rename body must contain name and expectedVersion (or version)',
          400,
        );
      }
      const perms = this.getActorPermissionSet(actorId);
      return renameCustomerGroupTx(
        this.partyCtx(),
        actorId,
        perms,
        groupId,
        body.name,
        hasExpected ? body.expectedVersion : body.version,
      );
    });
  }

  async deleteCustomerGroup(
    tenantId: string,
    actorId: string,
    groupId: string,
  ): Promise<RpcResult<{ deleted: true; id: string }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return deleteCustomerGroupTx(this.partyCtx(), actorId, perms, groupId);
    });
  }

  async listTradingParties(
    tenantId: string,
    actorId: string,
    queryString: string,
  ): Promise<RpcResult<TradingPartyListResult>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listTradingParties(this.partyCtx(), perms, new URLSearchParams(queryString));
    });
  }

  async getTradingPartyDetail(
    tenantId: string,
    actorId: string,
    partyId: string,
    role: string | null,
  ): Promise<RpcResult<TradingPartyDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return getTradingPartyDetail(this.partyCtx(), perms, partyId, role);
    });
  }

  async createTradingPartyV2(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<PartyV2MutationReceiptDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return createTradingPartyV2Tx(this.partyCtx(), actorId, perms, operationId, body);
    });
  }

  async editTradingPartyNamePhoneV2(
    tenantId: string,
    actorId: string,
    partyId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<PartyV2MutationReceiptDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return editTradingPartyNamePhoneV2Tx(this.partyCtx(), actorId, perms, partyId, body);
    });
  }

  async editTradingPartyProfileV2(
    tenantId: string,
    actorId: string,
    partyId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<TradingPartyDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return editTradingPartyProfileV2Tx(this.partyCtx(), actorId, perms, partyId, body);
    });
  }

  async setTradingPartyStatusV2(
    tenantId: string,
    actorId: string,
    partyId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<PartyV2MutationReceiptDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return setTradingPartyStatusV2Tx(this.partyCtx(), actorId, perms, partyId, body);
    });
  }

  async readHistoricalPartyOpening(
    tenantId: string,
    actorId: string,
    partyId: string,
    role: string | null,
  ): Promise<RpcResult<HistoricalPartyOpeningDto | null>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readHistoricalPartyOpening(this.partyCtx(), perms, partyId, role);
    });
  }

  async createHistoricalPartyOpening(
    tenantId: string,
    actorId: string,
    partyId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<HistoricalPartyOpeningDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return createHistoricalPartyOpeningTx(this.partyCtx(), actorId, perms, partyId, operationId, body);
    });
  }

  async correctHistoricalPartyOpening(
    tenantId: string,
    actorId: string,
    partyId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<HistoricalPartyOpeningDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return correctHistoricalPartyOpeningTx(this.partyCtx(), actorId, perms, partyId, body);
    });
  }

  async readTradingPartyLedger(
    tenantId: string,
    actorId: string,
    partyId: string,
    queryString: string,
  ): Promise<RpcResult<TradingLedgerDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readTradingPartyLedger(this.partyCtx(), perms, partyId, new URLSearchParams(queryString));
    });
  }

  async importTradingPartiesBatch(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<PartyImportReceiptDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return importTradingPartiesBatchTx(this.partyCtx(), actorId, perms, operationId, body);
    });
  }

  // --- Phase 4C: Money Accounts, Statements, Cash Sessions (MOD-005), Contra Transfers & Counter Payments (MOD-006) ---

  private moneyCtx(): MoneyStoreContext {
    return {
      sql: this.ctx.storage.sql,
      transactionSync: <T>(fn: () => T) => this.ctx.storage.transactionSync(fn),
      writeAudit: (eventType, sourceId, actorId, payload, nowIso) => {
        this.ctx.storage.sql.exec(
          `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          generateUlid(),
          eventType,
          sourceId,
          actorId,
          JSON.stringify(payload),
          nowIso,
        );
      },
    };
  }

  async listMoneyAccounts(
    tenantId: string,
    actorId: string,
    queryString: string,
  ): Promise<RpcResult<MoneyAccountListDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listMoneyAccounts(this.moneyCtx(), perms, queryString);
    });
  }

  async createMoneyAccount(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<MoneyAccountDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return createMoneyAccountTx(this.moneyCtx(), actorId, perms, operationId, body);
    });
  }

  async patchMoneyAccount(
    tenantId: string,
    actorId: string,
    accountId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<MoneyAccountDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return patchMoneyAccountTx(this.moneyCtx(), actorId, perms, accountId, body);
    });
  }

  async readMoneyAccountStatement(
    tenantId: string,
    actorId: string,
    accountId: string,
    queryString: string,
  ): Promise<RpcResult<MoneyAccountStatementDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readMoneyAccountStatement(this.moneyCtx(), perms, accountId, queryString);
    });
  }

  async getCashDayStatus(tenantId: string, actorId: string): Promise<RpcResult<CashDayStatusDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return getCashDayStatus(this.moneyCtx(), perms);
    });
  }

  async listDailyCashHistory(
    tenantId: string,
    actorId: string,
    queryString: string,
  ): Promise<RpcResult<DailyCashHistoryDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listDailyCashHistory(this.moneyCtx(), perms, queryString);
    });
  }

  async startCashDay(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<CashDaySessionDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return startCashDayTx(this.moneyCtx(), actorId, perms, operationId, body);
    });
  }

  async closeCashDay(
    tenantId: string,
    actorId: string,
    sessionId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<CashDaySessionDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return closeCashDayTx(this.moneyCtx(), actorId, perms, sessionId, operationId, body);
    });
  }

  async reopenCashDay(
    tenantId: string,
    actorId: string,
    sessionId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<CashDaySessionDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return reopenCashDayTx(this.moneyCtx(), actorId, perms, sessionId, operationId, body);
    });
  }

  async listMoneyMovements(
    tenantId: string,
    actorId: string,
    queryString: string,
  ): Promise<RpcResult<MoneyMovementListDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listMoneyMovements(this.moneyCtx(), perms, queryString);
    });
  }

  async createMoneyMovement(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<PostedMoneyTransferDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return createMoneyMovementTx(this.moneyCtx(), actorId, perms, operationId, body);
    });
  }

  async listCustomerPayments(
    tenantId: string,
    actorId: string,
    queryString: string,
  ): Promise<RpcResult<CustomerPaymentListDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listCustomerPayments(this.moneyCtx(), perms, queryString);
    });
  }

  async recordCustomerPayment(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<CustomerPaymentDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return recordCustomerPaymentTx(this.moneyCtx(), actorId, perms, operationId, body);
    });
  }

  async voidCustomerPayment(
    tenantId: string,
    actorId: string,
    paymentId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<CustomerPaymentDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return voidCustomerPaymentTx(this.moneyCtx(), actorId, perms, paymentId, body);
    });
  }

  async listSupplierPayments(
    tenantId: string,
    actorId: string,
    queryString: string,
  ): Promise<RpcResult<SupplierPaymentListDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listSupplierPayments(this.moneyCtx(), perms, queryString);
    });
  }

  async recordSupplierPayment(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<SupplierPaymentDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return recordSupplierPaymentTx(this.moneyCtx(), actorId, perms, operationId, body);
    });
  }

  async voidSupplierPayment(
    tenantId: string,
    actorId: string,
    paymentId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<SupplierPaymentDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return voidSupplierPaymentTx(this.moneyCtx(), actorId, perms, paymentId, body);
    });
  }

  // --- Phase 5A: POS, Sale Drafts, Posted Sales & Sales Returns (MOD-007 & MOD-009) ---

  private saleCtx(): SaleStoreContext {
    return {
      sql: this.ctx.storage.sql,
      transactionSync: <T>(fn: () => T) => this.ctx.storage.transactionSync(fn),
      writeAudit: (eventType, sourceId, actorId, payload, nowIso) =>
        this.writeAudit(eventType, sourceId, actorId, payload, nowIso),
      getSettingValue: (key, defaultVal) => this.getSettingString(key, defaultVal),
    };
  }

  async readPosProducts(
    tenantId: string,
    actorId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<PosProductListDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readPosProducts(this.saleCtx(), perms, query);
    });
  }

  async readCustomerStanding(
    tenantId: string,
    actorId: string,
    partyId: string,
  ): Promise<RpcResult<CustomerStandingDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readCustomerStanding(this.saleCtx(), perms, partyId);
    });
  }

  async listSaleDrafts(
    tenantId: string,
    actorId: string,
  ): Promise<RpcResult<SaleDraftDto[]>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listSaleDrafts(this.saleCtx(), perms);
    });
  }

  async createSaleDraft(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<SaleDraftDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return createSaleDraftTx(this.saleCtx(), perms, actorId, operationId, body);
    });
  }

  async readSaleDraftDetail(
    tenantId: string,
    actorId: string,
    draftId: string,
  ): Promise<RpcResult<SaleDraftDetailDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readSaleDraftDetail(this.saleCtx(), perms, draftId);
    });
  }

  async updateSaleDraft(
    tenantId: string,
    actorId: string,
    draftId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<SaleDraftDetailDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return updateSaleDraftTx(this.saleCtx(), perms, actorId, draftId, body);
    });
  }

  async deleteSaleDraft(
    tenantId: string,
    actorId: string,
    draftId: string,
  ): Promise<RpcResult<{ deleted: true; id: string }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return deleteSaleDraftTx(this.saleCtx(), perms, actorId, draftId);
    });
  }

  async listSalesInvoices(
    tenantId: string,
    actorId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<SalesInvoicesListDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listSalesInvoices(this.saleCtx(), perms, query);
    });
  }

  async postSale(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
    testHooks?: { failAfterJournal?: boolean },
  ): Promise<RpcResult<SaleDetailDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return postSaleTx(this.saleCtx(), perms, actorId, operationId, body, testHooks);
    });
  }

  async readSaleInvoiceDetail(
    tenantId: string,
    actorId: string,
    saleId: string,
  ): Promise<RpcResult<SaleDetailDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readSaleInvoiceDetail(this.saleCtx(), perms, saleId);
    });
  }

  async voidSale(
    tenantId: string,
    actorId: string,
    saleId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<SaleDetailDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return voidSaleTx(this.saleCtx(), perms, actorId, saleId, body);
    });
  }

  async readReturnableSale(
    tenantId: string,
    actorId: string,
    saleId: string,
  ): Promise<RpcResult<ReturnableSaleDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readReturnableSale(this.saleCtx(), perms, actorId, saleId);
    });
  }

  async postSalesReturn(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<SalesReturnDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return postSalesReturnTx(this.saleCtx(), perms, actorId, operationId, body);
    });
  }

  async listSalesReturns(
    tenantId: string,
    actorId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<SalesReturnHistoryDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listSalesReturns(this.saleCtx(), perms, query);
    });
  }

  async readSalesReturnDetail(
    tenantId: string,
    actorId: string,
    returnId: string,
  ): Promise<RpcResult<SalesReturnDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readSalesReturnDetail(this.saleCtx(), perms, returnId);
    });
  }

  // --- Phase 5B: Purchases, Purchase Drafts (30-Day Recycle/Restore), Landed Costs & Purchase Returns ---

  async listPurchaseDrafts(
    tenantId: string,
    actorId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<PurchaseDraftDto[]>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listPurchaseDrafts(this.moneyCtx(), perms, query);
    });
  }

  async readPurchaseDraftDetail(
    tenantId: string,
    actorId: string,
    draftId: string,
  ): Promise<RpcResult<PurchaseDraftDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readPurchaseDraftDetail(this.moneyCtx(), perms, draftId);
    });
  }

  async createPurchaseDraft(
    tenantId: string,
    actorId: string,
    idempotencyHeader: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<PurchaseDraftDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return createPurchaseDraftTx(this.moneyCtx(), actorId, perms, idempotencyHeader, body);
    });
  }

  async updatePurchaseDraft(
    tenantId: string,
    actorId: string,
    draftId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<PurchaseDraftDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return updatePurchaseDraftTx(this.moneyCtx(), actorId, perms, draftId, body);
    });
  }

  async recyclePurchaseDraft(
    tenantId: string,
    actorId: string,
    draftId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<PurchaseDraftDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return recyclePurchaseDraftTx(this.moneyCtx(), actorId, perms, draftId, body);
    });
  }

  async restorePurchaseDraft(
    tenantId: string,
    actorId: string,
    draftId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<PurchaseDraftDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return restorePurchaseDraftTx(this.moneyCtx(), actorId, perms, draftId, body);
    });
  }

  async listPurchases(
    tenantId: string,
    actorId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<PurchaseListResponseDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listPurchases(this.moneyCtx(), perms, query);
    });
  }

  async postPurchase(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
    testHooks?: { failAfterJournal?: boolean },
  ): Promise<RpcResult<PurchaseDetailDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return postPurchaseTx(this.moneyCtx(), actorId, perms, operationId, body, testHooks);
    });
  }

  async readPurchaseDetail(
    tenantId: string,
    actorId: string,
    purchaseId: string,
  ): Promise<RpcResult<PurchaseDetailDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readPurchaseDetail(this.moneyCtx(), perms, purchaseId);
    });
  }

  async addPurchaseLandedCost(
    tenantId: string,
    actorId: string,
    purchaseId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<PurchaseDetailDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return addPurchaseLandedCostTx(this.moneyCtx(), actorId, perms, purchaseId, operationId, body);
    });
  }

  async voidPurchase(
    tenantId: string,
    actorId: string,
    purchaseId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<PurchaseDetailDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return voidPurchaseTx(this.moneyCtx(), actorId, perms, purchaseId, body);
    });
  }

  async readReturnablePurchase(
    tenantId: string,
    actorId: string,
    purchaseId: string,
  ): Promise<RpcResult<ReturnablePurchaseDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readReturnablePurchase(this.moneyCtx(), perms, purchaseId);
    });
  }

  async postPurchaseReturn(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<PurchaseReturnDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return postPurchaseReturnTx(this.moneyCtx(), actorId, perms, operationId, body);
    });
  }

  async listPurchaseReturns(
    tenantId: string,
    actorId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<PurchaseReturnHistoryDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listPurchaseReturns(this.moneyCtx(), perms, query);
    });
  }

  async readPurchaseReturnDetail(
    tenantId: string,
    actorId: string,
    returnId: string,
  ): Promise<RpcResult<PurchaseReturnDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readPurchaseReturnDetail(this.moneyCtx(), perms, returnId);
    });
  }

  // ============================================================================
  // Phase 6A: Expenses (MOD-012 / D07), Dashboard (MOD-015), Daybook / Audit / Search (MOD-016)
  // ============================================================================

  async listExpenseCategories(
    tenantId: string,
    actorId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<ExpenseCategoryDto[]>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const raw = query.includeArchived?.trim().toLowerCase();
      if (raw !== undefined && raw !== '' && raw !== 'true' && raw !== 'false' && raw !== '1' && raw !== '0') {
        throw new DomainError('VALIDATION_ERROR', 'includeArchived must be a boolean', 400, {
          field: 'includeArchived',
        });
      }
      const includeArchived = raw === 'true' || raw === '1';
      return listExpenseCategories(this.moneyCtx(), perms, includeArchived);
    });
  }

  async createExpenseCategory(
    tenantId: string,
    actorId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<ExpenseCategoryDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return createExpenseCategoryTx(this.moneyCtx(), actorId, perms, body);
    });
  }

  async updateExpenseCategory(
    tenantId: string,
    actorId: string,
    categoryId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<ExpenseCategoryDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return updateExpenseCategoryTx(this.moneyCtx(), actorId, perms, categoryId, body);
    });
  }

  async listExpenses(
    tenantId: string,
    actorId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<ExpenseListDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listExpenses(this.moneyCtx(), perms, query);
    });
  }

  async readExpenseDetail(
    tenantId: string,
    actorId: string,
    expenseId: string,
  ): Promise<RpcResult<ExpenseDetailDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readExpenseDetail(this.moneyCtx(), perms, expenseId);
    });
  }

  async createExpense(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
    testHooks?: { failAfterJournal?: boolean },
  ): Promise<RpcResult<ExpenseDetailDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return createExpenseTx(this.moneyCtx(), actorId, perms, operationId, body, testHooks);
    });
  }

  async settleExpensePayment(
    tenantId: string,
    actorId: string,
    expenseId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<ExpenseDetailDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return settleExpensePaymentTx(this.moneyCtx(), actorId, perms, expenseId, operationId, body);
    });
  }

  async voidExpense(
    tenantId: string,
    actorId: string,
    expenseId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<ExpenseDetailDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return voidExpenseTx(this.moneyCtx(), actorId, perms, expenseId, body);
    });
  }

  async readDashboardSummary(
    tenantId: string,
    actorId: string,
  ): Promise<RpcResult<DashboardSummaryDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readDashboardSummary(this.moneyCtx(), perms);
    });
  }

  async listDaybook(
    tenantId: string,
    actorId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<DaybookDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listDaybook(this.moneyCtx(), perms, query);
    });
  }

  async listAuditLedger(
    tenantId: string,
    actorId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<AuditLedgerDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listAuditLedger(this.moneyCtx(), perms, query);
    });
  }

  async runGlobalSearch(
    tenantId: string,
    actorId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<GlobalSearchDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return runGlobalSearch(this.moneyCtx(), perms, query);
    });
  }

  // ==================== Phase 8A-1: Dual-Audited SaaS Support Access & Diagnostics ====================

  async recordExternalAuditEvent(
    tenantId: string,
    input: {
      eventType: string;
      sourceId: string;
      actorId: string;
      payload: Record<string, unknown>;
    },
  ): Promise<RpcResult<{ id: string }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const id = generateUlid();
      const nowIso = new Date().toISOString();
      this.ctx.storage.sql.exec(
        `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        id,
        input.eventType,
        input.sourceId,
        input.actorId,
        JSON.stringify(input.payload),
        nowIso,
      );
      return { id };
    });
  }

  async getTenantDiagnostics(
    tenantId: string,
  ): Promise<
    RpcResult<{
      productCount: number;
      activeUserCount: number;
      saleCount: number;
      purchaseCount: number;
      expenseCount: number;
      openCashSessions: number;
      lastSaleAt: string | null;
    }>
  > {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const sql = this.ctx.storage.sql;
      const productCount = sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM products').one().c;
      const activeUserCount = sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM tenant_users WHERE status = 'ACTIVE'")
        .one().c;
      const saleCount = sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM sales').one().c;
      const purchaseCount = sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM purchases').one().c;
      const expenseCount = sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM expenses').one().c;
      const openCashSessions = sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM cash_sessions WHERE status = 'OPEN'")
        .one().c;
      const lastSaleRows = sql
        .exec<{ created_at: string }>('SELECT created_at FROM sales ORDER BY created_at DESC LIMIT 1')
        .toArray();
      return {
        productCount,
        activeUserCount,
        saleCount,
        purchaseCount,
        expenseCount,
        openCashSessions,
        lastSaleAt: lastSaleRows[0]?.created_at ?? null,
      };
    });
  }

  // ==================== Phase 8B-1 (MOD-022): Periods, Backups, Smart R2 Alarm & Metering ====================

  async listPeriods(tenantId: string, actorId: string): Promise<RpcResult<PeriodListResult>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'periods.view');
      return listPeriods(this.ctx.storage.sql);
    });
  }

  async closePeriod(
    tenantId: string,
    actorId: string,
    input: { lockedThroughDate: unknown; note?: unknown },
  ): Promise<RpcResult<{ period: AccountingPeriodRow; lockedThroughDate: string }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'periods.close');
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      let out!: { period: AccountingPeriodRow; lockedThroughDate: string };
      this.ctx.storage.transactionSync(() => {
        out = closePeriodTx(this.ctx.storage.sql, actor, input);
      });
      return out;
    });
  }

  async reopenPeriod(
    tenantId: string,
    actorId: string,
    input: { reason: unknown; newLockedThroughDate?: unknown },
  ): Promise<RpcResult<{ previousLockedThroughDate: string; lockedThroughDate: string | null }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'periods.reopen');
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      let out!: { previousLockedThroughDate: string; lockedThroughDate: string | null };
      this.ctx.storage.transactionSync(() => {
        out = reopenPeriodTx(this.ctx.storage.sql, actor, input);
      });
      return out;
    });
  }

  async getBackupStatus(tenantId: string, actorId: string): Promise<RpcResult<BackupStatusResult>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'backup.view');
      return readBackupStatus(this.ctx.storage.sql, Boolean(this.env.MEDIA));
    });
  }

  async listBackupHistory(
    tenantId: string,
    actorId: string,
    limit = 50,
  ): Promise<RpcResult<BackupHistoryRow[]>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'backup.view');
      return listBackupHistory(this.ctx.storage.sql, limit);
    });
  }

  async getBackupSecretHash(tenantId: string, actorId: string): Promise<RpcResult<{ configured: boolean; hash: string | null }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'backup.manage');
      const hash = readBackupSecretHash(this.ctx.storage.sql);
      return { configured: Boolean(hash), hash };
    });
  }

  async setBackupSecretHash(
    tenantId: string,
    actorId: string,
    secretHash: string,
  ): Promise<RpcResult<{ configured: true }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'backup.manage');
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      this.ctx.storage.transactionSync(() => {
        setBackupSecretHashTx(this.ctx.storage.sql, actor, secretHash);
      });
      return { configured: true as const };
    });
  }

  async getBusinessName(tenantId: string, actorId: string): Promise<RpcResult<{ businessName: string }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'backup.view');
      return { businessName: readTenantBusinessName(this.ctx.storage.sql) };
    });
  }

  async exportBackup(
    tenantId: string,
    actorId: string,
    opts?: { passphrase?: string | null; note?: string | null },
  ): Promise<
    RpcResult<{
      encrypted: boolean;
      checksumSha256: string;
      sizeBytes: number;
      rowCount: number;
      exportedAt: string;
      archive: unknown;
    }>
  > {
    try {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'backup.view');
      const archive = await buildTenantBackupArchive(this.ctx.storage.sql, tenantId);
      const plaintext = JSON.stringify(archive);
      let outputArchive: unknown = archive;
      let encrypted = false;

      if (opts?.passphrase) {
        const pass = validateBackupPassphrase(opts.passphrase, 'passphrase');
        outputArchive = await encryptBackupPayload(plaintext, pass, tenantId, archive.payload.exportedAt);
        encrypted = true;
      }

      const serialized = JSON.stringify(outputArchive);
      const sizeBytes = new TextEncoder().encode(serialized).byteLength;
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };

      this.ctx.storage.transactionSync(() => {
        recordBackupHistoryTx(this.ctx.storage.sql, {
          kind: 'MANUAL_EXPORT',
          checksumSha256: archive.checksumSha256,
          encrypted,
          sizeBytes,
          rowCount: archive.payload.totalRows,
          actorId: actor.userId,
          actorName: actor.displayName,
          note: opts?.note ?? null,
        });
      });

      return {
        ok: true,
        data: {
          encrypted,
          checksumSha256: archive.checksumSha256,
          sizeBytes,
          rowCount: archive.payload.totalRows,
          exportedAt: archive.payload.exportedAt,
          archive: outputArchive,
        },
      };
    } catch (err) {
      return this.toRpcError(err);
    }
  }

  async assertCanManageBackup(tenantId: string, actorId: string): Promise<RpcResult<{ allowed: true }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'backup.manage');
      return { allowed: true as const };
    });
  }

  private async ensureMaintenanceAlarmScheduled(nowMs = Date.now()): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null) {
      await this.ctx.storage.setAlarm(nowMs + 86_400_000);
    }
  }

  private async unwrapAndVerifyBackup(
    rawArchive: unknown,
    tenantId: string,
    passphrase?: string | null,
  ): Promise<{ archive: TenantBackupArchive; encrypted: boolean; tenantMatches: boolean }> {
    let candidate: unknown = rawArchive;
    let encrypted = false;
    let outerTenantId: string | null = null;
    if (isEncryptedBackupEnvelope(rawArchive)) {
      encrypted = true;
      outerTenantId = rawArchive.tenantId;
      if (!passphrase) {
        throw new DomainError('BACKUP_SECRET_REQUIRED', 'Backup passphrase is required to decrypt this archive', 400, {
          field: 'passphrase',
        });
      }
      const decryptedJson = await decryptBackupPayload(rawArchive, passphrase);
      try {
        candidate = JSON.parse(decryptedJson) as unknown;
      } catch {
        throw new DomainError('INVALID_BACKUP_ARCHIVE', 'Decrypted archive is not valid JSON', 400);
      }
    }
    const { archive, tenantMatches } = await parseAndVerifyArchive(candidate, tenantId);
    if (outerTenantId !== null && outerTenantId !== archive.payload.tenantId) {
      throw new DomainError(
        'INVALID_BACKUP_ARCHIVE',
        'Encrypted backup envelope tenant metadata does not match decrypted payload',
        400,
      );
    }
    return { archive, encrypted, tenantMatches };
  }

  async inspectBackup(
    tenantId: string,
    actorId: string,
    input: { archive: unknown; passphrase?: string | null },
  ): Promise<RpcResult<BackupInspectResult>> {
    try {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'backup.view');
      const { archive, encrypted, tenantMatches } = await this.unwrapAndVerifyBackup(
        input.archive,
        tenantId,
        input.passphrase,
      );
      return {
        ok: true,
        data: {
          valid: true,
          encrypted,
          format: archive.payload.format,
          schemaVersion: archive.payload.schemaVersion,
          tenantId: archive.payload.tenantId,
          tenantMatches,
          businessName: archive.payload.businessName,
          exportedAt: archive.payload.exportedAt,
          checksumSha256: archive.checksumSha256,
          totalRows: archive.payload.totalRows,
          tableCounts: archive.payload.tableCounts,
        },
      };
    } catch (err) {
      return this.toRpcError(err);
    }
  }

  private async writePreDestructiveSafetySnapshot(
    tenantId: string,
    actor: { userId: string; displayName: string },
    kind: 'SAFETY_PRE_RESTORE' | 'SAFETY_PRE_RESET',
  ): Promise<string | null> {
    if (!this.env.MEDIA) return null;
    const archive = await buildTenantBackupArchive(this.ctx.storage.sql, tenantId);
    const body = JSON.stringify(archive);
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const r2Key = `backups/${tenantId}/safety/${ts}.json`;
    await this.env.MEDIA.put(r2Key, body, {
      httpMetadata: { contentType: 'application/json' },
      customMetadata: {
        tenantId,
        kind,
        checksumSha256: archive.checksumSha256,
      },
    });
    const sizeBytes = new TextEncoder().encode(body).byteLength;
    this.ctx.storage.transactionSync(() => {
      recordBackupHistoryTx(this.ctx.storage.sql, {
        kind,
        r2Key,
        checksumSha256: archive.checksumSha256,
        encrypted: false,
        sizeBytes,
        rowCount: archive.payload.totalRows,
        actorId: actor.userId,
        actorName: actor.displayName,
        note: `Automatic pre-destructive safety snapshot before ${kind === 'SAFETY_PRE_RESTORE' ? 'restore' : 'reset'}`,
      });
    });
    // Prune safety snapshots to keep last 3
    await this.pruneR2Prefix(`backups/${tenantId}/safety/`, 3);
    return r2Key;
  }

  private async pruneR2Prefix(prefix: string, keepCount: number): Promise<number> {
    if (!this.env.MEDIA) return 0;
    const listed = await this.env.MEDIA.list({ prefix, limit: 100 });
    const sorted = [...listed.objects].sort((a, b) => a.key.localeCompare(b.key));
    if (sorted.length <= keepCount) return 0;
    const toDelete = sorted.slice(0, sorted.length - keepCount).map((o) => o.key);
    await this.env.MEDIA.delete(toDelete);
    return toDelete.length;
  }

  async restoreBackup(
    tenantId: string,
    actorId: string,
    input: { archive: unknown; passphrase?: string | null; note?: string | null },
  ): Promise<
    RpcResult<{
      restoredTables: number;
      restoredRows: number;
      checksumSha256: string;
      safetySnapshotKey: string | null;
    }>
  > {
    try {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'backup.manage');
      const { archive, tenantMatches } = await this.unwrapAndVerifyBackup(
        input.archive,
        tenantId,
        input.passphrase,
      );
      if (!tenantMatches) {
        throw new DomainError(
          'TENANT_MISMATCH',
          'Backup archive belongs to a different business and cannot be restored here',
          403,
        );
      }

      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      const safetySnapshotKey = await this.writePreDestructiveSafetySnapshot(
        tenantId,
        actor,
        'SAFETY_PRE_RESTORE',
      );

      let restored!: { restoredTables: number; restoredRows: number; checksumSha256: string };
      this.ctx.storage.transactionSync(() => {
        restored = restoreTenantSnapshotTx(this.ctx.storage.sql, actor, archive, input.note ?? null);
      });

      return { ok: true, data: { ...restored, safetySnapshotKey } };
    } catch (err) {
      return this.toRpcError(err);
    }
  }

  async resetBusiness(
    tenantId: string,
    actorId: string,
    input: { note?: string | null },
  ): Promise<
    RpcResult<{
      wipedTables: number;
      preservedUsers: number;
      preservedRoles: number;
      safetySnapshotKey: string | null;
    }>
  > {
    try {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'backup.manage');
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      const safetySnapshotKey = await this.writePreDestructiveSafetySnapshot(
        tenantId,
        actor,
        'SAFETY_PRE_RESET',
      );

      let result!: { wipedTables: number; preservedUsers: number; preservedRoles: number };
      this.ctx.storage.transactionSync(() => {
        result = resetTenantBusinessTx(this.ctx.storage.sql, actor, input.note ?? null);
      });

      return { ok: true, data: { ...result, safetySnapshotKey } };
    } catch (err) {
      return this.toRpcError(err);
    }
  }

  /**
   * Smart Rolling R2 Auto-Backup & Activity-Aware Daily Metering maintenance runner.
   * - Rolling 7-day nightly (`backups/{tenantId}/daily/{YYYY-MM-DD}.json`), skipping idle days with 0 writes.
   * - 4 weekly checkpoints (`backups/{tenantId}/weekly/{YYYY-Www}.json`) for 1-month self-serve history.
   * - Daily usage telemetry roll-up into Control D1 `tenant_usage_daily` + `tenant_profiles.storage_used_mb`.
   */
  async runScheduledMaintenance(
    tenantId: string,
    opts?: { nowIso?: string; force?: boolean; fromAlarm?: boolean },
  ): Promise<
    RpcResult<{
      dailyBackupTaken: boolean;
      dailyBackupSkippedIdle: boolean;
      dailyR2Key: string | null;
      weeklyBackupTaken: boolean;
      weeklyR2Key: string | null;
      prunedDaily: number;
      prunedWeekly: number;
      telemetry: TenantUsageTelemetry;
    }>
  > {
    try {
      this.assertTenantOwner(tenantId);
      const sql = this.ctx.storage.sql;
      const now = opts?.nowIso ? new Date(opts.nowIso) : new Date();
      const nowIso = now.toISOString();
      const dateKey = nowIso.slice(0, 10);
      const weekKey = isoWeekKey(now);

      const getMeta = (k: string) =>
        (sql.exec('SELECT value FROM tenant_meta WHERE key = ?', k).toArray()[0] as { value: string } | undefined)
          ?.value ?? '';
      const setMeta = (k: string, v: string) =>
        sql.exec(
          'INSERT INTO tenant_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          k,
          v,
        );

      const lastWriteAt = getMeta('last_write_at');
      const lastDailyBackupAt = getMeta('last_daily_backup_at');
      const lastWeeklyKey = getMeta('last_weekly_backup_key');
      const lastMeteringDate = getMeta('last_metering_date');
      const hasNewWrites = Boolean(opts?.force) || (Boolean(lastWriteAt) && lastWriteAt > lastDailyBackupAt);

      let dailyBackupTaken = false;
      let dailyBackupSkippedIdle = false;
      let dailyR2Key: string | null = null;
      let weeklyBackupTaken = false;
      let weeklyR2Key: string | null = null;
      let prunedDaily = 0;
      let prunedWeekly = 0;

      // Step 1: Smart Rolling R2 Auto-Backup (isolated from D1 metering failure)
      if (this.env.MEDIA) {
        if (hasNewWrites) {
          try {
            const archive = await buildTenantBackupArchive(sql, tenantId);
            const body = JSON.stringify(archive);
            const sizeBytes = new TextEncoder().encode(body).byteLength;

            dailyR2Key = `backups/${tenantId}/daily/${dateKey}.json`;
            await this.env.MEDIA.put(dailyR2Key, body, {
              httpMetadata: { contentType: 'application/json' },
              customMetadata: {
                tenantId,
                kind: 'AUTO_DAILY',
                dateKey,
                checksumSha256: archive.checksumSha256,
              },
            });
            dailyBackupTaken = true;
            prunedDaily = await this.pruneR2Prefix(`backups/${tenantId}/daily/`, 7);

            this.ctx.storage.transactionSync(() => {
              setMeta('last_daily_backup_at', nowIso);
              recordBackupHistoryTx(sql, {
                kind: 'AUTO_DAILY',
                r2Key: dailyR2Key,
                checksumSha256: archive.checksumSha256,
                encrypted: false,
                sizeBytes,
                rowCount: archive.payload.totalRows,
                actorId: 'SYSTEM_ALARM',
                actorName: 'Nightly R2 Auto-Backup',
                note: `Rolling 7-day snapshot (${dateKey})`,
              });
            });

            if (lastWeeklyKey !== weekKey) {
              weeklyR2Key = `backups/${tenantId}/weekly/${weekKey}.json`;
              await this.env.MEDIA.put(weeklyR2Key, body, {
                httpMetadata: { contentType: 'application/json' },
                customMetadata: {
                  tenantId,
                  kind: 'AUTO_WEEKLY',
                  weekKey,
                  checksumSha256: archive.checksumSha256,
                },
              });
              weeklyBackupTaken = true;
              prunedWeekly = await this.pruneR2Prefix(`backups/${tenantId}/weekly/`, 4);

              this.ctx.storage.transactionSync(() => {
                setMeta('last_weekly_backup_key', weekKey);
                recordBackupHistoryTx(sql, {
                  kind: 'AUTO_WEEKLY',
                  r2Key: weeklyR2Key,
                  checksumSha256: archive.checksumSha256,
                  encrypted: false,
                  sizeBytes,
                  rowCount: archive.payload.totalRows,
                  actorId: 'SYSTEM_ALARM',
                  actorName: 'Weekly R2 Checkpoint',
                  note: `Rolling 4-week checkpoint (${weekKey})`,
                });
              });
            }
          } catch (r2Err) {
            if (!opts?.fromAlarm) throw r2Err;
            // Under alarm(), keep proceeding so D1 metering & next-day alarm schedule never break
          }
        } else {
          dailyBackupSkippedIdle = true;
        }
      }

      // Step 2: Daily Usage Telemetry Roll-Up into Control D1 (isolated from R2 failure)
      const telemetry = collectTenantUsageTelemetry(sql, tenantId, now);
      if (this.env.CONTROL_DB) {
        try {
          await this.env.CONTROL_DB.prepare(
            `INSERT INTO tenant_usage_daily (
               id, tenant_id, usage_date, monthly_invoices, active_products, active_users,
               sqlite_size_bytes, storage_used_mb, daily_write_ops, free_tier_alert, alert_reason, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(tenant_id, usage_date) DO UPDATE SET
               monthly_invoices = excluded.monthly_invoices,
               active_products = excluded.active_products,
               active_users = excluded.active_users,
               sqlite_size_bytes = excluded.sqlite_size_bytes,
               storage_used_mb = excluded.storage_used_mb,
               daily_write_ops = excluded.daily_write_ops,
               free_tier_alert = excluded.free_tier_alert,
               alert_reason = excluded.alert_reason,
               updated_at = excluded.updated_at`,
          )
            .bind(
              generateUlid(),
              tenantId,
              telemetry.usageDate,
              telemetry.monthlyInvoices,
              telemetry.activeProducts,
              telemetry.activeUsers,
              telemetry.sqliteSizeBytes,
              telemetry.storageUsedMb,
              telemetry.dailyWriteOps,
              telemetry.freeTierAlert ? 1 : 0,
              telemetry.alertReason,
              nowIso,
            )
            .run();

          await this.env.CONTROL_DB.prepare(
            'UPDATE tenant_profiles SET storage_used_mb = ?, updated_at = ? WHERE tenant_id = ?',
          )
            .bind(telemetry.storageUsedMb, nowIso, tenantId)
            .run();
        } catch (d1Err) {
          if (!opts?.fromAlarm) throw d1Err;
        }
      }

      // Step 2b: Auto-purge expired >30-day Recycle Bin entries inside TenantDO
      this.ctx.storage.transactionSync(() => {
        purgeExpiredRecycleBinTx(sql, now.getTime(), 'SYSTEM_ALARM');
      });

      // Only reset daily_write_ops on day rollover or scheduled alarm run (never allow mid-day manual reset to evade alerts)
      if (opts?.fromAlarm || lastMeteringDate !== telemetry.usageDate) {
        this.ctx.storage.transactionSync(() => {
          setMeta('last_metering_date', telemetry.usageDate);
          setMeta('daily_write_ops', '0');
        });
      }

      await this.ensureMaintenanceAlarmScheduled(now.getTime());

      return {
        ok: true,
        data: {
          dailyBackupTaken,
          dailyBackupSkippedIdle,
          dailyR2Key,
          weeklyBackupTaken,
          weeklyR2Key,
          prunedDaily,
          prunedWeekly,
          telemetry,
        },
      };
    } catch (err) {
      return this.toRpcError(err);
    }
  }

  // ==========================================================================
  // Phase 8C-1 (MOD-020): 30-Day Recycle Bin RPCs
  // ==========================================================================

  async listRecycleBin(
    tenantId: string,
    actorId: string,
    query: {
      state?: string;
      entityKind?: string;
      module?: string;
      search?: string;
      cursor?: string;
      limit?: number;
    },
  ): Promise<RpcResult<RecycleBinListResult>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return this.ctx.storage.transactionSync(() =>
        listRecycleBinEntries(this.ctx.storage.sql, perms, query),
      );
    });
  }

  async getRecycleBinItem(
    tenantId: string,
    actorId: string,
    id: string,
  ): Promise<RpcResult<RecycleBinDetailDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return this.ctx.storage.transactionSync(() =>
        getRecycleBinEntry(this.ctx.storage.sql, perms, id),
      );
    });
  }

  async archiveToRecycleBin(
    tenantId: string,
    actorId: string,
    input: { entityKind: string; sourceId: string; reason?: string | null },
  ): Promise<RpcResult<RecycleBinEntryDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      return this.ctx.storage.transactionSync(() =>
        archiveEligibleEntityTx(this.ctx.storage.sql, perms, actor, input),
      );
    });
  }

  async restoreRecycleBinItem(
    tenantId: string,
    actorId: string,
    id: string,
  ): Promise<RpcResult<RecycleBinEntryDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      return this.ctx.storage.transactionSync(() =>
        restoreRecycleBinEntryTx(this.ctx.storage.sql, perms, actor, id),
      );
    });
  }

  async purgeRecycleBinItem(
    tenantId: string,
    actorId: string,
    id: string,
  ): Promise<RpcResult<{ entry: RecycleBinEntryDto; hardDeletedSource: boolean }>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      const res = this.ctx.storage.transactionSync(() =>
        purgeRecycleBinEntryTx(this.ctx.storage.sql, perms, actor, id),
      );
      if (res.orphanedR2Key && res.orphanedR2Key.startsWith(`tenants/${tenantId}/`)) {
        await this.env.MEDIA.delete(res.orphanedR2Key);
      }
      return { entry: res.entry, hardDeletedSource: res.hardDeletedSource };
    });
  }

  async purgeExpiredRecycleBin(
    tenantId: string,
    actorId: string,
    opts?: { nowMs?: number },
  ): Promise<RpcResult<{ expiredCount: number; purgedPurchaseDrafts: number; purgedQuotations: number }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      this.assertActorPermission(actorId, 'recovery.purge');
      return this.ctx.storage.transactionSync(() =>
        purgeExpiredRecycleBinTx(this.ctx.storage.sql, opts?.nowMs ?? Date.now(), actorId),
      );
    });
  }

  // ==========================================================================
  // Phase 8C-1 (MOD-020): Single-Writer Offline Device & Sync Replay RPCs
  // ==========================================================================

  async getOfflineStatus(
    tenantId: string,
    actorId: string,
    currentDeviceKey: string | null,
  ): Promise<RpcResult<OfflineStatusResponseDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return getOfflineStatus(this.ctx.storage.sql, tenantId, perms, currentDeviceKey);
    });
  }

  async listOfflineDevices(
    tenantId: string,
    actorId: string,
    currentDeviceKey: string | null,
  ): Promise<RpcResult<{ devices: OfflineDeviceDto[]; activeDeviceId: string | null }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listOfflineDevices(this.ctx.storage.sql, perms, currentDeviceKey);
    });
  }

  async registerOfflineDevice(
    tenantId: string,
    actorId: string,
    input: { publicKey: unknown; name: unknown; platform: unknown; deviceKey?: unknown },
  ): Promise<RpcResult<OfflineDeviceDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      return this.ctx.storage.transactionSync(() =>
        registerOfflineDeviceTx(this.ctx.storage.sql, perms, actor, input),
      );
    });
  }

  async requestOfflineDevice(
    tenantId: string,
    actorId: string,
    deviceKey: string,
  ): Promise<RpcResult<OfflineDeviceDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      return this.ctx.storage.transactionSync(() =>
        requestOfflineWriteTx(this.ctx.storage.sql, perms, actor, deviceKey),
      );
    });
  }

  async reportOfflineGate(
    tenantId: string,
    actorId: string,
    deviceKey: string,
    input: { installed: unknown; persisted: unknown; availableBytes: unknown },
  ): Promise<RpcResult<OfflineDeviceDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return this.ctx.storage.transactionSync(() =>
        reportOfflineGateTx(this.ctx.storage.sql, perms, actorId, deviceKey, input),
      );
    });
  }

  async approveOfflineDevice(
    tenantId: string,
    actorId: string,
    currentDeviceKey: string | null,
    input: { deviceId: unknown; name?: unknown },
  ): Promise<RpcResult<OfflineDeviceDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      return this.ctx.storage.transactionSync(() =>
        approveOfflineDeviceTx(this.ctx.storage.sql, perms, actor, currentDeviceKey, input),
      );
    });
  }

  async renameOfflineDevice(
    tenantId: string,
    actorId: string,
    currentDeviceKey: string | null,
    input: { deviceId: unknown; name: unknown },
  ): Promise<RpcResult<OfflineDeviceDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      return this.ctx.storage.transactionSync(() =>
        renameOfflineDeviceTx(this.ctx.storage.sql, perms, actor, currentDeviceKey, input),
      );
    });
  }

  async revokeOfflineDevice(
    tenantId: string,
    actorId: string,
    currentDeviceKey: string | null,
    input: { deviceId: unknown; drainFirst?: unknown; reason?: unknown },
  ): Promise<RpcResult<OfflineDeviceDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      return this.ctx.storage.transactionSync(() =>
        revokeOfflineDeviceTx(this.ctx.storage.sql, perms, actor, currentDeviceKey, input),
      );
    });
  }

  async forceRevokeOfflineDevice(
    tenantId: string,
    actorId: string,
    currentDeviceKey: string | null,
    input: { deviceId: unknown; reason: unknown },
  ): Promise<RpcResult<OfflineDeviceDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      return this.ctx.storage.transactionSync(() =>
        forceRevokeOfflineDeviceTx(this.ctx.storage.sql, perms, actor, currentDeviceKey, input),
      );
    });
  }

  async replaceOfflineWriter(
    tenantId: string,
    actorId: string,
    currentDeviceKey: string | null,
    input: { deviceId: unknown; name?: unknown; forceOldDevice?: unknown; reason?: unknown },
  ): Promise<RpcResult<OfflineDeviceDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      return this.ctx.storage.transactionSync(() =>
        replaceOfflineWriterTx(this.ctx.storage.sql, perms, actor, currentDeviceKey, input),
      );
    });
  }

  async getOfflineUsers(
    tenantId: string,
    actorId: string,
    deviceId: string,
  ): Promise<RpcResult<OfflineDeviceUsersDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return getOfflineDeviceUsers(this.ctx.storage.sql, perms, deviceId);
    });
  }

  async setOfflineUsers(
    tenantId: string,
    actorId: string,
    deviceId: string,
    userIds: unknown,
  ): Promise<RpcResult<OfflineDeviceUsersDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      return this.ctx.storage.transactionSync(() =>
        setOfflineDeviceUsersTx(this.ctx.storage.sql, perms, actor, deviceId, userIds),
      );
    });
  }

  async getOfflineSnapshot(
    tenantId: string,
    actorId: string,
    deviceKey: string,
  ): Promise<RpcResult<OfflineSnapshotDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      return buildOfflineSnapshot(this.ctx.storage.sql, perms, actor, deviceKey);
    });
  }

  async reportOfflineSnapshot(
    tenantId: string,
    actorId: string,
    deviceKey: string,
    input: { storedBytes: unknown; usageBytes?: unknown; quotaBytes?: unknown; elapsedMs: unknown },
  ): Promise<RpcResult<OfflineDeviceDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return this.ctx.storage.transactionSync(() =>
        reportOfflineSnapshotTx(this.ctx.storage.sql, perms, actorId, deviceKey, input),
      );
    });
  }

  async syncPush(
    tenantId: string,
    actorId: string,
    input: { wireVersion: unknown; deviceKey: unknown; operations: unknown; queueEmpty?: unknown },
  ): Promise<RpcResult<SyncPushResponseDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      return pushSyncOperations(
        {
          sql: this.ctx.storage.sql,
          transactionSync: (fn) => this.ctx.storage.transactionSync(fn),
          saleCtx: () => this.saleCtx(),
          moneyCtx: () => this.moneyCtx(),
        },
        perms,
        actor,
        input,
      );
    });
  }

  async syncPull(
    tenantId: string,
    actorId: string,
    deviceKey: string,
    query: { cursor?: string; limit?: number },
  ): Promise<RpcResult<SyncPullResponseDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return this.ctx.storage.transactionSync(() =>
        pullSyncChanges(this.ctx.storage.sql, perms, actorId, deviceKey, query),
      );
    });
  }

  async syncStatus(
    tenantId: string,
    actorId: string,
    deviceKey: string | null,
  ): Promise<RpcResult<SyncStatusDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return getSyncStatus(this.ctx.storage.sql, perms, deviceKey);
    });
  }

  async listSyncConflicts(
    tenantId: string,
    actorId: string,
    query: { status?: string; limit?: number; cursor?: string },
  ): Promise<RpcResult<{ items: SyncConflictDto[]; nextCursor: string | null }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listSyncConflicts(this.ctx.storage.sql, perms, query);
    });
  }

  async resolveSyncConflict(
    tenantId: string,
    actorId: string,
    conflictId: string,
    input: { resolution: unknown; reason?: unknown; patch?: unknown },
  ): Promise<RpcResult<SyncConflictDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      const actor = { userId: actorId, displayName: this.getActorDisplayName(actorId) };
      return resolveSyncConflict(
        {
          sql: this.ctx.storage.sql,
          transactionSync: (fn) => this.ctx.storage.transactionSync(fn),
          saleCtx: () => this.saleCtx(),
          moneyCtx: () => this.moneyCtx(),
        },
        perms,
        actor,
        conflictId,
        input,
      );
    });
  }

  // ==========================================================================
  // Phase 7A-1 (MOD-010): Non-Posting Quotations & Conversion Preview RPCs
  // ==========================================================================

  private quotationCtx(): QuotationStoreContext {
    return {
      sql: this.ctx.storage.sql,
      transactionSync: <T>(fn: () => T) => this.ctx.storage.transactionSync(fn),
      writeAudit: (eventType, sourceId, actorId, payload, nowIso) =>
        this.writeAudit(eventType, sourceId, actorId, payload, nowIso),
    };
  }

  async listQuotations(
    tenantId: string,
    actorId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<QuotationListResultDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listQuotations(this.quotationCtx(), perms, query);
    });
  }

  async createQuotation(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<QuotationDetailDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return createQuotationTx(this.quotationCtx(), perms, actorId, operationId, body);
    });
  }

  async readQuotationDetail(
    tenantId: string,
    actorId: string,
    quotationId: string,
  ): Promise<RpcResult<QuotationDetailDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readQuotationDetail(this.quotationCtx(), perms, quotationId);
    });
  }

  async updateQuotation(
    tenantId: string,
    actorId: string,
    quotationId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<QuotationDetailDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return updateQuotationTx(this.quotationCtx(), perms, actorId, quotationId, body);
    });
  }

  async transitionQuotationStatus(
    tenantId: string,
    actorId: string,
    quotationId: string,
    body: Record<string, unknown>,
  ): Promise<RpcResult<QuotationDetailDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return transitionQuotationStatusTx(this.quotationCtx(), perms, actorId, quotationId, body);
    });
  }

  async duplicateQuotation(
    tenantId: string,
    actorId: string,
    quotationId: string,
    operationId: string | null,
    body: Record<string, unknown>,
  ): Promise<RpcResult<QuotationDetailDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return duplicateQuotationTx(this.quotationCtx(), perms, actorId, quotationId, operationId, body);
    });
  }

  async deleteQuotationDraft(
    tenantId: string,
    actorId: string,
    quotationId: string,
  ): Promise<RpcResult<{ deleted: true; id: string; recycleEntryId: string }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return deleteQuotationDraftTx(this.quotationCtx(), perms, actorId, quotationId);
    });
  }

  async readQuotationConversionPreview(
    tenantId: string,
    actorId: string,
    quotationId: string,
  ): Promise<RpcResult<QuotationConversionPreviewDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readQuotationConversionPreview(this.quotationCtx(), perms, quotationId);
    });
  }

  // ==========================================================================
  // Phase 7C-1 (MOD-013): Serial Lifecycle & Warranty Claims RPCs
  // ==========================================================================

  private warrantyCtx(): WarrantyStoreContext {
    return {
      sql: this.ctx.storage.sql,
      transactionSync: <T>(fn: () => T) => this.ctx.storage.transactionSync(fn),
      writeAudit: (eventType, sourceId, actorId, payload, nowIso) =>
        this.writeAudit(eventType, sourceId, actorId, payload, nowIso),
    };
  }

  async recordPurchaseSerials(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
    testHooks?: { failBeforeCommit?: boolean },
  ): Promise<RpcResult<RecordPurchaseSerialsResultDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return recordPurchaseSerialsTx(this.warrantyCtx(), perms, actorId, operationId, body, testHooks);
    });
  }

  async readPurchaseSerialProgress(
    tenantId: string,
    actorId: string,
    purchaseId: string,
  ): Promise<RpcResult<PurchaseSerialProgressDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readPurchaseSerialProgress(this.warrantyCtx(), perms, purchaseId);
    });
  }

  async listAvailableProductSerials(
    tenantId: string,
    actorId: string,
    productId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<AvailableSerialsListDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listAvailableProductSerials(this.warrantyCtx(), perms, productId, query);
    });
  }

  async lookupWarrantyClaims(
    tenantId: string,
    actorId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<WarrantyLookupResultDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return lookupWarrantyCandidates(this.warrantyCtx(), perms, query);
    });
  }

  async listWarrantyClaims(
    tenantId: string,
    actorId: string,
    query: Record<string, string | undefined>,
  ): Promise<RpcResult<WarrantyClaimListResultDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listWarrantyClaims(this.warrantyCtx(), perms, query);
    });
  }

  async readWarrantyClaimDetail(
    tenantId: string,
    actorId: string,
    claimId: string,
  ): Promise<RpcResult<WarrantyClaimDetailDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readWarrantyClaimDetail(this.warrantyCtx(), perms, claimId);
    });
  }

  async createWarrantyClaim(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    body: Record<string, unknown>,
    testHooks?: { failBeforeCommit?: boolean },
  ): Promise<RpcResult<WarrantyClaimDetailDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return createWarrantyClaimTx(this.warrantyCtx(), perms, actorId, operationId, body, testHooks);
    });
  }

  async moveWarrantyClaim(
    tenantId: string,
    actorId: string,
    claimId: string,
    operationId: string | null,
    body: Record<string, unknown>,
    testHooks?: { failBeforeCommit?: boolean },
  ): Promise<RpcResult<WarrantyClaimDetailDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return moveWarrantyClaimTx(this.warrantyCtx(), perms, actorId, claimId, operationId, body, testHooks);
    });
  }

  // ==========================================================================
  // Phase 7D-1 (MOD-014): Bank & MFS Reconciliation RPCs
  // ==========================================================================

  async listMoneyReconciliations(
    tenantId: string,
    actorId: string,
    rawQuery: Record<string, string | undefined>,
  ): Promise<RpcResult<ReconciliationListDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return listReconciliations(this.moneyCtx(), perms, rawQuery);
    });
  }

  async readMoneyReconciliationWorkspace(
    tenantId: string,
    actorId: string,
    reconciliationId: string,
  ): Promise<RpcResult<ReconciliationWorkspaceDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readReconciliationWorkspace(this.moneyCtx(), perms, reconciliationId);
    });
  }

  async startMoneyReconciliation(
    tenantId: string,
    actorId: string,
    operationId: string | null,
    rawBody: Record<string, unknown>,
    testHooks?: { failBeforeCommit?: boolean },
  ): Promise<RpcResult<ReconciliationWorkspaceDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return startReconciliationTx(this.moneyCtx(), actorId, perms, operationId, rawBody, testHooks);
    });
  }

  async assertMoneyReconciliationUploadPermission(
    tenantId: string,
    actorId: string,
    reconciliationId: string,
  ): Promise<RpcResult<{ accountId: string; status: ReconciliationStatus; toDate: string }>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return assertReconciliationUploadPermission(this.moneyCtx(), perms, reconciliationId);
    });
  }

  async recordUploadedMoneyStatementFile(
    tenantId: string,
    actorId: string,
    reconciliationId: string,
    input: {
      fileId: string;
      r2Key: string;
      parsed: Omit<ParsedStatementResult, 'bytes'>;
    },
    testHooks?: { failBeforeCommit?: boolean },
  ): Promise<RpcResult<StatementPreviewDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return recordUploadedStatementFileTx(this.moneyCtx(), actorId, perms, reconciliationId, input, testHooks);
    });
  }

  async readMoneyReconciliationFileMeta(
    tenantId: string,
    actorId: string,
    reconciliationId: string,
    fileId: string,
  ): Promise<RpcResult<ReconciliationFileMetaDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return readReconciliationFileMeta(this.moneyCtx(), perms, reconciliationId, fileId);
    });
  }

  async confirmMoneyStatement(
    tenantId: string,
    actorId: string,
    reconciliationId: string,
    operationId: string | null,
    rawBody: Record<string, unknown>,
    testHooks?: { failBeforeCommit?: boolean },
  ): Promise<RpcResult<ReconciliationWorkspaceDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return confirmStatementTx(this.moneyCtx(), actorId, perms, reconciliationId, operationId, rawBody, testHooks);
    });
  }

  async saveMoneyReconciliationMatch(
    tenantId: string,
    actorId: string,
    reconciliationId: string,
    operationId: string | null,
    rawBody: Record<string, unknown>,
    testHooks?: { failBeforeCommit?: boolean },
  ): Promise<RpcResult<ReconciliationWorkspaceDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return saveReconciliationMatchTx(
        this.moneyCtx(),
        actorId,
        perms,
        reconciliationId,
        operationId,
        rawBody,
        testHooks,
      );
    });
  }

  async removeMoneyReconciliationMatch(
    tenantId: string,
    actorId: string,
    reconciliationId: string,
    matchId: string,
    testHooks?: { failBeforeCommit?: boolean },
  ): Promise<RpcResult<ReconciliationWorkspaceDto>> {
    return this.runRpc(() => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return removeReconciliationMatchTx(this.moneyCtx(), actorId, perms, reconciliationId, matchId, testHooks);
    });
  }

  async completeMoneyReconciliation(
    tenantId: string,
    actorId: string,
    reconciliationId: string,
    operationId: string | null,
    rawBody: Record<string, unknown>,
    testHooks?: { failBeforeCommit?: boolean },
  ): Promise<RpcResult<ReconciliationWorkspaceDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return completeReconciliationTx(
        this.moneyCtx(),
        actorId,
        perms,
        reconciliationId,
        operationId,
        rawBody,
        testHooks,
      );
    });
  }

  async reopenMoneyReconciliation(
    tenantId: string,
    actorId: string,
    reconciliationId: string,
    operationId: string | null,
    rawBody: Record<string, unknown>,
    testHooks?: { failBeforeCommit?: boolean },
  ): Promise<RpcResult<ReconciliationWorkspaceDto>> {
    return this.runRpc(async () => {
      this.assertTenantOwner(tenantId);
      const perms = this.getActorPermissionSet(actorId);
      return reopenReconciliationTx(
        this.moneyCtx(),
        actorId,
        perms,
        reconciliationId,
        operationId,
        rawBody,
        testHooks,
      );
    });
  }

  override async alarm(): Promise<void> {
    const nextRunMs = Date.now() + 86_400_000;
    try {
      const tenantIdRow = this.ctx.storage.sql
        .exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'tenant_id'")
        .toArray()[0];
      if (!tenantIdRow?.value) return;
      await this.runScheduledMaintenance(tenantIdRow.value, { fromAlarm: true });
    } finally {
      // Always reschedule next nightly maintenance alarm so transient errors never kill the chain
      await this.ctx.storage.setAlarm(nextRunMs);
    }
  }

  private toRpcError(err: unknown): RpcResult<never> {
    if (err instanceof DomainError) {
      return {
        ok: false,
        error: {
          status: err.status,
          code: err.code,
          message: err.rawMessage,
          details: err.details,
        },
      };
    }
    const msg = err instanceof Error ? err.message : 'Internal tenant error';
    return {
      ok: false,
      error: {
        status: 500,
        code: 'INTERNAL_ERROR',
        message: msg,
        details: {},
      },
    };
  }
}
