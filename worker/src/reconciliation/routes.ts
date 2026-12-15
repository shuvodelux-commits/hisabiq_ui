import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import {
  computeSha256Hex,
  inspectAndParseStatementFile,
  validateUploadStatementInput,
} from '../domain/reconciliationValidation.ts';
import { assertExactQueryParams } from '../domain/salesValidation.ts';
import { generateUlid } from '../domain/ulid.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { DomainError } from '../http/envelope.ts';
import { assertActiveControlSession, readJsonObject, unwrapRpc } from '../http/tenantGuard.ts';

const MAX_RECONCILIATION_JSON_BYTES = 64 * 1024;
const MAX_UPLOAD_STATEMENT_JSON_BYTES = 7_500_000;
const MAX_CONFIRM_STATEMENT_JSON_BYTES = 2_200_000;

const RECONCILIATION_LIST_QUERY_KEYS = [
  'accountId',
  'status',
  'fromDate',
  'toDate',
  'search',
  'cursor',
  'limit',
] as const;

function sanitizeDownloadFilename(name: string): string {
  const cleaned = name
    .replace(/["\\/]/g, '_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1F\x7F]/g, '')
    .trim();
  return cleaned || 'statement';
}

export function createReconciliationRoutes(): Hono<{
  Bindings: WorkerEnv;
  Variables: AuthContextVariables;
}> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  router.get('/api/v1/money/reconciliations', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    const query = assertExactQueryParams(new URL(c.req.url), RECONCILIATION_LIST_QUERY_KEYS);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.listMoneyReconciliations(auth.tid, auth.sub, query));
    return c.json({ data });
  });

  router.post('/api/v1/money/reconciliations', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_RECONCILIATION_JSON_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.startMoneyReconciliation(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.get('/api/v1/money/reconciliations/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    assertExactQueryParams(new URL(c.req.url), []);
    const reconId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.readMoneyReconciliationWorkspace(auth.tid, auth.sub, reconId));
    return c.json({ data });
  });

  router.post('/api/v1/money/reconciliations/:id/statement', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const reconId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    // Verify permission, account visibility, IN_PROGRESS lock, and open period BEFORE buffering up to 7.5 MB or touching R2
    unwrapRpc(await stub.assertMoneyReconciliationUploadPermission(auth.tid, auth.sub, reconId));

    const body = await readJsonObject(c.req.raw, MAX_UPLOAD_STATEMENT_JSON_BYTES);
    const input = validateUploadStatementInput(body);

    const parsed = await inspectAndParseStatementFile(input.fileName, input.contentBase64);
    const { bytes, ...parsedMeta } = parsed;
    const fileId = generateUlid();
    const r2Key = `tenants/${auth.tid}/reconciliations/${reconId}/${fileId}`;

    await c.env.MEDIA.put(r2Key, bytes, {
      httpMetadata: { contentType: parsedMeta.mimeType },
      customMetadata: {
        tenantId: auth.tid,
        reconciliationId: reconId,
        fileId,
        sha256Hex: parsedMeta.sha256Hex,
      },
    });

    try {
      const data = unwrapRpc(
        await stub.recordUploadedMoneyStatementFile(auth.tid, auth.sub, reconId, {
          fileId,
          r2Key,
          parsed: parsedMeta,
        }),
      );
      return c.json({ data }, 201);
    } catch (err) {
      await c.env.MEDIA.delete(r2Key).catch(() => undefined);
      throw err;
    }
  });

  router.get('/api/v1/money/reconciliations/:id/statement/:fileId/file', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: false });
    assertExactQueryParams(new URL(c.req.url), []);
    const reconId = c.req.param('id') ?? '';
    const fileId = c.req.param('fileId') ?? '';

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const meta = unwrapRpc(await stub.readMoneyReconciliationFileMeta(auth.tid, auth.sub, reconId, fileId));

    const expectedPrefix = `tenants/${auth.tid}/reconciliations/${reconId}/`;
    if (!meta.r2Key.startsWith(expectedPrefix)) {
      throw new DomainError('FILE_NOT_FOUND', 'Statement file not found', 404);
    }

    const obj = await c.env.MEDIA.get(meta.r2Key);
    if (!obj) {
      throw new DomainError('FILE_NOT_FOUND', 'Statement file not found in storage', 404);
    }

    const custom = obj.customMetadata ?? {};
    if (
      custom.tenantId !== auth.tid ||
      custom.reconciliationId !== reconId ||
      custom.fileId !== meta.fileId ||
      custom.sha256Hex !== meta.sha256Hex
    ) {
      throw new DomainError('FILE_NOT_FOUND', 'Statement file metadata verification failed', 404);
    }

    const contentType = obj.httpMetadata?.contentType ?? '';
    if (contentType !== meta.mimeType) {
      throw new DomainError('FILE_NOT_FOUND', 'Statement file content type mismatch', 404);
    }

    const buffer = await obj.arrayBuffer();
    if (buffer.byteLength === 0 || buffer.byteLength !== meta.byteSize) {
      throw new DomainError('FILE_NOT_FOUND', 'Statement file size verification failed', 404);
    }

    const actualSha256Hex = await computeSha256Hex(new Uint8Array(buffer));
    if (actualSha256Hex !== meta.sha256Hex) {
      throw new DomainError('FILE_NOT_FOUND', 'Statement file checksum verification failed', 404);
    }

    const safeFileName = sanitizeDownloadFilename(meta.fileName);
    const asciiFallback = safeFileName.replace(/[^\x20-\x7E]/g, '_').replace(/^_+|_+$/g, '') || 'statement';
    return new Response(buffer, {
      status: 200,
      headers: {
        'Content-Type': meta.mimeType,
        'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(safeFileName)}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store, private',
        'X-Statement-Sha256': meta.sha256Hex,
      },
    });
  });

  router.post('/api/v1/money/reconciliations/:id/statement/confirm', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const reconId = c.req.param('id') ?? '';
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_CONFIRM_STATEMENT_JSON_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.confirmMoneyStatement(auth.tid, auth.sub, reconId, operationId, body));
    return c.json({ data });
  });

  router.post('/api/v1/money/reconciliations/:id/matches', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const reconId = c.req.param('id') ?? '';
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_RECONCILIATION_JSON_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(
      await stub.saveMoneyReconciliationMatch(auth.tid, auth.sub, reconId, operationId, body),
    );
    return c.json({ data });
  });

  router.delete('/api/v1/money/reconciliations/:id/matches/:matchId', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const reconId = c.req.param('id') ?? '';
    const matchId = c.req.param('matchId') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.removeMoneyReconciliationMatch(auth.tid, auth.sub, reconId, matchId));
    return c.json({ data });
  });

  router.post('/api/v1/money/reconciliations/:id/complete', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const reconId = c.req.param('id') ?? '';
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_RECONCILIATION_JSON_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(
      await stub.completeMoneyReconciliation(auth.tid, auth.sub, reconId, operationId, body),
    );
    return c.json({ data });
  });

  router.post('/api/v1/money/reconciliations/:id/reopen', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth, { isWrite: true });
    const reconId = c.req.param('id') ?? '';
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw, MAX_RECONCILIATION_JSON_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(
      await stub.reopenMoneyReconciliation(auth.tid, auth.sub, reconId, operationId, body),
    );
    return c.json({ data });
  });

  return router;
}
