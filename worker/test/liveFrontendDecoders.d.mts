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
