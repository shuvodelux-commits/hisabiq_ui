import { DomainError } from '../http/envelope.ts';
import type { MoneyAccountType } from '../domain/moneyValidation.ts';
import type { PermissionCode } from '../domain/permissions.ts';
import {
  computeMatchSuggestionsAndConflicts,
  computeReconciliationSummary,
  selectUnambiguousAutoMatches,
  validateCompleteReconciliationInput,
  validateConfirmStatementInput,
  validateReconciliationListQuery,
  validateReopenReconciliationInput,
  validateSaveMatchInput,
  validateStartReconciliationInput,
  type ChangedSinceCompletionDto,
  type ParsedStatementResult,
  type ReconciliationFileDto,
  type ReconciliationLedgerRowDto,
  type ReconciliationListDto,
  type ReconciliationListRowDto,
  type ReconciliationMatchState,
  type ReconciliationStatementRowDto,
  type ReconciliationStatus,
  type ReconciliationWorkspaceDto,
  type StatementParseStatus,
  type StatementPreviewDto,
} from '../domain/reconciliationValidation.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import { assertPeriodOpenTx, touchTenantWriteTx } from './backupPeriodStore.ts';
import {
  canViewAccountType,
  escapeLike,
  nextSequence,
  readActorDisplayName,
  readIdempotencyHit,
  requirePerm,
  resolveOperationId,
  saveIdempotency,
  sha256Hex,
  type MoneyAccountRow,
  type MoneyStoreContext,
} from './moneyStore.ts';

interface ReconciliationDbRow {
  [key: string]: SqlStorageValue;
  id: string;
  number: string;
  account_id: string;
  from_date: string;
  to_date: string;
  status: ReconciliationStatus;
  statement_opening_minor: number | null;
  statement_closing_minor: number | null;
  book_opening_snapshot_minor: number | null;
  book_closing_snapshot_minor: number | null;
  difference_snapshot_minor: number | null;
  completed_ledger_snapshot_json: string | null;
  note: string | null;
  completed_at: string | null;
  completed_by_id: string | null;
  completed_by_name: string | null;
  reopened_at: string | null;
  reopened_by_id: string | null;
  reopened_by_name: string | null;
  reopen_reason: string | null;
  version: number;
  created_by_id: string;
  created_by_name: string | null;
  created_at: string;
  updated_at: string;
}

interface ReconciliationFileDbRow {
  [key: string]: SqlStorageValue;
  id: string;
  reconciliation_id: string;
  file_name: string;
  mime_type: string;
  sha256_hex: string;
  byte_size: number;
  r2_key: string;
  parse_status: StatementParseStatus;
  detected_from_date: string | null;
  detected_to_date: string | null;
  detected_opening_minor: number | null;
  detected_closing_minor: number | null;
  problems_json: string;
  imported_at: string | null;
  uploaded_by_id: string;
  uploaded_by_name: string | null;
  uploaded_at: string;
}

interface StatementLineDbRow {
  [key: string]: SqlStorageValue;
  id: string;
  reconciliation_id: string;
  file_id: string;
  line_no: number;
  business_date: string;
  description: string;
  reference: string | null;
  amount_minor: number;
  balance_minor: number | null;
  edited_by_user: number;
  created_at: string;
}

interface MatchDbRow {
  [key: string]: SqlStorageValue;
  id: string;
  reconciliation_id: string;
  statement_line_id: string | null;
  journal_line_id: string | null;
  state: ReconciliationMatchState;
  note: string | null;
  created_by_id: string;
  created_by_name: string | null;
  created_at: string;
  updated_at: string;
}

interface JournalLedgerDbRow {
  [key: string]: SqlStorageValue;
  journal_line_id: string;
  business_date: string;
  created_at: string;
  source_type: string;
  source_id: string;
  source_number: string | null;
  description: string | null;
  reference: string | null;
  amount_signed_minor: number;
}

interface LedgerSnapshotItem {
  journalLineId: string;
  businessDate: string;
  sourceType: string;
  sourceNumber: string;
  amountMinor: number;
}

export interface ReconciliationFileMetaDto {
  fileId: string;
  reconciliationId: string;
  fileName: string;
  mimeType: string;
  sha256Hex: string;
  byteSize: number;
  r2Key: string;
}

function assertAnyAccountReadPerm(perms: ReadonlySet<PermissionCode>): { canCash: boolean; canBank: boolean } {
  const canManage = perms.has('money.account.manage');
  const canCash = canManage || perms.has('cash.account.view');
  const canBank = canManage || perms.has('bank.account.view');
  if (!canCash && !canBank) {
    throw new DomainError('FORBIDDEN', 'Money account view permission is required', 403);
  }
  return { canCash, canBank };
}

function loadReconciliationWithAccountOrThrow(
  sql: SqlStorage,
  perms: ReadonlySet<PermissionCode>,
  reconciliationId: string,
): { recon: ReconciliationDbRow; account: MoneyAccountRow } {
  const { canCash, canBank } = assertAnyAccountReadPerm(perms);
  if (!isUlid(reconciliationId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid reconciliation id ULID', 400, { field: 'id' });
  }

  const recon = sql
    .exec<ReconciliationDbRow>('SELECT * FROM account_reconciliations WHERE id = ? LIMIT 1', reconciliationId)
    .toArray()[0];

  if (!recon) {
    if (!canCash || !canBank) {
      throw new DomainError('FORBIDDEN', 'Reconciliation access denied', 403);
    }
    throw new DomainError('NOT_FOUND', 'Reconciliation not found', 404);
  }

  const account = sql
    .exec<MoneyAccountRow>('SELECT * FROM money_accounts WHERE id = ? LIMIT 1', recon.account_id)
    .toArray()[0];
  if (!account) {
    throw new DomainError('NOT_FOUND', 'Reconciliation money account not found', 404);
  }

  if (!canViewAccountType(perms, account.type)) {
    throw new DomainError('FORBIDDEN', 'Account reconciliation access denied', 403);
  }

  return { recon, account };
}

function readOptionalHeaderOpId(opId: string | null): string | null {
  if (opId === null || opId === '') return null;
  if (!isUlid(opId)) {
    throw new DomainError('VALIDATION_ERROR', 'Idempotency-Key must be a valid ULID', 400, {
      field: 'Idempotency-Key',
    });
  }
  return opId;
}

function resolveDocumentMapping(
  sql: SqlStorage,
  entries: readonly JournalLedgerDbRow[],
): Map<string, { documentType: string | null; documentId: string | null; documentVersion: number | null }> {
  const result = new Map<
    string,
    { documentType: string | null; documentId: string | null; documentVersion: number | null }
  >();

  const saleIds = new Set<string>();
  const purchaseIds = new Set<string>();
  const expenseIds = new Set<string>();
  const custPayIds = new Set<string>();
  const suppPayIds = new Set<string>();
  const moneyAcctIds = new Set<string>();
  const cashSessionIds = new Set<string>();
  const warrantyIds = new Set<string>();

  for (const row of entries) {
    if (!isUlid(row.source_id)) continue;
    switch (row.source_type) {
      case 'SALE':
      case 'SALE_PAYMENT':
      case 'SALE_VOID':
        saleIds.add(row.source_id);
        break;
      case 'PURCHASE':
      case 'PURCHASE_LANDED_COST':
      case 'PURCHASE_VOID':
        purchaseIds.add(row.source_id);
        break;
      case 'EXPENSE':
      case 'EXPENSE_PAYMENT':
      case 'EXPENSE_VOID':
        expenseIds.add(row.source_id);
        break;
      case 'CUSTOMER_PAYMENT':
      case 'CUSTOMER_PAYMENT_VOID':
        custPayIds.add(row.source_id);
        break;
      case 'SUPPLIER_PAYMENT':
      case 'SUPPLIER_PAYMENT_VOID':
        suppPayIds.add(row.source_id);
        break;
      case 'MONEY_ACCOUNT':
      case 'MONEY_ACCOUNT_OPENING':
        moneyAcctIds.add(row.source_id);
        break;
      case 'CASH_SESSION_OPEN':
      case 'CASH_SESSION_CLOSE_VARIANCE':
      case 'CASH_SESSION_REOPEN_REVERSAL':
        cashSessionIds.add(row.source_id);
        break;
      case 'WARRANTY_REPLACEMENT':
      case 'WARRANTY_RECOVERY':
      case 'WARRANTY_REFUND':
        warrantyIds.add(row.source_id);
        break;
      default:
        break;
    }
  }

  const versionMap = new Map<string, number>();
  const loadVersions = (table: string, ids: Set<string>) => {
    if (ids.size === 0) return;
    const idList = Array.from(ids);
    const placeholders = idList.map(() => '?').join(', ');
    const rows = sql
      .exec<{ id: string; version: number }>(`SELECT id, version FROM ${table} WHERE id IN (${placeholders})`, ...idList)
      .toArray();
    for (const r of rows) {
      versionMap.set(`${table}:${r.id}`, r.version);
    }
  };

  loadVersions('sales', saleIds);
  loadVersions('purchases', purchaseIds);
  loadVersions('expenses', expenseIds);
  loadVersions('customer_payments', custPayIds);
  loadVersions('supplier_payments', suppPayIds);
  loadVersions('money_accounts', moneyAcctIds);
  loadVersions('cash_sessions', cashSessionIds);
  loadVersions('warranty_claims', warrantyIds);

  for (const row of entries) {
    const id = isUlid(row.source_id) ? row.source_id : null;
    let documentType: string | null = row.source_type;
    let documentVersion: number | null = null;
    if (id) {
      switch (row.source_type) {
        case 'SALE':
        case 'SALE_PAYMENT':
        case 'SALE_VOID':
          documentType = 'SALE';
          documentVersion = versionMap.get(`sales:${id}`) ?? null;
          break;
        case 'PURCHASE':
        case 'PURCHASE_LANDED_COST':
        case 'PURCHASE_VOID':
          documentType = 'PURCHASE';
          documentVersion = versionMap.get(`purchases:${id}`) ?? null;
          break;
        case 'EXPENSE':
        case 'EXPENSE_PAYMENT':
        case 'EXPENSE_VOID':
          documentType = 'EXPENSE';
          documentVersion = versionMap.get(`expenses:${id}`) ?? null;
          break;
        case 'CUSTOMER_PAYMENT':
        case 'CUSTOMER_PAYMENT_VOID':
          documentType = 'CUSTOMER_PAYMENT';
          documentVersion = versionMap.get(`customer_payments:${id}`) ?? null;
          break;
        case 'SUPPLIER_PAYMENT':
        case 'SUPPLIER_PAYMENT_VOID':
          documentType = 'SUPPLIER_PAYMENT';
          documentVersion = versionMap.get(`supplier_payments:${id}`) ?? null;
          break;
        case 'MONEY_ACCOUNT':
        case 'MONEY_ACCOUNT_OPENING':
          documentType = 'MONEY_ACCOUNT';
          documentVersion = versionMap.get(`money_accounts:${id}`) ?? null;
          break;
        case 'CASH_SESSION_OPEN':
        case 'CASH_SESSION_CLOSE_VARIANCE':
        case 'CASH_SESSION_REOPEN_REVERSAL':
          documentType = 'CASH_SESSION';
          documentVersion = versionMap.get(`cash_sessions:${id}`) ?? null;
          break;
        case 'WARRANTY_REPLACEMENT':
        case 'WARRANTY_RECOVERY':
        case 'WARRANTY_REFUND':
          documentType = 'WARRANTY_CLAIM';
          documentVersion = versionMap.get(`warranty_claims:${id}`) ?? null;
          break;
        case 'MONEY_MOVEMENT':
          documentType = 'MONEY_MOVEMENT';
          documentVersion = 1;
          break;
        default:
          documentType = row.source_type;
          break;
      }
    }
    result.set(row.journal_line_id, {
      documentType,
      documentId: id,
      documentVersion,
    });
  }

  return result;
}

function buildWorkspaceDto(
  sql: SqlStorage,
  recon: ReconciliationDbRow,
  account: MoneyAccountRow,
): ReconciliationWorkspaceDto {
  const bookOpeningRow = sql
    .exec<{ s: number }>(
      `SELECT COALESCE(SUM(jl.amount_signed_minor), 0) AS s
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       WHERE jl.account_code = ? AND je.business_date < ?`,
      account.gl_account_code,
      recon.from_date,
    )
    .one();

  const bookClosingRow = sql
    .exec<{ s: number }>(
      `SELECT COALESCE(SUM(jl.amount_signed_minor), 0) AS s
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       WHERE jl.account_code = ? AND je.business_date <= ?`,
      account.gl_account_code,
      recon.to_date,
    )
    .one();

  const journalDbRows = sql
    .exec<JournalLedgerDbRow>(
      `SELECT
         jl.id AS journal_line_id,
         je.business_date,
         je.created_at,
         je.source_type,
         je.source_id,
         je.source_number,
         je.description,
         je.reference,
         jl.amount_signed_minor
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       WHERE jl.account_code = ?
         AND je.business_date >= ?
         AND je.business_date <= ?
       ORDER BY je.business_date ASC, jl.id ASC`,
      account.gl_account_code,
      recon.from_date,
      recon.to_date,
    )
    .toArray();

  const docMap = resolveDocumentMapping(sql, journalDbRows);

  const fileRows = sql
    .exec<ReconciliationFileDbRow>(
      `SELECT * FROM bank_statement_files
       WHERE reconciliation_id = ?
       ORDER BY uploaded_at DESC, id DESC`,
      recon.id,
    )
    .toArray();

  const files: ReconciliationFileDto[] = fileRows.map((f) => ({
    fileId: f.id,
    fileName: f.file_name,
    mimeType: f.mime_type,
    sha256Hex: f.sha256_hex,
    parseStatus: f.parse_status,
    byteSize: f.byte_size,
    importedAt: f.imported_at,
    uploadedAt: f.uploaded_at,
  }));

  const stmtDbRows = sql
    .exec<StatementLineDbRow>(
      `SELECT * FROM statement_lines
       WHERE reconciliation_id = ?
       ORDER BY business_date ASC, line_no ASC, id ASC`,
      recon.id,
    )
    .toArray();

  const matchDbRows = sql
    .exec<MatchDbRow>(
      `SELECT * FROM reconciliation_matches WHERE reconciliation_id = ?`,
      recon.id,
    )
    .toArray();

  const matchByStmtId = new Map<string, MatchDbRow>();
  const matchByJlId = new Map<string, MatchDbRow>();
  for (const m of matchDbRows) {
    if (m.statement_line_id) matchByStmtId.set(m.statement_line_id, m);
    if (m.journal_line_id) matchByJlId.set(m.journal_line_id, m);
  }

  const ledgerRows: ReconciliationLedgerRowDto[] = journalDbRows.map((r) => {
    const match = matchByJlId.get(r.journal_line_id) ?? null;
    const doc = docMap.get(r.journal_line_id) ?? {
      documentType: r.source_type,
      documentId: isUlid(r.source_id) ? r.source_id : null,
      documentVersion: null,
    };
    return {
      journalLineId: r.journal_line_id,
      businessDate: r.business_date,
      createdAt: r.created_at,
      sourceType: r.source_type,
      sourceNumber: r.source_number ?? r.source_id,
      documentType: doc.documentType,
      documentId: doc.documentId,
      documentVersion: doc.documentVersion,
      description: r.description ?? r.source_type,
      reference: r.reference ?? null,
      amountMinor: r.amount_signed_minor,
      matchId: match?.id ?? null,
      matchState: match?.state ?? null,
      statementLineId: match?.statement_line_id ?? null,
    };
  });

  const statementRows: ReconciliationStatementRowDto[] = stmtDbRows.map((r) => {
    const match = matchByStmtId.get(r.id) ?? null;
    return {
      statementLineId: r.id,
      lineNo: r.line_no,
      businessDate: r.business_date,
      description: r.description,
      reference: r.reference,
      amountMinor: r.amount_minor,
      balanceMinor: r.balance_minor,
      editedByUser: r.edited_by_user === 1,
      matchId: match?.id ?? null,
      matchState: match?.state ?? null,
      journalLineId: match?.journal_line_id ?? null,
    };
  });

  const { suggestions, conflicts } = computeMatchSuggestionsAndConflicts(ledgerRows, statementRows);
  const hasConfirmedStatement = fileRows.some((f) => f.parse_status === 'CONFIRMED');
  const summary = computeReconciliationSummary({
    statementOpeningMinor: recon.statement_opening_minor,
    statementClosingMinor: recon.statement_closing_minor,
    bookOpeningMinor: bookOpeningRow.s,
    bookClosingMinor: bookClosingRow.s,
    ledgerRows,
    statementRows,
    suggestions,
    conflicts,
    hasConfirmedStatement,
  });

  const changedSinceCompletion: ChangedSinceCompletionDto[] = [];
  if (recon.status === 'COMPLETED' && recon.completed_ledger_snapshot_json) {
    try {
      const snap = JSON.parse(recon.completed_ledger_snapshot_json) as LedgerSnapshotItem[];
      const snapById = new Map(snap.map((s) => [s.journalLineId, s]));
      const liveById = new Map(ledgerRows.map((l) => [l.journalLineId, l]));

      for (const live of ledgerRows) {
        if (!snapById.has(live.journalLineId)) {
          changedSinceCompletion.push({
            journalLineId: live.journalLineId,
            changeKind: 'ADDED',
            businessDate: live.businessDate,
            sourceType: live.sourceType,
            sourceNumber: live.sourceNumber,
            amountMinor: live.amountMinor,
          });
        }
      }
      for (const oldItem of snap) {
        if (!liveById.has(oldItem.journalLineId)) {
          changedSinceCompletion.push({
            journalLineId: oldItem.journalLineId,
            changeKind: 'REMOVED',
            businessDate: oldItem.businessDate,
            sourceType: oldItem.sourceType,
            sourceNumber: oldItem.sourceNumber,
            amountMinor: oldItem.amountMinor,
          });
        }
      }
    } catch {
      // Ignore malformed legacy snapshot cleanly
    }
  }

  return {
    id: recon.id,
    number: recon.number,
    accountId: recon.account_id,
    accountName: account.name,
    accountType: account.type,
    fromDate: recon.from_date,
    toDate: recon.to_date,
    status: recon.status,
    note: recon.note,
    completedAt: recon.completed_at,
    completedByName: recon.completed_by_name,
    reopenedAt: recon.reopened_at,
    reopenedByName: recon.reopened_by_name,
    reopenReason: recon.reopen_reason,
    version: recon.version,
    files,
    ledgerRows,
    statementRows,
    suggestions,
    conflicts,
    summary,
    changedSinceCompletion,
  };
}

export function listReconciliations(
  ctx: MoneyStoreContext,
  perms: ReadonlySet<PermissionCode>,
  rawQuery: Record<string, string | undefined>,
): ReconciliationListDto {
  const { canCash, canBank } = assertAnyAccountReadPerm(perms);
  const query = validateReconciliationListQuery(rawQuery);

  if (query.accountId) {
    const acct = ctx.sql
      .exec<MoneyAccountRow>('SELECT * FROM money_accounts WHERE id = ? LIMIT 1', query.accountId)
      .toArray()[0];
    if (!acct) {
      if (!canCash || !canBank) {
        throw new DomainError('FORBIDDEN', 'Account reconciliation access denied', 403);
      }
      throw new DomainError('NOT_FOUND', 'Money account not found', 404);
    }
    if (!canViewAccountType(perms, acct.type)) {
      throw new DomainError('FORBIDDEN', 'Account reconciliation access denied', 403);
    }
  }

  const allowedTypes: MoneyAccountType[] = [];
  if (canCash) allowedTypes.push('CASH');
  if (canBank) {
    allowedTypes.push('BANK', 'MFS');
  }
  const typePlaceholders = allowedTypes.map(() => '?').join(', ');

  const whereParts: string[] = [`ma.type IN (${typePlaceholders})`];
  const params: SqlStorageValue[] = [...allowedTypes];

  if (query.accountId) {
    whereParts.push('ar.account_id = ?');
    params.push(query.accountId);
  }
  if (query.status !== 'ALL') {
    whereParts.push('ar.status = ?');
    params.push(query.status);
  }
  if (query.fromDate) {
    whereParts.push('ar.to_date >= ?');
    params.push(query.fromDate);
  }
  if (query.toDate) {
    whereParts.push('ar.from_date <= ?');
    params.push(query.toDate);
  }
  if (query.search) {
    const like = `%${escapeLike(query.search.toLowerCase())}%`;
    whereParts.push(
      "(LOWER(ar.number) LIKE ? ESCAPE '\\' OR LOWER(ma.name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(ar.note, '')) LIKE ? ESCAPE '\\')",
    );
    params.push(like, like, like);
  }
  if (query.cursor) {
    const [curDate, curId] = query.cursor.split('|');
    whereParts.push('(ar.to_date < ? OR (ar.to_date = ? AND ar.id < ?))');
    params.push(curDate, curDate, curId);
  }

  params.push(query.limit + 1);

  interface ListJoinedRow {
    [key: string]: SqlStorageValue;
    id: string;
    number: string;
    account_id: string;
    account_name: string;
    account_type: MoneyAccountType;
    gl_account_code: string;
    from_date: string;
    to_date: string;
    status: ReconciliationStatus;
    statement_closing_minor: number | null;
    difference_snapshot_minor: number | null;
    completed_at: string | null;
    version: number;
  }

  const fetched = ctx.sql
    .exec<ListJoinedRow>(
      `SELECT
         ar.id,
         ar.number,
         ar.account_id,
         ma.name AS account_name,
         ma.type AS account_type,
         ma.gl_account_code,
         ar.from_date,
         ar.to_date,
         ar.status,
         ar.statement_closing_minor,
         ar.difference_snapshot_minor,
         ar.completed_at,
         ar.version
       FROM account_reconciliations ar
       JOIN money_accounts ma ON ma.id = ar.account_id
       WHERE ${whereParts.join(' AND ')}
       ORDER BY ar.to_date DESC, ar.id DESC
       LIMIT ?`,
      ...params,
    )
    .toArray();

  const hasMore = fetched.length > query.limit;
  const pageItems = fetched.slice(0, query.limit);
  const nextCursor =
    hasMore && pageItems.length > 0
      ? `${pageItems[pageItems.length - 1].to_date}|${pageItems[pageItems.length - 1].id}`
      : null;

  const rows: ReconciliationListRowDto[] = pageItems.map((row) => {
    let differenceMinor: number | null = row.difference_snapshot_minor;
    if (row.status === 'IN_PROGRESS') {
      if (row.statement_closing_minor === null) {
        differenceMinor = null;
      } else {
        const bookOpening = ctx.sql
          .exec<{ s: number }>(
            `SELECT COALESCE(SUM(jl.amount_signed_minor), 0) AS s
             FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.entry_id
             WHERE jl.account_code = ? AND je.business_date < ?`,
            row.gl_account_code,
            row.from_date,
          )
          .one().s;
        const matchedSum = ctx.sql
          .exec<{ s: number }>(
            `SELECT COALESCE(SUM(jl.amount_signed_minor), 0) AS s
             FROM reconciliation_matches rm
             JOIN journal_lines jl ON jl.id = rm.journal_line_id
             WHERE rm.reconciliation_id = ?
               AND rm.state IN ('AUTO_MATCHED', 'MANUAL_MATCHED')`,
            row.id,
          )
          .one().s;
        differenceMinor = row.statement_closing_minor - (bookOpening + matchedSum);
      }
    }

    return {
      id: row.id,
      number: row.number,
      accountId: row.account_id,
      accountName: row.account_name,
      accountType: row.account_type,
      fromDate: row.from_date,
      toDate: row.to_date,
      status: row.status,
      differenceMinor,
      completedAt: row.completed_at,
      version: row.version,
    };
  });

  return { rows, page: { nextCursor, hasMore } };
}

export function readReconciliationWorkspace(
  ctx: MoneyStoreContext,
  perms: ReadonlySet<PermissionCode>,
  reconciliationId: string,
): ReconciliationWorkspaceDto {
  const { recon, account } = loadReconciliationWithAccountOrThrow(ctx.sql, perms, reconciliationId);
  return buildWorkspaceDto(ctx.sql, recon, account);
}

export async function startReconciliationTx(
  ctx: MoneyStoreContext,
  actorId: string,
  perms: ReadonlySet<PermissionCode>,
  operationIdHeader: string | null,
  rawBody: unknown,
  testHooks?: { failBeforeCommit?: boolean },
): Promise<ReconciliationWorkspaceDto> {
  requirePerm(perms, 'money.account.manage');
  const input = validateStartReconciliationInput(rawBody);
  const opId = resolveOperationId(operationIdHeader, input.operationId);
  const scopedKey = `recon_start:${opId}`;
  const reqHash = await sha256Hex(
    JSON.stringify({
      accountId: input.accountId,
      fromDate: input.fromDate,
      toDate: input.toDate,
    }),
  );

  return ctx.transactionSync(() => {
    const replay = readIdempotencyHit<ReconciliationWorkspaceDto>(ctx.sql, scopedKey, reqHash);
    if (replay) return replay;

    const account = ctx.sql
      .exec<MoneyAccountRow>('SELECT * FROM money_accounts WHERE id = ? LIMIT 1', input.accountId)
      .toArray()[0];
    if (!account) {
      throw new DomainError('NOT_FOUND', 'Money account not found', 404, { field: 'accountId' });
    }
    if (account.status !== 'ACTIVE') {
      throw new DomainError('ACCOUNT_INACTIVE', 'Cannot reconcile an inactive money account', 409, {
        field: 'accountId',
      });
    }
    if (account.type === 'LOAN') {
      throw new DomainError('VALIDATION_ERROR', 'Loan accounts cannot be bank-reconciled', 400, {
        field: 'accountId',
      });
    }

    assertPeriodOpenTx(ctx.sql, input.fromDate, 'start reconciliation');
    assertPeriodOpenTx(ctx.sql, input.toDate, 'start reconciliation');

    const overlap = ctx.sql
      .exec<{ id: string; number: string }>(
        `SELECT id, number FROM account_reconciliations
         WHERE account_id = ? AND from_date <= ? AND to_date >= ?
         LIMIT 1`,
        input.accountId,
        input.toDate,
        input.fromDate,
      )
      .toArray()[0];
    if (overlap) {
      throw new DomainError(
        'RECONCILIATION_OVERLAP',
        `Overlaps existing reconciliation ${overlap.number} for this account`,
        409,
        { existingId: overlap.id, existingNumber: overlap.number },
      );
    }

    const nowIso = new Date().toISOString();
    const id = generateUlid();
    const number = nextSequence(ctx.sql, 'rec_seq', 'REC');
    const actorName = readActorDisplayName(ctx.sql, actorId);

    ctx.sql.exec(
      `INSERT INTO account_reconciliations (
         id, number, account_id, from_date, to_date, status, version,
         created_by_id, created_by_name, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'IN_PROGRESS', 1, ?, ?, ?, ?)`,
      id,
      number,
      input.accountId,
      input.fromDate,
      input.toDate,
      actorId,
      actorName,
      nowIso,
      nowIso,
    );

    const recon = ctx.sql
      .exec<ReconciliationDbRow>('SELECT * FROM account_reconciliations WHERE id = ? LIMIT 1', id)
      .one();

    ctx.writeAudit(
      'RECONCILIATION_STARTED',
      id,
      actorId,
      { number, accountId: input.accountId, fromDate: input.fromDate, toDate: input.toDate },
      nowIso,
    );
    touchTenantWriteTx(ctx.sql, nowIso);

    const workspace = buildWorkspaceDto(ctx.sql, recon, account);
    saveIdempotency(ctx.sql, scopedKey, reqHash, 201, workspace, nowIso);

    if (testHooks?.failBeforeCommit) {
      throw new DomainError('INTERNAL_ERROR', 'Simulated rollback failure before commit', 500);
    }

    return workspace;
  });
}

export function assertReconciliationUploadPermission(
  ctx: MoneyStoreContext,
  perms: ReadonlySet<PermissionCode>,
  reconciliationId: string,
): { accountId: string; status: ReconciliationStatus; toDate: string } {
  requirePerm(perms, 'money.account.manage');
  const { recon } = loadReconciliationWithAccountOrThrow(ctx.sql, perms, reconciliationId);
  if (recon.status !== 'IN_PROGRESS') {
    throw new DomainError(
      'RECONCILIATION_LOCKED',
      'Reopen completed reconciliation before uploading a new statement',
      409,
      { status: recon.status },
    );
  }
  assertPeriodOpenTx(ctx.sql, recon.from_date, 'upload statement for reconciliation');
  assertPeriodOpenTx(ctx.sql, recon.to_date, 'upload statement for reconciliation');
  return { accountId: recon.account_id, status: recon.status, toDate: recon.to_date };
}

export function recordUploadedStatementFileTx(
  ctx: MoneyStoreContext,
  actorId: string,
  perms: ReadonlySet<PermissionCode>,
  reconciliationId: string,
  input: {
    fileId: string;
    r2Key: string;
    parsed: Omit<ParsedStatementResult, 'bytes'>;
  },
  testHooks?: { failBeforeCommit?: boolean },
): StatementPreviewDto {
  requirePerm(perms, 'money.account.manage');

  return ctx.transactionSync(() => {
    const { recon } = loadReconciliationWithAccountOrThrow(ctx.sql, perms, reconciliationId);
    if (recon.status !== 'IN_PROGRESS') {
      throw new DomainError(
        'RECONCILIATION_LOCKED',
        'Reopen completed reconciliation before uploading a statement',
        409,
        { status: recon.status },
      );
    }
    assertPeriodOpenTx(ctx.sql, recon.from_date, 'upload statement for reconciliation');
    assertPeriodOpenTx(ctx.sql, recon.to_date, 'upload statement for reconciliation');

    const nowIso = new Date().toISOString();
    const actorName = readActorDisplayName(ctx.sql, actorId);
    ctx.sql.exec(
      `INSERT INTO bank_statement_files (
         id, reconciliation_id, file_name, mime_type, sha256_hex, byte_size, r2_key,
         parse_status, detected_from_date, detected_to_date,
         detected_opening_minor, detected_closing_minor, problems_json,
         imported_at, uploaded_by_id, uploaded_by_name, uploaded_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      input.fileId,
      recon.id,
      input.parsed.fileName,
      input.parsed.mimeType,
      input.parsed.sha256Hex,
      input.parsed.byteSize,
      input.r2Key,
      input.parsed.parseStatus,
      input.parsed.fromDate,
      input.parsed.toDate,
      input.parsed.openingBalanceMinor,
      input.parsed.closingBalanceMinor,
      JSON.stringify(input.parsed.problems),
      actorId,
      actorName,
      nowIso,
    );

    ctx.writeAudit(
      'RECONCILIATION_STATEMENT_UPLOADED',
      recon.id,
      actorId,
      {
        fileId: input.fileId,
        fileName: input.parsed.fileName,
        mimeType: input.parsed.mimeType,
        parseStatus: input.parsed.parseStatus,
        lineCount: input.parsed.lines.length,
        problemCount: input.parsed.problems.length,
      },
      nowIso,
    );
    touchTenantWriteTx(ctx.sql, nowIso);

    if (testHooks?.failBeforeCommit) {
      throw new DomainError('INTERNAL_ERROR', 'Simulated rollback failure before commit', 500);
    }

    return {
      reconciliationId: recon.id,
      fileId: input.fileId,
      fileName: input.parsed.fileName,
      mimeType: input.parsed.mimeType,
      sha256Hex: input.parsed.sha256Hex,
      byteSize: input.parsed.byteSize,
      parseStatus: input.parsed.parseStatus,
      fromDate: input.parsed.fromDate,
      toDate: input.parsed.toDate,
      openingBalanceMinor: input.parsed.openingBalanceMinor,
      closingBalanceMinor: input.parsed.closingBalanceMinor,
      lines: input.parsed.lines,
      problems: input.parsed.problems,
    };
  });
}

export function readReconciliationFileMeta(
  ctx: MoneyStoreContext,
  perms: ReadonlySet<PermissionCode>,
  reconciliationId: string,
  fileId: string,
): ReconciliationFileMetaDto {
  const { recon } = loadReconciliationWithAccountOrThrow(ctx.sql, perms, reconciliationId);
  if (!isUlid(fileId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid fileId ULID', 400, { field: 'fileId' });
  }
  const file = ctx.sql
    .exec<ReconciliationFileDbRow>(
      'SELECT * FROM bank_statement_files WHERE id = ? AND reconciliation_id = ? LIMIT 1',
      fileId,
      recon.id,
    )
    .toArray()[0];
  if (!file) {
    throw new DomainError('FILE_NOT_FOUND', 'Statement file not found for reconciliation', 404);
  }
  return {
    fileId: file.id,
    reconciliationId: file.reconciliation_id,
    fileName: file.file_name,
    mimeType: file.mime_type,
    sha256Hex: file.sha256_hex,
    byteSize: file.byte_size,
    r2Key: file.r2_key,
  };
}

export async function confirmStatementTx(
  ctx: MoneyStoreContext,
  actorId: string,
  perms: ReadonlySet<PermissionCode>,
  reconciliationId: string,
  operationIdHeader: string | null,
  rawBody: unknown,
  testHooks?: { failBeforeCommit?: boolean },
): Promise<ReconciliationWorkspaceDto> {
  requirePerm(perms, 'money.account.manage');
  const opId = readOptionalHeaderOpId(operationIdHeader);
  const input = validateConfirmStatementInput(rawBody);
  const scopedKey = opId ? `recon_confirm:${opId}` : null;
  const reqHash = opId ? await sha256Hex(JSON.stringify({ reconciliationId, input })) : '';

  return ctx.transactionSync(() => {
    if (scopedKey) {
      const replay = readIdempotencyHit<ReconciliationWorkspaceDto>(ctx.sql, scopedKey, reqHash);
      if (replay) return replay;
    }

    const { recon, account } = loadReconciliationWithAccountOrThrow(ctx.sql, perms, reconciliationId);
    if (recon.status !== 'IN_PROGRESS') {
      throw new DomainError(
        'RECONCILIATION_LOCKED',
        'Reopen completed reconciliation before confirming a statement',
        409,
        { status: recon.status },
      );
    }
    assertPeriodOpenTx(ctx.sql, recon.from_date, 'confirm statement for reconciliation');
    assertPeriodOpenTx(ctx.sql, recon.to_date, 'confirm statement for reconciliation');

    const file = ctx.sql
      .exec<ReconciliationFileDbRow>(
        'SELECT * FROM bank_statement_files WHERE id = ? AND reconciliation_id = ? LIMIT 1',
        input.fileId,
        recon.id,
      )
      .toArray()[0];
    if (!file) {
      throw new DomainError('FILE_NOT_FOUND', 'Statement file not found in this reconciliation', 404, {
        field: 'fileId',
      });
    }

    if (input.lines.length === 0 && input.closingBalanceMinor === null) {
      throw new DomainError(
        'VALIDATION_ERROR',
        'Confirming an empty statement requires closingBalanceMinor or at least one statement line',
        400,
        { field: 'lines' },
      );
    }

    const nowIso = new Date().toISOString();
    const actorName = readActorDisplayName(ctx.sql, actorId);

    // Replace previous statement lines and statement-linked matches; keep ledger-only (OUTSTANDING / LEDGER_ONLY) rows
    ctx.sql.exec(
      `DELETE FROM reconciliation_matches
       WHERE reconciliation_id = ? AND statement_line_id IS NOT NULL`,
      recon.id,
    );
    ctx.sql.exec('DELETE FROM statement_lines WHERE reconciliation_id = ?', recon.id);

    for (const line of input.lines) {
      const lineId = generateUlid();
      ctx.sql.exec(
        `INSERT INTO statement_lines (
           id, reconciliation_id, file_id, line_no, business_date, description, reference,
           amount_minor, balance_minor, edited_by_user, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        lineId,
        recon.id,
        file.id,
        line.lineNo,
        line.businessDate,
        line.description,
        line.reference,
        line.amountMinor,
        line.balanceMinor,
        line.editedByUser ? 1 : 0,
        nowIso,
      );
    }

    let resolvedOpening = input.openingBalanceMinor;
    let resolvedClosing = input.closingBalanceMinor;
    if (input.lines.length > 0) {
      if (resolvedOpening === null && input.lines[0].balanceMinor !== null) {
        resolvedOpening = input.lines[0].balanceMinor - input.lines[0].amountMinor;
      }
      if (resolvedClosing === null && input.lines[input.lines.length - 1].balanceMinor !== null) {
        resolvedClosing = input.lines[input.lines.length - 1].balanceMinor;
      }
    }

    ctx.sql.exec(
      `UPDATE bank_statement_files
       SET parse_status = 'CONFIRMED', imported_at = ?
       WHERE id = ?`,
      nowIso,
      file.id,
    );

    ctx.sql.exec(
      `UPDATE account_reconciliations
       SET statement_opening_minor = ?,
           statement_closing_minor = ?,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`,
      resolvedOpening,
      resolvedClosing,
      nowIso,
      recon.id,
    );

    // Run deterministic unambiguous auto-matching across remaining unhandled ledger rows
    const preliminary = buildWorkspaceDto(ctx.sql, recon, account);
    const globallyMatchedJls = new Set(
      ctx.sql
        .exec<{ journal_line_id: string }>(
          `SELECT journal_line_id FROM reconciliation_matches
           WHERE journal_line_id IS NOT NULL
             AND state IN ('AUTO_MATCHED', 'MANUAL_MATCHED')`,
        )
        .toArray()
        .map((r) => r.journal_line_id),
    );
    const eligibleLedger = preliminary.ledgerRows.filter(
      (l) => l.matchId === null && !globallyMatchedJls.has(l.journalLineId),
    );
    const autoPairs = selectUnambiguousAutoMatches(
      eligibleLedger,
      preliminary.statementRows,
      preliminary.suggestions,
    );

    for (const pair of autoPairs) {
      ctx.sql.exec(
        `INSERT INTO reconciliation_matches (
           id, reconciliation_id, statement_line_id, journal_line_id, state, note,
           created_by_id, created_by_name, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'AUTO_MATCHED', NULL, ?, ?, ?, ?)`,
        generateUlid(),
        recon.id,
        pair.statementLineId,
        pair.journalLineId,
        actorId,
        actorName,
        nowIso,
        nowIso,
      );
    }

    const updatedRecon = ctx.sql
      .exec<ReconciliationDbRow>('SELECT * FROM account_reconciliations WHERE id = ? LIMIT 1', recon.id)
      .one();

    ctx.writeAudit(
      'RECONCILIATION_STATEMENT_CONFIRMED',
      recon.id,
      actorId,
      {
        fileId: file.id,
        lineCount: input.lines.length,
        autoMatchedCount: autoPairs.length,
      },
      nowIso,
    );
    touchTenantWriteTx(ctx.sql, nowIso);

    const workspace = buildWorkspaceDto(ctx.sql, updatedRecon, account);
    if (scopedKey) {
      saveIdempotency(ctx.sql, scopedKey, reqHash, 200, workspace, nowIso);
    }

    if (testHooks?.failBeforeCommit) {
      throw new DomainError('INTERNAL_ERROR', 'Simulated rollback failure before commit', 500);
    }

    return workspace;
  });
}

export async function saveReconciliationMatchTx(
  ctx: MoneyStoreContext,
  actorId: string,
  perms: ReadonlySet<PermissionCode>,
  reconciliationId: string,
  operationIdHeader: string | null,
  rawBody: unknown,
  testHooks?: { failBeforeCommit?: boolean },
): Promise<ReconciliationWorkspaceDto> {
  requirePerm(perms, 'money.account.manage');
  const opId = readOptionalHeaderOpId(operationIdHeader);
  const input = validateSaveMatchInput(rawBody);
  const scopedKey = opId ? `recon_match:${opId}` : null;
  const reqHash = opId ? await sha256Hex(JSON.stringify({ reconciliationId, input })) : '';

  return ctx.transactionSync(() => {
    if (scopedKey) {
      const replay = readIdempotencyHit<ReconciliationWorkspaceDto>(ctx.sql, scopedKey, reqHash);
      if (replay) return replay;
    }

    const { recon, account } = loadReconciliationWithAccountOrThrow(ctx.sql, perms, reconciliationId);
    if (recon.status !== 'IN_PROGRESS') {
      throw new DomainError(
        'RECONCILIATION_LOCKED',
        'Reopen completed reconciliation before modifying matches',
        409,
        { status: recon.status },
      );
    }
    assertPeriodOpenTx(ctx.sql, recon.from_date, 'save reconciliation match');
    assertPeriodOpenTx(ctx.sql, recon.to_date, 'save reconciliation match');

    let stmtLine: StatementLineDbRow | null = null;
    if (input.statementLineId) {
      stmtLine =
        ctx.sql
          .exec<StatementLineDbRow>(
            'SELECT * FROM statement_lines WHERE id = ? AND reconciliation_id = ? LIMIT 1',
            input.statementLineId,
            recon.id,
          )
          .toArray()[0] ?? null;
      if (!stmtLine) {
        throw new DomainError('STATEMENT_LINE_NOT_FOUND', 'Statement line not found in this reconciliation', 404, {
          field: 'statementLineId',
        });
      }
    }

    let jlRow: { id: string; account_code: string; amount_signed_minor: number; business_date: string } | null = null;
    if (input.journalLineId) {
      jlRow =
        ctx.sql
          .exec<{ id: string; account_code: string; amount_signed_minor: number; business_date: string }>(
            `SELECT jl.id, jl.account_code, jl.amount_signed_minor, je.business_date
             FROM journal_lines jl
             JOIN journal_entries je ON je.id = jl.entry_id
             WHERE jl.id = ?
             LIMIT 1`,
            input.journalLineId,
          )
          .toArray()[0] ?? null;
      if (!jlRow) {
        throw new DomainError('JOURNAL_LINE_NOT_FOUND', 'Ledger journal line not found', 404, {
          field: 'journalLineId',
        });
      }
      if (jlRow.account_code !== account.gl_account_code) {
        throw new DomainError(
          'ACCOUNT_MISMATCH',
          'Selected ledger transaction belongs to a different account',
          400,
          { field: 'journalLineId' },
        );
      }
      if (jlRow.business_date < recon.from_date || jlRow.business_date > recon.to_date) {
        throw new DomainError(
          'DATE_OUT_OF_RANGE',
          `Ledger line date ${jlRow.business_date} is outside reconciliation range ${recon.from_date}..${recon.to_date}`,
          400,
          { field: 'journalLineId' },
        );
      }
    }

    const nowIso = new Date().toISOString();
    const actorName = readActorDisplayName(ctx.sql, actorId);

    if (input.state === 'AUTO_MATCHED' || input.state === 'MANUAL_MATCHED') {
      if (!stmtLine || !jlRow) {
        throw new DomainError('VALIDATION_ERROR', 'Both statementLineId and journalLineId are required', 400);
      }
      if (stmtLine.amount_minor !== jlRow.amount_signed_minor) {
        throw new DomainError(
          'AMOUNT_MISMATCH',
          `Ledger amount (${jlRow.amount_signed_minor}) differs from statement amount (${stmtLine.amount_minor})`,
          409,
          {
            ledgerAmountMinor: String(jlRow.amount_signed_minor),
            statementAmountMinor: String(stmtLine.amount_minor),
          },
        );
      }

      const globalConflict = ctx.sql
        .exec<{ id: string; reconciliation_id: string }>(
          `SELECT id, reconciliation_id FROM reconciliation_matches
           WHERE journal_line_id = ?
             AND reconciliation_id != ?
             AND state IN ('AUTO_MATCHED', 'MANUAL_MATCHED')
           LIMIT 1`,
          jlRow.id,
          recon.id,
        )
        .toArray()[0];
      if (globalConflict) {
        throw new DomainError(
          'ALREADY_MATCHED',
          'Ledger transaction is already matched in another reconciliation',
          409,
          { conflictReconciliationId: globalConflict.reconciliation_id },
        );
      }

      const existingStmt = ctx.sql
        .exec<MatchDbRow>(
          'SELECT * FROM reconciliation_matches WHERE reconciliation_id = ? AND statement_line_id = ? LIMIT 1',
          recon.id,
          stmtLine.id,
        )
        .toArray()[0];
      const existingJl = ctx.sql
        .exec<MatchDbRow>(
          'SELECT * FROM reconciliation_matches WHERE reconciliation_id = ? AND journal_line_id = ? LIMIT 1',
          recon.id,
          jlRow.id,
        )
        .toArray()[0];

      if (existingStmt && existingStmt.journal_line_id && existingStmt.journal_line_id !== jlRow.id) {
        throw new DomainError('ALREADY_MATCHED', 'Statement line is already matched to another ledger row', 409, {
          existingMatchId: existingStmt.id,
        });
      }
      if (existingJl && existingJl.statement_line_id && existingJl.statement_line_id !== stmtLine.id) {
        throw new DomainError('ALREADY_MATCHED', 'Ledger line is already matched to another statement row', 409, {
          existingMatchId: existingJl.id,
        });
      }

      if (existingStmt && existingJl && existingStmt.id === existingJl.id) {
        ctx.sql.exec(
          `UPDATE reconciliation_matches
           SET state = ?, note = ?, updated_at = ?
           WHERE id = ?`,
          input.state,
          input.note,
          nowIso,
          existingStmt.id,
        );
      } else {
        // Clear any prior single-sided status (e.g. IGNORED / OUTSTANDING) before pairing 1:1
        if (existingStmt) {
          ctx.sql.exec('DELETE FROM reconciliation_matches WHERE id = ?', existingStmt.id);
        }
        if (existingJl) {
          ctx.sql.exec('DELETE FROM reconciliation_matches WHERE id = ?', existingJl.id);
        }
        ctx.sql.exec(
          `INSERT INTO reconciliation_matches (
             id, reconciliation_id, statement_line_id, journal_line_id, state, note,
             created_by_id, created_by_name, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          generateUlid(),
          recon.id,
          stmtLine.id,
          jlRow.id,
          input.state,
          input.note,
          actorId,
          actorName,
          nowIso,
          nowIso,
        );
      }
    } else if (input.statementLineId) {
      // IGNORED or STATEMENT_ONLY
      const existingStmt = ctx.sql
        .exec<MatchDbRow>(
          'SELECT * FROM reconciliation_matches WHERE reconciliation_id = ? AND statement_line_id = ? LIMIT 1',
          recon.id,
          input.statementLineId,
        )
        .toArray()[0];
      if (existingStmt) {
        if (existingStmt.journal_line_id !== null) {
          throw new DomainError(
            'ALREADY_MATCHED',
            'Unmatch this paired statement row before marking it Ignored or Statement-only',
            409,
            { existingMatchId: existingStmt.id },
          );
        }
        ctx.sql.exec(
          `UPDATE reconciliation_matches
           SET state = ?, note = ?, updated_at = ?
           WHERE id = ?`,
          input.state,
          input.note,
          nowIso,
          existingStmt.id,
        );
      } else {
        ctx.sql.exec(
          `INSERT INTO reconciliation_matches (
             id, reconciliation_id, statement_line_id, journal_line_id, state, note,
             created_by_id, created_by_name, created_at, updated_at
           ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
          generateUlid(),
          recon.id,
          input.statementLineId,
          input.state,
          input.note,
          actorId,
          actorName,
          nowIso,
          nowIso,
        );
      }
    } else if (input.journalLineId) {
      // OUTSTANDING or LEDGER_ONLY
      const existingJl = ctx.sql
        .exec<MatchDbRow>(
          'SELECT * FROM reconciliation_matches WHERE reconciliation_id = ? AND journal_line_id = ? LIMIT 1',
          recon.id,
          input.journalLineId,
        )
        .toArray()[0];
      if (existingJl) {
        if (existingJl.statement_line_id !== null) {
          throw new DomainError(
            'ALREADY_MATCHED',
            'Unmatch this paired ledger row before marking it Outstanding or Ledger-only',
            409,
            { existingMatchId: existingJl.id },
          );
        }
        ctx.sql.exec(
          `UPDATE reconciliation_matches
           SET state = ?, note = ?, updated_at = ?
           WHERE id = ?`,
          input.state,
          input.note,
          nowIso,
          existingJl.id,
        );
      } else {
        ctx.sql.exec(
          `INSERT INTO reconciliation_matches (
             id, reconciliation_id, statement_line_id, journal_line_id, state, note,
             created_by_id, created_by_name, created_at, updated_at
           ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
          generateUlid(),
          recon.id,
          input.journalLineId,
          input.state,
          input.note,
          actorId,
          actorName,
          nowIso,
          nowIso,
        );
      }
    }

    ctx.sql.exec(
      `UPDATE account_reconciliations
       SET version = version + 1, updated_at = ?
       WHERE id = ?`,
      nowIso,
      recon.id,
    );
    const updatedRecon = ctx.sql
      .exec<ReconciliationDbRow>('SELECT * FROM account_reconciliations WHERE id = ? LIMIT 1', recon.id)
      .one();

    ctx.writeAudit(
      'RECONCILIATION_MATCH_SAVED',
      recon.id,
      actorId,
      {
        statementLineId: input.statementLineId,
        journalLineId: input.journalLineId,
        state: input.state,
      },
      nowIso,
    );
    touchTenantWriteTx(ctx.sql, nowIso);

    const workspace = buildWorkspaceDto(ctx.sql, updatedRecon, account);
    if (scopedKey) {
      saveIdempotency(ctx.sql, scopedKey, reqHash, 200, workspace, nowIso);
    }

    if (testHooks?.failBeforeCommit) {
      throw new DomainError('INTERNAL_ERROR', 'Simulated rollback failure before commit', 500);
    }

    return workspace;
  });
}

export function removeReconciliationMatchTx(
  ctx: MoneyStoreContext,
  actorId: string,
  perms: ReadonlySet<PermissionCode>,
  reconciliationId: string,
  matchId: string,
  testHooks?: { failBeforeCommit?: boolean },
): ReconciliationWorkspaceDto {
  requirePerm(perms, 'money.account.manage');
  if (!isUlid(matchId)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid matchId ULID', 400, { field: 'matchId' });
  }

  return ctx.transactionSync(() => {
    const { recon, account } = loadReconciliationWithAccountOrThrow(ctx.sql, perms, reconciliationId);
    if (recon.status !== 'IN_PROGRESS') {
      throw new DomainError(
        'RECONCILIATION_LOCKED',
        'Reopen completed reconciliation before removing matches',
        409,
        { status: recon.status },
      );
    }
    assertPeriodOpenTx(ctx.sql, recon.from_date, 'remove reconciliation match');
    assertPeriodOpenTx(ctx.sql, recon.to_date, 'remove reconciliation match');

    const existing = ctx.sql
      .exec<MatchDbRow>(
        'SELECT * FROM reconciliation_matches WHERE id = ? AND reconciliation_id = ? LIMIT 1',
        matchId,
        recon.id,
      )
      .toArray()[0];
    if (!existing) {
      throw new DomainError('NOT_FOUND', 'Match record not found', 404, { field: 'matchId' });
    }

    const nowIso = new Date().toISOString();
    ctx.sql.exec('DELETE FROM reconciliation_matches WHERE id = ?', existing.id);
    ctx.sql.exec(
      `UPDATE account_reconciliations
       SET version = version + 1, updated_at = ?
       WHERE id = ?`,
      nowIso,
      recon.id,
    );

    const updatedRecon = ctx.sql
      .exec<ReconciliationDbRow>('SELECT * FROM account_reconciliations WHERE id = ? LIMIT 1', recon.id)
      .one();

    ctx.writeAudit(
      'RECONCILIATION_MATCH_REMOVED',
      recon.id,
      actorId,
      {
        matchId: existing.id,
        previousState: existing.state,
        statementLineId: existing.statement_line_id,
        journalLineId: existing.journal_line_id,
      },
      nowIso,
    );
    touchTenantWriteTx(ctx.sql, nowIso);

    if (testHooks?.failBeforeCommit) {
      throw new DomainError('INTERNAL_ERROR', 'Simulated rollback failure before commit', 500);
    }

    return buildWorkspaceDto(ctx.sql, updatedRecon, account);
  });
}

export async function completeReconciliationTx(
  ctx: MoneyStoreContext,
  actorId: string,
  perms: ReadonlySet<PermissionCode>,
  reconciliationId: string,
  operationIdHeader: string | null,
  rawBody: unknown,
  testHooks?: { failBeforeCommit?: boolean },
): Promise<ReconciliationWorkspaceDto> {
  requirePerm(perms, 'money.account.manage');
  const opId = readOptionalHeaderOpId(operationIdHeader);
  const input = validateCompleteReconciliationInput(rawBody);
  const scopedKey = opId ? `recon_complete:${opId}` : null;
  const reqHash = opId ? await sha256Hex(JSON.stringify({ reconciliationId, input })) : '';

  return ctx.transactionSync(() => {
    if (scopedKey) {
      const replay = readIdempotencyHit<ReconciliationWorkspaceDto>(ctx.sql, scopedKey, reqHash);
      if (replay) return replay;
    }

    const { recon, account } = loadReconciliationWithAccountOrThrow(ctx.sql, perms, reconciliationId);
    if (recon.status !== 'IN_PROGRESS') {
      throw new DomainError('RECONCILIATION_ALREADY_COMPLETED', 'Reconciliation is already completed', 409, {
        status: recon.status,
      });
    }
    if (recon.version !== input.version) {
      throw new DomainError(
        'VERSION_CONFLICT',
        `Expected reconciliation version ${input.version}, found ${recon.version}`,
        409,
        { expectedVersion: String(input.version), actualVersion: String(recon.version) },
      );
    }
    assertPeriodOpenTx(ctx.sql, recon.from_date, 'complete reconciliation');
    assertPeriodOpenTx(ctx.sql, recon.to_date, 'complete reconciliation');

    const currentWorkspace = buildWorkspaceDto(ctx.sql, recon, account);
    const hasConfirmedStatement = currentWorkspace.files.some((f) => f.parseStatus === 'CONFIRMED');
    const summaryWithClosing = computeReconciliationSummary({
      statementOpeningMinor: currentWorkspace.summary.statementOpeningMinor,
      statementClosingMinor: currentWorkspace.summary.statementClosingMinor,
      bookOpeningMinor: currentWorkspace.summary.bookOpeningMinor,
      bookClosingMinor: currentWorkspace.summary.bookClosingMinor,
      ledgerRows: currentWorkspace.ledgerRows,
      statementRows: currentWorkspace.statementRows,
      suggestions: currentWorkspace.suggestions,
      conflicts: currentWorkspace.conflicts,
      hasConfirmedStatement,
      statementClosingOverride: input.statementClosingBalanceMinor,
    });

    if (summaryWithClosing.blockers.length > 0) {
      throw new DomainError(
        'RECONCILIATION_INCOMPLETE',
        summaryWithClosing.blockers[0],
        409,
        {
          blockerCount: String(summaryWithClosing.blockers.length),
          blockers: summaryWithClosing.blockers.join(' | '),
        },
      );
    }

    const snapshot: LedgerSnapshotItem[] = currentWorkspace.ledgerRows.map((l) => ({
      journalLineId: l.journalLineId,
      businessDate: l.businessDate,
      sourceType: l.sourceType,
      sourceNumber: l.sourceNumber,
      amountMinor: l.amountMinor,
    }));

    const nowIso = new Date().toISOString();
    const actorName = readActorDisplayName(ctx.sql, actorId);

    ctx.sql.exec(
      `UPDATE account_reconciliations
       SET status = 'COMPLETED',
           statement_closing_minor = ?,
           book_opening_snapshot_minor = ?,
           book_closing_snapshot_minor = ?,
           difference_snapshot_minor = ?,
           completed_ledger_snapshot_json = ?,
           note = ?,
           completed_at = ?,
           completed_by_id = ?,
           completed_by_name = ?,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`,
      input.statementClosingBalanceMinor,
      summaryWithClosing.bookOpeningMinor,
      summaryWithClosing.bookClosingMinor,
      summaryWithClosing.differenceMinor,
      JSON.stringify(snapshot),
      input.note,
      nowIso,
      actorId,
      actorName,
      nowIso,
      recon.id,
    );

    const updatedRecon = ctx.sql
      .exec<ReconciliationDbRow>('SELECT * FROM account_reconciliations WHERE id = ? LIMIT 1', recon.id)
      .one();

    ctx.writeAudit(
      'RECONCILIATION_COMPLETED',
      recon.id,
      actorId,
      {
        number: recon.number,
        statementClosingMinor: input.statementClosingBalanceMinor,
        reconciledBalanceMinor: summaryWithClosing.reconciledBalanceMinor,
      },
      nowIso,
    );
    touchTenantWriteTx(ctx.sql, nowIso);

    const workspace = buildWorkspaceDto(ctx.sql, updatedRecon, account);
    if (scopedKey) {
      saveIdempotency(ctx.sql, scopedKey, reqHash, 200, workspace, nowIso);
    }

    if (testHooks?.failBeforeCommit) {
      throw new DomainError('INTERNAL_ERROR', 'Simulated rollback failure before commit', 500);
    }

    return workspace;
  });
}

export async function reopenReconciliationTx(
  ctx: MoneyStoreContext,
  actorId: string,
  perms: ReadonlySet<PermissionCode>,
  reconciliationId: string,
  operationIdHeader: string | null,
  rawBody: unknown,
  testHooks?: { failBeforeCommit?: boolean },
): Promise<ReconciliationWorkspaceDto> {
  requirePerm(perms, 'money.account.manage');
  requirePerm(perms, 'periods.reopen', 'Permission periods.reopen is required to reopen a completed reconciliation');
  const opId = readOptionalHeaderOpId(operationIdHeader);
  const input = validateReopenReconciliationInput(rawBody);
  const scopedKey = opId ? `recon_reopen:${opId}` : null;
  const reqHash = opId ? await sha256Hex(JSON.stringify({ reconciliationId, input })) : '';

  return ctx.transactionSync(() => {
    if (scopedKey) {
      const replay = readIdempotencyHit<ReconciliationWorkspaceDto>(ctx.sql, scopedKey, reqHash);
      if (replay) return replay;
    }

    const { recon, account } = loadReconciliationWithAccountOrThrow(ctx.sql, perms, reconciliationId);
    if (recon.status !== 'COMPLETED') {
      throw new DomainError('RECONCILIATION_NOT_COMPLETED', 'Only completed reconciliations can be reopened', 409, {
        status: recon.status,
      });
    }
    if (recon.version !== input.version) {
      throw new DomainError(
        'VERSION_CONFLICT',
        `Expected reconciliation version ${input.version}, found ${recon.version}`,
        409,
        { expectedVersion: String(input.version), actualVersion: String(recon.version) },
      );
    }
    assertPeriodOpenTx(ctx.sql, recon.from_date, 'reopen reconciliation');
    assertPeriodOpenTx(ctx.sql, recon.to_date, 'reopen reconciliation');

    const nowIso = new Date().toISOString();
    const actorName = readActorDisplayName(ctx.sql, actorId);

    ctx.sql.exec(
      `UPDATE account_reconciliations
       SET status = 'IN_PROGRESS',
           reopened_at = ?,
           reopened_by_id = ?,
           reopened_by_name = ?,
           reopen_reason = ?,
           version = version + 1,
           updated_at = ?
       WHERE id = ?`,
      nowIso,
      actorId,
      actorName,
      input.reason,
      nowIso,
      recon.id,
    );

    const updatedRecon = ctx.sql
      .exec<ReconciliationDbRow>('SELECT * FROM account_reconciliations WHERE id = ? LIMIT 1', recon.id)
      .one();

    ctx.writeAudit(
      'RECONCILIATION_REOPENED',
      recon.id,
      actorId,
      { number: recon.number, reason: input.reason },
      nowIso,
    );
    touchTenantWriteTx(ctx.sql, nowIso);

    const workspace = buildWorkspaceDto(ctx.sql, updatedRecon, account);
    if (scopedKey) {
      saveIdempotency(ctx.sql, scopedKey, reqHash, 200, workspace, nowIso);
    }

    if (testHooks?.failBeforeCommit) {
      throw new DomainError('INTERNAL_ERROR', 'Simulated rollback failure before commit', 500);
    }

    return workspace;
  });
}
