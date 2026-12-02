import { DomainError } from '../http/envelope.ts';
import { isUlid } from './ulid.ts';
import { isValidStaffRoleId, type StaffAssignment } from './saasRbac.ts';

export const MAX_MONEY_MINOR = 900_000_000_000;

export function failValidation(message: string, field?: string): never {
  throw new DomainError('VALIDATION_ERROR', message, 400, field ? { field } : undefined);
}

export function assertExactKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      failValidation(`Unknown field "${key}"`, key);
    }
  }
}

export function requireNonEmptyString(
  value: unknown,
  field: string,
  maxLen: number,
  minLen = 1,
): string {
  if (typeof value !== 'string') failValidation(`${field} must be a string`, field);
  const trimmed = value.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    failValidation(`${field} must be between ${minLen} and ${maxLen} characters`, field);
  }
  return trimmed;
}

export function optionalString(
  value: unknown,
  field: string,
  maxLen: number,
): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') failValidation(`${field} must be a string`, field);
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    failValidation(`${field} exceeds maximum length of ${maxLen}`, field);
  }
  return trimmed.length === 0 ? null : trimmed;
}

export function requireEmail(value: unknown, field = 'email'): string {
  const email = requireNonEmptyString(value, field, 160, 5).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    failValidation(`${field} must be a valid email address`, field);
  }
  return email;
}

export function requireUlid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !isUlid(value)) {
    failValidation(`${field} must be a valid ULID`, field);
  }
  return value;
}

export function requireEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    failValidation(`${field} must be one of: ${allowed.join(', ')}`, field);
  }
  return value as T;
}

export function requireSafeInt(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    failValidation(`${field} must be an integer between ${min} and ${max}`, field);
  }
  return value;
}

export function requireIsoDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    failValidation(`${field} must be YYYY-MM-DD`, field);
  }
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    failValidation(`${field} is not a valid calendar date`, field);
  }
  return value;
}

export function requireAssignments(value: unknown, field = 'assignments'): StaffAssignment[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 9) {
    failValidation(`${field} must be a non-empty array of 1..9 role assignments`, field);
  }
  const result: StaffAssignment[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      failValidation(`Each entry in ${field} must be an object`, field);
    }
    const rec = item as Record<string, unknown>;
    assertExactKeys(rec, new Set(['roleId', 'scope']));
    if (!isValidStaffRoleId(rec.roleId)) {
      failValidation(`Invalid roleId "${String(rec.roleId)}"`, field);
    }
    let scope: 'ALL' | string[];
    if (rec.scope === 'ALL') {
      scope = 'ALL';
    } else if (Array.isArray(rec.scope) && rec.scope.length >= 1 && rec.scope.length <= 200) {
      const unique = new Set<string>();
      for (const tid of rec.scope) {
        if (typeof tid !== 'string' || !isUlid(tid)) {
          failValidation('Scoped tenant IDs must be valid ULIDs', field);
        }
        unique.add(tid);
      }
      scope = [...unique];
    } else {
      failValidation('scope must be "ALL" or a non-empty array of tenant ULIDs', field);
    }
    result.push({ roleId: rec.roleId, scope });
  }
  return result;
}

export function escapeSqlLike(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function parseLimit(raw: string | undefined, defaultLimit = 50, maxLimit = 100): number {
  if (raw === undefined || raw === '') return defaultLimit;
  if (!/^\d+$/.test(raw)) failValidation('limit must be a positive integer', 'limit');
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > maxLimit) {
    failValidation(`limit must be between 1 and ${maxLimit}`, 'limit');
  }
  return n;
}
