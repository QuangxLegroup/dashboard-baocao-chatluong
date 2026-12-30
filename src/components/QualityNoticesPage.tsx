import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Building2,
  CheckCircle2,
  Database,
  Gauge,
  PackageX,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Target,
  TrendingUp,
  Truck,
  Users,
} from 'lucide-react';
import {
  DepartmentPpmDashboard,
  type ActiveDepartmentSnapshot,
} from './DepartmentPpmDashboard';
import { DatePeriodFilter, getCurrentMonthNumber, getCurrentYearNumber } from './DatePeriodFilter';
import { FloatingChartTooltip, type TooltipAnchor } from './FloatingChartTooltip';
import { HoverScrollArea } from './HoverScrollArea';
import { PpmRadialGauge } from './PpmRadialGauge';
import { QualityNoticeDetailModal } from './QualityNoticeDetailModal';
import { TablePagination, useTablePaginationScroll } from './TablePagination';
import { QUALITY_NOTICE_MAP, QUALITY_NOTICE_TYPES } from '../constants/qcDefinitions';
import {
  buildMesDivisionDirectoryFromRollups,
  buildNoticeDailyTrend,
  buildTopNgItems,
  calculatePpm,
  computeQualityNoticeSummary,
  filterMesRollupsByDateRange,
  filterMesTasksByDateRange,
  filterQualityNotices,
  mapSapRowsToQualityNotices,
} from '../services/qualityNoticeMapper';
import { deduplicateMesOutputTasks } from '../services/mesQuantity';
import {
  FACTORY_SCRAP_TARGET_PPM,
} from '../services/qualityPpmSummary';
import type {
  DepartmentPpmMetric,
  MesOperationalTasksResult,
  MesSyncProgress,
  QualityNotice,
  QualityNoticeFilterState,
  QualityNoticeTypeCode,
} from '../types/qc';
import { resolveDateBounds } from '../utils/qcAnalytics';

interface QualityNoticesPageProps {
  activeSubView: 'overview' | 'departments';
  activeDepartmentSlug: string;
  onSelectSubView: (sub: 'overview' | 'departments') => void;
  onSelectDepartmentSlug: (slug: string) => void;
  rawRows: Record<string, unknown>[];
  detectedColumns: string[];
  sourceUsed: string;
  loading: boolean;
  errorBanner: string;
  mesData: MesOperationalTasksResult;
  mesLoading: boolean;
  mesError: string;
  mesSyncProgress?: MesSyncProgress | null;
  ppmTarget: number;
  scrapPpmTarget?: number;
  onChangePpmTarget: (next: number) => void;
  onChangeScrapPpmTarget?: (next: number) => void;
  onRefreshNotices: () => void;
  onRefreshMes: () => void;
  onDepartmentMetricsChange?: (metrics: DepartmentPpmMetric[]) => void;
  onActiveDepartmentSnapshotChange?: (snap: ActiveDepartmentSnapshot | null) => void;
}

const createInitialNoticeFilters = (): QualityNoticeFilterState => ({
  search: '',
  noticeTypeCode: 'ALL',
  datePreset: 'month',
  dateMonth: getCurrentMonthNumber(),
  dateYear: getCurrentYearNumber(),
  dateFrom: '',
  dateTo: '',
});

type SortField = 'issueDate' | 'ngQuantity' | 'code' | 'noticeTypeCode' | 'itemCode';

function formatPpm(ppm: number | null): string {
  if (ppm === null) return '—';
  if (ppm >= 1000) return Math.round(ppm).toLocaleString('vi-VN');
  return ppm.toLocaleString('vi-VN', { maximumFractionDigits: 1 });
}

function formatQty(n: number): string {
  return n.toLocaleString('vi-VN', { maximumFractionDigits: 2 });
}

function formatDisplayDate(iso: string, fallback = ''): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  return iso || fallback || '—';
}

function getNoticeTypeIcon(code: Exclude<QualityNoticeTypeCode, 'OTHER'>) {
  if (code === '1') return Users;
  if (code === '2') return Truck;
  return Building2;
}

export function QualityNoticesPage({
  activeSubView,
  activeDepartmentSlug,
  onSelectSubView,
  onSelectDepartmentSlug,
  rawRows,
  loading,
  errorBanner,
  mesData,
  mesLoading,
  mesError,
  mesSyncProgress,
  ppmTarget,
  scrapPpmTarget = FACTORY_SCRAP_TARGET_PPM,
  onChangePpmTarget,
  onChangeScrapPpmTarget,
  onRefreshNotices,
  onRefreshMes,
  onDepartmentMetricsChange,
  onActiveDepartmentSnapshotChange,
}: QualityNoticesPageProps) {
  const [filters, setFilters] = useState<QualityNoticeFilterState>(createInitialNoticeFilters);
  const [sortField, setSortField] = useState<SortField>('issueDate');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);
  const pageSize = 25;

  const [selectedNotice, setSelectedNotice] = useState<QualityNotice | null>(null);
  const [editingTarget, setEditingTarget] = useState(false);
  const [targetDraft, setTargetDraft] = useState(String(ppmTarget));
  const [editingScrapTarget, setEditingScrapTarget] = useState(false);
  const [scrapTargetDraft, setScrapTargetDraft] = useState(String(scrapPpmTarget));
  const effectiveScrapTarget = scrapPpmTarget > 0 ? scrapPpmTarget : FACTORY_SCRAP_TARGET_PPM;
  const [hoveredTrend, setHoveredTrend] = useState<{
    point: ReturnType<typeof buildNoticeDailyTrend>[number];
    anchor: TooltipAnchor;
  } | null>(null);
  const dismissTrendTooltip = useCallback(() => setHoveredTrend(null), []);

  useEffect(() => {
    setHoveredTrend(null);
    if (activeSubView !== 'departments') {
      onActiveDepartmentSnapshotChange?.(null);
    }
  }, [activeSubView, filters, onActiveDepartmentSnapshotChange]);

  // Ánh xạ dữ liệu @GNSPL từ SAP B1
  const { notices } = useMemo(() => mapSapRowsToQualityNotices(rawRows, {}), [rawRows]);

  // Dữ liệu nền cho bộ đếm 3 Loại thông báo (giữ bộ lọc ngày + tìm kiếm)
  const noticesForTypeCounts = useMemo(
    () => filterQualityNotices(notices, { ...filters, noticeTypeCode: 'ALL' }),
    [notices, filters]
  );

  // Dữ liệu sau lọc cuối cùng
  const filteredNotices = useMemo(() => filterQualityNotices(notices, filters), [notices, filters]);

  // Tổng sản lượng thành phẩm từ MES (đã gồm NG), tự động khớp khoảng ngày báo cáo.
  const dateBounds = useMemo(
    () =>
      resolveDateBounds(
        filters.datePreset,
        filters.dateFrom,
        filters.dateTo,
        filters.dateMonth,
        filters.dateYear
      ),
    [filters.datePreset, filters.dateFrom, filters.dateTo, filters.dateMonth, filters.dateYear]
  );
  const hasDateBounds = Boolean(dateBounds.from || dateBounds.to);

  const hasCompactRollups = Array.isArray(mesData.dailyRollups) && mesData.dailyRollups.length > 0;

  const scopedMesRollups = useMemo(
    () =>
      hasCompactRollups
        ? filterMesRollupsByDateRange(mesData.dailyRollups!, {
            matchDateRange: hasDateBounds,
            dateFrom: dateBounds.from,
            dateTo: dateBounds.to,
          })
        : [],
    [hasCompactRollups, mesData.dailyRollups, hasDateBounds, dateBounds.from, dateBounds.to]
  );

  const periodMesDirectory = useMemo(
    () =>
      hasCompactRollups
        ? buildMesDivisionDirectoryFromRollups(scopedMesRollups, mesData.lookupMaps)
        : undefined,
    [hasCompactRollups, scopedMesRollups, mesData.lookupMaps]
  );

  const allMesDirectory = useMemo(
    () =>
      hasCompactRollups
        ? buildMesDivisionDirectoryFromRollups(mesData.dailyRollups!, mesData.lookupMaps)
        : undefined,
    [hasCompactRollups, mesData.dailyRollups, mesData.lookupMaps]
  );

  const scopedMesTasks = useMemo(
    () =>
      hasCompactRollups
        ? []
        : filterMesTasksByDateRange(mesData.tasks, {
            matchDateRange: hasDateBounds,
            dateFrom: dateBounds.from,
            dateTo: dateBounds.to,
            onlyOpen: false,
          }),
    [hasCompactRollups, mesData.tasks, hasDateBounds, dateBounds.from, dateBounds.to]
  );

  const scopedMesOutputTasks = useMemo(
    () =>
      hasCompactRollups
        ? []
        : filterMesTasksByDateRange(deduplicateMesOutputTasks(mesData.tasks), {
            matchDateRange: hasDateBounds,
            dateFrom: dateBounds.from,
            dateTo: dateBounds.to,
            onlyOpen: false,
          }),
    [hasCompactRollups, mesData.tasks, hasDateBounds, dateBounds.from, dateBounds.to]
  );

  const mesEffective = useMemo(() => {
    if (hasCompactRollups) {
      let total = 0;
      let count = 0;
      for (const r of scopedMesRollups) {
        total += r.factoryUsedQuantity ?? 0;
        count += r.factoryTaskCount ?? 0;
      }
      return { totalUsed: Math.round(total * 1000) / 1000, matchedTaskCount: count };
    }
    if (mesData.tasks.length === 0) {
      return { totalUsed: hasDateBounds ? 0 : mesData.totalUsedQuantity, matchedTaskCount: 0 };
    }
    let total = 0;
    for (const t of scopedMesOutputTasks) {
      total += Math.max(0, Number(t.usedQuantity) || 0);
    }
    return { totalUsed: Math.round(total * 1000) / 1000, matchedTaskCount: scopedMesOutputTasks.length };
  }, [
    hasCompactRollups,
    scopedMesRollups,
    mesData.tasks.length,
    mesData.totalUsedQuantity,
    hasDateBounds,
    scopedMesOutputTasks,
  ]);

  const typeCountsSummary = useMemo(
    () => computeQualityNoticeSummary(noticesForTypeCounts, mesEffective.totalUsed, ppmTarget),
    [noticesForTypeCounts, mesEffective.totalUsed, ppmTarget]
  );

  const summary = useMemo(
    () => computeQualityNoticeSummary(filteredNotices, mesEffective.totalUsed, ppmTarget),
    [filteredNotices, mesEffective.totalUsed, ppmTarget]
  );

  const scopedWarehouseScrapRollups = useMemo(() => {
    const rollups = mesData.warehouseScrapRollups || [];
    if (!hasDateBounds) return rollups;
    return rollups.filter((row) => {
      if (!row.date) return false;
      if (dateBounds.from && row.date < dateBounds.from) return false;
      if (dateBounds.to && row.date > dateBounds.to) return false;
      return true;
    });
  }, [mesData.warehouseScrapRollups, hasDateBounds, dateBounds.from, dateBounds.to]);

  const factoryScrapAvailable = mesData.warehouseScrapAvailable === true;
  const factoryScrapQuantity = useMemo(
    () => scopedWarehouseScrapRollups.reduce((sum, row) => sum + Math.max(0, Number(row.quantity) || 0), 0),
    [scopedWarehouseScrapRollups]
  );

  const factoryScrapPpm = useMemo(
    () => factoryScrapAvailable ? calculatePpm(factoryScrapQuantity, mesEffective.totalUsed) : null,
    [factoryScrapAvailable, factoryScrapQuantity, mesEffective.totalUsed]
  );

  const dailyTrend = useMemo(
    () => buildNoticeDailyTrend(filteredNotices, mesEffective.totalUsed, 0, dateBounds, true),
    [filteredNotices, mesEffective.totalUsed, dateBounds]
  );

  const topNgItems = useMemo(
    () => buildTopNgItems(filteredNotices, mesEffective.totalUsed, 8),
    [filteredNotices, mesEffective.totalUsed]
  );

  const sortedNotices = useMemo(() => {
    const arr = [...filteredNotices];
    arr.sort((a, b) => {
      let cmp = 0;
      if (sortField === 'ngQuantity') cmp = a.ngQuantity - b.ngQuantity;
      else if (sortField === 'issueDate') cmp = (a.issueDate || '').localeCompare(b.issueDate || '');
      else if (sortField === 'code')
        cmp = a.code.localeCompare(b.code, 'vi', { numeric: true, sensitivity: 'base' });
      else if (sortField === 'noticeTypeCode') cmp = a.noticeTypeCode.localeCompare(b.noticeTypeCode);
      else if (sortField === 'itemCode') cmp = a.itemCode.localeCompare(b.itemCode, 'vi');
      return sortDir === 'asc' ? cmp : -cmp;
    });
    return arr;
  }, [filteredNotices, sortField, sortDir]);

  const totalPages = Math.max(1, Math.ceil(sortedNotices.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedNotices = useMemo(
    () => sortedNotices.slice((safePage - 1) * pageSize, safePage * pageSize),
    [sortedNotices, safePage]
  );

  const { anchorRef: tableAnchorRef, triggerScrollToTableTop } =
    useTablePaginationScroll<HTMLElement>(safePage);
  const handlePageChange = (nextPage: number) => {
    const clamped = Math.min(totalPages, Math.max(1, nextPage));
    if (clamped === safePage) return;
    triggerScrollToTableTop();
    setPage(clamped);
  };

  const handleSort = (field: SortField) => {
    if (sortField === field) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSortField(field);
      setSortDir(field === 'ngQuantity' || field === 'issueDate' ? 'desc' : 'asc');
    }
    setPage(1);
  };

  const defaultMonth = getCurrentMonthNumber();
  const defaultYear = getCurrentYearNumber();
  const hasActiveFilters =
    Boolean(filters.search.trim()) ||
    filters.noticeTypeCode !== 'ALL' ||
    filters.datePreset !== 'month' ||
    (filters.dateMonth ?? defaultMonth) !== defaultMonth ||
    (filters.dateYear ?? defaultYear) !== defaultYear;

  const maxDailyNg = Math.max(1, ...dailyTrend.map((d) => d.ngQuantity));
  const maxItemNg = Math.max(1, ...topNgItems.map((i) => i.ngQuantity));
  const unclassifiedCount = typeCountsSummary.byTypeCount.OTHER || 0;
  const renderSortIcon = (field: SortField) => {
    if (sortField !== field) return <ArrowUpDown className="w-3.5 h-3.5 opacity-40" />;
    return sortDir === 'asc' ? (
      <ArrowUp className="w-3.5 h-3.5 text-sky-600" />
    ) : (
      <ArrowDown className="w-3.5 h-3.5 text-sky-600" />
    );
  };

  return (
    <div className="space-y-4">
      {/* Thanh chuyển đổi 2 sub-route Thông báo chất lượng (/thong-bao-chat-luong <-> /thong-bao-chat-luong/bo-phan) */}
      <nav className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <button
          type="button"
          onClick={() => onSelectSubView('overview')}
          className={`flex items-center justify-between gap-3 px-4 py-3 rounded-2xl border text-left transition-all cursor-pointer shadow-lg ${
            activeSubView === 'overview'
              ? 'bg-white text-slate-900 border-sky-400 ring-2 ring-sky-400/45'
              : 'bg-slate-900/55 text-sky-100 border-white/15 hover:bg-slate-900/75'
          }`}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div
              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                activeSubView === 'overview'
                  ? 'bg-gradient-to-br from-sky-600 to-teal-600 text-white shadow-sm'
                  : 'bg-white/10 text-sky-300'
              }`}
            >
              <Gauge className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-extrabold truncate">Tổng quan PPM Toàn Nhà Máy</div>
            </div>
          </div>
          <span
            className={`px-3 py-1 rounded-xl text-xs font-extrabold tabular-nums shrink-0 ${
              activeSubView === 'overview'
                ? 'bg-sky-100 text-sky-800'
                : 'bg-white/10 text-white'
            }`}
          >
            {summary.ppm !== null ? `${formatPpm(summary.ppm)} PPM` : `${filteredNotices.length} phiếu`}
          </span>
        </button>

        <button
          type="button"
          onClick={() => onSelectSubView('departments')}
          className={`flex items-center justify-between gap-3 px-4 py-3 rounded-2xl border text-left transition-all cursor-pointer shadow-lg ${
            activeSubView === 'departments'
              ? 'bg-white text-slate-900 border-teal-400 ring-2 ring-teal-400/45'
              : 'bg-slate-900/55 text-sky-100 border-white/15 hover:bg-slate-900/75'
          }`}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div
              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                activeSubView === 'departments'
                  ? 'bg-gradient-to-br from-teal-600 to-emerald-600 text-white shadow-sm'
                  : 'bg-white/10 text-teal-300'
              }`}
            >
              <Building2 className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-extrabold truncate">Dashboard riêng theo Bộ phận</div>
            </div>
          </div>
        </button>
      </nav>

      {/* Chỉ hiện banner lỗi khi mất kết nối */}
      {errorBanner && (
        <div className="rounded-2xl bg-rose-950/85 border border-rose-400/40 text-rose-50 px-4 py-3.5 shadow-lg flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 text-sm">
            <AlertCircle className="w-5 h-5 text-rose-300 shrink-0 mt-0.5" />
            <div>
              <div className="font-bold">Chưa đọc được dữ liệu Thông báo chất lượng</div>
              <div className="text-xs opacity-90 mt-0.5">{errorBanner}</div>
            </div>
          </div>
          <button
            type="button"
            onClick={onRefreshNotices}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-white text-slate-900 text-xs font-bold hover:bg-sky-50 transition cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Thử lại
          </button>
        </div>
      )}

      {mesSyncProgress?.syncing && (() => {
        const pct =
          mesSyncProgress.totalEntities > 0
            ? Math.min(99, Math.max(2, Math.round((mesSyncProgress.loadedEntities / mesSyncProgress.totalEntities) * 100)))
            : null;
        const sec = Math.max(0, Math.round((mesSyncProgress.elapsedMs || 0) / 1000));
        const elapsedText = sec >= 60 ? `${Math.floor(sec / 60)}p ${sec % 60}s` : `${sec}s`;
        return (
          <div className="rounded-2xl bg-sky-950/85 border border-sky-400/45 text-sky-50 px-4 py-3.5 shadow-lg space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <div className="flex items-center gap-2.5 min-w-0">
                <RefreshCw className="w-4 h-4 text-sky-300 animate-spin shrink-0" />
                <span className="font-bold truncate">
                  {mesSyncProgress.stageLabel || 'Đang đồng bộ dữ liệu MES ở nền...'}
                </span>
              </div>
              <div className="flex items-center gap-2 text-xs font-bold text-sky-200 tabular-nums shrink-0">
                {pct !== null && <span>{pct}%</span>}
                <span className="px-2 py-0.5 rounded-full bg-white/10 border border-white/15">{elapsedText}</span>
              </div>
            </div>
            <div className="w-full h-2 rounded-full bg-white/15 overflow-hidden">
              <div
                className={`h-full rounded-full bg-gradient-to-r from-sky-400 to-teal-400 transition-all duration-500 ${
                  pct === null ? 'w-1/3 animate-pulse' : ''
                }`}
                style={pct !== null ? { width: `${pct}%` } : undefined}
              />
            </div>
          </div>
        );
      })()}

      {mesError && !mesSyncProgress?.syncing && (
        <div className="rounded-2xl bg-amber-950/85 border border-amber-400/45 text-amber-50 px-4 py-3.5 shadow-lg flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 text-sm">
            <AlertTriangle className="w-5 h-5 text-amber-300 shrink-0 mt-0.5" />
            <div>
              <div className="font-bold">Chưa đồng bộ được tổng sản lượng</div>
              <div className="text-xs text-amber-100/95 mt-0.5">{mesError}</div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <a
              href="/api/mes/debug"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center px-3 py-1.5 rounded-xl bg-amber-900/70 hover:bg-amber-900 border border-amber-400/40 text-amber-100 text-xs font-bold transition no-underline"
            >
              Xem /api/mes/debug
            </a>
            <button
              type="button"
              onClick={onRefreshMes}
              disabled={mesLoading}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-white text-slate-900 text-xs font-bold hover:bg-amber-50 transition cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${mesLoading ? 'animate-spin' : ''}`} />
              Thử đồng bộ lại
            </button>
          </div>
        </div>
      )}

      {/* 1. BỘ LỌC: TÌM KIẾM + KỲ BÁO CÁO + DROPDOWN LOẠI THÔNG BÁO */}
      <section className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 p-4 shadow-lg space-y-3">
        {/* Hàng 1: Tìm kiếm & Kỳ báo cáo */}
        <div className="flex flex-col lg:flex-row lg:items-center gap-2.5">
          <div className="relative flex-1 min-w-0 sm:min-w-[220px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={filters.search}
              onChange={(e) => {
                setFilters((prev) => ({ ...prev, search: e.target.value }));
                setPage(1);
              }}
              placeholder="Tìm mã phiếu, mã/tên sản phẩm, đối tác, phòng ban, mô tả vấn đề..."
              className="w-full pl-10 pr-4 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-500/40 focus:border-sky-500 transition"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <DatePeriodFilter
              label="Kỳ báo cáo:"
              datePreset={filters.datePreset}
              dateMonth={filters.dateMonth}
              dateYear={filters.dateYear}
              dateFrom={filters.dateFrom}
              dateTo={filters.dateTo}
              onChange={(next) => {
                setFilters((prev) => ({ ...prev, ...next }));
                setPage(1);
              }}
            />

            {activeSubView === 'departments' && Boolean(activeDepartmentSlug) && hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setFilters(createInitialNoticeFilters());
                  setPage(1);
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-rose-600 bg-rose-50 hover:bg-rose-100 border border-rose-200 transition cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Đặt lại bộ lọc
              </button>
            )}
          </div>
        </div>

        {/* Hàng 2: Dropdown Loại thông báo + tóm tắt & Đặt lại */}
        {!(activeSubView === 'departments' && Boolean(activeDepartmentSlug)) && (
          <div className="pt-2.5 border-t border-slate-100 flex flex-wrap items-center gap-2">
            <select
              aria-label="Loại thông báo"
              value={filters.noticeTypeCode}
              onChange={(e) => {
                setFilters((prev) => ({
                  ...prev,
                  noticeTypeCode: e.target.value as QualityNoticeTypeCode | 'ALL',
                }));
                setPage(1);
              }}
              className={`w-full sm:w-auto sm:min-w-[280px] px-3 py-2 rounded-xl border text-xs transition focus:outline-none focus:ring-2 cursor-pointer truncate ${
                filters.noticeTypeCode !== 'ALL'
                  ? 'bg-sky-50 border-sky-300 text-sky-900 font-semibold focus:ring-sky-500/35 focus:border-sky-500'
                  : 'bg-slate-50 border-slate-200 text-slate-700 font-medium hover:border-slate-300 focus:ring-sky-500/35 focus:border-sky-500'
              }`}
            >
              <option value="ALL">
                Loại thông báo: Tất cả ({typeCountsSummary.totalNotices.toLocaleString('vi-VN')} phiếu · NG{' '}
                {formatQty(typeCountsSummary.totalNgQuantity)})
              </option>
              {QUALITY_NOTICE_TYPES.map((nt) => {
                const cnt = typeCountsSummary.byTypeCount[nt.code];
                const ng = typeCountsSummary.byTypeNg[nt.code];
                return (
                  <option key={nt.code} value={nt.code}>
                    {nt.fullLabel} ({cnt.toLocaleString('vi-VN')} phiếu · NG {formatQty(ng)})
                  </option>
                );
              })}
            </select>

            {unclassifiedCount > 0 && (
              <span
                className="text-[11px] font-medium text-slate-400 px-1"
                title="Phiếu chưa gắn phân loại 1/2/3 vẫn được cộng đủ trong mục Tất cả"
              >
                ({unclassifiedCount} phiếu chưa gắn loại)
              </span>
            )}

            <div className="ml-auto flex flex-wrap items-center gap-2.5">
              <span className="text-xs text-slate-500 tabular-nums">
                <strong className="text-slate-900">{filteredNotices.length.toLocaleString('vi-VN')}</strong> phiếu
              </span>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={() => {
                    setFilters(createInitialNoticeFilters());
                    setPage(1);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold text-rose-600 bg-rose-50 hover:bg-rose-100 border border-rose-200 transition cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Đặt lại bộ lọc
                </button>
              )}
            </div>
          </div>
        )}
      </section>

      {activeSubView === 'departments' ? (
        <DepartmentPpmDashboard
          activeDepartmentSlug={activeDepartmentSlug}
          onSelectDepartmentSlug={onSelectDepartmentSlug}
          notices={filteredNotices}
          noticesBeforeTypeFilter={noticesForTypeCounts}
          activeNoticeType={filters.noticeTypeCode}
          onSelectNoticeType={(code) => {
            setFilters((prev) => ({ ...prev, noticeTypeCode: code }));
            setPage(1);
          }}
          mesTasks={scopedMesTasks}
          allMesTasks={mesData.tasks}
          periodMesDirectory={periodMesDirectory}
          allMesDirectory={allMesDirectory}
          dateBounds={dateBounds}
          totalFactoryRemaining={mesEffective.totalUsed}
          ppmTarget={ppmTarget}
          onChangePpmTarget={onChangePpmTarget}
          onRefreshMes={onRefreshMes}
          mesLoading={mesLoading}
          onSelectNotice={setSelectedNotice}
          onMetricsChange={onDepartmentMetricsChange}
          onActiveDepartmentSnapshotChange={onActiveDepartmentSnapshotChange}
        />
      ) : (
      <>
      {/* 2. HERO ĐỒNG HỒ PPM + 3 THẺ KPI CHÍNH */}
      <section className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* Hero PPM NG Radial Gauge Card */}
        <div className="xl:col-span-6 rounded-2xl bg-gradient-to-br from-[#0b2736] via-[#0e394b] to-[#081d29] border border-sky-300/30 p-5 text-white shadow-xl flex flex-col justify-between">
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-sky-300">
              <Target className="w-4 h-4" />
              Tỷ lệ NG của nhà máy
            </div>

            {summary.ppm === null ? (
              <button
                type="button"
                onClick={onRefreshMes}
                disabled={mesLoading}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-amber-400/20 border border-amber-300/45 text-amber-200 text-xs font-bold hover:bg-amber-400/30 transition cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${mesLoading ? 'animate-spin' : ''}`} />
                {mesLoading ? 'Đang tải...' : 'Tải dữ liệu'}
              </button>
            ) : summary.isWithinTarget ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/20 border border-emerald-400/45 text-emerald-200 text-xs font-extrabold">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                ĐẠT MỤC TIÊU (≤ {ppmTarget})
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-rose-500/25 border border-rose-400/50 text-rose-200 text-xs font-extrabold">
                <AlertTriangle className="w-3.5 h-3.5 text-rose-400" />
                VƯỢT NGƯỠNG ({formatPpm(summary.deltaFromTarget)})
              </span>
            )}
          </div>

          <div className="my-2">
            <PpmRadialGauge
              ppm={summary.ppm}
              target={ppmTarget}
              isWithinTarget={summary.isWithinTarget}
            />
          </div>

          <div className="rounded-xl bg-white/8 border border-white/12 px-3.5 py-2 text-xs text-sky-100/90 flex flex-wrap items-center justify-between gap-2">
            <div className="font-mono text-[11px] sm:text-xs tabular-nums">
              <strong className="text-rose-300">{formatQty(summary.totalNgQuantity)}</strong> ÷
              <strong className="text-sky-300">
                {mesEffective.totalUsed > 0 ? formatQty(mesEffective.totalUsed) : '—'}
              </strong>{' '}
              × 1.000.000
            </div>

            {editingTarget ? (
              <div className="inline-flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  value={targetDraft}
                  onChange={(e) => setTargetDraft(e.target.value)}
                  className="w-16 px-1.5 py-0.5 rounded bg-white text-slate-900 text-xs font-bold"
                />
                <button
                  type="button"
                  onClick={() => {
                    const n = Number(targetDraft);
                    if (Number.isFinite(n) && n > 0) onChangePpmTarget(n);
                    setEditingTarget(false);
                  }}
                  className="px-2 py-0.5 rounded bg-emerald-500 text-white text-[11px] font-bold cursor-pointer"
                >
                  Lưu
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setTargetDraft(String(ppmTarget));
                  setEditingTarget(true);
                }}
                className="inline-flex items-center gap-1 text-[11px] text-amber-200/90 hover:text-amber-100 transition cursor-pointer"
                title="Điều chỉnh mục tiêu PPM"
              >
                <Pencil className="w-3 h-3" />
                Mục tiêu: {ppmTarget} PPM
              </button>
            )}
          </div>
        </div>

        {/* Hero PPM hàng hủy: cùng công thức với PPM NG, Target 30 */}
        <div className="xl:col-span-6 rounded-2xl bg-gradient-to-br from-[#0b2736] via-[#0e394b] to-[#081d29] border border-amber-300/30 p-5 text-white shadow-xl flex flex-col justify-between">
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-sky-300">
              <Target className="w-4 h-4" />
              PPM hàng hủy toàn nhà máy
            </div>

            {factoryScrapPpm === null ? (
              <button
                type="button"
                onClick={onRefreshMes}
                disabled={mesLoading}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-amber-400/20 border border-amber-300/45 text-amber-200 text-xs font-bold hover:bg-amber-400/30 transition cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${mesLoading ? 'animate-spin' : ''}`} />
                {mesLoading ? 'Đang tải...' : 'Tải dữ liệu'}
              </button>
            ) : factoryScrapPpm <= effectiveScrapTarget ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/20 border border-emerald-400/45 text-emerald-200 text-xs font-extrabold">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                ĐẠT MỤC TIÊU (≤ {effectiveScrapTarget})
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-rose-500/25 border border-rose-400/50 text-rose-200 text-xs font-extrabold">
                <AlertTriangle className="w-3.5 h-3.5 text-rose-400" />
                VƯỢT NGƯỠNG (+{formatPpm(factoryScrapPpm - effectiveScrapTarget)})
              </span>
            )}
          </div>

          <div className="my-2">
            <PpmRadialGauge
              ppm={factoryScrapPpm}
              target={effectiveScrapTarget}
              isWithinTarget={
                factoryScrapPpm === null ? null : factoryScrapPpm <= effectiveScrapTarget
              }
            />
          </div>

          <div className="rounded-xl bg-white/8 border border-white/12 px-3.5 py-2 text-xs text-sky-100/90 flex flex-wrap items-center justify-between gap-2">
            <div className="font-mono text-[11px] sm:text-xs tabular-nums">
              <strong className="text-amber-300">
                {factoryScrapAvailable ? formatQty(factoryScrapQuantity) : '—'}
              </strong>{' '}
              ÷
              <strong className="text-sky-300">
                {mesEffective.totalUsed > 0 ? formatQty(mesEffective.totalUsed) : '—'}
              </strong>{' '}
              × 1.000.000
            </div>

            {onChangeScrapPpmTarget ? (
              editingScrapTarget ? (
                <div className="inline-flex items-center gap-1">
                  <input
                    type="number"
                    min={1}
                    step="any"
                    value={scrapTargetDraft}
                    onChange={(e) => setScrapTargetDraft(e.target.value)}
                    className="w-16 px-1.5 py-0.5 rounded bg-white text-slate-900 text-xs font-bold"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const n = Number(scrapTargetDraft);
                      if (Number.isFinite(n) && n > 0) onChangeScrapPpmTarget(n);
                      setEditingScrapTarget(false);
                    }}
                    className="px-2 py-0.5 rounded bg-emerald-500 text-white text-[11px] font-bold cursor-pointer"
                  >
                    Lưu
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setScrapTargetDraft(String(effectiveScrapTarget));
                    setEditingScrapTarget(true);
                  }}
                  className="inline-flex items-center gap-1 text-[11px] text-amber-200/90 hover:text-amber-100 transition cursor-pointer"
                  title="Điều chỉnh mục tiêu PPM hàng hủy (đồng bộ mọi máy)"
                >
                  <Pencil className="w-3 h-3" />
                  Mục tiêu: ≤ {effectiveScrapTarget} PPM
                </button>
              )
            ) : (
              <span className="inline-flex items-center gap-1 text-[11px] text-amber-200/90">
                <Target className="w-3 h-3" />
                Mục tiêu: ≤ {effectiveScrapTarget} PPM
              </span>
            )}
          </div>
        </div>

        {/* 3 KPI Cards gọn gàng, cân đối */}
        <div className="xl:col-span-12 grid grid-cols-1 md:grid-cols-3 gap-3.5">
          {/* Card 1: Tổng Số lượng NG */}
          <div className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 p-5 shadow-lg flex flex-col justify-between relative overflow-hidden">
            <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-rose-500 to-pink-400" />
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                  Tổng số lượng NG
                </p>
                <p className="text-3xl sm:text-4xl font-black text-rose-600 tabular-nums mt-2">
                  {formatQty(summary.totalNgQuantity)}
                </p>
              </div>
              <div className="w-10 h-10 rounded-xl bg-rose-50 border border-rose-100 text-rose-600 flex items-center justify-center shrink-0">
                <PackageX className="w-5 h-5" />
              </div>
            </div>

            <div className="mt-4 pt-3 border-t border-slate-100 text-xs text-slate-600 space-y-1.5">
              <div className="flex justify-between tabular-nums">
                <span>Số phiếu thông báo</span>
                <strong className="text-slate-900">
                  {summary.totalNotices.toLocaleString('vi-VN')} phiếu
                </strong>
              </div>
            </div>
          </div>

          {/* Card 2: Tổng sản lượng thành phẩm từ MES, gồm cả NG */}
          <div className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 p-5 shadow-lg flex flex-col justify-between relative overflow-hidden">
            <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-sky-500 to-cyan-400" />
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                  Tổng sản lượng (gồm NG)
                </p>
                <p className="text-3xl sm:text-4xl font-black text-sky-700 tabular-nums mt-2 truncate">
                  {mesLoading && mesData.taskCount === 0
                    ? 'Đang tải...'
                    : mesEffective.matchedTaskCount > 0 || mesEffective.totalUsed > 0
                      ? <>{formatQty(mesEffective.totalUsed)} <span className="text-sm sm:text-base font-bold">PCS</span></>
                      : 'Chưa có'}
                </p>
              </div>
              <div className="w-10 h-10 rounded-xl bg-sky-50 border border-sky-100 text-sky-700 flex items-center justify-center shrink-0">
                <Database className="w-5 h-5" />
              </div>
            </div>

            <div className="mt-4 pt-3 border-t border-slate-100 text-xs text-slate-600 space-y-1.5">
              {mesEffective.matchedTaskCount > 0 || mesEffective.totalUsed > 0 ? (
                <div className="flex justify-between tabular-nums">
                  <span>{hasDateBounds ? 'Lệnh SX trong kỳ' : 'Lệnh SX 1 năm'}</span>
                  <strong className="text-slate-900">
                    {mesEffective.matchedTaskCount.toLocaleString('vi-VN')} lệnh
                  </strong>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={onRefreshMes}
                  disabled={mesLoading}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold transition cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${mesLoading ? 'animate-spin' : ''}`} />
                  {mesLoading ? 'Đang tải...' : 'Tải lại dữ liệu'}
                </button>
              )}
            </div>
          </div>

          {/* Card 3: Tổng số lượng hàng hủy */}
          <div className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 p-5 shadow-lg flex flex-col justify-between relative overflow-hidden">
            <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-amber-500 to-orange-400" />
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                  Tổng số lượng hàng hủy
                </p>
                <p className="text-3xl sm:text-4xl font-black text-amber-600 tabular-nums mt-2 truncate">
                  {factoryScrapAvailable ? (
                    <>{formatQty(factoryScrapQuantity)} <span className="text-sm sm:text-base font-bold">PCS</span></>
                  ) : '—'}
                </p>
              </div>
              <div className="w-10 h-10 rounded-xl bg-amber-50 border border-amber-100 text-amber-600 flex items-center justify-center shrink-0">
                <PackageX className="w-5 h-5" />
              </div>
            </div>

            <div className="mt-4 pt-3 border-t border-slate-100 text-xs text-slate-600 space-y-1.5">
              <div className="flex justify-between tabular-nums">
                <span>Nguồn dữ liệu</span>
                <strong className="text-slate-900">
                  {factoryScrapAvailable
                    ? `Kho ${mesData.warehouseScrapWarehouseNumber || 'HH001'}`
                    : 'Chưa đồng bộ'}
                </strong>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 3. CƠ CẤU 3 LOẠI THÔNG BÁO (Khách hàng · NCC · Nội bộ) */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
        {QUALITY_NOTICE_TYPES.map((nt) => {
          const TypeIcon = getNoticeTypeIcon(nt.code);
          const count = typeCountsSummary.byTypeCount[nt.code];
          const ng = typeCountsSummary.byTypeNg[nt.code];
          const sharePct =
            typeCountsSummary.totalNgQuantity > 0
              ? (ng / typeCountsSummary.totalNgQuantity) * 100
              : 0;
          const typePpm = calculatePpm(ng, mesEffective.totalUsed);
          const active = filters.noticeTypeCode === nt.code;

          return (
            <button
              key={nt.code}
              type="button"
              onClick={() => {
                setFilters((prev) => ({
                  ...prev,
                  noticeTypeCode: prev.noticeTypeCode === nt.code ? 'ALL' : nt.code,
                }));
                setPage(1);
              }}
              className={`rounded-2xl bg-white/95 backdrop-blur-sm p-4 shadow-lg border text-left transition-all hover:-translate-y-0.5 hover:shadow-xl cursor-pointer ${
                active
                  ? 'border-sky-500 ring-2 ring-sky-400/40'
                  : 'border-white/50 hover:border-sky-200'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div
                    className="w-8 h-8 rounded-xl flex items-center justify-center text-white shrink-0 shadow-sm"
                    style={{ backgroundColor: nt.color }}
                  >
                    <TypeIcon className="w-4 h-4" />
                  </div>
                  <span className="text-sm font-extrabold text-slate-900 truncate">
                    {nt.fullLabel}
                  </span>
                </div>
                <span className="px-2.5 py-0.5 rounded-lg bg-slate-100 text-slate-700 text-xs font-bold tabular-nums shrink-0">
                  {count.toLocaleString('vi-VN')} phiếu
                </span>
              </div>

              <div className="mt-3.5 flex items-baseline justify-between gap-2">
                <div>
                  <div className="text-[11px] font-semibold text-slate-500">Số lượng NG</div>
                  <div className="text-2xl font-black text-slate-900 tabular-nums">
                    {formatQty(ng)}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[11px] font-semibold text-slate-500">Đóng góp PPM</div>
                  <div
                    className={`text-xl font-extrabold tabular-nums ${
                      typePpm === null
                        ? 'text-slate-400'
                        : typePpm <= ppmTarget
                          ? 'text-emerald-600'
                          : 'text-rose-600'
                    }`}
                  >
                    {formatPpm(typePpm)} <span className="text-xs font-semibold">PPM</span>
                  </div>
                </div>
              </div>

              <div className="mt-3 h-2 rounded-full bg-slate-100 overflow-hidden">
                <div
                  className="h-full rounded-full transition-all duration-500"
                  style={{
                    width: `${Math.max(sharePct > 0 ? 4 : 0, Math.round(sharePct))}%`,
                    backgroundColor: nt.color,
                  }}
                />
              </div>
              <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500 tabular-nums">
                <span>Chiếm {sharePct.toFixed(1)}% tổng NG</span>
                <span className="text-sky-700 font-semibold">
                  {active ? 'Đang lọc · Bỏ lọc' : 'Xem chi tiết →'}
                </span>
              </div>
            </button>
          );
        })}
      </section>

      {/* 4. BIỂU ĐỒ XU HƯỚNG NG/PPM & TOP PARETO SẢN PHẨM NG */}
      <section className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <div className="xl:col-span-7 rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 shadow-lg p-5 flex flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-rose-50 border border-rose-100 text-rose-600 flex items-center justify-center">
                <TrendingUp className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Xu hướng Số lượng NG & PPM theo ngày
                </h2>
                <p className="text-xs text-slate-500">
                  Di chuột vào từng cột để xem chi tiết SL NG và PPM ngày
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-[11px] font-semibold text-slate-600">
              {QUALITY_NOTICE_TYPES.map((nt) => (
                <span key={nt.code} className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: nt.color }} />
                  {nt.shortName}
                </span>
              ))}
            </div>
          </div>

          {dailyTrend.length === 0 ? (
            <div className="flex-1 min-h-[210px] flex items-center justify-center text-sm text-slate-400">
              Chưa có dữ liệu phát sinh NG trong kỳ lọc.
            </div>
          ) : (
            <HoverScrollArea
              contentKey={dailyTrend.length}
              onScroll={dismissTrendTooltip}
              onMouseLeave={dismissTrendTooltip}
            >
              <div
                className="relative flex items-end gap-1.5 min-h-[218px] pt-3 px-2"
                style={{ minWidth: `${Math.max(420, dailyTrend.length * 36)}px` }}
              >
                {/* Lưới ngang tham chiếu trực quan đồng bộ biểu đồ cột Lệnh QLCL */}
                <div className="pointer-events-none absolute inset-x-2 top-5 bottom-7 flex flex-col justify-between">
                  {[0, 1, 2, 3].map((i) => (
                    <div key={i} className="w-full border-t border-dashed border-slate-200/80" />
                  ))}
                </div>

                {dailyTrend.map((pt) => {
                  const hasVal = pt.ngQuantity > 0;
                  const barHeightPct = hasVal ? Math.max(8, (pt.ngQuantity / maxDailyNg) * 100) : 0;
                  const seg = (n: number) => (pt.ngQuantity > 0 ? (n / pt.ngQuantity) * 100 : 0);
                  const ngOther = Math.max(0, pt.ngQuantity - pt.ngType1 - pt.ngType2 - pt.ngType3);
                  const isHovered = hoveredTrend?.point.date === pt.date;
                  return (
                    <div
                      key={pt.date}
                      onMouseEnter={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        setHoveredTrend({
                          point: pt,
                          anchor: {
                            x: rect.left + rect.width / 2,
                            top: rect.top,
                            bottom: rect.bottom,
                          },
                        });
                      }}
                      onMouseLeave={dismissTrendTooltip}
                      className={`relative z-10 flex-1 flex flex-col items-center group min-w-[26px] rounded-xl py-1 transition-colors cursor-default ${
                        isHovered ? 'bg-rose-50/70' : 'hover:bg-slate-100/70'
                      }`}
                    >
                      <span
                        className={`text-[10px] sm:text-[11px] font-bold tabular-nums mb-1 ${
                          hasVal ? 'text-slate-600' : 'text-slate-300'
                        }`}
                      >
                        {formatQty(pt.ngQuantity)}
                      </span>

                      <div className="w-full max-w-[26px] h-[160px] bg-slate-100/80 rounded-t-lg flex items-end overflow-hidden p-0.5">
                        {hasVal && (
                          <div
                            className="w-full rounded-t-md overflow-hidden flex flex-col-reverse group-hover:brightness-105 transition-all duration-500"
                            style={{ height: `${barHeightPct}%` }}
                          >
                            {pt.ngType3 > 0 && (
                              <div
                                style={{
                                  height: `${seg(pt.ngType3)}%`,
                                  backgroundColor: QUALITY_NOTICE_MAP['3'].color,
                                }}
                              />
                            )}
                            {pt.ngType2 > 0 && (
                              <div
                                style={{
                                  height: `${seg(pt.ngType2)}%`,
                                  backgroundColor: QUALITY_NOTICE_MAP['2'].color,
                                }}
                              />
                            )}
                            {pt.ngType1 > 0 && (
                              <div
                                style={{
                                  height: `${seg(pt.ngType1)}%`,
                                  backgroundColor: QUALITY_NOTICE_MAP['1'].color,
                                }}
                              />
                            )}
                            {ngOther > 0 && (
                              <div
                                style={{
                                  height: `${seg(ngOther)}%`,
                                  backgroundColor: QUALITY_NOTICE_MAP.OTHER.color,
                                }}
                              />
                            )}
                          </div>
                        )}
                      </div>

                      <span className="mt-1.5 text-[10px] font-medium text-slate-500 tabular-nums">
                        {pt.label}
                      </span>
                    </div>
                  );
                })}
              </div>
            </HoverScrollArea>
          )}

          <FloatingChartTooltip
            anchor={hoveredTrend?.anchor ?? null}
            tooltipKey={hoveredTrend?.point.date}
            onDismiss={dismissTrendTooltip}
          >
            {hoveredTrend && (() => {
              const pt = hoveredTrend.point;
              const ngOther = Math.max(0, pt.ngQuantity - pt.ngType1 - pt.ngType2 - pt.ngType3);
              return (
                <div className="space-y-1 min-w-[172px]">
                  <div className="font-bold text-sky-300 pb-1 border-b border-white/10">
                    {formatDisplayDate(pt.date)}
                  </div>
                  <div className="tabular-nums font-bold text-white flex items-center justify-between gap-4">
                    <span className="text-slate-300 font-medium">SL NG ({pt.count} phiếu)</span>
                    <span>{formatQty(pt.ngQuantity)}</span>
                  </div>
                  {pt.ppm !== null && (
                    <div
                      className={`tabular-nums font-bold flex items-center justify-between gap-4 ${
                        pt.ppm <= ppmTarget ? 'text-emerald-300' : 'text-rose-300'
                      }`}
                    >
                      <span className="text-slate-300 font-medium">PPM ngày</span>
                      <span>{formatPpm(pt.ppm)} PPM</span>
                    </div>
                  )}
                  {pt.ngType1 > 0 && (
                    <div className="text-rose-300 tabular-nums flex items-center justify-between gap-4">
                      <span className="inline-flex items-center gap-1.5">
                        <span
                          className="w-2 h-2 rounded-full"
                          style={{ backgroundColor: QUALITY_NOTICE_MAP['1'].color }}
                        />
                        Khách hàng
                      </span>
                      <span className="font-bold">{formatQty(pt.ngType1)}</span>
                    </div>
                  )}
                  {pt.ngType2 > 0 && (
                    <div className="text-amber-300 tabular-nums flex items-center justify-between gap-4">
                      <span className="inline-flex items-center gap-1.5">
                        <span
                          className="w-2 h-2 rounded-full"
                          style={{ backgroundColor: QUALITY_NOTICE_MAP['2'].color }}
                        />
                        NCC
                      </span>
                      <span className="font-bold">{formatQty(pt.ngType2)}</span>
                    </div>
                  )}
                  {pt.ngType3 > 0 && (
                    <div className="text-sky-300 tabular-nums flex items-center justify-between gap-4">
                      <span className="inline-flex items-center gap-1.5">
                        <span
                          className="w-2 h-2 rounded-full"
                          style={{ backgroundColor: QUALITY_NOTICE_MAP['3'].color }}
                        />
                        Nội bộ
                      </span>
                      <span className="font-bold">{formatQty(pt.ngType3)}</span>
                    </div>
                  )}
                  {ngOther > 0 && (
                    <div className="text-slate-300 tabular-nums flex items-center justify-between gap-4">
                      <span className="inline-flex items-center gap-1.5">
                        <span
                          className="w-2 h-2 rounded-full"
                          style={{ backgroundColor: QUALITY_NOTICE_MAP.OTHER.color }}
                        />
                        Chưa gắn loại
                      </span>
                      <span className="font-bold">{formatQty(ngOther)}</span>
                    </div>
                  )}
                </div>
              );
            })()}
          </FloatingChartTooltip>
        </div>

        <div className="xl:col-span-5 rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 shadow-lg p-5 flex flex-col">
          <div className="mb-4 flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-slate-900">Top sản phẩm có số lượng NG cao nhất</h2>
              <p className="text-xs text-slate-500">
                Xếp hạng Pareto theo tổng NG và tỷ trọng đóng góp PPM
              </p>
            </div>
          </div>

          {topNgItems.length === 0 ? (
            <div className="flex-1 min-h-[220px] flex items-center justify-center text-sm text-slate-400">
              Chưa có dữ liệu sản phẩm NG trong kỳ lọc.
            </div>
          ) : (
            <div className="space-y-3 flex-1">
              {topNgItems.map((item, idx) => {
                const wPct = Math.max(6, (item.ngQuantity / maxItemNg) * 100);
                const shareOfNg =
                  summary.totalNgQuantity > 0
                    ? (item.ngQuantity / summary.totalNgQuantity) * 100
                    : 0;
                const showNameSeparately =
                  Boolean(item.itemName) &&
                  item.itemName.trim().toLowerCase() !== item.itemCode.trim().toLowerCase();
                return (
                  <button
                    key={`${item.itemCode}-${idx}`}
                    type="button"
                    onClick={() => {
                      const targetCode = item.itemCode.trim().toLowerCase();
                      const matched = filteredNotices
                        .filter((n) => (n.itemCode || '(Chưa có mã SP)').trim().toLowerCase() === targetCode)
                        .sort(
                          (a, b) =>
                            (b.issueDate || '').localeCompare(a.issueDate || '') ||
                            b.ngQuantity - a.ngQuantity
                        );
                      if (matched[0]) setSelectedNotice(matched[0]);
                    }}
                    className="w-full text-left space-y-1.5 rounded-xl p-1.5 -mx-1.5 hover:bg-sky-50/70 transition cursor-pointer"
                    title={
                      item.count > 1
                        ? `Bấm để xem ${item.count} phiếu thông báo của mã ${item.itemCode}`
                        : `Bấm để xem chi tiết phiếu mã ${item.itemCode}`
                    }
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`w-5 h-5 rounded-md text-[10px] font-extrabold flex items-center justify-center shrink-0 tabular-nums ${
                            idx === 0
                              ? 'bg-rose-100 text-rose-700'
                              : idx === 1
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-slate-100 text-slate-600'
                          }`}
                        >
                          {idx + 1}
                        </span>
                        <div className="min-w-0 truncate">
                          <span className="font-mono font-bold text-slate-900">
                            {item.itemCode || '(Chưa có mã SP)'}
                          </span>
                          {showNameSeparately && (
                            <span className="ml-1.5 text-slate-500">{item.itemName}</span>
                          )}
                          {item.count > 1 && (
                            <span className="ml-1.5 inline-flex items-center px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-sky-100 text-sky-700">
                              {item.count} phiếu
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="shrink-0 tabular-nums font-bold text-slate-800">
                        <span className="text-rose-600">{formatQty(item.ngQuantity)} NG</span>
                        {item.ppm !== null && (
                          <span className="ml-1.5 text-[11px] text-slate-500">
                            ({formatPpm(item.ppm)} PPM · {shareOfNg.toFixed(0)}%)
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-rose-500 via-orange-400 to-amber-400 transition-all duration-500"
                        style={{ width: `${wPct}%` }}
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* 5. BẢNG DANH SÁCH THÔNG BÁO CHẤT LƯỢNG */}
      <section
        ref={tableAnchorRef}
        style={{ overflowAnchor: 'none' }}
        className="scroll-mt-4 rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 shadow-lg overflow-hidden"
      >
        <div className="px-5 py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-slate-900">
              Danh sách thông báo chất lượng sản phẩm
            </h2>
            <p className="text-xs text-slate-500">
              Hiển thị {pagedNotices.length.toLocaleString('vi-VN')} /{' '}
              {sortedNotices.length.toLocaleString('vi-VN')} phiếu · Tổng NG:{' '}
              <strong className="text-rose-600">{formatQty(summary.totalNgQuantity)}</strong>
            </p>
          </div>
          <div className="text-xs text-slate-400">Nhấn vào từng dòng để xem chi tiết phiếu</div>
        </div>

        <div className="overflow-x-auto chart-scrollbar">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-[#d6e1ee] border-b border-slate-300 text-xs uppercase tracking-wide text-slate-700">
                <th className="py-3 px-4 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => handleSort('code')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 cursor-pointer"
                  >
                    Mã TB {renderSortIcon('code')}
                  </button>
                </th>
                <th className="py-3 px-3 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => handleSort('noticeTypeCode')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 cursor-pointer"
                  >
                    Loại thông báo {renderSortIcon('noticeTypeCode')}
                  </button>
                </th>
                <th className="py-3 px-3 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => handleSort('issueDate')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 cursor-pointer"
                  >
                    Ngày phát sinh {renderSortIcon('issueDate')}
                  </button>
                </th>
                <th className="py-3 px-3 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => handleSort('itemCode')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 cursor-pointer"
                  >
                    Mã / Tên sản phẩm {renderSortIcon('itemCode')}
                  </button>
                </th>
                <th className="py-3 px-3 text-right whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => handleSort('ngQuantity')}
                    className="inline-flex items-center gap-1 hover:text-slate-900 cursor-pointer"
                  >
                    Số lượng NG {renderSortIcon('ngQuantity')}
                  </button>
                </th>
                <th className="py-3 px-3 text-right whitespace-nowrap">Đóng góp PPM</th>
                <th className="py-3 px-3 whitespace-nowrap">Đối tác / Phòng ban</th>
                <th className="py-3 px-4">Mô tả vấn đề</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/90 text-sm">
              {pagedNotices.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-slate-400 text-sm">
                    {loading
                      ? 'Đang tải danh sách thông báo chất lượng...'
                      : 'Không có phiếu thông báo chất lượng nào trong phạm vi bộ lọc.'}
                  </td>
                </tr>
              ) : (
                pagedNotices.map((n, idx) => {
                  const typeDef = QUALITY_NOTICE_MAP[n.noticeTypeCode];
                  const rowPpm = calculatePpm(n.ngQuantity, mesEffective.totalUsed);
                  const showItemName =
                    Boolean(n.itemName) &&
                    n.itemName.trim().toLowerCase() !== n.itemCode.trim().toLowerCase();
                  return (
                    <tr
                      key={n.id}
                      onClick={() => setSelectedNotice(n)}
                      className={`${idx % 2 === 0 ? 'bg-white' : 'bg-[#e4ecf5]'} hover:bg-[#d4ebfc] transition-colors cursor-pointer`}
                    >
                      <td className="py-2.5 px-4 font-mono font-bold text-slate-900 whitespace-nowrap">
                        {n.code}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold border ${typeDef.badgeClass}`}
                        >
                          <span className={`w-1.5 h-1.5 rounded-full ${typeDef.dotClass}`} />
                          {n.noticeTypeCode !== 'OTHER'
                            ? `${n.noticeTypeCode} · ${typeDef.name}`
                            : n.noticeTypeRaw || 'Chưa phân loại'}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-xs text-slate-600 tabular-nums whitespace-nowrap">
                        {formatDisplayDate(n.issueDate, n.issueDateRaw)}
                      </td>
                      <td className="py-2.5 px-3 max-w-[260px]">
                        <div className="font-mono font-bold text-slate-800 text-xs truncate">
                          {n.itemCode || '—'}
                        </div>
                        {showItemName && (
                          <div className="text-xs text-slate-500 truncate">{n.itemName}</div>
                        )}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right font-extrabold tabular-nums whitespace-nowrap ${
                          n.ngQuantity > 0 ? 'text-rose-600' : 'text-slate-400 font-normal'
                        }`}
                      >
                        {formatQty(n.ngQuantity)}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right text-xs font-bold tabular-nums whitespace-nowrap ${
                          rowPpm && rowPpm > 0 ? 'text-slate-700' : 'text-slate-400 font-normal'
                        }`}
                      >
                        {rowPpm !== null ? `${formatPpm(rowPpm)} PPM` : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-xs text-slate-600 max-w-[200px] truncate">
                        {n.partner || n.reportDept || n.resolveDept || '—'}
                      </td>
                      <td className="py-2.5 px-4 text-xs text-slate-700 max-w-[280px] truncate">
                        {n.problemDesc || '—'}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <TablePagination
          page={safePage}
          totalPages={totalPages}
          totalItems={sortedNotices.length}
          pageSize={pageSize}
          itemUnit="phiếu"
          onPageChange={handlePageChange}
        />
      </section>
      </>
      )}

      {/* MODAL CHI TIẾT PHIẾU THÔNG BÁO CHẤT LƯỢNG */}
      {selectedNotice && (
        <QualityNoticeDetailModal
          notice={selectedNotice}
          allNotices={notices}
          onSelectNotice={setSelectedNotice}
          totalUsed={mesEffective.totalUsed}
          onClose={() => setSelectedNotice(null)}
        />
      )}
    </div>
  );
}
