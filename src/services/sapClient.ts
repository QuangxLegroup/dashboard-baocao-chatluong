import type {
  DashboardTargetsConfig,
  DashboardTargetsPatch,
  MesNgComponentsResult,
  MesNgMaterialItem,
  MesNgMaterialsResult,
  MesNgWarehouseInfo,
  MesOperationalTasksResult,
  MesStageWastesResult,
  QualityNoticeColumnMeta,
  QualityNoticeDetailMetadata,
  QualityNoticeDetailResult,
  QualityNoticeFetchResult,
  QualityNoticeImageAttachment,
  SapConnectionDiagnostics,
  SapConnectionSettings,
  SapCredentials,
  SapDiscoverResult,
  SapFetchResult,
  SapGrpoMaterialReceiptItem,
  SapGrpoMaterialReceiptsResult,
  SapHealthInfo,
} from '../types/qc';
import { countMatchedColumns, mapSapRowsToQcOrders } from './qcFieldMapper';
import { sumDistinctMesOutputQuantity } from './mesQuantity';

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<{
  ok: boolean;
  status: number;
  etag: string;
  stale: boolean;
  data: Record<string, unknown> | null;
}> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
    });
    const etag = res.headers.get('etag') || '';
    const cacheState = (res.headers.get('x-qc-cache') || res.headers.get('x-mes-cache') || '')
      .trim()
      .toUpperCase();
    const stale = cacheState === 'STALE';
    if (res.status === 304) {
      return { ok: true, status: 304, etag, stale, data: null };
    }
    const text = await res.text();
    let data: Record<string, unknown> | null = null;
    if (text) {
      try {
        data = JSON.parse(text) as Record<string, unknown>;
      } catch {
        const isHtml = /^\s*<!doctype\s+html|^\s*<html\b/i.test(text);
        data = {
          error: isHtml
            ? 'Máy chủ backend đang chạy bản cũ (chưa khởi động lại sau khi cập nhật). Hãy tắt và khởi động lại server / Docker rồi bấm F5.'
            : text,
        };
      }
    }
    return { ok: res.ok, status: res.status, etag, stale, data };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error(`Hết thời gian chờ phản hồi từ SAP Service Layer (${Math.round(timeoutMs / 1000)}s).`);
    }
    throw new Error(
      err instanceof Error
        ? `Không thể kết nối server proxy: ${err.message}`
        : 'Không thể kết nối tới server proxy SAP.'
    );
  } finally {
    window.clearTimeout(timer);
  }
}

export async function fetchServerHealth(): Promise<SapHealthInfo> {
  try {
    const res = await fetchJsonWithTimeout('/api/health', { method: 'GET' }, 8000);
    if (res.ok && res.data) {
      const d = res.data;
      return {
        ok: Boolean(d.ok),
        service: typeof d.service === 'string' ? d.service : 'qc-dashboard-baocao',
        sapConfigured: Boolean(d.sapConfigured),
        sapTargetHost: typeof d.sapTargetHost === 'string' ? d.sapTargetHost : '',
        sapTargetOrigin: typeof d.sapTargetOrigin === 'string' ? d.sapTargetOrigin : '',
        b1sPrefix: typeof d.b1sPrefix === 'string' ? d.b1sPrefix : '/b1s/v1',
        hasServerCredentials: Boolean(d.hasServerCredentials),
        companyDb: typeof d.companyDb === 'string' ? d.companyDb : '',
        username: typeof d.username === 'string' ? d.username : '',
        sqlCode: typeof d.sqlCode === 'string' ? d.sqlCode : 'QC_ORDERS_REPORT',
        udoEndpoint: typeof d.udoEndpoint === 'string' ? d.udoEndpoint : '',
        sessionActive: Boolean(d.sessionActive),
        sessionVersion: typeof d.sessionVersion === 'string' ? d.sessionVersion : '',
        sessionTimeoutMin: typeof d.sessionTimeoutMin === 'number' ? d.sessionTimeoutMin : 0,
        sessionIdleSec: typeof d.sessionIdleSec === 'number' ? d.sessionIdleSec : null,
        loginCount: typeof d.loginCount === 'number' ? d.loginCount : 0,
        sapRequestCount: typeof d.sapRequestCount === 'number' ? d.sapRequestCount : 0,
        cacheTtlSec: typeof d.cacheTtlSec === 'number' ? d.cacheTtlSec : 300,
        pageSize: typeof d.pageSize === 'number' ? d.pageSize : 500,
        maxPages: typeof d.maxPages === 'number' ? d.maxPages : 60,
        lookbackDays: typeof d.lookbackDays === 'number' ? d.lookbackDays : 365,
        circuitBreakerOpen: Boolean(d.circuitBreakerOpen),
        circuitBreakerReason: typeof d.circuitBreakerReason === 'string' ? d.circuitBreakerReason : '',
        circuitBreakerRemainSec:
          typeof d.circuitBreakerRemainSec === 'number' ? d.circuitBreakerRemainSec : 0,
      };
    }
  } catch {
    // Fallback
  }
  return {
    ok: false,
    sapConfigured: false,
    sapTargetHost: '',
    sapTargetOrigin: '',
    b1sPrefix: '/b1s/v1',
    hasServerCredentials: false,
    companyDb: '',
    username: '',
    sqlCode: 'QC_ORDERS_REPORT',
    udoEndpoint: '',
    sessionActive: false,
    sessionVersion: '',
    sessionTimeoutMin: 0,
    sessionIdleSec: null,
    loginCount: 0,
    sapRequestCount: 0,
    cacheTtlSec: 300,
    pageSize: 500,
    maxPages: 60,
    lookbackDays: 365,
    circuitBreakerOpen: false,
    circuitBreakerReason: '',
    circuitBreakerRemainSec: 0,
  };
}

export async function connectSapSession(
  settings: SapConnectionSettings,
  credentials?: SapCredentials
): Promise<{ version?: string; sessionTimeout?: number; health?: SapHealthInfo }> {
  const payload: Record<string, string> = {};
  if (credentials?.targetUrl?.trim()) payload.targetUrl = credentials.targetUrl.trim();
  if (settings.companyDb.trim()) payload.companyDb = settings.companyDb.trim();
  if (credentials?.username.trim()) payload.username = credentials.username.trim();
  if (credentials?.password) payload.password = credentials.password;

  const res = await fetchJsonWithTimeout(
    '/api/sap/session',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    },
    settings.timeoutMs
  );

  if (!res.ok || !res.data?.ok) {
    const msg =
      (typeof res.data?.error === 'string' && res.data.error) ||
      `Đăng nhập phiên SAP B1 thất bại (HTTP ${res.status}).`;
    throw new Error(msg);
  }

  return {
    version: typeof res.data.version === 'string' ? res.data.version : undefined,
    sessionTimeout: typeof res.data.sessionTimeout === 'number' ? res.data.sessionTimeout : undefined,
    health: (res.data.health as SapHealthInfo | undefined) ?? undefined,
  };
}

export async function logoutSapSession(): Promise<SapHealthInfo | null> {
  try {
    const res = await fetchJsonWithTimeout('/api/sap/logout', { method: 'POST' }, 8000);
    return (res.data?.health as SapHealthInfo | undefined) ?? null;
  } catch {
    return null;
  }
}

export interface SapFetchError extends Error {
  circuitBreakerOpen?: boolean;
  statusCode?: number;
}

export async function fetchQcOrdersFromSap(
  settings: SapConnectionSettings,
  options?: {
    forceRefresh?: boolean;
    from?: string;
    to?: string;
    preferCache?: boolean;
    etag?: string;
  }
): Promise<SapFetchResult> {
  const params = new URLSearchParams();
  if (settings.sqlCode.trim()) params.set('sqlCode', settings.sqlCode.trim());
  if (settings.udoEndpoint.trim()) params.set('udoEndpoint', settings.udoEndpoint.trim());
  params.set('sourceStrategy', settings.sourceStrategy);
  if (options?.from) params.set('from', options.from);
  if (options?.to) params.set('to', options.to);
  if (options?.preferCache) params.set('preferCache', '1');
  if (options?.forceRefresh) params.set('_nocache', '1');

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options?.forceRefresh ? { 'X-QC-No-Cache': '1' } : {}),
  };
  if (!options?.forceRefresh && options?.etag) {
    headers['If-None-Match'] = options.etag;
  }

  const res = await fetchJsonWithTimeout(
    `/api/qc/orders?${params.toString()}`,
    {
      method: 'GET',
      headers,
    },
    Math.max(settings.timeoutMs, 120000)
  );

  if (res.status === 304) {
    return {
      orders: [],
      rawRows: [],
      rawCount: 0,
      totalAvailable: null,
      dateCutoff: '',
      loadedFrom: options?.from,
      loadedTo: options?.to,
      lookbackDays: 365,
      sourceUsed: '',
      detectedColumns: [],
      cached: true,
      stale: res.stale,
      etag: res.etag || options?.etag || '',
      notModified: true,
      latencyMs: 0,
      fetchedAt: '',
    };
  }

  if (!res.ok || !res.data?.ok) {
    const errMsg =
      (typeof res.data?.error === 'string' && res.data.error) ||
      `Không đọc được dữ liệu Lệnh kiểm tra QC từ SAP B1 (HTTP ${res.status}).`;
    const err: SapFetchError = new Error(errMsg);
    err.statusCode = res.status;
    err.circuitBreakerOpen = Boolean(res.data?.circuitBreakerOpen);
    throw err;
  }

  const rawRows = Array.isArray(res.data.rows)
    ? (res.data.rows.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')))
    : [];

  const orders = mapSapRowsToQcOrders(rawRows, settings.fieldMapping);
  const detectedColumns = Array.isArray(res.data.detectedColumns)
    ? (res.data.detectedColumns as string[])
    : rawRows[0]
      ? Object.keys(rawRows[0])
      : [];

  return {
    orders,
    rawRows,
    rawCount: typeof res.data.rawCount === 'number' ? res.data.rawCount : rawRows.length,
    totalAvailable: typeof res.data.totalAvailable === 'number' ? res.data.totalAvailable : null,
    dateCutoff: typeof res.data.dateCutoff === 'string' ? res.data.dateCutoff : '',
    loadedFrom: typeof res.data.loadedFrom === 'string' ? res.data.loadedFrom : options?.from,
    loadedTo: typeof res.data.loadedTo === 'string' ? res.data.loadedTo : options?.to,
    lookbackDays: typeof res.data.lookbackDays === 'number' ? res.data.lookbackDays : 365,
    sourceUsed: typeof res.data.sourceUsed === 'string' ? res.data.sourceUsed : '',
    detectedColumns,
    cached: Boolean(res.data.cached),
    stale: res.stale || Boolean(res.data.stale),
    cachedMonths: Array.isArray(res.data.cachedMonths)
      ? (res.data.cachedMonths as number[])
      : undefined,
    cachedMonthKeys: Array.isArray(res.data.cachedMonthKeys)
      ? (res.data.cachedMonthKeys as string[])
      : undefined,
    completeRange:
      typeof res.data.completeRange === 'boolean' ? res.data.completeRange : undefined,
    pendingMonths: Array.isArray(res.data.pendingMonths)
      ? (res.data.pendingMonths as number[])
      : undefined,
    pendingMonthKeys: Array.isArray(res.data.pendingMonthKeys)
      ? (res.data.pendingMonthKeys as string[])
      : undefined,
    etag: res.etag || '',
    notModified: false,
    latencyMs: typeof res.data.latencyMs === 'number' ? res.data.latencyMs : 0,
    fetchedAt:
      typeof res.data.fetchedAt === 'string' ? res.data.fetchedAt : new Date().toISOString(),
  };
}

export async function testSapConnection(
  settings: SapConnectionSettings,
  credentials?: SapCredentials
): Promise<SapConnectionDiagnostics> {
  const payload: Record<string, string> = {
    sourceStrategy: settings.sourceStrategy,
  };
  if (credentials?.targetUrl?.trim()) payload.targetUrl = credentials.targetUrl.trim();
  if (settings.companyDb.trim()) payload.companyDb = settings.companyDb.trim();
  if (credentials?.username.trim()) payload.username = credentials.username.trim();
  if (credentials?.password) payload.password = credentials.password;
  if (settings.sqlCode.trim()) payload.sqlCode = settings.sqlCode.trim();
  if (settings.udoEndpoint.trim()) payload.udoEndpoint = settings.udoEndpoint.trim();

  const res = await fetchJsonWithTimeout(
    '/api/sap/test',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    },
    settings.timeoutMs
  );

  const data = (res.data || {}) as unknown as SapConnectionDiagnostics;
  const detectedColumns = Array.isArray(data.detectedColumns) ? data.detectedColumns : [];
  return {
    ...data,
    ok: Boolean(data.ok),
    latencyMs: typeof data.latencyMs === 'number' ? data.latencyMs : 0,
    detectedColumns,
    matchedFieldCount:
      detectedColumns.length > 0
        ? countMatchedColumns(
            detectedColumns,
            settings.fieldMapping,
            data.sampleRow ? [data.sampleRow] : undefined
          )
        : undefined,
    steps: Array.isArray(data.steps) ? data.steps : [],
  };
}

export async function discoverSapQcSources(timeoutMs = 30000): Promise<SapDiscoverResult> {
  const res = await fetchJsonWithTimeout('/api/sap/discover', { method: 'GET' }, timeoutMs);
  if (!res.ok || !res.data?.ok) {
    throw new Error(
      (typeof res.data?.error === 'string' && res.data.error) ||
        `Không quét được danh sách UDO / SQLQuery trên SAP B1 (HTTP ${res.status}).`
    );
  }
  return {
    qcUdos: Array.isArray(res.data.qcUdos) ? (res.data.qcUdos as SapDiscoverResult['qcUdos']) : [],
    allUdos: Array.isArray(res.data.allUdos) ? (res.data.allUdos as SapDiscoverResult['allUdos']) : [],
    allUdoCount: typeof res.data.allUdoCount === 'number' ? res.data.allUdoCount : 0,
    qcTables: Array.isArray(res.data.qcTables)
      ? (res.data.qcTables as SapDiscoverResult['qcTables'])
      : [],
    allTables: Array.isArray(res.data.allTables)
      ? (res.data.allTables as SapDiscoverResult['allTables'])
      : [],
    allTableCount: typeof res.data.allTableCount === 'number' ? res.data.allTableCount : 0,
    qcSqlQueries: Array.isArray(res.data.qcSqlQueries)
      ? (res.data.qcSqlQueries as SapDiscoverResult['qcSqlQueries'])
      : [],
    allSqlQueries: Array.isArray(res.data.allSqlQueries)
      ? (res.data.allSqlQueries as SapDiscoverResult['allSqlQueries'])
      : [],
  };
}

export async function fetchQualityNoticesFromSap(options?: {
  forceRefresh?: boolean;
  endpoint?: string;
  timeoutMs?: number;
  etag?: string;
}): Promise<
  QualityNoticeFetchResult & { etag?: string; notModified?: boolean; stale?: boolean }
> {
  const params = new URLSearchParams();
  if (options?.endpoint?.trim()) params.set('endpoint', options.endpoint.trim());
  if (options?.forceRefresh) params.set('_nocache', '1');
  const qs = params.toString();

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options?.forceRefresh ? { 'X-QC-No-Cache': '1' } : {}),
  };
  if (!options?.forceRefresh && options?.etag) {
    headers['If-None-Match'] = options.etag;
  }

  const res = await fetchJsonWithTimeout(
    `/api/qc/notices${qs ? `?${qs}` : ''}`,
    {
      method: 'GET',
      headers,
    },
    Math.max(options?.timeoutMs || 90000, 60000)
  );

  if (res.status === 304) {
    return {
      rawRows: [],
      rawCount: 0,
      totalAvailable: null,
      sourceUsed: 'SAP B1 @GNSPL',
      detectedColumns: [],
      cached: true,
      stale: res.stale,
      latencyMs: 0,
      fetchedAt: '',
      etag: res.etag || options?.etag || '',
      notModified: true,
    };
  }

  if (!res.ok || !res.data?.ok) {
    const errMsg =
      (typeof res.data?.error === 'string' && res.data.error) ||
      `Không đọc được dữ liệu Thông báo chất lượng (@GNSPL) từ SAP B1 (HTTP ${res.status}).`;
    const err: SapFetchError = new Error(errMsg);
    err.statusCode = res.status;
    err.circuitBreakerOpen = Boolean(res.data?.circuitBreakerOpen);
    throw err;
  }

  const rawRows = Array.isArray(res.data.rows)
    ? res.data.rows.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    : [];

  return {
    rawRows,
    rawCount: typeof res.data.rawCount === 'number' ? res.data.rawCount : rawRows.length,
    totalAvailable: typeof res.data.totalAvailable === 'number' ? res.data.totalAvailable : null,
    sourceUsed: typeof res.data.sourceUsed === 'string' ? res.data.sourceUsed : 'SAP B1 @GNSPL',
    detectedColumns: Array.isArray(res.data.detectedColumns)
      ? (res.data.detectedColumns as string[])
      : rawRows[0]
        ? Object.keys(rawRows[0])
        : [],
    cached: Boolean(res.data.cached),
    stale: res.stale || Boolean(res.data.stale),
    latencyMs: typeof res.data.latencyMs === 'number' ? res.data.latencyMs : 0,
    fetchedAt:
      typeof res.data.fetchedAt === 'string' ? res.data.fetchedAt : new Date().toISOString(),
    etag: res.etag || '',
  };
}

function toStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v !== null && v !== undefined && String(v).trim() !== '') {
      out[k] = String(v).trim();
    }
  }
  return out;
}

function toColumnMetaArray(raw: unknown): QualityNoticeColumnMeta[] {
  if (!Array.isArray(raw)) return [];
  const out: QualityNoticeColumnMeta[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const key = typeof obj.key === 'string' ? obj.key.trim() : '';
    if (!key) continue;
    const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : key;
    const fieldId = typeof obj.fieldId === 'number' ? obj.fieldId : undefined;
    const vv = toStringRecord(obj.validValues);
    out.push({
      key,
      label,
      ...(fieldId !== undefined ? { fieldId } : {}),
      ...(Object.keys(vv).length > 0 ? { validValues: vv } : {}),
    });
  }
  return out;
}

export async function fetchQualityNoticeDetail(options: {
  docEntry?: string | number;
  code?: string;
  endpoint?: string;
  forceRefresh?: boolean;
  timeoutMs?: number;
}): Promise<QualityNoticeDetailResult> {
  const params = new URLSearchParams();
  if (options.docEntry !== undefined && String(options.docEntry).trim() !== '') {
    params.set('docEntry', String(options.docEntry).trim());
  }
  if (options.code && options.code.trim()) {
    params.set('code', options.code.trim());
  }
  if (options.endpoint && options.endpoint.trim()) {
    params.set('endpoint', options.endpoint.trim());
  }
  if (options.forceRefresh) {
    params.set('_nocache', '1');
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.forceRefresh ? { 'X-QC-No-Cache': '1' } : {}),
  };

  const res = await fetchJsonWithTimeout(
    `/api/qc/notices/detail?${params.toString()}`,
    { method: 'GET', headers },
    options.timeoutMs || 30000
  );

  if (!res.ok || !res.data?.ok) {
    const errMsg =
      (typeof res.data?.error === 'string' && res.data.error) ||
      `Không đọc được chi tiết phiếu thông báo chất lượng (HTTP ${res.status}).`;
    const err: SapFetchError = new Error(errMsg);
    err.statusCode = res.status;
    err.circuitBreakerOpen = Boolean(res.data?.circuitBreakerOpen);
    throw err;
  }

  const d = res.data;
  const doc =
    d.document && typeof d.document === 'object' && !Array.isArray(d.document)
      ? (d.document as Record<string, unknown>)
      : {};
  const rawMeta =
    d.metadata && typeof d.metadata === 'object' && !Array.isArray(d.metadata)
      ? (d.metadata as Record<string, unknown>)
      : {};
  const rawValidMap =
    rawMeta.headerValidValues &&
    typeof rawMeta.headerValidValues === 'object' &&
    !Array.isArray(rawMeta.headerValidValues)
      ? (rawMeta.headerValidValues as Record<string, unknown>)
      : {};
  const headerValidValues: Record<string, Record<string, string>> = {};
  for (const [fk, fv] of Object.entries(rawValidMap)) {
    const rec = toStringRecord(fv);
    if (Object.keys(rec).length > 0) headerValidValues[fk] = rec;
  }

  const metadata: QualityNoticeDetailMetadata = {
    headerLabels: toStringRecord(rawMeta.headerLabels),
    headerValidValues,
    causeColumns: toColumnMetaArray(rawMeta.causeColumns),
    attachmentColumns: toColumnMetaArray(rawMeta.attachmentColumns),
    departments: toStringRecord(rawMeta.departments),
    qualityCatalog: toStringRecord(rawMeta.qualityCatalog),
  };

  const filterRows = (val: unknown): Record<string, unknown>[] =>
    Array.isArray(val)
      ? val.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      : [];

  const rawImages = filterRows(d.imageAttachments);
  const imageAttachments: QualityNoticeImageAttachment[] = rawImages
    .map((item, idx) => {
      const rawPath = typeof item.rawPath === 'string' ? item.rawPath.trim() : '';
      const fileName = typeof item.fileName === 'string' ? item.fileName.trim() : '';
      const mimeType = typeof item.mimeType === 'string' ? item.mimeType.trim() : 'image/png';
      const index = typeof item.index === 'number' ? item.index : idx;
      const lineId = typeof item.lineId === 'number' ? item.lineId : undefined;
      return {
        index,
        ...(lineId !== undefined ? { lineId } : {}),
        rawPath,
        fileName,
        mimeType,
      };
    })
    .filter((item) => item.rawPath !== '');

  return {
    docEntry:
      typeof d.docEntry === 'number' || typeof d.docEntry === 'string'
        ? d.docEntry
        : (options.docEntry ?? options.code ?? ''),
    code: typeof d.code === 'string' ? d.code : String(options.code ?? options.docEntry ?? ''),
    entityName: typeof d.entityName === 'string' ? d.entityName : 'GNSPL',
    document: doc,
    causeRows: filterRows(d.causeRows),
    attachmentRows: filterRows(d.attachmentRows),
    departmentRows: filterRows(d.departmentRows),
    imageAttachments,
    metadata,
    cached: Boolean(d.cached),
    latencyMs: typeof d.latencyMs === 'number' ? d.latencyMs : 0,
    fetchedAt: typeof d.fetchedAt === 'string' ? d.fetchedAt : new Date().toISOString(),
  };
}

export function buildNoticeAttachmentImageUrl(
  docEntry: string | number,
  index: number,
  code?: string
): string {
  const params = new URLSearchParams();
  params.set('docEntry', String(docEntry).trim());
  params.set('index', String(index));
  if (code && code.trim()) params.set('code', code.trim());
  return `/api/qc/notices/attachment-image?${params.toString()}`;
}

function parseMesResponse(
  data: Record<string, unknown>,
  etag = ''
): MesOperationalTasksResult {
  const tasks = Array.isArray(data.tasks) ? (data.tasks as MesOperationalTasksResult['tasks']) : [];
  const dailyRollups = Array.isArray(data.dailyRollups)
    ? (data.dailyRollups as NonNullable<MesOperationalTasksResult['dailyRollups']>)
    : undefined;
  const stageWasteTasks = Array.isArray(data.stageWasteTasks)
    ? (data.stageWasteTasks as NonNullable<MesOperationalTasksResult['stageWasteTasks']>)
    : undefined;
  const hasFactoryQuantityRollups = Boolean(
    dailyRollups?.length && dailyRollups.every((row) => typeof row.factoryUsedQuantity === 'number')
  );
  const lookupMaps =
    data.lookupMaps && typeof data.lookupMaps === 'object'
      ? (data.lookupMaps as MesOperationalTasksResult['lookupMaps'])
      : undefined;
  const warehouseScrapRollups = Array.isArray(data.warehouseScrapRollups)
    ? (data.warehouseScrapRollups as NonNullable<MesOperationalTasksResult['warehouseScrapRollups']>)
    : undefined;
  const warehouseScrapItems = Array.isArray(data.warehouseScrapItems)
    ? (data.warehouseScrapItems as NonNullable<MesOperationalTasksResult['warehouseScrapItems']>)
    : undefined;
  const computedUsed = hasFactoryQuantityRollups
    ? dailyRollups!.reduce((sum, row) => sum + (Number(row.factoryUsedQuantity) || 0), 0)
    : tasks.length > 0
      ? sumDistinctMesOutputQuantity(tasks)
      : 0;
  return {
    sourceMode:
      data.sourceMode === 'api' || data.sourceMode === 'file' || data.sourceMode === 'manual'
        ? data.sourceMode
        : 'none',
    sourceLabel: typeof data.sourceLabel === 'string' ? data.sourceLabel : 'Chưa nạp dữ liệu MES',
    apiConfigured: Boolean(data.apiConfigured),
    apiHost: typeof data.apiHost === 'string' ? data.apiHost : '',
    fileName: typeof data.fileName === 'string' ? data.fileName : '',
    note: typeof data.note === 'string' ? data.note : '',
    tasks,
    ...(dailyRollups ? { dailyRollups } : {}),
    ...(stageWasteTasks ? { stageWasteTasks } : {}),
    ...(lookupMaps ? { lookupMaps } : {}),
    ...(warehouseScrapRollups ? { warehouseScrapRollups } : {}),
    ...(warehouseScrapItems ? { warehouseScrapItems } : {}),
    warehouseScrapWarehouseNumber:
      typeof data.warehouseScrapWarehouseNumber === 'string' ? data.warehouseScrapWarehouseNumber : '',
    warehouseScrapAvailable: data.warehouseScrapAvailable === true,
    compact: Boolean(data.compact),
    stale: Boolean(data.stale),
    staleFallback: Boolean(data.staleFallback),
    syncing: Boolean(data.syncing),
    ...(data.syncProgress && typeof data.syncProgress === 'object'
      ? { syncProgress: data.syncProgress as MesOperationalTasksResult['syncProgress'] }
      : {}),
    etag: etag || (typeof data.etag === 'string' ? data.etag : ''),
    taskCount: typeof data.taskCount === 'number' ? data.taskCount : tasks.length,
    totalUsedQuantity:
      hasFactoryQuantityRollups || tasks.length > 0 || Boolean(dailyRollups?.length)
        ? computedUsed
        : typeof data.totalUsedQuantity === 'number'
          ? data.totalUsedQuantity
          : computedUsed,
    totalRemainingQuantity:
      typeof data.totalRemainingQuantity === 'number' ? data.totalRemainingQuantity : 0,
    totalPlannedQuantity:
      typeof data.totalPlannedQuantity === 'number' ? data.totalPlannedQuantity : 0,
    cached: Boolean(data.cached),
    latencyMs: typeof data.latencyMs === 'number' ? data.latencyMs : 0,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : '',
  };
}

export async function fetchMesOperationalTasks(options?: {
  forceRefresh?: boolean;
  etag?: string;
}): Promise<
  | { notModified: true; etag: string; stale?: boolean }
  | ({ notModified: false } & MesOperationalTasksResult)
> {
  const url = options?.forceRefresh
    ? '/api/mes/operational-tasks?compact=1&_nocache=1'
    : '/api/mes/operational-tasks?compact=1';
  const headers: Record<string, string> = {};
  if (options?.etag && !options?.forceRefresh) {
    headers['If-None-Match'] = options.etag;
  }
  const res = await fetchJsonWithTimeout(url, { method: 'GET', headers }, 180000);
  if (res.status === 304) {
    return { notModified: true, etag: res.etag || options?.etag || '', stale: res.stale };
  }
  if (!res.ok || !res.data?.ok) {
    throw new Error(
      (typeof res.data?.error === 'string' && res.data.error) ||
        `Không đọc được dữ liệu Operational tasks từ MES (HTTP ${res.status}).`
    );
  }
  const parsed = parseMesResponse(res.data, res.etag);
  return { notModified: false, ...parsed, stale: res.stale || Boolean(parsed.stale) };
}

export async function fetchMesStageWastes(options?: {
  forceRefresh?: boolean;
  etag?: string;
}): Promise<
  | { notModified: true; etag: string; stale?: boolean }
  | ({ notModified: false } & MesStageWastesResult)
> {
  const url = options?.forceRefresh
    ? '/api/mes/stage-wastes?_nocache=1'
    : '/api/mes/stage-wastes';
  const headers: Record<string, string> = {};
  if (options?.etag && !options?.forceRefresh) {
    headers['If-None-Match'] = options.etag;
  }
  const res = await fetchJsonWithTimeout(url, { method: 'GET', headers }, 65000);
  if (res.status === 304) {
    return { notModified: true, etag: res.etag || options?.etag || '', stale: res.stale };
  }
  if (!res.ok || !res.data?.ok) {
    throw new Error(
      (typeof res.data?.error === 'string' && res.data.error) ||
        `Không đọc được dữ liệu Hàng lỗi công đoạn (NG > 0) từ MES (HTTP ${res.status}).`
    );
  }
  const d = res.data;
  const stageWasteTasks = Array.isArray(d.stageWasteTasks)
    ? (d.stageWasteTasks as MesStageWastesResult['stageWasteTasks'])
    : [];
  return {
    notModified: false,
    sourceMode:
      d.sourceMode === 'api' || d.sourceMode === 'file' || d.sourceMode === 'manual'
        ? d.sourceMode
        : 'none',
    sourceLabel: typeof d.sourceLabel === 'string' ? d.sourceLabel : 'MES NG > 0',
    apiConfigured: Boolean(d.apiConfigured),
    apiHost: typeof d.apiHost === 'string' ? d.apiHost : '',
    stageWasteTasks,
    wasteTaskCount: typeof d.wasteTaskCount === 'number' ? d.wasteTaskCount : stageWasteTasks.length,
    totalWastes: typeof d.totalWastes === 'number' ? d.totalWastes : 0,
    cached: Boolean(d.cached),
    stale: res.stale || Boolean(d.stale),
    staleFallback: Boolean(d.staleFallback),
    etag: res.etag || (typeof d.etag === 'string' ? d.etag : ''),
    latencyMs: typeof d.latencyMs === 'number' ? d.latencyMs : 0,
    updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : '',
  };
}

export async function fetchMesNgMaterials(options?: {
  forceRefresh?: boolean;
  timeoutMs?: number;
  etag?: string;
}): Promise<MesNgMaterialsResult & { notModified?: boolean }> {
  const params = new URLSearchParams();
  if (options?.forceRefresh) params.set('_nocache', '1');
  const qs = params.toString();

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options?.forceRefresh ? { 'X-QC-No-Cache': '1' } : {}),
  };
  if (!options?.forceRefresh && options?.etag) {
    headers['If-None-Match'] = options.etag;
  }

  const res = await fetchJsonWithTimeout(
    `/api/mes/ng-materials${qs ? `?${qs}` : ''}`,
    { method: 'GET', headers },
    options?.timeoutMs || 60000
  );

  if (res.status === 304) {
    return {
      sourceMode: 'api',
      sourceLabel: 'MES Kho NG · Material',
      apiConfigured: true,
      apiHost: '',
      items: [],
      itemCount: 0,
      totalQuantity: 0,
      warehouses: [],
      cached: true,
      stale: res.stale,
      etag: res.etag || options?.etag || '',
      latencyMs: 0,
      updatedAt: '',
      notModified: true,
    };
  }

  if (!res.ok || !res.data?.ok) {
    const errMsg =
      (typeof res.data?.error === 'string' && res.data.error) ||
      `Không đọc được dữ liệu kho NG Nguyên vật liệu từ MES (HTTP ${res.status}).`;
    const err: SapFetchError = new Error(errMsg);
    err.statusCode = res.status;
    throw err;
  }

  const d = res.data;
  const items = Array.isArray(d.items) ? (d.items as MesNgMaterialItem[]) : [];
  const warehouses = Array.isArray(d.warehouses) ? (d.warehouses as MesNgWarehouseInfo[]) : [];

  return {
    sourceMode:
      d.sourceMode === 'api' || d.sourceMode === 'file' || d.sourceMode === 'manual'
        ? d.sourceMode
        : 'none',
    sourceLabel: typeof d.sourceLabel === 'string' ? d.sourceLabel : 'MES Kho NG · Material',
    apiConfigured: Boolean(d.apiConfigured),
    apiHost: typeof d.apiHost === 'string' ? d.apiHost : '',
    items,
    itemCount: typeof d.itemCount === 'number' ? d.itemCount : items.length,
    totalQuantity: typeof d.totalQuantity === 'number' ? d.totalQuantity : 0,
    warehouses,
    cached: Boolean(d.cached),
    stale: res.stale || Boolean(d.stale),
    staleFallback: Boolean(d.staleFallback),
    etag: res.etag || (typeof d.etag === 'string' ? d.etag : ''),
    latencyMs: typeof d.latencyMs === 'number' ? d.latencyMs : 0,
    updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : '',
  };
}

export async function fetchMesNgComponents(options?: {
  forceRefresh?: boolean;
  timeoutMs?: number;
  etag?: string;
}): Promise<MesNgComponentsResult & { notModified?: boolean }> {
  const params = new URLSearchParams();
  if (options?.forceRefresh) params.set('_nocache', '1');
  const qs = params.toString();

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options?.forceRefresh ? { 'X-QC-No-Cache': '1' } : {}),
  };
  if (!options?.forceRefresh && options?.etag) {
    headers['If-None-Match'] = options.etag;
  }

  const res = await fetchJsonWithTimeout(
    `/api/mes/ng-components${qs ? `?${qs}` : ''}`,
    { method: 'GET', headers },
    options?.timeoutMs || 60000
  );

  if (res.status === 304) {
    return {
      sourceMode: 'api',
      sourceLabel: 'MES Kho NG_VT · Linh kiện',
      apiConfigured: true,
      apiHost: '',
      warehouseNumber: 'NG_VT',
      items: [],
      itemCount: 0,
      totalQuantity: 0,
      excludedInTechnologiesCount: 0,
      technologyCodesCount: 0,
      cached: true,
      stale: res.stale,
      etag: res.etag || options?.etag || '',
      latencyMs: 0,
      updatedAt: '',
      notModified: true,
    };
  }

  if (!res.ok || !res.data?.ok) {
    const errMsg =
      (typeof res.data?.error === 'string' && res.data.error) ||
      `Không đọc được dữ liệu kho NG_VT Linh kiện từ MES (HTTP ${res.status}).`;
    const err: SapFetchError = new Error(errMsg);
    err.statusCode = res.status;
    throw err;
  }

  const d = res.data;
  const items = Array.isArray(d.items) ? (d.items as MesNgMaterialItem[]) : [];

  return {
    sourceMode:
      d.sourceMode === 'api' || d.sourceMode === 'file' || d.sourceMode === 'manual'
        ? d.sourceMode
        : 'none',
    sourceLabel: typeof d.sourceLabel === 'string' ? d.sourceLabel : 'MES Kho NG_VT · Linh kiện',
    apiConfigured: Boolean(d.apiConfigured),
    apiHost: typeof d.apiHost === 'string' ? d.apiHost : '',
    warehouseNumber: typeof d.warehouseNumber === 'string' ? d.warehouseNumber : 'NG_VT',
    items,
    itemCount: typeof d.itemCount === 'number' ? d.itemCount : items.length,
    totalQuantity: typeof d.totalQuantity === 'number' ? d.totalQuantity : 0,
    excludedInTechnologiesCount:
      typeof d.excludedInTechnologiesCount === 'number' ? d.excludedInTechnologiesCount : 0,
    technologyCodesCount:
      typeof d.technologyCodesCount === 'number' ? d.technologyCodesCount : 0,
    cached: Boolean(d.cached),
    stale: res.stale || Boolean(d.stale),
    staleFallback: Boolean(d.staleFallback),
    etag: res.etag || (typeof d.etag === 'string' ? d.etag : ''),
    latencyMs: typeof d.latencyMs === 'number' ? d.latencyMs : 0,
    updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : '',
  };
}

export const DEFAULT_DASHBOARD_TARGETS_CLIENT: DashboardTargetsConfig = {
  factoryNgPpm: 200,
  factoryScrapPpm: 30,
  stageDefectNgPpm: 200,
  stageDefectDivisionTargets: {},
  stageDefectDivisionScrapTargets: {},
  incomingMaterialNgPct: 1,
  incomingMaterialWarehouseTargets: {},
  updatedAt: '',
};

function parsePositiveTarget(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const num =
    typeof raw === 'number'
      ? raw
      : Number(String(raw).trim().replace(/\s+/g, '').replace(',', '.'));
  if (!Number.isFinite(num) || num <= 0 || num > 1_000_000) return null;
  return Math.round(num * 100) / 100;
}

function parsePositivePctTarget(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const num =
    typeof raw === 'number'
      ? raw
      : Number(String(raw).trim().replace(/\s+/g, '').replace(',', '.'));
  if (!Number.isFinite(num) || num <= 0 || num > 100) return null;
  return Math.round(num * 10000) / 10000;
}

function normalizeDivisionTargetMap(
  rawMap: unknown,
  parser: (v: unknown) => number | null = parsePositiveTarget
): Record<string, number> {
  const divisionMap: Record<string, number> = {};
  if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
    for (const [k, v] of Object.entries(rawMap as Record<string, unknown>)) {
      const normKey = String(k || '').trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 80);
      const val = parser(v);
      if (normKey && val !== null) {
        divisionMap[normKey] = val;
      }
    }
  }
  return divisionMap;
}

export function normalizeDashboardTargets(raw: unknown): DashboardTargetsConfig {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    factoryNgPpm: parsePositiveTarget(src.factoryNgPpm) ?? DEFAULT_DASHBOARD_TARGETS_CLIENT.factoryNgPpm,
    factoryScrapPpm:
      parsePositiveTarget(src.factoryScrapPpm) ?? DEFAULT_DASHBOARD_TARGETS_CLIENT.factoryScrapPpm,
    stageDefectNgPpm:
      parsePositiveTarget(src.stageDefectNgPpm) ?? DEFAULT_DASHBOARD_TARGETS_CLIENT.stageDefectNgPpm,
    stageDefectDivisionTargets: normalizeDivisionTargetMap(src.stageDefectDivisionTargets),
    stageDefectDivisionScrapTargets: normalizeDivisionTargetMap(src.stageDefectDivisionScrapTargets),
    incomingMaterialNgPct:
      parsePositivePctTarget(src.incomingMaterialNgPct) ??
      DEFAULT_DASHBOARD_TARGETS_CLIENT.incomingMaterialNgPct,
    incomingMaterialWarehouseTargets: normalizeDivisionTargetMap(
      src.incomingMaterialWarehouseTargets,
      parsePositivePctTarget
    ),
    updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : '',
  };
}

export async function fetchDashboardTargets(): Promise<DashboardTargetsConfig> {
  const res = await fetchJsonWithTimeout(
    '/api/settings/targets',
    { method: 'GET', cache: 'no-store' },
    15000
  );
  if (!res.ok || !res.data?.ok) {
    throw new Error(
      (typeof res.data?.error === 'string' && res.data.error) ||
        `Không đọc được mục tiêu đồng bộ từ máy chủ (HTTP ${res.status}).`
    );
  }
  return normalizeDashboardTargets(res.data.targets);
}

export async function saveDashboardTargets(
  patch: DashboardTargetsPatch
): Promise<DashboardTargetsConfig> {
  const res = await fetchJsonWithTimeout(
    '/api/settings/targets',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
    15000
  );
  if (!res.ok || !res.data?.ok) {
    throw new Error(
      (typeof res.data?.error === 'string' && res.data.error) ||
        `Không lưu được mục tiêu lên máy chủ (HTTP ${res.status}).`
    );
  }
  return normalizeDashboardTargets(res.data.targets);
}

export async function fetchSapGrpoMaterialReceipts(options?: {
  year?: number;
  forceRefresh?: boolean;
  timeoutMs?: number;
  etag?: string;
}): Promise<SapGrpoMaterialReceiptsResult & { notModified?: boolean }> {
  const targetYear = options?.year || new Date().getFullYear();
  const params = new URLSearchParams();
  params.set('year', String(targetYear));
  if (options?.forceRefresh) params.set('_nocache', '1');

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options?.forceRefresh ? { 'X-QC-No-Cache': '1' } : {}),
  };
  if (!options?.forceRefresh && options?.etag) {
    headers['If-None-Match'] = options.etag;
  }

  const res = await fetchJsonWithTimeout(
    `/api/qc/incoming-materials/grpo?${params.toString()}`,
    { method: 'GET', headers },
    options?.timeoutMs || 60000
  );

  if (res.status === 304) {
    return {
      year: targetYear,
      sourceUsed: 'PurchaseDeliveryNotes',
      items: [],
      itemCount: 0,
      totalQuantity: 0,
      openCount: 0,
      closedCount: 0,
      cached: true,
      stale: res.stale,
      etag: res.etag || options?.etag || '',
      fetchedAt: '',
      notModified: true,
    };
  }

  if (!res.ok || !res.data?.ok) {
    const errMsg =
      (typeof res.data?.error === 'string' && res.data.error) ||
      `Không đọc được phiếu nhập kho hàng mua NVL từ SAP (HTTP ${res.status}).`;
    const err: SapFetchError = new Error(errMsg);
    err.statusCode = res.status;
    err.circuitBreakerOpen = Boolean(res.data?.circuitBreakerOpen);
    throw err;
  }

  const d = res.data;
  const items = Array.isArray(d.items) ? (d.items as SapGrpoMaterialReceiptItem[]) : [];

  return {
    year: typeof d.year === 'number' ? d.year : targetYear,
    sourceUsed: typeof d.sourceUsed === 'string' ? d.sourceUsed : 'PurchaseDeliveryNotes',
    items,
    itemCount: typeof d.itemCount === 'number' ? d.itemCount : items.length,
    totalQuantity: typeof d.totalQuantity === 'number' ? d.totalQuantity : 0,
    openCount: typeof d.openCount === 'number' ? d.openCount : 0,
    closedCount: typeof d.closedCount === 'number' ? d.closedCount : 0,
    excludedCancelledCount:
      typeof d.excludedCancelledCount === 'number' ? d.excludedCancelledCount : 0,
    excludedNonKgCount: typeof d.excludedNonKgCount === 'number' ? d.excludedNonKgCount : 0,
    excludedNonMaterialCount:
      typeof d.excludedNonMaterialCount === 'number' ? d.excludedNonMaterialCount : 0,
    cached: Boolean(d.cached),
    stale: res.stale || Boolean(d.stale),
    etag: res.etag || (typeof d.etag === 'string' ? d.etag : ''),
    fetchedAt: typeof d.fetchedAt === 'string' ? d.fetchedAt : '',
  };
}
