import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const CACHE_SCHEMA_VERSION = 3;
const DEFAULT_STALE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // Giữ bản đệm tháng hiện tại tối đa 7 ngày (SWR)
const PAST_MONTH_FRESH_TTL_MS = 24 * 60 * 60 * 1000; // Các tháng đã chốt trong năm giữ tươi 24 giờ (không gọi lại SAP liên tục)
const PAST_MONTH_STALE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // Giữ bản đệm đĩa các tháng đã chốt tối đa 30 ngày
const MAX_ORDERS_ENTRIES = 36; // Đủ lưu trọn 12+ tháng cố định + các cửa sổ tùy chọn gần nhất
const MAX_NOTICES_ENTRIES = 6;
const WARMUP_MONTH_PAUSE_MS = 1200; // Nghỉ nhẹ 1.2s giữa mỗi tháng khi làm ấm lần đầu để SAP B1 luôn cực nhẹ tải
const SWR_BG_FAIL_COOLDOWN_MS = 60 * 1000; // Nghỉ 60s trước khi thử lại nền nếu vừa lỗi SAP

function normalizeKeyPart(value) {
  return String(value ?? '').trim();
}

function buildOrdersPrefixKey({ companyDb = '', sourceStrategy = 'auto', sqlCode = '', udoEndpoint = '' } = {}) {
  return [
    normalizeKeyPart(companyDb).toUpperCase(),
    normalizeKeyPart(sourceStrategy).toLowerCase() || 'auto',
    normalizeKeyPart(sqlCode),
    normalizeKeyPart(udoEndpoint).toUpperCase(),
  ].join('|');
}

function buildOrdersCacheKey(params = {}) {
  return [
    buildOrdersPrefixKey(params),
    normalizeKeyPart(params.from),
    normalizeKeyPart(params.to),
  ].join('|');
}

function isValidQualityNoticesPayload(payload) {
  if (!payload || !Array.isArray(payload.rows)) return false;
  const sourceUsed = String(payload.sourceUsed || '');
  if (/\bCHECKLIST(?:_01)?\b/i.test(sourceUsed)) return false;
  if (payload.rows.length > 0) {
    const first = payload.rows[0];
    if (first && typeof first === 'object') {
      const obj = String(first.Object || '').trim();
      if (obj && !/GNSPL/i.test(obj)) return false;
      if ('U_Workstation_ID' in first && !('U_sothongbao' in first) && !('U_SoLuong' in first)) {
        return false;
      }
    }
  }
  return true;
}

function buildNoticesCacheKey({ companyDb = '', endpoint = '' } = {}) {
  return [
    normalizeKeyPart(companyDb).toUpperCase(),
    normalizeKeyPart(endpoint).toUpperCase() || 'AUTO',
  ].join('|');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function getMonthDateRange(year, month) {
  const lastDay = new Date(year, month, 0).getDate();
  return {
    from: `${year}-${pad2(month)}-01`,
    to: `${year}-${pad2(month)}-${pad2(lastDay)}`,
  };
}

function getCurrentCalendarInfo() {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  return {
    year,
    month,
    currentMonthStart: `${year}-${pad2(month)}-01`,
    currentMonthRange: getMonthDateRange(year, month),
  };
}

function isClosedPastRange(toIso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(toIso || ''))) return false;
  const { currentMonthStart } = getCurrentCalendarInfo();
  return toIso < currentMonthStart;
}

function isFullCalendarMonthRange(fromIso, toIso) {
  const mFrom = String(fromIso || '').match(/^(\d{4})-(\d{2})-01$/);
  if (!mFrom) return false;
  const expected = getMonthDateRange(Number(mFrom[1]), Number(mFrom[2]));
  return fromIso === expected.from && toIso === expected.to;
}

function getSpannedCalendarMonths(fromIso, toIso, maxMonthCap = null) {
  const mFrom = String(fromIso || '').match(/^(\d{4})-(\d{2})-\d{2}$/);
  const mTo = String(toIso || '').match(/^(\d{4})-(\d{2})-\d{2}$/);
  if (!mFrom || !mTo || fromIso > toIso) return [];
  const startY = Number(mFrom[1]);
  const startM = Number(mFrom[2]);
  const endY = Number(mTo[1]);
  const endM = Number(mTo[2]);
  const totalSpan = (endY - startY) * 12 + (endM - startM) + 1;
  if (totalSpan <= 0 || totalSpan > 18) return [];

  const months = [];
  let y = startY;
  let m = startM;
  for (let i = 0; i < totalSpan; i++) {
    if (maxMonthCap && (y > maxMonthCap.year || (y === maxMonthCap.year && m > maxMonthCap.month))) {
      break;
    }
    months.push({ year: y, month: m, monthKey: `${y}-${pad2(m)}`, ...getMonthDateRange(y, m) });
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return months;
}

function extractRowIsoDate(row) {
  if (!row || typeof row !== 'object') return '';
  const candidates = [
    row.U_FilterDate,
    row.U_PlannedDate,
    row.U_DocDate,
    row.DocDate,
    row.CreateDate,
    row.U_NgayKT,
    row.U_NgayKiemTra,
    row.U_NgayCT,
    row.U_NgayLap,
    row.U_Ngay,
    row.NgayKT,
  ];
  for (const val of candidates) {
    if (!val) continue;
    const s = String(val).trim();
    const iso = s.match(/^(\d{4}-\d{2}-\d{2})/);
    if (iso) return iso[1];
    const compact = s.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;
  }
  return '';
}

function computePayloadEtag(prefix, payload) {
  const hash = crypto
    .createHash('sha1')
    .update(
      JSON.stringify({
        fetchedAt: payload?.fetchedAt || '',
        rawCount: payload?.rawCount ?? 0,
        totalAvailable: payload?.totalAvailable ?? null,
        sourceUsed: payload?.sourceUsed || '',
        loadedFrom: payload?.loadedFrom || '',
        loadedTo: payload?.loadedTo || '',
        cachedMonths: payload?.cachedMonths || null,
        cachedMonthKeys: payload?.cachedMonthKeys || null,
        pendingMonthKeys: payload?.pendingMonthKeys || null,
      })
    )
    .digest('hex')
    .slice(0, 16);
  return `"${prefix}-${hash}"`;
}

function readGzipJson(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = zlib.gunzipSync(fs.readFileSync(filePath)).toString('utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || (parsed.version !== 1 && parsed.version !== CACHE_SCHEMA_VERSION) || !parsed.entries) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeGzipJsonAtomic(filePath, data) {
  if (!filePath) return;
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(data), 'utf8'), { level: 5 });
    fs.writeFileSync(tmpPath, gz);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    console.warn(
      `[QC Dashboard] Không lưu được bản đệm đĩa (${path.basename(filePath)}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

function sleepMs(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

/**
 * Bộ đệm đĩa bền vững theo từng tháng + Stale-While-Revalidate (SWR) + Làm ấm đủ 12 tháng cho SAP QC Orders & Quality Notices.
 * - KHÔNG chỉnh sửa hay can thiệp vào sapSessionManager.mjs / fqm0301Engine.mjs (giữ nguyên 100% lớp chống quá tải SAP).
 * - Các tháng đã chốt trong năm được lưu bền vững trên đĩa (TTL 24h), chỉ làm mới tháng hiện tại mỗi 5-10 phút.
 * - Tự động ghép (stitch) nhiều tháng từ RAM/đĩa trong <20ms khi trình duyệt cần cả năm hoặc kỳ nhiều tháng (0 request thêm vào SAP!).
 */
export function createSapDiskCacheStore({ sapManager, cacheDir = '', freshTtlMs = 5 * 60 * 1000 } = {}) {
  const effectiveFreshTtlMs = Math.max(15_000, Number(freshTtlMs) || 5 * 60 * 1000);
  const ordersFile = cacheDir ? path.join(cacheDir, 'sap-qc-orders-cache.json.gz') : '';
  const noticesFile = cacheDir ? path.join(cacheDir, 'sap-qc-notices-cache.json.gz') : '';
  const grpoMaterialsFile = cacheDir ? path.join(cacheDir, 'sap-grpo-materials-cache.json.gz') : '';

  /** @type {Map<string, { savedAt: number, etag: string, from: string, to: string, prefix: string, payload: Record<string, any> }>} */
  const ordersMap = new Map();
  /** @type {Map<string, { savedAt: number, etag: string, payload: Record<string, any> }>} */
  const noticesMap = new Map();
  /** @type {Map<string, { savedAt: number, etag: string, payload: Record<string, any> }>} */
  const grpoMaterialsMap = new Map();
  /** @type {Map<string, Promise<any>>} */
  const inFlightOrders = new Map();
  /** @type {Map<string, Promise<any>>} */
  const inFlightNotices = new Map();
  /** @type {Map<string, Promise<any>>} */
  const inFlightGrpoMaterials = new Map();
  /** @type {Map<string, number>} */
  const lastOrdersBgFailAt = new Map();
  /** @type {Map<string, number>} */
  const lastNoticesBgFailAt = new Map();
  /** @type {Map<string, number>} */
  const lastGrpoMaterialsBgFailAt = new Map();

  let warmupTimer = null;
  let periodicTimer = null;
  let warmupInFlight = null;
  let destroyed = false;

  function getEntryTtls(toIso) {
    if (isClosedPastRange(toIso)) {
      return {
        freshTtl: Math.max(effectiveFreshTtlMs, PAST_MONTH_FRESH_TTL_MS),
        staleMaxAge: PAST_MONTH_STALE_MAX_AGE_MS,
      };
    }
    return {
      freshTtl: effectiveFreshTtlMs,
      staleMaxAge: DEFAULT_STALE_MAX_AGE_MS,
    };
  }

  function hydrateFromDisk() {
    if (!cacheDir) return;
    const now = Date.now();
    const ordersDisk = readGzipJson(ordersFile);
    if (ordersDisk?.entries && typeof ordersDisk.entries === 'object') {
      for (const [k, entry] of Object.entries(ordersDisk.entries)) {
        if (!entry || !entry.payload || !Array.isArray(entry.payload.rows)) continue;
        // Bỏ qua bản đệm cũ bị đọc nhầm bảng đơn UDO (FQM03) (thiếu lệnh Khởi tạo từ FQM0301 Engine)
        if (entry.payload.sourceUsed === 'UDO (FQM03)') continue;
        const parts = k.split('|');
        const from = entry.from || entry.payload.loadedFrom || parts[4] || '';
        const to = entry.to || entry.payload.loadedTo || parts[5] || '';
        const prefix = entry.prefix || parts.slice(0, 4).join('|');
        const { staleMaxAge } = getEntryTtls(to);
        if (Number(entry.savedAt) > 0 && now - Number(entry.savedAt) < staleMaxAge) {
          ordersMap.set(k, {
            savedAt: Number(entry.savedAt),
            etag:
              typeof entry.etag === 'string' && entry.etag
                ? entry.etag
                : computePayloadEtag('qc-orders', entry.payload),
            from,
            to,
            prefix,
            payload: entry.payload,
          });
        }
      }
    }

    const noticesDisk = readGzipJson(noticesFile);
    if (noticesDisk?.entries && typeof noticesDisk.entries === 'object') {
      for (const [k, entry] of Object.entries(noticesDisk.entries)) {
        if (
          entry &&
          isValidQualityNoticesPayload(entry.payload) &&
          Number(entry.savedAt) > 0 &&
          now - Number(entry.savedAt) < DEFAULT_STALE_MAX_AGE_MS
        ) {
          noticesMap.set(k, {
            savedAt: Number(entry.savedAt),
            etag:
              typeof entry.etag === 'string' && entry.etag
                ? entry.etag
                : computePayloadEtag('qc-notices', entry.payload),
            payload: entry.payload,
          });
        }
      }
    }

    const grpoDisk = readGzipJson(grpoMaterialsFile);
    if (grpoDisk?.entries && typeof grpoDisk.entries === 'object') {
      for (const [k, entry] of Object.entries(grpoDisk.entries)) {
        if (
          entry &&
          entry.payload &&
          Array.isArray(entry.payload.items) &&
          Number(entry.savedAt) > 0 &&
          now - Number(entry.savedAt) < DEFAULT_STALE_MAX_AGE_MS
        ) {
          grpoMaterialsMap.set(k, {
            savedAt: Number(entry.savedAt),
            etag:
              typeof entry.etag === 'string' && entry.etag
                ? entry.etag
                : computePayloadEtag('grpo-materials', entry.payload),
            payload: entry.payload,
          });
        }
      }
    }

    if (ordersMap.size > 0 || noticesMap.size > 0 || grpoMaterialsMap.size > 0) {
      console.log(
        `[QC Dashboard] Đã nạp tức thì bản đệm đĩa SAP (${ordersMap.size} cửa sổ Lệnh KT · ${noticesMap.size} bộ Thông báo CL · ${grpoMaterialsMap.size} bộ GRPO NVL)`
      );
    }
  }

  function persistOrders() {
    if (!ordersFile) return;
    // Luôn ưu tiên giữ nguyên các phân vùng trọn tháng (YYYY-MM-01..cuối tháng) để không bị đẩy ra bởi cửa sổ tùy chọn nhỏ
    const sorted = Array.from(ordersMap.entries())
      .sort((a, b) => {
        const aMonth = isFullCalendarMonthRange(a[1].from, a[1].to) ? 1 : 0;
        const bMonth = isFullCalendarMonthRange(b[1].from, b[1].to) ? 1 : 0;
        if (aMonth !== bMonth) return bMonth - aMonth;
        return b[1].savedAt - a[1].savedAt;
      })
      .slice(0, MAX_ORDERS_ENTRIES);
    ordersMap.clear();
    const entries = {};
    for (const [k, v] of sorted) {
      ordersMap.set(k, v);
      entries[k] = v;
    }
    writeGzipJsonAtomic(ordersFile, {
      version: CACHE_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      entries,
    });
  }

  function persistNotices() {
    if (!noticesFile) return;
    const sorted = Array.from(noticesMap.entries())
      .sort((a, b) => b[1].savedAt - a[1].savedAt)
      .slice(0, MAX_NOTICES_ENTRIES);
    noticesMap.clear();
    const entries = {};
    for (const [k, v] of sorted) {
      noticesMap.set(k, v);
      entries[k] = v;
    }
    writeGzipJsonAtomic(noticesFile, {
      version: CACHE_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      entries,
    });
  }

  function persistGrpoMaterials() {
    if (!grpoMaterialsFile) return;
    const sorted = Array.from(grpoMaterialsMap.entries())
      .sort((a, b) => b[1].savedAt - a[1].savedAt)
      .slice(0, 6);
    grpoMaterialsMap.clear();
    const entries = {};
    for (const [k, v] of sorted) {
      grpoMaterialsMap.set(k, v);
      entries[k] = v;
    }
    writeGzipJsonAtomic(grpoMaterialsFile, {
      version: CACHE_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      entries,
    });
  }

  function canRunBackgroundSapCall() {
    if (destroyed || !sapManager) return false;
    const h = sapManager.getHealthStatus();
    return Boolean(h.sapConfigured && (h.hasServerCredentials || h.sessionActive) && !h.circuitBreakerOpen);
  }

  function stitchEntriesForRange(prefix, from, to, { allowPartial = false } = {}) {
    const { year: curYear, month: curMonth } = getCurrentCalendarInfo();
    const spanned = getSpannedCalendarMonths(
      from,
      to,
      allowPartial ? { year: curYear, month: curMonth } : null
    );
    if (spanned.length === 0) return null;

    const now = Date.now();
    const foundEntries = [];
    const cachedMonths = [];
    const cachedMonthKeys = [];
    const missingMonths = [];
    let anyStale = false;
    let latestFetchedAt = '';
    let sourceUsed = '';
    const columnSet = new Set();

    for (const mInfo of spanned) {
      const mKey = `${prefix}|${mInfo.from}|${mInfo.to}`;
      const entry = ordersMap.get(mKey);
      const { freshTtl, staleMaxAge } = getEntryTtls(mInfo.to);
      if (entry && now - entry.savedAt < staleMaxAge) {
        foundEntries.push({ mInfo, entry });
        cachedMonths.push(mInfo.month);
        cachedMonthKeys.push(mInfo.monthKey);
        if (now - entry.savedAt >= freshTtl) anyStale = true;
        if (entry.payload.fetchedAt && entry.payload.fetchedAt > latestFetchedAt) {
          latestFetchedAt = entry.payload.fetchedAt;
        }
        if (!sourceUsed && entry.payload.sourceUsed) sourceUsed = entry.payload.sourceUsed;
        for (const col of entry.payload.detectedColumns || []) columnSet.add(col);
      } else {
        missingMonths.push(mInfo);
      }
    }

    if (foundEntries.length === 0) return null;
    if (!allowPartial && missingMonths.length > 0) return null;

    // Ghép 100% không mất dữ liệu (lossless): mỗi phân vùng là 1 tháng dương lịch rời nhau [mInfo.from..mInfo.to]
    const stitchedRows = [];
    const priorUndatedKeys = new Set();
    for (const { mInfo, entry } of foundEntries) {
      const monthUndatedKeys = [];
      for (const row of entry.payload.rows || []) {
        const iso = extractRowIsoDate(row);
        if (iso) {
          if (iso < mInfo.from || iso > mInfo.to) continue;
          if ((from && iso < from) || (to && iso > to)) continue;
          stitchedRows.push(row);
          continue;
        }
        let uKey = '';
        try {
          uKey = JSON.stringify(row);
        } catch {
          stitchedRows.push(row);
          continue;
        }
        if (priorUndatedKeys.has(uKey)) continue;
        monthUndatedKeys.push(uKey);
        stitchedRows.push(row);
      }
      for (const uk of monthUndatedKeys) priorUndatedKeys.add(uk);
    }

    const firstFound = foundEntries[0].mInfo;
    const lastFound = foundEntries[foundEntries.length - 1].mInfo;
    const actualFrom = allowPartial && missingMonths.length > 0 ? firstFound.from : from;
    const actualTo = allowPartial && missingMonths.length > 0 ? lastFound.to : to;
    const completeRange = missingMonths.length === 0;

    const stitchedPayload = {
      rows: stitchedRows,
      rawCount: stitchedRows.length,
      totalAvailable: stitchedRows.length,
      dateCutoff: actualFrom,
      loadedFrom: actualFrom,
      loadedTo: actualTo,
      lookbackDays: sapManager.getHealthStatus().lookbackDays || 365,
      sourceUsed: sourceUsed || 'FQM0301 Engine',
      detectedColumns: Array.from(columnSet),
      cached: true,
      cachedMonths,
      cachedMonthKeys,
      completeRange,
      pendingMonths: missingMonths.map((x) => x.month),
      pendingMonthKeys: missingMonths.map((x) => x.monthKey),
      latencyMs: 0,
      fetchedAt: latestFetchedAt || new Date().toISOString(),
    };
    const etag = computePayloadEtag('qc-orders-stitched', stitchedPayload);
    return {
      data: stitchedPayload,
      etag,
      cached: true,
      stale: anyStale,
      missingMonths,
    };
  }

  async function refreshOrders(params, key, { forceRefresh = false } = {}) {
    const existing = inFlightOrders.get(key);
    if (existing) return existing;

    const promise = (async () => {
      const result = await sapManager.fetchQcOrders({
        sqlCode: params.sqlCode,
        udoEndpoint: params.udoEndpoint,
        sourceStrategy: params.sourceStrategy,
        forceRefresh,
        from: params.from,
        to: params.to,
      });
      if (Array.isArray(result?.rows)) {
        const health = sapManager.getHealthStatus();
        const from = normalizeKeyPart(params.from || result.loadedFrom);
        const to = normalizeKeyPart(params.to || result.loadedTo);
        const prefix = buildOrdersPrefixKey({
          companyDb: health.companyDb,
          sourceStrategy: params.sourceStrategy || 'auto',
          sqlCode: params.sqlCode ?? health.sqlCode,
          udoEndpoint: params.udoEndpoint ?? health.udoEndpoint,
        });
        const entry = {
          savedAt: Date.now(),
          etag: computePayloadEtag('qc-orders', result),
          from,
          to,
          prefix,
          payload: {
            ...result,
            loadedFrom: from || result.loadedFrom || '',
            loadedTo: to || result.loadedTo || '',
          },
        };
        // Lưu cả tháng có 0 dòng (để các tháng không có lệnh vẫn được đánh dấu đã tải xong, không gọi lại SAP)
        ordersMap.set(key, entry);
        lastOrdersBgFailAt.delete(key);
        persistOrders();
        return { data: entry.payload, etag: entry.etag, cached: Boolean(result.cached), stale: false };
      }
      return {
        data: result,
        etag: computePayloadEtag('qc-orders', result),
        cached: Boolean(result?.cached),
        stale: false,
      };
    })();

    inFlightOrders.set(key, promise);
    try {
      return await promise;
    } finally {
      inFlightOrders.delete(key);
    }
  }

  async function getQcOrders(params) {
    // Nếu không bật cacheDir (ví dụ unit test isolated), đi thẳng sapManager 100% nguyên bản
    if (!cacheDir) {
      const data = await sapManager.fetchQcOrders(params);
      return {
        data,
        etag: computePayloadEtag('qc-orders', data),
        cached: Boolean(data?.cached),
        stale: false,
      };
    }

    const health = sapManager.getHealthStatus();
    const normParams = {
      companyDb: health.companyDb,
      sourceStrategy: params.sourceStrategy || 'auto',
      sqlCode: params.sqlCode ?? health.sqlCode,
      udoEndpoint: params.udoEndpoint ?? health.udoEndpoint,
      from: normalizeKeyPart(params.from),
      to: normalizeKeyPart(params.to),
    };
    const prefix = buildOrdersPrefixKey(normParams);
    const key = buildOrdersCacheKey(normParams);
    const entry = ordersMap.get(key);
    const now = Date.now();
    const forceRefresh = Boolean(params.forceRefresh);
    const preferCache = Boolean(params.preferCache);

    // Chế độ preferCache=1 (dùng cho trình duyệt nạp sẵn trọn 12 tháng từ bản đệm server mà KHÔNG chặn hoặc ép gọi SAP đồng loạt):
    if (preferCache && normParams.from && normParams.to) {
      const stitched = stitchEntriesForRange(prefix, normParams.from, normParams.to, {
        allowPartial: true,
      });
      if (stitched) {
        if ((stitched.missingMonths.length > 0 || stitched.stale) && canRunBackgroundSapCall()) {
          void triggerBackgroundWarmup();
        }
        return {
          data: stitched.data,
          etag: stitched.etag,
          cached: true,
          stale: stitched.stale,
        };
      }
      // Chưa có tháng nào trong cache -> kích làm ấm nền và trả payload rỗng không chặn
      if (canRunBackgroundSapCall()) {
        void triggerBackgroundWarmup();
      }
      const spannedPending = getSpannedCalendarMonths(
        normParams.from,
        normParams.to,
        getCurrentCalendarInfo()
      );
      const emptyWarm = {
        rows: [],
        rawCount: 0,
        totalAvailable: 0,
        dateCutoff: normParams.from,
        loadedFrom: '',
        loadedTo: '',
        lookbackDays: health.lookbackDays || 365,
        sourceUsed: '',
        detectedColumns: [],
        cached: true,
        cachedMonths: [],
        cachedMonthKeys: [],
        completeRange: false,
        pendingMonths: spannedPending.map((x) => x.month),
        pendingMonthKeys: spannedPending.map((x) => x.monthKey),
        latencyMs: 0,
        fetchedAt: '',
      };
      return {
        data: emptyWarm,
        etag: computePayloadEtag('qc-orders-empty', emptyWarm),
        cached: true,
        stale: true,
      };
    }

    // 1. Khớp chính xác khóa [from, to] trong bản đệm đĩa/RAM
    if (entry && !forceRefresh) {
      const { freshTtl, staleMaxAge } = getEntryTtls(normParams.to);
      const age = now - entry.savedAt;
      if (age < freshTtl) {
        return {
          data: { ...entry.payload, cached: true },
          etag: entry.etag,
          cached: true,
          stale: false,
        };
      }
      if (age < staleMaxAge) {
        // Stale-While-Revalidate: trả ngay (<5ms) + tự làm mới ngầm 1 luồng duy nhất (có cooldown 60s nếu vừa lỗi)
        const inFailCooldown = now - (lastOrdersBgFailAt.get(key) || 0) < SWR_BG_FAIL_COOLDOWN_MS;
        if (canRunBackgroundSapCall() && !inFlightOrders.has(key) && !inFailCooldown) {
          refreshOrders(params, key, { forceRefresh: false }).then(
            () => {
              lastOrdersBgFailAt.delete(key);
            },
            () => {
              lastOrdersBgFailAt.set(key, Date.now());
            }
          );
        }
        return {
          data: { ...entry.payload, cached: true },
          etag: entry.etag,
          cached: true,
          stale: inFlightOrders.has(key),
        };
      }
    }

    // 2. Không khớp chính xác khóa nhưng toàn bộ các tháng bao phủ [from, to] đều ĐÃ CÓ trên đĩa/RAM -> ghép tức thì (<15ms, 0 gọi SAP!)
    if (!forceRefresh && normParams.from && normParams.to) {
      const stitched = stitchEntriesForRange(prefix, normParams.from, normParams.to, {
        allowPartial: false,
      });
      if (stitched) {
        if (stitched.stale && canRunBackgroundSapCall()) {
          void triggerBackgroundWarmup();
        }
        return {
          data: stitched.data,
          etag: stitched.etag,
          cached: true,
          stale: Boolean(stitched.stale && warmupInFlight),
        };
      }
    }

    try {
      return await refreshOrders(params, key, { forceRefresh });
    } catch (err) {
      if (!forceRefresh && entry) {
        const { staleMaxAge } = getEntryTtls(normParams.to);
        if (now - entry.savedAt < staleMaxAge) {
          return {
            data: { ...entry.payload, cached: true },
            etag: entry.etag,
            cached: true,
            stale: false,
          };
        }
      }
      throw err;
    }
  }

  async function refreshNotices(params, key, { forceRefresh = false } = {}) {
    const existing = inFlightNotices.get(key);
    if (existing) return existing;

    const promise = (async () => {
      const result = await sapManager.fetchQualityNotices({
        endpoint: params.endpoint || '',
        forceRefresh,
      });
      if (isValidQualityNoticesPayload(result)) {
        const entry = {
          savedAt: Date.now(),
          etag: computePayloadEtag('qc-notices', result),
          payload: result,
        };
        noticesMap.set(key, entry);
        lastNoticesBgFailAt.delete(key);
        persistNotices();
        return { data: result, etag: entry.etag, cached: Boolean(result.cached), stale: false };
      }
      return {
        data: result,
        etag: computePayloadEtag('qc-notices', result),
        cached: Boolean(result?.cached),
        stale: false,
      };
    })();

    inFlightNotices.set(key, promise);
    try {
      return await promise;
    } finally {
      inFlightNotices.delete(key);
    }
  }

  async function getQualityNotices(params) {
    if (!cacheDir) {
      const data = await sapManager.fetchQualityNotices(params);
      return {
        data,
        etag: computePayloadEtag('qc-notices', data),
        cached: Boolean(data?.cached),
        stale: false,
      };
    }

    const health = sapManager.getHealthStatus();
    const key = buildNoticesCacheKey({
      companyDb: health.companyDb,
      endpoint: params.endpoint || '',
    });

    const entry = noticesMap.get(key);
    const now = Date.now();
    const forceRefresh = Boolean(params.forceRefresh);

    if (entry && !forceRefresh) {
      const age = now - entry.savedAt;
      if (age < effectiveFreshTtlMs) {
        return {
          data: { ...entry.payload, cached: true },
          etag: entry.etag,
          cached: true,
          stale: false,
        };
      }
      if (age < DEFAULT_STALE_MAX_AGE_MS) {
        const inFailCooldown = now - (lastNoticesBgFailAt.get(key) || 0) < SWR_BG_FAIL_COOLDOWN_MS;
        if (canRunBackgroundSapCall() && !inFlightNotices.has(key) && !inFailCooldown) {
          refreshNotices(params, key, { forceRefresh: false }).then(
            () => {
              lastNoticesBgFailAt.delete(key);
            },
            () => {
              lastNoticesBgFailAt.set(key, Date.now());
            }
          );
        }
        return {
          data: { ...entry.payload, cached: true },
          etag: entry.etag,
          cached: true,
          stale: inFlightNotices.has(key),
        };
      }
    }

    try {
      return await refreshNotices(params, key, { forceRefresh });
    } catch (err) {
      if (!forceRefresh && entry && now - entry.savedAt < DEFAULT_STALE_MAX_AGE_MS) {
        return {
          data: { ...entry.payload, cached: true },
          etag: entry.etag,
          cached: true,
          stale: false,
        };
      }
      throw err;
    }
  }

  function buildGrpoMaterialsKey({ companyDb, year }) {
    return `${String(companyDb || '').trim().toUpperCase()}|GRPO_NVL_KG|${year}`;
  }

  async function refreshGrpoMaterials(year, key, { forceRefresh = false } = {}) {
    const existing = inFlightGrpoMaterials.get(key);
    if (existing) return existing;

    const promise = (async () => {
      const result = await sapManager.fetchGrpoMaterialReceipts({ year, forceRefresh });
      const etag = computePayloadEtag('grpo-materials', {
        fetchedAt: result?.fetchedAt || '',
        rawCount: result?.itemCount ?? 0,
        totalAvailable: result?.totalQuantity ?? 0,
        sourceUsed: result?.sourceUsed || '',
        loadedFrom: `${year}-01-01`,
        loadedTo: `${year}-12-31`,
      });
      const entry = {
        savedAt: Date.now(),
        etag,
        payload: result,
      };
      grpoMaterialsMap.set(key, entry);
      lastGrpoMaterialsBgFailAt.delete(key);
      persistGrpoMaterials();
      return { data: result, etag, cached: false, stale: false };
    })();

    inFlightGrpoMaterials.set(key, promise);
    try {
      return await promise;
    } finally {
      inFlightGrpoMaterials.delete(key);
    }
  }

  async function getGrpoMaterialReceipts({ year = new Date().getFullYear(), forceRefresh = false } = {}) {
    const targetYear = Number.parseInt(String(year), 10) || new Date().getFullYear();
    if (!cacheDir) {
      const data = await sapManager.fetchGrpoMaterialReceipts({ year: targetYear, forceRefresh });
      return {
        data,
        etag: computePayloadEtag('grpo-materials', {
          fetchedAt: data?.fetchedAt || '',
          rawCount: data?.itemCount ?? 0,
          totalAvailable: data?.totalQuantity ?? 0,
          sourceUsed: data?.sourceUsed || '',
        }),
        cached: false,
        stale: false,
      };
    }

    const health = sapManager.getHealthStatus();
    const key = buildGrpoMaterialsKey({ companyDb: health.companyDb, year: targetYear });
    const entry = grpoMaterialsMap.get(key);
    const now = Date.now();

    if (!forceRefresh && entry) {
      const age = now - entry.savedAt;
      if (age < effectiveFreshTtlMs) {
        return {
          data: { ...entry.payload, cached: true },
          etag: entry.etag,
          cached: true,
          stale: false,
        };
      }
      if (age < DEFAULT_STALE_MAX_AGE_MS) {
        const inFailCooldown =
          now - (lastGrpoMaterialsBgFailAt.get(key) || 0) < SWR_BG_FAIL_COOLDOWN_MS;
        if (canRunBackgroundSapCall() && !inFlightGrpoMaterials.has(key) && !inFailCooldown) {
          refreshGrpoMaterials(targetYear, key, { forceRefresh: false }).then(
            () => {
              lastGrpoMaterialsBgFailAt.delete(key);
            },
            () => {
              lastGrpoMaterialsBgFailAt.set(key, Date.now());
            }
          );
        }
        return {
          data: { ...entry.payload, cached: true },
          etag: entry.etag,
          cached: true,
          stale: inFlightGrpoMaterials.has(key),
        };
      }
    }

    try {
      return await refreshGrpoMaterials(targetYear, key, { forceRefresh });
    } catch (err) {
      if (!forceRefresh && entry && now - entry.savedAt < DEFAULT_STALE_MAX_AGE_MS) {
        return {
          data: { ...entry.payload, cached: true },
          etag: entry.etag,
          cached: true,
          stale: false,
        };
      }
      throw err;
    }
  }

  async function runWarmupCycle() {
    if (!cacheDir || !canRunBackgroundSapCall()) return;
    const health = sapManager.getHealthStatus();
    const { year: curYear, month: curMonth } = getCurrentCalendarInfo();

    // 1. Ưu tiên làm ấm Tháng hiện tại trước để người dùng vào là có ngay số liệu mới nhất
    const curRange = getMonthDateRange(curYear, curMonth);
    const baseParams = {
      sqlCode: health.sqlCode || undefined,
      udoEndpoint: health.udoEndpoint || undefined,
      sourceStrategy: 'auto',
    };
    const curOrdersParams = { ...baseParams, ...curRange };
    const curOrdersKey = buildOrdersCacheKey({ companyDb: health.companyDb, ...curOrdersParams });
    const existingCur = ordersMap.get(curOrdersKey);
    if (!existingCur || Date.now() - existingCur.savedAt >= effectiveFreshTtlMs) {
      try {
        await refreshOrders(curOrdersParams, curOrdersKey, { forceRefresh: false });
      } catch (err) {
        console.warn(
          `[QC Dashboard] Làm ấm nền Lệnh kiểm tra tháng ${curMonth}/${curYear} tạm chưa sẵn sàng: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        return; // Dừng luôn lượt này nếu SAP đang không sẵn sàng
      }
    }

    if (!canRunBackgroundSapCall()) return;

    // 2. Làm ấm Thông báo chất lượng (@GNSPL) trên chính phiên SAP đang mở
    const noticesParams = { endpoint: '' };
    const noticesKey = buildNoticesCacheKey({ companyDb: health.companyDb, endpoint: '' });
    const existingNotices = noticesMap.get(noticesKey);
    if (!existingNotices || Date.now() - existingNotices.savedAt >= effectiveFreshTtlMs) {
      try {
        await refreshNotices(noticesParams, noticesKey, { forceRefresh: false });
      } catch (err) {
        console.warn(
          `[QC Dashboard] Làm ấm nền Thông báo CL SAP tạm chưa sẵn sàng: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    // 2b. Làm ấm Phiếu nhập kho hàng mua NVL (KG · VT001) cho năm hiện tại
    if (canRunBackgroundSapCall()) {
      const grpoKey = buildGrpoMaterialsKey({ companyDb: health.companyDb, year: curYear });
      const existingGrpo = grpoMaterialsMap.get(grpoKey);
      if (!existingGrpo || Date.now() - existingGrpo.savedAt >= effectiveFreshTtlMs) {
        try {
          await refreshGrpoMaterials(curYear, grpoKey, { forceRefresh: false });
        } catch (err) {
          console.warn(
            `[QC Dashboard] Làm ấm nền Phiếu nhập kho hàng mua NVL tạm chưa sẵn sàng: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }
      }
    }

    // 3. Tự động làm ấm tuần tự các tháng còn lại trong năm (từ tháng gần nhất lùi về Tháng 1):
    //    - Mỗi tháng đã chốt chỉ tải 1 LẦN duy nhất rồi giữ bản đệm đĩa 24h (TTL 24h)
    //    - Giữa các tháng nghỉ nhẹ 1.2s để SAP B1 luôn cực nhẹ tải!
    let warmedPastCount = 0;
    for (let m = curMonth - 1; m >= 1; m--) {
      if (destroyed || !canRunBackgroundSapCall()) break;
      const mRange = getMonthDateRange(curYear, m);
      const mParams = { ...baseParams, ...mRange };
      const mKey = buildOrdersCacheKey({ companyDb: health.companyDb, ...mParams });
      const existingMonth = ordersMap.get(mKey);
      const { freshTtl } = getEntryTtls(mRange.to);
      if (existingMonth && Date.now() - existingMonth.savedAt < freshTtl) {
        continue;
      }
      if (warmedPastCount > 0) {
        await sleepMs(WARMUP_MONTH_PAUSE_MS);
      }
      if (destroyed || !canRunBackgroundSapCall()) break;
      try {
        const warmed = await refreshOrders(mParams, mKey, { forceRefresh: false });
        warmedPastCount += 1;
        console.log(
          `[QC Dashboard] Đã làm ấm nền Lệnh kiểm tra Tháng ${m}/${curYear} (${warmed.data?.rawCount ?? 0} dòng -> lưu ổ đĩa)`
        );
      } catch (err) {
        console.warn(
          `[QC Dashboard] Tạm dừng làm ấm Tháng ${m}/${curYear}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        break;
      }
    }
  }

  function triggerBackgroundWarmup() {
    if (!cacheDir || destroyed || warmupInFlight) return warmupInFlight;
    warmupInFlight = runWarmupCycle()
      .catch(() => {})
      .finally(() => {
        warmupInFlight = null;
      });
    return warmupInFlight;
  }

  function startBackgroundWarmup({
    initialDelayMs = 3500,
    intervalMs = Math.max(10 * 60 * 1000, effectiveFreshTtlMs * 2),
  } = {}) {
    if (!cacheDir || destroyed) return;
    if (warmupTimer) clearTimeout(warmupTimer);
    if (periodicTimer) clearInterval(periodicTimer);

    warmupTimer = setTimeout(() => {
      warmupTimer = null;
      void triggerBackgroundWarmup();
    }, initialDelayMs);
    if (typeof warmupTimer.unref === 'function') warmupTimer.unref();

    periodicTimer = setInterval(() => {
      void triggerBackgroundWarmup();
    }, intervalMs);
    if (typeof periodicTimer.unref === 'function') periodicTimer.unref();
  }

  function destroy() {
    destroyed = true;
    if (warmupTimer) {
      clearTimeout(warmupTimer);
      warmupTimer = null;
    }
    if (periodicTimer) {
      clearInterval(periodicTimer);
      periodicTimer = null;
    }
  }

  hydrateFromDisk();

  return {
    getQcOrders,
    getQualityNotices,
    getGrpoMaterialReceipts,
    startBackgroundWarmup,
    triggerBackgroundWarmup,
    destroy,
  };
}
