import { useMemo } from 'react';
import { ArrowRight, Microscope } from 'lucide-react';
import {
  QC_INSPECTION_TYPES,
  QC_PD_DETAIL_TYPES,
  QC_STATUS_MAP,
  QC_STATUS_TYPES,
} from '../constants/qcDefinitions';
import type {
  DatePreset,
  QcInspectionCode,
  QcOrder,
  QcPdDetailCode,
  QcStatusCode,
} from '../types/qc';
import {
  computeQcSummaryAndDailyTrend,
  filterOrdersByDate,
  resolveDateBounds,
} from '../utils/qcAnalytics';
import { ChartsSection } from './ChartsSection';
import { DatePeriodFilter, type DatePeriodValue } from './DatePeriodFilter';
import { KpiCards } from './KpiCards';

interface FactoryOverviewDashboardProps {
  orders: QcOrder[];
  totalAvailable: number | null;
  datePreset: DatePreset;
  dateMonth?: number;
  dateYear?: number;
  dateFrom: string;
  dateTo: string;
  onChangeDate: (next: DatePeriodValue) => void;
  onDrillDown: (target: {
    inspectionCode?: QcInspectionCode | 'ALL';
    detailCode?: QcPdDetailCode | 'ALL';
    statusCode?: QcStatusCode | 'ALL';
  }) => void;
}

export function FactoryOverviewDashboard({
  orders,
  totalAvailable,
  datePreset,
  dateMonth,
  dateYear,
  dateFrom,
  dateTo,
  onChangeDate,
  onDrillDown,
}: FactoryOverviewDashboardProps) {
  const scopedOrders = useMemo(
    () => filterOrdersByDate(orders, datePreset, dateFrom, dateTo, dateMonth, dateYear),
    [orders, datePreset, dateFrom, dateTo, dateMonth, dateYear]
  );

  const dateBounds = useMemo(
    () => resolveDateBounds(datePreset, dateFrom, dateTo, dateMonth, dateYear),
    [datePreset, dateFrom, dateTo, dateMonth, dateYear]
  );

  const { summary, dailyTrend } = useMemo(
    () => computeQcSummaryAndDailyTrend(scopedOrders, 62, dateBounds),
    [scopedOrders, dateBounds]
  );

  // Gom ma trận, mã chưa phân loại và chi tiết PD trong một lượt duyệt.
  const { typeMatrix, otherOrdersInfo, pdDetailCards } = useMemo(() => {
    type Counts = {
      total: number;
      s1: number;
      s2: number;
      s3: number;
      s4: number;
      s5: number;
      completionRate: number;
    };
    const createCounts = (): Counts => ({
      total: 0,
      s1: 0,
      s2: 0,
      s3: 0,
      s4: 0,
      s5: 0,
      completionRate: 0,
    });
    const typeCounts = new Map<QcOrder['inspectionCode'], Counts>(
      QC_INSPECTION_TYPES.map((type) => [type.code, createCounts()] as const)
    );
    const pdCounts = new Map<QcOrder['detailCode'], Counts>(
      QC_PD_DETAIL_TYPES.map((type) => [type.code, createCounts()] as const)
    );
    const otherCounts = createCounts();
    const otherRawCounts = new Map<string, number>();

    const addOrder = (counts: Counts, statusCode: QcOrder['statusCode']) => {
      counts.total += 1;
      if (statusCode === '1') counts.s1 += 1;
      else if (statusCode === '2') counts.s2 += 1;
      else if (statusCode === '3') counts.s3 += 1;
      else if (statusCode === '4') counts.s4 += 1;
      else if (statusCode === '5') counts.s5 += 1;
    };

    for (const order of scopedOrders) {
      const typeBucket = typeCounts.get(order.inspectionCode);
      if (typeBucket) addOrder(typeBucket, order.statusCode);
      if (order.inspectionCode === 'OTHER') {
        addOrder(otherCounts, order.statusCode);
        const label = order.inspectionRaw || '(trống)';
        otherRawCounts.set(label, (otherRawCounts.get(label) || 0) + 1);
      }
      if (order.inspectionCode === 'PD') {
        const pdBucket = pdCounts.get(order.detailCode);
        if (pdBucket) addOrder(pdBucket, order.statusCode);
      }
    }

    const withCompletionRate = (counts: Counts): Counts => ({
      ...counts,
      completionRate:
        counts.total > 0 ? ((counts.s2 + counts.s3) / counts.total) * 100 : 0,
    });
    const topRawCodes = Array.from(otherRawCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([key, count]) => `${key} (${count})`);

    return {
      typeMatrix: QC_INSPECTION_TYPES.map((def) => ({
        def,
        ...withCompletionRate(typeCounts.get(def.code) || createCounts()),
      })),
      otherOrdersInfo: { ...withCompletionRate(otherCounts), topRawCodes },
      pdDetailCards: QC_PD_DETAIL_TYPES.map((def) => ({
        def,
        ...withCompletionRate(pdCounts.get(def.code) || createCounts()),
      })),
    };
  }, [scopedOrders]);

  const renderStatusCell = (
    count: number,
    activeClass: string,
    inspectionCode: QcInspectionCode,
    statusCode: QcStatusCode
  ) => (
    <td className="py-3 px-3 text-right tabular-nums">
      {count > 0 ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onDrillDown({ inspectionCode, statusCode });
          }}
          className={`px-2 py-0.5 rounded-md font-bold hover:bg-sky-100/80 transition cursor-pointer ${activeClass}`}
          title="Nhấn để lọc đúng nhóm lệnh này"
        >
          {count.toLocaleString('vi-VN')}
        </button>
      ) : (
        <span className="text-slate-400 font-normal">0</span>
      )}
    </td>
  );

  return (
    <div className="space-y-4">
      {/* Bộ lọc kỳ báo cáo */}
      <section className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 shadow-lg px-5 py-3.5 flex flex-col lg:flex-row lg:items-center lg:justify-start gap-3">
        <DatePeriodFilter
          label="Kỳ báo cáo:"
          datePreset={datePreset}
          dateMonth={dateMonth}
          dateYear={dateYear}
          dateFrom={dateFrom}
          dateTo={dateTo}
          onChange={onChangeDate}
        />
      </section>

      {/* Biểu đồ Xu hướng theo ngày & Cơ cấu 5 Trạng thái (nằm trên nhóm thẻ KPI) */}
      <ChartsSection
        orders={scopedOrders}
        summary={summary}
        dailyTrend={dailyTrend}
        selectedInspection="ALL"
        selectedPdDetail="ALL"
        selectedStatus="ALL"
        sections="top"
        onSelectStatus={(st) => onDrillDown({ inspectionCode: 'ALL', statusCode: st })}
        onSelectInspection={(code) => onDrillDown({ inspectionCode: code, statusCode: 'ALL' })}
      />

      {/* 6 KPI Cards Toàn Nhà Máy (Tổng + 5 Trạng thái) */}
      <KpiCards
        summary={summary}
        totalAvailable={datePreset === 'all' ? totalAvailable : null}
        onSelectStatus={(st) => onDrillDown({ inspectionCode: 'ALL', statusCode: st })}
      />

      {/* Ma trận 7 Loại kiểm tra × 5 Trạng thái */}
      <section className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 shadow-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-slate-900">
              Ma trận Toàn nhà máy: 7 Loại kiểm tra × 5 Trạng thái
            </h3>
            <p className="text-xs text-slate-500">
              Phân bổ trực quan khối lượng lệnh theo từng khối kiểm soát
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {otherOrdersInfo.total > 0 && (
              <span className="px-2.5 py-1 rounded-lg bg-amber-50 text-amber-800 border border-amber-200 font-semibold">
                ⚠ {otherOrdersInfo.total.toLocaleString('vi-VN')} lệnh mã khác:{' '}
                {otherOrdersInfo.topRawCodes.join(', ')}
              </span>
            )}
            <span className="px-3 py-1 rounded-lg bg-slate-100 font-semibold text-slate-600 tabular-nums">
              Tổng toàn nhà máy:{' '}
              <strong className="text-slate-900">
                {summary.total.toLocaleString('vi-VN')} lệnh
              </strong>
            </span>
          </div>
        </div>

        <div className="overflow-x-auto chart-scrollbar">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-[#d6e1ee] border-b border-slate-300 text-xs uppercase tracking-wide text-slate-700">
                <th className="py-3 px-4">Khối kiểm tra (7 loại)</th>
                <th className="py-3 px-3 text-right">Tổng lệnh</th>
                {QC_STATUS_TYPES.map((st) => (
                  <th key={st.code} className="py-3 px-3 text-right whitespace-nowrap">
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className="w-2 h-2 rounded-full"
                        style={{ backgroundColor: st.color }}
                      />
                      {st.code} · {st.shortName}
                    </span>
                  </th>
                ))}
                <th className="py-3 px-3 text-center">Chi tiết</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/90 text-sm">
              {typeMatrix.map((row, idx) => {
                const segW = (n: number) => (row.total > 0 ? (n / row.total) * 100 : 0);
                const rowBgClass = idx % 2 === 0 ? 'bg-white' : 'bg-[#e4ecf5]';
                return (
                  <tr
                    key={row.def.code}
                    onClick={() => onDrillDown({ inspectionCode: row.def.code, statusCode: 'ALL' })}
                    className={`${rowBgClass} transition-colors cursor-pointer ${
                      row.total > 0 ? 'hover:bg-[#d4ebfc]' : 'opacity-70 hover:bg-[#d4ebfc]'
                    }`}
                  >
                    <td className="py-3 px-4 whitespace-nowrap">
                      <div className="flex items-center gap-2.5">
                        <span
                          className="w-2 h-9 rounded-full shrink-0"
                          style={{ backgroundColor: row.def.color }}
                        />
                        <div className="min-w-[210px]">
                          <div className="font-bold text-slate-900 text-xs sm:text-sm">
                            <span
                              className="inline-block font-mono text-xs font-extrabold px-1.5 py-0.5 rounded mr-1.5"
                              style={{
                                backgroundColor: `${row.def.color}18`,
                                color: row.def.color,
                              }}
                            >
                              {row.def.code}
                            </span>
                            {row.def.name}
                          </div>
                          {/* Thanh phân bổ 5 trạng thái trực quan ngay dưới tên loại */}
                          <div className="mt-1.5 h-1.5 w-44 rounded-full bg-slate-100 overflow-hidden flex">
                            {row.total > 0 && (
                              <>
                                {row.s2 + row.s3 > 0 && (
                                  <div
                                    style={{
                                      width: `${segW(row.s2 + row.s3)}%`,
                                      backgroundColor: QC_STATUS_MAP['2'].color,
                                    }}
                                  />
                                )}
                                {row.s4 > 0 && (
                                  <div
                                    style={{
                                      width: `${segW(row.s4)}%`,
                                      backgroundColor: QC_STATUS_MAP['4'].color,
                                    }}
                                  />
                                )}
                                {row.s5 > 0 && (
                                  <div
                                    style={{
                                      width: `${segW(row.s5)}%`,
                                      backgroundColor: QC_STATUS_MAP['5'].color,
                                    }}
                                  />
                                )}
                                {row.s1 > 0 && (
                                  <div
                                    style={{
                                      width: `${segW(row.s1)}%`,
                                      backgroundColor: QC_STATUS_MAP['1'].color,
                                    }}
                                  />
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td
                      className={`py-3 px-3 text-right font-extrabold tabular-nums ${
                        row.total > 0 ? 'text-slate-900' : 'text-slate-400 font-normal'
                      }`}
                    >
                      {row.total.toLocaleString('vi-VN')}
                    </td>
                    {renderStatusCell(row.s1, 'text-amber-700', row.def.code, '1')}
                    {renderStatusCell(row.s2, 'text-emerald-700', row.def.code, '2')}
                    {renderStatusCell(row.s3, 'text-teal-700', row.def.code, '3')}
                    {renderStatusCell(row.s4, 'text-sky-700', row.def.code, '4')}
                    {renderStatusCell(row.s5, 'text-violet-700', row.def.code, '5')}
                    <td className="py-3 px-3 text-center">
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold text-sky-700 bg-sky-50 border border-sky-200 hover:bg-sky-100">
                        Lọc
                        <ArrowRight className="w-3 h-3" />
                      </span>
                    </td>
                  </tr>
                );
              })}

              {otherOrdersInfo.total > 0 && (
                <tr
                  onClick={() => onDrillDown({ inspectionCode: 'OTHER', statusCode: 'ALL' })}
                  className="bg-amber-50/50 hover:bg-amber-100/60 transition cursor-pointer"
                >
                  <td className="py-3 px-4">
                    <div className="flex items-center gap-2.5">
                      <span className="w-2 h-8 rounded-full shrink-0 bg-slate-400" />
                      <div>
                        <div className="font-bold text-amber-900 text-xs sm:text-sm">
                          Khác / Chưa khớp 7 mã chuẩn
                        </div>
                        <div className="text-[11px] text-amber-700 font-mono">
                          Mã gốc: {otherOrdersInfo.topRawCodes.join(', ')}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td className="py-3 px-3 text-right font-extrabold text-slate-900 tabular-nums">
                    {otherOrdersInfo.total.toLocaleString('vi-VN')}
                  </td>
                  <td className="py-3 px-3 text-right tabular-nums text-amber-700 font-semibold">
                    {otherOrdersInfo.s1.toLocaleString('vi-VN')}
                  </td>
                  <td className="py-3 px-3 text-right tabular-nums text-emerald-700 font-semibold">
                    {otherOrdersInfo.s2.toLocaleString('vi-VN')}
                  </td>
                  <td className="py-3 px-3 text-right tabular-nums text-teal-700 font-semibold">
                    {otherOrdersInfo.s3.toLocaleString('vi-VN')}
                  </td>
                  <td className="py-3 px-3 text-right tabular-nums text-sky-700 font-semibold">
                    {otherOrdersInfo.s4.toLocaleString('vi-VN')}
                  </td>
                  <td className="py-3 px-3 text-right tabular-nums text-violet-700 font-semibold">
                    {otherOrdersInfo.s5.toLocaleString('vi-VN')}
                  </td>
                  <td className="py-3 px-3 text-center">
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold text-amber-800 bg-amber-100 border border-amber-300">
                      Kiểm tra
                      <ArrowRight className="w-3 h-3" />
                    </span>
                  </td>
                </tr>
              )}
            </tbody>
            <tfoot>
              <tr className="bg-[#d6e1ee] border-t-2 border-slate-300 text-xs sm:text-sm font-extrabold text-slate-900 tabular-nums">
                <td className="py-3 px-4">Tổng toàn nhà máy</td>
                <td className="py-3 px-3 text-right">{summary.total.toLocaleString('vi-VN')}</td>
                <td className="py-3 px-3 text-right text-amber-700">
                  {summary.byStatus['1'].toLocaleString('vi-VN')}
                </td>
                <td className="py-3 px-3 text-right text-emerald-700">
                  {summary.byStatus['2'].toLocaleString('vi-VN')}
                </td>
                <td className="py-3 px-3 text-right text-teal-700">
                  {summary.byStatus['3'].toLocaleString('vi-VN')}
                </td>
                <td className="py-3 px-3 text-right text-sky-700">
                  {summary.byStatus['4'].toLocaleString('vi-VN')}
                </td>
                <td className="py-3 px-3 text-right text-violet-700">
                  {summary.byStatus['5'].toLocaleString('vi-VN')}
                </td>
                <td className="py-3 px-3" />
              </tr>
            </tfoot>
          </table>
        </div>
      </section>

      {/* Khối Phòng Đo (PD) — 4 tiêu chí KSCL Chi tiết */}
      <section className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/50 shadow-lg p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-cyan-50 border border-cyan-100 text-cyan-800 flex items-center justify-center">
              <Microscope className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Phòng đo (PD) · 4 tiêu chí kiểm soát chi tiết
              </h3>
              <p className="text-xs text-slate-500">
                Tổng phòng đo:{' '}
                <strong className="text-cyan-800 tabular-nums">
                  {summary.pdTotal.toLocaleString('vi-VN')} lệnh
                </strong>{' '}
                · Nhấn từng thẻ để xem chi tiết
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onDrillDown({ inspectionCode: 'PD', detailCode: 'ALL', statusCode: 'ALL' })}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-cyan-600 hover:bg-cyan-700 text-white text-xs font-bold transition cursor-pointer"
          >
            Xem toàn bộ Phòng đo (PD)
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          {pdDetailCards.map((card) => {
            const done = card.s2 + card.s3;
            const inProg = card.s4 + card.s5;
            const donePct = card.total > 0 ? (done / card.total) * 100 : 0;
            const progPct = card.total > 0 ? (inProg / card.total) * 100 : 0;
            const initPct = card.total > 0 ? (card.s1 / card.total) * 100 : 0;

            return (
              <button
                key={card.def.code}
                type="button"
                onClick={() =>
                  onDrillDown({
                    inspectionCode: 'PD',
                    detailCode: card.def.code,
                    statusCode: 'ALL',
                  })
                }
                className="text-left rounded-xl border border-slate-200 bg-slate-50/75 hover:bg-cyan-50/70 hover:border-cyan-400 hover:-translate-y-0.5 p-4 transition-all cursor-pointer space-y-2.5 shadow-sm"
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`px-2 py-0.5 rounded-md text-xs font-bold border ${card.def.badgeClass}`}
                  >
                    {card.def.code}
                  </span>
                  <span className="text-xs font-bold text-emerald-700 tabular-nums">
                    {card.completionRate.toFixed(0)}% xong
                  </span>
                </div>
                <div className="text-xs font-bold text-slate-800 line-clamp-1">{card.def.name}</div>
                <div className="text-2xl font-extrabold text-slate-900 tabular-nums">
                  {card.total.toLocaleString('vi-VN')}{' '}
                  <span className="text-xs font-semibold text-slate-500">lệnh</span>
                </div>

                {/* Thanh tiến độ phân màu Khởi tạo / Đang KT / Xong */}
                <div className="h-1.5 w-full rounded-full bg-slate-200/80 overflow-hidden flex">
                  {card.total > 0 && (
                    <>
                      <div className="bg-emerald-500 h-full" style={{ width: `${donePct}%` }} />
                      <div className="bg-sky-500 h-full" style={{ width: `${progPct}%` }} />
                      <div className="bg-amber-400 h-full" style={{ width: `${initPct}%` }} />
                    </>
                  )}
                </div>

                <div className="grid grid-cols-3 gap-1 pt-1.5 border-t border-slate-200/80 text-[11px] tabular-nums">
                  <span className="text-amber-700 font-semibold">KTạo: {card.s1}</span>
                  <span className="text-sky-700 font-semibold">Đang: {inProg}</span>
                  <span className="text-emerald-700 font-semibold">Xong: {done}</span>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Biểu đồ Phân bổ 7 Loại kiểm tra & Phân tích theo chiều dữ liệu */}
      <ChartsSection
        orders={scopedOrders}
        summary={summary}
        dailyTrend={dailyTrend}
        selectedInspection="ALL"
        selectedPdDetail="ALL"
        selectedStatus="ALL"
        sections="bottom"
        onSelectStatus={(st) => onDrillDown({ inspectionCode: 'ALL', statusCode: st })}
        onSelectInspection={(code) => onDrillDown({ inspectionCode: code, statusCode: 'ALL' })}
      />
    </div>
  );
}
