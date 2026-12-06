import { DomainError } from '../http/envelope.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';
import {
  MAX_CATEGORY_DEPTH,
  assertCatalogKind,
  assertPositiveVersion,
  buildDefaultCatalogFeatures,
  normalizeCatalogName,
  normalizeCatalogNameBn,
  normalizeCatalogNameKey,
  normalizeUnitSymbol,
  type CatalogFeaturesDto,
  type CatalogKind,
  type CatalogLifecycleKind,
  type CatalogLifecycleState,
} from '../domain/catalogValidation.ts';

export interface CatalogStoreContext {
  sql: SqlStorage;
  transactionSync: <T>(fn: () => T) => T;
  writeAudit: (eventType: string, sourceId: string, actorId: string, payload: unknown, nowIso: string) => void;
}

export interface LegacyCatalogView {
  units: Array<{ id: string; name: string; nameBn: string | null; symbol: string | null }>;
  brands: Array<{ id: string; name: string; nameBn: string | null }>;
  categories: Array<{ id: string; name: string; nameBn: string | null; parentId: string | null }>;
  features: CatalogFeaturesDto;
}

export interface CatalogMetadataV1View {
  units: Array<{ id: string; name: string; nameBn: string | null; symbol: string | null; version: number }>;
  brands: Array<{ id: string; name: string; nameBn: string | null; version: number }>;
  categories: Array<{
    id: string;
    name: string;
    nameBn: string | null;
    parentId: string | null;
    version: number;
  }>;
  features: CatalogFeaturesDto;
}

export interface CatalogLifecycleV1View {
  kind: CatalogLifecycleKind;
  entries: Array<Record<string, unknown>>;
}

export interface CatalogSettingsUsageV1View {
  units: Array<{ id: string; productCount: number }>;
  brands: Array<{ id: string; productCount: number }>;
  categories: Array<{
    id: string;
    directProductCount: number;
    subtreeProductCount: number;
    parentState: 'root' | 'present' | 'unresolved';
  }>;
  unresolved: {
    unitIds: string[];
    brandIds: string[];
    categoryIds: string[];
    parentIds: string[];
  };
}

interface UnitRow {
  [key: string]: SqlStorageValue;
  id: string;
  name: string;
  name_norm: string;
  name_bn: string | null;
  symbol: string | null;
  state: CatalogLifecycleState;
  archived_at: string | null;
  version: number;
}

interface BrandRow {
  [key: string]: SqlStorageValue;
  id: string;
  name: string;
  name_norm: string;
  name_bn: string | null;
  state: CatalogLifecycleState;
  archived_at: string | null;
  version: number;
}

interface CategoryRow {
  [key: string]: SqlStorageValue;
  id: string;
  name: string;
  name_norm: string;
  name_bn: string | null;
  parent_id: string | null;
  state: CatalogLifecycleState;
  archived_at: string | null;
  version: number;
}

export function ensureDefaultLocation(sql: SqlStorage, nowIso: string): { id: string; name: string } {
  const existing = sql
    .exec<{ id: string; name: string }>(
      "SELECT id, name FROM locations WHERE is_default = 1 AND status = 'ACTIVE' LIMIT 1",
    )
    .toArray();
  if (existing.length > 0) return existing[0];

  const anyLoc = sql
    .exec<{ id: string; name: string }>("SELECT id, name FROM locations WHERE status = 'ACTIVE' LIMIT 1")
    .toArray();
  if (anyLoc.length > 0) return anyLoc[0];

  const id = generateUlid();
  sql.exec(
    `INSERT OR IGNORE INTO locations (id, code, name, is_default, status, created_at)
     VALUES (?, 'MAIN', 'Main Store', 1, 'ACTIVE', ?)`,
    id,
    nowIso,
  );
  return sql.exec<{ id: string; name: string }>("SELECT id, name FROM locations WHERE code = 'MAIN' LIMIT 1").one();
}

/**
 * Seeds the default 'Piece' unit AT MOST ONCE per tenant (tracked via tenant_meta.default_units_seeded).
 * Never resurrects 'Piece' after an owner explicitly deletes it.
 */
export function seedDefaultUnitsOnce(sql: SqlStorage, nowIso: string): void {
  const seeded = sql
    .exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'default_units_seeded'")
    .toArray();
  if (seeded.length > 0) return;

  const count = sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM units').one().c;
  if (count === 0) {
    sql.exec(
      `INSERT OR IGNORE INTO units (id, name, name_norm, name_bn, symbol, state, archived_at, version, created_at, updated_at)
       VALUES (?, 'Piece', 'piece', 'পিস', 'pcs', 'ACTIVE', NULL, 1, ?, ?)`,
      generateUlid(),
      nowIso,
      nowIso,
    );
  }
  sql.exec(
    `INSERT INTO tenant_meta (key, value) VALUES ('default_units_seeded', '1')
     ON CONFLICT(key) DO UPDATE SET value = '1'`,
  );
}

export function readLegacyCatalog(sql: SqlStorage): LegacyCatalogView {
  const units = sql
    .exec<UnitRow>(
      "SELECT id, name, name_norm, name_bn, symbol, state, archived_at, version FROM units WHERE state = 'ACTIVE' ORDER BY name COLLATE NOCASE ASC, id ASC",
    )
    .toArray()
    .map((u) => ({ id: u.id, name: u.name, nameBn: u.name_bn, symbol: u.symbol }));

  const brands = sql
    .exec<BrandRow>(
      "SELECT id, name, name_norm, name_bn, state, archived_at, version FROM brands WHERE state = 'ACTIVE' ORDER BY name COLLATE NOCASE ASC, id ASC",
    )
    .toArray()
    .map((b) => ({ id: b.id, name: b.name, nameBn: b.name_bn }));

  const categories = sql
    .exec<CategoryRow>(
      "SELECT id, name, name_norm, name_bn, parent_id, state, archived_at, version FROM categories WHERE state = 'ACTIVE' ORDER BY name COLLATE NOCASE ASC, id ASC",
    )
    .toArray()
    .map((c) => ({ id: c.id, name: c.name, nameBn: c.name_bn, parentId: c.parent_id }));

  return {
    units,
    brands,
    categories,
    features: buildDefaultCatalogFeatures(),
  };
}

export function readCatalogMetadataV1(sql: SqlStorage): CatalogMetadataV1View {
  const units = sql
    .exec<UnitRow>(
      "SELECT id, name, name_norm, name_bn, symbol, state, archived_at, version FROM units WHERE state = 'ACTIVE' ORDER BY name COLLATE NOCASE ASC, id ASC",
    )
    .toArray()
    .map((u) => ({
      id: u.id,
      name: u.name,
      nameBn: u.name_bn,
      symbol: u.symbol,
      version: u.version,
    }));

  const brands = sql
    .exec<BrandRow>(
      "SELECT id, name, name_norm, name_bn, state, archived_at, version FROM brands WHERE state = 'ACTIVE' ORDER BY name COLLATE NOCASE ASC, id ASC",
    )
    .toArray()
    .map((b) => ({
      id: b.id,
      name: b.name,
      nameBn: b.name_bn,
      version: b.version,
    }));

  const categories = sql
    .exec<CategoryRow>(
      "SELECT id, name, name_norm, name_bn, parent_id, state, archived_at, version FROM categories WHERE state = 'ACTIVE' ORDER BY name COLLATE NOCASE ASC, id ASC",
    )
    .toArray()
    .map((c) => ({
      id: c.id,
      name: c.name,
      nameBn: c.name_bn,
      parentId: c.parent_id,
      version: c.version,
    }));

  return {
    units,
    brands,
    categories,
    features: buildDefaultCatalogFeatures(),
  };
}

export function catalogManagePermission(kind: CatalogKind): string {
  if (kind === 'units') return 'catalog.unit.manage';
  if (kind === 'brands') return 'catalog.brand.manage';
  return 'catalog.category.manage';
}

function assertUniqueActiveName(
  sql: SqlStorage,
  kind: CatalogKind,
  nameNorm: string,
  parentId: string | null,
  excludeId?: string,
): void {
  if (kind === 'categories') {
    const rows = sql
      .exec<{ id: string }>(
        `SELECT id FROM categories
         WHERE name_norm = ? AND COALESCE(parent_id, '') = COALESCE(?, '') AND state != 'ARCHIVED'`,
        nameNorm,
        parentId,
      )
      .toArray();
    if (rows.some((r) => r.id !== excludeId)) {
      throw new DomainError('DUPLICATE_NAME', 'A category with this name already exists at this level', 409, {
        field: 'name',
      });
    }
    return;
  }
  const table = kind === 'units' ? 'units' : 'brands';
  const rows = sql
    .exec<{ id: string }>(`SELECT id FROM ${table} WHERE name_norm = ? AND state != 'ARCHIVED'`, nameNorm)
    .toArray();
  if (rows.some((r) => r.id !== excludeId)) {
    throw new DomainError(
      'DUPLICATE_NAME',
      `An active ${kind === 'units' ? 'unit' : 'brand'} with this name already exists`,
      409,
      { field: 'name' },
    );
  }
}

function assertActiveParentCategory(sql: SqlStorage, parentId: string | null): void {
  if (parentId === null) return;
  if (!isUlid(parentId)) {
    throw new DomainError('VALIDATION_ERROR', 'parentId must be a valid ULID or null', 400, {
      field: 'parentId',
    });
  }
  const rows = sql
    .exec<{ id: string; state: string; parent_id: string | null }>(
      'SELECT id, state, parent_id FROM categories WHERE id = ?',
      parentId,
    )
    .toArray();
  if (rows.length === 0) {
    throw new DomainError('NOT_FOUND', 'Parent category not found', 404, { field: 'parentId' });
  }
  if (rows[0].state !== 'ACTIVE') {
    throw new DomainError('VALIDATION_ERROR', 'Parent category must be ACTIVE', 400, { field: 'parentId' });
  }

  // Enforce bounded hierarchy depth (prevents deep-chain recursion / CPU DoS)
  let depth = 1; // new child will be at depth + 1
  let cursor: string | null = rows[0].parent_id;
  const visited = new Set<string>([parentId]);
  while (cursor !== null) {
    depth += 1;
    if (depth >= MAX_CATEGORY_DEPTH) {
      throw new DomainError(
        'VALIDATION_ERROR',
        `Category nesting exceeds maximum allowed depth (${MAX_CATEGORY_DEPTH})`,
        400,
        { field: 'parentId' },
      );
    }
    if (visited.has(cursor)) {
      throw new DomainError('VALIDATION_ERROR', 'Category hierarchy cycle detected', 400, { field: 'parentId' });
    }
    visited.add(cursor);
    const anc = sql.exec<{ parent_id: string | null }>('SELECT parent_id FROM categories WHERE id = ?', cursor).toArray();
    cursor = anc.length > 0 ? anc[0].parent_id : null;
  }
}

export function createCatalogEntryTx(
  ctx: CatalogStoreContext,
  actorId: string,
  kindRaw: string,
  body: Record<string, unknown>,
  allowMetadata: boolean,
): { id: string } {
  const kind = assertCatalogKind(kindRaw);

  if (allowMetadata) {
    const allowedMeta =
      kind === 'units'
        ? new Set(['name', 'nameBn', 'symbol'])
        : kind === 'categories'
          ? new Set(['name', 'nameBn', 'parentId'])
          : new Set(['name', 'nameBn']);
    for (const k of Object.keys(body)) {
      if (!allowedMeta.has(k)) {
        throw new DomainError('VALIDATION_ERROR', `Unsupported field on metadata-v1 create: ${k}`, 400, { field: k });
      }
    }
    if (kind === 'categories' && !Object.prototype.hasOwnProperty.call(body, 'parentId')) {
      throw new DomainError('VALIDATION_ERROR', 'parentId is required (ULID or null) for categories', 400, {
        field: 'parentId',
      });
    }
  } else {
    const allowedLegacy = kind === 'categories' ? new Set(['name', 'parentId']) : new Set(['name']);
    for (const k of Object.keys(body)) {
      if (!allowedLegacy.has(k)) {
        throw new DomainError('VALIDATION_ERROR', `Unsupported field on legacy catalog create: ${k}`, 400, {
          field: k,
        });
      }
    }
  }

  const name = normalizeCatalogName(body.name);
  const nameNorm = normalizeCatalogNameKey(name);

  let nameBn: string | null = null;
  let symbol: string | null = null;
  let parentId: string | null = null;

  if (allowMetadata) {
    if (Object.prototype.hasOwnProperty.call(body, 'nameBn') && body.nameBn !== undefined) {
      nameBn = normalizeCatalogNameBn(body.nameBn);
    }
    if (kind === 'units' && Object.prototype.hasOwnProperty.call(body, 'symbol') && body.symbol !== undefined) {
      symbol = normalizeUnitSymbol(body.symbol);
    }
  }

  if (kind === 'categories') {
    if (body.parentId !== undefined && body.parentId !== null) {
      if (typeof body.parentId !== 'string' || !isUlid(body.parentId)) {
        throw new DomainError('VALIDATION_ERROR', 'parentId must be a valid ULID or null', 400, {
          field: 'parentId',
        });
      }
      parentId = body.parentId;
    }
  }

  const id = generateUlid();
  const nowIso = new Date().toISOString();

  ctx.transactionSync(() => {
    if (kind === 'categories') {
      assertActiveParentCategory(ctx.sql, parentId);
    }
    assertUniqueActiveName(ctx.sql, kind, nameNorm, parentId);

    if (kind === 'units') {
      ctx.sql.exec(
        `INSERT INTO units (id, name, name_norm, name_bn, symbol, state, archived_at, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'ACTIVE', NULL, 1, ?, ?)`,
        id,
        name,
        nameNorm,
        nameBn,
        symbol,
        nowIso,
        nowIso,
      );
      // Mark default_units_seeded so creating a custom unit never later triggers auto-seeding 'Piece'
      ctx.sql.exec(
        `INSERT INTO tenant_meta (key, value) VALUES ('default_units_seeded', '1')
         ON CONFLICT(key) DO UPDATE SET value = '1'`,
      );
    } else if (kind === 'brands') {
      ctx.sql.exec(
        `INSERT INTO brands (id, name, name_norm, name_bn, state, archived_at, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'ACTIVE', NULL, 1, ?, ?)`,
        id,
        name,
        nameNorm,
        nameBn,
        nowIso,
        nowIso,
      );
    } else {
      ctx.sql.exec(
        `INSERT INTO categories (id, name, name_norm, name_bn, parent_id, state, archived_at, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'ACTIVE', NULL, 1, ?, ?)`,
        id,
        name,
        nameNorm,
        nameBn,
        parentId,
        nowIso,
        nowIso,
      );
    }

    ctx.writeAudit(`catalog.${kind}.created`, id, actorId, { kind, name, nameBn, symbol, parentId }, nowIso);
  });

  return { id };
}

export function renameCatalogEntryTx(
  ctx: CatalogStoreContext,
  actorId: string,
  kindRaw: string,
  entryId: string,
  body: Record<string, unknown>,
): void {
  const kind = assertCatalogKind(kindRaw);
  if (!isUlid(entryId)) {
    throw new DomainError('VALIDATION_ERROR', 'Catalog entry ID must be a valid ULID', 400);
  }
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'name') {
    throw new DomainError('VALIDATION_ERROR', 'Legacy rename accepts only the name field', 400);
  }
  const name = normalizeCatalogName(body.name);
  const nameNorm = normalizeCatalogNameKey(name);
  const nowIso = new Date().toISOString();

  ctx.transactionSync(() => {
    const table = kind;
    const rows = ctx.sql
      .exec<{ id: string; state: string; parent_id?: string | null }>(
        kind === 'categories'
          ? 'SELECT id, state, parent_id FROM categories WHERE id = ?'
          : `SELECT id, state FROM ${table} WHERE id = ?`,
        entryId,
      )
      .toArray();
    if (rows.length === 0) {
      throw new DomainError('NOT_FOUND', `Catalog ${kind} entry not found`, 404);
    }
    if (rows[0].state === 'ARCHIVED') {
      throw new DomainError('CONFLICT', 'Archived catalog entries cannot be renamed', 409);
    }
    assertUniqueActiveName(ctx.sql, kind, nameNorm, rows[0].parent_id ?? null, entryId);
    ctx.sql.exec(
      `UPDATE ${table} SET name = ?, name_norm = ?, version = version + 1, updated_at = ? WHERE id = ?`,
      name,
      nameNorm,
      nowIso,
      entryId,
    );
    ctx.writeAudit(`catalog.${kind}.renamed`, entryId, actorId, { kind, name }, nowIso);
  });
}

export function patchCatalogMetadataV1Tx(
  ctx: CatalogStoreContext,
  actorId: string,
  kindRaw: string,
  entryId: string,
  body: Record<string, unknown>,
): void {
  const kind = assertCatalogKind(kindRaw);
  if (!isUlid(entryId)) {
    throw new DomainError('VALIDATION_ERROR', 'Catalog entry ID must be a valid ULID', 400);
  }
  const expectedVersion = assertPositiveVersion(body.expectedVersion);
  const allowed =
    kind === 'units' ? new Set(['expectedVersion', 'nameBn', 'symbol']) : new Set(['expectedVersion', 'nameBn']);
  for (const k of Object.keys(body)) {
    if (!allowed.has(k)) {
      throw new DomainError('VALIDATION_ERROR', `Unsupported field on metadata PATCH: ${k}`, 400, { field: k });
    }
  }
  const hasNameBn = Object.prototype.hasOwnProperty.call(body, 'nameBn');
  const hasSymbol = Object.prototype.hasOwnProperty.call(body, 'symbol');
  if (!hasNameBn && !hasSymbol) {
    throw new DomainError('VALIDATION_ERROR', 'At least one metadata field (nameBn or symbol) is required', 400);
  }
  const nextNameBn = hasNameBn ? normalizeCatalogNameBn(body.nameBn) : undefined;
  const nextSymbol = hasSymbol ? normalizeUnitSymbol(body.symbol) : undefined;
  const nowIso = new Date().toISOString();

  ctx.transactionSync(() => {
    const table = kind;
    const rows = ctx.sql
      .exec<{ id: string; state: string; version: number; name_bn: string | null; symbol?: string | null }>(
        kind === 'units'
          ? 'SELECT id, state, version, name_bn, symbol FROM units WHERE id = ?'
          : `SELECT id, state, version, name_bn FROM ${table} WHERE id = ?`,
        entryId,
      )
      .toArray();
    if (rows.length === 0) {
      throw new DomainError('NOT_FOUND', `Catalog ${kind} entry not found`, 404);
    }
    const row = rows[0];
    if (row.state === 'ARCHIVED') {
      throw new DomainError('CONFLICT', 'Archived catalog entries cannot be edited', 409);
    }
    if (row.version !== expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Catalog entry was modified concurrently', 409);
    }

    const finalNameBn = hasNameBn ? nextNameBn! : row.name_bn;
    if (kind === 'units') {
      const finalSymbol = hasSymbol ? nextSymbol! : (row.symbol ?? null);
      ctx.sql.exec(
        'UPDATE units SET name_bn = ?, symbol = ?, version = version + 1, updated_at = ? WHERE id = ?',
        finalNameBn,
        finalSymbol,
        nowIso,
        entryId,
      );
    } else {
      ctx.sql.exec(
        `UPDATE ${table} SET name_bn = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        finalNameBn,
        nowIso,
        entryId,
      );
    }
    ctx.writeAudit(
      `catalog.${kind}.metadata_patched`,
      entryId,
      actorId,
      {
        kind,
        expectedVersion,
        nameBn: finalNameBn,
        ...(kind === 'units' ? { symbol: hasSymbol ? nextSymbol : row.symbol } : {}),
      },
      nowIso,
    );
  });
}

export function fullEditCatalogMetadataV1Tx(
  ctx: CatalogStoreContext,
  actorId: string,
  kindRaw: string,
  entryId: string,
  body: Record<string, unknown>,
): void {
  const kind = assertCatalogKind(kindRaw);
  if (!isUlid(entryId)) {
    throw new DomainError('VALIDATION_ERROR', 'Catalog entry ID must be a valid ULID', 400);
  }
  const expectedVersion = assertPositiveVersion(body.expectedVersion);
  const allowed =
    kind === 'units'
      ? new Set(['expectedVersion', 'name', 'nameBn', 'symbol'])
      : new Set(['expectedVersion', 'name', 'nameBn']);
  for (const k of Object.keys(body)) {
    if (!allowed.has(k)) {
      throw new DomainError('VALIDATION_ERROR', `Unsupported field on full-edit PATCH: ${k}`, 400, { field: k });
    }
  }
  const name = normalizeCatalogName(body.name);
  const nameNorm = normalizeCatalogNameKey(name);
  const hasNameBn = Object.prototype.hasOwnProperty.call(body, 'nameBn');
  const hasSymbol = Object.prototype.hasOwnProperty.call(body, 'symbol');
  const nextNameBn = hasNameBn ? normalizeCatalogNameBn(body.nameBn) : undefined;
  const nextSymbol = hasSymbol ? normalizeUnitSymbol(body.symbol) : undefined;
  const nowIso = new Date().toISOString();

  ctx.transactionSync(() => {
    const table = kind;
    const rows = ctx.sql
      .exec<{
        id: string;
        state: string;
        version: number;
        name_bn: string | null;
        symbol?: string | null;
        parent_id?: string | null;
      }>(
        kind === 'units'
          ? 'SELECT id, state, version, name_bn, symbol FROM units WHERE id = ?'
          : kind === 'categories'
            ? 'SELECT id, state, version, name_bn, parent_id FROM categories WHERE id = ?'
            : 'SELECT id, state, version, name_bn FROM brands WHERE id = ?',
        entryId,
      )
      .toArray();
    if (rows.length === 0) {
      throw new DomainError('NOT_FOUND', `Catalog ${kind} entry not found`, 404);
    }
    const row = rows[0];
    if (row.state === 'ARCHIVED') {
      throw new DomainError('CONFLICT', 'Archived catalog entries cannot be edited', 409);
    }
    if (row.version !== expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Catalog entry was modified concurrently', 409);
    }

    assertUniqueActiveName(ctx.sql, kind, nameNorm, row.parent_id ?? null, entryId);
    const finalNameBn = hasNameBn ? nextNameBn! : row.name_bn;

    if (kind === 'units') {
      const finalSymbol = hasSymbol ? nextSymbol! : (row.symbol ?? null);
      ctx.sql.exec(
        `UPDATE units
         SET name = ?, name_norm = ?, name_bn = ?, symbol = ?, version = version + 1, updated_at = ?
         WHERE id = ?`,
        name,
        nameNorm,
        finalNameBn,
        finalSymbol,
        nowIso,
        entryId,
      );
    } else {
      ctx.sql.exec(
        `UPDATE ${table}
         SET name = ?, name_norm = ?, name_bn = ?, version = version + 1, updated_at = ?
         WHERE id = ?`,
        name,
        nameNorm,
        finalNameBn,
        nowIso,
        entryId,
      );
    }
    ctx.writeAudit(
      `catalog.${kind}.full_edited`,
      entryId,
      actorId,
      { kind, expectedVersion, name, nameBn: finalNameBn },
      nowIso,
    );
  });
}

export function removeCatalogEntryTx(
  ctx: CatalogStoreContext,
  actorId: string,
  kindRaw: string,
  entryId: string,
): { outcome: 'DELETED' | 'ARCHIVED' } {
  const kind = assertCatalogKind(kindRaw);
  if (!isUlid(entryId)) {
    throw new DomainError('VALIDATION_ERROR', 'Catalog entry ID must be a valid ULID', 400);
  }
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const table = kind;
    const rows = ctx.sql
      .exec<{ id: string; name: string; state: string }>(`SELECT id, name, state FROM ${table} WHERE id = ?`, entryId)
      .toArray();
    if (rows.length === 0) {
      throw new DomainError('NOT_FOUND', `Catalog ${kind} entry not found`, 404);
    }
    if (rows[0].state === 'ARCHIVED') {
      throw new DomainError('CONFLICT', 'Catalog entry is already archived', 409);
    }

    // Count ALL referencing rows (including soft-deleted products) so FK constraints are never violated
    let refCount = 0;
    if (kind === 'units') {
      const prodUnitRefs = ctx.sql
        .exec<{ c: number }>(
          `SELECT COUNT(DISTINCT pid) AS c FROM (
             SELECT id AS pid FROM products WHERE base_unit_id = ? OR conversion_unit_id = ?
             UNION
             SELECT product_id AS pid FROM product_unit_profiles WHERE unit_id = ?
           )`,
          entryId,
          entryId,
          entryId,
        )
        .one().c;
      const quotationUnitRefs = ctx.sql
        .exec<{ c: number }>('SELECT COUNT(*) AS c FROM quotation_lines WHERE unit_id = ?', entryId)
        .one().c;
      refCount = prodUnitRefs + quotationUnitRefs;
    } else if (kind === 'brands') {
      refCount = ctx.sql
        .exec<{ c: number }>('SELECT COUNT(*) AS c FROM products WHERE brand_id = ?', entryId)
        .one().c;
    } else {
      const prodRefs = ctx.sql
        .exec<{ c: number }>('SELECT COUNT(*) AS c FROM products WHERE category_id = ?', entryId)
        .one().c;
      const childRefs = ctx.sql
        .exec<{ c: number }>('SELECT COUNT(*) AS c FROM categories WHERE parent_id = ?', entryId)
        .one().c;
      refCount = prodRefs + childRefs;
    }

    if (refCount > 0) {
      ctx.sql.exec(
        `UPDATE ${table} SET state = 'ARCHIVED', archived_at = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        nowIso,
        nowIso,
        entryId,
      );
      ctx.writeAudit(`catalog.${kind}.archived`, entryId, actorId, { kind, refCount }, nowIso);
      return { outcome: 'ARCHIVED' as const };
    }

    ctx.sql.exec(`DELETE FROM ${table} WHERE id = ?`, entryId);
    ctx.writeAudit(`catalog.${kind}.deleted`, entryId, actorId, { kind }, nowIso);
    return { outcome: 'DELETED' as const };
  });
}

export function readCatalogLifecycleV1(sql: SqlStorage, kindRaw: string): CatalogLifecycleV1View {
  const kind = assertCatalogKind(kindRaw);
  if (kind === 'units') {
    const rows = sql
      .exec<UnitRow>(
        'SELECT id, name, name_norm, name_bn, symbol, state, archived_at, version FROM units ORDER BY name COLLATE NOCASE ASC, id ASC',
      )
      .toArray();
    return {
      kind: 'unit',
      entries: rows.map((u) => ({
        id: u.id,
        name: u.name,
        nameBn: u.name_bn,
        version: u.version,
        state: u.state,
        archivedAt: u.state === 'ARCHIVED' ? u.archived_at : null,
        symbol: u.symbol,
      })),
    };
  }
  if (kind === 'brands') {
    const rows = sql
      .exec<BrandRow>(
        'SELECT id, name, name_norm, name_bn, state, archived_at, version FROM brands ORDER BY name COLLATE NOCASE ASC, id ASC',
      )
      .toArray();
    return {
      kind: 'brand',
      entries: rows.map((b) => ({
        id: b.id,
        name: b.name,
        nameBn: b.name_bn,
        version: b.version,
        state: b.state,
        archivedAt: b.state === 'ARCHIVED' ? b.archived_at : null,
      })),
    };
  }
  const rows = sql
    .exec<CategoryRow>(
      'SELECT id, name, name_norm, name_bn, parent_id, state, archived_at, version FROM categories ORDER BY name COLLATE NOCASE ASC, id ASC',
    )
    .toArray();
  return {
    kind: 'category',
    entries: rows.map((c) => ({
      id: c.id,
      name: c.name,
      nameBn: c.name_bn,
      version: c.version,
      state: c.state,
      archivedAt: c.state === 'ARCHIVED' ? c.archived_at : null,
      parentId: c.parent_id,
    })),
  };
}

export function readCatalogSettingsUsageV1(sql: SqlStorage): CatalogSettingsUsageV1View {
  const unitRows = sql.exec<{ id: string }>('SELECT id FROM units ORDER BY id ASC').toArray();
  const brandRows = sql.exec<{ id: string }>('SELECT id FROM brands ORDER BY id ASC').toArray();
  const categoryRows = sql
    .exec<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM categories ORDER BY id ASC')
    .toArray();

  const knownUnitIds = new Set(unitRows.map((r) => r.id));
  const knownBrandIds = new Set(brandRows.map((r) => r.id));
  const knownCategoryIds = new Set(categoryRows.map((r) => r.id));

  const unitRefSets = new Map<string, Set<string>>();
  for (const u of unitRows) unitRefSets.set(u.id, new Set());
  const unresolvedUnits = new Set<string>();

  const prodRows = sql
    .exec<{
      id: string;
      base_unit_id: string | null;
      conversion_unit_id: string | null;
      brand_id: string | null;
      category_id: string | null;
    }>('SELECT id, base_unit_id, conversion_unit_id, brand_id, category_id FROM products WHERE deleted_at IS NULL')
    .toArray();

  const brandRefSets = new Map<string, Set<string>>();
  for (const b of brandRows) brandRefSets.set(b.id, new Set());
  const unresolvedBrands = new Set<string>();

  const directCatRefSets = new Map<string, Set<string>>();
  for (const c of categoryRows) directCatRefSets.set(c.id, new Set());
  const unresolvedCategories = new Set<string>();

  for (const p of prodRows) {
    for (const uid of [p.base_unit_id, p.conversion_unit_id]) {
      if (!uid) continue;
      if (knownUnitIds.has(uid)) unitRefSets.get(uid)!.add(p.id);
      else if (isUlid(uid)) unresolvedUnits.add(uid);
    }
    if (p.brand_id) {
      if (knownBrandIds.has(p.brand_id)) brandRefSets.get(p.brand_id)!.add(p.id);
      else if (isUlid(p.brand_id)) unresolvedBrands.add(p.brand_id);
    }
    if (p.category_id) {
      if (knownCategoryIds.has(p.category_id)) directCatRefSets.get(p.category_id)!.add(p.id);
      else if (isUlid(p.category_id)) unresolvedCategories.add(p.category_id);
    }
  }

  const profileRefs = sql
    .exec<{ product_id: string; unit_id: string }>(
      `SELECT pup.product_id, pup.unit_id
       FROM product_unit_profiles pup
       JOIN products p ON p.id = pup.product_id
       WHERE p.deleted_at IS NULL`,
    )
    .toArray();
  for (const ref of profileRefs) {
    if (knownUnitIds.has(ref.unit_id)) unitRefSets.get(ref.unit_id)!.add(ref.product_id);
    else if (isUlid(ref.unit_id)) unresolvedUnits.add(ref.unit_id);
  }

  const childrenByParent = new Map<string, string[]>();
  const unresolvedParents = new Set<string>();
  for (const c of categoryRows) {
    if (c.parent_id !== null) {
      if (knownCategoryIds.has(c.parent_id)) {
        const list = childrenByParent.get(c.parent_id) ?? [];
        list.push(c.id);
        childrenByParent.set(c.parent_id, list);
      } else if (isUlid(c.parent_id)) {
        unresolvedParents.add(c.parent_id);
      }
    }
  }

  // Iterative BFS subtree aggregation (stack-safe and cycle-safe)
  const subtreeCountByCat = new Map<string, number>();
  for (const c of categoryRows) {
    const visited = new Set<string>([c.id]);
    const queue: string[] = [c.id];
    const products = new Set<string>();
    while (queue.length > 0) {
      const curr = queue.shift()!;
      for (const pid of directCatRefSets.get(curr) ?? []) {
        products.add(pid);
      }
      for (const childId of childrenByParent.get(curr) ?? []) {
        if (!visited.has(childId)) {
          visited.add(childId);
          queue.push(childId);
        }
      }
    }
    subtreeCountByCat.set(c.id, products.size);
  }

  return {
    units: unitRows.map((u) => ({ id: u.id, productCount: unitRefSets.get(u.id)?.size ?? 0 })),
    brands: brandRows.map((b) => ({ id: b.id, productCount: brandRefSets.get(b.id)?.size ?? 0 })),
    categories: categoryRows.map((c) => {
      const direct = directCatRefSets.get(c.id)?.size ?? 0;
      const subtree = subtreeCountByCat.get(c.id) ?? direct;
      const parentState =
        c.parent_id === null ? 'root' : knownCategoryIds.has(c.parent_id) ? 'present' : 'unresolved';
      return {
        id: c.id,
        directProductCount: direct,
        subtreeProductCount: Math.max(direct, subtree),
        parentState,
      };
    }),
    unresolved: {
      unitIds: Array.from(unresolvedUnits).sort(),
      brandIds: Array.from(unresolvedBrands).sort(),
      categoryIds: Array.from(unresolvedCategories).sort(),
      parentIds: Array.from(unresolvedParents).sort(),
    },
  };
}
