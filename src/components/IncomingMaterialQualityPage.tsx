import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Calendar,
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
  buildIncomingMaterialMonthlySeries,
  computeIncomingMaterialAnalytics,
  type IncomingMaterialMonthlyPoint,
} from '../services/incomingMaterialMapper';
import type {
  MesNgMaterialsResult,
  SapGrpoMaterialReceiptsResult,
} from '../types/qc';

interface IncomingMaterialQualityPageProps {
  grpoReceiptsData: SapGrpoMaterialReceiptsResult;
  grpoReceiptsLoading: boolean;
  grpoReceiptsError: string;
  ngMaterialsData: MesNgMaterialsResult;
  ngMaterialsLoading: boolean;
  ngMaterialsError: string;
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
  const safeGradId = `pctSafeGrad-${uid}`;
  const warnGradId = `pctWarnGrad-${uid}`;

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

function IncomingMaterialMonthlySplineChart({
  year,
  scopeLabel,
  isWarehouse,
  points,
  activeMonth,
  onSelectMonth,
  loading = false,
}: {
  year: number;
  scopeLabel: string;
  isWarehouse: boolean;
  points: IncomingMaterialMonthlyPoint[];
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
          <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl bg-rose-50 border border-rose-100 text-rose-600 flex items-center justify-center shrink-0">
            <TrendingUp className="w-[18px] h-[18px]" />
          </div>
          <div className="min-w-0">
            <h3 className="text-sm sm:text-[15px] font-extrabold text-slate-900 leading-tight">
              Xu hướng Tỷ lệ NG Nguyên Vật Liệu (%) theo 12 tháng
            </h3>
            <p className="text-[11px] font-medium text-slate-500 flex flex-wrap items-center gap-1.5 mt-0.5">
              <span className="inline-flex items-center gap-1">
                <Calendar className="w-3 h-3 text-slate-400" />
                Năm {year}
              </span>
              <span className="text-slate-300">•</span>
              <span className="text-sky-700 font-semibold">
                {isWarehouse ? `Kho: ${scopeLabel}` : 'Tổng nhà máy'}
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
              ? 'Đang tải dữ liệu kho NG Nguyên vật liệu từ MES...'
              : `Chưa có dữ liệu của ${isWarehouse ? scopeLabel : 'nhà máy'} trong năm ${year}.`}
          </div>
        ) : (
          <div className="w-full overflow-x-auto chart-scrollbar">
            <svg
              viewBox={`0 0 ${W} ${H}`}
              preserveAspectRatio="xMidYMid meet"
              style={{ height: `${H}px` }}
              className="w-full min-w-[580px] block select-none"
              role="img"
              aria-label={`Biểu đồ xu hướng Tỷ lệ NG nguyên vật liệu năm ${year}`}
            >
              <defs>
                <linearGradient id="grad-nvl-pct" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#e11d48" stopOpacity="0.22" />
                  <stop offset="100%" stopColor="#e11d48" stopOpacity="0.02" />
                </linearGradient>
              </defs>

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

              <text x={padLeft} y={14} textAnchor="start" fontSize="10" fontWeight="700" fill="#e11d48">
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

              <path d={areaPath} fill="url(#grad-nvl-pct)" />
              <path
                d={splineLine}
                fill="none"
                stroke="#e11d48"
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
                  p.ngRatePct !== null && p.ngRatePct === 0 ? '#10b981' : '#e11d48';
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
                        fill={dotColor === '#10b981' ? '#047857' : '#be123c'}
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
                          fill="#0284c7"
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
            Tổng năm {year} ({isWarehouse ? scopeLabel : 'Tổng nhà máy'}):{' '}
            <strong className="text-rose-600">{formatQty(yearTotals.ng)} NG</strong>
          </span>
          <span className="text-slate-300">·</span>
          <span>
            Tổng nhập (KG): <strong className="text-sky-700">{formatQty(yearTotals.incoming)} KG</strong>
          </span>
          <span className="text-slate-300">·</span>
          <span>
            <strong className="text-slate-700">{yearTotals.ngRows} phiếu NG</strong>
          </span>
        </div>

        <span className="inline-flex items-center gap-1 text-sky-700 font-medium">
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
                    <span className="text-slate-400">Tổng nhập (KG):</span>
                    <strong className="text-sky-200">{formatQty(hoveredPoint.incomingQuantity)} KG</strong>
                  </div>
                </div>
                <div className="mt-1.5 pt-1.5 border-t border-white/10 flex items-center justify-between text-[11px] tabular-nums">
                  <span className="text-slate-400">Số phiếu nhập kho:</span>
                  <strong className="text-sky-200">
                    {hoveredPoint.incomingOrderCount.toLocaleString('vi-VN')} phiếu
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

export function IncomingMaterialQualityPage({
  grpoReceiptsData,
  grpoReceiptsLoading,
  grpoReceiptsError,
  ngMaterialsData,
  ngMaterialsLoading,
  ngMaterialsError,
  datePeriod,
  onChangeDate,
  onRefresh,
}: IncomingMaterialQualityPageProps) {
  const [selectedScopeKey, setSelectedScopeKey] = useState<string>('FACTORY');
  const [tableTab, setTableTab] = useState<'ng-items' | 'grpo-receipts'>('ng-items');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 25;

  useEffect(() => {
    setPage(1);
  }, [datePeriod, selectedScopeKey, tableTab, search]);

  const analytics = useMemo(
    () =>
      computeIncomingMaterialAnalytics({
        grpoReceipts: grpoReceiptsData.items || [],
        ngItems: ngMaterialsData.items || [],
        ngWarehouses: ngMaterialsData.warehouses || [],
        datePreset: datePeriod.datePreset,
        dateMonth: datePeriod.dateMonth,
        dateYear: datePeriod.dateYear,
        dateFrom: datePeriod.dateFrom,
        dateTo: datePeriod.dateTo,
      }),
    [grpoReceiptsData.items, ngMaterialsData.items, ngMaterialsData.warehouses, datePeriod]
  );

  const activeEntry =
    selectedScopeKey === 'FACTORY'
      ? analytics.factory
      : analytics.warehouses.find((w) => w.key === selectedScopeKey) || analytics.factory;
  const isWarehouseView = activeEntry.key !== 'FACTORY';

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
    selectedScopeKey !== 'FACTORY' ||
    datePeriod.datePreset !== 'month' ||
    (datePeriod.dateMonth ?? defaultMonth) !== defaultMonth ||
    (datePeriod.dateYear ?? defaultYear) !== defaultYear;

  const handleResetFilters = () => {
    setSearch('');
    setSelectedScopeKey('FACTORY');
    onChangeDate({
      ...datePeriod,
      datePreset: 'month',
      dateMonth: defaultMonth,
      dateYear: defaultYear,
    });
  };

  const monthlySeries = useMemo(
    () =>
      buildIncomingMaterialMonthlySeries({
        grpoReceipts: grpoReceiptsData.items || [],
        ngItems: ngMaterialsData.items || [],
        targetYear,
        scopeKey: activeEntry.key,
      }),
    [grpoReceiptsData.items, ngMaterialsData.items, targetYear, activeEntry.key]
  );

  const visibleNgItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return analytics.scopedNgItems.filter((item) => {
      if (isWarehouseView && item.warehouseNumber.trim().toLowerCase() !== activeEntry.key) {
        return false;
      }
      if (!q) return true;
      return [item.number, item.warehouseNumber, item.productNumber, item.productName, item.batch, item.receivedBy]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [analytics.scopedNgItems, isWarehouseView, activeEntry.key, search]);

  const visibleGrpoReceipts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return analytics.scopedIncomingReceipts;
    return analytics.scopedIncomingReceipts.filter((r) =>
      [r.docNum, r.itemCode, r.itemName, r.warehouseCode, r.cardName, r.cardCode, r.status]
        .join(' ')
        .toLowerCase()
        .includes(q)
    );
  }, [analytics.scopedIncomingReceipts, search]);

  const activeTotalRows = tableTab === 'ng-items' ? visibleNgItems.length : visibleGrpoReceipts.length;
  const totalPages = Math.max(1, Math.ceil(activeTotalRows / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedNgItems = visibleNgItems.slice((safePage - 1) * pageSize, safePage * pageSize);
  const pagedGrpoReceipts = visibleGrpoReceipts.slice((safePage - 1) * pageSize, safePage * pageSize);

  const { anchorRef: tableAnchorRef, triggerScrollToTableTop } =
    useTablePaginationScroll<HTMLDivElement>(safePage);
  const handlePageChange = (nextPage: number) => {
    const clamped = Math.min(totalPages, Math.max(1, nextPage));
    if (clamped === safePage) return;
    triggerScrollToTableTop();
    setPage(clamped);
  };
  const combinedError = ngMaterialsError || grpoReceiptsError;
  const combinedLoading = ngMaterialsLoading || grpoReceiptsLoading;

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
              placeholder="Tìm số phiếu, mã/tên nguyên vật liệu, kho NG, số lô, NCC..."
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

        {/* Hàng 2: Dropdown lọc Kho NG + tóm tắt & Đặt lại */}
        <div className="pt-2.5 border-t border-slate-100 flex flex-wrap items-center gap-2">
          <select
            aria-label="Kho NG Nguyên Vật Liệu"
            value={activeEntry.key}
            onChange={(e) => setSelectedScopeKey(e.target.value)}
            className={`w-full sm:w-auto sm:min-w-[260px] px-3 py-2 rounded-xl border text-xs transition focus:outline-none focus:ring-2 cursor-pointer truncate ${
              activeEntry.key !== 'FACTORY'
                ? 'bg-sky-50 border-sky-300 text-sky-900 font-semibold focus:ring-sky-500/35 focus:border-sky-500'
                : 'bg-slate-50 border-slate-200 text-slate-700 font-medium hover:border-slate-300 focus:ring-sky-500/35 focus:border-sky-500'
            }`}
          >
            <option value="FACTORY">
              Kho NG: Tổng nhà máy ({analytics.warehouses.length} kho · {analytics.factory.ngRowCount} lô NG)
            </option>
            {analytics.warehouses.map((whs) => (
              <option key={whs.key} value={whs.key}>
                {whs.code} · {whs.label} ({formatQty(whs.ngQuantity)} KG)
              </option>
            ))}
          </select>

          <div className="ml-auto flex flex-wrap items-center gap-2.5">
            <span className="text-xs text-slate-500 tabular-nums">
              <strong className="text-slate-900">{visibleNgItems.length.toLocaleString('vi-VN')}</strong> lô NG ·{' '}
              <strong className="text-slate-900">{visibleGrpoReceipts.length.toLocaleString('vi-VN')}</strong> phiếu nhập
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

      {combinedError && (
        <div className="rounded-xl bg-amber-950/90 border border-amber-400/50 text-amber-100 px-4 py-2.5 text-xs font-semibold flex items-center justify-between gap-2">
          <span>{combinedError}</span>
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
        <div className="xl:col-span-5 rounded-2xl bg-gradient-to-br from-[#0b2736] via-[#0e394b] to-[#081d29] border border-sky-300/30 p-5 text-white shadow-xl flex flex-col justify-between">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-sky-300">
              <Warehouse className="w-4 h-4 shrink-0" />
              <span>
                {isWarehouseView
                  ? `${activeEntry.code} · ${activeEntry.label}`
                  : 'Tỷ lệ NG Nguyên Vật Liệu · Toàn nhà máy'}
              </span>
            </div>

            {activeEntry.ngRatePct === null ? (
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
            <RatePercentGauge pct={activeEntry.ngRatePct} />
          </div>

          <div className="rounded-xl bg-white/8 border border-white/12 px-3.5 py-2 text-xs text-sky-100/90 flex flex-wrap items-center justify-between gap-2">
            <div className="font-mono text-[11px] sm:text-xs tabular-nums">
              <strong className="text-rose-300">{formatQty(activeEntry.ngQuantity)}</strong> ÷{' '}
              <strong className="text-sky-300">{formatQty(activeEntry.incomingQuantity)}</strong> × 100%
            </div>
            <span className="text-[11px] font-bold text-sky-200 tabular-nums">
              {activeEntry.ngRatePct !== null ? `${formatPct(activeEntry.ngRatePct)}% / 100%` : '— / 100%'}
            </span>
          </div>
        </div>

        {/* 4 KPI cards */}
        <div className="xl:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="rounded-2xl bg-white border border-slate-200/80 shadow-lg p-5 flex flex-col justify-between">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-extrabold uppercase tracking-wider text-rose-700">
                Tổng NG Nguyên Vật Liệu
              </span>
              <span className="px-2 py-0.5 rounded-full bg-rose-50 border border-rose-100 text-[11px] font-bold text-rose-700">
                {activeEntry.ngRowCount} lô NG
              </span>
            </div>
            <div className="mt-3 text-3xl sm:text-4xl font-black text-slate-900 tabular-nums">
              {formatQty(activeEntry.ngQuantity)}
              <span className="text-sm font-bold text-slate-400 ml-1.5">KG</span>
            </div>
          </div>

          <div className="rounded-2xl bg-white border border-slate-200/80 shadow-lg p-5 flex flex-col justify-between">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-extrabold uppercase tracking-wider text-sky-700">
                Tổng hàng nhập vào
              </span>
              <span className="px-2 py-0.5 rounded-full bg-sky-50 border border-sky-100 text-[11px] font-bold text-sky-700">
                {activeEntry.incomingOrderCount.toLocaleString('vi-VN')} phiếu
              </span>
            </div>
            <div className="mt-3 text-3xl sm:text-4xl font-black text-slate-900 tabular-nums">
              {formatQty(activeEntry.incomingQuantity)}
              <span className="text-sm font-bold text-slate-400 ml-1.5">KG</span>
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
                activeEntry.ngRatePct === null
                  ? 'text-slate-400'
                  : activeEntry.ngRatePct === 0
                    ? 'text-emerald-600'
                    : 'text-rose-600'
              }`}
            >
              {activeEntry.ngRatePct !== null ? (
                <>
                  {formatPct(activeEntry.ngRatePct)}%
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
                Kho NG phát sinh
              </span>
              <Warehouse className="w-4 h-4 text-amber-600" />
            </div>
            <div className="mt-3 text-3xl sm:text-4xl font-black text-slate-900 tabular-nums">
              {analytics.activeWarehouseCount}
              <span className="text-base font-bold text-slate-400 ml-1">
                / {analytics.warehouses.length} kho
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Biểu đồ xu hướng 12 tháng (%) */}
      <IncomingMaterialMonthlySplineChart
        year={targetYear}
        scopeLabel={isWarehouseView ? `${activeEntry.code} · ${activeEntry.label}` : 'Tổng nhà máy'}
        isWarehouse={isWarehouseView}
        points={monthlySeries}
        activeMonth={activeMonth}
        onSelectMonth={(month) =>
          onChangeDate({ ...datePeriod, datePreset: 'month', dateMonth: month, dateYear: targetYear })
        }
        loading={combinedLoading}
      />

      {/* Lưới thẻ từng kho NG (trừ NG_NewMD) */}
      <div className="rounded-2xl bg-gradient-to-br from-[#0b2736] via-[#0e3547] to-[#081d29] border border-sky-300/25 p-4 text-white shadow-xl space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-sky-300">
            <Warehouse className="w-4 h-4" />
            <span>Tỷ lệ NG theo từng kho ({analytics.warehouses.length} kho · trừ NG_NewMD)</span>
          </div>
          <span className="text-[11px] text-sky-200/75">
            Bấm vào thẻ kho để xem đồng hồ &amp; xu hướng 12 tháng của kho đó
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
          {analytics.warehouses.map((whs) => {
            const isSelected = activeEntry.key === whs.key;
            const progressPct =
              whs.ngRatePct === null
                ? 0
                : Math.min(100, Math.max(whs.ngRatePct > 0 ? 2 : 0, whs.ngRatePct));
            return (
              <button
                key={whs.key}
                type="button"
                onClick={() => {
                  setSelectedScopeKey(isSelected ? 'FACTORY' : whs.key);
                }}
                className={`text-left rounded-xl p-3.5 border transition cursor-pointer ${
                  isSelected
                    ? 'bg-sky-500/20 border-sky-300 ring-2 ring-sky-400/50'
                    : 'bg-white/6 hover:bg-white/10 border-white/12'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-extrabold text-sm text-white truncate">{whs.code}</div>
                    <div className="text-[11px] text-sky-200/75 truncate">{whs.label}</div>
                  </div>
                  {whs.ngRatePct === null ? (
                    <span className="px-2 py-0.5 rounded-full bg-white/10 text-sky-200 text-[10px] font-bold shrink-0">
                      Chưa PS
                    </span>
                  ) : whs.ngRatePct === 0 ? (
                    <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 text-[10px] font-extrabold shrink-0">
                      0%
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded-full bg-rose-500/25 border border-rose-400/45 text-rose-200 text-[10px] font-extrabold shrink-0">
                      {whs.ngRowCount} lô NG
                    </span>
                  )}
                </div>

                <div className="mt-2 flex items-baseline gap-1.5 tabular-nums">
                  <span
                    className={`text-2xl font-black ${
                      whs.ngRatePct === null
                        ? 'text-slate-300'
                        : whs.ngRatePct === 0
                          ? 'text-emerald-400'
                          : 'text-rose-400'
                    }`}
                  >
                    {whs.ngRatePct !== null ? `${formatPct(whs.ngRatePct)}%` : '—'}
                  </span>
                  {whs.ngRatePct !== null && (
                    <span className="text-[11px] font-bold text-sky-200/65">/ 100%</span>
                  )}
                </div>

                <div className="mt-2 h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${
                      whs.ngRatePct === null
                        ? 'bg-slate-500'
                        : whs.ngRatePct === 0
                          ? 'bg-emerald-400'
                          : 'bg-rose-500'
                    }`}
                    style={{ width: `${progressPct}%` }}
                  />
                </div>

                <div className="mt-2.5 pt-2 border-t border-white/10 text-[11px] text-sky-100/80 space-y-0.5 tabular-nums">
                  <div className="flex justify-between gap-2">
                    <span>NG / Nhập (KG):</span>
                    <strong className="text-white">
                      {formatQty(whs.ngQuantity)} / {formatQty(whs.incomingQuantity)}
                    </strong>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span>Số lô NG / Tỷ trọng:</span>
                    <strong className="text-sky-200">
                      {whs.ngRowCount} ({whs.shareOfNgPct.toLocaleString('vi-VN')}%)
                    </strong>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Bảng chi tiết đối soát NG (MES) và Nhập kho VT001 (SAP) */}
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
              Danh sách NG Nguyên Vật Liệu ({visibleNgItems.length})
            </button>
            <button
              type="button"
              onClick={() => setTableTab('grpo-receipts')}
              className={`px-3 py-1.5 rounded-lg transition cursor-pointer ${
                tableTab === 'grpo-receipts'
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              Phiếu nhập kho hàng mua ({visibleGrpoReceipts.length})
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
                  <th className="py-2.5 px-3 whitespace-nowrap">Mã nguyên vật liệu</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Tên nguyên vật liệu</th>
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
                      Không có dữ liệu hàng NG nguyên vật liệu (Material) nào trong kỳ đang lọc.
                    </td>
                  </tr>
                ) : (
                  pagedNgItems.map((item, idx) => (
                    <tr
                      key={`${item.id}-${idx}`}
                      className={`${idx % 2 === 0 ? 'bg-white' : 'bg-[#e4ecf5]'} hover:bg-[#d4ebfc] transition-colors`}
                    >
                      <td className="py-2.5 px-3 font-semibold text-sky-700 whitespace-nowrap tabular-nums">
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
                  <th className="py-2.5 px-3 whitespace-nowrap">Số phiếu</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Ngày chứng từ</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Trạng thái</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Mã nguyên vật liệu</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Tên nguyên vật liệu</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Kho nhập</th>
                  <th className="py-2.5 px-3 whitespace-nowrap text-right">Số lượng</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">ĐVT</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">Nhà cung cấp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/90">
                {pagedGrpoReceipts.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="py-10 text-center text-slate-400">
                      {grpoReceiptsLoading
                        ? 'Đang tải phiếu nhập kho hàng mua (KG)...'
                        : 'Không có phiếu nhập kho hàng mua nguyên vật liệu (ĐVT KG) nào trong kỳ đang lọc.'}
                    </td>
                  </tr>
                ) : (
                  pagedGrpoReceipts.map((r, idx) => (
                    <tr
                      key={`${r.id}-${idx}`}
                      className={`${idx % 2 === 0 ? 'bg-white' : 'bg-[#e4ecf5]'} hover:bg-[#d4ebfc] transition-colors`}
                    >
                      <td className="py-2.5 px-3 font-bold text-slate-800 whitespace-nowrap tabular-nums">
                        {r.docNum || r.docEntry || '—'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 whitespace-nowrap tabular-nums">
                        {formatDmy(r.docDate)}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span
                          className={`px-2 py-0.5 rounded-md border font-bold text-[11px] ${
                            r.statusCode === 'O'
                              ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                              : 'bg-slate-100 border-slate-200 text-slate-600'
                          }`}
                        >
                          {r.status}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 font-semibold text-slate-800 whitespace-nowrap">
                        {r.itemCode || '—'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 max-w-[260px] truncate" title={r.itemName}>
                        {r.itemName || '—'}
                      </td>
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span className="px-2 py-0.5 rounded-md bg-sky-50 border border-sky-200 text-sky-700 font-bold">
                          {r.warehouseCode || r.targetWarehouse || 'VT001'}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-extrabold text-sky-700 whitespace-nowrap tabular-nums">
                        {formatQty(r.quantity)}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 font-semibold whitespace-nowrap">
                        {r.uom || 'KG'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 max-w-[220px] truncate" title={r.cardName}>
                        {r.cardName || r.cardCode || '—'}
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
