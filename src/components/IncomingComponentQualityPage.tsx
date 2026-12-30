import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Calendar,
  Cpu,
  MousePointerClick,
  PackageCheck,
  RotateCcw,
  Search,
  TrendingUp,
  Warehouse,
} from 'lucide-react';
import {
  DatePeriodFilter,
  getCurrentMonthNumber,
  getCurrentYearNumber,
  type DatePeriodValue,
} from './DatePeriodFilter';
import { buildMonotoneSplinePath, computeNiceMax, type Point2D } from './StageDefectVisualCharts';
import { TablePagination, useTablePaginationScroll } from './TablePagination';
import {
  buildIncomingComponentMonthlySeries,
  computeIncomingComponentAnalytics,
  getSapOrderTransactionQty,
  normalizeComponentProductKey,
  type IncomingComponentMonthlyPoint,
} from '../services/incomingComponentMapper';
import type {
  MesNgComponentsResult,
  QcOrder,
} from '../types/qc';

interface IncomingComponentQualityPageProps {
  sapOrders: QcOrder[];
  ngComponentsData: MesNgComponentsResult;
  ngComponentsLoading: boolean;
  ngComponentsError: string;
  datePeriod: DatePeriodValue;
  onChangeDate: (next: DatePeriodValue) => void;
  onRefresh: () => void;
}

function formatQty(n: number): string {
  return n.toLocaleString('vi-VN', { maximumFractionDigits: 2 });
}

function formatPct(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return '—';
  const rounded = Math.round(pct * 100) / 100;
  return rounded.toLocaleString('vi-VN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function formatDmy(iso: string): string {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return iso || '—';
  return `${m[3]}/${m[2]}/${m[1]}`;
}

interface RatePercentGaugeProps {
  pct: number | null;
}

function RatePercentGauge({ pct }: RatePercentGaugeProps) {
  const uid = useId().replace(/:/g, '');
  const safeGradId = `compPctSafeGrad-${uid}`;
  const warnGradId = `compPctWarnGrad-${uid}`;

  const isZero = pct === 0;
  const clamped = pct === null ? 0 : Math.min(100, Math.max(0, pct));
  const valueRatio = clamped / 100;

  const cx = 130;
  const cy = 122;
  const r = 92;
  const arcLen = Math.PI * r;
  const dashValue = Math.max(pct !== null && pct > 0 ? 6 : 0, valueRatio * arcLen);

  const valAngle = Math.PI * (1 - valueRatio);
  const dotX = cx + r * Math.cos(valAngle);
  const dotY = cy - r * Math.sin(valAngle);
  const arcPath = `M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`;

  return (
    <div className="relative flex flex-col items-center">
      <svg viewBox="0 0 260 142" className="w-full max-w-[276px] overflow-visible">
        <defs>
          <linearGradient id={safeGradId} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#10b981" />
            <stop offset="100%" stopColor="#2dd4bf" />
          </linearGradient>
          <linearGradient id={warnGradId} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#f59e0b" />
            <stop offset="55%" stopColor="#f43f5e" />
            <stop offset="100%" stopColor="#dc2626" />
          </linearGradient>
        </defs>

        <path
          d={arcPath}
          fill="none"
          stroke="rgba(255,255,255,0.12)"
          strokeWidth="16"
          strokeLinecap="round"
        />
        {pct !== null && (
          <path
            d={arcPath}
            fill="none"
            stroke={isZero ? `url(#${safeGradId})` : `url(#${warnGradId})`}
            strokeWidth="16"
            strokeLinecap="round"
            strokeDasharray={`${dashValue} ${arcLen}`}
            className="transition-all duration-700"
          />
        )}
        {pct !== null && (
          <circle
            cx={dotX}
            cy={dotY}
            r="5.5"
            fill="#ffffff"
            stroke={isZero ? '#10b981' : '#f43f5e'}
            strokeWidth="3"
          />
        )}
        <text x="32" y="138" textAnchor="middle" fill="rgba(186,230,253,0.7)" fontSize="10" fontWeight="600">
          0%
        </text>
        <text x="228" y="138" textAnchor="middle" fill="rgba(186,230,253,0.7)" fontSize="10" fontWeight="600">
          100%
        </text>
      </svg>

      <div className="-mt-[68px] text-center pointer-events-none">
        <div
          className={`text-4xl sm:text-[42px] font-black tracking-tight tabular-nums leading-none ${
            pct === null
              ? 'text-slate-300'
              : isZero
                ? 'text-emerald-400'
                : 'text-rose-400'
          }`}
        >
          {pct !== null ? `${formatPct(pct)}%` : '—'}
        </div>
        <div className="text-[11px] font-bold uppercase tracking-widest text-sky-200/80 mt-1">
          trên 100%
        </div>
      </div>
    </div>
  );
}

function IncomingComponentMonthlySplineChart({
  year,
  scopeLabel,
  isFilteredProduct,
  points,
  activeMonth,
  onSelectMonth,
  loading = false,
}: {
  year: number;
  scopeLabel: string;
  isFilteredProduct: boolean;
  points: IncomingComponentMonthlyPoint[];
  activeMonth: number | null;
  onSelectMonth: (month: number) => void;
  loading?: boolean;
}) {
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

  const yearTotals = useMemo(() => {
    let ng = 0;
    let incoming = 0;
    let ngRows = 0;
    for (const p of points) {
      ng += p.ngQuantity;
      incoming += p.incomingQuantity;
      ngRows += p.ngRowCount;
    }
    const rate = incoming > 0 ? Math.round((ng / incoming) * 100 * 10000) / 10000 : null;
    return {
      ng: Math.round(ng * 100) / 100,
      incoming: Math.round(incoming * 100) / 100,
      ngRows,
      rate,
    };
  }, [points]);

  const W = Math.max(580, Math.min(1680, measuredWidth));
  const H = W < 700 ? 245 : W > 1360 ? 300 : 272;
  const padLeft = 58;
  const padRight = 24;
  const padTop = 36;
  const padBottom = 38;
  const plotW = W - padLeft - padRight;
  const plotH = H - padTop - padBottom;
  const baseY = padTop + plotH;

  const yMax = useMemo(() => {
    let maxVal = 0;
    for (const p of points) {
      maxVal = Math.max(maxVal, p.ngRatePct ?? 0);
    }
    if (maxVal <= 1) return Math.min(100, Math.max(0.5, Math.ceil(maxVal * 10) / 10));
    return Math.min(100, computeNiceMax(maxVal));
  }, [points]);

  const stepX = points.length > 1 ? plotW / (points.length - 1) : plotW;
  const useCompactMonthLabel = stepX < 62;
  const getX = (idx: number) => padLeft + idx * stepX;
  const getY = (val: number) => baseY - (Math.max(0, val) / yMax) * plotH;

  const coords: Point2D[] = useMemo(
    () => points.map((p, idx) => ({ x: getX(idx), y: getY(p.ngRatePct ?? 0) })),
    [points, yMax, stepX, padLeft, baseY, plotH]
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
  const hoveredPoint = hoveredIdx !== null ? points[hoveredIdx] || null : null;
  const hasAnyData = points.some((p) => p.ngRatePct !== null || p.ngQuantity > 0);

  return (
    <div className="rounded-2xl bg-white border border-slate-200/80 shadow-lg overflow-hidden">
      <div className="px-3.5 sm:px-5 py-3 sm:py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
          <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-indigo-50 border border-indigo-100 text-indigo-600 flex items-center justify-center shrink-0">
            <TrendingUp className="w-[18px] h-[18px]" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm sm:text-[15px] font-extrabold text-slate-900 leading-tight">
              Xu hướng Tỷ lệ NG Linh kiện (%) theo 12 tháng
            </h3>
            <p className="text-[11px] font-medium text-slate-500 flex flex-wrap items-center gap-1.5 mt-0.5">
              <span className="inline-flex items-center gap-1">
                <Calendar className="w-3 h-3 text-slate-400" />
                Năm {year}
              </span>
              <span className="text-slate-300">•</span>
              <span className="text-indigo-700 font-semibold">
                {isFilteredProduct ? `Mã: ${scopeLabel}` : 'Tất cả linh kiện · Kho NG_VT'}
              </span>
            </p>
          </div>
        </div>

        <div
          className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full border text-xs font-extrabold tabular-nums ${
            yearTotals.rate === null
              ? 'bg-slate-50 border-slate-200 text-slate-600'
              : yearTotals.rate === 0
                ? 'bg-emerald-50 border-emerald-200/80 text-emerald-700'
                : 'bg-rose-50 border-rose-200/80 text-rose-700'
          }`}
        >
          <span
            className={`w-2 h-2 rounded-full ${
              yearTotals.rate === null
                ? 'bg-slate-400'
                : yearTotals.rate === 0
                  ? 'bg-emerald-500'
                  : 'bg-rose-600'
            }`}
          />
          {yearTotals.rate !== null ? `${formatPct(yearTotals.rate)}% / 100%` : '—'}
        </div>
      </div>

      <div ref={chartWrapRef} className="px-2 sm:px-4 pt-3 pb-2">
        {!hasAnyData ? (
          <div className="h-[210px] flex items-center justify-center text-xs text-slate-400">
            {loading
              ? 'Đang tải dữ liệu kho NG_VT Linh kiện...'
              : `Chưa có dữ liệu của ${isFilteredProduct ? scopeLabel : 'linh kiện kho NG_VT'} trong năm ${year}.`}
          </div>
        ) : (
          <div className="w-full overflow-x-auto chart-scrollbar">
            <svg
              viewBox={`0 0 ${W} ${H}`}
              preserveAspectRatio="xMidYMid meet"
              style={{ height: `${H}px` }}
              className="w-full min-w-[580px] block select-none"
              role="img"
              aria-label={`Biểu đồ xu hướng Tỷ lệ NG linh kiện năm ${year}`}
            >
              <defs>
                <linearGradient id="grad-lk-pct" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#6366f1" stopOpacity="0.22" />
                  <stop offset="100%" stopColor="#6366f1" stopOpacity="0.02" />
                </linearGradient>
              </defs>

              {activeMonth !== null && activeMonth >= 1 && activeMonth <= 12 && (
                <rect
                  x={getX(activeMonth - 1) - Math.min(26, stepX * 0.34)}
                  y={padTop}
                  width={Math.min(52, stepX * 0.68)}
                  height={plotH}
                  rx="10"
                  fill="#eef2ff"
                />
              )}

              {yGridTicks.map((ratio) => {
                const y = baseY - ratio * plotH;
                const tickVal = Math.round(yMax * ratio * 100) / 100;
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
                    <text x={padLeft - 8} y={y + 4} textAnchor="end" fontSize="10.5" fontWeight="600" fill="#64748b">
                      {formatPct(tickVal)}%
                    </text>
                  </g>
                );
              })}

              <text x={padLeft} y={14} textAnchor="start" fontSize="10" fontWeight="700" fill="#4f46e5">
                Tỷ lệ NG (%)
              </text>

              {points.map((p, idx) => (
                <line
                  key={`v-${p.month}`}
                  x1={getX(idx)}
                  y1={padTop}
                  x2={getX(idx)}
                  y2={baseY}
                  stroke="#f1f5f9"
                  strokeWidth="1"
                />
              ))}

              <path d={areaPath} fill="url(#grad-lk-pct)" />
              <path
                d={splineLine}
                fill="none"
                stroke="#4f46e5"
                strokeWidth="2.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />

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

              {points.map((p, idx) => {
                const isHover = hoveredIdx === idx;
                const isActive = activeMonth === p.month;
                const x = getX(idx);
                const dotColor =
                  p.ngRatePct !== null && p.ngRatePct === 0 ? '#10b981' : '#4f46e5';
                return (
                  <g key={`pt-${p.month}`}>
                    {isHover && (
                      <circle cx={x} cy={coords[idx].y} r="11" fill={dotColor} opacity="0.2" />
                    )}
                    <circle
                      cx={x}
                      cy={coords[idx].y}
                      r={isHover ? 6 : 4}
                      fill="#ffffff"
                      stroke={dotColor}
                      strokeWidth="2.5"
                    />
                    {p.ngRatePct !== null && p.ngRatePct > 0 && (
                      <text
                        x={x}
                        y={Math.max(24, coords[idx].y - 11)}
                        textAnchor="middle"
                        fontSize="10.5"
                        fontWeight="800"
                        fill={dotColor === '#10b981' ? '#047857' : '#3730a3'}
                      >
                        {formatPct(p.ngRatePct)}%
                      </text>
                    )}

                    {isActive ? (
                      <g>
                        <rect
                          x={x - (useCompactMonthLabel ? 20 : 32)}
                          y={baseY + 8}
                          width={useCompactMonthLabel ? 40 : 64}
                          height="20"
                          rx="10"
                          fill="#4f46e5"
                        />
                        <text x={x} y={baseY + 21.5} textAnchor="middle" fontSize="11" fontWeight="800" fill="#ffffff">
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

      <div className="px-3.5 sm:px-5 py-2.5 bg-slate-50/60 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 tabular-nums">
          <span>
            Tổng năm {year} ({isFilteredProduct ? scopeLabel : 'Kho NG_VT'}):{' '}
            <strong className="text-rose-600">{formatQty(yearTotals.ng)} NG</strong>
          </span>
          <span className="text-slate-300">·</span>
          <span>
            Tổng nhập LK001: <strong className="text-indigo-700">{formatQty(yearTotals.incoming)}</strong>
          </span>
          <span className="text-slate-300">·</span>
          <span>
            <strong className="text-slate-700">{yearTotals.ngRows} lô NG</strong>
          </span>
        </div>

        <span className="inline-flex items-center gap-1 text-indigo-700 font-medium">
          <MousePointerClick className="w-3.5 h-3.5 shrink-0" />
          Nhấp vào tháng trên biểu đồ để chuyển nhanh kỳ lọc
        </span>
      </div>

      {hoveredPoint &&
        tooltipPos &&
        typeof document !== 'undefined' &&
        (() => {
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const tipW = 240;
          const tipH = 148;
          const left =
            tooltipPos.x + 16 + tipW <= vw - 12
              ? Math.max(12, tooltipPos.x + 16)
              : Math.max(12, tooltipPos.x - tipW - 14);
          const top = Math.min(vh - tipH - 12, Math.max(12, tooltipPos.y - 70));
          return createPortal(
            <div className="fixed z-[9999] pointer-events-none" style={{ left: `${left}px`, top: `${top}px` }}>
              <div className="rounded-xl bg-slate-900/95 backdrop-blur-md border border-slate-700/80 shadow-2xl px-3.5 py-2.5 text-xs text-white min-w-[224px]">
                <div className="flex items-center justify-between gap-3 pb-1.5 border-b border-white/10">
                  <span className="font-extrabold text-white">
                    {hoveredPoint.label} / {year}
                  </span>
                  <span className="text-[10px] font-semibold text-slate-300 tabular-nums">
                    {hoveredPoint.ngRowCount} lô NG
                  </span>
                </div>
                <div className="mt-1.5 space-y-1 tabular-nums">
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-slate-300">Tỷ lệ NG (%):</span>
                    <strong
                      className={
                        hoveredPoint.ngRatePct === null
                          ? 'text-slate-300'
                          : hoveredPoint.ngRatePct === 0
                            ? 'text-emerald-300'
                            : 'text-rose-300'
                      }
                    >
                      {hoveredPoint.ngRatePct !== null ? `${formatPct(hoveredPoint.ngRatePct)}%` : '—'}
                    </strong>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-slate-300">Số lượng NG:</span>
                    <strong className="text-rose-300">{formatQty(hoveredPoint.ngQuantity)}</strong>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-slate-400">Tổng nhập (LK001):</span>
                    <strong className="text-indigo-200">{formatQty(hoveredPoint.incomingQuantity)}</strong>
                  </div>
                </div>
                <div className="mt-1.5 pt-1.5 border-t border-white/10 flex items-center justify-between text-[11px] tabular-nums">
                  <span className="text-slate-400">Số lệnh nhập đầu vào:</span>
                  <strong className="text-indigo-200">
                    {hoveredPoint.incomingOrderCount.toLocaleString('vi-VN')} lệnh
                  </strong>
                </div>
              </div>
            </div>,
            document.body
          );
        })()}
    </div>
  );
}

export function IncomingComponentQualityPage({
  sapOrders,
  ngComponentsData,
  ngComponentsLoading,
  ngComponentsError,
  datePeriod,
  onChangeDate,
  onRefresh,
}: IncomingComponentQualityPageProps) {
  const [selectedProductKey, setSelectedProductKey] = useState<string>('ALL');
  const [tableTab, setTableTab] = useState<'ng-items' | 'sap-orders'>('ng-items');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 25;

  useEffect(() => {
    setPage(1);
  }, [datePeriod, selectedProductKey, tableTab, search]);

  const analytics = useMemo(
    () =>
      computeIncomingComponentAnalytics({
        sapOrders,
        ngItems: ngComponentsData.items || [],
        datePreset: datePeriod.datePreset,
        dateMonth: datePeriod.dateMonth,
        dateYear: datePeriod.dateYear,
        dateFrom: datePeriod.dateFrom,
        dateTo: datePeriod.dateTo,
      }),
    [sapOrders, ngComponentsData.items, datePeriod]
  );

  useEffect(() => {
    if (
      selectedProductKey !== 'ALL' &&
      !analytics.byProduct.some((p) => p.key === selectedProductKey)
    ) {
      setSelectedProductKey('ALL');
    }
  }, [analytics.byProduct, selectedProductKey]);

  const activeProduct =
    selectedProductKey === 'ALL'
      ? null
      : analytics.byProduct.find((p) => p.key === selectedProductKey) || null;
  const isFilteredProduct = Boolean(activeProduct);

  const displayNgQty = activeProduct ? activeProduct.ngQuantity : analytics.ngQuantity;
  const displayNgRows = activeProduct ? activeProduct.ngRowCount : analytics.ngRowCount;
  const displayIncomingQty = analytics.incomingQuantity;
  const displayIncomingOrders = analytics.incomingOrderCount;
  const displayRatePct = activeProduct ? activeProduct.ngRatePct : analytics.ngRatePct;
  const displayUnit = activeProduct ? activeProduct.unit : analytics.primaryUnit;

  const targetYear = useMemo(() => {
    if (
      (datePeriod.datePreset === 'year' || datePeriod.datePreset === 'month') &&
      typeof datePeriod.dateYear === 'number' &&
      datePeriod.dateYear >= 2000
    ) {
      return datePeriod.dateYear;
    }
    if (datePeriod.datePreset === 'custom' && /^\d{4}/.test(datePeriod.dateFrom)) {
      return Number(datePeriod.dateFrom.slice(0, 4));
    }
    return new Date().getFullYear();
  }, [datePeriod.datePreset, datePeriod.dateYear, datePeriod.dateFrom]);

  const activeMonth =
    datePeriod.datePreset === 'month'
      ? datePeriod.dateMonth || getCurrentMonthNumber()
      : null;

  const defaultMonth = getCurrentMonthNumber();
  const defaultYear = getCurrentYearNumber();
  const hasActiveFilters =
    Boolean(search.trim()) ||
    selectedProductKey !== 'ALL' ||
    datePeriod.datePreset !== 'month' ||
    (datePeriod.dateMonth ?? defaultMonth) !== defaultMonth ||
    (datePeriod.dateYear ?? defaultYear) !== defaultYear;

  const handleResetFilters = () => {
    setSearch('');
    setSelectedProductKey('ALL');
    onChangeDate({
      ...datePeriod,
      datePreset: 'month',
      dateMonth: defaultMonth,
      dateYear: defaultYear,
    });
  };

  const monthlySeries = useMemo(
    () =>
      buildIncomingComponentMonthlySeries({
        sapOrders,
        ngItems: ngComponentsData.items || [],
        targetYear,
        productFilter: activeProduct ? activeProduct.productNumber : 'ALL',
      }),
    [sapOrders, ngComponentsData.items, targetYear, activeProduct]
  );

  const visibleNgItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return analytics.scopedNgItems.filter((item) => {
      if (
        activeProduct &&
        normalizeComponentProductKey(item.productNumber) !== activeProduct.key
      ) {
        return false;
      }
      if (!q) return true;
      return [
        item.number,
        item.warehouseNumber,
        item.productNumber,
        item.productName,
        item.batch,
        item.receivedBy,
      ]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [analytics.scopedNgItems, activeProduct, search]);

  const visibleSapOrders = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return analytics.scopedIncomingOrders;
    return analytics.scopedIncomingOrders.filter((o) =>
      [o.orderNo, o.itemCode, o.itemName, o.supplierName, o.supplierCode, o.status]
        .join(' ')
        .toLowerCase()
        .includes(q)
    );
  }, [analytics.scopedIncomingOrders, search]);

  const activeTotalRows = tableTab === 'ng-items' ? visibleNgItems.length : visibleSapOrders.length;
  const totalPages = Math.max(1, Math.ceil(activeTotalRows / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedNgItems = visibleNgItems.slice((safePage - 1) * pageSize, safePage * pageSize);
  const pagedSapOrders = visibleSapOrders.slice((safePage - 1) * pageSize, safePage * pageSize);

  const { anchorRef: tableAnchorRef, triggerScrollToTableTop } =
    useTablePaginationScroll<HTMLDivElement>(safePage);
  const handlePageChange = (nextPage: number) => {
    const clamped = Math.min(totalPages, Math.max(1, nextPage));
    if (clamped === safePage) return;
    triggerScrollToTableTop();
    setPage(clamped);
  };

  return (
    <div className="space-y-4">
      {/* Thanh lọc & tìm kiếm đồng bộ giao diện FilterBar */}
      <section className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/40 shadow-lg p-4 space-y-3">
        {/* Hàng 1: Tìm kiếm & Kỳ báo cáo */}
        <div className="flex flex-col lg:flex-row lg:items-center gap-2.5">
          <div className="relative flex-1 min-w-0 sm:min-w-[220px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Tìm số phiếu, mã/tên linh kiện, số lô, NCC..."
              className="w-full pl-10 pr-4 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-500/40 focus:border-sky-500 transition"
            />
          </div>

          <DatePeriodFilter
            label="Kỳ báo cáo:"
            datePreset={datePeriod.datePreset}
            dateMonth={datePeriod.dateMonth}
            dateYear={datePeriod.dateYear}
            dateFrom={datePeriod.dateFrom}
            dateTo={datePeriod.dateTo}
            onChange={onChangeDate}
          />
        </div>

        {/* Hàng 2: Dropdown lọc Mã linh kiện (Kho NG_VT) + tóm tắt & Đặt lại */}
        <div className="pt-2.5 border-t border-slate-100 flex flex-wrap items-center gap-2">
          <select
            aria-label="Mã linh kiện phát sinh NG"
            value={activeProduct ? activeProduct.key : 'ALL'}
            onChange={(e) => setSelectedProductKey(e.target.value)}
            className={`w-full sm:w-auto sm:min-w-[280px] sm:max-w-[420px] px-3 py-2 rounded-xl border text-xs transition focus:outline-none focus:ring-2 cursor-pointer truncate ${
              isFilteredProduct
                ? 'bg-indigo-50 border-indigo-300 text-indigo-900 font-semibold focus:ring-indigo-500/35 focus:border-indigo-500'
                : 'bg-slate-50 border-slate-200 text-slate-700 font-medium hover:border-slate-300 focus:ring-sky-500/35 focus:border-sky-500'
            }`}
          >
            <option value="ALL">
              Mã linh kiện (Kho NG_VT): Tất cả ({analytics.byProduct.length} mã · {analytics.ngRowCount} lô NG)
            </option>
            {analytics.byProduct.map((prod) => (
              <option key={prod.key} value={prod.key}>
                {prod.productNumber}
                {prod.productName ? ` · ${prod.productName}` : ''} ({formatQty(prod.ngQuantity)} {prod.unit})
              </option>
            ))}
          </select>

          <div className="ml-auto flex flex-wrap items-center gap-2.5">
            <span className="text-xs text-slate-500 tabular-nums">
              <strong className="text-slate-900">{visibleNgItems.length.toLocaleString('vi-VN')}</strong> lô NG ·{' '}
              <strong className="text-slate-900">{visibleSapOrders.length.toLocaleString('vi-VN')}</strong> lệnh nhập
            </span>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleResetFilters}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold text-rose-600 bg-rose-50 hover:bg-rose-100 border border-rose-200 transition cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Đặt lại bộ lọc
              </button>
            )}
          </div>
        </div>
      </section>

      {ngComponentsError && (
        <div className="rounded-xl bg-amber-950/90 border border-amber-400/50 text-amber-100 px-4 py-2.5 text-xs font-semibold flex items-center justify-between gap-2">
          <span>{ngComponentsError}</span>
          <button
            type="button"
            onClick={onRefresh}
            className="px-2.5 py-1 rounded-lg bg-white text-slate-900 font-bold cursor-pointer"
          >
            Thử lại
          </button>
        </div>
      )}

      {/* Hàng trên: Đồng hồ % lớn + 4 thẻ KPI */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        <div className="xl:col-span-5 rounded-2xl bg-gradient-to-br from-[#0b2736] via-[#132f4c] to-[#081d29] border border-indigo-300/30 p-5 text-white shadow-xl flex flex-col justify-between">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-indigo-300">
              <Cpu className="w-4 h-4 shrink-0" />
              <span className="truncate max-w-[260px]">
                {activeProduct
                  ? `${activeProduct.productNumber}${activeProduct.productName ? ` · ${activeProduct.productName}` : ''}`
                  : 'Tỷ lệ NG Linh kiện · Kho NG_VT'}
              </span>
            </div>

            {displayRatePct === null ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/10 border border-white/15 text-sky-200 text-xs font-bold">
                Chưa phát sinh nhập kho kỳ này
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/10 border border-white/15 text-sky-100 text-xs font-bold">
                Thang đo 0% – 100%
              </span>
            )}
          </div>

          <div className="my-2">
            <RatePercentGauge pct={displayRatePct} />
          </div>

          <div className="rounded-xl bg-white/8 border border-white/12 px-3.5 py-2 text-xs text-sky-100/90 flex flex-wrap items-center justify-between gap-2">
            <div className="font-mono text-[11px] sm:text-xs tabular-nums">
              <strong className="text-rose-300">{formatQty(displayNgQty)}</strong> ÷{' '}
              <strong className="text-indigo-200">{formatQty(displayIncomingQty)}</strong> × 100%
            </div>
            <span className="text-[11px] font-bold text-sky-200 tabular-nums">
              {displayRatePct !== null ? `${formatPct(displayRatePct)}% / 100%` : '— / 100%'}
            </span>
          </div>
        </div>

        {/* 4 KPI cards */}
        <div className="xl:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="rounded-2xl bg-white border border-slate-200/80 shadow-lg p-5 flex flex-col justify-between">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-extrabold uppercase tracking-wider text-rose-700">
                Tổng NG Linh kiện
              </span>
              <span className="px-2 py-0.5 rounded-full bg-rose-50 border border-rose-100 text-[11px] font-bold text-rose-700">
                {displayNgRows} lô NG
              </span>
            </div>
            <div className="mt-3 text-3xl sm:text-4xl font-black text-slate-900 tabular-nums">
              {formatQty(displayNgQty)}
              <span className="text-sm font-bold text-slate-400 ml-1.5">{displayUnit}</span>
            </div>
          </div>

          <div className="rounded-2xl bg-white border border-slate-200/80 shadow-lg p-5 flex flex-col justify-between">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-extrabold uppercase tracking-wider text-indigo-700">
                Tổng hàng nhập vào
              </span>
              <span className="px-2 py-0.5 rounded-full bg-indigo-50 border border-indigo-100 text-[11px] font-bold text-indigo-700">
                {displayIncomingOrders.toLocaleString('vi-VN')} lệnh
              </span>
            </div>
            <div className="mt-3 text-3xl sm:text-4xl font-black text-slate-900 tabular-nums">
              {formatQty(displayIncomingQty)}
            </div>
          </div>

          <div className="rounded-2xl bg-white border border-slate-200/80 shadow-lg p-5 flex flex-col justify-between">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-extrabold uppercase tracking-wider text-emerald-700">
                Tỷ lệ NG (%)
              </span>
              <PackageCheck className="w-4 h-4 text-emerald-600" />
            </div>
            <div
              className={`mt-3 text-3xl sm:text-4xl font-black tabular-nums ${
                displayRatePct === null
                  ? 'text-slate-400'
                  : displayRatePct === 0
                    ? 'text-emerald-600'
                    : 'text-rose-600'
              }`}
            >
              {displayRatePct !== null ? (
                <>
                  {formatPct(displayRatePct)}%
                  <span className="text-sm font-bold text-slate-400 ml-1.5">/ 100%</span>
                </>
              ) : (
                '—'
              )}
            </div>
          </div>

          <div className="rounded-2xl bg-white border border-slate-200/80 shadow-lg p-5 flex flex-col justify-between">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-extrabold uppercase tracking-wider text-amber-700">
                Mã linh kiện NG
              </span>
              <Warehouse className="w-4 h-4 text-amber-600" />
            </div>
            <div className="mt-3 flex items-baseline gap-2">
              <span className="text-3xl sm:text-4xl font-black text-slate-900 tabular-nums">
                {analytics.byProduct.length}
              </span>
              <span className="text-sm font-bold text-slate-400">mã · Kho NG_VT</span>
            </div>
          </div>
        </div>
      </div>

      {/* Biểu đồ xu hướng 12 tháng (%) */}
      <IncomingComponentMonthlySplineChart
        year={targetYear}
        scopeLabel={activeProduct ? activeProduct.productNumber : 'Kho NG_VT'}
        isFilteredProduct={isFilteredProduct}
        points={monthlySeries}
        activeMonth={activeMonth}
        onSelectMonth={(month) =>
          onChangeDate({ ...datePeriod, datePreset: 'month', dateMonth: month, dateYear: targetYear })
        }
        loading={ngComponentsLoading}
      />

      {/* Bảng chi tiết đối soát */}
      <div
        ref={tableAnchorRef}
        style={{ overflowAnchor: 'none' }}
        className="scroll-mt-4 rounded-2xl bg-white border border-slate-200/80 shadow-lg overflow-hidden"
      >
        <div className="px-4 py-3 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex rounded-xl bg-slate-100 p-1 text-xs font-bold">
            <button
              type="button"
              onClick={() => setTableTab('ng-items')}
              className={`px-3 py-1.5 rounded-lg transition cursor-pointer ${
                tableTab === 'ng-items'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              Danh sách NG Linh kiện ({visibleNgItems.length})
            </button>
            <button
              type="button"
              onClick={() => setTableTab('sap-orders')}
              className={`px-3 py-1.5 rounded-lg transition cursor-pointer ${
                tableTab === 'sap-orders'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              Lệnh nhập đầu vào ({visibleSapOrders.length})
            </button>
          </div>

          <div className="text-xs text-slate-500 tabular-nums">
            Hiển thị <strong className="text-slate-800">{activeTotalRows.toLocaleString('vi-VN')}</strong> dòng
          </div>
        </div>

        <div className="overflow-x-auto chart-scrollbar">
          {tableTab === 'ng-items' ? (
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-[#d6e1ee] border-b border-slate-300 text-[11px] uppercase tracking-wide text-slate-700">
                  <th className="py-2.5 px-3 whitespace-nowrap">Số phiếu (Number)</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Kho NG</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Mã linh kiện</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Tên linh kiện</th>
                  <th className="py-2.5 px-3 whitespace-nowrap text-right">Qty (NG)</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">ĐVT</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Số lô (Batch)</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Ngày (Date)</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Người nhận</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/90">
                {pagedNgItems.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-10 text-center text-slate-400">
                      Không có dữ liệu linh kiện NG (Intermediate ngoài Technologies) tại kho NG_VT trong kỳ đang lọc.
                    </td>
                  </tr>
                ) : (
                  pagedNgItems.map((item, idx) => (
                    <tr
                      key={`${item.id}-${idx}`}
                      className={`${idx % 2 === 0 ? 'bg-white' : 'bg-[#e4ecf5]'} hover:bg-[#d4ebfc] transition-colors`}
                    >
                      <td className="py-2.5 px-3 font-semibold text-indigo-700 whitespace-nowrap tabular-nums">
                        {item.number || '—'}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span className="px-2 py-0.5 rounded-md bg-rose-50 border border-rose-200 text-rose-700 font-bold">
                          {item.warehouseNumber}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 font-bold text-slate-800 whitespace-nowrap">
                        {item.productNumber || '—'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 max-w-[260px] truncate" title={item.productName}>
                        {item.productName || '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-extrabold text-rose-600 whitespace-nowrap tabular-nums">
                        {formatQty(item.quantity)}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">{item.unit}</td>
                      <td className="py-2.5 px-3 font-mono text-slate-700 whitespace-nowrap">
                        {item.batch || '—'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap tabular-nums">
                        {formatDmy(item.date)}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap">
                        {item.receivedBy || '—'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          ) : (
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-[#d6e1ee] border-b border-slate-300 text-[11px] uppercase tracking-wide text-slate-700">
                  <th className="py-2.5 px-3 whitespace-nowrap">Lệnh KTCL</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Ngày phát sinh</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Trạng thái</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Mã linh kiện</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Tên linh kiện</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Kho đích</th>
                  <th className="py-2.5 px-3 whitespace-nowrap text-right">SL giao dịch</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Nhà cung cấp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/90">
                {pagedSapOrders.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-10 text-center text-slate-400">
                      Không có lệnh kiểm soát CL đầu vào (LK001) nào trong kỳ đang lọc.
                    </td>
                  </tr>
                ) : (
                  pagedSapOrders.map((order, idx) => (
                    <tr
                      key={`${order.id}-${idx}`}
                      className={`${idx % 2 === 0 ? 'bg-white' : 'bg-[#e4ecf5]'} hover:bg-[#d4ebfc] transition-colors`}
                    >
                      <td className="py-2.5 px-3 font-bold text-slate-800 whitespace-nowrap tabular-nums">
                        {order.orderNo || 'Chờ tạo lệnh'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap tabular-nums">
                        {formatDmy(order.filterDate || order.docDate)}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap text-slate-700 font-medium">
                        {order.status}
                      </td>
                      <td className="py-2.5 px-3 font-semibold text-slate-800 whitespace-nowrap">
                        {order.itemCode || '—'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 max-w-[260px] truncate" title={order.itemName}>
                        {order.itemName || '—'}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span className="px-2 py-0.5 rounded-md bg-indigo-50 border border-indigo-200 text-indigo-700 font-bold">
                          {order.targetWarehouse || 'LK001'}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-extrabold text-indigo-700 whitespace-nowrap tabular-nums">
                        {formatQty(getSapOrderTransactionQty(order))}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 max-w-[220px] truncate">
                        {order.supplierName || order.supplierCode || '—'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}
        </div>

        <TablePagination
          page={safePage}
          totalPages={totalPages}
          totalItems={activeTotalRows}
          pageSize={pageSize}
          itemUnit="dòng"
          onPageChange={handlePageChange}
        />
      </div>
    </div>
  );
}
