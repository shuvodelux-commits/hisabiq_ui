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
