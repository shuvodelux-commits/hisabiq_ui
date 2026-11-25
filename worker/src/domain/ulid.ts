/**
 * Monotonic Crockford Base32 ULID matching src/integration/operation.ts
 * and the /api/v1 & /api/v2/parties ID regex: /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.
 */
const ENCODING = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const BASE = 32;
const TIME_LEN = 10;
const RANDOM_LEN = 16;
const MAX_TIME = 281474976710655; // 48 bits
const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

let lastTime = -1;
let lastRandom: number[] = [];

function encodeTime(time: number): string {
  let remaining = time;
  let encoded = '';
  for (let i = 0; i < TIME_LEN; i += 1) {
    encoded = ENCODING.charAt(remaining % BASE) + encoded;
    remaining = Math.floor(remaining / BASE);
  }
  return encoded;
}

function drawRandom(): number[] {
  const bytes = new Uint8Array(RANDOM_LEN);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b % BASE);
}

function incrementRandom(symbols: readonly number[]): number[] {
  const next = [...symbols];
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const digit = next[i] ?? 0;
    if (digit < BASE - 1) {
      next[i] = digit + 1;
      return next;
    }
    next[i] = 0;
  }
  throw new RangeError('ULID random component overflow');
}

export function generateUlid(nowMs: number = Date.now()): string {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > MAX_TIME) {
    throw new RangeError('ULID timestamp out of range');
  }
  if (nowMs > lastTime) {
    const random = drawRandom();
    lastTime = nowMs;
    lastRandom = random;
  } else {
    lastRandom = incrementRandom(lastRandom);
  }
  return encodeTime(lastTime) + lastRandom.map((s) => ENCODING.charAt(s)).join('');
}

export function isUlid(value: unknown): value is string {
  return typeof value === 'string' && ULID_PATTERN.test(value);
}
