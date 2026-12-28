import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Building2,
  Calendar,
  Check,
  CheckCircle2,
  Factory,
  MousePointerClick,
  Pencil,
  RefreshCw,
  RotateCcw,
  Target,
  TrendingUp,
} from 'lucide-react';
import { PpmRadialGauge } from './PpmRadialGauge';
import {
  buildMonotoneSplinePath,
  computeNiceMax,
  formatCompactAxis,
  type Point2D,
} from './StageDefectVisualCharts';
import {
  buildStageDefectMonthlyPpmSeries,
  normalizeStageDivisionTargetKey,
  UNASSIGNED_DIVISION_VALUE,
  type StageDefectMonthlyPpmPoint,
  type StageDefectPpmBreakdown,
} from '../services/stageDefectMapper';
import type {
  DashboardTargetsConfig,
  DashboardTargetsPatch,
  MesDailyRollup,
  MesOperationalTask,
  MesStageWasteTask,
} from '../types/qc';

interface StageDefectPpmSectionProps {
  breakdown: StageDefectPpmBreakdown;
  periodLabel: string;
  selectedDivisionFilter: string;
  allWasteTasks: MesStageWasteTask[];
  mesRollups?: MesDailyRollup[];
  fallbackMesTasks?: MesOperationalTask[];
  targetYear: number;
  activeMonth: number | null;
  onSelectMonth: (month: number) => void;
  mesProductionLoading: boolean;
  onRefreshMesProduction: () => void;
  onSaveTargets: (patch: DashboardTargetsPatch) => Promise<DashboardTargetsConfig>;
}

function formatPpm(ppm: number | null): string {
  if (ppm === null || !Number.isFinite(ppm)) return '—';
  if (ppm >= 1000) return Math.round(ppm).toLocaleString('vi-VN');
  return ppm.toLocaleString('vi-VN', { maximumFractionDigits: 1 });
}

function formatQty(n: number): string {
  return n.toLocaleString('vi-VN', { maximumFractionDigits: 2 });
}

interface ScopeMonthlySplineChartProps {
  year: number;
  scopeLabel: string;
  isDivision: boolean;
  points: StageDefectMonthlyPpmPoint[];
  usedAvailable: boolean;
  targetPpm: number;
  activeMonth: number | null;
  onSelectMonth: (month: number) => void;
  loading?: boolean;
}

function ScopeMonthlySplineChart({
  year,
  scopeLabel,
  isDivision,
  points,
  usedAvailable,
  targetPpm,
  activeMonth,
  onSelectMonth,
  loading = false,
}: ScopeMonthlySplineChartProps) {
  const [metric, setMetric] = useState<'ppm' | 'ng'>('ppm');
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [tooltipPos, setTooltipPos] = useState<{ x: number; y: number } | null>(null);
  const chartWrapRef = useRef<HTMLDivElement | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState(1040);

  useEffect(() => {
    const el = chartWrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const updateWidth = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setMeasuredWidth(w);
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (hoveredIdx === null) return;
    const clear = () => {
      setHoveredIdx(null);
      setTooltipPos(null);
    };
    window.addEventListener('scroll', clear, true);
    return () => window.removeEventListener('scroll', clear, true);
  }, [hoveredIdx]);

  const activeMetric: 'ppm' | 'ng' = metric === 'ppm' && !usedAvailable ? 'ng' : metric;

  const yearTotals = useMemo(() => {
    let ng = 0;
    let used = 0;
    let denom = 0;
    let tasks = 0;
    for (const p of points) {
      ng += p.ngQuantity;
      used += p.usedQuantity;
      denom += p.denominator;
      tasks += p.wasteTaskCount;
    }
    const ppm =
      usedAvailable && denom > 0 ? Math.round((ng / denom) * 1_000_000 * 100) / 100 : null;
    return {
      ng: Math.round(ng * 100) / 100,
      used: Math.round(used * 100) / 100,
      tasks,
      ppm,
      isWithinTarget: ppm === null ? null : ppm <= targetPpm,
    };
  }, [points, usedAvailable, targetPpm]);

  const W = Math.max(580, Math.min(1680, measuredWidth));
  const H = W < 700 ? 245 : W > 1360 ? 310 : 282;
  const padLeft = W < 700 ? 52 : 62;
  const padRight = 24;
  const padTop = 38;
  const padBottom = 38;
  const plotW = W - padLeft - padRight;
  const plotH = H - padTop - padBottom;
  const baseY = padTop + plotH;

  const yMax = useMemo(() => {
    let maxVal = 0;
    for (const p of points) {
      const val = activeMetric === 'ppm' ? (p.ppm ?? 0) : p.ngQuantity;
      maxVal = Math.max(maxVal, val);
    }
    if (activeMetric === 'ppm') {
      maxVal = Math.max(maxVal, targetPpm * 1.15);
    }
    return computeNiceMax(maxVal);
  }, [points, activeMetric, targetPpm]);

  const stepX = points.length > 1 ? plotW / (points.length - 1) : plotW;
  const useCompactMonthLabel = stepX < 62;
  const getX = (idx: number) => padLeft + idx * stepX;
  const getY = (val: number) => baseY - (Math.max(0, val) / yMax) * plotH;

  const coords: Point2D[] = useMemo(
    () =>
      points.map((p, idx) => ({
        x: getX(idx),
        y: getY(activeMetric === 'ppm' ? (p.ppm ?? 0) : p.ngQuantity),
      })),
    [points, activeMetric, yMax, stepX, padLeft, baseY, plotH]
  );

  const splineLine = useMemo(
    () => buildMonotoneSplinePath(coords, padTop, baseY),
    [coords, padTop, baseY]
  );

  const areaPath = useMemo(() => {
    if (!splineLine || coords.length === 0) return '';
    const last = coords[coords.length - 1];
    const first = coords[0];
    return `${splineLine} L ${last.x.toFixed(2)} ${baseY.toFixed(2)} L ${first.x.toFixed(2)} ${baseY.toFixed(2)} Z`;
  }, [splineLine, coords, baseY]);

  const yGridTicks = [0, 0.25, 0.5, 0.75, 1];
  const targetLineY = activeMetric === 'ppm' && targetPpm <= yMax ? getY(targetPpm) : null;
  const hoveredPoint = hoveredIdx !== null ? points[hoveredIdx] || null : null;
  const hasAnyData =
    activeMetric === 'ppm'
      ? points.some((p) => p.ppm !== null)
      : points.some((p) => p.ngQuantity > 0 || p.usedQuantity > 0);

  return (
    <div className="rounded-2xl bg-white border border-slate-200/80 shadow-lg overflow-hidden">
      {/* Header */}
      <div className="px-3.5 sm:px-5 py-3 sm:py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2.5 sm:gap-3">
        <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
          <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-rose-50 border border-rose-100 text-rose-600 flex items-center justify-center shrink-0">
            <TrendingUp className="w-[17px] h-[17px] sm:w-[18px] sm:h-[18px]" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm sm:text-[15px] font-extrabold text-slate-900 leading-tight">
              {activeMetric === 'ppm'
                ? 'Xu hướng Tỷ lệ NG (PPM) theo 12 tháng'
                : 'Xu hướng Hàng lỗi (NG) theo 12 tháng'}
            </h3>
            <p className="text-[11px] font-medium text-slate-500 flex flex-wrap items-center gap-1.5 mt-0.5">
              <span className="inline-flex items-center gap-1">
                <Calendar className="w-3 h-3 text-slate-400" />
                Năm {year}
              </span>
              <span className="text-slate-300">•</span>
              <span className="text-sky-700 font-semibold">
                {isDivision ? `Bộ phận: ${scopeLabel}` : 'Tổng nhà máy'}
              </span>
            </p>
          </div>
        </div>

        {/* Chuyển đổi chỉ số (PPM / Số lượng NG) + Badge tổng cả năm */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-xl bg-slate-100 p-0.5 text-[11px] font-bold">
            <button
              type="button"
              disabled={!usedAvailable}
              onClick={() => setMetric('ppm')}
              className={`px-2.5 py-1 rounded-lg transition cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                activeMetric === 'ppm'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              Tỷ lệ NG (PPM)
            </button>
            <button
              type="button"
              onClick={() => setMetric('ng')}
              className={`px-2.5 py-1 rounded-lg transition cursor-pointer ${
                activeMetric === 'ng'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              Số lượng NG
            </button>
          </div>

          <div
            className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full border text-xs font-extrabold tabular-nums ${
              activeMetric === 'ppm'
                ? yearTotals.isWithinTarget === false
                  ? 'bg-rose-50 border-rose-200/80 text-rose-700'
                  : 'bg-emerald-50 border-emerald-200/80 text-emerald-700'
                : 'bg-rose-50 border-rose-200/80 text-rose-700'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                activeMetric === 'ppm'
                  ? yearTotals.isWithinTarget === false
                    ? 'bg-rose-600'
                    : 'bg-emerald-500'
                  : 'bg-rose-600'
              }`}
            />
            {activeMetric === 'ppm'
              ? `${formatPpm(yearTotals.ppm)} PPM`
              : `${formatQty(yearTotals.ng)} NG`}
          </div>
        </div>
      </div>

      {/* Responsive SVG Spline Chart */}
      <div ref={chartWrapRef} className="px-2 sm:px-4 pt-3 pb-2">
        {!hasAnyData ? (
          <div className="h-[220px] sm:h-[250px] flex items-center justify-center text-xs text-slate-400">
            {loading
              ? 'Đang tải dữ liệu sản lượng & xu hướng 12 tháng...'
              : `Chưa có dữ liệu của ${isDivision ? scopeLabel : 'nhà máy'} trong năm ${year}.`}
          </div>
        ) : (
          <div className="w-full overflow-x-auto chart-scrollbar">
            <svg
              viewBox={`0 0 ${W} ${H}`}
              preserveAspectRatio="xMidYMid meet"
              style={{ height: `${H}px` }}
              className="w-full min-w-[580px] block select-none"
              role="img"
              aria-label={`Biểu đồ xu hướng 12 tháng năm ${year} cho ${scopeLabel}`}
            >
              <defs>
                <linearGradient id="grad-scope-ng" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#e11d48" stopOpacity="0.24" />
                  <stop offset="100%" stopColor="#e11d48" stopOpacity="0.02" />
                </linearGradient>
              </defs>

              {/* Cột nhấn nhá tháng đang được chọn ở bộ lọc */}
              {activeMonth !== null && activeMonth >= 1 && activeMonth <= 12 && (
                <rect
                  x={getX(activeMonth - 1) - Math.min(26, stepX * 0.34)}
                  y={padTop}
                  width={Math.min(52, stepX * 0.68)}
                  height={plotH}
                  rx="10"
                  fill="#eff6ff"
                />
              )}

              {/* Lưới ngang + Nhãn trục Y */}
              {yGridTicks.map((ratio) => {
                const y = baseY - ratio * plotH;
                const tickVal = yMax * ratio;
                return (
                  <g key={ratio}>
                    <line
                      x1={padLeft}
                      y1={y}
                      x2={W - padRight}
                      y2={y}
                      stroke={ratio === 0 ? '#cbd5e1' : '#e2e8f0'}
                      strokeWidth={ratio === 0 ? 1.2 : 1}
                      strokeDasharray={ratio === 0 ? undefined : '3 4'}
                    />
                    <text
                      x={padLeft - 10}
                      y={y + 4}
                      textAnchor="end"
                      fontSize="11"
                      fontWeight="600"
                      fill="#64748b"
                    >
                      {formatCompactAxis(tickVal)}
                    </text>
                  </g>
                );
              })}

              {/* Nhãn đơn vị trục Y */}
              <text
                x={padLeft}
                y={14}
                textAnchor="start"
                fontSize="10"
                fontWeight="700"
                fill="#e11d48"
              >
                {activeMetric === 'ppm' ? 'Tỷ lệ NG (PPM)' : 'Số lượng NG'}
              </text>

              {/* Đường lưới dọc mờ từng tháng */}
              {points.map((p, idx) => (
                <line
                  key={`vgrid-${p.month}`}
                  x1={getX(idx)}
                  y1={padTop}
                  x2={getX(idx)}
                  y2={baseY}
                  stroke="#f1f5f9"
                  strokeWidth="1"
                />
              ))}

              {/* Đường mục tiêu Target ở chế độ PPM */}
              {targetLineY !== null && (
                <g>
                  <line
                    x1={padLeft}
                    y1={targetLineY}
                    x2={W - padRight}
                    y2={targetLineY}
                    stroke="#f59e0b"
                    strokeWidth="1.5"
                    strokeDasharray="6 4"
                  />
                  <text
                    x={W - padRight}
                    y={Math.max(padTop + 10, targetLineY - 5)}
                    textAnchor="end"
                    fontSize="10"
                    fontWeight="800"
                    fill="#d97706"
                  >
                    Target {targetPpm.toLocaleString('vi-VN')} PPM
                  </text>
                </g>
              )}

              {/* Lớp phủ vùng & Đường Spline chính */}
              <path d={areaPath} fill="url(#grad-scope-ng)" />
              <path
                d={splineLine}
                fill="none"
                stroke="#e11d48"
                strokeWidth="2.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />

              {/* Đường gióng dọc khi di chuột */}
              {hoveredIdx !== null && (
                <line
                  x1={getX(hoveredIdx)}
                  y1={padTop}
                  x2={getX(hoveredIdx)}
                  y2={baseY}
                  stroke="#64748b"
                  strokeWidth="1.2"
                  strokeDasharray="4 3"
                />
              )}

              {/* Các điểm dữ liệu + Nhãn giá trị + Nhãn tháng trục X */}
              {points.map((p, idx) => {
                const isHover = hoveredIdx === idx;
                const isActive = activeMonth === p.month;
                const x = getX(idx);
                const val = activeMetric === 'ppm' ? p.ppm : p.ngQuantity;
                const showValueLabel =
                  activeMetric === 'ppm' ? p.ppm !== null && p.ppm > 0 : p.ngQuantity > 0;
                const dotColor =
                  activeMetric === 'ppm' && p.ppm !== null && p.isWithinTarget
                    ? '#10b981'
                    : '#e11d48';
                return (
                  <g key={`pts-${p.month}`}>
                    {isHover && (
                      <circle
                        cx={x}
                        cy={coords[idx].y}
                        r="11"
                        fill={dotColor}
                        opacity="0.2"
                      />
                    )}
                    <circle
                      cx={x}
                      cy={coords[idx].y}
                      r={isHover ? 6 : 4}
                      fill="#ffffff"
                      stroke={dotColor}
                      strokeWidth="2.5"
                    />
                    {showValueLabel && val !== null && (
                      <text
                        x={x}
                        y={Math.max(24, coords[idx].y - 11)}
                        textAnchor="middle"
                        fontSize="10.5"
                        fontWeight="800"
                        fill={dotColor === '#10b981' ? '#047857' : '#be123c'}
                      >
                        {activeMetric === 'ppm' ? formatPpm(val) : formatQty(val)}
                      </text>
                    )}

                    {/* Nhãn trục X */}
                    {isActive ? (
                      <g>
                        <rect
                          x={x - (useCompactMonthLabel ? 20 : 32)}
                          y={baseY + 8}
                          width={useCompactMonthLabel ? 40 : 64}
                          height="20"
                          rx="10"
                          fill="#0284c7"
                        />
                        <text
                          x={x}
                          y={baseY + 21.5}
                          textAnchor="middle"
                          fontSize="11"
                          fontWeight="800"
                          fill="#ffffff"
                        >
                          {useCompactMonthLabel ? p.shortLabel : p.label}
                        </text>
                      </g>
                    ) : (
                      <text
                        x={x}
                        y={baseY + 22}
                        textAnchor="middle"
                        fontSize="11"
                        fontWeight={isHover ? '800' : '600'}
                        fill={isHover ? '#0f172a' : '#64748b'}
                      >
                        {useCompactMonthLabel ? p.shortLabel : p.label}
                      </text>
                    )}

                    {/* Vùng tương tác rộng cho cả cột tháng */}
                    <rect
                      x={x - stepX / 2}
                      y={padTop}
                      width={stepX}
                      height={plotH + padBottom}
                      fill="transparent"
                      className="cursor-pointer"
                      onMouseEnter={(e) => {
                        setHoveredIdx(idx);
                        setTooltipPos({ x: e.clientX, y: e.clientY });
                      }}
                      onMouseMove={(e) => setTooltipPos({ x: e.clientX, y: e.clientY })}
                      onMouseLeave={() => {
                        setHoveredIdx(null);
                        setTooltipPos(null);
                      }}
                      onClick={() => onSelectMonth(p.month)}
                    />
                  </g>
                );
              })}
            </svg>
          </div>
        )}
      </div>

      {/* Footer tóm tắt năm */}
      <div className="px-3.5 sm:px-5 py-2.5 bg-slate-50/60 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 tabular-nums">
          <span>
            Tổng năm {year} ({isDivision ? scopeLabel : 'Tổng nhà máy'}):{' '}
            <strong className="text-rose-600">{formatQty(yearTotals.ng)} NG</strong>
          </span>
          <span className="text-slate-300">·</span>
          <span>
            <strong className="text-sky-700">
              {yearTotals.ppm !== null ? `${formatPpm(yearTotals.ppm)} PPM` : 'Chờ Used'}
            </strong>
          </span>
          <span className="text-slate-300">·</span>
          <span>
            <strong className="text-slate-700">
              {yearTotals.tasks.toLocaleString('vi-VN')} lệnh lỗi
            </strong>
          </span>
        </div>

        <span className="inline-flex items-center gap-1 text-sky-700 font-medium">
          <MousePointerClick className="w-3.5 h-3.5 shrink-0" />
          Nhấp vào tháng trên biểu đồ để chuyển nhanh kỳ lọc
        </span>
      </div>

      {/* Dark Glassmorphic Tooltip */}
      {hoveredPoint &&
        tooltipPos &&
        typeof document !== 'undefined' &&
        (() => {
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const tipW = 236;
          const tipH = 145;
          const preferRight = tooltipPos.x + 16 + tipW <= vw - 12;
          const left = preferRight
            ? Math.max(12, tooltipPos.x + 16)
            : Math.max(12, tooltipPos.x - tipW - 14);
          const top = Math.min(vh - tipH - 12, Math.max(12, tooltipPos.y - 70));
          const shareOfYearPct =
            yearTotals.ng > 0
              ? Math.round((hoveredPoint.ngQuantity / yearTotals.ng) * 1000) / 10
              : 0;
          return createPortal(
            <div
              className="fixed z-[9999] pointer-events-none"
              style={{ left: `${left}px`, top: `${top}px` }}
            >
              <div className="rounded-xl bg-slate-900/95 backdrop-blur-md border border-slate-700/80 shadow-2xl px-3.5 py-2.5 text-xs text-white min-w-[218px]">
                <div className="flex items-center justify-between gap-3 pb-1.5 border-b border-white/10">
                  <span className="font-extrabold text-white">
                    {hoveredPoint.label} / {year}
                  </span>
                  <span className="text-[10px] font-semibold text-slate-300 tabular-nums">
                    {hoveredPoint.wasteTaskCount} lệnh
                  </span>
                </div>
                <div className="mt-1.5 space-y-1 tabular-nums">
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-slate-300">Tỷ lệ NG (PPM):</span>
                    <strong
                      className={
                        hoveredPoint.ppm === null
                          ? 'text-slate-300'
                          : hoveredPoint.isWithinTarget
                            ? 'text-emerald-300'
                            : 'text-rose-300'
                      }
                    >
                      {hoveredPoint.ppm !== null ? `${formatPpm(hoveredPoint.ppm)} PPM` : '—'}
                    </strong>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <span className="inline-flex items-center gap-1.5 text-slate-300">
                      <span className="w-2.5 h-2.5 rounded-sm bg-rose-500 border border-rose-300" />
                      Số lượng NG:
                    </span>
                    <strong className="text-rose-300">{formatQty(hoveredPoint.ngQuantity)}</strong>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-slate-400">Used quantity:</span>
                    <strong className="text-sky-200">
                      {usedAvailable ? formatQty(hoveredPoint.usedQuantity) : '—'}
                    </strong>
                  </div>
                </div>
                <div className="mt-1.5 pt-1.5 border-t border-white/10 flex items-center justify-between text-[11px] tabular-nums">
                  {activeMetric === 'ppm' ? (
                    <>
                      <span className="text-slate-400">
                        Mục tiêu ≤ {targetPpm.toLocaleString('vi-VN')}:
                      </span>
                      <strong
                        className={
                          hoveredPoint.ppm === null
                            ? 'text-slate-300'
                            : hoveredPoint.isWithinTarget
                              ? 'text-emerald-300'
                              : 'text-rose-300'
                        }
                      >
                        {hoveredPoint.ppm === null
                          ? '—'
                          : hoveredPoint.isWithinTarget
                            ? 'Đạt'
                            : 'Vượt ngưỡng'}
                      </strong>
                    </>
                  ) : (
                    <>
                      <span className="text-slate-400">Tỷ trọng cả năm:</span>
                      <strong className="text-amber-300">
                        {shareOfYearPct.toLocaleString('vi-VN', { maximumFractionDigits: 1 })}%
                      </strong>
                    </>
                  )}
                </div>
              </div>
            </div>,
            document.body
          );
        })()}
    </div>
  );
}

export function StageDefectPpmSection({
  breakdown,
  periodLabel,
  selectedDivisionFilter,
  allWasteTasks,
  mesRollups,
  fallbackMesTasks,
  targetYear,
  activeMonth,
  onSelectMonth,
  mesProductionLoading,
  onRefreshMesProduction,
  onSaveTargets,
}: StageDefectPpmSectionProps) {
  const [selectedScopeKey, setSelectedScopeKey] = useState<string>('FACTORY');

  // State chỉnh mục tiêu NG công đoạn (Tổng nhà máy hoặc bộ phận đang chọn)
  const [editingNgTarget, setEditingNgTarget] = useState(false);
  const [ngTargetDraft, setNgTargetDraft] = useState('');
  const [savingNgTarget, setSavingNgTarget] = useState(false);

  // State chỉnh mục tiêu PPM hàng hủy toàn nhà máy
  const [editingScrapTarget, setEditingScrapTarget] = useState(false);
  const [scrapTargetDraft, setScrapTargetDraft] = useState('');
  const [savingScrapTarget, setSavingScrapTarget] = useState(false);

  const [targetFeedback, setTargetFeedback] = useState<{
    type: 'ok' | 'err';
    message: string;
  } | null>(null);

  // Đồng bộ lựa chọn góc nhìn khi bộ lọc Bộ phận phía trên thay đổi
  useEffect(() => {
    if (!selectedDivisionFilter || selectedDivisionFilter === 'ALL') {
      setSelectedScopeKey('FACTORY');
    } else if (selectedDivisionFilter === UNASSIGNED_DIVISION_VALUE) {
      setSelectedScopeKey(normalizeStageDivisionTargetKey('Chưa gắn bộ phận'));
    } else {
      setSelectedScopeKey(normalizeStageDivisionTargetKey(selectedDivisionFilter));
    }
    setEditingNgTarget(false);
  }, [selectedDivisionFilter]);

  useEffect(() => {
    if (!targetFeedback || targetFeedback.type !== 'ok') return;
    const t = window.setTimeout(() => setTargetFeedback(null), 2600);
    return () => window.clearTimeout(t);
  }, [targetFeedback]);

  const activeEntry =
    selectedScopeKey === 'FACTORY'
      ? breakdown.factory
      : breakdown.divisions.find((d) => d.key === selectedScopeKey) || breakdown.factory;

  const isDivisionView = activeEntry.key !== 'FACTORY';

  const monthlyPpmSeries = useMemo(
    () =>
      buildStageDefectMonthlyPpmSeries({
        allWasteTasks,
        mesRollups,
        fallbackMesTasks,
        targetYear,
        scopeKey: activeEntry.key,
        targetPpm: activeEntry.targetPpm,
      }),
    [
      allWasteTasks,
      mesRollups,
      fallbackMesTasks,
      targetYear,
      activeEntry.key,
      activeEntry.targetPpm,
    ]
  );

  const handleCommitNgTarget = async () => {
    const parsed = Number(String(ngTargetDraft || '').trim().replace(',', '.'));
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1_000_000) {
      setTargetFeedback({
        type: 'err',
        message: 'Mục tiêu PPM phải lớn hơn 0 và nhỏ hơn hoặc bằng 1.000.000.',
      });
      return;
    }
    setSavingNgTarget(true);
    setTargetFeedback(null);
    try {
      const patch: DashboardTargetsPatch = isDivisionView
        ? { stageDefectDivisionTargets: { [activeEntry.key]: parsed } }
        : { stageDefectNgPpm: parsed };
      await onSaveTargets(patch);
      setEditingNgTarget(false);
      setTargetFeedback({
        type: 'ok',
        message: `Đã lưu & đồng bộ mục tiêu ${activeEntry.label}: ≤ ${parsed.toLocaleString('vi-VN')} PPM`,
      });
    } catch (err) {
      setTargetFeedback({
        type: 'err',
        message: err instanceof Error ? err.message : 'Không lưu được mục tiêu lên máy chủ.',
      });
    } finally {
      setSavingNgTarget(false);
    }
  };

  const handleResetDivisionTarget = async () => {
    if (!isDivisionView) return;
    setSavingNgTarget(true);
    setTargetFeedback(null);
    try {
      await onSaveTargets({ stageDefectDivisionTargets: { [activeEntry.key]: null } });
      setEditingNgTarget(false);
      setTargetFeedback({
        type: 'ok',
        message: `Đã khôi phục mục tiêu ${activeEntry.label} theo mức Tổng nhà máy`,
      });
    } catch (err) {
      setTargetFeedback({
        type: 'err',
        message: err instanceof Error ? err.message : 'Không khôi phục được mục tiêu bộ phận.',
      });
    } finally {
      setSavingNgTarget(false);
    }
  };

  const handleCommitScrapTarget = async () => {
    const parsed = Number(String(scrapTargetDraft || '').trim().replace(',', '.'));
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1_000_000) {
      setTargetFeedback({
        type: 'err',
        message: 'Mục tiêu hàng hủy phải lớn hơn 0 và nhỏ hơn hoặc bằng 1.000.000.',
      });
      return;
    }
    setSavingScrapTarget(true);
    setTargetFeedback(null);
    try {
      const patch: DashboardTargetsPatch = isDivisionView
        ? { stageDefectDivisionScrapTargets: { [activeEntry.key]: parsed } }
        : { factoryScrapPpm: parsed };
      await onSaveTargets(patch);
      setEditingScrapTarget(false);
      setTargetFeedback({
        type: 'ok',
        message: `Đã lưu & đồng bộ mục tiêu Hàng hủy ${activeEntry.label}: ≤ ${parsed.toLocaleString('vi-VN')} PPM`,
      });
    } catch (err) {
      setTargetFeedback({
        type: 'err',
        message: err instanceof Error ? err.message : 'Không lưu được mục tiêu hàng hủy.',
      });
    } finally {
      setSavingScrapTarget(false);
    }
  };

  const handleResetDivisionScrapTarget = async () => {
    if (!isDivisionView) return;
    setSavingScrapTarget(true);
    setTargetFeedback(null);
    try {
      await onSaveTargets({ stageDefectDivisionScrapTargets: { [activeEntry.key]: null } });
      setEditingScrapTarget(false);
      setTargetFeedback({
        type: 'ok',
        message: `Đã khôi phục mục tiêu Hàng hủy ${activeEntry.label} theo mức Tổng nhà máy`,
      });
    } catch (err) {
      setTargetFeedback({
        type: 'err',
        message: err instanceof Error ? err.message : 'Không khôi phục được mục tiêu hàng hủy bộ phận.',
      });
    } finally {
      setSavingScrapTarget(false);
    }
  };

  return (
    <section className="space-y-3.5 pt-1">
      {/* Thanh chuyển góc nhìn Tổng nhà máy / Từng bộ phận */}
      <div className="rounded-2xl bg-gradient-to-r from-[#0a2330] via-[#0d3344] to-[#0a2330] border border-sky-400/25 px-4 py-3 text-white shadow-lg flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-xl bg-sky-500/20 border border-sky-400/35 text-sky-300 flex items-center justify-center shrink-0">
            <Target className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-extrabold tracking-wide uppercase text-sky-200">
                Chỉ số chất lượng PPM · Hàng lỗi công đoạn
              </h2>
              <span className="px-2 py-0.5 rounded-full bg-white/10 border border-white/15 text-[11px] font-semibold text-sky-100">
                {periodLabel}
              </span>
            </div>
          </div>
        </div>

        {/* Bộ chuyển nhanh: Tổng nhà máy + từng bộ phận */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              setSelectedScopeKey('FACTORY');
              setEditingNgTarget(false);
              setEditingScrapTarget(false);
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition cursor-pointer ${
              activeEntry.key === 'FACTORY'
                ? 'bg-sky-500 text-white border-sky-300 shadow-sm'
                : 'bg-white/8 text-sky-100 border-white/15 hover:bg-white/15'
            }`}
          >
            <Factory className="w-3.5 h-3.5" />
            Tổng nhà máy
          </button>
          {breakdown.divisions.map((div) => {
            const isSelected = activeEntry.key === div.key;
            return (
              <button
                key={div.key}
                type="button"
                onClick={() => {
                  setSelectedScopeKey(div.key);
                  setEditingNgTarget(false);
                  setEditingScrapTarget(false);
                }}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition cursor-pointer tabular-nums ${
                  isSelected
                    ? 'bg-sky-500 text-white border-sky-300 shadow-sm'
                    : 'bg-white/8 text-sky-100 border-white/15 hover:bg-white/15'
                }`}
              >
                <Building2 className="w-3.5 h-3.5 opacity-80" />
                <span>{div.label}</span>
                {div.ppm !== null && (
                  <span
                    className={`px-1.5 py-0.2 rounded-md text-[10px] font-extrabold ${
                      isSelected
                        ? 'bg-white/20 text-white'
                        : div.isWithinTarget
                          ? 'bg-emerald-500/20 text-emerald-200'
                          : 'bg-rose-500/25 text-rose-200'
                    }`}
                  >
                    {formatPpm(div.ppm)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {targetFeedback && (
        <div
          className={`rounded-xl px-3.5 py-2 text-xs font-bold flex items-center gap-2 border shadow-sm ${
            targetFeedback.type === 'ok'
              ? 'bg-emerald-950/90 border-emerald-400/50 text-emerald-200'
              : 'bg-rose-950/90 border-rose-400/50 text-rose-200'
          }`}
        >
          {targetFeedback.type === 'ok' ? (
            <Check className="w-4 h-4 text-emerald-400 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
          )}
          <span>{targetFeedback.message}</span>
        </div>
      )}

      {/* 2 Đồng hồ PPM đồng bộ giao diện trang Thông báo chất lượng */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* Card trái: Tỷ lệ NG của nhà máy / bộ phận */}
        <div className="xl:col-span-6 rounded-2xl bg-gradient-to-br from-[#0b2736] via-[#0e394b] to-[#081d29] border border-sky-300/30 p-5 text-white shadow-xl flex flex-col justify-between">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex flex-wrap items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-sky-300">
              <Target className="w-4 h-4 shrink-0" />
              <span>
                {isDivisionView
                  ? `Tỷ lệ NG bộ phận · ${activeEntry.label}`
                  : 'Tỷ lệ NG của nhà máy'}
              </span>
            </div>

            {activeEntry.ppm === null ? (
              breakdown.usedAvailable ? (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/10 border border-white/15 text-sky-200 text-xs font-bold">
                  Chưa phát sinh kỳ này
                </span>
              ) : (
                <button
                  type="button"
                  onClick={onRefreshMesProduction}
                  disabled={mesProductionLoading}
                  className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-amber-400/20 border border-amber-300/45 text-amber-200 text-xs font-bold hover:bg-amber-400/30 transition cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${mesProductionLoading ? 'animate-spin' : ''}`} />
                  {mesProductionLoading ? 'Đang tải...' : 'Tải dữ liệu'}
                </button>
              )
            ) : activeEntry.isWithinTarget ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/20 border border-emerald-400/45 text-emerald-200 text-xs font-extrabold">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                ĐẠT MỤC TIÊU (≤ {activeEntry.targetPpm.toLocaleString('vi-VN')})
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-rose-500/25 border border-rose-400/50 text-rose-200 text-xs font-extrabold">
                <AlertTriangle className="w-3.5 h-3.5 text-rose-400" />
                VƯỢT NGƯỠNG (+{formatPpm(activeEntry.deltaFromTarget)})
              </span>
            )}
          </div>

          <div className="my-2">
            <PpmRadialGauge
              ppm={activeEntry.ppm}
              target={activeEntry.targetPpm}
              isWithinTarget={activeEntry.isWithinTarget}
            />
          </div>

          <div className="rounded-xl bg-white/8 border border-white/12 px-3.5 py-2 text-xs text-sky-100/90 flex flex-wrap items-center justify-between gap-2">
            <div className="font-mono text-[11px] sm:text-xs tabular-nums">
              <strong className="text-rose-300">{formatQty(activeEntry.ngQuantity)}</strong> ÷ (
              <strong className="text-sky-300">
                {breakdown.usedAvailable ? formatQty(activeEntry.usedQuantity) : '—'}
              </strong>{' '}
              + <strong className="text-rose-300">{formatQty(activeEntry.denominatorNgQuantity)}</strong>) × 1.000.000
            </div>

            {editingNgTarget ? (
              <div className="inline-flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  step="any"
                  value={ngTargetDraft}
                  onChange={(e) => setNgTargetDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleCommitNgTarget();
                    if (e.key === 'Escape') setEditingNgTarget(false);
                  }}
                  disabled={savingNgTarget}
                  className="w-20 px-1.5 py-0.5 rounded bg-white text-slate-900 text-xs font-bold"
                />
                <button
                  type="button"
                  disabled={savingNgTarget}
                  onClick={() => void handleCommitNgTarget()}
                  className="px-2.5 py-0.5 rounded bg-emerald-500 hover:bg-emerald-600 text-white text-[11px] font-bold cursor-pointer disabled:opacity-50"
                >
                  {savingNgTarget ? '...' : 'Lưu'}
                </button>
                {isDivisionView && activeEntry.hasCustomTarget && (
                  <button
                    type="button"
                    disabled={savingNgTarget}
                    onClick={() => void handleResetDivisionTarget()}
                    title="Dùng lại mục tiêu mặc định của Tổng nhà máy"
                    className="p-1 rounded bg-white/15 hover:bg-white/25 text-sky-100 cursor-pointer disabled:opacity-50"
                  >
                    <RotateCcw className="w-3 h-3" />
                  </button>
                )}
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setNgTargetDraft(String(activeEntry.targetPpm));
                  setEditingNgTarget(true);
                }}
                className="inline-flex items-center gap-1 text-[11px] text-amber-200/90 hover:text-amber-100 transition cursor-pointer"
                title={`Điều chỉnh mục tiêu PPM cho ${activeEntry.label} (tự động đồng bộ mọi máy)`}
              >
                <Pencil className="w-3 h-3" />
                Mục tiêu: {activeEntry.targetPpm.toLocaleString('vi-VN')} PPM
              </button>
            )}
          </div>
        </div>

        {/* Card phải: PPM hàng hủy toàn nhà máy hoặc theo bộ phận */}
        <div className="xl:col-span-6 rounded-2xl bg-gradient-to-br from-[#0b2736] via-[#0e394b] to-[#081d29] border border-amber-300/30 p-5 text-white shadow-xl flex flex-col justify-between">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex flex-wrap items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-sky-300">
              <Target className="w-4 h-4 shrink-0" />
              <span>
                {isDivisionView
                  ? `PPM hàng hủy bộ phận · ${activeEntry.label}`
                  : 'PPM hàng hủy toàn nhà máy'}
              </span>
            </div>

            {activeEntry.scrapPpm === null ? (
              breakdown.scrapAvailable && breakdown.usedAvailable ? (
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/10 border border-white/15 text-sky-200 text-xs font-bold">
                  Chưa phát sinh kỳ này
                </span>
              ) : (
                <button
                  type="button"
                  onClick={onRefreshMesProduction}
                  disabled={mesProductionLoading}
                  className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-amber-400/20 border border-amber-300/45 text-amber-200 text-xs font-bold hover:bg-amber-400/30 transition cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${mesProductionLoading ? 'animate-spin' : ''}`} />
                  {mesProductionLoading ? 'Đang tải...' : 'Tải dữ liệu'}
                </button>
              )
            ) : activeEntry.scrapWithinTarget ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/20 border border-emerald-400/45 text-emerald-200 text-xs font-extrabold">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                ĐẠT MỤC TIÊU (≤ {activeEntry.scrapTargetPpm.toLocaleString('vi-VN')})
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-rose-500/25 border border-rose-400/50 text-rose-200 text-xs font-extrabold">
                <AlertTriangle className="w-3.5 h-3.5 text-rose-400" />
                VƯỢT NGƯỠNG (+{formatPpm(activeEntry.scrapDeltaFromTarget)})
              </span>
            )}
          </div>

          <div className="my-2">
            <PpmRadialGauge
              ppm={activeEntry.scrapPpm}
              target={activeEntry.scrapTargetPpm}
              isWithinTarget={activeEntry.scrapWithinTarget}
            />
          </div>

          <div className="rounded-xl bg-white/8 border border-white/12 px-3.5 py-2 text-xs text-sky-100/90 flex flex-wrap items-center justify-between gap-2">
            <div className="font-mono text-[11px] sm:text-xs tabular-nums">
              <strong className="text-amber-300">
                {breakdown.scrapAvailable ? formatQty(activeEntry.scrapQuantity) : '—'}
              </strong>{' '}
              ÷ (
              <strong className="text-sky-300">
                {breakdown.usedAvailable ? formatQty(activeEntry.usedQuantity) : '—'}
              </strong>{' '}
              +{' '}
              <strong className="text-amber-300">
                {breakdown.scrapAvailable ? formatQty(activeEntry.denominatorScrapQuantity) : '—'}
              </strong>
              ) × 1.000.000
            </div>

            {editingScrapTarget ? (
              <div className="inline-flex items-center gap-1">
                <input
                  type="number"
                  min={1}
                  step="any"
                  value={scrapTargetDraft}
                  onChange={(e) => setScrapTargetDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleCommitScrapTarget();
                    if (e.key === 'Escape') setEditingScrapTarget(false);
                  }}
                  disabled={savingScrapTarget}
                  className="w-20 px-1.5 py-0.5 rounded bg-white text-slate-900 text-xs font-bold"
                />
                <button
                  type="button"
                  disabled={savingScrapTarget}
                  onClick={() => void handleCommitScrapTarget()}
                  className="px-2.5 py-0.5 rounded bg-emerald-500 hover:bg-emerald-600 text-white text-[11px] font-bold cursor-pointer disabled:opacity-50"
                >
                  {savingScrapTarget ? '...' : 'Lưu'}
                </button>
                {isDivisionView && activeEntry.hasCustomScrapTarget && (
                  <button
                    type="button"
                    disabled={savingScrapTarget}
                    onClick={() => void handleResetDivisionScrapTarget()}
                    title="Dùng lại mục tiêu hàng hủy mặc định của Tổng nhà máy"
                    className="p-1 rounded bg-white/15 hover:bg-white/25 text-sky-100 cursor-pointer disabled:opacity-50"
                  >
                    <RotateCcw className="w-3 h-3" />
                  </button>
                )}
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setScrapTargetDraft(String(activeEntry.scrapTargetPpm));
                  setEditingScrapTarget(true);
                }}
                className="inline-flex items-center gap-1 text-[11px] text-amber-200/90 hover:text-amber-100 transition cursor-pointer"
                title={`Điều chỉnh mục tiêu PPM hàng hủy cho ${activeEntry.label} (tự động đồng bộ mọi máy)`}
              >
                <Pencil className="w-3 h-3" />
                Mục tiêu: ≤ {activeEntry.scrapTargetPpm.toLocaleString('vi-VN')} PPM
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Biểu đồ xu hướng 12 tháng theo Tổng nhà máy hoặc Bộ phận đang chọn */}
      <ScopeMonthlySplineChart
        year={targetYear}
        scopeLabel={activeEntry.label}
        isDivision={isDivisionView}
        points={monthlyPpmSeries}
        usedAvailable={breakdown.usedAvailable}
        targetPpm={activeEntry.targetPpm}
        activeMonth={activeMonth}
        onSelectMonth={onSelectMonth}
        loading={mesProductionLoading}
      />

      {/* Bảng thẻ so sánh PPM từng bộ phận ngay phía dưới (bấm chọn để đưa lên đồng hồ) */}
      {breakdown.divisions.length > 0 && (
        <div className="rounded-2xl bg-gradient-to-br from-[#0b2736] via-[#0e3547] to-[#081d29] border border-sky-300/25 p-4 text-white shadow-xl space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-sky-300">
              <Building2 className="w-4 h-4" />
              <span>Tỷ lệ NG theo từng bộ phận ({breakdown.divisions.length})</span>
            </div>
            <span className="text-[11px] text-sky-200/75">
              Bấm vào thẻ bộ phận để xem đồng hồ &amp; chỉnh riêng mục tiêu PPM
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {breakdown.divisions.map((div) => {
              const isSelected = activeEntry.key === div.key;
              const progressPct =
                div.ppm === null
                  ? 0
                  : Math.min(100, Math.max(div.ppm > 0 ? 4 : 0, (div.ppm / Math.max(div.targetPpm * 1.5, 1)) * 100));
              return (
                <button
                  key={div.key}
                  type="button"
                  onClick={() => {
                    setSelectedScopeKey(isSelected ? 'FACTORY' : div.key);
                    setEditingNgTarget(false);
                    setEditingScrapTarget(false);
                  }}
                  className={`text-left rounded-xl p-3.5 border transition cursor-pointer ${
                    isSelected
                      ? 'bg-sky-500/20 border-sky-300 ring-2 ring-sky-400/50'
                      : 'bg-white/6 hover:bg-white/10 border-white/12'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-extrabold text-sm text-white truncate">
                      {div.label}
                    </span>
                    {div.ppm === null ? (
                      <span className="px-2 py-0.5 rounded-full bg-white/10 text-sky-200 text-[10px] font-bold">
                        {breakdown.usedAvailable ? 'Chưa PS' : 'Chờ Used'}
                      </span>
                    ) : div.isWithinTarget ? (
                      <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 text-[10px] font-extrabold">
                        Đạt
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full bg-rose-500/25 border border-rose-400/45 text-rose-200 text-[10px] font-extrabold">
                        Vượt
                      </span>
                    )}
                  </div>

                  <div className="mt-2 flex items-baseline gap-1.5 tabular-nums">
                    <span
                      className={`text-2xl font-black ${
                        div.ppm === null
                          ? 'text-slate-300'
                          : div.isWithinTarget
                            ? 'text-emerald-400'
                            : 'text-rose-400'
                      }`}
                    >
                      {formatPpm(div.ppm)}
                    </span>
                    <span className="text-[11px] font-bold text-sky-200/75 uppercase">PPM</span>
                  </div>

                  <div className="mt-2 h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-500 ${
                        div.ppm === null
                          ? 'bg-slate-500'
                          : div.isWithinTarget
                            ? 'bg-emerald-400'
                            : 'bg-rose-500'
                      }`}
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>

                  <div className="mt-2.5 pt-2 border-t border-white/10 text-[11px] text-sky-100/80 space-y-0.5 tabular-nums">
                    <div className="flex justify-between gap-2">
                      <span>NG / Used OK:</span>
                      <strong className="text-white">
                        {formatQty(div.ngQuantity)} / {breakdown.usedAvailable ? formatQty(div.usedQuantity) : '—'}
                      </strong>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span>Hàng hủy:</span>
                      <strong className="text-amber-300">
                        {breakdown.scrapAvailable
                          ? `${formatQty(div.scrapQuantity)} (${formatPpm(div.scrapPpm)} PPM)`
                          : '—'}
                      </strong>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span>Mục tiêu NG / Hủy:</span>
                      <strong className="text-amber-200">
                        ≤ {div.targetPpm.toLocaleString('vi-VN')} / {div.scrapTargetPpm.toLocaleString('vi-VN')}
                      </strong>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
