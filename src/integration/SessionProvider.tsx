import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { IntegrationMode } from './config.ts';
import { SESSION_STORAGE_KEY, SessionStore, type SessionSnapshot } from './session.ts';

export interface SessionContextValue {
  mode: IntegrationMode;
  snapshot: SessionSnapshot;
  store: SessionStore;
}

const Context = createContext<SessionContextValue | null>(null);

function hasStoredTabSession(mode: IntegrationMode): boolean {
  if (mode !== 'connected') return false;
  try {
    return typeof window !== 'undefined' && Boolean(window.sessionStorage.getItem(SESSION_STORAGE_KEY));
  } catch {
    return false;
  }
}

export function SessionProvider({ mode, children }: { mode: IntegrationMode; children: ReactNode }) {
  const storeRef = useRef<SessionStore | null>(null);
  if (storeRef.current === null) storeRef.current = new SessionStore({ mode });
  const store = storeRef.current;
  const rawSnapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [bootstrapDone, setBootstrapDone] = useState(() => !hasStoredTabSession(mode));

  useEffect(() => {
    if (mode !== 'connected') return;
    let active = true;
    // SessionStore owns the only refresh credential and validates /me before granting access.
    void store.restore().finally(() => {
      if (active) setBootstrapDone(true);
    });
    const activity = () => store.recordActivity();
    const onUnload = () => store.suspendForUnload();
    window.addEventListener('keydown', activity, { passive: true });
    window.addEventListener('pointerdown', activity, { passive: true });
    window.addEventListener('touchstart', activity, { passive: true });
    window.addEventListener('beforeunload', onUnload);
    window.addEventListener('pagehide', onUnload);
    return () => {
      active = false;
      window.removeEventListener('keydown', activity);
      window.removeEventListener('pointerdown', activity);
      window.removeEventListener('touchstart', activity);
      window.removeEventListener('beforeunload', onUnload);
      window.removeEventListener('pagehide', onUnload);
      store.dispose();
    };
  }, [mode, store]);

  useEffect(() => {
    if (mode !== 'connected' || rawSnapshot.status !== 'authenticated') return;
    let lastRefreshAt = Date.now();
    const maybeRefresh = () => {
      if (document.hidden || !navigator.onLine) return;
      if (Date.now() - lastRefreshAt < 11 * 60_000) return;
      lastRefreshAt = Date.now();
      void store.refresh().catch(() => undefined);
    };
    // Silently rotate before the 15-minute access JWT expires so active users stay signed in.
    const timer = window.setInterval(maybeRefresh, 60_000);
    const onVisibility = () => {
      if (!document.hidden) maybeRefresh();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [mode, rawSnapshot.status, rawSnapshot.epoch, store]);

  const snapshot: SessionSnapshot =
    mode === 'connected' && !bootstrapDone && rawSnapshot.status === 'signed-out'
      ? { status: 'authenticating', epoch: rawSnapshot.epoch }
      : rawSnapshot;

  return <Context.Provider value={{ mode, snapshot, store }}>{children}</Context.Provider>;
}

export function useSession(): SessionContextValue {
  const context = useContext(Context);
  if (context === null) throw new Error('SessionProvider is required for authenticated routes');
  return context;
}
