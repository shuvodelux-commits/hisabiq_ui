import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeMatchSuggestionsAndConflicts,
  computeReconciliationSummary,
  inspectAndParseStatementFile,
  MATCH_STATES,
  MAX_RECONCILIATION_AMOUNT_MINOR,
  MAX_STATEMENT_LINES,
  MAX_STATEMENT_RAW_BYTES,
  RECONCILIATION_STATUSES,
  selectUnambiguousAutoMatches,
  STATEMENT_PARSE_STATUSES,
  validateCompleteReconciliationInput,
  validateConfirmStatementInput,
  validateReconciliationListQuery,
  validateReopenReconciliationInput,
  validateSaveMatchInput,
  validateStartReconciliationInput,
  validateUploadStatementInput,
  type ReconciliationLedgerRowDto,
  type ReconciliationStatementRowDto,
} from '../worker/src/domain/reconciliationValidation.ts';
import { DomainError } from '../worker/src/http/envelope.ts';
import { ApiError } from '../src/integration/errors.ts';
import {
  canManageReconciliation,
  canReopenCompletedReconciliation,
  canViewAccountTypeReconciliation,
  canViewReconciliations,
  decodeReconciliationListEnvelope,
  decodeReconciliationWorkspaceEnvelope,
  decodeStatementPreviewEnvelope,
} from '../src/integration/reconciliation.ts';
import {
  decodeGlobalSearchEnvelope,
  hasAnyGlobalSearchAccess,
  mapGlobalSearchToOptions,
} from '../src/integration/ops.ts';

const ULID_A = '01J00000000000000000000001';
const ULID_B = '01J00000000000000000000002';
const ULID_C = '01J00000000000000000000003';
const ULID_D = '01J00000000000000000000004';
const VALID_SHA = 'a'.repeat(64);

function expectDomainError(fn: () => unknown, code: string, status?: number): void {
  assert.throws(
    fn,
    (err: unknown) =>
      err instanceof DomainError && err.code === code && (status === undefined || err.status === status),
    `Expected DomainError(${code})`,
  );
}

async function expectAsyncDomainError(fn: () => Promise<unknown>, code: string, status?: number): Promise<void> {
  await assert.rejects(
    fn,
    (err: unknown) =>
      err instanceof DomainError && err.code === code && (status === undefined || err.status === status),
    `Expected async DomainError(${code})`,
  );
}

function toBase64Bytes(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function toBase64Utf8(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

test('reconciliation domain constants and validators enforce strict schemas and boundaries', () => {
  assert.deepEqual(RECONCILIATION_STATUSES, ['IN_PROGRESS', 'COMPLETED']);
  assert.deepEqual(STATEMENT_PARSE_STATUSES, ['PARSED', 'NEEDS_REVIEW', 'UNREADABLE', 'CONFIRMED']);
  assert.deepEqual(MATCH_STATES, [
    'AUTO_MATCHED',
    'MANUAL_MATCHED',
    'OUTSTANDING',
    'IGNORED',
    'STATEMENT_ONLY',
    'LEDGER_ONLY',
  ]);
  assert.equal(MAX_STATEMENT_LINES, 2000);
  assert.equal(MAX_STATEMENT_RAW_BYTES, 5 * 1024 * 1024);

  // List query validation
  const qOk = validateReconciliationListQuery({
    accountId: ULID_A,
    status: 'IN_PROGRESS',
    fromDate: '2026-11-01',
    toDate: '2026-11-30',
    search: '  বিকাশ %_  ',
    cursor: `2026-11-15|${ULID_B}`,
    limit: '50',
  });
  assert.equal(qOk.accountId, ULID_A);
  assert.equal(qOk.status, 'IN_PROGRESS');
  assert.equal(qOk.search, 'বিকাশ %_');
  assert.equal(qOk.limit, 50);

  const qDefault = validateReconciliationListQuery({});
  assert.equal(qDefault.status, 'ALL');
  assert.equal(qDefault.limit, 25);

  expectDomainError(() => validateReconciliationListQuery({ accountId: 'bad' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateReconciliationListQuery({ status: 'OPEN' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateReconciliationListQuery({ fromDate: '2026-02-29' }), 'VALIDATION_ERROR');
  expectDomainError(
    () => validateReconciliationListQuery({ fromDate: '2026-11-10', toDate: '2026-11-01' }),
    'VALIDATION_ERROR',
  );
  expectDomainError(() => validateReconciliationListQuery({ cursor: '2026-11-01' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateReconciliationListQuery({ cursor: '2026-02-30|' + ULID_A }), 'VALIDATION_ERROR');
  expectDomainError(() => validateReconciliationListQuery({ limit: '0' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateReconciliationListQuery({ limit: '101' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateReconciliationListQuery({ limit: 'abc' }), 'VALIDATION_ERROR');

  // Start reconciliation
  const started = validateStartReconciliationInput({
    accountId: ULID_A,
    fromDate: '2026-11-01',
    toDate: '2026-11-30',
    operationId: ULID_B,
  });
  assert.equal(started.operationId, ULID_B);
  assert.equal(
    validateStartReconciliationInput({ accountId: ULID_A, fromDate: '2026-11-01', toDate: '2026-11-01' }).operationId,
    null,
  );
  expectDomainError(() => validateStartReconciliationInput(null), 'VALIDATION_ERROR');
  expectDomainError(() => validateStartReconciliationInput([]), 'VALIDATION_ERROR');
  expectDomainError(
    () => validateStartReconciliationInput({ accountId: ULID_A, fromDate: '2026-11-01', toDate: '2026-11-30', extra: 1 }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () => validateStartReconciliationInput({ accountId: ULID_A, fromDate: '2026-11-30', toDate: '2026-11-01' }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () => validateStartReconciliationInput({ accountId: ULID_A, fromDate: '2026-04-31', toDate: '2026-05-01' }),
    'VALIDATION_ERROR',
  );

  // Upload statement input
  const up = validateUploadStatementInput({ fileName: '  bank-csv.csv  ', contentBase64: 'YWJj' });
  assert.equal(up.fileName, 'bank-csv.csv');
  expectDomainError(() => validateUploadStatementInput({ fileName: '../evil.csv', contentBase64: 'YWJj' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateUploadStatementInput({ fileName: 'a\\b.csv', contentBase64: 'YWJj' }), 'VALIDATION_ERROR');
  expectDomainError(() => validateUploadStatementInput({ fileName: 'a.csv', contentBase64: '   ' }), 'VALIDATION_ERROR');
  expectDomainError(
    () => validateUploadStatementInput({ fileName: 'a.csv', contentBase64: 'A'.repeat(11_500_001) }),
    'PAYLOAD_TOO_LARGE',
    413,
  );

  // Confirm statement input
  const conf = validateConfirmStatementInput({
    fileId: ULID_A,
    openingBalanceMinor: -5000,
    closingBalanceMinor: 15000,
    lines: [
      {
        lineNo: 1,
        businessDate: '2026-11-05',
        description: '  bKash পেমেন্ট ',
        reference: ' TRX99 ',
        amountMinor: 20000,
        balanceMinor: 15000,
        editedByUser: true,
      },
    ],
  });
  assert.equal(conf.lines[0].description, 'bKash পেমেন্ট');
  assert.equal(conf.lines[0].reference, 'TRX99');
  expectDomainError(
    () => validateConfirmStatementInput({ fileId: ULID_A, lines: 'bad' }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateConfirmStatementInput({
        fileId: ULID_A,
        lines: [
          { lineNo: 1, businessDate: '2026-11-05', description: 'a', amountMinor: 100 },
          { lineNo: 1, businessDate: '2026-11-05', description: 'b', amountMinor: 200 },
        ],
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateConfirmStatementInput({
        fileId: ULID_A,
        lines: [{ lineNo: 1, businessDate: '2026-11-05', description: 'a', amountMinor: 0 }],
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateConfirmStatementInput({
        fileId: ULID_A,
        lines: [
          {
            lineNo: 1,
            businessDate: '2026-11-05',
            description: 'a',
            amountMinor: MAX_RECONCILIATION_AMOUNT_MINOR + 1,
          },
        ],
      }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () =>
      validateConfirmStatementInput({
        fileId: ULID_A,
        lines: Array.from({ length: MAX_STATEMENT_LINES + 1 }, (_, idx) => ({
          lineNo: idx + 1,
          businessDate: '2026-11-05',
          description: 'a',
          amountMinor: 100,
        })),
      }),
    'VALIDATION_ERROR',
  );

  // Save match input across all 6 states
  assert.equal(
    validateSaveMatchInput({ statementLineId: ULID_A, journalLineId: ULID_B, state: 'MANUAL_MATCHED' }).state,
    'MANUAL_MATCHED',
  );
  assert.equal(
    validateSaveMatchInput({ statementLineId: null, journalLineId: ULID_B, state: 'OUTSTANDING', note: 'In transit\ncheck' }).note,
    'In transit\ncheck',
  );
  assert.equal(
    validateSaveMatchInput({ statementLineId: ULID_A, journalLineId: null, state: 'IGNORED' }).state,
    'IGNORED',
  );
  expectDomainError(() => validateSaveMatchInput({ state: 'IGNORED' }), 'VALIDATION_ERROR');
  expectDomainError(
    () => validateSaveMatchInput({ statementLineId: ULID_A, journalLineId: null, state: 'AUTO_MATCHED' }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () => validateSaveMatchInput({ statementLineId: ULID_A, journalLineId: ULID_B, state: 'OUTSTANDING' }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () => validateSaveMatchInput({ statementLineId: ULID_A, journalLineId: ULID_B, state: 'STATEMENT_ONLY' }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () => validateSaveMatchInput({ statementLineId: ULID_A, journalLineId: null, state: 'BOGUS' }),
    'VALIDATION_ERROR',
  );

  // Complete & Reopen
  const comp = validateCompleteReconciliationInput({
    statementClosingBalanceMinor: 0,
    note: 'লাইনে সব মিলে গেছে\nধন্যবাদ',
    version: 3,
  });
  assert.equal(comp.version, 3);
  expectDomainError(
    () => validateCompleteReconciliationInput({ statementClosingBalanceMinor: 10.5, version: 1 }),
    'VALIDATION_ERROR',
  );
  expectDomainError(
    () => validateCompleteReconciliationInput({ statementClosingBalanceMinor: 0, version: 0 }),
    'VALIDATION_ERROR',
  );
  assert.equal(validateReopenReconciliationInput({ reason: 'Wrong date', version: 2 }).reason, 'Wrong date');
  expectDomainError(() => validateReopenReconciliationInput({ reason: '   ', version: 1 }), 'VALIDATION_ERROR');
  expectDomainError(() => validateReopenReconciliationInput({ reason: 'a\nb', version: 1 }), 'VALIDATION_ERROR');
});

test('inspectAndParseStatementFile parses RFC-4180 CSV, Bangla, currency, dates, PDF honestly, and rejects unsafe binaries', async () => {
  // 1. UTF-8 BOM + quoted commas + escaped quotes + Dr/Cr + Running Balance
  const bomCsv =
    '\uFEFFDate,Narration,Trx ID,Deposit,Withdrawal,Balance\r\n' +
    '01/11/2026,"Sale, ""Cash"" counter",TRX-1001,"৳1,250.50","",2500.50\r\n' +
    '02-Nov-2026,"ব্যাংক চার্জ",FEE-01,"","(150.25)",2350.25\r\n';
  const parsed1 = await inspectAndParseStatementFile('dutch-bangla.csv', toBase64Utf8(bomCsv));
  assert.equal(parsed1.mimeType, 'text/csv');
  assert.equal(parsed1.parseStatus, 'PARSED');
  assert.equal(parsed1.fromDate, '2026-11-01');
  assert.equal(parsed1.toDate, '2026-11-02');
  assert.equal(parsed1.openingBalanceMinor, 125_000);
  assert.equal(parsed1.closingBalanceMinor, 235_025);
  assert.equal(parsed1.lines.length, 2);
  assert.equal(parsed1.lines[0].description, 'Sale, "Cash" counter');
  assert.equal(parsed1.lines[0].amountMinor, 125_050);
  assert.equal(parsed1.lines[1].amountMinor, -15_025);
  assert.equal(parsed1.lines[1].description, 'ব্যাংক চার্জ');

  // 2. Bangla header + single signed amount + Direction column + CRLF/CR newlines
  const bnTxt =
    'তারিখ,বিবরণ,রেফারেন্স,টাকা,ধরন,জের\r' +
    '2026-11-05,গ্রাহক জমা,REF-90,BDT 5000,IN,285025\r' +
    '2026-11-06,কুরিয়ার বিল,REF-91,200.50,OUT,265025\r';
  const parsed2 = await inspectAndParseStatementFile('bkash-statement.txt', toBase64Utf8(bnTxt));
  assert.equal(parsed2.mimeType, 'text/plain');
  assert.equal(parsed2.parseStatus, 'PARSED');
  assert.equal(parsed2.lines[0].amountMinor, 500_000);
  assert.equal(parsed2.lines[1].amountMinor, -20_050);

  // 3. Partial failures -> NEEDS_REVIEW with exact problems
  const partialCsv =
    'Date,Description,Credit,Debit,Balance\n' +
    '2026-11-01,Valid deposit,100,,100\n' +
    '2026-02-30,Bad leap date,50,,150\n' +
    '2026-11-02,Both cr and dr,10,20,140\n' +
    '2026-11-03,Zero row,0,,140\n' +
    '2026-11-04,Bad balance,50,,abc\n';
  const parsedPartial = await inspectAndParseStatementFile('partial.csv', toBase64Utf8(partialCsv));
  assert.equal(parsedPartial.parseStatus, 'NEEDS_REVIEW');
  assert.equal(parsedPartial.lines.length, 1);
  assert.deepEqual(
    parsedPartial.problems.map((p) => p.code),
    ['INVALID_DATE', 'AMBIGUOUS_DEBIT_CREDIT', 'ZERO_AMOUNT', 'INVALID_BALANCE'],
  );
  assert.equal(parsedPartial.openingBalanceMinor, null);

  // 4. Too many rows truncation + bounded CSV materialization
  const manyRows = ['Date,Description,Amount'];
  for (let i = 0; i < MAX_STATEMENT_LINES + 5; i += 1) {
    manyRows.push(`2026-11-01,Row ${i + 1},10`);
  }
  const parsedMany = await inspectAndParseStatementFile('large.csv', toBase64Utf8(manyRows.join('\n')));
  assert.equal(parsedMany.lines.length, MAX_STATEMENT_LINES);
  assert.equal(parsedMany.parseStatus, 'NEEDS_REVIEW');
  assert.equal(parsedMany.problems[0].code, 'TOO_MANY_ROWS');

  const mixedOverflow = ['Date,Description,Amount'];
  for (let i = 0; i < 4000; i += 1) {
    mixedOverflow.push(i < 500 ? 'bad-date,Broken row,10' : `2026-11-01,Row ${i + 1},10`);
  }
  const parsedMixedOverflow = await inspectAndParseStatementFile(
    'mixed-overflow.csv',
    toBase64Utf8(mixedOverflow.join('\n')),
  );
  assert.equal(parsedMixedOverflow.parseStatus, 'NEEDS_REVIEW');
  assert.ok(parsedMixedOverflow.problems.some((p) => p.code === 'TOO_MANY_ROWS'));

  // Exact MAX_CSV_PARSED_ROWS (2050 = 1 header + 50 bad + 1999 valid) ending with trailing blank lines must NOT duplicate last row
  const exactMaxRows = ['Date,Description,Amount'];
  for (let i = 0; i < 50; i += 1) {
    exactMaxRows.push('bad-date,Broken row,10');
  }
  for (let i = 0; i < MAX_STATEMENT_LINES - 1; i += 1) {
    exactMaxRows.push(`2026-11-01,Valid ${i + 1},10`);
  }
  const parsedExactMax = await inspectAndParseStatementFile(
    'exact-2050.csv',
    toBase64Utf8(`${exactMaxRows.join('\n')}\n\n  \n`),
  );
  assert.equal(parsedExactMax.lines.length, MAX_STATEMENT_LINES - 1);
  assert.equal(parsedExactMax.problems.length, 50);
  assert.ok(!parsedExactMax.problems.some((p) => p.code === 'TOO_MANY_ROWS'));
  assert.equal(parsedExactMax.lines[parsedExactMax.lines.length - 1].lineNo, 2049);

  // 4b. Quoted multiline / tab / control chars in CSV sanitize cleanly for preview decoder & confirm
  const controlCharCsv =
    'Date,Description,Reference,Amount\n' +
    '2026-11-05,"bKash\nSettlement","TRX\t100\x01",500.00\n' +
    'bad\ndate,"Fee",FEE-1,10.00\n';
  const parsedCtrl = await inspectAndParseStatementFile('ctrl.csv', toBase64Utf8(controlCharCsv));
  assert.equal(parsedCtrl.parseStatus, 'NEEDS_REVIEW');
  assert.equal(parsedCtrl.lines.length, 1);
  assert.equal(parsedCtrl.lines[0].description, 'bKash Settlement');
  assert.equal(parsedCtrl.lines[0].reference, 'TRX 100');
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\x00-\x1F\x7F]/.test(parsedCtrl.problems[0].message));
  const cleanCtrlOnly = await inspectAndParseStatementFile(
    'ctrl-clean.csv',
    toBase64Utf8('Date,Description,Reference,Amount\n2026-11-05,"bKash\n\tSettlement","TRX\t100\x01",500.00\n'),
  );
  assert.equal(cleanCtrlOnly.parseStatus, 'PARSED');
  const decodedCtrlPreview = decodeStatementPreviewEnvelope({
    data: {
      reconciliationId: ULID_A,
      fileId: ULID_B,
      fileName: cleanCtrlOnly.fileName,
      mimeType: cleanCtrlOnly.mimeType,
      sha256Hex: cleanCtrlOnly.sha256Hex,
      byteSize: cleanCtrlOnly.byteSize,
      parseStatus: cleanCtrlOnly.parseStatus,
      fromDate: cleanCtrlOnly.fromDate,
      toDate: cleanCtrlOnly.toDate,
      openingBalanceMinor: cleanCtrlOnly.openingBalanceMinor,
      closingBalanceMinor: cleanCtrlOnly.closingBalanceMinor,
      lines: cleanCtrlOnly.lines,
      problems: cleanCtrlOnly.problems,
    },
  });
  assert.equal(decodedCtrlPreview.data.lines[0].description, 'bKash Settlement');
  assert.equal(decodedCtrlPreview.data.lines[0].reference, 'TRX 100');
  const validatedConfirm = validateConfirmStatementInput({
    fileId: ULID_B,
    lines: decodedCtrlPreview.data.lines,
  });
  assert.equal(validatedConfirm.lines[0].description, 'bKash Settlement');

  // 5. Missing required columns / empty statement -> UNREADABLE
  const missingCols = await inspectAndParseStatementFile('bad.csv', toBase64Utf8('Foo,Bar\n1,2\n'));
  assert.equal(missingCols.parseStatus, 'UNREADABLE');
  assert.equal(missingCols.problems[0].code, 'MISSING_REQUIRED_COLUMNS');
  const emptyRows = await inspectAndParseStatementFile('headeronly.csv', toBase64Utf8('Date,Amount\n'));
  assert.equal(emptyRows.parseStatus, 'UNREADABLE');
  assert.equal(emptyRows.problems[0].code, 'EMPTY_STATEMENT');

  // 6. Honest PDF -> stored with application/pdf + UNREADABLE + PDF_EXTRACTION_UNSUPPORTED
  const pdfBytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
  const parsedPdf = await inspectAndParseStatementFile('bank.pdf', toBase64Bytes(pdfBytes));
  assert.equal(parsedPdf.mimeType, 'application/pdf');
  assert.equal(parsedPdf.parseStatus, 'UNREADABLE');
  assert.equal(parsedPdf.lines.length, 0);
  assert.equal(parsedPdf.problems[0].code, 'PDF_EXTRACTION_UNSUPPORTED');
  assert.match(parsedPdf.sha256Hex, /^[0-9a-f]{64}$/);

  // 7. Rejections: spoofed .pdf, PNG/JPEG/GIF/ZIP/ELF/EXE/NUL, bad UTF-8, bad ext, bad base64, >5MB
  await expectAsyncDomainError(
    () => inspectAndParseStatementFile('fake.pdf', toBase64Utf8('NOT A PDF')),
    'VALIDATION_ERROR',
    400,
  );
  await expectAsyncDomainError(
    () => inspectAndParseStatementFile('photo.csv', toBase64Bytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))),
    'VALIDATION_ERROR',
    400,
  );
  await expectAsyncDomainError(
    () => inspectAndParseStatementFile('archive.csv', toBase64Bytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))),
    'VALIDATION_ERROR',
    400,
  );
  await expectAsyncDomainError(
    () => inspectAndParseStatementFile('sheet.xlsx', toBase64Utf8('Date,Amount\n2026-11-01,10')),
    'VALIDATION_ERROR',
    400,
  );
  await expectAsyncDomainError(
    () => inspectAndParseStatementFile('badutf8.csv', toBase64Bytes(new Uint8Array([0xff, 0xfe, 0xfd]))),
    'VALIDATION_ERROR',
    400,
  );
  await expectAsyncDomainError(
    () => inspectAndParseStatementFile('badb64.csv', 'not!valid!base64==='),
    'VALIDATION_ERROR',
    400,
  );
  await expectAsyncDomainError(
    () => inspectAndParseStatementFile('huge.csv', toBase64Bytes(new Uint8Array(MAX_STATEMENT_RAW_BYTES + 1).fill(0x41))),
    'PAYLOAD_TOO_LARGE',
    413,
  );
});

test('deterministic suggestions, conflicts, ambiguity auto-match filter, and completion blockers behave accurately', () => {
  const mkLedger = (
    id: string,
    date: string,
    amountMinor: number,
    ref: string | null,
    desc: string,
    matchId: string | null = null,
    matchState: ReconciliationLedgerRowDto['matchState'] = null,
  ): ReconciliationLedgerRowDto => ({
    journalLineId: id,
    businessDate: date,
    createdAt: `${date}T10:00:00.000Z`,
    sourceType: 'CUSTOMER_PAYMENT',
    sourceNumber: 'CP-100',
    documentType: 'CUSTOMER_PAYMENT',
    documentId: id,
    documentVersion: 1,
    description: desc,
    reference: ref,
    amountMinor,
    matchId,
    matchState,
    statementLineId: null,
  });

  const mkStmt = (
    id: string,
    lineNo: number,
    date: string,
    amountMinor: number,
    ref: string | null,
    desc: string,
    matchId: string | null = null,
    matchState: ReconciliationStatementRowDto['matchState'] = null,
  ): ReconciliationStatementRowDto => ({
    statementLineId: id,
    lineNo,
    businessDate: date,
    description: desc,
    reference: ref,
    amountMinor,
    balanceMinor: null,
    editedByUser: false,
    matchId,
    matchState,
    journalLineId: null,
  });

  // Strong unique pair -> suggestion score >= 85 and auto-matched; ambiguous duplicates -> NOT auto-matched; ref mismatch -> conflict
  const ledgerRows: ReconciliationLedgerRowDto[] = [
    mkLedger(ULID_A, '2026-11-05', 50_000, 'TRX-UNIQ-1', 'Karim Enterprise payment'),
    mkLedger(ULID_B, '2026-11-06', 25_000, 'N/A', 'Daily sale deposit'),
    mkLedger(ULID_C, '2026-11-06', 25_000, 'N/A', 'Daily sale deposit'),
    mkLedger(ULID_D, '2026-11-07', -10_000, 'CHQ-9988', 'Supplier Rahim'),
  ];
  const statementRows: ReconciliationStatementRowDto[] = [
    mkStmt('01J00000000000000000000011', 1, '2026-11-05', 50_000, 'TRX-UNIQ-1', 'Transfer Karim Enterprise'),
    mkStmt('01J00000000000000000000012', 2, '2026-11-06', 25_000, '-', 'Daily sale deposit'),
    mkStmt('01J00000000000000000000013', 3, '2026-11-07', -12_000, 'CHQ-9988', 'Supplier Rahim wrong fee'),
  ];

  const { suggestions, conflicts } = computeMatchSuggestionsAndConflicts(ledgerRows, statementRows);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].reference, 'CHQ-9988');
  assert.equal(conflicts[0].ledgerAmountMinor, -10_000);
  assert.equal(conflicts[0].statementAmountMinor, -12_000);

  const autoPairs = selectUnambiguousAutoMatches(ledgerRows, statementRows, suggestions);
  assert.deepEqual(autoPairs, [{ statementLineId: '01J00000000000000000000011', journalLineId: ULID_A }]);

  // Blockers check: unconfirmed + statementOnly + ledgerOnly + conflicts + difference
  const blocked = computeReconciliationSummary({
    statementOpeningMinor: 0,
    statementClosingMinor: 50_000,
    bookOpeningMinor: 0,
    bookClosingMinor: 40_000,
    ledgerRows: [
      mkLedger(ULID_A, '2026-11-05', 40_000, null, 'Matched', ULID_D, 'AUTO_MATCHED'),
      mkLedger(ULID_B, '2026-11-06', 10_000, null, 'Ledger only', ULID_C, 'LEDGER_ONLY'),
    ],
    statementRows: [
      mkStmt('01J00000000000000000000011', 1, '2026-11-05', 40_000, null, 'Matched', ULID_D, 'AUTO_MATCHED'),
      mkStmt('01J00000000000000000000012', 2, '2026-11-06', 5_000, null, 'Fee missing', ULID_C, 'STATEMENT_ONLY'),
    ],
    suggestions: [],
    conflicts,
    hasConfirmedStatement: true,
  });
  assert.ok(blocked.blockers.some((b) => b.includes('statement-only')));
  assert.ok(blocked.blockers.some((b) => b.includes('ledger-only')));
  assert.ok(blocked.blockers.some((b) => b.includes('conflict')));
  assert.ok(blocked.blockers.some((b) => b.includes('differs from reconciled ERP balance')));

  // Clean completion with OUTSTANDING and IGNORED allowed when difference === 0
  const ready = computeReconciliationSummary({
    statementOpeningMinor: 100_000,
    statementClosingMinor: 140_000,
    bookOpeningMinor: 100_000,
    bookClosingMinor: 160_000,
    ledgerRows: [
      mkLedger(ULID_A, '2026-11-05', 40_000, null, 'Matched', ULID_D, 'MANUAL_MATCHED'),
      mkLedger(ULID_B, '2026-11-06', 20_000, null, 'Cheque in transit', ULID_C, 'OUTSTANDING'),
    ],
    statementRows: [
      mkStmt('01J00000000000000000000011', 1, '2026-11-05', 40_000, null, 'Matched', ULID_D, 'MANUAL_MATCHED'),
      mkStmt('01J00000000000000000000012', 2, '2026-11-06', -500, null, 'Duplicate bank info', ULID_C, 'IGNORED'),
    ],
    suggestions: [],
    conflicts: [],
    hasConfirmedStatement: true,
  });
  assert.equal(ready.reconciledBalanceMinor, 140_000);
  assert.equal(ready.differenceMinor, 0);
  assert.deepEqual(ready.blockers, []);
});

test('frontend reconciliation & ops decoders enforce strict contracts and RBAC predicates', () => {
  // RBAC predicates
  assert.equal(canViewReconciliations(new Set(['bank.account.view'])), true);
  assert.equal(canViewReconciliations(new Set(['sale.invoice.view'])), false);
  assert.equal(canViewAccountTypeReconciliation(new Set(['bank.account.view']), 'MFS'), true);
  assert.equal(canViewAccountTypeReconciliation(new Set(['bank.account.view']), 'CASH'), false);
  assert.equal(canManageReconciliation(new Set(['money.account.manage'])), true);
  assert.equal(canReopenCompletedReconciliation(new Set(['money.account.manage'])), false);
  assert.equal(canReopenCompletedReconciliation(new Set(['money.account.manage', 'periods.reopen'])), true);
  assert.equal(hasAnyGlobalSearchAccess(['bank.account.view']), true);

  const previewPayload = {
    data: {
      reconciliationId: ULID_A,
      fileId: ULID_B,
      fileName: 'dbbl.csv',
      mimeType: 'text/csv',
      sha256Hex: VALID_SHA,
      byteSize: 120,
      parseStatus: 'PARSED',
      fromDate: '2026-11-01',
      toDate: '2026-11-15',
      openingBalanceMinor: 10000,
      closingBalanceMinor: 25000,
      lines: [
        {
          lineNo: 1,
          businessDate: '2026-11-02',
          description: 'Deposit',
          reference: null,
          amountMinor: 15000,
          balanceMinor: 25000,
          editedByUser: false,
        },
      ],
      problems: [],
    },
  };
  assert.equal(decodeStatementPreviewEnvelope(previewPayload).data.fileId, ULID_B);
  assert.throws(
    () => decodeStatementPreviewEnvelope({ data: { ...previewPayload.data, extraField: 1 } }),
    (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
  );

  const listPayload = {
    data: {
      rows: [
        {
          id: ULID_A,
          number: 'REC-0001',
          accountId: ULID_B,
          accountName: 'DBBL Main',
          accountType: 'BANK',
          fromDate: '2026-11-01',
          toDate: '2026-11-30',
          status: 'IN_PROGRESS',
          differenceMinor: null,
          completedAt: null,
          version: 1,
        },
      ],
      page: { nextCursor: `2026-11-30|${ULID_A}`, hasMore: true },
    },
  };
  assert.equal(decodeReconciliationListEnvelope(listPayload).data.rows[0].number, 'REC-0001');
  assert.throws(
    () =>
      decodeReconciliationListEnvelope({
        data: { ...listPayload.data, page: { nextCursor: 'bad-cursor', hasMore: false } },
      }),
    (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
  );

  const workspacePayload = {
    data: {
      id: ULID_A,
      number: 'REC-0001',
      accountId: ULID_B,
      accountName: 'bKash Merchant',
      accountType: 'MFS',
      fromDate: '2026-11-01',
      toDate: '2026-11-30',
      status: 'IN_PROGRESS',
      note: null,
      completedAt: null,
      completedByName: null,
      reopenedAt: null,
      reopenedByName: null,
      reopenReason: null,
      version: 2,
      files: [
        {
          fileId: ULID_C,
          fileName: 'bkash.csv',
          mimeType: 'text/csv',
          sha256Hex: VALID_SHA,
          parseStatus: 'CONFIRMED',
          byteSize: 2048,
          importedAt: '2026-11-30T10:00:00.000Z',
          uploadedAt: '2026-11-30T09:59:00.000Z',
        },
      ],
      ledgerRows: [
        {
          journalLineId: ULID_D,
          businessDate: '2026-11-05',
          createdAt: '2026-11-05T11:00:00.000Z',
          sourceType: 'SALE_PAYMENT',
          sourceNumber: 'INV-1001',
          documentType: 'SALE',
          documentId: ULID_A,
          documentVersion: 1,
          description: 'Customer sale',
          reference: null,
          amountMinor: 50000,
          matchId: null,
          matchState: null,
          statementLineId: null,
        },
      ],
      statementRows: [],
      suggestions: [],
      conflicts: [],
      summary: {
        statementOpeningMinor: 0,
        statementClosingMinor: 50000,
        bookOpeningMinor: 0,
        bookClosingMinor: 50000,
        reconciledBalanceMinor: 0,
        differenceMinor: 50000,
        autoMatched: 0,
        manualMatched: 0,
        suggested: 0,
        statementOnly: 0,
        ledgerOnly: 0,
        outstanding: 0,
        ignored: 0,
        conflicts: 0,
        needsReview: 0,
        blockers: ['1 in-period ledger row(s) must be matched or marked Outstanding.'],
      },
      changedSinceCompletion: [],
    },
  };
  assert.equal(decodeReconciliationWorkspaceEnvelope(workspacePayload).data.files[0].fileId, ULID_C);
  assert.throws(
    () =>
      decodeReconciliationWorkspaceEnvelope({
        data: {
          ...workspacePayload.data,
          files: [{ ...workspacePayload.data.files[0], extraProp: true }],
        },
      }),
    (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
  );

  // Ops Global Search reconciliations decoding & mapping
  const searchEnv = decodeGlobalSearchEnvelope({
    data: {
      query: 'REC',
      products: [],
      parties: [],
      sales: [],
      purchases: [],
      expenses: [],
      reconciliations: [
        {
          id: ULID_A,
          number: 'REC-0001',
          accountId: ULID_B,
          accountName: 'DBBL Main',
          accountType: 'BANK',
          fromDate: '2026-11-01',
          toDate: '2026-11-30',
          status: 'COMPLETED',
        },
      ],
    },
  });
  const mapped = mapGlobalSearchToOptions(searchEnv.data);
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].kind, 'Reconciliation');
  assert.equal(mapped[0].path, `/app/reconciliation?id=${ULID_A}`);
});
