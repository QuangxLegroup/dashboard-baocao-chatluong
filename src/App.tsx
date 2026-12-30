import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Cpu,
  Factory,
  Filter,
  Layers,
  RefreshCw,
  ShieldAlert,
  Sliders,
} from 'lucide-react';
import { AppSidebar } from './components/AppSidebar';
import { ChartsSection } from './components/ChartsSection';
import {
  getCurrentMonthNumber,
  getCurrentYearNumber,
  type DatePeriodValue,
} from './components/DatePeriodFilter';
import { FactoryOverviewDashboard } from './components/FactoryOverviewDashboard';
import { FilterBar } from './components/FilterBar';
import { HeaderBar } from './components/HeaderBar';
import { IncomingComponentQualityPage } from './components/IncomingComponentQualityPage';
import { IncomingMaterialQualityPage } from './components/IncomingMaterialQualityPage';
import { KpiCards } from './components/KpiCards';
import { OrderDetailModal } from './components/OrderDetailModal';
import { OrdersTable } from './components/OrdersTable';
import type { ActiveDepartmentSnapshot } from './components/DepartmentPpmDashboard';
import { QualityNoticesPage } from './components/QualityNoticesPage';
import { StageDefectsPage } from './components/StageDefectsPage';
import {
  buildRouteUrl,
  resolveLocationFromUrl,
  ROUTE_MAP,
  type ResolvedLocation,
} from './config/routes';
import { getBrandConfig, loadConnectionSettings } from './config/runtimeEnv';
import {
  QC_INSPECTION_MAP,
  QC_PD_DETAIL_MAP,
  QC_STATUS_MAP,
} from './constants/qcDefinitions';
import { mapSapRowsToQcOrders, normalizeSapDate } from './services/qcFieldMapper';
import {
  getQcBrowserCacheKey,
  readGrpoMaterialsBrowserSnapshot,
  readMesBrowserSnapshot,
  readNgComponentsBrowserSnapshot,
  readNgMaterialsBrowserSnapshot,
  readNoticesBrowserSnapshot,
  readQcBrowserSnapshot,
  readStageWastesBrowserSnapshot,
  writeGrpoMaterialsBrowserSnapshot,
  writeMesBrowserSnapshot,
  writeNgComponentsBrowserSnapshot,
  writeNgMaterialsBrowserSnapshot,
  writeNoticesBrowserSnapshot,
  writeQcBrowserSnapshot,
  writeStageWastesBrowserSnapshot,
} from './services/qcBrowserCache';
import {
  DEFAULT_DASHBOARD_TARGETS_CLIENT,
  fetchDashboardTargets,
  fetchMesNgComponents,
  fetchMesNgMaterials,
  fetchMesOperationalTasks,
  fetchMesStageWastes,
  fetchQcOrdersFromSap,
  fetchQualityNoticesFromSap,
  fetchSapGrpoMaterialReceipts,
  fetchServerHealth,
  normalizeDashboardTargets,
  saveDashboardTargets,
  type SapFetchError,
} from './services/sapClient';
import { filterGrpoReceiptsByDate, isIncludedNgWarehouseCode } from './services/incomingMaterialMapper';
import { isIncomingComponentSapOrder, isNgVtWarehouseCode } from './services/incomingComponentMapper';
import type {
  AppPageId,
  AppRouteId,
  DashboardTargetsConfig,
  DashboardTargetsPatch,
  DashboardViewMode,
  DatePreset,
  DepartmentPpmMetric,
  MesNgComponentsResult,
  MesNgMaterialsResult,
  MesOperationalTasksResult,
  MesStageWastesResult,
  MesSyncProgress,
  QcFilterState,
  QcInspectionCode,
  QcOrder,
  QcPdDetailCode,
  QcStatusCode,
  SapConnectionSettings,
  SapGrpoMaterialReceiptsResult,
  SapHealthInfo,
} from './types/qc';
import {
  extractFilterOptions,
  filterOrdersByDate,
  resolveDateBounds,
  selectQcDashboardData,
} from './utils/qcAnalytics';
import {
  extractCoveredFullMonthKeys,
  getCurrentMonthRangeIso,
  getMonthRangeIso,
  getSpannedMonthKeys,
  hasAllExpectedYearMonths,
  isContiguousMonthKeys,
  isWindowCoveredByCache,
  mergeMonthKeySets,
  mergeRowsForMonthKeys,
} from './utils/qcMonthCache';
import { createStaleRevalidator } from './utils/staleRevalidator';

const TAB_RETURN_MIN_INTERVAL_MS = 30_000;

function formatIsoLocal(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function mergeRowsForDateWindow(
  existingRows: Record<string, unknown>[],
  updatedRows: Record<string, unknown>[],
  range: { from: string; to: string },
  mapping: SapConnectionSettings['fieldMapping']
): Record<string, unknown>[] {
  if (!range.from || !range.to || existingRows.length === 0) return updatedRows;

  const dateFields = [
    ...new Set([
      'U_FilterDate',
      mapping.docDate,
      'U_PlannedDate',
      'U_DocDate',
      'DocDate',
      'CreateDate',
      'UpdateDate',
      'NgayCT',
      'NgayChungTu',
    ]),
  ];
  const getDate = (row: Record<string, unknown>) => {
    for (const field of dateFields) {
      if (!field) continue;
      const date = normalizeSapDate(row[field]).iso;
      if (date) return date;
    }
    return '';
  };
  const keepExisting = existingRows.filter((row) => {
    const date = getDate(row);
    return !date || date < range.from || date > range.to;
  });
  const datedUpdates: Record<string, unknown>[] = [];
  const updatedUndatedCounts = new Map<string, number>();
  const existingUndatedCounts = new Map<string, number>();
  existingRows.forEach((row) => {
    const date = getDate(row);
    if (!date) {
      const key = JSON.stringify(row);
      existingUndatedCounts.set(key, (existingUndatedCounts.get(key) || 0) + 1);
    }
  });
  updatedRows.forEach((row) => {
    const date = getDate(row);
    if (date) {
      if (date < range.from || date > range.to) return;
      datedUpdates.push(row);
      return;
    }
    const key = JSON.stringify(row);
    const seenCount = updatedUndatedCounts.get(key) || 0;
    const existingCount = existingUndatedCounts.get(key) || 0;
    if (seenCount >= existingCount) datedUpdates.push(row);
    updatedUndatedCounts.set(key, seenCount + 1);
  });

  return [...keepExisting, ...datedUpdates];
}

function resolveRequestWindow(
  preset: DatePreset,
  customFrom: string,
  customTo: string,
  lookbackDays = 365,
  dateMonth?: number,
  dateYear?: number
): { from: string; to: string } | null {
  const today = new Date();
  const todayIso = formatIsoLocal(today);
  const shiftDays = (delta: number) => {
    const d = new Date(today);
    d.setDate(d.getDate() - delta);
    return formatIsoLocal(d);
  };

  if (preset === 'year') {
    return resolveDateBounds('year', '', '', undefined, dateYear);
  }
  if (preset === 'month') {
    return resolveDateBounds('month', '', '', dateMonth, dateYear);
  }
  if (preset === 'today') {
    return { from: todayIso, to: todayIso };
  }
  if (preset === '7d') {
    return { from: shiftDays(6), to: todayIso };
  }
  if (preset === '30d') {
    return { from: shiftDays(29), to: todayIso };
  }
  if (preset === '90d') {
    return { from: shiftDays(89), to: todayIso };
  }
  if (preset === 'all') {
    const days = lookbackDays > 0 ? lookbackDays : 365;
    return { from: shiftDays(days), to: todayIso };
  }
  if (preset === 'custom') {
    const validFrom = /^\d{4}-\d{2}-\d{2}$/.test(customFrom) ? customFrom : '';
    const validTo = /^\d{4}-\d{2}-\d{2}$/.test(customTo) ? customTo : '';
    if (!validFrom && !validTo) return null;
    return {
      from: validFrom || shiftDays(29),
      to: validTo || todayIso,
    };
  }
  return resolveDateBounds('month', '', '', dateMonth, dateYear);
}

const createInitialFilters = (): QcFilterState => ({
  search: '',
  datePreset: 'month',
  dateMonth: getCurrentMonthNumber(),
  dateYear: getCurrentYearNumber(),
  dateFrom: '',
  dateTo: '',
  inspectionCode: 'ALL',
  detailCode: 'ALL',
  statusCode: 'ALL',
  department: '',
  warehouse: '',
  stageCode: '',
  requestedFilter: 'ALL',
});

const EMPTY_MES_DATA: MesOperationalTasksResult = {
  sourceMode: 'none',
  sourceLabel: 'Chưa nạp dữ liệu sản lượng',
  apiConfigured: false,
  apiHost: '',
  fileName: '',
  note: '',
  tasks: [],
  taskCount: 0,
  totalUsedQuantity: 0,
  totalRemainingQuantity: 0,
  totalPlannedQuantity: 0,
  cached: false,
  latencyMs: 0,
  updatedAt: '',
};

const EMPTY_STAGE_WASTES_DATA: MesStageWastesResult = {
  sourceMode: 'none',
  sourceLabel: 'Chưa nạp dữ liệu NG MES',
  apiConfigured: false,
  apiHost: '',
  stageWasteTasks: [],
  wasteTaskCount: 0,
  totalWastes: 0,
  cached: false,
  latencyMs: 0,
  updatedAt: '',
};

const EMPTY_NG_MATERIALS_DATA: MesNgMaterialsResult = {
  sourceMode: 'none',
  sourceLabel: 'Chưa nạp dữ liệu kho NG Nguyên vật liệu',
  apiConfigured: false,
  apiHost: '',
  items: [],
  itemCount: 0,
  totalQuantity: 0,
  warehouses: [],
  cached: false,
  latencyMs: 0,
  updatedAt: '',
};

const EMPTY_NG_COMPONENTS_DATA: MesNgComponentsResult = {
  sourceMode: 'none',
  sourceLabel: 'Chưa nạp dữ liệu kho NG_VT Linh kiện',
  apiConfigured: false,
  apiHost: '',
  warehouseNumber: 'NG_VT',
  items: [],
  itemCount: 0,
  totalQuantity: 0,
  excludedInTechnologiesCount: 0,
  technologyCodesCount: 0,
  cached: false,
  latencyMs: 0,
  updatedAt: '',
};

const EMPTY_GRPO_MATERIALS_DATA: SapGrpoMaterialReceiptsResult = {
  year: new Date().getFullYear(),
  sourceUsed: 'PurchaseDeliveryNotes',
  items: [],
  itemCount: 0,
  totalQuantity: 0,
  openCount: 0,
  closedCount: 0,
  cached: false,
  fetchedAt: '',
};

const STORAGE_PPM_TARGET_KEY = 'legroup_qc_ppm_target_v1';
const STORAGE_DASHBOARD_TARGETS_KEY = 'legroup_qc_dashboard_targets_v1';

function readInitialDashboardTargets(): DashboardTargetsConfig {
  if (typeof window === 'undefined') return DEFAULT_DASHBOARD_TARGETS_CLIENT;
  try {
    const raw = window.localStorage.getItem(STORAGE_DASHBOARD_TARGETS_KEY);
    if (raw) {
      return normalizeDashboardTargets(JSON.parse(raw));
    }
    const legacySaved = Number(window.localStorage.getItem(STORAGE_PPM_TARGET_KEY));
    if (Number.isFinite(legacySaved) && legacySaved > 0) {
      return {
        ...DEFAULT_DASHBOARD_TARGETS_CLIENT,
        factoryNgPpm: legacySaved,
      };
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_DASHBOARD_TARGETS_CLIENT;
}

function writeDashboardTargetsMirror(targets: DashboardTargetsConfig): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_DASHBOARD_TARGETS_KEY, JSON.stringify(targets));
    window.localStorage.setItem(STORAGE_PPM_TARGET_KEY, String(targets.factoryNgPpm));
  } catch {
    // ignore storage errors
  }
}

export function App() {
  const brand = useMemo(() => getBrandConfig(), []);

  const [locationState, setLocationState] = useState<ResolvedLocation>(() => {
    if (typeof window === 'undefined') return { routeId: 'stage-defects', departmentSlug: '' };
    return resolveLocationFromUrl(window.location.pathname, window.location.hostname);
  });
  const activeRoute: AppRouteId = locationState.routeId;
  const activeDepartmentSlug = locationState.departmentSlug;
  const activeRouteDef = ROUTE_MAP[activeRoute];
  const activePage: AppPageId = activeRouteDef.page;
  const viewMode: DashboardViewMode = activeRouteDef.qcViewMode ?? 'factory';
  const noticeSubView: 'overview' | 'departments' = activeRouteDef.noticeSubView ?? 'overview';

  const [sidebarCollapsed, setSidebarCollapsed] = useState(true);
  const [settings, setSettings] = useState<SapConnectionSettings>(() => loadConnectionSettings());
  const [health, setHealth] = useState<SapHealthInfo | null>(null);

  const navigateToRoute = useCallback(
    (nextRoute: AppRouteId, queryParams?: Record<string, string>, nextDepartmentSlug = '') => {
      const cleanSlug = nextRoute === 'notices-departments' ? nextDepartmentSlug : '';
      setLocationState({ routeId: nextRoute, departmentSlug: cleanSlug });
      if (typeof window === 'undefined') return;
      const targetUrl = buildRouteUrl(nextRoute, queryParams, cleanSlug);
      const currentFull = `${window.location.pathname}${window.location.search}`;
      if (currentFull !== targetUrl) {
        window.history.pushState({ route: nextRoute, departmentSlug: cleanSlug }, '', targetUrl);
      }
    },
    []
  );

  // Chuẩn hóa URL khi mở trang gốc "/" hoặc subdomain riêng bộ phận (VD: han.legroup.local) và lắng nghe Back/Forward
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const resolved = resolveLocationFromUrl(window.location.pathname, window.location.hostname);
    const canonicalPath = buildRouteUrl(resolved.routeId, undefined, resolved.departmentSlug);
    if (window.location.pathname !== canonicalPath) {
      window.history.replaceState(
        { route: resolved.routeId, departmentSlug: resolved.departmentSlug },
        '',
        `${canonicalPath}${window.location.search}`
      );
    }

    const onPopState = () => {
      const next = resolveLocationFromUrl(window.location.pathname, window.location.hostname);
      setLocationState(next);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // State cho trang 2: Thông báo chất lượng (@GNSPL) & MES Operational tasks (PPM)
  const [noticeRawRows, setNoticeRawRows] = useState<Record<string, unknown>[]>([]);
  const [noticeColumns, setNoticeColumns] = useState<string[]>([]);
  const [noticeSourceUsed, setNoticeSourceUsed] = useState('');
  const [noticeSyncedAt, setNoticeSyncedAt] = useState('');
  const [noticeLoading, setNoticeLoading] = useState(false);
  const [noticeError, setNoticeError] = useState('');
  const [noticesLoadedOnce, setNoticesLoadedOnce] = useState(false);
  const [mesData, setMesData] = useState<MesOperationalTasksResult>(EMPTY_MES_DATA);
  const [mesLoading, setMesLoading] = useState(false);
  const [mesError, setMesError] = useState('');
  const [mesSyncProgress, setMesSyncProgress] = useState<MesSyncProgress | null>(null);
  const [mesLoadedOnce, setMesLoadedOnce] = useState(false);
  const [mesHydrated, setMesHydrated] = useState(false);
  const [stageWasteData, setStageWasteData] = useState<MesStageWastesResult>(EMPTY_STAGE_WASTES_DATA);
  const [stageWasteLoading, setStageWasteLoading] = useState(false);
  const [stageWasteError, setStageWasteError] = useState('');
  const [stageWasteLoadedOnce, setStageWasteLoadedOnce] = useState(false);
  const [stageWasteHydrated, setStageWasteHydrated] = useState(false);
  const [ngMaterialsData, setNgMaterialsData] = useState<MesNgMaterialsResult>(EMPTY_NG_MATERIALS_DATA);
  const [ngMaterialsLoading, setNgMaterialsLoading] = useState(false);
  const [ngMaterialsError, setNgMaterialsError] = useState('');
  const [ngMaterialsLoadedOnce, setNgMaterialsLoadedOnce] = useState(false);
  const [ngMaterialsHydrated, setNgMaterialsHydrated] = useState(false);
  const [ngComponentsData, setNgComponentsData] = useState<MesNgComponentsResult>(EMPTY_NG_COMPONENTS_DATA);
  const [ngComponentsLoading, setNgComponentsLoading] = useState(false);
  const [ngComponentsError, setNgComponentsError] = useState('');
  const [ngComponentsLoadedOnce, setNgComponentsLoadedOnce] = useState(false);
  const [ngComponentsHydrated, setNgComponentsHydrated] = useState(false);
  const [grpoMaterialsData, setGrpoMaterialsData] = useState<SapGrpoMaterialReceiptsResult>(
    EMPTY_GRPO_MATERIALS_DATA
  );
  const [grpoMaterialsLoading, setGrpoMaterialsLoading] = useState(false);
  const [grpoMaterialsError, setGrpoMaterialsError] = useState('');
  const [grpoMaterialsLoadedOnce, setGrpoMaterialsLoadedOnce] = useState(false);
  const [grpoMaterialsHydrated, setGrpoMaterialsHydrated] = useState(false);
  const [dashboardTargets, setDashboardTargets] = useState<DashboardTargetsConfig>(
    readInitialDashboardTargets
  );
  const ppmTarget = dashboardTargets.factoryNgPpm;
  const [departmentPpmSnapshot, setDepartmentPpmSnapshot] = useState<DepartmentPpmMetric[]>([]);
  const [activeDepartmentSnapshot, setActiveDepartmentSnapshot] =
    useState<ActiveDepartmentSnapshot | null>(null);

  const [rawRows, setRawRows] = useState<Record<string, unknown>[]>([]);
  const [totalAvailable, setTotalAvailable] = useState<number | null>(null);
  const [dateCutoff, setDateCutoff] = useState<string>('');
  const [sapConnected, setSapConnected] = useState(false);
  const [sapSourceUsed, setSapSourceUsed] = useState('');
  const [detectedColumns, setDetectedColumns] = useState<string[]>([]);
  const [lastSyncedAt, setLastSyncedAt] = useState<string>('');
  const [showingBrowserCache, setShowingBrowserCache] = useState(false);

  const [loading, setLoading] = useState(false);
  const [errorBanner, setErrorBanner] = useState('');
  const [circuitBreakerTripped, setCircuitBreakerTripped] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [copiedCols, setCopiedCols] = useState(false);

  const [factoryDate, setFactoryDate] = useState<DatePeriodValue>(() => ({
    datePreset: 'month',
    dateMonth: getCurrentMonthNumber(),
    dateYear: getCurrentYearNumber(),
    dateFrom: '',
    dateTo: '',
  }));

  const [filters, setFilters] = useState<QcFilterState>(() => {
    const base = createInitialFilters();
    if (typeof window === 'undefined') return base;
    const sp = new URLSearchParams(window.location.search);
    const loai = (sp.get('loai') || '').toUpperCase();
    const chitiet = (sp.get('chitiet') || '').toUpperCase();
    const trangthai = sp.get('trangthai') || '';
    const validInspection = ['I', 'P', 'O', 'G', 'R', 'PD', 'SX', 'OTHER'].includes(loai)
      ? (loai as QcInspectionCode)
      : 'ALL';
    const validDetail = ['E', 'SP', 'MSA', 'HC'].includes(chitiet)
      ? (chitiet as QcPdDetailCode)
      : 'ALL';
    const validStatus = ['1', '2', '3', '4', '5'].includes(trangthai)
      ? (trangthai as QcStatusCode)
      : 'ALL';
    return {
      ...base,
      inspectionCode: validInspection,
      detailCode: validInspection === 'PD' ? validDetail : 'ALL',
      statusCode: validStatus,
    };
  });
  const [loadedRange, setLoadedRange] = useState<{ from: string; to: string }>({
    from: '',
    to: '',
  });
  const [loadedMonths, setLoadedMonths] = useState<string[]>([]);
  const lastRequestedRangeRef = useRef<string>('');
  const liveOrdersRequestIdRef = useRef(0);
  const rawRowsRef = useRef<Record<string, unknown>[]>([]);
  const loadedRangeRef = useRef({ from: '', to: '' });
  const loadedMonthsRef = useRef<string[]>([]);
  const cacheKeyRef = useRef('');
  const lastSyncedAtRef = useRef('');
  const lastFullSyncAtRef = useRef('');
  const sapSourceUsedRef = useRef('');
  const detectedColumnsRef = useRef<string[]>([]);
  const yearWarmEtagRef = useRef('');
  const yearWarmInFlightRef = useRef(false);
  const currentMonthEtagRef = useRef('');
  const lastVisibilityRefreshAtRef = useRef<number>(Date.now());
  const staleRevalidator = useMemo(() => createStaleRevalidator(), []);
  const loadersRef = useRef<{
    loadLiveOrders?: (
      targetSettings: SapConnectionSettings,
      options?: {
        forceRefresh?: boolean;
        from?: string;
        to?: string;
        mergeWindow?: boolean;
        fullSync?: boolean;
        silent?: boolean;
        etag?: string;
        isStaleFollowup?: boolean;
      }
    ) => Promise<void>;
    loadQualityNotices?: (options?: {
      forceRefresh?: boolean;
      silent?: boolean;
      isStaleFollowup?: boolean;
    }) => Promise<void>;
    loadMesTasks?: (options?: {
      forceRefresh?: boolean;
      silent?: boolean;
      isStaleFollowup?: boolean;
    }) => Promise<void>;
    loadStageWastes?: (options?: {
      forceRefresh?: boolean;
      silent?: boolean;
      isStaleFollowup?: boolean;
    }) => Promise<void>;
    loadNgMaterials?: (options?: {
      forceRefresh?: boolean;
      silent?: boolean;
      isStaleFollowup?: boolean;
    }) => Promise<void>;
    loadNgComponents?: (options?: {
      forceRefresh?: boolean;
      silent?: boolean;
      isStaleFollowup?: boolean;
    }) => Promise<void>;
    loadGrpoMaterials?: (options?: {
      year?: number;
      forceRefresh?: boolean;
      silent?: boolean;
      isStaleFollowup?: boolean;
    }) => Promise<void>;
  }>({});
  const [selectedOrder, setSelectedOrder] = useState<QcOrder | null>(null);

  useEffect(() => () => staleRevalidator.clearAll(), [staleRevalidator]);

  // Ánh xạ dữ liệu trực tiếp trên RAM + đảm bảo chỉ giữ dữ liệu trong vòng 1 năm đổ lại nếu nguồn không hỗ trợ $filter
  const orders = useMemo(() => {
    const mapped = mapSapRowsToQcOrders(rawRows, settings.fieldMapping);
    const days = health?.lookbackDays ?? 365;
    if (!days || days <= 0 || dateCutoff) return mapped;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    const cutoffIso = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, '0')}-${String(cutoff.getDate()).padStart(2, '0')}`;
    return mapped.filter((o) => !o.docDate || o.docDate >= cutoffIso);
  }, [rawRows, settings.fieldMapping, health?.lookbackDays, dateCutoff]);

  // Phát hiện nếu bảng SAP có dữ liệu nhưng chưa khớp được 7 Loại kiểm tra
  const needsColumnMapping = useMemo(() => {
    if (!sapConnected || orders.length === 0 || detectedColumns.length === 0) return false;
    const sample = orders.slice(0, 100);
    const hasRecognizedType = sample.some((o) => o.inspectionCode !== 'OTHER');
    return !hasRecognizedType;
  }, [sapConnected, orders, detectedColumns]);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const refreshHealth = useCallback(async () => {
    const info = await fetchServerHealth();
    setHealth(info);
    setCircuitBreakerTripped(info.circuitBreakerOpen);
    setSettings((prev) => ({
      ...prev,
      companyDb: prev.companyDb || info.companyDb,
      sqlCode: prev.sqlCode || info.sqlCode,
      udoEndpoint: prev.udoEndpoint || info.udoEndpoint,
    }));
    return info;
  }, []);

  const loadLiveOrders = useCallback(
    async (
      targetSettings: SapConnectionSettings,
      options?: {
        forceRefresh?: boolean;
        from?: string;
        to?: string;
        mergeWindow?: boolean;
        fullSync?: boolean;
        silent?: boolean;
        etag?: string;
        isStaleFollowup?: boolean;
      }
    ) => {
      if (!options?.isStaleFollowup) {
        staleRevalidator.reset('orders');
      }
      const requestId = ++liveOrdersRequestIdRef.current;
      const isSilent = Boolean(options?.silent && rawRowsRef.current.length > 0);
      if (!isSilent) {
        setLoading(true);
      }
      if (!options?.silent) {
        setErrorBanner('');
      }
      try {
        const res = await fetchQcOrdersFromSap(targetSettings, {
          forceRefresh: options?.forceRefresh,
          from: options?.from,
          to: options?.to,
          etag: options?.forceRefresh ? '' : options?.etag,
        });
        if (requestId !== liveOrdersRequestIdRef.current) return;

        if (res.notModified) {
          const curMonthWin = getCurrentMonthRangeIso();
          if (
            res.etag &&
            options?.from === curMonthWin.from &&
            options?.to === curMonthWin.to
          ) {
            currentMonthEtagRef.current = res.etag;
          }
          setSapConnected(true);
          setShowingBrowserCache(false);
          setCircuitBreakerTripped(false);
          setErrorBanner('');
          if (!options?.forceRefresh && res.stale) {
            const followupFrom = options?.from || curMonthWin.from;
            const followupTo = options?.to || curMonthWin.to;
            const followupEtag = res.etag || options?.etag || currentMonthEtagRef.current || undefined;
            staleRevalidator.schedule('orders', () => {
              void loadersRef.current.loadLiveOrders?.(targetSettings, {
                forceRefresh: false,
                from: followupFrom,
                to: followupTo,
                mergeWindow: rawRowsRef.current.length > 0,
                fullSync: rawRowsRef.current.length === 0,
                silent: true,
                etag: followupEtag,
                isStaleFollowup: true,
              });
            });
          } else {
            staleRevalidator.reset('orders');
          }
          void refreshHealth();
          return;
        }

        const cacheKey = getQcBrowserCacheKey(targetSettings);
        const sameKey = cacheKeyRef.current === cacheKey || cacheKeyRef.current === '';
        const canMergeWindow =
          Boolean(options?.mergeWindow) &&
          !options?.fullSync &&
          sameKey &&
          rawRowsRef.current.length > 0;
        const responseRange = {
          from: res.loadedFrom ?? options?.from ?? '',
          to: res.loadedTo ?? options?.to ?? '',
        };
        const addedFullMonths =
          Array.isArray(res.cachedMonthKeys) && res.cachedMonthKeys.length > 0
            ? res.cachedMonthKeys
            : extractCoveredFullMonthKeys(responseRange.from, responseRange.to);

        const nextRawRows = canMergeWindow
          ? addedFullMonths.length > 0
            ? mergeRowsForMonthKeys(
                rawRowsRef.current,
                res.rawRows,
                addedFullMonths,
                targetSettings.fieldMapping
              )
            : mergeRowsForDateWindow(
                rawRowsRef.current,
                res.rawRows,
                responseRange,
                targetSettings.fieldMapping
              )
          : res.rawRows;

        const nextLoadedMonths = canMergeWindow
          ? mergeMonthKeySets(loadedMonthsRef.current, addedFullMonths)
          : mergeMonthKeySets([], addedFullMonths);

        let nextRange: { from: string; to: string };
        if (addedFullMonths.length === 0 && responseRange.from && responseRange.to) {
          nextRange = responseRange;
        } else if (isContiguousMonthKeys(nextLoadedMonths)) {
          const firstParts = nextLoadedMonths[0].split('-').map(Number);
          const lastParts = nextLoadedMonths[nextLoadedMonths.length - 1].split('-').map(Number);
          nextRange = {
            from: getMonthRangeIso(firstParts[0], firstParts[1]).from,
            to: getMonthRangeIso(lastParts[0], lastParts[1]).to,
          };
        } else {
          nextRange = { from: '', to: '' };
        }

        const curMonthWin = getCurrentMonthRangeIso();
        if (
          res.etag &&
          responseRange.from === curMonthWin.from &&
          responseRange.to === curMonthWin.to
        ) {
          currentMonthEtagRef.current = res.etag;
        }

        const nextTotalAvailable = canMergeWindow ? nextRawRows.length : res.totalAvailable;
        const nextLastFullSyncAt = canMergeWindow
          ? lastFullSyncAtRef.current || res.fetchedAt
          : res.fetchedAt;
        const nextSourceUsed = res.sourceUsed || sapSourceUsedRef.current;
        const nextDetectedColumns =
          res.detectedColumns.length > 0 ? res.detectedColumns : detectedColumnsRef.current;

        rawRowsRef.current = nextRawRows;
        loadedRangeRef.current = nextRange;
        loadedMonthsRef.current = nextLoadedMonths;
        cacheKeyRef.current = cacheKey;
        lastSyncedAtRef.current = res.fetchedAt;
        lastFullSyncAtRef.current = nextLastFullSyncAt;
        sapSourceUsedRef.current = nextSourceUsed;
        detectedColumnsRef.current = nextDetectedColumns;

        setRawRows(nextRawRows);
        setTotalAvailable(nextTotalAvailable);
        setDateCutoff(res.dateCutoff);
        setLoadedRange(nextRange);
        setLoadedMonths(nextLoadedMonths);
        setSapConnected(true);
        setSapSourceUsed(nextSourceUsed);
        setDetectedColumns(nextDetectedColumns);
        setLastSyncedAt(res.fetchedAt);
        setShowingBrowserCache(false);
        setCircuitBreakerTripped(false);
        setErrorBanner('');
        void writeQcBrowserSnapshot({
          key: cacheKey,
          rawRows: nextRawRows,
          totalAvailable: nextTotalAvailable,
          dateCutoff: res.dateCutoff,
          loadedFrom: nextRange.from,
          loadedTo: nextRange.to,
          loadedMonths: nextLoadedMonths,
          yearWarmEtag: yearWarmEtagRef.current,
          lookbackDays: res.lookbackDays,
          sourceUsed: nextSourceUsed,
          detectedColumns: nextDetectedColumns,
          lastSyncedAt: res.fetchedAt,
          lastFullSyncAt: nextLastFullSyncAt,
        });
        if (!options?.forceRefresh && res.stale) {
          const followupFrom = responseRange.from || options?.from;
          const followupTo = responseRange.to || options?.to;
          const followupEtag = res.etag || options?.etag || currentMonthEtagRef.current || undefined;
          staleRevalidator.schedule('orders', () => {
            void loadersRef.current.loadLiveOrders?.(targetSettings, {
              forceRefresh: false,
              from: followupFrom,
              to: followupTo,
              mergeWindow: true,
              fullSync: false,
              silent: true,
              etag: followupEtag,
              isStaleFollowup: true,
            });
          });
        } else {
          staleRevalidator.reset('orders');
        }
        void refreshHealth();
      } catch (err) {
        if (requestId !== liveOrdersRequestIdRef.current) return;

        const sapErr = err as SapFetchError;
        if (!isSilent) {
          setSapConnected(false);
        }
        if (rawRowsRef.current.length > 0) setShowingBrowserCache(true);
        if (!isSilent || sapErr.circuitBreakerOpen) {
          setErrorBanner(
            sapErr?.message
              ? `${sapErr.message} (Kiểm tra cấu hình trên file .env)`
              : 'Không thể tải dữ liệu nguồn chính. Kiểm tra kết nối trên file .env.'
          );
        }
        if (sapErr.circuitBreakerOpen || sapErr.statusCode === 401) {
          setCircuitBreakerTripped(true);
        }
        void refreshHealth();
        throw err;
      } finally {
        if (requestId === liveOrdersRequestIdRef.current && !isSilent) {
          setLoading(false);
        }
      }
    },
    [refreshHealth, staleRevalidator]
  );

  // Nạp ngầm trọn bộ dữ liệu tất cả các tháng trong năm từ bản đệm đĩa phía server (0 request thêm vào SAP)
  const hydrateFullYearFromServerCache = useCallback(
    async (
      targetSettings: SapConnectionSettings
    ): Promise<{ complete: boolean; pendingCount: number }> => {
      if (yearWarmInFlightRef.current) return { complete: false, pendingCount: -1 };
      yearWarmInFlightRef.current = true;
      try {
        const year = new Date().getFullYear();
        const yearFrom = `${year}-01-01`;
        const yearTo = `${year}-12-31`;
        const res = await fetchQcOrdersFromSap(targetSettings, {
          from: yearFrom,
          to: yearTo,
          preferCache: true,
          etag: yearWarmEtagRef.current || undefined,
        });

        if (res.notModified) {
          if (res.etag) yearWarmEtagRef.current = res.etag;
          const allReady = hasAllExpectedYearMonths(loadedMonthsRef.current);
          return { complete: allReady, pendingCount: allReady ? 0 : 1 };
        }
        if (res.etag) yearWarmEtagRef.current = res.etag;

        const cachedKeys =
          Array.isArray(res.cachedMonthKeys) && res.cachedMonthKeys.length > 0
            ? res.cachedMonthKeys
            : res.completeRange && res.loadedFrom && res.loadedTo
              ? extractCoveredFullMonthKeys(res.loadedFrom, res.loadedTo)
              : [];

        if (cachedKeys.length > 0) {
          const cacheKey = getQcBrowserCacheKey(targetSettings);
          const sameKey = cacheKeyRef.current === cacheKey || cacheKeyRef.current === '';
          const baseRows = sameKey ? rawRowsRef.current : [];
          const baseMonths = sameKey ? loadedMonthsRef.current : [];
          const curMonthKey = getCurrentMonthRangeIso().monthKey;

          // Chỉ ghi đè tháng chưa có trong trình duyệt (hoặc khi bản server mới hơn bản đã lưu)
          const serverIsNewer =
            Boolean(res.fetchedAt) &&
            (!lastSyncedAtRef.current || res.fetchedAt > lastSyncedAtRef.current);
          const keysToMerge = cachedKeys.filter(
            (mk) => !baseMonths.includes(mk) || (mk !== curMonthKey && serverIsNewer)
          );

          if (keysToMerge.length > 0) {
            const nextRawRows = mergeRowsForMonthKeys(
              baseRows,
              res.rawRows,
              keysToMerge,
              targetSettings.fieldMapping
            );
            const nextLoadedMonths = mergeMonthKeySets(baseMonths, keysToMerge);

            let nextRange = loadedRangeRef.current;
            if (isContiguousMonthKeys(nextLoadedMonths)) {
              const firstParts = nextLoadedMonths[0].split('-').map(Number);
              const lastParts = nextLoadedMonths[nextLoadedMonths.length - 1]
                .split('-')
                .map(Number);
              nextRange = {
                from: getMonthRangeIso(firstParts[0], firstParts[1]).from,
                to: getMonthRangeIso(lastParts[0], lastParts[1]).to,
              };
            }

            const syncedAt = res.fetchedAt || lastSyncedAtRef.current || new Date().toISOString();
            const nextSourceUsed = res.sourceUsed || sapSourceUsedRef.current || 'FQM0301 Engine';
            const nextDetectedColumns =
              res.detectedColumns.length > 0 ? res.detectedColumns : detectedColumnsRef.current;

            rawRowsRef.current = nextRawRows;
            loadedMonthsRef.current = nextLoadedMonths;
            loadedRangeRef.current = nextRange;
            cacheKeyRef.current = cacheKey;
            lastSyncedAtRef.current = syncedAt;
            if (!lastFullSyncAtRef.current) lastFullSyncAtRef.current = syncedAt;
            sapSourceUsedRef.current = nextSourceUsed;
            detectedColumnsRef.current = nextDetectedColumns;

            setRawRows(nextRawRows);
            setLoadedMonths(nextLoadedMonths);
            setLoadedRange(nextRange);
            setTotalAvailable(nextRawRows.length);
            if (res.dateCutoff) setDateCutoff(res.dateCutoff);
            setSapSourceUsed(nextSourceUsed);
            if (nextDetectedColumns.length > 0) setDetectedColumns(nextDetectedColumns);
            setLastSyncedAt(syncedAt);
            setSapConnected(true);

            void writeQcBrowserSnapshot({
              key: cacheKey,
              rawRows: nextRawRows,
              totalAvailable: nextRawRows.length,
              dateCutoff: res.dateCutoff || yearFrom,
              loadedFrom: nextRange.from,
              loadedTo: nextRange.to,
              loadedMonths: nextLoadedMonths,
              yearWarmEtag: yearWarmEtagRef.current,
              lookbackDays: res.lookbackDays || 365,
              sourceUsed: nextSourceUsed,
              detectedColumns: nextDetectedColumns,
              lastSyncedAt: syncedAt,
              lastFullSyncAt: lastFullSyncAtRef.current || syncedAt,
            });
          }
        }

        const allReady = hasAllExpectedYearMonths(loadedMonthsRef.current);
        const pendingCount = Array.isArray(res.pendingMonthKeys)
          ? res.pendingMonthKeys.length
          : allReady
            ? 0
            : 1;
        return {
          complete: Boolean(res.completeRange) || allReady,
          pendingCount,
        };
      } catch {
        return { complete: false, pendingCount: -1 };
      } finally {
        yearWarmInFlightRef.current = false;
      }
    },
    []
  );

  const noticeInFlightRef = useRef(false);
  const noticeEtagRef = useRef('');
  const noticeHasDataRef = useRef(false);

  const loadQualityNotices = useCallback(
    async (options?: { forceRefresh?: boolean; silent?: boolean; isStaleFollowup?: boolean }) => {
      if (noticeInFlightRef.current && !options?.forceRefresh) return;
      if (!options?.isStaleFollowup) {
        staleRevalidator.reset('notices');
      }
      noticeInFlightRef.current = true;
      const isSilent = Boolean(options?.silent && noticeHasDataRef.current);
      if (!isSilent) {
        setNoticeLoading(true);
      }
      if (!options?.silent) {
        setNoticeError('');
      }
      try {
        const res = await fetchQualityNoticesFromSap({
          forceRefresh: options?.forceRefresh,
          timeoutMs: settings.timeoutMs,
          etag: options?.forceRefresh ? '' : noticeEtagRef.current,
        });
        if (res.notModified) {
          if (res.etag) noticeEtagRef.current = res.etag;
          setNoticesLoadedOnce(true);
          setSapConnected(true);
          setNoticeError('');
          if (!options?.forceRefresh && res.stale) {
            staleRevalidator.schedule('notices', () => {
              void loadersRef.current.loadQualityNotices?.({
                forceRefresh: false,
                silent: true,
                isStaleFollowup: true,
              });
            });
          } else {
            staleRevalidator.reset('notices');
          }
          return;
        }
        setNoticeRawRows(res.rawRows);
        setNoticeColumns(res.detectedColumns);
        setNoticeSourceUsed(res.sourceUsed);
        setNoticeSyncedAt(res.fetchedAt);
        noticeHasDataRef.current = true;
        if (res.etag) noticeEtagRef.current = res.etag;
        setNoticesLoadedOnce(true);
        setSapConnected(true);
        setNoticeError('');
        if (!options?.forceRefresh && res.stale) {
          staleRevalidator.schedule('notices', () => {
            void loadersRef.current.loadQualityNotices?.({
              forceRefresh: false,
              silent: true,
              isStaleFollowup: true,
            });
          });
        } else {
          staleRevalidator.reset('notices');
        }
        void writeNoticesBrowserSnapshot({
          rawRows: res.rawRows,
          detectedColumns: res.detectedColumns,
          sourceUsed: res.sourceUsed,
          fetchedAt: res.fetchedAt,
          etag: res.etag || '',
        });
        void refreshHealth();
      } catch (err) {
        const sapErr = err as SapFetchError;
        if (!noticeHasDataRef.current || options?.forceRefresh) {
          setNoticeError(
            sapErr?.message
              ? `${sapErr.message} (Kiểm tra cấu hình trên file .env)`
              : 'Không thể tải phiếu thông báo chất lượng. Kiểm tra kết nối trên file .env.'
          );
        }
        if (sapErr.circuitBreakerOpen || sapErr.statusCode === 401) {
          setCircuitBreakerTripped(true);
        }
        void refreshHealth();
      } finally {
        noticeInFlightRef.current = false;
        if (!isSilent) {
          setNoticeLoading(false);
        }
      }
    },
    [refreshHealth, settings.timeoutMs, staleRevalidator]
  );

  const mesInFlightRef = useRef(false);
  const mesEtagRef = useRef('');
  const mesHasDataRef = useRef(false);

  const loadMesTasks = useCallback(
    async (options?: { forceRefresh?: boolean; silent?: boolean; isStaleFollowup?: boolean }) => {
      if (mesInFlightRef.current && !options?.forceRefresh) return;
      if (!options?.isStaleFollowup) {
        staleRevalidator.reset('mesTasks');
      }
      mesInFlightRef.current = true;
      const isSilent = Boolean(options?.silent && mesHasDataRef.current);
      if (!isSilent) {
        setMesLoading(true);
      }
      if (!options?.silent) {
        setMesError('');
      }
      try {
        const res = await fetchMesOperationalTasks({
          forceRefresh: options?.forceRefresh,
          etag: options?.forceRefresh ? '' : mesEtagRef.current,
        });
        if (res.notModified) {
          if (res.etag) mesEtagRef.current = res.etag;
          setMesLoadedOnce(true);
          setMesError('');
          if (!options?.forceRefresh && res.stale) {
            staleRevalidator.schedule('mesTasks', () => {
              void loadersRef.current.loadMesTasks?.({
                forceRefresh: false,
                silent: true,
                isStaleFollowup: true,
              });
            });
          } else {
            staleRevalidator.reset('mesTasks');
          }
          return;
        }
        const { notModified: _ignored, ...mesPayload } = res;
        void _ignored;
        const payloadHasData =
          mesPayload.taskCount > 0 ||
          (mesPayload.dailyRollups?.length ?? 0) > 0 ||
          (mesPayload.stageWasteTasks?.length ?? 0) > 0;

        if (mesPayload.syncing) {
          staleRevalidator.reset('mesTasks');
          setMesSyncProgress(
            mesPayload.syncProgress ?? {
              syncing: true,
              stage: 'pagination',
              stageLabel: 'Đang đồng bộ dữ liệu MES...',
              loadedEntities: 0,
              totalEntities: 0,
              requestedPages: 0,
              elapsedMs: 0,
              hasCachedData: payloadHasData || mesHasDataRef.current,
            }
          );
          setMesError('');
          if (payloadHasData) {
            setMesData(mesPayload);
            mesHasDataRef.current = true;
            if (mesPayload.etag) mesEtagRef.current = mesPayload.etag;
            void writeMesBrowserSnapshot(mesPayload, mesPayload.etag || '');
          }
          setMesLoadedOnce(true);
          return;
        }

        setMesSyncProgress(null);
        setMesData(mesPayload);
        mesHasDataRef.current = payloadHasData;
        if (mesPayload.etag) mesEtagRef.current = mesPayload.etag;
        setMesLoadedOnce(true);
        setMesError('');
        if (!options?.forceRefresh && mesPayload.stale) {
          staleRevalidator.schedule('mesTasks', () => {
            void loadersRef.current.loadMesTasks?.({
              forceRefresh: false,
              silent: true,
              isStaleFollowup: true,
            });
          });
        } else {
          staleRevalidator.reset('mesTasks');
        }
        if (mesHasDataRef.current) {
          void writeMesBrowserSnapshot(mesPayload, mesPayload.etag || '');
        }
      } catch (err) {
        setMesLoadedOnce(true);
        setMesSyncProgress(null);
        // Nếu trình duyệt đã có bản đệm MES hợp lệ từ IndexedDB/lần trước -> giữ nguyên số liệu, không làm mất hiển thị
        if (!mesHasDataRef.current || options?.forceRefresh) {
          const detail = err instanceof Error && err.message.trim() ? err.message.trim() : '';
          setMesError(
            detail
              ? `Không thể kết nối dữ liệu MES: ${detail}`
              : 'Không thể kết nối dữ liệu sản xuất. Kiểm tra cấu hình nguồn dữ liệu.'
          );
        }
      } finally {
        mesInFlightRef.current = false;
        if (!isSilent) {
          setMesLoading(false);
        }
      }
    },
    [staleRevalidator]
  );

  const stageWasteInFlightRef = useRef(false);
  const stageWasteEtagRef = useRef('');
  const stageWasteHasDataRef = useRef(false);
  const ngMaterialsInFlightRef = useRef(false);
  const ngMaterialsEtagRef = useRef('');
  const ngMaterialsHasDataRef = useRef(false);
  const ngComponentsInFlightRef = useRef(false);
  const ngComponentsEtagRef = useRef('');
  const ngComponentsHasDataRef = useRef(false);
  const grpoMaterialsInFlightRef = useRef(false);
  const grpoMaterialsEtagRef = useRef('');
  const grpoMaterialsHasDataRef = useRef(false);
  const grpoMaterialsYearRef = useRef(new Date().getFullYear());

  // Nạp tức thì toàn bộ bản đệm trình duyệt từ IndexedDB (0ms mỗi lần mở trang / F5) cho cả 3 trang!
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const curYear = new Date().getFullYear();
        const [cachedMes, cachedWastes, cachedNgMaterials, cachedNgComponents, cachedGrpo, cachedNotices] = await Promise.all([
          readMesBrowserSnapshot(),
          readStageWastesBrowserSnapshot(),
          readNgMaterialsBrowserSnapshot(),
          readNgComponentsBrowserSnapshot(),
          readGrpoMaterialsBrowserSnapshot(curYear),
          readNoticesBrowserSnapshot(),
        ]);
        if (active && cachedMes?.data) {
          setMesData(cachedMes.data);
          mesHasDataRef.current =
            cachedMes.data.taskCount > 0 ||
            (cachedMes.data.dailyRollups?.length ?? 0) > 0 ||
            (cachedMes.data.stageWasteTasks?.length ?? 0) > 0;
          if (cachedMes.etag) mesEtagRef.current = cachedMes.etag;
        }
        if (active && cachedWastes?.data) {
          setStageWasteData(cachedWastes.data);
          stageWasteHasDataRef.current = cachedWastes.data.stageWasteTasks.length > 0;
          if (cachedWastes.etag) stageWasteEtagRef.current = cachedWastes.etag;
        }
        if (active && cachedNgMaterials?.data) {
          setNgMaterialsData(cachedNgMaterials.data);
          ngMaterialsHasDataRef.current =
            cachedNgMaterials.data.items.length > 0 ||
            cachedNgMaterials.data.warehouses.length > 0;
          if (cachedNgMaterials.etag) ngMaterialsEtagRef.current = cachedNgMaterials.etag;
        }
        if (active && cachedNgComponents?.data) {
          setNgComponentsData(cachedNgComponents.data);
          ngComponentsHasDataRef.current = cachedNgComponents.data.items.length > 0;
          if (cachedNgComponents.etag) ngComponentsEtagRef.current = cachedNgComponents.etag;
        }
        if (active && cachedGrpo?.data) {
          setGrpoMaterialsData(cachedGrpo.data);
          grpoMaterialsHasDataRef.current = cachedGrpo.data.items.length > 0;
          grpoMaterialsYearRef.current = cachedGrpo.data.year || curYear;
          if (cachedGrpo.etag) grpoMaterialsEtagRef.current = cachedGrpo.etag;
        }
        if (active && cachedNotices && Array.isArray(cachedNotices.rawRows)) {
          setNoticeRawRows(cachedNotices.rawRows);
          setNoticeColumns(cachedNotices.detectedColumns || []);
          setNoticeSourceUsed(cachedNotices.sourceUsed || '');
          setNoticeSyncedAt(cachedNotices.fetchedAt || '');
          noticeHasDataRef.current = true;
          if (cachedNotices.etag) noticeEtagRef.current = cachedNotices.etag;
        }
      } finally {
        if (active) {
          setMesHydrated(true);
          setStageWasteHydrated(true);
          setNgMaterialsHydrated(true);
          setNgComponentsHydrated(true);
          setGrpoMaterialsHydrated(true);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const loadStageWastes = useCallback(
    async (options?: { forceRefresh?: boolean; silent?: boolean; isStaleFollowup?: boolean }) => {
      if (stageWasteInFlightRef.current && !options?.forceRefresh) return;
      if (!options?.isStaleFollowup) {
        staleRevalidator.reset('stageWastes');
      }
      stageWasteInFlightRef.current = true;
      const isSilent = Boolean(options?.silent && stageWasteHasDataRef.current);
      if (!isSilent) {
        setStageWasteLoading(true);
      }
      if (!options?.silent) {
        setStageWasteError('');
      }
      try {
        const res = await fetchMesStageWastes({
          forceRefresh: options?.forceRefresh,
          etag: options?.forceRefresh ? '' : stageWasteEtagRef.current,
        });
        if (res.notModified) {
          if (res.etag) stageWasteEtagRef.current = res.etag;
          setStageWasteLoadedOnce(true);
          setStageWasteError('');
          if (!options?.forceRefresh && res.stale) {
            staleRevalidator.schedule('stageWastes', () => {
              void loadersRef.current.loadStageWastes?.({
                forceRefresh: false,
                silent: true,
                isStaleFollowup: true,
              });
            });
          } else {
            staleRevalidator.reset('stageWastes');
          }
          return;
        }
        const { notModified: _ignored, ...payload } = res;
        void _ignored;
        setStageWasteData(payload);
        stageWasteHasDataRef.current = payload.stageWasteTasks.length > 0;
        if (payload.etag) stageWasteEtagRef.current = payload.etag;
        setStageWasteLoadedOnce(true);
        setStageWasteError('');
        if (!options?.forceRefresh && payload.stale) {
          staleRevalidator.schedule('stageWastes', () => {
            void loadersRef.current.loadStageWastes?.({
              forceRefresh: false,
              silent: true,
              isStaleFollowup: true,
            });
          });
        } else {
          staleRevalidator.reset('stageWastes');
        }
        void writeStageWastesBrowserSnapshot(payload, payload.etag || '');
      } catch (err) {
        setStageWasteLoadedOnce(true);
        if (!stageWasteHasDataRef.current || options?.forceRefresh) {
          const detail = err instanceof Error && err.message.trim() ? err.message.trim() : '';
          setStageWasteError(
            detail
              ? `Không thể tải dữ liệu NG từ MES: ${detail}`
              : 'Không thể kết nối dữ liệu NG từ MES.'
          );
        }
      } finally {
        stageWasteInFlightRef.current = false;
        if (!isSilent) {
          setStageWasteLoading(false);
        }
      }
    },
    [staleRevalidator]
  );

  const loadNgMaterials = useCallback(
    async (options?: { forceRefresh?: boolean; silent?: boolean; isStaleFollowup?: boolean }) => {
      if (ngMaterialsInFlightRef.current && !options?.forceRefresh) return;
      if (!options?.isStaleFollowup) {
        staleRevalidator.reset('ngMaterials');
      }
      ngMaterialsInFlightRef.current = true;
      const isSilent = Boolean(options?.silent && ngMaterialsHasDataRef.current);
      if (!isSilent) {
        setNgMaterialsLoading(true);
      }
      if (!options?.silent) {
        setNgMaterialsError('');
      }
      try {
        const res = await fetchMesNgMaterials({
          forceRefresh: options?.forceRefresh,
          etag: options?.forceRefresh ? '' : ngMaterialsEtagRef.current,
        });
        if (res.notModified) {
          if (res.etag) ngMaterialsEtagRef.current = res.etag;
          setNgMaterialsLoadedOnce(true);
          setNgMaterialsError('');
          if (!options?.forceRefresh && res.stale) {
            staleRevalidator.schedule('ngMaterials', () => {
              void loadersRef.current.loadNgMaterials?.({
                forceRefresh: false,
                silent: true,
                isStaleFollowup: true,
              });
            });
          } else {
            staleRevalidator.reset('ngMaterials');
          }
          return;
        }
        const { notModified: _ignored, ...payload } = res;
        void _ignored;
        setNgMaterialsData(payload);
        ngMaterialsHasDataRef.current = payload.items.length > 0 || payload.warehouses.length > 0;
        if (payload.etag) ngMaterialsEtagRef.current = payload.etag;
        setNgMaterialsLoadedOnce(true);
        setNgMaterialsError('');
        if (!options?.forceRefresh && payload.stale) {
          staleRevalidator.schedule('ngMaterials', () => {
            void loadersRef.current.loadNgMaterials?.({
              forceRefresh: false,
              silent: true,
              isStaleFollowup: true,
            });
          });
        } else {
          staleRevalidator.reset('ngMaterials');
        }
        void writeNgMaterialsBrowserSnapshot(payload, payload.etag || '');
      } catch (err) {
        setNgMaterialsLoadedOnce(true);
        if (!ngMaterialsHasDataRef.current || options?.forceRefresh) {
          const detail = err instanceof Error && err.message.trim() ? err.message.trim() : '';
          setNgMaterialsError(
            detail
              ? `Không thể tải dữ liệu kho NG Nguyên vật liệu từ MES: ${detail}`
              : 'Không thể kết nối dữ liệu kho NG Nguyên vật liệu từ MES.'
          );
        }
      } finally {
        ngMaterialsInFlightRef.current = false;
        if (!isSilent) {
          setNgMaterialsLoading(false);
        }
      }
    },
    [staleRevalidator]
  );

  const loadNgComponents = useCallback(
    async (options?: { forceRefresh?: boolean; silent?: boolean; isStaleFollowup?: boolean }) => {
      if (ngComponentsInFlightRef.current && !options?.forceRefresh) return;
      if (!options?.isStaleFollowup) {
        staleRevalidator.reset('ngComponents');
      }
      ngComponentsInFlightRef.current = true;
      const isSilent = Boolean(options?.silent && ngComponentsHasDataRef.current);
      if (!isSilent) {
        setNgComponentsLoading(true);
      }
      if (!isSilent || options?.forceRefresh) {
        setNgComponentsError('');
      }
      try {
        const res = await fetchMesNgComponents({
          forceRefresh: options?.forceRefresh,
          etag: options?.forceRefresh ? '' : ngComponentsEtagRef.current,
        });
        if (res.notModified) {
          if (res.etag) ngComponentsEtagRef.current = res.etag;
          setNgComponentsLoadedOnce(true);
          setNgComponentsError('');
          if (res.stale) {
            staleRevalidator.schedule('ngComponents', () => {
              void loadersRef.current.loadNgComponents?.({
                forceRefresh: false,
                silent: true,
                isStaleFollowup: true,
              });
            });
          } else {
            staleRevalidator.reset('ngComponents');
          }
          return;
        }
        const { notModified: _ignore, ...payload } = res;
        void _ignore;
        setNgComponentsData(payload);
        ngComponentsHasDataRef.current = payload.items.length > 0;
        if (payload.etag) ngComponentsEtagRef.current = payload.etag;
        setNgComponentsLoadedOnce(true);
        setNgComponentsError('');
        if (payload.stale) {
          staleRevalidator.schedule('ngComponents', () => {
            void loadersRef.current.loadNgComponents?.({
              forceRefresh: false,
              silent: true,
              isStaleFollowup: true,
            });
          });
        } else {
          staleRevalidator.reset('ngComponents');
        }
        void writeNgComponentsBrowserSnapshot(payload, payload.etag || '');
      } catch (err) {
        setNgComponentsLoadedOnce(true);
        if (!ngComponentsHasDataRef.current || options?.forceRefresh) {
          const detail = err instanceof Error && err.message.trim() ? err.message.trim() : '';
          setNgComponentsError(
            detail
              ? `Không thể tải dữ liệu kho NG_VT Linh kiện từ MES: ${detail}`
              : 'Không thể kết nối dữ liệu kho NG_VT Linh kiện từ MES.'
          );
        }
      } finally {
        ngComponentsInFlightRef.current = false;
        if (!isSilent) {
          setNgComponentsLoading(false);
        }
      }
    },
    [staleRevalidator]
  );

  const loadGrpoMaterials = useCallback(
    async (options?: {
      year?: number;
      forceRefresh?: boolean;
      silent?: boolean;
      isStaleFollowup?: boolean;
    }) => {
      const targetYear = options?.year || grpoMaterialsYearRef.current || new Date().getFullYear();
      if (grpoMaterialsInFlightRef.current && !options?.forceRefresh) return;
      if (!options?.isStaleFollowup) {
        staleRevalidator.reset('grpoMaterials');
      }
      grpoMaterialsInFlightRef.current = true;
      const sameYear = grpoMaterialsYearRef.current === targetYear;
      const isSilent = Boolean(options?.silent && grpoMaterialsHasDataRef.current && sameYear);
      if (!isSilent) {
        setGrpoMaterialsLoading(true);
      }
      if (!isSilent || options?.forceRefresh) {
        setGrpoMaterialsError('');
      }
      try {
        const res = await fetchSapGrpoMaterialReceipts({
          year: targetYear,
          forceRefresh: options?.forceRefresh,
          etag: options?.forceRefresh || !sameYear ? '' : grpoMaterialsEtagRef.current,
        });
        if (res.notModified) {
          if (res.etag) grpoMaterialsEtagRef.current = res.etag;
          setGrpoMaterialsLoadedOnce(true);
          setGrpoMaterialsError('');
          if (res.stale) {
            staleRevalidator.schedule('grpoMaterials', () => {
              void loadersRef.current.loadGrpoMaterials?.({
                year: targetYear,
                forceRefresh: false,
                silent: true,
                isStaleFollowup: true,
              });
            });
          } else {
            staleRevalidator.reset('grpoMaterials');
          }
          return;
        }
        const { notModified: _ignore, ...payload } = res;
        void _ignore;
        setGrpoMaterialsData(payload);
        grpoMaterialsHasDataRef.current = payload.items.length > 0;
        grpoMaterialsYearRef.current = payload.year || targetYear;
        if (payload.etag) grpoMaterialsEtagRef.current = payload.etag;
        setGrpoMaterialsLoadedOnce(true);
        setGrpoMaterialsError('');
        if (payload.stale) {
          staleRevalidator.schedule('grpoMaterials', () => {
            void loadersRef.current.loadGrpoMaterials?.({
              year: targetYear,
              forceRefresh: false,
              silent: true,
              isStaleFollowup: true,
            });
          });
        } else {
          staleRevalidator.reset('grpoMaterials');
        }
        void writeGrpoMaterialsBrowserSnapshot(payload, payload.etag || '');
      } catch (err) {
        setGrpoMaterialsLoadedOnce(true);
        if (!grpoMaterialsHasDataRef.current || !sameYear || options?.forceRefresh) {
          const detail = err instanceof Error && err.message.trim() ? err.message.trim() : '';
          setGrpoMaterialsError(
            detail
              ? `Không thể tải phiếu nhập kho hàng mua NVL (KG) từ SAP: ${detail}`
              : 'Không thể kết nối phiếu nhập kho hàng mua NVL (KG) từ SAP.'
          );
        }
      } finally {
        grpoMaterialsInFlightRef.current = false;
        if (!isSilent) {
          setGrpoMaterialsLoading(false);
        }
      }
    },
    [staleRevalidator]
  );

  useEffect(() => {
    loadersRef.current = {
      loadLiveOrders,
      loadQualityNotices,
      loadMesTasks,
      loadStageWastes,
      loadNgMaterials,
      loadNgComponents,
      loadGrpoMaterials,
    };
  }, [
    loadLiveOrders,
    loadQualityNotices,
    loadMesTasks,
    loadStageWastes,
    loadNgMaterials,
    loadNgComponents,
    loadGrpoMaterials,
  ]);

  // Khi server đang đồng bộ nền MES (syncing=true), tự hỏi tiến độ nhẹ mỗi 4 giây (<5ms) và tự nạp ngay khi xong
  useEffect(() => {
    if (!mesSyncProgress?.syncing) return;
    const timer = window.setInterval(() => {
      if (document.hidden || mesInFlightRef.current) return;
      void loadMesTasks({ forceRefresh: false, silent: true });
    }, 4000);
    return () => window.clearInterval(timer);
  }, [mesSyncProgress?.syncing, loadMesTasks]);

  // Tự tải đúng nguồn dữ liệu cho trang đang mở (im lặng nếu IndexedDB đã có sẵn số liệu hiển thị)
  useEffect(() => {
    if (activePage === 'qc-orders' && viewMode === 'incoming-materials') {
      if (
        ngMaterialsHydrated &&
        !ngMaterialsLoadedOnce &&
        !ngMaterialsLoading &&
        !ngMaterialsInFlightRef.current
      ) {
        void loadNgMaterials({ forceRefresh: false, silent: ngMaterialsHasDataRef.current });
      }
      const desiredGrpoYear =
        factoryDate.datePreset === 'custom' && /^\d{4}/.test(factoryDate.dateFrom)
          ? Number(factoryDate.dateFrom.slice(0, 4))
          : factoryDate.dateYear || getCurrentYearNumber();
      if (
        grpoMaterialsHydrated &&
        (!grpoMaterialsLoadedOnce || desiredGrpoYear !== grpoMaterialsYearRef.current) &&
        !grpoMaterialsLoading &&
        !grpoMaterialsInFlightRef.current &&
        !circuitBreakerTripped &&
        sapConnected
      ) {
        void loadGrpoMaterials({
          year: desiredGrpoYear,
          forceRefresh: false,
          silent: grpoMaterialsHasDataRef.current && desiredGrpoYear === grpoMaterialsYearRef.current,
        });
      }
      return;
    }
    if (activePage === 'qc-orders' && viewMode === 'incoming-components') {
      if (
        ngComponentsHydrated &&
        !ngComponentsLoadedOnce &&
        !ngComponentsLoading &&
        !ngComponentsInFlightRef.current
      ) {
        void loadNgComponents({ forceRefresh: false, silent: ngComponentsHasDataRef.current });
      }
      return;
    }
    if (activePage === 'quality-notices') {
      if (!noticesLoadedOnce && !noticeLoading && !noticeInFlightRef.current && !circuitBreakerTripped) {
        void loadQualityNotices({ forceRefresh: false, silent: noticeHasDataRef.current });
      }
      if (mesHydrated && !mesLoadedOnce && !mesLoading && !mesInFlightRef.current) {
        void loadMesTasks({ forceRefresh: false, silent: mesHasDataRef.current });
      }
      return;
    }
    if (activePage === 'stage-defects') {
      if (
        stageWasteHydrated &&
        !stageWasteLoadedOnce &&
        !stageWasteLoading &&
        !stageWasteInFlightRef.current
      ) {
        void loadStageWastes({ forceRefresh: false, silent: stageWasteHasDataRef.current });
      }
      if (
        mesHydrated &&
        !mesLoadedOnce &&
        !mesLoading &&
        !mesInFlightRef.current
      ) {
        void loadMesTasks({ forceRefresh: false, silent: mesHasDataRef.current });
      }
      if (!noticesLoadedOnce && !noticeLoading && !noticeInFlightRef.current && !circuitBreakerTripped && sapConnected) {
        void loadQualityNotices({ forceRefresh: false, silent: true });
      }
    }
  }, [
    activePage,
    viewMode,
    sapConnected,
    noticesLoadedOnce,
    noticeLoading,
    circuitBreakerTripped,
    mesHydrated,
    mesLoadedOnce,
    mesLoading,
    stageWasteHydrated,
    stageWasteLoadedOnce,
    stageWasteLoading,
    ngMaterialsHydrated,
    ngMaterialsLoadedOnce,
    ngMaterialsLoading,
    grpoMaterialsHydrated,
    grpoMaterialsLoadedOnce,
    grpoMaterialsLoading,
    ngComponentsHydrated,
    ngComponentsLoadedOnce,
    ngComponentsLoading,
    factoryDate.datePreset,
    factoryDate.dateYear,
    factoryDate.dateFrom,
    loadQualityNotices,
    loadMesTasks,
    loadStageWastes,
    loadNgMaterials,
    loadNgComponents,
    loadGrpoMaterials,
  ]);

  // Nạp sẵn im lặng các trang còn lại lúc rảnh theo thứ tự tuần tự (không gửi trùng MES cùng lúc!) để chuyển tab tức thì
  useEffect(() => {
    if (!mesHydrated || !stageWasteHydrated || !ngMaterialsHydrated || !ngComponentsHydrated || !grpoMaterialsHydrated) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      if (cancelled || document.hidden) return;
      if (!stageWasteLoadedOnce && !stageWasteInFlightRef.current && !mesInFlightRef.current && !mesSyncProgress?.syncing) {
        await loadStageWastes({ forceRefresh: false, silent: true });
      }
      if (cancelled || document.hidden) return;
      if (!ngMaterialsLoadedOnce && !ngMaterialsInFlightRef.current && !mesInFlightRef.current && !mesSyncProgress?.syncing) {
        await loadNgMaterials({ forceRefresh: false, silent: true });
      }
      if (cancelled || document.hidden) return;
      if (!ngComponentsLoadedOnce && !ngComponentsInFlightRef.current && !mesInFlightRef.current && !mesSyncProgress?.syncing) {
        await loadNgComponents({ forceRefresh: false, silent: true });
      }
      if (cancelled || document.hidden) return;
      if (!mesLoadedOnce && !mesInFlightRef.current && !stageWasteInFlightRef.current) {
        await loadMesTasks({ forceRefresh: false, silent: true });
      }
      if (cancelled || document.hidden) return;
      if (!noticesLoadedOnce && !noticeInFlightRef.current && !circuitBreakerTripped && sapConnected) {
        await loadQualityNotices({ forceRefresh: false, silent: true });
      }
      if (cancelled || document.hidden) return;
      if (!grpoMaterialsLoadedOnce && !grpoMaterialsInFlightRef.current && !circuitBreakerTripped && sapConnected) {
        await loadGrpoMaterials({ year: new Date().getFullYear(), forceRefresh: false, silent: true });
      }
    }, 1800);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    mesHydrated,
    stageWasteHydrated,
    ngMaterialsHydrated,
    ngComponentsHydrated,
    grpoMaterialsHydrated,
    stageWasteLoadedOnce,
    ngMaterialsLoadedOnce,
    ngComponentsLoadedOnce,
    grpoMaterialsLoadedOnce,
    mesLoadedOnce,
    noticesLoadedOnce,
    mesSyncProgress?.syncing,
    circuitBreakerTripped,
    sapConnected,
    loadStageWastes,
    loadNgMaterials,
    loadNgComponents,
    loadGrpoMaterials,
    loadMesTasks,
    loadQualityNotices,
  ]);

  const syncDashboardTargets = useCallback(async () => {
    try {
      const remote = await fetchDashboardTargets();
      setDashboardTargets(remote);
      writeDashboardTargetsMirror(remote);
    } catch {
      // ignore transient network failures during background target sync
    }
  }, []);

  useEffect(() => {
    void syncDashboardTargets();
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'hidden') return;
      void syncDashboardTargets();
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    const intervalId = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        void syncDashboardTargets();
      }
    }, 30000);
    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      window.clearInterval(intervalId);
    };
  }, [syncDashboardTargets]);

  const handleSaveDashboardTargets = useCallback(
    async (patch: DashboardTargetsPatch): Promise<DashboardTargetsConfig> => {
      const saved = await saveDashboardTargets(patch);
      setDashboardTargets(saved);
      writeDashboardTargetsMirror(saved);
      return saved;
    },
    []
  );

  const handleChangePpmTarget = useCallback(
    (next: number) => {
      setDashboardTargets((prev) => ({ ...prev, factoryNgPpm: next }));
      void handleSaveDashboardTargets({ factoryNgPpm: next }).catch(() => {
        void syncDashboardTargets();
      });
    },
    [handleSaveDashboardTargets, syncDashboardTargets]
  );

  const handleChangeScrapPpmTarget = useCallback(
    (next: number) => {
      setDashboardTargets((prev) => ({ ...prev, factoryScrapPpm: next }));
      void handleSaveDashboardTargets({ factoryScrapPpm: next }).catch(() => {
        void syncDashboardTargets();
      });
    },
    [handleSaveDashboardTargets, syncDashboardTargets]
  );

  // Tải dữ liệu LIVE ngay khi mở trang (mặc định 30 ngày gần nhất để lên ngay sau vài giây)
  useEffect(() => {
    let active = true;
    (async () => {
      const info = await refreshHealth();
      if (!active) return;

      const effectiveSettings: SapConnectionSettings = {
        ...settings,
        companyDb: settings.companyDb || info.companyDb,
        sqlCode: settings.sqlCode || info.sqlCode,
        udoEndpoint: settings.udoEndpoint || info.udoEndpoint,
      };

      const cacheKey = getQcBrowserCacheKey(effectiveSettings);
      const cachedSnapshot = await readQcBrowserSnapshot(cacheKey);
      if (!active) return;
      let initialMonths: string[] = [];
      let cachedRange = { from: '', to: '' };
      if (cachedSnapshot) {
        cachedRange = { from: cachedSnapshot.loadedFrom, to: cachedSnapshot.loadedTo };
        initialMonths =
          Array.isArray(cachedSnapshot.loadedMonths) && cachedSnapshot.loadedMonths.length > 0
            ? mergeMonthKeySets([], cachedSnapshot.loadedMonths)
            : extractCoveredFullMonthKeys(cachedRange.from, cachedRange.to);
        rawRowsRef.current = cachedSnapshot.rawRows;
        loadedRangeRef.current = cachedRange;
        loadedMonthsRef.current = initialMonths;
        cacheKeyRef.current = cacheKey;
        lastSyncedAtRef.current = cachedSnapshot.lastSyncedAt;
        lastFullSyncAtRef.current = cachedSnapshot.lastFullSyncAt;
        sapSourceUsedRef.current = cachedSnapshot.sourceUsed || '';
        detectedColumnsRef.current = cachedSnapshot.detectedColumns || [];
        if (cachedSnapshot.yearWarmEtag) {
          yearWarmEtagRef.current = cachedSnapshot.yearWarmEtag;
        }
        setRawRows(cachedSnapshot.rawRows);
        setTotalAvailable(cachedSnapshot.totalAvailable);
        setDateCutoff(cachedSnapshot.dateCutoff);
        setLoadedRange(cachedRange);
        setLoadedMonths(initialMonths);
        setSapSourceUsed(cachedSnapshot.sourceUsed);
        setDetectedColumns(cachedSnapshot.detectedColumns);
        setLastSyncedAt(cachedSnapshot.lastSyncedAt);
        setShowingBrowserCache(true);
      }

      if (!info.sapConfigured) {
        setErrorBanner(
          'Chưa cấu hình địa chỉ nguồn dữ liệu chính trong file .env phía máy chủ. Hãy kiểm tra cấu hình rồi khởi động lại máy chủ.'
        );
        return;
      }

      if (info.circuitBreakerOpen) {
        setErrorBanner(
          `Đã tạm dừng đăng nhập tự động (${info.circuitBreakerRemainSec}s) để bảo vệ tài khoản.`
        );
        return;
      }

      if (!info.hasServerCredentials && !info.sessionActive) {
        setErrorBanner(
          'Máy chủ chưa có thông tin đăng nhập trong .env. Nhấn "Kết nối" để mở phiên dùng chung.'
        );
        return;
      }

      const curMonthWin = getCurrentMonthRangeIso();
      const selectedDate = viewMode === 'filtered' ? filters : factoryDate;
      const desiredRange = resolveRequestWindow(
        selectedDate.datePreset,
        selectedDate.dateFrom,
        selectedDate.dateTo,
        info.lookbackDays ?? 365,
        selectedDate.dateMonth,
        selectedDate.dateYear
      );
      const targetRange = desiredRange || { from: curMonthWin.from, to: curMonthWin.to };
      const hasCachedTarget =
        Boolean(cachedSnapshot) &&
        isWindowCoveredByCache(targetRange, cachedRange, initialMonths);

      // Khi IndexedDB đã có sẵn kỳ hiện tại -> chỉ làm mới nhẹ ngầm tháng hiện tại (<15ms từ đệm đĩa server) và giữ nguyên tất cả các tháng còn lại!
      const requestRange = hasCachedTarget
        ? { from: curMonthWin.from, to: curMonthWin.to }
        : targetRange;
      const mergeWindow = Boolean(cachedSnapshot && cachedSnapshot.rawRows.length > 0);
      const fullSync = !mergeWindow;

      lastRequestedRangeRef.current = `${requestRange.from}|${requestRange.to}`;
      loadLiveOrders(effectiveSettings, {
        forceRefresh: false,
        from: requestRange.from,
        to: requestRange.to,
        mergeWindow,
        fullSync,
        silent: hasCachedTarget,
      }).catch(() => {
        // Error banner already updated
      });
    })();

    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeWindow = useMemo(() => {
    const src = viewMode === 'filtered' ? filters : factoryDate;
    return resolveRequestWindow(
      src.datePreset,
      src.dateFrom,
      src.dateTo,
      health?.lookbackDays ?? 365,
      src.dateMonth,
      src.dateYear
    );
  }, [viewMode, factoryDate, filters, health?.lookbackDays]);

  const allYearMonthsLoaded = useMemo(
    () => hasAllExpectedYearMonths(loadedMonths),
    [loadedMonths]
  );

  // Tự động nạp ngầm đủ toàn bộ 12 tháng từ bản đệm đĩa phía server (0 request thêm vào SAP!)
  // - Nếu trình duyệt chưa đủ các tháng trong năm: nạp ngay sau 350ms và kiểm tra nhẹ mỗi 10s (If-None-Match 304) cho đến khi đủ 12 tháng.
  // - Nếu trình duyệt đã có đủ 12 tháng trong IndexedDB: kiểm tra đối chiếu ETag đúng 1 lần duy nhất sau 2.5s (trả 304 ~0 byte nếu không đổi).
  useEffect(() => {
    if (!sapConnected || circuitBreakerTripped) return;

    let cancelled = false;
    let timerId: number | null = null;

    if (allYearMonthsLoaded) {
      timerId = window.setTimeout(() => {
        if (!cancelled && !document.hidden) {
          void hydrateFullYearFromServerCache(settings);
        }
      }, 2500);
      return () => {
        cancelled = true;
        if (timerId !== null) window.clearTimeout(timerId);
      };
    }

    let attempts = 0;
    const MAX_ATTEMPTS = 24;

    const tick = async () => {
      if (cancelled) return;
      if (document.hidden) {
        timerId = window.setTimeout(tick, 10000);
        return;
      }
      attempts += 1;
      const outcome = await hydrateFullYearFromServerCache(settings);
      if (cancelled) return;
      if (
        !outcome.complete &&
        attempts < MAX_ATTEMPTS &&
        !hasAllExpectedYearMonths(loadedMonthsRef.current)
      ) {
        timerId = window.setTimeout(tick, 10000);
      }
    };

    timerId = window.setTimeout(tick, 350);

    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [
    sapConnected,
    circuitBreakerTripped,
    allYearMonthsLoaded,
    settings,
    hydrateFullYearFromServerCache,
  ]);

  const loadedRangeCanServeActive = isWindowCoveredByCache(
    activeWindow,
    loadedRange,
    loadedMonths
  );
  const waitingForActiveRange =
    activePage === 'qc-orders' &&
    rawRows.length > 0 &&
    Boolean(activeWindow) &&
    !loadedRangeCanServeActive;

  // Khi người dùng chọn một tháng/kỳ chưa kịp làm ấm, tự tải riêng kỳ đó và GỘP vào bộ đệm (không bao giờ xóa các tháng khác).
  useEffect(() => {
    if (!sapConnected || loading || circuitBreakerTripped || !activeWindow) return;
    if (isWindowCoveredByCache(activeWindow, loadedRange, loadedMonths)) {
      lastRequestedRangeRef.current = '';
      return;
    }

    const spanned = getSpannedMonthKeys(activeWindow.from, activeWindow.to);
    let requestRange = activeWindow;
    if (spanned.length === 1) {
      const [y, m] = spanned[0].split('-').map(Number);
      const fullMonth = getMonthRangeIso(y, m);
      requestRange = { from: fullMonth.from, to: fullMonth.to };
    }

    const reqKey = `${requestRange.from}|${requestRange.to}`;
    if (lastRequestedRangeRef.current === reqKey) return;
    lastRequestedRangeRef.current = reqKey;

    const hasExistingRows = rawRowsRef.current.length > 0;
    loadLiveOrders(settings, {
      forceRefresh: false,
      from: requestRange.from,
      to: requestRange.to,
      mergeWindow: hasExistingRows,
      fullSync: !hasExistingRows,
    }).catch(() => {
      // Handled via errorBanner
    });
  }, [
    sapConnected,
    loading,
    circuitBreakerTripped,
    activeWindow,
    loadedRange,
    loadedMonths,
    settings,
    loadLiveOrders,
  ]);

  // Auto-polling an toàn: chỉ làm mới ngầm tháng hiện tại (dùng ETag 304 -> 0 byte nếu không đổi), không xóa dữ liệu các tháng đã lưu
  useEffect(() => {
    if (activePage !== 'stage-defects' && (!sapConnected || circuitBreakerTripped)) return;
    const ms = Math.max(60, settings.pollingIntervalSec) * 1000;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      if (activePage === 'stage-defects') {
        void loadStageWastes({ forceRefresh: false, silent: true });
        void loadMesTasks({ forceRefresh: false, silent: true });
        return;
      }
      if (loading) return;
      if (activePage === 'quality-notices') {
        void loadQualityNotices({ forceRefresh: false, silent: true });
        void loadMesTasks({ forceRefresh: false, silent: true });
        return;
      }
      if (viewMode === 'incoming-materials') {
        void loadNgMaterials({ forceRefresh: false, silent: true });
        void loadGrpoMaterials({ forceRefresh: false, silent: true });
      }
      if (viewMode === 'incoming-components') {
        void loadNgComponents({ forceRefresh: false, silent: true });
      }

      const curMonthWin = getCurrentMonthRangeIso();
      const hasExistingRows = rawRowsRef.current.length > 0;
      loadLiveOrders(settings, {
        forceRefresh: false,
        from: curMonthWin.from,
        to: curMonthWin.to,
        mergeWindow: hasExistingRows,
        fullSync: !hasExistingRows,
        silent: hasExistingRows,
        etag: currentMonthEtagRef.current || undefined,
      }).catch(() => {
        // Handled via errorBanner
      });
    }, ms);
    return () => window.clearInterval(timer);
  }, [
    settings,
    sapConnected,
    circuitBreakerTripped,
    activePage,
    viewMode,
    loading,
    loadLiveOrders,
    loadQualityNotices,
    loadMesTasks,
    loadStageWastes,
    loadNgMaterials,
    loadNgComponents,
    loadGrpoMaterials,
  ]);

  // Tự kiểm tra nhẹ bản mới từ máy chủ ngay khi người dùng quay lại tab / cửa sổ (giãn cách tối thiểu 30s)
  useEffect(() => {
    const handleTabReturn = () => {
      if (document.hidden || document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastVisibilityRefreshAtRef.current < TAB_RETURN_MIN_INTERVAL_MS) return;
      lastVisibilityRefreshAtRef.current = now;

      if (activePage === 'stage-defects') {
        void loadStageWastes({ forceRefresh: false, silent: true });
        void loadMesTasks({ forceRefresh: false, silent: true });
        return;
      }
      if (!sapConnected || circuitBreakerTripped || loading) return;
      if (activePage === 'quality-notices') {
        void loadQualityNotices({ forceRefresh: false, silent: true });
        void loadMesTasks({ forceRefresh: false, silent: true });
        return;
      }
      if (viewMode === 'incoming-materials') {
        void loadNgMaterials({ forceRefresh: false, silent: true });
        void loadGrpoMaterials({ forceRefresh: false, silent: true });
      }
      if (viewMode === 'incoming-components') {
        void loadNgComponents({ forceRefresh: false, silent: true });
      }

      const curMonthWin = getCurrentMonthRangeIso();
      const hasExistingRows = rawRowsRef.current.length > 0;
      loadLiveOrders(settings, {
        forceRefresh: false,
        from: curMonthWin.from,
        to: curMonthWin.to,
        mergeWindow: hasExistingRows,
        fullSync: !hasExistingRows,
        silent: hasExistingRows,
        etag: currentMonthEtagRef.current || undefined,
      }).catch(() => {
        // Handled via errorBanner
      });
    };

    document.addEventListener('visibilitychange', handleTabReturn);
    window.addEventListener('focus', handleTabReturn);
    return () => {
      document.removeEventListener('visibilitychange', handleTabReturn);
      window.removeEventListener('focus', handleTabReturn);
    };
  }, [
    activePage,
    viewMode,
    sapConnected,
    circuitBreakerTripped,
    loading,
    settings,
    loadLiveOrders,
    loadQualityNotices,
    loadMesTasks,
    loadStageWastes,
    loadNgMaterials,
    loadNgComponents,
    loadGrpoMaterials,
  ]);

  const handleManualRefresh = () => {
    if (activePage === 'stage-defects') {
      void loadStageWastes({ forceRefresh: true });
      void loadMesTasks({ forceRefresh: true });
      return;
    }
    if (activePage === 'quality-notices') {
      void loadQualityNotices({ forceRefresh: true });
      void loadMesTasks({ forceRefresh: true });
      return;
    }
    if (viewMode === 'incoming-materials') {
      void loadNgMaterials({ forceRefresh: true });
      void loadGrpoMaterials({ forceRefresh: true });
    }
    if (viewMode === 'incoming-components') {
      void loadNgComponents({ forceRefresh: true });
    }
    const curMonthWin = getCurrentMonthRangeIso();
    let requestRange = activeWindow || { from: curMonthWin.from, to: curMonthWin.to };
    const spanned = getSpannedMonthKeys(requestRange.from, requestRange.to);
    if (spanned.length === 1) {
      const [y, m] = spanned[0].split('-').map(Number);
      const fullMonth = getMonthRangeIso(y, m);
      requestRange = { from: fullMonth.from, to: fullMonth.to };
    } else if (
      spanned.length > 1 &&
      requestRange.from <= curMonthWin.to &&
      requestRange.to >= curMonthWin.from
    ) {
      requestRange = { from: curMonthWin.from, to: curMonthWin.to };
    }
    const hasExistingRows = rawRowsRef.current.length > 0;
    lastRequestedRangeRef.current = `${requestRange.from}|${requestRange.to}`;
    loadLiveOrders(settings, {
      forceRefresh: true,
      from: requestRange.from,
      to: requestRange.to,
      mergeWindow: hasExistingRows,
      fullSync: !hasExistingRows,
    }).catch(() => {
      // Handled via errorBanner
    });
  };

  const handleToggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }, []);

  // Phím tắt Ctrl+F bật/tắt chế độ toàn màn hình (ẩn thanh điều hướng bên trái)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        handleToggleFullscreen();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleToggleFullscreen]);

  const handleCopySchemaSample = () => {
    const sample = rawRows[0] || {};
    const scalarSample: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(sample)) {
      if (!Array.isArray(v) && (v === null || typeof v !== 'object')) {
        scalarSample[k] = v;
      }
    }
    const payload = JSON.stringify(
      {
        sourceUsed: sapSourceUsed,
        totalLoaded: rawRows.length,
        totalAvailable,
        columns: detectedColumns,
        sampleRow: scalarSample,
      },
      null,
      2
    );
    navigator.clipboard?.writeText(payload).then(() => {
      setCopiedCols(true);
      window.setTimeout(() => setCopiedCols(false), 2500);
    });
  };

  // Chuyển từ Dashboard Toàn nhà máy sang /kiem-tra-chat-luong/chi-tiet kèm tham số URL sạch
  const handleDrillDownFromFactory = (target: {
    inspectionCode?: QcInspectionCode | 'ALL';
    detailCode?: QcPdDetailCode | 'ALL';
    statusCode?: QcStatusCode | 'ALL';
  }) => {
    const nextInspection = target.inspectionCode ?? 'ALL';
    const nextDetail = nextInspection === 'PD' ? (target.detailCode ?? 'ALL') : 'ALL';
    const nextStatus = target.statusCode ?? 'ALL';
    setFilters((prev) => ({
      ...prev,
      datePreset: factoryDate.datePreset,
      dateMonth: factoryDate.dateMonth,
      dateYear: factoryDate.dateYear,
      dateFrom: factoryDate.dateFrom,
      dateTo: factoryDate.dateTo,
      inspectionCode: nextInspection,
      detailCode: nextDetail,
      statusCode: nextStatus,
    }));
    navigateToRoute('qc-detail', {
      loai: nextInspection,
      chitiet: nextDetail,
      trangthai: nextStatus,
    });
  };

  // Hoãn phần tính toán nặng để bộ lọc phản hồi tức thì trên tập dữ liệu lớn.
  const deferredFilters = useDeferredValue(filters);

  // Tính toàn bộ dữ liệu hiển thị và các bộ đếm chỉ trong một lượt quét danh sách.
  const factoryScopedCount = useMemo(
    () =>
      filterOrdersByDate(
        orders,
        factoryDate.datePreset,
        factoryDate.dateFrom,
        factoryDate.dateTo,
        factoryDate.dateMonth,
        factoryDate.dateYear
      ).length,
    [orders, factoryDate]
  );
  const incomingMaterialNgCount = useMemo(() => {
    const bounds = resolveDateBounds(
      factoryDate.datePreset,
      factoryDate.dateFrom,
      factoryDate.dateTo,
      factoryDate.dateMonth,
      factoryDate.dateYear
    );
    const hasBounds = Boolean(bounds.from || bounds.to);
    return (ngMaterialsData.items || []).filter((item) => {
      if (!isIncludedNgWarehouseCode(item.warehouseNumber)) return false;
      if (!hasBounds) return true;
      const d = String(item.date || '').trim().slice(0, 10);
      if (!d) return false;
      if (bounds.from && d < bounds.from) return false;
      if (bounds.to && d > bounds.to) return false;
      return true;
    }).length;
  }, [ngMaterialsData.items, factoryDate]);
  const incomingMaterialGrpoCount = useMemo(
    () =>
      filterGrpoReceiptsByDate(
        grpoMaterialsData.items || [],
        factoryDate.datePreset,
        factoryDate.dateFrom,
        factoryDate.dateTo,
        factoryDate.dateMonth,
        factoryDate.dateYear
      ).length,
    [grpoMaterialsData.items, factoryDate]
  );
  const incomingComponentNgCount = useMemo(() => {
    const bounds = resolveDateBounds(
      factoryDate.datePreset,
      factoryDate.dateFrom,
      factoryDate.dateTo,
      factoryDate.dateMonth,
      factoryDate.dateYear
    );
    const hasBounds = Boolean(bounds.from || bounds.to);
    return (ngComponentsData.items || []).filter((item) => {
      if (!isNgVtWarehouseCode(item.warehouseNumber)) return false;
      if (!hasBounds) return true;
      const d = String(item.date || '').trim().slice(0, 10);
      if (!d) return false;
      if (bounds.from && d < bounds.from) return false;
      if (bounds.to && d > bounds.to) return false;
      return true;
    }).length;
  }, [ngComponentsData.items, factoryDate]);
  const incomingComponentSapCount = useMemo(
    () =>
      filterOrdersByDate(
        orders,
        factoryDate.datePreset,
        factoryDate.dateFrom,
        factoryDate.dateTo,
        factoryDate.dateMonth,
        factoryDate.dateYear
      ).filter(isIncomingComponentSapOrder).length,
    [orders, factoryDate]
  );
  const filterOptions = useMemo(() => extractFilterOptions(orders), [orders]);
  const dashboardSelection = useMemo(
    () => selectQcDashboardData(orders, deferredFilters),
    [orders, deferredFilters]
  );
  const {
    filteredOrders,
    filteredSummary,
    filteredDailyTrend,
    summaryForInspectionCounts,
    summaryForPdCounts,
    summaryForStatusCounts,
  } = dashboardSelection;

  // Chuỗi mô tả phạm vi lọc hiện tại cho Dashboard 2
  const activeScopeDescription = useMemo(() => {
    const parts: string[] = [];
    if (filters.inspectionCode === 'ALL') {
      parts.push('Tất cả 7 loại kiểm tra');
    } else {
      parts.push(QC_INSPECTION_MAP[filters.inspectionCode].fullLabel);
      if (filters.inspectionCode === 'PD') {
        parts.push(
          filters.detailCode === 'ALL'
            ? 'KSCL chi tiết: Tất cả (4 tiêu chí)'
            : `KSCL chi tiết: ${QC_PD_DETAIL_MAP[filters.detailCode].fullLabel}`
        );
      }
    }
    if (filters.statusCode !== 'ALL') {
      parts.push(`Trạng thái: ${QC_STATUS_MAP[filters.statusCode].fullLabel}`);
    }
    return parts.join('  ›  ');
  }, [filters]);

  const activeDepartmentDisplayName = useMemo(() => {
    if (!activeDepartmentSlug) return '';
    if (activeDepartmentSnapshot && activeDepartmentSnapshot.slug === activeDepartmentSlug) {
      return activeDepartmentSnapshot.department;
    }
    const found = departmentPpmSnapshot.find((d) => d.slug === activeDepartmentSlug);
    return found ? found.department : activeDepartmentSlug.toUpperCase();
  }, [activeDepartmentSlug, activeDepartmentSnapshot, departmentPpmSnapshot]);

  const activeHeaderTitle =
    activeRoute === 'notices-departments' && activeDepartmentSlug
      ? `Bộ Phận ${activeDepartmentDisplayName} (PPM)`
      : activeRouteDef.title;

  useEffect(() => {
    document.title = `${activeHeaderTitle} · ${brand.companyName}`;
  }, [activeHeaderTitle, brand.companyName]);

  const activeHeaderSyncedAt =
    activePage === 'stage-defects'
      ? stageWasteData.updatedAt || lastSyncedAt
      : activePage === 'quality-notices'
        ? noticeSyncedAt || lastSyncedAt
        : lastSyncedAt;
  const activeHeaderLoading =
    activePage === 'stage-defects'
      ? stageWasteLoading
      : activePage === 'quality-notices'
        ? noticeLoading || mesLoading
        : loading;
  const activeHeaderConnected =
    activePage === 'stage-defects'
      ? stageWasteLoading || (!stageWasteError && stageWasteData.stageWasteTasks.length > 0)
      : activePage === 'quality-notices'
        ? noticeLoading || sapConnected
        : loading || sapConnected;

  return (
    <div className="min-h-[100dvh] px-2.5 py-2.5 sm:px-4 sm:py-3.5 lg:px-5 2xl:px-6">
      <div
        className={`w-full mx-auto xl:flex xl:items-start xl:gap-4 ${
          isFullscreen ? 'max-w-none' : 'max-w-[2240px]'
        }`}
      >
        {!isFullscreen && (
          <AppSidebar
            activePage={activePage}
            collapsed={sidebarCollapsed}
            onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
            onSelectRoute={(route) => navigateToRoute(route)}
          />
        )}

        <div className="flex-1 min-w-0 space-y-4">
        <HeaderBar
          appTitle={activeHeaderTitle}
          sapConnected={activeHeaderConnected}
          lastSyncedAt={activeHeaderSyncedAt}
          loading={activeHeaderLoading}
          showingBrowserCache={showingBrowserCache}
          isFullscreen={isFullscreen}
          onRefresh={handleManualRefresh}
          onToggleFullscreen={handleToggleFullscreen}
        />

        {activePage === 'stage-defects' ? (
          <StageDefectsPage
            stageWasteData={stageWasteData}
            loading={stageWasteLoading}
            error={stageWasteError}
            onRefresh={() => void loadStageWastes({ forceRefresh: true })}
            mesData={mesData}
            mesProductionLoading={mesLoading}
            onRefreshMesProduction={() => void loadMesTasks({ forceRefresh: true })}
            dashboardTargets={dashboardTargets}
            onSaveTargets={handleSaveDashboardTargets}
            noticeRawRows={noticeRawRows}
          />
        ) : activePage === 'quality-notices' ? (
          <QualityNoticesPage
            activeSubView={noticeSubView}
            activeDepartmentSlug={activeDepartmentSlug}
            onSelectSubView={(sub) =>
              navigateToRoute(sub === 'departments' ? 'notices-departments' : 'notices-overview')
            }
            onSelectDepartmentSlug={(slug) =>
              navigateToRoute('notices-departments', undefined, slug)
            }
            rawRows={noticeRawRows}
            detectedColumns={noticeColumns}
            sourceUsed={noticeSourceUsed}
            loading={noticeLoading}
            errorBanner={noticeError}
            mesData={mesData}
            mesLoading={mesLoading}
            mesError={mesError}
            mesSyncProgress={mesSyncProgress}
            ppmTarget={ppmTarget}
            scrapPpmTarget={dashboardTargets.factoryScrapPpm}
            onChangePpmTarget={handleChangePpmTarget}
            onChangeScrapPpmTarget={handleChangeScrapPpmTarget}
            onRefreshNotices={() => void loadQualityNotices({ forceRefresh: true })}
            onRefreshMes={() => void loadMesTasks({ forceRefresh: true })}
            onDepartmentMetricsChange={setDepartmentPpmSnapshot}
            onActiveDepartmentSnapshotChange={setActiveDepartmentSnapshot}
          />
        ) : (
        <>
        {/* Thanh chuyển đổi 4 góc nhìn Kiểm tra chất lượng */}
        <nav className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => navigateToRoute('qc-overview')}
            className={`flex items-center justify-between gap-3 px-4 py-3 rounded-2xl border text-left transition-all cursor-pointer shadow-lg ${
              viewMode === 'factory'
                ? 'bg-white text-slate-900 border-sky-400 ring-2 ring-sky-400/45'
                : 'bg-slate-900/55 text-sky-100 border-white/15 hover:bg-slate-900/75'
            }`}
          >
            <div className="flex items-center gap-3 min-w-0">
              <div
                className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                  viewMode === 'factory'
                    ? 'bg-gradient-to-br from-sky-600 to-teal-600 text-white shadow-sm'
                    : 'bg-white/10 text-sky-300'
                }`}
              >
                <Factory className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="text-sm font-extrabold truncate">Tổng quan Toàn Nhà Máy</div>
              </div>
            </div>
            <span
              className={`px-3 py-1 rounded-xl text-xs font-extrabold tabular-nums shrink-0 ${
                viewMode === 'factory'
                  ? 'bg-sky-100 text-sky-800'
                  : 'bg-white/10 text-white'
              }`}
            >
              {waitingForActiveRange
                ? 'Đang tải kỳ…'
                : `${factoryScopedCount.toLocaleString('vi-VN')} lệnh`}
            </span>
          </button>

          <button
            type="button"
            onClick={() => navigateToRoute('qc-detail')}
            className={`flex items-center justify-between gap-3 px-4 py-3 rounded-2xl border text-left transition-all cursor-pointer shadow-lg ${
              viewMode === 'filtered'
                ? 'bg-white text-slate-900 border-teal-400 ring-2 ring-teal-400/45'
                : 'bg-slate-900/55 text-sky-100 border-white/15 hover:bg-slate-900/75'
            }`}
          >
            <div className="flex items-center gap-3 min-w-0">
              <div
                className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                  viewMode === 'filtered'
                    ? 'bg-gradient-to-br from-teal-600 to-emerald-600 text-white shadow-sm'
                    : 'bg-white/10 text-teal-300'
                }`}
              >
                <Filter className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="text-sm font-extrabold truncate">Phân tích & Lọc Chi Tiết</div>
              </div>
            </div>
            <span
              className={`px-3 py-1 rounded-xl text-xs font-extrabold tabular-nums shrink-0 ${
                viewMode === 'filtered'
                  ? 'bg-teal-100 text-teal-800'
                  : 'bg-white/10 text-white'
              }`}
            >
              {waitingForActiveRange
                ? 'Đang tải kỳ…'
                : `${filteredOrders.length.toLocaleString('vi-VN')} lệnh`}
            </span>
          </button>

          <button
            type="button"
            onClick={() => navigateToRoute('qc-incoming-materials')}
            className={`flex items-center justify-between gap-3 px-4 py-3 rounded-2xl border text-left transition-all cursor-pointer shadow-lg ${
              viewMode === 'incoming-materials'
                ? 'bg-white text-slate-900 border-amber-400 ring-2 ring-amber-400/45'
                : 'bg-slate-900/55 text-sky-100 border-white/15 hover:bg-slate-900/75'
            }`}
          >
            <div className="flex items-center gap-3 min-w-0">
              <div
                className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                  viewMode === 'incoming-materials'
                    ? 'bg-gradient-to-br from-amber-500 to-rose-600 text-white shadow-sm'
                    : 'bg-white/10 text-amber-300'
                }`}
              >
                <Layers className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="text-sm font-extrabold truncate">Chất lượng đầu vào Nguyên Vật Liệu</div>
              </div>
            </div>
            <span
              className={`px-3 py-1 rounded-xl text-xs font-extrabold tabular-nums shrink-0 ${
                viewMode === 'incoming-materials'
                  ? 'bg-amber-100 text-amber-900'
                  : 'bg-white/10 text-white'
              }`}
            >
              {incomingMaterialNgCount} NG · {incomingMaterialGrpoCount} phiếu
            </span>
          </button>

          <button
            type="button"
            onClick={() => navigateToRoute('qc-incoming-components')}
            className={`flex items-center justify-between gap-3 px-4 py-3 rounded-2xl border text-left transition-all cursor-pointer shadow-lg ${
              viewMode === 'incoming-components'
                ? 'bg-white text-slate-900 border-indigo-400 ring-2 ring-indigo-400/45'
                : 'bg-slate-900/55 text-sky-100 border-white/15 hover:bg-slate-900/75'
            }`}
          >
            <div className="flex items-center gap-3 min-w-0">
              <div
                className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                  viewMode === 'incoming-components'
                    ? 'bg-gradient-to-br from-indigo-600 to-sky-600 text-white shadow-sm'
                    : 'bg-white/10 text-indigo-300'
                }`}
              >
                <Cpu className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <div className="text-sm font-extrabold truncate">Chất lượng đầu vào Linh kiện</div>
              </div>
            </div>
            <span
              className={`px-3 py-1 rounded-xl text-xs font-extrabold tabular-nums shrink-0 ${
                viewMode === 'incoming-components'
                  ? 'bg-indigo-100 text-indigo-900'
                  : 'bg-white/10 text-white'
              }`}
            >
              {incomingComponentNgCount} NG · {incomingComponentSapCount} lệnh
            </span>
          </button>
        </nav>

        {/* Banner lỗi kết nối nếu có */}
        {errorBanner && (
          <div
            className={`rounded-2xl px-4 py-3.5 shadow-lg flex flex-wrap items-center justify-between gap-3 border ${
              circuitBreakerTripped
                ? 'bg-amber-950/85 border-amber-400/50 text-amber-50'
                : 'bg-rose-950/85 border-rose-400/40 text-rose-50'
            }`}
          >
            <div className="flex items-start gap-2.5 text-sm">
              {circuitBreakerTripped ? (
                <ShieldAlert className="w-5 h-5 text-amber-300 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-5 h-5 text-rose-300 shrink-0 mt-0.5" />
              )}
              <div>
                <div className="font-bold">
                  {circuitBreakerTripped
                    ? 'Bảo vệ đăng nhập đang tạm dừng'
                    : 'Chưa kết nối được nguồn dữ liệu'}
                </div>
                <div className="text-xs opacity-90 mt-0.5">{errorBanner}</div>
              </div>
            </div>
            {!circuitBreakerTripped && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleManualRefresh}
                  disabled={loading}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-white text-slate-900 text-xs font-bold hover:bg-sky-50 transition cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                  Thử lại
                </button>
              </div>
            )}
          </div>
        )}

        {/* Banner cảnh báo nguồn trống */}
        {!errorBanner && sapConnected && !loading && orders.length === 0 && (
          <div className="rounded-2xl bg-amber-950/80 border border-amber-400/45 text-amber-50 px-4 py-3.5 shadow-lg flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 text-sm">
              <AlertCircle className="w-5 h-5 text-amber-300 shrink-0 mt-0.5" />
              <div>
                <div className="font-bold">
                  Đã kết nối nhưng nguồn hiện không có dòng dữ liệu
                </div>
                <div className="text-xs text-amber-100/90 mt-0.5">
                  Kiểm tra lại cấu hình nguồn dữ liệu trên file <strong>.env</strong> cho{' '}
                  <strong>{settings.companyDb || health?.companyDb}</strong>.
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={handleManualRefresh}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-white text-slate-900 text-xs font-bold hover:bg-sky-50 transition cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Tải lại
            </button>
          </div>
        )}

        {/* Banner gợi ý ánh xạ cột nếu bảng SAP chưa khớp được mã 7 Loại KT / 5 Trạng thái */}
        {!errorBanner && needsColumnMapping && (
          <div className="rounded-2xl bg-sky-950/85 border border-sky-400/45 text-sky-50 px-4 py-3.5 shadow-lg flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2.5 text-sm">
              <Sliders className="w-5 h-5 text-sky-300 shrink-0 mt-0.5" />
              <div>
                <div className="font-bold">
                  Đã tải {orders.length.toLocaleString('vi-VN')} lệnh — cần kiểm tra cấu hình ánh xạ cột trên .env
                </div>
                <div className="text-xs text-sky-100/90 mt-0.5">
                  Phát hiện {detectedColumns.length} cột dữ liệu. Bấm{' '}
                  <strong>Copy danh sách cột</strong> để đối chiếu và cấu hình trên file <strong>.env</strong>.
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleCopySchemaSample}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-white text-slate-900 text-xs font-bold hover:bg-sky-50 transition cursor-pointer"
              >
                {copiedCols ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                    Đã copy cột mẫu
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    Copy danh sách cột
                  </>
                )}
              </button>
            </div>
          </div>
        )}

        {/* Ẩn dữ liệu thuộc kỳ cũ cho tới khi SAP tải xong kỳ đang chọn */}
        {waitingForActiveRange ? (
          <div
            className="min-h-48 rounded-2xl bg-white/95 border border-white/60 shadow-lg p-8 flex flex-col items-center justify-center text-center gap-3"
            role="status"
            aria-live="polite"
          >
            {loading ? (
              <RefreshCw className="w-8 h-8 text-sky-600 animate-spin" />
            ) : (
              <AlertCircle className="w-8 h-8 text-amber-500" />
            )}
            <div>
              <div className="font-bold text-slate-900">
                {loading
                  ? 'Đang tải dữ liệu cho kỳ đang chọn…'
                  : errorBanner
                    ? 'Chưa tải được dữ liệu cho kỳ đang chọn'
                    : 'Đang chuẩn bị tải dữ liệu…'}
              </div>
              {activeWindow && (
                <div className="mt-1 text-sm text-slate-500">
                  Phạm vi: {activeWindow.from} – {activeWindow.to}
                </div>
              )}
              <div className="mt-1 text-xs text-slate-400">
                Số liệu kỳ trước được ẩn để tránh hiển thị nhầm phạm vi.
              </div>
            </div>
            {!loading && errorBanner && (
              <button
                type="button"
                onClick={handleManualRefresh}
                className="mt-1 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-500"
              >
                Tải lại kỳ này
              </button>
            )}
          </div>
        ) : viewMode === 'factory' ? (
          <FactoryOverviewDashboard
            orders={orders}
            totalAvailable={totalAvailable}
            datePreset={factoryDate.datePreset}
            dateMonth={factoryDate.dateMonth}
            dateYear={factoryDate.dateYear}
            dateFrom={factoryDate.dateFrom}
            dateTo={factoryDate.dateTo}
            onChangeDate={setFactoryDate}
            onDrillDown={handleDrillDownFromFactory}
          />
        ) : viewMode === 'incoming-materials' ? (
          <IncomingMaterialQualityPage
            grpoReceiptsData={grpoMaterialsData}
            grpoReceiptsLoading={grpoMaterialsLoading}
            grpoReceiptsError={grpoMaterialsError}
            ngMaterialsData={ngMaterialsData}
            ngMaterialsLoading={ngMaterialsLoading}
            ngMaterialsError={ngMaterialsError}
            datePeriod={factoryDate}
            onChangeDate={setFactoryDate}
            onRefresh={() => {
              void loadNgMaterials({ forceRefresh: true });
              void loadGrpoMaterials({ forceRefresh: true });
            }}
          />
        ) : viewMode === 'incoming-components' ? (
          <IncomingComponentQualityPage
            sapOrders={orders}
            ngComponentsData={ngComponentsData}
            ngComponentsLoading={ngComponentsLoading}
            ngComponentsError={ngComponentsError}
            datePeriod={factoryDate}
            onChangeDate={setFactoryDate}
            onRefresh={() => void loadNgComponents({ forceRefresh: true })}
          />
        ) : (
          <div className="space-y-4">
            <FilterBar
              filters={filters}
              countsByInspection={summaryForInspectionCounts.byInspection}
              countsByPdDetail={summaryForPdCounts.byPdDetail}
              countsByStatus={summaryForStatusCounts.byStatus}
              baseTotalForInspection={summaryForInspectionCounts.total}
              baseTotalForPd={summaryForPdCounts.total}
              baseTotalForStatus={summaryForStatusCounts.total}
              departments={filterOptions.departments}
              warehouses={filterOptions.warehouses}
              stageCodes={filterOptions.stageCodes}
              totalCount={orders.length}
              totalAvailable={totalAvailable}
              filteredCount={filteredOrders.length}
              onChange={setFilters}
              onReset={() => setFilters(createInitialFilters())}
            />

            {/* Thanh tóm tắt phạm vi đang lọc & Tổng số lệnh QLCL */}
            <div className="rounded-2xl bg-gradient-to-r from-sky-900/90 via-teal-900/90 to-slate-900/90 border border-sky-300/30 px-5 py-3.5 text-white shadow-lg flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs sm:text-sm font-medium text-sky-100">
                <span className="uppercase text-[11px] font-bold tracking-wider text-sky-300 mr-2">
                  Phạm vi đang hiển thị:
                </span>
                <strong className="text-white">{activeScopeDescription}</strong>
              </div>
              <div className="inline-flex items-baseline gap-1.5 bg-white/15 px-3.5 py-1.5 rounded-xl border border-white/20">
                <span className="text-xs text-sky-100">Số lệnh QLCL:</span>
                <span className="text-xl font-extrabold text-white tabular-nums">
                  {filteredSummary.total.toLocaleString('vi-VN')}
                </span>
                <span className="text-xs text-sky-200">lệnh</span>
              </div>
            </div>

            <ChartsSection
              orders={filteredOrders}
              summary={filteredSummary}
              dailyTrend={filteredDailyTrend}
              selectedInspection={filters.inspectionCode}
              selectedPdDetail={filters.detailCode}
              selectedStatus={filters.statusCode}
              sections="top"
              onSelectStatus={(st) => setFilters((prev) => ({ ...prev, statusCode: st }))}
              onSelectInspection={(code) =>
                setFilters((prev) => ({
                  ...prev,
                  inspectionCode: code,
                  detailCode: code === 'PD' ? prev.detailCode : 'ALL',
                }))
              }
              onSelectPdDetail={(dt) => setFilters((prev) => ({ ...prev, detailCode: dt }))}
            />

            <KpiCards
              summary={filteredSummary}
              totalAvailable={
                filters.inspectionCode === 'ALL' &&
                filters.statusCode === 'ALL' &&
                filters.datePreset === 'all' &&
                !filters.search.trim()
                  ? totalAvailable
                  : null
              }
              activeStatusFilter={filters.statusCode}
              onSelectStatus={(st) => setFilters((prev) => ({ ...prev, statusCode: st }))}
            />

            <ChartsSection
              orders={filteredOrders}
              summary={filteredSummary}
              dailyTrend={filteredDailyTrend}
              selectedInspection={filters.inspectionCode}
              selectedPdDetail={filters.detailCode}
              selectedStatus={filters.statusCode}
              sections="bottom"
              onSelectStatus={(st) => setFilters((prev) => ({ ...prev, statusCode: st }))}
              onSelectInspection={(code) =>
                setFilters((prev) => ({
                  ...prev,
                  inspectionCode: code,
                  detailCode: code === 'PD' ? prev.detailCode : 'ALL',
                }))
              }
              onSelectPdDetail={(dt) => setFilters((prev) => ({ ...prev, detailCode: dt }))}
            />

            <OrdersTable orders={filteredOrders} onSelectOrder={setSelectedOrder} />
          </div>
        )}
        </>
        )}

        <footer className="pb-2 pt-1 text-center text-xs text-sky-100/55">
          {brand.companyName} · Hệ thống Dashboard
        </footer>
        </div>
      </div>

      <OrderDetailModal order={selectedOrder} onClose={() => setSelectedOrder(null)} />
    </div>
  );
}

export default App;
