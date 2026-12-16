import { ApiError } from './errors.ts';
import { requestJson } from './http.ts';
import type { ServerMoneyAccount } from './accounts.ts';

/**
 * Phase 7D-1 (MOD-014) — Pure typed HTTP client, fail-closed decoders, and RBAC predicates
 * for Bank & MFS Reconciliation. Matches worker/src/reconciliation/routes.ts,
 * worker/src/domain/reconciliationValidation.ts, and worker/src/tenant/reconciliationStore.ts 1:1.
 * Zero React/DOM or preview-store imports.
 */

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_AMOUNT_MINOR = 900_000_000_000_000;
const MAX_VERSION = 2_147_483_646;
// eslint-disable-next-line no-control-regex
const SINGLE_LINE_CONTROL_CHARS = /[\x00-\x1F\x7F]/;

export type ServerReconciliationStatus = 'IN_PROGRESS' | 'COMPLETED';
export type ServerStatementParseStatus = 'PARSED' | 'NEEDS_REVIEW' | 'UNREADABLE' | 'CONFIRMED';
export type ServerReconciliationMatchState =
  | 'AUTO_MATCHED'
  | 'MANUAL_MATCHED'
  | 'OUTSTANDING'
  | 'IGNORED'
  | 'STATEMENT_ONLY'
  | 'LEDGER_ONLY';
export type ServerMoneyAccountType = 'CASH' | 'BANK' | 'MFS' | 'LOAN';

const RECON_STATUS_SET = new Set<string>(['IN_PROGRESS', 'COMPLETED']);
const PARSE_STATUS_SET = new Set<string>(['PARSED', 'NEEDS_REVIEW', 'UNREADABLE', 'CONFIRMED']);
const MATCH_STATE_SET = new Set<string>([
  'AUTO_MATCHED',
  'MANUAL_MATCHED',
  'OUTSTANDING',
  'IGNORED',
  'STATEMENT_ONLY',
  'LEDGER_ONLY',
]);
const ACCOUNT_TYPE_SET = new Set<string>(['CASH', 'BANK', 'MFS', 'LOAN']);
const MIME_TYPE_SET = new Set<string>(['text/csv', 'text/plain', 'application/pdf']);

export interface ServerStatementParseProblem {
  lineNo: number | null;
  code: string;
  message: string;
}

export interface ServerStatementLineDraft {
  lineNo: number;
  businessDate: string;
  description: string;
  reference: string | null;
  amountMinor: number;
  balanceMinor: number | null;
  editedByUser: boolean;
}

export interface ServerStatementPreview {
  reconciliationId: string;
  fileId: string;
  fileName: string;
  mimeType: 'text/csv' | 'text/plain' | 'application/pdf';
  sha256Hex: string;
  byteSize: number;
  parseStatus: ServerStatementParseStatus;
  fromDate: string | null;
  toDate: string | null;
  openingBalanceMinor: number | null;
  closingBalanceMinor: number | null;
  lines: ServerStatementLineDraft[];
  problems: ServerStatementParseProblem[];
}

export interface ServerReconciliationFile {
  fileId: string;
  fileName: string;
  mimeType: string;
  sha256Hex: string;
  parseStatus: ServerStatementParseStatus;
  byteSize: number;
  importedAt: string | null;
  uploadedAt: string;
}

export interface ServerReconciliationLedgerRow {
  journalLineId: string;
  businessDate: string;
  createdAt: string;
  sourceType: string;
  sourceNumber: string;
  documentType: string | null;
  documentId: string | null;
  documentVersion: number | null;
  description: string;
  reference: string | null;
  amountMinor: number;
  matchId: string | null;
  matchState: ServerReconciliationMatchState | null;
  statementLineId: string | null;
}

export interface ServerReconciliationStatementRow {
  statementLineId: string;
  lineNo: number;
  businessDate: string;
  description: string;
  reference: string | null;
  amountMinor: number;
  balanceMinor: number | null;
  editedByUser: boolean;
  matchId: string | null;
  matchState: ServerReconciliationMatchState | null;
  journalLineId: string | null;
}

export interface ServerMatchReason {
  label: string;
  detail: string;
  ok: boolean;
}

export interface ServerMatchSuggestion {
  journalLineId: string;
  statementLineId: string;
  score: number;
  reasons: ServerMatchReason[];
}

export interface ServerMatchConflict {
  journalLineId: string;
  statementLineId: string;
  reference: string;
  ledgerAmountMinor: number;
  statementAmountMinor: number;
}

export interface ServerReconciliationSummary {
  statementOpeningMinor: number | null;
  statementClosingMinor: number | null;
  bookOpeningMinor: number;
  bookClosingMinor: number;
  reconciledBalanceMinor: number;
  differenceMinor: number;
  autoMatched: number;
  manualMatched: number;
  suggested: number;
  statementOnly: number;
  ledgerOnly: number;
  outstanding: number;
  ignored: number;
  conflicts: number;
  needsReview: number;
  blockers: string[];
}

export interface ServerChangedSinceCompletion {
  journalLineId: string;
  changeKind: 'ADDED' | 'REMOVED';
  businessDate: string;
  sourceType: string;
  sourceNumber: string;
  amountMinor: number;
}

export interface ServerReconciliationWorkspace {
  id: string;
  number: string;
  accountId: string;
  accountName: string;
  accountType: ServerMoneyAccountType;
  fromDate: string;
  toDate: string;
  status: ServerReconciliationStatus;
  note: string | null;
  completedAt: string | null;
  completedByName: string | null;
  reopenedAt: string | null;
  reopenedByName: string | null;
  reopenReason: string | null;
  version: number;
  files: ServerReconciliationFile[];
  ledgerRows: ServerReconciliationLedgerRow[];
  statementRows: ServerReconciliationStatementRow[];
  suggestions: ServerMatchSuggestion[];
  conflicts: ServerMatchConflict[];
  summary: ServerReconciliationSummary;
  changedSinceCompletion: ServerChangedSinceCompletion[];
}

export interface ServerReconciliationListRow {
  id: string;
  number: string;
  accountId: string;
  accountName: string;
  accountType: ServerMoneyAccountType;
  fromDate: string;
  toDate: string;
  status: ServerReconciliationStatus;
  differenceMinor: number | null;
  completedAt: string | null;
  version: number;
}

export interface ServerReconciliationList {
  rows: ServerReconciliationListRow[];
  page: {
    nextCursor: string | null;
    hasMore: boolean;
  };
}

export interface ReconciliationListParams {
  accountId?: string;
  status?: ServerReconciliationStatus | 'ALL';
  fromDate?: string;
  toDate?: string;
  search?: string;
  cursor?: string;
  limit?: number;
}

export interface StartReconciliationPayload {
  accountId: string;
  fromDate: string;
  toDate: string;
  operationId?: string;
}

export interface UploadStatementPayload {
  fileName: string;
  contentBase64: string;
}

export interface ConfirmStatementPayload {
  fileId: string;
  lines: ServerStatementLineDraft[];
  openingBalanceMinor?: number | null;
  closingBalanceMinor?: number | null;
}

export interface SaveMatchPayload {
  statementLineId?: string | null;
  journalLineId?: string | null;
  state: ServerReconciliationMatchState;
  note?: string | null;
}

export interface CompleteReconciliationPayload {
  statementClosingBalanceMinor: number;
  note?: string | null;
  version: number;
}

export interface ReopenReconciliationPayload {
  reason: string;
  version: number;
}

function protocol(msg: string): never {
  throw new ApiError('protocol', msg);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function exactKeys(obj: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(obj);
  return keys.length === expected.length && expected.every((k) => Object.prototype.hasOwnProperty.call(obj, k));
}

function isValidCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const [yStr, mStr, dStr] = value.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

function assertUlid(v: unknown, label: string): string {
  if (typeof v !== 'string' || !ULID_RE.test(v)) protocol(`${label} must be a valid ULID`);
  return v;
}

function assertNullableUlid(v: unknown, label: string): string | null {
  if (v === null) return null;
  return assertUlid(v, label);
}

function assertDate(v: unknown, label: string): string {
  if (typeof v !== 'string' || !isValidCalendarDate(v)) protocol(`${label} must be a valid YYYY-MM-DD date`);
  return v;
}

function assertNullableDate(v: unknown, label: string): string | null {
  if (v === null) return null;
  return assertDate(v, label);
}

function assertNonEmptyStr(v: unknown, label: string): string {
  if (typeof v !== 'string' || v.trim().length === 0) protocol(`${label} must be a non-empty string`);
  return v;
}

function assertStr(v: unknown, label: string): string {
  if (typeof v !== 'string') protocol(`${label} must be a string`);
  return v;
}

function assertNullableStr(v: unknown, label: string): string | null {
  if (v === null) return null;
  if (typeof v !== 'string') protocol(`${label} must be a string or null`);
  return v;
}

function assertSafeInt(v: unknown, min: number, max: number, label: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) {
    protocol(`${label} must be an integer between ${min} and ${max}`);
  }
  return v;
}

function assertNullableSignedMinor(v: unknown, label: string): number | null {
  if (v === null) return null;
  return assertSafeInt(v, -MAX_AMOUNT_MINOR, MAX_AMOUNT_MINOR, label);
}

function assertSignedMinor(v: unknown, label: string): number {
  return assertSafeInt(v, -MAX_AMOUNT_MINOR, MAX_AMOUNT_MINOR, label);
}

function assertBool(v: unknown, label: string): boolean {
  if (typeof v !== 'boolean') protocol(`${label} must be boolean`);
  return v;
}

function decodeProblems(raw: unknown, label: string): ServerStatementParseProblem[] {
  if (!Array.isArray(raw)) protocol(`${label} must be an array`);
  return raw.map((item, idx) => {
    if (!isRecord(item) || !exactKeys(item, ['lineNo', 'code', 'message'])) {
      protocol(`${label}[${idx}] invalid problem keys`);
    }
    const lineNo = item.lineNo === null ? null : assertSafeInt(item.lineNo, 1, 1_000_000, `${label}[${idx}].lineNo`);
    const code = assertNonEmptyStr(item.code, `${label}[${idx}].code`);
    const message = assertNonEmptyStr(item.message, `${label}[${idx}].message`);
    return { lineNo, code, message };
  });
}

function decodeStatementLineDraft(raw: unknown, idx: number): ServerStatementLineDraft {
  if (
    !isRecord(raw) ||
    !exactKeys(raw, ['lineNo', 'businessDate', 'description', 'reference', 'amountMinor', 'balanceMinor', 'editedByUser'])
  ) {
    protocol(`lines[${idx}] invalid keys`);
  }
  const lineNo = assertSafeInt(raw.lineNo, 1, 1_000_000, `lines[${idx}].lineNo`);
  const businessDate = assertDate(raw.businessDate, `lines[${idx}].businessDate`);
  const description = assertStr(raw.description, `lines[${idx}].description`);
  if (SINGLE_LINE_CONTROL_CHARS.test(description)) protocol(`lines[${idx}].description contains control chars`);
  const reference = assertNullableStr(raw.reference, `lines[${idx}].reference`);
  const amountMinor = assertSignedMinor(raw.amountMinor, `lines[${idx}].amountMinor`);
  const balanceMinor = assertNullableSignedMinor(raw.balanceMinor, `lines[${idx}].balanceMinor`);
  const editedByUser = assertBool(raw.editedByUser, `lines[${idx}].editedByUser`);
  return { lineNo, businessDate, description, reference, amountMinor, balanceMinor, editedByUser };
}

const PREVIEW_KEYS = [
  'reconciliationId',
  'fileId',
  'fileName',
  'mimeType',
  'sha256Hex',
  'byteSize',
  'parseStatus',
  'fromDate',
  'toDate',
  'openingBalanceMinor',
  'closingBalanceMinor',
  'lines',
  'problems',
] as const;

export function decodeStatementPreviewEnvelope(raw: unknown): { data: ServerStatementPreview } {
  if (!isRecord(raw) || !exactKeys(raw, ['data']) || !isRecord(raw.data)) {
    protocol('Invalid statement preview envelope');
  }
  const d = raw.data;
  if (!exactKeys(d, PREVIEW_KEYS)) protocol('Invalid statement preview keys');
  if (typeof d.mimeType !== 'string' || !MIME_TYPE_SET.has(d.mimeType)) {
    protocol('preview.mimeType invalid');
  }
  if (typeof d.sha256Hex !== 'string' || !SHA256_RE.test(d.sha256Hex)) {
    protocol('preview.sha256Hex invalid');
  }
  if (typeof d.parseStatus !== 'string' || !PARSE_STATUS_SET.has(d.parseStatus)) {
    protocol('preview.parseStatus invalid');
  }
  if (!Array.isArray(d.lines)) protocol('preview.lines must be array');
  return {
    data: {
      reconciliationId: assertUlid(d.reconciliationId, 'preview.reconciliationId'),
      fileId: assertUlid(d.fileId, 'preview.fileId'),
      fileName: assertNonEmptyStr(d.fileName, 'preview.fileName'),
      mimeType: d.mimeType as ServerStatementPreview['mimeType'],
      sha256Hex: d.sha256Hex,
      byteSize: assertSafeInt(d.byteSize, 0, 10_000_000, 'preview.byteSize'),
      parseStatus: d.parseStatus as ServerStatementParseStatus,
      fromDate: assertNullableDate(d.fromDate, 'preview.fromDate'),
      toDate: assertNullableDate(d.toDate, 'preview.toDate'),
      openingBalanceMinor: assertNullableSignedMinor(d.openingBalanceMinor, 'preview.openingBalanceMinor'),
      closingBalanceMinor: assertNullableSignedMinor(d.closingBalanceMinor, 'preview.closingBalanceMinor'),
      lines: d.lines.map((l, idx) => decodeStatementLineDraft(l, idx)),
      problems: decodeProblems(d.problems, 'preview.problems'),
    },
  };
}

const LIST_ROW_KEYS = [
  'id',
  'number',
  'accountId',
  'accountName',
  'accountType',
  'fromDate',
  'toDate',
  'status',
  'differenceMinor',
  'completedAt',
  'version',
] as const;

export function decodeReconciliationListEnvelope(raw: unknown): { data: ServerReconciliationList } {
  if (!isRecord(raw) || !exactKeys(raw, ['data']) || !isRecord(raw.data)) {
    protocol('Invalid reconciliation list envelope');
  }
  const d = raw.data;
  if (!exactKeys(d, ['rows', 'page']) || !Array.isArray(d.rows) || !isRecord(d.page) || !exactKeys(d.page, ['nextCursor', 'hasMore'])) {
    protocol('Invalid reconciliation list shape');
  }
  const rows: ServerReconciliationListRow[] = d.rows.map((item, idx) => {
    if (!isRecord(item) || !exactKeys(item, LIST_ROW_KEYS)) protocol(`rows[${idx}] invalid keys`);
    if (typeof item.accountType !== 'string' || !ACCOUNT_TYPE_SET.has(item.accountType)) {
      protocol(`rows[${idx}].accountType invalid`);
    }
    if (typeof item.status !== 'string' || !RECON_STATUS_SET.has(item.status)) {
      protocol(`rows[${idx}].status invalid`);
    }
    return {
      id: assertUlid(item.id, `rows[${idx}].id`),
      number: assertNonEmptyStr(item.number, `rows[${idx}].number`),
      accountId: assertUlid(item.accountId, `rows[${idx}].accountId`),
      accountName: assertNonEmptyStr(item.accountName, `rows[${idx}].accountName`),
      accountType: item.accountType as ServerMoneyAccountType,
      fromDate: assertDate(item.fromDate, `rows[${idx}].fromDate`),
      toDate: assertDate(item.toDate, `rows[${idx}].toDate`),
      status: item.status as ServerReconciliationStatus,
      differenceMinor: assertNullableSignedMinor(item.differenceMinor, `rows[${idx}].differenceMinor`),
      completedAt: assertNullableStr(item.completedAt, `rows[${idx}].completedAt`),
      version: assertSafeInt(item.version, 1, MAX_VERSION, `rows[${idx}].version`),
    };
  });

  const nextCursor = assertNullableStr(d.page.nextCursor, 'page.nextCursor');
  if (nextCursor !== null) {
    const parts = nextCursor.split('|');
    if (parts.length !== 2 || !isValidCalendarDate(parts[0]) || !ULID_RE.test(parts[1])) {
      protocol('page.nextCursor format invalid');
    }
  }
  const hasMore = assertBool(d.page.hasMore, 'page.hasMore');
  return { data: { rows, page: { nextCursor, hasMore } } };
}

const WORKSPACE_KEYS = [
  'id',
  'number',
  'accountId',
  'accountName',
  'accountType',
  'fromDate',
  'toDate',
  'status',
  'note',
  'completedAt',
  'completedByName',
  'reopenedAt',
  'reopenedByName',
  'reopenReason',
  'version',
  'files',
  'ledgerRows',
  'statementRows',
  'suggestions',
  'conflicts',
  'summary',
  'changedSinceCompletion',
] as const;

const FILE_KEYS = [
  'fileId',
  'fileName',
  'mimeType',
  'sha256Hex',
  'parseStatus',
  'byteSize',
  'importedAt',
  'uploadedAt',
] as const;

const LEDGER_ROW_KEYS = [
  'journalLineId',
  'businessDate',
  'createdAt',
  'sourceType',
  'sourceNumber',
  'documentType',
  'documentId',
  'documentVersion',
  'description',
  'reference',
  'amountMinor',
  'matchId',
  'matchState',
  'statementLineId',
] as const;

const STMT_ROW_KEYS = [
  'statementLineId',
  'lineNo',
  'businessDate',
  'description',
  'reference',
  'amountMinor',
  'balanceMinor',
  'editedByUser',
  'matchId',
  'matchState',
  'journalLineId',
] as const;

const SUMMARY_KEYS = [
  'statementOpeningMinor',
  'statementClosingMinor',
  'bookOpeningMinor',
  'bookClosingMinor',
  'reconciledBalanceMinor',
  'differenceMinor',
  'autoMatched',
  'manualMatched',
  'suggested',
  'statementOnly',
  'ledgerOnly',
  'outstanding',
  'ignored',
  'conflicts',
  'needsReview',
  'blockers',
] as const;

export function decodeReconciliationWorkspaceEnvelope(raw: unknown): { data: ServerReconciliationWorkspace } {
  if (!isRecord(raw) || !exactKeys(raw, ['data']) || !isRecord(raw.data)) {
    protocol('Invalid reconciliation workspace envelope');
  }
  const w = raw.data;
  if (!exactKeys(w, WORKSPACE_KEYS)) protocol('Invalid workspace keys');
  if (typeof w.accountType !== 'string' || !ACCOUNT_TYPE_SET.has(w.accountType)) {
    protocol('workspace.accountType invalid');
  }
  if (typeof w.status !== 'string' || !RECON_STATUS_SET.has(w.status)) {
    protocol('workspace.status invalid');
  }

  if (!Array.isArray(w.files)) protocol('workspace.files must be array');
  const files: ServerReconciliationFile[] = w.files.map((item, idx) => {
    if (!isRecord(item) || !exactKeys(item, FILE_KEYS)) protocol(`files[${idx}] invalid keys`);
    if (typeof item.mimeType !== 'string' || !MIME_TYPE_SET.has(item.mimeType)) {
      protocol(`files[${idx}].mimeType invalid`);
    }
    if (typeof item.sha256Hex !== 'string' || !SHA256_RE.test(item.sha256Hex)) {
      protocol(`files[${idx}].sha256Hex invalid`);
    }
    if (typeof item.parseStatus !== 'string' || !PARSE_STATUS_SET.has(item.parseStatus)) {
      protocol(`files[${idx}].parseStatus invalid`);
    }
    return {
      fileId: assertUlid(item.fileId, `files[${idx}].fileId`),
      fileName: assertNonEmptyStr(item.fileName, `files[${idx}].fileName`),
      mimeType: item.mimeType,
      sha256Hex: item.sha256Hex,
      parseStatus: item.parseStatus as ServerStatementParseStatus,
      byteSize: assertSafeInt(item.byteSize, 0, 10_000_000, `files[${idx}].byteSize`),
      importedAt: assertNullableStr(item.importedAt, `files[${idx}].importedAt`),
      uploadedAt: assertNonEmptyStr(item.uploadedAt, `files[${idx}].uploadedAt`),
    };
  });

  if (!Array.isArray(w.ledgerRows)) protocol('workspace.ledgerRows must be array');
  const ledgerRows: ServerReconciliationLedgerRow[] = w.ledgerRows.map((item, idx) => {
    if (!isRecord(item) || !exactKeys(item, LEDGER_ROW_KEYS)) protocol(`ledgerRows[${idx}] invalid keys`);
    if (item.matchState !== null && (typeof item.matchState !== 'string' || !MATCH_STATE_SET.has(item.matchState))) {
      protocol(`ledgerRows[${idx}].matchState invalid`);
    }
    return {
      journalLineId: assertUlid(item.journalLineId, `ledgerRows[${idx}].journalLineId`),
      businessDate: assertDate(item.businessDate, `ledgerRows[${idx}].businessDate`),
      createdAt: assertNonEmptyStr(item.createdAt, `ledgerRows[${idx}].createdAt`),
      sourceType: assertNonEmptyStr(item.sourceType, `ledgerRows[${idx}].sourceType`),
      sourceNumber: assertNonEmptyStr(item.sourceNumber, `ledgerRows[${idx}].sourceNumber`),
      documentType: assertNullableStr(item.documentType, `ledgerRows[${idx}].documentType`),
      documentId: assertNullableUlid(item.documentId, `ledgerRows[${idx}].documentId`),
      documentVersion:
        item.documentVersion === null
          ? null
          : assertSafeInt(item.documentVersion, 1, MAX_VERSION, `ledgerRows[${idx}].documentVersion`),
      description: assertStr(item.description, `ledgerRows[${idx}].description`),
      reference: assertNullableStr(item.reference, `ledgerRows[${idx}].reference`),
      amountMinor: assertSignedMinor(item.amountMinor, `ledgerRows[${idx}].amountMinor`),
      matchId: assertNullableUlid(item.matchId, `ledgerRows[${idx}].matchId`),
      matchState: item.matchState as ServerReconciliationMatchState | null,
      statementLineId: assertNullableUlid(item.statementLineId, `ledgerRows[${idx}].statementLineId`),
    };
  });

  if (!Array.isArray(w.statementRows)) protocol('workspace.statementRows must be array');
  const statementRows: ServerReconciliationStatementRow[] = w.statementRows.map((item, idx) => {
    if (!isRecord(item) || !exactKeys(item, STMT_ROW_KEYS)) protocol(`statementRows[${idx}] invalid keys`);
    if (item.matchState !== null && (typeof item.matchState !== 'string' || !MATCH_STATE_SET.has(item.matchState))) {
      protocol(`statementRows[${idx}].matchState invalid`);
    }
    return {
      statementLineId: assertUlid(item.statementLineId, `statementRows[${idx}].statementLineId`),
      lineNo: assertSafeInt(item.lineNo, 1, 1_000_000, `statementRows[${idx}].lineNo`),
      businessDate: assertDate(item.businessDate, `statementRows[${idx}].businessDate`),
      description: assertStr(item.description, `statementRows[${idx}].description`),
      reference: assertNullableStr(item.reference, `statementRows[${idx}].reference`),
      amountMinor: assertSignedMinor(item.amountMinor, `statementRows[${idx}].amountMinor`),
      balanceMinor: assertNullableSignedMinor(item.balanceMinor, `statementRows[${idx}].balanceMinor`),
      editedByUser: assertBool(item.editedByUser, `statementRows[${idx}].editedByUser`),
      matchId: assertNullableUlid(item.matchId, `statementRows[${idx}].matchId`),
      matchState: item.matchState as ServerReconciliationMatchState | null,
      journalLineId: assertNullableUlid(item.journalLineId, `statementRows[${idx}].journalLineId`),
    };
  });

  if (!Array.isArray(w.suggestions)) protocol('workspace.suggestions must be array');
  const suggestions: ServerMatchSuggestion[] = w.suggestions.map((item, idx) => {
    if (!isRecord(item) || !exactKeys(item, ['journalLineId', 'statementLineId', 'score', 'reasons'])) {
      protocol(`suggestions[${idx}] invalid keys`);
    }
    if (!Array.isArray(item.reasons)) protocol(`suggestions[${idx}].reasons must be array`);
    const reasons: ServerMatchReason[] = item.reasons.map((r, rIdx) => {
      if (!isRecord(r) || !exactKeys(r, ['label', 'detail', 'ok'])) {
        protocol(`suggestions[${idx}].reasons[${rIdx}] invalid keys`);
      }
      return {
        label: assertNonEmptyStr(r.label, `suggestions[${idx}].reasons[${rIdx}].label`),
        detail: assertNonEmptyStr(r.detail, `suggestions[${idx}].reasons[${rIdx}].detail`),
        ok: assertBool(r.ok, `suggestions[${idx}].reasons[${rIdx}].ok`),
      };
    });
    return {
      journalLineId: assertUlid(item.journalLineId, `suggestions[${idx}].journalLineId`),
      statementLineId: assertUlid(item.statementLineId, `suggestions[${idx}].statementLineId`),
      score: assertSafeInt(item.score, 0, 100, `suggestions[${idx}].score`),
      reasons,
    };
  });

  if (!Array.isArray(w.conflicts)) protocol('workspace.conflicts must be array');
  const conflicts: ServerMatchConflict[] = w.conflicts.map((item, idx) => {
    if (
      !isRecord(item) ||
      !exactKeys(item, ['journalLineId', 'statementLineId', 'reference', 'ledgerAmountMinor', 'statementAmountMinor'])
    ) {
      protocol(`conflicts[${idx}] invalid keys`);
    }
    return {
      journalLineId: assertUlid(item.journalLineId, `conflicts[${idx}].journalLineId`),
      statementLineId: assertUlid(item.statementLineId, `conflicts[${idx}].statementLineId`),
      reference: assertNonEmptyStr(item.reference, `conflicts[${idx}].reference`),
      ledgerAmountMinor: assertSignedMinor(item.ledgerAmountMinor, `conflicts[${idx}].ledgerAmountMinor`),
      statementAmountMinor: assertSignedMinor(item.statementAmountMinor, `conflicts[${idx}].statementAmountMinor`),
    };
  });

  if (!isRecord(w.summary) || !exactKeys(w.summary, SUMMARY_KEYS)) protocol('workspace.summary invalid keys');
  if (!Array.isArray(w.summary.blockers) || !w.summary.blockers.every((b) => typeof b === 'string')) {
    protocol('workspace.summary.blockers invalid');
  }
  const s = w.summary;
  const summary: ServerReconciliationSummary = {
    statementOpeningMinor: assertNullableSignedMinor(s.statementOpeningMinor, 'summary.statementOpeningMinor'),
    statementClosingMinor: assertNullableSignedMinor(s.statementClosingMinor, 'summary.statementClosingMinor'),
    bookOpeningMinor: assertSignedMinor(s.bookOpeningMinor, 'summary.bookOpeningMinor'),
    bookClosingMinor: assertSignedMinor(s.bookClosingMinor, 'summary.bookClosingMinor'),
    reconciledBalanceMinor: assertSignedMinor(s.reconciledBalanceMinor, 'summary.reconciledBalanceMinor'),
    differenceMinor: assertSignedMinor(s.differenceMinor, 'summary.differenceMinor'),
    autoMatched: assertSafeInt(s.autoMatched, 0, 1_000_000, 'summary.autoMatched'),
    manualMatched: assertSafeInt(s.manualMatched, 0, 1_000_000, 'summary.manualMatched'),
    suggested: assertSafeInt(s.suggested, 0, 1_000_000, 'summary.suggested'),
    statementOnly: assertSafeInt(s.statementOnly, 0, 1_000_000, 'summary.statementOnly'),
    ledgerOnly: assertSafeInt(s.ledgerOnly, 0, 1_000_000, 'summary.ledgerOnly'),
    outstanding: assertSafeInt(s.outstanding, 0, 1_000_000, 'summary.outstanding'),
    ignored: assertSafeInt(s.ignored, 0, 1_000_000, 'summary.ignored'),
    conflicts: assertSafeInt(s.conflicts, 0, 1_000_000, 'summary.conflicts'),
    needsReview: assertSafeInt(s.needsReview, 0, 1_000_000, 'summary.needsReview'),
    blockers: s.blockers as string[],
  };

  if (!Array.isArray(w.changedSinceCompletion)) protocol('workspace.changedSinceCompletion must be array');
  const changedSinceCompletion: ServerChangedSinceCompletion[] = w.changedSinceCompletion.map((item, idx) => {
    if (
      !isRecord(item) ||
      !exactKeys(item, ['journalLineId', 'changeKind', 'businessDate', 'sourceType', 'sourceNumber', 'amountMinor'])
    ) {
      protocol(`changedSinceCompletion[${idx}] invalid keys`);
    }
    if (item.changeKind !== 'ADDED' && item.changeKind !== 'REMOVED') {
      protocol(`changedSinceCompletion[${idx}].changeKind invalid`);
    }
    return {
      journalLineId: assertUlid(item.journalLineId, `changedSinceCompletion[${idx}].journalLineId`),
      changeKind: item.changeKind,
      businessDate: assertDate(item.businessDate, `changedSinceCompletion[${idx}].businessDate`),
      sourceType: assertNonEmptyStr(item.sourceType, `changedSinceCompletion[${idx}].sourceType`),
      sourceNumber: assertNonEmptyStr(item.sourceNumber, `changedSinceCompletion[${idx}].sourceNumber`),
      amountMinor: assertSignedMinor(item.amountMinor, `changedSinceCompletion[${idx}].amountMinor`),
    };
  });

  return {
    data: {
      id: assertUlid(w.id, 'workspace.id'),
      number: assertNonEmptyStr(w.number, 'workspace.number'),
      accountId: assertUlid(w.accountId, 'workspace.accountId'),
      accountName: assertNonEmptyStr(w.accountName, 'workspace.accountName'),
      accountType: w.accountType as ServerMoneyAccountType,
      fromDate: assertDate(w.fromDate, 'workspace.fromDate'),
      toDate: assertDate(w.toDate, 'workspace.toDate'),
      status: w.status as ServerReconciliationStatus,
      note: assertNullableStr(w.note, 'workspace.note'),
      completedAt: assertNullableStr(w.completedAt, 'workspace.completedAt'),
      completedByName: assertNullableStr(w.completedByName, 'workspace.completedByName'),
      reopenedAt: assertNullableStr(w.reopenedAt, 'workspace.reopenedAt'),
      reopenedByName: assertNullableStr(w.reopenedByName, 'workspace.reopenedByName'),
      reopenReason: assertNullableStr(w.reopenReason, 'workspace.reopenReason'),
      version: assertSafeInt(w.version, 1, MAX_VERSION, 'workspace.version'),
      files,
      ledgerRows,
      statementRows,
      suggestions,
      conflicts,
      summary,
      changedSinceCompletion,
    },
  };
}

// --- RBAC Predicates ---

export function canViewReconciliations(perms: ReadonlySet<string>): boolean {
  return perms.has('money.account.manage') || perms.has('cash.account.view') || perms.has('bank.account.view');
}

export function canViewAccountTypeReconciliation(
  perms: ReadonlySet<string>,
  accountType: ServerMoneyAccountType,
): boolean {
  if (perms.has('money.account.manage')) return true;
  if (accountType === 'CASH') return perms.has('cash.account.view');
  if (accountType === 'BANK' || accountType === 'MFS') return perms.has('bank.account.view');
  return false;
}

export function canManageReconciliation(perms: ReadonlySet<string>): boolean {
  return perms.has('money.account.manage');
}

export function canReopenCompletedReconciliation(perms: ReadonlySet<string>): boolean {
  return perms.has('money.account.manage') && perms.has('periods.reopen');
}

// --- Typed API Client ---

function buildListQuery(params: ReconciliationListParams): string {
  const qs = new URLSearchParams();
  if (params.accountId) qs.set('accountId', assertUlid(params.accountId, 'accountId'));
  if (params.status) qs.set('status', params.status);
  if (params.fromDate) qs.set('fromDate', assertDate(params.fromDate, 'fromDate'));
  if (params.toDate) qs.set('toDate', assertDate(params.toDate, 'toDate'));
  if (params.search && params.search.trim()) qs.set('search', params.search.trim());
  if (params.cursor) qs.set('cursor', params.cursor);
  if (params.limit !== undefined) qs.set('limit', String(assertSafeInt(params.limit, 1, 100, 'limit')));
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : '';
}

export function buildStatementFileDownloadPath(reconciliationId: string, fileId: string): `/api/v1/${string}` {
  const recId = assertUlid(reconciliationId, 'reconciliationId');
  const fid = assertUlid(fileId, 'fileId');
  return `/api/v1/money/reconciliations/${recId}/statement/${fid}/file`;
}

export async function listReconciliations(
  accessToken: string,
  params: ReconciliationListParams = {},
  signal?: AbortSignal,
): Promise<ServerReconciliationList> {
  const suffix = buildListQuery(params);
  const envelope = await requestJson(
    { method: 'GET', path: `/api/v1/money/reconciliations${suffix}` as `/api/v1/${string}`, accessToken, signal },
    decodeReconciliationListEnvelope,
  );
  return envelope.data;
}

export async function getReconciliationWorkspace(
  accessToken: string,
  reconciliationId: string,
  signal?: AbortSignal,
): Promise<ServerReconciliationWorkspace> {
  const id = assertUlid(reconciliationId, 'reconciliationId');
  const envelope = await requestJson(
    { method: 'GET', path: `/api/v1/money/reconciliations/${id}` as `/api/v1/${string}`, accessToken, signal },
    decodeReconciliationWorkspaceEnvelope,
  );
  return envelope.data;
}

export async function startReconciliation(
  accessToken: string,
  payload: StartReconciliationPayload,
  operationId: string,
  signal?: AbortSignal,
): Promise<ServerReconciliationWorkspace> {
  assertUlid(payload.accountId, 'accountId');
  assertDate(payload.fromDate, 'fromDate');
  assertDate(payload.toDate, 'toDate');
  const envelope = await requestJson(
    {
      method: 'POST',
      path: '/api/v1/money/reconciliations',
      body: payload,
      accessToken,
      operationId,
      signal,
    },
    decodeReconciliationWorkspaceEnvelope,
  );
  return envelope.data;
}

export async function uploadReconciliationStatement(
  accessToken: string,
  reconciliationId: string,
  payload: UploadStatementPayload,
  signal?: AbortSignal,
): Promise<ServerStatementPreview> {
  const id = assertUlid(reconciliationId, 'reconciliationId');
  const envelope = await requestJson(
    {
      method: 'POST',
      path: `/api/v1/money/reconciliations/${id}/statement` as `/api/v1/${string}`,
      body: payload,
      accessToken,
      signal,
    },
    decodeStatementPreviewEnvelope,
  );
  return envelope.data;
}

export async function confirmReconciliationStatement(
  accessToken: string,
  reconciliationId: string,
  payload: ConfirmStatementPayload,
  operationId?: string,
  signal?: AbortSignal,
): Promise<ServerReconciliationWorkspace> {
  const id = assertUlid(reconciliationId, 'reconciliationId');
  assertUlid(payload.fileId, 'fileId');
  const envelope = await requestJson(
    {
      method: 'POST',
      path: `/api/v1/money/reconciliations/${id}/statement/confirm` as `/api/v1/${string}`,
      body: payload,
      accessToken,
      ...(operationId ? { operationId } : {}),
      signal,
    },
    decodeReconciliationWorkspaceEnvelope,
  );
  return envelope.data;
}

export async function saveReconciliationMatch(
  accessToken: string,
  reconciliationId: string,
  payload: SaveMatchPayload,
  operationId?: string,
  signal?: AbortSignal,
): Promise<ServerReconciliationWorkspace> {
  const id = assertUlid(reconciliationId, 'reconciliationId');
  const envelope = await requestJson(
    {
      method: 'POST',
      path: `/api/v1/money/reconciliations/${id}/matches` as `/api/v1/${string}`,
      body: payload,
      accessToken,
      ...(operationId ? { operationId } : {}),
      signal,
    },
    decodeReconciliationWorkspaceEnvelope,
  );
  return envelope.data;
}

export async function removeReconciliationMatch(
  accessToken: string,
  reconciliationId: string,
  matchId: string,
  signal?: AbortSignal,
): Promise<ServerReconciliationWorkspace> {
  const id = assertUlid(reconciliationId, 'reconciliationId');
  const mid = assertUlid(matchId, 'matchId');
  const envelope = await requestJson(
    {
      method: 'DELETE',
      path: `/api/v1/money/reconciliations/${id}/matches/${mid}` as `/api/v1/${string}`,
      accessToken,
      signal,
    },
    decodeReconciliationWorkspaceEnvelope,
  );
  return envelope.data;
}

export async function completeReconciliation(
  accessToken: string,
  reconciliationId: string,
  payload: CompleteReconciliationPayload,
  operationId?: string,
  signal?: AbortSignal,
): Promise<ServerReconciliationWorkspace> {
  const id = assertUlid(reconciliationId, 'reconciliationId');
  const envelope = await requestJson(
    {
      method: 'POST',
      path: `/api/v1/money/reconciliations/${id}/complete` as `/api/v1/${string}`,
      body: payload,
      accessToken,
      ...(operationId ? { operationId } : {}),
      signal,
    },
    decodeReconciliationWorkspaceEnvelope,
  );
  return envelope.data;
}

export async function reopenReconciliation(
  accessToken: string,
  reconciliationId: string,
  payload: ReopenReconciliationPayload,
  operationId?: string,
  signal?: AbortSignal,
): Promise<ServerReconciliationWorkspace> {
  const id = assertUlid(reconciliationId, 'reconciliationId');
  const envelope = await requestJson(
    {
      method: 'POST',
      path: `/api/v1/money/reconciliations/${id}/reopen` as `/api/v1/${string}`,
      body: payload,
      accessToken,
      ...(operationId ? { operationId } : {}),
      signal,
    },
    decodeReconciliationWorkspaceEnvelope,
  );
  return envelope.data;
}

// --- Phase 7D-2: Binary R2 Statement Download & Pure UI Workspace Helpers ---

const MAX_STATEMENT_DOWNLOAD_BYTES = 5 * 1024 * 1024;
const BASE64_CHUNK_BYTES = 0x8000;

export interface DownloadedStatementFile {
  mimeType: 'text/csv' | 'text/plain' | 'application/pdf';
  bytes: Uint8Array<ArrayBuffer>;
  sha256Hex: string | null;
  fileName: string | null;
}

function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  let candidate: string | null = null;
  const starMatch = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(header);
  if (starMatch?.[1]) {
    try {
      candidate = decodeURIComponent(starMatch[1].replace(/^"(.*)"$/, '$1'));
    } catch {
      candidate = null;
    }
  }
  if (!candidate) {
    const quotedMatch = /filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(header);
    if (quotedMatch?.[1]) {
      candidate = quotedMatch[1].replace(/\\(.)/g, '$1');
    } else {
      const bareMatch = /filename\s*=\s*([^;\s]+)/i.exec(header);
      if (bareMatch?.[1]) {
        candidate = bareMatch[1];
      }
    }
  }
  if (!candidate) return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = candidate.replace(/[\\/\x00-\x1F\x7F]/g, '_').trim();
  return cleaned || null;
}

export async function downloadReconciliationStatementFile(
  accessToken: string,
  reconciliationId: string,
  fileId: string,
  signal?: AbortSignal,
  timeoutMs = 20_000,
): Promise<DownloadedStatementFile> {
  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) {
    protocol('Invalid access token for statement download');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    protocol('Invalid timeout for statement download');
  }
  const path = buildStatementFileDownloadPath(reconciliationId, fileId);
  const origin = globalThis.window?.location?.origin ?? globalThis.location?.origin;
  if (!origin) {
    protocol('No same-origin base URL for statement download');
  }
  const url = new URL(path, origin);
  if (url.origin !== origin) {
    protocol('Statement download origin mismatch');
  }

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal?.aborted) {
    controller.abort();
  } else {
    signal?.addEventListener('abort', onAbort, { once: true });
  }
  const timer = globalThis.setTimeout(onAbort, timeoutMs);

  try {
    let response: Response;
    try {
      response = await fetch(url.toString(), {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
      });
    } catch {
      throw new ApiError('network', 'Could not download statement file');
    }

    if (!response.ok) {
      throw new ApiError('http', `Statement file download failed (HTTP ${response.status})`, {
        status: response.status,
      });
    }

    const contentType = (response.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
    if (!MIME_TYPE_SET.has(contentType)) {
      protocol(`Unsupported statement MIME type: ${contentType || '(empty)'}`);
    }
    const mimeType = contentType as DownloadedStatementFile['mimeType'];

    const rawSha = response.headers.get('x-statement-sha256');
    let sha256Hex: string | null = null;
    if (rawSha !== null) {
      const normalized = rawSha.trim().toLowerCase();
      if (!SHA256_RE.test(normalized)) {
        protocol('Invalid X-Statement-Sha256 response header');
      }
      sha256Hex = normalized;
    }

    let buffer: ArrayBuffer;
    try {
      buffer = await response.arrayBuffer();
    } catch {
      throw new ApiError('network', 'Could not read statement download stream');
    }
    if (controller.signal.aborted) {
      throw new ApiError('network', 'Statement download aborted');
    }

    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_STATEMENT_DOWNLOAD_BYTES) {
      protocol('Downloaded statement file failed size check');
    }

    return {
      mimeType,
      bytes,
      sha256Hex,
      fileName: parseContentDispositionFilename(response.headers.get('content-disposition')),
    };
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, Math.min(offset + BASE64_CHUNK_BYTES, bytes.length));
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(''));
}

export function parseSignedTakaToMinor(raw: string): number | null {
  if (typeof raw !== 'string') return null;
  let text = raw.normalize('NFC').replace(/\u2212/g, '-').trim();
  if (!text) return null;

  let sign = 1;
  const parensMatch = /^\((.+)\)$/.exec(text);
  if (parensMatch?.[1]) {
    sign = -1;
    text = parensMatch[1].trim();
  }
  if (text.startsWith('+')) {
    if (sign < 0) return null;
    text = text.slice(1).trim();
  } else if (text.startsWith('-')) {
    if (sign < 0) return null;
    sign = -1;
    text = text.slice(1).trim();
  }

  const cleaned = text.replace(/[\s,]/g, '');
  if (!/^(?:\d+|\d*\.\d{1,2})$/.test(cleaned)) {
    return null;
  }

  const dotIdx = cleaned.indexOf('.');
  const wholePart = dotIdx >= 0 ? cleaned.slice(0, dotIdx) || '0' : cleaned;
  const fracPart = dotIdx >= 0 ? cleaned.slice(dotIdx + 1).padEnd(2, '0') : '00';
  const absMinor = Number(wholePart) * 100 + Number(fracPart);
  if (!Number.isSafeInteger(absMinor) || absMinor > MAX_AMOUNT_MINOR) {
    return null;
  }
  const signed = sign * absMinor;
  return Object.is(signed, -0) ? 0 : signed;
}

export function formatSignedMinorInput(minor: number | null): string {
  if (minor === null || !Number.isSafeInteger(minor)) return '';
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${sign}${whole}.${frac}`;
}

export function resolveReconciliationSourceRoute(
  row: Pick<ServerReconciliationLedgerRow, 'documentType' | 'documentId' | 'sourceNumber'>,
): { path: string; label: string; labelBn: string } {
  switch (row.documentType) {
    case 'SALE':
      if (row.documentId) {
        return {
          path: `/app/sales?invoice=${encodeURIComponent(row.documentId)}`,
          label: 'Open invoice',
          labelBn: 'চালান খুলুন',
        };
      }
      return { path: '/app/sales', label: 'Open sales', labelBn: 'বিক্রি খুলুন' };
    case 'PURCHASE':
      if (row.documentId) {
        return {
          path: `/app/purchases?purchase=${encodeURIComponent(row.documentId)}`,
          label: 'Open purchase bill',
          labelBn: 'ক্রয় বিল খুলুন',
        };
      }
      return { path: '/app/purchases', label: 'Open purchases', labelBn: 'ক্রয় খুলুন' };
    case 'EXPENSE':
      return {
        path: `/app/expenses?q=${encodeURIComponent(row.sourceNumber)}`,
        label: 'Open expense',
        labelBn: 'খরচ খুলুন',
      };
    case 'WARRANTY_CLAIM':
      if (row.documentId) {
        return {
          path: `/app/warranty?claim=${encodeURIComponent(row.documentId)}`,
          label: 'Open warranty claim',
          labelBn: 'ওয়ারেন্টি খুলুন',
        };
      }
      return { path: '/app/warranty', label: 'Open warranty', labelBn: 'ওয়ারেন্টি খুলুন' };
    case 'CUSTOMER_PAYMENT':
    case 'SUPPLIER_PAYMENT':
      return {
        path: '/app/finance?tab=counter',
        label: 'Open counter payment',
        labelBn: 'কাউন্টার পেমেন্ট খুলুন',
      };
    case 'MONEY_MOVEMENT':
      return {
        path: '/app/finance?tab=movements',
        label: 'Open money transfer',
        labelBn: 'টাকা স্থানান্তর খুলুন',
      };
    case 'CASH_SESSION':
      return {
        path: '/app/finance?tab=cash',
        label: 'Open cash session',
        labelBn: 'ক্যাশ সেশন খুলুন',
      };
    case 'MONEY_ACCOUNT':
      return {
        path: '/app/finance?tab=accounts',
        label: 'Open money account',
        labelBn: 'টাকার হিসাব খুলুন',
      };
    default:
      return {
        path: '/app/daybook',
        label: 'Open daybook',
        labelBn: 'ডে-বুক খুলুন',
      };
  }
}

function escapeSafeCsvCell(raw: string | number | null | undefined): string {
  let str = raw === null || raw === undefined ? '' : String(raw);
  const trimmedSpaces = str.replace(/^[ \u00A0]+/, '');
  if (/^[=+\-@\t\r]/.test(str) || /^[=+\-@\t\r]/.test(trimmedSpaces)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

export function buildReconciliationExportCsv(workspace: ServerReconciliationWorkspace): string {
  const ledgerById = new Map<string, ServerReconciliationLedgerRow>();
  for (const row of workspace.ledgerRows) {
    ledgerById.set(row.journalLineId, row);
  }

  const header = [
    'Line No',
    'Date',
    'Description',
    'Reference',
    'Amount (BDT)',
    'Running Balance (BDT)',
    'Match Status',
    'ERP Source Number',
    'ERP Source Type',
    'Matched Ledger Date',
  ];

  const dataRows = workspace.statementRows.map((stmt) => {
    const matched = stmt.journalLineId ? ledgerById.get(stmt.journalLineId) : undefined;
    return [
      stmt.lineNo,
      stmt.businessDate,
      stmt.description,
      stmt.reference ?? '',
      formatSignedMinorInput(stmt.amountMinor),
      stmt.balanceMinor !== null ? formatSignedMinorInput(stmt.balanceMinor) : '',
      stmt.matchState ?? 'UNREVIEWED',
      matched?.sourceNumber ?? '',
      matched?.sourceType ?? '',
      matched?.businessDate ?? '',
    ];
  });

  return [header, ...dataRows].map((row) => row.map(escapeSafeCsvCell).join(',')).join('\r\n');
}

export function filterEligibleReconciliationAccounts(
  accounts: readonly ServerMoneyAccount[],
  perms: ReadonlySet<string>,
): ServerMoneyAccount[] {
  return accounts.filter(
    (acct) => acct.type !== 'LOAN' && canViewAccountTypeReconciliation(perms, acct.type),
  );
}

