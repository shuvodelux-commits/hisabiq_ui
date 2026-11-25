import { useEffect } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { Building2, Clock, ShieldCheck, Settings as SettingsIcon } from 'lucide-react';
import { Sidebar } from '../components/layout/Sidebar';
import { TopBar } from '../components/layout/TopBar';
import { PageBoundary } from '../components/layout/PageBoundary';
import { Button } from '../components/Button';
import { TenantSettingsProvider, useTenantSettings } from '../settings/TenantSettingsProvider';
import { UserPreferencesProvider } from '../contexts/UserPreferencesContext';
import { useUiCopy } from '../i18n/useUiCopy';
import { useSession } from './SessionProvider.tsx';
import { resolveConnectedModule } from './moduleRegistry.ts';

/**
 * Progressive ConnectedAppShell (D19 / Phase 1B):
 * Mounts the real HisabIQ Sidebar + TopBar once authenticated in connected mode.
 * Live modules render real backend-backed workspaces; pending modules render an honest
 * bilingual status panel and NEVER mount preview/demo stores (erpDemoStore or CashSessionStore).
 */
export function ConnectedAppShell() {
  const { mode, snapshot } = useSession();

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
    <TenantSettingsProvider pollAuthority={false}>
      <UserPreferencesProvider>
        <ConnectedShellFrame />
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
  const identityKey = `${snapshot.tenantId}:${snapshot.userId}:${snapshot.epoch}`;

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
          <PageBoundary key={identityKey}>
            {moduleInfo.id === 'dashboard' ? (
              <ConnectedDashboardOverview />
            ) : moduleInfo.id === 'settings' ? (
              <ConnectedSettingsSummaryPanel />
            ) : (
              <ConnectedPendingModulePanel
                label={moduleInfo.label}
                bn={moduleInfo.bn}
                targetPhase={moduleInfo.targetPhase}
              />
            )}
          </PageBoundary>
        </main>
      </div>
    </div>
  );
}

function ConnectedDashboardOverview() {
  const { snapshot } = useSession();
  const { text } = useUiCopy();
  const navigate = useNavigate();
  if (snapshot.status !== 'authenticated') return null;

  return (
    <section
      aria-label={text('Live business workspace', 'লাইভ ব্যবসার ওয়ার্কস্পেস')}
      data-connected-dashboard=""
      className="mx-auto max-w-4xl space-y-5"
    >
      <header className="rounded-xl border border-border bg-card p-5 shadow-card">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <p className="inline-flex items-center gap-1.5 text-xs font-medium text-teal-700">
              <ShieldCheck className="size-4" aria-hidden="true" />
              {text('Connected live workspace · Isolated database active', 'সংযুক্ত লাইভ ওয়ার্কস্পেস · আলাদা ডেটাবেস চালু')}
            </p>
            <h1 className="text-xl font-semibold text-ink">{snapshot.businessName}</h1>
            <p className="text-[13px] text-ink-500">
              {snapshot.displayName} · {snapshot.roleName} · {snapshot.username}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1.5"
              onClick={() => navigate('/app/settings/business')}
            >
              <SettingsIcon className="size-4" aria-hidden="true" />
              {text('Business settings', 'ব্যবসার সেটিংস')}
            </Button>
          </div>
        </div>
      </header>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="rounded-xl border border-border bg-card p-4 shadow-card">
          <div className="flex items-center gap-2 text-xs font-medium text-ink-500">
            <Building2 className="size-4 text-teal-600" aria-hidden="true" />
            {text('Business environment', 'ব্যবসার তথ্য')}
          </div>
          <dl className="mt-3 space-y-2 text-[13px]">
            <div className="flex justify-between gap-2">
              <dt className="text-ink-500">{text('Timezone', 'সময় অঞ্চল')}</dt>
              <dd className="font-medium text-ink">{snapshot.timezone}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-ink-500">{text('Role', 'ভূমিকা')}</dt>
              <dd className="font-medium text-ink">{snapshot.roleName}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-ink-500">{text('Granted permissions', 'অনুমতি সংখ্যা')}</dt>
              <dd className="font-medium text-ink">{snapshot.permissions.length}</dd>
            </div>
          </dl>
        </div>

        <div className="rounded-xl border border-border bg-card p-4 shadow-card">
          <div className="flex items-center gap-2 text-xs font-medium text-ink-500">
            <Clock className="size-4 text-teal-600" aria-hidden="true" />
            {text('Active plan features', 'চালু সুবিধাসমূহ')}
          </div>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {snapshot.features.map((feature) => (
              <span
                key={feature}
                className="rounded-md border border-border bg-ink-50 px-2 py-0.5 text-[11px] font-medium text-ink-700"
              >
                {feature}
              </span>
            ))}
          </div>
          <p className="mt-3 text-xs text-ink-500">
            {text(
              'Demo data is disabled in live mode. Operational KPIs and modules activate progressively across Phases 2–6.',
              'লাইভ মোডে নমুনা তথ্য বন্ধ আছে। ধাপে ধাপে (ফেজ ২–৬) সব মডিউল সংযুক্ত হবে।',
            )}
          </p>
        </div>
      </div>
    </section>
  );
}

function ConnectedSettingsSummaryPanel() {
  const { snapshot } = useSession();
  const { text } = useUiCopy();
  const navigate = useNavigate();
  if (snapshot.status !== 'authenticated') return null;

  return (
    <section
      aria-label={text('Business & account settings', 'ব্যবসা ও অ্যাকাউন্ট সেটিংস')}
      data-connected-settings-workspace=""
      className="mx-auto max-w-3xl space-y-4"
    >
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-ink">
            {text('Business & Account Settings', 'ব্যবসা ও অ্যাকাউন্ট সেটিংস')}
          </h1>
          <p className="text-[13px] text-ink-500">
            {snapshot.displayName} · {snapshot.roleName} · {snapshot.businessName}
          </p>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => navigate('/app/dashboard')}>
          {text('Back to Dashboard', 'ড্যাশবোর্ডে ফিরুন')}
        </Button>
      </header>

      <div className="rounded-xl border border-border bg-card p-5 shadow-card">
        <h2 className="text-sm font-semibold text-ink">
          {text('Verified business profile', 'যাচাইকৃত ব্যবসার তথ্য')}
        </h2>
        <dl className="mt-3 divide-y divide-border text-[13px]">
          <div className="flex justify-between gap-4 py-2">
            <dt className="text-ink-500">{text('Business name', 'ব্যবসার নাম')}</dt>
            <dd className="font-medium text-ink">{snapshot.businessName}</dd>
          </div>
          <div className="flex justify-between gap-4 py-2">
            <dt className="text-ink-500">{text('Account holder', 'অ্যাকাউন্টধারী')}</dt>
            <dd className="font-medium text-ink">{snapshot.displayName}</dd>
          </div>
          <div className="flex justify-between gap-4 py-2">
            <dt className="text-ink-500">{text('Mobile / login ID', 'মোবাইল / লগইন আইডি')}</dt>
            <dd className="font-medium text-ink">{snapshot.username}</dd>
          </div>
          <div className="flex justify-between gap-4 py-2">
            <dt className="text-ink-500">{text('Role', 'ভূমিকা')}</dt>
            <dd className="font-medium text-ink">{snapshot.roleName}</dd>
          </div>
          <div className="flex justify-between gap-4 py-2">
            <dt className="text-ink-500">{text('Timezone', 'সময় অঞ্চল')}</dt>
            <dd className="font-medium text-ink">{snapshot.timezone}</dd>
          </div>
        </dl>
        <p role="status" className="mt-4 rounded-lg border border-border bg-ink-50 px-3.5 py-2.5 text-xs text-ink-600">
          {text(
            'Editable business settings, team invites, roles, and invoice numbering connect in Phase 2. Use the top-right user menu to set or change your 6-digit quick PIN today.',
            'ব্যবসার তথ্য সম্পাদনা, কর্মী যোগ ও ইনভয়েস সেটিংস ফেজ ২-এ যুক্ত হবে। উপরের ডানদিকের ইউজার মেনু থেকে এখনই ৬ সংখ্যার কুইক পিন সেট করতে পারবেন।',
          )}
        </p>
      </div>
    </section>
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
  const { text } = useUiCopy();
  const navigate = useNavigate();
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
        <Button type="button" variant="outline" size="sm" onClick={() => navigate('/app/settings/business')}>
          {text('Open Settings', 'সেটিংস খুলুন')}
        </Button>
      </div>
    </section>
  );
}
