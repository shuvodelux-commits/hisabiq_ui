import { DomainError } from '../http/envelope.ts';
import type { PermissionCode } from '../domain/permissions.ts';
import {
  validateExpenseCategoryCreateInput,
  validateExpenseCategoryUpdateInput,
  validateExpenseCreateInput,
  validateExpenseListQuery,
  validateExpenseSettleInput,
  validateExpenseVoidInput,
  type ExpenseCategoryStatus,
  type ExpenseSettlementStatus,
  type ExpenseStatus,
} from '../domain/expenseOpsValidation.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import { assertPeriodOpenTx } from './backupPeriodStore.ts';
import { markRecycleRestoredForSourceTx } from './recycleBinStore.ts';
import {
  assertCashDrawerEligibilityTx,
  escapeLike,
  nextSequence,
  postBalancedJournalTx,
  readActorDisplayName,
  readIdempotencyHit,
  readTenantBusinessDate,
  requirePerm,
  requirePrefixViewPerm,
  resolveMoneyAccountByCode,
  resolveOperationId,
  saveIdempotency,
  sha256Hex,
  type JournalLineSpec,
  type MoneyAccountRow,
  type MoneyStoreContext,
} from './moneyStore.ts';

const DEFAULT_EXPENSE_CATEGORIES: ReadonlyArray<{ name: string; nameBn: string }> = [
  { name: 'Shop Rent', nameBn: 'দোকান ভাড়া' },
  { name: 'Electricity & Utilities', nameBn: 'বিদ্যুৎ ও ইউটিলিটি' },
  { name: 'Staff Salary', nameBn: 'কর্মচারী বেতন' },
  { name: 'Transport & Delivery', nameBn: 'পরিবহন ও ডেলিভারি' },
  { name: 'Shop Supplies', nameBn: 'দোকানের সরঞ্জাম' },
  { name: 'Packaging', nameBn: 'প্যাকেজিং' },
  { name: 'Marketing & Promotion', nameBn: 'মার্কেটিং ও প্রচার' },
  { name: 'Maintenance & Repair', nameBn: 'মেরামত ও রক্ষণাবেক্ষণ' },
  { name: 'Tea & Refreshments', nameBn: 'চা ও আপ্যায়ন' },
  { name: 'Miscellaneous', nameBn: 'বিবিধ খরচ' },
];

export interface ExpenseCategoryDto {
  id: string;
  name: string;
  nameBn: string | null;
  isSystem: boolean;
  status: ExpenseCategoryStatus;
  version: number;
  expenseCount: number;
}

export interface ExpensePaymentDto {
  id: string;
  number: string;
  businessDate: string;
  accountCode: string;
  accountName: string;
  amountMinor: number;
  note: string | null;
  isInitial: boolean;
  createdAt: string;
}

export interface ExpenseListRowDto {
  id: string;
  number: string;
  categoryId: string;
  categoryName: string;
  title: string;
  payeeName: string | null;
  payeePartyId: string | null;
  referenceNo: string | null;
  businessDate: string;
  dueDate: string | null;
  totalMinor: number;
  paidMinor: number;
  dueMinor: number;
  settlementStatus: ExpenseSettlementStatus;
  status: ExpenseStatus;
  overdue: boolean;
  version: number;
}

export interface ExpenseSummaryDto {
  expenseCount: number;
  periodTotalMinor: number;
  paidTotalMinor: number;
  unpaidTotalMinor: number;
  overdueTotalMinor: number;
}

export interface ExpenseListDto {
  data: ExpenseListRowDto[];
  page: { nextCursor: string | null; hasMore: boolean };
  summary: ExpenseSummaryDto;
}

export interface ExpenseDetailDto extends ExpenseListRowDto {
  notes: string | null;
  voidReason: string | null;
  voidedAt: string | null;
  createdByName: string | null;
  createdAt: string;
  payments: ExpensePaymentDto[];
}

function normalizeCategoryName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function ensureDefaultExpenseCategories(sql: SqlStorage): void {
  const existing = sql.exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM expense_categories').one();
  if (existing.cnt > 0) return;
  const now = new Date().toISOString();
  for (const cat of DEFAULT_EXPENSE_CATEGORIES) {
    sql.exec(
      `INSERT OR IGNORE INTO expense_categories
       (id, name, name_bn, name_normalized, is_system, status, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, 'ACTIVE', 1, ?, ?)`,
      generateUlid(),
      cat.name,
      cat.nameBn,
      normalizeCategoryName(cat.name),
      now,
      now,
    );
  }
}

function hydrateExpenseRow(
  r: {
    id: string;
    number: string;
    category_id: string;
    category_name: string;
    title: string;
    payee_name: string | null;
    payee_party_id: string | null;
    reference_no: string | null;
    business_date: string;
    due_date: string | null;
    total_minor: number;
    paid_minor: number;
    due_minor: number;
    settlement_status: ExpenseSettlementStatus;
    status: ExpenseStatus;
    version: number;
  },
  today: string,
): ExpenseListRowDto {
  return {
    id: r.id,
    number: r.number,
    categoryId: r.category_id,
    categoryName: r.category_name,
    title: r.title,
    payeeName: r.payee_name,
    payeePartyId: r.payee_party_id,
    referenceNo: r.reference_no,
    businessDate: r.business_date,
    dueDate: r.due_date,
    totalMinor: r.total_minor,
    paidMinor: r.paid_minor,
    dueMinor: r.due_minor,
    settlementStatus: r.settlement_status,
    status: r.status,
    overdue: r.status === 'POSTED' && r.due_minor > 0 && r.due_date !== null && r.due_date < today,
    version: r.version,
  };
}

function readExpenseDetailInternal(sql: SqlStorage, expenseId: string, today: string): ExpenseDetailDto {
  const row = sql
    .exec<{
      id: string;
      number: string;
      category_id: string;
      category_name: string;
      title: string;
      payee_name: string | null;
      payee_party_id: string | null;
      reference_no: string | null;
      business_date: string;
      due_date: string | null;
      total_minor: number;
      paid_minor: number;
      due_minor: number;
      settlement_status: ExpenseSettlementStatus;
      status: ExpenseStatus;
      notes: string | null;
      void_reason: string | null;
      voided_at: string | null;
      version: number;
      created_by_name: string | null;
      created_at: string;
    }>(
      `SELECT id, number, category_id, category_name, title, payee_name, payee_party_id,
              reference_no, business_date, due_date, total_minor, paid_minor, due_minor,
              settlement_status, status, notes, void_reason, voided_at, version,
              created_by_name, created_at
       FROM expenses
       WHERE id = ? LIMIT 1`,
      expenseId,
    )
    .toArray()[0];

  if (!row) {
    throw new DomainError('EXPENSE_NOT_FOUND', 'Expense record not found', 404);
  }

  const payments = sql
    .exec<{
      id: string;
      number: string;
      business_date: string;
      account_code: string;
      account_name: string;
      amount_minor: number;
      note: string | null;
      is_initial: number;
      created_at: string;
    }>(
      `SELECT id, number, business_date, account_code, account_name, amount_minor, note, is_initial, created_at
       FROM expense_payments
       WHERE expense_id = ?
       ORDER BY id ASC`,
      expenseId,
    )
    .toArray()
    .map((p) => ({
      id: p.id,
      number: p.number,
      businessDate: p.business_date,
      accountCode: p.account_code,
      accountName: p.account_name,
      amountMinor: p.amount_minor,
      note: p.note,
      isInitial: p.is_initial === 1,
      createdAt: p.created_at,
    }));

  return {
    ...hydrateExpenseRow(row, today),
    notes: row.notes,
    voidReason: row.void_reason,
    voidedAt: row.voided_at,
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    payments,
  };
}

// ============================================================================
// 1. Expense Categories CRUD
// ============================================================================

export function listExpenseCategories(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  includeArchived: boolean,
): ExpenseCategoryDto[] {
  if (!permissions.has('expense.record.view') && !permissions.has('expense.record.create')) {
    throw new DomainError('FORBIDDEN', 'Missing permission: expense.record.view', 403);
  }
  ensureDefaultExpenseCategories(ctx.sql);

  const where = includeArchived ? '' : `WHERE c.status = 'ACTIVE'`;
  const rows = ctx.sql
    .exec<{
      id: string;
      name: string;
      name_bn: string | null;
      is_system: number;
      status: ExpenseCategoryStatus;
      version: number;
      expense_count: number;
    }>(
      `SELECT c.id, c.name, c.name_bn, c.is_system, c.status, c.version,
              (SELECT COUNT(*) FROM expenses e WHERE e.category_id = c.id) AS expense_count
       FROM expense_categories c
       ${where}
       ORDER BY c.is_system DESC, c.name ASC`,
    )
    .toArray();

  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    nameBn: r.name_bn,
    isSystem: r.is_system === 1,
    status: r.status,
    version: r.version,
    expenseCount: r.expense_count,
  }));
}

export function createExpenseCategoryTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  rawBody: unknown,
): ExpenseCategoryDto {
  requirePerm(permissions, 'expense.record.create');
  ensureDefaultExpenseCategories(ctx.sql);
  const input = validateExpenseCategoryCreateInput(rawBody);
  const norm = normalizeCategoryName(input.name);

  return ctx.transactionSync(() => {
    const dup = ctx.sql
      .exec<{ id: string }>('SELECT id FROM expense_categories WHERE name_normalized = ? LIMIT 1', norm)
      .toArray()[0];
    if (dup) {
      throw new DomainError('DUPLICATE_EXPENSE_CATEGORY', `Expense category "${input.name}" already exists`, 409);
    }

    const id = generateUlid();
    const now = new Date().toISOString();
    ctx.sql.exec(
      `INSERT INTO expense_categories
       (id, name, name_bn, name_normalized, is_system, status, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 'ACTIVE', 1, ?, ?)`,
      id,
      input.name,
      input.nameBn,
      norm,
      now,
      now,
    );

    ctx.sql.exec(
      `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
       VALUES (?, 'EXPENSE_CATEGORY_CREATED', ?, ?, ?, ?)`,
      generateUlid(),
      id,
      actorId,
      JSON.stringify({ name: input.name, nameBn: input.nameBn }),
      now,
    );

    return {
      id,
      name: input.name,
      nameBn: input.nameBn,
      isSystem: false,
      status: 'ACTIVE',
      version: 1,
      expenseCount: 0,
    };
  });
}

export function updateExpenseCategoryTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  categoryId: string,
  rawBody: unknown,
): ExpenseCategoryDto {
  requirePerm(permissions, 'expense.record.create');
  if (!isUlid(categoryId)) {
    throw new DomainError('VALIDATION_ERROR', 'categoryId must be a valid ULID', 400, { field: 'id' });
  }
  ensureDefaultExpenseCategories(ctx.sql);
  const input = validateExpenseCategoryUpdateInput(rawBody);

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<{
        id: string;
        name: string;
        name_bn: string | null;
        is_system: number;
        status: ExpenseCategoryStatus;
        version: number;
      }>(
        `SELECT id, name, name_bn, is_system, status, version
         FROM expense_categories
         WHERE id = ? LIMIT 1`,
        categoryId,
      )
      .toArray()[0];

    if (!existing) {
      throw new DomainError('EXPENSE_CATEGORY_NOT_FOUND', 'Expense category not found', 404);
    }
    if (existing.version !== input.expectedVersion) {
      throw new DomainError(
        'VERSION_CONFLICT',
        `Expected version ${input.expectedVersion}, found ${existing.version}`,
        409,
      );
    }
    if (existing.is_system === 1 && input.status === 'ARCHIVED') {
      throw new DomainError('SYSTEM_RESERVED', 'System expense categories cannot be archived', 409);
    }

    const nextName = input.name ?? existing.name;
    const nextNameBn = input.nameBn !== undefined ? input.nameBn : existing.name_bn;
    const nextStatus = input.status ?? existing.status;
    const nextNorm = normalizeCategoryName(nextName);

    const dup = ctx.sql
      .exec<{ id: string }>(
        'SELECT id FROM expense_categories WHERE name_normalized = ? AND id != ? LIMIT 1',
        nextNorm,
        categoryId,
      )
      .toArray()[0];
    if (dup) {
      throw new DomainError('DUPLICATE_EXPENSE_CATEGORY', `Expense category "${nextName}" already exists`, 409);
    }

    const nextVersion = existing.version + 1;
    const now = new Date().toISOString();
    ctx.sql.exec(
      `UPDATE expense_categories
       SET name = ?, name_bn = ?, name_normalized = ?, status = ?, version = ?, updated_at = ?
       WHERE id = ?`,
      nextName,
      nextNameBn,
      nextNorm,
      nextStatus,
      nextVersion,
      now,
      categoryId,
    );
    if (existing.status === 'ARCHIVED' && nextStatus === 'ACTIVE') {
      markRecycleRestoredForSourceTx(
        ctx.sql,
        'EXPENSE_CATEGORY',
        categoryId,
        { userId: actorId, displayName: readActorDisplayName(ctx.sql, actorId) },
        now,
      );
    }

    ctx.sql.exec(
      `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
       VALUES (?, 'EXPENSE_CATEGORY_UPDATED', ?, ?, ?, ?)`,
      generateUlid(),
      categoryId,
      actorId,
      JSON.stringify({ name: nextName, status: nextStatus, version: nextVersion }),
      now,
    );

    const cnt = ctx.sql
      .exec<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM expenses WHERE category_id = ?', categoryId)
      .one();

    return {
      id: categoryId,
      name: nextName,
      nameBn: nextNameBn,
      isSystem: existing.is_system === 1,
      status: nextStatus,
      version: nextVersion,
      expenseCount: cnt.cnt,
    };
  });
}

// ============================================================================
// 2. Expenses List, Create, Detail, Settle Due & Void (MOD-012 / D07)
// ============================================================================

export function listExpenses(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  rawQuery: Record<string, string | undefined>,
): ExpenseListDto {
  requirePerm(permissions, 'expense.record.view');
  ensureDefaultExpenseCategories(ctx.sql);
  const query = validateExpenseListQuery(rawQuery);
  const today = readTenantBusinessDate(ctx.sql);

  const clauses: string[] = [];
  const params: SqlStorageValue[] = [];

  if (query.search) {
    const like = `%${escapeLike(query.search.toLowerCase())}%`;
    clauses.push(
      `(LOWER(number) LIKE ? ESCAPE '\\' OR LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(category_name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(payee_name, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(reference_no, '')) LIKE ? ESCAPE '\\')`,
    );
    params.push(like, like, like, like, like);
  }
  if (query.categoryId) {
    clauses.push('category_id = ?');
    params.push(query.categoryId);
  }
  if (query.settlement !== 'ALL') {
    clauses.push('settlement_status = ?');
    params.push(query.settlement);
  }
  if (query.status !== 'ALL') {
    clauses.push('status = ?');
    params.push(query.status);
  }
  if (query.fromDate) {
    clauses.push('business_date >= ?');
    params.push(query.fromDate);
  }
  if (query.toDate) {
    clauses.push('business_date <= ?');
    params.push(query.toDate);
  }

  const baseWhere = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

  const summaryRow = ctx.sql
    .exec<{
      cnt: number;
      period_total: number;
      paid_total: number;
      unpaid_total: number;
      overdue_total: number;
    }>(
      `SELECT COUNT(*) AS cnt,
              COALESCE(SUM(CASE WHEN status = 'POSTED' THEN total_minor ELSE 0 END), 0) AS period_total,
              COALESCE(SUM(CASE WHEN status = 'POSTED' THEN paid_minor ELSE 0 END), 0) AS paid_total,
              COALESCE(SUM(CASE WHEN status = 'POSTED' THEN due_minor ELSE 0 END), 0) AS unpaid_total,
              COALESCE(SUM(CASE WHEN status = 'POSTED' AND due_minor > 0 AND due_date IS NOT NULL AND due_date < ? THEN due_minor ELSE 0 END), 0) AS overdue_total
       FROM expenses
       ${baseWhere}`,
      today,
      ...params,
    )
    .one();

  const pageClauses = [...clauses];
  const pageParams = [...params];
  if (query.cursor) {
    const cursorRow = ctx.sql
      .exec<{ business_date: string; id: string }>('SELECT business_date, id FROM expenses WHERE id = ? LIMIT 1', query.cursor)
      .toArray()[0];
    if (cursorRow) {
      pageClauses.push('(business_date < ? OR (business_date = ? AND id < ?))');
      pageParams.push(cursorRow.business_date, cursorRow.business_date, cursorRow.id);
    } else {
      pageClauses.push('id < ?');
      pageParams.push(query.cursor);
    }
  }
  const pageWhere = pageClauses.length > 0 ? `WHERE ${pageClauses.join(' AND ')}` : '';

  const rows = ctx.sql
    .exec<{
      id: string;
      number: string;
      category_id: string;
      category_name: string;
      title: string;
      payee_name: string | null;
      payee_party_id: string | null;
      reference_no: string | null;
      business_date: string;
      due_date: string | null;
      total_minor: number;
      paid_minor: number;
      due_minor: number;
      settlement_status: ExpenseSettlementStatus;
      status: ExpenseStatus;
      version: number;
    }>(
      `SELECT id, number, category_id, category_name, title, payee_name, payee_party_id,
              reference_no, business_date, due_date, total_minor, paid_minor, due_minor,
              settlement_status, status, version
       FROM expenses
       ${pageWhere}
       ORDER BY business_date DESC, id DESC
       LIMIT ?`,
      ...pageParams,
      query.limit + 1,
    )
    .toArray();

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const nextCursor = hasMore ? pageRows[pageRows.length - 1].id : null;

  return {
    data: pageRows.map((r) => hydrateExpenseRow(r, today)),
    page: { nextCursor, hasMore },
    summary: {
      expenseCount: summaryRow.cnt,
      periodTotalMinor: summaryRow.period_total,
      paidTotalMinor: summaryRow.paid_total,
      unpaidTotalMinor: summaryRow.unpaid_total,
      overdueTotalMinor: summaryRow.overdue_total,
    },
  };
}

export function readExpenseDetail(
  ctx: MoneyStoreContext,
  permissions: ReadonlySet<PermissionCode>,
  expenseId: string,
): ExpenseDetailDto {
  requirePerm(permissions, 'expense.record.view');
  if (!isUlid(expenseId)) {
    throw new DomainError('VALIDATION_ERROR', 'expenseId must be a valid ULID', 400, { field: 'id' });
  }
  const today = readTenantBusinessDate(ctx.sql);
  return readExpenseDetailInternal(ctx.sql, expenseId, today);
}

export async function createExpenseTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  rawOperationId: string | null,
  rawBody: unknown,
  testHooks?: { failAfterJournal?: boolean },
): Promise<ExpenseDetailDto> {
  requirePerm(permissions, 'expense.record.create');
  ensureDefaultExpenseCategories(ctx.sql);
  const operationId = resolveOperationId(rawOperationId, null);
  const input = validateExpenseCreateInput(rawBody);

  // Enforce payment-account prefix permissions BEFORE idempotency cache lookup
  for (const pay of input.payments) {
    requirePrefixViewPerm(permissions, pay.accountParsed.prefix);
  }

  // Non-disclosing party-view gate before any DB lookup when payeePartyId is provided
  const allowedPartyRoles: string[] = [];
  if (permissions.has('party.customer.view')) allowedPartyRoles.push('CUSTOMER');
  if (permissions.has('party.supplier.view')) allowedPartyRoles.push('SUPPLIER');
  if (permissions.has('party.vendor.view')) allowedPartyRoles.push('VENDOR');
  if (input.payeePartyId && allowedPartyRoles.length === 0) {
    throw new DomainError('FORBIDDEN', 'Missing party view permission to link payeePartyId', 403);
  }

  const requestHash = await sha256Hex(JSON.stringify({ op: 'expense.create', input }));

  const hit = readIdempotencyHit<ExpenseDetailDto>(ctx.sql, `expense:create:${operationId}`, requestHash);
  if (hit) return hit;

  return ctx.transactionSync(() => {
    const insideHit = readIdempotencyHit<ExpenseDetailDto>(ctx.sql, `expense:create:${operationId}`, requestHash);
    if (insideHit) return insideHit;

    const category = ctx.sql
      .exec<{ id: string; name: string; status: ExpenseCategoryStatus }>(
        'SELECT id, name, status FROM expense_categories WHERE id = ? LIMIT 1',
        input.categoryId,
      )
      .toArray()[0];
    if (!category) {
      throw new DomainError('EXPENSE_CATEGORY_NOT_FOUND', 'Expense category not found', 404, { field: 'categoryId' });
    }
    if (category.status !== 'ACTIVE') {
      throw new DomainError('EXPENSE_CATEGORY_ARCHIVED', `Expense category "${category.name}" is archived`, 409, {
        field: 'categoryId',
      });
    }

    let resolvedPayeeName = input.payeeName;
    if (input.payeePartyId) {
      const party = ctx.sql
        .exec<{ id: string; name: string; status: string }>(
          'SELECT id, name, status FROM parties WHERE id = ? LIMIT 1',
          input.payeePartyId,
        )
        .toArray()[0];
      if (!party) {
        throw new DomainError('PARTY_NOT_FOUND', 'Payee party not found', 404, { field: 'payeePartyId' });
      }
      const partyRoles = ctx.sql
        .exec<{ role: string }>('SELECT role FROM party_roles WHERE party_id = ?', input.payeePartyId)
        .toArray()
        .map((r) => r.role);
      if (!partyRoles.some((r) => allowedPartyRoles.includes(r))) {
        throw new DomainError('FORBIDDEN', 'Not permitted to link this payee party', 403);
      }
      if (party.status !== 'ACTIVE') {
        throw new DomainError('PARTY_INACTIVE', 'Payee party is inactive', 409, { field: 'payeePartyId' });
      }
      if (!resolvedPayeeName) resolvedPayeeName = party.name;
    }

    const today = readTenantBusinessDate(ctx.sql);
    const businessDate = input.businessDate ?? today;
    if (input.dueDate && input.dueDate < businessDate) {
      throw new DomainError('VALIDATION_ERROR', 'dueDate cannot be earlier than businessDate', 400, {
        field: 'dueDate',
      });
    }

    const resolvedPayments: Array<{ account: MoneyAccountRow; wireCode: string; amountMinor: number }> = [];
    let paidMinor = 0;
    for (const p of input.payments) {
      const account = resolveMoneyAccountByCode(ctx.sql, permissions, p.accountParsed, 'payments.accountCode');
      if (account.status !== 'ACTIVE') {
        throw new DomainError('ACCOUNT_INACTIVE', `Money account "${account.name}" is inactive`, 409);
      }
      assertCashDrawerEligibilityTx(ctx.sql, account, businessDate);
      resolvedPayments.push({ account, wireCode: p.accountCode, amountMinor: p.amountMinor });
      paidMinor += p.amountMinor;
    }

    const dueMinor = input.totalMinor - paidMinor;
    const settlementStatus: ExpenseSettlementStatus =
      dueMinor === 0 ? 'PAID' : paidMinor === 0 ? 'UNPAID' : 'PARTIAL';

    const expenseId = generateUlid();
    const expenseNumber = nextSequence(ctx.sql, 'exp_seq', 'EXP');
    const actorName = readActorDisplayName(ctx.sql, actorId);
    const now = new Date().toISOString();

    // Balanced double-entry GL journal:
    // DR EXPENSE:GENERAL (+totalMinor)
    // CR each paid Cash/Bank/MFS account (-leg.amountMinor)
    // CR EXPENSE_PAYABLE (-dueMinor) if dueMinor > 0
    const journalLines: JournalLineSpec[] = [
      { accountCode: 'EXPENSE:GENERAL', amountSignedMinor: input.totalMinor },
    ];
    for (const leg of resolvedPayments) {
      journalLines.push({
        accountCode: leg.account.gl_account_code,
        amountSignedMinor: -leg.amountMinor,
      });
    }
    if (dueMinor > 0) {
      journalLines.push({ accountCode: 'EXPENSE_PAYABLE', amountSignedMinor: -dueMinor });
    }

    const journalEntryId = postBalancedJournalTx(ctx.sql, {
      sourceType: 'EXPENSE',
      sourceId: expenseId,
      sourceNumber: expenseNumber,
      businessDate,
      description: `Expense ${expenseNumber}: ${input.title}`,
      reference: input.referenceNo,
      lines: journalLines,
      nowIso: now,
    });

    if (testHooks?.failAfterJournal) {
      throw new DomainError('SIMULATED_ROLLBACK', 'Simulated mid-transaction failure after journal posting', 500);
    }

    ctx.sql.exec(
      `INSERT INTO expenses
       (id, number, category_id, category_name, title, payee_name, payee_party_id, reference_no,
        business_date, due_date, total_minor, paid_minor, due_minor, settlement_status, status,
        notes, journal_entry_id, version, created_by_id, created_by_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'POSTED', ?, ?, 1, ?, ?, ?, ?)`,
      expenseId,
      expenseNumber,
      category.id,
      category.name,
      input.title,
      resolvedPayeeName,
      input.payeePartyId,
      input.referenceNo,
      businessDate,
      input.dueDate,
      input.totalMinor,
      paidMinor,
      dueMinor,
      settlementStatus,
      input.notes,
      journalEntryId,
      actorId,
      actorName,
      now,
      now,
    );

    for (const leg of resolvedPayments) {
      const payId = generateUlid();
      const payNumber = nextSequence(ctx.sql, 'epv_seq', 'EPV');
      const accountType = leg.account.type === 'CASH' ? 'CASH' : 'BANK';
      ctx.sql.exec(
        `INSERT INTO expense_payments
         (id, expense_id, number, business_date, account_id, account_code, account_name, account_type,
          amount_minor, note, is_initial, journal_entry_id, created_by_id, created_by_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?, ?)`,
        payId,
        expenseId,
        payNumber,
        businessDate,
        leg.account.id,
        leg.wireCode,
        leg.account.name,
        accountType,
        leg.amountMinor,
        journalEntryId,
        actorId,
        actorName,
        now,
      );
    }

    ctx.sql.exec(
      `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
       VALUES (?, 'EXPENSE_POSTED', ?, ?, ?, ?)`,
      generateUlid(),
      expenseId,
      actorId,
      JSON.stringify({
        number: expenseNumber,
        categoryName: category.name,
        title: input.title,
        totalMinor: input.totalMinor,
        paidMinor,
        dueMinor,
        settlementStatus,
      }),
      now,
    );

    const detail = readExpenseDetailInternal(ctx.sql, expenseId, today);
    saveIdempotency(ctx.sql, `expense:create:${operationId}`, requestHash, 201, detail, now);
    return detail;
  });
}

export async function settleExpensePaymentTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  expenseId: string,
  rawOperationId: string | null,
  rawBody: unknown,
): Promise<ExpenseDetailDto> {
  requirePerm(permissions, 'expense.record.create');
  if (!isUlid(expenseId)) {
    throw new DomainError('VALIDATION_ERROR', 'expenseId must be a valid ULID', 400, { field: 'id' });
  }
  const operationId = resolveOperationId(rawOperationId, null);
  const input = validateExpenseSettleInput(rawBody);

  // Enforce payment-account prefix permissions BEFORE idempotency cache lookup
  for (const pay of input.payments) {
    requirePrefixViewPerm(permissions, pay.accountParsed.prefix);
  }

  const requestHash = await sha256Hex(JSON.stringify({ op: 'expense.settle', expenseId, input }));

  const hit = readIdempotencyHit<ExpenseDetailDto>(ctx.sql, `expense:settle:${expenseId}:${operationId}`, requestHash);
  if (hit) return hit;

  return ctx.transactionSync(() => {
    const insideHit = readIdempotencyHit<ExpenseDetailDto>(
      ctx.sql,
      `expense:settle:${expenseId}:${operationId}`,
      requestHash,
    );
    if (insideHit) return insideHit;

    const existing = ctx.sql
      .exec<{
        id: string;
        number: string;
        business_date: string;
        total_minor: number;
        paid_minor: number;
        due_minor: number;
        status: ExpenseStatus;
        version: number;
      }>(
        `SELECT id, number, business_date, total_minor, paid_minor, due_minor, status, version
         FROM expenses
         WHERE id = ? LIMIT 1`,
        expenseId,
      )
      .toArray()[0];

    if (!existing) {
      throw new DomainError('EXPENSE_NOT_FOUND', 'Expense record not found', 404);
    }
    if (existing.status === 'VOIDED') {
      throw new DomainError('EXPENSE_VOIDED', 'Voided expenses cannot be settled', 409);
    }
    if (existing.due_minor <= 0) {
      throw new DomainError('EXPENSE_ALREADY_PAID', 'Expense is already fully paid', 409);
    }

    const today = readTenantBusinessDate(ctx.sql);
    const businessDate = input.businessDate ?? today;
    if (businessDate < existing.business_date) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'Settlement businessDate cannot be earlier than the expense businessDate',
        400,
        { field: 'businessDate' },
      );
    }

    let payNowTotal = 0;
    const resolvedLegs: Array<{ account: MoneyAccountRow; wireCode: string; amountMinor: number }> = [];
    for (const leg of input.payments) {
      const account = resolveMoneyAccountByCode(ctx.sql, permissions, leg.accountParsed, 'payments.accountCode');
      if (account.status !== 'ACTIVE') {
        throw new DomainError('ACCOUNT_INACTIVE', `Money account "${account.name}" is inactive`, 409);
      }
      assertCashDrawerEligibilityTx(ctx.sql, account, businessDate);
      resolvedLegs.push({ account, wireCode: leg.accountCode, amountMinor: leg.amountMinor });
      payNowTotal += leg.amountMinor;
    }

    if (payNowTotal > existing.due_minor) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `Payment amount (${payNowTotal}) exceeds remaining due (${existing.due_minor})`,
        400,
        { field: 'payments' },
      );
    }

    const now = new Date().toISOString();
    const actorName = readActorDisplayName(ctx.sql, actorId);

    // Balanced GL journal: DR EXPENSE_PAYABLE (+payNowTotal), CR Cash/Bank/MFS (-leg.amountMinor)
    const journalLines: JournalLineSpec[] = [
      { accountCode: 'EXPENSE_PAYABLE', amountSignedMinor: payNowTotal },
      ...resolvedLegs.map((leg) => ({
        accountCode: leg.account.gl_account_code,
        amountSignedMinor: -leg.amountMinor,
      })),
    ];

    const journalEntryId = postBalancedJournalTx(ctx.sql, {
      sourceType: 'EXPENSE_PAYMENT',
      sourceId: expenseId,
      sourceNumber: existing.number,
      businessDate,
      description: `Expense payment for ${existing.number}`,
      reference: input.note,
      lines: journalLines,
      nowIso: now,
    });

    for (const leg of resolvedLegs) {
      const payId = generateUlid();
      const payNumber = nextSequence(ctx.sql, 'epv_seq', 'EPV');
      const accountType = leg.account.type === 'CASH' ? 'CASH' : 'BANK';
      ctx.sql.exec(
        `INSERT INTO expense_payments
         (id, expense_id, number, business_date, account_id, account_code, account_name, account_type,
          amount_minor, note, is_initial, journal_entry_id, created_by_id, created_by_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        payId,
        expenseId,
        payNumber,
        businessDate,
        leg.account.id,
        leg.wireCode,
        leg.account.name,
        accountType,
        leg.amountMinor,
        input.note,
        journalEntryId,
        actorId,
        actorName,
        now,
      );
    }

    const nextPaid = existing.paid_minor + payNowTotal;
    const nextDue = existing.due_minor - payNowTotal;
    const nextSettlement: ExpenseSettlementStatus = nextDue === 0 ? 'PAID' : 'PARTIAL';
    const nextVersion = existing.version + 1;

    ctx.sql.exec(
      `UPDATE expenses
       SET paid_minor = ?, due_minor = ?, settlement_status = ?, version = ?, updated_at = ?
       WHERE id = ?`,
      nextPaid,
      nextDue,
      nextSettlement,
      nextVersion,
      now,
      expenseId,
    );

    ctx.sql.exec(
      `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
       VALUES (?, 'EXPENSE_PAYMENT_RECORDED', ?, ?, ?, ?)`,
      generateUlid(),
      expenseId,
      actorId,
      JSON.stringify({
        number: existing.number,
        paidNowMinor: payNowTotal,
        remainingDueMinor: nextDue,
        settlementStatus: nextSettlement,
      }),
      now,
    );

    const detail = readExpenseDetailInternal(ctx.sql, expenseId, today);
    saveIdempotency(ctx.sql, `expense:settle:${expenseId}:${operationId}`, requestHash, 201, detail, now);
    return detail;
  });
}

export function voidExpenseTx(
  ctx: MoneyStoreContext,
  actorId: string,
  permissions: ReadonlySet<PermissionCode>,
  expenseId: string,
  rawBody: unknown,
): ExpenseDetailDto {
  requirePerm(permissions, 'expense.record.create');
  if (!isUlid(expenseId)) {
    throw new DomainError('VALIDATION_ERROR', 'expenseId must be a valid ULID', 400, { field: 'id' });
  }
  const input = validateExpenseVoidInput(rawBody);

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<{
        id: string;
        number: string;
        business_date: string;
        total_minor: number;
        paid_minor: number;
        due_minor: number;
        status: ExpenseStatus;
        version: number;
      }>(
        `SELECT id, number, business_date, total_minor, paid_minor, due_minor, status, version
         FROM expenses
         WHERE id = ? LIMIT 1`,
        expenseId,
      )
      .toArray()[0];

    if (!existing) {
      throw new DomainError('EXPENSE_NOT_FOUND', 'Expense record not found', 404);
    }
    if (existing.status === 'VOIDED') {
      throw new DomainError('EXPENSE_ALREADY_VOIDED', 'Expense is already voided', 409);
    }
    if (existing.version !== input.expectedVersion) {
      throw new DomainError(
        'VERSION_CONFLICT',
        `Expected version ${input.expectedVersion}, found ${existing.version}`,
        409,
      );
    }

    const today = readTenantBusinessDate(ctx.sql);
    const now = new Date().toISOString();
    assertPeriodOpenTx(ctx.sql, existing.business_date, 'void expense');

    const payments = ctx.sql
      .exec<{ account_id: string; business_date: string; amount_minor: number }>(
        'SELECT account_id, business_date, amount_minor FROM expense_payments WHERE expense_id = ? ORDER BY id ASC',
        expenseId,
      )
      .toArray();

    // Reverse original expense + all settled payments in a single balanced GL entry on the original business_date:
    // CR EXPENSE:GENERAL (-total_minor)
    // DR EXPENSE_PAYABLE (+due_minor) if due_minor > 0
    // DR each paid Cash/Bank/MFS account (+payment.amount_minor)
    const journalLines: JournalLineSpec[] = [
      { accountCode: 'EXPENSE:GENERAL', amountSignedMinor: -existing.total_minor },
    ];
    if (existing.due_minor > 0) {
      journalLines.push({ accountCode: 'EXPENSE_PAYABLE', amountSignedMinor: existing.due_minor });
    }
    for (const p of payments) {
      assertPeriodOpenTx(ctx.sql, p.business_date, 'void expense payment');
      const account = ctx.sql
        .exec<MoneyAccountRow>(
          `SELECT id, name, type, gl_account_code, is_drawer, status, opening_amount_minor, opening_date, version
           FROM money_accounts
           WHERE id = ? LIMIT 1`,
          p.account_id,
        )
        .toArray()[0];
      if (!account) {
        throw new DomainError('ACCOUNT_NOT_FOUND', 'Payment account missing during expense void', 409);
      }
      requirePrefixViewPerm(permissions, account.type === 'CASH' ? 'CASH' : 'BANK');
      assertCashDrawerEligibilityTx(ctx.sql, account, p.business_date);
      journalLines.push({ accountCode: account.gl_account_code, amountSignedMinor: p.amount_minor });
    }

    const voidJournalId = postBalancedJournalTx(ctx.sql, {
      sourceType: 'EXPENSE_VOID',
      sourceId: expenseId,
      sourceNumber: existing.number,
      businessDate: existing.business_date,
      description: `Void expense ${existing.number}: ${input.reason}`,
      reference: input.reason,
      lines: journalLines,
      nowIso: now,
    });

    const nextVersion = existing.version + 1;
    ctx.sql.exec(
      `UPDATE expenses
       SET status = 'VOIDED', void_reason = ?, voided_at = ?, voided_by_id = ?,
           void_journal_entry_id = ?, version = ?, updated_at = ?
       WHERE id = ?`,
      input.reason,
      now,
      actorId,
      voidJournalId,
      nextVersion,
      now,
      expenseId,
    );

    ctx.sql.exec(
      `INSERT INTO audit_events (id, event_type, source_id, actor_id, payload_json, created_at)
       VALUES (?, 'EXPENSE_VOIDED', ?, ?, ?, ?)`,
      generateUlid(),
      expenseId,
      actorId,
      JSON.stringify({
        number: existing.number,
        reason: input.reason,
        reversedTotalMinor: existing.total_minor,
        reversedPaidMinor: existing.paid_minor,
      }),
      now,
    );

    return readExpenseDetailInternal(ctx.sql, expenseId, today);
  });
}
