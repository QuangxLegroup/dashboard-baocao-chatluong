import path from 'node:path';
import zlib from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import {
  ALLOWED_RUNTIME_ENV_KEYS,
  createSapSessionManager,
  parseDotEnvFile,
  stripNoCacheParam,
  stripQuotes,
} from './sapSessionManager.mjs';
import { createMesService } from './mesService.mjs';
import { createSapDiskCacheStore } from './serverCacheStore.mjs';
import { createDashboardSettingsStore } from './dashboardSettingsStore.mjs';
import { extractImageAttachments, readAttachmentImageBuffer } from './noticeAttachmentResolver.mjs';

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>
) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.end(JSON.stringify(body));
}

function readJsonBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (c) => {
      const buf = Buffer.from(c);
      total += buf.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch {
        reject(new Error('JSON body không hợp lệ.'));
      }
    });
    req.on('error', reject);
  });
}

function createSapDevMiddleware(env: Record<string, string>): Plugin {
  const sapManager = createSapSessionManager(env);
  const resolvedMesCachePath =
    env.MES_DISK_CACHE_PATH || path.resolve(__dirname, '.cache', 'mes-tasks-snapshot.json.gz');
  const mesEnv: Record<string, string> = {
    ...env,
    MES_DISK_CACHE_PATH: resolvedMesCachePath,
  };
  const mesService = createMesService(mesEnv);
  const sapCacheStore = createSapDiskCacheStore({
    sapManager,
    cacheDir: env.SAP_DISK_CACHE_DIR || path.dirname(resolvedMesCachePath),
    freshTtlMs: (sapManager.getHealthStatus().cacheTtlSec || 300) * 1000,
  });
  const settingsStore = createDashboardSettingsStore({
    cacheDir: env.SAP_DISK_CACHE_DIR || path.dirname(resolvedMesCachePath),
  });

  return {
    name: 'qc-sap-dev-proxy',
    configureServer(server) {
      mesService.startBackgroundSync?.();
      sapCacheStore.startBackgroundWarmup?.();
      server.httpServer?.once('close', () => {
        sapCacheStore.destroy();
        void sapManager.destroy();
        void mesService.destroy?.();
      });

      server.middlewares.use((req: IncomingMessage, res: ServerResponse, next) => {
        const reqUrl = req.url || '/';
        const urlObj = new URL(reqUrl, 'http://localhost');
        const pathname = urlObj.pathname;
        const method = (req.method || 'GET').toUpperCase();

        if (pathname === '/env-config.js') {
          const payload: Record<string, string> = {};
          for (const key of ALLOWED_RUNTIME_ENV_KEYS) {
            if (typeof env[key] === 'string' && env[key].trim() !== '') {
              payload[key] = stripQuotes(env[key]);
            }
          }
          if (!payload.VITE_SAP_COMPANY_DB && sapManager.config.companyDb) {
            payload.VITE_SAP_COMPANY_DB = sapManager.config.companyDb;
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(`window.__APP_ENV__ = ${JSON.stringify(payload)};`);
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
            readJsonBody(req)
              .then((body) => {
                const targets = settingsStore.updateTargets(body);
                sendJson(res, 200, { ok: true, targets });
              })
              .catch((err: Error & { statusCode?: number }) => {
                sendJson(res, Number(err?.statusCode) || 400, {
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                });
              });
            return;
          }
          sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET hoặc POST.' });
          return;
        }

        if (pathname === '/api/qc/verify-counts' || pathname === '/api/qc/find-201') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
            return;
          }
          const defaultFrom = pathname === '/api/qc/find-201' ? '2026-12-01' : '';
          const defaultTo = pathname === '/api/qc/find-201' ? '2026-12-07' : '';
          const from = urlObj.searchParams.get('from') ?? defaultFrom;
          const to = urlObj.searchParams.get('to') ?? defaultTo;
          sapManager
            .verifyFqm0301Counts({ from, to })
            .then((result) => sendJson(res, 200, { ok: true, ...result }))
            .catch((err: Error & { statusCode?: number }) => {
              sendJson(res, Number(err?.statusCode) || 502, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            });
          return;
        }

        if (pathname === '/api/qc/incoming-materials/grpo') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ phương thức GET (Read-Only).' });
            return;
          }
          const yearRaw = Number.parseInt(urlObj.searchParams.get('year') || '', 10);
          const year =
            Number.isFinite(yearRaw) && yearRaw >= 2000 && yearRaw <= 2100
              ? yearRaw
              : new Date().getFullYear();
          const forceRefresh = urlObj.searchParams.get('_nocache') === '1';
          sapCacheStore
            .getGrpoMaterialReceipts({ year, forceRefresh })
            .then((cachedRes) => {
              const clientEtag = String(req.headers['if-none-match'] || '').trim();
              if (!forceRefresh && clientEtag && cachedRes.etag && clientEtag === cachedRes.etag) {
                res.statusCode = 304;
                res.setHeader('ETag', cachedRes.etag);
                res.setHeader('Cache-Control', 'no-cache');
                if (cachedRes.cached || cachedRes.stale) {
                  res.setHeader('X-QC-Cache', cachedRes.stale ? 'STALE' : 'HIT');
                }
                res.end();
                return;
              }
              const plainBuf = Buffer.from(JSON.stringify({ ok: true, ...cachedRes.data }), 'utf8');
              const wantsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
              const useGzip = wantsGzip && plainBuf.length > 2048;
              const bodyBuf = useGzip ? zlib.gzipSync(plainBuf, { level: 6 }) : plainBuf;
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Cache-Control', 'no-cache');
              if (cachedRes.etag) res.setHeader('ETag', cachedRes.etag);
              if (cachedRes.cached || cachedRes.stale) {
                res.setHeader('X-QC-Cache', cachedRes.stale ? 'STALE' : 'HIT');
              }
              if (useGzip) {
                res.setHeader('Content-Encoding', 'gzip');
                res.setHeader('Vary', 'Accept-Encoding');
              }
              res.setHeader('Content-Length', String(bodyBuf.length));
              res.end(bodyBuf);
            })
            .catch((err: Error & { statusCode?: number; circuitBreakerOpen?: boolean }) => {
              sendJson(res, Number(err?.statusCode) || 502, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
                circuitBreakerOpen: Boolean(err?.circuitBreakerOpen),
              });
            });
          return;
        }

        if (pathname === '/api/qc/debug/grpo-compare') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
            return;
          }
          const yearRaw = Number.parseInt(urlObj.searchParams.get('year') || '', 10);
          const year = Number.isFinite(yearRaw) && yearRaw >= 2000 && yearRaw <= 2100 ? yearRaw : new Date().getFullYear();
          sapCacheStore
            .getQcOrders({
              sourceStrategy: 'auto',
              forceRefresh: false,
              preferCache: true,
              from: `${year}-01-01`,
              to: `${year}-12-31`,
            })
            .catch(() => null)
            .then((cachedRes) =>
              sapManager.fetchGrpoKgComparison({
                year,
                currentOrdersRows: cachedRes?.data?.rows || [],
              })
            )
            .then((result) => sendJson(res, 200, { ok: true, ...result }))
            .catch((err: Error & { statusCode?: number }) => {
              sendJson(res, Number(err?.statusCode) || 502, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            });
          return;
        }

        if (pathname === '/api/qc/audit') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
            return;
          }
          sapManager
            .auditQcData({
              sqlCode: urlObj.searchParams.get('sqlCode') ?? undefined,
              udoEndpoint: urlObj.searchParams.get('udoEndpoint') ?? undefined,
              sourceStrategy: urlObj.searchParams.get('sourceStrategy') || 'auto',
            })
            .then((report) => sendJson(res, 200, { ok: true, ...report }))
            .catch((err: Error & { statusCode?: number }) => {
              sendJson(res, Number(err?.statusCode) || 502, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            });
          return;
        }

        if (pathname === '/api/qc/debug') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
            return;
          }
          const udoParam = urlObj.searchParams.get('udo') || undefined;
          sapManager
            .fetchQcOrders({
              udoEndpoint: udoParam,
              sourceStrategy: udoParam ? 'udo' : 'auto',
              maxPages: 1,
              pageSize: 5,
              forceRefresh: true,
            })
            .then((sample) => {
              sendJson(res, 200, {
                ok: true,
                sourceUsed: sample.sourceUsed,
                rawCount: sample.rawCount,
                totalAvailable: sample.totalAvailable,
                detectedColumns: sample.detectedColumns,
                latencyMs: sample.latencyMs,
                sampleRow: sample.rows[0] || null,
              });
            })
            .catch((err: Error & { statusCode?: number; attemptErrors?: string[] }) => {
              sendJson(res, Number(err?.statusCode) || 502, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
                attemptErrors: Array.isArray(err?.attemptErrors) ? err.attemptErrors : [],
                health: sapManager.getHealthStatus(),
              });
            });
          return;
        }

        if (pathname === '/api/qc/orders') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET (Read-Only).' });
            return;
          }
          const sqlCode = urlObj.searchParams.get('sqlCode') ?? undefined;
          const udoEndpoint = urlObj.searchParams.get('udoEndpoint') ?? undefined;
          const sourceStrategy = urlObj.searchParams.get('sourceStrategy') || 'auto';
          const from = urlObj.searchParams.get('from') || '';
          const to = urlObj.searchParams.get('to') || '';
          const forceRefresh =
            urlObj.searchParams.get('_nocache') === '1' ||
            String(req.headers['x-qc-no-cache'] || '') === '1';
          const preferCache = urlObj.searchParams.get('preferCache') === '1';

          sapCacheStore
            .getQcOrders({ sqlCode, udoEndpoint, sourceStrategy, forceRefresh, preferCache, from, to })
            .then((cachedRes) => {
              const clientEtag = String(req.headers['if-none-match'] || '').trim();
              if (!forceRefresh && clientEtag && cachedRes.etag && clientEtag === cachedRes.etag) {
                res.statusCode = 304;
                res.setHeader('ETag', cachedRes.etag);
                res.setHeader('Cache-Control', 'no-cache');
                res.setHeader('X-QC-Cache', cachedRes.stale ? 'STALE' : 'HIT');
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
                }
              );
            })
            .catch((err: Error & { statusCode?: number; circuitBreakerOpen?: boolean }) => {
              sendJson(res, Number(err?.statusCode) || 502, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
                circuitBreakerOpen: Boolean(err?.circuitBreakerOpen),
              });
            });
          return;
        }

        if (pathname === '/api/qc/notices') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET (Read-Only).' });
            return;
          }
          const endpoint = urlObj.searchParams.get('endpoint') || '';
          const forceRefresh =
            urlObj.searchParams.get('_nocache') === '1' ||
            String(req.headers['x-qc-no-cache'] || '') === '1';

          sapCacheStore
            .getQualityNotices({ endpoint, forceRefresh })
            .then((cachedRes) => {
              const clientEtag = String(req.headers['if-none-match'] || '').trim();
              if (!forceRefresh && clientEtag && cachedRes.etag && clientEtag === cachedRes.etag) {
                res.statusCode = 304;
                res.setHeader('ETag', cachedRes.etag);
                res.setHeader('Cache-Control', 'no-cache');
                res.setHeader('X-QC-Cache', cachedRes.stale ? 'STALE' : 'HIT');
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
                }
              );
            })
            .catch((err: Error & { statusCode?: number; circuitBreakerOpen?: boolean }) => {
              sendJson(res, Number(err?.statusCode) || 502, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
                circuitBreakerOpen: Boolean(err?.circuitBreakerOpen),
              });
            });
          return;
        }

        if (pathname === '/api/qc/notices/detail') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET (Read-Only).' });
            return;
          }
          const docEntry = urlObj.searchParams.get('docEntry') || '';
          const code = urlObj.searchParams.get('code') || '';
          const endpoint = urlObj.searchParams.get('endpoint') || '';
          const forceRefresh =
            urlObj.searchParams.get('_nocache') === '1' ||
            String(req.headers['x-qc-no-cache'] || '') === '1';

          sapManager
            .fetchQualityNoticeDetail({ docEntry, code, endpoint, forceRefresh })
            .then((data) => sendJson(res, 200, { ok: true, ...data }))
            .catch((err: Error & { statusCode?: number; circuitBreakerOpen?: boolean }) => {
              sendJson(res, Number(err?.statusCode) || 502, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
                circuitBreakerOpen: Boolean(err?.circuitBreakerOpen),
              });
            });
          return;
        }

        if (pathname === '/api/qc/notices/attachment-image') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET (Read-Only).' });
            return;
          }
          const docEntry = urlObj.searchParams.get('docEntry') || '';
          const code = urlObj.searchParams.get('code') || '';
          const endpoint = urlObj.searchParams.get('endpoint') || '';
          const indexRaw = urlObj.searchParams.get('index') ?? '';
          const index = Number.parseInt(indexRaw, 10);
          if (!Number.isFinite(index) || index < 0 || String(index) !== indexRaw.trim()) {
            sendJson(res, 400, { ok: false, error: 'Chỉ số ảnh đính kèm không hợp lệ.' });
            return;
          }

          sapManager
            .fetchQualityNoticeDetail({ docEntry, code, endpoint, forceRefresh: false })
            .then(async (detail) => {
              const images = Array.isArray(detail.imageAttachments)
                ? detail.imageAttachments
                : extractImageAttachments(detail.attachmentRows || []);
              const target = images[index];
              if (!target) {
                throw Object.assign(
                  new Error('Không tìm thấy ảnh đính kèm ở vị trí đã chọn.'),
                  { statusCode: 404 }
                );
              }
              return readAttachmentImageBuffer(target.rawPath, env);
            })
            .then((img) => {
              res.statusCode = 200;
              res.setHeader('Content-Type', img.mimeType);
              res.setHeader('X-Content-Type-Options', 'nosniff');
              res.setHeader('Cache-Control', 'private, max-age=300');
              res.setHeader('Content-Length', String(img.buffer.length));
              res.end(img.buffer);
            })
            .catch((err: Error & { statusCode?: number; circuitBreakerOpen?: boolean }) => {
              sendJson(res, Number(err?.statusCode) || 502, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
                circuitBreakerOpen: Boolean(err?.circuitBreakerOpen),
              });
            });
          return;
        }

        if (pathname === '/api/mes/operational-tasks') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
            return;
          }
          const forceRefresh = urlObj.searchParams.get('_nocache') === '1';
          const compact = urlObj.searchParams.get('compact') === '1';
          const nonBlocking = urlObj.searchParams.get('wait') !== '1';
          mesService
            .getOperationalTasks({ forceRefresh, compact, allowStaleFallback: true, nonBlocking })
            .then((data) => {
              if (data.syncing) {
                sendJson(
                  res,
                  200,
                  { ok: true, ...data },
                  { 'Cache-Control': 'no-store', 'X-MES-Syncing': '1' }
                );
                return;
              }
              const etagModeKey = compact ? 'compact-v9' : 'full';
              const stageWasteCount = Array.isArray(data.stageWasteTasks)
                ? data.stageWasteTasks.length
                : 0;
              const stageWasteSum = Array.isArray(data.stageWasteTasks)
                ? Math.round(
                    data.stageWasteTasks.reduce(
                      (s: number, r: { wastes?: number }) => s + (Number(r?.wastes) || 0),
                      0
                    ) * 1000
                  ) / 1000
                : 0;
              const scrapItemCount = Array.isArray(data.warehouseScrapItems)
                ? data.warehouseScrapItems.length
                : 0;
              const etag = data.updatedAt
                ? `"mes-${etagModeKey}-${data.updatedAt}-${data.taskCount}-${data.totalUsedQuantity}-${stageWasteCount}-${stageWasteSum}-${scrapItemCount}"`
                : '';
              const clientEtag = String(req.headers['if-none-match'] || '').trim();
              if (etag && !forceRefresh && clientEtag === etag) {
                res.statusCode = 304;
                res.setHeader('ETag', etag);
                res.setHeader('Cache-Control', 'no-cache');
                if (data.cached || data.stale) {
                  res.setHeader('X-MES-Cache', data.stale ? 'STALE' : 'HIT');
                }
                res.end();
                return;
              }
              const plainBuf = Buffer.from(JSON.stringify({ ok: true, ...data }), 'utf8');
              const wantsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
              const useGzip = wantsGzip && plainBuf.length > 2048;
              const bodyBuf = useGzip ? zlib.gzipSync(plainBuf, { level: 6 }) : plainBuf;
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Cache-Control', 'no-cache');
              if (etag) res.setHeader('ETag', etag);
              if (data.cached || data.stale) {
                res.setHeader('X-MES-Cache', data.stale ? 'STALE' : 'HIT');
              }
              if (useGzip) {
                res.setHeader('Content-Encoding', 'gzip');
                res.setHeader('Vary', 'Accept-Encoding');
              }
              res.setHeader('Content-Length', String(bodyBuf.length));
              res.end(bodyBuf);
            })
            .catch((err: Error & { statusCode?: number }) => {
              const errMsg = err instanceof Error ? err.message : String(err);
              console.warn(`[QC Dashboard] /api/mes/operational-tasks lỗi: ${errMsg}`);
              sendJson(res, Number(err?.statusCode) || 502, {
                ok: false,
                error: errMsg,
                diagnostics: mesService.getDebugDiagnostics(),
              });
            });
          return;
        }

        if (pathname === '/api/mes/stage-wastes') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
            return;
          }
          const forceRefresh = urlObj.searchParams.get('_nocache') === '1';
          mesService
            .getStageWasteTasks({ forceRefresh, allowStaleFallback: true })
            .then((data) => {
              const etag = data.updatedAt
                ? `"mes-stage-wastes-v1-${data.updatedAt}-${data.wasteTaskCount}-${data.totalWastes}"`
                : '';
              const clientEtag = String(req.headers['if-none-match'] || '').trim();
              if (etag && !forceRefresh && clientEtag === etag) {
                res.statusCode = 304;
                res.setHeader('ETag', etag);
                res.setHeader('Cache-Control', 'no-cache');
                if (data.cached || data.stale) {
                  res.setHeader('X-MES-Cache', data.stale ? 'STALE' : 'HIT');
                }
                res.end();
                return;
              }
              const plainBuf = Buffer.from(JSON.stringify({ ok: true, ...data }), 'utf8');
              const wantsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
              const useGzip = wantsGzip && plainBuf.length > 2048;
              const bodyBuf = useGzip ? zlib.gzipSync(plainBuf, { level: 6 }) : plainBuf;
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Cache-Control', 'no-cache');
              if (etag) res.setHeader('ETag', etag);
              if (data.cached || data.stale) {
                res.setHeader('X-MES-Cache', data.stale ? 'STALE' : 'HIT');
              }
              if (useGzip) {
                res.setHeader('Content-Encoding', 'gzip');
                res.setHeader('Vary', 'Accept-Encoding');
              }
              res.setHeader('Content-Length', String(bodyBuf.length));
              res.end(bodyBuf);
            })
            .catch((err: Error & { statusCode?: number }) => {
              const errMsg = err instanceof Error ? err.message : String(err);
              console.warn(`[QC Dashboard] /api/mes/stage-wastes lỗi: ${errMsg}`);
              sendJson(res, Number(err?.statusCode) || 502, {
                ok: false,
                error: errMsg,
                diagnostics: mesService.getDebugDiagnostics(),
              });
            });
          return;
        }

        if (pathname === '/api/mes/ng-materials') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
            return;
          }
          const forceRefresh = urlObj.searchParams.get('_nocache') === '1';
          mesService
            .getNgMaterials({ forceRefresh, allowStaleFallback: true })
            .then((data) => {
              const etag = data.updatedAt
                ? `"mes-ng-materials-v1-${data.updatedAt}-${data.itemCount}-${data.totalQuantity}-${(data.warehouses || []).length}"`
                : '';
              const clientEtag = String(req.headers['if-none-match'] || '').trim();
              if (etag && !forceRefresh && clientEtag === etag) {
                res.statusCode = 304;
                res.setHeader('ETag', etag);
                res.setHeader('Cache-Control', 'no-cache');
                if (data.cached || data.stale) {
                  res.setHeader('X-MES-Cache', data.stale ? 'STALE' : 'HIT');
                }
                res.end();
                return;
              }
              const plainBuf = Buffer.from(JSON.stringify({ ok: true, ...data }), 'utf8');
              const wantsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
              const useGzip = wantsGzip && plainBuf.length > 2048;
              const bodyBuf = useGzip ? zlib.gzipSync(plainBuf, { level: 6 }) : plainBuf;
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Cache-Control', 'no-cache');
              if (etag) res.setHeader('ETag', etag);
              if (data.cached || data.stale) {
                res.setHeader('X-MES-Cache', data.stale ? 'STALE' : 'HIT');
              }
              if (useGzip) {
                res.setHeader('Content-Encoding', 'gzip');
                res.setHeader('Vary', 'Accept-Encoding');
              }
              res.setHeader('Content-Length', String(bodyBuf.length));
              res.end(bodyBuf);
            })
            .catch((err: Error & { statusCode?: number }) => {
              const errMsg = err instanceof Error ? err.message : String(err);
              console.warn(`[QC Dashboard] /api/mes/ng-materials lỗi: ${errMsg}`);
              sendJson(res, Number(err?.statusCode) || 502, {
                ok: false,
                error: errMsg,
                diagnostics: mesService.getDebugDiagnostics(),
              });
            });
          return;
        }

        if (pathname === '/api/mes/ng-components') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
            return;
          }
          const forceRefresh = urlObj.searchParams.get('_nocache') === '1';
          mesService
            .getNgComponents({ forceRefresh, allowStaleFallback: true })
            .then((data) => {
              const etag = data.updatedAt
                ? `"mes-ng-components-v1-${data.updatedAt}-${data.itemCount}-${data.totalQuantity}-${data.excludedInTechnologiesCount ?? 0}"`
                : '';
              const clientEtag = String(req.headers['if-none-match'] || '').trim();
              if (etag && !forceRefresh && clientEtag === etag) {
                res.statusCode = 304;
                res.setHeader('ETag', etag);
                res.setHeader('Cache-Control', 'no-cache');
                if (data.cached || data.stale) {
                  res.setHeader('X-MES-Cache', data.stale ? 'STALE' : 'HIT');
                }
                res.end();
                return;
              }
              const plainBuf = Buffer.from(JSON.stringify({ ok: true, ...data }), 'utf8');
              const wantsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
              const useGzip = wantsGzip && plainBuf.length > 2048;
              const bodyBuf = useGzip ? zlib.gzipSync(plainBuf, { level: 6 }) : plainBuf;
              res.statusCode = 200;
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Cache-Control', 'no-cache');
              if (etag) res.setHeader('ETag', etag);
              if (data.cached || data.stale) {
                res.setHeader('X-MES-Cache', data.stale ? 'STALE' : 'HIT');
              }
              if (useGzip) {
                res.setHeader('Content-Encoding', 'gzip');
                res.setHeader('Vary', 'Accept-Encoding');
              }
              res.setHeader('Content-Length', String(bodyBuf.length));
              res.end(bodyBuf);
            })
            .catch((err: Error & { statusCode?: number }) => {
              const errMsg = err instanceof Error ? err.message : String(err);
              console.warn(`[QC Dashboard] /api/mes/ng-components lỗi: ${errMsg}`);
              sendJson(res, Number(err?.statusCode) || 502, {
                ok: false,
                error: errMsg,
                diagnostics: mesService.getDebugDiagnostics(),
              });
            });
          return;
        }

        if (pathname === '/api/mes/debug') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
            return;
          }
          sendJson(res, 200, { ok: true, ...mesService.getDebugDiagnostics() });
          return;
        }

        if (pathname === '/api/sap/discover') {
          if (method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ GET.' });
            return;
          }
          sapManager
            .discoverQcSources()
            .then((data) => sendJson(res, 200, { ok: true, ...data }))
            .catch((err: Error & { statusCode?: number }) => {
              sendJson(res, Number(err?.statusCode) || 502, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              });
            });
          return;
        }

        if (pathname === '/api/sap/test') {
          if (method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ POST.' });
            return;
          }
          readJsonBody(req)
            .then((body) =>
              sapManager.testConnection({
                targetUrl: typeof body.targetUrl === 'string' ? body.targetUrl : undefined,
                companyDb: typeof body.companyDb === 'string' ? body.companyDb : undefined,
                username: typeof body.username === 'string' ? body.username : undefined,
                password: typeof body.password === 'string' ? body.password : undefined,
                sqlCode: typeof body.sqlCode === 'string' ? body.sqlCode : undefined,
                udoEndpoint: typeof body.udoEndpoint === 'string' ? body.udoEndpoint : undefined,
                sourceStrategy: typeof body.sourceStrategy === 'string' ? body.sourceStrategy : 'auto',
              })
            )
            .then((diag) => sendJson(res, 200, diag as unknown as Record<string, unknown>))
            .catch((err: unknown) => {
              sendJson(res, 400, {
                ok: false,
                latencyMs: 0,
                detectedColumns: [],
                steps: [],
                errorMessage: err instanceof Error ? err.message : String(err),
              });
            });
          return;
        }

        if (pathname === '/api/sap/session') {
          if (method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ POST.' });
            return;
          }
          readJsonBody(req)
            .then(async (body) => {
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
            })
            .catch((err: Error & { statusCode?: number }) => {
              sendJson(res, Number(err?.statusCode) || 401, {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
                health: sapManager.getHealthStatus(),
              });
            });
          return;
        }

        if (pathname === '/api/sap/logout') {
          if (method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'Chỉ hỗ trợ POST.' });
            return;
          }
          sapManager.logoutCurrentSession().then(() => {
            sendJson(res, 200, { ok: true, health: sapManager.getHealthStatus() });
          });
          return;
        }

        if (pathname.startsWith('/sap-api/')) {
          if (method !== 'GET') {
            sendJson(res, 405, {
              error: {
                message: {
                  value: `Read-Only Proxy: Chỉ cho phép phương thức GET (đã chặn ${method}).`,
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

          sapManager
            .sapGet(upstreamPath, {
              prefer: typeof req.headers.prefer === 'string' ? req.headers.prefer : '',
              forceRefresh,
            })
            .then((result) => {
              res.statusCode = result.status;
              res.setHeader('Content-Type', result.contentType);
              res.setHeader('Cache-Control', 'no-store');
              if (result.cached) res.setHeader('X-QC-Cache', 'HIT');
              res.end(result.body);
            })
            .catch((err: Error & { statusCode?: number }) => {
              sendJson(res, Number(err?.statusCode) || 502, {
                error: {
                  message: { value: err instanceof Error ? err.message : String(err) },
                },
              });
            });
          return;
        }

        next();
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  // Đọc trực tiếp file .env bằng parseDotEnvFile (tránh dotenv-expand của Vite làm hỏng ký tự '$' trong mật khẩu SAP)
  const viteLoaded = loadEnv(mode, process.cwd(), '');
  const rawDotEnv = parseDotEnvFile(path.resolve(process.cwd(), '.env')) as Record<string, string>;
  const env: Record<string, string> = { ...viteLoaded, ...rawDotEnv };
  const port = Number(env.PORT || env.APP_PORT || 5560) || 5560;

  return {
    plugins: [react(), tailwindcss(), createSapDevMiddleware(env)],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, 'src'),
      },
    },
    server: {
      host: '0.0.0.0',
      port,
      strictPort: false,
    },
    preview: {
      host: '0.0.0.0',
      port,
    },
  };
});
