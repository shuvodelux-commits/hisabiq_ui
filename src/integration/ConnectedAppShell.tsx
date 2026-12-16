import { lazy, Suspense, useEffect } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { Sidebar } from '../components/layout/Sidebar';
import { TopBar } from '../components/layout/TopBar';
import { CashSessionDialog } from '../components/layout/CashSessionDialog';
import { PageBoundary } from '../components/layout/PageBoundary';
import { Button } from '../components/Button';
import { TenantSettingsProvider, useTenantSettings } from '../settings/TenantSettingsProvider';
import { UserPreferencesProvider } from '../contexts/UserPreferencesContext';
import { CashSessionProvider } from '../contexts/CashSessionContext';
import { useUiCopy } from '../i18n/useUiCopy';
import { useSession } from './SessionProvider.tsx';
import { resolveConnectedModule } from './moduleRegistry.ts';

const ConnectedDashboardWorkspace = lazy(() =>
  import('./ConnectedDashboardWorkspace.tsx').then((m) => ({ default: m.ConnectedDashboardWorkspace })),
);
const ConnectedSettingsWorkspace = lazy(() =>
  import('./ConnectedSettingsWorkspace.tsx').then((m) => ({ default: m.ConnectedSettingsWorkspace })),
);
const ConnectedProductsWorkspace = lazy(() =>
  import('./ConnectedProductsWorkspace.tsx').then((m) => ({ default: m.ConnectedProductsWorkspace })),
);
const ConnectedPartiesWorkspace = lazy(() =>
  import('./ConnectedPartiesWorkspace.tsx').then((m) => ({ default: m.ConnectedPartiesWorkspace })),
);
const ConnectedFinanceWorkspace = lazy(() =>
  import('./ConnectedFinanceWorkspace.tsx').then((m) => ({ default: m.ConnectedFinanceWorkspace })),
);
const ConnectedPosWorkspace = lazy(() =>
  import('./ConnectedPosWorkspace.tsx').then((m) => ({ default: m.ConnectedPosWorkspace })),
);
const ConnectedSalesWorkspace = lazy(() =>
  import('./ConnectedSalesWorkspace.tsx').then((m) => ({ default: m.ConnectedSalesWorkspace })),
);
const ConnectedQuotationsWorkspace = lazy(() =>
  import('./ConnectedQuotationsWorkspace.tsx').then((m) => ({ default: m.ConnectedQuotationsWorkspace })),
);
const ConnectedWarrantyWorkspace = lazy(() =>
  import('./ConnectedWarrantyWorkspace.tsx').then((m) => ({ default: m.ConnectedWarrantyWorkspace })),
);
const ConnectedReconciliationWorkspace = lazy(() =>
  import('./ConnectedReconciliationWorkspace.tsx').then((m) => ({ default: m.ConnectedReconciliationWorkspace })),
);
const ConnectedPurchasesWorkspace = lazy(() =>
  import('./ConnectedPurchasesWorkspace.tsx').then((m) => ({ default: m.ConnectedPurchasesWorkspace })),
);
const ConnectedPurchaseEditorWorkspace = lazy(() =>
  import('./ConnectedPurchaseEditorWorkspace.tsx').then((m) => ({ default: m.ConnectedPurchaseEditorWorkspace })),
);
const ConnectedExpensesWorkspace = lazy(() =>
  import('./ConnectedExpensesWorkspace.tsx').then((m) => ({ default: m.ConnectedExpensesWorkspace })),
);
const ConnectedDaybookWorkspace = lazy(() =>
  import('./ConnectedDaybookWorkspace.tsx').then((m) => ({ default: m.ConnectedDaybookWorkspace })),
);
const ConnectedAuditLedgerWorkspace = lazy(() =>
  import('./ConnectedAuditLedgerWorkspace.tsx').then((m) => ({ default: m.ConnectedAuditLedgerWorkspace })),
);
const ConnectedTenantSubscriptionWorkspace = lazy(() =>
  import('./ConnectedTenantPortalWorkspace.tsx').then((m) => ({ default: m.ConnectedTenantSubscriptionWorkspace })),
);
const ConnectedTenantSupportWorkspace = lazy(() =>
  import('./ConnectedTenantPortalWorkspace.tsx').then((m) => ({ default: m.ConnectedTenantSupportWorkspace })),
);
const SubscriptionLifecycleBanner = lazy(() =>
  import('./ConnectedTenantPortalWorkspace.tsx').then((m) => ({ default: m.SubscriptionLifecycleBanner })),
);
const ConnectedRecycleBinWorkspace = lazy(() =>
  import('./ConnectedRecycleBinWorkspace.tsx').then((m) => ({ default: m.ConnectedRecycleBinWorkspace })),
);

/**
 * Progressive ConnectedAppShell (D19 / Phases 1B–8C):
 * Mounts the real HisabIQ Sidebar + TopBar + live CashSessionProvider once authenticated in connected mode.
 * Live modules render real backend-backed workspaces; pending modules render an honest
 * bilingual status panel and NEVER mount preview/demo stores (erpDemoStore or preview CashSessionStore).
 */
export function ConnectedAppShell() {
  const { mode, snapshot } = useSession();
  const { pathname } = useLocation();

  if (mode !== 'connected') {
    return <Navigate to="/app/dashboard" replace />;
  }
  if (snapshot.status === 'authenticating') {
    return (
      <main role="status" aria-live="polite" className="flex min-h-screen items-center justify-center bg-background p-6 text-sm text-ink-600">
        Verifying your session… · আপনার সেশন যাচাই হচ্ছে…
      </main>
    );
  }
  if (snapshot.status === 'locked') {
    return <Navigate to="/login/pin" replace />;
  }
  if (snapshot.status !== 'authenticated') {
    return <Navigate to="/login" replace />;
  }

  return (
    <TenantSettingsProvider pollAuthority={pathname.startsWith('/app/settings')}>
      <UserPreferencesProvider>
        <CashSessionProvider>
          <ConnectedShellFrame />
        </CashSessionProvider>
      </UserPreferencesProvider>
    </TenantSettingsProvider>
  );
}

function ConnectedShellFrame() {
  const { pathname } = useLocation();
  const { snapshot } = useSession();
  const { personal } = useTenantSettings();
  const { text, language } = useUiCopy();

  useEffect(() => {
    document.documentElement.lang = language === 'Bangla' ? 'bn' : 'en';
    return () => {
      document.documentElement.lang = 'en';
    };
  }, [language]);

  if (snapshot.status !== 'authenticated') return null;

  const isAppRoot = pathname === '/app' || pathname === '/app/';
  if (isAppRoot) {
    return <Navigate to="/app/dashboard" replace />;
  }

  const moduleInfo = resolveConnectedModule(pathname);
  const principalKey = `${snapshot.tenantId}:${snapshot.userId}`;

  return (
    <div
      data-density={personal.density}
      data-connected-app-shell=""
      data-connected-tenant={snapshot.tenantId}
      className="erp-workspace flex min-h-screen w-full bg-background"
    >
      <a
        href="#erp-main"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById('erp-main')?.focus();
        }}
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[200] focus:rounded-md focus:bg-card focus:p-3 focus:text-ink"
      >
        {text('Skip to workspace', 'কাজের জায়গায় যান')}
      </a>
      <Sidebar />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar />
        <main id="erp-main" tabIndex={-1} className="min-w-0 flex-1 px-3 py-4 sm:px-4 sm:py-5 lg:px-6">
          <Suspense fallback={null}>
            <SubscriptionLifecycleBanner />
          </Suspense>
          <PageBoundary key={principalKey}>
            <Suspense
              fallback={
                <div role="status" className="py-12 text-center text-[13px] text-ink-500">
                  Loading workspace…
                </div>
              }
            >
              {moduleInfo.id === 'dashboard' ? (
                <ConnectedDashboardWorkspace />
              ) : moduleInfo.id === 'settings' ? (
                <ConnectedSettingsWorkspace embedded />
              ) : moduleInfo.id === 'products' ? (
                <ConnectedProductsWorkspace />
              ) : moduleInfo.id === 'parties' ? (
                <ConnectedPartiesWorkspace />
              ) : moduleInfo.id === 'finance' || moduleInfo.id === 'counter' || moduleInfo.id === 'accounts' ? (
                <ConnectedFinanceWorkspace
                  initialSection={moduleInfo.id === 'counter' ? 'counter' : 'accounts'}
                />
              ) : moduleInfo.id === 'pos' ? (
                <ConnectedPosWorkspace />
              ) : moduleInfo.id === 'sales' ? (
                <ConnectedSalesWorkspace />
              ) : moduleInfo.id === 'quotations' ? (
                <ConnectedQuotationsWorkspace />
              ) : moduleInfo.id === 'warranty' ? (
                <ConnectedWarrantyWorkspace />
              ) : moduleInfo.id === 'reconciliation' ? (
                <ConnectedReconciliationWorkspace />
              ) : moduleInfo.id === 'purchases' ? (
                pathname === '/app/purchases/new' || pathname === '/app/purchases/new/' ? (
                  <ConnectedPurchaseEditorWorkspace />
                ) : (
                  <ConnectedPurchasesWorkspace />
                )
              ) : moduleInfo.id === 'expenses' ? (
                <ConnectedExpensesWorkspace />
              ) : moduleInfo.id === 'daybook' ? (
                <ConnectedDaybookWorkspace />
              ) : moduleInfo.id === 'audit-ledger' ? (
                <ConnectedAuditLedgerWorkspace />
              ) : moduleInfo.id === 'recycle-bin' ? (
                <ConnectedRecycleBinWorkspace />
              ) : moduleInfo.id === 'subscription' ? (
                <ConnectedTenantSubscriptionWorkspace />
              ) : moduleInfo.id === 'support' ? (
                <ConnectedTenantSupportWorkspace />
              ) : (
                <ConnectedPendingModulePanel
                  label={moduleInfo.label}
                  bn={moduleInfo.bn}
                  targetPhase={moduleInfo.targetPhase}
                />
              )}
            </Suspense>
          </PageBoundary>
        </main>
        <CashSessionDialog />
      </div>
    </div>
  );
}

function hasAnySettingsAccess(permissions: readonly string[]): boolean {
  return (
    permissions.includes('settings.setting.view') ||
    permissions.includes('user.account.view') ||
    permissions.includes('user.role.view') ||
    permissions.includes('sale.invoice.view') ||
    permissions.includes('backup.view') ||
    permissions.includes('periods.view') ||
    permissions.includes('offline.device.view') ||
    permissions.includes('offline.device.manage') ||
    permissions.includes('offline.conflict.resolve') ||
    permissions.includes('offline.sync.push')
  );
}

function ConnectedPendingModulePanel({
  label,
  bn,
  targetPhase,
}: {
  label: string;
  bn: string;
  targetPhase: string;
}) {
  const { snapshot } = useSession();
  const { text } = useUiCopy();
  const navigate = useNavigate();
  const canOpenSettings = snapshot.status === 'authenticated' && hasAnySettingsAccess(snapshot.permissions);
  return (
    <section
      role="status"
      data-connected-pending-module=""
      className="mx-auto max-w-xl rounded-xl border border-border bg-card p-6 text-center shadow-card"
    >
      <p className="text-xs font-medium uppercase tracking-wider text-teal-700">
        {targetPhase}
      </p>
      <h1 className="mt-1 text-lg font-semibold text-ink">
        {label} <span className="font-bn text-sm font-normal text-ink-500">{bn}</span>
      </h1>
      <p className="mt-2 text-[13px] text-ink-600">
        {text(
          'This module is not connected to the live Cloudflare database yet. Preview fixture data is intentionally disabled so no fake balances or stock appear.',
          'এই মডিউলটি এখনো লাইভ ক্লাউডফ্লেয়ার ডেটাবেসের সাথে যুক্ত হয়নি। ভুল তথ্য এড়াতে প্রিভিউ ডেটা বন্ধ রাখা হয়েছে।',
        )}
      </p>
      <div className="mt-5 flex flex-wrap justify-center gap-2">
        <Button type="button" size="sm" onClick={() => navigate('/app/dashboard')}>
          {text('Back to Dashboard', 'ড্যাশবোর্ডে ফিরুন')}
        </Button>
        {canOpenSettings && (
          <Button type="button" variant="outline" size="sm" onClick={() => navigate('/app/settings')}>
            {text('Open Settings', 'সেটিংস খুলুন')}
          </Button>
        )}
      </div>
    </section>
  );
}
