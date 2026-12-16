import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../src/integration/errors.ts';
import type { ServerMoneyAccount } from '../src/integration/accounts.ts';
import {
  buildReconciliationExportCsv,
  downloadReconciliationStatementFile,
  encodeBytesToBase64,
  filterEligibleReconciliationAccounts,
  formatSignedMinorInput,
  parseSignedTakaToMinor,
  resolveReconciliationSourceRoute,
  type ServerReconciliationWorkspace,
} from '../src/integration/reconciliation.ts';

const ULID_RECON = '01ARZ3NDEKTSV4RRFFQ69G5FAA';
const ULID_FILE = '01ARZ3NDEKTSV4RRFFQ69G5FBB';
const ULID_ACCT = '01ARZ3NDEKTSV4RRFFQ69G5FCC';
const ULID_JL_1 = '01ARZ3NDEKTSV4RRFFQ69G5F11';
const ULID_SL_1 = '01ARZ3NDEKTSV4RRFFQ69G5F22';
const ULID_SL_2 = '01ARZ3NDEKTSV4RRFFQ69G5F33';
const VALID_SHA = 'a1b2c3d4'.repeat(8);

test('downloadReconciliationStatementFile validates token/ULID, decodes headers, and fails closed on errors', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { location: { origin: 'https://hisabiq.test' } };

  let seenUrl = '';
  let seenAuth: string | null = null;
  let seenCreds: RequestCredentials | undefined;
  let mode: 'csv' | 'pdf' | 'http404' | 'http403' | 'badMime' | 'empty' | 'oversize' | 'badSha' | 'network' = 'csv';

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seenUrl = typeof input === 'string' ? input : input.toString();
    const headers = new Headers(init?.headers);
    seenAuth = headers.get('authorization');
    seenCreds = init?.credentials;

    if (mode === 'network') {
      throw new Error('ECONNREFUSED');
    }
    if (mode === 'http404') {
      return new Response('Not found', { status: 404, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'http403') {
      return new Response('Forbidden', { status: 403, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'badMime') {
      return new Response('<html>bad</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (mode === 'empty') {
      return new Response(new Uint8Array(0), { status: 200, headers: { 'content-type': 'text/csv' } });
    }
    if (mode === 'oversize') {
      return new Response(new Uint8Array(5 * 1024 * 1024 + 1).fill(0x41), {
        status: 200,
        headers: { 'content-type': 'text/csv' },
      });
    }
    if (mode === 'badSha') {
      return new Response('Date,Amount\n2026-11-01,10\n', {
        status: 200,
        headers: {
          'content-type': 'text/csv',
          'x-statement-sha256': 'not-a-sha',
        },
      });
    }
    if (mode === 'pdf') {
      return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]), {
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': 'attachment; filename="bank-stmt.pdf"',
          'x-statement-sha256': VALID_SHA.toUpperCase(),
        },
      });
    }

    const csvBody = new TextEncoder().encode('\uFEFFDate,Amount\n2026-11-01,500\n');
    return new Response(csvBody, {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="fallback.csv"; filename*=UTF-8''${encodeURIComponent('নভেম্বর-statement.csv')}`,
        'x-statement-sha256': VALID_SHA,
      },
    });
  }) as typeof fetch;

  try {
    const csvRes = await downloadReconciliationStatementFile('token-123', ULID_RECON, ULID_FILE);
    assert.equal(seenUrl, `https://hisabiq.test/api/v1/money/reconciliations/${ULID_RECON}/statement/${ULID_FILE}/file`);
    assert.equal(seenAuth, 'Bearer token-123');
    assert.equal(seenCreds, 'omit');
    assert.equal(csvRes.mimeType, 'text/csv');
    assert.equal(csvRes.sha256Hex, VALID_SHA);
    assert.equal(csvRes.fileName, 'নভেম্বর-statement.csv');
    assert.ok(csvRes.bytes.byteLength > 10);

    mode = 'pdf';
    const pdfRes = await downloadReconciliationStatementFile('token-123', ULID_RECON, ULID_FILE);
    assert.equal(pdfRes.mimeType, 'application/pdf');
    assert.equal(pdfRes.fileName, 'bank-stmt.pdf');
    assert.equal(pdfRes.sha256Hex, VALID_SHA);

    mode = 'http404';
    await assert.rejects(
      () => downloadReconciliationStatementFile('token-123', ULID_RECON, ULID_FILE),
      (err: unknown) => err instanceof ApiError && err.kind === 'http' && err.status === 404,
    );

    mode = 'http403';
    await assert.rejects(
      () => downloadReconciliationStatementFile('token-123', ULID_RECON, ULID_FILE),
      (err: unknown) => err instanceof ApiError && err.kind === 'http' && err.status === 403,
    );

    for (const failMode of ['badMime', 'empty', 'oversize', 'badSha'] as const) {
      mode = failMode;
      await assert.rejects(
        () => downloadReconciliationStatementFile('token-123', ULID_RECON, ULID_FILE),
        (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
        `Expected protocol ApiError for ${failMode}`,
      );
    }

    mode = 'network';
    await assert.rejects(
      () => downloadReconciliationStatementFile('token-123', ULID_RECON, ULID_FILE),
      (err: unknown) => err instanceof ApiError && err.kind === 'network',
    );

    // Parameter / token validation rejects synchronously/asynchronously via protocol ApiError
    await assert.rejects(
      () => downloadReconciliationStatementFile('bad token whitespace', ULID_RECON, ULID_FILE),
      (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
    );
    await assert.rejects(
      () => downloadReconciliationStatementFile('token-123', 'not-a-ulid', ULID_FILE),
      (err: unknown) => err instanceof ApiError && err.kind === 'protocol',
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});

test('encodeBytesToBase64, parseSignedTakaToMinor, and formatSignedMinorInput handle multi-chunk binary & exact signed poisha', () => {
  assert.equal(encodeBytesToBase64(new Uint8Array(0)), '');

  const banglaText = 'তারিখ,বিবরণ,টাকা\n2026-11-05,বিকাশ ডিপোজিট,1500.50\n';
  const banglaBytes = new TextEncoder().encode(banglaText);
  const b64Bangla = encodeBytesToBase64(banglaBytes);
  const roundTripBangla = new TextDecoder().decode(
    Uint8Array.from(atob(b64Bangla), (c) => c.charCodeAt(0)),
  );
  assert.equal(roundTripBangla, banglaText);

  // >100 KB multi-chunk binary round-trip
  const largeBytes = new Uint8Array(110_005);
  for (let i = 0; i < largeBytes.length; i += 1) {
    largeBytes[i] = (i * 31) % 256;
  }
  const b64Large = encodeBytesToBase64(largeBytes);
  const decodedLarge = Uint8Array.from(atob(b64Large), (c) => c.charCodeAt(0));
  assert.equal(decodedLarge.length, largeBytes.length);
  assert.equal(decodedLarge[0], largeBytes[0]);
  assert.equal(decodedLarge[40_000], largeBytes[40_000]);
  assert.equal(decodedLarge[110_004], largeBytes[110_004]);

  // Signed Taka <-> minor conversion
  assert.equal(parseSignedTakaToMinor('1,250.50'), 125_050);
  assert.equal(parseSignedTakaToMinor('+45.5'), 4_550);
  assert.equal(parseSignedTakaToMinor('-150.25'), -15_025);
  assert.equal(parseSignedTakaToMinor('\u221275.05'), -7_505);
  assert.equal(parseSignedTakaToMinor('(300.00)'), -30_000);
  assert.equal(parseSignedTakaToMinor('-0.00'), 0);
  assert.equal(parseSignedTakaToMinor('.50'), 50);

  assert.equal(parseSignedTakaToMinor(''), null);
  assert.equal(parseSignedTakaToMinor('12.345'), null);
  assert.equal(parseSignedTakaToMinor('abc'), null);
  assert.equal(parseSignedTakaToMinor('(-50)'), null);
  assert.equal(parseSignedTakaToMinor('999999999999999'), null);

  assert.equal(formatSignedMinorInput(null), '');
  assert.equal(formatSignedMinorInput(0), '0.00');
  assert.equal(formatSignedMinorInput(125_050), '1250.50');
  assert.equal(formatSignedMinorInput(-15_025), '-150.25');
});

test('resolveReconciliationSourceRoute maps every authoritative documentType accurately', () => {
  assert.equal(
    resolveReconciliationSourceRoute({ documentType: 'SALE', documentId: ULID_ACCT, sourceNumber: 'INV-0001' }).path,
    `/app/sales?invoice=${ULID_ACCT}`,
  );
  assert.equal(
    resolveReconciliationSourceRoute({ documentType: 'PURCHASE', documentId: ULID_ACCT, sourceNumber: 'PUR-0001' }).path,
    `/app/purchases?purchase=${ULID_ACCT}`,
  );
  assert.equal(
    resolveReconciliationSourceRoute({ documentType: 'EXPENSE', documentId: ULID_ACCT, sourceNumber: 'EXP-0001' }).path,
    '/app/expenses?q=EXP-0001',
  );
  assert.equal(
    resolveReconciliationSourceRoute({ documentType: 'WARRANTY_CLAIM', documentId: ULID_ACCT, sourceNumber: 'WAR-0001' }).path,
    `/app/warranty?claim=${ULID_ACCT}`,
  );
  assert.equal(
    resolveReconciliationSourceRoute({ documentType: 'CUSTOMER_PAYMENT', documentId: ULID_ACCT, sourceNumber: 'CP-0001' }).path,
    '/app/finance?tab=counter',
  );
  assert.equal(
    resolveReconciliationSourceRoute({ documentType: 'SUPPLIER_PAYMENT', documentId: ULID_ACCT, sourceNumber: 'SP-0001' }).path,
    '/app/finance?tab=counter',
  );
  assert.equal(
    resolveReconciliationSourceRoute({ documentType: 'MONEY_MOVEMENT', documentId: ULID_ACCT, sourceNumber: 'TRF-0001' }).path,
    '/app/finance?tab=movements',
  );
  assert.equal(
    resolveReconciliationSourceRoute({ documentType: 'CASH_SESSION', documentId: ULID_ACCT, sourceNumber: 'CS-0001' }).path,
    '/app/finance?tab=cash',
  );
  assert.equal(
    resolveReconciliationSourceRoute({ documentType: 'MONEY_ACCOUNT', documentId: ULID_ACCT, sourceNumber: 'OPEN-1' }).path,
    '/app/finance?tab=accounts',
  );
  assert.equal(
    resolveReconciliationSourceRoute({ documentType: 'OTHER_UNKNOWN', documentId: null, sourceNumber: 'MISC-1' }).path,
    '/app/daybook',
  );
});

test('buildReconciliationExportCsv neutralizes formula-injection triggers and filterEligibleReconciliationAccounts enforces LOAN exclusion & RBAC', () => {
  const workspace: ServerReconciliationWorkspace = {
    id: ULID_RECON,
    number: 'REC-000001',
    accountId: ULID_ACCT,
    accountName: 'Dutch-Bangla Bank',
    accountType: 'BANK',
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
    files: [],
    ledgerRows: [
      {
        journalLineId: ULID_JL_1,
        businessDate: '2026-11-05',
        createdAt: '2026-11-05T10:00:00Z',
        sourceType: 'CUSTOMER_PAYMENT',
        sourceNumber: 'CP-000001',
        documentType: 'CUSTOMER_PAYMENT',
        documentId: ULID_ACCT,
        documentVersion: 1,
        description: 'Karim Store transfer',
        reference: 'TRX-1',
        amountMinor: 50_000,
        matchId: ULID_SL_2,
        matchState: 'AUTO_MATCHED',
        statementLineId: ULID_SL_1,
      },
    ],
    statementRows: [
      {
        statementLineId: ULID_SL_1,
        lineNo: 1,
        businessDate: '2026-11-05',
        description: '=CMD("evil"), বিকাশ জমা',
        reference: '+1234',
        amountMinor: 50_000,
        balanceMinor: 150_000,
        editedByUser: false,
        matchId: ULID_SL_2,
        matchState: 'AUTO_MATCHED',
        journalLineId: ULID_JL_1,
      },
      {
        statementLineId: ULID_SL_2,
        lineNo: 2,
        businessDate: '2026-11-10',
        description: ' @Bank fee "monthly"',
        reference: null,
        amountMinor: -15_000,
        balanceMinor: null,
        editedByUser: true,
        matchId: null,
        matchState: null,
        journalLineId: null,
      },
      {
        statementLineId: ULID_SL_1,
        lineNo: 3,
        businessDate: '2026-11-12',
        description: '\tCMD("tab")',
        reference: '\rFOO',
        amountMinor: 100,
        balanceMinor: null,
        editedByUser: true,
        matchId: null,
        matchState: null,
        journalLineId: null,
      },
      {
        statementLineId: ULID_SL_2,
        lineNo: 4,
        businessDate: '2026-11-13',
        description: '  \tBAR',
        reference: 'Normal Ref',
        amountMinor: 200,
        balanceMinor: null,
        editedByUser: true,
        matchId: null,
        matchState: null,
        journalLineId: null,
      },
    ],
    suggestions: [],
    conflicts: [],
    summary: {
      statementOpeningMinor: 100_000,
      statementClosingMinor: 135_000,
      bookOpeningMinor: 100_000,
      bookClosingMinor: 150_000,
      reconciledBalanceMinor: 150_000,
      differenceMinor: -15_000,
      autoMatched: 1,
      manualMatched: 0,
      suggested: 0,
      statementOnly: 0,
      ledgerOnly: 0,
      outstanding: 0,
      ignored: 0,
      conflicts: 0,
      needsReview: 3,
      blockers: ['3 statement row(s) are still unmatched or unreviewed.'],
    },
    changedSinceCompletion: [],
  };

  const csv = buildReconciliationExportCsv(workspace);
  const rows = csv.split('\r\n');
  assert.equal(rows.length, 5);
  assert.ok(rows[0].startsWith('"Line No","Date","Description"'));
  assert.ok(rows[1].includes(`"'=CMD(""evil""), বিকাশ জমা"`));
  assert.ok(rows[1].includes(`"'+1234"`));
  assert.ok(rows[1].includes('"CP-000001","CUSTOMER_PAYMENT","2026-11-05"'));
  assert.ok(rows[2].includes(`"' @Bank fee ""monthly"""`));
  assert.ok(rows[2].includes(`"'-150.00"`));
  assert.ok(rows[2].includes('"UNREVIEWED"'));
  assert.ok(rows[3].includes(`"'\tCMD(""tab"")"`));
  assert.ok(rows[3].includes(`"'\rFOO"`));
  assert.ok(rows[4].includes(`"'  \tBAR"`));
  assert.ok(rows[4].includes('"Normal Ref"'));

  const accounts: ServerMoneyAccount[] = [
    {
      id: ULID_ACCT,
      name: 'Main Cash',
      type: 'CASH',
      holderName: null,
      reference: null,
      isDrawer: true,
      status: 'ACTIVE',
      balanceMinor: 0,
      openingAmountMinor: null,
      openingDate: null,
      version: 1,
    },
    {
      id: ULID_RECON,
      name: 'DBBL',
      type: 'BANK',
      holderName: null,
      reference: null,
      isDrawer: false,
      status: 'ACTIVE',
      balanceMinor: 0,
      openingAmountMinor: null,
      openingDate: null,
      version: 1,
    },
    {
      id: ULID_FILE,
      name: 'bKash',
      type: 'MFS',
      holderName: null,
      reference: null,
      isDrawer: false,
      status: 'ACTIVE',
      balanceMinor: 0,
      openingAmountMinor: null,
      openingDate: null,
      version: 1,
    },
    {
      id: ULID_JL_1,
      name: 'Business Loan',
      type: 'LOAN',
      holderName: null,
      reference: null,
      isDrawer: false,
      status: 'ACTIVE',
      balanceMinor: 0,
      openingAmountMinor: null,
      openingDate: null,
      version: 1,
    },
  ];

  assert.deepEqual(
    filterEligibleReconciliationAccounts(accounts, new Set(['bank.account.view'])).map((a) => a.type),
    ['BANK', 'MFS'],
  );
  assert.deepEqual(
    filterEligibleReconciliationAccounts(accounts, new Set(['cash.account.view'])).map((a) => a.type),
    ['CASH'],
  );
  assert.deepEqual(
    filterEligibleReconciliationAccounts(accounts, new Set(['money.account.manage'])).map((a) => a.type),
    ['CASH', 'BANK', 'MFS'],
  );
});
