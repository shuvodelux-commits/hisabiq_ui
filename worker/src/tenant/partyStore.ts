import { DomainError } from '../http/envelope.ts';
import { assertPeriodOpenTx, touchTenantWriteTx } from './backupPeriodStore.ts';
import { markRecycleRestoredForSourceTx } from './recycleBinStore.ts';
import type { PermissionCode } from '../domain/permissions.ts';
import {
  assertCustomerGroupName,
  assertPositiveVersion,
  assertTradingRole,
  normalizePartyNameKey,
  normalizePartyPhoneKey,
  resolveOpeningControlAccount,
  ROLE_CONTROL_ACCOUNTS,
  roleManagePermission,
  roleViewPermission,
  TRADING_ROLES,
  validatePartyImportBatch,
  validatePartyLedgerQuery,
  validatePartyListQuery,
  validatePartyOpeningCorrectionInput,
  validatePartyOpeningCreateInput,
  validatePartyV2CreateInput,
  validatePartyV2EditInput,
  validatePartyV2ProfileEditInput,
  validatePartyV2StatusInput,
  type BalanceDirection,
  type OpeningDirection,
  type PartyLedgerQueryInput,
  type PartyListQueryInput,
  type TradingRole,
  type TradingStatus,
} from '../domain/partyValidation.ts';
import { generateUlid, isUlid } from '../domain/ulid.ts';

export interface PartyStoreContext {
  readonly sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  writeAudit(eventType: string, sourceId: string, actorId: string, payload: Record<string, unknown>, nowIso: string): void;
}

export type CustomerGroupDto = {
  id: string;
  name: string;
  version: number;
};

export interface PartySetupDto {
  groups: Array<{ id: string; name: string }>;
  features: {
    customerGroups: boolean;
    vendors: boolean;
  };
  fields: {
    address: boolean;
    guardianName: boolean;
    nid: boolean;
    email: boolean;
    notes: boolean;
  };
}

export interface RoleBalanceDto {
  netMinor: number;
  direction: BalanceDirection;
  outstandingMinor: number;
  advanceMinor: number;
}

export type TradingPrivateProfileDto =
  | { state: 'WITHHELD' }
  | {
      state: 'VISIBLE';
      data: {
        address: string | null;
        guardianName: string | null;
        nid: string | null;
        email: string | null;
        notes: string | null;
      };
    };

export type TradingGlobalHistoryDto =
  | { state: 'WITHHELD' }
  | { state: 'VISIBLE'; hasLedgerEntries: boolean };

export interface TradingPartyDto {
  id: string;
  name: string;
  roles: TradingRole[];
  readRole: TradingRole;
  phone: string | null;
  customerGroupId: string | null;
  customerGroupName: string | null;
  creditLimitMinor: number | null;
  status: TradingStatus;
  isSystemReserved: boolean;
  version: number;
  balance: RoleBalanceDto;
  profile: TradingPrivateProfileDto;
  globalHistory: TradingGlobalHistoryDto;
}

export interface TradingPartyListResult {
  data: TradingPartyDto[];
  page: { nextCursor: string | null; hasMore: boolean };
  summary: {
    total: number;
    active: number;
    inactive: number;
    ungrouped: number | null;
    totalOutstandingMinor: number;
    totalAdvanceMinor: number;
    overCreditLimit: number;
  };
}

export interface PartyV2MutationReceiptDto {
  id: string;
  version: number;
  selectedRole: TradingRole;
  status: TradingStatus;
}

export interface HistoricalPartyOpeningDto {
  id: string;
  number: string;
  role: TradingRole;
  direction: OpeningDirection;
  amountMinor: number;
  businessDate: string;
  version: number;
}

export interface TradingLedgerRowDto {
  journalEntryId: string;
  journalLineId: string;
  businessDate: string;
  sourceDocumentType: string;
  sourceDocumentId: string;
  sourceNumber: string;
  account: string;
  amountMinor: number;
  debitMinor: number;
  creditMinor: number;
  runningBalanceMinor: number;
}

export interface TradingLedgerDto {
  partyId: string;
  partyName: string;
  openingBalance: RoleBalanceDto;
  rows: TradingLedgerRowDto[];
  closingBalance: RoleBalanceDto;
  totalDebitMinor: number;
  totalCreditMinor: number;
  page: { nextCursor: string | null; hasMore: boolean };
}

export interface PartyImportReceiptDto {
  importedCount: number;
  createdGroups: number;
  openingsPosted: number;
  partyIds: string[];
}

const encoder = new TextEncoder();

async function sha256Hex(payload: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(payload));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function buildRoleBalance(netMinor: number): RoleBalanceDto {
  if (netMinor > 0) {
    return { netMinor, direction: 'RECEIVABLE', outstandingMinor: netMinor, advanceMinor: 0 };
  }
  if (netMinor < 0) {
    return { netMinor, direction: 'PAYABLE', outstandingMinor: 0, advanceMinor: -netMinor };
  }
  return { netMinor: 0, direction: 'SETTLED', outstandingMinor: 0, advanceMinor: 0 };
}

function readBoolSetting(sql: SqlStorage, key: string, defaultValue: boolean): boolean {
  const rows = sql
    .exec<{ key: string; value_json: string }>(
      'SELECT key, value_json FROM business_settings WHERE key IN (?, ?)',
      `setting:${key}`,
      key,
    )
    .toArray();
  const row = rows.find((r) => r.key === `setting:${key}`) ?? rows[0];
  if (!row) return defaultValue;
  try {
    const parsed = JSON.parse(row.value_json) as unknown;
    if (typeof parsed === 'boolean') return parsed;
    if (parsed === 'on' || parsed === 'true' || parsed === '1') return true;
    if (parsed === 'off' || parsed === 'false' || parsed === '0') return false;
  } catch {
    if (row.value_json === 'on' || row.value_json === 'true') return true;
    if (row.value_json === 'off' || row.value_json === 'false') return false;
  }
  return defaultValue;
}

function nextOpeningNumber(sql: SqlStorage): string {
  const rows = sql.exec<{ value: string }>("SELECT value FROM tenant_meta WHERE key = 'opn_seq' LIMIT 1").toArray();
  const next = (rows.length > 0 ? Number(rows[0].value) || 0 : 0) + 1;
  sql.exec(
    `INSERT INTO tenant_meta (key, value) VALUES ('opn_seq', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    String(next),
  );
  return `OPN-${String(next).padStart(6, '0')}`;
}

const SQL_IN_CHUNK = 200;
const TRADING_ROLE_SET = new Set<string>(TRADING_ROLES);

function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

function assertFeatureEnabled(sql: SqlStorage, settingKey: string, featureLabel: string): void {
  if (!readBoolSetting(sql, settingKey, true)) {
    throw new DomainError('FEATURE_DISABLED', `${featureLabel} is disabled in business settings`, 409);
  }
}

function assertHasPermission(perms: ReadonlySet<PermissionCode>, required: PermissionCode, context: string): void {
  if (!perms.has(required)) {
    throw new DomainError('FORBIDDEN', `Missing permission ${required} (${context})`, 403);
  }
}

interface PartyRoleMembership {
  tradingRoles: TradingRole[];
  hasNonTradingRole: boolean;
}

function readPartyRoleMembership(sql: SqlStorage, partyId: string): PartyRoleMembership {
  const rows = sql
    .exec<{ role: string }>('SELECT role FROM party_roles WHERE party_id = ?', partyId)
    .toArray();
  const tradingSet = new Set<string>();
  let hasNonTradingRole = false;
  for (const r of rows) {
    if (TRADING_ROLE_SET.has(r.role)) {
      tradingSet.add(r.role);
    } else {
      hasNonTradingRole = true;
    }
  }
  return {
    tradingRoles: TRADING_ROLES.filter((r) => tradingSet.has(r)),
    hasNonTradingRole,
  };
}

function readPartyRoleMembershipBatch(
  sql: SqlStorage,
  partyIds: readonly string[],
): Map<string, PartyRoleMembership> {
  const map = new Map<string, { trading: Set<string>; hasNonTradingRole: boolean }>();
  for (let i = 0; i < partyIds.length; i += SQL_IN_CHUNK) {
    const chunk = partyIds.slice(i, i + SQL_IN_CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = sql
      .exec<{ party_id: string; role: string }>(
        `SELECT party_id, role FROM party_roles WHERE party_id IN (${placeholders})`,
        ...chunk,
      )
      .toArray();
    for (const rr of rows) {
      let entry = map.get(rr.party_id);
      if (!entry) {
        entry = { trading: new Set<string>(), hasNonTradingRole: false };
        map.set(rr.party_id, entry);
      }
      if (TRADING_ROLE_SET.has(rr.role)) {
        entry.trading.add(rr.role);
      } else {
        entry.hasNonTradingRole = true;
      }
    }
  }
  const out = new Map<string, PartyRoleMembership>();
  for (const [id, entry] of map.entries()) {
    out.set(id, {
      tradingRoles: TRADING_ROLES.filter((r) => entry.trading.has(r)),
      hasNonTradingRole: entry.hasNonTradingRole,
    });
  }
  return out;
}

function readPartyRoleNetBalances(
  sql: SqlStorage,
  role: TradingRole,
  partyIds: readonly string[],
): Map<string, number> {
  const [acc1, acc2] = ROLE_CONTROL_ACCOUNTS[role];
  const map = new Map<string, number>();
  if (partyIds.length === 0) return map;

  if (partyIds.length === 1) {
    const partyId = partyIds[0];
    const row = sql
      .exec<{ net_minor: number }>(
        `SELECT COALESCE(SUM(amount_signed_minor), 0) AS net_minor
         FROM journal_lines
         WHERE party_id = ? AND account_code IN (?, ?)`,
        partyId,
        acc1,
        acc2,
      )
      .one();
    map.set(partyId, Number(row.net_minor));
    return map;
  }

  for (let i = 0; i < partyIds.length; i += SQL_IN_CHUNK) {
    const chunk = partyIds.slice(i, i + SQL_IN_CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = sql
      .exec<{ party_id: string; net_minor: number }>(
        `SELECT party_id, COALESCE(SUM(amount_signed_minor), 0) AS net_minor
         FROM journal_lines
         WHERE party_id IN (${placeholders}) AND account_code IN (?, ?)
         GROUP BY party_id`,
        ...chunk,
        acc1,
        acc2,
      )
      .toArray();
    for (const r of rows) {
      map.set(r.party_id, Number(r.net_minor));
    }
  }
  return map;
}

function readPartiesWithAnyLedger(sql: SqlStorage, partyIds: readonly string[]): Set<string> {
  const out = new Set<string>();
  if (partyIds.length === 0) return out;

  for (let i = 0; i < partyIds.length; i += SQL_IN_CHUNK) {
    const chunk = partyIds.slice(i, i + SQL_IN_CHUNK);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = sql
      .exec<{ party_id: string }>(
        `SELECT DISTINCT party_id FROM journal_lines WHERE party_id IN (${placeholders})`,
        ...chunk,
      )
      .toArray();
    for (const r of rows) {
      out.add(r.party_id);
    }
  }
  return out;
}

type RawPartyRow = {
  id: string;
  name: string;
  phone: string | null;
  address: string | null;
  guardian_name: string | null;
  nid: string | null;
  email: string | null;
  notes: string | null;
  customer_group_id: string | null;
  customer_group_name: string | null;
  credit_limit_minor: number | null;
  status: TradingStatus;
  is_system_reserved: number;
  version: number;
};

function mapPartyDto(
  row: RawPartyRow,
  membership: PartyRoleMembership,
  selectedRole: TradingRole,
  netMinor: number,
  hasAnyLedger: boolean,
  callerPerms: ReadonlySet<PermissionCode>,
  includeSelectedRoleViaManage = false,
): TradingPartyDto {
  const visibleRoles = membership.tradingRoles.filter(
    (r) =>
      callerPerms.has(roleViewPermission(r)) ||
      (includeSelectedRoleViaManage && r === selectedRole && callerPerms.has(roleManagePermission(r))),
  );
  // The private profile is identity-wide PII, so it fails closed like globalHistory: the caller must
  // manage the selected role AND the party must hold no non-trading role AND the caller must be able
  // to view or manage every other trading role on the identity.
  const canViewPrivateProfile =
    callerPerms.has(roleManagePermission(selectedRole)) &&
    !membership.hasNonTradingRole &&
    membership.tradingRoles.every(
      (r) => callerPerms.has(roleViewPermission(r)) || callerPerms.has(roleManagePermission(r)),
    );
  // Fail closed on globalHistory if the party holds ANY non-trading role (LENDER/BORROWER/OWNER/PAYEE)
  // or if the caller lacks view permission for any trading role on the party.
  const canViewGlobalHistory =
    !membership.hasNonTradingRole &&
    membership.tradingRoles.every((r) => callerPerms.has(roleViewPermission(r)));

  const profile: TradingPrivateProfileDto = canViewPrivateProfile
    ? {
        state: 'VISIBLE',
        data: {
          address: row.address,
          guardianName: row.guardian_name,
          nid: row.nid,
          email: row.email,
          notes: row.notes,
        },
      }
    : { state: 'WITHHELD' };

  const globalHistory: TradingGlobalHistoryDto = canViewGlobalHistory
    ? { state: 'VISIBLE', hasLedgerEntries: hasAnyLedger }
    : { state: 'WITHHELD' };

  return {
    id: row.id,
    name: row.name,
    roles: visibleRoles,
    readRole: selectedRole,
    phone: row.phone,
    customerGroupId: selectedRole === 'CUSTOMER' ? row.customer_group_id : null,
    customerGroupName: selectedRole === 'CUSTOMER' ? row.customer_group_name : null,
    creditLimitMinor: selectedRole === 'CUSTOMER' ? row.credit_limit_minor : null,
    status: row.status,
    isSystemReserved: row.is_system_reserved === 1,
    version: row.version,
    balance: buildRoleBalance(netMinor),
    profile,
    globalHistory,
  };
}

export function readPartySetupView(
  ctx: PartyStoreContext,
  callerPerms: ReadonlySet<PermissionCode>,
): PartySetupDto {
  const hasAnyPartyPerm =
    callerPerms.has('party.customer.view') ||
    callerPerms.has('party.customer.manage') ||
    callerPerms.has('party.supplier.view') ||
    callerPerms.has('party.supplier.manage') ||
    callerPerms.has('party.vendor.view') ||
    callerPerms.has('party.vendor.manage');
  if (!hasAnyPartyPerm) {
    throw new DomainError('FORBIDDEN', 'Missing party permission to read party setup', 403);
  }

  const customerGroupsEnabled = readBoolSetting(ctx.sql, 'customer_groups_enabled', true);
  const vendorsEnabled = readBoolSetting(ctx.sql, 'vendors_enabled', true);
  const canReadGroups =
    customerGroupsEnabled && (callerPerms.has('party.customer.view') || callerPerms.has('party.customer.manage'));

  const groups = canReadGroups
    ? ctx.sql
        .exec<{ id: string; name: string }>('SELECT id, name FROM customer_groups ORDER BY name COLLATE NOCASE ASC, id ASC')
        .toArray()
    : [];

  return {
    groups,
    features: {
      customerGroups: customerGroupsEnabled,
      vendors: vendorsEnabled,
    },
    fields: {
      address: readBoolSetting(ctx.sql, 'party_field_address', true),
      guardianName: readBoolSetting(ctx.sql, 'party_field_guardian_name', true),
      nid: readBoolSetting(ctx.sql, 'party_field_nid', true),
      email: readBoolSetting(ctx.sql, 'party_field_email', true),
      notes: readBoolSetting(ctx.sql, 'party_field_notes', true),
    },
  };
}

export function listCustomerGroups(
  ctx: PartyStoreContext,
  callerPerms: ReadonlySet<PermissionCode>,
): CustomerGroupDto[] {
  if (!callerPerms.has('party.customer.view') && !callerPerms.has('party.customer.manage')) {
    throw new DomainError('FORBIDDEN', 'Missing party.customer.view permission', 403);
  }
  return ctx.sql
    .exec<CustomerGroupDto>('SELECT id, name, version FROM customer_groups ORDER BY name COLLATE NOCASE ASC, id ASC')
    .toArray();
}

export function createCustomerGroupTx(
  ctx: PartyStoreContext,
  actorId: string,
  callerPerms: ReadonlySet<PermissionCode>,
  rawName: unknown,
): CustomerGroupDto {
  assertHasPermission(callerPerms, 'party.customer.manage', 'create customer group');
  assertFeatureEnabled(ctx.sql, 'customer_groups_enabled', 'Customer groups');
  const name = assertCustomerGroupName(rawName, 'name');
  const norm = normalizePartyNameKey(name);
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const existing = ctx.sql
      .exec<{ id: string }>('SELECT id FROM customer_groups WHERE name_norm = ? LIMIT 1', norm)
      .toArray();
    if (existing.length > 0) {
      throw new DomainError('DUPLICATE_ENTRY', `Customer group "${name}" already exists`, 409);
    }
    const id = generateUlid();
    ctx.sql.exec(
      `INSERT INTO customer_groups (id, name, name_norm, version, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?)`,
      id,
      name,
      norm,
      nowIso,
      nowIso,
    );
    ctx.writeAudit('customer_group.created', id, actorId, { name }, nowIso);
    return { id, name, version: 1 };
  });
}

export function renameCustomerGroupTx(
  ctx: PartyStoreContext,
  actorId: string,
  callerPerms: ReadonlySet<PermissionCode>,
  groupId: string,
  rawName: unknown,
  rawExpectedVersion: unknown,
): CustomerGroupDto {
  assertHasPermission(callerPerms, 'party.customer.manage', 'rename customer group');
  assertFeatureEnabled(ctx.sql, 'customer_groups_enabled', 'Customer groups');
  if (!isUlid(groupId)) throw new DomainError('VALIDATION_ERROR', 'Invalid customer group ID', 400);
  const name = assertCustomerGroupName(rawName, 'name');
  const expectedVersion = assertPositiveVersion(rawExpectedVersion, 'expectedVersion');
  const norm = normalizePartyNameKey(name);
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const rows = ctx.sql
      .exec<{ id: string; version: number }>('SELECT id, version FROM customer_groups WHERE id = ? LIMIT 1', groupId)
      .toArray();
    if (rows.length === 0) throw new DomainError('NOT_FOUND', 'Customer group not found', 404);
    if (rows[0].version !== expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Customer group was modified concurrently', 409);
    }
    const dup = ctx.sql
      .exec<{ id: string }>('SELECT id FROM customer_groups WHERE name_norm = ? AND id != ? LIMIT 1', norm, groupId)
      .toArray();
    if (dup.length > 0) {
      throw new DomainError('DUPLICATE_ENTRY', `Customer group "${name}" already exists`, 409);
    }
    const nextVersion = expectedVersion + 1;
    ctx.sql.exec(
      'UPDATE customer_groups SET name = ?, name_norm = ?, version = ?, updated_at = ? WHERE id = ?',
      name,
      norm,
      nextVersion,
      nowIso,
      groupId,
    );
    ctx.writeAudit('customer_group.updated', groupId, actorId, { name, version: nextVersion }, nowIso);
    return { id: groupId, name, version: nextVersion };
  });
}

export function deleteCustomerGroupTx(
  ctx: PartyStoreContext,
  actorId: string,
  callerPerms: ReadonlySet<PermissionCode>,
  groupId: string,
): { deleted: true; id: string } {
  assertHasPermission(callerPerms, 'party.customer.manage', 'delete customer group');
  assertFeatureEnabled(ctx.sql, 'customer_groups_enabled', 'Customer groups');
  if (!isUlid(groupId)) throw new DomainError('VALIDATION_ERROR', 'Invalid customer group ID', 400);
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const rows = ctx.sql
      .exec<{ id: string; name: string }>('SELECT id, name FROM customer_groups WHERE id = ? LIMIT 1', groupId)
      .toArray();
    if (rows.length === 0) throw new DomainError('NOT_FOUND', 'Customer group not found', 404);
    const inUse = ctx.sql
      .exec<{ c: number }>('SELECT COUNT(*) AS c FROM parties WHERE customer_group_id = ?', groupId)
      .one().c;
    if (inUse > 0) {
      throw new DomainError(
        'CONFLICT',
        `Customer group "${rows[0].name}" is assigned to ${inUse} customer(s) and cannot be deleted`,
        409,
      );
    }
    ctx.sql.exec('DELETE FROM customer_groups WHERE id = ?', groupId);
    ctx.writeAudit('customer_group.deleted', groupId, actorId, { name: rows[0].name }, nowIso);
    return { deleted: true, id: groupId };
  });
}

export function listTradingParties(
  ctx: PartyStoreContext,
  callerPerms: ReadonlySet<PermissionCode>,
  rawParams: URLSearchParams,
): TradingPartyListResult {
  const query: PartyListQueryInput = validatePartyListQuery(rawParams);
  assertHasPermission(callerPerms, roleViewPermission(query.role), `list ${query.role} parties`);

  const where: string[] = ['pr.role = ?'];
  const binds: SqlStorageValue[] = [query.role];

  if (query.status) {
    where.push('p.status = ?');
    binds.push(query.status);
  }
  if (query.groupId && query.role === 'CUSTOMER') {
    where.push('p.customer_group_id = ?');
    binds.push(query.groupId);
  }
  if (query.search) {
    const escapedText = escapeSqlLike(query.search.toLowerCase());
    const like = `%${escapedText}%`;
    const normPhone = normalizePartyPhoneKey(query.search);
    if (normPhone) {
      const phoneLike = `%${escapeSqlLike(normPhone)}%`;
      where.push(
        "(LOWER(p.name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(p.phone, '')) LIKE ? ESCAPE '\\' OR COALESCE(p.phone_norm, '') LIKE ? ESCAPE '\\')",
      );
      binds.push(like, like, phoneLike);
    } else {
      where.push("(LOWER(p.name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(p.phone, '')) LIKE ? ESCAPE '\\')");
      binds.push(like, like);
    }
  }

  const rawRows = ctx.sql
    .exec<RawPartyRow>(
      `SELECT
         p.id, p.name, p.phone, p.address, p.guardian_name, p.nid, p.email, p.notes,
         p.customer_group_id, cg.name AS customer_group_name, p.credit_limit_minor,
         p.status, p.is_system_reserved, p.version
       FROM parties p
       JOIN party_roles pr ON pr.party_id = p.id
       LEFT JOIN customer_groups cg ON cg.id = p.customer_group_id
       WHERE ${where.join(' AND ')}`,
      ...binds,
    )
    .toArray();

  const partyIds = rawRows.map((r) => r.id);
  const netByParty = readPartyRoleNetBalances(ctx.sql, query.role, partyIds);
  const ledgerParties = readPartiesWithAnyLedger(ctx.sql, partyIds);
  const membershipByParty = readPartyRoleMembershipBatch(ctx.sql, partyIds);

  // Build full matched DTOs + summary across ALL matched rows (not just the paginated page)
  let active = 0;
  let inactive = 0;
  let ungrouped = 0;
  let totalOutstandingMinor = 0;
  let totalAdvanceMinor = 0;
  let overCreditLimit = 0;

  const allMapped = rawRows.map((r) => {
    const membership = membershipByParty.get(r.id) ?? {
      tradingRoles: [query.role],
      hasNonTradingRole: false,
    };
    const netMinor = netByParty.get(r.id) ?? 0;
    const dto = mapPartyDto(r, membership, query.role, netMinor, ledgerParties.has(r.id), callerPerms);

    if (dto.status === 'ACTIVE') active += 1;
    else inactive += 1;
    if (query.role === 'CUSTOMER') {
      if (dto.customerGroupId === null) ungrouped += 1;
      if (dto.creditLimitMinor !== null && dto.balance.netMinor > dto.creditLimitMinor) {
        overCreditLimit += 1;
      }
    }
    totalOutstandingMinor += dto.balance.outstandingMinor;
    totalAdvanceMinor += dto.balance.advanceMinor;
    return dto;
  });

  // Deterministic sort
  const dirMult = query.direction === 'DESC' ? -1 : 1;
  allMapped.sort((a, b) => {
    let cmp = 0;
    if (query.sort === 'name') {
      cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    } else if (query.sort === 'phone') {
      cmp = (a.phone ?? '').localeCompare(b.phone ?? '');
    } else if (query.sort === 'groupName') {
      cmp = (a.customerGroupName ?? '').localeCompare(b.customerGroupName ?? '', undefined, { sensitivity: 'base' });
    } else if (query.sort === 'creditLimit') {
      cmp = (a.creditLimitMinor ?? -1) - (b.creditLimitMinor ?? -1);
    } else if (query.sort === 'status') {
      cmp = a.status.localeCompare(b.status);
    } else if (query.sort === 'balance') {
      cmp = a.balance.netMinor - b.balance.netMinor;
    }
    if (cmp !== 0) return cmp * dirMult;
    return a.id.localeCompare(b.id) * dirMult;
  });

  let startIdx = 0;
  if (query.cursor) {
    const idx = allMapped.findIndex((p) => p.id === query.cursor);
    if (idx < 0) {
      throw new DomainError(
        'INVALID_CURSOR',
        'Pagination cursor is invalid or no longer present in the filtered result set',
        400,
        { field: 'cursor' },
      );
    }
    startIdx = idx + 1;
  }
  const pageSlice = allMapped.slice(startIdx, startIdx + query.limit);
  const hasMore = startIdx + query.limit < allMapped.length;
  const nextCursor = hasMore && pageSlice.length > 0 ? pageSlice[pageSlice.length - 1].id : null;

  return {
    data: pageSlice,
    page: { nextCursor, hasMore },
    summary: {
      total: allMapped.length,
      active,
      inactive,
      ungrouped: query.role === 'CUSTOMER' ? ungrouped : null,
      totalOutstandingMinor,
      totalAdvanceMinor,
      overCreditLimit,
    },
  };
}

export function getTradingPartyDetail(
  ctx: PartyStoreContext,
  callerPerms: ReadonlySet<PermissionCode>,
  partyId: string,
  rawRole: unknown,
): TradingPartyDto {
  if (!isUlid(partyId)) throw new DomainError('VALIDATION_ERROR', 'Invalid party ID', 400);
  const role = assertTradingRole(rawRole, 'role');
  assertHasPermission(callerPerms, roleViewPermission(role), `read ${role} party detail`);

  const rows = ctx.sql
    .exec<RawPartyRow>(
      `SELECT
         p.id, p.name, p.phone, p.address, p.guardian_name, p.nid, p.email, p.notes,
         p.customer_group_id, cg.name AS customer_group_name, p.credit_limit_minor,
         p.status, p.is_system_reserved, p.version
       FROM parties p
       JOIN party_roles pr ON pr.party_id = p.id
       LEFT JOIN customer_groups cg ON cg.id = p.customer_group_id
       WHERE p.id = ? AND pr.role = ?
       LIMIT 1`,
      partyId,
      role,
    )
    .toArray();
  if (rows.length === 0) throw new DomainError('NOT_FOUND', 'Party not found for the requested role', 404);

  const membership = readPartyRoleMembership(ctx.sql, partyId);
  const netMinor = readPartyRoleNetBalances(ctx.sql, role, [partyId]).get(partyId) ?? 0;
  const hasLedger =
    ctx.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM journal_lines WHERE party_id = ?', partyId).one().c > 0;

  return mapPartyDto(rows[0], membership, role, netMinor, hasLedger, callerPerms);
}

function assertCustomerGroupExists(sql: SqlStorage, groupId: string | null): void {
  if (groupId === null) return;
  const rows = sql.exec<{ id: string }>('SELECT id FROM customer_groups WHERE id = ? LIMIT 1', groupId).toArray();
  if (rows.length === 0) {
    throw new DomainError('NOT_FOUND', 'Referenced customerGroupId does not exist', 404, { field: 'customerGroupId' });
  }
}

function assertIdentityWideManageAuthority(
  membership: PartyRoleMembership,
  callerPerms: ReadonlySet<PermissionCode>,
): void {
  if (membership.hasNonTradingRole) {
    throw new DomainError('FORBIDDEN', 'Insufficient permissions to modify this party identity', 403);
  }
  for (const r of membership.tradingRoles) {
    if (!callerPerms.has(roleManagePermission(r))) {
      // Never disclose undisclosed role names or permission codes in the error message.
      throw new DomainError('FORBIDDEN', 'Insufficient permissions to modify this party identity', 403);
    }
  }
}

export async function createTradingPartyV2Tx(
  ctx: PartyStoreContext,
  actorId: string,
  callerPerms: ReadonlySet<PermissionCode>,
  operationId: string | null,
  rawBody: Record<string, unknown>,
): Promise<PartyV2MutationReceiptDto> {
  if (!operationId || !isUlid(operationId)) {
    throw new DomainError('INVALID_OPERATION_ID', 'Idempotency-Key header (ULID) is required', 400);
  }
  const input = validatePartyV2CreateInput(rawBody);
  for (const r of input.roles) {
    assertHasPermission(callerPerms, roleManagePermission(r), `create party with role ${r}`);
  }

  const requestHash = await sha256Hex(JSON.stringify({ kind: 'party.v2.create', input }));
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const idem = ctx.sql
      .exec<{ request_hash: string; response_json: string }>(
        'SELECT request_hash, response_json FROM idempotency_keys WHERE operation_id = ? LIMIT 1',
        operationId,
      )
      .toArray();
    if (idem.length > 0) {
      if (idem[0].request_hash !== requestHash) {
        throw new DomainError('IDEMPOTENCY_KEY_REUSED', 'Idempotency key was used with a different party payload', 409);
      }
      return JSON.parse(idem[0].response_json) as PartyV2MutationReceiptDto;
    }

    if (input.roles.includes('VENDOR')) {
      assertFeatureEnabled(ctx.sql, 'vendors_enabled', 'Vendors');
    }
    if (input.customerGroupId !== null) {
      assertFeatureEnabled(ctx.sql, 'customer_groups_enabled', 'Customer groups');
    }
    assertCustomerGroupExists(ctx.sql, input.customerGroupId);

    const id = generateUlid();
    ctx.sql.exec(
      `INSERT INTO parties (
         id, name, name_norm, phone, phone_norm, address, guardian_name, nid, email, notes,
         customer_group_id, credit_limit_minor, status, is_system_reserved, version, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 0, 1, ?, ?)`,
      id,
      input.name,
      normalizePartyNameKey(input.name),
      input.phone,
      normalizePartyPhoneKey(input.phone),
      input.address,
      input.guardianName,
      input.nid,
      input.email,
      input.notes,
      input.customerGroupId,
      input.creditLimitMinor,
      nowIso,
      nowIso,
    );

    for (const r of input.roles) {
      ctx.sql.exec('INSERT INTO party_roles (party_id, role, created_at) VALUES (?, ?, ?)', id, r, nowIso);
    }

    const receipt: PartyV2MutationReceiptDto = {
      id,
      version: 1,
      selectedRole: input.selectedRole,
      status: 'ACTIVE',
    };
    ctx.sql.exec(
      `INSERT INTO idempotency_keys (operation_id, request_hash, status_code, response_json, created_at)
       VALUES (?, ?, 201, ?, ?)`,
      operationId,
      requestHash,
      JSON.stringify(receipt),
      nowIso,
    );
    ctx.writeAudit('party.created', id, actorId, { name: input.name, roles: input.roles }, nowIso);
    return receipt;
  });
}

export function editTradingPartyNamePhoneV2Tx(
  ctx: PartyStoreContext,
  actorId: string,
  callerPerms: ReadonlySet<PermissionCode>,
  partyId: string,
  rawBody: Record<string, unknown>,
): PartyV2MutationReceiptDto {
  if (!isUlid(partyId)) throw new DomainError('VALIDATION_ERROR', 'Invalid party ID', 400);
  const input = validatePartyV2EditInput(rawBody);
  assertHasPermission(callerPerms, roleManagePermission(input.selectedRole), `edit ${input.selectedRole} party`);
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const rows = ctx.sql
      .exec<{ id: string; status: TradingStatus; version: number; is_system_reserved: number }>(
        'SELECT id, status, version, is_system_reserved FROM parties WHERE id = ? LIMIT 1',
        partyId,
      )
      .toArray();
    if (rows.length === 0) throw new DomainError('NOT_FOUND', 'Party not found', 404);
    const existing = rows[0];
    const membership = readPartyRoleMembership(ctx.sql, partyId);
    if (!membership.tradingRoles.includes(input.selectedRole)) {
      throw new DomainError('NOT_FOUND', 'Party does not hold the selected role', 404);
    }
    // Name and phone are identity-wide: require manage authority on EVERY relationship (fail closed on non-trading roles).
    assertIdentityWideManageAuthority(membership, callerPerms);
    if (existing.is_system_reserved === 1) {
      throw new DomainError('SYSTEM_RESERVED', 'System-reserved party cannot be modified', 409);
    }
    if (membership.tradingRoles.includes('CUSTOMER') && !input.phone) {
      throw new DomainError('VALIDATION_ERROR', 'phone is required while party has CUSTOMER role', 400, {
        field: 'phone',
      });
    }
    if (existing.version !== input.version) {
      throw new DomainError('VERSION_CONFLICT', 'Party was modified concurrently; reload before saving', 409);
    }
    const nextVersion = existing.version + 1;
    ctx.sql.exec(
      `UPDATE parties SET name = ?, name_norm = ?, phone = ?, phone_norm = ?, version = ?, updated_at = ?
       WHERE id = ?`,
      input.name,
      normalizePartyNameKey(input.name),
      input.phone,
      normalizePartyPhoneKey(input.phone),
      nextVersion,
      nowIso,
      partyId,
    );
    ctx.writeAudit(
      'party.updated',
      partyId,
      actorId,
      { selectedRole: input.selectedRole, name: input.name, version: nextVersion },
      nowIso,
    );
    return {
      id: partyId,
      version: nextVersion,
      selectedRole: input.selectedRole,
      status: existing.status,
    };
  });
}

export function editTradingPartyProfileV2Tx(
  ctx: PartyStoreContext,
  actorId: string,
  callerPerms: ReadonlySet<PermissionCode>,
  partyId: string,
  rawBody: Record<string, unknown>,
): TradingPartyDto {
  if (!isUlid(partyId)) throw new DomainError('VALIDATION_ERROR', 'Invalid party ID', 400);
  const input = validatePartyV2ProfileEditInput(rawBody);

  // Pre-auth BEFORE any DB lookup so unprivileged callers cannot probe party existence or roles (P1-2).
  assertHasPermission(callerPerms, roleManagePermission(input.selectedRole), `edit ${input.selectedRole} profile`);
  for (const r of input.roles) {
    assertHasPermission(callerPerms, roleManagePermission(r), `assign ${r} role`);
  }

  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const rows = ctx.sql
      .exec<{
        id: string;
        status: TradingStatus;
        version: number;
        is_system_reserved: number;
        customer_group_id: string | null;
      }>(
        'SELECT id, status, version, is_system_reserved, customer_group_id FROM parties WHERE id = ? LIMIT 1',
        partyId,
      )
      .toArray();
    if (rows.length === 0) throw new DomainError('NOT_FOUND', 'Party not found', 404);
    const existing = rows[0];
    const membership = readPartyRoleMembership(ctx.sql, partyId);
    if (!membership.tradingRoles.includes(input.selectedRole)) {
      throw new DomainError('NOT_FOUND', 'Party does not hold the selected role', 404);
    }

    // Require manage permission on EVERY existing relationship (fail closed on non-trading roles; no role disclosure).
    assertIdentityWideManageAuthority(membership, callerPerms);

    if (existing.is_system_reserved === 1) {
      throw new DomainError('SYSTEM_RESERVED', 'System-reserved party cannot be modified', 409);
    }

    if (existing.version !== input.version) {
      throw new DomainError('VERSION_CONFLICT', 'Party was modified concurrently; reload before saving', 409);
    }

    const currentRoles = membership.tradingRoles;
    if (input.roles.includes('VENDOR') && !currentRoles.includes('VENDOR')) {
      assertFeatureEnabled(ctx.sql, 'vendors_enabled', 'Vendors');
    }
    if (input.customerGroupId !== null && input.customerGroupId !== existing.customer_group_id) {
      assertFeatureEnabled(ctx.sql, 'customer_groups_enabled', 'Customer groups');
    }

    // Prevent removing a role that already has posted ledger lines or an opening document.
    for (const removed of currentRoles) {
      if (input.roles.includes(removed)) continue;
      const [acc1, acc2] = ROLE_CONTROL_ACCOUNTS[removed];
      const hasLines =
        ctx.sql
          .exec<{ c: number }>(
            'SELECT COUNT(*) AS c FROM journal_lines WHERE party_id = ? AND account_code IN (?, ?)',
            partyId,
            acc1,
            acc2,
          )
          .one().c > 0;
      const hasOpening =
        ctx.sql
          .exec<{ c: number }>(
            'SELECT COUNT(*) AS c FROM party_openings WHERE party_id = ? AND role = ?',
            partyId,
            removed,
          )
          .one().c > 0;
      if (hasLines || hasOpening) {
        throw new DomainError(
          'ROLE_IN_USE',
          `Cannot remove ${removed} role because posted ledger entries or opening balances exist`,
          409,
        );
      }
    }

    assertCustomerGroupExists(ctx.sql, input.customerGroupId);

    const nextVersion = existing.version + 1;
    ctx.sql.exec(
      `UPDATE parties SET
         name = ?, name_norm = ?, phone = ?, phone_norm = ?,
         address = ?, guardian_name = ?, nid = ?, email = ?, notes = ?,
         customer_group_id = ?, credit_limit_minor = ?, version = ?, updated_at = ?
       WHERE id = ?`,
      input.name,
      normalizePartyNameKey(input.name),
      input.phone,
      normalizePartyPhoneKey(input.phone),
      input.address,
      input.guardianName,
      input.nid,
      input.email,
      input.notes,
      input.customerGroupId,
      input.creditLimitMinor,
      nextVersion,
      nowIso,
      partyId,
    );

    // Sync trading roles
    for (const removed of currentRoles) {
      if (!input.roles.includes(removed)) {
        ctx.sql.exec('DELETE FROM party_roles WHERE party_id = ? AND role = ?', partyId, removed);
      }
    }
    for (const added of input.roles) {
      if (!currentRoles.includes(added)) {
        ctx.sql.exec(
          'INSERT OR IGNORE INTO party_roles (party_id, role, created_at) VALUES (?, ?, ?)',
          partyId,
          added,
          nowIso,
        );
      }
    }

    ctx.writeAudit(
      'party.profile_updated',
      partyId,
      actorId,
      { selectedRole: input.selectedRole, roles: input.roles, version: nextVersion },
      nowIso,
    );

    // Construct the updated DTO inside the same transaction so manage-only custom roles never fail post-commit (P1-3).
    const updatedRow = ctx.sql
      .exec<RawPartyRow>(
        `SELECT
           p.id, p.name, p.phone, p.address, p.guardian_name, p.nid, p.email, p.notes,
           p.customer_group_id, cg.name AS customer_group_name, p.credit_limit_minor,
           p.status, p.is_system_reserved, p.version
         FROM parties p
         LEFT JOIN customer_groups cg ON cg.id = p.customer_group_id
         WHERE p.id = ?
         LIMIT 1`,
        partyId,
      )
      .one();
    const updatedMembership = readPartyRoleMembership(ctx.sql, partyId);
    const netMinor = readPartyRoleNetBalances(ctx.sql, input.selectedRole, [partyId]).get(partyId) ?? 0;
    const hasLedger =
      ctx.sql.exec<{ c: number }>('SELECT COUNT(*) AS c FROM journal_lines WHERE party_id = ?', partyId).one().c > 0;

    return mapPartyDto(updatedRow, updatedMembership, input.selectedRole, netMinor, hasLedger, callerPerms, true);
  });
}

export function setTradingPartyStatusV2Tx(
  ctx: PartyStoreContext,
  actorId: string,
  callerPerms: ReadonlySet<PermissionCode>,
  partyId: string,
  rawBody: Record<string, unknown>,
): PartyV2MutationReceiptDto {
  if (!isUlid(partyId)) throw new DomainError('VALIDATION_ERROR', 'Invalid party ID', 400);
  const input = validatePartyV2StatusInput(rawBody);
  assertHasPermission(callerPerms, roleManagePermission(input.selectedRole), `change status on ${input.selectedRole}`);
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const rows = ctx.sql
      .exec<{ id: string; status: TradingStatus; version: number; is_system_reserved: number }>(
        'SELECT id, status, version, is_system_reserved FROM parties WHERE id = ? LIMIT 1',
        partyId,
      )
      .toArray();
    if (rows.length === 0) throw new DomainError('NOT_FOUND', 'Party not found', 404);
    const existing = rows[0];
    const membership = readPartyRoleMembership(ctx.sql, partyId);
    if (!membership.tradingRoles.includes(input.selectedRole)) {
      throw new DomainError('NOT_FOUND', 'Party does not hold the selected role', 404);
    }

    // Status belongs to the whole Party identity: require manage permission for EVERY existing relationship.
    assertIdentityWideManageAuthority(membership, callerPerms);

    if (existing.version !== input.version) {
      throw new DomainError('VERSION_CONFLICT', 'Party was modified concurrently; reload before changing status', 409);
    }

    if (existing.is_system_reserved === 1 && input.status === 'INACTIVE') {
      throw new DomainError('SYSTEM_RESERVED', 'System-reserved party cannot be deactivated', 409);
    }

    // Authorized same-state no-op: return unchanged version without writing audit/outbox.
    if (existing.status === input.status) {
      return {
        id: partyId,
        version: existing.version,
        selectedRole: input.selectedRole,
        status: existing.status,
      };
    }

    const nextVersion = existing.version + 1;
    ctx.sql.exec(
      'UPDATE parties SET status = ?, version = ?, updated_at = ? WHERE id = ?',
      input.status,
      nextVersion,
      nowIso,
      partyId,
    );
    if (input.status === 'ACTIVE') {
      const actorRow = ctx.sql
        .exec<{ display_name: string }>('SELECT display_name FROM tenant_users WHERE user_id = ? LIMIT 1', actorId)
        .toArray()[0];
      markRecycleRestoredForSourceTx(
        ctx.sql,
        'PARTY',
        partyId,
        { userId: actorId, displayName: actorRow?.display_name ?? actorId },
        nowIso,
      );
    }
    ctx.writeAudit(
      'party.status_changed',
      partyId,
      actorId,
      { selectedRole: input.selectedRole, from: existing.status, to: input.status, version: nextVersion },
      nowIso,
    );
    return {
      id: partyId,
      version: nextVersion,
      selectedRole: input.selectedRole,
      status: input.status,
    };
  });
}

export function readHistoricalPartyOpening(
  ctx: PartyStoreContext,
  callerPerms: ReadonlySet<PermissionCode>,
  partyId: string,
  rawRole: unknown,
): HistoricalPartyOpeningDto | null {
  if (!isUlid(partyId)) throw new DomainError('VALIDATION_ERROR', 'Invalid party ID', 400);
  const role = assertTradingRole(rawRole, 'role');
  assertHasPermission(callerPerms, roleViewPermission(role), `read ${role} historical opening`);

  const hasRole =
    ctx.sql
      .exec<{ c: number }>('SELECT COUNT(*) AS c FROM party_roles WHERE party_id = ? AND role = ?', partyId, role)
      .one().c > 0;
  if (!hasRole) throw new DomainError('NOT_FOUND', 'Party not found for the requested role', 404);

  const rows = ctx.sql
    .exec<{
      id: string;
      number: string;
      role: TradingRole;
      direction: OpeningDirection;
      amount_minor: number;
      business_date: string;
      version: number;
    }>(
      `SELECT id, number, role, direction, amount_minor, business_date, version
       FROM party_openings
       WHERE party_id = ? AND role = ?
       LIMIT 1`,
      partyId,
      role,
    )
    .toArray();
  if (rows.length === 0) return null;
  const r = rows[0];
  return {
    id: r.id,
    number: r.number,
    role: r.role,
    direction: r.direction,
    amountMinor: r.amount_minor,
    businessDate: r.business_date,
    version: r.version,
  };
}

function insertOpeningJournalSql(
  sql: SqlStorage,
  params: {
    sourceType: 'OPENING_BALANCE' | 'OPENING_BALANCE_REVERSAL';
    sourceId: string;
    sourceNumber: string;
    partyId: string;
    role: TradingRole;
    accountCode: string;
    partySignedMinor: number;
    businessDate: string;
    nowIso: string;
  },
): string {
  assertPeriodOpenTx(sql, params.businessDate, 'record party opening');
  const entryId = generateUlid();
  sql.exec(
    `INSERT INTO journal_entries (id, source_type, source_id, source_number, business_date, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    entryId,
    params.sourceType,
    params.sourceId,
    params.sourceNumber,
    params.businessDate,
    params.nowIso,
  );
  touchTenantWriteTx(sql, params.nowIso);
  // Leg 1: Party control account (partySignedMinor)
  sql.exec(
    `INSERT INTO journal_lines (id, entry_id, account_code, amount_signed_minor, party_id, party_role)
     VALUES (?, ?, ?, ?, ?, ?)`,
    generateUlid(),
    entryId,
    params.accountCode,
    params.partySignedMinor,
    params.partyId,
    params.role,
  );
  // Leg 2: Opening Equity offset (-partySignedMinor) => exact double-entry sum === 0!
  sql.exec(
    `INSERT INTO journal_lines (id, entry_id, account_code, amount_signed_minor, party_id, party_role)
     VALUES (?, ?, 'OPENING_EQUITY', ?, NULL, NULL)`,
    generateUlid(),
    entryId,
    -params.partySignedMinor,
  );
  return entryId;
}

/**
 * Posts a non-cash historical party opening balance against OPENING_EQUITY.
 * Intentionally requires NO open cash session even when cash_session_enabled = ON (AGENTS.md / D08).
 */
export async function createHistoricalPartyOpeningTx(
  ctx: PartyStoreContext,
  actorId: string,
  callerPerms: ReadonlySet<PermissionCode>,
  partyId: string,
  operationId: string | null,
  rawBody: Record<string, unknown>,
): Promise<HistoricalPartyOpeningDto> {
  if (!isUlid(partyId)) throw new DomainError('VALIDATION_ERROR', 'Invalid party ID', 400);
  if (!operationId || !isUlid(operationId)) {
    throw new DomainError('INVALID_OPERATION_ID', 'Idempotency-Key header (ULID) is required', 400);
  }
  const input = validatePartyOpeningCreateInput(rawBody);
  assertHasPermission(callerPerms, roleManagePermission(input.role), `post ${input.role} historical opening`);

  const requestHash = await sha256Hex(JSON.stringify({ kind: 'party.v2.opening.create', partyId, input }));
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const idem = ctx.sql
      .exec<{ request_hash: string; response_json: string }>(
        'SELECT request_hash, response_json FROM idempotency_keys WHERE operation_id = ? LIMIT 1',
        operationId,
      )
      .toArray();
    if (idem.length > 0) {
      if (idem[0].request_hash !== requestHash) {
        throw new DomainError('IDEMPOTENCY_KEY_REUSED', 'Idempotency key was used with a different opening payload', 409);
      }
      return JSON.parse(idem[0].response_json) as HistoricalPartyOpeningDto;
    }

    const partyRows = ctx.sql
      .exec<{ status: TradingStatus; is_system_reserved: number }>(
        `SELECT p.status, p.is_system_reserved
         FROM parties p
         JOIN party_roles pr ON pr.party_id = p.id
         WHERE p.id = ? AND pr.role = ?
         LIMIT 1`,
        partyId,
        input.role,
      )
      .toArray();
    if (partyRows.length === 0) throw new DomainError('NOT_FOUND', 'Party not found for the requested role', 404);
    if (partyRows[0].is_system_reserved === 1) {
      throw new DomainError('SYSTEM_RESERVED', 'System-reserved party cannot receive historical opening balances', 409);
    }
    if (partyRows[0].status !== 'ACTIVE') {
      throw new DomainError('PARTY_INACTIVE', 'Inactive party cannot receive historical opening balances', 409);
    }

    const existingOpening = ctx.sql
      .exec<{ id: string }>('SELECT id FROM party_openings WHERE party_id = ? AND role = ? LIMIT 1', partyId, input.role)
      .toArray();
    if (existingOpening.length > 0) {
      throw new DomainError(
        'ALREADY_EXISTS',
        `Historical opening balance already exists for ${input.role}; use versioned correction (PATCH) instead`,
        409,
      );
    }

    const openingId = generateUlid();
    const number = nextOpeningNumber(ctx.sql);
    const { accountCode, signedSign } = resolveOpeningControlAccount(input.role, input.direction);
    const entryId = insertOpeningJournalSql(ctx.sql, {
      sourceType: 'OPENING_BALANCE',
      sourceId: openingId,
      sourceNumber: number,
      partyId,
      role: input.role,
      accountCode,
      partySignedMinor: signedSign * input.amountMinor,
      businessDate: input.businessDate,
      nowIso,
    });

    ctx.sql.exec(
      `INSERT INTO party_openings (
         id, number, party_id, role, direction, amount_minor, business_date,
         journal_entry_id, version, created_by_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      openingId,
      number,
      partyId,
      input.role,
      input.direction,
      input.amountMinor,
      input.businessDate,
      entryId,
      actorId,
      nowIso,
      nowIso,
    );

    const dto: HistoricalPartyOpeningDto = {
      id: openingId,
      number,
      role: input.role,
      direction: input.direction,
      amountMinor: input.amountMinor,
      businessDate: input.businessDate,
      version: 1,
    };

    ctx.sql.exec(
      `INSERT INTO idempotency_keys (operation_id, request_hash, status_code, response_json, created_at)
       VALUES (?, ?, 201, ?, ?)`,
      operationId,
      requestHash,
      JSON.stringify(dto),
      nowIso,
    );
    ctx.writeAudit(
      'party.opening_posted',
      openingId,
      actorId,
      { partyId, role: input.role, number, direction: input.direction, amountMinor: input.amountMinor },
      nowIso,
    );
    return dto;
  });
}

/**
 * Source-linked CAS correction of an existing historical party opening balance.
 * Posts an immutable reversal journal on the prior opening's business_date + replacement opening journal
 * on the corrected businessDate in one transactionSync (NEVER deletes posted journals).
 */
export function correctHistoricalPartyOpeningTx(
  ctx: PartyStoreContext,
  actorId: string,
  callerPerms: ReadonlySet<PermissionCode>,
  partyId: string,
  rawBody: Record<string, unknown>,
): HistoricalPartyOpeningDto {
  if (!isUlid(partyId)) throw new DomainError('VALIDATION_ERROR', 'Invalid party ID', 400);
  const input = validatePartyOpeningCorrectionInput(rawBody);
  assertHasPermission(callerPerms, roleManagePermission(input.role), `correct ${input.role} historical opening`);
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const partyRows = ctx.sql
      .exec<{ status: TradingStatus; is_system_reserved: number }>(
        `SELECT p.status, p.is_system_reserved
         FROM parties p
         JOIN party_roles pr ON pr.party_id = p.id
         WHERE p.id = ? AND pr.role = ?
         LIMIT 1`,
        partyId,
        input.role,
      )
      .toArray();
    if (partyRows.length === 0) {
      throw new DomainError('NOT_FOUND', 'Party not found for the requested role', 404);
    }
    if (partyRows[0].is_system_reserved === 1) {
      throw new DomainError('SYSTEM_RESERVED', 'System-reserved party opening cannot be modified', 409);
    }
    if (partyRows[0].status !== 'ACTIVE') {
      throw new DomainError('PARTY_INACTIVE', 'Inactive party opening cannot be modified', 409);
    }

    const rows = ctx.sql
      .exec<{
        id: string;
        number: string;
        direction: OpeningDirection;
        amount_minor: number;
        business_date: string;
        version: number;
      }>(
        `SELECT id, number, direction, amount_minor, business_date, version
         FROM party_openings
         WHERE party_id = ? AND role = ?
         LIMIT 1`,
        partyId,
        input.role,
      )
      .toArray();
    if (rows.length === 0) {
      throw new DomainError('NOT_FOUND', `No historical opening balance exists for ${input.role}`, 404);
    }
    const existing = rows[0];
    if (existing.version !== input.expectedVersion) {
      throw new DomainError('VERSION_CONFLICT', 'Historical opening was modified concurrently', 409);
    }

    // 1. Post immutable reversal journal on existing.business_date so the superseded opening nets to 0 on its own date (P1-1)
    const prevMap = resolveOpeningControlAccount(input.role, existing.direction);
    insertOpeningJournalSql(ctx.sql, {
      sourceType: 'OPENING_BALANCE_REVERSAL',
      sourceId: existing.id,
      sourceNumber: `${existing.number}-REV-V${existing.version}`,
      partyId,
      role: input.role,
      accountCode: prevMap.accountCode,
      partySignedMinor: -(prevMap.signedSign * existing.amount_minor),
      businessDate: existing.business_date,
      nowIso,
    });

    // 2. Post immutable replacement opening journal on input.businessDate
    const nextVersion = existing.version + 1;
    const nextMap = resolveOpeningControlAccount(input.role, input.direction);
    const newEntryId = insertOpeningJournalSql(ctx.sql, {
      sourceType: 'OPENING_BALANCE',
      sourceId: existing.id,
      sourceNumber: `${existing.number}-V${nextVersion}`,
      partyId,
      role: input.role,
      accountCode: nextMap.accountCode,
      partySignedMinor: nextMap.signedSign * input.amountMinor,
      businessDate: input.businessDate,
      nowIso,
    });

    ctx.sql.exec(
      `UPDATE party_openings
       SET direction = ?, amount_minor = ?, business_date = ?, journal_entry_id = ?, version = ?, updated_at = ?
       WHERE id = ?`,
      input.direction,
      input.amountMinor,
      input.businessDate,
      newEntryId,
      nextVersion,
      nowIso,
      existing.id,
    );

    ctx.writeAudit(
      'party.opening_corrected',
      existing.id,
      actorId,
      {
        partyId,
        role: input.role,
        number: existing.number,
        previous: { direction: existing.direction, amountMinor: existing.amount_minor, businessDate: existing.business_date },
        next: { direction: input.direction, amountMinor: input.amountMinor, businessDate: input.businessDate },
        reason: input.reason,
        version: nextVersion,
      },
      nowIso,
    );

    return {
      id: existing.id,
      number: existing.number,
      role: input.role,
      direction: input.direction,
      amountMinor: input.amountMinor,
      businessDate: input.businessDate,
      version: nextVersion,
    };
  });
}

export function readTradingPartyLedger(
  ctx: PartyStoreContext,
  callerPerms: ReadonlySet<PermissionCode>,
  partyId: string,
  rawParams: URLSearchParams,
): TradingLedgerDto {
  if (!isUlid(partyId)) throw new DomainError('VALIDATION_ERROR', 'Invalid party ID', 400);
  const query: PartyLedgerQueryInput = validatePartyLedgerQuery(rawParams);
  assertHasPermission(callerPerms, roleViewPermission(query.role), `read ${query.role} ledger`);

  const partyRows = ctx.sql
    .exec<{ id: string; name: string }>(
      `SELECT p.id, p.name
       FROM parties p
       JOIN party_roles pr ON pr.party_id = p.id
       WHERE p.id = ? AND pr.role = ?
       LIMIT 1`,
      partyId,
      query.role,
    )
    .toArray();
  if (partyRows.length === 0) throw new DomainError('NOT_FOUND', 'Party not found for the requested role', 404);
  const partyName = partyRows[0].name;

  const [acc1, acc2] = ROLE_CONTROL_ACCOUNTS[query.role];
  const allLines = ctx.sql
    .exec<{
      journal_entry_id: string;
      journal_line_id: string;
      business_date: string;
      source_type: string;
      source_id: string;
      source_number: string | null;
      account_code: string;
      amount_signed_minor: number;
    }>(
      `SELECT
         je.id AS journal_entry_id,
         jl.id AS journal_line_id,
         je.business_date,
         je.source_type,
         je.source_id,
         je.source_number,
         jl.account_code,
         jl.amount_signed_minor
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       WHERE jl.party_id = ? AND jl.account_code IN (?, ?)
       ORDER BY je.business_date ASC, jl.id ASC`,
      partyId,
      acc1,
      acc2,
    )
    .toArray();

  // Compute exact opening balance strictly before fromDate and collect window rows
  let openingNet = 0;
  let runningNet = 0;
  let totalDebitMinor = 0;
  let totalCreditMinor = 0;
  const windowRows: TradingLedgerRowDto[] = [];

  for (const line of allLines) {
    const amt = Number(line.amount_signed_minor);
    if (query.fromDate && line.business_date < query.fromDate) {
      openingNet += amt;
      runningNet += amt;
      continue;
    }
    if (query.toDate && line.business_date > query.toDate) {
      continue;
    }
    runningNet += amt;
    const debitMinor = amt > 0 ? amt : 0;
    const creditMinor = amt < 0 ? -amt : 0;
    totalDebitMinor += debitMinor;
    totalCreditMinor += creditMinor;
    windowRows.push({
      journalEntryId: line.journal_entry_id,
      journalLineId: line.journal_line_id,
      businessDate: line.business_date,
      sourceDocumentType: line.source_type,
      sourceDocumentId: line.source_id,
      sourceNumber: line.source_number ?? `${line.source_type}-${line.source_id.slice(-6)}`,
      account: line.account_code,
      amountMinor: amt,
      debitMinor,
      creditMinor,
      runningBalanceMinor: runningNet,
    });
  }

  let startIdx = 0;
  if (query.cursor) {
    const idx = windowRows.findIndex((r) => r.journalLineId === query.cursor);
    if (idx < 0) {
      throw new DomainError(
        'INVALID_CURSOR',
        'Ledger pagination cursor is invalid or outside the requested date window',
        400,
        { field: 'cursor' },
      );
    }
    startIdx = idx + 1;
  }
  const pageRows = windowRows.slice(startIdx, startIdx + query.limit);
  const hasMore = startIdx + query.limit < windowRows.length;
  const nextCursor = hasMore && pageRows.length > 0 ? pageRows[pageRows.length - 1].journalLineId : null;

  return {
    partyId,
    partyName,
    openingBalance: buildRoleBalance(openingNet),
    rows: pageRows,
    closingBalance: buildRoleBalance(runningNet),
    totalDebitMinor,
    totalCreditMinor,
    page: { nextCursor, hasMore },
  };
}

export async function importTradingPartiesBatchTx(
  ctx: PartyStoreContext,
  actorId: string,
  callerPerms: ReadonlySet<PermissionCode>,
  operationId: string | null,
  rawBody: Record<string, unknown>,
): Promise<PartyImportReceiptDto> {
  if (!operationId || !isUlid(operationId)) {
    throw new DomainError('INVALID_OPERATION_ID', 'Idempotency-Key header (ULID) is required for party import', 400);
  }
  const batch = validatePartyImportBatch(rawBody);
  const neededRoles = new Set<TradingRole>();
  let usesCustomerGroups = false;
  for (const item of batch.items) {
    for (const r of item.roles) neededRoles.add(r);
    if (item.customerGroupName !== null) usesCustomerGroups = true;
  }
  for (const r of neededRoles) {
    assertHasPermission(callerPerms, roleManagePermission(r), `import ${r} parties`);
  }

  const requestHash = await sha256Hex(JSON.stringify({ kind: 'parties.v2.import', batch }));
  const nowIso = new Date().toISOString();

  return ctx.transactionSync(() => {
    const idem = ctx.sql
      .exec<{ request_hash: string; response_json: string }>(
        'SELECT request_hash, response_json FROM idempotency_keys WHERE operation_id = ? LIMIT 1',
        operationId,
      )
      .toArray();
    if (idem.length > 0) {
      if (idem[0].request_hash !== requestHash) {
        throw new DomainError(
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency key was used with a different party import payload',
          409,
        );
      }
      return JSON.parse(idem[0].response_json) as PartyImportReceiptDto;
    }

    if (neededRoles.has('VENDOR')) {
      assertFeatureEnabled(ctx.sql, 'vendors_enabled', 'Vendors');
    }
    if (usesCustomerGroups) {
      assertFeatureEnabled(ctx.sql, 'customer_groups_enabled', 'Customer groups');
    }

    let createdGroups = 0;
    let openingsPosted = 0;
    const partyIds: string[] = [];
    const seenBatchPhones = new Set<string>();

    function resolveOrCreateGroup(groupName: string | null): string | null {
      if (!groupName) return null;
      const norm = normalizePartyNameKey(groupName);
      const found = ctx.sql
        .exec<{ id: string }>('SELECT id FROM customer_groups WHERE name_norm = ? LIMIT 1', norm)
        .toArray();
      if (found.length > 0) return found[0].id;
      assertHasPermission(callerPerms, 'party.customer.manage', 'auto-create customer group during import');
      const id = generateUlid();
      ctx.sql.exec(
        `INSERT INTO customer_groups (id, name, name_norm, version, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
        id,
        groupName,
        norm,
        nowIso,
        nowIso,
      );
      createdGroups += 1;
      return id;
    }

    for (let i = 0; i < batch.items.length; i += 1) {
      const item = batch.items[i];
      const phoneNorm = normalizePartyPhoneKey(item.phone);
      if (phoneNorm) {
        if (seenBatchPhones.has(phoneNorm)) {
          throw new DomainError(
            'DUPLICATE_ENTRY',
            `items[${i}]: duplicate phone "${item.phone}" within import batch`,
            409,
            { field: `items[${i}].phone` },
          );
        }
        const existingPhone = ctx.sql
          .exec<{ id: string }>('SELECT id FROM parties WHERE phone_norm = ? LIMIT 1', phoneNorm)
          .toArray();
        if (existingPhone.length > 0) {
          throw new DomainError(
            'DUPLICATE_ENTRY',
            `items[${i}]: a party with phone "${item.phone}" already exists`,
            409,
            { field: `items[${i}].phone` },
          );
        }
        seenBatchPhones.add(phoneNorm);
      }

      const groupId = resolveOrCreateGroup(item.customerGroupName);
      const partyId = generateUlid();
      ctx.sql.exec(
        `INSERT INTO parties (
           id, name, name_norm, phone, phone_norm, address, guardian_name, nid, email, notes,
           customer_group_id, credit_limit_minor, status, is_system_reserved, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 0, 1, ?, ?)`,
        partyId,
        item.name,
        normalizePartyNameKey(item.name),
        item.phone,
        phoneNorm,
        item.address,
        item.guardianName,
        item.nid,
        item.email,
        item.notes,
        groupId,
        item.creditLimitMinor,
        nowIso,
        nowIso,
      );

      for (const r of item.roles) {
        ctx.sql.exec('INSERT INTO party_roles (party_id, role, created_at) VALUES (?, ?, ?)', partyId, r, nowIso);
      }

      if (item.opening) {
        const openingId = generateUlid();
        const number = nextOpeningNumber(ctx.sql);
        const { accountCode, signedSign } = resolveOpeningControlAccount(item.opening.role, item.opening.direction);
        const entryId = insertOpeningJournalSql(ctx.sql, {
          sourceType: 'OPENING_BALANCE',
          sourceId: openingId,
          sourceNumber: number,
          partyId,
          role: item.opening.role,
          accountCode,
          partySignedMinor: signedSign * item.opening.amountMinor,
          businessDate: item.opening.businessDate,
          nowIso,
        });
        ctx.sql.exec(
          `INSERT INTO party_openings (
             id, number, party_id, role, direction, amount_minor, business_date,
             journal_entry_id, version, created_by_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
          openingId,
          number,
          partyId,
          item.opening.role,
          item.opening.direction,
          item.opening.amountMinor,
          item.opening.businessDate,
          entryId,
          actorId,
          nowIso,
          nowIso,
        );
        openingsPosted += 1;
      }

      partyIds.push(partyId);
    }

    const receipt: PartyImportReceiptDto = {
      importedCount: partyIds.length,
      createdGroups,
      openingsPosted,
      partyIds,
    };

    ctx.sql.exec(
      `INSERT INTO idempotency_keys (operation_id, request_hash, status_code, response_json, created_at)
       VALUES (?, ?, 201, ?, ?)`,
      operationId,
      requestHash,
      JSON.stringify(receipt),
      nowIso,
    );
    ctx.writeAudit(
      'parties.batch_imported',
      operationId,
      actorId,
      { importedCount: receipt.importedCount, createdGroups, openingsPosted },
      nowIso,
    );
    return receipt;
  });
}
