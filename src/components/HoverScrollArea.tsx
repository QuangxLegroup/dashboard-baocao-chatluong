import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

interface HoverScrollAreaProps {
  children: ReactNode;
  /** Thay đổi giá trị này khi số lượng cột/chiều rộng nội dung đổi để đo lại thanh kéo */
  contentKey?: string | number;
  onScroll?: () => void;
  onMouseLeave?: () => void;
}

/**
 * Vùng cuộn ngang ẩn thanh cuộn mặc định của trình duyệt và dùng thanh kéo riêng:
 * - Bình thường ẩn hoàn toàn (opacity-0).
 * - Chỉ hiện lên khi di chuột vào đúng vị trí thanh kéo ở đáy (hoặc lúc đang kéo / cuộn ngang).
 * - Lập tức ẩn đi khi di chuột ra ngoài (khắc phục triệt để lỗi không ẩn lại của Chromium trên Windows).
 */
export function HoverScrollArea({
  children,
  contentKey,
  onScroll,
  onMouseLeave,
}: HoverScrollAreaProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const peekTimerRef = useRef<number | null>(null);
  const dragRef = useRef<{ startX: number; startScrollLeft: number } | null>(null);

  const [metrics, setMetrics] = useState({
    hasOverflow: false,
    thumbWidthPct: 100,
    thumbLeftPct: 0,
  });
  const [zoneHovered, setZoneHovered] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [peeking, setPeeking] = useState(false);

  const syncMetrics = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const { scrollWidth, clientWidth, scrollLeft } = el;
    const maxScroll = Math.max(0, scrollWidth - clientWidth);
    const hasOverflow = maxScroll > 2;
    const thumbWidthPct = hasOverflow ? Math.max(12, (clientWidth / scrollWidth) * 100) : 100;
    const thumbLeftPct =
      hasOverflow && maxScroll > 0 ? (scrollLeft / maxScroll) * (100 - thumbWidthPct) : 0;
    setMetrics((prev) =>
      prev.hasOverflow === hasOverflow &&
      Math.abs(prev.thumbWidthPct - thumbWidthPct) < 0.1 &&
      Math.abs(prev.thumbLeftPct - thumbLeftPct) < 0.1
        ? prev
        : { hasOverflow, thumbWidthPct, thumbLeftPct }
    );
  }, []);

  useEffect(() => {
    const raf = window.requestAnimationFrame(syncMetrics);
    return () => window.cancelAnimationFrame(raf);
  }, [contentKey, syncMetrics]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    syncMetrics();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', syncMetrics);
      return () => window.removeEventListener('resize', syncMetrics);
    }
    const ro = new ResizeObserver(syncMetrics);
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncMetrics, contentKey]);

  useEffect(() => {
    return () => {
      if (peekTimerRef.current !== null) {
        window.clearTimeout(peekTimerRef.current);
      }
    };
  }, []);

  const handleScroll = useCallback(() => {
    onScroll?.();
    syncMetrics();
    setPeeking(true);
    if (peekTimerRef.current !== null) {
      window.clearTimeout(peekTimerRef.current);
    }
    peekTimerRef.current = window.setTimeout(() => {
      setPeeking(false);
      peekTimerRef.current = null;
    }, 850);
  }, [onScroll, syncMetrics]);

  const handleTrackPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const scrollEl = scrollRef.current;
      const trackEl = trackRef.current;
      if (!scrollEl || !trackEl || !metrics.hasOverflow) return;
      const rect = trackEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      const maxScroll = Math.max(1, scrollEl.scrollWidth - scrollEl.clientWidth);
      const clickRatio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const thumbRatio = metrics.thumbWidthPct / 100;
      const targetRatio = Math.min(
        1,
        Math.max(0, (clickRatio - thumbRatio / 2) / Math.max(0.01, 1 - thumbRatio))
      );
      scrollEl.scrollLeft = targetRatio * maxScroll;
      syncMetrics();
    },
    [metrics.hasOverflow, metrics.thumbWidthPct, syncMetrics]
  );

  const handleThumbPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { startX: e.clientX, startScrollLeft: scrollEl.scrollLeft };
    setDragging(true);
  }, []);

  const handleThumbPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragRef.current) return;
      const scrollEl = scrollRef.current;
      const trackEl = trackRef.current;
      if (!scrollEl || !trackEl) return;
      const maxScroll = Math.max(0, scrollEl.scrollWidth - scrollEl.clientWidth);
      if (maxScroll <= 0) return;
      const usableTrackPx = Math.max(1, trackEl.clientWidth * (1 - metrics.thumbWidthPct / 100));
      const deltaX = e.clientX - dragRef.current.startX;
      scrollEl.scrollLeft = Math.min(
        maxScroll,
        Math.max(0, dragRef.current.startScrollLeft + (deltaX / usableTrackPx) * maxScroll)
      );
      syncMetrics();
    },
    [metrics.thumbWidthPct, syncMetrics]
  );

  const handleThumbPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) {
      dragRef.current = null;
      setDragging(false);
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    }
  }, []);

  const showBar = metrics.hasOverflow && (zoneHovered || dragging || peeking);

  return (
    <div className="flex flex-col">
      <div
        ref={scrollRef}
        className="overflow-x-auto no-scrollbar pb-1"
        onScroll={handleScroll}
        onMouseLeave={onMouseLeave}
      >
        {children}
      </div>

      {metrics.hasOverflow && (
        <div
          className="px-2 pt-1.5 pb-0.5 select-none"
          onMouseEnter={() => setZoneHovered(true)}
          onMouseLeave={() => setZoneHovered(false)}
        >
          <div
            ref={trackRef}
            onPointerDown={handleTrackPointerDown}
            className={`relative h-2 rounded-full bg-slate-200/80 transition-opacity duration-200 cursor-pointer ${
              showBar ? 'opacity-100' : 'opacity-0'
            }`}
          >
            <div
              onPointerDown={handleThumbPointerDown}
              onPointerMove={handleThumbPointerMove}
              onPointerUp={handleThumbPointerUp}
              onPointerCancel={handleThumbPointerUp}
              className={`absolute top-0 bottom-0 rounded-full transition-colors ${
                dragging
                  ? 'bg-slate-600 cursor-grabbing'
                  : 'bg-slate-400 hover:bg-slate-500 cursor-grab'
              }`}
              style={{
                width: `${metrics.thumbWidthPct}%`,
                left: `${metrics.thumbLeftPct}%`,
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
