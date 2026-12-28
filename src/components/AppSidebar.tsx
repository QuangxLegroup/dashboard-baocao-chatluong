import { Box, LayoutGrid, PackageX, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { ROUTE_MAP } from '../config/routes';
import type { AppPageId, AppRouteId } from '../types/qc';

interface AppSidebarProps {
  activePage: AppPageId;
  collapsed: boolean;
  onToggleCollapse: () => void;
  onSelectRoute: (route: AppRouteId) => void;
}

function LeGroupLogo({ compact }: { compact: boolean }) {
  return (
    <div
      className={`bg-white rounded-2xl shadow-md border border-white/90 overflow-hidden flex items-center justify-center transition-all ${
        compact ? 'w-12 h-12 p-1' : 'w-full h-16 px-3'
      }`}
      title="LeGroup · Hệ thống Báo cáo Chất lượng"
    >
      <img
        src="/Logo.jpg"
        alt="LeGroup"
        className={
          compact
            ? 'w-full h-full object-contain scale-110'
            : 'w-full h-full object-cover object-center'
        }
      />
    </div>
  );
}

export function AppSidebar({
  activePage,
  collapsed,
  onToggleCollapse,
  onSelectRoute,
}: AppSidebarProps) {
  const navItems: Array<{
    page: AppPageId;
    routeId: AppRouteId;
    label: string;
    shortLabel: string;
    icon: typeof LayoutGrid;
  }> = [
    {
      page: 'stage-defects',
      routeId: 'stage-defects',
      label: 'Hàng lỗi công đoạn',
      shortLabel: 'Lỗi công đoạn',
      icon: PackageX,
    },
    {
      page: 'qc-orders',
      routeId: 'qc-overview',
      label: 'Kiểm tra chất lượng',
      shortLabel: 'Kiểm tra CL',
      icon: LayoutGrid,
    },
    {
      page: 'quality-notices',
      routeId: 'notices-overview',
      label: 'Thông báo chất lượng',
      shortLabel: 'Thông báo CL',
      icon: Box,
    },
  ];

  const handleLinkClick = (e: React.MouseEvent<HTMLAnchorElement>, routeId: AppRouteId) => {
    // Cho phép Ctrl+Click / Cmd+Click / Middle-click mở tab mới theo đường dẫn thật
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    onSelectRoute(routeId);
  };

  return (
    <>
      {/* Desktop / TV Floating Glassmorphic Sidebar */}
      <aside
        className={`hidden xl:flex flex-col shrink-0 sticky top-4 h-[calc(100vh-2rem)] max-h-[calc(100dvh-2rem)] overflow-visible rounded-[28px] bg-[#10384a]/88 backdrop-blur-xl border border-white/15 shadow-2xl transition-all duration-300 z-30 ${
          collapsed
            ? 'w-[74px] px-2.5 py-4 items-center'
            : 'w-[226px] 2xl:w-[248px] px-3.5 py-4'
        }`}
      >
        <LeGroupLogo compact={collapsed} />

        <button
          type="button"
          onClick={onToggleCollapse}
          title={collapsed ? 'Mở rộng thanh điều hướng' : 'Thu gọn thanh điều hướng'}
          className={`mt-3.5 h-10 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 text-sky-100 flex items-center justify-center gap-2 transition cursor-pointer ${
            collapsed ? 'w-10' : 'w-full px-3 justify-between text-xs font-semibold'
          }`}
        >
          {collapsed ? (
            <PanelLeftOpen className="w-4 h-4" />
          ) : (
            <>
              <span className="text-sky-100/90">Thu gọn menu</span>
              <PanelLeftClose className="w-4 h-4 shrink-0" />
            </>
          )}
        </button>

        <div className="w-full border-t border-white/15 my-4" />

        <nav className={`flex flex-col gap-2.5 w-full ${collapsed ? 'items-center' : ''}`}>
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = activePage === item.page;
            const href = ROUTE_MAP[item.routeId].path;
            return (
              <a
                key={item.page}
                href={href}
                onClick={(e) => handleLinkClick(e, item.routeId)}
                title={collapsed ? item.label : undefined}
                className={`group relative flex items-center transition-all cursor-pointer border no-underline ${
                  collapsed
                    ? 'w-12 h-12 rounded-2xl justify-center'
                    : 'w-full px-3 py-2.5 rounded-2xl gap-3 text-left'
                } ${
                  isActive
                    ? 'bg-sky-400/20 border-sky-300/45 text-sky-200 shadow-[0_0_20px_rgba(56,189,248,0.2)]'
                    : 'bg-transparent border-transparent text-slate-300 hover:bg-white/10 hover:text-white'
                }`}
              >
                <div className="flex items-center justify-center shrink-0">
                  <Icon
                    className={`w-5 h-5 transition-colors ${
                      isActive ? 'text-sky-300' : 'text-slate-300/90 group-hover:text-white'
                    }`}
                  />
                </div>

                {!collapsed && (
                  <div className="min-w-0 flex-1">
                    <div
                      className={`text-sm font-bold whitespace-nowrap ${
                        isActive ? 'text-white' : 'text-sky-50/90'
                      }`}
                    >
                      {item.label}
                    </div>
                  </div>
                )}

                {collapsed && (
                  <span className="pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity absolute left-full ml-3 px-3 py-1.5 rounded-xl bg-slate-900/95 text-white text-xs font-semibold whitespace-nowrap shadow-xl border border-white/15 z-50">
                    {item.label}
                  </span>
                )}
              </a>
            );
          })}
        </nav>

      </aside>

      {/* Mobile / Tablet Compact Top Bar Switcher */}
      <div className="xl:hidden mb-3 rounded-2xl bg-[#10384a]/92 backdrop-blur-md border border-white/15 p-2 sm:p-2.5 shadow-lg flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div className="flex items-center justify-between gap-2">
          <div className="bg-white rounded-xl w-24 sm:w-28 h-9 sm:h-10 overflow-hidden flex items-center justify-center shrink-0">
            <img src="/Logo.jpg" alt="LeGroup" className="w-full h-full object-cover object-center" />
          </div>
          <span className="sm:hidden text-[11px] font-bold text-sky-100/80 tracking-wide">
            Quản lý Chất lượng
          </span>
        </div>
        <nav className="grid grid-cols-3 sm:flex sm:items-center gap-1.5 w-full sm:w-auto">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = activePage === item.page;
            const href = ROUTE_MAP[item.routeId].path;
            return (
              <a
                key={item.page}
                href={href}
                onClick={(e) => handleLinkClick(e, item.routeId)}
                className={`inline-flex items-center justify-center sm:justify-start gap-1.5 px-2 sm:px-3 py-2 rounded-xl text-[11px] sm:text-xs font-bold whitespace-nowrap transition cursor-pointer border no-underline min-w-0 ${
                  isActive
                    ? 'bg-sky-400/25 border-sky-300/45 text-white shadow-sm'
                    : 'bg-white/5 border-transparent text-sky-100/80 hover:bg-white/10'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate sm:hidden">{item.shortLabel}</span>
                <span className="hidden sm:inline">{item.label}</span>
              </a>
            );
          })}
        </nav>
      </div>
    </>
  );
}
