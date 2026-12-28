import type { AppPageId, AppRouteId, DashboardViewMode } from '../types/qc';

export interface RouteDefinition {
  id: AppRouteId;
  path: string;
  aliases: string[];
  subdomainPrefixes: string[];
  page: AppPageId;
  qcViewMode?: DashboardViewMode;
  noticeSubView?: 'overview' | 'departments';
  title: string;
  shortLabel: string;
}

export interface ResolvedLocation {
  routeId: AppRouteId;
  /** Slug bộ phận khi mở Dashboard riêng (VD: 'han', 'sxckcnc', 'xlbm'); rỗng nếu ở trang tổng hợp */
  departmentSlug: string;
}

export const APP_ROUTES: RouteDefinition[] = [
  {
    id: 'qc-overview',
    path: '/kiem-tra-chat-luong',
    aliases: ['/qc', '/kiem-tra', '/toan-nha-may'],
    subdomainPrefixes: ['qc', 'ktcl', 'inspection'],
    page: 'qc-orders',
    qcViewMode: 'factory',
    title: 'Kiểm Tra Chất Lượng · Toàn Nhà Máy',
    shortLabel: 'KTCL · Toàn nhà máy',
  },
  {
    id: 'qc-detail',
    path: '/kiem-tra-chat-luong/chi-tiet',
    aliases: ['/qc/chi-tiet', '/kiem-tra/chi-tiet', '/chi-tiet'],
    subdomainPrefixes: ['qc-detail', 'ktcl-chitiet'],
    page: 'qc-orders',
    qcViewMode: 'filtered',
    title: 'Kiểm Tra Chất Lượng · Lọc Chi Tiết',
    shortLabel: 'KTCL · Lọc chi tiết',
  },
  {
    id: 'qc-incoming-materials',
    path: '/kiem-tra-chat-luong/nguyen-vat-lieu',
    aliases: ['/qc/nguyen-vat-lieu', '/kiem-tra/nguyen-vat-lieu', '/nguyen-vat-lieu'],
    subdomainPrefixes: ['qc-nvl', 'iqc-nvl'],
    page: 'qc-orders',
    qcViewMode: 'incoming-materials',
    title: 'Kiểm Tra Chất Lượng · Chất Lượng Đầu Vào Nguyên Vật Liệu',
    shortLabel: 'KTCL · Đầu vào NVL',
  },
  {
    id: 'qc-incoming-components',
    path: '/kiem-tra-chat-luong/linh-kien',
    aliases: ['/qc/linh-kien', '/kiem-tra/linh-kien', '/linh-kien'],
    subdomainPrefixes: ['qc-lk', 'iqc-lk'],
    page: 'qc-orders',
    qcViewMode: 'incoming-components',
    title: 'Kiểm Tra Chất Lượng · Chất Lượng Đầu Vào Linh Kiện',
    shortLabel: 'KTCL · Đầu vào LK',
  },
  {
    id: 'notices-overview',
    path: '/thong-bao-chat-luong',
    aliases: ['/ppm', '/thong-bao', '/notices'],
    subdomainPrefixes: ['ppm', 'tbcl', 'notices'],
    page: 'quality-notices',
    noticeSubView: 'overview',
    title: 'Thông Báo Chất Lượng (PPM)',
    shortLabel: 'TBCL · Tổng quan PPM',
  },
  {
    id: 'notices-departments',
    path: '/thong-bao-chat-luong/bo-phan',
    aliases: ['/ppm/bo-phan', '/thong-bao/bo-phan', '/bo-phan', '/notices/departments'],
    subdomainPrefixes: ['bophan', 'dept', 'department'],
    page: 'quality-notices',
    noticeSubView: 'departments',
    title: 'Thông Báo Chất Lượng · Theo Bộ Phận',
    shortLabel: 'TBCL · Theo Bộ phận',
  },
  {
    id: 'stage-defects',
    path: '/hang-loi-cong-doan',
    aliases: ['/loi-cong-doan', '/wastes', '/stage-defects'],
    subdomainPrefixes: ['wastes', 'loicongdoan', 'hlcd'],
    page: 'stage-defects',
    title: 'Hàng Lỗi Công Đoạn',
    shortLabel: 'Hàng lỗi công đoạn',
  },
];

export const ROUTE_MAP: Record<AppRouteId, RouteDefinition> = APP_ROUTES.reduce(
  (acc, r) => {
    acc[r.id] = r;
    return acc;
  },
  {} as Record<AppRouteId, RouteDefinition>
);

const RESERVED_ROOT_SUBDOMAINS = new Set([
  'www',
  'app',
  'dashboard',
  'qlcl',
  'legroup',
  'portal',
  'report',
  'baocao',
  'localhost',
]);

/** Chuẩn hóa tên bộ phận thành URL slug không dấu (VD: 'Hàn' -> 'han', 'SXCKCNC' -> 'sxckcnc', 'Lắp ráp' -> 'lap-rap') */
export function slugifyDepartmentName(name: string): string {
  return String(name || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function normalizePathname(raw: string): string {
  let clean = (raw || '/').split('?')[0].split('#')[0].trim();
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // giữ nguyên nếu chuỗi đã giải mã hoặc không hợp lệ
  }
  clean = clean.toLowerCase();
  if (!clean || clean === '/') return '/';
  return clean.replace(/\/+$/, '');
}

function isIpv4OrLocalhost(host: string): boolean {
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true;
  return !host.includes('.');
}

/**
 * Nhận diện route & slug bộ phận mặc định khi triển khai theo subdomain:
 * - Trang gốc: qc.legroup.local, ppm.legroup.local, bophan.legroup.local
 * - Subdomain riêng từng bộ phận: han.legroup.local, sxckcnc.legroup.local, xlbm.legroup.local, ...
 */
export function resolveDefaultLocationFromHost(hostname: string): ResolvedLocation {
  const host = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '');
  if (isIpv4OrLocalhost(host)) {
    return { routeId: 'stage-defects', departmentSlug: '' };
  }

  const labels = host.split('.').filter(Boolean);
  if (labels.length < 2) {
    return { routeId: 'stage-defects', departmentSlug: '' };
  }

  const isLocalhostSubdomain = labels.length === 2 && labels[1] === 'localhost';
  const isMultiLabelSubdomain = labels.length >= 3;
  if (!isLocalhostSubdomain && !isMultiLabelSubdomain) {
    return { routeId: 'stage-defects', departmentSlug: '' };
  }

  const firstLabel = labels[0] || '';
  for (const route of APP_ROUTES) {
    if (route.subdomainPrefixes.includes(firstLabel)) {
      return { routeId: route.id, departmentSlug: '' };
    }
  }

  if (RESERVED_ROOT_SUBDOMAINS.has(firstLabel)) {
    return { routeId: 'stage-defects', departmentSlug: '' };
  }

  // Hỗ trợ dạng có tiền tố 'bp-han.legroup.local' hoặc trực tiếp 'han.legroup.local', 'sxckcnc.legroup.local'
  const stripped = firstLabel.replace(/^(?:bp|pb|px|dept|bophan)-/, '');
  const slug = slugifyDepartmentName(stripped || firstLabel);
  if (slug) {
    return { routeId: 'notices-departments', departmentSlug: slug };
  }

  return { routeId: 'stage-defects', departmentSlug: '' };
}

export function resolveDefaultRouteFromHost(hostname: string): AppRouteId {
  return resolveDefaultLocationFromHost(hostname).routeId;
}

function extractDepartmentSlugFromPath(normPath: string): string {
  const prefixes = [
    '/thong-bao-chat-luong/bo-phan/',
    '/ppm/bo-phan/',
    '/thong-bao/bo-phan/',
    '/notices/departments/',
    '/bo-phan/',
  ];
  for (const prefix of prefixes) {
    if (normPath.startsWith(prefix)) {
      const rest = normPath.slice(prefix.length).split('/')[0] || '';
      return slugifyDepartmentName(rest);
    }
  }
  return '';
}

export function resolveLocationFromUrl(pathname: string, hostname = ''): ResolvedLocation {
  const norm = normalizePathname(pathname);
  if (norm === '/') {
    return resolveDefaultLocationFromHost(hostname);
  }

  // Kiểm tra route Dashboard riêng từng bộ phận trước (VD: /thong-bao-chat-luong/bo-phan/han, /bo-phan/sxckcnc)
  const deptSlug = extractDepartmentSlugFromPath(norm);
  if (deptSlug) {
    return { routeId: 'notices-departments', departmentSlug: deptSlug };
  }

  for (const route of APP_ROUTES) {
    if (norm === route.path || route.aliases.includes(norm)) {
      return { routeId: route.id, departmentSlug: '' };
    }
  }

  if (
    norm.startsWith('/hang-loi-cong-doan') ||
    norm.startsWith('/loi-cong-doan') ||
    norm.startsWith('/wastes') ||
    norm.startsWith('/stage-defects')
  ) {
    return { routeId: 'stage-defects', departmentSlug: '' };
  }
  if (norm.startsWith('/thong-bao-chat-luong/bo-phan') || norm.startsWith('/ppm/bo-phan')) {
    return { routeId: 'notices-departments', departmentSlug: '' };
  }
  if (norm.startsWith('/thong-bao-chat-luong') || norm.startsWith('/ppm')) {
    return { routeId: 'notices-overview', departmentSlug: '' };
  }
  if (
    norm.startsWith('/kiem-tra-chat-luong/nguyen-vat-lieu') ||
    norm.startsWith('/qc/nguyen-vat-lieu') ||
    norm.startsWith('/nguyen-vat-lieu')
  ) {
    return { routeId: 'qc-incoming-materials', departmentSlug: '' };
  }
  if (
    norm.startsWith('/kiem-tra-chat-luong/linh-kien') ||
    norm.startsWith('/qc/linh-kien') ||
    norm.startsWith('/linh-kien')
  ) {
    return { routeId: 'qc-incoming-components', departmentSlug: '' };
  }
  if (norm.startsWith('/kiem-tra-chat-luong/chi-tiet') || norm.startsWith('/qc/chi-tiet')) {
    return { routeId: 'qc-detail', departmentSlug: '' };
  }
  if (norm.startsWith('/kiem-tra-chat-luong') || norm.startsWith('/qc')) {
    return { routeId: 'qc-overview', departmentSlug: '' };
  }

  return resolveDefaultLocationFromHost(hostname);
}

export function resolveRouteFromLocation(pathname: string, hostname = ''): AppRouteId {
  return resolveLocationFromUrl(pathname, hostname).routeId;
}

export function buildDepartmentRouteUrl(
  departmentNameOrSlug: string,
  queryParams?: Record<string, string>
): string {
  const slug = slugifyDepartmentName(departmentNameOrSlug);
  const basePath = slug
    ? `${ROUTE_MAP['notices-departments'].path}/${slug}`
    : ROUTE_MAP['notices-departments'].path;
  if (!queryParams) return basePath;
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(queryParams)) {
    if (v && v !== 'ALL') sp.set(k, v);
  }
  const qs = sp.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

export function buildRouteUrl(
  routeId: AppRouteId,
  queryParams?: Record<string, string>,
  departmentSlug?: string
): string {
  if (routeId === 'notices-departments' && departmentSlug) {
    return buildDepartmentRouteUrl(departmentSlug, queryParams);
  }
  const basePath = ROUTE_MAP[routeId].path;
  if (!queryParams) return basePath;
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(queryParams)) {
    if (v && v !== 'ALL') sp.set(k, v);
  }
  const qs = sp.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}
