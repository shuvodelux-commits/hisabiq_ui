import { generateUlid, isUlid } from '../domain/ulid.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MIN_SECRET_BYTES = 32;

export interface SupportAccessClaim {
  gid: string; // support_access_requests.id ULID
  mode: 'READ_ONLY' | 'READ_WRITE';
  staffId: string; // platform_staff.id ULID
  override: boolean; // true only for SUPER_ADMIN override
}

export interface AccessTokenClaims {
  aud?: 'tenant-erp';
  sub: string; // userId ULID (or synthetic/owner ULID for support session)
  tid: string; // tenantId ULID
  sid: string; // refresh token family ULID (or grant ULID)
  usr: string; // username
  role: string; // role code
  sup?: SupportAccessClaim;
  jti: string; // token ULID
  iat: number; // unix seconds
  exp: number; // unix seconds
}

export interface OperatorTokenClaims {
  aud: 'saas-operator';
  sub: string; // platform_staff.id ULID
  sid: string; // platform_refresh_tokens.family_id ULID
  email: string;
  code: string; // staff_code
  jti: string;
  iat: number;
  exp: number;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input + '='.repeat((4 - (input.length % 4)) % 4);
  const base64 = padded.replace(/-/g, '+').replace(/_/g, '/');
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string, usages: ('sign' | 'verify')[]): Promise<CryptoKey> {
  const keyBytes = encoder.encode(secret);
  if (keyBytes.length < MIN_SECRET_BYTES) {
    throw new Error('JWT_SECRET must be at least 32 bytes');
  }
  return crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages,
  );
}

async function signRawJwt(payload: object, secret: string): Promise<string> {
  const headerPart = bytesToBase64Url(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const payloadPart = bytesToBase64Url(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${headerPart}.${payloadPart}`;
  const key = await importHmacKey(secret, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(signingInput)));
  return `${signingInput}.${bytesToBase64Url(signature)}`;
}

async function verifyRawJwt(token: string, secret: string): Promise<Record<string, unknown> | null> {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) {
    return null;
  }
  if (typeof secret !== 'string' || encoder.encode(secret).length < MIN_SECRET_BYTES) {
    return null;
  }
  const [headerPart, payloadPart, sigPart] = token.split('.');
  const headerBytes = base64UrlToBytes(headerPart);
  const payloadBytes = base64UrlToBytes(payloadPart);
  const sigBytes = base64UrlToBytes(sigPart);
  if (!headerBytes || !payloadBytes || !sigBytes || sigBytes.length !== 32) {
    return null;
  }

  let header: unknown;
  try {
    header = JSON.parse(decoder.decode(headerBytes));
  } catch {
    return null;
  }
  if (
    typeof header !== 'object' ||
    header === null ||
    (header as { alg?: unknown }).alg !== 'HS256' ||
    (header as { typ?: unknown }).typ !== 'JWT'
  ) {
    return null;
  }

  const key = await importHmacKey(secret, ['verify']);
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes as BufferSource,
    encoder.encode(`${headerPart}.${payloadPart}`),
  );
  if (!valid) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(decoder.decode(payloadBytes));
  } catch {
    return null;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  return payload as Record<string, unknown>;
}

export async function signAccessToken(
  input: Omit<AccessTokenClaims, 'jti' | 'iat' | 'exp' | 'aud'>,
  secret: string,
  ttlSeconds = 900,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  if (!isUlid(input.sub) || !isUlid(input.tid) || !isUlid(input.sid)) {
    throw new TypeError('JWT identity claims must be valid ULIDs');
  }
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new RangeError('ttlSeconds must be a positive safe integer');
  }

  const claims: AccessTokenClaims = {
    aud: 'tenant-erp',
    sub: input.sub,
    tid: input.tid,
    sid: input.sid,
    usr: input.usr,
    role: input.role,
    ...(input.sup ? { sup: input.sup } : {}),
    jti: generateUlid(),
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  };
  return signRawJwt(claims, secret);
}

export async function verifyAccessToken(
  token: string,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<AccessTokenClaims | null> {
  const payload = await verifyRawJwt(token, secret);
  if (!payload) return null;
  const c = payload as Partial<AccessTokenClaims>;
  if (c.aud !== undefined && c.aud !== 'tenant-erp') return null;
  if (
    !isUlid(c.sub) ||
    !isUlid(c.tid) ||
    !isUlid(c.sid) ||
    !isUlid(c.jti) ||
    typeof c.usr !== 'string' ||
    !c.usr.trim() ||
    typeof c.role !== 'string' ||
    !c.role.trim() ||
    typeof c.iat !== 'number' ||
    !Number.isSafeInteger(c.iat) ||
    typeof c.exp !== 'number' ||
    !Number.isSafeInteger(c.exp) ||
    c.exp <= nowSeconds
  ) {
    return null;
  }
  if (c.sup !== undefined) {
    const s = c.sup as Partial<SupportAccessClaim>;
    if (
      typeof s !== 'object' ||
      s === null ||
      !isUlid(s.gid) ||
      !isUlid(s.staffId) ||
      (s.mode !== 'READ_ONLY' && s.mode !== 'READ_WRITE') ||
      typeof s.override !== 'boolean'
    ) {
      return null;
    }
  }
  return c as AccessTokenClaims;
}

export async function signOperatorToken(
  input: Omit<OperatorTokenClaims, 'aud' | 'jti' | 'iat' | 'exp'>,
  secret: string,
  ttlSeconds = 900,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  if (!isUlid(input.sub) || !isUlid(input.sid)) {
    throw new TypeError('Operator JWT identity claims must be valid ULIDs');
  }
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new RangeError('ttlSeconds must be a positive safe integer');
  }
  const claims: OperatorTokenClaims = {
    aud: 'saas-operator',
    sub: input.sub,
    sid: input.sid,
    email: input.email,
    code: input.code,
    jti: generateUlid(),
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  };
  return signRawJwt(claims, secret);
}

export async function verifyOperatorToken(
  token: string,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<OperatorTokenClaims | null> {
  const payload = await verifyRawJwt(token, secret);
  if (!payload) return null;
  const c = payload as Partial<OperatorTokenClaims>;
  if (
    c.aud !== 'saas-operator' ||
    !isUlid(c.sub) ||
    !isUlid(c.sid) ||
    !isUlid(c.jti) ||
    typeof c.email !== 'string' ||
    !c.email.trim() ||
    typeof c.code !== 'string' ||
    !c.code.trim() ||
    typeof c.iat !== 'number' ||
    !Number.isSafeInteger(c.iat) ||
    typeof c.exp !== 'number' ||
    !Number.isSafeInteger(c.exp) ||
    c.exp <= nowSeconds
  ) {
    return null;
  }
  return c as OperatorTokenClaims;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Generates an opaque ASCII refresh token strictly matching src/integration/auth.ts
 * credential regex /^[A-Za-z0-9._-]+$/.
 */
export function generateRefreshToken(): string {
  const random = new Uint8Array(32);
  crypto.getRandomValues(random);
  let hex = '';
  for (let i = 0; i < random.length; i += 1) {
    hex += random[i].toString(16).padStart(2, '0');
  }
  return `rt_${generateUlid()}.${hex}`;
}

export function normalizeBangladeshPhone(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const ascii = raw
    .replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)))
    .trim()
    .replace(/[\s-]/g, '')
    .replace(/^\+?880/, '0');
  return /^01[3-9]\d{8}$/.test(ascii) ? ascii : null;
}

export function normalizeLoginIdentifier(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 120) return null;
  const phone = normalizeBangladeshPhone(trimmed);
  return phone ?? trimmed.toLowerCase();
}

export function isValidIanaTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  if (value !== 'UTC' && !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
