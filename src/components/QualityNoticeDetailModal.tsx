import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  FileText,
  Image as ImageIcon,
  Layers,
  Paperclip,
  RefreshCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { QualityNotice, QualityNoticeDetailResult } from '../types/qc';
import { calculatePpm } from '../services/qualityNoticeMapper';
import {
  buildNoticeDetailViewModel,
  DEFECT_IMAGES_COLUMN_KEY,
  findRelatedNoticesForItem,
  formatNoticeDetailDate,
  type NoticeDetailImageItem,
} from '../services/qualityNoticeDetailHelper';
import { fetchQualityNoticeDetail } from '../services/sapClient';

interface QualityNoticeDetailModalProps {
  notice: QualityNotice;
  allNotices?: QualityNotice[];
  onSelectNotice?: (next: QualityNotice) => void;
  totalUsed: number;
  onClose: () => void;
}

const noticeDetailMemoryCache = new Map<string, QualityNoticeDetailResult>();

function formatQty(n: number): string {
  return n.toLocaleString('vi-VN', { maximumFractionDigits: 3 });
}

function formatPpm(ppm: number | null): string {
  if (ppm === null) return '—';
  if (ppm >= 1000) return Math.round(ppm).toLocaleString('vi-VN');
  return ppm.toLocaleString('vi-VN', { maximumFractionDigits: 1 });
}

function getNoticeDetailLookupKey(notice: QualityNotice): string {
  const docEntry = notice.raw?.DocEntry ?? notice.raw?.DocNum ?? notice.code;
  return String(docEntry ?? notice.code).trim();
}

export function QualityNoticeDetailModal({
  notice,
  allNotices,
  onSelectNotice,
  totalUsed,
  onClose,
}: QualityNoticeDetailModalProps) {
  const lookupKey = useMemo(() => getNoticeDetailLookupKey(notice), [notice]);
  const [detail, setDetail] = useState<QualityNoticeDetailResult | null>(
    () => noticeDetailMemoryCache.get(lookupKey) ?? null
  );
  const [loading, setLoading] = useState<boolean>(
    () => !noticeDetailMemoryCache.has(lookupKey)
  );
  const [error, setError] = useState<string>('');
  const [activeTab, setActiveTab] = useState<'causes' | 'attachments'>('causes');
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [zoomScale, setZoomScale] = useState<number>(1);
  const [failedImageIndexes, setFailedImageIndexes] = useState<Record<number, boolean>>({});

  const loadDetail = useCallback(
    async (forceRefresh = false) => {
      if (!lookupKey) return;
      if (!forceRefresh) {
        const cached = noticeDetailMemoryCache.get(lookupKey);
        if (cached) {
          setDetail(cached);
          setLoading(false);
          setError('');
          return;
        }
      }
      setLoading(true);
      setError('');
      try {
        const res = await fetchQualityNoticeDetail({
          docEntry: lookupKey,
          code: notice.code,
          forceRefresh,
        });
        noticeDetailMemoryCache.set(lookupKey, res);
        setDetail(res);
      } catch (err) {
        setError(
          err instanceof Error && err.message.trim()
            ? err.message
            : 'Chưa tải được bảng con Nguyên nhân / File đính kèm từ SAP.'
        );
      } finally {
        setLoading(false);
      }
    },
    [lookupKey, notice.code]
  );

  useEffect(() => {
    let active = true;
    const cached = noticeDetailMemoryCache.get(lookupKey) ?? null;
    setDetail(cached);
    setError('');
    setActiveTab('causes');
    setLightboxIndex(null);
    setZoomScale(1);
    setFailedImageIndexes({});

    if (cached) {
      setLoading(false);
      return;
    }

    setLoading(true);
    fetchQualityNoticeDetail({
      docEntry: lookupKey,
      code: notice.code,
      forceRefresh: false,
    })
      .then((res) => {
        if (!active) return;
        noticeDetailMemoryCache.set(lookupKey, res);
        setDetail(res);
        setError('');
      })
      .catch((err) => {
        if (!active) return;
        setError(
          err instanceof Error && err.message.trim()
            ? err.message
            : 'Chưa tải được bảng con Nguyên nhân / File đính kèm từ SAP.'
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [lookupKey, notice.code]);

  const vm = useMemo(() => buildNoticeDetailViewModel(notice, detail), [notice, detail]);
  const ppmValue = useMemo(
    () => calculatePpm(notice.ngQuantity, totalUsed),
    [notice.ngQuantity, totalUsed]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (lightboxIndex !== null) {
          e.preventDefault();
          setLightboxIndex(null);
          return;
        }
        onClose();
        return;
      }
      if (lightboxIndex !== null && vm.defectImages.length > 1) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          setLightboxIndex((prev) =>
            prev === null ? null : (prev - 1 + vm.defectImages.length) % vm.defectImages.length
          );
          setZoomScale(1);
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          setLightboxIndex((prev) => (prev === null ? null : (prev + 1) % vm.defectImages.length));
          setZoomScale(1);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxIndex, onClose, vm.defectImages.length]);

  const openLightbox = (pos: number) => {
    setLightboxIndex(pos);
    setZoomScale(1);
  };

  const renderThumbnailButton = (img: NoticeDetailImageItem, pos: number) => {
    const failed = Boolean(failedImageIndexes[img.index]);
    return (
      <button
        key={`${img.index}-${img.fileName}`}
        type="button"
        onClick={() => openLightbox(pos)}
        title={`Bấm để phóng to: ${img.fileName}\n${img.rawPath}`}
        className="group inline-flex flex-col items-center gap-1 rounded-lg border border-slate-200 bg-slate-50/70 p-1 hover:border-sky-500 hover:ring-2 hover:ring-sky-200 transition cursor-zoom-in shrink-0"
      >
        {failed ? (
          <div className="w-20 h-14 rounded bg-slate-100 flex flex-col items-center justify-center px-1 text-slate-500">
            <ImageIcon className="w-4 h-4 text-slate-400" />
            <span className="text-[10px] font-medium truncate max-w-[72px] mt-0.5">
              {img.fileName}
            </span>
          </div>
        ) : (
          <img
            src={img.url}
            alt={img.fileName}
            onError={() =>
              setFailedImageIndexes((prev) => ({ ...prev, [img.index]: true }))
            }
            className="w-20 h-14 object-cover rounded bg-white"
          />
        )}
      </button>
    );
  };
  const sameItemNotices = useMemo(
    () => findRelatedNoticesForItem(notice, allNotices ?? []),
    [notice, allNotices]
  );
  const sameItemTotalNg = useMemo(
    () => sameItemNotices.reduce((sum, item) => sum + item.ngQuantity, 0),
    [sameItemNotices]
  );

  const statusBadgeClass =
    vm.statusTone === 'closed'
      ? 'bg-emerald-500/20 text-emerald-200 border-emerald-400/40'
      : vm.statusTone === 'tracking'
        ? 'bg-amber-500/20 text-amber-200 border-amber-400/40'
        : 'bg-white/10 text-slate-200 border-white/20';

  const activeColumns =
    activeTab === 'causes' ? vm.causeColumns : vm.attachmentColumns;
  const activeRows = activeTab === 'causes' ? vm.causeRows : vm.attachmentRows;
  const activeLightboxImage =
    lightboxIndex !== null ? vm.defectImages[lightboxIndex] ?? null : null;
  const showAttachmentPreviewCol =
    activeTab === 'attachments' && vm.defectImages.length > 0;

  return (
    <>
    <div
      className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-sm flex items-center justify-center p-2.5 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-6xl max-h-[92dvh] bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="notice-detail-modal-title"
      >
        {/* Header tối đồng bộ giao diện */}
        <div className="px-4 sm:px-5 py-3.5 bg-slate-900 text-white flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] text-sky-300 font-bold uppercase tracking-wide">
                Thông báo chất lượng sản phẩm
              </span>
              {vm.statusLabel && (
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border ${statusBadgeClass}`}
                >
                  {vm.statusLabel}
                </span>
              )}
            </div>
            <h3
              id="notice-detail-modal-title"
              className="text-base sm:text-lg font-extrabold truncate mt-0.5"
            >
              Phiếu #{notice.code} · {notice.noticeTypeLabel}
            </h3>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="px-2.5 py-1 rounded-lg bg-rose-500/20 border border-rose-400/35 text-xs tabular-nums">
              <span className="text-rose-200 font-medium">SL NG: </span>
              <span className="font-black text-white">{formatQty(notice.ngQuantity)}</span>
            </div>
            <div className="px-2.5 py-1 rounded-lg bg-sky-500/20 border border-sky-400/35 text-xs tabular-nums">
              <span className="text-sky-200 font-medium">PPM: </span>
              <span className="font-black text-white">{formatPpm(ppmValue)} PPM</span>
            </div>
            <button
              type="button"
              onClick={() => void loadDetail(true)}
              disabled={loading}
              className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white transition disabled:opacity-50 cursor-pointer"
              title="Tải lại chi tiết từ SAP"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white transition cursor-pointer"
              aria-label="Đóng"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Thanh chuyển nhanh khi cùng 1 Mã sản phẩm có nhiều phiếu Thông báo CL */}
        {sameItemNotices.length > 1 && (() => {
          const isNoticeMatch = (rel: QualityNotice) =>
            (rel.raw?.DocEntry !== undefined &&
              notice.raw?.DocEntry !== undefined &&
              String(rel.raw.DocEntry) === String(notice.raw.DocEntry)) ||
            (rel.id === notice.id && rel.code === notice.code);
          const activeNoticeIdx = Math.max(0, sameItemNotices.findIndex(isNoticeMatch));
          const hasPrev = activeNoticeIdx > 0;
          const hasNext = activeNoticeIdx < sameItemNotices.length - 1;
          return (
            <div className="px-4 sm:px-5 py-2.5 bg-sky-50/90 border-b border-sky-200/80 shrink-0 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="inline-flex items-center gap-1.5 font-bold text-slate-800">
                  <Layers className="w-3.5 h-3.5 text-sky-700 shrink-0" />
                  <span>
                    Mã SP <span className="font-mono text-sky-900">{notice.itemCode}</span> có{' '}
                    <strong className="text-sky-800">{sameItemNotices.length} phiếu</strong> thông báo
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="text-slate-600 tabular-nums font-semibold">
                    Tổng NG của mã SP:{' '}
                    <strong className="text-rose-600">{formatQty(sameItemTotalNg)}</strong>
                  </span>
                  <div className="inline-flex items-center gap-1 bg-white border border-sky-200 rounded-lg px-1.5 py-0.5 tabular-nums">
                    <button
                      type="button"
                      disabled={!hasPrev}
                      onClick={() => {
                        if (hasPrev) onSelectNotice?.(sameItemNotices[activeNoticeIdx - 1]);
                      }}
                      className="p-0.5 rounded hover:bg-sky-100 text-slate-700 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                      title="Phiếu trước"
                      aria-label="Phiếu trước"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                    </button>
                    <span className="text-[11px] font-bold text-slate-800 px-1">
                      Phiếu {activeNoticeIdx + 1} / {sameItemNotices.length}
                    </span>
                    <button
                      type="button"
                      disabled={!hasNext}
                      onClick={() => {
                        if (hasNext) onSelectNotice?.(sameItemNotices[activeNoticeIdx + 1]);
                      }}
                      className="p-0.5 rounded hover:bg-sky-100 text-slate-700 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                      title="Phiếu sau"
                      aria-label="Phiếu sau"
                    >
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-1.5 overflow-x-auto chart-scrollbar pb-0.5">
                {sameItemNotices.map((rel, relIdx) => {
                  const isActive = relIdx === activeNoticeIdx;
                  const dateStr = formatNoticeDetailDate(rel.issueDate || rel.issueDateRaw);
                  return (
                    <button
                      key={`${rel.id}-${rel.code}`}
                      type="button"
                      onClick={() => {
                        if (!isActive) onSelectNotice?.(rel);
                      }}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-bold border whitespace-nowrap transition cursor-pointer shrink-0 ${
                        isActive
                          ? 'bg-slate-900 text-white border-slate-900 shadow-xs'
                          : 'bg-white text-slate-700 border-slate-300 hover:border-sky-400 hover:bg-sky-50'
                      }`}
                    >
                      <span>Phiếu {relIdx + 1}</span>
                      <span className={`font-mono ${isActive ? 'text-sky-300' : 'text-sky-700'}`}>
                        (#{rel.code})
                      </span>
                      {dateStr && (
                        <span className={isActive ? 'text-slate-300 font-normal' : 'text-slate-400 font-normal'}>
                          · {dateStr}
                        </span>
                      )}
                      <span className={`tabular-nums ${isActive ? 'text-rose-300' : 'text-rose-600'}`}>
                        · {formatQty(rel.ngQuantity)} NG
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })()}

        {/* Thân modal cuộn dọc */}
        <div className="p-4 sm:p-5 overflow-y-auto space-y-4 bg-slate-50/60">
          {/* 1. HAI CỘT THÔNG TIN CHUNG ĐẦY ĐỦ 24 TRƯỜNG NHƯ FORM SAP @GNSPL */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {[vm.leftFields, vm.rightFields].map((columnFields, colIdx) => (
              <div
                key={colIdx}
                className="rounded-xl bg-white border border-slate-200 overflow-hidden shadow-xs"
              >
                <table className="w-full text-xs border-collapse">
                  <tbody className="divide-y divide-slate-100">
                    {columnFields.map((item) => {
                      const hasVal = item.value.trim() !== '';
                      return (
                        <tr key={item.key} className="hover:bg-slate-50/80 transition-colors">
                          <th
                            scope="row"
                            className="w-[42%] sm:w-[38%] py-2 px-3 text-left font-semibold text-slate-600 bg-slate-50/80 border-r border-slate-200/80 align-top whitespace-nowrap"
                          >
                            {item.label}
                          </th>
                          <td
                            className={`py-2 px-3 align-top break-words ${
                              hasVal ? 'text-slate-900 font-semibold' : 'text-slate-300 font-normal'
                            }`}
                          >
                            {hasVal ? item.value : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ))}
          </div>

          {/* 2. MÔ TẢ VẤN ĐỀ */}
          <div className="rounded-xl bg-white border border-slate-200 overflow-hidden shadow-xs">
            <div className="px-3.5 py-2 bg-amber-50/90 border-b border-amber-200/80 flex items-center gap-2 text-xs font-bold text-amber-900">
              <FileText className="w-3.5 h-3.5 text-amber-700 shrink-0" />
              <span>Mô tả vấn đề</span>
            </div>
            <div className="p-3.5 text-xs sm:text-sm text-slate-800 whitespace-pre-wrap min-h-[52px]">
              {vm.problemDesc || <span className="text-slate-400 italic">Không có mô tả vấn đề.</span>}
            </div>
          </div>

          {/* 3. HAI TAB BẢNG CON: NGUYÊN NHÂN & FILE ĐÍNH KÈM */}
          <div className="rounded-xl bg-white border border-slate-200 overflow-hidden shadow-xs">
            <div className="px-3 pt-2.5 bg-slate-100/80 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setActiveTab('causes')}
                  className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold rounded-t-lg border-x border-t transition cursor-pointer ${
                    activeTab === 'causes'
                      ? 'bg-white text-slate-900 border-slate-200 -mb-px pb-2.5 shadow-2xs'
                      : 'bg-transparent text-slate-600 border-transparent hover:text-slate-900 hover:bg-white/60'
                  }`}
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>Nguyên nhân</span>
                  <span className="px-1.5 py-0.2 rounded-full text-[10px] font-extrabold bg-slate-200/80 text-slate-700 tabular-nums">
                    {vm.causeRows.length}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('attachments')}
                  className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold rounded-t-lg border-x border-t transition cursor-pointer ${
                    activeTab === 'attachments'
                      ? 'bg-white text-slate-900 border-slate-200 -mb-px pb-2.5 shadow-2xs'
                      : 'bg-transparent text-slate-600 border-transparent hover:text-slate-900 hover:bg-white/60'
                  }`}
                >
                  <Paperclip className="w-3.5 h-3.5" />
                  <span>File đính kèm</span>
                  <span className="px-1.5 py-0.2 rounded-full text-[10px] font-extrabold bg-slate-200/80 text-slate-700 tabular-nums">
                    {vm.attachmentRows.length}
                  </span>
                </button>
              </div>

              {loading && (
                <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-sky-700 pb-1.5">
                  <RefreshCw className="w-3 h-3 animate-spin" />
                  <span>Đang tải chi tiết bảng con...</span>
                </div>
              )}
            </div>

            {error && (
              <div className="px-3.5 py-2 bg-rose-50 border-b border-rose-200 flex flex-wrap items-center justify-between gap-2 text-xs text-rose-700">
                <span>{error}</span>
                <button
                  type="button"
                  onClick={() => void loadDetail(true)}
                  className="px-2.5 py-1 rounded-lg bg-white border border-rose-300 font-bold text-rose-700 hover:bg-rose-100 cursor-pointer"
                >
                  Thử tải lại
                </button>
              </div>
            )}

            <div className="overflow-x-auto chart-scrollbar">
              <table className="w-full text-xs border-collapse min-w-[780px]">
                <thead>
                  <tr className="bg-[#d6e1ee] text-slate-700 border-b border-slate-300">
                    <th className="py-2.5 px-3 text-center font-bold border-r border-slate-200 w-10 whitespace-nowrap">
                      #
                    </th>
                    {activeColumns.map((col) => (
                      <th
                        key={col.key}
                        className="py-2.5 px-3 text-left font-bold border-r last:border-r-0 border-slate-200 whitespace-nowrap"
                      >
                        {col.label}
                      </th>
                    ))}
                    {showAttachmentPreviewCol && (
                      <th className="py-2.5 px-3 text-left font-bold border-l border-slate-200 whitespace-nowrap">
                        Xem ảnh
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/90">
                  {activeRows.length === 0 ? (
                    <tr>
                      <td
                        colSpan={activeColumns.length + 1 + (showAttachmentPreviewCol ? 1 : 0)}
                        className="py-6 px-4 text-center text-slate-400"
                      >
                        {loading
                          ? 'Đang tải dữ liệu từ SAP B1...'
                          : activeTab === 'causes'
                            ? 'Chưa có dòng Nguyên nhân / Biện pháp khắc phục.'
                            : 'Không có file đính kèm.'}
                      </td>
                    </tr>
                  ) : (
                    activeRows.map((row, rowIdx) => {
                      const matchedImagePos = showAttachmentPreviewCol
                        ? vm.defectImages.findIndex((img) =>
                            Object.values(row.cells).some(
                              (v) =>
                                v &&
                                (v.trim() === img.rawPath ||
                                  v.trim() === img.fileName ||
                                  v.trim().endsWith(`\\${img.fileName}`) ||
                                  v.trim().endsWith(`/${img.fileName}`))
                            )
                          )
                        : -1;
                      return (
                        <tr
                          key={`${row.rowNumber}-${rowIdx}`}
                          className={`${rowIdx % 2 === 0 ? 'bg-white' : 'bg-[#e4ecf5]'} hover:bg-[#d4ebfc] transition-colors`}
                        >
                          <td className="py-2 px-3 text-center font-bold text-slate-500 border-r border-slate-200/80 tabular-nums">
                            {row.rowNumber}
                          </td>
                          {activeColumns.map((col) => {
                            if (activeTab === 'causes' && col.key === DEFECT_IMAGES_COLUMN_KEY) {
                              if (rowIdx > 0) return null;
                              return (
                                <td
                                  key={col.key}
                                  rowSpan={activeRows.length}
                                  className="py-2 px-3 border-r last:border-r-0 border-slate-200/70 align-top bg-white"
                                >
                                  {vm.defectImages.length === 0 ? (
                                    <span className="text-slate-300">—</span>
                                  ) : (
                                    <div className="flex flex-wrap gap-1.5 min-w-[96px] max-w-[260px]">
                                      {vm.defectImages.map((img, pos) =>
                                        renderThumbnailButton(img, pos)
                                      )}
                                    </div>
                                  )}
                                </td>
                              );
                            }
                            const cellVal = row.cells[col.key] || '';
                            return (
                              <td
                                key={col.key}
                                className={`py-2 px-3 border-r last:border-r-0 border-slate-200/70 align-top ${
                                  cellVal ? 'text-slate-900 font-medium' : 'text-slate-300'
                                }`}
                              >
                                {cellVal || '—'}
                              </td>
                            );
                          })}
                          {showAttachmentPreviewCol && (
                            <td className="py-2 px-3 border-l border-slate-200/70 align-top">
                              {matchedImagePos >= 0 ? (
                                renderThumbnailButton(
                                  vm.defectImages[matchedImagePos],
                                  matchedImagePos
                                )
                              ) : (
                                <span className="text-slate-300">—</span>
                              )}
                            </td>
                          )}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* Footer gọn */}
        <div className="px-4 sm:px-5 py-3 bg-white border-t border-slate-200 flex items-center justify-end shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition cursor-pointer"
          >
            Đóng
          </button>
        </div>
      </div>
    </div>

    {/* Lightbox phóng to hình ảnh lỗi */}
    {activeLightboxImage && (
      <div
        className="fixed inset-0 z-[60] bg-slate-950/92 backdrop-blur-sm flex flex-col select-none"
        onClick={() => setLightboxIndex(null)}
        role="dialog"
        aria-modal="true"
        aria-label={activeLightboxImage.fileName}
      >
        <div
          className="px-4 py-3 bg-slate-900/90 border-b border-white/10 text-white flex flex-wrap items-center justify-between gap-3 shrink-0"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="min-w-0">
            <div className="text-sm font-bold truncate">{activeLightboxImage.fileName}</div>
            <div className="text-[11px] text-slate-400 truncate font-mono">
              {activeLightboxImage.rawPath}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {vm.defectImages.length > 1 && lightboxIndex !== null && (
              <span className="px-2 py-1 rounded-lg bg-white/10 text-xs font-bold tabular-nums">
                {lightboxIndex + 1} / {vm.defectImages.length}
              </span>
            )}
            <button
              type="button"
              onClick={() => setZoomScale((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
              className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white transition cursor-pointer"
              title="Thu nhỏ"
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setZoomScale(1)}
              className="px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-bold tabular-nums transition cursor-pointer"
              title="Kích thước gốc"
            >
              {Math.round(zoomScale * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setZoomScale((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
              className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white transition cursor-pointer"
              title="Phóng to"
            >
              <ZoomIn className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setLightboxIndex(null)}
              className="p-1.5 rounded-lg bg-white/15 hover:bg-rose-500 text-white transition cursor-pointer"
              aria-label="Đóng ảnh"
              title="Đóng (Esc)"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="relative flex-1 overflow-auto flex items-center justify-center p-4 sm:p-8">
          {vm.defectImages.length > 1 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setLightboxIndex((prev) =>
                  prev === null ? null : (prev - 1 + vm.defectImages.length) % vm.defectImages.length
                );
                setZoomScale(1);
              }}
              className="fixed left-3 sm:left-6 top-1/2 -translate-y-1/2 p-2.5 rounded-full bg-slate-900/80 hover:bg-slate-800 text-white border border-white/20 shadow-lg transition cursor-pointer z-10"
              aria-label="Ảnh trước"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
          )}

          <div
            className="flex items-center justify-center"
            onClick={(e) => e.stopPropagation()}
          >
            {failedImageIndexes[activeLightboxImage.index] ? (
              <div className="max-w-md rounded-2xl bg-slate-900 border border-white/15 p-6 text-center text-white space-y-2">
                <ImageIcon className="w-10 h-10 text-slate-400 mx-auto" />
                <div className="text-sm font-bold">Không tải được hình ảnh từ máy chủ</div>
                <div className="text-xs text-slate-300 font-mono break-all">
                  {activeLightboxImage.rawPath}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setFailedImageIndexes((prev) => {
                      const next = { ...prev };
                      delete next[activeLightboxImage.index];
                      return next;
                    })
                  }
                  className="mt-2 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-bold cursor-pointer"
                >
                  Thử tải lại ảnh
                </button>
              </div>
            ) : (
              <img
                src={activeLightboxImage.url}
                alt={activeLightboxImage.fileName}
                onError={() =>
                  setFailedImageIndexes((prev) => ({
                    ...prev,
                    [activeLightboxImage.index]: true,
                  }))
                }
                onClick={() => setZoomScale((z) => (z === 1 ? 1.75 : 1))}
                style={{
                  transform: `scale(${zoomScale})`,
                  transformOrigin: 'center center',
                }}
                className="max-w-[92vw] max-h-[80dvh] object-contain rounded-lg shadow-2xl transition-transform duration-150 cursor-zoom-in bg-white/5"
              />
            )}
          </div>

          {vm.defectImages.length > 1 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setLightboxIndex((prev) =>
                  prev === null ? null : (prev + 1) % vm.defectImages.length
                );
                setZoomScale(1);
              }}
              className="fixed right-3 sm:right-6 top-1/2 -translate-y-1/2 p-2.5 rounded-full bg-slate-900/80 hover:bg-slate-800 text-white border border-white/20 shadow-lg transition cursor-pointer z-10"
              aria-label="Ảnh tiếp theo"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          )}
        </div>
      </div>
    )}
    </>
  );
}
