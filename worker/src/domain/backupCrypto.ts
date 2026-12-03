import { DomainError } from '../http/envelope.ts';
import { FREE_SAFE_ITERATIONS } from '../auth/pbkdf2.ts';

/**
 * Phase 8B-1 (MOD-022) — WebCrypto SHA-256 checksum & AES-256-GCM backup archive helpers.
 * Pure WebCrypto (Workers-runtime native, zero Node crypto dependencies).
 */

export const BACKUP_FORMAT_VERSION = 1;

export interface EncryptedBackupEnvelope {
  format: 'hisabiq-encrypted-backup';
  version: 1;
  alg: 'AES-256-GCM';
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  saltB64: string;
  ivB64: string;
  ciphertextB64: string;
  tenantId: string;
  exportedAt: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 8192;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    parts.push(String.fromCharCode(...chunk));
  }
  return btoa(parts.join(''));
}

function base64ToBytes(b64: string): Uint8Array {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    throw new DomainError('VALIDATION_ERROR', 'Malformed base64 data in encrypted backup archive', 400);
  }
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function deriveAesKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export function validateBackupPassphrase(raw: unknown, field = 'passphrase'): string {
  if (typeof raw !== 'string' || raw.length < 12 || raw.length > 1024) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be 12..1024 characters`, 400, { field });
  }
  return raw;
}

export async function encryptBackupPayload(
  plaintextJson: string,
  passphrase: string,
  tenantId: string,
  exportedAt: string,
  iterations = FREE_SAFE_ITERATIONS,
): Promise<EncryptedBackupEnvelope> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(passphrase, salt, iterations);
  const aad = new TextEncoder().encode(`hisabiq-backup:v1:${tenantId}`);
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource },
    key,
    new TextEncoder().encode(plaintextJson),
  );
  return {
    format: 'hisabiq-encrypted-backup',
    version: BACKUP_FORMAT_VERSION,
    alg: 'AES-256-GCM',
    kdf: 'PBKDF2-SHA256',
    iterations,
    saltB64: bytesToBase64(salt),
    ivB64: bytesToBase64(iv),
    ciphertextB64: bytesToBase64(new Uint8Array(encrypted)),
    tenantId,
    exportedAt,
  };
}

export function isEncryptedBackupEnvelope(v: unknown): v is EncryptedBackupEnvelope {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return (
    r.format === 'hisabiq-encrypted-backup' &&
    r.version === 1 &&
    r.alg === 'AES-256-GCM' &&
    r.kdf === 'PBKDF2-SHA256' &&
    typeof r.iterations === 'number' &&
    typeof r.saltB64 === 'string' &&
    typeof r.ivB64 === 'string' &&
    typeof r.ciphertextB64 === 'string' &&
    typeof r.tenantId === 'string' &&
    r.tenantId.length > 0
  );
}

export async function decryptBackupPayload(
  envelope: EncryptedBackupEnvelope,
  passphrase: string,
): Promise<string> {
  if (
    !Number.isSafeInteger(envelope.iterations) ||
    envelope.iterations < 10_000 ||
    envelope.iterations > 200_000
  ) {
    throw new DomainError('VALIDATION_ERROR', 'Unsupported PBKDF2 iteration count in archive', 400);
  }
  const salt = base64ToBytes(envelope.saltB64);
  const iv = base64ToBytes(envelope.ivB64);
  const ciphertext = base64ToBytes(envelope.ciphertextB64);
  if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 16) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid AES-GCM salt, IV, or ciphertext length in archive', 400);
  }
  const key = await deriveAesKey(passphrase, salt, envelope.iterations);
  const aad = new TextEncoder().encode(`hisabiq-backup:v1:${envelope.tenantId}`);
  try {
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource },
      key,
      ciphertext as BufferSource,
    );
    return new TextDecoder().decode(plainBuf);
  } catch {
    throw new DomainError('INVALID_BACKUP_SECRET', 'Incorrect backup passphrase or corrupted encrypted archive', 400);
  }
}

/** ISO-8601 week key e.g. "2026-W49" for weekly R2 checkpoint naming. */
export function isoWeekKey(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}
