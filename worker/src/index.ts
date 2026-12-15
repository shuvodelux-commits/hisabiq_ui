import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { WorkerEnv } from './env.ts';
import type { AuthContextVariables } from './http/authMiddleware.ts';
import { buildErrorEnvelope, DomainError } from './http/envelope.ts';
import { createAuthRoutes } from './auth/routes.ts';
import { createSettingsRoutes } from './settings/routes.ts';
import { createTeamRoutes } from './team/routes.ts';
import { createInvoiceRoutes } from './invoice/routes.ts';
import { createCatalogRoutes } from './catalog/routes.ts';
import { createProductRoutes } from './products/routes.ts';
import { createInventoryRoutes } from './inventory/routes.ts';
import { createPartyRoutes } from './parties/routes.ts';
import { createMoneyRoutes } from './money/routes.ts';
import { createSalesRoutes } from './sales/routes.ts';
import { createPurchasesRoutes } from './purchases/routes.ts';
import { createExpensesRoutes } from './expenses/routes.ts';
import { createOpsRoutes } from './ops/routes.ts';
import { createSaasAuthRoutes } from './saas/authRoutes.ts';
import { createSaasCommerceRoutes } from './saas/commerceRoutes.ts';
import { createSaasOpsRoutes } from './saas/opsRoutes.ts';
import { createTenantPortalRoutes } from './saas/tenantPortalRoutes.ts';
import { createPeriodRoutes } from './periods/routes.ts';
import { createBackupRoutes } from './backup/routes.ts';
import { createSecurityRoutes } from './security/routes.ts';
import { createRecoveryRoutes } from './recovery/routes.ts';
import { createOfflineRoutes } from './offline/routes.ts';
import { createQuotationRoutes } from './quotations/routes.ts';
import { createReconciliationRoutes } from './reconciliation/routes.ts';
import { createWarrantyRoutes } from './warranty/routes.ts';

export { TenantDO } from './tenant/TenantDO.ts';

const app = new Hono<{ Bindings: WorkerEnv; Variables: AuthContextVariables }>();

app.get('/api/v1/health', (c) =>
  c.json({
    data: {
      ok: true,
      runtime: 'cloudflare-workers',
      phase: 8,
    },
  }),
);

app.route('/', createAuthRoutes());
app.route('/', createSettingsRoutes());
app.route('/', createTeamRoutes());
app.route('/', createInvoiceRoutes());
app.route('/', createCatalogRoutes());
app.route('/', createProductRoutes());
app.route('/', createInventoryRoutes());
app.route('/', createPartyRoutes());
app.route('/', createMoneyRoutes());
app.route('/', createSalesRoutes());
app.route('/', createPurchasesRoutes());
app.route('/', createExpensesRoutes());
app.route('/', createOpsRoutes());
app.route('/', createPeriodRoutes());
app.route('/', createBackupRoutes());
app.route('/', createSecurityRoutes());
app.route('/', createRecoveryRoutes());
app.route('/', createOfflineRoutes());
app.route('/', createQuotationRoutes());
app.route('/', createReconciliationRoutes());
app.route('/', createWarrantyRoutes());
app.route('/', createSaasAuthRoutes());
app.route('/', createSaasCommerceRoutes());
app.route('/', createSaasOpsRoutes());
app.route('/', createTenantPortalRoutes());

app.all('/api/*', (c) =>
  c.json(buildErrorEnvelope('NOT_FOUND', `API endpoint not found: ${c.req.path}`), 404),
);

app.all('*', async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.json(buildErrorEnvelope('NOT_FOUND', 'Resource not found'), 404);
});

app.onError((err, c) => {
  if (err instanceof DomainError) {
    return c.json(
      buildErrorEnvelope(err.code, err.rawMessage, err.details),
      err.status as ContentfulStatusCode,
    );
  }
  return c.json(buildErrorEnvelope('INTERNAL_ERROR', 'Internal server error'), 500);
});

export default {
  fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },
};
