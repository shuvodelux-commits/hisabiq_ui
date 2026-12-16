import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowDownToLine,
  CheckCircle2,
  ExternalLink,
  FileText,
  FileUp,
  Landmark,
  Link2,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { AppSelect } from '../components/AppSelect';
import { Button } from '../components/Button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/Dialog';
import { FormSelect } from '../components/FormSelect';
import { Input } from '../components/Input';
import { PageHeader } from '../components/PageHeader';
import { StatusBadge, type StatusTone } from '../components/StatusBadge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/Table';
import { MotionTabIndicator, MotionTabList } from '../motion/MotionTabList';
import { useUiCopy } from '../i18n/useUiCopy';
import { businessToday } from '../utils/dateRange';
import { ApiError } from './errors.ts';
import { generateOperationId } from './operation.ts';
import { useSession } from './SessionProvider.tsx';
import { readMoneyAccounts, type ServerMoneyAccount } from './accounts.ts';
import { formatMinorBdt } from './money-writes.ts';
import {
  buildReconciliationExportCsv,
  canManageReconciliation,
  canReopenCompletedReconciliation,
  canViewReconciliations,
  completeReconciliation,
  confirmReconciliationStatement,
  downloadReconciliationStatementFile,
  encodeBytesToBase64,
  filterEligibleReconciliationAccounts,
  formatSignedMinorInput,
  getReconciliationWorkspace,
  listReconciliations,
  parseSignedTakaToMinor,
  removeReconciliationMatch,
  reopenReconciliation,
  resolveReconciliationSourceRoute,
  saveReconciliationMatch,
  startReconciliation,
  uploadReconciliationStatement,
  type ServerReconciliationLedgerRow,
  type ServerReconciliationList,
  type ServerReconciliationListRow,
  type ServerReconciliationMatchState,
  type ServerReconciliationStatementRow,
  type ServerReconciliationStatus,
  type ServerReconciliationWorkspace,
  type ServerStatementLineDraft,
  type ServerStatementPreview,
} from './reconciliation.ts';

type ReconTab = 'reconcile' | 'history';
type StmtFilter = 'ALL' | 'MATCHED' | 'NEEDS_REVIEW' | 'STATEMENT_ONLY' | 'IGNORED';
type LedgerFilter = 'ALL' | 'UNHANDLED' | 'MATCHED' | 'OUTSTANDING' | 'LEDGER_ONLY';

interface EditablePreviewLine {
  lineNo: number;
  businessDate: string;
  description: string;
  reference: string;
  amountText: string;
  balanceMinor: number | null;
  editedByUser: boolean;
}

const EMPTY_PERMS: readonly string[] = [];
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function errMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError && err.message) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function isVersionConflict(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.code === 'VERSION_CONFLICT';
}

function matchTone(state: ServerReconciliationMatchState | null): StatusTone {
  switch (state) {
    case 'AUTO_MATCHED':
    case 'MANUAL_MATCHED':
      return 'success';
    case 'OUTSTANDING':
      return 'info';
    case 'STATEMENT_ONLY':
    case 'LEDGER_ONLY':
      return 'warning';
    case 'IGNORED':
      return 'neutral';
    default:
      return 'danger';
  }
}

function matchLabel(state: ServerReconciliationMatchState | null, text: (en: string, bn: string) => string): string {
  switch (state) {
    case 'AUTO_MATCHED':
      return text('Auto matched', 'স্বয়ংক্রিয় মিল');
    case 'MANUAL_MATCHED':
      return text('Manual matched', 'হাতে মিলানো');
    case 'OUTSTANDING':
      return text('Outstanding', 'অপেক্ষমাণ (ইন-ট্রানজিট)');
    case 'STATEMENT_ONLY':
      return text('Statement only', 'শুধু স্টেটমেন্টে');
    case 'LEDGER_ONLY':
      return text('Ledger only', 'শুধু লেজারে');
    case 'IGNORED':
      return text('Ignored', 'বাদ দেওয়া');
    default:
      return text('Needs review', 'যাচাই বাকি');
  }
}

function defaultMonthRange(): { fromDate: string; toDate: string } {
  const today = businessToday();
  return {
    fromDate: `${today.slice(0, 8)}01`,
    toDate: today,
  };
}

function toEditableLine(line: ServerStatementLineDraft): EditablePreviewLine {
  return {
    lineNo: line.lineNo,
    businessDate: line.businessDate,
    description: line.description,
    reference: line.reference ?? '',
    amountText: formatSignedMinorInput(line.amountMinor),
    balanceMinor: line.balanceMinor,
    editedByUser: line.editedByUser,
  };
}

export function ConnectedReconciliationWorkspace() {
  const { snapshot } = useSession();
  const { text } = useUiCopy();
  const textRef = useRef(text);
  textRef.current = text;
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const searchParamsRef = useRef(searchParams);
  searchParamsRef.current = searchParams;
  const setSearchParamsRef = useRef(setSearchParams);
  setSearchParamsRef.current = setSearchParams;

  const isAuth = snapshot.status === 'authenticated';
  const identityKey = isAuth ? `${snapshot.tenantId}:${snapshot.userId}:${snapshot.epoch}` : '';
  const permissions = isAuth ? snapshot.permissions : EMPTY_PERMS;
  const permSet = useMemo(() => new Set(permissions), [permissions]);
  const tokenRef = useRef(isAuth ? snapshot.accessToken : '');
  tokenRef.current = isAuth ? snapshot.accessToken : '';

  const canView = canViewReconciliations(permSet);
  const canManage = canManageReconciliation(permSet);
  const canReopen = canReopenCompletedReconciliation(permSet);

  const [tab, setTab] = useState<ReconTab>('reconcile');
  const [showRowsMobile, setShowRowsMobile] = useState(false);

  // Reference accounts & history list
  const [accounts, setAccounts] = useState<ServerMoneyAccount[]>([]);
  const [historyList, setHistoryList] = useState<ServerReconciliationList>({
    rows: [],
    page: { nextCursor: null, hasMore: false },
  });
  const [loadingBoot, setLoadingBoot] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);

  // History filters
  const [historyAccountId, setHistoryAccountId] = useState('');
  const [historyStatus, setHistoryStatus] = useState<'ALL' | ServerReconciliationStatus>('ALL');
  const [historySearch, setHistorySearch] = useState('');
  const [historyFromDate, setHistoryFromDate] = useState('');
  const [historyToDate, setHistoryToDate] = useState('');
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingMoreHistory, setLoadingMoreHistory] = useState(false);

  // Active workspace state
  const [workspace, setWorkspace] = useState<ServerReconciliationWorkspace | null>(null);
  const [loadingWorkspace, setLoadingWorkspace] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [selectedStmtId, setSelectedStmtId] = useState('');
  const [stmtQuery, setStmtQuery] = useState('');
  const [stmtFilter, setStmtFilter] = useState<StmtFilter>('ALL');
  const [ledgerQuery, setLedgerQuery] = useState('');
  const [ledgerFilter, setLedgerFilter] = useState<LedgerFilter>('ALL');
  const [busyAction, setBusyAction] = useState(false);
  const [downloadingFileId, setDownloadingFileId] = useState<string | null>(null);

  // Start dialog
  const [startOpen, setStartOpen] = useState(false);
  const [startAccountId, setStartAccountId] = useState('');
  const [startFromDate, setStartFromDate] = useState(() => defaultMonthRange().fromDate);
  const [startToDate, setStartToDate] = useState(() => defaultMonthRange().toDate);
  const [startError, setStartError] = useState<string | null>(null);
  const [startBusy, setStartBusy] = useState(false);
  const startOpRef = useRef(generateOperationId());

  // Upload & review statement dialog
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ServerStatementPreview | null>(null);
  const [previewOpeningText, setPreviewOpeningText] = useState('');
  const [previewClosingText, setPreviewClosingText] = useState('');
  const [editableLines, setEditableLines] = useState<EditablePreviewLine[]>([]);
  const confirmOpRef = useRef(generateOperationId());
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Complete dialog
  const [completeOpen, setCompleteOpen] = useState(false);
  const [completeClosingText, setCompleteClosingText] = useState('');
  const [completeNote, setCompleteNote] = useState('');
  const [completeError, setCompleteError] = useState<string | null>(null);
  const [completeBusy, setCompleteBusy] = useState(false);
  const completeOpRef = useRef(generateOperationId());

  // Reopen dialog (supports active workspace OR any row from History)
  const [reopenTarget, setReopenTarget] = useState<{ id: string; number: string; version: number } | null>(null);
  const [reopenReason, setReopenReason] = useState('');
  const [reopenError, setReopenError] = useState<string | null>(null);
  const [reopenBusy, setReopenBusy] = useState(false);
  const reopenOpRef = useRef(generateOperationId());

  const activeIdentityRef = useRef(identityKey);
  activeIdentityRef.current = identityKey;
  const permSetRef = useRef(permSet);
  permSetRef.current = permSet;
  const [bootRetrySeq, setBootRetrySeq] = useState(0);
  const bootDoneRef = useRef(false);
  const lastSyncedUrlIdRef = useRef<string | null>(null);
  const workspaceAbortRef = useRef<AbortController | null>(null);
  const workspaceReqSeqRef = useRef(0);
  const historyAbortRef = useRef<AbortController | null>(null);
  const historyReqSeqRef = useRef(0);
  const inFlightMutationsRef = useRef<Set<AbortController>>(new Set());

  const beginMutationController = useCallback(() => {
    const controller = new AbortController();
    inFlightMutationsRef.current.add(controller);
    return {
      controller,
      release: () => {
        inFlightMutationsRef.current.delete(controller);
      },
    };
  }, []);

  const eligibleAccounts = useMemo(
    () => filterEligibleReconciliationAccounts(accounts, permSet),
    [accounts, permSet],
  );
  const startEligibleAccounts = useMemo(
    () => eligibleAccounts.filter((a) => a.status === 'ACTIVE'),
    [eligibleAccounts],
  );
  const eligibleAccountsRef = useRef(eligibleAccounts);
  eligibleAccountsRef.current = eligibleAccounts;
  const startEligibleAccountsRef = useRef(startEligibleAccounts);
  startEligibleAccountsRef.current = startEligibleAccounts;

  // Cancel all pending requests on unmount
  useEffect(() => {
    const mutations = inFlightMutationsRef.current;
    return () => {
      workspaceAbortRef.current?.abort();
      historyAbortRef.current?.abort();
      for (const c of mutations) c.abort();
      mutations.clear();
    };
  }, []);

  // Reset UI & cancel all in-flight operations on principal/tenant/epoch change ONLY
  useEffect(() => {
    workspaceAbortRef.current?.abort();
    historyAbortRef.current?.abort();
    for (const c of inFlightMutationsRef.current) c.abort();
    inFlightMutationsRef.current.clear();
    workspaceReqSeqRef.current += 1;
    historyReqSeqRef.current += 1;
    bootDoneRef.current = false;
    lastSyncedUrlIdRef.current = null;
    setTab('reconcile');
    setShowRowsMobile(false);
    setWorkspace(null);
    setSelectedStmtId('');
    setWorkspaceError(null);
    setBootError(null);
    setLoadingBoot(false);
    setLoadingWorkspace(false);
    setLoadingHistory(false);
    setLoadingMoreHistory(false);
    setHistoryAccountId('');
    setHistoryStatus('ALL');
    setHistorySearch('');
    setHistoryFromDate('');
    setHistoryToDate('');
    setStmtQuery('');
    setStmtFilter('ALL');
    setLedgerQuery('');
    setLedgerFilter('ALL');
    setBusyAction(false);
    setDownloadingFileId(null);
    setStartOpen(false);
    setStartError(null);
    setStartBusy(false);
    setUploadOpen(false);
    setUploadError(null);
    setUploadBusy(false);
    setConfirmBusy(false);
    setPreview(null);
    setPreviewOpeningText('');
    setPreviewClosingText('');
    setEditableLines([]);
    setCompleteOpen(false);
    setCompleteError(null);
    setCompleteBusy(false);
    setReopenTarget(null);
    setReopenReason('');
    setReopenError(null);
    setReopenBusy(false);
    setHistoryList({ rows: [], page: { nextCursor: null, hasMore: false } });
    setAccounts([]);
  }, [identityKey]);

  const applyLoadedWorkspace = useCallback(
    (
      ws: ServerReconciliationWorkspace,
      options: { switchToReconcile?: boolean; syncUrl?: boolean; invalidatePendingLoad?: boolean } = {},
    ) => {
      if (options.invalidatePendingLoad !== false) {
        workspaceAbortRef.current?.abort();
        workspaceReqSeqRef.current += 1;
        setLoadingWorkspace(false);
      }
      setWorkspace(ws);
      setWorkspaceError(null);
      setSelectedStmtId((prev) =>
        ws.statementRows.some((r) => r.statementLineId === prev)
          ? prev
          : ws.statementRows[0]?.statementLineId ?? '',
      );
      if (options.switchToReconcile) {
        setTab('reconcile');
      }
      if (options.syncUrl) {
        const current = searchParamsRef.current;
        if (current.get('id') !== ws.id || current.has('account') || current.has('accountId')) {
          const next = new URLSearchParams(current);
          next.set('id', ws.id);
          next.delete('account');
          next.delete('accountId');
          searchParamsRef.current = next;
          lastSyncedUrlIdRef.current = ws.id;
          setSearchParamsRef.current(next, { replace: true });
        }
      }
    },
    [],
  );

  const loadWorkspaceById = useCallback(
    async (reconId: string, options: { switchToReconcile?: boolean; syncUrl?: boolean } = {}) => {
      const token = tokenRef.current;
      const expectedIdentity = activeIdentityRef.current;
      if (!token || !ULID_RE.test(reconId)) return null;
      workspaceAbortRef.current?.abort();
      const controller = new AbortController();
      workspaceAbortRef.current = controller;
      const reqSeq = ++workspaceReqSeqRef.current;
      setLoadingWorkspace(true);
      setWorkspaceError(null);
      try {
        const ws = await getReconciliationWorkspace(token, reconId, controller.signal);
        if (
          controller.signal.aborted ||
          activeIdentityRef.current !== expectedIdentity ||
          workspaceReqSeqRef.current !== reqSeq
        ) {
          return null;
        }
        applyLoadedWorkspace(ws, { ...options, invalidatePendingLoad: false });
        return ws;
      } catch (err) {
        if (
          controller.signal.aborted ||
          activeIdentityRef.current !== expectedIdentity ||
          workspaceReqSeqRef.current !== reqSeq
        ) {
          return null;
        }
        setWorkspaceError(errMessage(err, textRef.current('Could not load reconciliation.', 'রিকনসিলিয়েশন লোড হয়নি।')));
        return null;
      } finally {
        if (activeIdentityRef.current === expectedIdentity && workspaceReqSeqRef.current === reqSeq) {
          setLoadingWorkspace(false);
        }
      }
    },
    [applyLoadedWorkspace],
  );

  const fetchHistory = useCallback(
    async (
      overrides?: {
        accountId?: string;
        status?: 'ALL' | ServerReconciliationStatus;
        search?: string;
        fromDate?: string;
        toDate?: string;
        cursor?: string | null;
        append?: boolean;
      },
    ) => {
      const token = tokenRef.current;
      const expectedIdentity = activeIdentityRef.current;
      if (!token || !canView) return null;
      const acct = overrides?.accountId ?? historyAccountId;
      const st = overrides?.status ?? historyStatus;
      const q = overrides?.search ?? historySearch;
      const fDate = overrides?.fromDate ?? historyFromDate;
      const tDate = overrides?.toDate ?? historyToDate;
      const cursor = overrides?.cursor ?? undefined;
      const append = Boolean(overrides?.append);

      historyAbortRef.current?.abort();
      const controller = new AbortController();
      historyAbortRef.current = controller;
      const reqSeq = ++historyReqSeqRef.current;

      if (append) setLoadingMoreHistory(true);
      else setLoadingHistory(true);
      try {
        const data = await listReconciliations(
          token,
          {
            accountId: acct || undefined,
            status: st,
            search: q.trim() || undefined,
            fromDate: DATE_RE.test(fDate) ? fDate : undefined,
            toDate: DATE_RE.test(tDate) ? tDate : undefined,
            cursor: cursor || undefined,
            limit: 25,
          },
          controller.signal,
        );
        if (
          controller.signal.aborted ||
          activeIdentityRef.current !== expectedIdentity ||
          historyReqSeqRef.current !== reqSeq
        ) {
          return null;
        }
        setHistoryList((prev) =>
          append
            ? {
                rows: [...prev.rows, ...data.rows],
                page: data.page,
              }
            : data,
        );
        return data;
      } catch (err) {
        if (
          !controller.signal.aborted &&
          activeIdentityRef.current === expectedIdentity &&
          historyReqSeqRef.current === reqSeq
        ) {
          toast.error(errMessage(err, textRef.current('Could not load history.', 'ইতিহাস লোড হয়নি।')));
        }
        return null;
      } finally {
        if (activeIdentityRef.current === expectedIdentity && historyReqSeqRef.current === reqSeq) {
          setLoadingHistory(false);
          setLoadingMoreHistory(false);
        }
      }
    },
    [canView, historyAccountId, historyFromDate, historySearch, historyStatus, historyToDate],
  );

  const loadWorkspaceByIdRef = useRef(loadWorkspaceById);
  loadWorkspaceByIdRef.current = loadWorkspaceById;
  const fetchHistoryRef = useRef(fetchHistory);
  fetchHistoryRef.current = fetchHistory;

  // Initial load + deep-link resolution (?id=, ?accountId=, ?account=)
  const paramId = searchParams.get('id');
  const paramAccountId = searchParams.get('accountId');
  const paramAccountName = searchParams.get('account');
  const urlParamsRef = useRef({ paramId, paramAccountId, paramAccountName });
  urlParamsRef.current = { paramId, paramAccountId, paramAccountName };

  useEffect(() => {
    if (!isAuth || !canView || !identityKey) return;
    void bootRetrySeq;
    const controller = new AbortController();
    const expectedIdentity = identityKey;
    bootDoneRef.current = false;

    void (async () => {
      setLoadingBoot(true);
      setBootError(null);
      try {
        const acctRes = await readMoneyAccounts(tokenRef.current, { includeInactive: true }, controller.signal);
        if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
        setAccounts(acctRes.accounts);
        const eligible = filterEligibleReconciliationAccounts(acctRes.accounts, permSetRef.current);
        const activeEligible = eligible.filter((a) => a.status === 'ACTIVE');
        const {
          paramId: initialParamId,
          paramAccountId: initialParamAccountId,
          paramAccountName: initialParamAccountName,
        } = urlParamsRef.current;

        // Match deep-linked account if present
        let matchedAcctId = '';
        if (initialParamAccountId && eligible.some((a) => a.id === initialParamAccountId)) {
          matchedAcctId = initialParamAccountId;
        } else if (initialParamAccountName) {
          const norm = initialParamAccountName.trim().toLowerCase();
          const byName = eligible.find((a) => a.name.trim().toLowerCase() === norm);
          if (byName) matchedAcctId = byName.id;
        }

        if (matchedAcctId) {
          setHistoryAccountId(matchedAcctId);
          if (activeEligible.some((a) => a.id === matchedAcctId)) {
            setStartAccountId(matchedAcctId);
          } else if (activeEligible[0]) {
            setStartAccountId((prev) =>
              prev && activeEligible.some((a) => a.id === prev) ? prev : activeEligible[0].id,
            );
          }
        } else if (activeEligible[0]) {
          setStartAccountId((prev) =>
            prev && activeEligible.some((a) => a.id === prev) ? prev : activeEligible[0].id,
          );
        }

        const listRes = await listReconciliations(
          tokenRef.current,
          { accountId: matchedAcctId || undefined, limit: 25 },
          controller.signal,
        );
        if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
        setHistoryList(listRes);

        if (initialParamId && ULID_RE.test(initialParamId)) {
          const ws = await getReconciliationWorkspace(tokenRef.current, initialParamId, controller.signal);
          if (!controller.signal.aborted && activeIdentityRef.current === expectedIdentity) {
            applyLoadedWorkspace(ws, { switchToReconcile: true, invalidatePendingLoad: false });
          }
        } else {
          const targetRow =
            listRes.rows.find((r) => r.status === 'IN_PROGRESS') ?? listRes.rows[0] ?? null;
          if (targetRow) {
            const ws = await getReconciliationWorkspace(tokenRef.current, targetRow.id, controller.signal);
            if (!controller.signal.aborted && activeIdentityRef.current === expectedIdentity) {
              applyLoadedWorkspace(ws, { switchToReconcile: true, invalidatePendingLoad: false });
            }
          } else {
            setWorkspace(null);
          }
        }
      } catch (err) {
        if (!controller.signal.aborted && activeIdentityRef.current === expectedIdentity) {
          setBootError(errMessage(err, textRef.current('Could not load reconciliation workspace.', 'রিকনসিলিয়েশন লোড হয়নি।')));
        }
      } finally {
        if (!controller.signal.aborted && activeIdentityRef.current === expectedIdentity) {
          bootDoneRef.current = true;
          setLoadingBoot(false);
        }
      }
    })();

    return () => controller.abort();
  }, [applyLoadedWorkspace, bootRetrySeq, canView, identityKey, isAuth]);

  // Secondary URL change listener (isolated from filter/search/permSet changes)
  useEffect(() => {
    if (!isAuth || !canView || !identityKey || !bootDoneRef.current) return;
    const syncedId = lastSyncedUrlIdRef.current;
    lastSyncedUrlIdRef.current = null;
    if (paramId && ULID_RE.test(paramId)) {
      if (paramId === syncedId) {
        return;
      }
      void loadWorkspaceByIdRef.current(paramId, { switchToReconcile: true });
      return;
    }
    if (paramAccountId || paramAccountName) {
      const eligible = eligibleAccountsRef.current;
      const activeEligible = startEligibleAccountsRef.current;
      let matched = '';
      if (paramAccountId && eligible.some((a) => a.id === paramAccountId)) {
        matched = paramAccountId;
      } else if (paramAccountName) {
        const norm = paramAccountName.trim().toLowerCase();
        const byName = eligible.find((a) => a.name.trim().toLowerCase() === norm);
        if (byName) matched = byName.id;
      }
      if (matched) {
        let cancelled = false;
        const expectedIdentity = identityKey;
        const startWsSeq = workspaceReqSeqRef.current;
        setHistoryAccountId(matched);
        setHistoryStatus('ALL');
        setHistorySearch('');
        setHistoryFromDate('');
        setHistoryToDate('');
        if (activeEligible.some((a) => a.id === matched)) {
          setStartAccountId(matched);
        }
        void fetchHistoryRef
          .current({
            accountId: matched,
            status: 'ALL',
            search: '',
            fromDate: '',
            toDate: '',
          })
          .then((listRes) => {
            if (
              cancelled ||
              !listRes ||
              activeIdentityRef.current !== expectedIdentity ||
              workspaceReqSeqRef.current !== startWsSeq
            ) {
              return;
            }
            const targetRow =
              listRes.rows.find((r) => r.status === 'IN_PROGRESS') ?? listRes.rows[0] ?? null;
            if (targetRow) {
              void loadWorkspaceByIdRef.current(targetRow.id, { switchToReconcile: true });
            } else {
              workspaceAbortRef.current?.abort();
              workspaceReqSeqRef.current += 1;
              setLoadingWorkspace(false);
              setWorkspace(null);
              setSelectedStmtId('');
              setWorkspaceError(null);
            }
          });
        return () => {
          cancelled = true;
        };
      }
    }
  }, [canView, identityKey, isAuth, paramAccountId, paramAccountName, paramId]);

  // Derived workspace filtering
  const filteredStatementRows = useMemo(() => {
    if (!workspace) return [];
    const q = stmtQuery.trim().toLowerCase();
    return workspace.statementRows.filter((row) => {
      if (stmtFilter === 'MATCHED') {
        if (row.matchState !== 'AUTO_MATCHED' && row.matchState !== 'MANUAL_MATCHED') return false;
      } else if (stmtFilter === 'NEEDS_REVIEW') {
        if (row.matchState !== null) return false;
      } else if (stmtFilter === 'STATEMENT_ONLY') {
        if (row.matchState !== 'STATEMENT_ONLY') return false;
      } else if (stmtFilter === 'IGNORED') {
        if (row.matchState !== 'IGNORED') return false;
      }
      if (!q) return true;
      return (
        row.description.toLowerCase().includes(q) ||
        (row.reference ?? '').toLowerCase().includes(q) ||
        row.businessDate.includes(q) ||
        formatMinorBdt(row.amountMinor).toLowerCase().includes(q)
      );
    });
  }, [stmtFilter, stmtQuery, workspace]);

  const selectedStatement: ServerReconciliationStatementRow | null = useMemo(() => {
    if (filteredStatementRows.length === 0) return null;
    return filteredStatementRows.find((r) => r.statementLineId === selectedStmtId) ?? filteredStatementRows[0];
  }, [filteredStatementRows, selectedStmtId]);

  const ledgerMap = useMemo(() => {
    const map = new Map<string, ServerReconciliationLedgerRow>();
    if (!workspace) return map;
    for (const row of workspace.ledgerRows) {
      map.set(row.journalLineId, row);
    }
    return map;
  }, [workspace]);

  const selectedSuggestions = useMemo(() => {
    if (!workspace || !selectedStatement) return [];
    return workspace.suggestions
      .filter((s) => s.statementLineId === selectedStatement.statementLineId)
      .map((s) => ({ suggestion: s, ledger: ledgerMap.get(s.journalLineId) }))
      .filter((item): item is { suggestion: (typeof workspace.suggestions)[number]; ledger: ServerReconciliationLedgerRow } =>
        Boolean(item.ledger),
      );
  }, [ledgerMap, selectedStatement, workspace]);

  const filteredLedgerRows = useMemo(() => {
    if (!workspace) return [];
    const q = ledgerQuery.trim().toLowerCase();
    return workspace.ledgerRows.filter((row) => {
      if (ledgerFilter === 'UNHANDLED' && row.matchState !== null) return false;
      if (
        ledgerFilter === 'MATCHED' &&
        row.matchState !== 'AUTO_MATCHED' &&
        row.matchState !== 'MANUAL_MATCHED'
      ) {
        return false;
      }
      if (ledgerFilter === 'OUTSTANDING' && row.matchState !== 'OUTSTANDING') return false;
      if (ledgerFilter === 'LEDGER_ONLY' && row.matchState !== 'LEDGER_ONLY') return false;
      if (!q) return true;
      return (
        row.sourceNumber.toLowerCase().includes(q) ||
        row.sourceType.toLowerCase().includes(q) ||
        row.description.toLowerCase().includes(q) ||
        (row.reference ?? '').toLowerCase().includes(q) ||
        row.businessDate.includes(q) ||
        formatMinorBdt(row.amountMinor).toLowerCase().includes(q)
      );
    });
  }, [ledgerFilter, ledgerQuery, workspace]);

  const openStartDialog = () => {
    startOpRef.current = generateOperationId();
    setStartError(null);
    const range = defaultMonthRange();
    setStartFromDate(range.fromDate);
    setStartToDate(range.toDate);
    if (!startAccountId || !startEligibleAccounts.some((a) => a.id === startAccountId)) {
      const preferred =
        workspace && startEligibleAccounts.some((a) => a.id === workspace.accountId)
          ? workspace.accountId
          : startEligibleAccounts[0]?.id ?? '';
      setStartAccountId(preferred);
    }
    setStartOpen(true);
  };

  const handleStartSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canManage || startBusy) return;
    if (!startAccountId || !ULID_RE.test(startAccountId)) {
      setStartError(text('Select a Cash, Bank, or MFS account.', 'একটি ক্যাশ, ব্যাংক বা MFS হিসাব বাছুন।'));
      return;
    }
    if (!DATE_RE.test(startFromDate) || !DATE_RE.test(startToDate) || startFromDate > startToDate) {
      setStartError(text('Enter a valid From/To date range.', 'সঠিক শুরুর ও শেষের তারিখ দিন।'));
      return;
    }

    const expectedIdentity = activeIdentityRef.current;
    const { controller, release } = beginMutationController();
    setStartBusy(true);
    setStartError(null);
    try {
      const created = await startReconciliation(
        tokenRef.current,
        {
          accountId: startAccountId,
          fromDate: startFromDate,
          toDate: startToDate,
          operationId: startOpRef.current,
        },
        startOpRef.current,
        controller.signal,
      );
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      setStartOpen(false);
      applyLoadedWorkspace(created, { switchToReconcile: true, syncUrl: true });
      toast.success(textRef.current(`Started ${created.number}`, `${created.number} শুরু হয়েছে`));
      void fetchHistory();
    } catch (err) {
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      setStartError(errMessage(err, textRef.current('Could not start reconciliation.', 'রিকনসিলিয়েশন শুরু করা যায়নি।')));
    } finally {
      release();
      if (activeIdentityRef.current === expectedIdentity) {
        setStartBusy(false);
      }
    }
  };

  const openUploadDialog = () => {
    confirmOpRef.current = generateOperationId();
    setUploadError(null);
    setPreview(null);
    setPreviewOpeningText('');
    setPreviewClosingText('');
    setEditableLines([]);
    setUploadOpen(true);
  };

  const handleFilePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileInput = e.target;
    const file = fileInput.files?.[0];
    if (!file || !workspace || !canManage) return;
    if (file.size === 0) {
      setUploadError(text('Selected file is empty.', 'বাছা ফাইলটি খালি।'));
      fileInput.value = '';
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setUploadError(text('Statement file exceeds 5 MB maximum limit.', 'স্টেটমেন্ট ফাইল সর্বোচ্চ ৫ মেগাবাইট হতে পারবে।'));
      fileInput.value = '';
      return;
    }

    const expectedIdentity = activeIdentityRef.current;
    const targetReconId = workspace.id;
    const { controller, release } = beginMutationController();
    setUploadBusy(true);
    setUploadError(null);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      const contentBase64 = encodeBytesToBase64(bytes);
      const uploaded = await uploadReconciliationStatement(
        tokenRef.current,
        targetReconId,
        {
          fileName: file.name,
          contentBase64,
        },
        controller.signal,
      );
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      setPreview(uploaded);
      setPreviewOpeningText(formatSignedMinorInput(uploaded.openingBalanceMinor));
      setPreviewClosingText(formatSignedMinorInput(uploaded.closingBalanceMinor));
      setEditableLines(uploaded.lines.map(toEditableLine));
      confirmOpRef.current = generateOperationId();
      if (uploaded.parseStatus === 'PARSED') {
        toast.success(
          textRef.current(`Parsed ${uploaded.lines.length} statement lines`, `${uploaded.lines.length}টি স্টেটমেন্ট লাইন পড়া হয়েছে`),
        );
      } else {
        toast.info(textRef.current('Statement uploaded for review', 'স্টেটমেন্ট যাচাইয়ের জন্য আপলোড হয়েছে'));
      }
      // Refresh background workspace so newly archived file is visible in uploaded files list
      void loadWorkspaceById(targetReconId);
    } catch (err) {
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      setUploadError(errMessage(err, textRef.current('Failed to upload statement file.', 'স্টেটমেন্ট আপলোড ব্যর্থ হয়েছে।')));
    } finally {
      release();
      if (activeIdentityRef.current === expectedIdentity) {
        setUploadBusy(false);
      }
      fileInput.value = '';
    }
  };

  const handleAddManualPreviewLine = () => {
    if (!workspace) return;
    const maxLineNo = editableLines.reduce((m, row) => Math.max(m, row.lineNo), 0);
    setEditableLines((prev) => [
      ...prev,
      {
        lineNo: maxLineNo + 1,
        businessDate: workspace.fromDate,
        description: '',
        reference: '',
        amountText: '',
        balanceMinor: null,
        editedByUser: true,
      },
    ]);
    confirmOpRef.current = generateOperationId();
  };

  const handleUpdatePreviewLine = (index: number, patch: Partial<EditablePreviewLine>) => {
    setEditableLines((prev) =>
      prev.map((row, idx) => (idx === index ? { ...row, ...patch, editedByUser: true } : row)),
    );
    confirmOpRef.current = generateOperationId();
  };

  const handleRemovePreviewLine = (index: number) => {
    setEditableLines((prev) => prev.filter((_, idx) => idx !== index));
    confirmOpRef.current = generateOperationId();
  };

  const handleConfirmStatement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspace || !preview || !canManage || confirmBusy) return;
    if (editableLines.length === 0 && !previewClosingText.trim()) {
      setUploadError(
        text(
          'Add at least one statement line or enter a closing balance before confirming.',
          'নিশ্চিত করার আগে অন্তত একটি স্টেটমেন্ট লাইন অথবা শেষ জের দিন।',
        ),
      );
      return;
    }

    const openingMinor = previewOpeningText.trim() ? parseSignedTakaToMinor(previewOpeningText) : null;
    if (previewOpeningText.trim() && openingMinor === null) {
      setUploadError(text('Invalid opening balance amount.', 'শুরুর জেরের পরিমাণ সঠিক নয়।'));
      return;
    }
    const closingMinor = previewClosingText.trim() ? parseSignedTakaToMinor(previewClosingText) : null;
    if (previewClosingText.trim() && closingMinor === null) {
      setUploadError(text('Invalid closing balance amount.', 'শেষ জেরের পরিমাণ সঠিক নয়।'));
      return;
    }

    const validatedLines: ServerStatementLineDraft[] = [];
    for (let i = 0; i < editableLines.length; i += 1) {
      const row = editableLines[i];
      if (!DATE_RE.test(row.businessDate)) {
        setUploadError(text(`Line #${row.lineNo}: invalid YYYY-MM-DD date.`, `লাইন #${row.lineNo}: সঠিক তারিখ দিন।`));
        return;
      }
      const desc = row.description.trim();
      if (!desc || desc.length > 300) {
        setUploadError(text(`Line #${row.lineNo}: enter a description (1–300 chars).`, `লাইন #${row.lineNo}: বিবরণ লিখুন।`));
        return;
      }
      const amtMinor = parseSignedTakaToMinor(row.amountText);
      if (amtMinor === null || amtMinor === 0) {
        setUploadError(text(`Line #${row.lineNo}: enter a non-zero signed Taka amount.`, `লাইন #${row.lineNo}: শূন্য নয় এমন টাকার পরিমাণ দিন।`));
        return;
      }
      validatedLines.push({
        lineNo: row.lineNo,
        businessDate: row.businessDate,
        description: desc,
        reference: row.reference.trim() ? row.reference.trim().slice(0, 64) : null,
        amountMinor: amtMinor,
        balanceMinor: row.balanceMinor,
        editedByUser: row.editedByUser,
      });
    }

    const expectedIdentity = activeIdentityRef.current;
    const targetReconId = workspace.id;
    const targetFileId = preview.fileId;
    const { controller, release } = beginMutationController();
    workspaceAbortRef.current?.abort();
    workspaceReqSeqRef.current += 1;
    setLoadingWorkspace(false);
    setConfirmBusy(true);
    setUploadError(null);
    try {
      const updated = await confirmReconciliationStatement(
        tokenRef.current,
        targetReconId,
        {
          fileId: targetFileId,
          lines: validatedLines,
          openingBalanceMinor: openingMinor,
          closingBalanceMinor: closingMinor,
        },
        confirmOpRef.current,
        controller.signal,
      );
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      setUploadOpen(false);
      applyLoadedWorkspace(updated, { switchToReconcile: true });
      toast.success(
        textRef.current(
          `Confirmed ${validatedLines.length} lines (${updated.summary.autoMatched} auto-matched)`,
          `${validatedLines.length}টি লাইন নিশ্চিত (${updated.summary.autoMatched}টি স্বয়ংক্রিয় মিল)`,
        ),
      );
      void fetchHistory();
    } catch (err) {
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      setUploadError(errMessage(err, textRef.current('Could not confirm statement lines.', 'স্টেটমেন্ট নিশ্চিত করা যায়নি।')));
    } finally {
      release();
      if (activeIdentityRef.current === expectedIdentity) {
        setConfirmBusy(false);
      }
    }
  };

  const handleDownloadStatement = async (fileId: string, fallbackName: string) => {
    if (!workspace || downloadingFileId) return;
    const expectedIdentity = activeIdentityRef.current;
    const targetReconId = workspace.id;
    const { controller, release } = beginMutationController();
    setDownloadingFileId(fileId);
    try {
      const dl = await downloadReconciliationStatementFile(
        tokenRef.current,
        targetReconId,
        fileId,
        controller.signal,
      );
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      const url = URL.createObjectURL(new Blob([dl.bytes], { type: dl.mimeType }));
      const a = document.createElement('a');
      a.href = url;
      a.download = dl.fileName ?? fallbackName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast.success(
        textRef.current(`Downloaded ${dl.fileName ?? fallbackName}`, `${dl.fileName ?? fallbackName} ডাউনলোড হয়েছে`),
      );
    } catch (err) {
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      toast.error(errMessage(err, textRef.current('Could not download statement file.', 'ফাইল ডাউনলোড করা যায়নি।')));
    } finally {
      release();
      if (activeIdentityRef.current === expectedIdentity) {
        setDownloadingFileId(null);
      }
    }
  };

  const handleSaveMatch = async (
    payload: { statementLineId?: string | null; journalLineId?: string | null; state: ServerReconciliationMatchState },
    successEn: string,
    successBn: string,
  ) => {
    if (!workspace || !canManage || workspace.status !== 'IN_PROGRESS' || busyAction) return;
    const expectedIdentity = activeIdentityRef.current;
    const targetReconId = workspace.id;
    const { controller, release } = beginMutationController();
    setBusyAction(true);
    try {
      const updated = await saveReconciliationMatch(
        tokenRef.current,
        targetReconId,
        payload,
        generateOperationId(),
        controller.signal,
      );
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      applyLoadedWorkspace(updated);
      toast.success(textRef.current(successEn, successBn));
    } catch (err) {
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      toast.error(errMessage(err, textRef.current('Could not update match state.', 'মিল সংরক্ষণ করা যায়নি।')));
    } finally {
      release();
      if (activeIdentityRef.current === expectedIdentity) {
        setBusyAction(false);
      }
    }
  };

  const handleRemoveMatch = async (matchId: string) => {
    if (!workspace || !canManage || workspace.status !== 'IN_PROGRESS' || busyAction) return;
    const expectedIdentity = activeIdentityRef.current;
    const targetReconId = workspace.id;
    const { controller, release } = beginMutationController();
    setBusyAction(true);
    try {
      const updated = await removeReconciliationMatch(
        tokenRef.current,
        targetReconId,
        matchId,
        controller.signal,
      );
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      applyLoadedWorkspace(updated);
      toast.success(textRef.current('Match cleared', 'মিল সরানো হয়েছে'));
    } catch (err) {
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      toast.error(errMessage(err, textRef.current('Could not remove match.', 'মিল সরানো যায়নি।')));
    } finally {
      release();
      if (activeIdentityRef.current === expectedIdentity) {
        setBusyAction(false);
      }
    }
  };

  const openCompleteDialog = () => {
    if (!workspace) return;
    completeOpRef.current = generateOperationId();
    setCompleteError(null);
    const defaultClosing =
      workspace.summary.statementClosingMinor ?? workspace.summary.reconciledBalanceMinor;
    setCompleteClosingText(formatSignedMinorInput(defaultClosing));
    setCompleteNote(workspace.note ?? '');
    setCompleteOpen(true);
  };

  const handleCompleteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspace || !canManage || completeBusy) return;
    const closingMinor = parseSignedTakaToMinor(completeClosingText);
    if (closingMinor === null) {
      setCompleteError(text('Enter a valid statement closing balance.', 'সঠিক স্টেটমেন্ট শেষ জের লিখুন।'));
      return;
    }

    const expectedIdentity = activeIdentityRef.current;
    const targetReconId = workspace.id;
    const targetVersion = workspace.version;
    const { controller, release } = beginMutationController();
    setCompleteBusy(true);
    setCompleteError(null);
    try {
      const updated = await completeReconciliation(
        tokenRef.current,
        targetReconId,
        {
          statementClosingBalanceMinor: closingMinor,
          note: completeNote.trim() ? completeNote.trim() : null,
          version: targetVersion,
        },
        completeOpRef.current,
        controller.signal,
      );
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      setCompleteOpen(false);
      applyLoadedWorkspace(updated);
      toast.success(textRef.current(`${updated.number} completed`, `${updated.number} সম্পন্ন হয়েছে`));
      void fetchHistory();
    } catch (err) {
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      const msg = errMessage(err, textRef.current('Could not complete reconciliation.', 'সম্পন্ন করা যায়নি।'));
      setCompleteError(msg);
      if (isVersionConflict(err)) {
        completeOpRef.current = generateOperationId();
        await loadWorkspaceById(targetReconId);
        if (activeIdentityRef.current === expectedIdentity) {
          void fetchHistory();
        }
      }
    } finally {
      release();
      if (activeIdentityRef.current === expectedIdentity) {
        setCompleteBusy(false);
      }
    }
  };

  const openReopenDialog = (target: { id: string; number: string; version: number }) => {
    reopenOpRef.current = generateOperationId();
    setReopenError(null);
    setReopenReason('');
    setReopenTarget(target);
  };

  const handleReopenSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reopenTarget || !canReopen || reopenBusy) return;
    const trimmed = reopenReason.trim();
    if (trimmed.length < 2) {
      setReopenError(text('Enter a reason to reopen this reconciliation.', 'পুনরায় খোলার কারণ লিখুন।'));
      return;
    }

    const expectedIdentity = activeIdentityRef.current;
    const reopenedId = reopenTarget.id;
    const reopenedVersion = reopenTarget.version;
    const { controller, release } = beginMutationController();
    setReopenBusy(true);
    setReopenError(null);
    try {
      const updated = await reopenReconciliation(
        tokenRef.current,
        reopenedId,
        {
          reason: trimmed,
          version: reopenedVersion,
        },
        reopenOpRef.current,
        controller.signal,
      );
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      setReopenTarget(null);
      if (workspace?.id === reopenedId || tab === 'reconcile') {
        applyLoadedWorkspace(updated, { switchToReconcile: true, syncUrl: true });
      }
      toast.success(textRef.current(`Reopened ${updated.number}`, `${updated.number} পুনরায় খোলা হয়েছে`));
      void fetchHistory();
    } catch (err) {
      if (controller.signal.aborted || activeIdentityRef.current !== expectedIdentity) return;
      const msg = errMessage(err, textRef.current('Could not reopen reconciliation.', 'পুনরায় খোলা যায়নি।'));
      setReopenError(msg);
      if (isVersionConflict(err)) {
        reopenOpRef.current = generateOperationId();
        const refreshed = await loadWorkspaceById(reopenedId);
        if (refreshed && activeIdentityRef.current === expectedIdentity) {
          setReopenTarget({ id: refreshed.id, number: refreshed.number, version: refreshed.version });
        }
        if (activeIdentityRef.current === expectedIdentity) {
          void fetchHistory();
        }
      }
    } finally {
      release();
      if (activeIdentityRef.current === expectedIdentity) {
        setReopenBusy(false);
      }
    }
  };

  if (!canView) {
    return (
      <section
        role="status"
        data-recon-no-access=""
        className="mx-auto max-w-xl rounded-xl border border-border bg-card p-6 text-center shadow-card"
      >
        <Lock className="mx-auto size-8 text-ink-400" aria-hidden="true" />
        <h1 className="mt-2 text-lg font-semibold text-ink">
          {text('Reconciliation access required', 'হিসাব মিলানোর অনুমতি প্রয়োজন')}
        </h1>
        <p className="mt-1 text-[13px] text-ink-500">
          {text(
            'Ask an owner or manager to grant cash/bank viewing or money management permission.',
            'ক্যাশ বা ব্যাংক হিসাব দেখার কিংবা পরিচালনার অনুমতি নিতে মালিকের সাথে যোগাযোগ করুন।',
          )}
        </p>
      </section>
    );
  }

  const completeDiffPreview =
    workspace !== null
      ? (() => {
          const parsed = parseSignedTakaToMinor(completeClosingText);
          return parsed === null ? null : parsed - workspace.summary.reconciledBalanceMinor;
        })()
      : null;

  const hasConfirmedStatement = Boolean(workspace?.files.some((f) => f.parseStatus === 'CONFIRMED'));
  const unhandledLedgerCount = workspace ? workspace.ledgerRows.filter((r) => r.matchState === null).length : 0;
  const hasRowBlockers =
    !workspace ||
    !hasConfirmedStatement ||
    workspace.summary.needsReview > 0 ||
    workspace.summary.statementOnly > 0 ||
    workspace.summary.ledgerOnly > 0 ||
    unhandledLedgerCount > 0 ||
    workspace.summary.conflicts > 0;

  const historyAccountOptions = [
    { value: '', label: text('All accounts', 'সব হিসাব') },
    ...eligibleAccounts.map((a) => ({ value: a.id, label: `${a.name} (${a.type})` })),
  ];

  const sessionSwitchOptions = historyList.rows.map((r) => ({
    value: r.id,
    label: `${r.number} · ${r.accountName} (${r.fromDate} – ${r.toDate})`,
  }));
  if (workspace && !historyList.rows.some((r) => r.id === workspace.id)) {
    sessionSwitchOptions.unshift({
      value: workspace.id,
      label: `${workspace.number} · ${workspace.accountName} (${workspace.fromDate} – ${workspace.toDate})`,
    });
  }

  return (
    <div data-connected-reconciliation-workspace="" className="mx-auto max-w-[1440px] space-y-4">
      <PageHeader
        title="Account reconciliation"
        titleBn="হিসাব মিলানো"
        description="Match Cash, Bank, and MFS statements against live ERP ledger entries."
        descriptionBn="ব্যাংক, MFS ও ক্যাশ স্টেটমেন্টের সাথে ERP-র আসল লেজার লেনদেন মিলান।"
        actions={
          <>
            {workspace && workspace.statementRows.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-export-recon-csv-btn=""
                onClick={() => {
                  const csv = buildReconciliationExportCsv(workspace);
                  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
                  const link = document.createElement('a');
                  link.href = url;
                  link.download = `reconciliation-${workspace.number}.csv`;
                  document.body.appendChild(link);
                  link.click();
                  link.remove();
                  setTimeout(() => URL.revokeObjectURL(url), 1000);
                }}
              >
                <ArrowDownToLine className="size-4" aria-hidden="true" /> {text('Export CSV', 'CSV নামান')}
              </Button>
            )}
            {canManage && workspace?.status === 'IN_PROGRESS' && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-upload-statement-btn=""
                onClick={openUploadDialog}
              >
                <FileUp className="size-4" aria-hidden="true" /> {text('Upload statement', 'স্টেটমেন্ট আপলোড')}
              </Button>
            )}
            {canManage && (
              <Button
                type="button"
                size="sm"
                data-start-recon-btn=""
                disabled={startEligibleAccounts.length === 0}
                onClick={openStartDialog}
              >
                <Plus className="size-4" aria-hidden="true" /> {text('Start reconciliation', 'নতুন মিলানো শুরু')}
              </Button>
            )}
          </>
        }
      />

      {bootError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-danger/30 bg-danger-bg px-4 py-3 text-[13px] text-danger"
        >
          <span>{bootError}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => setBootRetrySeq((n) => n + 1)}>
            {text('Retry', 'আবার চেষ্টা')}
          </Button>
        </div>
      )}

      {/* Active Account & Session Header Card */}
      <div className="rounded-xl border border-border bg-card p-3 shadow-card">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-teal-50 text-teal-700">
              <Landmark className="size-4" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-[11px] font-medium uppercase tracking-wide text-ink-400">
                  {text('Active session', 'সক্রিয় সেশন')}
                </p>
                {workspace && (
                  <>
                    <span className="text-[12px] font-semibold text-ink">{workspace.number}</span>
                    <StatusBadge tone={workspace.status === 'COMPLETED' ? 'success' : 'warning'} dot>
                      {workspace.status === 'COMPLETED' ? text('Completed', 'সম্পন্ন') : text('In progress', 'চলমান')}
                    </StatusBadge>
                    {!canManage && (
                      <StatusBadge tone="neutral">{text('Read only', 'শুধু দেখার অনুমতি')}</StatusBadge>
                    )}
                  </>
                )}
              </div>
              {sessionSwitchOptions.length > 0 ? (
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <AppSelect
                    label={text('Switch reconciliation session', 'সেশন বদলান')}
                    className="max-w-md flex-1"
                    value={workspace?.id ?? ''}
                    options={sessionSwitchOptions}
                    onChange={(nextId) => {
                      if (nextId) void loadWorkspaceById(nextId, { switchToReconcile: true, syncUrl: true });
                    }}
                  />
                  {workspace && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-refresh-recon-btn=""
                      disabled={loadingWorkspace}
                      onClick={() => void loadWorkspaceById(workspace.id)}
                    >
                      <RefreshCw className={`size-3.5 ${loadingWorkspace ? 'animate-spin' : ''}`} aria-hidden="true" />{' '}
                      {text('Refresh', 'রিফ্রেশ')}
                    </Button>
                  )}
                </div>
              ) : (
                <p className="mt-1 text-[13px] text-ink-500">
                  {loadingBoot
                    ? text('Loading reconciliation sessions…', 'সেশন লোড হচ্ছে…')
                    : text('No reconciliation session started yet.', 'এখনও কোনো রিকনসিলিয়েশন শুরু হয়নি।')}
                </p>
              )}
              {workspace && (
                <p className="mt-1 text-[11px] text-ink-500">
                  {workspace.accountName} ({workspace.accountType}) · {workspace.fromDate} → {workspace.toDate} · v
                  {workspace.version}
                </p>
              )}
            </div>
          </div>

          {workspace && (
            <div className="flex flex-wrap items-center gap-2 lg:justify-end">
              {workspace.files.length === 0 ? (
                <p className="text-[12px] text-ink-400">
                  {text('No statement file uploaded yet', 'কোনো স্টেটমেন্ট ফাইল নেই')}
                </p>
              ) : (
                workspace.files.slice(0, 3).map((file) => (
                  <div
                    key={file.fileId}
                    className="flex items-center gap-2 rounded-lg border border-border bg-ink-50/50 px-2.5 py-1.5"
                  >
                    <div className="min-w-0">
                      <p className="max-w-[180px] truncate text-[12px] font-medium text-ink">{file.fileName}</p>
                      <p className="text-[10.5px] text-ink-500">
                        {file.parseStatus} · {Math.max(1, Math.round(file.byteSize / 1024))} KB
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-download-file-btn={file.fileId}
                      disabled={downloadingFileId === file.fileId}
                      onClick={() => void handleDownloadStatement(file.fileId, file.fileName)}
                    >
                      <ArrowDownToLine className="size-3.5" aria-hidden="true" />
                      {text('Download', 'নামান')}
                    </Button>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>

      {/* KPI Summary Grid */}
      {workspace && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <div className="rounded-xl border border-border bg-card px-4 py-3 shadow-card">
            <p className="text-[12.5px] text-ink-500">{text('Statement closing', 'স্টেটমেন্টের শেষ জের')}</p>
            <p className="mt-0.5 text-lg font-semibold text-ink">
              {workspace.summary.statementClosingMinor !== null
                ? formatMinorBdt(workspace.summary.statementClosingMinor)
                : '—'}
            </p>
            <p className="text-[11px] text-ink-400">
              {workspace.summary.statementOpeningMinor !== null
                ? `${text('Opening', 'শুরু')} ${formatMinorBdt(workspace.summary.statementOpeningMinor)}`
                : `${workspace.files.length} ${text('file(s)', 'টি ফাইল')}`}
            </p>
          </div>
          <div className="rounded-xl border border-border bg-card px-4 py-3 shadow-card">
            <p className="text-[12.5px] text-ink-500">{text('Reconciled ERP balance', 'মেলানো ERP জের')}</p>
            <p className="mt-0.5 text-lg font-semibold text-ink">
              {formatMinorBdt(workspace.summary.reconciledBalanceMinor)}
            </p>
            <p className="text-[11px] text-ink-400">
              {text('Book closing', 'খাতার শেষ জের')}: {formatMinorBdt(workspace.summary.bookClosingMinor)}
            </p>
          </div>
          <div className="rounded-xl border border-border bg-card px-4 py-3 shadow-card">
            <p className="text-[12.5px] text-ink-500">{text('Matched rows', 'মেলানো লাইন')}</p>
            <p className="mt-0.5 text-lg font-semibold text-success">
              {workspace.summary.autoMatched + workspace.summary.manualMatched}/{workspace.statementRows.length}
            </p>
            <p className="text-[11px] text-ink-400">
              {workspace.summary.needsReview} {text('review', 'বাকি')} · {workspace.summary.outstanding}{' '}
              {text('outstanding', 'অপেক্ষমাণ')} · {workspace.summary.conflicts} {text('conflicts', 'অমিল')}
            </p>
          </div>
          <div className="rounded-xl border border-border bg-card px-4 py-3 shadow-card">
            <p className="text-[12.5px] text-ink-500">{text('Difference', 'পার্থক্য')}</p>
            <p
              className={`mt-0.5 text-lg font-semibold ${
                workspace.summary.differenceMinor === 0 ? 'text-success' : 'text-danger'
              }`}
            >
              {formatMinorBdt(workspace.summary.differenceMinor)}
            </p>
            <p className="truncate text-[11px] text-ink-400">
              {workspace.status === 'COMPLETED'
                ? text('Completed & snapshotted', 'সম্পন্ন ও স্ন্যাপশট সংরক্ষিত')
                : workspace.summary.blockers.length === 0
                  ? text('Ready to complete', 'সম্পন্ন করার জন্য প্রস্তুত')
                  : workspace.summary.blockers[0]}
            </p>
          </div>
        </div>
      )}

      {/* Audit & Blocker Banners */}
      {workspace && workspace.changedSinceCompletion.length > 0 && (
        <div
          role="alert"
          data-recon-changed-banner=""
          className="rounded-xl border border-warning/40 bg-warning-bg px-4 py-3 text-[13px] text-warning"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold">
              <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
              <span>
                {text(
                  `${workspace.changedSinceCompletion.length} ledger change(s) occurred in this period after completion.`,
                  `সম্পন্ন হওয়ার পর এই সময়ের লেজারে ${workspace.changedSinceCompletion.length}টি পরিবর্তন হয়েছে।`,
                )}
              </span>
            </div>
            {canReopen && workspace.status === 'COMPLETED' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() =>
                  openReopenDialog({ id: workspace.id, number: workspace.number, version: workspace.version })
                }
              >
                <RotateCcw className="size-3.5" aria-hidden="true" /> {text('Reopen to re-verify', 'পুনরায় যাচাই করতে খুলুন')}
              </Button>
            )}
          </div>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-[12px]">
            {workspace.changedSinceCompletion.map((ch) => (
              <li key={ch.journalLineId}>
                <strong>{ch.changeKind}</strong> · {ch.businessDate} · {ch.sourceNumber} ({ch.sourceType}) ·{' '}
                {formatMinorBdt(ch.amountMinor)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {workspace && workspace.reopenedAt && (
        <div
          data-recon-reopened-banner=""
          className="rounded-xl border border-border bg-ink-50/70 px-4 py-2.5 text-[12.5px] text-ink-700"
        >
          <span className="font-medium text-ink">{text('Reopened:', 'পুনরায় খোলা হয়েছে:')}</span>{' '}
          {workspace.reopenedByName ?? text('Manager', 'ম্যানেজার')} · {workspace.reopenedAt.slice(0, 10)}
          {workspace.reopenReason ? ` — “${workspace.reopenReason}”` : ''}
        </div>
      )}

      {workspace && workspace.conflicts.length > 0 && (
        <div
          role="alert"
          data-recon-conflicts-banner=""
          className="rounded-xl border border-danger/30 bg-danger-bg px-4 py-3 text-[12.5px] text-danger"
        >
          <p className="font-semibold">
            {text(
              'Reference matches an ERP transaction with a different amount — verify source documents before matching:',
              'রেফারেন্স মিললেও ERP ও স্টেটমেন্টের টাকা ভিন্ন — মূল লেনদেন যাচাই করুন:',
            )}
          </p>
          <ul className="mt-1.5 space-y-1">
            {workspace.conflicts.map((c) => (
              <li key={`${c.statementLineId}-${c.journalLineId}`} className="flex flex-wrap items-center gap-2">
                <span>
                  Ref <strong>{c.reference}</strong>: {text('Statement', 'স্টেটমেন্ট')}{' '}
                  {formatMinorBdt(c.statementAmountMinor)} vs ERP {formatMinorBdt(c.ledgerAmountMinor)}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setTab('reconcile');
                    setSelectedStmtId(c.statementLineId);
                  }}
                >
                  {text('Inspect row', 'লাইন দেখুন')}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {workspace && workspace.status === 'IN_PROGRESS' && workspace.summary.blockers.length > 0 && (
        <div
          role="status"
          data-recon-blockers=""
          className="rounded-xl border border-border bg-ink-50/60 px-4 py-2.5 text-[12px] text-ink-700"
        >
          <p className="font-semibold text-ink">{text('Completion blockers:', 'সম্পন্ন করতে বাকি:')}</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {workspace.summary.blockers.map((blocker) => (
              <li key={blocker}>{blocker}</li>
            ))}
          </ul>
        </div>
      )}

      {workspaceError && (
        <div
          role="alert"
          className="rounded-xl border border-danger/30 bg-danger-bg px-4 py-3 text-[13px] text-danger"
        >
          {workspaceError}
        </div>
      )}

      {/* Main Workspace Tabs Card */}
      <div className="rounded-xl border border-border bg-card shadow-card">
        <MotionTabList
          className="flex flex-nowrap gap-1 overflow-x-auto border-b border-border px-3 scrollbar-thin"
          role="tablist"
        >
          {(
            [
              ['reconcile', text('Reconcile', 'মিলিয়ে দেখুন')],
              ['history', text('History', 'ইতিহাস')],
            ] as Array<[ReconTab, string]>
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              data-recon-tab-btn={id}
              onClick={() => setTab(id)}
              className={`relative flex shrink-0 items-center gap-1.5 px-2.5 py-2.5 text-[13px] font-medium ${
                tab === id ? 'text-ink' : 'text-ink-500 hover:text-ink'
              }`}
            >
              {label}
              <MotionTabIndicator active={tab === id} />
            </button>
          ))}
        </MotionTabList>

        {tab === 'reconcile' && (
          <>
            {!workspace ? (
              <div className="px-6 py-12 text-center" data-recon-empty-workspace="">
                <Landmark className="mx-auto size-8 text-ink-400" aria-hidden="true" />
                <p className="mt-2 text-sm font-medium text-ink">
                  {loadingWorkspace || loadingBoot
                    ? text('Loading reconciliation workspace…', 'হিসাব মিলানোর পাতা লোড হচ্ছে…')
                    : text('No active reconciliation selected', 'কোনো রিকনসিলিয়েশন বাছা হয়নি')}
                </p>
                <p className="mt-1 text-[13px] text-ink-500">
                  {text(
                    'Start a new reconciliation period or open one from History.',
                    'নতুন রিকনসিলিয়েশন শুরু করুন অথবা ইতিহাস থেকে খুলুন।',
                  )}
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {canManage && startEligibleAccounts.length > 0 && (
                    <Button type="button" size="sm" onClick={openStartDialog}>
                      <Plus className="size-4" aria-hidden="true" /> {text('Start reconciliation', 'নতুন মিলানো শুরু')}
                    </Button>
                  )}
                  <Button type="button" variant="outline" size="sm" onClick={() => setTab('history')}>
                    {text('View history', 'ইতিহাস দেখুন')}
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-ink-50/40 px-3 py-2">
                  <p className="text-[12px] text-ink-600">
                    {workspace.summary.autoMatched + workspace.summary.manualMatched} {text('matched', 'মিলেছে')} ·{' '}
                    {workspace.summary.needsReview} {text('review', 'বাকি')} · {workspace.summary.statementOnly}{' '}
                    {text('statement-only', 'শুধু স্টেটমেন্টে')} · {workspace.summary.ignored}{' '}
                    {text('ignored', 'বাদ')}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    {canReopen && workspace.status === 'COMPLETED' && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-reopen-recon-btn=""
                        onClick={() =>
                          openReopenDialog({
                            id: workspace.id,
                            number: workspace.number,
                            version: workspace.version,
                          })
                        }
                      >
                        <RotateCcw className="size-4" aria-hidden="true" /> {text('Reopen', 'পুনরায় খুলুন')}
                      </Button>
                    )}
                    {canManage && (
                      <Button
                        type="button"
                        size="sm"
                        data-complete-recon-btn=""
                        disabled={workspace.status !== 'IN_PROGRESS' || hasRowBlockers}
                        title={
                          workspace.status !== 'IN_PROGRESS'
                            ? text('Already completed', 'ইতিমধ্যে সম্পন্ন')
                            : hasRowBlockers
                              ? workspace.summary.blockers[0] ?? text('Resolve remaining items before completing', 'অমীমাংসিত লাইনগুলো ঠিক করুন')
                              : text('Complete reconciliation', 'সম্পন্ন করুন')
                        }
                        onClick={openCompleteDialog}
                      >
                        <CheckCircle2 className="size-4" aria-hidden="true" />{' '}
                        {workspace.status === 'COMPLETED'
                          ? text('Completed', 'সম্পন্ন')
                          : text('Complete reconciliation', 'সম্পন্ন করুন')}
                      </Button>
                    )}
                  </div>
                </div>

                {/* Mobile toggle */}
                <div className="border-b border-border p-3 lg:hidden">
                  <Button
                    type="button"
                    variant="outline"
                    className="w-full"
                    aria-expanded={showRowsMobile}
                    onClick={() => setShowRowsMobile((v) => !v)}
                  >
                    {showRowsMobile
                      ? text('View match inspector & ERP ledger', 'মিল ও ERP লেজার দেখুন')
                      : text('Choose statement row', 'স্টেটমেন্টের লাইন বাছুন')}
                  </Button>
                </div>

                <div className="grid lg:min-h-[620px] lg:grid-cols-2">
                  {/* LEFT PANE: Statement Lines */}
                  <section
                    data-recon-statement-pane=""
                    className={`${
                      showRowsMobile ? 'block' : 'hidden'
                    } min-w-0 border-b border-border lg:block lg:border-b-0 lg:border-r`}
                  >
                    <div className="flex flex-col gap-2 border-b border-border p-3 sm:flex-row sm:items-center">
                      <div className="relative min-w-0 flex-1">
                        <Search
                          className="pointer-events-none absolute left-2.5 top-1/2 z-10 size-4 -translate-y-1/2 text-ink-400"
                          aria-hidden="true"
                        />
                        <Input
                          value={stmtQuery}
                          onChange={(e) => setStmtQuery(e.target.value)}
                          className="pl-8"
                          aria-label={text('Search statement rows', 'স্টেটমেন্ট খুঁজুন')}
                          placeholder={text('Search statement lines…', 'স্টেটমেন্ট লাইন খুঁজুন…')}
                        />
                      </div>
                      <FormSelect
                        className="w-full sm:w-40"
                        value={stmtFilter}
                        onChange={(e) => setStmtFilter(e.target.value as StmtFilter)}
                        options={[
                          { value: 'ALL', label: text('All statement', 'সব লাইন') },
                          { value: 'MATCHED', label: text('Matched', 'মিলেছে') },
                          { value: 'NEEDS_REVIEW', label: text('Needs review', 'যাচাই বাকি') },
                          { value: 'STATEMENT_ONLY', label: text('Statement only', 'শুধু স্টেটমেন্টে') },
                          { value: 'IGNORED', label: text('Ignored', 'বাদ দেওয়া') },
                        ]}
                      />
                    </div>

                    <div className="max-h-[580px] overflow-auto scrollbar-thin">
                      {filteredStatementRows.map((row) => {
                        const rowSuggestionsCount = workspace.suggestions.filter(
                          (s) => s.statementLineId === row.statementLineId,
                        ).length;
                        const active = selectedStatement?.statementLineId === row.statementLineId;
                        return (
                          <button
                            key={row.statementLineId}
                            type="button"
                            data-stmt-row={row.statementLineId}
                            onClick={() => {
                              setSelectedStmtId(row.statementLineId);
                              setShowRowsMobile(false);
                            }}
                            className={`flex w-full items-start gap-3 border-b border-border px-3 py-3 text-left transition-colors ${
                              active ? 'bg-teal-50/60' : 'hover:bg-ink-50'
                            }`}
                          >
                            <span
                              className={`mt-1.5 size-2 shrink-0 rounded-full ${
                                row.amountMinor >= 0 ? 'bg-success' : 'bg-danger'
                              }`}
                            />
                            <span className="min-w-0 flex-1">
                              <span className="flex flex-wrap items-center gap-2">
                                <span className="text-[12.5px] font-medium text-ink">
                                  #{row.lineNo} · {row.businessDate}
                                </span>
                                <StatusBadge tone={matchTone(row.matchState)} dot>
                                  {matchLabel(row.matchState, text)}
                                </StatusBadge>
                                {row.matchState === null && rowSuggestionsCount > 0 && (
                                  <span className="text-[10.5px] text-teal-700">
                                    {rowSuggestionsCount} {text('suggestion(s)', 'সম্ভাব্য মিল')}
                                  </span>
                                )}
                              </span>
                              <span className="mt-0.5 block truncate text-[12.5px] text-ink-700">
                                {row.description}
                              </span>
                              <span className="mt-0.5 block text-[10.5px] text-ink-400">
                                {row.reference ?? text('No reference', 'রেফারেন্স নেই')}
                              </span>
                            </span>
                            <span
                              className={`shrink-0 text-[13px] font-semibold ${
                                row.amountMinor >= 0 ? 'text-success' : 'text-ink'
                              }`}
                            >
                              {row.amountMinor >= 0 ? `+${formatMinorBdt(row.amountMinor)}` : formatMinorBdt(row.amountMinor)}
                            </span>
                          </button>
                        );
                      })}

                      {filteredStatementRows.length === 0 && (
                        <div className="px-4 py-12 text-center">
                          <FileText className="mx-auto size-7 text-ink-400" aria-hidden="true" />
                          <p className="mt-2 text-sm font-medium text-ink">
                            {workspace.statementRows.length === 0
                              ? text('No confirmed statement rows yet', 'এখনও কোনো স্টেটমেন্ট লাইন নিশ্চিত হয়নি')
                              : text('No statement rows match filters', 'ফিল্টারে কোনো লাইন মেলেনি')}
                          </p>
                          <div className="mt-3 flex justify-center gap-2">
                            {workspace.statementRows.length === 0 && canManage && workspace.status === 'IN_PROGRESS' && (
                              <Button type="button" size="sm" onClick={openUploadDialog}>
                                <FileUp className="size-4" aria-hidden="true" />{' '}
                                {text('Upload statement', 'স্টেটমেন্ট আপলোড')}
                              </Button>
                            )}
                            {workspace.statementRows.length > 0 && (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  setStmtQuery('');
                                  setStmtFilter('ALL');
                                }}
                              >
                                {text('Clear filters', 'ফিল্টার মুছুন')}
                              </Button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  </section>

                  {/* RIGHT PANE: Match Inspector + In-Period ERP Ledger */}
                  <section
                    data-recon-ledger-pane=""
                    className={`${showRowsMobile ? 'hidden' : 'block'} min-w-0 space-y-3 bg-ink-50/30 p-3 lg:block`}
                  >
                    {/* Selected Statement Inspector */}
                    {selectedStatement ? (
                      <div data-selected-stmt-card="" className="rounded-xl border border-border bg-card p-3">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <p className="text-[11px] font-medium uppercase tracking-wide text-ink-400">
                              {text('Selected statement line', 'বাছা স্টেটমেন্ট লাইন')} #{selectedStatement.lineNo}
                            </p>
                            <p className="mt-1 text-sm font-semibold text-ink">{selectedStatement.description}</p>
                            <p className="mt-0.5 text-[11.5px] text-ink-500">
                              {selectedStatement.businessDate} ·{' '}
                              {selectedStatement.reference ?? text('No reference', 'রেফারেন্স নেই')}
                            </p>
                          </div>
                          <div className="text-right">
                            <p
                              className={`text-lg font-semibold ${
                                selectedStatement.amountMinor >= 0 ? 'text-success' : 'text-ink'
                              }`}
                            >
                              {selectedStatement.amountMinor >= 0
                                ? `+${formatMinorBdt(selectedStatement.amountMinor)}`
                                : formatMinorBdt(selectedStatement.amountMinor)}
                            </p>
                            <StatusBadge tone={matchTone(selectedStatement.matchState)} dot>
                              {matchLabel(selectedStatement.matchState, text)}
                            </StatusBadge>
                          </div>
                        </div>

                        {selectedStatement.journalLineId && ledgerMap.get(selectedStatement.journalLineId) && (
                          <div className="mt-2 rounded-lg border border-border bg-ink-50/60 px-2.5 py-2 text-[12px]">
                            {(() => {
                              const linked = ledgerMap.get(selectedStatement.journalLineId);
                              if (!linked) return null;
                              const route = resolveReconciliationSourceRoute(linked);
                              return (
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span>
                                    {text('Linked ERP:', 'যুক্ত ERP:')} <strong>{linked.sourceNumber}</strong> (
                                    {linked.sourceType}) · {linked.businessDate}
                                  </span>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    onClick={() => navigate(route.path)}
                                  >
                                    <ExternalLink className="size-3.5" aria-hidden="true" />{' '}
                                    {text(route.label, route.labelBn)}
                                  </Button>
                                </div>
                              );
                            })()}
                          </div>
                        )}

                        {canManage && workspace.status === 'IN_PROGRESS' && (
                          <div className="mt-3 flex flex-wrap gap-2">
                            {selectedStatement.matchId ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                data-unmatch-stmt-btn=""
                                disabled={busyAction}
                                onClick={() => {
                                  if (selectedStatement.matchId) void handleRemoveMatch(selectedStatement.matchId);
                                }}
                              >
                                <Undo2 className="size-4" aria-hidden="true" /> {text('Remove match', 'মিল সরান')}
                              </Button>
                            ) : (
                              <>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  data-mark-stmt-only-btn=""
                                  disabled={busyAction}
                                  onClick={() =>
                                    void handleSaveMatch(
                                      {
                                        statementLineId: selectedStatement.statementLineId,
                                        journalLineId: null,
                                        state: 'STATEMENT_ONLY',
                                      },
                                      'Marked Statement-Only',
                                      'শুধু স্টেটমেন্টে চিহ্নিত হয়েছে',
                                    )
                                  }
                                >
                                  <AlertTriangle className="size-4" aria-hidden="true" />{' '}
                                  {text('Mark statement-only', 'শুধু স্টেটমেন্ট')}
                                </Button>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  data-mark-stmt-ignore-btn=""
                                  disabled={busyAction}
                                  onClick={() =>
                                    void handleSaveMatch(
                                      {
                                        statementLineId: selectedStatement.statementLineId,
                                        journalLineId: null,
                                        state: 'IGNORED',
                                      },
                                      'Statement line ignored',
                                      'স্টেটমেন্টের লাইন বাদ দেওয়া হয়েছে',
                                    )
                                  }
                                >
                                  <X className="size-4" aria-hidden="true" /> {text('Ignore', 'বাদ দিন')}
                                </Button>
                              </>
                            )}

                            {/* Real ERP entry shortcuts (never mutate ledger in place) */}
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => navigate('/app/expenses')}
                            >
                              <ExternalLink className="size-3.5" aria-hidden="true" />{' '}
                              {text('Record expense', 'খরচ লিখুন')}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => navigate('/app/finance?tab=movements')}
                            >
                              <ExternalLink className="size-3.5" aria-hidden="true" />{' '}
                              {text('Record transfer', 'স্থানান্তর লিখুন')}
                            </Button>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="rounded-xl border border-border bg-card p-4 text-center text-[13px] text-ink-500">
                        {text('Select a statement line to inspect candidates.', 'সম্ভাব্য মিল দেখতে স্টেটমেন্ট লাইন বাছুন।')}
                      </div>
                    )}

                    {/* Suggested Matches */}
                    {selectedStatement && selectedStatement.matchState === null && selectedSuggestions.length > 0 && (
                      <div data-recon-suggestions="" className="rounded-xl border border-border bg-card">
                        <div className="border-b border-border px-3 py-2.5">
                          <p className="text-[13px] font-semibold text-ink">
                            {text('Suggested ERP matches', 'ERP-র সম্ভাব্য মিল')}
                          </p>
                          <p className="text-[11px] text-ink-500">
                            {text(
                              'Deterministic matches ranked by reference, exact amount, and date proximity.',
                              'রেফারেন্স, সমান টাকা ও তারিখের ভিত্তিতে প্রস্তাবিত মিল।',
                            )}
                          </p>
                        </div>
                        <div className="divide-y divide-border">
                          {selectedSuggestions.map(({ suggestion, ledger }) => {
                            const canPair =
                              canManage &&
                              workspace.status === 'IN_PROGRESS' &&
                              ledger.matchState === null &&
                              ledger.amountMinor === selectedStatement.amountMinor;
                            return (
                              <div
                                key={ledger.journalLineId}
                                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="text-[12.5px] font-medium text-ink">
                                      {ledger.sourceNumber} · {ledger.sourceType}
                                    </span>
                                    <StatusBadge tone="teal">
                                      {suggestion.score}% {text('score', 'স্কোর')}
                                    </StatusBadge>
                                  </div>
                                  <p className="truncate text-[11.5px] text-ink-600">
                                    {ledger.businessDate} · {ledger.description}
                                  </p>
                                  <div className="mt-1 flex flex-wrap gap-1">
                                    {suggestion.reasons.map((r) => (
                                      <span
                                        key={`${r.label}-${r.detail}`}
                                        className="rounded bg-ink-50 px-1.5 py-0.5 text-[10.5px] text-ink-600"
                                      >
                                        {r.label}: {r.detail}
                                      </span>
                                    ))}
                                  </div>
                                </div>
                                <div className="flex items-center gap-2">
                                  <span className="text-[12.5px] font-semibold text-ink">
                                    {formatMinorBdt(ledger.amountMinor)}
                                  </span>
                                  {canManage && workspace.status === 'IN_PROGRESS' && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      data-suggestion-match-btn={ledger.journalLineId}
                                      disabled={busyAction || !canPair}
                                      onClick={() =>
                                        void handleSaveMatch(
                                          {
                                            statementLineId: selectedStatement.statementLineId,
                                            journalLineId: ledger.journalLineId,
                                            state: 'MANUAL_MATCHED',
                                          },
                                          'Matched statement to ERP transaction',
                                          'স্টেটমেন্ট ও ERP লেনদেন মিলানো হয়েছে',
                                        )
                                      }
                                    >
                                      <Link2 className="size-3.5" aria-hidden="true" /> {text('Match', 'মিলান')}
                                    </Button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* All In-Period ERP Ledger Rows */}
                    <div data-recon-erp-list="" className="rounded-xl border border-border bg-card">
                      <div className="flex flex-col gap-2 border-b border-border p-3 sm:flex-row sm:items-center">
                        <div className="min-w-0 flex-1">
                          <p className="text-[13px] font-semibold text-ink">
                            {text('In-period ERP ledger entries', 'নির্ধারিত সময়ের ERP লেজার লেনদেন')} (
                            {workspace.ledgerRows.length})
                          </p>
                          <p className="text-[11px] text-ink-500">
                            {text(
                              'Every ledger line in the window must be matched or marked Outstanding.',
                              'এই সময়ের সব লেজার লাইন মিলানো অথবা অপেক্ষমাণ চিহ্নিত করতে হবে।',
                            )}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Input
                            value={ledgerQuery}
                            onChange={(e) => setLedgerQuery(e.target.value)}
                            className="w-full sm:w-40"
                            aria-label={text('Search ledger entries', 'লেজার খুঁজুন')}
                            placeholder={text('Search ledger…', 'লেজার খুঁজুন…')}
                          />
                          <FormSelect
                            className="w-full sm:w-36"
                            value={ledgerFilter}
                            onChange={(e) => setLedgerFilter(e.target.value as LedgerFilter)}
                            options={[
                              { value: 'ALL', label: text('All ledger', 'সব লেজার') },
                              { value: 'UNHANDLED', label: text('Unhandled', 'অমীমাংসিত') },
                              { value: 'MATCHED', label: text('Matched', 'মিলেছে') },
                              { value: 'OUTSTANDING', label: text('Outstanding', 'অপেক্ষমাণ') },
                              { value: 'LEDGER_ONLY', label: text('Ledger only', 'শুধু লেজারে') },
                            ]}
                          />
                        </div>
                      </div>

                      <div className="max-h-[340px] divide-y divide-border overflow-auto scrollbar-thin">
                        {filteredLedgerRows.map((ledger) => {
                          const route = resolveReconciliationSourceRoute(ledger);
                          const canManualMatch =
                            canManage &&
                            workspace.status === 'IN_PROGRESS' &&
                            ledger.matchState === null &&
                            selectedStatement !== null &&
                            selectedStatement.matchState === null &&
                            selectedStatement.amountMinor === ledger.amountMinor;
                          return (
                            <div
                              key={ledger.journalLineId}
                              data-ledger-row={ledger.journalLineId}
                              className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-[12.5px] font-medium text-ink">
                                    {ledger.businessDate} · {ledger.sourceNumber}
                                  </span>
                                  <StatusBadge tone="neutral">{ledger.sourceType}</StatusBadge>
                                  <StatusBadge tone={matchTone(ledger.matchState)} dot>
                                    {matchLabel(ledger.matchState, text)}
                                  </StatusBadge>
                                </div>
                                <p className="mt-0.5 truncate text-[12px] text-ink-600">
                                  {ledger.description}
                                  {ledger.reference ? ` · ${ledger.reference}` : ''}
                                </p>
                              </div>

                              <div className="flex flex-wrap items-center gap-1.5 sm:justify-end">
                                <span
                                  className={`mr-1 text-[12.5px] font-semibold ${
                                    ledger.amountMinor >= 0 ? 'text-success' : 'text-ink'
                                  }`}
                                >
                                  {ledger.amountMinor >= 0
                                    ? `+${formatMinorBdt(ledger.amountMinor)}`
                                    : formatMinorBdt(ledger.amountMinor)}
                                </span>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  data-open-source-btn={ledger.journalLineId}
                                  onClick={() => navigate(route.path)}
                                >
                                  <ExternalLink className="size-3.5" aria-hidden="true" />{' '}
                                  {text('Source', 'উৎস')}
                                </Button>
                                {canManage && workspace.status === 'IN_PROGRESS' && (
                                  <>
                                    {ledger.matchId ? (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        data-unmatch-ledger-btn={ledger.journalLineId}
                                        disabled={busyAction}
                                        onClick={() => {
                                          if (ledger.matchId) void handleRemoveMatch(ledger.matchId);
                                        }}
                                      >
                                        <Undo2 className="size-3.5" aria-hidden="true" /> {text('Clear', 'মুছুন')}
                                      </Button>
                                    ) : (
                                      <>
                                        {canManualMatch && selectedStatement && (
                                          <Button
                                            type="button"
                                            size="sm"
                                            data-manual-match-btn={ledger.journalLineId}
                                            disabled={busyAction}
                                            onClick={() =>
                                              void handleSaveMatch(
                                                {
                                                  statementLineId: selectedStatement.statementLineId,
                                                  journalLineId: ledger.journalLineId,
                                                  state: 'MANUAL_MATCHED',
                                                },
                                                'Manual match saved',
                                                'হাতে মিল সংরক্ষিত হয়েছে',
                                              )
                                            }
                                          >
                                            <Link2 className="size-3.5" aria-hidden="true" /> {text('Match', 'মিলান')}
                                          </Button>
                                        )}
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="outline"
                                          data-mark-outstanding-btn={ledger.journalLineId}
                                          disabled={busyAction}
                                          onClick={() =>
                                            void handleSaveMatch(
                                              {
                                                statementLineId: null,
                                                journalLineId: ledger.journalLineId,
                                                state: 'OUTSTANDING',
                                              },
                                              'Marked Outstanding (in transit)',
                                              'অপেক্ষমাণ (ইন-ট্রানজিট) চিহ্নিত হয়েছে',
                                            )
                                          }
                                        >
                                          {text('Outstanding', 'অপেক্ষমাণ')}
                                        </Button>
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="outline"
                                          data-mark-ledger-only-btn={ledger.journalLineId}
                                          disabled={busyAction}
                                          onClick={() =>
                                            void handleSaveMatch(
                                              {
                                                statementLineId: null,
                                                journalLineId: ledger.journalLineId,
                                                state: 'LEDGER_ONLY',
                                              },
                                              'Marked Ledger-Only',
                                              'শুধু লেজারে চিহ্নিত হয়েছে',
                                            )
                                          }
                                        >
                                          {text('Ledger-only', 'শুধু লেজার')}
                                        </Button>
                                      </>
                                    )}
                                  </>
                                )}
                              </div>
                            </div>
                          );
                        })}

                        {filteredLedgerRows.length === 0 && (
                          <div className="px-4 py-8 text-center text-[12.5px] text-ink-500">
                            {text('No ERP ledger rows match your filters.', 'কোনো ERP লেজার লেনদেন পাওয়া যায়নি।')}
                          </div>
                        )}
                      </div>
                    </div>
                  </section>
                </div>
              </>
            )}
          </>
        )}

        {tab === 'history' && (
          <div data-recon-history-tab="" className="space-y-3 p-3">
            <div className="flex flex-wrap items-end gap-2">
              <div className="w-full sm:w-56">
                <AppSelect
                  label={text('Account filter', 'হিসাব বাছুন')}
                  value={historyAccountId}
                  options={historyAccountOptions}
                  onChange={(val) => {
                    setHistoryAccountId(val);
                    void fetchHistory({ accountId: val });
                  }}
                />
              </div>
              <div className="w-full sm:w-40">
                <AppSelect
                  label={text('Status filter', 'অবস্থা বাছুন')}
                  value={historyStatus}
                  options={[
                    { value: 'ALL', label: text('All statuses', 'সব অবস্থা') },
                    { value: 'IN_PROGRESS', label: text('In progress', 'চলমান') },
                    { value: 'COMPLETED', label: text('Completed', 'সম্পন্ন') },
                  ]}
                  onChange={(val) => {
                    const nextSt = val as 'ALL' | ServerReconciliationStatus;
                    setHistoryStatus(nextSt);
                    void fetchHistory({ status: nextSt });
                  }}
                />
              </div>
              <Input
                value={historySearch}
                onChange={(e) => setHistorySearch(e.target.value)}
                className="w-full sm:w-48"
                aria-label={text('Search history', 'ইতিহাস খুঁজুন')}
                placeholder={text('REC-000001 or account…', 'নম্বর বা হিসাব…')}
              />
              <Input
                type="date"
                value={historyFromDate}
                onChange={(e) => setHistoryFromDate(e.target.value)}
                className="w-full sm:w-40"
                aria-label={text('From date', 'শুরুর তারিখ')}
              />
              <Input
                type="date"
                value={historyToDate}
                onChange={(e) => setHistoryToDate(e.target.value)}
                className="w-full sm:w-40"
                aria-label={text('To date', 'শেষ তারিখ')}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={loadingHistory}
                onClick={() => void fetchHistory()}
              >
                <Search className="size-3.5" aria-hidden="true" /> {text('Apply', 'খুঁজুন')}
              </Button>
            </div>

            <div className="overflow-x-auto">
            <Table data-erp-table="">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="pl-4 text-xs">{text('Reconciliation', 'হিসাব মিলানো')}</TableHead>
                  <TableHead className="text-xs">{text('Account', 'হিসাব')}</TableHead>
                  <TableHead className="text-right text-xs">{text('Difference', 'পার্থক্য')}</TableHead>
                  <TableHead className="text-xs">{text('Status', 'অবস্থা')}</TableHead>
                  <TableHead className="text-xs">{text('Completed / Version', 'সম্পন্ন / সংস্করণ')}</TableHead>
                  <TableHead className="pr-4 text-right text-xs">{text('Action', 'কাজ')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {historyList.rows.map((row: ServerReconciliationListRow) => (
                  <TableRow key={row.id} data-history-row={row.id} className="text-[13px]">
                    <TableCell className="py-2 pl-4">
                      <p className="font-medium text-ink">{row.number}</p>
                      <p data-table-helper="" className="text-[11px] text-ink-400">
                        {row.fromDate} → {row.toDate}
                      </p>
                    </TableCell>
                    <TableCell className="py-2">
                      <p className="font-medium text-ink">{row.accountName}</p>
                      <p data-table-helper="" className="text-[11px] text-ink-400">
                        {row.accountType}
                      </p>
                    </TableCell>
                    <TableCell
                      className={`py-2 text-right font-medium ${
                        row.differenceMinor === 0
                          ? 'text-success'
                          : row.differenceMinor !== null
                            ? 'text-danger'
                            : 'text-ink-500'
                      }`}
                    >
                      {row.differenceMinor !== null ? formatMinorBdt(row.differenceMinor) : '—'}
                    </TableCell>
                    <TableCell className="py-2">
                      <StatusBadge tone={row.status === 'COMPLETED' ? 'success' : 'warning'} dot>
                        {row.status === 'COMPLETED' ? text('Completed', 'সম্পন্ন') : text('In progress', 'চলমান')}
                      </StatusBadge>
                    </TableCell>
                    <TableCell className="py-2 text-ink-600">
                      <span>{row.completedAt ? row.completedAt.slice(0, 10) : '—'}</span>
                      <span data-table-helper="" className="block text-[11px] text-ink-400">
                        v{row.version}
                      </span>
                    </TableCell>
                    <TableCell className="py-2 pr-4 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          data-open-recon-btn={row.id}
                          onClick={() => void loadWorkspaceById(row.id, { switchToReconcile: true, syncUrl: true })}
                        >
                          {text('Open', 'খুলুন')}
                        </Button>
                        {canReopen && row.status === 'COMPLETED' && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => openReopenDialog({ id: row.id, number: row.number, version: row.version })}
                          >
                            <RotateCcw className="size-3.5" aria-hidden="true" /> {text('Reopen', 'পুনরায় খুলুন')}
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
                {historyList.rows.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="py-8 text-center text-[13px] text-ink-500">
                      {loadingHistory
                        ? text('Loading history…', 'ইতিহাস লোড হচ্ছে…')
                        : text('No reconciliations found.', 'কোনো রিকনসিলিয়েশন পাওয়া যায়নি।')}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
            </div>

            {historyList.page.hasMore && historyList.page.nextCursor && (
              <div className="flex justify-center pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={loadingMoreHistory}
                  onClick={() => void fetchHistory({ cursor: historyList.page.nextCursor, append: true })}
                >
                  {loadingMoreHistory ? text('Loading…', 'লোড হচ্ছে…') : text('Load more', 'আরো দেখুন')}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Start Reconciliation Dialog */}
      <Dialog open={startOpen} onOpenChange={setStartOpen}>
        <DialogContent data-start-recon-dialog="" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{text('Start reconciliation', 'নতুন রিকনসিলিয়েশন শুরু করুন')}</DialogTitle>
            <DialogDescription>
              {text(
                'Choose an eligible Cash, Bank, or MFS account and open date window.',
                'একটি ক্যাশ, ব্যাংক বা MFS হিসাব এবং খোলা হিসাবকালের তারিখ নির্বাচন করুন।',
              )}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleStartSubmit(e)} className="space-y-3">
            <div>
              <label htmlFor="start-recon-account" className="text-xs font-medium text-ink">
                {text('Account', 'হিসাব')}
              </label>
              <AppSelect
                id="start-recon-account"
                label={text('Select account', 'হিসাব বাছুন')}
                className="mt-1"
                value={startAccountId}
                options={startEligibleAccounts.map((a) => ({ value: a.id, label: `${a.name} (${a.type})` }))}
                onChange={(val) => {
                  setStartAccountId(val);
                  startOpRef.current = generateOperationId();
                }}
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="start-recon-from" className="text-xs font-medium text-ink">
                  {text('From date', 'শুরুর তারিখ')}
                </label>
                <Input
                  id="start-recon-from"
                  type="date"
                  className="mt-1"
                  value={startFromDate}
                  onChange={(e) => {
                    setStartFromDate(e.target.value);
                    startOpRef.current = generateOperationId();
                  }}
                />
              </div>
              <div>
                <label htmlFor="start-recon-to" className="text-xs font-medium text-ink">
                  {text('To date', 'শেষ তারিখ')}
                </label>
                <Input
                  id="start-recon-to"
                  type="date"
                  className="mt-1"
                  value={startToDate}
                  onChange={(e) => {
                    setStartToDate(e.target.value);
                    startOpRef.current = generateOperationId();
                  }}
                />
              </div>
            </div>
            {startError && (
              <p role="alert" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-xs text-danger">
                {startError}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => setStartOpen(false)}>
                {text('Cancel', 'বাতিল')}
              </Button>
              <Button type="submit" size="sm" data-confirm-start-recon-btn="" disabled={startBusy}>
                {startBusy ? text('Starting…', 'শুরু হচ্ছে…') : text('Start session', 'সেশন শুরু করুন')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Upload & Review Statement Dialog */}
      <Dialog open={uploadOpen} onOpenChange={setUploadOpen}>
        <DialogContent data-upload-statement-dialog="" className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>{text('Upload & confirm statement', 'স্টেটমেন্ট আপলোড ও নিশ্চিত করুন')}</DialogTitle>
            <DialogDescription>
              {text(
                'Upload CSV/TXT for automatic parsing, or archive a PDF statement privately in R2 and enter/review lines manually.',
                'CSV/TXT ফাইল সরাসরি পার্স করুন, অথবা PDF নিরাপদে সংরক্ষণ করে হাতে লাইন যোগ/যাচাই করুন।',
              )}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={(e) => void handleConfirmStatement(e)} className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-ink-50/40 p-3">
              <div>
                <p className="text-xs font-semibold text-ink">
                  {preview
                    ? `${preview.fileName} (${preview.parseStatus})`
                    : text('Choose statement file (.csv, .txt, .pdf)', 'স্টেটমেন্ট ফাইল বাছুন (.csv, .txt, .pdf)')}
                </p>
                <p className="text-[11px] text-ink-500">
                  {text('Maximum file size 5 MB · Stored encrypted in R2', 'সর্বোচ্চ ৫ মেগাবাইট · R2-তে সংরক্ষিত')}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  ref={fileInputRef}
                  id="recon-statement-file-input"
                  type="file"
                  accept=".csv,.txt,.pdf,text/csv,text/plain,application/pdf"
                  className="sr-only"
                  disabled={uploadBusy || confirmBusy}
                  onChange={(e) => void handleFilePicked(e)}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={uploadBusy || confirmBusy}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <FileUp className="size-3.5" aria-hidden="true" />{' '}
                  {uploadBusy ? text('Uploading…', 'আপলোড হচ্ছে…') : text('Select file', 'ফাইল বাছুন')}
                </Button>
              </div>
            </div>

            {preview && preview.problems.length > 0 && (
              <div
                role="status"
                data-statement-problems=""
                className="rounded-lg border border-warning/40 bg-warning-bg px-3 py-2 text-xs text-warning"
              >
                {preview.problems.some((p) => p.code === 'PDF_EXTRACTION_UNSUPPORTED') && (
                  <p className="mb-1 font-semibold">
                    {text(
                      'PDF archived in R2 safely. Server PDF text extraction is unsupported — add statement rows manually below or upload a CSV/TXT export.',
                      'PDF ফাইলটি R2-তে সংরক্ষিত হয়েছে। সার্ভার PDF থেকে লেখা পড়তে পারে না — নিচে হাতে লাইন যোগ করুন অথবা CSV/TXT দিন।',
                    )}
                  </p>
                )}
                <ul className="list-disc space-y-0.5 pl-4">
                  {preview.problems.slice(0, 8).map((p, idx) => (
                    <li key={`${p.code}-${idx}`}>
                      [{p.code}] {p.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {preview && (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="preview-opening-balance" className="text-xs font-medium text-ink">
                      {text('Opening balance (BDT)', 'শুরুর জের (টাকা)')}
                    </label>
                    <Input
                      id="preview-opening-balance"
                      value={previewOpeningText}
                      onChange={(e) => {
                        setPreviewOpeningText(e.target.value);
                        confirmOpRef.current = generateOperationId();
                      }}
                      placeholder="1000.00"
                      className="mt-1"
                    />
                  </div>
                  <div>
                    <label htmlFor="preview-closing-balance" className="text-xs font-medium text-ink">
                      {text('Closing balance (BDT)', 'শেষ জের (টাকা)')}
                    </label>
                    <Input
                      id="preview-closing-balance"
                      value={previewClosingText}
                      onChange={(e) => {
                        setPreviewClosingText(e.target.value);
                        confirmOpRef.current = generateOperationId();
                      }}
                      placeholder="1350.00"
                      className="mt-1"
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-semibold text-ink">
                      {text('Statement lines to confirm', 'নিশ্চিত করার লাইনসমূহ')} ({editableLines.length})
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-add-preview-line-btn=""
                      onClick={handleAddManualPreviewLine}
                    >
                      <Plus className="size-3.5" aria-hidden="true" /> {text('Add line', 'লাইন যোগ')}
                    </Button>
                  </div>

                  <div className="max-h-72 space-y-2 overflow-y-auto rounded-lg border border-border p-2 scrollbar-thin">
                    {editableLines.slice(0, 200).map((row, idx) => (
                      <div
                        key={`${row.lineNo}-${idx}`}
                        data-preview-line-row={idx}
                        className="grid items-center gap-2 border-b border-border/60 pb-2 last:border-b-0 last:pb-0 sm:grid-cols-12"
                      >
                        <div className="sm:col-span-3">
                          <Input
                            type="date"
                            aria-label={`Line ${row.lineNo} date`}
                            value={row.businessDate}
                            onChange={(e) => handleUpdatePreviewLine(idx, { businessDate: e.target.value })}
                          />
                        </div>
                        <div className="sm:col-span-4">
                          <Input
                            aria-label={`Line ${row.lineNo} description`}
                            value={row.description}
                            placeholder={text('Description', 'বিবরণ')}
                            onChange={(e) => handleUpdatePreviewLine(idx, { description: e.target.value })}
                          />
                        </div>
                        <div className="sm:col-span-2">
                          <Input
                            aria-label={`Line ${row.lineNo} reference`}
                            value={row.reference}
                            placeholder={text('Ref', 'রেফ')}
                            onChange={(e) => handleUpdatePreviewLine(idx, { reference: e.target.value })}
                          />
                        </div>
                        <div className="sm:col-span-2">
                          <Input
                            aria-label={`Line ${row.lineNo} amount`}
                            value={row.amountText}
                            placeholder="-150.00"
                            onChange={(e) => handleUpdatePreviewLine(idx, { amountText: e.target.value })}
                          />
                        </div>
                        <div className="flex justify-end sm:col-span-1">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            aria-label={`Remove line ${row.lineNo}`}
                            onClick={() => handleRemovePreviewLine(idx)}
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                          </Button>
                        </div>
                      </div>
                    ))}
                    {editableLines.length > 200 && (
                      <p className="text-center text-[11px] text-ink-500">
                        {text(
                          `Showing first 200 of ${editableLines.length} lines (all lines will be confirmed).`,
                          `${editableLines.length}টির মধ্যে প্রথম ২০০টি দেখানো হচ্ছে (সবগুলোই নিশ্চিত হবে)।`,
                        )}
                      </p>
                    )}
                    {editableLines.length === 0 && (
                      <p className="py-4 text-center text-xs text-ink-500">
                        {text('Click "Add line" to add statement rows manually.', 'হাতে লাইন যোগ করতে "লাইন যোগ" চাপুন।')}
                      </p>
                    )}
                  </div>
                </div>
              </>
            )}

            {uploadError && (
              <p role="alert" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-xs text-danger">
                {uploadError}
              </p>
            )}

            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => setUploadOpen(false)}>
                {text('Cancel', 'বাতিল')}
              </Button>
              <Button
                type="submit"
                size="sm"
                data-confirm-statement-btn=""
                disabled={!preview || (editableLines.length === 0 && !previewClosingText.trim()) || uploadBusy || confirmBusy}
              >
                {confirmBusy ? text('Confirming…', 'নিশ্চিত হচ্ছে…') : text('Confirm & auto-match', 'নিশ্চিত ও অটো-ম্যাচ')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Complete Reconciliation Dialog */}
      <Dialog open={completeOpen} onOpenChange={setCompleteOpen}>
        <DialogContent data-complete-recon-dialog="" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{text('Complete reconciliation', 'রিকনসিলিয়েশন সম্পন্ন করুন')}</DialogTitle>
            <DialogDescription>
              {text(
                'Confirm the statement closing balance matches the reconciled ERP balance with zero unresolved items.',
                'সব লাইন যাচাই শেষে স্টেটমেন্ট ও মেলানো ERP জের সমান নিশ্চিত করে সম্পন্ন করুন।',
              )}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleCompleteSubmit(e)} className="space-y-3">
            {workspace && (
              <div className="rounded-lg border border-border bg-ink-50/50 p-3 text-xs">
                <div className="flex justify-between">
                  <span className="text-ink-500">{text('Reconciled ERP balance', 'মেলানো ERP জের')}</span>
                  <span className="font-semibold text-ink">
                    {formatMinorBdt(workspace.summary.reconciledBalanceMinor)}
                  </span>
                </div>
                <div className="mt-1 flex justify-between">
                  <span className="text-ink-500">{text('Difference', 'পার্থক্য')}</span>
                  <span
                    className={`font-semibold ${
                      completeDiffPreview === 0 ? 'text-success' : 'text-danger'
                    }`}
                  >
                    {completeDiffPreview === null ? '—' : formatMinorBdt(completeDiffPreview)}
                  </span>
                </div>
              </div>
            )}
            <div>
              <label htmlFor="complete-closing-balance" className="text-xs font-medium text-ink">
                {text('Statement closing balance (BDT)', 'স্টেটমেন্টের শেষ জের (টাকা)')}
              </label>
              <Input
                id="complete-closing-balance"
                className="mt-1"
                value={completeClosingText}
                onChange={(e) => {
                  setCompleteClosingText(e.target.value);
                  completeOpRef.current = generateOperationId();
                }}
              />
            </div>
            <div>
              <label htmlFor="complete-recon-note" className="text-xs font-medium text-ink">
                {text('Closing note (optional)', 'মন্তব্য (ঐচ্ছিক)')}
              </label>
              <Input
                id="complete-recon-note"
                className="mt-1"
                value={completeNote}
                onChange={(e) => {
                  setCompleteNote(e.target.value);
                  completeOpRef.current = generateOperationId();
                }}
                placeholder={text('Month-end statement verified', 'মাস শেষের স্টেটমেন্ট যাচাইকৃত')}
              />
            </div>
            {completeError && (
              <p role="alert" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-xs text-danger">
                {completeError}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => setCompleteOpen(false)}>
                {text('Cancel', 'বাতিল')}
              </Button>
              <Button type="submit" size="sm" data-confirm-complete-recon-btn="" disabled={completeBusy}>
                {completeBusy ? text('Completing…', 'সম্পন্ন হচ্ছে…') : text('Confirm & complete', 'নিশ্চিত ও সম্পন্ন')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Reopen Reconciliation Dialog */}
      <Dialog open={Boolean(reopenTarget)} onOpenChange={(open) => !open && setReopenTarget(null)}>
        <DialogContent data-reopen-recon-dialog="" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {text('Reopen', 'পুনরায় খুলুন')} {reopenTarget?.number}
            </DialogTitle>
            <DialogDescription>
              {text(
                'Provide an audit reason to return this completed reconciliation to IN_PROGRESS.',
                'সম্পন্ন রিকনসিলিয়েশন পুনরায় খোলার কারণ লিখুন।',
              )}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleReopenSubmit(e)} className="space-y-3">
            <div>
              <label htmlFor="reopen-recon-reason" className="text-xs font-medium text-ink">
                {text('Reason', 'কারণ')}
              </label>
              <Input
                id="reopen-recon-reason"
                className="mt-1"
                value={reopenReason}
                onChange={(e) => {
                  setReopenReason(e.target.value);
                  reopenOpRef.current = generateOperationId();
                }}
                placeholder={text('Need to include late bank adjustment', 'নতুন ব্যাংক সমন্বয় যোগ করতে হবে')}
              />
            </div>
            {reopenError && (
              <p role="alert" className="rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-xs text-danger">
                {reopenError}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => setReopenTarget(null)}>
                {text('Cancel', 'বাতিল')}
              </Button>
              <Button type="submit" size="sm" data-confirm-reopen-recon-btn="" disabled={reopenBusy}>
                {reopenBusy ? text('Reopening…', 'খোলা হচ্ছে…') : text('Reopen session', 'পুনরায় খুলুন')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
