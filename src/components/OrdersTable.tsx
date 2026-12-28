import { useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Columns3,
  Eye,
  FileSpreadsheet,
} from 'lucide-react';
import type { QcOrder } from '../types/qc';
import { InspectionBadge, PdDetailBadge, StatusBadge } from './StatusBadge';
import { TablePagination, useTablePaginationScroll } from './TablePagination';

interface OrdersTableProps {
  orders: QcOrder[];
  onSelectOrder: (order: QcOrder) => void;
}

type SortKey = 'docDate' | 'orderNo' | 'inspectionCode' | 'statusCode' | 'itemCode';

const PAGE_SIZE_OPTIONS = [15, 30, 50, 100];
const VI_NUMERIC_COLLATOR = new Intl.Collator('vi', { numeric: true });

function formatDateDmy(iso: string, fallback = ''): string {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  const rawMatch = String(fallback || '').match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
  if (rawMatch) {
    return `${rawMatch[3].padStart(2, '0')}/${rawMatch[2].padStart(2, '0')}/${rawMatch[1]}`;
  }
  return iso || fallback || '—';
}

export function OrdersTable({ orders, onSelectOrder }: OrdersTableProps) {
  const [sortKey, setSortKey] = useState<SortKey>('orderNo');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [showAllColumns, setShowAllColumns] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(15);

  const sortedOrders = useMemo(() => {
    const copy = orders.map((order) => ({
      order,
      primary: String(order[sortKey] || ''),
      docDate: String(order.docDate || ''),
      itemCode: String(order.itemCode || ''),
      prodOrder: String(order.prodOrder || ''),
    }));
    copy.sort((a, b) => {
      let cmp = VI_NUMERIC_COLLATOR.compare(a.primary, b.primary);
      if (sortDir === 'desc') cmp = -cmp;
      if (cmp !== 0) return cmp;

      const dateCmp = b.docDate.localeCompare(a.docDate);
      if (dateCmp !== 0) return dateCmp;

      const itemCmp = VI_NUMERIC_COLLATOR.compare(a.itemCode, b.itemCode);
      if (itemCmp !== 0) return itemCmp;

      return VI_NUMERIC_COLLATOR.compare(a.prodOrder, b.prodOrder);
    });
    return copy.map((entry) => entry.order);
  }, [orders, sortKey, sortDir]);

  const totalPages = Math.max(1, Math.ceil(sortedOrders.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageItems = sortedOrders.slice((safePage - 1) * pageSize, safePage * pageSize);

  const { anchorRef: tableAnchorRef, triggerScrollToTableTop } =
    useTablePaginationScroll<HTMLElement>(safePage);
  const handlePageChange = (nextPage: number) => {
    const clamped = Math.min(totalPages, Math.max(1, nextPage));
    if (clamped === safePage) return;
    triggerScrollToTableTop();
    setPage(clamped);
  };

  const handleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'docDate' ? 'desc' : 'asc');
    }
    setPage(1);
  };

  const renderSortHeader = (key: SortKey, label: string) => {
    const active = sortKey === key;
    const Icon = !active ? ArrowUpDown : sortDir === 'asc' ? ArrowUp : ArrowDown;
    return (
      <button
        type="button"
        onClick={() => handleSort(key)}
        className={`inline-flex items-center gap-1 font-bold cursor-pointer ${
          active ? 'text-sky-700' : 'text-slate-600 hover:text-slate-900'
        }`}
      >
        {label}
        <Icon className={`w-3.5 h-3.5 ${active ? 'text-sky-600' : 'text-slate-400'}`} />
      </button>
    );
  };

  return (
    <section
      ref={tableAnchorRef}
      style={{ overflowAnchor: 'none' }}
      className="scroll-mt-4 rounded-2xl bg-white/95 backdrop-blur-sm border border-white/40 shadow-lg overflow-hidden"
    >
      <div className="px-5 py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-lg bg-slate-100 text-slate-700 flex items-center justify-center">
            <FileSpreadsheet className="w-4 h-4" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-slate-900">
              Danh sách Lệnh kiểm tra chất lượng ({orders.length.toLocaleString('vi-VN')} lệnh)
            </h2>
            <p className="text-xs text-slate-500">
              Nhấn vào từng dòng để xem đầy đủ thông tin và dữ liệu gốc
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={`${sortKey}:${sortDir}`}
            onChange={(e) => {
              const [k, d] = e.target.value.split(':');
              if (k && (d === 'asc' || d === 'desc')) {
                setSortKey(k as SortKey);
                setSortDir(d);
                setPage(1);
              }
            }}
            className="px-2.5 py-1.5 rounded-xl bg-slate-50 border border-slate-200 text-xs font-medium text-slate-700"
            title="Sắp xếp danh sách lệnh"
          >
            <option value="orderNo:asc">Sắp xếp: Lệnh KT (A → Z)</option>
            <option value="orderNo:desc">Sắp xếp: Lệnh KT (Z → A)</option>
            <option value="docDate:desc">Sắp xếp: Ngày phát sinh (Mới nhất)</option>
            <option value="statusCode:asc">Sắp xếp: Trạng thái (1 → 5)</option>
            {sortKey !== 'orderNo' && sortKey !== 'docDate' && sortKey !== 'statusCode' && (
              <option value={`${sortKey}:${sortDir}`}>
                Sắp xếp: {sortKey} ({sortDir === 'asc' ? 'tăng' : 'giảm'})
              </option>
            )}
          </select>

          <button
            type="button"
            onClick={() => setShowAllColumns((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
              showAllColumns
                ? 'bg-sky-50 text-sky-700 border-sky-200'
                : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
            }`}
          >
            <Columns3 className="w-3.5 h-3.5" />
            {showAllColumns ? 'Đang hiện đủ 17 cột' : 'Hiện đủ 17 cột'}
          </button>

          <select
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value));
              setPage(1);
            }}
            className="px-2.5 py-1.5 rounded-xl bg-slate-50 border border-slate-200 text-xs font-medium text-slate-700"
          >
            {PAGE_SIZE_OPTIONS.map((size) => (
              <option key={size} value={size}>
                {size} dòng / trang
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="overflow-x-auto chart-scrollbar">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="bg-[#d6e1ee] border-b border-slate-300 text-xs uppercase tracking-wide text-slate-700">
              <th className="py-3 px-4 whitespace-nowrap">{renderSortHeader('orderNo', 'Lệnh kiểm tra')}</th>
              <th className="py-3 px-3 whitespace-nowrap">{renderSortHeader('docDate', 'Ngày phát sinh')}</th>
              <th className="py-3 px-3 whitespace-nowrap">{renderSortHeader('inspectionCode', 'Loại kiểm tra')}</th>
              <th className="py-3 px-3 whitespace-nowrap">KSCL Chi Tiết</th>
              <th className="py-3 px-3 whitespace-nowrap">{renderSortHeader('statusCode', 'Trạng thái')}</th>
              <th className="py-3 px-3 whitespace-nowrap">{renderSortHeader('itemCode', 'Mã SP / Tên sản phẩm')}</th>
              {showAllColumns && (
                <>
                  <th className="py-3 px-3 whitespace-nowrap">Mã mẻ</th>
                  <th className="py-3 px-3 whitespace-nowrap">Nhà cung cấp</th>
                  <th className="py-3 px-3 whitespace-nowrap">Thiết bị / Máy</th>
                </>
              )}
              <th className="py-3 px-3 whitespace-nowrap text-right">Đã YC lệnh</th>
              <th className="py-3 px-3 whitespace-nowrap text-center">Xem</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200/90 text-sm">
            {pageItems.length === 0 ? (
              <tr>
                <td colSpan={showAllColumns ? 11 : 8} className="py-12 text-center text-slate-400">
                  Không có lệnh kiểm tra nào khớp với bộ lọc hiện tại.
                </td>
              </tr>
            ) : (
              pageItems.map((order, idx) => (
                <tr
                  key={order.id}
                  onClick={() => onSelectOrder(order)}
                  className={`${idx % 2 === 0 ? 'bg-white' : 'bg-[#e4ecf5]'} hover:bg-[#d4ebfc] transition-colors cursor-pointer`}
                >
                  <td className="py-3 px-4 whitespace-nowrap font-bold text-slate-900 tabular-nums">
                    {order.orderNo ? (
                      order.orderNo
                    ) : (
                      <span className="text-xs italic font-medium text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-md">
                        Chờ tạo lệnh
                      </span>
                    )}
                  </td>
                  <td className="py-3 px-3 whitespace-nowrap text-slate-600 tabular-nums text-xs font-medium">
                    {formatDateDmy(order.docDate, order.docDateRaw)}
                  </td>
                  <td className="py-3 px-3 whitespace-nowrap">
                    <InspectionBadge code={order.inspectionCode} label={order.inspectionType} />
                  </td>
                  <td className="py-3 px-3 whitespace-nowrap">
                    <PdDetailBadge code={order.detailCode} label={order.detailType || order.detailRaw} />
                  </td>
                  <td className="py-3 px-3 whitespace-nowrap">
                    <StatusBadge code={order.statusCode} label={order.status} />
                  </td>
                  <td className="py-3 px-3 max-w-[250px]">
                    <div className="font-semibold text-slate-800 text-xs tabular-nums">
                      {order.itemCode || order.equipmentCode || '—'}
                    </div>
                    <div className="text-xs text-slate-500 truncate" title={order.itemName || order.equipmentName}>
                      {order.itemName || order.equipmentName || '—'}
                    </div>
                  </td>
                  {showAllColumns && (
                    <>
                      <td className="py-3 px-3 whitespace-nowrap text-xs font-mono text-slate-700">
                        {order.batch || '—'}
                      </td>
                      <td className="py-3 px-3 max-w-[200px]">
                        <div className="text-xs font-medium text-slate-800 truncate">
                          {order.supplierName || '—'}
                        </div>
                        <div className="text-[11px] text-slate-400">{order.supplierCode}</div>
                      </td>
                      <td className="py-3 px-3 max-w-[200px]">
                        <div className="text-xs font-medium text-slate-800 truncate">
                          {order.equipmentCode || '—'}
                        </div>
                        <div className="text-[11px] text-slate-500 truncate">
                          {order.equipmentName}
                        </div>
                      </td>
                    </>
                  )}
                  <td className="py-3 px-3 whitespace-nowrap text-right tabular-nums">
                    <span
                      className={`inline-flex px-2 py-0.5 rounded-md text-xs font-semibold ${
                        order.requested
                          ? 'bg-sky-50 text-sky-700 border border-sky-200'
                          : 'bg-slate-100 text-slate-500'
                      }`}
                    >
                      {order.requestedDisplay}
                    </span>
                  </td>
                  <td className="py-3 px-3 text-center">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectOrder(order);
                      }}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-sky-600 hover:bg-sky-50 transition cursor-pointer"
                      title="Xem chi tiết lệnh kiểm tra"
                    >
                      <Eye className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {sortedOrders.length > 0 && (
        <TablePagination
          page={safePage}
          totalPages={totalPages}
          totalItems={sortedOrders.length}
          pageSize={pageSize}
          itemUnit="lệnh quản lý chất lượng"
          showWhenSinglePage
          onPageChange={handlePageChange}
        />
      )}
    </section>
  );
}
