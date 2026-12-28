import { useState } from 'react';
import { Code2, X } from 'lucide-react';
import type { QcOrder } from '../types/qc';
import { InspectionBadge, PdDetailBadge, StatusBadge } from './StatusBadge';

interface OrderDetailModalProps {
  order: QcOrder | null;
  onClose: () => void;
}

function formatDateDmy(iso: string, fallback = ''): string {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  return iso || fallback || '—';
}

export function OrderDetailModal({ order, onClose }: OrderDetailModalProps) {
  const [showRawJson, setShowRawJson] = useState(false);

  if (!order) return null;

  const sections = [
    {
      title: 'Thông tin Lệnh kiểm tra',
      items: [
        { label: 'Lệnh kiểm tra', value: order.orderNo || 'Chờ tạo lệnh (Khởi tạo)' },
        { label: 'Ngày phát sinh', value: formatDateDmy(order.docDate, order.docDateRaw) },
        { label: 'Loại kiểm tra', value: order.inspectionType || '—' },
        { label: 'KSCL Chi tiết', value: order.detailType || order.detailRaw || '—' },
        { label: 'Trạng thái lệnh', value: order.status || '—' },
        { label: 'Đã yêu cầu lệnh', value: order.requestedDisplay || '—' },
      ],
    },
    {
      title: 'Sản phẩm, Mã mẻ & Kho',
      items: [
        { label: 'Mã sản phẩm', value: order.itemCode || '—' },
        { label: 'Tên sản phẩm', value: order.itemName || '—' },
        { label: 'Mã mẻ (Batch)', value: order.batch || '—' },
        { label: 'Mã Kho', value: order.warehouse || '—' },
      ],
    },
    {
      title: 'Sản xuất & Thiết bị',
      items: [
        { label: 'Mã lệnh SX', value: order.prodOrder || '—' },
        { label: 'Mã công đoạn', value: order.stageCode || '—' },
        { label: 'Mã Bộ Phận', value: order.department || '—' },
        { label: 'Mã thiết bị', value: order.equipmentCode || '—' },
        { label: 'Tên thiết bị', value: order.equipmentName || '—' },
      ],
    },
    {
      title: 'Nhà cung cấp',
      items: [
        { label: 'Mã NCC', value: order.supplierCode || '—' },
        { label: 'Tên nhà cung cấp', value: order.supplierName || '—' },
      ],
    },
  ];

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl max-h-[90vh] bg-white rounded-2xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-lg font-bold tabular-nums">{order.orderNo || 'Chờ tạo lệnh'}</h3>
              <InspectionBadge code={order.inspectionCode} label={order.inspectionType} />
              {(order.detailCode !== 'OTHER' || order.detailRaw) && (
                <PdDetailBadge code={order.detailCode} label={order.detailType || order.detailRaw} />
              )}
              <StatusBadge code={order.statusCode} label={order.status} />
            </div>
            <p className="text-xs text-slate-300 mt-1 truncate">
              {order.itemCode ? `${order.itemCode} · ` : ''}
              {order.itemName || 'Chi tiết Lệnh kiểm tra chất lượng'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white transition cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {sections.map((section) => (
              <div
                key={section.title}
                className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-2.5"
              >
                <h4 className="text-xs font-bold uppercase tracking-wider text-sky-700">
                  {section.title}
                </h4>
                <dl className="space-y-2">
                  {section.items.map((item) => (
                    <div key={item.label} className="flex items-start justify-between gap-3 text-xs">
                      <dt className="text-slate-500 shrink-0">{item.label}</dt>
                      <dd className="text-slate-900 font-semibold text-right break-words">
                        {item.value}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </div>

          {order.raw && (
            <div className="border-t border-slate-200 pt-3">
              <button
                type="button"
                onClick={() => setShowRawJson((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 hover:text-sky-700 cursor-pointer"
              >
                <Code2 className="w-4 h-4" />
                {showRawJson ? 'Ẩn dữ liệu gốc (JSON)' : 'Xem dữ liệu gốc (JSON)'}
              </button>
              {showRawJson && (
                <pre className="mt-2 p-3.5 rounded-xl bg-slate-900 text-sky-100 text-xs overflow-x-auto max-h-60 font-mono">
                  {JSON.stringify(order.raw, null, 2)}
                </pre>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
