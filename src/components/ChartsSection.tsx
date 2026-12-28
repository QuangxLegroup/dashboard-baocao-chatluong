import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { BarChart3, Layers, Microscope, MousePointerClick, PieChart, TrendingUp, X } from 'lucide-react';
import { FloatingChartTooltip, type TooltipAnchor } from './FloatingChartTooltip';
import {
  QC_INSPECTION_TYPES,
  QC_PD_DETAIL_TYPES,
  QC_STATUS_MAP,
  QC_STATUS_TYPES,
} from '../constants/qcDefinitions';
import type {
  CategoryBreakdownItem,
  DailyTrendPoint,
  QcInspectionCode,
  QcOrder,
  QcPdDetailCode,
  QcStatusCode,
  QcSummaryMetrics,
} from '../types/qc';
import { buildCategoryBreakdown } from '../utils/qcAnalytics';
import { DonutSweepOverlay } from './DonutSweepOverlay';

interface ChartsSectionProps {
  orders: QcOrder[];
  summary: QcSummaryMetrics;
  dailyTrend: DailyTrendPoint[];
  selectedInspection: QcInspectionCode | 'ALL';
  selectedPdDetail: QcPdDetailCode | 'ALL';
  selectedStatus: QcStatusCode | 'ALL';
  sections?: 'all' | 'top' | 'bottom';
  onSelectStatus?: (status: QcStatusCode | 'ALL') => void;
  onSelectInspection?: (code: QcInspectionCode | 'ALL') => void;
  onSelectPdDetail?: (code: QcPdDetailCode | 'ALL') => void;
}

type DimensionTab = 'department' | 'stage' | 'supplier' | 'warehouse' | 'equipment' | 'item';

const DIMENSION_TABS: Array<{ key: DimensionTab; label: string }> = [
  { key: 'department', label: 'Bộ phận' },
  { key: 'stage', label: 'Công đoạn' },
  { key: 'supplier', label: 'Nhà cung cấp' },
  { key: 'warehouse', label: 'Kho' },
  { key: 'equipment', label: 'Thiết bị' },
  { key: 'item', label: 'Sản phẩm' },
];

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

function formatSharePct(pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0) return '0%';
  if (pct < 1) return `${pct.toLocaleString('vi-VN', { maximumFractionDigits: 1 })}%`;
  return `${Math.round(pct)}%`;
}

function formatDetailedPct(pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0) return '0%';
  return `${pct.toLocaleString('vi-VN', { maximumFractionDigits: 1 })}%`;
}

interface StatusDonutSlice {
  code: QcStatusCode;
  label: string;
  shortLabel: string;
  count: number;
  sharePct: number;
  color: string;
  startDeg: number;
  endDeg: number;
  midDeg: number;
}

export function ChartsSection({
  orders,
  summary,
  dailyTrend,
  selectedInspection,
  selectedPdDetail,
  selectedStatus,
  sections = 'all',
  onSelectStatus,
  onSelectInspection,
  onSelectPdDetail,
}: ChartsSectionProps) {
  const showTop = sections === 'all' || sections === 'top';
  const showBottom = sections === 'all' || sections === 'bottom';
  const [dimension, setDimension] = useState<DimensionTab>('department');
  const [hoveredDaily, setHoveredDaily] = useState<{
    point: DailyTrendPoint;
    anchor: TooltipAnchor;
  } | null>(null);
  const [hoveredStatus, setHoveredStatus] = useState<QcStatusCode | null>(null);
  const [statusPopoverPos, setStatusPopoverPos] = useState<{ x: number; y: number } | null>(null);
  const statusSvgRef = useRef<SVGSVGElement | null>(null);
  const dailyScrollRef = useRef<HTMLDivElement | null>(null);
  const dailyTrackRef = useRef<HTMLDivElement | null>(null);
  const dailyPeekTimerRef = useRef<number | null>(null);
  const dailyDragRef = useRef<{ startX: number; startScrollLeft: number } | null>(null);
  const [dailyScrollMetrics, setDailyScrollMetrics] = useState({
    hasOverflow: false,
    thumbWidthPct: 100,
    thumbLeftPct: 0,
  });
  const [dailyBarZoneHovered, setDailyBarZoneHovered] = useState(false);
  const [dailyBarDragging, setDailyBarDragging] = useState(false);
  const [dailyBarPeeking, setDailyBarPeeking] = useState(false);
  const dismissDailyTooltip = useCallback(() => setHoveredDaily(null), []);

  const syncDailyScrollMetrics = useCallback(() => {
    const el = dailyScrollRef.current;
    if (!el) return;
    const { scrollWidth, clientWidth, scrollLeft } = el;
    const maxScroll = Math.max(0, scrollWidth - clientWidth);
    const hasOverflow = maxScroll > 2;
    const thumbWidthPct = hasOverflow ? Math.max(12, (clientWidth / scrollWidth) * 100) : 100;
    const thumbLeftPct =
      hasOverflow && maxScroll > 0 ? (scrollLeft / maxScroll) * (100 - thumbWidthPct) : 0;
    setDailyScrollMetrics((prev) =>
      prev.hasOverflow === hasOverflow &&
      Math.abs(prev.thumbWidthPct - thumbWidthPct) < 0.1 &&
      Math.abs(prev.thumbLeftPct - thumbLeftPct) < 0.1
        ? prev
        : { hasOverflow, thumbWidthPct, thumbLeftPct }
    );
  }, []);

  useEffect(() => {
    setHoveredDaily(null);
    const raf = window.requestAnimationFrame(syncDailyScrollMetrics);
    return () => window.cancelAnimationFrame(raf);
  }, [dailyTrend, syncDailyScrollMetrics]);

  useEffect(() => {
    const el = dailyScrollRef.current;
    if (!el) return;
    syncDailyScrollMetrics();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', syncDailyScrollMetrics);
      return () => window.removeEventListener('resize', syncDailyScrollMetrics);
    }
    const ro = new ResizeObserver(syncDailyScrollMetrics);
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncDailyScrollMetrics, dailyTrend.length]);

  useEffect(() => {
    return () => {
      if (dailyPeekTimerRef.current !== null) {
        window.clearTimeout(dailyPeekTimerRef.current);
      }
    };
  }, []);

  const handleDailyScroll = useCallback(() => {
    dismissDailyTooltip();
    syncDailyScrollMetrics();
    setDailyBarPeeking(true);
    if (dailyPeekTimerRef.current !== null) {
      window.clearTimeout(dailyPeekTimerRef.current);
    }
    dailyPeekTimerRef.current = window.setTimeout(() => {
      setDailyBarPeeking(false);
      dailyPeekTimerRef.current = null;
    }, 850);
  }, [dismissDailyTooltip, syncDailyScrollMetrics]);

  const handleDailyTrackPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const scrollEl = dailyScrollRef.current;
      const trackEl = dailyTrackRef.current;
      if (!scrollEl || !trackEl || !dailyScrollMetrics.hasOverflow) return;
      const rect = trackEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const maxScroll = Math.max(1, scrollEl.scrollWidth - scrollEl.clientWidth);
      const clickRatio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const thumbRatio = dailyScrollMetrics.thumbWidthPct / 100;
      const targetRatio = Math.min(
        1,
        Math.max(0, (clickRatio - thumbRatio / 2) / Math.max(0.01, 1 - thumbRatio))
      );
      scrollEl.scrollLeft = targetRatio * maxScroll;
      syncDailyScrollMetrics();
    },
    [dailyScrollMetrics.hasOverflow, dailyScrollMetrics.thumbWidthPct, syncDailyScrollMetrics]
  );

  const handleDailyThumbPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const scrollEl = dailyScrollRef.current;
    if (!scrollEl) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dailyDragRef.current = { startX: e.clientX, startScrollLeft: scrollEl.scrollLeft };
    setDailyBarDragging(true);
  }, []);

  const handleDailyThumbPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dailyDragRef.current) return;
      const scrollEl = dailyScrollRef.current;
      const trackEl = dailyTrackRef.current;
      if (!scrollEl || !trackEl) return;
      const maxScroll = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
      if (maxScroll <= 0) return;
      const usableTrackPx = Math.max(
        1,
        trackEl.clientWidth * (1 - dailyScrollMetrics.thumbWidthPct / 100)
      );
      const deltaX = e.clientX - dailyDragRef.current.startX;
      scrollEl.scrollLeft = Math.min(
        maxScroll,
        Math.max(0, dailyDragRef.current.startScrollLeft + (deltaX / usableTrackPx) * maxScroll)
      );
      syncDailyScrollMetrics();
    },
    [dailyScrollMetrics.thumbWidthPct, syncDailyScrollMetrics]
  );

  const handleDailyThumbPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (dailyDragRef.current) {
      dailyDragRef.current = null;
      setDailyBarDragging(false);
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    }
  }, []);

  const showDailyScrollbar =
    dailyScrollMetrics.hasOverflow && (dailyBarZoneHovered || dailyBarDragging || dailyBarPeeking);

  useEffect(() => {
    if (!hoveredStatus) return;
    const clear = () => {
      setHoveredStatus(null);
      setStatusPopoverPos(null);
    };
    window.addEventListener('scroll', clear, true);
    return () => window.removeEventListener('scroll', clear, true);
  }, [hoveredStatus]);

  const isPdFocused = selectedInspection === 'PD';

  const dimensionBreakdown: CategoryBreakdownItem[] = useMemo(() => {
    switch (dimension) {
      case 'department':
        return buildCategoryBreakdown(orders, (o) => o.department, undefined, 'Chưa gắn Bộ phận');
      case 'stage':
        return buildCategoryBreakdown(orders, (o) => o.stageCode, undefined, 'Chưa gắn Công đoạn');
      case 'supplier':
        return buildCategoryBreakdown(
          orders,
          (o) => o.supplierName || o.supplierCode,
          (o) =>
            o.supplierName && o.supplierCode
              ? `${o.supplierName} (${o.supplierCode})`
              : o.supplierName || o.supplierCode,
          'Nội bộ / Không có NCC'
        );
      case 'warehouse':
        return buildCategoryBreakdown(orders, (o) => o.warehouse, undefined, 'Chưa gắn Kho');
      case 'equipment':
        return buildCategoryBreakdown(
          orders,
          (o) => o.equipmentCode || o.equipmentName,
          (o) =>
            o.equipmentName && o.equipmentCode
              ? `${o.equipmentCode} · ${o.equipmentName}`
              : o.equipmentName || o.equipmentCode,
          'Chưa gắn Thiết bị'
        );
      case 'item':
        return buildCategoryBreakdown(
          orders,
          (o) => o.itemCode || o.itemName,
          (o) =>
            o.itemCode && o.itemName
              ? `${o.itemCode} · ${o.itemName}`
              : o.itemCode || o.itemName,
          'Chưa gắn Sản phẩm'
        );
    }
  }, [orders, dimension]);

  const statusSlices: StatusDonutSlice[] = useMemo(() => {
    const raw: Array<{ code: QcStatusCode; count: number }> = [
      { code: '1', count: summary.byStatus['1'] },
      { code: '2', count: summary.byStatus['2'] },
      { code: '3', count: summary.byStatus['3'] },
      { code: '4', count: summary.byStatus['4'] },
      { code: '5', count: summary.byStatus['5'] },
      { code: 'OTHER', count: summary.byStatus.OTHER },
    ];
    const valid = raw.filter((s) => s.count > 0);
    if (valid.length === 0) return [];

    // Đảm bảo lát nhỏ (VD: 1 lệnh) vẫn đủ độ rộng góc tối thiểu ~3.5° để dễ di chuột & nhấp chọn
    const minSweep = valid.length > 1 ? Math.min(3.5, 360 / (valid.length * 3)) : 360;
    const totalCount = valid.reduce((sum, x) => sum + x.count, 0) || 1;
    const rawAngles = valid.map((x) => (x.count / totalCount) * 360);
    const boosted = rawAngles.map((a) => Math.max(a, minSweep));
    const boostedSum = boosted.reduce((s, a) => s + a, 0) || 360;
    const normalized = boosted.map((a) => (a / boostedSum) * 360);

    let cursor = 0;
    return valid.map((item, idx) => {
      const sweep = normalized[idx];
      const startDeg = cursor;
      const endDeg = idx === valid.length - 1 ? 360 : cursor + sweep;
      cursor = endDeg;
      const meta = QC_STATUS_MAP[item.code];
      return {
        code: item.code,
        label: item.code === 'OTHER' ? 'Khác / Chưa rõ' : `${item.code} - ${meta.name}`,
        shortLabel: meta.name,
        count: item.count,
        sharePct: summary.total > 0 ? (item.count / summary.total) * 100 : 0,
        color: meta.color,
        startDeg,
        endDeg,
        midDeg: startDeg + (endDeg - startDeg) / 2,
      };
    });
  }, [summary]);

  const focusedStatus: QcStatusCode | null =
    hoveredStatus ?? (selectedStatus !== 'ALL' ? selectedStatus : null);
  const statusDonutAnimKey = useMemo(
    () =>
      `${summary.total}|${selectedInspection}|${selectedPdDetail}|${statusSlices
        .map((s) => `${s.code}:${s.count}`)
        .join('|')}`,
    [summary.total, selectedInspection, selectedPdDetail, statusSlices]
  );
  const hoveredStatusSlice = useMemo(
    () => (hoveredStatus ? statusSlices.find((s) => s.code === hoveredStatus) || null : null),
    [hoveredStatus, statusSlices]
  );

  const positionStatusPopoverForSlice = useCallback((slice: StatusDonutSlice) => {
    const svg = statusSvgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const anchor = polarToCartesian(100, 100, 74, slice.midDeg);
    const screenX = rect.left + (anchor.x / 200) * rect.width;
    const screenY = rect.top + (anchor.y / 200) * rect.height;
    setStatusPopoverPos({ x: screenX, y: screenY });
  }, []);

  const maxDailyTotal = useMemo(
    () => Math.max(1, ...dailyTrend.map((d) => d.total)),
    [dailyTrend]
  );

  const activeStatusCount = QC_STATUS_TYPES.filter((st) => summary.byStatus[st.code] > 0).length;

  return (
    <section className="grid grid-cols-1 xl:grid-cols-12 gap-4">
      {showTop && (
      <>
      {/* 1. Xu hướng Lệnh QLCL theo ngày (7 cols) */}
      <div className="xl:col-span-7 rounded-2xl bg-white/95 backdrop-blur-sm border border-white/40 shadow-lg p-5 flex flex-col">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-sky-100 text-sky-700 flex items-center justify-center">
              <TrendingUp className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-slate-900">Xu hướng Lệnh QLCL theo ngày</h2>
              <p className="text-xs text-slate-500">Số lệnh theo 5 trạng thái qua từng ngày phát sinh</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 text-[11px] font-medium text-slate-600">
            {QC_STATUS_TYPES.map((st) => (
              <span key={st.code} className="inline-flex items-center gap-1">
                <span className="w-2.5 h-2.5 rounded-sm" style={{ backgroundColor: st.color }} />
                {st.code}-{st.shortName}
              </span>
            ))}
          </div>
        </div>

        {dailyTrend.length === 0 ? (
          <div className="flex-1 min-h-[210px] flex items-center justify-center text-sm text-slate-400">
            Chưa có dữ liệu ngày phát sinh trong phạm vi lọc.
          </div>
        ) : (
          <div className="flex flex-col">
            <div
              ref={dailyScrollRef}
              className="overflow-x-auto no-scrollbar pb-1"
              onScroll={handleDailyScroll}
              onMouseLeave={dismissDailyTooltip}
            >
              <div
                className="relative flex items-end gap-1.5 min-h-[218px] pt-3 px-2"
                style={{ minWidth: `${Math.max(420, dailyTrend.length * 36)}px` }}
              >
                {/* Lưới ngang tham chiếu */}
                <div className="pointer-events-none absolute inset-x-2 top-5 bottom-7 flex flex-col justify-between">
                  {[0, 1, 2, 3].map((i) => (
                    <div key={i} className="w-full border-t border-dashed border-slate-200/80" />
                  ))}
                </div>
                {dailyTrend.map((point) => {
                  const barHeightPct =
                    point.total > 0 ? Math.max(8, (point.total / maxDailyTotal) * 100) : 0;
                  const seg = (n: number) => (point.total > 0 ? (n / point.total) * 100 : 0);
                  const isHovered = hoveredDaily?.point.date === point.date;

                  return (
                    <div
                      key={point.date}
                      onMouseEnter={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        setHoveredDaily({
                          point,
                          anchor: {
                            x: rect.left + rect.width / 2,
                            top: rect.top,
                            bottom: rect.bottom,
                          },
                        });
                      }}
                      onMouseLeave={dismissDailyTooltip}
                      className={`relative z-10 flex-1 flex flex-col items-center group min-w-[26px] rounded-xl py-1 transition-colors cursor-default ${
                        isHovered ? 'bg-sky-50/90' : 'hover:bg-slate-100/70'
                      }`}
                    >
                      <span
                        className={`text-[10px] sm:text-[11px] font-bold tabular-nums mb-1 ${
                          point.total > 0 ? 'text-slate-600' : 'text-slate-300'
                        }`}
                      >
                        {point.total}
                      </span>

                      <div className="w-full max-w-[26px] h-[160px] bg-slate-100/80 rounded-t-lg flex items-end overflow-hidden p-0.5">
                        {point.total > 0 && (
                          <div
                            className="w-full rounded-t-md overflow-hidden flex flex-col-reverse group-hover:brightness-105 transition-all duration-500"
                            style={{ height: `${barHeightPct}%` }}
                          >
                            {point.s3 > 0 && (
                              <div style={{ height: `${seg(point.s3)}%`, backgroundColor: QC_STATUS_MAP['3'].color }} />
                            )}
                            {point.s2 > 0 && (
                              <div style={{ height: `${seg(point.s2)}%`, backgroundColor: QC_STATUS_MAP['2'].color }} />
                            )}
                            {point.s5 > 0 && (
                              <div style={{ height: `${seg(point.s5)}%`, backgroundColor: QC_STATUS_MAP['5'].color }} />
                            )}
                            {point.s4 > 0 && (
                              <div style={{ height: `${seg(point.s4)}%`, backgroundColor: QC_STATUS_MAP['4'].color }} />
                            )}
                            {point.s1 > 0 && (
                              <div style={{ height: `${seg(point.s1)}%`, backgroundColor: QC_STATUS_MAP['1'].color }} />
                            )}
                            {point.other > 0 && (
                              <div style={{ height: `${seg(point.other)}%`, backgroundColor: QC_STATUS_MAP.OTHER.color }} />
                            )}
                          </div>
                        )}
                      </div>

                      <span className="mt-1.5 text-[10px] font-medium text-slate-500 tabular-nums">
                        {point.label}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Vùng thanh kéo ngang chỉ hiện khi di chuột đúng vị trí thanh kéo (và tự ẩn ngay khi rời ra ngoài) */}
            {dailyScrollMetrics.hasOverflow && (
              <div
                className="px-2 pt-1.5 pb-0.5 select-none"
                onMouseEnter={() => setDailyBarZoneHovered(true)}
                onMouseLeave={() => setDailyBarZoneHovered(false)}
              >
                <div
                  ref={dailyTrackRef}
                  onPointerDown={handleDailyTrackPointerDown}
                  className={`relative h-2 rounded-full bg-slate-200/80 transition-opacity duration-200 cursor-pointer ${
                    showDailyScrollbar ? 'opacity-100' : 'opacity-0'
                  }`}
                >
                  <div
                    onPointerDown={handleDailyThumbPointerDown}
                    onPointerMove={handleDailyThumbPointerMove}
                    onPointerUp={handleDailyThumbPointerUp}
                    onPointerCancel={handleDailyThumbPointerUp}
                    className={`absolute top-0 bottom-0 rounded-full transition-colors ${
                      dailyBarDragging
                        ? 'bg-slate-600 cursor-grabbing'
                        : 'bg-slate-400 hover:bg-slate-500 cursor-grab'
                    }`}
                    style={{
                      width: `${dailyScrollMetrics.thumbWidthPct}%`,
                      left: `${dailyScrollMetrics.thumbLeftPct}%`,
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        <FloatingChartTooltip
          anchor={hoveredDaily?.anchor ?? null}
          tooltipKey={hoveredDaily?.point.date}
          onDismiss={dismissDailyTooltip}
        >
          {hoveredDaily && (
            <div className="space-y-1 min-w-[150px]">
              <div className="font-bold text-sky-300 pb-1 border-b border-white/10">
                {(() => {
                  const m = hoveredDaily.point.date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
                  return m ? `${m[3]}/${m[2]}/${m[1]}` : hoveredDaily.point.date;
                })()}
              </div>
              <div className="tabular-nums font-bold text-white flex items-center justify-between gap-4">
                <span className="text-slate-300 font-medium">Tổng lệnh</span>
                <span>{hoveredDaily.point.total.toLocaleString('vi-VN')} lệnh</span>
              </div>
              {hoveredDaily.point.s1 > 0 && (
                <div className="text-amber-300 tabular-nums flex items-center justify-between gap-4">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full" style={{ backgroundColor: QC_STATUS_MAP['1'].color }} />
                    1 - Khởi tạo
                  </span>
                  <span className="font-bold">{hoveredDaily.point.s1.toLocaleString('vi-VN')}</span>
                </div>
              )}
              {hoveredDaily.point.s4 > 0 && (
                <div className="text-sky-300 tabular-nums flex items-center justify-between gap-4">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full" style={{ backgroundColor: QC_STATUS_MAP['4'].color }} />
                    4 - Đang KT
                  </span>
                  <span className="font-bold">{hoveredDaily.point.s4.toLocaleString('vi-VN')}</span>
                </div>
              )}
              {hoveredDaily.point.s5 > 0 && (
                <div className="text-violet-300 tabular-nums flex items-center justify-between gap-4">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full" style={{ backgroundColor: QC_STATUS_MAP['5'].color }} />
                    5 - KT 1 phần
                  </span>
                  <span className="font-bold">{hoveredDaily.point.s5.toLocaleString('vi-VN')}</span>
                </div>
              )}
              {hoveredDaily.point.s2 > 0 && (
                <div className="text-emerald-300 tabular-nums flex items-center justify-between gap-4">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full" style={{ backgroundColor: QC_STATUS_MAP['2'].color }} />
                    2 - Đã KT
                  </span>
                  <span className="font-bold">{hoveredDaily.point.s2.toLocaleString('vi-VN')}</span>
                </div>
              )}
              {hoveredDaily.point.s3 > 0 && (
                <div className="text-teal-300 tabular-nums flex items-center justify-between gap-4">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full" style={{ backgroundColor: QC_STATUS_MAP['3'].color }} />
                    3 - Đã đóng
                  </span>
                  <span className="font-bold">{hoveredDaily.point.s3.toLocaleString('vi-VN')}</span>
                </div>
              )}
              {hoveredDaily.point.other > 0 && (
                <div className="text-slate-300 tabular-nums flex items-center justify-between gap-4">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full" style={{ backgroundColor: QC_STATUS_MAP.OTHER.color }} />
                    Khác
                  </span>
                  <span className="font-bold">{hoveredDaily.point.other.toLocaleString('vi-VN')}</span>
                </div>
              )}
            </div>
          )}
        </FloatingChartTooltip>
      </div>

      {/* 2. Cơ cấu 5 Trạng thái lệnh QLCL (5 cols — thiết kế đồng nhất trang Hàng lỗi công đoạn, giữ chuẩn bảng màu trạng thái) */}
      <div className="@container xl:col-span-5 rounded-2xl bg-white border border-slate-200/80 shadow-lg flex flex-col overflow-hidden">
        {/* Header sạch với thẻ biểu tượng & huy hiệu tổng lệnh */}
        <div className="px-3.5 sm:px-5 py-3 sm:py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0 flex-1">
            <div className="w-8 h-8 sm:w-9 sm:h-9 rounded-xl border bg-emerald-50 border-emerald-100 text-emerald-600 flex items-center justify-center shrink-0">
              <PieChart className="w-[17px] h-[17px] sm:w-[18px] sm:h-[18px]" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-[15px] font-extrabold text-slate-900 leading-tight truncate">
                Cơ cấu 5 Trạng thái lệnh QLCL
              </h2>
              <p className="text-[11px] font-medium text-slate-500 mt-0.5 truncate">
                Phân bổ lệnh kiểm tra theo 5 trạng thái
              </p>
            </div>
          </div>

          <span className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1 rounded-full bg-slate-100/90 border border-slate-200/80 text-[11px] sm:text-xs font-extrabold text-slate-700 tabular-nums shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
            {summary.total.toLocaleString('vi-VN')} lệnh
          </span>
        </div>

        {/* Body: tự động xếp dọc / ngang theo độ rộng thực tế (@container) */}
        <div className="px-3.5 sm:px-5 py-3.5 sm:py-4 flex-1 flex flex-col @[400px]:flex-row items-center gap-4 @[500px]:gap-5 min-h-[210px]">
          {summary.total === 0 ? (
            <div className="w-full h-[170px] flex items-center justify-center text-xs text-slate-400 text-center px-3">
              Chưa có dữ liệu lệnh kiểm tra trong kỳ đang chọn.
            </div>
          ) : (
            <>
              {/* Vòng Donut sắc nét với khe trắng & hiệu ứng nổi khi di chuột */}
              <div className="relative w-[152px] h-[152px] @[440px]:w-[168px] @[440px]:h-[168px] @[540px]:w-[184px] @[540px]:h-[184px] shrink-0 flex items-center justify-center select-none">
                <svg
                  ref={statusSvgRef}
                  viewBox="0 0 200 200"
                  className="w-full h-full overflow-visible"
                  role="img"
                  aria-label="Cơ cấu 5 Trạng thái lệnh QLCL"
                >
                  <defs>
                    <filter id="qc-status-donut-glow" x="-20%" y="-20%" width="140%" height="140%">
                      <feDropShadow
                        dx="0"
                        dy="3"
                        stdDeviation="4"
                        floodColor="#0f172a"
                        floodOpacity="0.16"
                      />
                    </filter>
                  </defs>

                  <circle
                    cx="100"
                    cy="100"
                    r="66"
                    fill="none"
                    stroke="#f1f5f9"
                    strokeWidth="26"
                  />

                  {statusSlices.length === 1 ? (
                    (() => {
                      const only = statusSlices[0];
                      const isFocused = focusedStatus === only.code;
                      return (
                        <circle
                          cx="100"
                          cy="100"
                          r={isFocused ? 68 : 66}
                          fill="none"
                          stroke={only.color}
                          strokeWidth={isFocused ? 30 : 27}
                          filter={isFocused ? 'url(#qc-status-donut-glow)' : undefined}
                          className={
                            onSelectStatus
                              ? 'cursor-pointer transition-all duration-200'
                              : 'transition-all duration-200'
                          }
                          onMouseEnter={(e) => {
                            setHoveredStatus(only.code);
                            setStatusPopoverPos({ x: e.clientX, y: e.clientY });
                          }}
                          onMouseMove={(e) => setStatusPopoverPos({ x: e.clientX, y: e.clientY })}
                          onMouseLeave={() => {
                            setHoveredStatus(null);
                            setStatusPopoverPos(null);
                          }}
                          onClick={() => {
                            if (!onSelectStatus) return;
                            onSelectStatus(selectedStatus === only.code ? 'ALL' : only.code);
                          }}
                        />
                      );
                    })()
                  ) : (
                    statusSlices.map((slice) => {
                      const isFocused = focusedStatus === slice.code;
                      const isDimmed = focusedStatus !== null && !isFocused;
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
                          key={slice.code}
                          d={d}
                          fill={slice.color}
                          stroke="#ffffff"
                          strokeWidth={isFocused ? 3 : 2.5}
                          strokeLinejoin="round"
                          opacity={isDimmed ? 0.28 : 1}
                          filter={isFocused ? 'url(#qc-status-donut-glow)' : undefined}
                          className={
                            onSelectStatus
                              ? 'cursor-pointer transition-all duration-200'
                              : 'transition-all duration-200'
                          }
                          onMouseEnter={(e) => {
                            setHoveredStatus(slice.code);
                            setStatusPopoverPos({ x: e.clientX, y: e.clientY });
                          }}
                          onMouseMove={(e) => setStatusPopoverPos({ x: e.clientX, y: e.clientY })}
                          onMouseLeave={() => {
                            setHoveredStatus(null);
                            setStatusPopoverPos(null);
                          }}
                          onClick={() => {
                            if (!onSelectStatus) return;
                            onSelectStatus(selectedStatus === slice.code ? 'ALL' : slice.code);
                          }}
                        />
                      );
                    })
                  )}
                </svg>

                <DonutSweepOverlay animKey={statusDonutAnimKey} />

                {/* Tâm vòng tròn: hiển thị tổng số lệnh nổi bật */}
                {(() => {
                  const totalText = summary.total.toLocaleString('vi-VN');
                  const sizeClass =
                    totalText.length >= 7
                      ? 'text-[17px] @[440px]:text-[19px]'
                      : totalText.length >= 5
                        ? 'text-[20px] @[440px]:text-[23px]'
                        : 'text-[24px] @[440px]:text-[28px]';
                  return (
                    <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center text-center px-5">
                      <span
                        className={`${sizeClass} font-black text-slate-900 tracking-tight leading-none tabular-nums`}
                      >
                        {totalText}
                      </span>
                      <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 mt-1">
                        Lệnh
                      </span>
                    </div>
                  );
                })()}
              </div>

              {/* Chú giải 5 trạng thái đồng bộ màu với các biểu đồ khác */}
              <div className="flex-1 w-full min-w-0 space-y-1">
                {QC_STATUS_TYPES.map((st) => {
                  const count = summary.byStatus[st.code];
                  const pct = summary.total > 0 ? (count / summary.total) * 100 : 0;
                  const slice = statusSlices.find((s) => s.code === st.code);
                  const isSelected = selectedStatus === st.code;
                  const isFocused = focusedStatus === st.code;
                  const isDimmed = focusedStatus !== null && !isFocused;
                  return (
                    <button
                      key={st.code}
                      type="button"
                      onMouseEnter={() => {
                        if (!slice) return;
                        setHoveredStatus(st.code);
                        positionStatusPopoverForSlice(slice);
                      }}
                      onMouseLeave={() => {
                        setHoveredStatus(null);
                        setStatusPopoverPos(null);
                      }}
                      onClick={() => onSelectStatus?.(isSelected ? 'ALL' : st.code)}
                      title={`${st.code} - ${st.name}: ${count.toLocaleString('vi-VN')} lệnh (${formatDetailedPct(pct)})`}
                      className={`w-full flex items-center justify-between gap-2.5 px-2.5 py-1.5 rounded-xl text-left transition-all ${
                        onSelectStatus ? 'cursor-pointer' : ''
                      } ${
                        isFocused
                          ? 'bg-slate-100/95 ring-1 ring-slate-200/90 shadow-[0_1px_2px_rgba(15,23,42,0.04)]'
                          : 'hover:bg-slate-50'
                      } ${isDimmed ? 'opacity-45 hover:opacity-100' : 'opacity-100'}`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="w-2 h-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: st.color }}
                        />
                        <span
                          className={`text-xs truncate ${
                            isSelected
                              ? 'font-extrabold text-slate-900'
                              : 'font-semibold text-slate-700'
                          }`}
                        >
                          <span className="font-extrabold text-slate-900 mr-1">{st.code}</span>
                          {st.name}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0 tabular-nums">
                        <span
                          className="text-xs font-extrabold"
                          style={{ color: count > 0 ? st.color : '#94a3b8' }}
                        >
                          {count.toLocaleString('vi-VN')}
                        </span>
                        <span className="text-[11px] font-medium text-slate-400 min-w-[40px] text-right">
                          ({formatSharePct(pct)})
                        </span>
                      </div>
                    </button>
                  );
                })}
                {summary.byStatus.OTHER > 0 && (() => {
                  const otherCount = summary.byStatus.OTHER;
                  const otherPct = summary.total > 0 ? (otherCount / summary.total) * 100 : 0;
                  const otherSlice = statusSlices.find((s) => s.code === 'OTHER');
                  const isFocused = focusedStatus === 'OTHER';
                  const isDimmed = focusedStatus !== null && !isFocused;
                  return (
                    <button
                      type="button"
                      onMouseEnter={() => {
                        if (!otherSlice) return;
                        setHoveredStatus('OTHER');
                        positionStatusPopoverForSlice(otherSlice);
                      }}
                      onMouseLeave={() => {
                        setHoveredStatus(null);
                        setStatusPopoverPos(null);
                      }}
                      onClick={() => onSelectStatus?.(selectedStatus === 'OTHER' ? 'ALL' : 'OTHER')}
                      className={`w-full flex items-center justify-between gap-2.5 px-2.5 py-1.5 rounded-xl text-left transition-all ${
                        onSelectStatus ? 'cursor-pointer' : ''
                      } ${
                        isFocused ? 'bg-slate-100/95 ring-1 ring-slate-200/90' : 'hover:bg-slate-50'
                      } ${isDimmed ? 'opacity-45 hover:opacity-100' : 'opacity-100'}`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="w-2 h-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: QC_STATUS_MAP.OTHER.color }}
                        />
                        <span className="text-xs font-semibold text-slate-600 truncate">
                          Khác / Chưa rõ
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0 tabular-nums">
                        <span
                          className="text-xs font-extrabold"
                          style={{ color: QC_STATUS_MAP.OTHER.color }}
                        >
                          {otherCount.toLocaleString('vi-VN')}
                        </span>
                        <span className="text-[11px] font-medium text-slate-400 min-w-[40px] text-right">
                          ({formatSharePct(otherPct)})
                        </span>
                      </div>
                    </button>
                  );
                })()}
              </div>
            </>
          )}
        </div>

        {/* Footer đồng nhất với biểu đồ tròn trang Hàng lỗi công đoạn */}
        <div className="px-3.5 sm:px-5 py-2.5 bg-slate-50/60 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-2 min-w-0">
            {selectedStatus !== 'ALL' ? (
              <button
                type="button"
                onClick={() => onSelectStatus?.('ALL')}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-700 font-bold cursor-pointer max-w-[220px]"
              >
                <span className="truncate">
                  Đang lọc: {selectedStatus === 'OTHER' ? 'Khác' : `${selectedStatus} - ${QC_STATUS_MAP[selectedStatus].name}`}
                </span>
                <X className="w-3 h-3 shrink-0" />
              </button>
            ) : (
              <span className="text-slate-400 font-medium tabular-nums">
                {activeStatusCount}/5 trạng thái phát sinh
              </span>
            )}
          </div>

          <span className="inline-flex items-center gap-1 text-emerald-600 font-medium ml-auto">
            <MousePointerClick className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
            <span>Nhấp vào mục hoặc biểu đồ để lọc chi tiết</span>
          </span>
        </div>

        {/* Floating White Tooltip Card tự lật hướng tránh tràn mép ở mọi tỉ lệ màn hình */}
        {hoveredStatusSlice &&
          statusPopoverPos &&
          typeof document !== 'undefined' &&
          (() => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const cardW = 220;
            const cardH = 88;
            const preferRight = statusPopoverPos.x + 14 + cardW <= vw - 12;
            const left = preferRight
              ? Math.max(12, statusPopoverPos.x + 14)
              : Math.max(12, statusPopoverPos.x - cardW - 12);
            const top = Math.min(vh - cardH - 12, Math.max(12, statusPopoverPos.y - 44));
            return createPortal(
              <div
                className="fixed z-[9999] pointer-events-none"
                style={{ left: `${left}px`, top: `${top}px` }}
              >
                <div className="rounded-xl bg-white/98 backdrop-blur-md border border-slate-200 shadow-[0_10px_28px_-6px_rgba(15,23,42,0.22)] px-3 py-2 text-xs min-w-[165px] max-w-[240px]">
                  <div className="flex items-center gap-1.5 font-bold text-slate-800">
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: hoveredStatusSlice.color }}
                    />
                    <span className="truncate">{hoveredStatusSlice.label}</span>
                  </div>
                  <div className="mt-1 flex items-baseline gap-1.5 tabular-nums">
                    <span
                      className="text-sm font-black"
                      style={{ color: hoveredStatusSlice.color }}
                    >
                      {hoveredStatusSlice.count.toLocaleString('vi-VN')} lệnh
                    </span>
                    <span className="font-bold text-slate-600">
                      ({formatDetailedPct(hoveredStatusSlice.sharePct)})
                    </span>
                  </div>
                  <div className="text-[10px] font-medium text-slate-400 mt-0.5 tabular-nums">
                    Trong tổng {summary.total.toLocaleString('vi-VN')} lệnh QLCL
                  </div>
                </div>
              </div>,
              document.body
            );
          })()}
      </div>
      </>
      )}

      {showBottom && (
      <>
      {/* 3. Phân bổ 7 Loại kiểm tra HOẶC 4 Tiêu chí KSCL Phòng đo khi lọc PD (5 cols) */}
      <div className="xl:col-span-5 rounded-2xl bg-white/95 backdrop-blur-sm border border-white/40 shadow-lg p-5">
        {isPdFocused ? (
          <>
            <div className="flex items-center gap-2 mb-4">
              <div className="w-8 h-8 rounded-lg bg-cyan-100 text-cyan-700 flex items-center justify-center">
                <Microscope className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Phòng đo (PD) · 4 tiêu chí KSCL Chi tiết
                </h2>
                <p className="text-xs text-slate-500">E · SP · MSA · HC — Nhấn để lọc theo tiêu chí</p>
              </div>
            </div>

            <div className="space-y-3">
              {QC_PD_DETAIL_TYPES.map((dt) => {
                const count = summary.byPdDetail[dt.code];
                const share = summary.total > 0 ? (count / summary.total) * 100 : 0;
                const isSelected = selectedPdDetail === dt.code;
                return (
                  <button
                    key={dt.code}
                    type="button"
                    onClick={() => onSelectPdDetail?.(isSelected ? 'ALL' : dt.code)}
                    className={`w-full text-left p-3 rounded-xl border transition cursor-pointer ${
                      isSelected
                        ? 'bg-cyan-50/90 border-cyan-500 shadow-sm'
                        : 'bg-slate-50/80 border-slate-100 hover:bg-slate-100/80'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs mb-1.5">
                      <span className="font-bold text-slate-800 truncate">{dt.fullLabel}</span>
                      <span className="flex items-center gap-2 tabular-nums shrink-0">
                        <span className="text-slate-500">{share.toFixed(1)}%</span>
                        <span className="font-extrabold text-slate-900">
                          {count.toLocaleString('vi-VN')} lệnh
                        </span>
                      </span>
                    </div>
                    <div className="h-2.5 w-full rounded-full bg-slate-200/80 overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all duration-500"
                        style={{
                          width: `${count > 0 ? Math.max(4, share) : 0}%`,
                          backgroundColor: dt.color,
                        }}
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center gap-2 mb-4">
              <div className="w-8 h-8 rounded-lg bg-indigo-100 text-indigo-700 flex items-center justify-center">
                <Layers className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-bold text-slate-900">Phân bổ theo 7 Loại kiểm tra</h2>
                <p className="text-xs text-slate-500">I · P · O · G · R · PD · SX — Nhấn để lọc</p>
              </div>
            </div>

            <div className="space-y-2.5">
              {QC_INSPECTION_TYPES.map((tp) => {
                const count = summary.byInspection[tp.code];
                const share = summary.total > 0 ? (count / summary.total) * 100 : 0;
                const isSelected = selectedInspection === tp.code;
                return (
                  <button
                    key={tp.code}
                    type="button"
                    onClick={() => onSelectInspection?.(isSelected ? 'ALL' : tp.code)}
                    className={`w-full text-left p-2.5 rounded-xl border transition ${
                      onSelectInspection ? 'cursor-pointer' : ''
                    } ${
                      isSelected
                        ? 'bg-sky-50/90 border-sky-400 shadow-sm'
                        : 'bg-slate-50/70 border-slate-100 hover:bg-slate-100/70'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs mb-1.5">
                      <span className="font-bold text-slate-800 truncate" title={tp.fullLabel}>
                        {tp.fullLabel}
                      </span>
                      <div className="flex items-center gap-2 tabular-nums shrink-0">
                        <span className="text-slate-500">{share.toFixed(1)}%</span>
                        <span className="font-extrabold text-slate-900">
                          {count.toLocaleString('vi-VN')}
                        </span>
                      </div>
                    </div>
                    <div className="h-2 w-full rounded-full bg-slate-200/80 overflow-hidden">
                      <div
                        className="h-full rounded-full transition-all duration-500"
                        style={{
                          width: `${count > 0 ? Math.max(3, share) : 0}%`,
                          backgroundColor: tp.color,
                        }}
                      />
                    </div>
                  </button>
                );
              })}
              {summary.byInspection.OTHER > 0 && (
                <div className="flex items-center justify-between px-2.5 py-1.5 text-xs text-slate-500 bg-slate-50 rounded-lg">
                  <span>Khác / Chưa phân loại</span>
                  <strong className="tabular-nums text-slate-700">
                    {summary.byInspection.OTHER.toLocaleString('vi-VN')}
                  </strong>
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* 4. Phân tích chi tiết theo chiều dữ liệu (7 cols) */}
      <div className="xl:col-span-7 rounded-2xl bg-white/95 backdrop-blur-sm border border-white/40 shadow-lg p-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-teal-100 text-teal-700 flex items-center justify-center">
              <BarChart3 className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-slate-900">Phân tích theo chiều dữ liệu</h2>
              <p className="text-xs text-slate-500">Top 8 nhóm phát sinh lệnh QLCL & tỷ lệ hoàn tất (2+3)</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1 bg-slate-100 p-1 rounded-xl">
            {DIMENSION_TABS.map((tab) => (
              <button
                key={tab.key}
                type="button"
                onClick={() => setDimension(tab.key)}
                className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition cursor-pointer ${
                  dimension === tab.key
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-2.5">
          {dimensionBreakdown.length === 0 ? (
            <p className="text-sm text-slate-400 py-8 text-center">Chưa có dữ liệu</p>
          ) : (
            dimensionBreakdown.slice(0, 8).map((item) => {
              const maxCount = Math.max(1, dimensionBreakdown[0].total);
              const totalPct = (item.total / maxCount) * 100;
              const seg = (n: number) => (item.total > 0 ? (n / item.total) * 100 : 0);

              return (
                <div key={item.key} className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-slate-700 truncate" title={item.label}>
                      {item.label}
                    </span>
                    <div className="flex items-center gap-2.5 tabular-nums shrink-0">
                      <span className="text-emerald-700 font-medium">
                        {item.completed} xong ({item.completionRate.toFixed(0)}%)
                      </span>
                      {item.s1 > 0 && (
                        <span className="text-amber-600 font-medium">{item.s1} khởi tạo</span>
                      )}
                      <span className="font-extrabold text-slate-900 w-10 text-right">
                        {item.total.toLocaleString('vi-VN')}
                      </span>
                    </div>
                  </div>
                  <div className="h-2.5 w-full rounded-full bg-slate-100 overflow-hidden">
                    <div
                      className="h-full rounded-full overflow-hidden flex transition-all duration-500"
                      style={{ width: `${Math.max(4, totalPct)}%` }}
                    >
                      {item.s3 > 0 && (
                        <div style={{ width: `${seg(item.s3)}%`, backgroundColor: QC_STATUS_MAP['3'].color }} />
                      )}
                      {item.s2 > 0 && (
                        <div style={{ width: `${seg(item.s2)}%`, backgroundColor: QC_STATUS_MAP['2'].color }} />
                      )}
                      {item.s5 > 0 && (
                        <div style={{ width: `${seg(item.s5)}%`, backgroundColor: QC_STATUS_MAP['5'].color }} />
                      )}
                      {item.s4 > 0 && (
                        <div style={{ width: `${seg(item.s4)}%`, backgroundColor: QC_STATUS_MAP['4'].color }} />
                      )}
                      {item.s1 > 0 && (
                        <div style={{ width: `${seg(item.s1)}%`, backgroundColor: QC_STATUS_MAP['1'].color }} />
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
      </>
      )}
    </section>
  );
}
