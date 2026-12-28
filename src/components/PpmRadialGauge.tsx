import { useId } from 'react';

function formatPpm(ppm: number | null): string {
  if (ppm === null) return '—';
  if (ppm >= 1000) return Math.round(ppm).toLocaleString('vi-VN');
  return ppm.toLocaleString('vi-VN', { maximumFractionDigits: 1 });
}

interface PpmRadialGaugeProps {
  ppm: number | null;
  target: number;
  isWithinTarget: boolean | null;
}

/** Đồng hồ cung tròn bán nguyệt đo PPM so với ngưỡng mục tiêu (mặc định 200 PPM) */
export function PpmRadialGauge({ ppm, target, isWithinTarget }: PpmRadialGaugeProps) {
  const uid = useId().replace(/:/g, '');
  const safeGradId = `ppmSafeGrad-${uid}`;
  const warnGradId = `ppmWarnGrad-${uid}`;

  // Keep the target near the middle of the scale for small targets such as scrap PPM.
  // For the factory NG target (200), this still gives the existing 0–400 scale.
  const gaugeMax = Math.max(target * 2, (ppm ?? 0) * 1.15, 1);
  const clampedPpm = ppm === null ? 0 : Math.min(gaugeMax, Math.max(0, ppm));
  const valueRatio = clampedPpm / gaugeMax;
  const targetRatio = Math.min(0.95, Math.max(0.05, target / gaugeMax));

  // Cung bán nguyệt tâm (130, 122), bán kính 92, từ 180° (trái) sang 0° (phải)
  const cx = 130;
  const cy = 122;
  const r = 92;
  const arcLen = Math.PI * r;
  const dashValue = Math.max(ppm !== null && ppm > 0 ? 6 : 0, valueRatio * arcLen);

  // Tọa độ vạch Target trên cung tròn
  const targetAngle = Math.PI * (1 - targetRatio);
  const innerX = cx + (r - 12) * Math.cos(targetAngle);
  const innerY = cy - (r - 12) * Math.sin(targetAngle);
  const outerX = cx + (r + 12) * Math.cos(targetAngle);
  const outerY = cy - (r + 12) * Math.sin(targetAngle);

  // Tọa độ chấm sáng đầu kim giá trị
  const valAngle = Math.PI * (1 - valueRatio);
  const dotX = cx + r * Math.cos(valAngle);
  const dotY = cy - r * Math.sin(valAngle);

  const arcPath = `M ${cx - r} ${cy} A ${r} ${r} 0 0 1 ${cx + r} ${cy}`;

  return (
    <div className="relative flex flex-col items-center">
      <svg viewBox="0 0 260 142" className="w-full max-w-[268px] overflow-visible">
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

        {/* Nền cung tròn */}
        <path
          d={arcPath}
          fill="none"
          stroke="rgba(255,255,255,0.12)"
          strokeWidth="16"
          strokeLinecap="round"
        />

        {/* Vùng an toàn mờ (0 -> Target) */}
        <path
          d={arcPath}
          fill="none"
          stroke="rgba(16,185,129,0.22)"
          strokeWidth="16"
          strokeDasharray={`${targetRatio * arcLen} ${arcLen}`}
          strokeLinecap="butt"
        />

        {/* Thanh giá trị PPM thực tế */}
        {ppm !== null && (
          <path
            d={arcPath}
            fill="none"
            stroke={isWithinTarget ? `url(#${safeGradId})` : `url(#${warnGradId})`}
            strokeWidth="16"
            strokeLinecap="round"
            strokeDasharray={`${dashValue} ${arcLen}`}
            className="transition-all duration-700"
          />
        )}

        {/* Vạch Target màu vàng nổi bật */}
        <line
          x1={innerX}
          y1={innerY}
          x2={outerX}
          y2={outerY}
          stroke="#fcd34d"
          strokeWidth="3"
          strokeLinecap="round"
        />

        {/* Điểm sáng ở đầu giá trị hiện tại */}
        {ppm !== null && (
          <circle
            cx={dotX}
            cy={dotY}
            r="5.5"
            fill="#ffffff"
            stroke={isWithinTarget ? '#10b981' : '#f43f5e'}
            strokeWidth="3"
          />
        )}

        {/* Nhãn mốc 0 / Target / Max */}
        <text
          x="32"
          y="138"
          textAnchor="middle"
          fill="rgba(186,230,253,0.7)"
          fontSize="10"
          fontWeight="600"
        >
          0
        </text>
        <text
          x={cx + (r + 18) * Math.cos(targetAngle)}
          y={Math.max(12, cy - (r + 18) * Math.sin(targetAngle))}
          textAnchor="middle"
          fill="#fde68a"
          fontSize="10.5"
          fontWeight="700"
        >
          Target {target.toLocaleString('vi-VN')}
        </text>
        <text
          x="228"
          y="138"
          textAnchor="middle"
          fill="rgba(186,230,253,0.7)"
          fontSize="10"
          fontWeight="600"
        >
          {Math.round(gaugeMax).toLocaleString('vi-VN')}
        </text>
      </svg>

      {/* Số PPM lớn ngay tâm cung tròn */}
      <div className="-mt-[68px] text-center pointer-events-none">
        <div
          className={`text-4xl sm:text-[42px] font-black tracking-tight tabular-nums leading-none ${
            ppm === null
              ? 'text-slate-300'
              : isWithinTarget
                ? 'text-emerald-400'
                : 'text-rose-400'
          }`}
        >
          {formatPpm(ppm)}
        </div>
        <div className="text-xs font-bold uppercase tracking-widest text-sky-200/80 mt-1">PPM</div>
      </div>
    </div>
  );
}
