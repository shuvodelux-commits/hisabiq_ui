import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { DomainError } from '../http/envelope.ts';
import { assertExactQueryParams } from '../domain/salesValidation.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { assertActiveControlSession, readJsonObject, unwrapRpc } from '../http/tenantGuard.ts';

const MAX_QUOTATION_PAYLOAD_BYTES = 160 * 1024;

const QUOTATION_LIST_QUERY_KEYS = [
  'search',
  'status',
  'partyId',
  'fromDate',
  'toDate',
  'cursor',
  'limit',
] as const;

async function readOptionalJsonObject(
  request: Request,
  maxBytes = MAX_QUOTATION_PAYLOAD_BYTES,
): Promise<Record<string, unknown>> {
  const declaredLength = request.headers.get('content-length');
  if (declaredLength !== null) {
    const numeric = Number(declaredLength);
    if (Number.isFinite(numeric) && numeric > maxBytes) {
      throw new DomainError('PAYLOAD_TOO_LARGE', 'Request payload exceeds maximum allowed size', 413);
    }
  }
  let rawText: string;
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new DomainError('PAYLOAD_TOO_LARGE', 'Request payload exceeds maximum allowed size', 413);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    rawText = new TextDecoder().decode(merged);
  } else {
    rawText = await request.text();
    if (new TextEncoder().encode(rawText).byteLength > maxBytes) {
      throw new DomainError('PAYLOAD_TOO_LARGE', 'Request payload exceeds maximum allowed size', 413);
    }
  }
  if (rawText.trim() === '') {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new DomainError('VALIDATION_ERROR', 'Request body must be valid JSON', 400);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new DomainError('VALIDATION_ERROR', 'Request body must be a JSON object', 400);
  }
  return parsed as Record<string, unknown>;
}

export function createQuotationRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  router.get('/api/v1/quotations', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const query = assertExactQueryParams(new URL(c.req.url), QUOTATION_LIST_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const result = unwrapRpc(await stub.listQuotations(auth.tid, auth.sub, query));
    return c.json(result);
  });

  router.post('/api/v1/quotations', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_QUOTATION_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createQuotation(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.get('/api/v1/quotations/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    assertExactQueryParams(new URL(c.req.url), []);
    const quotationId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readQuotationDetail(auth.tid, auth.sub, quotationId));
    return c.json({ data });
  });

  router.put('/api/v1/quotations/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const quotationId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw, MAX_QUOTATION_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.updateQuotation(auth.tid, auth.sub, quotationId, body));
    return c.json({ data });
  });

  router.delete('/api/v1/quotations/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const quotationId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.deleteQuotationDraft(auth.tid, auth.sub, quotationId));
    return c.json({ data });
  });

  router.post('/api/v1/quotations/:id/status', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const quotationId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw, MAX_QUOTATION_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.transitionQuotationStatus(auth.tid, auth.sub, quotationId, body));
    return c.json({ data });
  });

  router.post('/api/v1/quotations/:id/duplicate', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const quotationId = c.req.param('id') ?? '';
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readOptionalJsonObject(c.req.raw, MAX_QUOTATION_PAYLOAD_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.duplicateQuotation(auth.tid, auth.sub, quotationId, operationId, body));
    return c.json({ data }, 201);
  });

  router.get('/api/v1/quotations/:id/conversion-preview', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    assertExactQueryParams(new URL(c.req.url), []);
    const quotationId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readQuotationConversionPreview(auth.tid, auth.sub, quotationId));
    return c.json({ data });
  });

  return router;
}
