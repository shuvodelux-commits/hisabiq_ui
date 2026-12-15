export declare function decodeCatalog(raw: unknown): {
  data: {
    units: Array<{ id: string; name: string; nameBn?: string | null; symbol?: string | null }>;
    brands: Array<{ id: string; name: string; nameBn?: string | null }>;
    categories: Array<{ id: string; name: string; nameBn?: string | null; parentId: string | null }>;
    features: Record<string, boolean>;
  };
};
export declare function decodeRemoveCatalogEntry(raw: unknown): { data: { outcome: 'DELETED' | 'ARCHIVED' } };
export declare function decodeCatalogMetadataV1(raw: unknown): {
  data: {
    units: Array<{ id: string; name: string; nameBn: string | null; symbol: string | null; version: number }>;
    brands: Array<{ id: string; name: string; nameBn: string | null; version: number }>;
    categories: Array<{ id: string; name: string; nameBn: string | null; parentId: string | null; version: number }>;
    features: Record<string, boolean>;
  };
};
export declare function decodeCatalogLifecycleV1(
  raw: unknown,
  expectedKind: 'unit' | 'brand' | 'category',
): { data: { kind: string; entries: Array<Record<string, unknown>> } };
export declare function decodeCatalogSettingsUsageV1(raw: unknown): { data: Record<string, unknown> };
export declare function decodeProduct(raw: unknown): { data: { id: string; [key: string]: unknown } };
export declare function decodeProductList(raw: unknown): {
  data: Array<Record<string, unknown>>;
  page: { nextCursor: string | null; hasMore: boolean };
  summary: { total: number; active: number; inactive: number; withoutBarcode: number };
};
export declare function decodeInventoryOverview(raw: unknown): { data: { stock: unknown[]; movements: unknown[] } };
export declare function decodeInventoryLotPage(raw: unknown): { data: { data: unknown[] } };
export declare function decodeInventoryAdjustments(raw: unknown): { data: unknown[] };
export declare function validateInventoryAdjustmentCommand(raw: unknown): {
  productId: string;
  qtyDelta: number;
  reason: 'DAMAGE' | 'RECOUNT' | 'THEFT_LOSS' | 'OTHER';
  note: string | null;
  businessDate?: string;
};
export declare function decodeInventoryAdjustmentResponse(
  raw: unknown,
  command: ReturnType<typeof validateInventoryAdjustmentCommand>,
): { data: Record<string, unknown> };
export declare function decodePartySetup(raw: unknown): {
  data: {
    groups: Array<{ id: string; name: string }>;
    features: { customerGroups: boolean; vendors: boolean };
    fields: { address: boolean; guardianName: boolean; nid: boolean; email: boolean; notes: boolean };
  };
};
export declare function decodeTradingPartyList(
  raw: unknown,
  selected: 'CUSTOMER' | 'SUPPLIER' | 'VENDOR',
): {
  data: Array<Record<string, unknown>>;
  page: { nextCursor: string | null; hasMore: boolean };
  summary: Record<string, number | null>;
};
export declare function decodeTradingPartyDetail(
  raw: unknown,
  selected: 'CUSTOMER' | 'SUPPLIER' | 'VENDOR',
): { data: Record<string, unknown> };
export declare function decodeHistoricalPartyOpening(
  raw: unknown,
  selected: 'CUSTOMER' | 'SUPPLIER' | 'VENDOR',
): { data: Record<string, unknown> | null };
export declare function decodeTradingLedger(
  raw: unknown,
  selected: 'CUSTOMER' | 'SUPPLIER' | 'VENDOR',
  partyId: string,
): {
  partyId: string;
  partyName: string;
  openingBalance: Record<string, unknown>;
  rows: Array<Record<string, unknown>>;
  closingBalance: Record<string, unknown>;
  totalDebitMinor: number;
  totalCreditMinor: number;
  page: { nextCursor: string | null; hasMore: boolean };
};
export declare function decodePartyV2CreateReceipt(
  raw: unknown,
  selected: 'CUSTOMER' | 'SUPPLIER' | 'VENDOR',
): { data: { id: string; version: number; selectedRole: string; status: string } };
export declare function decodePartyV2EditReceipt(
  raw: unknown,
  requestedId: string,
  selectedRole: 'CUSTOMER' | 'SUPPLIER' | 'VENDOR',
  submittedVersion: number,
): { data: { id: string; version: number; selectedRole: string; status: string } };
export declare function decodePartyV2StatusReceipt(
  raw: unknown,
  requestedId: string,
  selectedRole: 'CUSTOMER' | 'SUPPLIER' | 'VENDOR',
  submittedVersion: number,
  requestedStatus: 'ACTIVE' | 'INACTIVE',
): { data: { id: string; version: number; selectedRole: string; status: string } };
export declare function decodePurchaseSupplier(raw: unknown): { data: Record<string, unknown> };
export declare function decodePurchaseSupplierList(raw: unknown): {
  data: Array<Record<string, unknown>>;
  page: { nextCursor: string | null; hasMore: boolean };
  summary: Record<string, number | null>;
};
export declare function decodeMoneyAccountList(raw: unknown): {
  accounts: Array<{
    id: string;
    name: string;
    type: 'CASH' | 'BANK' | 'MFS' | 'LOAN';
    holderName: string | null;
    reference: string | null;
    isDrawer: boolean;
    status: 'ACTIVE' | 'INACTIVE';
    balanceMinor: number;
    openingAmountMinor: number | null;
    openingDate: string | null;
    version: number;
  }>;
  totalCashMinor: number;
  totalBankMinor: number;
  totalMfsMinor: number;
  totalLoanMinor: number;
};
export declare function decodeMoneyAccountStatement(raw: unknown): {
  accountId: string;
  accountName: string;
  type: 'CASH' | 'BANK' | 'MFS' | 'LOAN';
  openingBalanceMinor: number;
  closingBalanceMinor: number;
  totalInMinor: number;
  totalOutMinor: number;
  rows: Array<{
    journalLineId: string;
    businessDate: string;
    createdAt: string;
    sourceType: string;
    sourceNumber: string;
    sourceId: string | null;
    description: string;
    reference: string;
    amountMinor: number;
    debitMinor: number;
    creditMinor: number;
    runningBalanceMinor: number;
  }>;
  page: { nextCursor: string | null; hasMore: boolean };
};
export declare function recordVerifiedMoneyTransfer(
  accessToken: string,
  draft: Record<string, unknown>,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<Record<string, unknown>>;
export declare function recordSingleAccountCounterSettlement(
  accessToken: string,
  draft: Record<string, unknown>,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<{ kind: 'CUSTOMER_RECEIPT' | 'SUPPLIER_PAYMENT'; data: Record<string, unknown> }>;
export declare function fetchCashDay(accessToken: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
export declare function fetchCashHistory(
  accessToken: string,
  signal?: AbortSignal,
): Promise<{ rows: Array<Record<string, unknown>>; page: { nextCursor: string | null; hasMore: boolean } }>;
export declare function fetchCashAccounts(
  accessToken: string,
  signal?: AbortSignal,
): Promise<Array<Record<string, unknown>>>;
export declare function startCashDay(
  accessToken: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>>;
export declare function closeCashDay(
  accessToken: string,
  sessionId: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>>;
export declare function reopenCashDay(
  accessToken: string,
  sessionId: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>>;
export declare function resolveConnectedCashSessionEligibility(
  reader: {
    getSnapshot(): Record<string, unknown>;
    subscribe(listener: () => void): () => void;
    revalidateAccess(): Promise<void>;
  },
  accountId: string,
  businessDate?: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<{ mode: 'OPEN' | 'OFF' | 'NON_DRAWER'; sessionId: string | null; businessDate: string }>;
export declare function decodePosProductsForMode(
  raw: unknown,
  mode: 'LEGACY' | 'GLOBAL_V2',
): {
  items: Array<Record<string, unknown>>;
  nextCursor: string | null;
  negativeStockPolicy: 'BLOCK' | 'WARN' | 'ALLOW';
};
export declare function decodeCustomerStanding(raw: unknown): {
  data: {
    partyId: string | null;
    name: string | null;
    phone: string | null;
    dueMinor: number;
    advanceMinor: number;
    creditLimitMinor: number | null;
    openInvoices: Array<Record<string, unknown>>;
  };
};
export declare function decodeSaleDrafts(raw: unknown): { data: Array<Record<string, unknown>> };
export declare function decodeSavedSaleDraft(raw: unknown): { data: Record<string, unknown> };
export declare function decodeSaleDraftDetail(raw: unknown): {
  data: Record<string, unknown> & { version: number; updatedAt: string };
};
export declare function decodeSalesInvoices(raw: unknown): {
  items: Array<Record<string, unknown>>;
  nextCursor: string | null;
  totals: { salesMinor: number; receivedMinor: number; dueMinor: number; invoiceCount: number };
};
export declare function decodeSalesInvoiceDetail(raw: unknown): {
  data: Record<string, unknown> & {
    id: string;
    number: string;
    status: 'POSTED' | 'VOIDED';
    version: number;
    sourceQuotationId?: string;
    sourceQuotationNumber?: string;
    lines: Array<Record<string, unknown>>;
    payments: Array<Record<string, unknown>>;
    receipts: Array<Record<string, unknown>>;
  };
};
export declare function decodeReturnableSale(raw: unknown): {
  data: Record<string, unknown> & {
    saleId: string;
    lines: Array<Record<string, unknown>>;
    refundLimit: { perReturnMinor: number | null; perDayMinor: number | null; usedTodayMinor: number };
  };
};
export declare function decodeSalesReturnHistory(raw: unknown): {
  returns: Array<Record<string, unknown>>;
  nextCursor: string | null;
  totalValueMinor: number;
  totalRefundMinor: number;
};
export declare function decodeReturnablePurchase(raw: unknown): {
  data: Record<string, unknown> & {
    purchaseId: string;
    number: string;
    outstandingMinor: number;
    lines: Array<Record<string, unknown>>;
  };
};
export declare function decodePurchaseList(raw: unknown): {
  data: Array<Record<string, unknown>>;
  page: { nextCursor: string | null };
  summary: Record<string, unknown> & { purchaseCount: number };
};
export declare function decodePurchase(raw: unknown): {
  data: Record<string, unknown> & {
    id: string;
    number: string;
    version: number;
    status: 'POSTED' | 'VOIDED';
    lines: Array<Record<string, unknown>>;
    warnings: string[];
  };
};
export declare function decodePurchaseDraft(raw: unknown): {
  data: Record<string, unknown> & {
    id: string;
    version: number;
    deletedAt: string | null;
    recoverableUntilEpochMs: number | null;
  };
};
export declare function decodePurchaseDraftList(raw: unknown): {
  data: Array<Record<string, unknown>>;
};
export declare function decodePurchaseReturnHistory(raw: unknown): {
  returns: Array<Record<string, unknown>>;
  nextCursor: string | null;
  totalValueMinor: number;
  totalReceivedMinor: number;
};
export declare function decodeSupplierPaymentEnvelope(raw: unknown): Record<string, unknown> & {
  id: string;
  allocations: Array<{ purchaseId: string; purchaseNumber: string; amountMinor: number }>;
};
export declare function decodeSupplierPaymentList(raw: unknown): {
  data: Array<Record<string, unknown>>;
  page: { nextCursor: string | null; hasMore: boolean };
};
export declare function decodeExpenseCategoryEnvelope(raw: unknown): { data: Record<string, unknown> };
export declare function decodeExpenseCategoryListEnvelope(raw: unknown): { data: Array<Record<string, unknown>> };
export declare function decodeExpenseList(raw: unknown): {
  data: Array<Record<string, unknown>>;
  page: { nextCursor: string | null; hasMore: boolean };
  summary: Record<string, unknown>;
};
export declare function decodeExpenseDetailEnvelope(raw: unknown): {
  data: Record<string, unknown> & { payments: Array<Record<string, unknown>> };
};
export declare function decodeDashboardSummaryEnvelope(raw: unknown): { data: Record<string, unknown> };
export declare function decodeDaybook(raw: unknown): {
  data: Array<Record<string, unknown>>;
  page: { nextCursor: string | null; hasMore: boolean };
  summary: Record<string, unknown>;
};
export declare function decodeAuditLedger(raw: unknown): {
  data: Array<Record<string, unknown>>;
  page: { nextCursor: string | null; hasMore: boolean };
  summary: { totalMatching: number };
};
export declare function decodeGlobalSearchEnvelope(raw: unknown): {
  data: Record<string, unknown> & {
    quotations?: Array<{
      id: string;
      number: string;
      customerName: string;
      businessDate: string;
      validUntil: string;
      grandTotalMinor: number;
      status: string;
    }>;
    warrantyClaims?: Array<{
      id: string;
      number: string;
      customerName: string;
      productName: string;
      serialNo: string | null;
      status: string;
      claimDate: string;
    }>;
    reconciliations?: Array<{
      id: string;
      number: string;
      accountId: string;
      accountName: string;
      accountType: string;
      fromDate: string;
      toDate: string;
      status: string;
    }>;
  };
};
export declare function decodeQuotationList(raw: unknown): {
  items: Array<Record<string, unknown> & { id: string; number: string; status: string; displayStatus: string }>;
  nextCursor: string | null;
  summary: {
    totalCount: number;
    openCount: number;
    acceptedCount: number;
    convertedCount: number;
    quotedValueMinor: number;
  };
};
export declare function decodeQuotationDetailEnvelope(raw: unknown): {
  data: Record<string, unknown> & {
    id: string;
    number: string;
    status: string;
    displayStatus: string;
    version: number;
    lines: Array<Record<string, unknown>>;
  };
};
export declare function decodeQuotationDeleteEnvelope(
  raw: unknown,
  expectedId?: string,
): {
  data: { deleted: true; id: string; recycleEntryId: string };
};
export declare function decodeQuotationConversionPreviewEnvelope(raw: unknown): {
  data: {
    quotation: Record<string, unknown> & { id: string; number: string; status: string };
    partyStatus: 'ACTIVE' | 'INACTIVE' | 'MISSING' | 'WALK_IN';
    canConvert: boolean;
    warnings: Array<{ code: string; message: string; lineId?: string; productId?: string }>;
    lines: Array<Record<string, unknown>>;
  };
};
export declare function decodeRecordPurchaseSerialsEnvelope(raw: unknown): {
  data: {
    purchaseLineId: string;
    purchaseId: string;
    productId: string;
    recorded: number;
    expected: number;
    remaining: number;
    units: Array<Record<string, unknown>>;
  };
};
export declare function decodePurchaseSerialProgressEnvelope(raw: unknown): {
  data: {
    purchaseId: string;
    purchaseNumber: string;
    businessDate: string;
    status: 'POSTED' | 'VOIDED';
    lines: Array<{
      purchaseLineId: string;
      productId: string;
      displayName: string;
      qty: number;
      recorded: number;
      remaining: number;
      serials: Array<Record<string, unknown>>;
    }>;
  };
};
export declare function decodeAvailableSerialsEnvelope(raw: unknown): {
  data: {
    productId: string;
    items: Array<Record<string, unknown>>;
  };
};
export declare function decodeWarrantyLookupEnvelope(raw: unknown): {
  data: {
    serialMatches: Array<Record<string, unknown>>;
    saleLineMatches: Array<Record<string, unknown>>;
  };
};
export declare function decodeWarrantyClaimList(raw: unknown): {
  items: Array<Record<string, unknown> & { id: string; number: string; status: string }>;
  nextCursor: string | null;
  summary: {
    totalCount: number;
    openCount: number;
    receivedCount: number;
    sentToSupplierCount: number;
    settledCount: number;
    rejectedCount: number;
    activeLoanerCount: number;
  };
};
export declare function decodeWarrantyClaimDetailEnvelope(raw: unknown): {
  data: Record<string, unknown> & {
    id: string;
    number: string;
    status: string;
    version: number;
    events: Array<Record<string, unknown>>;
  };
};
export declare function decodeReconciliationListEnvelope(raw: unknown): {
  data: {
    rows: Array<{
      id: string;
      number: string;
      accountId: string;
      accountName: string;
      accountType: string;
      fromDate: string;
      toDate: string;
      status: string;
      differenceMinor: number | null;
      completedAt: string | null;
      version: number;
    }>;
    page: { nextCursor: string | null; hasMore: boolean };
  };
};
export declare function decodeReconciliationWorkspaceEnvelope(raw: unknown): {
  data: {
    id: string;
    number: string;
    accountId: string;
    accountName: string;
    accountType: string;
    fromDate: string;
    toDate: string;
    status: string;
    note: string | null;
    completedAt: string | null;
    completedByName: string | null;
    reopenedAt: string | null;
    reopenedByName: string | null;
    reopenReason: string | null;
    version: number;
    files: Array<{
      fileId: string;
      fileName: string;
      mimeType: string;
      sha256Hex: string;
      parseStatus: string;
      byteSize: number;
      importedAt: string | null;
      uploadedAt: string;
    }>;
    ledgerRows: Array<{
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
      matchState: string | null;
      statementLineId: string | null;
    }>;
    statementRows: Array<{
      statementLineId: string;
      lineNo: number;
      businessDate: string;
      description: string;
      reference: string | null;
      amountMinor: number;
      balanceMinor: number | null;
      editedByUser: boolean;
      matchId: string | null;
      matchState: string | null;
      journalLineId: string | null;
    }>;
    suggestions: Array<{
      journalLineId: string;
      statementLineId: string;
      score: number;
      reasons: Array<{ label: string; detail: string; ok: boolean }>;
    }>;
    conflicts: Array<{
      journalLineId: string;
      statementLineId: string;
      reference: string;
      ledgerAmountMinor: number;
      statementAmountMinor: number;
    }>;
    summary: {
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
    };
    changedSinceCompletion: Array<{
      journalLineId: string;
      changeKind: 'ADDED' | 'REMOVED';
      businessDate: string;
      sourceType: string;
      sourceNumber: string;
      amountMinor: number;
    }>;
  };
};
export declare function decodeStatementPreviewEnvelope(raw: unknown): {
  data: {
    reconciliationId: string;
    fileId: string;
    fileName: string;
    mimeType: string;
    sha256Hex: string;
    byteSize: number;
    parseStatus: string;
    fromDate: string | null;
    toDate: string | null;
    openingBalanceMinor: number | null;
    closingBalanceMinor: number | null;
    lines: Array<{
      lineNo: number;
      businessDate: string;
      description: string;
      reference: string | null;
      amountMinor: number;
      balanceMinor: number | null;
      editedByUser: boolean;
    }>;
    problems: Array<{ lineNo: number | null; code: string; message: string }>;
  };
};

