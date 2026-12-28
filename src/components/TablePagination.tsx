import { useCallback, useLayoutEffect, useRef } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

export function useTablePaginationScroll<T extends HTMLElement = HTMLElement>(currentPage: number) {
  const anchorRef = useRef<T | null>(null);
  const pendingScrollRef = useRef(false);

  const triggerScrollToTableTop = useCallback(() => {
    pendingScrollRef.current = true;
  }, []);

  useLayoutEffect(() => {
    if (!pendingScrollRef.current) return;
    pendingScrollRef.current = false;
    const el = anchorRef.current;
    if (!el) return;
    const targetTop = Math.max(0, Math.round(el.getBoundingClientRect().top + window.scrollY - 16));
    window.scrollTo(0, targetTop);
  }, [currentPage]);

  return { anchorRef, triggerScrollToTableTop };
}

function buildPageNumbers(currentPage: number, totalPages: number): Array<number | 'ellipsis-left' | 'ellipsis-right'> {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const items: Array<number | 'ellipsis-left' | 'ellipsis-right'> = [1];
  const left = Math.max(2, currentPage - 1);
  const right = Math.min(totalPages - 1, currentPage + 1);

  if (left > 2) {
    items.push('ellipsis-left');
  }
  for (let p = left; p <= right; p += 1) {
    items.push(p);
  }
  if (right < totalPages - 1) {
    items.push('ellipsis-right');
  }
  items.push(totalPages);
  return items;
}

export interface TablePaginationProps {
  page: number;
  totalPages: number;
  totalItems?: number;
  pageSize?: number;
  itemUnit?: string;
  showWhenSinglePage?: boolean;
  onPageChange: (nextPage: number) => void;
}

export function TablePagination({
  page,
  totalPages,
  totalItems,
  pageSize,
  itemUnit = 'dòng',
  showWhenSinglePage = false,
  onPageChange,
}: TablePaginationProps) {
  if (!showWhenSinglePage && totalPages <= 1) {
    return null;
  }

  const hasRange =
    typeof totalItems === 'number' && typeof pageSize === 'number' && totalItems > 0;
  const startItem = hasRange ? (page - 1) * pageSize + 1 : 0;
  const endItem = hasRange ? Math.min(page * pageSize, totalItems) : 0;
  const pageItems = buildPageNumbers(page, totalPages);

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>, targetPage: number) => {
    e.currentTarget.blur();
    if (targetPage === page || targetPage < 1 || targetPage > totalPages) return;
    onPageChange(targetPage);
  };

  return (
    <div className="px-4 sm:px-5 py-3 border-t border-slate-200/80 bg-slate-50/70 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600">
      <span className="tabular-nums">
        {hasRange ? (
          <>
            Hiển thị <strong>{startItem.toLocaleString('vi-VN')}</strong>–
            <strong>{endItem.toLocaleString('vi-VN')}</strong> /{' '}
            <strong>{totalItems.toLocaleString('vi-VN')}</strong> {itemUnit} · Trang{' '}
            <strong>{page}</strong> / {totalPages}
          </>
        ) : (
          <>
            Trang <strong>{page}</strong> / {totalPages}
            {typeof totalItems === 'number' && (
              <> ({totalItems.toLocaleString('vi-VN')} {itemUnit})</>
            )}
          </>
        )}
      </span>

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          disabled={page <= 1}
          onClick={(e) => handleClick(e, page - 1)}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-700 hover:bg-slate-100 font-semibold disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed transition-colors"
        >
          <ChevronLeft className="w-3.5 h-3.5" />
          Trước
        </button>

        {totalPages > 1 && (
          <div className="hidden sm:flex items-center gap-1">
            {pageItems.map((item) => {
              if (item === 'ellipsis-left' || item === 'ellipsis-right') {
                return (
                  <span key={item} className="px-1.5 text-slate-400 select-none">
                    …
                  </span>
                );
              }
              const isActive = item === page;
              return (
                <button
                  key={item}
                  type="button"
                  onClick={(e) => handleClick(e, item)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`min-w-[30px] px-2 py-1.5 rounded-lg border tabular-nums text-xs transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-sky-600 text-white border-sky-600 font-bold shadow-xs'
                      : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-100 font-medium'
                  }`}
                >
                  {item}
                </button>
              );
            })}
          </div>
        )}

        <button
          type="button"
          disabled={page >= totalPages}
          onClick={(e) => handleClick(e, page + 1)}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 text-slate-700 hover:bg-slate-100 font-semibold disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed transition-colors"
        >
          Sau
          <ChevronRight className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
