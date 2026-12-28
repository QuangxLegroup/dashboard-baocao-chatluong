import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { buildFqm0301Dataset, toIsoDate } from './fqm0301Engine.mjs';
import { extractImageAttachments } from './noticeAttachmentResolver.mjs';

export function filterGrpoMaterialKgLines(rawLines, itemTargetWhsMap = new Map()) {
  const seenLine = new Set();
  const items = [];
  let openCount = 0;
  let closedCount = 0;
  let excludedCancelledCount = 0;
  let excludedNonKgCount = 0;
  let excludedNonMaterialCount = 0;

  const isOpen = (val) => {
    const s = String(val ?? '').trim().toLowerCase();
    return s === 'bost_open' || s === 'o' || s === 'open' || s === '';
  };

  for (let idx = 0; idx < (rawLines || []).length; idx += 1) {
    const line = rawLines[idx];
    if (!line || typeof line !== 'object') continue;

    const cancelFlag = String(line.Cancelled ?? '').trim();
    const cancelStatus = String(line.CancelStatus ?? '').trim();
    if (
      cancelFlag === 'tYES' ||
      cancelFlag === 'Y' ||
      cancelStatus === 'csYes' ||
      cancelStatus === 'csCancellation' ||
      cancelStatus === 'Y'
    ) {
      excludedCancelledCount += 1;
      continue;
    }

    const docEntry = line.DocEntry ?? '';
    const lineNum = line.LineNum ?? '';
    const dedupeKey = `${docEntry}|${lineNum}`;
    if (dedupeKey !== '|' && seenLine.has(dedupeKey)) continue;
    if (dedupeKey !== '|') seenLine.add(dedupeKey);

    const rawUom = String(line.MeasureUnit || line.UoMCode || '').trim();
    if (rawUom.toUpperCase() !== 'KG') {
      excludedNonKgCount += 1;
      continue;
    }

    const itemCode = String(line.ItemCode || '').trim();
    const whsCode = String(line.WarehouseCode || '').trim().toUpperCase();
    const mappedTargetWhs = String(
      itemTargetWhsMap instanceof Map ? itemTargetWhsMap.get(itemCode) || '' : ''
    )
      .trim()
      .toUpperCase();

    if (mappedTargetWhs) {
      if (mappedTargetWhs !== 'VT001') {
        excludedNonMaterialCount += 1;
        continue;
      }
    } else if (whsCode && whsCode !== 'VT001' && whsCode !== 'QC' && whsCode !== 'TG005') {
      excludedNonMaterialCount += 1;
      continue;
    }

    const quantity = Math.max(0, Number(line.Quantity) || 0);
    if (quantity <= 0) continue;

    const inventoryQuantity = Math.max(0, Number(line.InventoryQuantity) || quantity);
    const docDate = toIsoDate(line.DocDate);
    const open = isOpen(line.DocumentStatus) && isOpen(line.LineStatus);
    if (open) openCount += 1;
    else closedCount += 1;

    items.push({
      id: `${docEntry || idx}-${lineNum !== '' ? lineNum : idx}`,
      docEntry: Number(docEntry) || 0,
      docNum: Number(line.DocNum) || 0,
      lineNum: Number(lineNum) || 0,
      docDate,
      status: open ? 'Mở' : 'Đóng',
      statusCode: open ? 'O' : 'C',
      itemCode,
      itemName: String(line.ItemDescription || line.Dscription || '').trim(),
      warehouseCode: String(line.WarehouseCode || '').trim(),
      targetWarehouse: mappedTargetWhs || 'VT001',
      quantity: Math.round(quantity * 1000) / 1000,
      inventoryQuantity: Math.round(inventoryQuantity * 1000) / 1000,
      uom: 'KG',
      cardCode: String(line.CardCode || '').trim(),
      cardName: String(line.CardName || '').trim(),
    });
  }

  items.sort(
    (a, b) =>
      (b.docDate || '').localeCompare(a.docDate || '') ||
      b.docNum - a.docNum ||
      a.lineNum - b.lineNum
  );

  const totalQuantity = Math.round(items.reduce((s, r) => s + r.quantity, 0) * 1000) / 1000;
  return {
    items,
    itemCount: items.length,
    totalQuantity,
    openCount,
    closedCount,
    excludedCancelledCount,
    excludedNonKgCount,
    excludedNonMaterialCount,
  };
}

export const ALLOWED_RUNTIME_ENV_KEYS = [
  'VITE_SAP_BASE_URL',
  'VITE_SAP_COMPANY_DB',
  'VITE_SAP_USE_PROXY',
  'VITE_SAP_TIMEOUT_MS',
  'VITE_SAP_POLLING_INTERVAL_SEC',
  'VITE_SAP_QC_UDO_ENDPOINT',
  'VITE_SAP_QC_SQL_CODE',
  'VITE_SAP_QC_NOTICE_UDO',
  'VITE_PPM_TARGET',
  'VITE_QC_FIELD_ORDER_NO',
  'VITE_QC_FIELD_INSPECTION_TYPE',
  'VITE_QC_FIELD_DETAIL_TYPE',
  'VITE_QC_FIELD_STATUS',
  'VITE_QC_FIELD_ITEM_CODE',
  'VITE_QC_FIELD_ITEM_NAME',
  'VITE_QC_FIELD_DOC_DATE',
  'VITE_QC_FIELD_PROD_ORDER',
  'VITE_QC_FIELD_STAGE_CODE',
  'VITE_QC_FIELD_SUPPLIER_CODE',
  'VITE_QC_FIELD_SUPPLIER_NAME',
  'VITE_QC_FIELD_DEPARTMENT',
  'VITE_QC_FIELD_WAREHOUSE',
  'VITE_QC_FIELD_BATCH',
  'VITE_QC_FIELD_EQUIPMENT_CODE',
  'VITE_QC_FIELD_EQUIPMENT_NAME',
  'VITE_QC_FIELD_REQUESTED',
  'VITE_COMPANY_NAME',
  'VITE_APP_TITLE',
];

export const SAFE_SAP_B1S_RE = /^\/b1s\/v[12]\/[A-Za-z0-9_$()'",.=/?&%+\s:@~-]*$/i;
export const SAP_AUTH_POST_RE = /^\/b1s\/v[12]\/(?:Login|Logout)$/i;

const CIRCUIT_BREAKER_COOLDOWN_MS = 10 * 60 * 1000; // 10 phút bảo vệ chống khóa tài khoản SAP B1
const LOGIN_MIN_INTERVAL_MS = 60 * 1000; // Tối thiểu 60 giây giữa 2 lần POST /Login (chống quá tải đăng nhập SAP)
const MANUAL_REFRESH_COOLDOWN_MS = 15 * 1000; // Tối thiểu 15 giây giữa 2 lần ép tải mới
const SESSION_RENEW_BUFFER_MS = 5 * 60 * 1000; // Gia hạn sớm trước khi hết hạn idle 5 phút
const AUTO_DISCOVER_TTL_MS = 10 * 60 * 1000; // Cache kết quả tự dò nguồn QC trong 10 phút
const DISCOVER_LIST_TTL_MS = 10 * 60 * 1000; // Cache danh sách UDO/SQLQueries 10 phút
const MASTER_CACHE_TTL_MS = 30 * 60 * 1000; // Cache bảng danh mục (OITM, FQM02*, MT_PLAN, UFD1) 30 phút
const MAX_PAGINATION_PAGES = 15;
const QC_KEYWORD_RE =
  /(fqm|kscl|qc|qual|inspect|insp|kiem|ktcl|kcs|qsft|qco|qms|iqc|pqc|ipqc|fqc|oqc|eqc|lkt|chat.?luong|lenh.?kiem|qdcl|gnspl|ncr|test|check)/i;

// Các UDO chuẩn của phân hệ Lệnh kiểm tra chất lượng trên SAP B1 LeGroup (FQM)
// FQM03 chứa dữ liệu Lệnh kiểm tra; FQM0301 là màn hình tìm kiếm (thường 0 dòng trong bảng @FQM0301)
const KNOWN_QC_ORDER_UDOS = ['FQM03', 'FQM0301'];

function getLookbackIsoDate(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function shiftIsoDate(isoDate, deltaDays) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays);
  const y = d.getFullYear();
  const mon = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${mon}-${day}`;
}

function startOfMonthIso(isoDate) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  return `${m[1]}-${m[2]}-01`;
}

function startOfNextMonthIso(isoDate) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const d = new Date(Number(m[1]), Number(m[2]), 1);
  const y = d.getFullYear();
  const mon = String(d.getMonth() + 1).padStart(2, '0');
  return `${y}-${mon}-01`;
}

function detectDateFormatFromSamples(samples, fieldName) {
  if (!Array.isArray(samples) || !fieldName) return 'EMPTY';
  for (const row of samples) {
    if (!row || typeof row !== 'object') continue;
    const raw = row[fieldName];
    if (raw === null || raw === undefined) continue;
    const s = String(raw).trim();
    if (!s) continue;
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return 'ISO';
    if (/^\d{8}(?:$|\D)/.test(s)) return 'YYYYMMDD';
    if (/^\d{4}\/\d{1,2}\/\d{1,2}/.test(s)) return 'YMD_SLASH';
    if (/^\d{4}\.\d{1,2}\.\d{1,2}/.test(s)) return 'YMD_DOT';
    if (/^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}/.test(s)) return 'DMY';
    return 'OTHER';
  }
  return 'EMPTY';
}

const PREFERRED_DATE_FIELDS = [
  'CreateDate',
  'DocDate',
  'U_DocDate',
  'U_NgayKT',
  'U_NgayKiemTra',
  'U_NgayCT',
  'U_NgayLap',
  'U_Ngay',
  'UpdateDate',
];

function stripVietnameseDiacritics(input) {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function matchesQcKeyword(text) {
  return QC_KEYWORD_RE.test(stripVietnameseDiacritics(text));
}

export function stripQuotes(value) {
  const trimmed = String(value ?? '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseDotEnvFile(filePath) {
  const parsed = {};
  if (!fs.existsSync(filePath)) return parsed;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      if (!key) continue;
      const rawVal = trimmed.slice(eqIdx + 1).trim();
      const isPasswordKey = /(?:PASS|SECRET|TOKEN)/i.test(key);
      // Bỏ comment nội dòng (chỉ khi không có dấu ngoặc kép/đơn và không phải mật khẩu)
      const cleanedVal =
        !isPasswordKey && !rawVal.startsWith('"') && !rawVal.startsWith("'")
          ? rawVal.replace(/\s+#.*$/, '').trim()
          : rawVal;
      parsed[key] = stripQuotes(cleanedVal).replace(/\\\$/g, '$');
    }
  } catch (err) {
    console.warn('[QC Dashboard] Không đọc được file .env:', err?.message || err);
  }
  return parsed;
}

export function loadDotEnv(filePath, targetEnv = process.env) {
  const parsed = parseDotEnvFile(filePath);
  for (const [key, val] of Object.entries(parsed)) {
    if (targetEnv[key] === undefined) {
      targetEnv[key] = val;
    }
  }
}

function firstNonEmpty(env, keys) {
  for (const k of keys) {
    const val = stripQuotes(env?.[k]);
    if (val) return val;
  }
  return '';
}

function firstRawNonEmpty(env, keys) {
  for (const k of keys) {
    const raw = env?.[k];
    if (typeof raw === 'string' && raw.length > 0) {
      return stripQuotes(raw).replace(/\\\$/g, '$');
    }
  }
  return '';
}

export function parseSapOriginUrl(rawUrl) {
  const val = stripQuotes(rawUrl);
  if (!val) return null;
  const candidate = /^https?:\/\//i.test(val)
    ? val
    : /^[A-Za-z0-9.-]+(?::\d+)?(?:\/.*)?$/.test(val) && !val.startsWith('/')
      ? `https://${val}`
      : '';
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    const vMatch = parsed.pathname.match(/\/b1s\/(v[12])/i);
    return {
      targetUrl: new URL(parsed.origin),
      b1sPrefix: vMatch ? `/b1s/${vMatch[1].toLowerCase()}` : null,
    };
  } catch {
    return null;
  }
}

export function resolveSapConfig(env = process.env) {
  const urlKeys = [
    'SAP_SERVICE_LAYER_TARGET',
    'SAP_SL_URL',
    'SAP_B1_URL',
    'SAP_SERVICE_LAYER_URL',
    'SAP_B1S_URL',
    'SAP_BASE_URL',
    'SAP_URL',
    'SAP_TARGET',
    'VITE_SAP_SERVICE_LAYER_TARGET',
    'VITE_SAP_BASE_URL',
    'VITE_SAP_URL',
  ];

  let targetUrl = null;
  let b1sPrefix = '/b1s/v1';

  for (const k of urlKeys) {
    const val = stripQuotes(env?.[k]);
    if (!val) continue;
    const vMatch = val.match(/\/b1s\/(v[12])/i);
    if (vMatch) b1sPrefix = `/b1s/${vMatch[1].toLowerCase()}`;
    if (/^https?:\/\//i.test(val)) {
      const parsed = parseSapOriginUrl(val);
      if (parsed) {
        targetUrl = parsed.targetUrl;
        if (parsed.b1sPrefix) b1sPrefix = parsed.b1sPrefix;
        break;
      }
    }
  }

  // Fallback nếu dùng SAP_HOST / SAP_SERVER + SAP_PORT
  if (!targetUrl) {
    const host = firstNonEmpty(env, ['SAP_HOST', 'SAP_SERVER', 'SAP_SERVICE_LAYER_HOST']);
    if (host) {
      const port = firstNonEmpty(env, ['SAP_PORT', 'SAP_SL_PORT']) || '50000';
      const proto = firstNonEmpty(env, ['SAP_PROTOCOL']) || 'https';
      const combined = /^https?:\/\//i.test(host) ? host : `${proto}://${host}${host.includes(':') ? '' : `:${port}`}`;
      const parsed = parseSapOriginUrl(combined);
      if (parsed) targetUrl = parsed.targetUrl;
    }
  }

  const companyDb = firstNonEmpty(env, [
    'SAP_COMPANY_DB',
    'SAP_B1_COMPANY_DB',
    'SAP_DB',
    'COMPANY_DB',
    'VITE_SAP_COMPANY_DB',
    'VITE_COMPANY_DB',
  ]);

  const username = firstNonEmpty(env, [
    'SAP_USERNAME',
    'SAP_USER',
    'SAP_B1_USERNAME',
    'SAP_B1_USER',
    'B1_USERNAME',
    'VITE_SAP_USERNAME',
    'VITE_SAP_USER',
  ]);

  const password = firstRawNonEmpty(env, [
    'SAP_PASSWORD',
    'SAP_PASS',
    'SAP_B1_PASSWORD',
    'SAP_B1_PASS',
    'B1_PASSWORD',
    'VITE_SAP_PASSWORD',
    'VITE_SAP_PASS',
  ]);

  const sqlCodeExplicit = firstNonEmpty(env, ['SAP_QC_SQL_CODE', 'VITE_SAP_QC_SQL_CODE']);
  const sqlCode = sqlCodeExplicit || 'QC_ORDERS_REPORT';
  const udoEndpoint = firstNonEmpty(env, ['SAP_QC_UDO_ENDPOINT', 'VITE_SAP_QC_UDO_ENDPOINT']);
  const noticeUdoEndpoint = firstNonEmpty(env, ['SAP_QC_NOTICE_UDO', 'VITE_SAP_QC_NOTICE_UDO']);
  const tableName = firstNonEmpty(env, ['SAP_QC_TABLE_NAME']);

  const cacheSecRaw = Number(firstNonEmpty(env, ['SAP_CACHE_TTL_SEC']) || 300);
  const cacheTtlMs =
    (Number.isFinite(cacheSecRaw) ? Math.min(1800, Math.max(15, cacheSecRaw)) : 300) * 1000;

  const timeoutRaw = Number(
    firstNonEmpty(env, ['SAP_TIMEOUT_MS', 'VITE_SAP_TIMEOUT_MS']) || 90000
  );
  const timeoutMs = Number.isFinite(timeoutRaw)
    ? Math.min(180000, Math.max(5000, timeoutRaw))
    : 90000;

  const pageSizeRaw = Number(firstNonEmpty(env, ['SAP_PAGE_SIZE']) || 500);
  const pageSize = Number.isFinite(pageSizeRaw)
    ? Math.min(500, Math.max(20, pageSizeRaw))
    : 500;

  const maxPagesRaw = Number(firstNonEmpty(env, ['SAP_MAX_PAGES']) || 60);
  const maxPages = Number.isFinite(maxPagesRaw)
    ? Math.min(100, Math.max(1, maxPagesRaw))
    : 60;

  // Mặc định chỉ lấy dữ liệu trong 1 năm (365 ngày) đổ lại để đủ lệnh mà vẫn nhẹ tải SAP B1
  const lookbackRaw = Number(firstNonEmpty(env, ['SAP_LOOKBACK_DAYS']) || 365);
  const lookbackDays = Number.isFinite(lookbackRaw)
    ? Math.min(3650, Math.max(0, lookbackRaw))
    : 365;

  return {
    targetUrl,
    b1sPrefix,
    companyDb,
    username,
    password,
    sqlCode,
    sqlCodeExplicit: Boolean(sqlCodeExplicit),
    udoEndpoint,
    noticeUdoEndpoint,
    tableName,
    dpName: firstNonEmpty(env, ['SAP_QC_DP_NAME']),
    cacheTtlMs,
    timeoutMs,
    pageSize,
    maxPages,
    lookbackDays,
    caCertPath: firstNonEmpty(env, ['SAP_CA_CERT_PATH']),
    strictTls: firstNonEmpty(env, ['SAP_TLS_REJECT_UNAUTHORIZED']).toLowerCase() === 'true',
  };
}

export function stripNoCacheParam(rawPath) {
  const qIdx = rawPath.indexOf('?');
  if (qIdx === -1) return { cleanPath: rawPath, hadNoCache: false };
  const pathname = rawPath.slice(0, qIdx);
  const rawQuery = rawPath.slice(qIdx + 1);
  let hadNoCache = false;
  const kept = [];
  for (const part of rawQuery.split('&')) {
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    const key = eqIdx === -1 ? part : part.slice(0, eqIdx);
    const val = eqIdx === -1 ? '' : part.slice(eqIdx + 1);
    if (key === '_nocache') {
      if (val === '1' || val === 'true' || val === '') hadNoCache = true;
      continue;
    }
    kept.push(part);
  }
  return {
    cleanPath: kept.length > 0 ? `${pathname}?${kept.join('&')}` : pathname,
    hadNoCache,
  };
}

export function extractB1Cookies(setCookieHeader, fallbackSessionId = '') {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const pairs = [];
  let hasSession = false;
  for (const item of list) {
    const part = String(item || '').split(';')[0]?.trim();
    if (!part) continue;
    if (/^(?:B1SESSION|ROUTEID)=/i.test(part)) {
      if (/^B1SESSION=/i.test(part)) hasSession = true;
      pairs.push(part);
    }
  }
  if (!hasSession && fallbackSessionId) {
    pairs.unshift(`B1SESSION=${fallbackSessionId}`);
    hasSession = true;
  }
  return hasSession ? pairs.join('; ') : '';
}

export function extractSapErrorMessage(status, data, fallback = '') {
  if (data && typeof data === 'object') {
    const msg = data?.error?.message?.value || data?.error?.message || data?.message;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
  }
  if (status === 401) {
    return 'Xác thực SAP B1 thất bại (HTTP 401). Kiểm tra CompanyDB, tài khoản và mật khẩu.';
  }
  if (status === 403) {
    return 'Tài khoản SAP không có quyền đọc nguồn dữ liệu QC này (HTTP 403).';
  }
  if (status === 404) {
    return 'Không tìm thấy SQLQuery hoặc UDO Endpoint trên SAP Service Layer (HTTP 404).';
  }
  return fallback || `Lỗi SAP Service Layer (HTTP ${status}).`;
}

function isAuthLockoutSensitiveError(status, message) {
  if (status === 401 || status === 403) return true;
  const low = String(message || '').toLowerCase();
  return (
    low.includes('invalid session') ||
    low.includes('login failed') ||
    low.includes('invalid user') ||
    low.includes('password') ||
    low.includes('locked') ||
    low.includes('expired') ||
    low.includes('100000027') ||
    low.includes('100000028')
  );
}

function createHttpsAgent(cfg) {
  const opts = {
    keepAlive: true,
    maxSockets: 2, // Giới hạn tối đa 2 kết nối đồng thời để không bao giờ tạo áp lực lên SAP Service Layer
    rejectUnauthorized: true,
  };
  if (cfg.caCertPath && fs.existsSync(cfg.caCertPath)) {
    opts.ca = fs.readFileSync(cfg.caCertPath);
  } else if (!cfg.strictTls) {
    opts.rejectUnauthorized = false;
    // Tương thích Node 24 OpenSSL 3 với các bản SAP B1 Service Layer cũ dùng legacy TLS renegotiation
    if (crypto.constants?.SSL_OP_LEGACY_SERVER_CONNECT) {
      opts.secureOptions = crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT;
    }
  }
  return new https.Agent(opts);
}

function sendUpstream(targetUrl, httpsAgent, { method, upstreamPath, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const isHttps = targetUrl.protocol === 'https:';
    const client = isHttps ? https : http;
    const reqHeaders = { ...headers };
    const buf =
      body === undefined
        ? undefined
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(String(body), 'utf8');
    if (buf) reqHeaders['content-length'] = String(buf.length);

    const upstreamReq = client.request(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80,
        method,
        path: upstreamPath,
        headers: reqHeaders,
        agent: isHttps ? httpsAgent : undefined,
        timeout: timeoutMs,
      },
      (upstreamRes) => {
        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
          const resBuf = Buffer.concat(chunks);
          let json = null;
          if (resBuf.length > 0) {
            try {
              json = JSON.parse(resBuf.toString('utf8'));
            } catch {
              json = null;
            }
          }
          resolve({
            status: upstreamRes.statusCode || 502,
            headers: upstreamRes.headers,
            body: resBuf,
            json,
          });
        });
      }
    );

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(new Error(`SAP Service Layer timeout (${Math.round(timeoutMs / 1000)}s)`));
    });
    upstreamReq.on('error', reject);
    if (buf) upstreamReq.write(buf);
    upstreamReq.end();
  });
}

function resolveNextLinkPath(b1sPrefix, rawNextLink) {
  const trimmed = String(rawNextLink || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return `${parsed.pathname}${parsed.search}`;
    } catch {
      return '';
    }
  }
  if (trimmed.startsWith('/b1s/')) return trimmed;
  if (trimmed.startsWith('/')) return `${b1sPrefix}${trimmed}`;
  return `${b1sPrefix}/${trimmed}`;
}

export function createSapSessionManager(env = process.env) {
  const initialCfg = resolveSapConfig(env);
  const httpsAgent = createHttpsAgent(initialCfg);

  // Đích SAP có thể được khởi tạo từ .env hoặc cập nhật trực tiếp từ hộp thoại cấu hình
  let activeTargetUrl = initialCfg.targetUrl;
  let activeB1sPrefix = initialCfg.b1sPrefix;

  // Runtime credentials (ưu tiên khởi tạo từ .env, có thể cập nhật trong RAM từ giao diện)
  const runtimeCreds = {
    companyDb: initialCfg.companyDb,
    username: initialCfg.username,
    password: initialCfg.password,
  };

  // Một phiên duy nhất dùng chung cho toàn bộ người xem / TV / tab trình duyệt
  let session = {
    cookie: '',
    sessionId: '',
    version: '',
    timeoutMin: 30,
    loggedInAt: 0,
    lastActivityAt: 0,
    credHash: '',
  };

  // Single-flight mutex tránh gọi Login song song + chống quá tải đăng nhập SAP B1
  let loginInFlight = null;
  let lastLoginAttemptAt = 0;
  let loginCount = 0;
  let sapRequestCount = 0;

  // Cầu dao bảo vệ chống lặp Login sai làm khóa tài khoản / quá hạn mật khẩu SAP B1
  let circuitBreaker = {
    openUntil: 0,
    reason: '',
    failedAt: 0,
  };

  // Request coalescing + Response cache (Read-Only)
  const inFlightGets = new Map();
  const responseCache = new Map();
  const inFlightOrderFetches = new Map();
  const ordersSnapshotCache = new Map(); // Cache nguyên bộ kết quả đã phân trang (kèm chống spam Làm mới)
  const inFlightNoticeFetches = new Map();
  const noticesSnapshotCache = new Map(); // Cache Thông báo chất lượng (@GNSPL) 5 phút
  const noticeDetailCache = new Map(); // Cache chi tiết đầy đủ từng phiếu @GNSPL
  const inFlightNoticeDetailFetches = new Map();
  let noticeMetadataCache = { fetchedAt: 0, data: null, key: '' };
  let inFlightNoticeMetadata = null;
  let resolvedNoticeEndpoint = ''; // UDO/UDT endpoint đã dò cho @GNSPL
  const udoQueryOptimization = new Map(); // Lưu trạng thái hỗ trợ $orderby/$select cho từng UDO
  let discoverCache = { fetchedAt: 0, data: null };
  let masterCache = { fetchedAt: 0, data: null };
  let mtOrderFullCache = { fetchedAt: 0, rows: null };
  let mtOrderTotalCountCache = { fetchedAt: 0, count: null };
  let ksclSxEndpoint = undefined; // undefined = chưa dò, null = không hỗ trợ OData, string = endpoint hợp lệ

  // Cache nguồn QC tự động tìm thấy (nếu người dùng chưa điền SQLQuery/UDO cụ thể)
  let autoDiscoveredSource = {
    checkedAt: 0,
    candidate: null, // { label, path }
    summaryHint: '',
  };

  function hashCredentials(c) {
    return crypto
      .createHash('sha256')
      .update(`${activeTargetUrl?.origin || ''}|${activeB1sPrefix}|${c.companyDb}|${c.username}|${c.password}`)
      .digest('hex');
  }

  function hasCredentials() {
    return Boolean(runtimeCreds.companyDb && runtimeCreds.username && runtimeCreds.password);
  }

  function isSessionAlive() {
    if (!session.cookie) return false;
    if (session.credHash !== hashCredentials(runtimeCreds)) return false;
    const maxIdleMs = Math.max(2 * 60 * 1000, session.timeoutMin * 60 * 1000 - SESSION_RENEW_BUFFER_MS);
    return Date.now() - session.lastActivityAt < maxIdleMs;
  }

  function resetCircuitBreaker() {
    circuitBreaker = { openUntil: 0, reason: '', failedAt: 0 };
  }

  function clearSessionMemory() {
    session = {
      cookie: '',
      sessionId: '',
      version: '',
      timeoutMin: 30,
      loggedInAt: 0,
      lastActivityAt: 0,
      credHash: '',
    };
  }

  function clearResponseCache() {
    responseCache.clear();
    ordersSnapshotCache.clear();
    noticesSnapshotCache.clear();
    resolvedNoticeEndpoint = '';
    discoverCache = { fetchedAt: 0, data: null };
    masterCache = { fetchedAt: 0, data: null };
    mtOrderFullCache = { fetchedAt: 0, rows: null };
    mtOrderTotalCountCache = { fetchedAt: 0, count: null };
    ksclSxEndpoint = undefined;
    autoDiscoveredSource = { checkedAt: 0, candidate: null, summaryHint: '' };
  }

  async function logoutCurrentSession() {
    const activeCookie = session.cookie;
    clearSessionMemory();
    clearResponseCache();
    if (!activeCookie || !activeTargetUrl) return;
    try {
      await sendUpstream(activeTargetUrl, httpsAgent, {
        method: 'POST',
        upstreamPath: `${activeB1sPrefix}/Logout`,
        headers: {
          Accept: 'application/json',
          Cookie: activeCookie,
        },
        timeoutMs: 8000,
      });
    } catch {
      // Bỏ qua lỗi khi dọn dẹp Logout
    }
  }

  async function setRuntimeCredentials({ targetUrl, companyDb, username, password }) {
    let nextTarget = activeTargetUrl;
    let nextPrefix = activeB1sPrefix;
    if (typeof targetUrl === 'string' && targetUrl.trim()) {
      const parsed = parseSapOriginUrl(targetUrl);
      if (!parsed) {
        throw Object.assign(
          new Error(`Địa chỉ SAP Service Layer không hợp lệ: "${targetUrl}". Ví dụ: https://192.168.1.10:50000`),
          { statusCode: 400 }
        );
      }
      nextTarget = parsed.targetUrl;
      if (parsed.b1sPrefix) nextPrefix = parsed.b1sPrefix;
    }

    const next = {
      companyDb: stripQuotes(companyDb ?? runtimeCreds.companyDb),
      username: stripQuotes(username ?? runtimeCreds.username),
      password:
        typeof password === 'string' && password.length > 0 ? password : runtimeCreds.password,
    };

    const changed =
      nextTarget?.origin !== activeTargetUrl?.origin ||
      nextPrefix !== activeB1sPrefix ||
      next.companyDb !== runtimeCreds.companyDb ||
      next.username !== runtimeCreds.username ||
      next.password !== runtimeCreds.password;

    if (changed && session.cookie) {
      await logoutCurrentSession();
    }

    activeTargetUrl = nextTarget;
    activeB1sPrefix = nextPrefix;
    runtimeCreds.companyDb = next.companyDb;
    runtimeCreds.username = next.username;
    runtimeCreds.password = next.password;
    resetCircuitBreaker();
    clearResponseCache();
  }

  async function ensureSession({ forceRelogin = false, bypassBreaker = false } = {}) {
    if (!activeTargetUrl) {
      throw Object.assign(
        new Error(
          'Chưa cấu hình địa chỉ SAP Service Layer (SAP_SERVICE_LAYER_TARGET). Hãy nhập URL SAP (VD: https://192.168.1.10:50000) trong hộp thoại Kết nối SAP B1 hoặc file .env.'
        ),
        { statusCode: 503 }
      );
    }

    if (!hasCredentials()) {
      throw Object.assign(
        new Error(
          'Chưa có thông tin đăng nhập SAP B1 (CompanyDB, Username, Password). Hãy điền trong .env hoặc đăng nhập trong hộp thoại Kết nối SAP B1.'
        ),
        { statusCode: 401 }
      );
    }

    if (!forceRelogin && isSessionAlive()) {
      return session;
    }

    const now = Date.now();
    if (!bypassBreaker && circuitBreaker.openUntil > now) {
      const remainSec = Math.ceil((circuitBreaker.openUntil - now) / 1000);
      throw Object.assign(
        new Error(
          `Đã tạm dừng tự động đăng nhập SAP B1 (${remainSec}s) để tránh khóa tài khoản / ảnh hưởng phiên đăng nhập SAP: ${circuitBreaker.reason}`
        ),
        { statusCode: 401, circuitBreakerOpen: true }
      );
    }

    if (loginInFlight) {
      return loginInFlight;
    }

    // Chặn gọi POST /Login quá dày (trừ khi người dùng chủ động test/đổi thông tin qua bypassBreaker)
    if (!bypassBreaker && lastLoginAttemptAt > 0 && now - lastLoginAttemptAt < LOGIN_MIN_INTERVAL_MS && !forceRelogin) {
      const waitSec = Math.ceil((LOGIN_MIN_INTERVAL_MS - (now - lastLoginAttemptAt)) / 1000);
      throw Object.assign(
        new Error(
          `Đang giới hạn tần suất đăng nhập SAP B1 (chờ ${waitSec}s) để bảo vệ tài khoản và không quá tải phiên SAP.`
        ),
        { statusCode: 429 }
      );
    }

    lastLoginAttemptAt = now;
    const credsSnapshot = { ...runtimeCreds };
    const targetSnapshot = activeTargetUrl;
    const prefixSnapshot = activeB1sPrefix;
    const credHash = hashCredentials(credsSnapshot);

    loginInFlight = (async () => {
      try {
        loginCount += 1;
        const res = await sendUpstream(targetSnapshot, httpsAgent, {
          method: 'POST',
          upstreamPath: `${prefixSnapshot}/Login`,
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            CompanyDB: credsSnapshot.companyDb,
            UserName: credsSnapshot.username,
            Password: credsSnapshot.password,
          }),
          timeoutMs: initialCfg.timeoutMs,
        });

        if (res.status < 200 || res.status >= 300) {
          const msg = extractSapErrorMessage(res.status, res.json, 'Đăng nhập SAP B1 thất bại.');
          clearSessionMemory();
          if (isAuthLockoutSensitiveError(res.status, msg)) {
            circuitBreaker = {
              openUntil: Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS,
              reason: msg,
              failedAt: Date.now(),
            };
          }
          throw Object.assign(new Error(msg), { statusCode: res.status || 401 });
        }

        const sessionId = typeof res.json?.SessionId === 'string' ? res.json.SessionId : '';
        const cookie = extractB1Cookies(res.headers['set-cookie'], sessionId);
        if (!cookie) {
          throw Object.assign(
            new Error('SAP Service Layer đăng nhập thành công nhưng không trả về B1SESSION cookie.'),
            { statusCode: 502 }
          );
        }

        const timeoutMin =
          typeof res.json?.SessionTimeout === 'number' && res.json.SessionTimeout > 0
            ? res.json.SessionTimeout
            : 30;

        session = {
          cookie,
          sessionId,
          version: typeof res.json?.Version === 'string' ? res.json.Version : '',
          timeoutMin,
          loggedInAt: Date.now(),
          lastActivityAt: Date.now(),
          credHash,
        };
        resetCircuitBreaker();
        return session;
      } finally {
        loginInFlight = null;
      }
    })();

    return loginInFlight;
  }

  async function sapGet(upstreamPath, { prefer = '', forceRefresh = false } = {}) {
    if (!activeTargetUrl) {
      throw Object.assign(
        new Error('Chưa cấu hình địa chỉ SAP Service Layer trong file .env hoặc hộp thoại Kết nối SAP B1.'),
        { statusCode: 503 }
      );
    }

    if (!SAFE_SAP_B1S_RE.test(upstreamPath) || upstreamPath.includes('..') || /[\r\n]/.test(upstreamPath)) {
      throw Object.assign(new Error('Đường dẫn SAP Service Layer không hợp lệ.'), {
        statusCode: 400,
      });
    }

    const cacheKey = `${activeTargetUrl.origin}|${runtimeCreds.companyDb}|${prefer}|${upstreamPath}`;
    if (!forceRefresh && responseCache.has(cacheKey)) {
      const cached = responseCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return {
          status: cached.status,
          contentType: cached.contentType,
          body: cached.body,
          json: cached.json,
          cached: true,
        };
      }
      responseCache.delete(cacheKey);
    }

    // Luôn gộp nhiều request giống nhau đang chạy song song thành đúng 1 gọi về SAP B1 (kể cả khi forceRefresh)
    if (inFlightGets.has(cacheKey)) {
      return inFlightGets.get(cacheKey);
    }

    const promise = (async () => {
      const activeSession = await ensureSession();
      const headers = {
        Accept: 'application/json',
        Cookie: activeSession.cookie,
      };
      if (prefer) headers.Prefer = prefer;
      if (runtimeCreds.companyDb) headers['X-SAP-CompanyDB'] = runtimeCreds.companyDb;

      sapRequestCount += 1;
      let res = await sendUpstream(activeTargetUrl, httpsAgent, {
        method: 'GET',
        upstreamPath,
        headers,
        timeoutMs: initialCfg.timeoutMs,
      });

      // Nếu phiên idle đã hết hạn trên SAP -> thử khôi phục đúng 1 lần duy nhất
      if (res.status === 401) {
        clearSessionMemory();
        const refreshed = await ensureSession({ forceRelogin: true });
        headers.Cookie = refreshed.cookie;
        sapRequestCount += 1;
        res = await sendUpstream(activeTargetUrl, httpsAgent, {
          method: 'GET',
          upstreamPath,
          headers,
          timeoutMs: initialCfg.timeoutMs,
        });
      }

      const contentType = String(res.headers['content-type'] || 'application/json; charset=utf-8');
      if (res.status >= 200 && res.status < 300) {
        session.lastActivityAt = Date.now();
        // Cập nhật ROUTEID / B1SESSION mới nếu load balancer đổi node
        const rotatedCookie = extractB1Cookies(res.headers['set-cookie'], '');
        if (rotatedCookie) session.cookie = rotatedCookie;

        if (res.status === 200 && res.body.length < 10 * 1024 * 1024) {
          if (responseCache.size > 100) {
            const firstKey = responseCache.keys().next().value;
            if (firstKey) responseCache.delete(firstKey);
          }
          responseCache.set(cacheKey, {
            status: res.status,
            contentType,
            body: res.body,
            json: res.json,
            expiresAt: Date.now() + initialCfg.cacheTtlMs,
          });
        }
      }

      return {
        status: res.status,
        contentType,
        body: res.body,
        json: res.json,
        cached: false,
      };
    })();

    inFlightGets.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      inFlightGets.delete(cacheKey);
    }
  }

  function buildQueryCandidates({ sqlCode, udoEndpoint, sourceStrategy = 'auto' } = {}) {
    const effectiveSql = stripQuotes(sqlCode || initialCfg.sqlCode);
    const rawUdo = stripQuotes(udoEndpoint || initialCfg.udoEndpoint)
      .replace(/^\/+/, '')
      .replace(/^@+/, '');
    const list = [];
    const seen = new Set();
    const pushUnique = (item) => {
      if (!item || seen.has(item.path)) return;
      seen.add(item.path);
      list.push(item);
    };

    const sqlCandidate = effectiveSql
      ? {
          label: `SQLQuery (${effectiveSql})`,
          path: `${activeB1sPrefix}/SQLQueries('${encodeURIComponent(effectiveSql)}')/List`,
        }
      : null;

    const udoCandidates = [];
    const isChecklistMasterOnly = /^CHECKLIST(?:_01)?$/i.test(rawUdo);
    const isKnownFqmUdo = /^FQM03(?:01)?$/i.test(rawUdo);
    const shouldPrioritizeFqm =
      sourceStrategy === 'auto' &&
      (isChecklistMasterOnly || isKnownFqmUdo || (!rawUdo && !initialCfg.sqlCodeExplicit));

    // Nếu đang ở chế độ auto mà .env trỏ vào CHECKLIST_01, FQM03, FQM0301 hoặc để trống
    // -> tự động ưu tiên FQM03 & FQM0301 (kèm cờ isFqmOrder để kích hoạt FQM0301 Engine đủ 7 loại + lệnh Khởi tạo)!
    if (shouldPrioritizeFqm) {
      for (const fqmCode of KNOWN_QC_ORDER_UDOS) {
        udoCandidates.push({
          label: `UDO (${fqmCode})`,
          path: `${activeB1sPrefix}/${encodeURIComponent(fqmCode)}`,
          isFqmOrder: true,
        });
      }
    }

    if (rawUdo) {
      // 1) UDO endpoint trực tiếp
      udoCandidates.push({
        label: `UDO (${rawUdo})`,
        path: `${activeB1sPrefix}/${encodeURIComponent(rawUdo)}`,
        ...(isKnownFqmUdo ? { isFqmOrder: true } : {}),
      });
      // 2) User-Defined Table (UDT) trên SAP Service Layer có tiền tố U_
      if (!/^U_/i.test(rawUdo)) {
        udoCandidates.push({
          label: `UDT (U_${rawUdo})`,
          path: `${activeB1sPrefix}/${encodeURIComponent(`U_${rawUdo}`)}`,
        });
      }
    }

    if (sourceStrategy === 'sql') {
      pushUnique(sqlCandidate);
    } else if (sourceStrategy === 'udo') {
      for (const c of udoCandidates) pushUnique(c);
    } else {
      // Chế độ auto: ưu tiên UDO Lệnh kiểm tra trước, rồi fallback sang SQLQuery
      if (udoCandidates.length > 0) {
        for (const c of udoCandidates) pushUnique(c);
        pushUnique(sqlCandidate);
      } else {
        pushUnique(sqlCandidate);
      }
    }
    return list;
  }

  async function buildOptimizedUdoPath(basePath, { lookbackDays = initialCfg.lookbackDays } = {}) {
    // Không áp dụng cho SQLQueries (SQLQueries không hỗ trợ $orderby/$select/$filter OData chuẩn)
    if (basePath.includes('/SQLQueries(')) {
      return {
        path: basePath,
        fallbackPath: basePath,
        totalAvailable: null,
        safeForLargePage: true,
        dateCutoff: '',
      };
    }

    let opt = udoQueryOptimization.get(basePath);
    if (!opt) {
      opt = {
        selectParam: '',
        orderByParam: '',
        dateField: '',
        hasChildCollections: false,
        filterSupported: true,
        probed: true,
      };
      // Lấy 1 dòng mẫu nhẹ ($top=1) để tự động bỏ các mảng con (*Collection), tìm DocEntry & trường ngày
      try {
        const probeRes = await sapGet(`${basePath}?$top=1`, { prefer: 'odata.maxpagesize=1' });
        if (probeRes.status === 200 && Array.isArray(probeRes.json?.value) && probeRes.json.value[0]) {
          const sample = probeRes.json.value[0];
          const allKeys = Object.keys(sample);
          const childKeys = allKeys.filter((k) => Array.isArray(sample[k]));
          opt.hasChildCollections = childKeys.length > 0;

          const scalarKeys = allKeys.filter(
            (k) =>
              !k.startsWith('odata.') &&
              !k.startsWith('@odata.') &&
              !Array.isArray(sample[k]) &&
              (sample[k] === null || typeof sample[k] !== 'object')
          );
          if (scalarKeys.length > 0 && opt.hasChildCollections) {
            opt.selectParam = `$select=${scalarKeys.join(',')}`;
          }
          if ('DocEntry' in sample) {
            opt.orderByParam = '$orderby=DocEntry%20desc';
          }
          // Tìm trường ngày chuẩn để lọc 1 năm trực tiếp phía SAP B1
          for (const df of PREFERRED_DATE_FIELDS) {
            if (df in sample) {
              opt.dateField = df;
              break;
            }
          }
        }
      } catch {
        // Bỏ qua nếu probe thất bại -> dùng basePath gốc
      }
      udoQueryOptimization.set(basePath, opt);
    }

    const dateCutoff = lookbackDays > 0 && opt.dateField && opt.filterSupported
      ? getLookbackIsoDate(lookbackDays)
      : '';
    const isV2 = /\/b1s\/v2$/i.test(activeB1sPrefix);
    const filterExpr = dateCutoff
      ? `${opt.dateField} ge ${isV2 ? dateCutoff : `'${dateCutoff}'`}`
      : '';
    const filterParam = filterExpr ? `$filter=${encodeURIComponent(filterExpr)}` : '';

    // Đếm tổng số dòng thực tế trong phạm vi lọc (/$count) rất nhẹ (1 số nguyên)
    let totalAvailable = null;
    try {
      const countUrl = filterParam ? `${basePath}/$count?${filterParam}` : `${basePath}/$count`;
      let countRes = await sapGet(countUrl, { forceRefresh: false });
      if (countRes.status !== 200 && filterParam) {
        countRes = await sapGet(`${basePath}/$count`, { forceRefresh: false });
      }
      if (countRes.status === 200) {
        const parsedCount = Number.parseInt(countRes.body.toString('utf8').trim(), 10);
        if (Number.isFinite(parsedCount)) totalAvailable = parsedCount;
      }
    } catch {
      // Ignore $count errors
    }

    const sep = basePath.includes('?') ? '&' : '?';
    const fullParts = [opt.selectParam, filterParam, opt.orderByParam].filter(Boolean);
    const noFilterParts = [opt.selectParam, opt.orderByParam].filter(Boolean);
    const fullPath = fullParts.length > 0 ? `${basePath}${sep}${fullParts.join('&')}` : basePath;
    const noFilterPath =
      noFilterParts.length > 0 ? `${basePath}${sep}${noFilterParts.join('&')}` : basePath;

    // An toàn dùng pageSize = 500 nếu bảng không có mảng con HOẶC đã có $select bỏ mảng con!
    const safeForLargePage = !opt.hasChildCollections || Boolean(opt.selectParam);

    return {
      path: fullPath,
      noFilterPath,
      fallbackPath: basePath,
      totalAvailable,
      safeForLargePage,
      dateCutoff,
    };
  }

  async function fetchPaginatedFromPath(
    initialPath,
    {
      forceRefresh = false,
      maxPages = initialCfg.maxPages,
      pageSize = initialCfg.pageSize,
      lookbackDays = initialCfg.lookbackDays,
    } = {}
  ) {
    const built = await buildOptimizedUdoPath(initialPath, { lookbackDays });
    const attemptList = [];
    const pushAttempt = (p, kind, allowBigPage) => {
      if (!p || attemptList.some((a) => a.path === p)) return;
      attemptList.push({ path: p, kind, allowBigPage });
    };
    pushAttempt(built.path, 'full', built.safeForLargePage);
    if (built.noFilterPath !== built.path) {
      pushAttempt(built.noFilterPath, 'no_filter', built.safeForLargePage);
    }
    if (built.fallbackPath !== built.path && built.fallbackPath !== built.noFilterPath) {
      pushAttempt(built.fallbackPath, 'raw', false);
    }

    let lastErr = null;
    for (let idx = 0; idx < attemptList.length; idx += 1) {
      const attempt = attemptList[idx];
      const effectivePageSize = attempt.allowBigPage ? pageSize : Math.min(pageSize, 100);
      try {
        const rows = [];
        let nextPath = attempt.path;
        let usedCache = false;

        for (let page = 0; page < maxPages && nextPath; page += 1) {
          const res = await sapGet(nextPath, {
            prefer: `odata.maxpagesize=${effectivePageSize}`,
            forceRefresh,
          });
          if (res.status < 200 || res.status >= 300) {
            const msg = extractSapErrorMessage(
              res.status,
              res.json,
              `Không đọc được dữ liệu từ ${nextPath}.`
            );
            throw Object.assign(new Error(msg), { statusCode: res.status });
          }
          if (page === 0 && res.cached) usedCache = true;
          const list = Array.isArray(res.json?.value) ? res.json.value : [];
          for (const item of list) {
            if (item && typeof item === 'object') rows.push(item);
          }
          const rawNext = res.json?.['odata.nextLink'] || res.json?.['@odata.nextLink'] || '';
          nextPath = rawNext ? resolveNextLinkPath(activeB1sPrefix, rawNext) : '';
        }

        // Nếu server-side $filter không được hỗ trợ và phải chạy fallback không filter -> vẫn lọc 1 năm trên RAM nếu cần
        return {
          rows,
          cached: usedCache,
          totalAvailable: built.totalAvailable,
          dateCutoff: attempt.kind === 'full' ? built.dateCutoff : '',
        };
      } catch (err) {
        lastErr = err;
        // Nếu truy vấn có $filter bị SAP báo 400 -> tắt $filter và thử lại kế tiếp
        if (err?.statusCode === 400 && idx < attemptList.length - 1) {
          const existing = udoQueryOptimization.get(initialPath);
          if (existing) {
            if (attempt.kind === 'full') existing.filterSupported = false;
            else {
              existing.selectParam = '';
              existing.orderByParam = '';
            }
          }
          continue;
        }
        throw err;
      }
    }

    throw lastErr;
  }

  async function tryAutoDiscoverQcCandidate({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && autoDiscoveredSource.checkedAt && now - autoDiscoveredSource.checkedAt < AUTO_DISCOVER_TTL_MS) {
      return autoDiscoveredSource;
    }

    const discovered = await discoverQcSources();
    const probeList = [];

    for (const q of discovered.qcSqlQueries) {
      if (q.SqlCode) {
        probeList.push({
          label: `Auto SQLQuery (${q.SqlCode})`,
          path: `${activeB1sPrefix}/SQLQueries('${encodeURIComponent(q.SqlCode)}')/List`,
        });
      }
    }
    const hintUdo = stripQuotes(initialCfg.udoEndpoint).replace(/^@+/, '').toLowerCase();
    // Ưu tiên UDO có Code hoặc TableName khớp chính xác với tên đã cấu hình (VD: CHECKLIST_01)
    if (hintUdo) {
      for (const u of discovered.allUdos || []) {
        if (
          u.Code &&
          (String(u.Code).toLowerCase() === hintUdo ||
            String(u.TableName || '').replace(/^@+/, '').toLowerCase() === hintUdo)
        ) {
          probeList.unshift({
            label: `Auto UDO (${u.Code})`,
            path: `${activeB1sPrefix}/${encodeURIComponent(u.Code)}`,
          });
        }
      }
    }
    for (const u of discovered.qcUdos) {
      if (u.Code) {
        probeList.push({
          label: `Auto UDO (${u.Code})`,
          path: `${activeB1sPrefix}/${encodeURIComponent(u.Code)}`,
        });
      }
    }
    for (const t of discovered.qcTables) {
      if (t.TableName) {
        const cleanTbl = String(t.TableName).replace(/^@+/, '');
        probeList.push({
          label: `Auto UDT (U_${cleanTbl})`,
          path: `${activeB1sPrefix}/${encodeURIComponent(`U_${cleanTbl}`)}`,
        });
      }
    }

    let matchedCandidate = null;
    for (const probe of probeList.slice(0, 6)) {
      try {
        const res = await sapGet(probe.path, { prefer: 'odata.maxpagesize=5', forceRefresh: false });
        if (res.status >= 200 && res.status < 300 && Array.isArray(res.json?.value)) {
          matchedCandidate = probe;
          // Ưu tiên nguồn có sẵn dữ liệu; nếu có dòng thì chọn ngay
          if (res.json.value.length > 0) break;
        }
      } catch {
        // Tiếp tục kiểm tra ứng viên kế tiếp
      }
    }

    let summaryHint = '';
    if (!matchedCandidate) {
      const tableHints = discovered.qcTables
        .slice(0, 5)
        .map((t) => `@${t.TableName}`)
        .filter(Boolean);
      if (tableHints.length > 0) {
        summaryHint = `Tìm thấy bảng QC trên SAP B1 (${tableHints.join(', ')}) nhưng chưa đăng ký SQLQuery/UDO. Điền SAP_QC_TABLE_NAME vào .env rồi chạy "npm run setup-qc-query", hoặc mở tab "Quét bảng / UDO SAP B1" để chọn nguồn.`;
      } else {
        summaryHint = `Đã kết nối SAP B1 (${discovered.allSqlQueries.length} SQLQueries, ${discovered.allUdoCount} UDO, ${discovered.allTableCount} UserTables) nhưng không thấy nguồn trùng tên mặc định. Hãy mở "Kết nối SAP B1 → Quét bảng / UDO SAP B1" để chọn đúng bảng/UDO QC của công ty.`;
      }
    }

    autoDiscoveredSource = {
      checkedAt: Date.now(),
      candidate: matchedCandidate,
      summaryHint,
    };
    return autoDiscoveredSource;
  }

  async function fetchQcOrders({
    sqlCode,
    udoEndpoint,
    sourceStrategy = 'auto',
    forceRefresh = false,
    maxPages = initialCfg.maxPages,
    pageSize = initialCfg.pageSize,
    from = '',
    to = '',
  } = {}) {
    const safeFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(from || '')) ? String(from) : '';
    const safeTo = /^\d{4}-\d{2}-\d{2}$/.test(String(to || '')) ? String(to) : '';
    const snapshotKey = `${activeTargetUrl?.origin || ''}|${runtimeCreds.companyDb}|${sourceStrategy}|${sqlCode || ''}|${udoEndpoint || ''}|${maxPages}|${pageSize}|${safeFrom}|${safeTo}`;
    const cachedSnap = ordersSnapshotCache.get(snapshotKey);
    const now = Date.now();

    // Bảo vệ chống quá tải SAP:
    // - Nếu chưa hết hạn cache (mặc định 180s) và không bấm Làm mới -> trả thẳng từ RAM server (0 request về SAP!)
    // - Ngay cả khi người dùng bấm Làm mới liên tục -> tôn trọng cooldown 15s giữa 2 lần ép tải
    if (cachedSnap) {
      const ageMs = now - cachedSnap.cachedAt;
      if ((!forceRefresh && ageMs < initialCfg.cacheTtlMs) || (forceRefresh && ageMs < MANUAL_REFRESH_COOLDOWN_MS)) {
        return {
          ...cachedSnap.payload,
          cached: true,
          latencyMs: 1,
        };
      }
    }

    // Gộp mọi request tải dữ liệu đang chạy song song thành đúng 1 luồng duy nhất
    if (inFlightOrderFetches.has(snapshotKey)) {
      return inFlightOrderFetches.get(snapshotKey);
    }

    const fetchPromise = (async () => {
      const startedAt = Date.now();
      const candidates = buildQueryCandidates({ sqlCode, udoEndpoint, sourceStrategy });
      if (candidates.length === 0) {
        throw Object.assign(
          new Error('Chưa cấu hình nguồn dữ liệu QC (SQLQuery hoặc UDO Endpoint).'),
          { statusCode: 400 }
        );
      }

      let lastErr = null;
      let emptySuccessResult = null;
      const attemptErrors = [];

      // Nếu có cả FQM0301 và FQM03 trong danh sách ứng viên auto -> kiểm tra nhanh /$count để chọn bảng có nhiều lệnh kiểm tra hơn!
      const fqmCandidates = candidates.filter((c) => c.isFqmOrder);
      let orderedCandidates = candidates;
      if (fqmCandidates.length > 1) {
        const scored = [];
        for (const fc of fqmCandidates) {
          let cnt = -1;
          try {
            const cRes = await sapGet(`${fc.path}/$count`, { forceRefresh: false });
            if (cRes.status === 200) {
              const n = Number.parseInt(cRes.body.toString('utf8').trim(), 10);
              if (Number.isFinite(n)) cnt = n;
            }
          } catch {
            // ignore
          }
          scored.push({ candidate: fc, count: cnt });
        }
        scored.sort((a, b) => b.count - a.count);
        const others = candidates.filter((c) => !c.isFqmOrder);
        orderedCandidates = [...scored.map((s) => s.candidate), ...others];
      }

      const fetchFqm = async () => {
        const data = await fetchFqm0301CombinedOrders({
          forceRefresh,
          fromDate: safeFrom,
          toDate: safeTo,
        });
        const payload = {
          rows: data.rows,
          rawCount: data.rawCount,
          totalAvailable: data.totalAvailable,
          dateCutoff: data.dateCutoff,
          loadedFrom: data.loadedFrom,
          loadedTo: data.loadedTo,
          lookbackDays: initialCfg.lookbackDays,
          sourceUsed: data.sourceUsed,
          detectedColumns: data.detectedColumns,
          cached: false,
          latencyMs: Date.now() - startedAt,
          fetchedAt: new Date().toISOString(),
          stats: data.stats,
          engineTimings: data.engineTimings,
        };
        ordersSnapshotCache.set(snapshotKey, { cachedAt: Date.now(), payload });
        return payload;
      };

      if (sourceStrategy === 'fqm0301') {
        return await fetchFqm();
      }

      // Nếu đang ở chế độ auto trên LEGROUP_PRD (FQM03 / FQM0301) và có bảng @MESLSX -> kích hoạt FQM0301 Engine chuẩn 7 loại (đủ cả lệnh Khởi tạo)!
      // Bỏ qua Engine đa bảng khi chỉ lấy mẫu nhanh (maxPages <= 1, VD: /api/sap/test hoặc /api/qc/debug)
      if (
        maxPages > 1 &&
        sourceStrategy === 'auto' &&
        orderedCandidates[0]?.isFqmOrder &&
        /\/FQM03(?:01)?$/i.test(orderedCandidates[0].path)
      ) {
        try {
          const mesProbe = await sapGet(`${activeB1sPrefix}/MESLSX/$count`, { forceRefresh: false });
          if (mesProbe.status === 200) {
            return await fetchFqm();
          }
        } catch {
          // Fallback sang đọc trực tiếp UDO đơn lẻ
        }
      }

      for (const candidate of orderedCandidates) {
        try {
          const { rows, cached, totalAvailable, dateCutoff } = await fetchPaginatedFromPath(
            candidate.path,
            {
              forceRefresh,
              maxPages,
              pageSize,
              lookbackDays: initialCfg.lookbackDays,
            }
          );
          const detectedColumns = rows[0] ? Object.keys(rows[0]) : [];
          const payload = {
            rows,
            rawCount: rows.length,
            totalAvailable,
            dateCutoff,
            lookbackDays: initialCfg.lookbackDays,
            sourceUsed: candidate.label,
            detectedColumns,
            cached,
            latencyMs: Date.now() - startedAt,
            fetchedAt: new Date().toISOString(),
          };
          if (rows.length > 0 || sourceStrategy !== 'auto') {
            ordersSnapshotCache.set(snapshotKey, { cachedAt: Date.now(), payload });
            return payload;
          }
          // Ở chế độ auto, nếu nguồn đầu có 0 dòng thì ghi nhận tạm và thử thêm ứng viên kế tiếp xem có dữ liệu không
          if (!emptySuccessResult) emptySuccessResult = payload;
        } catch (err) {
          lastErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          attemptErrors.push(`${candidate.label} [HTTP ${err?.statusCode || '?'}]: ${msg}`);
          if (err?.statusCode === 401 || err?.statusCode === 429 || err?.circuitBreakerOpen) throw err;
        }
      }

      // Nếu ở chế độ auto và nguồn cấu hình thất bại hoặc trả về 0 dòng -> tự động quét UDO/UDT/SQLQuery QC có dữ liệu trên SAP B1
      if (sourceStrategy === 'auto') {
        const autoResult = await tryAutoDiscoverQcCandidate({ forceRefresh });
        if (autoResult.candidate) {
          const { rows, cached, totalAvailable } = await fetchPaginatedFromPath(autoResult.candidate.path, {
            forceRefresh,
            maxPages,
            pageSize,
          });
          if (rows.length > 0 || !emptySuccessResult) {
            const detectedColumns = rows[0] ? Object.keys(rows[0]) : [];
            const payload = {
              rows,
              rawCount: rows.length,
              totalAvailable,
              sourceUsed: autoResult.candidate.label,
              detectedColumns,
              cached,
              latencyMs: Date.now() - startedAt,
              fetchedAt: new Date().toISOString(),
            };
            ordersSnapshotCache.set(snapshotKey, { cachedAt: Date.now(), payload });
            return payload;
          }
        }
        if (emptySuccessResult) {
          ordersSnapshotCache.set(snapshotKey, { cachedAt: Date.now(), payload: emptySuccessResult });
          return emptySuccessResult;
        }
        if (attemptErrors.length > 0) {
          const detail = `${attemptErrors.join(' | ')}${autoResult.summaryHint ? ` — ${autoResult.summaryHint}` : ''}`;
          throw Object.assign(new Error(detail), {
            statusCode: lastErr?.statusCode || 404,
            attemptErrors,
          });
        }
        if (autoResult.summaryHint) {
          throw Object.assign(new Error(autoResult.summaryHint), {
            statusCode: lastErr?.statusCode || 404,
          });
        }
      }

      if (emptySuccessResult) {
        ordersSnapshotCache.set(snapshotKey, { cachedAt: Date.now(), payload: emptySuccessResult });
        return emptySuccessResult;
      }

      const fallbackMsg =
        attemptErrors.length > 0
          ? attemptErrors.join(' | ')
          : lastErr?.message || 'Không đọc được dữ liệu Lệnh kiểm tra QC từ SAP B1.';
      throw Object.assign(new Error(fallbackMsg), {
        statusCode: lastErr?.statusCode || 502,
        attemptErrors,
      });
    })();

    inFlightOrderFetches.set(snapshotKey, fetchPromise);
    try {
      return await fetchPromise;
    } finally {
      inFlightOrderFetches.delete(snapshotKey);
    }
  }

  async function discoverQcSources() {
    if (discoverCache.data && Date.now() - discoverCache.fetchedAt < DISCOVER_LIST_TTL_MS) {
      return discoverCache.data;
    }

    await ensureSession();
    // Chạy tuần tự nhẹ nhàng để không tạo burst kết nối đồng thời lên SAP Service Layer
    const sqlRes = await sapGet(`${activeB1sPrefix}/SQLQueries?$select=SqlCode,SqlName`, {
      prefer: 'odata.maxpagesize=500',
    }).catch(() => ({ status: 500, json: null }));
    const udoRes = await sapGet(`${activeB1sPrefix}/UserObjectsMD?$select=Code,Name,TableName`, {
      prefer: 'odata.maxpagesize=500',
    }).catch(() => ({ status: 500, json: null }));
    const tblRes = await sapGet(`${activeB1sPrefix}/UserTablesMD?$select=TableName,TableDescription,TableType`, {
      prefer: 'odata.maxpagesize=500',
    }).catch(() => ({ status: 500, json: null }));

    const udos = Array.isArray(udoRes.json?.value) ? udoRes.json.value : [];
    const tables = Array.isArray(tblRes.json?.value) ? tblRes.json.value : [];
    const sqlQueries = Array.isArray(sqlRes.json?.value) ? sqlRes.json.value : [];

    const qcUdosRaw = udos.filter((u) =>
      matchesQcKeyword(`${u.Code || ''} ${u.Name || ''} ${u.TableName || ''}`)
    );

    // Ưu tiên đếm số dòng cho FQM0301 / FQM03 trước tiên!
    qcUdosRaw.sort((a, b) => {
      const aPri = KNOWN_QC_ORDER_UDOS.includes(String(a.Code || '').toUpperCase()) ? 0 : 1;
      const bPri = KNOWN_QC_ORDER_UDOS.includes(String(b.Code || '').toUpperCase()) ? 0 : 1;
      return aPri - bPri;
    });

    // Đếm tuần tự nhẹ tối đa 10 UDO QC để tránh burst song song
    const qcUdos = [];
    for (const u of qcUdosRaw.slice(0, 10)) {
      let rowCount = null;
      if (u.Code) {
        try {
          const countRes = await sapGet(
            `${activeB1sPrefix}/${encodeURIComponent(u.Code)}/$count`,
            { forceRefresh: false }
          );
          if (countRes.status === 200) {
            const n = Number.parseInt(countRes.body.toString('utf8').trim(), 10);
            if (Number.isFinite(n)) rowCount = n;
          }
        } catch {
          // Bỏ qua lỗi $count
        }
      }
      qcUdos.push({ ...u, rowCount });
    }
    for (const u of qcUdosRaw.slice(10)) {
      qcUdos.push({ ...u, rowCount: null });
    }
    qcUdos.sort((a, b) => (b.rowCount ?? -1) - (a.rowCount ?? -1));

    const result = {
      qcUdos,
      allUdos: udos,
      allUdoCount: udos.length,
      qcTables: tables.filter((t) =>
        matchesQcKeyword(`${t.TableName || ''} ${t.TableDescription || ''}`)
      ),
      allTables: tables,
      allTableCount: tables.length,
      qcSqlQueries: sqlQueries.filter((q) =>
        matchesQcKeyword(`${q.SqlCode || ''} ${q.SqlName || ''}`)
      ),
      allSqlQueries: sqlQueries,
    };
    discoverCache = { fetchedAt: Date.now(), data: result };
    return result;
  }

  async function testConnection({
    targetUrl,
    companyDb,
    username,
    password,
    sqlCode,
    udoEndpoint,
    sourceStrategy = 'auto',
  } = {}) {
    const startedAt = Date.now();
    const steps = [];

    if (targetUrl || companyDb || username || password) {
      try {
        await setRuntimeCredentials({ targetUrl, companyDb, username, password });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        steps.push({ label: 'Kiểm tra địa chỉ SAP Service Layer', status: 'error', detail: msg });
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          detectedColumns: [],
          steps,
          errorMessage: msg,
        };
      }
    }

    if (!activeTargetUrl) {
      steps.push({
        label: 'Cấu hình SAP_SERVICE_LAYER_TARGET',
        status: 'error',
        detail:
          'Chưa có địa chỉ SAP Service Layer. Hãy nhập URL (VD: https://192.168.1.10:50000) ngay ở ô bên trên hoặc trong file .env.',
      });
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        detectedColumns: [],
        steps,
        errorMessage: 'Chưa cấu hình địa chỉ SAP Service Layer.',
      };
    }

    steps.push({
      label: 'Read-Only Proxy & Session Manager',
      status: 'ok',
      detail: `Đích SAP Service Layer: ${activeTargetUrl.origin}${activeB1sPrefix} (1 phiên dùng chung, không tạo trùng phiên)`,
    });

    const reusedExisting = isSessionAlive();
    let activeSession;
    try {
      activeSession = await ensureSession({ bypassBreaker: true });
      steps.push({
        label: reusedExisting ? 'Tái sử dụng phiên SAP B1 đang hoạt động' : 'Đăng nhập SAP B1 Service Layer',
        status: 'ok',
        detail: `DB "${runtimeCreds.companyDb}" · User "${runtimeCreds.username}"${
          activeSession.version ? ` · SL v${activeSession.version}` : ''
        } · Timeout ${activeSession.timeoutMin}p`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      steps.push({
        label: 'Đăng nhập SAP B1 Service Layer',
        status: 'error',
        detail: msg,
      });
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        detectedColumns: [],
        steps,
        errorMessage: msg,
      };
    }

    try {
      const sample = await fetchQcOrders({
        sqlCode,
        udoEndpoint,
        sourceStrategy,
        forceRefresh: true,
        maxPages: 1,
        pageSize: 10,
      });
      steps.push({
        label: `Đọc mẫu dữ liệu từ ${sample.sourceUsed}`,
        status: sample.rawCount > 0 ? 'ok' : 'warn',
        detail:
          sample.rawCount > 0
            ? `Đọc thành công ${sample.rawCount} dòng mẫu · ${sample.detectedColumns.length} cột.`
            : 'Truy vấn hợp lệ nhưng nguồn dữ liệu QC hiện có 0 dòng.',
      });
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        serverVersion: activeSession.version,
        sessionTimeout: activeSession.timeoutMin,
        resolvedSource: sample.sourceUsed,
        rowCount: sample.rawCount,
        detectedColumns: sample.detectedColumns,
        sampleRow: sample.rows[0],
        steps,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      steps.push({
        label: 'Đọc nguồn dữ liệu QC',
        status: 'error',
        detail: `${msg} — Hãy bấm "Quét nguồn QC trên SAP B1" để tìm đúng tên SQLQuery/UDO.`,
      });
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        serverVersion: activeSession.version,
        sessionTimeout: activeSession.timeoutMin,
        detectedColumns: [],
        steps,
        errorMessage: msg,
      };
    }
  }

  function getHealthStatus() {
    const now = Date.now();
    const alive = isSessionAlive();
    const breakerOpen = circuitBreaker.openUntil > now;
    return {
      ok: true,
      service: 'qc-dashboard-baocao',
      sapConfigured: Boolean(activeTargetUrl),
      sapTargetHost: activeTargetUrl ? activeTargetUrl.host : '',
      sapTargetOrigin: activeTargetUrl ? activeTargetUrl.origin : '',
      b1sPrefix: activeB1sPrefix,
      hasServerCredentials: hasCredentials(),
      companyDb: runtimeCreds.companyDb,
      username: runtimeCreds.username,
      sqlCode: initialCfg.sqlCode,
      udoEndpoint: initialCfg.udoEndpoint,
      sessionActive: alive,
      sessionVersion: alive ? session.version : '',
      sessionTimeoutMin: alive ? session.timeoutMin : 0,
      sessionIdleSec: alive ? Math.round((now - session.lastActivityAt) / 1000) : null,
      loginCount,
      sapRequestCount,
      cacheTtlSec: Math.round(initialCfg.cacheTtlMs / 1000),
      pageSize: initialCfg.pageSize,
      maxPages: initialCfg.maxPages,
      lookbackDays: initialCfg.lookbackDays,
      circuitBreakerOpen: breakerOpen,
      circuitBreakerReason: breakerOpen ? circuitBreaker.reason : '',
      circuitBreakerRemainSec: breakerOpen ? Math.ceil((circuitBreaker.openUntil - now) / 1000) : 0,
    };
  }

  async function destroy() {
    await logoutCurrentSession();
    httpsAgent.destroy();
  }

  async function auditQcData({ sqlCode, udoEndpoint, sourceStrategy = 'auto' } = {}) {
    // Dùng lại cache đang có (forceRefresh: false) -> không tăng tải SAP B1
    const fetched = await fetchQcOrders({
      sqlCode,
      udoEndpoint,
      sourceStrategy,
      forceRefresh: false,
    });

    const rows = fetched.rows || [];
    const codePrefixCounts = {};
    const columnHistograms = {};
    const sampleKeys = rows[0] ? Object.keys(rows[0]) : [];

    for (const r of rows) {
      const codeStr = String(r.Code ?? r.DocNum ?? r.U_OrderNo ?? '').trim().toUpperCase();
      const m = codeStr.match(/^([A-Z]+)/);
      const pref = m ? m[1] : '(numeric/empty)';
      codePrefixCounts[pref] = (codePrefixCounts[pref] || 0) + 1;
    }

    // Thống kê các cột có ít giá trị phân biệt (<= 25 giá trị, rất hữu ích để phát hiện mã Loại KT / Trạng thái bị sót)
    for (const col of sampleKeys) {
      if (col.startsWith('odata.') || col.startsWith('@odata.') || /Collection$/i.test(col)) continue;
      if (/^(DocEntry|DocNum|Code|Name|CreateDate|CreateTime|UpdateDate|UpdateTime|LogInst|UserSign)$/i.test(col)) {
        continue;
      }
      const counts = {};
      let distinct = 0;
      let tooMany = false;
      for (const r of rows) {
        const val = r[col];
        const key = val === null || val === undefined || val === '' ? '(trống)' : String(val).trim();
        if (!(key in counts)) {
          distinct += 1;
          if (distinct > 25) {
            tooMany = true;
            break;
          }
          counts[key] = 0;
        }
        counts[key] += 1;
      }
      if (!tooMany && distinct > 0) {
        columnHistograms[col] = counts;
      }
    }

    // Kiểm tra thêm số dòng của bảng HH_KTDKGC (Kiểm tra điều kiện gia công) bằng đúng 1 lệnh /$count siêu nhẹ
    let hhKtdkgcCount = null;
    try {
      const hhRes = await sapGet(`${activeB1sPrefix}/HH_KTDKGC/$count`, { forceRefresh: false });
      if (hhRes.status === 200) {
        const n = Number.parseInt(hhRes.body.toString('utf8').trim(), 10);
        if (Number.isFinite(n)) hhKtdkgcCount = n;
      }
    } catch {
      // Bỏ qua nếu không tồn tại
    }

    return {
      sourceUsed: fetched.sourceUsed,
      loadedCount: rows.length,
      totalAvailable: fetched.totalAvailable,
      truncated:
        typeof fetched.totalAvailable === 'number' && fetched.totalAvailable > rows.length,
      dateCutoff: fetched.dateCutoff,
      lookbackDays: fetched.lookbackDays,
      codePrefixCounts,
      columnHistograms,
      relatedTables: {
        HH_KTDKGC_count: hhKtdkgcCount,
      },
      detectedColumns: fetched.detectedColumns,
    };
  }

  async function fetchAllPages(
    entityOrPath,
    {
      select = '',
      filter = '',
      fallbackFilter = '',
      allowUnfilteredFallback = false,
      orderBy = '',
      pageSize = 500,
      maxPages = 60,
      forceRefresh = false,
      warnings = null,
    } = {}
  ) {
    const basePath = entityOrPath.startsWith('/')
      ? entityOrPath
      : `${activeB1sPrefix}/${encodeURIComponent(entityOrPath)}`;

    const attemptConfigs = [
      { useSelect: Boolean(select), useFilter: Boolean(filter), filterExpr: filter, pageSize },
    ];
    if (fallbackFilter && fallbackFilter !== filter) {
      attemptConfigs.push({
        useSelect: Boolean(select),
        useFilter: true,
        filterExpr: fallbackFilter,
        pageSize,
      });
    }
    if (allowUnfilteredFallback && filter) {
      attemptConfigs.push({
        useSelect: Boolean(select),
        useFilter: false,
        filterExpr: '',
        pageSize,
      });
    }
    if (select || orderBy) {
      const safeFallbackExpr = fallbackFilter || (allowUnfilteredFallback ? '' : filter);
      attemptConfigs.push({
        useSelect: false,
        useFilter: Boolean(safeFallbackExpr),
        filterExpr: safeFallbackExpr,
        pageSize: Math.min(pageSize, 100),
      });
    }

    let lastStatus = 200;
    for (let idx = 0; idx < attemptConfigs.length; idx += 1) {
      const cfg = attemptConfigs[idx];
      const parts = [];
      if (cfg.useSelect && select) parts.push(`$select=${select}`);
      if (cfg.useFilter && cfg.filterExpr) parts.push(`$filter=${encodeURIComponent(cfg.filterExpr)}`);
      if (cfg.useSelect && orderBy) parts.push(`$orderby=${orderBy}`);

      const sep = basePath.includes('?') ? '&' : '?';
      let nextPath = parts.length > 0 ? `${basePath}${sep}${parts.join('&')}` : basePath;
      const rows = [];
      let failedWith400 = false;

      for (let page = 0; page < maxPages && nextPath; page += 1) {
        const res = await sapGet(nextPath, {
          prefer: `odata.maxpagesize=${cfg.pageSize}`,
          forceRefresh,
        });
        lastStatus = res.status;
        if (res.status === 400 && page === 0 && idx < attemptConfigs.length - 1) {
          failedWith400 = true;
          break;
        }
        if (res.status < 200 || res.status >= 300) {
          console.warn(`[QC Dashboard] fetchAllPages(${entityOrPath}) -> HTTP ${res.status}`);
          if (Array.isArray(warnings)) warnings.push(`${entityOrPath}: HTTP ${res.status}`);
          return { ok: false, status: res.status, rows: [] };
        }
        const list = Array.isArray(res.json?.value) ? res.json.value : [];
        for (const item of list) {
          if (item && typeof item === 'object') rows.push(item);
        }
        const rawNext = res.json?.['odata.nextLink'] || res.json?.['@odata.nextLink'] || '';
        nextPath = rawNext ? resolveNextLinkPath(activeB1sPrefix, rawNext) : '';
      }

      if (!failedWith400) {
        return { ok: true, status: lastStatus, rows };
      }
    }

    console.warn(`[QC Dashboard] fetchAllPages(${entityOrPath}) -> HTTP ${lastStatus}`);
    if (Array.isArray(warnings)) warnings.push(`${entityOrPath}: HTTP ${lastStatus}`);
    return { ok: false, status: lastStatus, rows: [] };
  }

  async function probeScalarSelect(
    entity,
    wantedFields = [],
    { sampleLatest = false, detectDateField = '' } = {}
  ) {
    const cacheKey = `probe:${activeB1sPrefix}/${entity}:latest=${sampleLatest ? 1 : 0}:df=${detectDateField}`;
    let cached = udoQueryOptimization.get(cacheKey);
    if (!cached) {
      let scalarKeys = [];
      let dateFormat = detectDateField ? 'EMPTY' : '';
      try {
        const encodedEntity = encodeURIComponent(entity);
        let samples = [];
        if (sampleLatest) {
          const latestPaths = [
            `${activeB1sPrefix}/${encodedEntity}?$top=5&$orderby=DocEntry%20desc`,
            `${activeB1sPrefix}/${encodedEntity}?$top=5`,
          ];
          for (const probePath of latestPaths) {
            const res = await sapGet(probePath, {
              prefer: 'odata.maxpagesize=5',
              forceRefresh: false,
            });
            if (res.status === 200 && Array.isArray(res.json?.value) && res.json.value.length > 0) {
              samples = res.json.value.filter((x) => x && typeof x === 'object');
              if (samples.length > 0) break;
            }
          }
        }
        if (samples.length === 0) {
          const res = await sapGet(`${activeB1sPrefix}/${encodedEntity}?$top=1`, {
            prefer: 'odata.maxpagesize=1',
            forceRefresh: false,
          });
          if (res.status === 200 && Array.isArray(res.json?.value)) {
            samples = res.json.value.filter((x) => x && typeof x === 'object');
          }
        }
        const sample = samples[0] || null;
        if (sample) {
          scalarKeys = Object.keys(sample).filter(
            (k) =>
              !k.startsWith('odata.') &&
              !k.startsWith('@odata.') &&
              !Array.isArray(sample[k]) &&
              (sample[k] === null || typeof sample[k] !== 'object')
          );
          if (detectDateField) {
            dateFormat = detectDateFormatFromSamples(samples, detectDateField);
          }
        }
      } catch {
        // Ignore probe failures
      }
      cached = { scalarKeys, dateFormat };
      udoQueryOptimization.set(cacheKey, cached);
    }

    const sampleKeysSet = new Set(cached.scalarKeys);
    const filteredWanted =
      sampleKeysSet.size > 0
        ? wantedFields.filter((f) => sampleKeysSet.has(f))
        : wantedFields;
    return {
      scalarKeys: cached.scalarKeys,
      sampleKeysSet,
      selectStr: filteredWanted.join(','),
      dateFormat: cached.dateFormat || '',
    };
  }

  async function fetchFqm0301MasterTables({ forceRefresh = false, warnings = null } = {}) {
    if (!forceRefresh && masterCache.data && Date.now() - masterCache.fetchedAt < MASTER_CACHE_TTL_MS) {
      return masterCache.data;
    }

    await ensureSession();

    const fqm02DrRes = await fetchAllPages('FQM02DR', {
      select: 'DocEntry,U_ItemCode',
      pageSize: 500,
      maxPages: 20,
      forceRefresh: false,
      allowUnfilteredFallback: true,
      warnings,
    }).catch(() => ({ rows: [] }));
    const fqm02TbRes = await fetchAllPages('FQM02TB', {
      select: 'DocEntry,U_MaTB,U_TenTB,U_ItemCode,U_KSCL,U_Status,CreateDate',
      pageSize: 500,
      maxPages: 20,
      forceRefresh: false,
      allowUnfilteredFallback: true,
      warnings,
    }).catch(() => ({ rows: [] }));
    const fqm02Res = await fetchAllPages('FQM02', {
      select: 'DocEntry,U_ItemCode',
      pageSize: 500,
      maxPages: 20,
      forceRefresh: false,
      allowUnfilteredFallback: true,
      warnings,
    }).catch(() => ({ rows: [] }));
    const fqm02CdRes = await fetchAllPages('FQM02CD', {
      select: 'DocEntry,U_ItemCode',
      pageSize: 500,
      maxPages: 30,
      forceRefresh: false,
      allowUnfilteredFallback: true,
      warnings,
    }).catch(() => ({ rows: [] }));

    const mtPlanProbe = await probeScalarSelect('MT_PLAN', [
      'DocEntry',
      'Code',
      'U_Depart',
      'U_TypeOfQC',
      'U_MCode',
      'U_MDes',
      'U_StatusEquip',
      'U_PlannedDate',
    ]);
    const mtPlanRes = await fetchAllPages('MT_PLAN', {
      select: mtPlanProbe.selectStr,
      filter: mtPlanProbe.sampleKeysSet.has('U_Depart') ? "U_Depart eq 'QC'" : '',
      orderBy: mtPlanProbe.sampleKeysSet.has('DocEntry') ? 'DocEntry%20desc' : '',
      pageSize: 500,
      maxPages: 60,
      forceRefresh: false,
      allowUnfilteredFallback: true,
      warnings,
    }).catch(() => ({ rows: [] }));

    const oitmRes = await fetchAllPages('Items', {
      select: 'ItemCode,ItemName,ItemsGroupCode,U_BP,U_KHO',
      filter:
        'ItemsGroupCode eq 101 or ItemsGroupCode eq 102 or ItemsGroupCode eq 103 or ItemsGroupCode eq 106',
      pageSize: 500,
      maxPages: 60,
      forceRefresh: false,
      allowUnfilteredFallback: false,
      warnings,
    }).catch(() => ({ rows: [] }));

    const ufd1KhoMap = new Map();
    const ufdCandidates = [
      `${activeB1sPrefix}/UserFieldsMD?$filter=${encodeURIComponent("TableName eq 'OITM' and FieldID eq 16")}`,
      `${activeB1sPrefix}/UserFieldsMD?$filter=${encodeURIComponent("TableName eq 'OITM' and Name eq 'KHO'")}`,
    ];
    for (const u of ufdCandidates) {
      try {
        const uRes = await sapGet(u, { forceRefresh: false });
        if (uRes.status === 200 && Array.isArray(uRes.json?.value) && uRes.json.value.length > 0) {
          for (const field of uRes.json.value) {
            const validValues = Array.isArray(field?.ValidValuesMD) ? field.ValidValuesMD : [];
            for (const vv of validValues) {
              const val = String(vv?.Value ?? '').trim();
              if (val) ufd1KhoMap.set(val, String(vv?.Description ?? '').trim());
            }
          }
          if (ufd1KhoMap.size > 0) break;
        }
      } catch {
        // Ignore UserFieldsMD failure
      }
    }

    const data = {
      fqm02Dr: fqm02DrRes.rows || [],
      fqm02Tb: fqm02TbRes.rows || [],
      fqm02: fqm02Res.rows || [],
      fqm02Cd: fqm02CdRes.rows || [],
      mtPlan: mtPlanRes.rows || [],
      mtPlanScalarKeys: mtPlanProbe.scalarKeys || [],
      oitm: oitmRes.rows || [],
      ufd1KhoMap,
    };
    masterCache = { fetchedAt: Date.now(), data };
    return data;
  }

  async function fetchDocLinesCrossJoinOrFallback(
    entity,
    { fromDate = '', toDate = '', whsFilterExpr = '', maxPages = 60, forceRefresh = false, warnings = null } = {}
  ) {
    const dedupeByDocumentLine = (lines) => {
      const seen = new Set();
      const uniqueLines = [];
      let duplicateCount = 0;

      for (const line of lines) {
        const docEntry = String(line?.DocEntry ?? '').trim();
        const lineNum = String(line?.LineNum ?? '').trim();
        if (docEntry && lineNum) {
          const key = `${docEntry}|${lineNum}`;
          if (seen.has(key)) {
            duplicateCount += 1;
            continue;
          }
          seen.add(key);
        }
        uniqueLines.push(line);
      }

      if (duplicateCount > 0) {
        console.warn(
          `[QC Dashboard] ${entity}: bỏ qua ${duplicateCount} dòng trùng DocEntry + LineNum.`
        );
      }
      return uniqueLines;
    };

    try {
      const isV2 = /\/b1s\/v2$/i.test(activeB1sPrefix);
      const qDate = (d) => (isV2 ? d : `'${d}'`);

      const headerProbe = await probeScalarSelect(entity, [
        'DocEntry',
        'DocNum',
        'DocDate',
        'CardCode',
        'CardName',
        'Comments',
        'UserSign',
        'DocumentStatus',
        'Cancelled',
        'CancelStatus',
      ]);
      const headerFields = headerProbe.scalarKeys.length > 0
        ? headerProbe.scalarKeys.filter((k) =>
            [
              'DocEntry',
              'DocNum',
              'DocDate',
              'CardCode',
              'CardName',
              'Comments',
              'UserSign',
              'DocumentStatus',
              'Cancelled',
              'CancelStatus',
            ].includes(k)
          )
        : ['DocEntry', 'DocNum', 'DocDate', 'CardCode', 'CardName', 'Comments', 'UserSign', 'DocumentStatus', 'CancelStatus'];

      const lineFields = 'LineNum,ItemCode,ItemDescription,Quantity,WarehouseCode,LineStatus';
      const toExclusive = toDate ? shiftIsoDate(toDate, 1) : '';

      // 1) Ưu tiên Service Layer $crossjoin cho các chứng từ không bị làm tròn số lượng.
      // LƯU Ý: SAP B1 SL $crossjoin làm tròn Quantity của PurchaseDeliveryNotes/Returns về 1 chữ số có nghĩa (VD: 2.044 -> 2.000, 1.422 -> 1.000),
      // nên PurchaseDeliveryNotes và Returns bắt buộc đi thẳng qua DocumentLines để giữ số lượng chính xác.
      const skipCrossJoin = entity === 'PurchaseDeliveryNotes' || entity === 'Returns';
      if (!skipCrossJoin) {
        const cjFilterParts = [
          `${entity}/DocEntry eq ${entity}/DocumentLines/DocEntry`,
          fromDate ? `${entity}/DocDate ge ${qDate(fromDate)}` : '',
          toExclusive ? `${entity}/DocDate lt ${qDate(toExclusive)}` : '',
          whsFilterExpr ? `(${whsFilterExpr})` : '',
        ].filter(Boolean);

        const cjPath =
          `${activeB1sPrefix}/$crossjoin(${entity},${entity}/DocumentLines)` +
          `?$expand=${entity}($select=${headerFields.join(',')}),${entity}/DocumentLines($select=${lineFields})` +
          `&$filter=${encodeURIComponent(cjFilterParts.join(' and '))}`;

        const cjRows = [];
        let cjOk = true;
        let nextPath = cjPath;
        for (let page = 0; page < maxPages && nextPath; page += 1) {
          const res = await sapGet(nextPath, {
            prefer: 'odata.maxpagesize=500',
            forceRefresh,
          });
          if (res.status < 200 || res.status >= 300) {
            cjOk = false;
            console.warn(`[QC Dashboard] $crossjoin(${entity}) -> HTTP ${res.status}, fallback sang DocumentLines`);
            break;
          }
          const list = Array.isArray(res.json?.value) ? res.json.value : [];
          for (const entry of list) {
            if (!entry || typeof entry !== 'object') continue;
            const hdr = entry[entity] || {};
            const line = entry[`${entity}/DocumentLines`] || {};
            cjRows.push({ ...hdr, ...line });
          }
          const rawNext = res.json?.['odata.nextLink'] || res.json?.['@odata.nextLink'] || '';
          nextPath = rawNext ? resolveNextLinkPath(activeB1sPrefix, rawNext) : '';
        }
        if (cjOk) return dedupeByDocumentLine(cjRows);
      }

      // 2) Truy vấn chuẩn OData kèm DocumentLines (giữ chặt khoảng ngày DocDate và độ chính xác Quantity)
      const docFilterParts = [
        fromDate ? `DocDate ge ${qDate(fromDate)}` : '',
        toExclusive ? `DocDate lt ${qDate(toExclusive)}` : '',
      ].filter(Boolean);

      const docRes = await fetchAllPages(entity, {
        select: [...headerFields, 'DocumentLines'].join(','),
        filter: docFilterParts.join(' and '),
        allowUnfilteredFallback: false,
        pageSize: 100,
        maxPages: entity === 'PurchaseDeliveryNotes' ? Math.max(maxPages, 120) : maxPages,
        forceRefresh,
        warnings,
      });
      const flatLines = [];
      for (const doc of docRes.rows) {
        const lines = Array.isArray(doc.DocumentLines) ? doc.DocumentLines : [];
        for (const line of lines) {
          flatLines.push({
            DocEntry: doc.DocEntry,
            DocNum: doc.DocNum,
            DocDate: doc.DocDate,
            CardCode: doc.CardCode,
            CardName: doc.CardName,
            Comments: doc.Comments,
            UserSign: doc.UserSign,
            DocumentStatus: doc.DocumentStatus,
            DocStatus: doc.DocStatus,
            Cancelled: doc.Cancelled,
            CancelStatus: doc.CancelStatus,
            LineNum: line.LineNum,
            ItemCode: line.ItemCode,
            ItemDescription: line.ItemDescription || line.Dscription,
            Quantity: line.Quantity,
            WarehouseCode: line.WarehouseCode,
            LineStatus: line.LineStatus,
          });
        }
      }
      return dedupeByDocumentLine(flatLines);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[QC Dashboard] fetchDocLines(${entity}) lỗi: ${msg}`);
      if (Array.isArray(warnings)) warnings.push(`${entity}: ${msg}`);
      return [];
    }
  }

  async function fetchFqm0301CombinedOrders({ forceRefresh = false, fromDate = '', toDate = '' } = {}) {
    await ensureSession();
    const startedAt = Date.now();
    const lookbackDays = initialCfg.lookbackDays || 365;
    const minAllowedFrom = lookbackDays > 0 ? getLookbackIsoDate(lookbackDays) : '';
    const todayIso = getLookbackIsoDate(0);

    let effFrom = fromDate && /^\d{4}-\d{2}-\d{2}$/.test(fromDate) ? fromDate : minAllowedFrom || getLookbackIsoDate(365);
    if (minAllowedFrom && effFrom < minAllowedFrom) effFrom = minAllowedFrom;
    const effTo = toDate && /^\d{4}-\d{2}-\d{2}$/.test(toDate) ? toDate : todayIso;
    const effToExclusive = shiftIsoDate(effTo, 1) || effTo;

    const isV2 = /\/b1s\/v2$/i.test(activeB1sPrefix);
    const qDate = (d) => (isV2 ? d : `'${d}'`);
    const warnings = [];

    // Thực thi TUẦN TỰ từng bảng trên 1 phiên SAP duy nhất (tránh burst kết nối SAP B1)
    const tMaster = Date.now();
    const master = await fetchFqm0301MasterTables({ forceRefresh: false, warnings });
    const masterMs = Date.now() - tMaster;

    const tFqm03 = Date.now();
    const fqm03Probe = await probeScalarSelect('FQM03', [
      'Code',
      'Name',
      'DocEntry',
      'CreateDate',
      'UpdateDate',
      'U_LoKiemTra',
      'U_LoaiKiemTra',
      'U_TrangThai',
      'U_ItemCode',
      'U_ItemName',
      'U_MaThietBi',
      'U_TenThietBi',
      'U_MaLenhSX',
      'U_MCongDoan',
      'U_SPO',
      'U_PlannedDate',
      'U_CardCode',
      'U_KhoNhap',
      'U_MaMe',
      'U_SLKeHoach',
    ]);
    const fqm03From = shiftIsoDate(effFrom, -35);
    const fqm03ToExclusive = shiftIsoDate(effTo, 36);
    const fqm03FilterParts = [
      fqm03From && fqm03Probe.sampleKeysSet.has('CreateDate') ? `CreateDate ge ${qDate(fqm03From)}` : '',
      fqm03ToExclusive && fqm03Probe.sampleKeysSet.has('CreateDate') ? `CreateDate lt ${qDate(fqm03ToExclusive)}` : '',
    ].filter(Boolean);
    const fqm03Res = await fetchAllPages('FQM03', {
      select: fqm03Probe.selectStr,
      filter: fqm03FilterParts.join(' and '),
      orderBy: fqm03Probe.sampleKeysSet.has('DocEntry') ? 'DocEntry%20desc' : '',
      pageSize: 500,
      maxPages: Math.max(initialCfg.maxPages || 60, 60),
      forceRefresh,
      allowUnfilteredFallback: true,
      warnings,
    });
    const fqm03Ms = Date.now() - tFqm03;

    const tMes = Date.now();
    const cqcFrom = startOfMonthIso(effFrom) || effFrom;
    const cqcToExclusive = startOfNextMonthIso(effTo) || effToExclusive;
    const meslsxCqcRes = await fetchAllPages('MESLSX', {
      select: 'DocEntry,U_NBLenh,U_NBProduct,U_NameProduct,U_StartDate,U_CardCode,U_TypeProduct,U_YcNhapkho',
      filter: `U_TypeProduct eq 'CQC' and U_StartDate ge ${qDate(cqcFrom)} and U_StartDate lt ${qDate(cqcToExclusive)}`,
      allowUnfilteredFallback: false,
      pageSize: 500,
      maxPages: 80,
      forceRefresh,
      warnings,
    });

    const meslsxTpRes = await fetchAllPages('MESLSX', {
      select:
        'DocEntry,U_NBLenh,U_NBProduct,U_NameProduct,U_StartDate,U_Quantity,U_CardCode,U_FinProduct,U_YcNhapkho,U_NgayNhapkho',
      filter: `U_FinProduct eq 'TP' and U_Quantity ne 0 and U_StartDate ge ${qDate(effFrom)} and U_StartDate lt ${qDate(effToExclusive)}`,
      fallbackFilter: `U_FinProduct eq 'TP' and U_StartDate ge ${qDate(effFrom)} and U_StartDate lt ${qDate(effToExclusive)}`,
      allowUnfilteredFallback: false,
      pageSize: 500,
      maxPages: 80,
      forceRefresh,
      warnings,
    });

    const meslsxCdRes = await fetchAllPages('MESLSX', {
      select:
        'DocEntry,U_NBLenh,U_NBProduct,U_NameProduct,U_StartDate,U_Quantity,U_NBCongDoan,U_NameCongDoan,U_NBBoPhan,U_CardCode,U_FinProduct,U_YcNhapkho,U_NgayNhapkho',
      filter: `U_FinProduct eq 'CD' and U_StartDate ge ${qDate(effFrom)} and U_StartDate lt ${qDate(effToExclusive)}`,
      allowUnfilteredFallback: false,
      pageSize: 500,
      maxPages: 120,
      forceRefresh,
      warnings,
    });
    const meslsxMs = Date.now() - tMes;

    const tMt = Date.now();
    const mtOrderProbe = await probeScalarSelect(
      'MT_ORDER',
      ['Code', 'DocEntry', 'U_PlanID', 'U_PlannedDate', 'U_StatusEquip', 'CreateDate'],
      { sampleLatest: true, detectDateField: 'U_PlannedDate' }
    );

    const fetchMtOrderUnfilteredCached = async () => {
      if (
        !forceRefresh &&
        Array.isArray(mtOrderFullCache.rows) &&
        Date.now() - mtOrderFullCache.fetchedAt < MASTER_CACHE_TTL_MS
      ) {
        return mtOrderFullCache.rows;
      }
      const res = await fetchAllPages('MT_ORDER', {
        select: mtOrderProbe.selectStr,
        orderBy: mtOrderProbe.sampleKeysSet.has('DocEntry') ? 'DocEntry%20desc' : '',
        allowUnfilteredFallback: true,
        pageSize: 500,
        maxPages: 60,
        forceRefresh: false,
        warnings,
      });
      mtOrderFullCache = { fetchedAt: Date.now(), rows: res.rows || [] };
      return mtOrderFullCache.rows;
    };

    const getMtOrderTotalCount = async () => {
      if (
        typeof mtOrderTotalCountCache.count === 'number' &&
        Date.now() - mtOrderTotalCountCache.fetchedAt < MASTER_CACHE_TTL_MS
      ) {
        return mtOrderTotalCountCache.count;
      }
      try {
        const countRes = await sapGet(`${activeB1sPrefix}/MT_ORDER/$count`, { forceRefresh: false });
        if (countRes.status === 200) {
          const parsed = Number.parseInt(countRes.body.toString('utf8').trim(), 10);
          if (Number.isFinite(parsed)) {
            mtOrderTotalCountCache = { fetchedAt: Date.now(), count: parsed };
            return parsed;
          }
        }
      } catch {
        // Ignore $count errors
      }
      return null;
    };

    const hasEquipCol = mtOrderProbe.sampleKeysSet.has('U_StatusEquip');
    const buildMtOrderFilterParts = (fmt) => {
      if (fmt === 'ISO') {
        return [
          `U_PlannedDate ge ${qDate(effFrom)}`,
          `U_PlannedDate lt ${qDate(effToExclusive)}`,
        ];
      }
      if (fmt === 'YYYYMMDD') {
        return [
          `U_PlannedDate ge '${effFrom.replace(/-/g, '')}'`,
          `U_PlannedDate le '${effTo.replace(/-/g, '')}'`,
        ];
      }
      if (fmt === 'YMD_SLASH') {
        return [
          `U_PlannedDate ge '${effFrom.replace(/-/g, '/')}'`,
          `U_PlannedDate le '${effTo.replace(/-/g, '/')}'`,
        ];
      }
      if (fmt === 'YMD_DOT') {
        return [
          `U_PlannedDate ge '${effFrom.replace(/-/g, '.')}'`,
          `U_PlannedDate le '${effTo.replace(/-/g, '.')}'`,
        ];
      }
      return [];
    };

    const mtOrderDateFormat = mtOrderProbe.dateFormat || 'EMPTY';
    const hasPlannedDate = mtOrderProbe.sampleKeysSet.has('U_PlannedDate');
    const primaryBaseParts = hasPlannedDate ? buildMtOrderFilterParts(mtOrderDateFormat) : [];
    let mtOrderRows = [];
    let mtOrderStrategy = 'unfiltered-cache';

    if (primaryBaseParts.length > 0) {
      const primaryFilterParts = hasEquipCol
        ? [...primaryBaseParts, `U_StatusEquip eq '1'`]
        : primaryBaseParts;
      const mtOrderRes = await fetchAllPages('MT_ORDER', {
        select: mtOrderProbe.selectStr,
        filter: primaryFilterParts.join(' and '),
        fallbackFilter: primaryBaseParts.join(' and '),
        orderBy: mtOrderProbe.sampleKeysSet.has('DocEntry') ? 'DocEntry%20desc' : '',
        allowUnfilteredFallback: false,
        pageSize: 500,
        maxPages: 60,
        forceRefresh,
        warnings,
      });
      mtOrderRows = mtOrderRes.rows || [];
      mtOrderStrategy = `filter-${mtOrderDateFormat}`;

      if (mtOrderRows.length === 0) {
        const totalCount = await getMtOrderTotalCount();
        if (totalCount === null || totalCount > 0) {
          if (mtOrderDateFormat !== 'YYYYMMDD' && hasPlannedDate) {
            const compactBaseParts = buildMtOrderFilterParts('YYYYMMDD');
            const compactFilterParts = hasEquipCol
              ? [...compactBaseParts, `U_StatusEquip eq '1'`]
              : compactBaseParts;
            const retryRes = await fetchAllPages('MT_ORDER', {
              select: mtOrderProbe.selectStr,
              filter: compactFilterParts.join(' and '),
              fallbackFilter: compactBaseParts.join(' and '),
              orderBy: mtOrderProbe.sampleKeysSet.has('DocEntry') ? 'DocEntry%20desc' : '',
              allowUnfilteredFallback: false,
              pageSize: 500,
              maxPages: 60,
              forceRefresh,
              warnings,
            });
            if (Array.isArray(retryRes.rows) && retryRes.rows.length > 0) {
              mtOrderRows = retryRes.rows;
              mtOrderStrategy = 'retry-YYYYMMDD';
            }
          }
          if (mtOrderRows.length === 0) {
            mtOrderRows = await fetchMtOrderUnfilteredCached();
            mtOrderStrategy = 'zero-row-unfiltered-fallback';
          }
        }
      }
    } else {
      mtOrderRows = await fetchMtOrderUnfilteredCached();
      mtOrderStrategy = 'unfiltered-cache';
    }
    const mtOrderMs = Date.now() - tMt;

    const tDocs = Date.now();
    const opdnLines = await fetchDocLinesCrossJoinOrFallback('PurchaseDeliveryNotes', {
      fromDate: effFrom,
      toDate: effTo,
      whsFilterExpr:
        "PurchaseDeliveryNotes/DocumentLines/WarehouseCode eq 'QC' or PurchaseDeliveryNotes/DocumentLines/WarehouseCode eq 'TG005'",
      maxPages: 60,
      forceRefresh,
      warnings,
    });

    const oignLines = await fetchDocLinesCrossJoinOrFallback('InventoryGenEntries', {
      fromDate: effFrom,
      toDate: effTo,
      whsFilterExpr: "InventoryGenEntries/DocumentLines/WarehouseCode eq 'QC'",
      maxPages: 60,
      forceRefresh,
      warnings,
    });

    const ordnLines = await fetchDocLinesCrossJoinOrFallback('Returns', {
      fromDate: effFrom,
      toDate: effTo,
      whsFilterExpr: '',
      maxPages: 10,
      forceRefresh,
      warnings,
    });
    const docsMs = Date.now() - tDocs;

    let ksclSx = [];
    if (ksclSxEndpoint !== null) {
      const probeNames = ksclSxEndpoint ? [ksclSxEndpoint] : ['KSCL_SX', 'U_KSCL_SX'];
      let foundEndpoint = null;
      for (const ep of probeNames) {
        const res = await fetchAllPages(ep, {
          filter: `NgayTao ge ${qDate(effFrom)} and NgayTao lt ${qDate(effToExclusive)}`,
          allowUnfilteredFallback: false,
          pageSize: 500,
          maxPages: 20,
          forceRefresh,
        });
        if (res.ok) {
          foundEndpoint = ep;
          ksclSx = res.rows;
          break;
        }
      }
      ksclSxEndpoint = foundEndpoint;
    }

    const { rows, stats } = buildFqm0301Dataset(
      {
        fqm03: fqm03Res.rows,
        meslsxCqc: meslsxCqcRes.rows,
        meslsxCd: meslsxCdRes.rows,
        meslsxTp: meslsxTpRes.rows,
        mtOrder: mtOrderRows,
        mtPlan: master.mtPlan,
        fqm02Dr: master.fqm02Dr,
        fqm02Tb: master.fqm02Tb,
        fqm02: master.fqm02,
        fqm02Cd: master.fqm02Cd,
        oitm: master.oitm,
        ufd1KhoMap: master.ufd1KhoMap,
        opdnLines,
        oignLines,
        ordnLines,
        ksclSx,
      },
      {
        fromDate: effFrom,
        toDate: effTo,
        dpName: initialCfg.dpName || '',
      }
    );

    const totalMs = Date.now() - startedAt;
    const engineTimings = {
      totalMs,
      range: { from: effFrom, to: effTo },
      steps: { masterMs, fqm03Ms, meslsxMs, mtOrderMs, docsMs },
      tableCounts: {
        fqm03: fqm03Res.rows.length,
        meslsxCqc: meslsxCqcRes.rows.length,
        meslsxTp: meslsxTpRes.rows.length,
        meslsxCd: meslsxCdRes.rows.length,
        mtOrder: mtOrderRows.length,
        mtPlan: master.mtPlan.length,
        fqm02Tb: master.fqm02Tb.length,
        fqm02Dr: master.fqm02Dr.length,
        fqm02: master.fqm02.length,
        fqm02Cd: master.fqm02Cd.length,
        oitm: master.oitm.length,
        ufd1KhoSize: master.ufd1KhoMap.size,
        opdnLines: opdnLines.length,
        oignLines: oignLines.length,
        ordnLines: ordnLines.length,
        ksclSx: ksclSx.length,
      },
      mtOrderKeys: mtOrderProbe.scalarKeys || [],
      mtOrderDateFormat,
      mtOrderStrategy,
      mtPlanKeys: master.mtPlanScalarKeys || [],
      warnings,
    };
    console.log(
      `[FQM0301 Engine] ${effFrom}..${effTo}: ${rows.length} rows in ${totalMs}ms (1 SAP session${
        warnings.length > 0 ? `, ${warnings.length} warnings` : ''
      })`
    );

    const detectedColumns = rows[0] ? Object.keys(rows[0]) : [];
    return {
      rows,
      rawCount: rows.length,
      totalAvailable: rows.length,
      dateCutoff: minAllowedFrom,
      loadedFrom: effFrom,
      loadedTo: effTo,
      sourceUsed: 'FQM0301 Engine (7 loại đầy đủ SAP B1)',
      detectedColumns,
      stats,
      engineTimings,
    };
  }

  async function verifyFqm0301Counts({ from = '', to = '' } = {}) {
    const safeFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(from || '')) ? String(from) : '';
    const safeTo = /^\d{4}-\d{2}-\d{2}$/.test(String(to || '')) ? String(to) : '';
    const fetched = await fetchQcOrders({
      sourceStrategy: 'auto',
      forceRefresh: false,
      from: safeFrom,
      to: safeTo,
    });
    const rows = Array.isArray(fetched?.rows) ? fetched.rows : [];

    const byType = { I: 0, P: 0, O: 0, G: 0, R: 0, PD: 0, SX: 0, OTHER: 0 };
    const byPdDetail = { SP: 0, E: 0, MSA: 0, HC: 0, OTHER: 0 };
    const byStatus = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, OTHER: 0 };
    let matchedCount = 0;
    let sp79RowCount = 0;

    for (const r of rows) {
      const d = toIsoDate(r.U_FilterDate || r.U_DocDate || r.CreateDate || r.DocDate);
      if (safeFrom && (!d || d < safeFrom)) continue;
      if (safeTo && (!d || d > safeTo)) continue;

      matchedCount += 1;
      const orderNo = String(r.U_OrderNo ?? r.Code ?? '').trim().toUpperCase();
      if (orderNo === 'SP79') sp79RowCount += 1;

      let loai = String(r.U_LoaiKiemTra || '').trim().toUpperCase();
      let detail = String(r.U_DetailType || '').trim().toUpperCase();
      if (loai === 'E' || loai === 'SP' || loai === 'MSA' || loai === 'HC') {
        if (!detail) detail = loai;
        loai = 'PD';
      }
      if (loai in byType) byType[loai] += 1;
      else byType.OTHER += 1;

      if (loai === 'PD') {
        if (detail in byPdDetail) byPdDetail[detail] += 1;
        else byPdDetail.OTHER += 1;
      }

      const st = String(r.U_TrangThai || r.U_Status || '').trim();
      const normSt = st;
      if (normSt in byStatus) byStatus[normSt] += 1;
      else byStatus.OTHER += 1;
    }

    return {
      privacyMode: 'counts-only',
      sourceUsed: fetched.sourceUsed,
      range: { from: safeFrom || fetched.dateCutoff || 'all', to: safeTo || 'today' },
      total: matchedCount,
      byType,
      byPdDetail,
      byStatus,
      sp79RowCount,
      sxFallback: Boolean(fetched.stats?.sxFallback),
      engineTimings: fetched.engineTimings || null,
      loginCount,
      sapRequestCount,
    };
  }

  async function fetchQualityNotices({ endpoint = '', forceRefresh = false } = {}) {
    const rawRequested = stripQuotes(endpoint || initialCfg.noticeUdoEndpoint || '')
      .replace(/^\/+/, '')
      .replace(/^@+/, '');
    // Nếu .env vô tình gán CHECKLIST / CHECKLIST_01 (bảng Gá kiểm) vào SAP_QC_NOTICE_UDO -> bỏ qua để tự dò đúng @GNSPL
    const requestedEndpoint = /^CHECKLIST(?:_01)?$/i.test(rawRequested) ? '' : rawRequested;
    const cacheKey = `${activeTargetUrl?.origin || ''}|${activeB1sPrefix}|${runtimeCreds.companyDb}|${requestedEndpoint || 'AUTO_GNSPL'}`;

    const cachedEntry = noticesSnapshotCache.get(cacheKey);
    if (cachedEntry) {
      const age = Date.now() - cachedEntry.cachedAt;
      if (!forceRefresh && age < initialCfg.cacheTtlMs) {
        return { ...cachedEntry.payload, cached: true, latencyMs: 0 };
      }
      if (forceRefresh && age < MANUAL_REFRESH_COOLDOWN_MS) {
        return { ...cachedEntry.payload, cached: true, latencyMs: 0 };
      }
    }

    if (inFlightNoticeFetches.has(cacheKey)) {
      return inFlightNoticeFetches.get(cacheKey);
    }

    const fetchPromise = (async () => {
      const startedAt = Date.now();
      await ensureSession();

      // Dò endpoint @GNSPL theo thứ tự ưu tiên (Read-Only, cùng 1 phiên SAP duy nhất)
      const candidates = [];
      const pushCandidate = (name) => {
        const clean = String(name || '')
          .trim()
          .replace(/^\/+/, '')
          .replace(/^@+/, '');
        if (!clean || candidates.includes(clean)) return;
        candidates.push(clean);
      };

      if (requestedEndpoint) {
        pushCandidate(requestedEndpoint);
        if (!/^U_/i.test(requestedEndpoint)) pushCandidate(`U_${requestedEndpoint}`);
      } else {
        if (resolvedNoticeEndpoint && !/^CHECKLIST(?:_01)?$/i.test(resolvedNoticeEndpoint)) {
          pushCandidate(resolvedNoticeEndpoint);
        }
        for (const known of ['GNSPL', 'U_GNSPL', 'UDO_F_GNSPL', 'UDO_GNSPL', 'F_GNSPL']) {
          pushCandidate(known);
        }
      }

      // Nếu chưa có trong danh sách biết trước, dò tự động từ UserObjectsMD (TableName eq 'GNSPL')
      let discoveredFromMeta = false;
      const attemptErrors = [];

      const tryEndpoint = async (entityName) => {
        const probe = await probeScalarSelect(entityName, []);
        const selectStr = probe.scalarKeys.length > 0 ? probe.scalarKeys.join(',') : '';
        const orderBy = probe.sampleKeysSet.has('DocEntry')
          ? 'DocEntry%20desc'
          : probe.sampleKeysSet.has('Code')
            ? 'Code%20desc'
            : '';

        const res = await fetchAllPages(entityName, {
          select: selectStr,
          orderBy,
          allowUnfilteredFallback: true,
          pageSize: 500,
          maxPages: 30,
          forceRefresh,
        });

        if (!res.ok) {
          attemptErrors.push(`${entityName}: HTTP ${res.status}`);
          return null;
        }

        const rows = Array.isArray(res.rows) ? res.rows : [];
        // Chống tuyệt đối trường hợp SAP Service Layer trả nhầm UDO khác (VD: CHECKLIST_01) cho trang Thông báo chất lượng (@GNSPL)
        if (!requestedEndpoint) {
          const sampleObj = String(rows[0]?.Object || '').trim();
          if (
            /^CHECKLIST(?:_01)?$/i.test(entityName) ||
            (sampleObj && !/GNSPL/i.test(sampleObj))
          ) {
            attemptErrors.push(`${entityName}: không phải bảng Thông báo chất lượng @GNSPL (Object=${sampleObj || entityName})`);
            return null;
          }
        }
        let totalAvailable = rows.length;
        try {
          const cRes = await sapGet(`${activeB1sPrefix}/${encodeURIComponent(entityName)}/$count`, {
            forceRefresh: false,
          });
          if (cRes.status === 200) {
            const parsed = Number.parseInt(cRes.body.toString('utf8').trim(), 10);
            if (Number.isFinite(parsed)) totalAvailable = parsed;
          }
        } catch {
          // Ignore $count failure
        }

        return {
          entityName,
          rows,
          totalAvailable,
          detectedColumns:
            probe.scalarKeys.length > 0
              ? probe.scalarKeys
              : rows[0]
                ? Object.keys(rows[0]).filter((k) => !Array.isArray(rows[0][k]))
                : [],
        };
      };

      let winner = null;
      for (let i = 0; i < candidates.length; i += 1) {
        const res = await tryEndpoint(candidates[i]);
        if (res) {
          winner = res;
          break;
        }
        if (i === candidates.length - 1 && !discoveredFromMeta && !requestedEndpoint) {
          discoveredFromMeta = true;
          try {
            const metaRes = await sapGet(
              `${activeB1sPrefix}/UserObjectsMD?$select=Code,Name,TableName&$filter=${encodeURIComponent("TableName eq 'GNSPL'")}`,
              { forceRefresh: false }
            );
            const udoList =
              metaRes.status === 200 && Array.isArray(metaRes.json?.value)
                ? metaRes.json.value
                : [];
            for (const u of udoList) {
              // SAP B1 Service Layer có thể bỏ qua $filter trên UserObjectsMD và trả toàn bộ UDO (đầu danh sách là CHECKLIST_01).
              // Bắt buộc lọc lại đúng TableName === 'GNSPL' hoặc Code chứa 'GNSPL'.
              const tbl = String(u?.TableName || '')
                .trim()
                .replace(/^@+/, '')
                .toUpperCase();
              const code = String(u?.Code || '').trim();
              if (!code) continue;
              if (tbl === 'GNSPL' || /GNSPL/i.test(code)) {
                pushCandidate(code);
              }
            }
          } catch {
            // Ignore metadata discovery error
          }
        }
      }

      if (!winner) {
        throw Object.assign(
          new Error(
            `Không đọc được bảng Thông báo chất lượng (@GNSPL) từ SAP B1 Service Layer (${attemptErrors.join(' | ') || 'không tìm thấy UDO GNSPL'}). Kiểm tra quyền đọc UDO GNSPL hoặc cấu hình SAP_QC_NOTICE_UDO.`
          ),
          { statusCode: 404, attemptErrors }
        );
      }

      if (!requestedEndpoint) {
        resolvedNoticeEndpoint = winner.entityName;
      }

      const payload = {
        rows: winner.rows,
        rawCount: winner.rows.length,
        totalAvailable: winner.totalAvailable,
        sourceUsed: `SAP B1 @GNSPL (${winner.entityName})`,
        detectedColumns: winner.detectedColumns,
        cached: false,
        latencyMs: Date.now() - startedAt,
        fetchedAt: new Date().toISOString(),
      };
      noticesSnapshotCache.set(cacheKey, { cachedAt: Date.now(), payload });
      return payload;
    })();

    inFlightNoticeFetches.set(cacheKey, fetchPromise);
    try {
      return await fetchPromise;
    } finally {
      inFlightNoticeFetches.delete(cacheKey);
    }
  }

  function extractChildCollection(doc, nameRegex) {
    if (!doc || typeof doc !== 'object') return [];
    const rows = [];
    for (const [k, v] of Object.entries(doc)) {
      if (!nameRegex.test(k) || !Array.isArray(v)) continue;
      for (const item of v) {
        if (!item || typeof item !== 'object') continue;
        const hasValue = Object.entries(item).some(([ck, cv]) => {
          if (/^(?:DocEntry|LineId|VisOrder|Object|LogInst)$/i.test(ck)) return false;
          if (cv === null || cv === undefined) return false;
          return String(cv).trim() !== '';
        });
        if (hasValue) rows.push(item);
      }
    }
    return rows;
  }

  async function loadNoticeMetadata({ forceRefresh = false } = {}) {
    const metaCacheKey = `${activeTargetUrl?.origin || ''}|${activeB1sPrefix}|${runtimeCreds.companyDb}`;
    if (
      !forceRefresh &&
      noticeMetadataCache.data &&
      noticeMetadataCache.key === metaCacheKey &&
      Date.now() - noticeMetadataCache.fetchedAt < MASTER_CACHE_TTL_MS
    ) {
      return noticeMetadataCache.data;
    }
    if (inFlightNoticeMetadata) return inFlightNoticeMetadata;

    inFlightNoticeMetadata = (async () => {
      const headerLabels = {};
      const headerValidValues = {};
      const causeColsMap = new Map();
      const attachmentColsMap = new Map();
      const departments = {};
      const qualityCatalog = {};
      const seenUdfKeys = new Set();

      const processUdfRows = (list) => {
        for (const f of list) {
          if (!f || typeof f !== 'object') continue;
          const tbl = String(f.TableName ?? '')
            .trim()
            .replace(/^@+/, '')
            .toUpperCase();
          const rawName = String(f.Name ?? '').trim();
          if (!tbl || !rawName) continue;
          const fieldKey = /^U_/i.test(rawName) ? rawName : `U_${rawName}`;
          const dedupKey = `${tbl}|${fieldKey.toUpperCase()}`;
          if (seenUdfKeys.has(dedupKey)) continue;
          seenUdfKeys.add(dedupKey);

          const desc = String(f.Description ?? '').trim() || fieldKey;
          const fieldId = Number.isFinite(Number(f.FieldID)) ? Number(f.FieldID) : 9999;
          const validValues = {};
          const vvList = Array.isArray(f.ValidValuesMD) ? f.ValidValuesMD : [];
          for (const vv of vvList) {
            const val = String(vv?.Value ?? '').trim();
            const vDesc = String(vv?.Description ?? '').trim();
            if (val && vDesc) validValues[val] = vDesc;
          }

          if (tbl === 'GNSPL') {
            headerLabels[fieldKey] = desc;
            if (Object.keys(validValues).length > 0) {
              headerValidValues[fieldKey] = validValues;
            }
          } else if (tbl === 'GNSPLROW2') {
            causeColsMap.set(fieldKey.toUpperCase(), {
              key: fieldKey,
              label: desc,
              fieldId,
              ...(Object.keys(validValues).length > 0 ? { validValues } : {}),
            });
          } else if (tbl === 'ATTFILEGNSPL') {
            attachmentColsMap.set(fieldKey.toUpperCase(), {
              key: fieldKey,
              label: desc,
              fieldId,
              ...(Object.keys(validValues).length > 0 ? { validValues } : {}),
            });
          }
        }
      };

      const targetTables = ['GNSPL', 'GNSPLROW2', 'ATTFILEGNSPL', 'GNSPLROW3'];
      let unfilteredLoaded = false;
      for (const tbl of targetTables) {
        if (unfilteredLoaded) break;
        try {
          const res = await fetchAllPages('UserFieldsMD', {
            filter: `TableName eq '@${tbl}'`,
            fallbackFilter: `TableName eq '${tbl}'`,
            allowUnfilteredFallback: true,
            pageSize: 500,
            maxPages: 3,
            forceRefresh: false,
          });
          if (res.ok && Array.isArray(res.rows)) {
            processUdfRows(res.rows);
            const hasOtherTables = res.rows.some((r) => {
              const t = String(r?.TableName ?? '')
                .trim()
                .replace(/^@+/, '')
                .toUpperCase();
              return t && t !== tbl;
            });
            if (hasOtherTables) unfilteredLoaded = true;
          }
        } catch {
          // Bỏ qua lỗi từng bảng để không làm gián đoạn popup
        }
      }

      try {
        const deptRes = await fetchAllPages('Departments', {
          select: 'Code,Name,Description',
          allowUnfilteredFallback: true,
          pageSize: 500,
          maxPages: 2,
          forceRefresh: false,
        });
        if (deptRes.ok) {
          for (const d of deptRes.rows) {
            if (!d || typeof d !== 'object') continue;
            const code = String(d.Code ?? '').trim();
            const name = String(d.Name ?? '').trim();
            const desc = String(d.Description ?? '').trim();
            const display = desc || name;
            if (code && display) departments[code] = display;
            if (name && desc && !departments[name]) departments[name] = desc;
          }
        }
      } catch {
        // Ignore Departments failure
      }

      try {
        const cuoudpRes = await fetchAllPages('CUOUDP', {
          allowUnfilteredFallback: true,
          pageSize: 500,
          maxPages: 2,
          forceRefresh: false,
        });
        if (cuoudpRes.ok) {
          for (const d of cuoudpRes.rows) {
            if (!d || typeof d !== 'object') continue;
            const code = String(d.Code ?? d.U_Code ?? '').trim();
            const name = String(d.Name ?? d.U_Name ?? d.U_Description ?? '').trim();
            if (code && name && !departments[code]) departments[code] = name;
          }
        }
      } catch {
        // Ignore CUOUDP failure
      }

      try {
        const cfqmRes = await fetchAllPages('CFQM01', {
          allowUnfilteredFallback: true,
          pageSize: 100,
          maxPages: 2,
          forceRefresh: false,
        });
        if (cfqmRes.ok) {
          const addCatalogPair = (row) => {
            if (!row || typeof row !== 'object') return;
            const codeVal = String(
              row.U_Ma ?? row.U_Code ?? row.Code ?? row.U_ID ?? ''
            ).trim();
            const nameVal = String(
              row.U_Ten ?? row.U_MoTa ?? row.U_Description ?? row.U_Name ?? row.Name ?? row.Description ?? ''
            ).trim();
            if (codeVal && nameVal && !qualityCatalog[codeVal]) {
              qualityCatalog[codeVal] = nameVal;
            }
          };
          for (const row of cfqmRes.rows) {
            addCatalogPair(row);
            for (const [k, v] of Object.entries(row || {})) {
              if (/Collection$/i.test(k) && Array.isArray(v)) {
                for (const child of v) addCatalogPair(child);
              }
            }
          }
        }
      } catch {
        // Ignore CFQM01 failure
      }

      const sortCols = (map) =>
        Array.from(map.values()).sort((a, b) => (a.fieldId ?? 9999) - (b.fieldId ?? 9999));

      const data = {
        headerLabels,
        headerValidValues,
        causeColumns: sortCols(causeColsMap),
        attachmentColumns: sortCols(attachmentColsMap),
        departments,
        qualityCatalog,
      };
      noticeMetadataCache = { fetchedAt: Date.now(), data, key: metaCacheKey };
      return data;
    })();

    try {
      return await inFlightNoticeMetadata;
    } finally {
      inFlightNoticeMetadata = null;
    }
  }

  async function fetchQualityNoticeDetail({
    docEntry = '',
    code = '',
    endpoint = '',
    forceRefresh = false,
  } = {}) {
    const rawId = String(docEntry ?? code ?? '').trim();
    if (!rawId || !/^[A-Za-z0-9_.-]{1,64}$/.test(rawId)) {
      throw Object.assign(
        new Error('Mã phiếu hoặc DocEntry Thông báo chất lượng không hợp lệ.'),
        { statusCode: 400 }
      );
    }

    const rawRequested = stripQuotes(endpoint || initialCfg.noticeUdoEndpoint || resolvedNoticeEndpoint || '')
      .replace(/^\/+/, '')
      .replace(/^@+/, '');
    const entityName =
      !rawRequested || /^CHECKLIST(?:_01)?$/i.test(rawRequested) ? 'GNSPL' : rawRequested;

    const cacheKey = `${activeTargetUrl?.origin || ''}|${activeB1sPrefix}|${runtimeCreds.companyDb}|${entityName}|${rawId}`;
    const cachedEntry = noticeDetailCache.get(cacheKey);
    if (!forceRefresh && cachedEntry && Date.now() - cachedEntry.cachedAt < initialCfg.cacheTtlMs) {
      return { ...cachedEntry.payload, cached: true, latencyMs: 0 };
    }
    if (inFlightNoticeDetailFetches.has(cacheKey)) {
      return inFlightNoticeDetailFetches.get(cacheKey);
    }

    const fetchPromise = (async () => {
      const startedAt = Date.now();
      await ensureSession();

      const keyCandidates = /^\d+$/.test(rawId)
        ? [`(${rawId})`, `('${encodeURIComponent(rawId)}')`]
        : [`('${encodeURIComponent(rawId)}')`];

      let docRes = null;
      let lastStatus = 404;
      for (const keyPart of keyCandidates) {
        const res = await sapGet(
          `${activeB1sPrefix}/${encodeURIComponent(entityName)}${keyPart}`,
          { forceRefresh }
        );
        lastStatus = res.status;
        if (res.status >= 200 && res.status < 300 && res.json && typeof res.json === 'object') {
          docRes = res.json;
          break;
        }
        if (res.status !== 400 && res.status !== 404) {
          break;
        }
      }

      if (!docRes) {
        throw Object.assign(
          new Error(`Không đọc được chi tiết phiếu #${rawId} trên ${entityName} (HTTP ${lastStatus}).`),
          { statusCode: lastStatus >= 400 ? lastStatus : 502 }
        );
      }

      const metadata = await loadNoticeMetadata({ forceRefresh: false }).catch(() => ({
        headerLabels: {},
        headerValidValues: {},
        causeColumns: [],
        attachmentColumns: [],
        departments: {},
        qualityCatalog: {},
      }));

      const causeRows = extractChildCollection(docRes, /GNSPLROW2/i);
      const attachmentRows = extractChildCollection(docRes, /ATTFILEGNSPL/i);
      const departmentRows = extractChildCollection(docRes, /GNSPLROW3/i);
      const imageAttachments = extractImageAttachments(attachmentRows);

      const payload = {
        docEntry: docRes.DocEntry ?? rawId,
        code: String(docRes.DocNum ?? docRes.Code ?? docRes.DocEntry ?? rawId),
        entityName,
        document: docRes,
        causeRows,
        attachmentRows,
        departmentRows,
        imageAttachments,
        metadata,
        cached: false,
        latencyMs: Date.now() - startedAt,
        fetchedAt: new Date().toISOString(),
      };

      noticeDetailCache.set(cacheKey, { cachedAt: Date.now(), payload });
      if (noticeDetailCache.size > 100) {
        const oldestKey = noticeDetailCache.keys().next().value;
        if (oldestKey) noticeDetailCache.delete(oldestKey);
      }
      return payload;
    })();

    inFlightNoticeDetailFetches.set(cacheKey, fetchPromise);
    try {
      return await fetchPromise;
    } finally {
      inFlightNoticeDetailFetches.delete(cacheKey);
    }
  }

  async function findPendingSources({ from = '2026-12-01', to = '2026-12-07' } = {}) {
    return verifyFqm0301Counts({ from, to });
  }

  async function fetchGrpoKgComparison({
    year = new Date().getFullYear(),
    currentOrdersRows = [],
  } = {}) {
    const targetYear = Number.parseInt(String(year), 10) || new Date().getFullYear();
    const fromDate = `${targetYear}-01-01`;
    const toDate = `${targetYear}-12-31`;
    const toExclusive = shiftIsoDate(toDate, 1);

    await ensureSession();
    const isV2 = /\/b1s\/v2$/i.test(activeB1sPrefix);
    const qDate = (d) => (isV2 ? d : `'${d}'`);

    const headerProbe = await probeScalarSelect('PurchaseDeliveryNotes', [
      'DocEntry',
      'DocNum',
      'DocDate',
      'CardCode',
      'CardName',
      'DocumentStatus',
      'Cancelled',
      'CancelStatus',
    ]);
    const headerFields =
      headerProbe.scalarKeys.length > 0
        ? headerProbe.scalarKeys.filter((k) =>
            [
              'DocEntry',
              'DocNum',
              'DocDate',
              'CardCode',
              'CardName',
              'DocumentStatus',
              'Cancelled',
              'CancelStatus',
            ].includes(k)
          )
        : ['DocEntry', 'DocNum', 'DocDate', 'CardCode', 'CardName', 'DocumentStatus', 'CancelStatus'];

    const lineProbeFields = [
      'LineNum',
      'ItemCode',
      'ItemDescription',
      'Quantity',
      'InventoryQuantity',
      'MeasureUnit',
      'UoMCode',
      'WarehouseCode',
      'LineStatus',
    ];

    const warnings = [];
    let rawLines = [];
    // Bỏ $crossjoin vì SAP B1 SL làm tròn Quantity/InventoryQuantity về 1 chữ số có nghĩa (toPrecision(1))
    const sourceUsed = 'PurchaseDeliveryNotes?$select=...,DocumentLines';
    const docFilter = `DocDate ge ${qDate(fromDate)} and DocDate lt ${qDate(toExclusive)}`;
    const docRes = await fetchAllPages('PurchaseDeliveryNotes', {
      select: [...headerFields, 'DocumentLines'].join(','),
      filter: docFilter,
      allowUnfilteredFallback: false,
      pageSize: 100,
      maxPages: 200,
      warnings,
    });
    if (!docRes.ok) {
      throw new Error(`Không thể tải PurchaseDeliveryNotes để đối chiếu (HTTP ${docRes.status})`);
    }
    const flat = [];
    for (const doc of docRes.rows) {
      const lines = Array.isArray(doc.DocumentLines) ? doc.DocumentLines : [];
      for (const line of lines) {
        flat.push({
          DocEntry: doc.DocEntry,
          DocNum: doc.DocNum,
          DocDate: doc.DocDate,
          CardCode: doc.CardCode,
          CardName: doc.CardName,
          DocumentStatus: doc.DocumentStatus,
          Cancelled: doc.Cancelled,
          CancelStatus: doc.CancelStatus,
          LineNum: line.LineNum,
          ItemCode: line.ItemCode,
          ItemDescription: line.ItemDescription || line.Dscription,
          Quantity: line.Quantity,
          InventoryQuantity: line.InventoryQuantity,
          MeasureUnit: line.MeasureUnit,
          UoMCode: line.UoMCode,
          WarehouseCode: line.WarehouseCode,
          LineStatus: line.LineStatus,
        });
      }
    }
    rawLines = flat;

    // Loại trùng theo DocEntry + LineNum và loại bỏ chứng từ đã hủy
    const seenLine = new Set();
    const activeLines = [];
    let cancelledCount = 0;
    for (const line of rawLines) {
      const cancelFlag = String(line.Cancelled ?? '').trim();
      const cancelStatus = String(line.CancelStatus ?? '').trim();
      if (
        cancelFlag === 'tYES' ||
        cancelFlag === 'Y' ||
        cancelStatus === 'csYes' ||
        cancelStatus === 'csCancellation' ||
        cancelStatus === 'Y'
      ) {
        cancelledCount += 1;
        continue;
      }
      const key = `${line.DocEntry ?? ''}|${line.LineNum ?? ''}`;
      if (key !== '|' && seenLine.has(key)) continue;
      if (key !== '|') seenLine.add(key);
      activeLines.push(line);
    }

    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const uomMap = new Map();
    const whsKgMap = new Map();
    const monthly = Array.from({ length: 12 }, (_, idx) => ({
      month: idx + 1,
      label: `T${String(idx + 1).padStart(2, '0')}`,
      grpoKgLineCount: 0,
      grpoKgQty: 0,
      grpoKgInventoryQty: 0,
      grpoKgOpenQty: 0,
      grpoKgClosedQty: 0,
      currentVt001Count: 0,
      currentVt001Qty: 0,
      diffQty: 0,
    }));

    const isOpen = (val) => {
      const s = String(val ?? '').trim().toLowerCase();
      return s === 'bost_open' || s === 'o' || s === 'open' || s === '';
    };

    const largeLines = [];
    for (const line of activeLines) {
      const docDate = toIsoDate(line.DocDate);
      const qty = Number(line.Quantity) || 0;
      const invQty = Number(line.InventoryQuantity) || qty;
      const rawUom = String(line.MeasureUnit || line.UoMCode || '').trim() || '(trống)';
      const normUom = rawUom.toUpperCase();
      const whs = String(line.WarehouseCode || '').trim() || '(trống)';

      const uAcc = uomMap.get(normUom) || { uom: rawUom, lineCount: 0, totalQty: 0 };
      uAcc.lineCount += 1;
      uAcc.totalQty += qty;
      uomMap.set(normUom, uAcc);

      if (qty >= 50000 || normUom === 'KG') {
        largeLines.push({
          docNum: line.DocNum,
          docEntry: line.DocEntry,
          docDate,
          itemCode: String(line.ItemCode || '').trim(),
          itemName: String(line.ItemDescription || '').trim(),
          warehouse: whs,
          uom: rawUom,
          quantity: qty,
          inventoryQuantity: invQty,
          lineStatus: String(line.LineStatus || line.DocumentStatus || '').trim(),
          cardName: String(line.CardName || '').trim(),
        });
      }

      if (normUom !== 'KG') continue;
      if (!docDate.startsWith(`${targetYear}-`)) continue;
      const m = Number.parseInt(docDate.slice(5, 7), 10);
      if (!Number.isFinite(m) || m < 1 || m > 12) continue;
      const b = monthly[m - 1];
      b.grpoKgLineCount += 1;
      b.grpoKgQty += qty;
      b.grpoKgInventoryQty += invQty;
      if (isOpen(line.DocumentStatus) && isOpen(line.LineStatus)) {
        b.grpoKgOpenQty += qty;
      } else {
        b.grpoKgClosedQty += qty;
      }
      whsKgMap.set(whs, (whsKgMap.get(whs) || 0) + qty);
    }

    // Tổng hợp "Tổng hiện tại" (FQM0301 loại I, kho đích VT001) từ cache hiện có
    const seenCur = new Set();
    for (const r of Array.isArray(currentOrdersRows) ? currentOrdersRows : []) {
      if (String(r?.U_LoaiKiemTra || '').trim() !== 'I') continue;
      if (String(r?.U_WhsCode2 || '').trim().toUpperCase() !== 'VT001') continue;
      const d = String(r?.U_FilterDate || r?.U_DocDate || '').trim();
      if (!d.startsWith(`${targetYear}-`)) continue;
      const m = Number.parseInt(d.slice(5, 7), 10);
      if (!Number.isFinite(m) || m < 1 || m > 12) continue;
      const key = `${r.U_OrderNo ?? ''}|${r.U_GoodsReceiptPO ?? ''}|${r.U_ItemCode ?? ''}|${r.U_Quantity ?? ''}|${d}`;
      if (seenCur.has(key)) continue;
      seenCur.add(key);
      const b = monthly[m - 1];
      b.currentVt001Count += 1;
      b.currentVt001Qty += Number(r.U_Quantity) || 0;
    }

    let totalGrpoKgQty = 0;
    let totalGrpoKgInvQty = 0;
    let totalGrpoKgOpenQty = 0;
    let totalGrpoKgClosedQty = 0;
    let totalGrpoKgLines = 0;
    let totalCurQty = 0;
    let totalCurCount = 0;
    for (const b of monthly) {
      b.grpoKgQty = round2(b.grpoKgQty);
      b.grpoKgInventoryQty = round2(b.grpoKgInventoryQty);
      b.grpoKgOpenQty = round2(b.grpoKgOpenQty);
      b.grpoKgClosedQty = round2(b.grpoKgClosedQty);
      b.currentVt001Qty = round2(b.currentVt001Qty);
      b.diffQty = round2(b.grpoKgQty - b.currentVt001Qty);
      totalGrpoKgQty += b.grpoKgQty;
      totalGrpoKgInvQty += b.grpoKgInventoryQty;
      totalGrpoKgOpenQty += b.grpoKgOpenQty;
      totalGrpoKgClosedQty += b.grpoKgClosedQty;
      totalGrpoKgLines += b.grpoKgLineCount;
      totalCurQty += b.currentVt001Qty;
      totalCurCount += b.currentVt001Count;
    }

    largeLines.sort((a, b) => b.quantity - a.quantity);
    const uomSummary = Array.from(uomMap.values())
      .map((u) => ({ uom: u.uom, lineCount: u.lineCount, totalQty: round2(u.totalQty) }))
      .sort((a, b) => b.lineCount - a.lineCount);
    const grpoKgByWarehouse = Array.from(whsKgMap.entries())
      .map(([warehouse, totalQty]) => ({ warehouse, totalQty: round2(totalQty) }))
      .sort((a, b) => b.totalQty - a.totalQty);

    return {
      year: targetYear,
      sourceUsed,
      totalActiveGrpoLines: activeLines.length,
      cancelledLinesSkipped: cancelledCount,
      totals: {
        grpoKgLineCount: totalGrpoKgLines,
        grpoKgQty: round2(totalGrpoKgQty),
        grpoKgInventoryQty: round2(totalGrpoKgInvQty),
        grpoKgOpenQty: round2(totalGrpoKgOpenQty),
        grpoKgClosedQty: round2(totalGrpoKgClosedQty),
        currentVt001Count: totalCurCount,
        currentVt001Qty: round2(totalCurQty),
        diffQty: round2(totalGrpoKgQty - totalCurQty),
      },
      monthly,
      grpoKgByWarehouse,
      uomSummary,
      topLargeLines: largeLines.slice(0, 10),
      warnings,
      checkedAt: new Date().toISOString(),
    };
  }

  async function fetchGrpoMaterialReceipts({
    year = new Date().getFullYear(),
    forceRefresh = false,
  } = {}) {
    const targetYear = Number.parseInt(String(year), 10) || new Date().getFullYear();
    const fromDate = `${targetYear}-01-01`;
    const toDate = `${targetYear}-12-31`;
    const toExclusive = shiftIsoDate(toDate, 1);

    await ensureSession();
    const warnings = [];
    const master = await fetchFqm0301MasterTables({ forceRefresh: false, warnings }).catch(() => null);
    const itemTargetWhsMap = new Map();
    if (master?.oitm) {
      const ufdMap = master.ufd1KhoMap instanceof Map ? master.ufd1KhoMap : new Map();
      for (const item of master.oitm) {
        const code = String(item?.ItemCode || '').trim();
        if (!code) continue;
        const rawKho = String(item?.U_KHO || '').trim();
        const resolved = ufdMap.get(rawKho) || rawKho;
        if (resolved) itemTargetWhsMap.set(code, String(resolved).trim());
      }
    }

    const isV2 = /\/b1s\/v2$/i.test(activeB1sPrefix);
    const qDate = (d) => (isV2 ? d : `'${d}'`);

    const headerProbe = await probeScalarSelect('PurchaseDeliveryNotes', [
      'DocEntry',
      'DocNum',
      'DocDate',
      'CardCode',
      'CardName',
      'DocumentStatus',
      'Cancelled',
      'CancelStatus',
    ]);
    const headerFields =
      headerProbe.scalarKeys.length > 0
        ? headerProbe.scalarKeys.filter((k) =>
            [
              'DocEntry',
              'DocNum',
              'DocDate',
              'CardCode',
              'CardName',
              'DocumentStatus',
              'Cancelled',
              'CancelStatus',
            ].includes(k)
          )
        : ['DocEntry', 'DocNum', 'DocDate', 'CardCode', 'CardName', 'DocumentStatus', 'CancelStatus'];

    const lineFields = [
      'LineNum',
      'ItemCode',
      'ItemDescription',
      'Quantity',
      'InventoryQuantity',
      'MeasureUnit',
      'UoMCode',
      'WarehouseCode',
      'LineStatus',
    ];

    let rawLines = [];
    // Bỏ $crossjoin vì SAP B1 SL làm tròn Quantity/InventoryQuantity về 1 chữ số có nghĩa (toPrecision(1))
    const sourceUsed = 'PurchaseDeliveryNotes?$select=...,DocumentLines';
    const docFilter = `DocDate ge ${qDate(fromDate)} and DocDate lt ${qDate(toExclusive)}`;
    const docRes = await fetchAllPages('PurchaseDeliveryNotes', {
      select: [...headerFields, 'DocumentLines'].join(','),
      filter: docFilter,
      allowUnfilteredFallback: false,
      pageSize: 100,
      maxPages: 200,
      forceRefresh,
      warnings,
    });
    if (!docRes.ok) {
      throw new Error(`Không thể tải PurchaseDeliveryNotes NVL (KG) từ SAP (HTTP ${docRes.status})`);
    }
    const flat = [];
    for (const doc of docRes.rows) {
      const lines = Array.isArray(doc.DocumentLines) ? doc.DocumentLines : [];
      for (const line of lines) {
        flat.push({
          DocEntry: doc.DocEntry,
          DocNum: doc.DocNum,
          DocDate: doc.DocDate,
          CardCode: doc.CardCode,
          CardName: doc.CardName,
          DocumentStatus: doc.DocumentStatus,
          Cancelled: doc.Cancelled,
          CancelStatus: doc.CancelStatus,
          LineNum: line.LineNum,
          ItemCode: line.ItemCode,
          ItemDescription: line.ItemDescription || line.Dscription,
          Quantity: line.Quantity,
          InventoryQuantity: line.InventoryQuantity,
          MeasureUnit: line.MeasureUnit,
          UoMCode: line.UoMCode,
          WarehouseCode: line.WarehouseCode,
          LineStatus: line.LineStatus,
        });
      }
    }
    rawLines = flat;

    const filtered = filterGrpoMaterialKgLines(rawLines, itemTargetWhsMap);
    console.log(
      `[QC Dashboard] SAP Phiếu nhập kho hàng mua NVL (${targetYear}, KG · VT001): ${filtered.itemCount} dòng (${filtered.totalQuantity.toLocaleString('vi-VN')} KG, Mở ${filtered.openCount} / Đóng ${filtered.closedCount})`
    );
    return {
      year: targetYear,
      sourceUsed,
      ...filtered,
      warnings,
      fetchedAt: new Date().toISOString(),
    };
  }

  return {
    config: initialCfg,
    getHealthStatus,
    hasCredentials,
    isSessionAlive,
    setRuntimeCredentials,
    ensureSession,
    sapGet,
    fetchQcOrders,
    fetchQualityNotices,
    fetchQualityNoticeDetail,
    discoverQcSources,
    testConnection,
    auditQcData,
    verifyFqm0301Counts,
    fetchGrpoKgComparison,
    fetchGrpoMaterialReceipts,
    findPendingSources,
    logoutCurrentSession,
    destroy,
  };
}
