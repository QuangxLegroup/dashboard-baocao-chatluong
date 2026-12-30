import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BarChart3,
  Building2,
  Eye,
  Factory,
  FileText,
  Layers,
  List,
  PackageX,
  Pin,
  RefreshCw,
  RotateCcw,
  Search,
  TrendingUp,
  X,
} from 'lucide-react';
import { DatePeriodFilter, getCurrentMonthNumber, getCurrentYearNumber } from './DatePeriodFilter';
import { FloatingChartTooltip, type TooltipAnchor } from './FloatingChartTooltip';
import { HoverScrollArea } from './HoverScrollArea';
import { QualityNoticeDetailModal } from './QualityNoticeDetailModal';
import { StageDefectPpmSection } from './StageDefectPpmSection';
import { StageDefectVisualCharts } from './StageDefectVisualCharts';
import { TablePagination, useTablePaginationScroll } from './TablePagination';
import {
  buildNoticesByItemCodeMap,
  lookupNoticesByProductCode,
} from '../services/qualityNoticeDetailHelper';
import { mapSapRowsToQualityNotices } from '../services/qualityNoticeMapper';
import { resolveDateBounds } from '../utils/qcAnalytics';
import {
  UNASSIGNED_DIVISION_VALUE,
  UNASSIGNED_LINE_VALUE,
  aggregateStageDefectsByProduct,
  buildStageDefectDailyTrend,
  buildStageDefectsByDivision,
  buildStageDefectsByLine,
  classifyMesMaterialCategory,
  computeStageDefectPpmBreakdown,
  computeStageDefectSummary,
  extractStageDefectFilterOptions,
  extractStageWasteTasks,
  filterStageWasteTasks,
  filterStageWasteTasksByDate,
  formatMaterialCategoryLabel,
  formatMesTaskStateLabel,
  getTaskEffectiveLine,
  getTaskReferenceIsoDate,
  hasExplicitMaterialClassification,
  type StageDefectDimensionBreakdown,
  type StageDefectFilterState,
  type StageDefectProductGroup,
} from '../services/stageDefectMapper';
import type {
  DashboardTargetsConfig,
  DashboardTargetsPatch,
  MesOperationalTasksResult,
  MesStageWasteTask,
  MesStageWastesResult,
  QualityNotice,
} from '../types/qc';

interface StageDefectsPageProps {
  stageWasteData: MesStageWastesResult;
  loading: boolean;
  error: string;
  onRefresh: () => void;
  mesData?: MesOperationalTasksResult;
  mesProductionLoading?: boolean;
  onRefreshMesProduction?: () => void;
  dashboardTargets: DashboardTargetsConfig;
  onSaveTargets: (patch: DashboardTargetsPatch) => Promise<DashboardTargetsConfig>;
  noticeRawRows?: Record<string, unknown>[];
}

type SummarySortField =
  | 'totalWastes'
  | 'productNumber'
  | 'primaryDivision'
  | 'primaryLine'
  | 'taskCount'
  | 'noticeCount'
  | 'latestDate';

type DetailSortField = 'date' | 'wastes' | 'productNumber' | 'division' | 'productionLine' | 'orderNumber';

const createInitialFilters = (): StageDefectFilterState => ({
  search: '',
  productNumber: 'ALL',
  division: 'ALL',
  productionLine: 'ALL',
  operationName: 'ALL',
  materialCategory: 'ALL',
  datePreset: 'month',
  dateMonth: getCurrentMonthNumber(),
  dateYear: getCurrentYearNumber(),
  dateFrom: '',
  dateTo: '',
});

function formatQty(n: number): string {
  return n.toLocaleString('vi-VN', { maximumFractionDigits: 2 });
}

function formatDisplayDate(iso: string): string {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  return iso || '—';
}

function formatPct(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '—';
  return `${n.toLocaleString('vi-VN', { maximumFractionDigits: 2 })}%`;
}

function getMaterialBadgeClass(cat: 'final' | 'semi' | 'mixed'): string {
  if (cat === 'final') {
    return 'bg-sky-50 text-sky-700 border-sky-200';
  }
  if (cat === 'mixed') {
    return 'bg-indigo-50 text-indigo-700 border-indigo-200';
  }
  return 'bg-amber-50 text-amber-800 border-amber-200';
}

function getStateBadgeClass(state: string): string {
  const st = String(state || '').toLowerCase();
  if (st.includes('finish') || st.includes('complet') || st.includes('closed')) {
    return 'bg-emerald-50 text-emerald-700 border-emerald-200';
  }
  if (st.includes('partial')) {
    return 'bg-amber-50 text-amber-800 border-amber-200';
  }
  return 'bg-sky-50 text-sky-700 border-sky-200';
}

export function StageDefectsPage({
  stageWasteData,
  loading: mesLoading,
  error: mesError,
  onRefresh: onRefreshMes,
  mesData,
  mesProductionLoading = false,
  onRefreshMesProduction,
  dashboardTargets,
  onSaveTargets,
  noticeRawRows = [],
}: StageDefectsPageProps) {
  const [filters, setFilters] = useState<StageDefectFilterState>(createInitialFilters);
  const [tableView, setTableView] = useState<'summary' | 'detail'>('summary');
  const [chartTab, setChartTab] = useState<'division-line' | 'daily'>('division-line');
  const [summarySortField, setSummarySortField] = useState<SummarySortField>('totalWastes');
  const [summarySortDir, setSummarySortDir] = useState<'asc' | 'desc'>('desc');
  const [detailSortField, setDetailSortField] = useState<DetailSortField>('date');
  const [detailSortDir, setDetailSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);
  const pageSize = 25;

  const [selectedGroup, setSelectedGroup] = useState<StageDefectProductGroup | null>(null);
  const [selectedQualityNotice, setSelectedQualityNotice] = useState<QualityNotice | null>(null);
  const [hoveredProductBar, setHoveredProductBar] = useState<{
    group: StageDefectProductGroup;
    anchor: TooltipAnchor;
  } | null>(null);
  const [hoveredDailyBar, setHoveredDailyBar] = useState<{
    point: ReturnType<typeof buildStageDefectDailyTrend>[number];
    anchor: TooltipAnchor;
  } | null>(null);

  const dismissTooltips = useCallback(() => {
    setHoveredProductBar(null);
    setHoveredDailyBar(null);
  }, []);

  useEffect(() => {
    setPage(1);
    dismissTooltips();
  }, [filters, tableView, dismissTooltips]);

  // Toàn bộ tác vụ MES có Wastes > 0 (đầy đủ Thành phẩm & Bán thành phẩm, tải siêu gọn ~115 dòng từ /api/mes/stage-wastes)
  const allWasteTasks = useMemo(
    () => extractStageWasteTasks(stageWasteData),
    [stageWasteData]
  );
  const hasMaterialTypes = useMemo(
    () => hasExplicitMaterialClassification(allWasteTasks),
    [allWasteTasks]
  );

  // Dữ liệu trong kỳ thời gian đang chọn (dùng để dựng dropdown Bộ phận / Line / Mã công đoạn)
  const dateScopedTasks = useMemo(
    () => filterStageWasteTasksByDate(allWasteTasks, filters),
    [allWasteTasks, filters]
  );

  // Tập tùy chọn lọc động theo kỳ đang chọn
  const filterOptions = useMemo(
    () => extractStageDefectFilterOptions(dateScopedTasks, filters.division),
    [dateScopedTasks, filters.division]
  );

  // Dữ liệu sau khi áp dụng toàn bộ bộ lọc
  const filteredTasks = useMemo(
    () => filterStageWasteTasks(allWasteTasks, filters),
    [allWasteTasks, filters]
  );

  // Tổng hợp cộng dồn Wastes theo từng Mã công đoạn cố định (Order product number)
  const productGroups = useMemo(
    () => aggregateStageDefectsByProduct(filteredTasks),
    [filteredTasks]
  );

  const summary = useMemo(
    () => computeStageDefectSummary(filteredTasks, productGroups),
    [filteredTasks, productGroups]
  );

  const divisionBreakdown = useMemo(
    () => buildStageDefectsByDivision(filteredTasks),
    [filteredTasks]
  );

  // Dữ liệu cho 2 biểu đồ tròn Donut (giữ hiển thị đầy đủ các mục anh em khi đang chọn 1 lát để dễ chuyển nhanh)
  const donutDivisionBreakdown = useMemo(
    () =>
      buildStageDefectsByDivision(
        filterStageWasteTasks(allWasteTasks, { ...filters, division: 'ALL' })
      ),
    [allWasteTasks, filters]
  );

  const donutLineBreakdown = useMemo((): StageDefectDimensionBreakdown[] => {
    const scope = filterStageWasteTasks(allWasteTasks, { ...filters, productionLine: 'ALL' });
    const rawLines = buildStageDefectsByLine(scope);
    const merged = new Map<
      string,
      { name: string; divisions: Set<string>; wastes: number; taskCount: number }
    >();
    let total = 0;
    for (const item of rawLines) {
      const key = item.name.toLowerCase();
      const cur = merged.get(key) || {
        name: item.name,
        divisions: new Set<string>(),
        wastes: 0,
        taskCount: 0,
      };
      cur.wastes += item.wastes;
      cur.taskCount += item.taskCount;
      if (item.division) cur.divisions.add(item.division);
      merged.set(key, cur);
      total += item.wastes;
    }
    return Array.from(merged.values())
      .map((x) => ({
        name: x.name,
        division: Array.from(x.divisions).join(', '),
        wastes: Math.round(x.wastes * 1000) / 1000,
        taskCount: x.taskCount,
        sharePct: total > 0 ? Math.round((x.wastes / total) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.wastes - a.wastes || b.taskCount - a.taskCount);
  }, [allWasteTasks, filters]);

  const chartTargetYear = useMemo(() => {
    const pickYear = (iso: string) => {
      const m = String(iso || '').match(/^(\d{4})-/);
      return m ? Number(m[1]) : 0;
    };
    if (filters.datePreset === 'year' || filters.datePreset === 'month') {
      if (typeof filters.dateYear === 'number' && filters.dateYear >= 2000) {
        return filters.dateYear;
      }
    }
    if (filters.datePreset === 'custom') {
      const y = pickYear(filters.dateTo) || pickYear(filters.dateFrom);
      if (y) return y;
    }
    return new Date().getFullYear();
  }, [filters.datePreset, filters.dateYear, filters.dateFrom, filters.dateTo]);

  const activePeriodLabel = useMemo(() => {
    const curYear = new Date().getFullYear();
    if (filters.datePreset === 'today') return `Hôm nay (${curYear})`;
    if (filters.datePreset === '7d') return `7 ngày gần nhất (${curYear})`;
    if (filters.datePreset === 'year') return `Cả năm ${chartTargetYear}`;
    if (filters.datePreset === 'month') {
      return `Tháng ${filters.dateMonth || getCurrentMonthNumber()}/${chartTargetYear}`;
    }
    if (filters.dateFrom && filters.dateTo) {
      const mFrom = filters.dateFrom.match(/^(\d{4})-01-01$/);
      const mTo = filters.dateTo.match(/^(\d{4})-12-31$/);
      if (mFrom && mTo && mFrom[1] === mTo[1]) return `Năm ${mFrom[1]}`;
      return `${formatDisplayDate(filters.dateFrom)} – ${formatDisplayDate(filters.dateTo)}`;
    }
    if (filters.dateFrom) return `Từ ${formatDisplayDate(filters.dateFrom)}`;
    if (filters.dateTo) return `Đến ${formatDisplayDate(filters.dateTo)}`;
    return `Năm ${chartTargetYear}`;
  }, [filters.datePreset, filters.dateMonth, filters.dateFrom, filters.dateTo, chartTargetYear]);

  const selectedDivisionDisplayName =
    filters.division === 'ALL'
      ? null
      : filters.division === UNASSIGNED_DIVISION_VALUE
        ? 'Chưa gắn bộ phận'
        : filters.division;

  const selectedLineDisplayName =
    filters.productionLine === 'ALL'
      ? null
      : filters.productionLine === UNASSIGNED_LINE_VALUE
        ? 'Chưa gắn Line'
        : filters.productionLine;

  const lineBreakdown = useMemo(
    () => buildStageDefectsByLine(filteredTasks),
    [filteredTasks]
  );

  const activeDateBounds = useMemo(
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

  const dailyTrend = useMemo(
    () => buildStageDefectDailyTrend(filteredTasks, 0, activeDateBounds, true),
    [filteredTasks, activeDateBounds]
  );

  const ppmBreakdown = useMemo(
    () =>
      computeStageDefectPpmBreakdown({
        dateScopedWasteTasks: dateScopedTasks,
        allWasteTasks,
        mesRollups: mesData?.dailyRollups || [],
        fallbackMesTasks: mesData?.tasks || [],
        warehouseScrapRollups: mesData?.warehouseScrapRollups || [],
        warehouseScrapItems: mesData?.warehouseScrapItems || [],
        warehouseScrapAvailable: mesData?.warehouseScrapAvailable === true,
        warehouseScrapWarehouseNumber: mesData?.warehouseScrapWarehouseNumber || 'HH001',
        dateBounds: activeDateBounds,
        factoryTargetPpm: dashboardTargets.stageDefectNgPpm,
        divisionTargets: dashboardTargets.stageDefectDivisionTargets,
        scrapTargetPpm: dashboardTargets.factoryScrapPpm,
        divisionScrapTargets: dashboardTargets.stageDefectDivisionScrapTargets,
      }),
    [dateScopedTasks, allWasteTasks, mesData, activeDateBounds, dashboardTargets]
  );

  const { notices: allQualityNotices } = useMemo(
    () => mapSapRowsToQualityNotices(noticeRawRows, {}),
    [noticeRawRows]
  );

  const noticesByProductMap = useMemo(
    () => buildNoticesByItemCodeMap(allQualityNotices),
    [allQualityNotices]
  );

  const factoryUsedDenominator =
    ppmBreakdown.factory.usedQuantity > 0
      ? ppmBreakdown.factory.usedQuantity
      : (mesData?.totalUsedQuantity ?? 0);

  const topProductsChart = useMemo(() => productGroups.slice(0, 10), [productGroups]);
  const maxProductWastes = useMemo(
    () => Math.max(1, ...topProductsChart.map((g) => g.totalWastes)),
    [topProductsChart]
  );
  const maxDailyWastes = useMemo(
    () => Math.max(1, ...dailyTrend.map((d) => d.wastes)),
    [dailyTrend]
  );

  // Sắp xếp bảng Tổng hợp theo Mã công đoạn
  const sortedGroups = useMemo(() => {
    const dir = summarySortDir === 'asc' ? 1 : -1;
    return [...productGroups].sort((a, b) => {
      switch (summarySortField) {
        case 'productNumber':
          return a.productNumber.localeCompare(b.productNumber, 'vi') * dir;
        case 'primaryDivision':
          return a.primaryDivision.localeCompare(b.primaryDivision, 'vi') * dir;
        case 'primaryLine':
          return a.primaryLine.localeCompare(b.primaryLine, 'vi') * dir;
        case 'taskCount':
          return (a.taskCount - b.taskCount) * dir;
        case 'noticeCount': {
          const cntA = lookupNoticesByProductCode(noticesByProductMap, a.productNumber).length;
          const cntB = lookupNoticesByProductCode(noticesByProductMap, b.productNumber).length;
          return (cntA - cntB) * dir || (a.totalWastes - b.totalWastes) * dir;
        }
        case 'latestDate':
          return a.latestDate.localeCompare(b.latestDate) * dir;
        case 'totalWastes':
        default:
          return (a.totalWastes - b.totalWastes) * dir;
      }
    });
  }, [productGroups, summarySortField, summarySortDir, noticesByProductMap]);

  const footerNoticeTotals = useMemo(() => {
    let noticeCount = 0;
    for (const g of sortedGroups) {
      const cnt = lookupNoticesByProductCode(noticesByProductMap, g.productNumber).length;
      if (cnt > 0) {
        noticeCount += cnt;
      }
    }
    return { noticeCount };
  }, [sortedGroups, noticesByProductMap]);

  // Sắp xếp bảng Chi tiết từng lệnh MES
  const sortedDetailTasks = useMemo(() => {
    const dir = detailSortDir === 'asc' ? 1 : -1;
    return [...filteredTasks].sort((a, b) => {
      switch (detailSortField) {
        case 'wastes':
          return (a.wastes - b.wastes) * dir;
        case 'productNumber':
          return a.productNumber.localeCompare(b.productNumber, 'vi') * dir;
        case 'division':
          return a.division.localeCompare(b.division, 'vi') * dir;
        case 'productionLine':
          return getTaskEffectiveLine(a).localeCompare(getTaskEffectiveLine(b), 'vi') * dir;
        case 'orderNumber':
          return a.orderNumber.localeCompare(b.orderNumber, 'vi') * dir;
        case 'date':
        default:
          return getTaskReferenceIsoDate(a).localeCompare(getTaskReferenceIsoDate(b)) * dir;
      }
    });
  }, [filteredTasks, detailSortField, detailSortDir]);

  const activeTotalRows = tableView === 'summary' ? sortedGroups.length : sortedDetailTasks.length;
  const totalPages = Math.max(1, Math.ceil(activeTotalRows / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedGroups = useMemo(
    () => sortedGroups.slice((safePage - 1) * pageSize, safePage * pageSize),
    [sortedGroups, safePage]
  );
  const pagedDetails = useMemo(
    () => sortedDetailTasks.slice((safePage - 1) * pageSize, safePage * pageSize),
    [sortedDetailTasks, safePage]
  );

  const { anchorRef: tableAnchorRef, triggerScrollToTableTop } =
    useTablePaginationScroll<HTMLElement>(safePage);
  const handlePageChange = (nextPage: number) => {
    const clamped = Math.min(totalPages, Math.max(1, nextPage));
    if (clamped === safePage) return;
    triggerScrollToTableTop();
    setPage(clamped);
  };

  // Tổng Used / Planned cho dòng chân bảng
  const footerTotals = useMemo(() => {
    let wastes = 0;
    let used = 0;
    let planned = 0;
    for (const t of filteredTasks) {
      wastes += t.wastes;
      used += t.usedQuantity;
      planned += t.plannedQuantity;
    }
    const denom = used + wastes;
    return {
      wastes: Math.round(wastes * 1000) / 1000,
      used: Math.round(used * 1000) / 1000,
      planned: Math.round(planned * 1000) / 1000,
      defectRatePct: denom > 0 ? Math.round((wastes / denom) * 10000) / 100 : null,
    };
  }, [filteredTasks]);

  const hasActiveFilter =
    Boolean(filters.search.trim()) ||
    filters.productNumber !== 'ALL' ||
    filters.division !== 'ALL' ||
    filters.productionLine !== 'ALL' ||
    Boolean(filters.operationName && filters.operationName !== 'ALL') ||
    filters.materialCategory !== 'ALL';

  const handleToggleSummarySort = (field: SummarySortField) => {
    if (summarySortField === field) {
      setSummarySortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSummarySortField(field);
      setSummarySortDir(
        field === 'productNumber' || field === 'primaryDivision' || field === 'primaryLine'
          ? 'asc'
          : 'desc'
      );
    }
  };

  const handleToggleDetailSort = (field: DetailSortField) => {
    if (detailSortField === field) {
      setDetailSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setDetailSortField(field);
      setDetailSortDir(field === 'date' || field === 'wastes' ? 'desc' : 'asc');
    }
  };

  const renderSummarySortIcon = (field: SummarySortField) => {
    if (summarySortField !== field) {
      return <ArrowUpDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />;
    }
    return summarySortDir === 'asc' ? (
      <ArrowUp className="w-3.5 h-3.5 text-sky-600 shrink-0" />
    ) : (
      <ArrowDown className="w-3.5 h-3.5 text-sky-600 shrink-0" />
    );
  };

  const renderDetailSortIcon = (field: DetailSortField) => {
    if (detailSortField !== field) {
      return <ArrowUpDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />;
    }
    return detailSortDir === 'asc' ? (
      <ArrowUp className="w-3.5 h-3.5 text-sky-600 shrink-0" />
    ) : (
      <ArrowDown className="w-3.5 h-3.5 text-sky-600 shrink-0" />
    );
  };

  return (
    <div className="space-y-4">
      {/* Banner trạng thái đang tải siêu gọn lần đầu (~115 dòng Wastes > 0) */}
      {mesLoading && allWasteTasks.length === 0 && (
        <div className="rounded-2xl bg-sky-50/95 border border-sky-200 px-4 py-3 text-sky-950 text-xs sm:text-sm flex items-center gap-2.5 shadow-sm">
          <RefreshCw className="w-4 h-4 text-sky-600 animate-spin shrink-0" />
          <span className="font-bold">
            Đang tải riêng các lệnh có NG &gt; 0 từ MES (chỉ ~1 trang dữ liệu, không tải toàn bộ lưới)...
          </span>
        </div>
      )}

      {/* Banner cảnh báo lỗi kết nối MES nếu có */}
      {mesError && (
        <div className="rounded-2xl bg-rose-50 border border-rose-200 px-4 py-3 text-rose-800 text-sm flex flex-wrap items-center justify-between gap-3 shadow-sm">
          <div className="flex items-center gap-2.5 min-w-0">
            <AlertCircle className="w-5 h-5 text-rose-600 shrink-0" />
            <span className="font-medium break-words">{mesError}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <a
              href="/api/mes/debug"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center px-3 py-1.5 rounded-xl bg-white hover:bg-rose-100 border border-rose-200 text-rose-700 text-xs font-bold transition no-underline"
            >
              Xem /api/mes/debug
            </a>
            <button
              type="button"
              onClick={onRefreshMes}
              disabled={mesLoading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold transition cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${mesLoading ? 'animate-spin' : ''}`} />
              Thử tải lại MES
            </button>
          </div>
        </div>
      )}

      {/* Thanh bộ lọc trung tâm */}
      <section className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/80 shadow-xl p-4 space-y-3">
        {/* Hàng 1: Tìm kiếm & Kỳ báo cáo */}
        <div className="flex flex-col lg:flex-row lg:items-center gap-2.5">
          <div className="relative flex-1 min-w-0 sm:min-w-[220px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={filters.search}
              onChange={(e) => setFilters((prev) => ({ ...prev, search: e.target.value }))}
              placeholder="Tìm mã công đoạn (Order product number), tên SP, số lệnh, line..."
              className="w-full pl-10 pr-8 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-500/40 focus:border-sky-500 transition"
            />
            {filters.search && (
              <button
                type="button"
                aria-label="Xóa từ khóa"
                onClick={() => setFilters((prev) => ({ ...prev, search: '' }))}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <DatePeriodFilter
            label="Kỳ báo cáo:"
            datePreset={filters.datePreset}
            dateMonth={filters.dateMonth}
            dateYear={filters.dateYear}
            dateFrom={filters.dateFrom}
            dateTo={filters.dateTo}
            onChange={(next) =>
              setFilters((prev) => ({
                ...prev,
                ...next,
              }))
            }
          />
        </div>

        {/* Hàng 2: Các dropdown lọc (Mã công đoạn, Bộ phận, Line) + Đặt lại */}
        <div className="pt-2.5 border-t border-slate-100 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5 items-center">
          {/* Lọc trực tiếp theo cột Order product number (Mã công đoạn cố định) */}
          <div className="lg:col-span-5 flex items-center gap-1.5">
            <div className="relative flex-1 min-w-0">
              <Pin className="w-3.5 h-3.5 text-rose-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <select
                aria-label="Lọc theo Mã công đoạn (Order product number)"
                value={filters.productNumber}
                onChange={(e) =>
                  setFilters((prev) => ({ ...prev, productNumber: e.target.value }))
                }
                className={`w-full pl-8 pr-3 py-2 rounded-xl border text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-sky-500/20 cursor-pointer ${
                  filters.productNumber !== 'ALL'
                    ? 'bg-sky-50 border-sky-300 text-sky-900 focus:border-sky-500'
                    : 'bg-slate-50/70 border-slate-200 text-slate-800 hover:border-slate-300 focus:bg-white focus:border-sky-400'
                }`}
              >
                <option value="ALL">
                  Mã công đoạn (Order product number): Tất cả ({filterOptions.productNumbers.length} mã)
                </option>
                {filterOptions.productNumbers.map((opt) => (
                  <option key={opt.productNumber} value={opt.productNumber}>
                    {opt.productNumber} — {formatQty(opt.totalWastes)} NG ({opt.taskCount} lệnh · {opt.primaryDivision})
                  </option>
                ))}
              </select>
            </div>
            {filters.productNumber !== 'ALL' && (
              <button
                type="button"
                title="Bỏ chọn mã công đoạn"
                onClick={() => setFilters((prev) => ({ ...prev, productNumber: 'ALL' }))}
                className="p-2 rounded-xl bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-600 cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Lọc Bộ phận (Division) */}
          <div className="lg:col-span-3 relative">
            <Building2 className="w-3.5 h-3.5 text-sky-600 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <select
              aria-label="Lọc theo Bộ phận"
              value={filters.division}
              onChange={(e) =>
                setFilters((prev) => ({
                  ...prev,
                  division: e.target.value,
                  productionLine: 'ALL',
                }))
              }
              className={`w-full pl-8 pr-3 py-2 rounded-xl border text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-sky-500/20 cursor-pointer ${
                filters.division !== 'ALL'
                  ? 'bg-sky-50 border-sky-300 text-sky-900 focus:border-sky-500'
                  : 'bg-slate-50/70 border-slate-200 text-slate-800 hover:border-slate-300 focus:bg-white focus:border-sky-400'
              }`}
            >
              <option value="ALL">Bộ phận: Tất cả ({filterOptions.divisions.length})</option>
              {filterOptions.divisions.map((d) => {
                const val = d.name === 'Chưa gắn bộ phận' ? UNASSIGNED_DIVISION_VALUE : d.name;
                return (
                  <option key={val} value={val}>
                    {d.name} ({formatQty(d.wastes)} NG)
                  </option>
                );
              })}
            </select>
          </div>

          {/* Lọc Line (Production Line) + nút Đặt lại */}
          <div className="lg:col-span-4 flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <Factory className="w-3.5 h-3.5 text-teal-600 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <select
                aria-label="Lọc theo Line"
                value={filters.productionLine}
                onChange={(e) =>
                  setFilters((prev) => ({ ...prev, productionLine: e.target.value }))
                }
                className={`w-full pl-8 pr-3 py-2 rounded-xl border text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-sky-500/20 cursor-pointer ${
                  filters.productionLine !== 'ALL'
                    ? 'bg-sky-50 border-sky-300 text-sky-900 focus:border-sky-500'
                    : 'bg-slate-50/70 border-slate-200 text-slate-800 hover:border-slate-300 focus:bg-white focus:border-sky-400'
                }`}
              >
                <option value="ALL">Line: Tất cả ({filterOptions.productionLines.length})</option>
                {filterOptions.productionLines.map((l) => {
                  const val = l.name === 'Chưa gắn Line' ? UNASSIGNED_LINE_VALUE : l.name;
                  return (
                    <option key={val} value={val}>
                      {l.name} ({formatQty(l.wastes)} NG)
                    </option>
                  );
                })}
              </select>
            </div>
            {hasActiveFilter && (
              <button
                type="button"
                onClick={() =>
                  setFilters((prev) => ({
                    ...prev,
                    search: '',
                    productNumber: 'ALL',
                    division: 'ALL',
                    productionLine: 'ALL',
                    operationName: 'ALL',
                    materialCategory: 'ALL',
                  }))
                }
                className="inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-600 text-xs font-semibold transition cursor-pointer shrink-0"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Đặt lại
              </button>
            )}
          </div>
        </div>
      </section>

      {/* 2 Biểu đồ tròn (Bộ phận & Line) đặt bên trên 4 thẻ KPI */}
      <StageDefectVisualCharts
        periodLabel={activePeriodLabel}
        divisionBreakdown={donutDivisionBreakdown}
        lineBreakdown={donutLineBreakdown}
        selectedDivisionName={selectedDivisionDisplayName}
        selectedLineName={selectedLineDisplayName}
        onSelectDivisionName={(name) =>
          setFilters((prev) => ({
            ...prev,
            division:
              !name
                ? 'ALL'
                : name === 'Chưa gắn bộ phận'
                  ? UNASSIGNED_DIVISION_VALUE
                  : name,
            productionLine: 'ALL',
          }))
        }
        onSelectLineName={(name) =>
          setFilters((prev) => ({
            ...prev,
            productionLine:
              !name
                ? 'ALL'
                : name === 'Chưa gắn Line'
                  ? UNASSIGNED_LINE_VALUE
                  : name,
          }))
        }
        loading={mesLoading}
      />

      {/* 4 Thẻ KPI tổng quan */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3 sm:gap-4">
        {/* KPI 1: Tổng Wastes */}
        <div className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/80 shadow-lg p-3.5 sm:p-4 relative overflow-hidden">
          <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-rose-500 to-amber-500" />
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                Tổng hàng lỗi (NG)
              </p>
              <p className="text-2xl sm:text-3xl 2xl:text-4xl font-black text-rose-600 tabular-nums mt-2">
                {formatQty(summary.totalWastes)}
              </p>
            </div>
            <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-rose-50 border border-rose-100 text-rose-600 flex items-center justify-center shrink-0">
              <PackageX className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 text-xs text-slate-600 space-y-1">
            {hasMaterialTypes ? (
              <>
                <div className="flex justify-between tabular-nums">
                  <span className="text-sky-700 font-medium">Thành phẩm (Final product)</span>
                  <strong className="text-slate-900">
                    {formatQty(summary.finalProductWastes)} ({summary.finalProductTaskCount} lệnh)
                  </strong>
                </div>
                <div className="flex justify-between tabular-nums">
                  <span className="text-amber-700 font-medium">Bán thành phẩm (ngoài TP)</span>
                  <strong className="text-slate-900">
                    {formatQty(summary.semiProductWastes)} ({summary.semiProductTaskCount} lệnh)
                  </strong>
                </div>
              </>
            ) : (
              <>
                <div className="flex justify-between tabular-nums">
                  <span>Phạm vi lấy dữ liệu</span>
                  <strong className="text-slate-900">Cả Thành phẩm &amp; Bán TP</strong>
                </div>
                <div className="flex justify-between tabular-nums">
                  <span>Số lệnh có NG &gt; 0</span>
                  <strong className="text-slate-900">{summary.totalTaskCount} lệnh</strong>
                </div>
              </>
            )}
          </div>
        </div>

        {/* KPI 2: Số mã công đoạn & Số lệnh lỗi */}
        <div className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/80 shadow-lg p-3.5 sm:p-4 relative overflow-hidden">
          <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-sky-500 to-indigo-500" />
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                Số mã công đoạn lỗi
              </p>
              <p className="text-2xl sm:text-3xl 2xl:text-4xl font-black text-slate-900 tabular-nums mt-2">
                {summary.uniqueProductCount.toLocaleString('vi-VN')}
              </p>
            </div>
            <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-sky-50 border border-sky-100 text-sky-600 flex items-center justify-center shrink-0">
              <Layers className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 text-xs text-slate-600 space-y-1">
            <div className="flex justify-between tabular-nums">
              <span>Tổng lệnh SX phát sinh lỗi</span>
              <strong className="text-slate-900">
                {summary.totalTaskCount.toLocaleString('vi-VN')} lệnh
              </strong>
            </div>
            <div className="flex justify-between tabular-nums">
              <span>Số Bộ phận / Line liên quan</span>
              <strong className="text-slate-900">
                {summary.uniqueDivisionCount} BP · {summary.uniqueLineCount} Line
              </strong>
            </div>
          </div>
        </div>

        {/* KPI 3: Mã công đoạn có Wastes cao nhất */}
        <div className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/80 shadow-lg p-4 relative overflow-hidden">
          <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-amber-500 to-orange-500" />
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                Mã công đoạn lỗi nhiều nhất
              </p>
              {summary.topProduct ? (
                <button
                  type="button"
                  onClick={() => setSelectedGroup(summary.topProduct)}
                  title="Bấm để xem chi tiết các lệnh SX của mã công đoạn này"
                  className="mt-2 text-left group cursor-pointer max-w-full"
                >
                  <p className="text-lg sm:text-xl font-black text-slate-900 group-hover:text-sky-700 truncate font-mono">
                    {summary.topProduct.productNumber}
                  </p>
                  <p className="text-xs font-bold text-rose-600 tabular-nums mt-0.5">
                    {formatQty(summary.topProduct.totalWastes)} {summary.topProduct.unit} ·{' '}
                    {formatPct(summary.topProduct.shareOfWastesPct)} tổng lỗi
                  </p>
                </button>
              ) : (
                <p className="text-2xl font-black text-slate-400 mt-2">—</p>
              )}
            </div>
            <div className="w-10 h-10 rounded-xl bg-amber-50 border border-amber-100 text-amber-600 flex items-center justify-center shrink-0">
              <Pin className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-3 pt-3 border-t border-slate-100 text-xs text-slate-600 space-y-1">
            <div className="flex justify-between gap-2">
              <span>Bộ phận / Line</span>
              <strong className="text-slate-900 truncate">
                {summary.topProduct
                  ? `${summary.topProduct.primaryDivision} · ${summary.topProduct.primaryLine}`
                  : '—'}
              </strong>
            </div>
            <div className="flex justify-between tabular-nums">
              <span>Số lệnh cộng dồn</span>
              <strong className="text-slate-900">
                {summary.topProduct ? `${summary.topProduct.taskCount} lệnh` : '—'}
              </strong>
            </div>
          </div>
        </div>

        {/* KPI 4: Bộ phận / Line lỗi cao nhất */}
        <div className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/80 shadow-lg p-4 relative overflow-hidden">
          <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-teal-500 to-emerald-500" />
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                Bộ phận · Line lỗi cao nhất
              </p>
              <p className="text-xl sm:text-2xl font-black text-slate-900 truncate mt-2">
                {summary.topDivision ? summary.topDivision.name : '—'}
              </p>
              <p className="text-xs font-bold text-teal-700 tabular-nums mt-0.5 truncate">
                {summary.topLine
                  ? `Line: ${summary.topLine.name} (${formatQty(summary.topLine.wastes)} NG)`
                  : '—'}
              </p>
            </div>
            <div className="w-10 h-10 rounded-xl bg-teal-50 border border-teal-100 text-teal-700 flex items-center justify-center shrink-0">
              <Building2 className="w-5 h-5" />
            </div>
          </div>
          <div className="mt-3 pt-3 border-t border-slate-100 text-xs text-slate-600 space-y-1">
            <div className="flex justify-between tabular-nums">
              <span>Tổng NG của bộ phận</span>
              <strong className="text-slate-900">
                {summary.topDivision
                  ? `${formatQty(summary.topDivision.wastes)} (${formatPct(summary.topDivision.sharePct)})`
                  : '—'}
              </strong>
            </div>
            <div className="flex justify-between tabular-nums">
              <span>Tỷ lệ NG bình quân</span>
              <strong className="text-slate-900">{formatPct(footerTotals.defectRatePct)}</strong>
            </div>
          </div>
        </div>
      </section>

      {/* Biểu đồ phân tích trực quan */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Trái: Top 10 Mã công đoạn có tổng Wastes cao nhất */}
        <div className="lg:col-span-7 rounded-2xl bg-white/95 backdrop-blur-sm border border-white/80 shadow-lg p-3.5 sm:p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-xl bg-rose-50 border border-rose-100 text-rose-600 flex items-center justify-center">
                <BarChart3 className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-extrabold text-slate-900">
                  Top 10 Mã công đoạn có tổng NG cao nhất
                </h2>
                <p className="text-[11px] text-slate-500">
                  Bấm vào thanh để lọc nhanh đúng mã công đoạn (Order product number)
                </p>
              </div>
            </div>
            {filters.productNumber !== 'ALL' && (
              <button
                type="button"
                onClick={() => setFilters((prev) => ({ ...prev, productNumber: 'ALL' }))}
                className="text-[11px] font-bold text-rose-600 hover:underline cursor-pointer"
              >
                Bỏ lọc mã đang chọn
              </button>
            )}
          </div>

          {topProductsChart.length === 0 ? (
            <div className="h-56 flex items-center justify-center text-xs text-slate-400">
              {mesLoading ? 'Đang tải dữ liệu NG từ MES...' : 'Chưa có dữ liệu NG trong kỳ lọc.'}
            </div>
          ) : (
            <div className="space-y-2.5">
              {topProductsChart.map((g, idx) => {
                const pct = Math.max(4, (g.totalWastes / maxProductWastes) * 100);
                const isPinned =
                  filters.productNumber !== 'ALL' &&
                  filters.productNumber.toLowerCase() === g.productNumber.toLowerCase();
                const matchedNotices = lookupNoticesByProductCode(
                  noticesByProductMap,
                  g.productNumber
                );
                const toggleProductFilter = () =>
                  setFilters((prev) => ({
                    ...prev,
                    productNumber: isPinned ? 'ALL' : g.productNumber,
                  }));
                return (
                  <div
                    key={g.key}
                    role="button"
                    tabIndex={0}
                    onClick={toggleProductFilter}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        toggleProductFilter();
                      }
                    }}
                    onMouseEnter={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      setHoveredProductBar({
                        group: g,
                        anchor: { x: r.left + r.width / 2, top: r.top, bottom: r.bottom },
                      });
                    }}
                    onMouseLeave={() => setHoveredProductBar(null)}
                    className={`w-full text-left rounded-xl px-2.5 py-2 border transition cursor-pointer ${
                      isPinned
                        ? 'bg-rose-50/90 border-rose-300 ring-1 ring-rose-300'
                        : matchedNotices.length > 0
                          ? 'bg-amber-50/45 hover:bg-amber-50/80 border-amber-200/80'
                          : 'bg-slate-50/60 hover:bg-slate-100/80 border-slate-100'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs mb-1">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="w-5 h-5 rounded-md bg-slate-200/80 text-slate-700 text-[10px] font-black flex items-center justify-center shrink-0 tabular-nums">
                          {idx + 1}
                        </span>
                        <span className="font-mono font-extrabold text-slate-900 truncate">
                          {g.productNumber}
                        </span>
                        <span className="hidden sm:inline-flex px-1.5 py-0.5 rounded-md bg-white border border-slate-200 text-[10px] font-bold text-slate-600 shrink-0">
                          {g.primaryDivision} · {g.primaryLine}
                        </span>
                        {matchedNotices.length > 0 && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedQualityNotice(matchedNotices[0]);
                            }}
                            title={`Mã ${g.productNumber} đã có ${matchedNotices.length} phiếu Thông báo chất lượng — bấm để mở`}
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-100 hover:bg-amber-200 border border-amber-300 text-[10px] font-extrabold text-amber-800 transition cursor-pointer shrink-0"
                          >
                            <FileText className="w-2.5 h-2.5 shrink-0" />
                            <span>TBCL · {matchedNotices.length} phiếu</span>
                          </button>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0 tabular-nums">
                        <span className="text-[11px] text-slate-500">{g.taskCount} lệnh</span>
                        <span className="font-black text-rose-600">
                          {formatQty(g.totalWastes)} {g.unit}
                        </span>
                      </div>
                    </div>
                    <div className="w-full h-2 rounded-full bg-slate-200/70 overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${
                          g.materialCategory === 'final'
                            ? 'bg-gradient-to-r from-sky-500 to-rose-500'
                            : 'bg-gradient-to-r from-amber-500 to-rose-600'
                        }`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Phải: Phân bổ Bộ phận & Line / Xu hướng theo ngày */}
        <div className="lg:col-span-5 rounded-2xl bg-white/95 backdrop-blur-sm border border-white/80 shadow-lg p-3.5 sm:p-4 flex flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-xl bg-sky-50 border border-sky-100 text-sky-600 flex items-center justify-center">
                <TrendingUp className="w-4 h-4" />
              </div>
              <h2 className="text-sm font-extrabold text-slate-900">
                {chartTab === 'division-line' ? 'Phân bổ theo Bộ phận & Line' : 'Xu hướng NG theo ngày'}
              </h2>
            </div>
            <div className="inline-flex rounded-xl bg-slate-100 p-0.5 text-[11px] font-bold">
              <button
                type="button"
                onClick={() => setChartTab('division-line')}
                className={`px-2.5 py-1 rounded-lg transition cursor-pointer ${
                  chartTab === 'division-line'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Bộ phận & Line
              </button>
              <button
                type="button"
                onClick={() => setChartTab('daily')}
                className={`px-2.5 py-1 rounded-lg transition cursor-pointer ${
                  chartTab === 'daily'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Theo ngày
              </button>
            </div>
          </div>

          {chartTab === 'division-line' ? (
            divisionBreakdown.length === 0 ? (
              <div className="flex-1 min-h-[220px] flex items-center justify-center text-xs text-slate-400">
                Chưa có dữ liệu phân bổ.
              </div>
            ) : (
              <div className="space-y-4 flex-1">
                <div>
                  <p className="text-[11px] font-bold uppercase tracking-wide text-slate-400 mb-2">
                    Theo Bộ phận (Division)
                  </p>
                  <div className="space-y-2">
                    {divisionBreakdown.slice(0, 6).map((d) => {
                      const val =
                        d.name === 'Chưa gắn bộ phận' ? UNASSIGNED_DIVISION_VALUE : d.name;
                      const active = filters.division === val;
                      return (
                        <button
                          key={d.name}
                          type="button"
                          onClick={() =>
                            setFilters((prev) => ({
                              ...prev,
                              division: active ? 'ALL' : val,
                              productionLine: 'ALL',
                            }))
                          }
                          className={`w-full text-left p-2 rounded-xl border transition cursor-pointer ${
                            active
                              ? 'bg-sky-50 border-sky-300'
                              : 'bg-slate-50/70 hover:bg-slate-100 border-slate-100'
                          }`}
                        >
                          <div className="flex items-center justify-between text-xs mb-1">
                            <span className="font-bold text-slate-800">{d.name}</span>
                            <span className="tabular-nums font-extrabold text-rose-600">
                              {formatQty(d.wastes)}{' '}
                              <span className="text-[11px] font-semibold text-slate-500">
                                ({formatPct(d.sharePct)} · {d.taskCount} lệnh)
                              </span>
                            </span>
                          </div>
                          <div className="h-1.5 rounded-full bg-slate-200 overflow-hidden">
                            <div
                              className="h-full rounded-full bg-gradient-to-r from-sky-500 to-teal-500"
                              style={{ width: `${Math.max(4, d.sharePct)}%` }}
                            />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <p className="text-[11px] font-bold uppercase tracking-wide text-slate-400 mb-2">
                    Top Line phát sinh NG
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {lineBreakdown.slice(0, 8).map((l) => {
                      const lineVal =
                        l.name === 'Chưa gắn Line' ? UNASSIGNED_LINE_VALUE : l.name;
                      const active = filters.productionLine === lineVal;
                      return (
                        <button
                          key={`${l.division}|${l.name}`}
                          type="button"
                          onClick={() =>
                            setFilters((prev) => ({
                              ...prev,
                              productionLine: active ? 'ALL' : lineVal,
                            }))
                          }
                          className={`text-left px-2.5 py-2 rounded-xl border transition cursor-pointer ${
                            active
                              ? 'bg-teal-50 border-teal-300'
                              : 'bg-slate-50/70 hover:bg-slate-100 border-slate-100'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-xs font-extrabold text-slate-800 truncate">
                              {l.name}
                            </span>
                            <span className="text-xs font-black text-rose-600 tabular-nums shrink-0">
                              {formatQty(l.wastes)}
                            </span>
                          </div>
                          <div className="flex items-center justify-between text-[10px] text-slate-500 mt-0.5 tabular-nums">
                            <span className="truncate">{l.division}</span>
                            <span>
                              {l.taskCount} lệnh · {formatPct(l.sharePct)}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )
          ) : dailyTrend.length === 0 ? (
            <div className="flex-1 min-h-[220px] flex items-center justify-center text-xs text-slate-400">
              Chưa có dữ liệu xu hướng theo ngày.
            </div>
          ) : (
            <div className="flex-1 flex flex-col justify-between">
              <HoverScrollArea
                contentKey={dailyTrend.length}
                onScroll={dismissTooltips}
                onMouseLeave={dismissTooltips}
              >
                <div
                  className="relative flex items-end gap-1.5 min-h-[218px] pt-3 px-2"
                  style={{ minWidth: `${Math.max(420, dailyTrend.length * 36)}px` }}
                >
                  {/* Lưới ngang tham chiếu đồng bộ biểu đồ cột Lệnh QLCL */}
                  <div className="pointer-events-none absolute inset-x-2 top-5 bottom-7 flex flex-col justify-between">
                    {[0, 1, 2, 3].map((i) => (
                      <div key={i} className="w-full border-t border-dashed border-slate-200/80" />
                    ))}
                  </div>

                  {dailyTrend.map((pt) => {
                    const hasVal = pt.wastes > 0;
                    const hPct = hasVal ? Math.max(8, (pt.wastes / maxDailyWastes) * 100) : 0;
                    const finalShare = hasVal ? (pt.finalWastes / pt.wastes) * 100 : 0;
                    const semiShare = hasVal ? (pt.semiWastes / pt.wastes) * 100 : 0;
                    const isHovered = hoveredDailyBar?.point.date === pt.date;
                    return (
                      <div
                        key={pt.date}
                        onMouseEnter={(e) => {
                          const r = e.currentTarget.getBoundingClientRect();
                          setHoveredDailyBar({
                            point: pt,
                            anchor: { x: r.left + r.width / 2, top: r.top, bottom: r.bottom },
                          });
                        }}
                        onMouseLeave={() => setHoveredDailyBar(null)}
                        className={`relative z-10 flex-1 flex flex-col items-center group min-w-[26px] rounded-xl py-1 transition-colors cursor-default ${
                          isHovered ? 'bg-rose-50/70' : 'hover:bg-slate-100/70'
                        }`}
                      >
                        <span
                          className={`text-[10px] sm:text-[11px] font-bold tabular-nums mb-1 ${
                            hasVal ? 'text-slate-600' : 'text-slate-300'
                          }`}
                        >
                          {hasVal
                            ? pt.wastes >= 1000
                              ? `${Math.round(pt.wastes / 100) / 10}k`
                              : formatQty(pt.wastes)
                            : '0'}
                        </span>

                        <div className="w-full max-w-[26px] h-[160px] bg-slate-100/80 rounded-t-lg flex items-end overflow-hidden p-0.5">
                          {hasVal && (
                            <div
                              className="w-full rounded-t-md overflow-hidden flex flex-col-reverse group-hover:brightness-105 transition-all duration-500"
                              style={{ height: `${hPct}%` }}
                            >
                              {semiShare > 0 && (
                                <div
                                  className="w-full bg-amber-500"
                                  style={{ height: `${semiShare}%` }}
                                />
                              )}
                              {finalShare > 0 && (
                                <div
                                  className="w-full bg-sky-500"
                                  style={{ height: `${finalShare}%` }}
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
              <div className="flex items-center justify-center gap-4 text-[11px] text-slate-500 mt-2 pt-2 border-t border-slate-100">
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-sm bg-sky-500" />
                  Thành phẩm
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-sm bg-amber-500" />
                  Bán thành phẩm
                </span>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Bảng dữ liệu chính */}
      <section
        ref={tableAnchorRef}
        style={{ overflowAnchor: 'none' }}
        className="scroll-mt-4 rounded-2xl bg-white border border-white/80 shadow-xl overflow-hidden"
      >
        <div className="px-3.5 sm:px-4 py-3 sm:py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2.5 sm:gap-3">
          <div className="min-w-0">
            <h2 className="text-sm sm:text-base font-extrabold text-slate-900 flex items-center gap-2">
              <Pin className="w-4 h-4 text-rose-600 shrink-0" />
              {tableView === 'summary'
                ? 'Bảng tổng hợp hàng lỗi theo Mã công đoạn'
                : 'Danh sách chi tiết từng lệnh MES phát sinh NG'}
            </h2>
          </div>

          <div className="grid grid-cols-2 sm:inline-flex w-full sm:w-auto rounded-xl bg-slate-100 p-1 text-[11px] sm:text-xs font-bold">
            <button
              type="button"
              onClick={() => setTableView('summary')}
              className={`inline-flex items-center justify-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg transition cursor-pointer ${
                tableView === 'summary'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Layers className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">Theo Mã ({sortedGroups.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setTableView('detail')}
              className={`inline-flex items-center justify-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg transition cursor-pointer ${
                tableView === 'detail'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <List className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">Chi tiết lệnh ({sortedDetailTasks.length})</span>
            </button>
          </div>
        </div>

        <div className="overflow-x-auto chart-scrollbar">
          {tableView === 'summary' ? (
            <table className="w-full text-xs border-collapse min-w-[880px] lg:min-w-[1040px]">
              <thead>
                <tr className="bg-[#d6e1ee] border-b border-slate-300 text-slate-700 uppercase tracking-wide text-[11px]">
                  <th className="md:sticky md:left-0 md:z-20 bg-[#d6e1ee] py-3 pl-3.5 sm:pl-4 pr-3 text-left font-bold text-slate-700 border-r border-slate-300/80 md:shadow-[2px_0_6px_-2px_rgba(15,23,42,0.06)] min-w-[175px] sm:min-w-[210px] lg:min-w-[235px]">
                    <button
                      type="button"
                      onClick={() => handleToggleSummarySort('productNumber')}
                      className="inline-flex items-center gap-1.5 uppercase tracking-wide cursor-pointer hover:text-sky-700"
                    >
                      <Pin className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                      Mã công đoạn
                      {renderSummarySortIcon('productNumber')}
                    </button>
                  </th>
                  <th className="py-3 px-3 text-left font-bold whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleToggleSummarySort('primaryDivision')}
                      className="inline-flex items-center gap-1 uppercase cursor-pointer hover:text-sky-700"
                    >
                      Bộ phận
                      {renderSummarySortIcon('primaryDivision')}
                    </button>
                  </th>
                  <th className="py-3 px-3 text-left font-bold whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleToggleSummarySort('primaryLine')}
                      className="inline-flex items-center gap-1 uppercase cursor-pointer hover:text-sky-700"
                    >
                      Line / Máy
                      {renderSummarySortIcon('primaryLine')}
                    </button>
                  </th>
                  <th className="py-3 px-3 text-left font-bold whitespace-nowrap">Loại hàng</th>
                  <th className="py-3 px-3 text-left font-bold">Công đoạn</th>
                  <th className="py-3 px-3 text-right font-extrabold text-rose-700 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleToggleSummarySort('totalWastes')}
                      className="inline-flex items-center gap-1 uppercase cursor-pointer hover:text-rose-900 ml-auto"
                    >
                      NG
                      {renderSummarySortIcon('totalWastes')}
                    </button>
                  </th>
                  <th className="py-3 px-3 text-right font-bold whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleToggleSummarySort('taskCount')}
                      className="inline-flex items-center gap-1 uppercase cursor-pointer hover:text-sky-700 ml-auto"
                    >
                      Số lệnh
                      {renderSummarySortIcon('taskCount')}
                    </button>
                  </th>
                  <th className="py-3 px-3 text-center font-bold whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleToggleSummarySort('noticeCount')}
                      className="inline-flex items-center gap-1 uppercase cursor-pointer hover:text-amber-700 mx-auto"
                    >
                      Số phiếu TBCL
                      {renderSummarySortIcon('noticeCount')}
                    </button>
                  </th>
                  <th className="py-3 px-3 text-center font-bold whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleToggleSummarySort('latestDate')}
                      title="Ngày phát sinh lỗi gần nhất của mã công đoạn trong kỳ (lấy theo ngày Finish của lệnh MES đã hoàn tất, hoặc ngày Start nếu lệnh chưa hoàn tất)"
                      className="inline-flex items-center gap-1 uppercase cursor-pointer hover:text-sky-700 mx-auto"
                    >
                      Ngày phát sinh
                      {renderSummarySortIcon('latestDate')}
                    </button>
                  </th>
                  <th className="py-3 pr-4 pl-2 text-center font-bold whitespace-nowrap">Chi tiết</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/80">
                {pagedGroups.length === 0 ? (
                  <tr className="bg-white">
                    <td colSpan={10} className="py-12 text-center text-slate-400">
                      {mesLoading
                        ? 'Đang tải dữ liệu NG từ MES...'
                        : 'Không có mã công đoạn nào phát sinh NG khớp bộ lọc hiện tại.'}
                    </td>
                  </tr>
                ) : (
                  pagedGroups.map((g, idx) => {
                    const rowBgClass = idx % 2 === 0 ? 'bg-white' : 'bg-[#e4ecf5]';
                    const matchedNotices = lookupNoticesByProductCode(
                      noticesByProductMap,
                      g.productNumber
                    );
                    const hasNotice = matchedNotices.length > 0;
                    return (
                    <tr
                      key={g.key}
                      onClick={() => setSelectedGroup(g)}
                      className={`group ${rowBgClass} hover:bg-[#d4ebfc] transition-colors cursor-pointer`}
                    >
                      {/* Cột Mã công đoạn (Order product number) đồng màu với cả hàng */}
                      <td
                        className={`md:sticky md:left-0 md:z-10 ${rowBgClass} group-hover:bg-[#d4ebfc] transition-colors py-3 pl-3.5 sm:pl-4 pr-3 border-r border-slate-200/80 md:shadow-[2px_0_6px_-2px_rgba(15,23,42,0.05)] align-top ${
                          hasNotice ? 'border-l-4 border-l-amber-400' : ''
                        }`}
                      >
                        {hasNotice ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedQualityNotice(matchedNotices[0]);
                            }}
                            title={`Mã ${g.productNumber} đã có ${matchedNotices.length} phiếu Thông báo chất lượng — bấm để mở`}
                            className="group/code text-left inline-flex flex-wrap items-center gap-1.5 cursor-pointer"
                          >
                            <span className="font-mono font-extrabold text-amber-900 group-hover/code:text-sky-700 group-hover/code:underline text-[13px] leading-snug break-all">
                              {g.productNumber}
                            </span>
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-amber-100 border border-amber-300 text-amber-800 text-[10px] font-extrabold whitespace-nowrap">
                              <FileText className="w-2.5 h-2.5 shrink-0" />
                              TBCL
                            </span>
                          </button>
                        ) : (
                          <div className="font-mono font-extrabold text-slate-900 text-[13px] leading-snug break-all">
                            {g.productNumber}
                          </div>
                        )}
                        {g.productName && g.productName !== g.productNumber && (
                          <div className="text-[11px] text-slate-500 mt-0.5 line-clamp-1">
                            {g.productName}
                          </div>
                        )}
                      </td>

                      {/* Bộ phận */}
                      <td className="py-3 px-3 align-top">
                        <div className="flex flex-wrap gap-1">
                          {g.divisions.map((d) => (
                            <span
                              key={d.name}
                              className="inline-flex items-center px-2 py-0.5 rounded-lg bg-sky-50 border border-sky-200 text-sky-800 font-bold text-[11px] whitespace-nowrap"
                            >
                              {d.name}
                              {g.divisions.length > 1 && (
                                <span className="ml-1 text-sky-600/80 font-normal">
                                  ({formatQty(d.wastes)})
                                </span>
                              )}
                            </span>
                          ))}
                        </div>
                      </td>

                      {/* Line / Workstation */}
                      <td className="py-3 px-3 align-top">
                        <div className="flex flex-wrap gap-1">
                          {g.productionLines.map((l) => (
                            <span
                              key={`${l.division}|${l.name}`}
                              className="inline-flex items-center px-2 py-0.5 rounded-lg bg-teal-50 border border-teal-200 text-teal-800 font-bold text-[11px] whitespace-nowrap"
                            >
                              {l.name}
                              {g.productionLines.length > 1 && (
                                <span className="ml-1 text-teal-600/80 font-normal">
                                  ({formatQty(l.wastes)})
                                </span>
                              )}
                            </span>
                          ))}
                        </div>
                        {g.workstations.length > 0 &&
                          g.workstations.some(
                            (ws) =>
                              !g.productionLines.some(
                                (pl) => pl.name.toLowerCase() === ws.toLowerCase()
                              )
                          ) && (
                            <div className="text-[10px] text-slate-500 mt-1">
                              Máy: {g.workstations.join(', ')}
                            </div>
                          )}
                      </td>

                      {/* Loại hàng */}
                      <td className="py-3 px-3 align-top whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[11px] font-bold ${
                            hasMaterialTypes
                              ? getMaterialBadgeClass(g.materialCategory)
                              : 'bg-indigo-50 text-indigo-700 border-indigo-200'
                          }`}
                        >
                          {hasMaterialTypes ? g.materialLabel : 'TP & Bán TP'}
                        </span>
                      </td>

                      {/* Công đoạn (Name) */}
                      <td className="py-3 px-3 align-top text-slate-700 max-w-[220px]">
                        {g.operationNames.length > 0 ? (
                          <span className="line-clamp-2">{g.operationNames.join(' · ')}</span>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>

                      {/* Tổng Wastes (NG) cộng dồn trong kỳ */}
                      <td className="py-3 px-3 text-right align-top whitespace-nowrap tabular-nums">
                        <div className="text-sm font-black text-rose-600">
                          {formatQty(g.totalWastes)}{' '}
                          <span className="text-[10px] font-semibold text-slate-400">{g.unit}</span>
                        </div>
                        <div className="mt-1 flex items-center justify-end gap-1.5">
                          <div className="w-14 h-1.5 rounded-full bg-slate-200 overflow-hidden">
                            <div
                              className="h-full rounded-full bg-rose-500"
                              style={{ width: `${Math.min(100, Math.max(4, g.shareOfWastesPct))}%` }}
                            />
                          </div>
                          <span className="text-[10px] text-slate-500">
                            {formatPct(g.shareOfWastesPct)}
                          </span>
                        </div>
                      </td>

                      {/* Số lệnh lỗi */}
                      <td className="py-3 px-3 text-right align-top whitespace-nowrap tabular-nums">
                        <span className="inline-flex items-center px-2 py-0.5 rounded-lg bg-white border border-slate-200 text-slate-800 font-bold">
                          {g.taskCount} lệnh
                        </span>
                      </td>

                      {/* Số phiếu TBCL */}
                      <td className="py-3 px-3 text-center align-top whitespace-nowrap tabular-nums">
                        {hasNotice ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedQualityNotice(matchedNotices[0]);
                            }}
                            title={`Xem ${matchedNotices.length} phiếu Thông báo chất lượng của mã ${g.productNumber}`}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 border border-amber-300 text-amber-800 font-bold transition cursor-pointer"
                          >
                            <FileText className="w-3 h-3 shrink-0" />
                            <span>{matchedNotices.length} phiếu</span>
                          </button>
                        ) : (
                          <span className="text-slate-300">—</span>
                        )}
                      </td>

                      {/* Ngày phát sinh gần nhất */}
                      <td className="py-3 px-3 text-center align-top whitespace-nowrap tabular-nums text-slate-600">
                        <div>{formatDisplayDate(g.latestDate)}</div>
                        {g.earliestDate && g.earliestDate !== g.latestDate && (
                          <div className="text-[10px] text-slate-400">
                            từ {formatDisplayDate(g.earliestDate)}
                          </div>
                        )}
                      </td>

                      {/* Xem chi tiết */}
                      <td className="py-3 pr-4 pl-2 text-center align-top whitespace-nowrap">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedGroup(g);
                          }}
                          title="Xem danh sách lệnh SX cộng dồn"
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 border border-sky-200 text-sky-700 text-[11px] font-bold transition cursor-pointer"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          Chi tiết
                        </button>
                      </td>
                    </tr>
                    );
                  })
                )}
              </tbody>
              {sortedGroups.length > 0 && (
                <tfoot>
                  <tr className="bg-[#d6e1ee] border-t-2 border-slate-300 font-extrabold text-slate-900 tabular-nums">
                    <td className="md:sticky md:left-0 md:z-10 bg-[#d6e1ee] py-3 pl-3.5 sm:pl-4 pr-3 border-r border-slate-300/80">
                      TỔNG CỘNG ({sortedGroups.length.toLocaleString('vi-VN')} mã công đoạn)
                    </td>
                    <td colSpan={4} />
                    <td className="py-3 px-3 text-right text-sm font-black text-rose-700 whitespace-nowrap">
                      {formatQty(footerTotals.wastes)}
                    </td>
                    <td className="py-3 px-3 text-right whitespace-nowrap">
                      {filteredTasks.length.toLocaleString('vi-VN')} lệnh
                    </td>
                    <td className="py-3 px-3 text-center whitespace-nowrap text-amber-800">
                      {footerNoticeTotals.noticeCount > 0
                        ? `${footerNoticeTotals.noticeCount.toLocaleString('vi-VN')} phiếu`
                        : '—'}
                    </td>
                    <td colSpan={2} />
                  </tr>
                </tfoot>
              )}
            </table>
          ) : (
            <table className="w-full text-xs border-collapse min-w-[920px] lg:min-w-[1120px]">
              <thead>
                <tr className="bg-[#d6e1ee] border-b border-slate-300 text-slate-700 uppercase tracking-wide text-[11px]">
                  <th className="md:sticky md:left-0 md:z-20 bg-[#d6e1ee] py-3 pl-3.5 sm:pl-4 pr-3 text-left font-bold text-slate-700 border-r border-slate-300/80 md:shadow-[2px_0_6px_-2px_rgba(15,23,42,0.06)] min-w-[175px] sm:min-w-[205px] lg:min-w-[230px]">
                    <button
                      type="button"
                      onClick={() => handleToggleDetailSort('productNumber')}
                      className="inline-flex items-center gap-1.5 uppercase cursor-pointer hover:text-sky-700"
                    >
                      <Pin className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                      Mã công đoạn
                      {renderDetailSortIcon('productNumber')}
                    </button>
                  </th>
                  <th className="py-3 px-3 text-left font-bold whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleToggleDetailSort('division')}
                      className="inline-flex items-center gap-1 uppercase cursor-pointer hover:text-sky-700"
                    >
                      Bộ phận
                      {renderDetailSortIcon('division')}
                    </button>
                  </th>
                  <th className="py-3 px-3 text-left font-bold whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleToggleDetailSort('productionLine')}
                      className="inline-flex items-center gap-1 uppercase cursor-pointer hover:text-sky-700"
                    >
                      Line / Máy
                      {renderDetailSortIcon('productionLine')}
                    </button>
                  </th>
                  <th className="py-3 px-3 text-left font-bold whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleToggleDetailSort('orderNumber')}
                      className="inline-flex items-center gap-1 uppercase cursor-pointer hover:text-sky-700"
                    >
                      Số lệnh SX
                      {renderDetailSortIcon('orderNumber')}
                    </button>
                  </th>
                  <th className="py-3 px-3 text-left font-bold">Công đoạn</th>
                  <th className="py-3 px-3 text-left font-bold whitespace-nowrap">Loại hàng</th>
                  <th className="py-3 px-3 text-center font-bold whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleToggleDetailSort('date')}
                      className="inline-flex items-center gap-1 uppercase cursor-pointer hover:text-sky-700 mx-auto"
                    >
                      Ngày (Start / Finish)
                      {renderDetailSortIcon('date')}
                    </button>
                  </th>
                  <th className="py-3 px-3 text-right font-extrabold text-rose-700 whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => handleToggleDetailSort('wastes')}
                      className="inline-flex items-center gap-1 uppercase cursor-pointer hover:text-rose-900 ml-auto"
                    >
                      NG
                      {renderDetailSortIcon('wastes')}
                    </button>
                  </th>
                  <th className="py-3 px-3 text-right font-bold whitespace-nowrap">Used (OK)</th>
                  <th className="py-3 px-3 text-right font-bold whitespace-nowrap">Kế hoạch</th>
                  <th className="py-3 pr-4 pl-3 text-center font-bold whitespace-nowrap">Trạng thái</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/80">
                {pagedDetails.length === 0 ? (
                  <tr className="bg-white">
                    <td colSpan={11} className="py-12 text-center text-slate-400">
                      {mesLoading
                        ? 'Đang tải dữ liệu NG từ MES...'
                        : 'Không có lệnh MES nào phát sinh NG khớp bộ lọc hiện tại.'}
                    </td>
                  </tr>
                ) : (
                  pagedDetails.map((t: MesStageWasteTask, idx) => {
                    const matCat = classifyMesMaterialCategory(t.globalTypeOfMaterial);
                    const effLine = getTaskEffectiveLine(t) || '—';
                    const rowBgClass = idx % 2 === 0 ? 'bg-white' : 'bg-[#e4ecf5]';
                    const detailMatchedNotices = lookupNoticesByProductCode(
                      noticesByProductMap,
                      t.productNumber
                    );
                    const hasDetailNotice = detailMatchedNotices.length > 0;
                    return (
                      <tr
                        key={t.id || `${t.orderNumber}-${t.productNumber}-${idx}`}
                        className={`group ${rowBgClass} hover:bg-[#d4ebfc] transition-colors`}
                      >
                        <td
                          className={`md:sticky md:left-0 md:z-10 ${rowBgClass} group-hover:bg-[#d4ebfc] transition-colors py-2.5 pl-3.5 sm:pl-4 pr-3 border-r border-slate-200/80 md:shadow-[2px_0_6px_-2px_rgba(15,23,42,0.05)] ${
                            hasDetailNotice ? 'border-l-4 border-l-amber-400' : ''
                          }`}
                        >
                          {hasDetailNotice ? (
                            <button
                              type="button"
                              onClick={() => setSelectedQualityNotice(detailMatchedNotices[0])}
                              title={`Mã ${t.productNumber} đã có ${detailMatchedNotices.length} phiếu Thông báo chất lượng — bấm để mở`}
                              className="group/code text-left inline-flex flex-wrap items-center gap-1.5 cursor-pointer"
                            >
                              <span className="font-mono font-extrabold text-amber-900 group-hover/code:text-sky-700 group-hover/code:underline">
                                {t.productNumber || '—'}
                              </span>
                              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-100 border border-amber-300 text-amber-800 text-[10px] font-extrabold whitespace-nowrap">
                                <FileText className="w-2.5 h-2.5 shrink-0" />
                                TBCL ({detailMatchedNotices.length})
                              </span>
                            </button>
                          ) : (
                            <div className="font-mono font-extrabold text-slate-900">
                              {t.productNumber || '—'}
                            </div>
                          )}
                          {t.productName && t.productName !== t.productNumber && (
                            <div className="text-[11px] text-slate-500 line-clamp-1">
                              {t.productName}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span className="inline-flex px-2 py-0.5 rounded-lg bg-sky-50 border border-sky-200 text-sky-800 font-bold text-[11px]">
                            {t.division || '—'}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <div className="font-semibold text-teal-800">{effLine}</div>
                          {t.workstation && t.workstation !== t.productionLine && (
                            <div className="text-[10px] text-slate-500">Máy: {t.workstation}</div>
                          )}
                        </td>
                        <td className="py-2.5 px-3 font-mono font-bold text-slate-800 whitespace-nowrap">
                          {t.orderNumber || '—'}
                        </td>
                        <td className="py-2.5 px-3 text-slate-700 max-w-[200px] truncate" title={t.name}>
                          {t.name || '—'}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded-full border text-[11px] font-bold ${
                              hasMaterialTypes
                                ? getMaterialBadgeClass(matCat)
                                : 'bg-indigo-50 text-indigo-700 border-indigo-200'
                            }`}
                          >
                            {hasMaterialTypes ? formatMaterialCategoryLabel(matCat) : 'TP & Bán TP'}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-center whitespace-nowrap tabular-nums text-slate-600">
                          <div>{formatDisplayDate(t.start || t.date)}</div>
                          {t.finish && t.finish !== t.start && (
                            <div className="text-[10px] text-slate-400">
                              → {formatDisplayDate(t.finish)}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right font-black text-rose-600 text-sm whitespace-nowrap tabular-nums">
                          {formatQty(t.wastes)}{' '}
                          <span className="text-[10px] font-semibold text-slate-400">
                            {t.unit || 'PCS'}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-right text-slate-700 font-semibold whitespace-nowrap tabular-nums">
                          {formatQty(t.usedQuantity)}
                        </td>
                        <td className="py-2.5 px-3 text-right text-slate-500 whitespace-nowrap tabular-nums">
                          {formatQty(t.plannedQuantity)}
                        </td>
                        <td className="py-2.5 pr-4 pl-3 text-center whitespace-nowrap">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded-full border text-[11px] font-bold ${getStateBadgeClass(
                              t.state
                            )}`}
                          >
                            {formatMesTaskStateLabel(t.state)}
                          </span>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
              {sortedDetailTasks.length > 0 && (
                <tfoot>
                  <tr className="bg-[#d6e1ee] border-t-2 border-slate-300 font-extrabold text-slate-900 tabular-nums">
                    <td className="md:sticky md:left-0 md:z-10 bg-[#d6e1ee] py-3 pl-3.5 sm:pl-4 pr-3 border-r border-slate-300/80">
                      TỔNG CỘNG ({sortedDetailTasks.length.toLocaleString('vi-VN')} lệnh)
                    </td>
                    <td colSpan={6} />
                    <td className="py-3 px-3 text-right text-sm font-black text-rose-700 whitespace-nowrap">
                      {formatQty(footerTotals.wastes)}
                    </td>
                    <td className="py-3 px-3 text-right whitespace-nowrap">
                      {formatQty(footerTotals.used)}
                    </td>
                    <td className="py-3 px-3 text-right whitespace-nowrap">
                      {formatQty(footerTotals.planned)}
                    </td>
                    <td />
                  </tr>
                </tfoot>
              )}
            </table>
          )}
        </div>

        {/* Phân trang */}
        <TablePagination
          page={safePage}
          totalPages={totalPages}
          totalItems={activeTotalRows}
          pageSize={pageSize}
          itemUnit="dòng"
          onPageChange={handlePageChange}
        />
      </section>

      {/* Đồng hồ PPM & So sánh từng bộ phận đặt ở cuối trang */}
      <StageDefectPpmSection
        breakdown={ppmBreakdown}
        periodLabel={activePeriodLabel}
        selectedDivisionFilter={filters.division}
        allWasteTasks={allWasteTasks}
        mesRollups={mesData?.dailyRollups}
        fallbackMesTasks={mesData?.tasks}
        targetYear={chartTargetYear}
        activeMonth={filters.datePreset === 'month' ? filters.dateMonth || getCurrentMonthNumber() : null}
        onSelectMonth={(month) =>
          setFilters((prev) => ({
            ...prev,
            datePreset: 'month',
            dateMonth: month,
            dateYear: chartTargetYear,
            dateFrom: '',
            dateTo: '',
          }))
        }
        mesProductionLoading={mesProductionLoading}
        onRefreshMesProduction={onRefreshMesProduction || onRefreshMes}
        onSaveTargets={onSaveTargets}
      />

      {/* Tooltip biểu đồ Top Mã công đoạn */}
      {hoveredProductBar && (
        <FloatingChartTooltip
          anchor={hoveredProductBar.anchor}
          tooltipKey={hoveredProductBar.group.key}
          onDismiss={dismissTooltips}
        >
          <div className="space-y-1 text-xs min-w-[210px]">
            <div className="font-mono font-extrabold text-white">
              {hoveredProductBar.group.productNumber}
            </div>
            {hoveredProductBar.group.productName &&
              hoveredProductBar.group.productName !== hoveredProductBar.group.productNumber && (
                <div className="text-[11px] text-slate-300">
                  {hoveredProductBar.group.productName}
                </div>
              )}
            <div className="pt-1 border-t border-white/15 space-y-0.5 tabular-nums">
              <div className="flex justify-between gap-4">
                <span className="text-slate-300">Tổng NG:</span>
                <strong className="text-rose-300">
                  {formatQty(hoveredProductBar.group.totalWastes)} {hoveredProductBar.group.unit}
                </strong>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-slate-300">Bộ phận · Line:</span>
                <strong className="text-sky-200">
                  {hoveredProductBar.group.primaryDivision} · {hoveredProductBar.group.primaryLine}
                </strong>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-slate-300">Loại hàng:</span>
                <strong className="text-amber-200">{hoveredProductBar.group.materialLabel}</strong>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-slate-300">Số lệnh / Tỷ lệ lỗi:</span>
                <strong className="text-white">
                  {hoveredProductBar.group.taskCount} lệnh ·{' '}
                  {formatPct(hoveredProductBar.group.defectRatePct)}
                </strong>
              </div>
            </div>
          </div>
        </FloatingChartTooltip>
      )}

      {/* Tooltip biểu đồ xu hướng ngày */}
      {hoveredDailyBar && (
        <FloatingChartTooltip
          anchor={hoveredDailyBar.anchor}
          tooltipKey={hoveredDailyBar.point.date}
          onDismiss={dismissTooltips}
        >
          <div className="space-y-1 text-xs min-w-[180px] tabular-nums">
            <div className="font-extrabold text-white">
              Ngày {formatDisplayDate(hoveredDailyBar.point.date)}
            </div>
            <div className="pt-1 border-t border-white/15 space-y-0.5">
              <div className="flex justify-between gap-4">
                <span className="text-slate-300">Tổng NG:</span>
                <strong className="text-rose-300">{formatQty(hoveredDailyBar.point.wastes)}</strong>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-sky-300">Thành phẩm:</span>
                <strong>{formatQty(hoveredDailyBar.point.finalWastes)}</strong>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-amber-300">Bán thành phẩm:</span>
                <strong>{formatQty(hoveredDailyBar.point.semiWastes)}</strong>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-slate-300">Số lệnh / Số mã:</span>
                <strong>
                  {hoveredDailyBar.point.taskCount} lệnh · {hoveredDailyBar.point.productCount} mã
                </strong>
              </div>
            </div>
          </div>
        </FloatingChartTooltip>
      )}

      {/* Modal chi tiết các lệnh SX đã cộng dồn cho 1 Mã công đoạn cố định */}
      {selectedGroup && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-sm flex items-center justify-center p-2.5 sm:p-5"
          onClick={() => setSelectedGroup(null)}
        >
          <div
            className="w-full max-w-5xl max-h-[92dvh] sm:max-h-[88vh] rounded-2xl sm:rounded-3xl bg-white shadow-2xl border border-slate-200 flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-4 bg-gradient-to-r from-[#0e2d3d] to-[#164b63] text-white flex items-start justify-between gap-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-rose-500/25 border border-rose-300/40 text-rose-100 text-[11px] font-bold">
                    <Pin className="w-3 h-3" />
                    Mã công đoạn
                  </span>
                  <span className="inline-flex px-2.5 py-0.5 rounded-full bg-white/15 text-sky-100 text-[11px] font-bold">
                    {selectedGroup.materialLabel}
                  </span>
                </div>
                <h3 className="text-lg sm:text-xl font-black font-mono mt-1.5 break-all">
                  {selectedGroup.productNumber}
                </h3>
                {selectedGroup.productName &&
                  selectedGroup.productName !== selectedGroup.productNumber && (
                    <p className="text-xs text-sky-100/85 mt-0.5">{selectedGroup.productName}</p>
                  )}
              </div>
              <button
                type="button"
                aria-label="Đóng chi tiết"
                onClick={() => setSelectedGroup(null)}
                className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white transition cursor-pointer shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Thanh tóm tắt trong Modal */}
            <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div>
                <div className="text-slate-500 font-semibold">Tổng NG cộng dồn</div>
                <div className="text-lg font-black text-rose-600 tabular-nums">
                  {formatQty(selectedGroup.totalWastes)} {selectedGroup.unit}
                </div>
              </div>
              <div>
                <div className="text-slate-500 font-semibold">Bộ phận</div>
                <div className="font-extrabold text-slate-900 mt-0.5">
                  {selectedGroup.divisions.map((d) => d.name).join(', ')}
                </div>
              </div>
              <div>
                <div className="text-slate-500 font-semibold">Line</div>
                <div className="font-extrabold text-teal-800 mt-0.5">
                  {selectedGroup.productionLines.map((l) => l.name).join(', ')}
                </div>
              </div>
              <div>
                <div className="text-slate-500 font-semibold">Số lệnh · Tỷ lệ lỗi</div>
                <div className="font-extrabold text-slate-900 mt-0.5 tabular-nums">
                  {selectedGroup.taskCount} lệnh · {formatPct(selectedGroup.defectRatePct)}
                </div>
              </div>
            </div>

            {/* Danh sách lệnh SX cấu thành tổng Wastes */}
            <div className="flex-1 overflow-auto chart-scrollbar p-3 sm:p-4">
              <table className="w-full text-xs border-collapse min-w-[780px]">
                <thead>
                  <tr className="bg-[#d6e1ee] text-slate-700 uppercase text-[11px] border-b border-slate-300">
                    <th className="py-2.5 px-3 text-left font-bold">Số lệnh SX</th>
                    <th className="py-2.5 px-3 text-left font-bold">Bộ phận</th>
                    <th className="py-2.5 px-3 text-left font-bold">Line / Máy</th>
                    <th className="py-2.5 px-3 text-left font-bold">Công đoạn</th>
                    <th className="py-2.5 px-3 text-center font-bold">Bắt đầu</th>
                    <th className="py-2.5 px-3 text-center font-bold">Kết thúc</th>
                    <th className="py-2.5 px-3 text-right font-extrabold text-rose-700">NG</th>
                    <th className="py-2.5 px-3 text-right font-bold">Used (OK)</th>
                    <th className="py-2.5 px-3 text-right font-bold">Kế hoạch</th>
                    <th className="py-2.5 px-3 text-center font-bold">Trạng thái</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/80">
                  {selectedGroup.tasks.map((t, i) => (
                    <tr
                      key={t.id || `${t.orderNumber}-${i}`}
                      className={`${i % 2 === 0 ? 'bg-white' : 'bg-[#e4ecf5]'} hover:bg-[#d4ebfc] transition-colors`}
                    >
                      <td className="py-2.5 px-3 font-mono font-bold text-slate-900 whitespace-nowrap">
                        {t.orderNumber || '—'}
                      </td>
                      <td className="py-2.5 px-3 font-semibold text-sky-800 whitespace-nowrap">
                        {t.division || '—'}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span className="font-semibold text-teal-800">
                          {getTaskEffectiveLine(t) || '—'}
                        </span>
                        {t.workstation && t.workstation !== t.productionLine && (
                          <span className="text-[10px] text-slate-500 ml-1">({t.workstation})</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-slate-700">{t.name || '—'}</td>
                      <td className="py-2.5 px-3 text-center tabular-nums text-slate-600 whitespace-nowrap">
                        {formatDisplayDate(t.start)}
                      </td>
                      <td className="py-2.5 px-3 text-center tabular-nums text-slate-600 whitespace-nowrap">
                        {formatDisplayDate(t.finish)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-black text-rose-600 tabular-nums whitespace-nowrap">
                        {formatQty(t.wastes)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-700 tabular-nums whitespace-nowrap">
                        {formatQty(t.usedQuantity)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-500 tabular-nums whitespace-nowrap">
                        {formatQty(t.plannedQuantity)}
                      </td>
                      <td className="py-2.5 px-3 text-center whitespace-nowrap">
                        <span
                          className={`inline-flex px-2 py-0.5 rounded-full border text-[10px] font-bold ${getStateBadgeClass(
                            t.state
                          )}`}
                        >
                          {formatMesTaskStateLabel(t.state)}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="px-5 py-3 border-t border-slate-200 bg-slate-50 flex items-center justify-between">
              <button
                type="button"
                onClick={() => {
                  setFilters((prev) => ({
                    ...prev,
                    productNumber: selectedGroup.productNumber,
                  }));
                  setSelectedGroup(null);
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold transition cursor-pointer"
              >
                <Pin className="w-3.5 h-3.5" />
                Lọc theo mã này
              </button>
              <button
                type="button"
                onClick={() => setSelectedGroup(null)}
                className="px-4 py-2 rounded-xl bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-xs font-bold transition cursor-pointer"
              >
                Đóng
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Popup Thông báo chất lượng sản phẩm khi bấm vào mã công đoạn đã có TBCL */}
      {selectedQualityNotice && (
        <QualityNoticeDetailModal
          notice={selectedQualityNotice}
          allNotices={allQualityNotices}
          onSelectNotice={setSelectedQualityNotice}
          totalUsed={factoryUsedDenominator}
          onClose={() => setSelectedQualityNotice(null)}
        />
      )}
    </div>
  );
}
