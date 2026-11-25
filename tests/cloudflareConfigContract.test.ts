import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { requestJson } from '../src/integration/http.ts';
import { ApiError } from '../src/integration/errors.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readText = (rel: string) => readFileSync(resolve(root, rel), 'utf8');

test('wrangler.jsonc configures same-origin /api/* Worker, Control D1, SQLite TenantDO, and R2 MEDIA', () => {
  const wrangler = JSON.parse(readText('wrangler.jsonc'));
  assert.equal(wrangler.main, 'worker/src/index.ts');
  assert.equal(wrangler.assets.directory, './dist');
  assert.equal(wrangler.assets.not_found_handling, 'single-page-application');
  assert.deepEqual(wrangler.assets.run_worker_first, ['/api/*']);
  assert.equal(wrangler.assets.binding, 'ASSETS');
  assert.ok(
    wrangler.d1_databases.some((db: { binding: string }) => db.binding === 'CONTROL_DB'),
    'CONTROL_DB D1 binding required',
  );
  assert.ok(
    wrangler.durable_objects.bindings.some(
      (b: { name: string; class_name: string }) => b.name === 'TENANT' && b.class_name === 'TenantDO',
    ),
    'TENANT Durable Object binding required',
  );
  assert.ok(
    wrangler.migrations.some(
      (m: { new_sqlite_classes?: string[] }) =>
        Array.isArray(m.new_sqlite_classes) && m.new_sqlite_classes.includes('TenantDO'),
    ),
    'SQLite-backed DO class migration (new_sqlite_classes) required for Cloudflare Free plan',
  );
  assert.ok(
    wrangler.r2_buckets.some((b: { binding: string }) => b.binding === 'MEDIA'),
    'MEDIA R2 bucket binding required',
  );
});

test('vite.config.ts proxies /api (v1 and v2) to local wrangler dev in connected mode only', () => {
  const vite = readText('vite.config.ts');
  assert.match(vite, /VITE_HISABIQ_INTEGRATION_MODE === 'connected'/);
  assert.match(vite, /'\/api':\s*\{/);
  assert.match(vite, /http:\/\/127\.0\.0\.1:8787/);
  assert.match(vite, /base:\s*'\.\/'/);
});

test('Worker error envelope format decodes cleanly through frontend src/integration/http.ts', async () => {
  const { buildErrorEnvelope } = await import('../worker/src/http/envelope.ts');
  const envelope = buildErrorEnvelope('IDEMPOTENCY_KEY_REUSED', 'Key already used with different payload', {
    operationId: 'mismatch',
  });

  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalFetch = globalThis.fetch;
  try {
    (globalThis as { window?: { location: { origin: string } } }).window = {
      location: { origin: 'https://hisabiq.local' },
    };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(envelope), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    await assert.rejects(
      () => requestJson({ method: 'POST', path: '/api/v1/sales', body: {} }, (raw) => raw),
      (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.kind, 'http');
        assert.equal(error.status, 409);
        assert.equal(error.code, 'IDEMPOTENCY_KEY_REUSED');
        assert.equal(error.message, 'Key already used with different payload');
        assert.deepEqual(error.details, { operationId: 'mismatch' });
        assert.equal(error.traceId, envelope.error.traceId);
        return true;
      },
    );
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
    globalThis.fetch = originalFetch;
  }
});
