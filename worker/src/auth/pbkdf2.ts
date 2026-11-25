/**
 * WebCrypto PBKDF2-SHA256 password & 6-digit PIN hashing with constant-time verify.
 * Uses only Web Standard crypto.subtle (zero Node dependencies, safe on Cloudflare Workers Free & Paid).
 */
const ALGORITHM = 'pbkdf2_sha256';
// Phase 0 workerd benchmark: 10,000 iterations takes ~5-6 ms (safely under Workers Free 10 ms CPU cap);
// 100,000 iterations takes ~55 ms (use on $5 Workers Paid via PBKDF2_ITERATIONS env + transparent re-hash on login).
export const FREE_SAFE_ITERATIONS = 10_000;
export const PAID_RECOMMENDED_ITERATIONS = 100_000;
const DEFAULT_ITERATIONS = FREE_SAFE_ITERATIONS;
const MIN_ITERATIONS = 10_000;
const MAX_ITERATIONS = 100_000; // Cloudflare Workers WebCrypto PBKDF2 hard upper cap is 100,000
const SALT_BYTES = 16;
const DERIVED_BITS = 256;

const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function fromHex(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function deriveHash(secret: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'PBKDF2' },
    false,
    ['deriveBits'],
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    DERIVED_BITS,
  );
  return new Uint8Array(derived);
}

export async function hashSecret(
  secret: string,
  options: { iterations?: number } = {},
): Promise<string> {
  const iterations = options.iterations ?? DEFAULT_ITERATIONS;
  if (!Number.isSafeInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new RangeError(`PBKDF2 iterations must be between ${MIN_ITERATIONS} and ${MAX_ITERATIONS}`);
  }
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new TypeError('Secret must be a non-empty string');
  }
  const salt = new Uint8Array(SALT_BYTES);
  crypto.getRandomValues(salt);
  const digest = await deriveHash(secret, salt, iterations);
  return `${ALGORITHM}$${iterations}$${toHex(salt)}$${toHex(digest)}`;
}

export async function verifySecret(secret: string, encoded: string): Promise<boolean> {
  if (typeof secret !== 'string' || secret.length === 0 || typeof encoded !== 'string') return false;
  const parts = encoded.split('$');
  if (parts.length !== 4 || parts[0] !== ALGORITHM || !/^\d+$/.test(parts[1])) return false;
  const iterations = Number(parts[1]);
  if (!Number.isSafeInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    return false;
  }
  const salt = fromHex(parts[2]);
  const expected = fromHex(parts[3]);
  if (!salt || !expected || salt.length !== SALT_BYTES || expected.length !== DERIVED_BITS / 8) {
    return false;
  }
  const actual = await deriveHash(secret, salt, iterations);
  return constantTimeEqual(actual, expected);
}

export function needsRehash(encoded: string, targetIterations: number): boolean {
  const parts = encoded.split('$');
  if (parts.length !== 4 || parts[0] !== ALGORITHM || !/^\d+$/.test(parts[1])) return true;
  const iterations = Number(parts[1]);
  return !Number.isSafeInteger(iterations) || iterations < targetIterations;
}

export interface Pbkdf2BenchmarkSample {
  iterations: number;
  hashMs: number;
  verifyMs: number;
  verified: boolean;
}

export async function benchmarkPbkdf2(
  iterationCounts: readonly number[],
): Promise<Pbkdf2BenchmarkSample[]> {
  const results: Pbkdf2BenchmarkSample[] = [];
  for (const iterations of iterationCounts) {
    const t0 = performance.now();
    const encoded = await hashSecret('HisabIQ#Bench2026', { iterations });
    const t1 = performance.now();
    const verified = await verifySecret('HisabIQ#Bench2026', encoded);
    const t2 = performance.now();
    results.push({
      iterations,
      hashMs: t1 - t0,
      verifyMs: t2 - t1,
      verified,
    });
  }
  return results;
}
