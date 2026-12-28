import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export interface TooltipAnchor {
  x: number;
  top: number;
  bottom: number;
}

interface FloatingChartTooltipProps {
  anchor: TooltipAnchor | null;
  tooltipKey?: string;
  onDismiss?: () => void;
  children: ReactNode;
}

interface ComputedPosition {
  left: number;
  top: number;
  placement: 'top' | 'bottom';
  caretLeft: number;
}

const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 10;

/**
 * Tooltip nổi render qua React Portal vào `document.body` (position: fixed).
 * Tránh hoàn toàn tình trạng bị cắt (clip) bởi container `overflow-x-auto`
 * hoặc containing block của `backdrop-blur-sm` trên các thẻ biểu đồ.
 */
export function FloatingChartTooltip({
  anchor,
  tooltipKey,
  onDismiss,
  children,
}: FloatingChartTooltipProps) {
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<ComputedPosition | null>(null);

  useLayoutEffect(() => {
    if (!anchor || !tooltipRef.current) {
      setPos(null);
      return;
    }

    const rect = tooltipRef.current.getBoundingClientRect();
    const width = rect.width;
    const height = rect.height;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Clamping theo chiều ngang để không bị khuất mép trái/phải màn hình
    const rawLeft = anchor.x - width / 2;
    const maxLeft = Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN);
    const left = Math.min(Math.max(VIEWPORT_MARGIN, rawLeft), maxLeft);

    // Ưu tiên hiển thị phía trên cột; tự lật xuống dưới nếu sát mép trên viewport
    const topAbove = anchor.top - ANCHOR_GAP - height;
    const topBelow = anchor.bottom + ANCHOR_GAP;

    let placement: 'top' | 'bottom' = 'top';
    let top = topAbove;

    if (topAbove < VIEWPORT_MARGIN) {
      if (topBelow + height <= vh - VIEWPORT_MARGIN) {
        placement = 'bottom';
        top = topBelow;
      } else {
        // Màn hình quá thấp: đặt ở phía còn nhiều không gian hơn và kẹp trong viewport
        const spaceAbove = anchor.top - VIEWPORT_MARGIN;
        const spaceBelow = vh - anchor.bottom - VIEWPORT_MARGIN;
        if (spaceBelow > spaceAbove) {
          placement = 'bottom';
          top = Math.min(topBelow, Math.max(VIEWPORT_MARGIN, vh - height - VIEWPORT_MARGIN));
        } else {
          placement = 'top';
          top = VIEWPORT_MARGIN;
        }
      }
    }

    const caretLeft = Math.min(Math.max(14, anchor.x - left), Math.max(14, width - 14));

    setPos({ left, top, placement, caretLeft });
  }, [anchor, tooltipKey]);

  useEffect(() => {
    if (!anchor || !onDismiss) return;
    const handleDismiss = () => onDismiss();
    window.addEventListener('scroll', handleDismiss, true);
    window.addEventListener('resize', handleDismiss);
    return () => {
      window.removeEventListener('scroll', handleDismiss, true);
      window.removeEventListener('resize', handleDismiss);
    };
  }, [anchor, onDismiss]);

  if (!anchor || typeof document === 'undefined') return null;

  return createPortal(
    <div
      ref={tooltipRef}
      role="tooltip"
      className="pointer-events-none fixed z-[9999] bg-slate-900/95 backdrop-blur-md text-white text-xs rounded-xl px-3 py-2.5 shadow-2xl border border-slate-700/80 whitespace-nowrap transition-opacity duration-100"
      style={{
        left: pos ? `${pos.left}px` : '-9999px',
        top: pos ? `${pos.top}px` : '-9999px',
        opacity: pos ? 1 : 0,
      }}
    >
      {children}
      {pos && (
        <span
          aria-hidden="true"
          className={`absolute w-2.5 h-2.5 rotate-45 bg-slate-900 border-slate-700/80 ${
            pos.placement === 'top'
              ? '-bottom-[5px] border-r border-b'
              : '-top-[5px] border-l border-t'
          }`}
          style={{ left: `${pos.caretLeft - 5}px` }}
        />
      )}
    </div>,
    document.body
  );
}
