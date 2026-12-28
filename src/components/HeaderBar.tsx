import { Clock, Maximize2, Minimize2, RefreshCw } from 'lucide-react';

interface HeaderBarProps {
  appTitle: string;
  sapConnected: boolean;
  lastSyncedAt: string;
  loading: boolean;
  showingBrowserCache?: boolean;
  isFullscreen: boolean;
  onRefresh: () => void;
  onToggleFullscreen: () => void;
}

function formatSyncTime(iso: string): string {
  if (!iso) return 'Đang tải...';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function HeaderBar({
  appTitle,
  sapConnected,
  lastSyncedAt,
  loading,
  showingBrowserCache = false,
  isFullscreen,
  onRefresh,
  onToggleFullscreen,
}: HeaderBarProps) {
  const isSyncing = loading || showingBrowserCache || !sapConnected;

  return (
    <header className="rounded-2xl bg-slate-900/65 backdrop-blur-md border border-white/15 px-3.5 py-2.5 sm:px-5 sm:py-3 text-white shadow-xl">
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        {/* Clean Live Title + Sync Timestamp */}
        <div className="min-w-0 flex-1">
          <h1 className="text-sm sm:text-lg lg:text-xl font-extrabold tracking-tight text-white leading-snug line-clamp-2 sm:truncate">
            {appTitle}
          </h1>

          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 mt-0.5 text-[11px] sm:text-xs text-sky-100/80">
            <span className="inline-flex items-center gap-1 tabular-nums text-sky-100/75">
              <Clock className="w-3.5 h-3.5 text-sky-300/75 shrink-0" />
              Cập nhật:{' '}
              <strong className="text-white font-semibold">{formatSyncTime(lastSyncedAt)}</strong>
            </span>
            {isSyncing && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-200/30 bg-sky-400/15 px-2.5 py-0.5 text-[10px] font-semibold text-sky-100">
                <RefreshCw className="w-2.5 h-2.5 animate-spin shrink-0" />
                Đang đồng bộ
              </span>
            )}
          </div>
        </div>

        {/* Clean Operational Actions */}
        <div className="flex items-center justify-end gap-2 shrink-0">
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 sm:px-3.5 sm:py-2 rounded-xl text-xs sm:text-sm font-semibold bg-white/10 hover:bg-white/20 text-white border border-white/15 transition disabled:opacity-50 cursor-pointer"
            title="Đồng bộ dữ liệu mới nhất"
          >
            <RefreshCw className={`w-3.5 h-3.5 sm:w-4 sm:h-4 ${loading ? 'animate-spin' : ''}`} />
            <span>Đồng bộ</span>
          </button>

          <button
            type="button"
            onClick={onToggleFullscreen}
            className="inline-flex items-center justify-center p-1.5 sm:p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white border border-white/15 transition cursor-pointer"
            title={
              isFullscreen
                ? 'Thoát toàn màn hình (Ctrl+F hoặc Esc)'
                : 'Mở toàn màn hình (Ctrl+F)'
            }
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>
        </div>
      </div>
    </header>
  );
}
