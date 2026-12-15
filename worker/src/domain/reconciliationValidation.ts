import { DomainError } from '../http/envelope.ts';
import { isValidCalendarDate } from './catalogValidation.ts';
import { isUlid } from './ulid.ts';

export type ReconciliationStatus = 'IN_PROGRESS' | 'COMPLETED';
export type StatementParseStatus = 'PARSED' | 'NEEDS_REVIEW' | 'UNREADABLE' | 'CONFIRMED';
export type ReconciliationMatchState =
  | 'AUTO_MATCHED'
  | 'MANUAL_MATCHED'
  | 'OUTSTANDING'
  | 'IGNORED'
  | 'STATEMENT_ONLY'
  | 'LEDGER_ONLY';

export const RECONCILIATION_STATUSES: readonly ReconciliationStatus[] = ['IN_PROGRESS', 'COMPLETED'];
export const STATEMENT_PARSE_STATUSES: readonly StatementParseStatus[] = [
  'PARSED',
  'NEEDS_REVIEW',
  'UNREADABLE',
  'CONFIRMED',
];
export const MATCH_STATES: readonly ReconciliationMatchState[] = [
  'AUTO_MATCHED',
  'MANUAL_MATCHED',
  'OUTSTANDING',
  'IGNORED',
  'STATEMENT_ONLY',
  'LEDGER_ONLY',
];

export const MAX_STATEMENT_LINES = 2000;
export const MAX_STATEMENT_RAW_BYTES = 5 * 1024 * 1024;
export const MAX_RECONCILIATION_AMOUNT_MINOR = 900_000_000_000_000; // safe signed poisha bound
const MAX_VERSION = 2_147_483_646;

const RECON_STATUS_SET = new Set<string>(RECONCILIATION_STATUSES);
const MATCH_STATE_SET = new Set<string>(MATCH_STATES);
const GENERIC_REF_PLACEHOLDERS = new Set(['NONE', 'NULL', 'N/A', 'NA', 'NIL', '-']);

// eslint-disable-next-line no-control-regex
const SINGLE_LINE_CONTROL_CHARS = /[\x00-\x1F\x7F]/;
// eslint-disable-next-line no-control-regex
const MULTILINE_CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

export interface ReconciliationListQuery {
  accountId: string | null;
  status: ReconciliationStatus | 'ALL';
  fromDate: string | null;
  toDate: string | null;
  search: string | null;
  cursor: string | null;
  limit: number;
}

export interface StartReconciliationInput {
  accountId: string;
  fromDate: string;
  toDate: string;
  operationId: string | null;
}

export interface UploadStatementInput {
  fileName: string;
  contentBase64: string;
}

export interface StatementLineDraftInput {
  lineNo: number;
  businessDate: string;
  description: string;
  reference: string | null;
  amountMinor: number;
  balanceMinor: number | null;
  editedByUser: boolean;
}

export interface ConfirmStatementInput {
  fileId: string;
  lines: StatementLineDraftInput[];
  openingBalanceMinor: number | null;
  closingBalanceMinor: number | null;
}

export interface SaveMatchInput {
  statementLineId: string | null;
  journalLineId: string | null;
  state: ReconciliationMatchState;
  note: string | null;
}

export interface CompleteReconciliationInput {
  statementClosingBalanceMinor: number;
  note: string | null;
  version: number;
}

export interface ReopenReconciliationInput {
  reason: string;
  version: number;
}

export interface StatementParseProblem {
  lineNo: number | null;
  code: string;
  message: string;
}

export interface ParsedStatementResult {
  fileName: string;
  mimeType: 'text/csv' | 'text/plain' | 'application/pdf';
  sha256Hex: string;
  byteSize: number;
  bytes: Uint8Array;
  parseStatus: 'PARSED' | 'NEEDS_REVIEW' | 'UNREADABLE';
  fromDate: string | null;
  toDate: string | null;
  openingBalanceMinor: number | null;
  closingBalanceMinor: number | null;
  lines: StatementLineDraftInput[];
  problems: StatementParseProblem[];
}

export interface MatchReasonDto {
  label: string;
  detail: string;
  ok: boolean;
}

export interface MatchSuggestionDto {
  journalLineId: string;
  statementLineId: string;
  score: number;
  reasons: MatchReasonDto[];
}

export interface MatchConflictDto {
  journalLineId: string;
  statementLineId: string;
  reference: string;
  ledgerAmountMinor: number;
  statementAmountMinor: number;
}

export interface ReconciliationSummaryDto {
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

export interface ReconciliationLedgerRowDto {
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
  matchState: ReconciliationMatchState | null;
  statementLineId: string | null;
}

export interface ReconciliationStatementRowDto {
  statementLineId: string;
  lineNo: number;
  businessDate: string;
  description: string;
  reference: string | null;
  amountMinor: number;
  balanceMinor: number | null;
  editedByUser: boolean;
  matchId: string | null;
  matchState: ReconciliationMatchState | null;
  journalLineId: string | null;
}

export interface ReconciliationFileDto {
  fileId: string;
  fileName: string;
  mimeType: string;
  sha256Hex: string;
  parseStatus: StatementParseStatus;
  byteSize: number;
  importedAt: string | null;
  uploadedAt: string;
}

export interface ChangedSinceCompletionDto {
  journalLineId: string;
  changeKind: 'ADDED' | 'REMOVED';
  businessDate: string;
  sourceType: string;
  sourceNumber: string;
  amountMinor: number;
}

export interface ReconciliationWorkspaceDto {
  id: string;
  number: string;
  accountId: string;
  accountName: string;
  accountType: 'CASH' | 'BANK' | 'MFS' | 'LOAN';
  fromDate: string;
  toDate: string;
  status: ReconciliationStatus;
  note: string | null;
  completedAt: string | null;
  completedByName: string | null;
  reopenedAt: string | null;
  reopenedByName: string | null;
  reopenReason: string | null;
  version: number;
  files: ReconciliationFileDto[];
  ledgerRows: ReconciliationLedgerRowDto[];
  statementRows: ReconciliationStatementRowDto[];
  suggestions: MatchSuggestionDto[];
  conflicts: MatchConflictDto[];
  summary: ReconciliationSummaryDto;
  changedSinceCompletion: ChangedSinceCompletionDto[];
}

export interface ReconciliationListRowDto {
  id: string;
  number: string;
  accountId: string;
  accountName: string;
  accountType: 'CASH' | 'BANK' | 'MFS' | 'LOAN';
  fromDate: string;
  toDate: string;
  status: ReconciliationStatus;
  differenceMinor: number | null;
  completedAt: string | null;
  version: number;
}

export interface ReconciliationListDto {
  rows: ReconciliationListRowDto[];
  page: {
    nextCursor: string | null;
    hasMore: boolean;
  };
}

export interface StatementPreviewDto {
  reconciliationId: string;
  fileId: string;
  fileName: string;
  mimeType: string;
  sha256Hex: string;
  byteSize: number;
  parseStatus: StatementParseStatus;
  fromDate: string | null;
  toDate: string | null;
  openingBalanceMinor: number | null;
  closingBalanceMinor: number | null;
  lines: StatementLineDraftInput[];
  problems: StatementParseProblem[];
}

function assertRecord(raw: unknown, label = 'Request body'): Record<string, unknown> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainError('VALIDATION_ERROR', `${label} must be a JSON object`, 400);
  }
  return raw as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unknown field: ${key}`, 400, { field: key });
    }
  }
}

function assertUlidField(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || !isUlid(raw)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a valid ULID`, 400, { field });
  }
  return raw;
}

function assertCalendarDateField(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || !isValidCalendarDate(raw)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a valid YYYY-MM-DD date`, 400, { field });
  }
  return raw;
}

function assertSignedMinor(raw: unknown, field: string, allowZero: boolean): number {
  if (
    typeof raw !== 'number' ||
    !Number.isSafeInteger(raw) ||
    Math.abs(raw) > MAX_RECONCILIATION_AMOUNT_MINOR
  ) {
    throw new DomainError(
      'VALIDATION_ERROR',
      `${field} must be an integer within ±${MAX_RECONCILIATION_AMOUNT_MINOR}`,
      400,
      { field },
    );
  }
  if (!allowZero && raw === 0) {
    throw new DomainError('VALIDATION_ERROR', `${field} cannot be zero`, 400, { field });
  }
  return raw;
}

function assertVersionField(raw: unknown, field = 'version'): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > MAX_VERSION) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a positive safe integer`, 400, { field });
  }
  return raw;
}

function assertSingleLineRequired(raw: unknown, field: string, minLen: number, maxLen: number): string {
  if (typeof raw !== 'string') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a string`, 400, { field });
  }
  const clean = raw.normalize('NFC').trim();
  if (clean.length < minLen || clean.length > maxLen || SINGLE_LINE_CONTROL_CHARS.test(clean)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be ${minLen}..${maxLen} printable characters`, 400, {
      field,
    });
  }
  return clean;
}

function assertOptionalNullableText(
  raw: unknown,
  field: string,
  maxLen: number,
  options: { allowMultiline?: boolean } = {},
): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a string or null`, 400, { field });
  }
  const clean = raw.normalize('NFC').trim();
  if (!clean) return null;
  const pattern = options.allowMultiline ? MULTILINE_CONTROL_CHARS : SINGLE_LINE_CONTROL_CHARS;
  if (clean.length > maxLen || pattern.test(clean)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be at most ${maxLen} printable characters`, 400, {
      field,
    });
  }
  return clean;
}

export function validateReconciliationListQuery(
  rawQuery: Record<string, string | undefined>,
): ReconciliationListQuery {
  let accountId: string | null = null;
  if (rawQuery.accountId !== undefined && rawQuery.accountId !== '') {
    accountId = assertUlidField(rawQuery.accountId, 'accountId');
  }

  let status: ReconciliationStatus | 'ALL' = 'ALL';
  if (rawQuery.status !== undefined && rawQuery.status !== '') {
    if (rawQuery.status !== 'ALL' && !RECON_STATUS_SET.has(rawQuery.status)) {
      throw new DomainError('VALIDATION_ERROR', 'status must be IN_PROGRESS, COMPLETED, or ALL', 400, {
        field: 'status',
      });
    }
    status = rawQuery.status as ReconciliationStatus | 'ALL';
  }

  let fromDate: string | null = null;
  if (rawQuery.fromDate !== undefined && rawQuery.fromDate !== '') {
    fromDate = assertCalendarDateField(rawQuery.fromDate, 'fromDate');
  }
  let toDate: string | null = null;
  if (rawQuery.toDate !== undefined && rawQuery.toDate !== '') {
    toDate = assertCalendarDateField(rawQuery.toDate, 'toDate');
  }
  if (fromDate && toDate && fromDate > toDate) {
    throw new DomainError('VALIDATION_ERROR', 'fromDate cannot be after toDate', 400, { field: 'fromDate' });
  }

  const search = assertOptionalNullableText(rawQuery.search, 'search', 120);

  let cursor: string | null = null;
  if (rawQuery.cursor !== undefined && rawQuery.cursor !== '') {
    const parts = rawQuery.cursor.split('|');
    if (parts.length !== 2 || !isValidCalendarDate(parts[0]) || !isUlid(parts[1])) {
      throw new DomainError('VALIDATION_ERROR', 'Invalid reconciliation pagination cursor', 400, {
        field: 'cursor',
      });
    }
    cursor = rawQuery.cursor;
  }

  let limit = 25;
  if (rawQuery.limit !== undefined && rawQuery.limit !== '') {
    if (!/^\d+$/.test(rawQuery.limit)) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer between 1 and 100', 400, {
        field: 'limit',
      });
    }
    limit = Number.parseInt(rawQuery.limit, 10);
    if (limit < 1 || limit > 100) {
      throw new DomainError('VALIDATION_ERROR', 'limit must be an integer between 1 and 100', 400, {
        field: 'limit',
      });
    }
  }

  return { accountId, status, fromDate, toDate, search, cursor, limit };
}

export function validateStartReconciliationInput(raw: unknown): StartReconciliationInput {
  const obj = assertRecord(raw, 'Start reconciliation payload');
  assertAllowedKeys(obj, ['accountId', 'fromDate', 'toDate', 'operationId']);
  const accountId = assertUlidField(obj.accountId, 'accountId');
  const fromDate = assertCalendarDateField(obj.fromDate, 'fromDate');
  const toDate = assertCalendarDateField(obj.toDate, 'toDate');
  if (fromDate > toDate) {
    throw new DomainError('VALIDATION_ERROR', 'fromDate cannot be after toDate', 400, { field: 'fromDate' });
  }
  let operationId: string | null = null;
  if (obj.operationId !== undefined && obj.operationId !== null) {
    operationId = assertUlidField(obj.operationId, 'operationId');
  }
  return { accountId, fromDate, toDate, operationId };
}

export function validateUploadStatementInput(raw: unknown): UploadStatementInput {
  const obj = assertRecord(raw, 'Upload statement payload');
  assertAllowedKeys(obj, ['fileName', 'contentBase64']);
  const fileName = assertSingleLineRequired(obj.fileName, 'fileName', 1, 200);
  if (fileName.includes('/') || fileName.includes('\\') || fileName.includes('..')) {
    throw new DomainError('VALIDATION_ERROR', 'fileName cannot contain path traversal characters', 400, {
      field: 'fileName',
    });
  }
  if (typeof obj.contentBase64 !== 'string' || obj.contentBase64.trim().length === 0) {
    throw new DomainError('VALIDATION_ERROR', 'contentBase64 must be a non-empty base64 string', 400, {
      field: 'contentBase64',
    });
  }
  if (obj.contentBase64.length > 11_500_000) {
    throw new DomainError('PAYLOAD_TOO_LARGE', 'Statement file payload exceeds maximum size', 413, {
      field: 'contentBase64',
    });
  }
  return { fileName, contentBase64: obj.contentBase64 };
}

export function validateConfirmStatementInput(raw: unknown): ConfirmStatementInput {
  const obj = assertRecord(raw, 'Confirm statement payload');
  assertAllowedKeys(obj, ['fileId', 'lines', 'openingBalanceMinor', 'closingBalanceMinor']);
  const fileId = assertUlidField(obj.fileId, 'fileId');

  if (!Array.isArray(obj.lines)) {
    throw new DomainError('VALIDATION_ERROR', 'lines must be an array', 400, { field: 'lines' });
  }
  if (obj.lines.length > MAX_STATEMENT_LINES) {
    throw new DomainError('VALIDATION_ERROR', `lines cannot exceed ${MAX_STATEMENT_LINES} rows`, 400, {
      field: 'lines',
    });
  }

  const seenLineNos = new Set<number>();
  const lines: StatementLineDraftInput[] = obj.lines.map((entry, idx) => {
    const row = assertRecord(entry, `lines[${idx}]`);
    assertAllowedKeys(row, [
      'lineNo',
      'businessDate',
      'description',
      'reference',
      'amountMinor',
      'balanceMinor',
      'editedByUser',
    ]);
    if (typeof row.lineNo !== 'number' || !Number.isSafeInteger(row.lineNo) || row.lineNo < 1 || row.lineNo > 1_000_000) {
      throw new DomainError('VALIDATION_ERROR', `lines[${idx}].lineNo must be a positive integer`, 400, {
        field: `lines[${idx}].lineNo`,
      });
    }
    if (seenLineNos.has(row.lineNo)) {
      throw new DomainError('VALIDATION_ERROR', `Duplicate statement lineNo: ${row.lineNo}`, 400, {
        field: `lines[${idx}].lineNo`,
      });
    }
    seenLineNos.add(row.lineNo);

    const businessDate = assertCalendarDateField(row.businessDate, `lines[${idx}].businessDate`);

    if (typeof row.description !== 'string') {
      throw new DomainError('VALIDATION_ERROR', `lines[${idx}].description must be a string`, 400, {
        field: `lines[${idx}].description`,
      });
    }
    const description = row.description.normalize('NFC').trim();
    if (description.length > 300 || SINGLE_LINE_CONTROL_CHARS.test(description)) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `lines[${idx}].description must be at most 300 printable characters`,
        400,
        { field: `lines[${idx}].description` },
      );
    }

    const reference = assertOptionalNullableText(row.reference, `lines[${idx}].reference`, 64);
    const amountMinor = assertSignedMinor(row.amountMinor, `lines[${idx}].amountMinor`, false);

    let balanceMinor: number | null = null;
    if (row.balanceMinor !== undefined && row.balanceMinor !== null) {
      balanceMinor = assertSignedMinor(row.balanceMinor, `lines[${idx}].balanceMinor`, true);
    }

    let editedByUser = false;
    if (row.editedByUser !== undefined) {
      if (typeof row.editedByUser !== 'boolean') {
        throw new DomainError('VALIDATION_ERROR', `lines[${idx}].editedByUser must be boolean`, 400, {
          field: `lines[${idx}].editedByUser`,
        });
      }
      editedByUser = row.editedByUser;
    }

    return { lineNo: row.lineNo, businessDate, description, reference, amountMinor, balanceMinor, editedByUser };
  });

  let openingBalanceMinor: number | null = null;
  if (obj.openingBalanceMinor !== undefined && obj.openingBalanceMinor !== null) {
    openingBalanceMinor = assertSignedMinor(obj.openingBalanceMinor, 'openingBalanceMinor', true);
  }
  let closingBalanceMinor: number | null = null;
  if (obj.closingBalanceMinor !== undefined && obj.closingBalanceMinor !== null) {
    closingBalanceMinor = assertSignedMinor(obj.closingBalanceMinor, 'closingBalanceMinor', true);
  }

  return { fileId, lines, openingBalanceMinor, closingBalanceMinor };
}

export function validateSaveMatchInput(raw: unknown): SaveMatchInput {
  const obj = assertRecord(raw, 'Save match payload');
  assertAllowedKeys(obj, ['statementLineId', 'journalLineId', 'state', 'note']);

  let statementLineId: string | null = null;
  if (obj.statementLineId !== undefined && obj.statementLineId !== null) {
    statementLineId = assertUlidField(obj.statementLineId, 'statementLineId');
  }
  let journalLineId: string | null = null;
  if (obj.journalLineId !== undefined && obj.journalLineId !== null) {
    journalLineId = assertUlidField(obj.journalLineId, 'journalLineId');
  }

  if (typeof obj.state !== 'string' || !MATCH_STATE_SET.has(obj.state)) {
    throw new DomainError('VALIDATION_ERROR', 'state is invalid', 400, { field: 'state' });
  }
  const state = obj.state as ReconciliationMatchState;

  if (statementLineId === null && journalLineId === null) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'At least one of statementLineId or journalLineId is required',
      400,
      { field: 'statementLineId' },
    );
  }

  if (state === 'AUTO_MATCHED' || state === 'MANUAL_MATCHED') {
    if (!statementLineId || !journalLineId) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `${state} requires both statementLineId and journalLineId`,
        400,
        { field: 'state' },
      );
    }
  } else if (state === 'OUTSTANDING' || state === 'LEDGER_ONLY') {
    if (!journalLineId || statementLineId !== null) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `${state} requires journalLineId and statementLineId: null`,
        400,
        { field: 'state' },
      );
    }
  } else if (state === 'IGNORED' || state === 'STATEMENT_ONLY') {
    if (!statementLineId || journalLineId !== null) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `${state} requires statementLineId and journalLineId: null`,
        400,
        { field: 'state' },
      );
    }
  }

  const note = assertOptionalNullableText(obj.note, 'note', 300, { allowMultiline: true });
  return { statementLineId, journalLineId, state, note };
}

export function validateCompleteReconciliationInput(raw: unknown): CompleteReconciliationInput {
  const obj = assertRecord(raw, 'Complete reconciliation payload');
  assertAllowedKeys(obj, ['statementClosingBalanceMinor', 'note', 'version']);
  const statementClosingBalanceMinor = assertSignedMinor(
    obj.statementClosingBalanceMinor,
    'statementClosingBalanceMinor',
    true,
  );
  const note = assertOptionalNullableText(obj.note, 'note', 300, { allowMultiline: true });
  const version = assertVersionField(obj.version, 'version');
  return { statementClosingBalanceMinor, note, version };
}

export function validateReopenReconciliationInput(raw: unknown): ReopenReconciliationInput {
  const obj = assertRecord(raw, 'Reopen reconciliation payload');
  assertAllowedKeys(obj, ['reason', 'version']);
  const reason = assertSingleLineRequired(obj.reason, 'reason', 1, 300);
  const version = assertVersionField(obj.version, 'version');
  return { reason, version };
}

// ---------------------------------------------------------------------------
// File Format Verification & RFC-4180 CSV / Honest PDF Statement Parsing
// ---------------------------------------------------------------------------

function decodeBase64Strict(contentBase64: string): Uint8Array {
  const normalized = contentBase64.replace(/\s+/g, '');
  if (
    !normalized ||
    normalized.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)
  ) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid base64 encoding for statement file', 400, {
      field: 'contentBase64',
    });
  }
  const pad = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0;
  const decodedLen = (normalized.length / 4) * 3 - pad;
  if (decodedLen <= 0) {
    throw new DomainError('VALIDATION_ERROR', 'Statement file cannot be empty', 400, {
      field: 'contentBase64',
    });
  }
  if (decodedLen > MAX_STATEMENT_RAW_BYTES) {
    throw new DomainError('PAYLOAD_TOO_LARGE', 'Decoded statement file exceeds 5 MB limit', 413, {
      field: 'contentBase64',
    });
  }
  let binary: string;
  try {
    binary = atob(normalized);
  } catch {
    throw new DomainError('VALIDATION_ERROR', 'Invalid base64 encoding for statement file', 400, {
      field: 'contentBase64',
    });
  }
  if (binary.length === 0) {
    throw new DomainError('VALIDATION_ERROR', 'Statement file cannot be empty', 400, {
      field: 'contentBase64',
    });
  }
  if (binary.length > MAX_STATEMENT_RAW_BYTES) {
    throw new DomainError('PAYLOAD_TOO_LARGE', 'Decoded statement file exceeds 5 MB limit', 413, {
      field: 'contentBase64',
    });
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = new Uint8Array(bytes).buffer;
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function startsWithMagic(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // %PDF-
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47] as const;
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;
const GIF_MAGIC = [0x47, 0x49, 0x46, 0x38] as const;
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;
const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46] as const;
const MZ_MAGIC = [0x4d, 0x5a] as const;

const MONTHS_MAP: Record<string, string> = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  oct: '10',
  nov: '11',
  dec: '12',
};

function parseStatementDate(raw: string): string | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) {
    return isValidCalendarDate(cleaned) ? cleaned : null;
  }

  const slashMatch = cleaned.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (slashMatch) {
    const day = slashMatch[1].padStart(2, '0');
    const month = slashMatch[2].padStart(2, '0');
    const iso = `${slashMatch[3]}-${month}-${day}`;
    return isValidCalendarDate(iso) ? iso : null;
  }

  const wordMatch = cleaned.match(/^(\d{1,2})[\s-]+([A-Za-z]{3})[\s-]+(\d{4})$/);
  if (wordMatch) {
    const day = wordMatch[1].padStart(2, '0');
    const month = MONTHS_MAP[wordMatch[2].toLowerCase()];
    if (!month) return null;
    const iso = `${wordMatch[3]}-${month}-${day}`;
    return isValidCalendarDate(iso) ? iso : null;
  }

  return null;
}

/**
 * Parses money strings such as `1,250.50`, `(500.00)`, `-400`, `৳25,000` into integer poisha
 * without floating-point rounding drift.
 */
function parseCurrencyToMinor(raw: string): number | null {
  let s = raw.trim();
  if (!s) return null;

  let negative = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    negative = true;
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/\u2212/g, '-');
  s = s.replace(/^[+\-৳$€£]|bdt|tk/gi, (m) => {
    if (m === '-') {
      negative = !negative;
    }
    return '';
  });
  s = s.replace(/[,\s৳]/g, '');
  if (s.startsWith('-')) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }
  if (!/^\d+(?:\.\d{1,2})?$/.test(s)) return null;

  const [wholeStr, fracStr = ''] = s.split('.');
  const paddedFrac = fracStr.padEnd(2, '0');
  const combined = BigInt(wholeStr) * 100n + BigInt(paddedFrac);
  const signed = negative ? -combined : combined;
  if (signed > BigInt(MAX_RECONCILIATION_AMOUNT_MINOR) || signed < -BigInt(MAX_RECONCILIATION_AMOUNT_MINOR)) {
    return null;
  }
  const num = Number(signed);
  return Object.is(num, -0) ? 0 : num;
}

const MAX_CSV_PARSED_ROWS = MAX_STATEMENT_LINES + 50;

function sanitizeCsvSingleLineText(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/[\r\n\t]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F]/g, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function parseCsvRows(text: string, maxRows = MAX_CSV_PARSED_ROWS): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let truncated = false;

  const flushRow = (): boolean => {
    const current = row;
    row = [];
    if (current.some((cell) => cell.trim().length > 0)) {
      rows.push(current);
      if (rows.length >= maxRows) {
        return true;
      }
    }
    return false;
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      if (flushRow()) {
        for (let k = i + 1; k < text.length; k += 1) {
          const rest = text[k];
          if (rest !== '\n' && rest !== '\r' && rest !== ' ' && rest !== '\t' && rest !== ',') {
            truncated = true;
            break;
          }
        }
        break;
      }
    } else {
      field += ch;
    }
  }
  if (!truncated && (field.length > 0 || row.length > 0)) {
    row.push(field);
    flushRow();
  }
  return { rows, truncated };
}

function normalizeHeader(raw: string): string {
  return raw
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/[\s/_-]+/g, ' ');
}

export async function inspectAndParseStatementFile(
  fileName: string,
  contentBase64: string,
): Promise<ParsedStatementResult> {
  const bytes = decodeBase64Strict(contentBase64);
  const sha256Hex = await computeSha256Hex(bytes);
  const lowerName = fileName.toLowerCase();
  const isPdfExt = lowerName.endsWith('.pdf');
  const isPdfMagic = startsWithMagic(bytes, PDF_MAGIC);

  if (isPdfMagic) {
    return {
      fileName,
      mimeType: 'application/pdf',
      sha256Hex,
      byteSize: bytes.length,
      bytes,
      parseStatus: 'UNREADABLE',
      fromDate: null,
      toDate: null,
      openingBalanceMinor: null,
      closingBalanceMinor: null,
      lines: [],
      problems: [
        {
          lineNo: null,
          code: 'PDF_EXTRACTION_UNSUPPORTED',
          message:
            'Automatic PDF statement extraction is not enabled; view the stored PDF attachment and enter or upload CSV statement lines before confirming.',
        },
      ],
    };
  }

  if (isPdfExt) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'Statement file uses .pdf extension but lacks a valid %PDF- signature',
      400,
      { field: 'contentBase64', code: 'INVALID_PDF_SIGNATURE' },
    );
  }

  if (
    startsWithMagic(bytes, PNG_MAGIC) ||
    startsWithMagic(bytes, JPEG_MAGIC) ||
    startsWithMagic(bytes, GIF_MAGIC) ||
    startsWithMagic(bytes, ZIP_MAGIC) ||
    startsWithMagic(bytes, ELF_MAGIC) ||
    startsWithMagic(bytes, MZ_MAGIC) ||
    bytes.includes(0)
  ) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'Unsupported binary file format; upload UTF-8 CSV/text or a PDF statement',
      400,
      { field: 'contentBase64', code: 'UNSUPPORTED_FILE_FORMAT' },
    );
  }

  const extAllowed = lowerName.endsWith('.csv') || lowerName.endsWith('.txt');
  if (!extAllowed) {
    throw new DomainError(
      'VALIDATION_ERROR',
      'Statement file extension must be .csv, .txt, or .pdf',
      400,
      { field: 'fileName', code: 'UNSUPPORTED_FILE_FORMAT' },
    );
  }

  let decodedText: string;
  try {
    decodedText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw new DomainError('VALIDATION_ERROR', 'Statement CSV/text must be valid UTF-8', 400, {
      field: 'contentBase64',
      code: 'INVALID_UTF8',
    });
  }

  const mimeType: 'text/csv' | 'text/plain' = lowerName.endsWith('.txt') ? 'text/plain' : 'text/csv';
  const cleanedText = decodedText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const { rows: csvRows, truncated: csvTruncated } = parseCsvRows(cleanedText);

  if (csvRows.length < 2) {
    return {
      fileName,
      mimeType,
      sha256Hex,
      byteSize: bytes.length,
      bytes,
      parseStatus: 'UNREADABLE',
      fromDate: null,
      toDate: null,
      openingBalanceMinor: null,
      closingBalanceMinor: null,
      lines: [],
      problems: [
        {
          lineNo: null,
          code: 'EMPTY_STATEMENT',
          message: 'CSV file must contain a header row and at least one transaction row.',
        },
      ],
    };
  }

  const headers = csvRows[0].map(normalizeHeader);
  const findCol = (aliases: readonly string[]): number => headers.findIndex((h) => aliases.includes(h));

  const dateCol = findCol(['date', 'txn date', 'transaction date', 'value date', 'posting date', 'business date', 'তারিখ']);
  const descCol = findCol(['description', 'particulars', 'narration', 'details', 'remarks', 'বিবরণ']);
  const refCol = findCol(['reference', 'ref', 'trxid', 'trx id', 'transaction id', 'cheque no', 'cheque', 'রেফারেন্স']);
  const creditCol = findCol(['credit', 'deposit', 'money in', 'cr', 'in', 'জমা']);
  const debitCol = findCol(['debit', 'withdrawal', 'money out', 'dr', 'out', 'খরচ']);
  const amountCol = findCol(['amount', 'net amount', 'টাকা']);
  const dirCol = findCol(['direction', 'type', 'dr cr', 'ধরন']);
  const balanceCol = findCol(['balance', 'running balance', 'closing balance', 'জের']);

  if (dateCol < 0 || (amountCol < 0 && creditCol < 0 && debitCol < 0)) {
    return {
      fileName,
      mimeType,
      sha256Hex,
      byteSize: bytes.length,
      bytes,
      parseStatus: 'UNREADABLE',
      fromDate: null,
      toDate: null,
      openingBalanceMinor: null,
      closingBalanceMinor: null,
      lines: [],
      problems: [
        {
          lineNo: null,
          code: 'MISSING_REQUIRED_COLUMNS',
          message: 'Could not find required Date and Amount (or Debit/Credit) header columns in CSV.',
        },
      ],
    };
  }

  const lines: StatementLineDraftInput[] = [];
  const problems: StatementParseProblem[] = [];

  for (let rIdx = 1; rIdx < csvRows.length; rIdx += 1) {
    if (lines.length >= MAX_STATEMENT_LINES) {
      problems.push({
        lineNo: rIdx,
        code: 'TOO_MANY_ROWS',
        message: `Maximum ${MAX_STATEMENT_LINES} statement lines supported; remaining rows omitted.`,
      });
      break;
    }

    const cols = csvRows[rIdx];
    const lineNo = rIdx;
    const rawDate = cols[dateCol] ?? '';
    const businessDate = parseStatementDate(rawDate);
    if (!businessDate) {
      problems.push({
        lineNo,
        code: 'INVALID_DATE',
        message: `Row ${lineNo}: invalid date "${sanitizeCsvSingleLineText(rawDate).slice(0, 64)}"`,
      });
      continue;
    }

    const rawDesc = descCol >= 0 ? sanitizeCsvSingleLineText(cols[descCol] ?? '') : '';
    if (rawDesc.length > 300) {
      problems.push({
        lineNo,
        code: 'DESCRIPTION_TOO_LONG',
        message: `Row ${lineNo}: description exceeds 300 characters`,
      });
      continue;
    }
    const rawRef = refCol >= 0 ? sanitizeCsvSingleLineText(cols[refCol] ?? '') : '';
    const reference = rawRef.length > 0 ? rawRef.slice(0, 64) : null;
    const description = rawDesc || reference || `Line ${lineNo}`;

    let amountMinor: number | null = null;
    if (creditCol >= 0 || debitCol >= 0) {
      const crRaw = creditCol >= 0 ? (cols[creditCol] ?? '').trim() : '';
      const drRaw = debitCol >= 0 ? (cols[debitCol] ?? '').trim() : '';
      const crVal = crRaw ? parseCurrencyToMinor(crRaw) : 0;
      const drParsed = drRaw ? parseCurrencyToMinor(drRaw) : 0;
      if ((crRaw && (crVal === null || crVal < 0)) || (drRaw && drParsed === null)) {
        problems.push({
          lineNo,
          code: 'INVALID_AMOUNT',
          message: `Row ${lineNo}: invalid debit/credit amount`,
        });
        continue;
      }
      const drVal = Math.abs(drParsed ?? 0);
      if ((crVal ?? 0) > 0 && drVal > 0) {
        problems.push({
          lineNo,
          code: 'AMBIGUOUS_DEBIT_CREDIT',
          message: `Row ${lineNo}: both debit and credit values are populated`,
        });
        continue;
      }
      const computed = (crVal ?? 0) > 0 ? (crVal as number) : -drVal;
      if (computed === 0) {
        problems.push({
          lineNo,
          code: 'ZERO_AMOUNT',
          message: `Row ${lineNo}: transaction amount cannot be zero`,
        });
        continue;
      }
      amountMinor = computed;
    } else if (amountCol >= 0) {
      const amtRaw = (cols[amountCol] ?? '').trim();
      const parsedAmt = parseCurrencyToMinor(amtRaw);
      if (parsedAmt === null || parsedAmt === 0) {
        problems.push({
          lineNo,
          code: parsedAmt === 0 ? 'ZERO_AMOUNT' : 'INVALID_AMOUNT',
          message: `Row ${lineNo}: invalid or zero amount "${sanitizeCsvSingleLineText(amtRaw).slice(0, 64)}"`,
        });
        continue;
      }
      if (dirCol >= 0) {
        const dirVal = sanitizeCsvSingleLineText(cols[dirCol] ?? '').toUpperCase();
        if (dirVal === 'CR' || dirVal === 'CREDIT' || dirVal === 'IN') {
          amountMinor = Math.abs(parsedAmt);
        } else if (dirVal === 'DR' || dirVal === 'DEBIT' || dirVal === 'OUT') {
          amountMinor = -Math.abs(parsedAmt);
        } else if (dirVal) {
          problems.push({
            lineNo,
            code: 'INVALID_DIRECTION',
            message: `Row ${lineNo}: unknown direction "${dirVal.slice(0, 32)}"`,
          });
          continue;
        } else {
          amountMinor = parsedAmt;
        }
      } else {
        amountMinor = parsedAmt;
      }
    }

    if (amountMinor === null || amountMinor === 0) {
      continue;
    }

    let balanceMinor: number | null = null;
    if (balanceCol >= 0) {
      const balRaw = (cols[balanceCol] ?? '').trim();
      if (balRaw) {
        const parsedBal = parseCurrencyToMinor(balRaw);
        if (parsedBal === null) {
          problems.push({
            lineNo,
            code: 'INVALID_BALANCE',
            message: `Row ${lineNo}: invalid running balance "${sanitizeCsvSingleLineText(balRaw).slice(0, 64)}"`,
          });
          continue;
        }
        balanceMinor = parsedBal;
      }
    }

    lines.push({
      lineNo,
      businessDate,
      description,
      reference,
      amountMinor,
      balanceMinor,
      editedByUser: false,
    });
  }

  if (csvTruncated && !problems.some((p) => p.code === 'TOO_MANY_ROWS')) {
    problems.push({
      lineNo: csvRows.length,
      code: 'TOO_MANY_ROWS',
      message: `Maximum ${MAX_STATEMENT_LINES} statement lines supported; remaining rows omitted.`,
    });
  }

  let parseStatus: 'PARSED' | 'NEEDS_REVIEW' | 'UNREADABLE';
  if (lines.length === 0) {
    parseStatus = 'UNREADABLE';
  } else if (problems.length > 0) {
    parseStatus = 'NEEDS_REVIEW';
  } else {
    parseStatus = 'PARSED';
  }

  let fromDate: string | null = null;
  let toDate: string | null = null;
  for (const l of lines) {
    if (!fromDate || l.businessDate < fromDate) fromDate = l.businessDate;
    if (!toDate || l.businessDate > toDate) toDate = l.businessDate;
  }

  let openingBalanceMinor: number | null = null;
  let closingBalanceMinor: number | null = null;
  if (lines.length > 0 && problems.length === 0) {
    const first = lines[0];
    const last = lines[lines.length - 1];
    if (first.balanceMinor !== null) {
      openingBalanceMinor = first.balanceMinor - first.amountMinor;
    }
    if (last.balanceMinor !== null) {
      closingBalanceMinor = last.balanceMinor;
    }
  }

  return {
    fileName,
    mimeType,
    sha256Hex,
    byteSize: bytes.length,
    bytes,
    parseStatus,
    fromDate,
    toDate,
    openingBalanceMinor,
    closingBalanceMinor,
    lines,
    problems,
  };
}

// ---------------------------------------------------------------------------
// Deterministic Matching Suggestions, Ambiguity Filter & Balance Summary
// ---------------------------------------------------------------------------

function normalizeRefForMatch(raw: string | null): string {
  if (!raw) return '';
  const cleaned = raw.trim().toUpperCase();
  if (!cleaned || GENERIC_REF_PLACEHOLDERS.has(cleaned)) return '';
  const compact = cleaned.replace(/[\s_-]+/g, '');
  return compact.length >= 4 ? compact : '';
}

function isoDateDiffDays(a: string, b: string): number {
  const ta = Date.parse(`${a}T00:00:00.000Z`);
  const tb = Date.parse(`${b}T00:00:00.000Z`);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return 999;
  return Math.round(Math.abs(ta - tb) / 86_400_000);
}

function descriptionTokens(raw: string): Set<string> {
  const parts = raw
    .normalize('NFC')
    .toLowerCase()
    .split(/[^a-z0-9\u0980-\u09FF]+/u)
    .filter((tok) => tok.length >= 3);
  return new Set(parts);
}

export function computeMatchSuggestionsAndConflicts(
  ledgerRows: readonly ReconciliationLedgerRowDto[],
  statementRows: readonly ReconciliationStatementRowDto[],
): { suggestions: MatchSuggestionDto[]; conflicts: MatchConflictDto[] } {
  const unmatchedLedger = ledgerRows.filter((l) => l.matchId === null);
  const unmatchedStmt = statementRows.filter((s) => s.matchId === null);

  const suggestions: MatchSuggestionDto[] = [];
  const conflicts: MatchConflictDto[] = [];

  for (const stmt of unmatchedStmt) {
    const stmtRef = normalizeRefForMatch(stmt.reference);
    const stmtTokens = descriptionTokens(stmt.description);
    const stmtCandidates: MatchSuggestionDto[] = [];

    for (const ledger of unmatchedLedger) {
      const ledgerRefs = [
        normalizeRefForMatch(ledger.reference),
        normalizeRefForMatch(ledger.sourceNumber),
      ].filter(Boolean);

      const exactRef = stmtRef !== '' && ledgerRefs.some((r) => r === stmtRef);
      const partialRef =
        !exactRef &&
        stmtRef !== '' &&
        ledgerRefs.some((r) => r.includes(stmtRef) || stmtRef.includes(r));

      // Conflict: shared strong reference with unequal amount
      if ((exactRef || partialRef) && ledger.amountMinor !== stmt.amountMinor) {
        conflicts.push({
          journalLineId: ledger.journalLineId,
          statementLineId: stmt.statementLineId,
          reference: stmt.reference ?? ledger.reference ?? ledger.sourceNumber,
          ledgerAmountMinor: ledger.amountMinor,
          statementAmountMinor: stmt.amountMinor,
        });
      }

      const sameDirection = Math.sign(ledger.amountMinor) === Math.sign(stmt.amountMinor);
      if (!sameDirection) continue;

      const reasons: MatchReasonDto[] = [];
      let score = 0;

      const absDiff = Math.abs(ledger.amountMinor - stmt.amountMinor);
      if (absDiff === 0) {
        score += 50;
        reasons.push({ label: 'Exact amount', detail: 'Signed amounts match identically', ok: true });
      } else if (absDiff <= 50_000 && absDiff <= Math.floor(Math.abs(stmt.amountMinor) * 0.1)) {
        score += 15;
        reasons.push({ label: 'Near amount', detail: `Differs by ${absDiff} poisha`, ok: false });
      }

      if (exactRef) {
        score += 30;
        reasons.push({ label: 'Reference', detail: `Matched ref "${stmt.reference ?? ''}"`, ok: true });
      } else if (partialRef) {
        score += 22;
        reasons.push({ label: 'Partial reference', detail: `Substring ref match`, ok: true });
      }

      const days = isoDateDiffDays(ledger.businessDate, stmt.businessDate);
      if (days === 0) {
        score += 20;
        reasons.push({ label: 'Same date', detail: stmt.businessDate, ok: true });
      } else if (days <= 3) {
        score += 14;
        reasons.push({ label: 'Close date', detail: `${days} day(s) apart`, ok: true });
      } else if (days <= 7) {
        score += 6;
        reasons.push({ label: 'Within week', detail: `${days} days apart`, ok: true });
      }

      const ledgerTokens = descriptionTokens(`${ledger.description} ${ledger.sourceNumber}`);
      let overlap = 0;
      for (const tok of stmtTokens) {
        if (ledgerTokens.has(tok)) overlap += 1;
      }
      if (overlap > 0) {
        const tokenPts = Math.min(10, overlap * 5);
        score += tokenPts;
        reasons.push({ label: 'Description', detail: `${overlap} shared keyword(s)`, ok: true });
      }

      const finalScore = Math.min(100, score);
      if (finalScore >= 45) {
        stmtCandidates.push({
          journalLineId: ledger.journalLineId,
          statementLineId: stmt.statementLineId,
          score: finalScore,
          reasons,
        });
      }
    }

    stmtCandidates.sort(
      (a, b) =>
        b.score - a.score ||
        a.journalLineId.localeCompare(b.journalLineId),
    );
    suggestions.push(...stmtCandidates.slice(0, 3));
  }

  suggestions.sort(
    (a, b) =>
      b.score - a.score ||
      a.statementLineId.localeCompare(b.statementLineId) ||
      a.journalLineId.localeCompare(b.journalLineId),
  );
  conflicts.sort(
    (a, b) =>
      a.statementLineId.localeCompare(b.statementLineId) ||
      a.journalLineId.localeCompare(b.journalLineId),
  );

  return { suggestions, conflicts };
}

export function selectUnambiguousAutoMatches(
  ledgerRows: readonly ReconciliationLedgerRowDto[],
  statementRows: readonly ReconciliationStatementRowDto[],
  suggestions: readonly MatchSuggestionDto[],
): Array<{ statementLineId: string; journalLineId: string }> {
  const ledgerById = new Map(ledgerRows.map((l) => [l.journalLineId, l]));
  const stmtById = new Map(statementRows.map((s) => [s.statementLineId, s]));

  const strongExact = suggestions.filter((s) => {
    const ledger = ledgerById.get(s.journalLineId);
    const stmt = stmtById.get(s.statementLineId);
    return (
      Boolean(ledger && stmt) &&
      ledger?.amountMinor === stmt?.amountMinor &&
      s.score >= 70
    );
  });

  const stmtCandidateCount = new Map<string, number>();
  const ledgerCandidateCount = new Map<string, number>();
  for (const s of strongExact) {
    stmtCandidateCount.set(s.statementLineId, (stmtCandidateCount.get(s.statementLineId) ?? 0) + 1);
    ledgerCandidateCount.set(s.journalLineId, (ledgerCandidateCount.get(s.journalLineId) ?? 0) + 1);
  }

  const chosen: Array<{ statementLineId: string; journalLineId: string }> = [];
  const usedStmt = new Set<string>();
  const usedLedger = new Set<string>();

  for (const s of strongExact) {
    if (s.score < 85) continue;
    if ((stmtCandidateCount.get(s.statementLineId) ?? 0) !== 1) continue;
    if ((ledgerCandidateCount.get(s.journalLineId) ?? 0) !== 1) continue;
    if (usedStmt.has(s.statementLineId) || usedLedger.has(s.journalLineId)) continue;
    usedStmt.add(s.statementLineId);
    usedLedger.add(s.journalLineId);
    chosen.push({ statementLineId: s.statementLineId, journalLineId: s.journalLineId });
  }

  return chosen;
}

export function computeReconciliationSummary(input: {
  statementOpeningMinor: number | null;
  statementClosingMinor: number | null;
  bookOpeningMinor: number;
  bookClosingMinor: number;
  ledgerRows: readonly ReconciliationLedgerRowDto[];
  statementRows: readonly ReconciliationStatementRowDto[];
  suggestions: readonly MatchSuggestionDto[];
  conflicts: readonly MatchConflictDto[];
  hasConfirmedStatement: boolean;
  statementClosingOverride?: number | null;
}): ReconciliationSummaryDto {
  const effectiveStatementClosing =
    input.statementClosingOverride !== undefined ? input.statementClosingOverride : input.statementClosingMinor;

  let matchedLedgerSum = 0;
  let outstanding = 0;
  let ledgerOnly = 0;
  let unhandledLedger = 0;

  for (const row of input.ledgerRows) {
    if (row.matchState === 'AUTO_MATCHED' || row.matchState === 'MANUAL_MATCHED') {
      matchedLedgerSum += row.amountMinor;
    } else if (row.matchState === 'OUTSTANDING') {
      outstanding += 1;
    } else if (row.matchState === 'LEDGER_ONLY') {
      ledgerOnly += 1;
    } else {
      unhandledLedger += 1;
    }
  }

  let autoMatched = 0;
  let manualMatched = 0;
  let statementOnly = 0;
  let ignored = 0;
  let needsReview = 0;

  for (const row of input.statementRows) {
    if (row.matchState === 'AUTO_MATCHED') {
      autoMatched += 1;
    } else if (row.matchState === 'MANUAL_MATCHED') {
      manualMatched += 1;
    } else if (row.matchState === 'STATEMENT_ONLY') {
      statementOnly += 1;
    } else if (row.matchState === 'IGNORED') {
      ignored += 1;
    } else {
      needsReview += 1;
    }
  }

  const reconciledBalanceMinor = input.bookOpeningMinor + matchedLedgerSum;
  const differenceMinor =
    effectiveStatementClosing !== null ? effectiveStatementClosing - reconciledBalanceMinor : 0;

  const blockers: string[] = [];
  if (!input.hasConfirmedStatement || effectiveStatementClosing === null) {
    blockers.push('Confirm a statement file and closing balance before completing.');
  }
  if (needsReview > 0) {
    blockers.push(`${needsReview} statement row(s) are still unmatched or unreviewed.`);
  }
  if (statementOnly > 0) {
    blockers.push(`${statementOnly} statement-only row(s) must be recorded in ERP and matched, or marked Ignored.`);
  }
  if (ledgerOnly > 0) {
    blockers.push(`${ledgerOnly} ledger-only row(s) must be matched, corrected, or marked Outstanding.`);
  }
  if (unhandledLedger > 0) {
    blockers.push(`${unhandledLedger} in-period ledger row(s) must be matched or marked Outstanding.`);
  }
  if (input.conflicts.length > 0) {
    blockers.push(`${input.conflicts.length} reference-amount conflict(s) must be resolved.`);
  }
  if (effectiveStatementClosing !== null && differenceMinor !== 0) {
    blockers.push(
      `Statement closing balance differs from reconciled ERP balance by ${differenceMinor} poisha.`,
    );
  }

  return {
    statementOpeningMinor: input.statementOpeningMinor,
    statementClosingMinor: effectiveStatementClosing,
    bookOpeningMinor: input.bookOpeningMinor,
    bookClosingMinor: input.bookClosingMinor,
    reconciledBalanceMinor,
    differenceMinor,
    autoMatched,
    manualMatched,
    suggested: input.suggestions.length,
    statementOnly,
    ledgerOnly,
    outstanding,
    ignored,
    conflicts: input.conflicts.length,
    needsReview,
    blockers,
  };
}
