import {
  CheckCircle2,
  ClipboardList,
  Clock3,
  FilePlus2,
  ListChecks,
  Lock,
} from 'lucide-react';
import type { QcStatusCode, QcSummaryMetrics } from '../types/qc';

interface KpiCardsProps {
  summary: QcSummaryMetrics;
  totalAvailable?: number | null;
  activeStatusFilter?: QcStatusCode | 'ALL';
  onSelectStatus?: (status: QcStatusCode | 'ALL') => void;
}

export function KpiCards({
  summary,
  totalAvailable = null,
  activeStatusFilter = 'ALL',
  onSelectStatus,
}: KpiCardsProps) {
  const total = summary.total;
  const pct = (n: number) => (total > 0 ? (n / total) * 100 : 0);

  const cards = [
    {
      id: 'total',
      title: 'Tổng lệnh quản lý CL',
      value: total.toLocaleString('vi-VN'),
      badge: `${summary.completionRate.toFixed(1)}% xong`,
      badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      sub:
        totalAvailable !== null && totalAvailable > total
          ? `Hiển thị ${total.toLocaleString('vi-VN')} / ${totalAvailable.toLocaleString('vi-VN')} lệnh`
          : `Đã yêu cầu kiểm tra: ${summary.requestedCount.toLocaleString('vi-VN')} lệnh`,
      icon: ClipboardList,
      iconBg: 'bg-slate-900 text-white',
      topAccent: 'from-slate-800 to-sky-600',
      accentBar: 'bg-sky-600',
      progress: Math.min(100, summary.completionRate),
      clickStatus: 'ALL' as const,
      isActive: activeStatusFilter === 'ALL',
    },
    {
      id: 's1',
      title: '1 · Khởi tạo',
      value: summary.byStatus['1'].toLocaleString('vi-VN'),
      badge: `${pct(summary.byStatus['1']).toFixed(1)}%`,
      badgeClass: 'bg-amber-50 text-amber-700 border-amber-200',
      sub: 'Chờ tiếp nhận kiểm tra',
      icon: FilePlus2,
      iconBg: 'bg-amber-50 text-amber-700 border border-amber-100',
      topAccent: 'from-amber-400 to-orange-400',
      accentBar: 'bg-amber-500',
      progress: pct(summary.byStatus['1']),
      clickStatus: '1' as const,
      isActive: activeStatusFilter === '1',
    },
    {
      id: 's2',
      title: '2 · Đã kiểm tra',
      value: summary.byStatus['2'].toLocaleString('vi-VN'),
      badge: `${pct(summary.byStatus['2']).toFixed(1)}%`,
      badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      sub: 'Đã hoàn thành kiểm tra',
      icon: CheckCircle2,
      iconBg: 'bg-emerald-50 text-emerald-700 border border-emerald-100',
      topAccent: 'from-emerald-500 to-teal-400',
      accentBar: 'bg-emerald-500',
      progress: pct(summary.byStatus['2']),
      clickStatus: '2' as const,
      isActive: activeStatusFilter === '2',
    },
    {
      id: 's3',
      title: '3 · Đã đóng',
      value: summary.byStatus['3'].toLocaleString('vi-VN'),
      badge: `${pct(summary.byStatus['3']).toFixed(1)}%`,
      badgeClass: 'bg-teal-50 text-teal-700 border-teal-200',
      sub: 'Lệnh đã hoàn tất & đóng',
      icon: Lock,
      iconBg: 'bg-teal-50 text-teal-700 border border-teal-100',
      topAccent: 'from-teal-500 to-cyan-500',
      accentBar: 'bg-teal-600',
      progress: pct(summary.byStatus['3']),
      clickStatus: '3' as const,
      isActive: activeStatusFilter === '3',
    },
    {
      id: 's4',
      title: '4 · Đang kiểm tra',
      value: summary.byStatus['4'].toLocaleString('vi-VN'),
      badge: `${pct(summary.byStatus['4']).toFixed(1)}%`,
      badgeClass: 'bg-sky-50 text-sky-700 border-sky-200',
      sub: 'Đang thực hiện kiểm soát',
      icon: Clock3,
      iconBg: 'bg-sky-50 text-sky-700 border border-sky-100',
      topAccent: 'from-sky-500 to-blue-500',
      accentBar: 'bg-sky-500',
      progress: pct(summary.byStatus['4']),
      clickStatus: '4' as const,
      isActive: activeStatusFilter === '4',
    },
    {
      id: 's5',
      title: '5 · Kiểm tra 1 phần',
      value: summary.byStatus['5'].toLocaleString('vi-VN'),
      badge: `${pct(summary.byStatus['5']).toFixed(1)}%`,
      badgeClass: 'bg-violet-50 text-violet-700 border-violet-200',
      sub: 'Hoàn thành một phần tiêu chí',
      icon: ListChecks,
      iconBg: 'bg-violet-50 text-violet-700 border border-violet-100',
      topAccent: 'from-violet-500 to-purple-500',
      accentBar: 'bg-violet-500',
      progress: pct(summary.byStatus['5']),
      clickStatus: '5' as const,
      isActive: activeStatusFilter === '5',
    },
  ];

  return (
    <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6 gap-3">
      {cards.map((card) => {
        const Icon = card.icon;
        const clickable = Boolean(onSelectStatus);
        return (
          <div
            key={card.id}
            onClick={() => {
              if (!onSelectStatus) return;
              if (card.clickStatus === 'ALL') {
                onSelectStatus('ALL');
              } else {
                onSelectStatus(activeStatusFilter === card.clickStatus ? 'ALL' : card.clickStatus);
              }
            }}
            className={`relative overflow-hidden rounded-2xl bg-white/95 backdrop-blur-sm p-4 shadow-lg border transition-all ${
              clickable ? 'cursor-pointer hover:-translate-y-0.5 hover:shadow-xl' : ''
            } ${
              card.isActive && card.clickStatus !== 'ALL'
                ? 'border-sky-500 ring-2 ring-sky-400/40'
                : 'border-white/50'
            }`}
          >
            <div className={`absolute top-0 left-0 right-0 h-1 bg-gradient-to-r ${card.topAccent}`} />

            <div className="flex items-start justify-between gap-2 pt-0.5">
              <div className="min-w-0">
                <p className="text-xs font-bold text-slate-500 truncate">{card.title}</p>
                <p className="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight tabular-nums mt-1">
                  {card.value}
                </p>
              </div>
              <div
                className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${card.iconBg}`}
              >
                <Icon className="w-4 h-4" />
              </div>
            </div>

            <div className="mt-3 h-1.5 w-full rounded-full bg-slate-100 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-500 ${card.accentBar}`}
                style={{ width: `${Math.max(card.progress > 0 ? 4 : 0, Math.round(card.progress))}%` }}
              />
            </div>

            <div className="mt-2.5 flex items-center justify-between gap-1.5">
              <p className="text-[11px] text-slate-500 leading-snug truncate">{card.sub}</p>
              <span
                className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold border tabular-nums shrink-0 ${card.badgeClass}`}
              >
                {card.badge}
              </span>
            </div>
          </div>
        );
      })}
    </section>
  );
}
