import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_RUNTIME_ENV_KEYS,
  createSapSessionManager,
  loadDotEnv,
  stripNoCacheParam,
  stripQuotes,
} from './sapSessionManager.mjs';
import { createMesService } from './mesService.mjs';
import { createSapDiskCacheStore } from './serverCacheStore.mjs';
import { createDashboardSettingsStore } from './dashboardSettingsStore.mjs';
import { extractImageAttachments, readAttachmentImageBuffer } from './noticeAttachmentResolver.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DIST_DIR = path.resolve(__dirname, 'dist');

const STATIC_MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
};

loadDotEnv(path.resolve(__dirname, '.env'));

function acceptsGzip(req) {
  return /\bgzip\b/i.test(String(req?.headers?.['accept-encoding'] || ''));
}

function sendJson(res, status, payload, extraHeaders = {}, req = null) {
  const jsonStr = JSON.stringify(payload);
  const rawBuf = Buffer.from(jsonStr, 'utf8');
  if (req && acceptsGzip(req) && rawBuf.length > 2048) {
    const gz = zlib.gzipSync(rawBuf, { level: 6 });
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Encoding': 'gzip',
      Vary: 'Accept-Encoding',
      'Content-Length': String(gz.length),
      ...extraHeaders,
    });
    res.end(gz);
    return;
  }
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(rawBuf);
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('JSON body không hợp lệ.'));
      }
    });
    req.on('error', reject);
  });
}

export function createServerHandler(env = process.env) {
  const sapManager = createSapSessionManager(env);
  const mesService = createMesService(env);
  const sapDiskCacheDir = String(env.SAP_DISK_CACHE_DIR || '').trim();
  const sapCacheStore = createSapDiskCacheStore({
    sapManager,
    cacheDir: sapDiskCacheDir,
    freshTtlMs: (sapManager.getHealthStatus().cacheTtlSec || 300) * 1000,
  });
  const settingsCacheDir =
    sapDiskCacheDir ||
    (env.MES_DISK_CACHE_PATH ? path.dirname(String(env.MES_DISK_CACHE_PATH)) : '');
  const settingsStore = createDashboardSettingsStore({ cacheDir: settingsCacheDir });
  const mesResponseBufferCaches = {
    full: { key: '', plainBuf: null, gzipBuf: null },
    compact: { key: '', plainBuf: null, gzipBuf: null },
  };

  async function handleRequest(req, res) {
    const reqUrl = req.url || '/';
    const urlObj = new URL(reqUrl, 'http://localhost');
    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (pathname === '/env-config.js') {
      const runtimeEnv = {};
      for (const key of ALLOWED_RUNTIME_ENV_KEYS) {
        if (env[key] !== undefined && String(env[key]).trim() !== '') {
          runtimeEnv[key] = stripQuotes(env[key]);
        }
      }
      // Đồng bộ CompanyDB không mật khẩu từ biến server SAP_COMPANY_DB nếu chưa đặt VITE_SAP_COMPANY_DB
      if (!runtimeEnv.VITE_SAP_COMPANY_DB && sapManager.config.companyDb) {
        runtimeEnv.VITE_SAP_COMPANY_DB = sapManager.config.companyDb;
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(`window.__APP_ENV__ = ${JSON.stringify(runtimeEnv)};`);
      return;
    }

    if (pathname === '/api/health') {
      sendJson(res, 200, sapManager.getHealthStatus());
      return;
    }

    if (pathname === '/api/settings/targets') {
      if (method === 'GET') {
        sendJson(res, 200, { ok: true, targets: settingsStore.getTargets() });
        return;
      }
      if (method === 'POST' || method === 'PUT') {
        try {
          const body = await readJsonBody(req);
          const targets = settingsStore.updateTargets(body);
          sendJson(res, 200, { ok: true, targets });
        } catch (err) {
          sendJson(res, Number(err?.statusCode) || 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }
      sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET hoặc POST.' });
      return;
    }

    // Endpoint kiểm tra nhanh số đếm chuẩn SAP FQM0301 (chỉ đọc cache RAM, chỉ trả số lượng, ẩn tên SP/NCC)
    if (pathname === '/api/qc/verify-counts' || pathname === '/api/qc/find-201') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
        return;
      }
      try {
        const defaultFrom = pathname === '/api/qc/find-201' ? '2026-12-01' : '';
        const defaultTo = pathname === '/api/qc/find-201' ? '2026-12-07' : '';
        const from = urlObj.searchParams.get('from') ?? defaultFrom;
        const to = urlObj.searchParams.get('to') ?? defaultTo;
        const result = await sapManager.verifyFqm0301Counts({ from, to });
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        sendJson(res, Number(err?.statusCode) || 502, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // Read-Only Phiếu nhập kho hàng mua Nguyên Vật Liệu (PurchaseDeliveryNotes · ĐVT = KG · VT001)
    if (pathname === '/api/qc/incoming-materials/grpo') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ phương thức GET (Read-Only).' });
        return;
      }
      try {
        const yearRaw = Number.parseInt(urlObj.searchParams.get('year') || '', 10);
        const year =
          Number.isFinite(yearRaw) && yearRaw >= 2000 && yearRaw <= 2100
            ? yearRaw
            : new Date().getFullYear();
        const forceRefresh = urlObj.searchParams.get('_nocache') === '1';
        const cachedRes = await sapCacheStore.getGrpoMaterialReceipts({ year, forceRefresh });
        const clientEtag = String(req.headers?.['if-none-match'] || '').trim();
        if (!forceRefresh && clientEtag && cachedRes.etag && clientEtag === cachedRes.etag) {
          res.writeHead(304, {
            ...SECURITY_HEADERS,
            ETag: cachedRes.etag,
            'Cache-Control': 'no-cache',
            ...(cachedRes.cached || cachedRes.stale
              ? { 'X-QC-Cache': cachedRes.stale ? 'STALE' : 'HIT' }
              : {}),
          });
          res.end();
          return;
        }
        sendJson(
          res,
          200,
          { ok: true, ...cachedRes.data },
          {
            'Cache-Control': 'no-cache',
            ...(cachedRes.etag ? { ETag: cachedRes.etag } : {}),
            ...(cachedRes.cached || cachedRes.stale
              ? { 'X-QC-Cache': cachedRes.stale ? 'STALE' : 'HIT' }
              : {}),
          },
          req
        );
      } catch (err) {
        sendJson(res, Number(err?.statusCode) || 502, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          circuitBreakerOpen: Boolean(err?.circuitBreakerOpen),
        });
      }
      return;
    }

    // Endpoint Read-Only đối chiếu tổng hàng nhập (KG) từ Phiếu nhập kho hàng mua (PurchaseDeliveryNotes) với tổng hiện tại (VT001)
    if (pathname === '/api/qc/debug/grpo-compare') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
        return;
      }
      try {
        const yearRaw = Number.parseInt(urlObj.searchParams.get('year') || '', 10);
        const year =
          Number.isFinite(yearRaw) && yearRaw >= 2000 && yearRaw <= 2100
            ? yearRaw
            : new Date().getFullYear();
        const cachedRes = await sapCacheStore
          .getQcOrders({
            sourceStrategy: 'auto',
            forceRefresh: false,
            preferCache: true,
            from: `${year}-01-01`,
            to: `${year}-12-31`,
          })
          .catch(() => null);
        const result = await sapManager.fetchGrpoKgComparison({
          year,
          currentOrdersRows: cachedRes?.data?.rows || [],
        });
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        sendJson(res, Number(err?.statusCode) || 502, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // Endpoint kiểm tra soát thiếu dữ liệu (Read-Only, đọc từ cache RAM + /$count HH_KTDKGC)
    if (pathname === '/api/qc/audit') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
        return;
      }
      try {
        const report = await sapManager.auditQcData({
          sqlCode: urlObj.searchParams.get('sqlCode') ?? undefined,
          udoEndpoint: urlObj.searchParams.get('udoEndpoint') ?? undefined,
          sourceStrategy: urlObj.searchParams.get('sourceStrategy') || 'auto',
        });
        sendJson(res, 200, { ok: true, ...report });
      } catch (err) {
        sendJson(res, Number(err?.statusCode) || 502, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // Endpoint chẩn đoán nhanh (Read-Only, tối đa 5 dòng, hỗ trợ ?udo=FQM0301 hoặc ?udo=FQM03)
    if (pathname === '/api/qc/debug') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
        return;
      }
      try {
        const udoParam = urlObj.searchParams.get('udo') || undefined;
        const sample = await sapManager.fetchQcOrders({
          udoEndpoint: udoParam,
          sourceStrategy: udoParam ? 'udo' : 'auto',
          maxPages: 1,
          pageSize: 5,
          forceRefresh: true,
        });
        sendJson(res, 200, {
          ok: true,
          sourceUsed: sample.sourceUsed,
          rawCount: sample.rawCount,
          totalAvailable: sample.totalAvailable,
          detectedColumns: sample.detectedColumns,
          latencyMs: sample.latencyMs,
          sampleRow: sample.rows[0] || null,
        });
      } catch (err) {
        sendJson(res, Number(err?.statusCode) || 502, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          attemptErrors: Array.isArray(err?.attemptErrors) ? err.attemptErrors : [],
          health: sapManager.getHealthStatus(),
        });
      }
      return;
    }

    // Read-Only QC Orders endpoint sử dụng chung 1 phiên SAP B1 duy nhất phía server
    if (pathname === '/api/qc/orders') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ phương thức GET (Read-Only).' });
        return;
      }
      try {
        const sqlCode = urlObj.searchParams.get('sqlCode') ?? undefined;
        const udoEndpoint = urlObj.searchParams.get('udoEndpoint') ?? undefined;
        const sourceStrategy = urlObj.searchParams.get('sourceStrategy') || 'auto';
        const from = urlObj.searchParams.get('from') || '';
        const to = urlObj.searchParams.get('to') || '';
        const forceRefresh =
          urlObj.searchParams.get('_nocache') === '1' ||
          String(req.headers['x-qc-no-cache'] || '') === '1';
        const preferCache = urlObj.searchParams.get('preferCache') === '1';

        const cachedRes = await sapCacheStore.getQcOrders({
          sqlCode,
          udoEndpoint,
          sourceStrategy,
          forceRefresh,
          preferCache,
          from,
          to,
        });
        const clientEtag = String(req.headers['if-none-match'] || '').trim();
        if (!forceRefresh && clientEtag && cachedRes.etag && clientEtag === cachedRes.etag) {
          res.writeHead(304, {
            ...SECURITY_HEADERS,
            ETag: cachedRes.etag,
            'Cache-Control': 'no-cache',
            'X-QC-Cache': cachedRes.stale ? 'STALE' : 'HIT',
          });
          res.end();
          return;
        }
        sendJson(
          res,
          200,
          { ok: true, ...cachedRes.data },
          {
            ...(cachedRes.etag ? { ETag: cachedRes.etag } : {}),
            ...(cachedRes.cached || cachedRes.stale
              ? { 'X-QC-Cache': cachedRes.stale ? 'STALE' : 'HIT' }
              : {}),
          },
          req
        );
      } catch (err) {
        const status = Number(err?.statusCode) || 502;
        sendJson(res, status, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          circuitBreakerOpen: Boolean(err?.circuitBreakerOpen),
        });
      }
      return;
    }

    // Read-Only Thông báo chất lượng sản phẩm (@GNSPL) dùng chung 1 phiên SAP B1
    if (pathname === '/api/qc/notices') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ phương thức GET (Read-Only).' });
        return;
      }
      try {
        const endpoint = urlObj.searchParams.get('endpoint') || '';
        const forceRefresh =
          urlObj.searchParams.get('_nocache') === '1' ||
          String(req.headers['x-qc-no-cache'] || '') === '1';
        const cachedRes = await sapCacheStore.getQualityNotices({ endpoint, forceRefresh });
        const clientEtag = String(req.headers['if-none-match'] || '').trim();
        if (!forceRefresh && clientEtag && cachedRes.etag && clientEtag === cachedRes.etag) {
          res.writeHead(304, {
            ...SECURITY_HEADERS,
            ETag: cachedRes.etag,
            'Cache-Control': 'no-cache',
            'X-QC-Cache': cachedRes.stale ? 'STALE' : 'HIT',
          });
          res.end();
          return;
        }
        sendJson(
          res,
          200,
          { ok: true, ...cachedRes.data },
          {
            ...(cachedRes.etag ? { ETag: cachedRes.etag } : {}),
            ...(cachedRes.cached || cachedRes.stale
              ? { 'X-QC-Cache': cachedRes.stale ? 'STALE' : 'HIT' }
              : {}),
          },
          req
        );
      } catch (err) {
        const status = Number(err?.statusCode) || 502;
        sendJson(res, status, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          circuitBreakerOpen: Boolean(err?.circuitBreakerOpen),
        });
      }
      return;
    }

    // Read-Only chi tiết đầy đủ 1 phiếu Thông báo chất lượng (@GNSPL + bảng con Nguyên nhân / File đính kèm)
    if (pathname === '/api/qc/notices/detail') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ phương thức GET (Read-Only).' });
        return;
      }
      try {
        const docEntry = urlObj.searchParams.get('docEntry') || '';
        const code = urlObj.searchParams.get('code') || '';
        const endpoint = urlObj.searchParams.get('endpoint') || '';
        const forceRefresh =
          urlObj.searchParams.get('_nocache') === '1' ||
          String(req.headers['x-qc-no-cache'] || '') === '1';
        const data = await sapManager.fetchQualityNoticeDetail({
          docEntry,
          code,
          endpoint,
          forceRefresh,
        });
        sendJson(res, 200, { ok: true, ...data }, {}, req);
      } catch (err) {
        const status = Number(err?.statusCode) || 502;
        sendJson(res, status, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          circuitBreakerOpen: Boolean(err?.circuitBreakerOpen),
        });
      }
      return;
    }

    // Read-Only đọc ảnh đính kèm phiếu Thông báo chất lượng (@ATTFILEGNSPL) qua docEntry + index
    if (pathname === '/api/qc/notices/attachment-image') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ phương thức GET (Read-Only).' });
        return;
      }
      try {
        const docEntry = urlObj.searchParams.get('docEntry') || '';
        const code = urlObj.searchParams.get('code') || '';
        const endpoint = urlObj.searchParams.get('endpoint') || '';
        const indexRaw = urlObj.searchParams.get('index') ?? '';
        const index = Number.parseInt(indexRaw, 10);
        if (!Number.isFinite(index) || index < 0 || String(index) !== indexRaw.trim()) {
          sendJson(res, 400, { ok: false, error: 'Chỉ số ảnh đính kèm không hợp lệ.' });
          return;
        }
        const detail = await sapManager.fetchQualityNoticeDetail({
          docEntry,
          code,
          endpoint,
          forceRefresh: false,
        });
        const images = Array.isArray(detail.imageAttachments)
          ? detail.imageAttachments
          : extractImageAttachments(detail.attachmentRows || []);
        const target = images[index];
        if (!target) {
          sendJson(res, 404, { ok: false, error: 'Không tìm thấy ảnh đính kèm ở vị trí đã chọn.' });
          return;
        }
        const img = await readAttachmentImageBuffer(target.rawPath, env);
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': img.mimeType,
          'Cache-Control': 'private, max-age=300',
          'Content-Length': String(img.buffer.length),
        });
        res.end(img.buffer);
      } catch (err) {
        const status = Number(err?.statusCode) || 502;
        const errMsg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[QC Dashboard] Lỗi đọc ảnh đính kèm TBCL (#${urlObj.searchParams.get('code') || urlObj.searchParams.get('docEntry') || '?'}, idx=${urlObj.searchParams.get('index') ?? '?'}): ${errMsg}`
        );
        sendJson(res, status, {
          ok: false,
          error: errMsg,
          circuitBreakerOpen: Boolean(err?.circuitBreakerOpen),
        });
      }
      return;
    }

    // MES Operational tasks (đọc trực tiếp từ .env: MES_API_URL / MES_USERNAME / MES_PASSWORD)
    // Hỗ trợ ?compact=1 (gom gọn ~20 lần) + ETag / 304 Not Modified (0 bytes khi dữ liệu chưa đổi)
    if (pathname === '/api/mes/operational-tasks') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
        return;
      }
      try {
        const forceRefresh = urlObj.searchParams.get('_nocache') === '1';
        const compact = urlObj.searchParams.get('compact') === '1';
        const nonBlocking = urlObj.searchParams.get('wait') !== '1';
        const data = await mesService.getOperationalTasks({
          forceRefresh,
          compact,
          allowStaleFallback: true,
          nonBlocking,
        });
        if (data.syncing) {
          sendJson(
            res,
            200,
            { ok: true, ...data },
            { 'Cache-Control': 'no-store', 'X-MES-Syncing': '1' },
            req
          );
          return;
        }
        const modeKey = compact ? 'compact' : 'full';
        const etagModeKey = compact ? 'compact-v9' : 'full';
        const stageWasteCount = Array.isArray(data.stageWasteTasks) ? data.stageWasteTasks.length : 0;
        const stageWasteSum = Array.isArray(data.stageWasteTasks)
          ? Math.round(data.stageWasteTasks.reduce((s, r) => s + (Number(r?.wastes) || 0), 0) * 1000) / 1000
          : 0;
        const scrapItemCount = Array.isArray(data.warehouseScrapItems) ? data.warehouseScrapItems.length : 0;
        const etag = data.updatedAt
          ? `"mes-${etagModeKey}-${data.updatedAt}-${data.taskCount}-${data.totalUsedQuantity}-${stageWasteCount}-${stageWasteSum}-${scrapItemCount}"`
          : '';
        const clientEtag = String(req.headers?.['if-none-match'] || '').trim();
        if (etag && !forceRefresh && clientEtag === etag) {
          res.writeHead(304, {
            ...SECURITY_HEADERS,
            ETag: etag,
            'Cache-Control': 'no-cache',
            ...(data.cached || data.stale
              ? { 'X-MES-Cache': data.stale ? 'STALE' : 'HIT' }
              : {}),
          });
          res.end();
          return;
        }

        const cacheKey = `${data.updatedAt || ''}|${data.cached ? '1' : '0'}|${data.stale ? '1' : '0'}|${data.staleFallback ? '1' : '0'}|${data.taskCount}|${data.totalUsedQuantity}|${stageWasteCount}|${stageWasteSum}|${scrapItemCount}`;
        let slot = mesResponseBufferCaches[modeKey];
        if (slot.key !== cacheKey) {
          const plainBuf = Buffer.from(JSON.stringify({ ok: true, ...data }), 'utf8');
          const gzipBuf = plainBuf.length > 2048 ? zlib.gzipSync(plainBuf, { level: 6 }) : null;
          slot = { key: cacheKey, plainBuf, gzipBuf };
          mesResponseBufferCaches[modeKey] = slot;
        }
        const useGzip = acceptsGzip(req) && slot.gzipBuf !== null;
        const bodyBuf = useGzip ? slot.gzipBuf : slot.plainBuf;
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-cache',
          ...(etag ? { ETag: etag } : {}),
          ...(data.cached || data.stale
            ? { 'X-MES-Cache': data.stale ? 'STALE' : 'HIT' }
            : {}),
          ...(useGzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
          'Content-Length': String(bodyBuf.length),
        });
        res.end(bodyBuf);
      } catch (err) {
        sendJson(res, Number(err?.statusCode) || 502, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          diagnostics: mesService.getDebugDiagnostics(),
        });
      }
      return;
    }

    // MES Hàng lỗi công đoạn (CHỈ lọc Wastes > 0, ~115 dòng = 1 trang, cả thành phẩm & bán thành phẩm)
    if (pathname === '/api/mes/stage-wastes') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
        return;
      }
      try {
        const forceRefresh = urlObj.searchParams.get('_nocache') === '1';
        const data = await mesService.getStageWasteTasks({
          forceRefresh,
          allowStaleFallback: true,
        });
        const etag = data.updatedAt
          ? `"mes-stage-wastes-v1-${data.updatedAt}-${data.wasteTaskCount}-${data.totalWastes}"`
          : '';
        const clientEtag = String(req.headers?.['if-none-match'] || '').trim();
        if (etag && !forceRefresh && clientEtag === etag) {
          res.writeHead(304, {
            ...SECURITY_HEADERS,
            ETag: etag,
            'Cache-Control': 'no-cache',
            ...(data.cached || data.stale
              ? { 'X-MES-Cache': data.stale ? 'STALE' : 'HIT' }
              : {}),
          });
          res.end();
          return;
        }
        sendJson(
          res,
          200,
          { ok: true, ...data },
          {
            'Cache-Control': 'no-cache',
            ...(etag ? { ETag: etag } : {}),
            ...(data.cached || data.stale
              ? { 'X-MES-Cache': data.stale ? 'STALE' : 'HIT' }
              : {}),
          },
          req
        );
      } catch (err) {
        sendJson(res, Number(err?.statusCode) || 502, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          diagnostics: mesService.getDebugDiagnostics(),
        });
      }
      return;
    }

    // MES Kho NG Nguyên vật liệu (tất cả kho bắt đầu bằng NG trừ NG_NewMD, chỉ loại Material / 01component)
    if (pathname === '/api/mes/ng-materials') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
        return;
      }
      try {
        const forceRefresh = urlObj.searchParams.get('_nocache') === '1';
        const data = await mesService.getNgMaterials({
          forceRefresh,
          allowStaleFallback: true,
        });
        const etag = data.updatedAt
          ? `"mes-ng-materials-v1-${data.updatedAt}-${data.itemCount}-${data.totalQuantity}-${(data.warehouses || []).length}"`
          : '';
        const clientEtag = String(req.headers?.['if-none-match'] || '').trim();
        if (etag && !forceRefresh && clientEtag === etag) {
          res.writeHead(304, {
            ...SECURITY_HEADERS,
            ETag: etag,
            'Cache-Control': 'no-cache',
            ...(data.cached || data.stale
              ? { 'X-MES-Cache': data.stale ? 'STALE' : 'HIT' }
              : {}),
          });
          res.end();
          return;
        }
        sendJson(
          res,
          200,
          { ok: true, ...data },
          {
            'Cache-Control': 'no-cache',
            ...(etag ? { ETag: etag } : {}),
            ...(data.cached || data.stale
              ? { 'X-MES-Cache': data.stale ? 'STALE' : 'HIT' }
              : {}),
          },
          req
        );
      } catch (err) {
        sendJson(res, Number(err?.statusCode) || 502, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          diagnostics: mesService.getDebugDiagnostics(),
        });
      }
      return;
    }

    // MES Kho NG_VT Linh kiện (kho NG_VT, loại Intermediate / 02intermediate, không có trong bảng Technologies)
    if (pathname === '/api/mes/ng-components') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
        return;
      }
      try {
        const forceRefresh = urlObj.searchParams.get('_nocache') === '1';
        const data = await mesService.getNgComponents({
          forceRefresh,
          allowStaleFallback: true,
        });
        const etag = data.updatedAt
          ? `"mes-ng-components-v1-${data.updatedAt}-${data.itemCount}-${data.totalQuantity}-${data.excludedInTechnologiesCount ?? 0}"`
          : '';
        const clientEtag = String(req.headers?.['if-none-match'] || '').trim();
        if (etag && !forceRefresh && clientEtag === etag) {
          res.writeHead(304, {
            ...SECURITY_HEADERS,
            ETag: etag,
            'Cache-Control': 'no-cache',
            ...(data.cached || data.stale
              ? { 'X-MES-Cache': data.stale ? 'STALE' : 'HIT' }
              : {}),
          });
          res.end();
          return;
        }
        sendJson(
          res,
          200,
          { ok: true, ...data },
          {
            'Cache-Control': 'no-cache',
            ...(etag ? { ETag: etag } : {}),
            ...(data.cached || data.stale
              ? { 'X-MES-Cache': data.stale ? 'STALE' : 'HIT' }
              : {}),
          },
          req
        );
      } catch (err) {
        sendJson(res, Number(err?.statusCode) || 502, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          diagnostics: mesService.getDebugDiagnostics(),
        });
      }
      return;
    }

    // Chẩn đoán kết nối MES Read-Only (chỉ trả trạng thái kỹ thuật, ẩn mật khẩu/cookie/tên sản phẩm)
    if (pathname === '/api/mes/debug') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
        return;
      }
      // Diagnostics must stay read-only and return the latest snapshot immediately.
      // Calling getOperationalTasks here can trigger a full MES refresh on an empty cache.
      sendJson(res, 200, { ok: true, ...mesService.getDebugDiagnostics() });
      return;
    }

    // Quét UDO / UserTables / SQLQueries (Read-Only, tái sử dụng phiên đang mở)
    if (pathname === '/api/sap/discover') {
      if (method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
        return;
      }
      try {
        const data = await sapManager.discoverQcSources();
        sendJson(res, 200, { ok: true, ...data });
      } catch (err) {
        const status = Number(err?.statusCode) || 502;
        sendJson(res, status, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // Kiểm tra kết nối an toàn (tái sử dụng phiên nếu đang sống, không tạo thừa phiên)
    if (pathname === '/api/sap/test') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ POST.' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const diagnostics = await sapManager.testConnection({
          targetUrl: typeof body.targetUrl === 'string' ? body.targetUrl : undefined,
          companyDb: typeof body.companyDb === 'string' ? body.companyDb : undefined,
          username: typeof body.username === 'string' ? body.username : undefined,
          password: typeof body.password === 'string' ? body.password : undefined,
          sqlCode: typeof body.sqlCode === 'string' ? body.sqlCode : undefined,
          udoEndpoint: typeof body.udoEndpoint === 'string' ? body.udoEndpoint : undefined,
          sourceStrategy: typeof body.sourceStrategy === 'string' ? body.sourceStrategy : 'auto',
        });
        sendJson(res, 200, diagnostics);
      } catch (err) {
        sendJson(res, 400, {
          ok: false,
          latencyMs: 0,
          detectedColumns: [],
          steps: [],
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // Cập nhật thông tin đăng nhập runtime trong RAM server (khi .env chưa điền user/pass)
    if (pathname === '/api/sap/session') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ POST.' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        if (body.targetUrl || body.companyDb || body.username || body.password) {
          await sapManager.setRuntimeCredentials({
            targetUrl: typeof body.targetUrl === 'string' ? body.targetUrl : undefined,
            companyDb: typeof body.companyDb === 'string' ? body.companyDb : undefined,
            username: typeof body.username === 'string' ? body.username : undefined,
            password: typeof body.password === 'string' ? body.password : undefined,
          });
        }
        const active = await sapManager.ensureSession({ bypassBreaker: true });
        sendJson(res, 200, {
          ok: true,
          version: active.version,
          sessionTimeout: active.timeoutMin,
          health: sapManager.getHealthStatus(),
        });
      } catch (err) {
        const status = Number(err?.statusCode) || 401;
        sendJson(res, status, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          health: sapManager.getHealthStatus(),
        });
      }
      return;
    }

    // Đăng xuất phiên dùng chung khi người dùng yêu cầu rõ ràng
    if (pathname === '/api/sap/logout') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ POST.' });
        return;
      }
      await sapManager.logoutCurrentSession();
      sendJson(res, 200, { ok: true, health: sapManager.getHealthStatus() });
      return;
    }

    // Read-Only Proxy /sap-api/b1s/* (chỉ GET, luôn đi qua phiên dùng chung của server)
    if (pathname.startsWith('/sap-api/')) {
      if (method !== 'GET') {
        sendJson(res, 405, {
          error: {
            message: {
              value: `Read-Only Proxy: Chỉ cho phép phương thức GET dữ liệu (đã chặn ${method}).`,
            },
          },
        });
        return;
      }

      const rawUpstreamPath = reqUrl.slice('/sap-api'.length);
      const { cleanPath: upstreamPath, hadNoCache } = stripNoCacheParam(rawUpstreamPath);
      const forceRefresh =
        hadNoCache ||
        String(req.headers['x-qc-no-cache'] || '') === '1' ||
        String(req.headers['cache-control'] || '').includes('no-cache');

      try {
        const result = await sapManager.sapGet(upstreamPath, {
          prefer: typeof req.headers.prefer === 'string' ? req.headers.prefer : '',
          forceRefresh,
        });
        res.writeHead(result.status, {
          ...SECURITY_HEADERS,
          'Content-Type': result.contentType,
          'Cache-Control': 'no-store',
          ...(result.cached ? { 'X-QC-Cache': 'HIT' } : {}),
        });
        res.end(result.body);
      } catch (err) {
        const status = Number(err?.statusCode) || 502;
        sendJson(res, status, {
          error: {
            message: {
              value: err instanceof Error ? err.message : String(err),
            },
          },
        });
      }
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, {
        ok: false,
        error: `Endpoint ${pathname} chưa có trên tiến trình máy chủ đang chạy. Hãy khởi động lại máy chủ sau khi cập nhật.`,
      });
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, SECURITY_HEADERS);
      res.end('Method Not Allowed');
      return;
    }

    const decodedPath = decodeURIComponent(pathname);
    const safeRel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    const candidate = path.resolve(DIST_DIR, safeRel);
    const inDist = candidate === DIST_DIR || candidate.startsWith(`${DIST_DIR}${path.sep}`);

    const targetFile =
      inDist && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
        ? candidate
        : path.join(DIST_DIR, 'index.html');

    if (!fs.existsSync(targetFile)) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Chưa build frontend. Hãy chạy: npm run build');
      return;
    }

    const ext = path.extname(targetFile).toLowerCase();
    const mime = STATIC_MIME_TYPES[ext] || 'application/octet-stream';
    const cacheControl =
      ext === '.html' ? 'no-cache, no-store, must-revalidate' : 'public, max-age=31536000, immutable';

    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': mime,
      'Cache-Control': cacheControl,
    });
    if (method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(targetFile).pipe(res);
  }

  handleRequest.sapManager = sapManager;
  handleRequest.sapCacheStore = sapCacheStore;
  handleRequest.mesService = mesService;
  handleRequest.settingsStore = settingsStore;
  return handleRequest;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const port = Number(process.env.PORT || process.env.APP_PORT || 5560) || 5560;
  const resolvedMesCachePath =
    process.env.MES_DISK_CACHE_PATH ||
    path.resolve(__dirname, '.cache', 'mes-tasks-snapshot.json.gz');
  const runtimeEnv = {
    ...process.env,
    MES_DISK_CACHE_PATH: resolvedMesCachePath,
    SAP_DISK_CACHE_DIR:
      process.env.SAP_DISK_CACHE_DIR || path.dirname(resolvedMesCachePath),
  };
  const handler = createServerHandler(runtimeEnv);
  const server = http.createServer(handler);
  const health = handler.sapManager.getHealthStatus();

  server.listen(port, '0.0.0.0', () => {
    console.log(`[QC Dashboard] Đang chạy tại http://localhost:${port}`);
    console.log(
      `[QC Dashboard] SAP B1 Service Layer: ${
        health.sapConfigured
          ? `${health.sapTargetHost} | DB: ${health.companyDb || '(chưa đặt)'} | Server Auth: ${
              health.hasServerCredentials ? 'Sẵn sàng (1 phiên dùng chung)' : 'Đăng nhập trên giao diện'
            }`
          : '(Chưa cấu hình SAP_SERVICE_LAYER_TARGET trong .env)'
      }`
    );
    // Nạp sẵn MES + SAP từ cache đĩa (~30ms) và tự động làm ấm nền 24/7 để người dùng vào là có dữ liệu ngay
    handler.mesService?.startBackgroundSync?.();
    handler.sapCacheStore?.startBackgroundWarmup?.();
  });

  // Đóng phiên SAP B1 gọn gàng khi tắt server để không giữ session thừa trên SAP
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n[QC Dashboard] Đang đóng phiên SAP B1 / MES và dừng server...');
    handler.sapCacheStore?.destroy?.();
    await handler.sapManager.destroy().catch(() => {});
    await handler.mesService?.destroy?.().catch(() => {});
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
