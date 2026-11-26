import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePartySetup } from '../src/integration/party-setup.ts';
import {
  decodeHistoricalPartyOpening,
  decodeTradingLedger,
  decodeTradingPartyDetail,
  decodeTradingPartyList,
} from '../src/integration/party-reads.ts';
import {
  projectTradingDirectoryPage,
  projectTradingHistoricalOpening,
  projectTradingPartyDetail,
  projectTradingRoleLedger,
} from '../src/integration/party-read-model.ts';
import {
  decodePartyV2CreateReceipt,
  verifyPartyV2CreateInput as validateFrontendCreateInput,
} from '../src/integration/party-v2-create.ts';
import {
  decodePartyV2EditReceipt,
  verifyPartyV2EditInput as validateFrontendEditInput,
} from '../src/integration/party-v2-edit.ts';
import {
  decodePartyV2StatusReceipt,
  verifyPartyV2StatusInput as validateFrontendStatusInput,
} from '../src/integration/party-v2-status.ts';
import {
  decodePurchaseSupplier,
  decodePurchaseSupplierList,
} from '../src/integration/purchase-suppliers.ts';
import {
  resolveOpeningControlAccount,
  validatePartyImportBatch,
  validatePartyLedgerQuery,
  validatePartyListQuery,
  validatePartyOpeningCorrectionInput,
  validatePartyOpeningCreateInput,
  validatePartyV2CreateInput,
  validatePartyV2EditInput,
  validatePartyV2ProfileEditInput,
  validatePartyV2StatusInput,
} from '../worker/src/domain/partyValidation.ts';
import { buildRoleBalance } from '../worker/src/tenant/partyStore.ts';

const PARTY_ID = '01ARZ3NDEKTSV4RRFFQ69G5F10';
const GROUP_ID = '01ARZ3NDEKTSV4RRFFQ69G5F20';
const OPN_ID = '01ARZ3NDEKTSV4RRFFQ69G5F30';
const JE_ID = '01ARZ3NDEKTSV4RRFFQ69G5F40';
const JL_ID = '01ARZ3NDEKTSV4RRFFQ69G5F50';

test('Phase 4A Worker Parties V2, Setup, Openings, Ledgers & Purchase Supplier DTOs pass every strict frontend decoder', () => {
  // 1. Party Setup
  const setup = decodePartySetup({
    data: {
      groups: [{ id: GROUP_ID, name: 'Wholesale VIP' }],
      features: { customerGroups: true, vendors: true },
      fields: { address: true, guardianName: true, nid: true, email: true, notes: true },
    },
  });
  assert.equal(setup.data.groups[0].id, GROUP_ID);

  // 2. Party V2 Create + Edit + Status parity between frontend and Worker validators
  const createPayload = {
    selectedRole: 'CUSTOMER' as const,
    name: 'Rahim Enterprise',
    roles: ['CUSTOMER', 'SUPPLIER'] as const,
    phone: '01711112222',
    address: 'Nawabpur, Dhaka',
    guardianName: null,
    nid: null,
    email: 'rahim@example.com',
    notes: 'VIP',
    customerGroupId: GROUP_ID,
    creditLimitMinor: 500_000,
  };
  const feCreate = validateFrontendCreateInput(createPayload);
  const wkCreate = validatePartyV2CreateInput(createPayload);
  assert.equal(feCreate.name, wkCreate.name);
  assert.deepEqual(feCreate.roles, wkCreate.roles);

  const createReceipt = decodePartyV2CreateReceipt(
    { data: { id: PARTY_ID, version: 1, selectedRole: 'CUSTOMER', status: 'ACTIVE' } },
    'CUSTOMER',
  );
  assert.equal(createReceipt.data.id, PARTY_ID);

  const editPayload = {
    selectedRole: 'CUSTOMER' as const,
    version: 1,
    name: 'Rahim & Sons',
    phone: '01711119999',
  };
  assert.equal(validateFrontendEditInput(editPayload).name, validatePartyV2EditInput(editPayload).name);
  const editReceipt = decodePartyV2EditReceipt(
    { data: { id: PARTY_ID, version: 2, selectedRole: 'CUSTOMER', status: 'ACTIVE' } },
    PARTY_ID,
    'CUSTOMER',
    1,
  );
  assert.equal(editReceipt.data.version, 2);

  const statusPayload = { selectedRole: 'CUSTOMER' as const, version: 2, status: 'INACTIVE' as const };
  assert.equal(validateFrontendStatusInput(statusPayload).status, validatePartyV2StatusInput(statusPayload).status);
  const statusReceipt = decodePartyV2StatusReceipt(
    { data: { id: PARTY_ID, version: 3, selectedRole: 'CUSTOMER', status: 'INACTIVE' } },
    PARTY_ID,
    'CUSTOMER',
    2,
    'INACTIVE',
  );
  assert.equal(statusReceipt.data.version, 3);

  // 3. Role-isolated balances & strict TradingParty list/detail + read-model projection
  const custBalance = buildRoleBalance(250_000);
  const supBalance = buildRoleBalance(-120_000);
  const zeroBalance = buildRoleBalance(0);
  assert.deepEqual(custBalance, { netMinor: 250_000, direction: 'RECEIVABLE', outstandingMinor: 250_000, advanceMinor: 0 });
  assert.deepEqual(supBalance, { netMinor: -120_000, direction: 'PAYABLE', outstandingMinor: 0, advanceMinor: 120_000 });
  assert.deepEqual(zeroBalance, { netMinor: 0, direction: 'SETTLED', outstandingMinor: 0, advanceMinor: 0 });

  const customerParty = {
    id: PARTY_ID,
    name: 'Rahim & Sons',
    roles: ['CUSTOMER' as const],
    readRole: 'CUSTOMER' as const,
    phone: '01711119999',
    customerGroupId: GROUP_ID,
    customerGroupName: 'Wholesale VIP',
    creditLimitMinor: 500_000,
    status: 'ACTIVE' as const,
    isSystemReserved: false,
    version: 3,
    balance: custBalance,
    profile: { state: 'WITHHELD' as const },
    globalHistory: { state: 'WITHHELD' as const },
  };
  const custList = decodeTradingPartyList(
    {
      data: [customerParty],
      page: { nextCursor: null, hasMore: false },
      summary: {
        total: 1,
        active: 1,
        inactive: 0,
        ungrouped: 0,
        totalOutstandingMinor: 250_000,
        totalAdvanceMinor: 0,
        overCreditLimit: 0,
      },
    },
    'CUSTOMER',
  );
  const dirPage = projectTradingDirectoryPage('CUSTOMER', custList);
  assert.equal(dirPage.items[0].net.signedMinor, 250_000);
  assert.equal(projectTradingPartyDetail('CUSTOMER', decodeTradingPartyDetail({ data: customerParty }, 'CUSTOMER')).item.partyId, PARTY_ID);

  // 4. Purchase Supplier projection (non-customer fields null, summary.ungrouped null)
  const supplierParty = {
    id: PARTY_ID,
    name: 'Rahim & Sons',
    roles: ['SUPPLIER' as const],
    readRole: 'SUPPLIER' as const,
    phone: '01711119999',
    customerGroupId: null,
    customerGroupName: null,
    creditLimitMinor: null,
    status: 'ACTIVE' as const,
    isSystemReserved: false,
    version: 3,
    balance: supBalance,
    profile: { state: 'WITHHELD' as const },
    globalHistory: { state: 'WITHHELD' as const },
  };
  const psDetail = decodePurchaseSupplier({ data: supplierParty });
  assert.deepEqual(psDetail.data.roles, ['SUPPLIER']);
  assert.equal(psDetail.data.balance.netMinor, -120_000);
  const psList = decodePurchaseSupplierList({
    data: [supplierParty],
    page: { nextCursor: null, hasMore: false },
    summary: {
      total: 1,
      active: 1,
      inactive: 0,
      ungrouped: null,
      totalOutstandingMinor: 0,
      totalAdvanceMinor: 120_000,
      overCreditLimit: 0,
    },
  });
  assert.equal(psList.summary.ungrouped, null);

  // 5. Historical opening + Ledger + Read Model projections
  const opnEnvelope = decodeHistoricalPartyOpening(
    {
      data: {
        id: OPN_ID,
        number: 'OPN-000001',
        role: 'CUSTOMER',
        direction: 'RECEIVABLE',
        amountMinor: 250_000,
        businessDate: '2026-01-05',
        version: 1,
      },
    },
    'CUSTOMER',
  );
  const opnView = projectTradingHistoricalOpening('CUSTOMER', PARTY_ID, opnEnvelope);
  assert.equal(opnView.opening?.sourceNumber, 'OPN-000001');

  const ledger = decodeTradingLedger(
    {
      partyId: PARTY_ID,
      partyName: 'Rahim & Sons',
      openingBalance: zeroBalance,
      rows: [
        {
          journalEntryId: JE_ID,
          journalLineId: JL_ID,
          businessDate: '2026-01-05',
          sourceDocumentType: 'OPENING_BALANCE',
          sourceDocumentId: OPN_ID,
          sourceNumber: 'OPN-000001',
          account: 'AR',
          amountMinor: 250_000,
          debitMinor: 250_000,
          creditMinor: 0,
          runningBalanceMinor: 250_000,
        },
      ],
      closingBalance: custBalance,
      totalDebitMinor: 250_000,
      totalCreditMinor: 0,
      page: { nextCursor: null, hasMore: false },
    },
    'CUSTOMER',
    PARTY_ID,
  );
  const ledgerView = projectTradingRoleLedger('CUSTOMER', PARTY_ID, ledger);
  assert.equal(ledgerView.serverClosingNet.signedMinor, 250_000);
});

test('Phase 4A Worker partyValidation enforces role control accounts, non-customer filter blocks & batch bounds', () => {
  // Control account mapping matches D08 accounting direction
  assert.deepEqual(resolveOpeningControlAccount('CUSTOMER', 'RECEIVABLE'), {
    accountCode: 'AR',
    signedSign: 1,
  });
  assert.deepEqual(resolveOpeningControlAccount('CUSTOMER', 'PAYABLE'), {
    accountCode: 'CUSTOMER_ADVANCE',
    signedSign: -1,
  });
  assert.deepEqual(resolveOpeningControlAccount('SUPPLIER', 'PAYABLE'), {
    accountCode: 'AP',
    signedSign: -1,
  });
  assert.deepEqual(resolveOpeningControlAccount('SUPPLIER', 'RECEIVABLE'), {
    accountCode: 'SUPPLIER_ADVANCE',
    signedSign: 1,
  });
  assert.deepEqual(resolveOpeningControlAccount('VENDOR', 'PAYABLE'), {
    accountCode: 'VENDOR_PAYABLE',
    signedSign: -1,
  });
  assert.deepEqual(resolveOpeningControlAccount('VENDOR', 'RECEIVABLE'), {
    accountCode: 'VENDOR_ADVANCE',
    signedSign: 1,
  });

  // Supplier query with groupId or creditLimit sort MUST fail closed
  assert.throws(() => validatePartyListQuery(new URLSearchParams(`role=SUPPLIER&groupId=${GROUP_ID}`)));
  assert.throws(() => validatePartyListQuery(new URLSearchParams('role=SUPPLIER&sort=creditLimit')));
  assert.throws(() => validatePartyListQuery(new URLSearchParams('role=VENDOR&sort=groupName')));

  // Ledger query rejects reversed date range
  assert.throws(() => validatePartyLedgerQuery(new URLSearchParams('role=CUSTOMER&fromDate=2026-02-01&toDate=2026-01-01')));

  // Opening create / correction validation
  const opnIn = validatePartyOpeningCreateInput({
    role: 'SUPPLIER',
    direction: 'PAYABLE',
    amountMinor: 50_000,
    businessDate: '2026-01-10',
  });
  assert.equal(opnIn.role, 'SUPPLIER');
  const opnCorr = validatePartyOpeningCorrectionInput({
    role: 'SUPPLIER',
    expectedVersion: 1,
    direction: 'RECEIVABLE',
    amountMinor: 25_000,
    businessDate: '2026-01-11',
    reason: 'Corrected direction',
  });
  assert.equal(opnCorr.expectedVersion, 1);

  // Profile edit & import batch validators
  const prof = validatePartyV2ProfileEditInput({
    selectedRole: 'CUSTOMER',
    version: 2,
    name: 'Valid Name',
    roles: ['CUSTOMER'],
    phone: '01700001111',
    address: null,
    guardianName: null,
    nid: null,
    email: null,
    notes: null,
    customerGroupId: null,
    creditLimitMinor: null,
  });
  assert.equal(prof.version, 2);

  assert.throws(() => validatePartyImportBatch({ items: [] }));
});
