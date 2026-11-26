import { ALL_PERMISSIONS, type PermissionCode } from './permissions.ts';
import { DomainError } from '../http/envelope.ts';

export const SUPPORTED_TIMEZONES = [
  'Asia/Dhaka',
  'UTC',
  'Asia/Kolkata',
  'Asia/Dubai',
  'Asia/Singapore',
  'Asia/Riyadh',
  'Europe/London',
  'America/New_York',
] as const;

export interface SettingDescriptor {
  key: string;
  group: string;
  label: string;
  detail: string;
  kind: 'TOGGLE' | 'CHOICE';
  options: string[];
  defaultValue: string;
  requires: string[];
  stepUp: boolean;
  consumedBy: string;
  inEffect: boolean;
}

export function buildSettingsCatalogue(): SettingDescriptor[] {
  return [
    {
      key: 'cash_session_enabled',
      group: 'money',
      label: 'Daily Cash Session Tracking',
      detail: 'Require an open daily cash drawer session for cash sales, collections, and cash expenses.',
      kind: 'TOGGLE',
      options: ['off', 'on'],
      defaultValue: 'off',
      requires: ['settings.module.toggle'],
      stepUp: false,
      consumedBy: 'cash-session',
      inEffect: true,
    },
    {
      key: 'pos_rounding_mode',
      group: 'sales',
      label: 'POS Whole-Taka Rounding',
      detail: 'Round POS invoice grand totals to the nearest whole taka (৳1).',
      kind: 'CHOICE',
      options: ['nearest_1', 'none'],
      defaultValue: 'nearest_1',
      requires: ['settings.setting.edit'],
      stepUp: false,
      consumedBy: 'pos',
      inEffect: true,
    },
    {
      key: 'allow_negative_stock',
      group: 'inventory',
      label: 'Allow Negative Stock Sales',
      detail: 'Permit selling when stock reaches zero and reconcile on later stock-in.',
      kind: 'TOGGLE',
      options: ['off', 'on'],
      defaultValue: 'off',
      requires: ['settings.setting.edit'],
      stepUp: false,
      consumedBy: 'inventory',
      inEffect: true,
    },
    {
      key: 'customer_groups_enabled',
      group: 'party',
      label: 'Customer Groups',
      detail: 'Enable grouping customers for segmentation, filtering, and reporting.',
      kind: 'TOGGLE',
      options: ['off', 'on'],
      defaultValue: 'on',
      requires: ['settings.setting.edit'],
      stepUp: false,
      consumedBy: 'parties',
      inEffect: true,
    },
    {
      key: 'vendors_enabled',
      group: 'party',
      label: 'Consignment & Service Vendors',
      detail: 'Enable the Vendor party role alongside Customers and Suppliers.',
      kind: 'TOGGLE',
      options: ['off', 'on'],
      defaultValue: 'on',
      requires: ['settings.setting.edit'],
      stepUp: false,
      consumedBy: 'parties',
      inEffect: true,
    },
    {
      key: 'party_field_address',
      group: 'party',
      label: 'Party Address Field',
      detail: 'Show address field on Party profiles.',
      kind: 'TOGGLE',
      options: ['off', 'on'],
      defaultValue: 'on',
      requires: ['settings.setting.edit'],
      stepUp: false,
      consumedBy: 'parties',
      inEffect: true,
    },
    {
      key: 'party_field_guardian_name',
      group: 'party',
      label: 'Party Guardian Name Field',
      detail: 'Show guardian or father name field on Party profiles.',
      kind: 'TOGGLE',
      options: ['off', 'on'],
      defaultValue: 'on',
      requires: ['settings.setting.edit'],
      stepUp: false,
      consumedBy: 'parties',
      inEffect: true,
    },
    {
      key: 'party_field_nid',
      group: 'party',
      label: 'Party NID Field',
      detail: 'Show national ID (NID) field on Party profiles.',
      kind: 'TOGGLE',
      options: ['off', 'on'],
      defaultValue: 'on',
      requires: ['settings.setting.edit'],
      stepUp: false,
      consumedBy: 'parties',
      inEffect: true,
    },
    {
      key: 'party_field_email',
      group: 'party',
      label: 'Party Email Field',
      detail: 'Show email field on Party profiles.',
      kind: 'TOGGLE',
      options: ['off', 'on'],
      defaultValue: 'on',
      requires: ['settings.setting.edit'],
      stepUp: false,
      consumedBy: 'parties',
      inEffect: true,
    },
    {
      key: 'party_field_notes',
      group: 'party',
      label: 'Party Notes Field',
      detail: 'Show internal notes field on Party profiles.',
      kind: 'TOGGLE',
      options: ['off', 'on'],
      defaultValue: 'on',
      requires: ['settings.setting.edit'],
      stepUp: false,
      consumedBy: 'parties',
      inEffect: true,
    },
  ];
}

export interface PermissionDescriptor {
  code: string;
  group: string;
  label: string;
  detail: string;
}

const GROUP_LABELS: Record<string, string> = {
  settings: 'Settings',
  audit: 'Audit',
  user: 'Team & Roles',
  catalog: 'Catalog',
  inventory: 'Inventory',
  party: 'Parties',
  cash: 'Cash',
  bank: 'Bank & MFS',
  money: 'Money Accounts',
  sale: 'Sales & POS',
  purchase: 'Purchases',
  expense: 'Expenses',
  recovery: 'Recovery',
};

function humanizePermission(code: PermissionCode): { group: string; label: string; detail: string } {
  const parts = code.split('.');
  const prefix = parts[0] ?? 'general';
  const group = GROUP_LABELS[prefix] ?? prefix;
  const label = parts
    .slice(1)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ');
  return {
    group,
    label: `${group}: ${label}`,
    detail: `Grants ${code} access within this business.`,
  };
}

export function buildPermissionCatalogue(): PermissionDescriptor[] {
  return ALL_PERMISSIONS.map((code) => ({
    code,
    ...humanizePermission(code),
  }));
}

export interface InvoicePhonePair {
  label: string;
  number: string;
}

export interface InvoiceSettingsDto {
  language: 'EN' | 'BN';
  defaultTemplate: 'A4' | 'THERMAL_80';
  showLogo: boolean;
  showBusinessBlock: boolean;
  showCustomerBlock: boolean;
  showSku: boolean;
  showBarcode: boolean;
  showDiscount: boolean;
  showPaymentBreakdown: boolean;
  showDue: boolean;
  showAmountInWords: boolean;
  headerText: string | null;
  showHeaderText: boolean;
  invoiceTitle: string | null;
  businessNameEn: string | null;
  proprietorName: string | null;
  proprietorNote: string | null;
  businessDescription: string | null;
  businessPhone2: string | null;
  contactPhones: InvoicePhonePair[];
  mfsNumbers: InvoicePhonePair[];
  terms: string[];
  paymentTermsDays: number;
  paymentTermsLabel: string | null;
  thermalPaper: '58mm' | '80mm';
  showSignatureLines: boolean;
  hasLogo: boolean;
  businessName: string | null;
  businessAddress: string | null;
  businessPhone: string | null;
  footerText: string | null;
  termsText: string | null;
  businessPadEnabled: boolean;
  businessPadTopMm: number;
  pageMarginMm: number;
}

export function buildDefaultInvoiceSettings(businessName: string | null = null): InvoiceSettingsDto {
  return {
    language: 'EN',
    defaultTemplate: 'A4',
    showLogo: true,
    showBusinessBlock: true,
    showCustomerBlock: true,
    showSku: false,
    showBarcode: false,
    showDiscount: true,
    showPaymentBreakdown: true,
    showDue: true,
    showAmountInWords: true,
    headerText: null,
    showHeaderText: false,
    invoiceTitle: null,
    businessNameEn: null,
    proprietorName: null,
    proprietorNote: null,
    businessDescription: null,
    businessPhone2: null,
    contactPhones: [],
    mfsNumbers: [],
    terms: [],
    paymentTermsDays: 0,
    paymentTermsLabel: null,
    thermalPaper: '80mm',
    showSignatureLines: true,
    hasLogo: false,
    businessName,
    businessAddress: null,
    businessPhone: null,
    footerText: null,
    termsText: null,
    businessPadEnabled: false,
    businessPadTopMm: 35,
    pageMarginMm: 10,
  };
}

const WRITABLE_BOOL_KEYS = new Set<string>([
  'showLogo',
  'showBusinessBlock',
  'showCustomerBlock',
  'showSku',
  'showBarcode',
  'showDiscount',
  'showPaymentBreakdown',
  'showDue',
  'showAmountInWords',
  'showHeaderText',
  'showSignatureLines',
  'businessPadEnabled',
]);

const WRITABLE_NULLABLE_TEXT_KEYS = new Set<string>([
  'headerText',
  'invoiceTitle',
  'businessNameEn',
  'proprietorName',
  'proprietorNote',
  'businessDescription',
  'businessPhone2',
  'paymentTermsLabel',
  'businessName',
  'businessAddress',
  'businessPhone',
  'footerText',
  'termsText',
]);

const INT_BOUNDS: Record<string, [number, number]> = {
  paymentTermsDays: [0, 365],
  businessPadTopMm: [0, 150],
  pageMarginMm: [0, 50],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validatePhoneList(raw: unknown, field: string): InvoicePhonePair[] {
  if (!Array.isArray(raw) || raw.length > 10) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be an array of up to 10 phone entries`, 400, { field });
  }
  const result: InvoicePhonePair[] = [];
  for (const item of raw) {
    if (
      !isRecord(item) ||
      typeof item.label !== 'string' ||
      typeof item.number !== 'string' ||
      item.label.length > 40 ||
      item.number.length > 40
    ) {
      throw new DomainError('VALIDATION_ERROR', `${field} contains an invalid entry`, 400, { field });
    }
    result.push({ label: item.label, number: item.number });
  }
  return result;
}

export function validateInvoiceSettingsPatch(raw: Record<string, unknown>): Partial<Omit<InvoiceSettingsDto, 'hasLogo'>> {
  const keys = Object.keys(raw);
  if (keys.length === 0) {
    throw new DomainError('VALIDATION_ERROR', 'At least one invoice setting field is required', 400);
  }
  const patch: Record<string, unknown> = {};
  for (const key of keys) {
    const value = raw[key];
    if (key === 'hasLogo') {
      throw new DomainError('VALIDATION_ERROR', 'hasLogo is derived from uploaded logo and cannot be set directly', 400, {
        field: 'hasLogo',
      });
    }
    if (key === 'language') {
      if (value !== 'EN' && value !== 'BN') {
        throw new DomainError('VALIDATION_ERROR', 'language must be EN or BN', 400, { field: key });
      }
      patch[key] = value;
      continue;
    }
    if (key === 'defaultTemplate') {
      if (value !== 'A4' && value !== 'THERMAL_80') {
        throw new DomainError('VALIDATION_ERROR', 'defaultTemplate must be A4 or THERMAL_80', 400, { field: key });
      }
      patch[key] = value;
      continue;
    }
    if (key === 'thermalPaper') {
      if (value !== '58mm' && value !== '80mm') {
        throw new DomainError('VALIDATION_ERROR', 'thermalPaper must be 58mm or 80mm', 400, { field: key });
      }
      patch[key] = value;
      continue;
    }
    if (WRITABLE_BOOL_KEYS.has(key)) {
      if (typeof value !== 'boolean') {
        throw new DomainError('VALIDATION_ERROR', `${key} must be a boolean`, 400, { field: key });
      }
      patch[key] = value;
      continue;
    }
    if (WRITABLE_NULLABLE_TEXT_KEYS.has(key)) {
      if (value !== null && (typeof value !== 'string' || value.length > 500)) {
        throw new DomainError('VALIDATION_ERROR', `${key} must be null or string (<= 500 chars)`, 400, { field: key });
      }
      patch[key] = value;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(INT_BOUNDS, key)) {
      const [min, max] = INT_BOUNDS[key];
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
        throw new DomainError('VALIDATION_ERROR', `${key} must be an integer between ${min} and ${max}`, 400, {
          field: key,
        });
      }
      patch[key] = value;
      continue;
    }
    if (key === 'contactPhones' || key === 'mfsNumbers') {
      patch[key] = validatePhoneList(value, key);
      continue;
    }
    if (key === 'terms') {
      if (!Array.isArray(value) || value.length > 20 || !value.every((v) => typeof v === 'string' && v.length <= 200)) {
        throw new DomainError('VALIDATION_ERROR', 'terms must be an array of up to 20 strings (<= 200 chars each)', 400, {
          field: 'terms',
        });
      }
      patch[key] = value;
      continue;
    }
    throw new DomainError('VALIDATION_ERROR', `Unsupported invoice setting field: ${key}`, 400, { field: key });
  }
  return patch as Partial<Omit<InvoiceSettingsDto, 'hasLogo'>>;
}

/**
 * Returns true if candidate refund cap exceeds the actor's ceiling cap.
 * `null` represents unlimited refunds; `0` represents no cash refunds.
 */
export function exceedsRefundCap(candidate: number | null, ceiling: number | null): boolean {
  if (ceiling === null) return false; // Unlimited ceiling covers everything
  if (candidate === null) return true; // Unlimited candidate exceeds any finite ceiling
  return candidate > ceiling;
}

export type LogoMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

const ALLOWED_LOGO_MIMES = new Set<LogoMime>(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_LOGO_BASE64_LEN = 2 * 1024 * 1024;
const MAX_LOGO_BYTES = 1_572_864;

function matchesImageSignature(mime: LogoMime, bytes: Uint8Array): boolean {
  if (mime === 'image/png') {
    return (
      bytes.length >= 8 &&
      bytes[0] === 137 &&
      bytes[1] === 80 &&
      bytes[2] === 78 &&
      bytes[3] === 71 &&
      bytes[4] === 13 &&
      bytes[5] === 10 &&
      bytes[6] === 26 &&
      bytes[7] === 10
    );
  }
  if (mime === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  }
  if (mime === 'image/gif') {
    const hdr = String.fromCharCode(...bytes.subarray(0, 6));
    return hdr === 'GIF87a' || hdr === 'GIF89a';
  }
  // image/webp
  return (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' &&
    String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP'
  );
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function hasCanonicalBase64Padding(b64: string): boolean {
  if (b64.endsWith('==')) {
    const idx = B64_ALPHABET.indexOf(b64[b64.length - 3] ?? '');
    return idx >= 0 && (idx & 0x0f) === 0;
  }
  if (b64.endsWith('=')) {
    const idx = B64_ALPHABET.indexOf(b64[b64.length - 2] ?? '');
    return idx >= 0 && (idx & 0x03) === 0;
  }
  return true;
}

export function validateLogoUpload(
  mimeRaw: unknown,
  dataBase64Raw: unknown,
): { mime: LogoMime; bytes: Uint8Array } {
  if (typeof mimeRaw !== 'string' || !ALLOWED_LOGO_MIMES.has(mimeRaw as LogoMime)) {
    throw new DomainError('VALIDATION_ERROR', 'mime must be image/png, image/jpeg, image/webp, or image/gif', 400, {
      field: 'mime',
    });
  }
  const mime = mimeRaw as LogoMime;
  if (
    typeof dataBase64Raw !== 'string' ||
    dataBase64Raw.length < 16 ||
    dataBase64Raw.length > MAX_LOGO_BASE64_LEN ||
    dataBase64Raw.length % 4 !== 0 ||
    !CANONICAL_BASE64.test(dataBase64Raw) ||
    !hasCanonicalBase64Padding(dataBase64Raw)
  ) {
    throw new DomainError('VALIDATION_ERROR', 'dataBase64 must be valid canonical base64 image data', 400, {
      field: 'dataBase64',
    });
  }
  let binary: string;
  try {
    binary = atob(dataBase64Raw);
  } catch {
    throw new DomainError('VALIDATION_ERROR', 'Invalid base64 encoding', 400, { field: 'dataBase64' });
  }
  if (binary.length === 0 || binary.length > MAX_LOGO_BYTES) {
    throw new DomainError('VALIDATION_ERROR', 'Logo size exceeds maximum allowed bytes', 400, { field: 'dataBase64' });
  }
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  if (!matchesImageSignature(mime, bytes)) {
    throw new DomainError('VALIDATION_ERROR', 'Uploaded image bytes do not match declared MIME type', 400, {
      field: 'mime',
    });
  }
  return { mime, bytes };
}
