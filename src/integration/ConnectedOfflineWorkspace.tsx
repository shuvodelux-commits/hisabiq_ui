import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CloudDownload,
  CloudOff,
  Edit3,
  Monitor,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Users,
  WifiOff,
} from 'lucide-react';
import { Badge } from '../components/Badge';
import { Button } from '../components/Button';
import { Input } from '../components/Input';
import { AppSelect } from '../components/AppSelect';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/Table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/Dialog';
import { useUiCopy } from '../i18n/useUiCopy';
import { businessToday } from '../utils/dateRange';
import { useSession } from './SessionProvider.tsx';
import { ApiError } from './errors.ts';
import {
  approveOfflineDevice,
  fetchOfflineDevices,
  fetchOfflineSnapshot,
  fetchOfflineStatus,
  fetchOfflineUsers,
  fetchSyncConflicts,
  fetchSyncStatus,
  forceRevokeOfflineDevice,
  registerOfflineDevice,
  renameOfflineDevice,
  replaceOfflineWriter,
  reportOfflineGate,
  reportOfflineSnapshot,
  requestOfflineDevice,
  resolveSyncConflict,
  revokeOfflineDevice,
  updateOfflineUsers,
  type OfflineDeviceDto,
  type OfflineDeviceStatus,
  type OfflineDeviceUsersDto,
  type OfflineSnapshotDto,
  type OfflineStatusDto,
  type SyncConflictDto,
  type SyncConflictStatus,
  type SyncStatusDto,
} from './recycle-offline.ts';
import {
  detectDevicePlatformLabel,
  enqueueOfflineOperation,
  flushOfflineOutbox,
  getOrCreateTenantDeviceIdentity,
  listOutboxOperations,
  pruneSyncedOutboxOperations,
  readOfflineSnapshotCache,
  saveOfflineSnapshotCache,
  type OfflineDeviceMetaRecord,
  type OutboxOperationRecord,
} from './offline-idb.ts';

function formatTs(iso: string | null): string {
  if (!iso) return '—';
  return iso.replace('T', ' ').slice(0, 16);
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function errMsg(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.message) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function deviceBadgeProps(status: OfflineDeviceStatus): {
  variant: 'outline' | 'secondary' | 'destructive';
  className: string;
} {
  if (status === 'ACTIVE') {
    return { variant: 'outline', className: 'border-teal-300 bg-teal-50 text-teal-800' };
  }
  if (status === 'DRAINING' || status === 'PENDING_APPROVAL') {
    return { variant: 'outline', className: 'border-amber-300 bg-amber-50 text-amber-800' };
  }
  if (status === 'REVOKED') {
    return { variant: 'destructive', className: '' };
  }
  return { variant: 'secondary', className: '' };
}

function conflictBadgeProps(status: SyncConflictStatus): {
  variant: 'outline' | 'secondary' | 'destructive';
  className: string;
} {
  if (status === 'OPEN') return { variant: 'destructive', className: '' };
  if (status === 'RESOLVED') return { variant: 'outline', className: 'border-teal-300 bg-teal-50 text-teal-800' };
  return { variant: 'secondary', className: '' };
}

export function ConnectedOfflineWorkspace() {
  const { snapshot } = useSession();
  const { text } = useUiCopy();

  const isAuth = snapshot.status === 'authenticated';
  const token = isAuth ? snapshot.accessToken : '';
  const tenantId = isAuth ? snapshot.tenantId : '';
  const userId = isAuth ? snapshot.userId : '';
  const permissions = isAuth ? snapshot.permissions : [];
  const isOwner = isAuth && snapshot.roleName.toLowerCase() === 'owner';

  const canViewDevices = permissions.includes('offline.device.view');
  const canManageDevices = permissions.includes('offline.device.manage');
  const canSyncPush = permissions.includes('offline.sync.push');
  const canResolveConflicts = permissions.includes('offline.conflict.resolve');
  const canCreateSale = permissions.includes('sale.invoice.create');

  const [meta, setMeta] = useState<OfflineDeviceMetaRecord | null>(null);
  const [status, setStatus] = useState<OfflineStatusDto | null>(null);
  const [devices, setDevices] = useState<OfflineDeviceDto[]>([]);
  const [syncStatus, setSyncStatus] = useState<SyncStatusDto | null>(null);
  const [cachedSnapshot, setCachedSnapshot] = useState<OfflineSnapshotDto | null>(null);
  const [outbox, setOutbox] = useState<OutboxOperationRecord[]>([]);

  const [conflictFilter, setConflictFilter] = useState<'ALL' | SyncConflictStatus>('OPEN');
  const [conflicts, setConflicts] = useState<SyncConflictDto[]>([]);

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const loadSeqRef = useRef(0);

  // Register this device form
  const [registerName, setRegisterName] = useState('Main Counter PC');

  // Quick offline sale composer (queued directly into IndexedDB)
  const [quickProductId, setQuickProductId] = useState('');
  const [quickProductSearch, setQuickProductSearch] = useState('');
  const [quickProductOpen, setQuickProductOpen] = useState(false);
  const [quickProductHighlight, setQuickProductHighlight] = useState(0);
  const productComboRef = useRef<HTMLDivElement>(null);
  const [quickCustomerId, setQuickCustomerId] = useState('');
  const [quickQty, setQuickQty] = useState('1');
  const [quickAccountCode, setQuickAccountCode] = useState('CASH:MAIN');
  const [quickPayMode, setQuickPayMode] = useState<'PAID' | 'DUE'>('PAID');

  useEffect(() => {
    if (!quickProductOpen || typeof document === 'undefined') return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (productComboRef.current && !productComboRef.current.contains(e.target as Node)) {
        setQuickProductOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocMouseDown);
    return () => document.removeEventListener('mousedown', onDocMouseDown);
  }, [quickProductOpen]);

  // Rename dialog
  const [renameTarget, setRenameTarget] = useState<OfflineDeviceDto | null>(null);
  const [renameValue, setRenameValue] = useState('');

  // Allowed users dialog
  const [usersTarget, setUsersTarget] = useState<OfflineDeviceDto | null>(null);
  const [usersData, setUsersData] = useState<OfflineDeviceUsersDto | null>(null);
  const [selectedUserIds, setSelectedUserIds] = useState<string[]>([]);

  // Replace writer dialog
  const [replaceTarget, setReplaceTarget] = useState<OfflineDeviceDto | null>(null);
  const [replaceForce, setReplaceForce] = useState(false);
  const [replacePassword, setReplacePassword] = useState('');
  const [replaceReason, setReplaceReason] = useState('');

  // Force revoke dialog (Owner step-up)
  const [forceRevokeTarget, setForceRevokeTarget] = useState<OfflineDeviceDto | null>(null);
  const [forceRevokePassword, setForceRevokePassword] = useState('');
  const [forceRevokeReason, setForceRevokeReason] = useState('');

  // Conflict inspect / patch / discard dialogs
  const [inspectConflict, setInspectConflict] = useState<SyncConflictDto | null>(null);
  const [patchTarget, setPatchTarget] = useState<SyncConflictDto | null>(null);
  const [patchJsonText, setPatchJsonText] = useState('');
  const [patchReason, setPatchReason] = useState('');
  const [patchError, setPatchError] = useState<string | null>(null);

  const [discardTarget, setDiscardTarget] = useState<SyncConflictDto | null>(null);
  const [discardReason, setDiscardReason] = useState('');

  const textRef = useRef(text);
  textRef.current = text;

  const loadAll = useCallback(async () => {
    if (!token || !tenantId) return;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const identity = await getOrCreateTenantDeviceIdentity(tenantId);
      if (seq !== loadSeqRef.current) return;
      setMeta(identity);

      const [snapCache, localOps, st, devList, confList] = await Promise.all([
        readOfflineSnapshotCache(tenantId),
        listOutboxOperations(tenantId),
        canViewDevices ? fetchOfflineStatus(token, identity.deviceKey) : Promise.resolve(null),
        canViewDevices
          ? fetchOfflineDevices(token, identity.deviceKey)
          : Promise.resolve({ devices: [] as OfflineDeviceDto[], activeDeviceId: null }),
        canViewDevices || canResolveConflicts
          ? fetchSyncConflicts(token, { status: conflictFilter, limit: 50 }).catch(() => ({ items: [], nextCursor: null }))
          : Promise.resolve({ items: [] as SyncConflictDto[], nextCursor: null }),
      ]);
      if (seq !== loadSeqRef.current) return;

      setCachedSnapshot(snapCache);
      setOutbox(localOps);
      setStatus(st);
      setDevices(devList.devices);
      setConflicts(confList.items);

      if (snapCache) {
        if (snapCache.products.length > 0) {
          setQuickProductId((prev) => (prev && snapCache.products.some((p) => p.id === prev) ? prev : snapCache.products[0].id));
        }
        if (snapCache.customers.length > 0) {
          setQuickCustomerId((prev) => (prev && snapCache.customers.some((c) => c.id === prev) ? prev : snapCache.customers[0].id));
        }
        if (snapCache.moneyAccounts.length > 0) {
          setQuickAccountCode((prev) => (snapCache.moneyAccounts.some((a) => a.code === prev) ? prev : snapCache.moneyAccounts[0].code));
        }
      }

      if (canViewDevices && st?.device) {
        const ss = await fetchSyncStatus(token, identity.deviceKey).catch(() => null);
        if (seq !== loadSeqRef.current) return;
        setSyncStatus(ss);
      } else {
        setSyncStatus(null);
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(errMsg(err, textRef.current('Failed to load offline sync settings.', 'অফলাইন সেটিংস লোড করা যায়নি।')));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [token, tenantId, canViewDevices, canResolveConflicts, conflictFilter]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleRegisterThisDevice = async () => {
    if (!token || !meta) return;
    const trimmed = registerName.trim();
    if (trimmed.length < 2) {
      setError(text('Device name must be at least 2 characters.', 'ডিভাইসের নাম কমপক্ষে ২ অক্ষরের হতে হবে।'));
      return;
    }
    setBusy('register');
    setError(null);
    setNotice(null);
    try {
      await registerOfflineDevice(token, {
        deviceKey: meta.deviceKey,
        publicKey: meta.publicKey,
        name: trimmed,
        platform: detectDevicePlatformLabel(),
      });
      // Report storage gate capability best-effort
      let availableBytes: number | null = null;
      let persisted = false;
      try {
        if (typeof navigator !== 'undefined' && navigator.storage) {
          if (typeof navigator.storage.persisted === 'function') {
            persisted = await navigator.storage.persisted();
          }
          if (typeof navigator.storage.estimate === 'function') {
            const est = await navigator.storage.estimate();
            if (typeof est.quota === 'number' && typeof est.usage === 'number') {
              availableBytes = Math.max(0, Math.floor(est.quota - est.usage));
            }
          }
        }
      } catch {
        // ignore browser storage API restrictions
      }
      await reportOfflineGate(token, {
        deviceKey: meta.deviceKey,
        installed: true,
        persisted,
        availableBytes,
      }).catch(() => undefined);

      await loadAll();
      setNotice(text(`Registered "${trimmed}" for offline authorization.`, `"${trimmed}" অফলাইন অনুমোদনের জন্য নিবন্ধিত হয়েছে।`));
    } catch (err) {
      setError(errMsg(err, text('Failed to register device.', 'ডিভাইস নিবন্ধন করা যায়নি।')));
    } finally {
      setBusy(null);
    }
  };

  const handleRequestApproval = async () => {
    if (!token || !meta) return;
    setBusy('request');
    setError(null);
    setNotice(null);
    try {
      await requestOfflineDevice(token, meta.deviceKey);
      await loadAll();
      setNotice(text('Offline writer request submitted for approval.', 'অফলাইন অনুমোদনের অনুরোধ পাঠানো হয়েছে।'));
    } catch (err) {
      setError(errMsg(err, text('Failed to request offline access.', 'অনুরোধ পাঠানো যায়নি।')));
    } finally {
      setBusy(null);
    }
  };

  const handleApprove = async (dev: OfflineDeviceDto) => {
    if (!token || !meta) return;
    setBusy(`approve:${dev.id}`);
    setError(null);
    setNotice(null);
    try {
      await approveOfflineDevice(token, { deviceId: dev.id }, meta.deviceKey);
      await loadAll();
      setNotice(text(`Approved "${dev.name}" as the single offline writer.`, `"${dev.name}" এখন একমাত্র অফলাইন বিক্রয় ডিভাইস।`));
    } catch (err) {
      setError(errMsg(err, text('Failed to approve device.', 'ডিভাইস অনুমোদন করা যায়নি।')));
    } finally {
      setBusy(null);
    }
  };

  const handleDownloadSnapshot = async () => {
    if (!token || !tenantId || !meta) return;
    setBusy('snapshot');
    setError(null);
    setNotice(null);
    const started = performance.now();
    try {
      const snap = await fetchOfflineSnapshot(token, meta.deviceKey);
      const { storedBytes } = await saveOfflineSnapshotCache(tenantId, snap);
      const elapsedMs = Math.max(1, Math.round(performance.now() - started));
      let usageBytes: number | null = null;
      let quotaBytes: number | null = null;
      try {
        if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
          const est = await navigator.storage.estimate();
          if (typeof est.usage === 'number') usageBytes = Math.floor(est.usage);
          if (typeof est.quota === 'number') quotaBytes = Math.floor(est.quota);
        }
      } catch {
        // ignore
      }
      await reportOfflineSnapshot(token, {
        deviceKey: meta.deviceKey,
        storedBytes,
        usageBytes,
        quotaBytes,
        elapsedMs,
      });
      await loadAll();
      setNotice(
        text(
          `Saved POS snapshot to IndexedDB (${snap.products.length} products, ${snap.customers.length} customers, ${formatBytes(storedBytes)}).`,
          `অফলাইন স্ন্যাপশট সংরক্ষিত হয়েছে (${snap.products.length}টি পণ্য, ${snap.customers.length}জন ক্রেতা, ${formatBytes(storedBytes)})।`,
        ),
      );
    } catch (err) {
      setError(errMsg(err, text('Failed to download offline snapshot.', 'অফলাইন স্ন্যাপশট ডাউনলোড করা যায়নি।')));
    } finally {
      setBusy(null);
    }
  };

  const handleSyncNow = async () => {
    if (!token || !tenantId || !meta) return;
    setBusy('sync');
    setError(null);
    setNotice(null);
    try {
      const summary = await flushOfflineOutbox(token, tenantId, meta.deviceKey, {
        queueEmptyIfCleared: status?.device?.status === 'DRAINING',
      });
      await loadAll();
      setNotice(
        text(
          `Sync completed: ${summary.appliedCount} applied, ${summary.duplicateCount} duplicate, ${summary.conflictCount + summary.quarantinedCount} conflict(s), ${summary.pulledChanges} server update(s).`,
          `সিঙ্ক সম্পন্ন: ${summary.appliedCount}টি যুক্ত, ${summary.duplicateCount}টি ডুপ্লিকেট, ${summary.conflictCount + summary.quarantinedCount}টি সমস্যা, ${summary.pulledChanges}টি আপডেট।`,
        ),
      );
    } catch (err) {
      setError(errMsg(err, text('Sync failed.', 'সিঙ্ক ব্যর্থ হয়েছে।')));
    } finally {
      setBusy(null);
    }
  };

  const handleQueueOfflineSale = async () => {
    if (!tenantId || !userId || !cachedSnapshot) return;
    const product = cachedSnapshot.products.find((p) => p.id === quickProductId);
    if (!product) {
      setError(text('Select a cached product first.', 'প্রথমে একটি পণ্য বাছাই করুন।'));
      return;
    }
    const qtyNum = Number(quickQty);
    const qtyMilli = Number.isFinite(qtyNum) ? Math.round(qtyNum * 1000) : 0;
    if (!Number.isFinite(qtyNum) || qtyNum <= 0 || qtyMilli < 1) {
      setError(text('Quantity must be at least 0.001.', 'পরিমাণ কমপক্ষে ০.০০১ হতে হবে।'));
      return;
    }
    const selectedCustomer = cachedSnapshot.customers.find((c) => c.id === quickCustomerId) ?? null;
    if (quickPayMode === 'DUE' && (!selectedCustomer || selectedCustomer.isSystemReserved)) {
      setError(
        text(
          'Credit (Due) offline sales require a named customer — Walk-in sales must be paid in full.',
          'বাকি অফলাইন বিক্রির জন্য নামযুক্ত ক্রেতা নির্বাচন করুন — ওয়াক-ইন বিক্রি পুরো পরিশোধ করতে হবে।',
        ),
      );
      return;
    }
    const itemsTotalMinor = Math.round((qtyMilli * product.unitPriceMinor) / 1000);
    const paidMinor = quickPayMode === 'PAID' ? itemsTotalMinor : 0;
    const dueMinor = itemsTotalMinor - paidMinor;
    const today = businessToday();

    setBusy('queue-sale');
    setError(null);
    setNotice(null);
    try {
      const queued = await enqueueOfflineOperation(tenantId, {
        type: 'SALE_CREATE',
        userId,
        businessDate: today,
        payload: {
          partyId: selectedCustomer && !selectedCustomer.isSystemReserved ? selectedCustomer.id : null,
          businessDate: today,
          lines: [
            {
              productId: product.id,
              qtyMilli,
              unitPriceMinor: product.unitPriceMinor,
            },
          ],
          payments:
            paidMinor > 0
              ? [{ accountCode: quickAccountCode || 'CASH:MAIN', amountMinor: paidMinor }]
              : [],
        },
        clientResultDigest: {
          itemsTotalMinor,
          discountMinor: 0,
          grandTotalMinor: itemsTotalMinor,
          paidMinor,
          dueMinor,
        },
      });
      await loadAll();
      setNotice(
        text(
          `Queued offline sale ${queued.documentNumber ?? `#${queued.localSeq}`} into browser IndexedDB.`,
          `অফলাইন বিক্রি ${queued.documentNumber ?? `#${queued.localSeq}`} ব্রাউজার কিউতে সংরক্ষিত হয়েছে।`,
        ),
      );
    } catch (err) {
      setError(errMsg(err, text('Could not queue offline sale.', 'অফলাইন বিক্রি কিউ করা যায়নি।')));
    } finally {
      setBusy(null);
    }
  };

  const handleOpenAllowedUsers = async (dev: OfflineDeviceDto) => {
    if (!token) return;
    setUsersTarget(dev);
    setUsersData(null);
    setModalError(null);
    setBusy(`users:${dev.id}`);
    setError(null);
    try {
      const data = await fetchOfflineUsers(token, dev.id);
      setUsersData(data);
      setSelectedUserIds(data.users.map((u) => u.userId));
    } catch (err) {
      setError(errMsg(err, text('Failed to load allowed offline staff.', 'অনুমোদিত কর্মী তালিকা লোড করা যায়নি।')));
      setUsersTarget(null);
    } finally {
      setBusy(null);
    }
  };

  const handleSaveAllowedUsers = async () => {
    if (!token || !usersTarget) return;
    setBusy('save-users');
    setModalError(null);
    setNotice(null);
    try {
      await updateOfflineUsers(token, usersTarget.id, selectedUserIds);
      const devName = usersTarget.name;
      setUsersTarget(null);
      setModalError(null);
      await loadAll();
      setNotice(
        text(
          `Updated allowed offline staff for "${devName}" (${selectedUserIds.length} selected).`,
          `"${devName}" ডিভাইসের অনুমোদিত কর্মী আপডেট হয়েছে (${selectedUserIds.length}জন)।`,
        ),
      );
    } catch (err) {
      setModalError(errMsg(err, text('Failed to update allowed offline staff.', 'কর্মী তালিকা সংরক্ষণ করা যায়নি।')));
    } finally {
      setBusy(null);
    }
  };

  const handleRenameSubmit = async () => {
    if (!token || !meta || !renameTarget) return;
    setBusy('rename');
    setModalError(null);
    setNotice(null);
    try {
      const nextName = renameValue.trim();
      await renameOfflineDevice(token, { deviceId: renameTarget.id, name: nextName }, meta.deviceKey);
      setRenameTarget(null);
      setModalError(null);
      await loadAll();
      setNotice(text(`Renamed device to "${nextName}".`, `ডিভাইসের নাম পরিবর্তন করে "${nextName}" করা হয়েছে।`));
    } catch (err) {
      setModalError(errMsg(err, text('Failed to rename device.', 'ডিভাইসের নাম পরিবর্তন করা যায়নি।')));
    } finally {
      setBusy(null);
    }
  };

  const handleDrainRevoke = async (dev: OfflineDeviceDto, drainFirst: boolean) => {
    if (!token || !meta) return;
    setBusy(`revoke:${dev.id}`);
    setError(null);
    setNotice(null);
    try {
      const updated = await revokeOfflineDevice(
        token,
        { deviceId: dev.id, drainFirst, reason: drainFirst ? 'Operator requested clean drain' : 'Operator revoked device' },
        meta.deviceKey,
      );
      await loadAll();
      setNotice(
        updated.status === 'DRAINING'
          ? text(`"${dev.name}" is now DRAINING. Sync its remaining queue to complete revocation.`, `"${dev.name}" এখন ড্রেইনিং অবস্থায় আছে। বাকি বিক্রি সিঙ্ক হলে বন্ধ হবে।`)
          : text(`Revoked offline writer "${dev.name}".`, `"${dev.name}" এর অফলাইন অনুমোদন বাতিল হয়েছে।`),
      );
    } catch (err) {
      setError(errMsg(err, text('Failed to revoke device.', 'ডিভাইস বাতিল করা যায়নি।')));
    } finally {
      setBusy(null);
    }
  };

  const handleForceRevokeSubmit = async () => {
    if (!token || !meta || !forceRevokeTarget) return;
    setBusy('force-revoke');
    setModalError(null);
    setNotice(null);
    try {
      const devName = forceRevokeTarget.name;
      await forceRevokeOfflineDevice(
        token,
        { deviceId: forceRevokeTarget.id, password: forceRevokePassword, reason: forceRevokeReason.trim() },
        meta.deviceKey,
      );
      setForceRevokeTarget(null);
      setForceRevokePassword('');
      setForceRevokeReason('');
      setModalError(null);
      await loadAll();
      setNotice(
        text(
          `Force-revoked "${devName}". Any late pushes from that device will be quarantined.`,
          `"${devName}" জোরপূর্বক বাতিল করা হয়েছে। এর যেকোনো বিলম্বিত সিঙ্ক কোয়ারেন্টিনে যাবে।`,
        ),
      );
    } catch (err) {
      setModalError(errMsg(err, text('Force revoke failed.', 'জোরপূর্বক বাতিল ব্যর্থ হয়েছে।')));
    } finally {
      setBusy(null);
    }
  };

  const handleReplaceWriterSubmit = async () => {
    if (!token || !meta || !replaceTarget) return;
    if (replaceForce && replaceReason.trim().length < 3) {
      setModalError(text('Reason (min 3 characters) is required when force-revoking.', 'জোরপূর্বক বাতিলের জন্য কারণ (কমপক্ষে ৩ অক্ষর) আবশ্যক।'));
      return;
    }
    setBusy('replace-writer');
    setModalError(null);
    setNotice(null);
    try {
      const devName = replaceTarget.name;
      await replaceOfflineWriter(
        token,
        {
          deviceId: replaceTarget.id,
          forceOldDevice: replaceForce,
          ...(replaceForce ? { password: replacePassword } : {}),
          ...(replaceReason.trim() ? { reason: replaceReason.trim() } : {}),
        },
        meta.deviceKey,
      );
      setReplaceTarget(null);
      setReplaceForce(false);
      setReplacePassword('');
      setReplaceReason('');
      setModalError(null);
      await loadAll();
      setNotice(text(`"${devName}" is now the active single offline writer.`, `"${devName}" এখন সক্রিয় অফলাইন ডিভাইস।`));
    } catch (err) {
      setModalError(errMsg(err, text('Failed to replace offline writer.', 'অফলাইন ডিভাইস বদলানো যায়নি।')));
    } finally {
      setBusy(null);
    }
  };

  const handleRetryAsIs = async (c: SyncConflictDto) => {
    if (!token) return;
    setBusy(`resolve:${c.id}`);
    setError(null);
    setNotice(null);
    try {
      const updated = await resolveSyncConflict(token, c.id, {
        resolution: 'RETRY_AS_IS',
        reason: 'Retried from Offline Sync Workbench',
      });
      await loadAll();
      setNotice(
        text(
          `Conflict resolved! Posted as ${updated.resolvedDocumentNumber ?? updated.resolvedDocumentId}.`,
          `সমস্যা সমাধান হয়েছে! নতুন নম্বর: ${updated.resolvedDocumentNumber ?? updated.resolvedDocumentId}।`,
        ),
      );
    } catch (err) {
      setError(errMsg(err, text('Retry failed.', 'পুনরায় চেষ্টা ব্যর্থ হয়েছে।')));
      await loadAll();
    } finally {
      setBusy(null);
    }
  };

  const openPatchDialog = (c: SyncConflictDto) => {
    setPatchTarget(c);
    setPatchError(null);
    setPatchReason('');
    const allowed =
      c.opType === 'SALE_CREATE'
        ? ['businessDate', 'partyId', 'lines', 'payments', 'discountMinor', 'applyRounding', 'overpaymentMode', 'dueDate', 'notes']
        : ['businessDate', 'customerPartyId', 'accountCode', 'amountMinor', 'note', 'saleIds'];
    const subset: Record<string, unknown> = {};
    for (const k of allowed) {
      if (Object.prototype.hasOwnProperty.call(c.payload, k) && c.payload[k] !== undefined) {
        subset[k] = c.payload[k];
      }
    }
    setPatchJsonText(JSON.stringify(subset, null, 2));
  };

  const handlePatchSubmit = async () => {
    if (!token || !patchTarget) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(patchJsonText);
    } catch {
      setPatchError(text('Patch must be valid JSON.', 'প্যাচ সঠিক JSON হতে হবে।'));
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setPatchError(text('Patch must be a JSON object.', 'প্যাচ একটি JSON অবজেক্ট হতে হবে।'));
      return;
    }
    setBusy(`patch:${patchTarget.id}`);
    setPatchError(null);
    setNotice(null);
    try {
      const updated = await resolveSyncConflict(token, patchTarget.id, {
        resolution: 'RETRY_WITH_PATCH',
        patch: parsed as Record<string, unknown>,
        reason: patchReason.trim() || 'Patched and retried from Offline Sync Workbench',
      });
      setPatchTarget(null);
      await loadAll();
      setNotice(
        text(
          `Patched & posted as ${updated.resolvedDocumentNumber ?? updated.resolvedDocumentId}.`,
          `সংশোধন করে পোস্ট হয়েছে: ${updated.resolvedDocumentNumber ?? updated.resolvedDocumentId}।`,
        ),
      );
    } catch (err) {
      setPatchError(errMsg(err, text('Patch retry failed.', 'সংশোধন করে চেষ্টা ব্যর্থ হয়েছে।')));
      await loadAll();
    } finally {
      setBusy(null);
    }
  };

  const handleDiscardSubmit = async () => {
    if (!token || !discardTarget) return;
    if (discardReason.trim().length < 3) {
      setModalError(text('Discard reason must be at least 3 characters.', 'বাতিলের কারণ কমপক্ষে ৩ অক্ষরের হতে হবে।'));
      return;
    }
    setBusy(`discard:${discardTarget.id}`);
    setModalError(null);
    setNotice(null);
    try {
      await resolveSyncConflict(token, discardTarget.id, {
        resolution: 'DISCARD',
        reason: discardReason.trim(),
      });
      setDiscardTarget(null);
      setDiscardReason('');
      setModalError(null);
      await loadAll();
      setNotice(text('Conflict discarded with audit reason.', 'সমস্যাটি কারণসহ বাতিল করা হয়েছে।'));
    } catch (err) {
      setModalError(errMsg(err, text('Failed to discard conflict.', 'সমস্যাটি বাতিল করা যায়নি।')));
    } finally {
      setBusy(null);
    }
  };

  const pendingOutboxCount = outbox.filter((o) => o.status === 'PENDING').length;
  const syncedOutboxCount = outbox.filter((o) => o.status === 'SYNCED').length;
  const thisDevice = status?.device ?? null;
  const thisDeviceCanSync =
    Boolean(thisDevice && (thisDevice.status === 'ACTIVE' || thisDevice.status === 'DRAINING' || thisDevice.quarantinesPushes)) &&
    canSyncPush;

  return (
    <div className="min-w-0 space-y-5" data-connected-offline-workspace="">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-ink">
            {text('Offline selling & sync', 'অফলাইন বিক্রি ও সিঙ্ক')}
          </h2>
          <p className="text-[13px] text-ink-500">
            {text(
              'Authorize exactly one offline writer per business, cache POS data in browser IndexedDB, and replay queued sales authoritatively on reconnect.',
              'প্রতি ব্যবসায় সর্বোচ্চ একটি অফলাইন ডিভাইস অনুমোদন করুন, ব্রাউজার IndexedDB-তে ডেটা রাখুন এবং নেট এলে সার্ভার থেকে সিঙ্ক করুন।',
            )}
          </p>
        </div>
        <Button type="button" variant="outline" size="sm" disabled={loading} onClick={() => void loadAll()}>
          <RefreshCw className={`mr-1.5 size-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          {text('Refresh', 'রিফ্রেশ')}
        </Button>
      </header>

      {notice && (
        <div role="status" className="rounded-xl border border-teal-200 bg-teal-50 px-3.5 py-2.5 text-[13px] text-teal-900">
          {notice}
        </div>
      )}
      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-[13px] text-rose-900">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-rose-600" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {/* Hero Single-Writer Status Card */}
      <section className="rounded-xl border border-border bg-card p-4 shadow-card" data-offline-hero="">
        <div className="flex flex-wrap items-center gap-4">
          <span
            className={`flex size-11 shrink-0 items-center justify-center rounded-lg ${
              status?.activeDeviceId ? 'bg-teal-50 text-teal-700' : 'bg-ink-50 text-ink-500'
            }`}
          >
            {status?.activeDeviceId ? <Monitor className="size-5" aria-hidden="true" /> : <CloudOff className="size-5" aria-hidden="true" />}
          </span>
          <div className="min-w-0 flex-1">
            {status?.activeDeviceId ? (
              <>
                <p className="text-[15px] font-semibold text-ink">
                  {status.activeDeviceName}{' '}
                  {status.activeIsThisDevice && (
                    <Badge variant="outline" className="ml-1.5 border-teal-300 bg-teal-50 text-teal-800">
                      {text('This browser', 'এই ব্রাউজার')}
                    </Badge>
                  )}
                </p>
                <p className="mt-0.5 text-xs text-ink-500">
                  {text('Active single offline writer', 'সক্রিয় একমাত্র অফলাইন ডিভাইস')}
                  {thisDevice?.deviceCode ? ` · ${thisDevice.deviceCode}` : ''}
                  {syncStatus?.lastPushAt ? ` · ${text('Last sync', 'শেষ সিঙ্ক')}: ${formatTs(syncStatus.lastPushAt)}` : ''}
                </p>
              </>
            ) : (
              <>
                <p className="text-[15px] font-semibold text-ink">
                  {text('Offline selling is off', 'অফলাইন বিক্রি বন্ধ আছে')}
                </p>
                <p className="mt-0.5 text-xs text-ink-500">
                  {text(
                    'Register and approve one device below so it can keep selling when internet drops.',
                    'ইন্টারনেট না থাকলেও বিক্রি চালু রাখতে নিচে একটি ডিভাইস নিবন্ধন ও অনুমোদন করুন।',
                  )}
                </p>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {thisDevice && thisDevice.status === 'ACTIVE' && canSyncPush && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy === 'snapshot'}
                onClick={() => void handleDownloadSnapshot()}
              >
                <CloudDownload className="mr-1.5 size-3.5" aria-hidden="true" />
                {busy === 'snapshot'
                  ? text('Saving…', 'সংরক্ষণ হচ্ছে…')
                  : text('Download POS snapshot', 'স্ন্যাপশট ডাউনলোড')}
              </Button>
            )}
            {thisDeviceCanSync && (
              <Button
                type="button"
                size="sm"
                disabled={busy === 'sync'}
                onClick={() => void handleSyncNow()}
              >
                <RefreshCw className={`mr-1.5 size-3.5 ${busy === 'sync' ? 'animate-spin' : ''}`} aria-hidden="true" />
                {busy === 'sync' ? text('Syncing…', 'সিঙ্ক হচ্ছে…') : text('Sync now', 'এখনই সিঙ্ক করুন')}
              </Button>
            )}
          </div>
        </div>

        {/* This browser enrollment actions if not ACTIVE yet */}
        {!thisDevice && status?.canRegister && (
          <div className="mt-4 flex flex-wrap items-end gap-2 border-t border-border pt-3">
            <label className="min-w-[200px] flex-1 space-y-1 text-xs font-medium text-ink-700">
              <span>{text('Register this browser as an offline candidate', 'এই ব্রাউজারটি অফলাইন ডিভাইস হিসেবে নিবন্ধন করুন')}</span>
              <Input
                aria-label={text('Device name', 'ডিভাইসের নাম')}
                value={registerName}
                onChange={(e) => setRegisterName(e.target.value)}
                placeholder="Main Counter PC"
              />
            </label>
            <Button
              type="button"
              size="sm"
              disabled={busy === 'register'}
              onClick={() => void handleRegisterThisDevice()}
            >
              <WifiOff className="mr-1.5 size-3.5" aria-hidden="true" />
              {text('Register this device', 'এই ডিভাইস নিবন্ধন করুন')}
            </Button>
          </div>
        )}

        {thisDevice && thisDevice.status === 'REGISTERED' && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-ink-600">
            <span>
              {text(
                `This browser ("${thisDevice.name}") is registered. Request approval or approve it below.`,
                `এই ব্রাউজার ("${thisDevice.name}") নিবন্ধিত হয়েছে। নিচে অনুমোদন দিন।`,
              )}
            </span>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" size="sm" disabled={busy === 'request'} onClick={() => void handleRequestApproval()}>
                {text('Request approval', 'অনুমোদন চান')}
              </Button>
              {status?.canApprove && !status.activeDeviceId && (
                <Button type="button" size="sm" disabled={busy === `approve:${thisDevice.id}`} onClick={() => void handleApprove(thisDevice)}>
                  {text('Approve this device', 'এই ডিভাইস অনুমোদন করুন')}
                </Button>
              )}
            </div>
          </div>
        )}
      </section>

      {/* 4 KPI Tiles */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-border bg-card px-3.5 py-3 shadow-card">
          <p className="text-[11px] font-medium text-ink-500">{text('Pending local queue', 'স্থানীয় বাকি কিউ')}</p>
          <p className="mt-1 text-lg font-semibold text-ink" data-offline-pending-count="">
            {pendingOutboxCount}
          </p>
          <p className="text-[11px] text-ink-500">{text('Stored in browser IndexedDB', 'IndexedDB-তে সংরক্ষিত')}</p>
        </div>
        <div className="rounded-xl border border-border bg-card px-3.5 py-3 shadow-card">
          <p className="text-[11px] font-medium text-ink-500">{text('Products cached', 'সংরক্ষিত পণ্য')}</p>
          <p className="mt-1 text-lg font-semibold text-ink" data-offline-cached-products="">
            {cachedSnapshot ? cachedSnapshot.products.length : 0}
          </p>
          <p className="text-[11px] text-ink-500">
            {cachedSnapshot ? `${text('Taken', 'সময়')}: ${formatTs(cachedSnapshot.takenAt)}` : text('Not downloaded yet', 'এখনো ডাউনলোড হয়নি')}
          </p>
        </div>
        <div className="rounded-xl border border-border bg-card px-3.5 py-3 shadow-card">
          <p className="text-[11px] font-medium text-ink-500">{text('Reserved invoice block', 'সংরক্ষিত বিল নম্বর')}</p>
          <p className="mt-1 text-lg font-semibold text-ink">
            {thisDevice?.invoiceBlockStart
              ? `${thisDevice.invoiceBlockStart}–${thisDevice.invoiceBlockStart + (thisDevice.invoiceBlockSize ?? 200) - 1}`
              : '—'}
          </p>
          <p className="text-[11px] text-ink-500">{thisDevice?.deviceCode || text('Assigned on approval', 'অনুমোদনে নির্ধারিত')}</p>
        </div>
        <div className="rounded-xl border border-border bg-card px-3.5 py-3 shadow-card">
          <p className="text-[11px] font-medium text-ink-500">{text('Open sync conflicts', 'সিঙ্ক সমস্যা')}</p>
          <p
            className={`mt-1 text-lg font-semibold ${(syncStatus?.openConflictCount ?? 0) > 0 ? 'text-rose-700' : 'text-teal-700'}`}
            data-offline-open-conflicts=""
          >
            {syncStatus?.openConflictCount ?? conflicts.filter((c) => c.status === 'OPEN').length}
          </p>
          <p className="text-[11px] text-ink-500">{text('Needs operator decision', 'অপারেটরের সিদ্ধান্ত দরকার')}</p>
        </div>
      </div>

      {/* All Registered Devices Table */}
      <section className="space-y-2.5 rounded-xl border border-border bg-card p-4 shadow-card">
        <div>
          <h3 className="text-sm font-semibold text-ink">{text('Registered offline devices', 'নিবন্ধিত অফলাইন ডিভাইস')}</h3>
          <p className="text-xs text-ink-500">
            {text(
              'Only one device may hold ACTIVE or DRAINING writer status at a time to prevent duplicate invoice numbers or overselling.',
              'একই সময়ে সর্বোচ্চ একটি ডিভাইস সক্রিয় থাকতে পারে যাতে ডুপ্লিকেট বিল বা স্টক গরমিল না হয়।',
            )}
          </p>
        </div>
        <div className="overflow-x-auto rounded-lg border border-border">
          <Table data-erp-table="">
            <TableHeader>
              <TableRow>
                <TableHead>{text('Device', 'ডিভাইস')}</TableHead>
                <TableHead>{text('Status', 'অবস্থা')}</TableHead>
                <TableHead>{text('Snapshot / Block', 'স্ন্যাপশট / ব্লক')}</TableHead>
                <TableHead>{text('Last Seen', 'শেষ সক্রিয়')}</TableHead>
                <TableHead data-erp-action-col="" className="sticky right-0 z-10 bg-card pr-3 text-right">{text('Actions', 'কাজ')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {devices.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="py-6 text-center text-ink-500">
                    {text('No devices registered yet.', 'এখনো কোনো ডিভাইস নিবন্ধিত হয়নি।')}
                  </TableCell>
                </TableRow>
              ) : (
                devices.map((dev) => {
                  const badge = deviceBadgeProps(dev.status);
                  return (
                    <TableRow key={dev.id} data-offline-device-row={dev.id}>
                      <TableCell>
                        <div className="font-medium text-ink">
                          {dev.name}
                          {dev.isThisDevice && (
                            <span className="ml-1.5 text-[11px] font-normal text-teal-700">
                              ({text('This device', 'এই ডিভাইস')})
                            </span>
                          )}
                        </div>
                        <p data-table-helper="">
                          {dev.platform} · {text('By', 'দ্বারা')} {dev.registeredByName}
                        </p>
                      </TableCell>
                      <TableCell>
                        <Badge variant={badge.variant} className={badge.className}>
                          {dev.status}
                        </Badge>
                        {dev.revokeReason && <p data-table-helper="">{dev.revokeReason}</p>}
                      </TableCell>
                      <TableCell>
                        <div>{dev.deviceCode || '—'}</div>
                        <p data-table-helper="">
                          {dev.storedSnapshotBytes !== null ? formatBytes(dev.storedSnapshotBytes) : text('No snapshot', 'স্ন্যাপশট নেই')}
                        </p>
                      </TableCell>
                      <TableCell>
                        <div>{formatTs(dev.lastSeenAt || dev.registeredAt)}</div>
                        <p data-table-helper="">{dev.approvedByName ? `${text('Approved by', 'অনুমোদন')} ${dev.approvedByName}` : '—'}</p>
                      </TableCell>
                      <TableCell data-erp-action-col="" className="sticky right-0 z-10 bg-card pr-3 text-right">
                        <div className="inline-flex flex-nowrap justify-end gap-1.5 whitespace-nowrap">
                          {canManageDevices && (dev.status === 'REGISTERED' || dev.status === 'PENDING_APPROVAL') && !status?.activeDeviceId && (
                            <Button
                              type="button"
                              size="sm"
                              disabled={busy === `approve:${dev.id}`}
                              onClick={() => void handleApprove(dev)}
                            >
                              {text('Approve', 'অনুমোদন')}
                            </Button>
                          )}
                          {canManageDevices && (dev.status === 'REGISTERED' || dev.status === 'PENDING_APPROVAL') && status?.activeDeviceId && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setReplaceTarget(dev);
                                setReplaceForce(false);
                                setReplacePassword('');
                                setReplaceReason('');
                                setModalError(null);
                              }}
                            >
                              {text('Replace writer', 'ডিভাইস বদলান')}
                            </Button>
                          )}
                          {canManageDevices && (dev.status === 'ACTIVE' || dev.status === 'DRAINING') && (
                            <>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => void handleOpenAllowedUsers(dev)}
                              >
                                <Users className="mr-1 size-3.5" aria-hidden="true" />
                                {text('Staff', 'কর্মী')}
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  setRenameTarget(dev);
                                  setRenameValue(dev.name);
                                  setModalError(null);
                                }}
                              >
                                <Edit3 className="mr-1 size-3.5" aria-hidden="true" />
                                {text('Rename', 'নাম বদলান')}
                              </Button>
                              {dev.status === 'ACTIVE' && (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  disabled={busy === `revoke:${dev.id}`}
                                  onClick={() => void handleDrainRevoke(dev, true)}
                                >
                                  {text('Drain', 'ড্রেইন')}
                                </Button>
                              )}
                              {isOwner && (
                                <Button
                                  type="button"
                                  variant="destructive"
                                  size="sm"
                                  onClick={() => {
                                    setForceRevokeTarget(dev);
                                    setForceRevokePassword('');
                                    setForceRevokeReason('');
                                    setModalError(null);
                                  }}
                                >
                                  {text('Force revoke', 'জোরপূর্বক বাতিল')}
                                </Button>
                              )}
                            </>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </div>
      </section>

      {/* Local IndexedDB Outbox & Quick Offline Sale Queue */}
      {thisDevice && (thisDevice.status === 'ACTIVE' || thisDevice.status === 'DRAINING' || outbox.length > 0) && (
        <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-card" data-offline-outbox="">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-ink">{text('Browser IndexedDB Outbox Queue', 'ব্রাউজার অফলাইন কিউ')}</h3>
              <p className="text-xs text-ink-500">
                {text(
                  'Operations queued here persist across reloads and replay atomically through the server accounting engine.',
                  'এখানে কিউ করা বিক্রি রিলোডের পরও থাকে এবং সিঙ্কের সময় সার্ভারের মূল হিসাব ইঞ্জিনে যুক্ত হয়।',
                )}
              </p>
            </div>
            {syncedOutboxCount > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={async () => {
                  await pruneSyncedOutboxOperations(tenantId);
                  await loadAll();
                }}
              >
                <Trash2 className="mr-1.5 size-3.5" aria-hidden="true" />
                {text('Clear synced', 'সিঙ্ক হওয়া মুছুন')} ({syncedOutboxCount})
              </Button>
            )}
          </div>

          {thisDevice.status === 'ACTIVE' && canSyncPush && canCreateSale && cachedSnapshot && cachedSnapshot.products.length > 0 && (
            <div className="grid gap-2.5 rounded-lg border border-border bg-ink-50/40 p-3 sm:grid-cols-2 lg:grid-cols-6">
              {(() => {
                const q = quickProductSearch.trim().toLowerCase();
                const filteredProducts = cachedSnapshot.products
                  .filter((p) => {
                    if (!q) return true;
                    return (
                      p.name.toLowerCase().includes(q) ||
                      (p.nameBn ?? '').toLowerCase().includes(q) ||
                      (p.sku ?? '').toLowerCase().includes(q) ||
                      (p.barcode ?? '').toLowerCase().includes(q)
                    );
                  })
                  .slice(0, 20);
                return (
                  <div ref={productComboRef} className="relative lg:col-span-2">
                    <label className="block space-y-1 text-xs font-medium text-ink-700">
                      <span>{text('Cached product', 'পণ্য')}</span>
                      <Input
                        role="combobox"
                        aria-label={text('Search cached product', 'পণ্য খুঁজুন')}
                        aria-expanded={quickProductOpen}
                        aria-controls="offline-cached-product-list"
                        value={
                          quickProductOpen
                            ? quickProductSearch
                            : (() => {
                                const sel = cachedSnapshot.products.find((p) => p.id === quickProductId);
                                return sel
                                  ? `${sel.name} (৳${(sel.unitPriceMinor / 100).toFixed(0)} · stk ${(sel.stockQtyMilli / 1000).toFixed(0)})`
                                  : quickProductSearch;
                              })()
                        }
                        placeholder={text('Search product by name, Bangla or SKU…', 'নাম বা SKU দিয়ে পণ্য খুঁজুন…')}
                        onFocus={() => {
                          setQuickProductSearch('');
                          setQuickProductHighlight(0);
                          setQuickProductOpen(true);
                        }}
                        onChange={(e) => {
                          setQuickProductSearch(e.target.value);
                          setQuickProductHighlight(0);
                          setQuickProductOpen(true);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault();
                            setQuickProductOpen(false);
                          } else if (e.key === 'ArrowDown') {
                            e.preventDefault();
                            setQuickProductOpen(true);
                            setQuickProductHighlight((idx) =>
                              filteredProducts.length > 0 ? (idx + 1) % filteredProducts.length : 0,
                            );
                          } else if (e.key === 'ArrowUp') {
                            e.preventDefault();
                            setQuickProductOpen(true);
                            setQuickProductHighlight((idx) =>
                              filteredProducts.length > 0
                                ? (idx - 1 + filteredProducts.length) % filteredProducts.length
                                : 0,
                            );
                          } else if (e.key === 'Enter' && quickProductOpen && filteredProducts.length > 0) {
                            e.preventDefault();
                            const picked = filteredProducts[Math.min(quickProductHighlight, filteredProducts.length - 1)];
                            if (picked) {
                              setQuickProductId(picked.id);
                              setQuickProductSearch('');
                              setQuickProductOpen(false);
                            }
                          }
                        }}
                      />
                    </label>
                    {quickProductOpen && (
                      <ul
                        id="offline-cached-product-list"
                        role="listbox"
                        className="absolute z-30 mt-1 max-h-48 w-full overflow-y-auto rounded-lg border border-border bg-card p-1 shadow-lg"
                      >
                        {filteredProducts.length === 0 ? (
                          <li className="px-2.5 py-2 text-xs text-ink-500">
                            {text('No matching cached products.', 'কোনো পণ্য পাওয়া যায়নি।')}
                          </li>
                        ) : (
                          filteredProducts.map((p, idx) => (
                            <li key={p.id} role="option" aria-selected={p.id === quickProductId}>
                              <button
                                type="button"
                                className={`flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-ink-50 ${
                                  idx === quickProductHighlight
                                    ? 'bg-teal-50 font-medium text-teal-800'
                                    : p.id === quickProductId
                                      ? 'bg-ink-50 font-medium text-ink'
                                      : 'text-ink'
                                }`}
                                onClick={() => {
                                  setQuickProductId(p.id);
                                  setQuickProductSearch('');
                                  setQuickProductOpen(false);
                                }}
                              >
                                <span className="truncate">{p.name}</span>
                                <span className="ml-2 shrink-0 text-[11px] text-ink-500">
                                  ৳{(p.unitPriceMinor / 100).toFixed(0)} · stk {(p.stockQtyMilli / 1000).toFixed(0)}
                                </span>
                              </button>
                            </li>
                          ))
                        )}
                      </ul>
                    )}
                  </div>
                );
              })()}
              <div>
                <AppSelect
                  label={text('Customer', 'ক্রেতা')}
                  value={quickCustomerId}
                  onChange={setQuickCustomerId}
                  options={cachedSnapshot.customers.map((c) => ({ value: c.id, label: c.name }))}
                />
              </div>
              <label className="block space-y-1 text-xs font-medium text-ink-700">
                <span>{text('Qty', 'পরিমাণ')}</span>
                <Input
                  aria-label={text('Offline sale quantity', 'অফলাইন বিক্রির পরিমাণ')}
                  type="number"
                  min="1"
                  step="1"
                  value={quickQty}
                  onChange={(e) => setQuickQty(e.target.value)}
                />
              </label>
              <div>
                <AppSelect
                  label={text('Payment', 'পেমেন্ট')}
                  value={quickPayMode}
                  onChange={(v) => setQuickPayMode(v as 'PAID' | 'DUE')}
                  options={[
                    { value: 'PAID', label: text('Paid now', 'নগদ পরিশোধ') },
                    { value: 'DUE', label: text('Credit (Due)', 'বাকি') },
                  ]}
                />
              </div>
              <div className="flex items-end">
                <Button
                  type="button"
                  size="sm"
                  className="w-full"
                  disabled={busy === 'queue-sale'}
                  onClick={() => void handleQueueOfflineSale()}
                >
                  <Plus className="mr-1 size-3.5" aria-hidden="true" />
                  {text('Queue sale', 'কিউ করুন')}
                </Button>
              </div>
            </div>
          )}

          <div className="overflow-x-auto rounded-lg border border-border">
            <Table data-erp-table="">
              <TableHeader>
                <TableRow>
                  <TableHead>{text('Seq / Document', 'ক্রম / নম্বর')}</TableHead>
                  <TableHead>{text('Type', 'ধরন')}</TableHead>
                  <TableHead>{text('Business Date', 'তারিখ')}</TableHead>
                  <TableHead>{text('Status', 'অবস্থা')}</TableHead>
                  <TableHead>{text('Server Result', 'সার্ভার ফলাফল')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {outbox.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={5} className="py-5 text-center text-ink-500">
                      {text('No operations in local IndexedDB queue.', 'স্থানীয় কিউতে কোনো লেনদেন নেই।')}
                    </TableCell>
                  </TableRow>
                ) : (
                  outbox.map((item) => (
                    <TableRow key={item.operationId} data-outbox-row={item.operationId}>
                      <TableCell>
                        <div className="font-medium text-ink">
                          #{item.localSeq} · {item.documentNumber || item.operationId.slice(0, 10)}
                        </div>
                        <p data-table-helper="">{item.operationId}</p>
                      </TableCell>
                      <TableCell>{item.type}</TableCell>
                      <TableCell>{item.context.businessDate}</TableCell>
                      <TableCell>
                        <Badge
                          variant={item.status === 'CONFLICT' ? 'destructive' : 'outline'}
                          className={
                            item.status === 'SYNCED'
                              ? 'border-teal-300 bg-teal-50 text-teal-800'
                              : item.status === 'PENDING'
                                ? 'border-amber-300 bg-amber-50 text-amber-800'
                                : ''
                          }
                        >
                          {item.status}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        {item.lastDocumentNumber ? (
                          <span className="inline-flex items-center gap-1 text-teal-700">
                            <CheckCircle2 className="size-3.5" aria-hidden="true" />
                            {item.lastDocumentNumber}
                          </span>
                        ) : item.lastReasonCode ? (
                          <span className="text-rose-700">
                            {item.lastReasonCode}: {item.lastMessage}
                          </span>
                        ) : (
                          <span className="text-ink-500">{text('Awaiting sync', 'সিঙ্কের অপেক্ষায়')}</span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </section>
      )}

      {/* Server Sync Conflicts Workbench */}
      <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-card" data-sync-conflicts-workbench="">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-ink">{text('Sync Conflict Resolution Workbench', 'সিঙ্ক সমস্যা সমাধান')}</h3>
            <p className="text-xs text-ink-500">
              {text(
                'Stock shortages, locked periods, cash session rules, or quarantined pushes never silently overwrite balances — review and resolve each item explicitly.',
                'স্টক কমতি, লক করা হিসাবকাল বা কোয়ারেন্টিন লেনদেন কখনো গোপনে ব্যালেন্স বদলায় না — প্রতিটি সমস্যা যাচাই করে সমাধান করুন।',
              )}
            </p>
          </div>
          <div className="w-44">
            <AppSelect
              label={text('Conflict status', 'সমস্যার অবস্থা')}
              value={conflictFilter}
              onChange={(v) => setConflictFilter(v as 'ALL' | SyncConflictStatus)}
              options={[
                { value: 'OPEN', label: text('Open', 'অমীমাংসিত') },
                { value: 'RESOLVED', label: text('Resolved', 'সমাধানকৃত') },
                { value: 'DISCARDED', label: text('Discarded', 'বাতিল') },
                { value: 'ALL', label: text('All', 'সব') },
              ]}
            />
          </div>
        </div>

        <div className="overflow-x-auto rounded-lg border border-border">
          <Table data-erp-table="">
            <TableHeader>
              <TableRow>
                <TableHead>{text('Operation / Device', 'লেনদেন / ডিভাইস')}</TableHead>
                <TableHead>{text('Reason', 'কারণ')}</TableHead>
                <TableHead>{text('Status', 'অবস্থা')}</TableHead>
                <TableHead className="text-right">{text('Resolution', 'সমাধান')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {conflicts.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={4} className="py-6 text-center text-ink-500">
                    {text('No sync conflicts in this filter.', 'এই ফিল্টারে কোনো সিঙ্ক সমস্যা নেই।')}
                  </TableCell>
                </TableRow>
              ) : (
                conflicts.map((c) => {
                  const badge = conflictBadgeProps(c.status);
                  const canRetry =
                    c.status === 'OPEN' &&
                    canResolveConflicts &&
                    (c.reasonCode !== 'DEVICE_QUARANTINED' || canManageDevices);
                  return (
                    <TableRow key={c.id} data-sync-conflict-row={c.id}>
                      <TableCell>
                        <div className="font-medium text-ink">
                          {c.documentNumber || c.opType} · {c.deviceName}
                        </div>
                        <p data-table-helper="">
                          {c.businessDate} · {c.recordedByName} · {text('Attempts', 'চেষ্টা')}: {c.attempts}
                        </p>
                      </TableCell>
                      <TableCell>
                        <div className="font-medium text-rose-800">{c.reasonCode}</div>
                        <p data-table-helper="">{c.reasonMessage}</p>
                      </TableCell>
                      <TableCell>
                        <Badge variant={badge.variant} className={badge.className}>
                          {c.status}
                        </Badge>
                        {c.resolvedDocumentNumber && (
                          <p data-table-helper="">
                            {text('Posted', 'পোস্ট')}: {c.resolvedDocumentNumber}
                          </p>
                        )}
                        {c.resolutionReason && c.status === 'DISCARDED' && (
                          <p data-table-helper="">{c.resolutionReason}</p>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex flex-wrap justify-end gap-1.5">
                          <Button type="button" variant="outline" size="sm" onClick={() => setInspectConflict(c)}>
                            {text('Inspect', 'দেখুন')}
                          </Button>
                          {canRetry && c.suggestedActions.includes('RETRY_AS_IS') && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={busy === `resolve:${c.id}`}
                              onClick={() => void handleRetryAsIs(c)}
                            >
                              {text('Retry as-is', 'আবার চেষ্টা')}
                            </Button>
                          )}
                          {canRetry && c.suggestedActions.includes('RETRY_WITH_PATCH') && (
                            <Button
                              type="button"
                              size="sm"
                              onClick={() => openPatchDialog(c)}
                            >
                              {text('Patch & retry', 'সংশোধন ও চেষ্টা')}
                            </Button>
                          )}
                          {c.status === 'OPEN' && canResolveConflicts && c.suggestedActions.includes('DISCARD') && (
                            <Button
                              type="button"
                              variant="destructive"
                              size="sm"
                              onClick={() => {
                                setDiscardTarget(c);
                                setDiscardReason('');
                                setModalError(null);
                              }}
                            >
                              {text('Discard', 'বাতিল')}
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </div>
      </section>

      {/* Rename Device Dialog */}
      <Dialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRenameTarget(null);
            setModalError(null);
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{text('Rename offline device', 'ডিভাইসের নাম পরিবর্তন')}</DialogTitle>
            <DialogDescription>{text('Update the display label for this offline device.', 'এই ডিভাইসের প্রদর্শিত নাম আপডেট করুন।')}</DialogDescription>
          </DialogHeader>
          <label className="block space-y-1 text-xs font-medium text-ink-700">
            <span>{text('Device name', 'ডিভাইসের নাম')}</span>
            <Input value={renameValue} onChange={(e) => setRenameValue(e.target.value)} />
          </label>
          {modalError && (
            <p role="alert" className="text-xs text-rose-700">
              {modalError}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setRenameTarget(null);
                setModalError(null);
              }}
            >
              {text('Cancel', 'বাতিল')}
            </Button>
            <Button type="button" disabled={busy === 'rename' || renameValue.trim().length < 2} onClick={() => void handleRenameSubmit()}>
              {text('Save name', 'সংরক্ষণ করুন')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Allowed Offline Staff Dialog */}
      <Dialog
        open={usersTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setUsersTarget(null);
            setModalError(null);
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{text('Allowed offline staff', 'অনুমোদিত অফলাইন কর্মী')}</DialogTitle>
            <DialogDescription>
              {text(
                'Select which staff members may record offline sales on this device.',
                'এই ডিভাইসে কোন কোন কর্মী অফলাইনে বিক্রি করতে পারবেন তা বাছাই করুন।',
              )}
            </DialogDescription>
          </DialogHeader>
          {usersData ? (
            <div className="max-h-64 space-y-2 overflow-y-auto py-1">
              {usersData.candidates.map((cand) => {
                const checked = selectedUserIds.includes(cand.userId);
                return (
                  <label
                    key={cand.userId}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-[13px]"
                  >
                    <span>
                      <span className="font-medium text-ink">{cand.displayName}</span>
                      <span className="ml-1.5 text-xs text-ink-500">({cand.roleName})</span>
                    </span>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        setSelectedUserIds((prev) =>
                          e.target.checked ? [...prev, cand.userId] : prev.filter((id) => id !== cand.userId),
                        )
                      }
                    />
                  </label>
                );
              })}
            </div>
          ) : (
            <p className="py-4 text-xs text-ink-500">{text('Loading staff list…', 'কর্মী তালিকা লোড হচ্ছে…')}</p>
          )}
          {modalError && (
            <p role="alert" className="text-xs text-rose-700">
              {modalError}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setUsersTarget(null);
                setModalError(null);
              }}
            >
              {text('Cancel', 'বাতিল')}
            </Button>
            <Button type="button" disabled={busy === 'save-users' || !usersData} onClick={() => void handleSaveAllowedUsers()}>
              {text('Save staff list', 'সংরক্ষণ করুন')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Replace Writer Dialog */}
      <Dialog
        open={replaceTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setReplaceTarget(null);
            setReplaceForce(false);
            setReplacePassword('');
            setReplaceReason('');
            setModalError(null);
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{text('Replace active offline writer?', 'সক্রিয় অফলাইন ডিভাইস বদলাবেন?')}</DialogTitle>
            <DialogDescription>
              {text(
                'Cleanly switch offline selling to this device, or force-revoke the previous device if lost/stolen.',
                'নতুন ডিভাইসে অফলাইন বিক্রি সরিয়ে নিন। আগের ডিভাইস হারিয়ে গেলে জোরপূর্বক বাতিল করুন।',
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-xs">
            <label className="flex items-center gap-2 text-[13px] text-ink">
              <input
                type="checkbox"
                checked={replaceForce}
                disabled={!isOwner}
                onChange={(e) => {
                  setReplaceForce(e.target.checked);
                  if (!e.target.checked) setReplacePassword('');
                }}
              />
              <span>{text('Force-revoke previous device immediately (Owner password required)', 'আগের ডিভাইস জোরপূর্বক বাতিল করুন (মালিকের পাসওয়ার্ড লাগবে)')}</span>
            </label>
            {replaceForce && (
              <label className="block space-y-1 font-medium text-ink-700">
                <span>{text('Owner password', 'মালিকের পাসওয়ার্ড')}</span>
                <Input type="password" value={replacePassword} onChange={(e) => setReplacePassword(e.target.value)} />
              </label>
            )}
            <label className="block space-y-1 font-medium text-ink-700">
              <span>
                {replaceForce
                  ? text('Reason (required, min 3 chars)', 'কারণ (আবশ্যক, কমপক্ষে ৩ অক্ষর)')
                  : text('Reason (optional)', 'কারণ (ঐচ্ছিক)')}
              </span>
              <Input value={replaceReason} onChange={(e) => setReplaceReason(e.target.value)} placeholder="Upgraded counter terminal" />
            </label>
            {modalError && (
              <p role="alert" className="text-xs text-rose-700">
                {modalError}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setReplaceTarget(null);
                setReplaceForce(false);
                setReplacePassword('');
                setReplaceReason('');
                setModalError(null);
              }}
            >
              {text('Cancel', 'বাতিল')}
            </Button>
            <Button
              type="button"
              disabled={
                busy === 'replace-writer' ||
                (replaceForce && (!replacePassword || replaceReason.trim().length < 3))
              }
              onClick={() => void handleReplaceWriterSubmit()}
            >
              {text('Confirm switch', 'নিশ্চিত করুন')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Owner Force-Revoke Dialog */}
      <Dialog
        open={forceRevokeTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setForceRevokeTarget(null);
            setForceRevokePassword('');
            setForceRevokeReason('');
            setModalError(null);
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-rose-700">
              <ShieldAlert className="size-4" aria-hidden="true" />
              {text('Force-revoke offline device?', 'ডিভাইস জোরপূর্বক বাতিল করবেন?')}
            </DialogTitle>
            <DialogDescription>
              {text(
                'Use only if the device is lost, damaged, or unavailable. Any late operations pushed from it will be quarantined for Owner review.',
                'ডিভাইস হারিয়ে গেলে বা নষ্ট হলে এটি ব্যবহার করুন। এর পরে পাঠানো যেকোনো লেনদেন কোয়ারেন্টিনে যাবে।',
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-xs">
            <label className="block space-y-1 font-medium text-ink-700">
              <span>{text('Reason', 'কারণ')}</span>
              <Input
                aria-label={text('Force revoke reason', 'বাতিলের কারণ')}
                value={forceRevokeReason}
                onChange={(e) => setForceRevokeReason(e.target.value)}
                placeholder="Lost counter laptop"
              />
            </label>
            <label className="block space-y-1 font-medium text-ink-700">
              <span>{text('Owner password (step-up confirmation)', 'মালিকের পাসওয়ার্ড')}</span>
              <Input
                aria-label={text('Owner password', 'মালিকের পাসওয়ার্ড')}
                type="password"
                value={forceRevokePassword}
                onChange={(e) => setForceRevokePassword(e.target.value)}
              />
            </label>
            {modalError && (
              <p role="alert" className="text-xs text-rose-700">
                {modalError}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setForceRevokeTarget(null);
                setForceRevokePassword('');
                setForceRevokeReason('');
                setModalError(null);
              }}
            >
              {text('Cancel', 'বাতিল')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busy === 'force-revoke' || !forceRevokePassword || forceRevokeReason.trim().length < 3}
              onClick={() => void handleForceRevokeSubmit()}
            >
              {text('Force revoke device', 'জোরপূর্বক বাতিল করুন')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Conflict Inspect Dialog */}
      <Dialog open={inspectConflict !== null} onOpenChange={(open) => !open && setInspectConflict(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{inspectConflict?.reasonCode} · {inspectConflict?.documentNumber || inspectConflict?.opType}</DialogTitle>
            <DialogDescription>{inspectConflict?.reasonMessage}</DialogDescription>
          </DialogHeader>
          {inspectConflict && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <p className="mb-1 text-xs font-medium text-ink-700">{text('Offline payload', 'অফলাইন ডেটা')}</p>
                <pre className="max-h-60 overflow-auto rounded-lg border border-border bg-ink-50/60 p-2.5 text-[11px] text-ink-700">
                  {JSON.stringify(inspectConflict.payload, null, 2)}
                </pre>
              </div>
              <div>
                <p className="mb-1 text-xs font-medium text-ink-700">{text('Live server state', 'সার্ভারের বর্তমান অবস্থা')}</p>
                <pre className="max-h-60 overflow-auto rounded-lg border border-border bg-ink-50/60 p-2.5 text-[11px] text-ink-700">
                  {JSON.stringify(inspectConflict.serverState ?? {}, null, 2)}
                </pre>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setInspectConflict(null)}>{text('Close', 'বন্ধ')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Patch & Retry Conflict Dialog */}
      <Dialog open={patchTarget !== null} onOpenChange={(open) => !open && setPatchTarget(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{text('Patch & retry conflict', 'সংশোধন করে পুনরায় চেষ্টা')}</DialogTitle>
            <DialogDescription>
              {patchTarget?.reasonCode}: {patchTarget?.reasonMessage}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-xs">
            <label className="block space-y-1 font-medium text-ink-700">
              <span>{text('Editable JSON patch', 'সংশোধনী JSON')}</span>
              <textarea
                aria-label={text('Conflict patch JSON', 'সমস্যা সংশোধনী JSON')}
                rows={10}
                value={patchJsonText}
                onChange={(e) => setPatchJsonText(e.target.value)}
                className="w-full rounded-md border border-input bg-card p-2.5 text-xs text-ink outline-none focus-visible:border-teal-600 focus-visible:ring-2 focus-visible:ring-teal-500/20"
              />
            </label>
            <label className="block space-y-1 font-medium text-ink-700">
              <span>{text('Resolution note', 'সমাধানের নোট')}</span>
              <Input
                value={patchReason}
                onChange={(e) => setPatchReason(e.target.value)}
                placeholder="Adjusted quantity to match remaining stock"
              />
            </label>
            {patchError && (
              <p role="alert" className="text-xs text-rose-700">
                {patchError}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setPatchTarget(null)}>{text('Cancel', 'বাতিল')}</Button>
            <Button
              type="button"
              disabled={!patchTarget || busy === `patch:${patchTarget.id}`}
              onClick={() => void handlePatchSubmit()}
            >
              {text('Apply patch & post', 'সংশোধন ও পোস্ট করুন')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Discard Conflict Dialog */}
      <Dialog
        open={discardTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDiscardTarget(null);
            setDiscardReason('');
            setModalError(null);
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{text('Discard sync conflict?', 'সিঙ্ক সমস্যা বাতিল করবেন?')}</DialogTitle>
            <DialogDescription>
              {text(
                'Discarding marks this offline operation permanently unposted with an audit trail. Provide a clear reason.',
                'বাতিল করলে এই অফলাইন লেনদেন আর পোস্ট হবে না এবং অডিট লগে কারণ সংরক্ষিত থাকবে।',
              )}
            </DialogDescription>
          </DialogHeader>
          <label className="block space-y-1 text-xs font-medium text-ink-700">
            <span>{text('Discard reason', 'বাতিলের কারণ')}</span>
            <Input
              aria-label={text('Discard reason', 'বাতিলের কারণ')}
              value={discardReason}
              onChange={(e) => setDiscardReason(e.target.value)}
              placeholder="Customer cancelled order before delivery"
            />
          </label>
          {modalError && (
            <p role="alert" className="text-xs text-rose-700">
              {modalError}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setDiscardTarget(null);
                setDiscardReason('');
                setModalError(null);
              }}
            >
              {text('Cancel', 'বাতিল')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={!discardTarget || discardReason.trim().length < 3 || busy === `discard:${discardTarget.id}`}
              onClick={() => void handleDiscardSubmit()}
            >
              {text('Discard conflict', 'বাতিল করুন')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
