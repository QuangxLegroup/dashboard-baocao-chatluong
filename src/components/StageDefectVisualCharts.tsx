import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Building2,
  Calendar,
  Factory,
  MousePointerClick,
  X,
} from 'lucide-react';
import type { StageDefectDimensionBreakdown } from '../services/stageDefectMapper';
import { DonutSweepOverlay } from './DonutSweepOverlay';

const DIVISION_PALETTE = [
  '#4f5bd5',
  '#10b981',
  '#06b6d4',
  '#f59e0b',
  '#f43f5e',
  '#8b5cf6',
  '#ec4899',
  '#14b8a6',
  '#f97316',
  '#64748b',
];

const LINE_PALETTE = [
  '#0d9488',
  '#4f5bd5',
  '#f59e0b',
  '#f43f5e',
  '#06b6d4',
  '#8b5cf6',
  '#10b981',
  '#f97316',
  '#ec4899',
  '#6366f1',
  '#84cc16',
  '#64748b',
];

function formatQty(n: number): string {
  return n.toLocaleString('vi-VN', { maximumFractionDigits: 2 });
}

export function formatCompactAxis(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toLocaleString('vi-VN', { maximumFractionDigits: 1 })}M`;
  if (n >= 10_000) return `${(n / 1_000).toLocaleString('vi-VN', { maximumFractionDigits: 1 })}k`;
  return n.toLocaleString('vi-VN', { maximumFractionDigits: 0 });
}

function formatSharePct(pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0) return '0%';
  if (pct < 1) return `${pct.toLocaleString('vi-VN', { maximumFractionDigits: 1 })}%`;
  return `${Math.round(pct)}%`;
}

function formatDetailedPct(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return '—';
  return `${pct.toLocaleString('vi-VN', { maximumFractionDigits: 2 })}%`;
}

export function computeNiceMax(rawMax: number): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return 10;
  const padded = rawMax * 1.12;
  const exp = Math.floor(Math.log10(padded));
  const base = Math.pow(10, exp);
  const norm = padded / base;
  let niceNorm = 10;
  if (norm <= 1.2) niceNorm = 1.2;
  else if (norm <= 1.5) niceNorm = 1.5;
  else if (norm <= 2) niceNorm = 2;
  else if (norm <= 2.5) niceNorm = 2.5;
  else if (norm <= 3) niceNorm = 3;
  else if (norm <= 4) niceNorm = 4;
  else if (norm <= 5) niceNorm = 5;
  else if (norm <= 6) niceNorm = 6;
  else if (norm <= 8) niceNorm = 8;
  return niceNorm * base;
}

function polarToCartesian(cx: number, cy: number, radius: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + radius * Math.cos(rad),
    y: cy + radius * Math.sin(rad),
  };
}

function describeDonutArc(
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  startDeg: number,
  endDeg: number
): string {
  const sweep = endDeg - startDeg;
  const largeArc = sweep > 180 ? 1 : 0;
  const p1 = polarToCartesian(cx, cy, outerR, startDeg);
  const p2 = polarToCartesian(cx, cy, outerR, endDeg);
  const p3 = polarToCartesian(cx, cy, innerR, endDeg);
  const p4 = polarToCartesian(cx, cy, innerR, startDeg);
  return [
    `M ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`,
    `A ${outerR} ${outerR} 0 ${largeArc} 1 ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`,
    `L ${p3.x.toFixed(2)} ${p3.y.toFixed(2)}`,
    `A ${innerR} ${innerR} 0 ${largeArc} 0 ${p4.x.toFixed(2)} ${p4.y.toFixed(2)}`,
    'Z',
  ].join(' ');
}

export interface Point2D {
  x: number;
  y: number;
}

/**
 * Fritsch-Carlson monotone cubic Hermite spline -> SVG path.
 * Đường cong mượt tự nhiên giống biểu đồ spline, không bao giờ vọt lố xuống dưới trục 0.
 */
export function buildMonotoneSplinePath(points: Point2D[], minY: number, maxY: number): string {
  const n = points.length;
  if (n === 0) return '';
  if (n === 1) return `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  if (n === 2) {
    return `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)} L ${points[1].x.toFixed(2)} ${points[1].y.toFixed(2)}`;
  }

  const dx: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const h = points[i + 1].x - points[i].x || 1;
    dx.push(h);
    slopes.push((points[i + 1].y - points[i].y) / h);
  }

  const tangents: number[] = new Array(n).fill(0);
  tangents[0] = slopes[0];
  tangents[n - 1] = slopes[n - 2];

  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      tangents[i] = 0;
    } else {
      tangents[i] = (slopes[i - 1] + slopes[i]) / 2;
    }
  }

  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(slopes[i]) < 1e-9) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const a = tangents[i] / slopes[i];
      const b = tangents[i + 1] / slopes[i];
      const hypot = Math.hypot(a, b);
      if (hypot > 3) {
        const scale = 3 / hypot;
        tangents[i] = scale * a * slopes[i];
        tangents[i + 1] = scale * b * slopes[i];
      }
    }
  }

  const clampY = (y: number) => Math.max(minY, Math.min(maxY, y));
  let d = `M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i];
    const cp1x = points[i].x + h / 3;
    const cp1y = clampY(points[i].y + (tangents[i] * h) / 3);
    const cp2x = points[i + 1].x - h / 3;
    const cp2y = clampY(points[i + 1].y - (tangents[i + 1] * h) / 3);
    d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${points[i + 1].x.toFixed(2)} ${points[i + 1].y.toFixed(2)}`;
  }
  return d;
}

interface ExecutiveDonutCardProps {
  title: string;
  periodLabel: string;
  unitLabel: string;
  accent: 'indigo' | 'teal';
  items: StageDefectDimensionBreakdown[];
  palette: string[];
  selectedName: string | null;
  onSelectName: (name: string | null) => void;
  loading?: boolean;
}

interface DonutSlice extends StageDefectDimensionBreakdown {
  key: string;
  color: string;
  startDeg: number;
  endDeg: number;
  midDeg: number;
}

function ExecutiveDonutCard({
  title,
  periodLabel,
  unitLabel,
  accent,
  items,
  palette,
  selectedName,
  onSelectName,
  loading = false,
}: ExecutiveDonutCardProps) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ x: number; y: number } | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const totalWastes = useMemo(
    () => Math.round(items.reduce((sum, item) => sum + item.wastes, 0) * 1000) / 1000,
    [items]
  );

  const slices: DonutSlice[] = useMemo(() => {
    const valid = items.filter((it) => it.wastes > 0);
    if (valid.length === 0) return [];

    // Đảm bảo mỗi lát nhỏ vẫn có góc hiển thị tối thiểu ~3° để dễ di chuột & nhấp chọn
    const minSweep = valid.length > 1 ? Math.min(3.5, 360 / (valid.length * 3)) : 360;
    const rawTotal = valid.reduce((s, x) => s + x.wastes, 0) || 1;
    const rawAngles = valid.map((x) => (x.wastes / rawTotal) * 360);
    const boosted = rawAngles.map((a) => Math.max(a, minSweep));
    const boostedSum = boosted.reduce((s, a) => s + a, 0) || 360;
    const normalized = boosted.map((a) => (a / boostedSum) * 360);

    let cursor = 0;
    return valid.map((item, idx) => {
      const sweep = normalized[idx];
      const startDeg = cursor;
      const endDeg = idx === valid.length - 1 ? 360 : cursor + sweep;
      cursor = endDeg;
      return {
        ...item,
        key: item.name.toLowerCase(),
        color: palette[idx % palette.length],
        startDeg,
        endDeg,
        midDeg: startDeg + (endDeg - startDeg) / 2,
      };
    });
  }, [items, palette]);

  const selectedKey = selectedName ? selectedName.toLowerCase() : null;
  const focusedKey = hoveredKey ?? selectedKey;
  const donutAnimKey = useMemo(
    () => `${periodLabel}|${slices.map((s) => `${s.key}:${s.wastes}`).join('|')}`,
    [periodLabel, slices]
  );
  const hoveredSlice = useMemo(
    () => (hoveredKey ? slices.find((s) => s.key === hoveredKey) || null : null),
    [hoveredKey, slices]
  );

  // Tự động đóng popover khi scroll để không bị treo sai vị trí
  useEffect(() => {
    if (!hoveredKey) return;
    const clear = () => {
      setHoveredKey(null);
      setPopoverPos(null);
    };
    window.addEventListener('scroll', clear, true);
    return () => window.removeEventListener('scroll', clear, true);
  }, [hoveredKey]);

  const positionPopoverForSlice = (slice: DonutSlice) => {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const anchor = polarToCartesian(100, 100, 74, slice.midDeg);
    const screenX = rect.left + (anchor.x / 200) * rect.width;
    const screenY = rect.top + (anchor.y / 200) * rect.height;
    setPopoverPos({ x: screenX, y: screenY });
  };

  const iconBoxClass =
    accent === 'indigo'
      ? 'bg-indigo-50 border-indigo-100 text-indigo-600'
      : 'bg-teal-50 border-teal-100 text-teal-600';

  const IconComp = accent === 'indigo' ? Building2 : Factory;

  return (
    <div className="@container rounded-2xl bg-white border border-slate-200/80 shadow-lg flex flex-col overflow-hidden">
      {/* Header giống mẫu Nguy cơ theo bộ phận */}
      <div className="px-3.5 sm:px-5 py-3 sm:py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5 sm:gap-3 min-w-0 flex-1">
          <div
            className={`w-8 h-8 sm:w-9 sm:h-9 rounded-xl border flex items-center justify-center shrink-0 ${iconBoxClass}`}
          >
            <IconComp className="w-[17px] h-[17px] sm:w-[18px] sm:h-[18px]" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm sm:text-[15px] font-extrabold text-slate-900 leading-tight truncate">
              {title}
            </h2>
            <p className="text-[11px] font-medium text-slate-500 flex items-center gap-1 mt-0.5 truncate">
              <Calendar className="w-3 h-3 text-slate-400 shrink-0" />
              <span className="truncate">{periodLabel}</span>
            </p>
          </div>
        </div>

        <span className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1 rounded-full bg-slate-100/90 border border-slate-200/80 text-[11px] sm:text-xs font-extrabold text-slate-700 tabular-nums shrink-0">
          <span
            className={`w-1.5 h-1.5 rounded-full ${accent === 'indigo' ? 'bg-indigo-500' : 'bg-teal-500'}`}
          />
          {formatQty(totalWastes)} NG
        </span>
      </div>

      {/* Body: Tự động xếp dọc/ngang theo chiều rộng thực tế của thẻ (@container) */}
      <div className="px-3.5 sm:px-5 py-3.5 sm:py-4 flex-1 flex flex-col @[420px]:flex-row items-center gap-4 @[520px]:gap-5 min-h-[210px]">
        {slices.length === 0 ? (
          <div className="w-full h-[170px] flex items-center justify-center text-xs text-slate-400 text-center px-3">
            {loading ? 'Đang tải dữ liệu biểu đồ...' : 'Chưa có dữ liệu hàng lỗi trong kỳ đang chọn.'}
          </div>
        ) : (
          <>
            {/* Biểu đồ tròn Donut co giãn mượt theo kích thước thẻ */}
            <div className="relative w-[152px] h-[152px] @[460px]:w-[168px] @[460px]:h-[168px] @[580px]:w-[186px] @[580px]:h-[186px] shrink-0 flex items-center justify-center select-none">
              <svg
                ref={svgRef}
                viewBox="0 0 200 200"
                className="w-full h-full overflow-visible"
                role="img"
                aria-label={title}
              >
                <defs>
                  <filter id={`donut-glow-${accent}`} x="-20%" y="-20%" width="140%" height="140%">
                    <feDropShadow dx="0" dy="3" stdDeviation="4" floodColor="#0f172a" floodOpacity="0.16" />
                  </filter>
                </defs>

                {/* Vòng nền mờ nhẹ để giữ hình khối gọn */}
                <circle
                  cx="100"
                  cy="100"
                  r="66"
                  fill="none"
                  stroke="#f1f5f9"
                  strokeWidth="26"
                />

                {slices.length === 1 ? (
                  (() => {
                    const only = slices[0];
                    const isFocused = focusedKey === only.key;
                    return (
                      <circle
                        cx="100"
                        cy="100"
                        r={isFocused ? 68 : 66}
                        fill="none"
                        stroke={only.color}
                        strokeWidth={isFocused ? 30 : 27}
                        filter={isFocused ? `url(#donut-glow-${accent})` : undefined}
                        className="cursor-pointer transition-all duration-200"
                        onMouseEnter={(e) => {
                          setHoveredKey(only.key);
                          setPopoverPos({ x: e.clientX, y: e.clientY });
                        }}
                        onMouseMove={(e) => setPopoverPos({ x: e.clientX, y: e.clientY })}
                        onMouseLeave={() => {
                          setHoveredKey(null);
                          setPopoverPos(null);
                        }}
                        onClick={() =>
                          onSelectName(selectedKey === only.key ? null : only.name)
                        }
                      />
                    );
                  })()
                ) : (
                  slices.map((slice) => {
                    const isFocused = focusedKey === slice.key;
                    const isDimmed = focusedKey !== null && !isFocused;
                    const outerR = isFocused ? 86 : 80;
                    const innerR = isFocused ? 50 : 52;
                    const d = describeDonutArc(
                      100,
                      100,
                      outerR,
                      innerR,
                      slice.startDeg,
                      slice.endDeg
                    );
                    return (
                      <path
                        key={slice.key}
                        d={d}
                        fill={slice.color}
                        stroke="#ffffff"
                        strokeWidth={isFocused ? 3 : 2.5}
                        strokeLinejoin="round"
                        opacity={isDimmed ? 0.28 : 1}
                        filter={isFocused ? `url(#donut-glow-${accent})` : undefined}
                        className="cursor-pointer transition-all duration-200"
                        onMouseEnter={(e) => {
                          setHoveredKey(slice.key);
                          setPopoverPos({ x: e.clientX, y: e.clientY });
                        }}
                        onMouseMove={(e) => setPopoverPos({ x: e.clientX, y: e.clientY })}
                        onMouseLeave={() => {
                          setHoveredKey(null);
                          setPopoverPos(null);
                        }}
                        onClick={() =>
                          onSelectName(selectedKey === slice.key ? null : slice.name)
                        }
                      />
                    );
                  })
                )}
              </svg>

              <DonutSweepOverlay animKey={donutAnimKey} />

              {/* Tổng số hiển thị nổi bật ở tâm vòng tròn */}
              {(() => {
                const totalText = formatQty(totalWastes);
                const sizeClass =
                  totalText.length >= 7
                    ? 'text-[17px] @[460px]:text-[19px]'
                    : totalText.length >= 5
                      ? 'text-[20px] @[460px]:text-[23px]'
                      : 'text-[24px] @[460px]:text-[28px]';
                return (
                  <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center text-center px-5">
                    <span
                      className={`${sizeClass} font-black text-slate-900 tracking-tight leading-none tabular-nums`}
                    >
                      {totalText}
                    </span>
                    <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mt-1">
                      NG
                    </span>
                  </div>
                );
              })()}
            </div>

            {/* Danh sách chú giải dạng hàng sạch bên phải */}
            <div className="flex-1 w-full min-w-0 max-h-[196px] overflow-y-auto pr-1 space-y-1">
              {slices.map((slice) => {
                const isFocused = focusedKey === slice.key;
                const isSelected = selectedKey === slice.key;
                const isDimmed = focusedKey !== null && !isFocused;
                return (
                  <button
                    key={slice.key}
                    type="button"
                    onMouseEnter={() => {
                      setHoveredKey(slice.key);
                      positionPopoverForSlice(slice);
                    }}
                    onMouseLeave={() => {
                      setHoveredKey(null);
                      setPopoverPos(null);
                    }}
                    onClick={() => onSelectName(isSelected ? null : slice.name)}
                    title={`${slice.name}: ${formatQty(slice.wastes)} NG (${formatDetailedPct(slice.sharePct)}) · ${slice.taskCount} lệnh`}
                    className={`w-full flex items-center justify-between gap-2.5 px-2.5 py-1.5 rounded-xl text-left transition-all cursor-pointer ${
                      isFocused
                        ? 'bg-slate-100/95 ring-1 ring-slate-200/90 shadow-[0_1px_2px_rgba(15,23,42,0.04)]'
                        : 'hover:bg-slate-50'
                    } ${isDimmed ? 'opacity-45 hover:opacity-100' : 'opacity-100'}`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-2 h-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: slice.color }}
                      />
                      <span
                        className={`text-xs truncate ${
                          isSelected
                            ? 'font-extrabold text-slate-900'
                            : 'font-semibold text-slate-700'
                        }`}
                      >
                        {slice.name}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0 tabular-nums">
                      <span className="text-xs font-extrabold" style={{ color: slice.color }}>
                        {formatQty(slice.wastes)}
                      </span>
                      <span className="text-[11px] font-medium text-slate-400 min-w-[40px] text-right">
                        ({formatSharePct(slice.sharePct)})
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>

      {/* Footer giống mẫu với gợi ý nhấp chọn */}
      <div className="px-3.5 sm:px-5 py-2.5 bg-slate-50/60 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-2 min-w-0">
          {selectedName ? (
            <button
              type="button"
              onClick={() => onSelectName(null)}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-700 font-bold cursor-pointer max-w-[220px]"
            >
              <span className="truncate">Đang lọc: {selectedName}</span>
              <X className="w-3 h-3 shrink-0" />
            </button>
          ) : (
            <span className="text-slate-400 font-medium tabular-nums">
              {slices.length} {unitLabel}
            </span>
          )}
        </div>

        <span className="inline-flex items-center gap-1 text-indigo-600 font-medium ml-auto">
          <MousePointerClick className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
          <span>Nhấp vào mục hoặc biểu đồ để lọc chi tiết</span>
        </span>
      </div>

      {/* Floating White Tooltip Card tự động lật hướng không bị tràn mép ở mọi tỉ lệ màn hình */}
      {hoveredSlice &&
        popoverPos &&
        typeof document !== 'undefined' &&
        (() => {
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const cardW = 220;
          const cardH = 88;
          const preferRight = popoverPos.x + 14 + cardW <= vw - 12;
          const left = preferRight
            ? Math.max(12, popoverPos.x + 14)
            : Math.max(12, popoverPos.x - cardW - 12);
          const top = Math.min(vh - cardH - 12, Math.max(12, popoverPos.y - 44));
          return createPortal(
            <div
              className="fixed z-[9999] pointer-events-none"
              style={{ left: `${left}px`, top: `${top}px` }}
            >
              <div className="rounded-xl bg-white/98 backdrop-blur-md border border-slate-200 shadow-[0_10px_28px_-6px_rgba(15,23,42,0.22)] px-3 py-2 text-xs min-w-[155px] max-w-[235px]">
                <div className="flex items-center gap-1.5 font-bold text-slate-800">
                  <span
                    className="w-2.5 h-2.5 rounded-full shrink-0"
                    style={{ backgroundColor: hoveredSlice.color }}
                  />
                  <span className="truncate">{hoveredSlice.name}</span>
                </div>
                <div className="mt-1 flex items-baseline gap-1.5 tabular-nums">
                  <span className="text-sm font-black" style={{ color: hoveredSlice.color }}>
                    {formatQty(hoveredSlice.wastes)} NG
                  </span>
                  <span className="font-bold text-slate-600">
                    ({formatDetailedPct(hoveredSlice.sharePct)})
                  </span>
                </div>
                <div className="text-[10px] font-medium text-slate-400 mt-0.5 tabular-nums">
                  {hoveredSlice.taskCount} lệnh phát sinh lỗi
                  {hoveredSlice.division ? ` · ${hoveredSlice.division}` : ''}
                </div>
              </div>
            </div>,
            document.body
          );
        })()}
    </div>
  );
}

export interface StageDefectVisualChartsProps {
  periodLabel: string;
  divisionBreakdown: StageDefectDimensionBreakdown[];
  lineBreakdown: StageDefectDimensionBreakdown[];
  selectedDivisionName: string | null;
  selectedLineName: string | null;
  onSelectDivisionName: (name: string | null) => void;
  onSelectLineName: (name: string | null) => void;
  loading?: boolean;
}

export function StageDefectVisualCharts({
  periodLabel,
  divisionBreakdown,
  lineBreakdown,
  selectedDivisionName,
  selectedLineName,
  onSelectDivisionName,
  onSelectLineName,
  loading = false,
}: StageDefectVisualChartsProps) {
  return (
    <section>
      {/* 2 Biểu đồ tròn Donut theo Bộ phận & theo Line */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <ExecutiveDonutCard
          title="Hàng lỗi theo Bộ phận"
          periodLabel={periodLabel}
          unitLabel="bộ phận"
          accent="indigo"
          items={divisionBreakdown}
          palette={DIVISION_PALETTE}
          selectedName={selectedDivisionName}
          onSelectName={onSelectDivisionName}
          loading={loading}
        />

        <ExecutiveDonutCard
          title="Hàng lỗi theo Line"
          periodLabel={periodLabel}
          unitLabel="Line"
          accent="teal"
          items={lineBreakdown}
          palette={LINE_PALETTE}
          selectedName={selectedLineName}
          onSelectName={onSelectLineName}
          loading={loading}
        />
      </div>
    </section>
  );
}
