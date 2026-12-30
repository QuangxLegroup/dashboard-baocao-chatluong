import { Filter, RotateCcw, Search } from 'lucide-react';
import {
  QC_INSPECTION_TYPES,
  QC_PD_DETAIL_TYPES,
  QC_STATUS_TYPES,
} from '../constants/qcDefinitions';
import type {
  QcFilterState,
  QcInspectionCode,
  QcPdDetailCode,
  QcStatusCode,
} from '../types/qc';
import { DatePeriodFilter, getCurrentMonthNumber, getCurrentYearNumber } from './DatePeriodFilter';

interface FilterBarProps {
  filters: QcFilterState;
  countsByInspection: Record<QcInspectionCode, number>;
  countsByPdDetail: Record<QcPdDetailCode, number>;
  countsByStatus: Record<QcStatusCode, number>;
  baseTotalForInspection: number;
  baseTotalForPd: number;
  baseTotalForStatus: number;
  departments: string[];
  warehouses: string[];
  stageCodes: string[];
  totalCount: number;
  totalAvailable: number | null;
  filteredCount: number;
  onChange: (next: QcFilterState) => void;
  onReset: () => void;
}

function getSelectClass(isActive: boolean, accent: 'sky' | 'cyan' = 'sky'): string {
  const base =
    'w-full px-3 py-2 rounded-xl border text-xs transition focus:outline-none focus:ring-2 cursor-pointer truncate';
  if (!isActive) {
    return `${base} bg-slate-50 border-slate-200 text-slate-700 font-medium hover:border-slate-300 focus:ring-sky-500/35 focus:border-sky-500`;
  }
  if (accent === 'cyan') {
    return `${base} bg-cyan-50 border-cyan-300 text-cyan-900 font-semibold focus:ring-cyan-500/35 focus:border-cyan-500`;
  }
  return `${base} bg-sky-50 border-sky-300 text-sky-900 font-semibold focus:ring-sky-500/35 focus:border-sky-500`;
}

export function FilterBar({
  filters,
  countsByInspection,
  countsByPdDetail,
  countsByStatus,
  baseTotalForInspection,
  baseTotalForPd,
  baseTotalForStatus,
  departments,
  warehouses,
  stageCodes,
  totalCount,
  totalAvailable,
  filteredCount,
  onChange,
  onReset,
}: FilterBarProps) {
  const defaultMonth = getCurrentMonthNumber();
  const defaultYear = getCurrentYearNumber();
  const hasActiveFilters =
    Boolean(filters.search.trim()) ||
    filters.datePreset !== 'month' ||
    (filters.dateMonth ?? defaultMonth) !== defaultMonth ||
    (filters.dateYear ?? defaultYear) !== defaultYear ||
    filters.inspectionCode !== 'ALL' ||
    filters.detailCode !== 'ALL' ||
    filters.statusCode !== 'ALL' ||
    Boolean(filters.department) ||
    Boolean(filters.warehouse) ||
    Boolean(filters.stageCode) ||
    filters.requestedFilter !== 'ALL';

  const isPdSelected = filters.inspectionCode === 'PD';

  return (
    <section className="rounded-2xl bg-white/95 backdrop-blur-sm border border-white/40 shadow-lg p-4 space-y-3">
      {/* Hàng 1: Tìm kiếm & Kỳ báo cáo */}
      <div className="flex flex-col lg:flex-row lg:items-center gap-2.5">
        <div className="relative flex-1 min-w-0 sm:min-w-[220px]">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={filters.search}
            onChange={(e) => onChange({ ...filters, search: e.target.value })}
            placeholder="Tìm số lệnh KT, mã/tên SP, thiết bị, mã lệnh SX, mã mẻ, NCC..."
            className="w-full pl-10 pr-4 py-2 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-500/40 focus:border-sky-500 transition"
          />
        </div>

        <DatePeriodFilter
          label="Kỳ báo cáo:"
          datePreset={filters.datePreset}
          dateMonth={filters.dateMonth}
          dateYear={filters.dateYear}
          dateFrom={filters.dateFrom}
          dateTo={filters.dateTo}
          onChange={(next) => onChange({ ...filters, ...next })}
        />
      </div>

      {/* Hàng 2: Lưới dropdown bộ lọc sắp xếp theo luồng nghiệp vụ */}
      <div
        className={`pt-3 border-t border-slate-100 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 ${
          isPdSelected ? 'xl:grid-cols-7' : 'xl:grid-cols-6'
        }`}
      >
        {/* 1. Loại kiểm tra */}
        <select
          aria-label="Loại kiểm tra"
          value={filters.inspectionCode}
          onChange={(e) => {
            const nextCode = e.target.value as QcInspectionCode | 'ALL';
            onChange({
              ...filters,
              inspectionCode: nextCode,
              detailCode: nextCode === 'PD' ? filters.detailCode : 'ALL',
            });
          }}
          className={getSelectClass(filters.inspectionCode !== 'ALL')}
        >
          <option value="ALL">
            Loại kiểm tra: Tất cả ({baseTotalForInspection.toLocaleString('vi-VN')})
          </option>
          {QC_INSPECTION_TYPES.map((tp) => {
            const count = countsByInspection[tp.code] || 0;
            return (
              <option key={tp.code} value={tp.code}>
                {tp.code} · {tp.name} ({count.toLocaleString('vi-VN')})
              </option>
            );
          })}
          {(countsByInspection.OTHER || 0) > 0 && (
            <option value="OTHER">
              Khác · Chưa khớp 7 mã ({(countsByInspection.OTHER || 0).toLocaleString('vi-VN')})
            </option>
          )}
        </select>

        {/* 2. Tiêu chí chi tiết phòng đo (hiện khi chọn PD) */}
        {isPdSelected && (
          <select
            aria-label="Tiêu chí phòng đo (PD)"
            value={filters.detailCode}
            onChange={(e) =>
              onChange({
                ...filters,
                detailCode: e.target.value as QcPdDetailCode | 'ALL',
              })
            }
            className={getSelectClass(filters.detailCode !== 'ALL', 'cyan')}
          >
            <option value="ALL">
              Tiêu chí PD: Tất cả ({baseTotalForPd.toLocaleString('vi-VN')})
            </option>
            {QC_PD_DETAIL_TYPES.map((dt) => {
              const count = countsByPdDetail[dt.code] || 0;
              return (
                <option key={dt.code} value={dt.code}>
                  {dt.code} · {dt.name} ({count.toLocaleString('vi-VN')})
                </option>
              );
            })}
          </select>
        )}

        {/* 3. Trạng thái lệnh kiểm tra */}
        <select
          aria-label="Trạng thái lệnh kiểm tra"
          value={filters.statusCode}
          onChange={(e) =>
            onChange({
              ...filters,
              statusCode: e.target.value as QcStatusCode | 'ALL',
            })
          }
          className={getSelectClass(filters.statusCode !== 'ALL')}
        >
          <option value="ALL">
            Trạng thái: Tất cả ({baseTotalForStatus.toLocaleString('vi-VN')})
          </option>
          {QC_STATUS_TYPES.map((st) => {
            const count = countsByStatus[st.code] || 0;
            return (
              <option key={st.code} value={st.code}>
                {st.code} · {st.name} ({count.toLocaleString('vi-VN')})
              </option>
            );
          })}
        </select>

        {/* 4. Mã Bộ Phận */}
        <select
          aria-label="Mã Bộ Phận"
          value={filters.department}
          onChange={(e) => onChange({ ...filters, department: e.target.value })}
          className={getSelectClass(Boolean(filters.department))}
        >
          <option value="">Mã Bộ Phận: Tất cả</option>
          {departments.map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </select>

        {/* 5. Mã Kho */}
        <select
          aria-label="Mã Kho"
          value={filters.warehouse}
          onChange={(e) => onChange({ ...filters, warehouse: e.target.value })}
          className={getSelectClass(Boolean(filters.warehouse))}
        >
          <option value="">Mã Kho: Tất cả</option>
          {warehouses.map((w) => (
            <option key={w} value={w}>
              {w}
            </option>
          ))}
        </select>

        {/* 6. Mã công đoạn */}
        <select
          aria-label="Mã công đoạn"
          value={filters.stageCode}
          onChange={(e) => onChange({ ...filters, stageCode: e.target.value })}
          className={getSelectClass(Boolean(filters.stageCode))}
        >
          <option value="">Mã công đoạn: Tất cả</option>
          {stageCodes.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>

        {/* 7. Đã yêu cầu lệnh */}
        <select
          aria-label="Đã yêu cầu lệnh"
          value={filters.requestedFilter}
          onChange={(e) =>
            onChange({
              ...filters,
              requestedFilter: e.target.value as 'ALL' | 'Y' | 'N',
            })
          }
          className={getSelectClass(filters.requestedFilter !== 'ALL')}
        >
          <option value="ALL">Đã yêu cầu lệnh: Tất cả</option>
          <option value="Y">Đã yêu cầu lệnh: Có</option>
          <option value="N">Đã yêu cầu lệnh: Chưa</option>
        </select>
      </div>

      {/* Hàng 3: Tóm tắt kết quả lọc & nút Đặt lại */}
      <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1.5 text-xs text-slate-500 tabular-nums">
          <Filter className="w-3.5 h-3.5 text-sky-600 shrink-0" />
          <span>
            Kết quả lọc:{' '}
            <strong className="text-slate-900 text-sm">{filteredCount.toLocaleString('vi-VN')}</strong>{' '}
            / {totalCount.toLocaleString('vi-VN')} lệnh
            {totalAvailable !== null && totalAvailable > totalCount && (
              <span className="text-sky-700 font-medium">
                {' '}
                (tổng dữ liệu: {totalAvailable.toLocaleString('vi-VN')})
              </span>
            )}
          </span>
        </div>

        {hasActiveFilters && (
          <button
            type="button"
            onClick={onReset}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold text-rose-600 bg-rose-50 hover:bg-rose-100 border border-rose-200 transition cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Đặt lại bộ lọc
          </button>
        )}
      </div>
    </section>
  );
}
