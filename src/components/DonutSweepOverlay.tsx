interface DonutSweepOverlayProps {
  animKey: string;
}

/**
 * Lớp phủ quét vòng tròn Donut bằng 2 nửa xoay GPU Compositor (chỉ animate `transform` + `opacity`).
 * Hoàn toàn không bị khựng bởi CPU rasterize SVG `<mask>` hoặc main-thread React/IndexedDB.
 */
export function DonutSweepOverlay({ animKey }: DonutSweepOverlayProps) {
  return (
    <div key={animKey} aria-hidden="true" className="pointer-events-none absolute inset-0">
      {/* Nửa phải (0° -> 180°) */}
      <div className="absolute inset-0" style={{ clipPath: 'inset(0 0 0 50%)' }}>
        <svg viewBox="0 0 200 200" className="w-full h-full donut-cover-right">
          <path
            d="M 100 6 A 94 94 0 0 1 100 194 L 100 144 A 44 44 0 0 0 100 56 Z"
            fill="#ffffff"
          />
          <path
            d="M 100 34 A 66 66 0 0 1 100 166"
            fill="none"
            stroke="#f1f5f9"
            strokeWidth="26"
          />
        </svg>
      </div>

      {/* Nửa trái (180° -> 360°) */}
      <div className="absolute inset-0" style={{ clipPath: 'inset(0 50% 0 0)' }}>
        <svg viewBox="0 0 200 200" className="w-full h-full donut-cover-left">
          <path
            d="M 100 194 A 94 94 0 0 1 100 6 L 100 56 A 44 44 0 0 0 100 144 Z"
            fill="#ffffff"
          />
          <path
            d="M 100 166 A 66 66 0 0 1 100 34"
            fill="none"
            stroke="#f1f5f9"
            strokeWidth="26"
          />
        </svg>
      </div>
    </div>
  );
}
