import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BarChart3,
  Building2,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Database,
  ExternalLink,
  Layers,
  PackageX,
  Pencil,
  RefreshCw,
  Target,
  TrendingUp,
  Truck,
  Users,
} from 'lucide-react';
import {
  buildDepartmentRouteUrl,
  ROUTE_MAP,
  slugifyDepartmentName,
} from '../config/routes';
import { QUALITY_NOTICE_MAP, QUALITY_NOTICE_TYPES } from '../constants/qcDefinitions';
import {
  buildDepartmentPpmMetrics,
  buildMesDivisionDirectory,
  buildNoticeDailyTrend,
  buildTopNgItems,
  calculatePpm,
  computeQualityNoticeSummary,
  filterNoticesForDepartment,
  type MesDivisionDirectory,
} from '../services/qualityNoticeMapper';
import type {
  DepartmentFieldMode,
  DepartmentPpmDenominatorMode,
  DepartmentPpmMetric,
  MesOperationalTask,
  NoticeDepartmentMatchSource,
  QualityNotice,
  QualityNoticeTypeCode,
} from '../types/qc';
import { FloatingChartTooltip, type TooltipAnchor } from './FloatingChartTooltip';
import { HoverScrollArea } from './HoverScrollArea';
import { PpmRadialGauge } from './PpmRadialGauge';

export interface ActiveDepartmentSnapshot {
  department: string;
  slug: string;
  notices: QualityNotice[];
  effectiveRemaining: number;
  ppm: number | null;
}

interface DepartmentPpmDashboardProps {
  activeDepartmentSlug: string;
  onSelectDepartmentSlug: (slug: string) => void;
  notices: QualityNotice[];
  noticesBeforeTypeFilter: QualityNotice[];
  activeNoticeType: QualityNoticeTypeCode | 'ALL';
  onSelectNoticeType: (code: QualityNoticeTypeCode | 'ALL') => void;
  mesTasks: MesOperationalTask[];
  allMesTasks?: MesOperationalTask[];
  periodMesDirectory?: MesDivisionDirectory;
  allMesDirectory?: MesDivisionDirectory;
  dateBounds?: { from: string; to: string };
  totalFactoryRemaining: number;
  ppmTarget: number;
  onChangePpmTarget: (next: number) => void;
  onRefreshMes: () => void;
  mesLoading: boolean;
  onSelectNotice: (notice: QualityNotice) => void;
  onMetricsChange?: (metrics: DepartmentPpmMetric[]) => void;
  onActiveDepartmentSnapshotChange?: (snap: ActiveDepartmentSnapshot | null) => void;
}

const DEPT_FIELD_OPTIONS: Array<{ id: DepartmentFieldMode; label: string; hint: string }> = [
  {
    id: 'auto',
    label: 'Tự động',
    hint: 'PB giải quyết → PB tiếp nhận → Liên kết Lệnh SX / Mã SP → PB thông báo',
  },
  { id: 'resolveDept', label: 'PB giải quyết', hint: 'Chỉ lấy cột Phòng ban giải quyết trên @GNSPL' },
  { id: 'receiveDept', label: 'PB tiếp nhận', hint: 'Chỉ lấy cột Phòng ban tiếp nhận trên @GNSPL' },
  { id: 'reportDept', label: 'PB thông báo', hint: 'Chỉ lấy cột Phòng ban thông báo trên @GNSPL' },
];

const MATCH_SOURCE_LABELS: Record<NoticeDepartmentMatchSource, { label: string; badgeClass: string }> = {
  'sap-resolve': { label: 'PB giải quyết', badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  'sap-receive': { label: 'PB tiếp nhận', badgeClass: 'bg-teal-50 text-teal-700 border-teal-200' },
  'sap-extra': { label: 'Bảng con', badgeClass: 'bg-sky-50 text-sky-700 border-sky-200' },
  'mes-order': { label: 'Lệnh SX', badgeClass: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  'mes-product': { label: 'Mã SP', badgeClass: 'bg-violet-50 text-violet-700 border-violet-200' },
  'sap-report': { label: 'PB thông báo', badgeClass: 'bg-slate-100 text-slate-600 border-slate-200' },
  unassigned: { label: 'Chưa gắn', badgeClass: 'bg-slate-100 text-slate-500 border-slate-200' },
};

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

export function DepartmentPpmDashboard({
  activeDepartmentSlug,
  onSelectDepartmentSlug,
  notices,
  noticesBeforeTypeFilter,
  activeNoticeType,
  onSelectNoticeType,
  mesTasks,
  allMesTasks,
  periodMesDirectory,
  allMesDirectory,
  dateBounds,
  totalFactoryRemaining,
  ppmTarget,
  onChangePpmTarget,
  onRefreshMes,
  mesLoading,
  onSelectNotice,
  onMetricsChange,
  onActiveDepartmentSnapshotChange,
}: DepartmentPpmDashboardProps) {
  const [fieldMode, setFieldMode] = useState<DepartmentFieldMode>('auto');
  const [denominatorMode, setDenominatorMode] = useState<DepartmentPpmDenominatorMode>('division');
  const [editingTarget, setEditingTarget] = useState(false);
  const [targetDraft, setTargetDraft] = useState(String(ppmTarget));
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [rightChartTab, setRightChartTab] = useState<'pareto' | 'lines'>('pareto');
  const [hoveredTrend, setHoveredTrend] = useState<{
    point: ReturnType<typeof buildNoticeDailyTrend>[number];
    anchor: TooltipAnchor;
  } | null>(null);
  const dismissTrendTooltip = useCallback(() => setHoveredTrend(null), []);

  const mesDirectory = useMemo(
    () =>
      allMesDirectory ||
      buildMesDivisionDirectory(allMesTasks && allMesTasks.length > 0 ? allMesTasks : mesTasks, false),
    [allMesDirectory, allMesTasks, mesTasks]
  );

  const metrics = useMemo(
    () =>
      buildDepartmentPpmMetrics(notices, mesTasks, totalFactoryRemaining, {
        fieldMode,
        denominatorMode,
        targetPpm: ppmTarget,
        includeZeroNgMesDivisions: true,
        lookupTasks: allMesTasks,
        periodDirectory: periodMesDirectory,
        lookupDirectory: mesDirectory,
      }),
    [
      notices,
      mesTasks,
      allMesTasks,
      periodMesDirectory,
      mesDirectory,
      totalFactoryRemaining,
      fieldMode,
      denominatorMode,
      ppmTarget,
    ]
  );

  useEffect(() => {
    onMetricsChange?.(metrics);
  }, [metrics, onMetricsChange]);

  const normalizedActiveSlug = useMemo(
    () => slugifyDepartmentName(activeDepartmentSlug),
    [activeDepartmentSlug]
  );

  const activeMetric = useMemo(() => {
    if (!normalizedActiveSlug) return null;
    return metrics.find((m) => m.slug === normalizedActiveSlug) || null;
  }, [metrics, normalizedActiveSlug]);

  // Phiếu của riêng bộ phận đang mở (sau lọc loại & trước lọc loại để tính 3 thẻ 1-KH / 2-NCC / 3-Nội bộ)
  const activeDeptMatchedRows = useMemo(() => {
    if (!normalizedActiveSlug) return [];
    return filterNoticesForDepartment(notices, normalizedActiveSlug, fieldMode, mesDirectory).sort(
      (a, b) =>
        b.notice.ngQuantity - a.notice.ngQuantity ||
        (b.notice.issueDate || '').localeCompare(a.notice.issueDate || '')
    );
  }, [notices, normalizedActiveSlug, fieldMode, mesDirectory]);

  const activeDeptNotices = useMemo(
    () => activeDeptMatchedRows.map((x) => x.notice),
    [activeDeptMatchedRows]
  );

  const activeDeptTypeBaseNotices = useMemo(() => {
    if (!normalizedActiveSlug) return [];
    return filterNoticesForDepartment(
      noticesBeforeTypeFilter,
      normalizedActiveSlug,
      fieldMode,
      mesDirectory
    ).map((x) => x.notice);
  }, [noticesBeforeTypeFilter, normalizedActiveSlug, fieldMode, mesDirectory]);

  // Tự chuyển tab phải sang 'lines' nếu bộ phận đang 0 NG nhưng có Line SX trên MES
  useEffect(() => {
    setHoveredTrend(null);
    if (!activeMetric) return;
    if (activeMetric.ngQuantity === 0 && activeMetric.topProductionLines.length > 0) {
      setRightChartTab('lines');
    } else {
      setRightChartTab('pareto');
    }
  }, [activeMetric?.slug, activeMetric?.ngQuantity, activeMetric?.topProductionLines.length]);

  // Báo lên App để nút Xuất CSV xuất đúng dữ liệu của bộ phận đang xem
  useEffect(() => {
    if (!onActiveDepartmentSnapshotChange) return;
    if (!activeMetric) {
      onActiveDepartmentSnapshotChange(null);
      return;
    }
    onActiveDepartmentSnapshotChange({
      department: activeMetric.department,
      slug: activeMetric.slug,
      notices: activeDeptNotices,
      effectiveRemaining: activeMetric.effectiveUsedQuantity,
      ppm: activeMetric.ppm,
    });
  }, [activeMetric, activeDeptNotices, onActiveDepartmentSnapshotChange]);

  const totalNg = useMemo(() => notices.reduce((s, n) => s + n.ngQuantity, 0), [notices]);
  const factoryPpm = useMemo(
    () => calculatePpm(totalNg, totalFactoryRemaining),
    [totalNg, totalFactoryRemaining]
  );
  const withinCount = useMemo(
    () => metrics.filter((m) => m.isWithinTarget === true).length,
    [metrics]
  );
  const exceedList = useMemo(
    () => metrics.filter((m) => m.isWithinTarget === false),
    [metrics]
  );
  const matchedDivisionCount = useMemo(
    () => metrics.filter((m) => m.hasMesDivision).length,
    [metrics]
  );

  const chartMaxPpm = useMemo(() => {
    const maxDeptPpm = metrics.reduce((mx, m) => Math.max(mx, m.ppm ?? 0), 0);
    return Math.max(ppmTarget * 1.4, maxDeptPpm * 1.12, 260);
  }, [metrics, ppmTarget]);
  const targetLinePct = Math.min(92, (ppmTarget / chartMaxPpm) * 100);

  const handleOpenDepartmentLink = (e: React.MouseEvent<HTMLAnchorElement>, slug: string) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    onSelectDepartmentSlug(slug);
  };

  const handleCopyDepartmentUrl = async () => {
    if (typeof window === 'undefined' || !normalizedActiveSlug) return;
    const fullUrl = `${window.location.origin}${buildDepartmentRouteUrl(normalizedActiveSlug)}`;
    try {
      await navigator.clipboard.writeText(fullUrl);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 2000);
    } catch {
      // ignore clipboard blocked
    }
  };

  // =========================================================================
  // CHẾ ĐỘ 1: DASHBOARD RIÊNG TỪNG BỘ PHẬN (VD: /bo-phan/han, /bo-phan/sxckcnc)
  // =========================================================================
  if (normalizedActiveSlug) {
    const deptRemaining = activeMetric?.effectiveUsedQuantity ?? 0;
    const deptSummary = computeQualityNoticeSummary(activeDeptNotices, deptRemaining, ppmTarget);
    const deptTypeCountsSummary = computeQualityNoticeSummary(
      activeDeptTypeBaseNotices,
      deptRemaining,
      ppmTarget
    );
    const deptDailyTrend = buildNoticeDailyTrend(
      activeDeptNotices,
      deptRemaining,
      0,
      dateBounds,
      false
    );
    const deptMaxDailyNg = Math.max(1, ...deptDailyTrend.map((d) => d.ngQuantity));
    const deptTopItems = buildTopNgItems(activeDeptNotices, deptRemaining, 8);
    const deptScrapPpm = null;
    const deptNgSharePct = totalNg > 0 ? (deptSummary.totalNgQuantity / totalNg) * 100 : 0;

    return (
      <div className="space-y-4">
        {/* 1. Banner định danh Bộ phận + Thanh chuyển nhanh giữa các Dashboard Bộ phận */}
        <section className="rounded-2xl bg-gradient-to-br from-[#0b2736] via-[#10384b] to-[#0a2230] border border-sky-300/30 p-4 sm:p-5 text-white shadow-xl space-y-3.5">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex items-start sm:items-center gap-3 min-w-0">
              <a
                href={ROUTE_MAP['notices-departments'].path}
                onClick={(e) => handleOpenDepartmentLink(e, '')}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 text-sky-100 text-xs font-bold transition shrink-0 no-underline"
                title="Quay lại danh sách tổng hợp tất cả các bộ phận"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                Tất cả bộ phận
              </a>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-lg sm:text-xl font-black tracking-tight text-white truncate">
                    Dashboard Bộ phận: {activeMetric?.department || activeDepartmentSlug.toUpperCase()}
                  </h2>
                  {activeMetric?.hasMesDivision && (
                    <span className="px-2 py-0.5 rounded-full bg-sky-400/20 border border-sky-300/40 text-sky-200 text-[10px] font-extrabold uppercase tracking-wide">
                      Division
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleCopyDepartmentUrl}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 text-xs font-bold text-white transition cursor-pointer"
                title="Sao chép đường dẫn riêng của bộ phận này để mở trên TV xưởng"
              >
                {copiedUrl ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-300" />
                    <span className="text-emerald-300">Đã chép link</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5 text-sky-300" />
                    <span>Chép link TV</span>
                  </>
                )}
              </button>

              <div className="inline-flex items-center rounded-xl bg-black/25 p-1 border border-white/10">
                <button
                  type="button"
                  onClick={() => setDenominatorMode('division')}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition cursor-pointer ${
                    denominatorMode === 'division'
                      ? 'bg-sky-500 text-white shadow-sm'
                      : 'text-sky-200/80 hover:text-white'
                  }`}
                  title="Chia cho Used quantity riêng của bộ phận này"
                >
                  Theo bộ phận
                </button>
                <button
                  type="button"
                  onClick={() => setDenominatorMode('factory')}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition cursor-pointer ${
                    denominatorMode === 'factory'
                      ? 'bg-sky-500 text-white shadow-sm'
                      : 'text-sky-200/80 hover:text-white'
                  }`}
                  title="Tính tỷ trọng PPM bộ phận trên tổng Used quantity toàn nhà máy"
                >
                  Trên tổng nhà máy
                </button>
              </div>
            </div>
          </div>

          {/* Dải pill chuyển nhanh giữa tất cả các Dashboard Bộ phận */}
          {metrics.length > 0 && (
            <div className="pt-3 border-t border-white/10 flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-bold uppercase tracking-wider text-sky-200/65 mr-1">
                Chuyển nhanh bộ phận:
              </span>
              {metrics.map((m) => {
                const isCurrent = m.slug === normalizedActiveSlug;
                const dotColor =
                  m.isWithinTarget === null
                    ? 'bg-slate-400'
                    : m.isWithinTarget
                      ? 'bg-emerald-400'
                      : 'bg-rose-400';
                return (
                  <a
                    key={m.slug}
                    href={buildDepartmentRouteUrl(m.slug)}
                    onClick={(e) => handleOpenDepartmentLink(e, m.slug)}
                    title={`Mở Dashboard Bộ phận ${m.department} (Ctrl+Click mở tab riêng)`}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition no-underline ${
                      isCurrent
                        ? 'bg-white text-slate-900 border-white shadow-md'
                        : 'bg-white/8 text-sky-100 border-white/15 hover:bg-white/18 hover:text-white'
                    }`}
                  >
                    <span className={`w-2 h-2 rounded-full ${dotColor}`} />
                    <span>{m.department}</span>
                    <span
                      className={`text-[10px] font-extrabold px-1.5 py-0.5 rounded-md tabular-nums ${
                        isCurrent
                          ? m.isWithinTarget === false
                            ? 'bg-rose-100 text-rose-700'
                            : 'bg-emerald-100 text-emerald-700'
                          : 'bg-black/25 text-sky-100'
                      }`}
                    >
                      {formatPpm(m.ppm)}
                    </span>
                  </a>
                );
              })}
            </div>
          )}
        </section>

        {/* Nếu slug URL chưa khớp bộ phận nào trong dữ liệu đang tải */}
        {!activeMetric ? (
          <section className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 p-8 text-center shadow-lg space-y-4">
            <div className="inline-flex w-12 h-12 rounded-2xl bg-amber-50 border border-amber-200 text-amber-600 items-center justify-center mx-auto">
              <Building2 className="w-6 h-6" />
            </div>
            <div>
              <h3 className="text-base font-extrabold text-slate-900">
                Chưa tìm thấy dữ liệu cho bộ phận “{activeDepartmentSlug}”
              </h3>
              <p className="text-xs text-slate-500 mt-1">
                {mesLoading
                  ? 'Đang đồng bộ danh sách bộ phận và phiếu chất lượng...'
                  : 'Có thể bộ phận này chưa có lệnh sản xuất hoặc chưa phát sinh thông báo trong kỳ lọc hiện tại.'}
              </p>
            </div>
            {metrics.length > 0 && (
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {metrics.map((m) => (
                  <a
                    key={m.slug}
                    href={buildDepartmentRouteUrl(m.slug)}
                    onClick={(e) => handleOpenDepartmentLink(e, m.slug)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-50 hover:bg-sky-100 border border-sky-200 text-sky-800 text-xs font-bold no-underline transition"
                  >
                    Mở Dashboard {m.department}
                    <ArrowRight className="w-3.5 h-3.5" />
                  </a>
                ))}
              </div>
            )}
          </section>
        ) : (
          <>
            {/* 2. HERO ĐỒNG HỒ PPM BỘ PHẬN + 3 THẺ KPI CHÍNH */}
            <section className="grid grid-cols-1 xl:grid-cols-12 gap-4">
              {/* Đồng hồ PPM bán nguyệt của riêng Bộ phận (5 cols) */}
              <div className="xl:col-span-5 rounded-2xl bg-gradient-to-br from-[#0b2736] via-[#0e394b] to-[#081d29] border border-sky-300/30 p-5 text-white shadow-xl flex flex-col justify-between">
                <div className="flex items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-sky-300">
                    <Target className="w-4 h-4" />
                    Tỷ lệ NG · {activeMetric.department}
                  </div>

                  {deptSummary.ppm === null ? (
                    <button
                      type="button"
                      onClick={onRefreshMes}
                      disabled={mesLoading}
                      className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-amber-400/20 border border-amber-300/45 text-amber-200 text-xs font-bold hover:bg-amber-400/30 transition cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${mesLoading ? 'animate-spin' : ''}`} />
                      {mesLoading ? 'Đang tải...' : 'Tải dữ liệu'}
                    </button>
                  ) : deptSummary.isWithinTarget ? (
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/20 border border-emerald-400/45 text-emerald-200 text-xs font-extrabold">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                      ĐẠT MỤC TIÊU (≤ {ppmTarget})
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-rose-500/25 border border-rose-400/50 text-rose-200 text-xs font-extrabold">
                      <AlertTriangle className="w-3.5 h-3.5 text-rose-400" />
                      VƯỢT NGƯỠNG ({formatPpm(deptSummary.deltaFromTarget)})
                    </span>
                  )}
                </div>

                <div className="my-2">
                  <PpmRadialGauge
                    ppm={deptSummary.ppm}
                    target={ppmTarget}
                    isWithinTarget={deptSummary.isWithinTarget}
                  />
                </div>

                <div className="mt-2 pt-3 border-t border-white/10 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="text-sky-200/85 tabular-nums font-mono text-[11px]">
                    <strong className="text-rose-300">{formatQty(deptSummary.totalNgQuantity)}</strong>{' '}
                    ÷
                    <strong className="text-sky-300">
                      {deptRemaining > 0 ? formatQty(deptRemaining) : '?'}
                    </strong>{' '}
                    × 10⁶
                    <span className="text-sky-300/75 ml-1">
                      ({activeMetric.usedDivisionDenominator ? activeMetric.matchedMesDivision : 'Nhà máy'})
                    </span>
                  </span>

                  {editingTarget ? (
                    <div className="inline-flex items-center gap-1">
                      <input
                        type="number"
                        min={1}
                        value={targetDraft}
                        onChange={(e) => setTargetDraft(e.target.value)}
                        className="w-16 px-1.5 py-0.5 rounded bg-slate-900 border border-sky-400/50 text-white text-xs font-bold"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const n = Number(targetDraft);
                          if (Number.isFinite(n) && n > 0) onChangePpmTarget(n);
                          setEditingTarget(false);
                        }}
                        className="px-2 py-0.5 rounded bg-emerald-500 text-slate-950 font-bold text-[11px] cursor-pointer"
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
                      className="inline-flex items-center gap-1 text-amber-300 hover:text-amber-200 text-[11px] font-semibold cursor-pointer"
                    >
                      <Pencil className="w-3 h-3" />
                      Đổi Target ({ppmTarget})
                    </button>
                  )}
                </div>
              </div>

              {/* 3 Thẻ KPI phụ của riêng Bộ phận (7 cols) */}
              <div className="xl:col-span-7 grid grid-cols-1 md:grid-cols-3 gap-4">
                {/* Card 1: Tổng NG của bộ phận */}
                <div className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 p-5 shadow-lg flex flex-col justify-between relative overflow-hidden">
                  <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-rose-500 to-pink-500" />
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                        SL NG · {activeMetric.department}
                      </p>
                      <p className="text-3xl sm:text-4xl font-black text-rose-600 tabular-nums mt-2">
                        {formatQty(deptSummary.totalNgQuantity)}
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
                        {deptSummary.totalNotices.toLocaleString('vi-VN')} phiếu
                      </strong>
                    </div>
                    <div className="flex justify-between tabular-nums">
                      <span>Tỷ trọng toàn nhà máy</span>
                      <strong className="text-slate-900">{deptNgSharePct.toFixed(1)}%</strong>
                    </div>
                  </div>
                </div>

                {/* Card 2: Tổng sản lượng riêng bộ phận */}
                <div className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 p-5 shadow-lg flex flex-col justify-between relative overflow-hidden">
                  <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-sky-600 to-cyan-400" />
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                        Tổng sản lượng
                      </p>
                      <p className="flex items-baseline gap-2 text-3xl sm:text-4xl font-black text-sky-700 tabular-nums mt-2">
                        <span>{deptRemaining > 0 ? formatQty(deptRemaining) : '0'}</span>
                        <span className="text-sm sm:text-base font-bold">PCS</span>
                      </p>
                    </div>
                    <div className="w-10 h-10 rounded-xl bg-sky-50 border border-sky-100 text-sky-700 flex items-center justify-center shrink-0">
                      <Database className="w-5 h-5" />
                    </div>
                  </div>
                </div>

                {/* Card 3: PPM hàng hủy riêng của bộ phận */}
                <div className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 p-5 shadow-lg flex flex-col justify-between relative overflow-hidden">
                  <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-amber-500 to-orange-400" />
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                        PPM hàng hủy · {activeMetric?.department || 'Bộ phận'}
                      </p>
                      <p className={`text-3xl sm:text-4xl font-black tabular-nums mt-2 ${deptScrapPpm === null ? 'text-slate-400' : 'text-amber-600'}`}>
                        {deptScrapPpm === null ? '—' : formatPpm(deptScrapPpm)}
                        <span className="text-base font-bold ml-1">PPM</span>
                      </p>
                      <p className="text-[11px] text-slate-500 mt-1">
                        Kho hủy chưa phân bổ theo bộ phận
                      </p>
                    </div>
                    <div className="w-10 h-10 rounded-xl border border-amber-100 bg-amber-50 text-amber-600 flex items-center justify-center shrink-0">
                      <PackageX className="w-5 h-5" />
                    </div>
                  </div>
                  <div className="mt-4 pt-3 border-t border-slate-100 text-xs text-slate-600 space-y-1.5">
                    <div className="flex justify-between tabular-nums">
                      <span>Số lượng hủy</span>
                      <strong className="text-slate-900">
                        Chưa phân bổ
                      </strong>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            {/* 3. CƠ CẤU 3 LOẠI THÔNG BÁO CỦA RIÊNG BỘ PHẬN */}
            <section className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
              {QUALITY_NOTICE_TYPES.map((nt) => {
                const TypeIcon = getNoticeTypeIcon(nt.code);
                const count = deptTypeCountsSummary.byTypeCount[nt.code];
                const ng = deptTypeCountsSummary.byTypeNg[nt.code];
                const sharePct =
                  deptTypeCountsSummary.totalNgQuantity > 0
                    ? (ng / deptTypeCountsSummary.totalNgQuantity) * 100
                    : 0;
                const typePpm = calculatePpm(ng, deptRemaining);
                const active = activeNoticeType === nt.code;

                return (
                  <button
                    key={nt.code}
                    type="button"
                    onClick={() => onSelectNoticeType(active ? 'ALL' : nt.code)}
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
                      <span>Chiếm {sharePct.toFixed(1)}% NG của {activeMetric.department}</span>
                      <span className="text-sky-700 font-semibold">
                        {active ? 'Đang lọc · Bỏ lọc' : 'Lọc loại này →'}
                      </span>
                    </div>
                  </button>
                );
              })}
            </section>

            {/* 4. BIỂU ĐỒ XU HƯỚNG NG & PPM THEO NGÀY + TOP PARETO / LINE SX MES */}
            <section className="grid grid-cols-1 xl:grid-cols-12 gap-4">
              {/* Trái (7 cols): Xu hướng NG & PPM theo ngày của bộ phận */}
              <div className="xl:col-span-7 rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 shadow-lg p-5 flex flex-col">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                  <div className="flex items-center gap-2.5">
                    <div className="w-9 h-9 rounded-xl bg-rose-50 border border-rose-100 text-rose-600 flex items-center justify-center">
                      <TrendingUp className="w-4 h-4" />
                    </div>
                    <div>
                      <h3 className="text-sm font-bold text-slate-900">
                        Xu hướng NG & PPM theo ngày · {activeMetric.department}
                      </h3>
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

                {deptDailyTrend.length === 0 ? (
                  <div className="flex-1 min-h-[220px] flex flex-col items-center justify-center text-center gap-1.5 text-slate-400">
                    <CheckCircle2 className="w-8 h-8 text-emerald-400" />
                    <div className="text-sm font-bold text-emerald-700">
                      Không phát sinh lỗi NG trong kỳ lọc (0 PPM)
                    </div>
                    <div className="text-xs text-slate-400">
                      Bộ phận {activeMetric.department} đang đạt mục tiêu ≤ {ppmTarget} PPM
                    </div>
                  </div>
                ) : (
                  <HoverScrollArea
                    contentKey={deptDailyTrend.length}
                    onScroll={dismissTrendTooltip}
                    onMouseLeave={dismissTrendTooltip}
                  >
                    <div
                      className="relative flex items-end gap-1.5 min-h-[218px] pt-3 px-2"
                      style={{ minWidth: `${Math.max(420, deptDailyTrend.length * 36)}px` }}
                    >
                      <div className="pointer-events-none absolute inset-x-2 top-5 bottom-7 flex flex-col justify-between">
                        {[0, 1, 2, 3].map((i) => (
                          <div key={i} className="w-full border-t border-dashed border-slate-200/80" />
                        ))}
                      </div>

                      {deptDailyTrend.map((pt) => {
                        const hasVal = pt.ngQuantity > 0;
                        const barHeightPct = hasVal
                          ? Math.max(8, (pt.ngQuantity / deptMaxDailyNg) * 100)
                          : 0;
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
                      <div className="space-y-1 min-w-[178px]">
                        <div className="font-bold text-sky-300 pb-1 border-b border-white/10">
                          {activeMetric.department} · {formatDisplayDate(pt.date)}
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

              {/* Phải (5 cols): Tab Top sản phẩm NG & Cơ cấu Line SX trên MES */}
              <div className="xl:col-span-5 rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 shadow-lg p-5 flex flex-col">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                  <div className="flex items-center gap-2">
                    <div className="w-8 h-8 rounded-lg bg-sky-50 border border-sky-100 text-sky-700 flex items-center justify-center">
                      {rightChartTab === 'lines' ? (
                        <Cpu className="w-4 h-4" />
                      ) : (
                        <BarChart3 className="w-4 h-4" />
                      )}
                    </div>
                    <h3 className="text-sm font-bold text-slate-900">
                      {rightChartTab === 'lines'
                        ? `Line SX / Khu vực · ${activeMetric.department}`
                        : `Top sản phẩm NG · ${activeMetric.department}`}
                    </h3>
                  </div>

                  <div className="inline-flex items-center rounded-xl bg-slate-100 p-0.5 border border-slate-200 text-[11px] font-bold">
                    <button
                      type="button"
                      onClick={() => setRightChartTab('pareto')}
                      className={`px-2.5 py-1 rounded-lg transition cursor-pointer ${
                        rightChartTab === 'pareto'
                          ? 'bg-white text-slate-900 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Top SP NG ({deptTopItems.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setRightChartTab('lines')}
                      className={`px-2.5 py-1 rounded-lg transition cursor-pointer ${
                        rightChartTab === 'lines'
                          ? 'bg-white text-sky-700 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Line SX ({activeMetric.topProductionLines.length})
                    </button>
                  </div>
                </div>

                {rightChartTab === 'lines' ? (
                  activeMetric.topProductionLines.length === 0 ? (
                    <div className="flex-1 min-h-[200px] flex items-center justify-center text-sm text-slate-400">
                      Chưa có dữ liệu Line SX cho bộ phận này.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {activeMetric.topProductionLines.slice(0, 8).map((ln, idx) => {
                        const maxUsed = Math.max(
                          1,
                          activeMetric.topProductionLines[0]?.usedQuantity || 1
                        );
                        const w = ln.usedQuantity > 0 ? Math.max(6, (ln.usedQuantity / maxUsed) * 100) : 0;
                        return (
                          <div key={`${ln.line}-${idx}`} className="space-y-1">
                            <div className="flex items-center justify-between gap-2 text-xs">
                              <span className="font-bold text-slate-800 truncate flex items-center gap-1.5">
                                <span className="inline-flex items-center justify-center w-5 h-5 rounded-md bg-sky-100 text-sky-800 text-[10px] font-extrabold shrink-0">
                                  {idx + 1}
                                </span>
                                <span className="truncate">{ln.line}</span>
                              </span>
                              <span className="tabular-nums shrink-0 text-right">
                                <strong className="text-sky-700">{formatQty(ln.usedQuantity)}</strong>
                                <span className="text-slate-400 ml-1.5">({ln.taskCount} lệnh)</span>
                              </span>
                            </div>
                            <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                              <div
                                className="h-full rounded-full bg-gradient-to-r from-sky-600 to-teal-400"
                                style={{ width: `${w}%` }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )
                ) : deptTopItems.length === 0 ? (
                  <div className="flex-1 min-h-[200px] flex items-center justify-center text-sm text-slate-400">
                    Chưa có sản phẩm phát sinh NG trong kỳ lọc.
                  </div>
                ) : (
                  <div className="space-y-3">
                    {deptTopItems.map((it, idx) => {
                      const maxNg = Math.max(1, deptTopItems[0]?.ngQuantity || 1);
                      const w = Math.max(4, (it.ngQuantity / maxNg) * 100);
                      return (
                        <button
                          key={`${it.itemCode}-${idx}`}
                          type="button"
                          onClick={() => {
                            const targetCode = it.itemCode.trim().toLowerCase();
                            const matched = activeDeptMatchedRows
                              .filter(
                                ({ notice: n }) =>
                                  (n.itemCode || '(Chưa có mã SP)').trim().toLowerCase() ===
                                  targetCode
                              )
                              .sort(
                                (a, b) =>
                                  (b.notice.issueDate || '').localeCompare(
                                    a.notice.issueDate || ''
                                  ) || b.notice.ngQuantity - a.notice.ngQuantity
                              );
                            if (matched[0]) onSelectNotice(matched[0].notice);
                          }}
                          className="w-full text-left space-y-1 rounded-xl p-1.5 -mx-1.5 hover:bg-sky-50/70 transition cursor-pointer"
                          title={
                            it.count > 1
                              ? `Bấm để xem ${it.count} phiếu thông báo của mã ${it.itemCode}`
                              : `Bấm để xem chi tiết phiếu mã ${it.itemCode}`
                          }
                        >
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className={`w-5 h-5 rounded-md flex items-center justify-center text-[10px] font-extrabold shrink-0 ${
                                  idx === 0
                                    ? 'bg-rose-600 text-white'
                                    : idx === 1
                                      ? 'bg-amber-500 text-white'
                                      : 'bg-slate-100 text-slate-600'
                                }`}
                              >
                                {idx + 1}
                              </span>
                              <div className="truncate">
                                <span className="font-mono font-bold text-slate-900">
                                  {it.itemCode}
                                </span>
                                {it.itemName && (
                                  <span className="text-slate-500 ml-1.5">{it.itemName}</span>
                                )}
                                {it.count > 1 && (
                                  <span className="ml-1.5 inline-flex items-center px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-sky-100 text-sky-700">
                                    {it.count} phiếu
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="shrink-0 tabular-nums text-right">
                              <strong className="text-rose-600">{formatQty(it.ngQuantity)} NG</strong>
                              {it.ppm !== null && (
                                <span className="text-slate-500 ml-1.5">
                                  ({formatPpm(it.ppm)} PPM)
                                </span>
                              )}
                            </div>
                          </div>
                          <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                            <div
                              className="h-full rounded-full bg-gradient-to-r from-rose-500 to-amber-500"
                              style={{ width: `${w}%` }}
                            />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>

            {/* 5. BẢNG DANH SÁCH PHIẾU THÔNG BÁO CHẤT LƯỢNG CỦA RIÊNG BỘ PHẬN */}
            <section className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 shadow-lg overflow-hidden">
              <div className="px-5 py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold text-slate-900">
                    Danh sách Phiếu Thông báo Chất lượng · Bộ phận {activeMetric.department}
                  </h3>
                  <p className="text-xs text-slate-500 tabular-nums">
                    {activeDeptMatchedRows.length} phiếu · Tổng NG:{' '}
                    <strong className="text-rose-600">
                      {formatQty(deptSummary.totalNgQuantity)}
                    </strong>
                    {activeMetric.mesInferredNoticeCount > 0 && (
                      <span className="ml-2 text-indigo-600 font-semibold">
                        ({activeMetric.mesInferredNoticeCount} phiếu liên kết tự động qua Lệnh SX / Mã SP)
                      </span>
                    )}
                  </p>
                </div>

                {/* Bộ chọn nguồn ghép bộ phận dạng dropdown */}
                <select
                  aria-label="Ghép bộ phận theo"
                  value={fieldMode}
                  onChange={(e) => setFieldMode(e.target.value as DepartmentFieldMode)}
                  className={`px-3 py-1.5 rounded-xl border text-xs transition focus:outline-none focus:ring-2 cursor-pointer ${
                    fieldMode !== 'auto'
                      ? 'bg-sky-50 border-sky-300 text-sky-900 font-semibold focus:ring-sky-500/35 focus:border-sky-500'
                      : 'bg-slate-50 border-slate-200 text-slate-700 font-medium hover:border-slate-300 focus:ring-sky-500/35 focus:border-sky-500'
                  }`}
                >
                  {DEPT_FIELD_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id} title={opt.hint}>
                      Ghép bộ phận: {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              {activeDeptMatchedRows.length === 0 ? (
                <div className="p-10 text-center text-sm text-slate-400">
                  Không có phiếu thông báo chất lượng nào của bộ phận {activeMetric.department} trong kỳ lọc.
                </div>
              ) : (
                <div className="overflow-x-auto chart-scrollbar">
                  <table className="w-full text-left border-collapse text-sm">
                    <thead>
                      <tr className="bg-[#d6e1ee] border-b border-slate-300 text-xs uppercase text-slate-700">
                        <th className="py-2.5 px-4">Mã TB</th>
                        <th className="py-2.5 px-3">Loại thông báo</th>
                        <th className="py-2.5 px-3">Ngày PS</th>
                        <th className="py-2.5 px-3">Sản phẩm</th>
                        <th className="py-2.5 px-3 text-right">SL NG</th>
                        <th className="py-2.5 px-3 text-right">Đóng góp PPM</th>
                        <th className="py-2.5 px-3">Liên kết bộ phận</th>
                        <th className="py-2.5 px-4">Mô tả vấn đề</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200/90">
                      {activeDeptMatchedRows.map(({ notice: n, matchSource }, idx) => {
                        const tDef = QUALITY_NOTICE_MAP[n.noticeTypeCode];
                        const p = calculatePpm(n.ngQuantity, deptRemaining);
                        const srcBadge = MATCH_SOURCE_LABELS[matchSource];
                        return (
                          <tr
                            key={n.id}
                            onClick={() => onSelectNotice(n)}
                            className={`${idx % 2 === 0 ? 'bg-white' : 'bg-[#e4ecf5]'} hover:bg-[#d4ebfc] transition-colors cursor-pointer`}
                          >
                            <td className="py-2.5 px-4 font-mono font-bold text-slate-900 whitespace-nowrap">
                              {n.code}
                            </td>
                            <td className="py-2.5 px-3 whitespace-nowrap">
                              <span
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-bold border ${tDef.badgeClass}`}
                              >
                                {n.noticeTypeCode !== 'OTHER'
                                  ? `${n.noticeTypeCode} · ${tDef.shortName}`
                                  : 'Chưa phân loại'}
                              </span>
                            </td>
                            <td className="py-2.5 px-3 text-xs text-slate-600 tabular-nums whitespace-nowrap">
                              {formatDisplayDate(n.issueDate, n.issueDateRaw)}
                            </td>
                            <td className="py-2.5 px-3 max-w-[230px]">
                              <div className="text-xs font-mono font-bold text-slate-800 truncate">
                                {n.itemCode || '—'}
                              </div>
                              {n.itemName && (
                                <div className="text-[11px] text-slate-500 truncate">{n.itemName}</div>
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-right font-extrabold text-rose-600 tabular-nums">
                              {formatQty(n.ngQuantity)}
                            </td>
                            <td className="py-2.5 px-3 text-right text-xs font-bold text-slate-700 tabular-nums">
                              {p !== null ? `${formatPpm(p)} PPM` : '—'}
                            </td>
                            <td className="py-2.5 px-3 whitespace-nowrap">
                              <span
                                className={`inline-flex px-2 py-0.5 rounded-md text-[10px] font-bold border ${srcBadge.badgeClass}`}
                              >
                                {srcBadge.label}
                              </span>
                            </td>
                            <td className="py-2.5 px-4 text-xs text-slate-600 max-w-[280px] truncate">
                              {n.problemDesc || '—'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      </div>
    );
  }

  // =========================================================================
  // CHẾ ĐỘ 2: TRANG TỔNG HỢP & DANH MỤC DASHBOARD CÁC BỘ PHẬN (/bo-phan)
  // =========================================================================
  return (
    <div className="space-y-4">
      {/* Thanh chọn chiều phân tích Bộ phận & Chế độ mẫu số PPM */}
      <section className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 px-4 py-3.5 shadow-lg flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Building2 className="w-4 h-4 text-sky-600 shrink-0" />
          <select
            aria-label="Ghép bộ phận theo"
            value={fieldMode}
            onChange={(e) => setFieldMode(e.target.value as DepartmentFieldMode)}
            className={`px-3 py-2 rounded-xl border text-xs transition focus:outline-none focus:ring-2 cursor-pointer ${
              fieldMode !== 'auto'
                ? 'bg-sky-50 border-sky-300 text-sky-900 font-semibold focus:ring-sky-500/35 focus:border-sky-500'
                : 'bg-slate-50 border-slate-200 text-slate-700 font-medium hover:border-slate-300 focus:ring-sky-500/35 focus:border-sky-500'
            }`}
          >
            {DEPT_FIELD_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id} title={opt.hint}>
                Ghép bộ phận theo: {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center rounded-xl bg-slate-100 p-1 border border-slate-200">
            <button
              type="button"
              onClick={() => setDenominatorMode('division')}
              className={`px-2.5 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
                denominatorMode === 'division'
                  ? 'bg-white text-sky-700 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
              title={`Tỷ lệ NG bộ phận = NG ÷ tổng Used quantity các công đoạn (đã gồm NG) × 1.000.000 (${matchedDivisionCount} bộ phận được ghép)`}
            >
              Theo Division ({matchedDivisionCount})
            </button>
            <button
              type="button"
              onClick={() => setDenominatorMode('factory')}
              className={`px-2.5 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
                denominatorMode === 'factory'
                  ? 'bg-white text-sky-700 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
              title="Tỷ lệ NG bộ phận = NG bộ phận ÷ Tổng Used quantity các công đoạn toàn nhà máy (đã gồm NG) × 1.000.000"
            >
              Trên tổng nhà máy
            </button>
          </div>

          {editingTarget ? (
            <div className="inline-flex items-center gap-1 bg-slate-100 px-2 py-1 rounded-xl border border-slate-200">
              <input
                type="number"
                min={1}
                value={targetDraft}
                onChange={(e) => setTargetDraft(e.target.value)}
                className="w-16 px-1.5 py-0.5 rounded bg-white border border-slate-300 text-slate-900 text-xs font-bold"
              />
              <button
                type="button"
                onClick={() => {
                  const n = Number(targetDraft);
                  if (Number.isFinite(n) && n > 0) onChangePpmTarget(n);
                  setEditingTarget(false);
                }}
                className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[11px] font-bold cursor-pointer"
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
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-xs font-bold transition cursor-pointer"
              title="Thay đổi ngưỡng mục tiêu PPM áp dụng cho toàn bộ bộ phận"
            >
              <Target className="w-3.5 h-3.5" />
              Target: {ppmTarget} PPM
              <Pencil className="w-3 h-3 opacity-70" />
            </button>
          )}
        </div>
      </section>

      {/* 4 Thẻ KPI Tổng quan Bộ phận */}
      <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
        <div className="relative overflow-hidden rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 p-4 shadow-lg">
          <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-sky-600 to-cyan-400" />
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                Tổng Dashboard Bộ phận
              </p>
              <p className="text-3xl font-black text-slate-900 tabular-nums mt-1.5">
                {metrics.length}
              </p>
            </div>
            <div className="w-10 h-10 rounded-xl bg-sky-50 border border-sky-100 text-sky-700 flex items-center justify-center">
              <Layers className="w-5 h-5" />
            </div>
          </div>
          <p className="mt-3 text-xs text-slate-500 tabular-nums">
            <strong className="text-sky-700">{matchedDivisionCount}</strong> xưởng được ghép ·{' '}
            <strong className="text-rose-600">{formatQty(totalNg)} NG</strong>
          </p>
        </div>

        <div className="relative overflow-hidden rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 p-4 shadow-lg">
          <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-emerald-500 to-teal-400" />
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                Đạt mục tiêu (≤ {ppmTarget})
              </p>
              <p className="text-3xl font-black text-emerald-600 tabular-nums mt-1.5">
                {withinCount}
                <span className="text-sm font-bold text-slate-400 ml-1">/ {metrics.length}</span>
              </p>
            </div>
            <div className="w-10 h-10 rounded-xl bg-emerald-50 border border-emerald-100 text-emerald-600 flex items-center justify-center">
              <CheckCircle2 className="w-5 h-5" />
            </div>
          </div>
          <p className="mt-3 text-xs text-slate-500 tabular-nums">
            Tỷ lệ đạt:{' '}
            <strong className="text-emerald-700">
              {metrics.length > 0 ? `${((withinCount / metrics.length) * 100).toFixed(0)}%` : '—'}
            </strong>{' '}
            số bộ phận
          </p>
        </div>

        <div className="relative overflow-hidden rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 p-4 shadow-lg">
          <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-rose-500 to-amber-500" />
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-xs font-bold uppercase tracking-wide text-slate-500">
                Vượt ngưỡng (&gt; {ppmTarget})
              </p>
              <p
                className={`text-3xl font-black tabular-nums mt-1.5 ${
                  exceedList.length > 0 ? 'text-rose-600' : 'text-emerald-600'
                }`}
              >
                {exceedList.length}
              </p>
            </div>
            <div
              className={`w-10 h-10 rounded-xl border flex items-center justify-center ${
                exceedList.length > 0
                  ? 'bg-rose-50 border-rose-100 text-rose-600'
                  : 'bg-emerald-50 border-emerald-100 text-emerald-600'
              }`}
            >
              <AlertTriangle className="w-5 h-5" />
            </div>
          </div>
          <p className="mt-3 text-xs text-slate-500 truncate">
            {exceedList.length > 0 ? (
              <>
                Cao nhất: <strong className="text-rose-600">{exceedList[0].department}</strong> (
                {formatPpm(exceedList[0].ppm)} PPM)
              </>
            ) : (
              <span className="text-emerald-700 font-semibold">
                Tất cả bộ phận đều trong ngưỡng cho phép
              </span>
            )}
          </p>
        </div>

        <div className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-[#0b2736] via-[#0e394b] to-[#081d29] border border-sky-300/30 p-4 text-white shadow-lg">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-xs font-bold uppercase tracking-wide text-sky-300">
                PPM Toàn Nhà Máy
              </p>
              <p
                className={`text-3xl font-black tabular-nums mt-1.5 ${
                  factoryPpm === null
                    ? 'text-slate-300'
                    : factoryPpm <= ppmTarget
                      ? 'text-emerald-400'
                      : 'text-rose-400'
                }`}
              >
                {formatPpm(factoryPpm)}
                <span className="text-sm font-bold text-sky-200/80 ml-1">PPM</span>
              </p>
            </div>
            <div className="w-10 h-10 rounded-xl bg-white/10 border border-white/15 text-sky-300 flex items-center justify-center">
              <Database className="w-5 h-5" />
            </div>
          </div>
          <p className="mt-3 text-xs text-sky-200/80 tabular-nums">
            Used quantity:{' '}
            <strong className="text-white">
              {totalFactoryRemaining > 0 ? formatQty(totalFactoryRemaining) : '0'}
            </strong>
          </p>
        </div>
      </section>

      {metrics.length === 0 ? (
        <section className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 p-10 text-center text-slate-400 shadow-lg text-sm">
          Chưa có dữ liệu Division hoặc phiếu thông báo chất lượng nào trong kỳ lọc.
        </section>
      ) : (
        <>
          {/* Lưới Dashboard Riêng Từng Bộ Phận (Hàn, SXCKCNC, XLBM, ...) */}
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 px-1">
              <div>
                <h2 className="text-sm font-extrabold text-white tracking-wide">
                  Chọn Dashboard riêng theo từng Bộ phận ({metrics.length})
                </h2>
                <p className="text-xs text-sky-200/75">
                  Mỗi bộ phận có route & subdomain riêng · Nhấn để mở Dashboard chi tiết (hoặc{' '}
                  <span className="font-mono text-sky-200">Ctrl+Click</span> mở tab TV riêng cho từng xưởng)
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
              {metrics.map((m) => {
                const exceed = m.isWithinTarget === false;
                const localMax = Math.max(ppmTarget * 1.5, (m.ppm ?? 0) * 1.1, 300);
                const valPct = m.ppm === null ? 0 : Math.min(100, (m.ppm / localMax) * 100);
                const tgtPct = Math.min(92, (ppmTarget / localMax) * 100);
                const deptUrl = buildDepartmentRouteUrl(m.slug);

                return (
                  <a
                    key={m.slug}
                    href={deptUrl}
                    onClick={(e) => handleOpenDepartmentLink(e, m.slug)}
                    className={`group rounded-2xl bg-white/95 backdrop-blur-sm p-4 shadow-lg border text-left transition-all hover:-translate-y-0.5 hover:shadow-xl flex flex-col justify-between no-underline ${
                      exceed
                        ? 'border-rose-200 hover:border-rose-400'
                        : 'border-white/50 hover:border-sky-300'
                    }`}
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-base font-black text-slate-900 truncate">
                              {m.department}
                            </span>
                            {m.hasMesDivision && (
                              <span className="px-1.5 py-0.5 rounded bg-sky-50 border border-sky-200 text-sky-700 text-[10px] font-bold shrink-0">
                                SX
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-500 mt-0.5 truncate tabular-nums">
                            {m.hasMesDivision
                              ? `${m.productionLineCount} line SX · ${m.divisionTaskCount.toLocaleString('vi-VN')} tác vụ`
                              : `${m.noticeCount} phiếu thông báo`}
                          </div>
                        </div>

                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold border shrink-0 ${
                            m.isWithinTarget === null
                              ? 'bg-slate-100 text-slate-500 border-slate-200'
                              : exceed
                                ? 'bg-rose-50 text-rose-700 border-rose-200'
                                : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          }`}
                        >
                          {m.isWithinTarget === null
                            ? '—'
                            : exceed
                              ? 'VƯỢT NGƯỠNG'
                              : 'ĐẠT MỤC TIÊU'}
                        </span>
                      </div>

                      <div className="mt-3 flex items-baseline justify-between gap-2">
                        <div>
                          <span
                            className={`text-3xl font-black tabular-nums ${
                              m.ppm === null
                                ? 'text-slate-400'
                                : exceed
                                  ? 'text-rose-600'
                                  : 'text-emerald-600'
                            }`}
                          >
                            {formatPpm(m.ppm)}
                          </span>
                          <span className="text-xs font-bold text-slate-400 ml-1">PPM</span>
                        </div>
                        <div className="text-right tabular-nums">
                          <div className="text-[11px] text-slate-400">vs Target {ppmTarget}</div>
                          <div
                            className={`text-xs font-extrabold ${
                              m.deltaFromTarget === null
                                ? 'text-slate-400'
                                : m.deltaFromTarget >= 0
                                  ? 'text-emerald-700'
                                  : 'text-rose-600'
                            }`}
                          >
                            {m.deltaFromTarget === null
                              ? '—'
                              : `${formatPpm(m.deltaFromTarget)} PPM`}
                          </div>
                        </div>
                      </div>

                      {/* Thanh so sánh với vạch Target 200 */}
                      <div className="mt-3 relative h-2.5 rounded-full bg-slate-100 overflow-visible">
                        <div
                          className={`h-full rounded-full transition-all duration-500 ${
                            m.ppm === null
                              ? 'bg-slate-300'
                              : exceed
                                ? 'bg-gradient-to-r from-amber-500 to-rose-600'
                                : 'bg-gradient-to-r from-emerald-500 to-teal-400'
                          }`}
                          style={{ width: `${Math.max(m.ppm && m.ppm > 0 ? 4 : 0, valPct)}%` }}
                        />
                        <div
                          className="absolute -top-1 -bottom-1 w-0.5 bg-amber-400"
                          style={{ left: `${tgtPct}%` }}
                          title={`Target ${ppmTarget} PPM`}
                        />
                      </div>

                      {/* Thống kê nhanh NG + MES của bộ phận */}
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-1 text-[11px] text-slate-500 tabular-nums">
                        <span>
                          <strong className={m.ngQuantity > 0 ? 'text-rose-600' : 'text-slate-600'}>
                            {formatQty(m.ngQuantity)} NG
                          </strong>{' '}
                          ({m.noticeCount} phiếu)
                        </span>
                        <span>
                          Sản lượng:{' '}
                          <strong className="text-sky-700">
                            {m.effectiveUsedQuantity > 0
                              ? formatQty(m.effectiveUsedQuantity)
                              : '0'}
                          </strong>
                        </span>
                      </div>
                    </div>

                    {/* 3 loại NG + CTA mở Dashboard riêng */}
                    <div className="mt-3 pt-2.5 border-t border-slate-100 space-y-2.5">
                      <div className="grid grid-cols-3 gap-1.5 text-[11px] tabular-nums">
                        <div className="rounded-lg bg-rose-50/70 px-2 py-1">
                          <div className="text-slate-500">1·KH</div>
                          <div className={`font-bold ${m.ngType1 > 0 ? 'text-rose-600' : 'text-slate-300'}`}>
                            {formatQty(m.ngType1)}
                          </div>
                        </div>
                        <div className="rounded-lg bg-amber-50/70 px-2 py-1">
                          <div className="text-slate-500">2·NCC</div>
                          <div className={`font-bold ${m.ngType2 > 0 ? 'text-amber-700' : 'text-slate-300'}`}>
                            {formatQty(m.ngType2)}
                          </div>
                        </div>
                        <div className="rounded-lg bg-sky-50/70 px-2 py-1">
                          <div className="text-slate-500">3·Nội bộ</div>
                          <div className={`font-bold ${m.ngType3 > 0 ? 'text-sky-700' : 'text-slate-300'}`}>
                            {formatQty(m.ngType3)}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center justify-between text-xs font-extrabold text-sky-700 group-hover:text-sky-600">
                        <span>Mở Dashboard {m.department}</span>
                        <span className="inline-flex items-center gap-1 transition-transform group-hover:translate-x-0.5">
                          Chi tiết
                          <ArrowRight className="w-3.5 h-3.5" />
                        </span>
                      </div>
                    </div>
                  </a>
                );
              })}
            </div>
          </section>

          {/* Biểu đồ thanh ngang so sánh PPM tất cả Bộ phận vs Đường Target 200 PPM */}
          <section className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 shadow-lg p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-5">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-sky-50 border border-sky-100 text-sky-700 flex items-center justify-center">
                  <BarChart3 className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-sm font-bold text-slate-900">
                    So sánh PPM các Bộ phận với mục tiêu {ppmTarget} PPM
                  </h2>
                  <p className="text-xs text-slate-500">
                    Vạch vàng là mục tiêu {ppmTarget} PPM · Nhấn vào từng bộ phận để mở Dashboard riêng
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-3 text-[11px] font-semibold text-slate-600">
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-emerald-500" />
                  Đạt (≤ {ppmTarget})
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-rose-500" />
                  Vượt (&gt; {ppmTarget})
                </span>
                <span className="inline-flex items-center gap-1.5 text-amber-700">
                  <span className="w-3 h-0.5 bg-amber-400 inline-block" />
                  Target {ppmTarget} PPM
                </span>
              </div>
            </div>

            <div className="relative space-y-2.5">
              {metrics.map((m) => {
                const barPct = m.ppm === null ? 0 : Math.min(100, (m.ppm / chartMaxPpm) * 100);
                const exceed = m.isWithinTarget === false;
                const deptUrl = buildDepartmentRouteUrl(m.slug);

                return (
                  <a
                    key={m.slug}
                    href={deptUrl}
                    onClick={(e) => handleOpenDepartmentLink(e, m.slug)}
                    className="block w-full text-left rounded-xl px-3 py-2.5 transition border bg-slate-50/60 border-transparent hover:bg-sky-50/70 hover:border-sky-200 no-underline"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-4">
                      <div className="sm:w-56 shrink-0 min-w-0">
                        <div className="text-xs sm:text-sm font-extrabold text-slate-900 truncate flex items-center gap-1.5">
                          <span className="truncate">{m.department}</span>
                          <ExternalLink className="w-3 h-3 text-slate-400 shrink-0" />
                        </div>
                        <div className="text-[11px] text-slate-500 tabular-nums">
                          {m.noticeCount} phiếu ·{' '}
                          <span className={m.ngQuantity > 0 ? 'font-semibold text-rose-600' : 'text-slate-400'}>
                            {formatQty(m.ngQuantity)} NG
                          </span>
                          {m.usedDivisionDenominator && m.matchedMesDivision && (
                            <span className="ml-1.5 text-sky-700 font-semibold">
                              · Used: {formatQty(m.divisionUsedQuantity)}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex-1 relative h-7 flex items-center">
                        <div className="w-full h-4 rounded-full bg-slate-200/75 overflow-hidden relative">
                          <div
                            className={`h-full rounded-full transition-all duration-500 ${
                              m.ppm === null
                                ? 'bg-slate-300'
                                : exceed
                                  ? 'bg-gradient-to-r from-amber-500 via-rose-500 to-red-600'
                                  : 'bg-gradient-to-r from-emerald-500 to-teal-400'
                            }`}
                            style={{ width: `${Math.max(m.ppm && m.ppm > 0 ? 2.5 : 0, barPct)}%` }}
                          />
                        </div>
                        <div
                          className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-amber-400 shadow-[0_0_6px_rgba(245,158,11,0.75)]"
                          style={{ left: `${targetLinePct}%` }}
                          title={`Mục tiêu ${ppmTarget} PPM`}
                        />
                      </div>

                      <div className="sm:w-44 shrink-0 flex items-center justify-between sm:justify-end gap-2 tabular-nums">
                        <span
                          className={`text-sm sm:text-base font-black ${
                            m.ppm === null
                              ? 'text-slate-400'
                              : exceed
                                ? 'text-rose-600'
                                : 'text-emerald-600'
                          }`}
                        >
                          {formatPpm(m.ppm)}{' '}
                          <span className="text-[11px] font-semibold text-slate-400">PPM</span>
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-md text-[10px] font-extrabold border ${
                            m.isWithinTarget === null
                              ? 'bg-slate-100 text-slate-500 border-slate-200'
                              : exceed
                                ? 'bg-rose-50 text-rose-700 border-rose-200'
                                : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          }`}
                        >
                          {m.isWithinTarget === null
                            ? 'Chưa có dữ liệu'
                            : formatPpm(m.deltaFromTarget)}
                        </span>
                      </div>
                    </div>
                  </a>
                );
              })}
            </div>
          </section>

          {/* Bảng đối chiếu tổng hợp PPM tất cả Bộ phận */}
          <section className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 shadow-lg overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  Bảng đối chiếu tổng hợp PPM theo Bộ phận
                </h3>
                <p className="text-xs text-slate-500">
                  {denominatorMode === 'division'
                    ? 'Mẫu số: Tổng Used quantity các công đoạn riêng của từng Division, đã gồm NG (bộ phận chưa ghép được dùng tổng nhà máy)'
                    : 'Mẫu số: Tổng Used quantity các công đoạn toàn nhà máy, đã gồm NG'}
                </p>
              </div>
              <span className="text-xs font-semibold text-slate-500">
                Mục tiêu: <strong className="text-amber-700">{ppmTarget} PPM</strong>
              </span>
            </div>

            <div className="overflow-x-auto chart-scrollbar">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="bg-[#d6e1ee] border-b border-slate-300 text-xs uppercase tracking-wide text-slate-700">
                    <th className="py-3 px-4">Bộ phận</th>
                    <th className="py-3 px-3 text-right">Phiếu</th>
                    <th className="py-3 px-3 text-right">1 · KH</th>
                    <th className="py-3 px-3 text-right">2 · NCC</th>
                    <th className="py-3 px-3 text-right">3 · Nội bộ</th>
                    <th className="py-3 px-3 text-right">Tổng NG</th>
                    <th className="py-3 px-3 text-right">Used quantity</th>
                    <th className="py-3 px-3 text-right">PPM</th>
                    <th className="py-3 px-3 text-right">vs Target {ppmTarget}</th>
                    <th className="py-3 px-4 text-center">Dashboard riêng</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/90 tabular-nums">
                  {metrics.map((m, idx) => {
                    const exceed = m.isWithinTarget === false;
                    const deptUrl = buildDepartmentRouteUrl(m.slug);
                    return (
                      <tr
                        key={m.slug}
                        onClick={() => onSelectDepartmentSlug(m.slug)}
                        className={`${idx % 2 === 0 ? 'bg-white' : 'bg-[#e4ecf5]'} hover:bg-[#d4ebfc] transition-colors cursor-pointer`}
                      >
                        <td className="py-2.5 px-4 font-bold text-slate-900 whitespace-nowrap">
                          {m.department}
                          {m.hasMesDivision && (
                            <span className="ml-2 px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 text-[10px] font-semibold">
                              {m.productionLineCount} line
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right font-semibold text-slate-700">
                          {m.noticeCount}
                        </td>
                        <td
                          className={`py-2.5 px-3 text-right ${
                            m.ngType1 > 0 ? 'font-bold text-rose-600' : 'text-slate-400'
                          }`}
                        >
                          {formatQty(m.ngType1)}
                        </td>
                        <td
                          className={`py-2.5 px-3 text-right ${
                            m.ngType2 > 0 ? 'font-bold text-amber-700' : 'text-slate-400'
                          }`}
                        >
                          {formatQty(m.ngType2)}
                        </td>
                        <td
                          className={`py-2.5 px-3 text-right ${
                            m.ngType3 > 0 ? 'font-bold text-sky-700' : 'text-slate-400'
                          }`}
                        >
                          {formatQty(m.ngType3)}
                        </td>
                        <td
                          className={`py-2.5 px-3 text-right font-extrabold ${
                            m.ngQuantity > 0 ? 'text-rose-600' : 'text-slate-400'
                          }`}
                        >
                          {formatQty(m.ngQuantity)}
                        </td>
                        <td className="py-2.5 px-3 text-right text-xs text-slate-600">
                          {m.effectiveUsedQuantity > 0
                            ? formatQty(m.effectiveUsedQuantity)
                            : '0'}
                        </td>
                        <td
                          className={`py-2.5 px-3 text-right font-black ${
                            m.ppm === null
                              ? 'text-slate-400'
                              : exceed
                                ? 'text-rose-600'
                                : 'text-emerald-600'
                          }`}
                        >
                          {formatPpm(m.ppm)}
                        </td>
                        <td
                          className={`py-2.5 px-3 text-right text-xs font-bold ${
                            m.deltaFromTarget === null
                              ? 'text-slate-400'
                              : m.deltaFromTarget >= 0
                                ? 'text-emerald-700'
                                : 'text-rose-600'
                          }`}
                        >
                          {m.deltaFromTarget === null
                            ? '—'
                            : formatPpm(m.deltaFromTarget)}
                        </td>
                        <td className="py-2.5 px-4 text-center whitespace-nowrap">
                          <a
                            href={deptUrl}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleOpenDepartmentLink(e, m.slug);
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 border border-sky-200 text-sky-700 text-xs font-bold no-underline transition"
                          >
                            Mở
                            <ArrowRight className="w-3 h-3" />
                          </a>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="bg-[#d6e1ee] border-t-2 border-slate-300 font-extrabold text-slate-900 tabular-nums text-xs sm:text-sm">
                    <td className="py-3 px-4">Tổng toàn nhà máy</td>
                    <td className="py-3 px-3 text-right">{notices.length}</td>
                    <td className="py-3 px-3 text-right text-rose-600">
                      {formatQty(notices.filter((n) => n.noticeTypeCode === '1').reduce((s, n) => s + n.ngQuantity, 0))}
                    </td>
                    <td className="py-3 px-3 text-right text-amber-700">
                      {formatQty(notices.filter((n) => n.noticeTypeCode === '2').reduce((s, n) => s + n.ngQuantity, 0))}
                    </td>
                    <td className="py-3 px-3 text-right text-sky-700">
                      {formatQty(notices.filter((n) => n.noticeTypeCode === '3').reduce((s, n) => s + n.ngQuantity, 0))}
                    </td>
                    <td className="py-3 px-3 text-right text-rose-600">{formatQty(totalNg)}</td>
                    <td className="py-3 px-3 text-right text-xs text-slate-600">
                      {totalFactoryRemaining > 0 ? formatQty(totalFactoryRemaining) : '—'}
                    </td>
                    <td
                      className={`py-3 px-3 text-right font-black ${
                        factoryPpm !== null && factoryPpm > ppmTarget
                          ? 'text-rose-600'
                          : 'text-emerald-600'
                      }`}
                    >
                      {formatPpm(factoryPpm)}
                    </td>
                    <td
                      className={`py-3 px-3 text-right text-xs font-bold ${
                        factoryPpm === null
                          ? 'text-slate-400'
                          : factoryPpm <= ppmTarget
                            ? 'text-emerald-700'
                            : 'text-rose-600'
                      }`}
                    >
                      {factoryPpm === null
                        ? '—'
                        : formatPpm(ppmTarget - factoryPpm)}
                    </td>
                    <td className="py-3 px-4 text-center">
                      {factoryPpm !== null && (
                        <span
                          className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${
                            factoryPpm <= ppmTarget
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : 'bg-rose-50 text-rose-700 border-rose-200'
                          }`}
                        >
                          {factoryPpm <= ppmTarget ? 'Đạt mục tiêu' : 'Vượt ngưỡng'}
                        </span>
                      )}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
