import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import {
  assertActiveControlSession,
  readJsonObject,
  unwrapRpc,
} from '../http/tenantGuard.ts';
import { DomainError } from '../http/envelope.ts';
import { generateUlid } from '../domain/ulid.ts';
import { validateLogoUpload } from '../domain/settingsCatalog.ts';

const MAX_LOGO_JSON_BYTES = 2_200_000;

function logoKeyPrefix(tenantId: string): string {
  return `tenants/${tenantId}/invoice-logo/`;
}

function newLogoObjectKey(tenantId: string): string {
  return `${logoKeyPrefix(tenantId)}${generateUlid()}`;
}

export function createInvoiceRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  router.get('/api/v1/sales/invoice-settings', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.getInvoiceSettings(auth.tid, auth.sub));
    return c.json({ data });
  });

  router.put('/api/v1/sales/invoice-settings', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.updateInvoiceSettings(auth.tid, auth.sub, body));
    return c.json({ data });
  });

  router.post('/api/v1/sales/invoice-logo', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const body = await readJsonObject(c.req.raw, MAX_LOGO_JSON_BYTES);

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    // Verify permission BEFORE touching R2
    unwrapRpc(await stub.assertInvoiceLogoWritePermission(auth.tid, auth.sub));

    const { mime, bytes } = validateLogoUpload(body.mime, body.dataBase64);
    const r2Key = newLogoObjectKey(auth.tid);

    await c.env.MEDIA.put(r2Key, bytes, {
      httpMetadata: { contentType: mime },
      customMetadata: { tenantId: auth.tid },
    });

    let result: { settings: Awaited<ReturnType<typeof stub.getInvoiceSettings>> extends { ok: true; data: infer D } ? D : unknown; previousR2Key: string | null };
    try {
      result = unwrapRpc(
        await stub.setInvoiceLogoMeta(auth.tid, auth.sub, {
          r2Key,
          mime,
          size: bytes.byteLength,
        }),
      );
    } catch (error) {
      await c.env.MEDIA.delete(r2Key).catch(() => undefined);
      throw error;
    }

    if (
      result.previousR2Key &&
      result.previousR2Key !== r2Key &&
      result.previousR2Key.startsWith(logoKeyPrefix(auth.tid))
    ) {
      await c.env.MEDIA.delete(result.previousR2Key).catch(() => undefined);
    }

    return c.json({ data: result.settings });
  });

  router.get('/api/v1/sales/invoice-logo', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const meta = unwrapRpc(await stub.getInvoiceLogoMeta(auth.tid, auth.sub));
    if (!meta || !meta.r2Key.startsWith(logoKeyPrefix(auth.tid))) {
      throw new DomainError('LOGO_NOT_FOUND', 'No invoice logo uploaded for this business', 404);
    }

    const obj = await c.env.MEDIA.get(meta.r2Key);
    if (!obj) {
      throw new DomainError('LOGO_NOT_FOUND', 'Invoice logo object not found', 404);
    }
    if (obj.customMetadata?.tenantId !== auth.tid || obj.httpMetadata?.contentType !== meta.mime) {
      throw new DomainError('LOGO_NOT_FOUND', 'Invoice logo metadata mismatch', 404);
    }

    const bytes = await obj.arrayBuffer();
    if (bytes.byteLength === 0) {
      throw new DomainError('LOGO_NOT_FOUND', 'Invoice logo object is empty', 404);
    }

    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': meta.mime,
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'no-store, private',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  router.delete('/api/v1/sales/invoice-logo', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    unwrapRpc(await stub.assertInvoiceLogoWritePermission(auth.tid, auth.sub));

    // Clear DO metadata first so a failed DO write never leaves a dangling pointer to a deleted R2 object
    const result = unwrapRpc(await stub.setInvoiceLogoMeta(auth.tid, auth.sub, null));
    if (result.previousR2Key && result.previousR2Key.startsWith(logoKeyPrefix(auth.tid))) {
      await c.env.MEDIA.delete(result.previousR2Key).catch(() => undefined);
    }
    return c.json({ data: result.settings });
  });

  return router;
}
