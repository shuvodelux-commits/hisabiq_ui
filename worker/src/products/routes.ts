import { Hono } from 'hono';
import type { WorkerEnv } from '../env.ts';
import { requireAuth, type AuthContextVariables } from '../http/authMiddleware.ts';
import { assertActiveControlSession, readJsonObject, unwrapRpc } from '../http/tenantGuard.ts';
import { DomainError } from '../http/envelope.ts';
import { generateUlid } from '../domain/ulid.ts';
import { validateProductImageUpload } from '../domain/catalogValidation.ts';
import type { ProductListQuery } from '../tenant/productStore.ts';

const MAX_PRODUCT_IMAGE_JSON_BYTES = 260 * 1024;
const MAX_IMPORT_JSON_BYTES = 1_048_576; // 1 MiB for up to 500 imported products

function productImagePrefix(tenantId: string, productId: string): string {
  return `tenants/${tenantId}/products/${productId}/image/`;
}

function newProductImageKey(tenantId: string, productId: string): string {
  return `${productImagePrefix(tenantId, productId)}${generateUlid()}`;
}

const ALLOWED_PRODUCT_QUERY_PARAMS = new Set([
  'search',
  'brandId',
  'categoryId',
  'status',
  'cursor',
  'limit',
  'sort',
  'direction',
]);

function parseProductListQuery(url: URL): ProductListQuery {
  for (const key of url.searchParams.keys()) {
    if (!ALLOWED_PRODUCT_QUERY_PARAMS.has(key)) {
      throw new DomainError('VALIDATION_ERROR', `Unsupported query parameter: ${key}`, 400);
    }
  }
  const query: ProductListQuery = {};
  const search = url.searchParams.get('search');
  if (search !== null) {
    if (search.length > 120) throw new DomainError('VALIDATION_ERROR', 'search too long', 400);
    query.search = search;
  }
  const brandId = url.searchParams.get('brandId');
  if (brandId !== null) query.brandId = brandId;
  const categoryId = url.searchParams.get('categoryId');
  if (categoryId !== null) query.categoryId = categoryId;
  const status = url.searchParams.get('status');
  if (status !== null) {
    if (status !== 'ACTIVE' && status !== 'INACTIVE') {
      throw new DomainError('VALIDATION_ERROR', 'status must be ACTIVE or INACTIVE', 400);
    }
    query.status = status;
  }
  const cursor = url.searchParams.get('cursor');
  if (cursor !== null) query.cursor = cursor;
  const limitRaw = url.searchParams.get('limit');
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) throw new DomainError('VALIDATION_ERROR', 'limit must be an integer', 400);
    query.limit = Number(limitRaw);
  }
  const sort = url.searchParams.get('sort');
  if (sort !== null) {
    const validSorts = new Set([
      'name',
      'barcode',
      'categoryName',
      'unitName',
      'sellingPrice',
      'purchasePrice',
      'minStockQty',
      'status',
    ]);
    if (!validSorts.has(sort)) throw new DomainError('VALIDATION_ERROR', `Unsupported sort: ${sort}`, 400);
    query.sort = sort as ProductListQuery['sort'];
  }
  const direction = url.searchParams.get('direction');
  if (direction !== null) {
    if (direction !== 'ASC' && direction !== 'DESC') {
      throw new DomainError('VALIDATION_ERROR', 'direction must be ASC or DESC', 400);
    }
    query.direction = direction;
  }
  return query;
}

export function createProductRoutes(): Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }> {
  const router = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

  // --- Atomic idempotent batch import ---
  router.post('/api/v1/products/import', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? '';
    const body = await readJsonObject(c.req.raw, MAX_IMPORT_JSON_BYTES);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.importProductsBatch(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  // --- D03 Rich product create/read/update (multi-unit + independent prices + Bangla name) ---
  router.post('/api/v1/products/rich', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createRichProduct(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.get('/api/v1/products/:id/rich', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const productId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.getRichProduct(auth.tid, auth.sub, productId));
    return c.json({ data });
  });

  router.patch('/api/v1/products/:id/rich', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const productId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.updateRichProduct(auth.tid, auth.sub, productId, body));
    return c.json({ data });
  });

  router.get('/api/v1/products/:id/unit-profiles', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const productId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.getProductUnitProfiles(auth.tid, auth.sub, productId));
    return c.json({ data });
  });

  router.put('/api/v1/products/:id/unit-profiles', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const productId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.replaceProductUnitProfiles(auth.tid, auth.sub, productId, body));
    return c.json({ data });
  });

  // --- Product status & barcode actions ---
  router.post('/api/v1/products/:id/status', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const productId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.setProductStatus(auth.tid, auth.sub, productId, body));
    return c.json({ data });
  });

  router.post('/api/v1/products/:id/barcode', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const productId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.generateProductBarcode(auth.tid, auth.sub, productId));
    return c.json({ data });
  });

  // --- Private R2 product thumbnail image ---
  router.post('/api/v1/products/:id/image', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const productId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw, MAX_PRODUCT_IMAGE_JSON_BYTES);

    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    // Verify permission and product existence BEFORE touching R2
    unwrapRpc(await stub.assertProductImageWritePermission(auth.tid, auth.sub, productId));

    const keys = Object.keys(body);
    if (
      keys.length !== 2 ||
      !Object.prototype.hasOwnProperty.call(body, 'mime') ||
      !Object.prototype.hasOwnProperty.call(body, 'dataBase64')
    ) {
      throw new DomainError('VALIDATION_ERROR', 'Product image body must contain exactly mime and dataBase64', 400);
    }

    const { mime, bytes } = validateProductImageUpload(body.mime, body.dataBase64);
    const r2Key = newProductImageKey(auth.tid, productId);

    await c.env.MEDIA.put(r2Key, bytes, {
      httpMetadata: { contentType: mime },
      customMetadata: { tenantId: auth.tid, productId },
    });

    let result: { product: unknown; previousR2Key: string | null };
    try {
      result = unwrapRpc(
        await stub.setProductImageMeta(auth.tid, auth.sub, productId, {
          r2Key,
          mime,
          size: bytes.byteLength,
        }),
      );
    } catch (error) {
      await c.env.MEDIA.delete(r2Key).catch(() => undefined);
      throw error;
    }

    const prefix = productImagePrefix(auth.tid, productId);
    if (result.previousR2Key && result.previousR2Key !== r2Key && result.previousR2Key.startsWith(prefix)) {
      await c.env.MEDIA.delete(result.previousR2Key).catch(() => undefined);
    }

    return c.json({ data: result.product });
  });

  router.get('/api/v1/products/:id/image', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const productId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const meta = unwrapRpc(await stub.getProductImageMeta(auth.tid, auth.sub, productId));

    const prefix = productImagePrefix(auth.tid, productId);
    if (!meta || !meta.r2Key.startsWith(prefix)) {
      throw new DomainError('IMAGE_NOT_FOUND', 'No image uploaded for this product', 404);
    }

    const obj = await c.env.MEDIA.get(meta.r2Key);
    if (!obj) {
      throw new DomainError('IMAGE_NOT_FOUND', 'Product image object not found', 404);
    }
    if (
      obj.customMetadata?.tenantId !== auth.tid ||
      obj.customMetadata?.productId !== productId ||
      obj.httpMetadata?.contentType !== meta.mime
    ) {
      throw new DomainError('IMAGE_NOT_FOUND', 'Product image metadata mismatch', 404);
    }

    const bytes = await obj.arrayBuffer();
    if (bytes.byteLength === 0) {
      throw new DomainError('IMAGE_NOT_FOUND', 'Product image object is empty', 404);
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

  router.delete('/api/v1/products/:id/image', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const productId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));

    // Clear DO metadata first (checks permission + product existence atomically) before deleting R2 object
    const result = unwrapRpc(await stub.setProductImageMeta(auth.tid, auth.sub, productId, null));
    const prefix = productImagePrefix(auth.tid, productId);
    if (result.previousR2Key && result.previousR2Key.startsWith(prefix)) {
      await c.env.MEDIA.delete(result.previousR2Key).catch(() => undefined);
    }
    return c.json({ data: result.product });
  });

  // --- Standard Product CRUD (matching src/integration/products.ts, product-create.ts, product-update.ts) ---
  router.get('/api/v1/products', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const query = parseProductListQuery(new URL(c.req.url));
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const list = unwrapRpc(await stub.listProducts(auth.tid, auth.sub, query));
    return c.json(list);
  });

  router.get('/api/v1/products/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const productId = c.req.param('id') ?? '';
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.getProduct(auth.tid, auth.sub, productId));
    return c.json({ data });
  });

  router.post('/api/v1/products', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const operationId = c.req.header('Idempotency-Key') ?? null;
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.createProduct(auth.tid, auth.sub, operationId, body));
    return c.json({ data }, 201);
  });

  router.patch('/api/v1/products/:id', requireAuth, async (c) => {
    const auth = c.get('auth');
    await assertActiveControlSession(c.env, auth);
    const productId = c.req.param('id') ?? '';
    const body = await readJsonObject(c.req.raw);
    const stub = c.env.TENANT.get(c.env.TENANT.idFromName(auth.tid));
    const data = unwrapRpc(await stub.updateProduct(auth.tid, auth.sub, productId, body));
    return c.json({ data });
  });

  return router;
}
