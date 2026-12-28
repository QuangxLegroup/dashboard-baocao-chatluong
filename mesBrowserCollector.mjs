import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_BROWSER_CANDIDATES =
  process.platform === 'win32'
    ? [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Microsoft\\Edge\\Application\\msedge.exe'),
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        ]
      : [
          '/usr/bin/microsoft-edge',
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
        ];

export function detectLocalBrowserBinary(explicitPath = '') {
  const candidates = [];
  if (explicitPath && String(explicitPath).trim()) {
    candidates.push(String(explicitPath).trim());
  }
  candidates.push(...DEFAULT_BROWSER_CANDIDATES);

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return {
          path: candidate,
          name: path.basename(candidate).replace(/\.exe$/i, '').toLowerCase(),
        };
      }
    } catch {
      // ignore inaccessible paths
    }
  }
  return null;
}

function sanitizeUrlPath(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.pathname.replace(/;jsessionid=[^/?#]*/gi, '');
  } catch {
    return String(rawUrl || '').replace(/;jsessionid=[^/?#]*/gi, '').slice(0, 120);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createCdpConnection(wsUrl, { connectTimeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== 'function') {
      reject(new Error('Runtime Node.js hiện tại không có sẵn WebSocket cho CDP.'));
      return;
    }

    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    let settled = false;
    const pending = new Map();
    const listeners = new Map();

    const connectTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error('Hết thời gian kết nối WebSocket DevTools của trình duyệt ngầm.'));
      }
    }, connectTimeoutMs);

    const rejectAllPending = (reason) => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(reason);
      }
      pending.clear();
    };

    const api = {
      send(method, params = {}, sessionId = undefined, timeoutMs = 15000) {
        return new Promise((res, rej) => {
          if (ws.readyState !== WebSocket.OPEN) {
            rej(new Error(`CDP WebSocket không còn mở khi gọi ${method}.`));
            return;
          }
          const id = nextId++;
          const timer = setTimeout(() => {
            pending.delete(id);
            rej(new Error(`CDP timeout (${timeoutMs}ms) khi gọi ${method}.`));
          }, timeoutMs);
          pending.set(id, { resolve: res, reject: rej, timer });
          const payload = { id, method, params };
          if (sessionId) payload.sessionId = sessionId;
          try {
            ws.send(JSON.stringify(payload));
          } catch (err) {
            clearTimeout(timer);
            pending.delete(id);
            rej(err);
          }
        });
      },
      on(method, fn) {
        if (!listeners.has(method)) listeners.set(method, new Set());
        listeners.get(method).add(fn);
        return () => listeners.get(method)?.delete(fn);
      },
      close() {
        rejectAllPending(new Error('CDP connection closed'));
        try {
          ws.close();
        } catch {
          // ignore
        }
      },
    };

    ws.addEventListener('open', () => {
      if (!settled) {
        settled = true;
        clearTimeout(connectTimer);
        resolve(api);
      }
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${msg.error.message || 'error'} (code ${msg.error.code ?? '?'})`));
        } else {
          entry.resolve(msg.result || {});
        }
        return;
      }
      if (msg.method) {
        const handlers = listeners.get(msg.method);
        if (handlers) {
          for (const h of handlers) {
            try {
              h(msg.params || {}, msg.sessionId || '');
            } catch {
              // keep event loop safe
            }
          }
        }
      }
    });

    ws.addEventListener('error', () => {
      if (!settled) {
        settled = true;
        clearTimeout(connectTimer);
        reject(new Error('Không kết nối được tới DevTools WebSocket của trình duyệt ngầm.'));
      }
    });

    ws.addEventListener('close', () => {
      rejectAllPending(new Error('CDP WebSocket closed'));
    });
  });
}

function launchHeadlessBrowser(browserPath, { userDataDir, strictTls = false, startupTimeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-dev-shm-usage',
      '--metrics-recording-only',
      '--mute-audio',
      '--window-size=1440,900',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
    ];
    if (!strictTls) args.push('--ignore-certificate-errors');
    if (String(process.env.MES_BROWSER_NO_SANDBOX || '').toLowerCase() === 'true') {
      args.push('--no-sandbox', '--disable-setuid-sandbox');
    }
    args.push('about:blank');

    const proc = spawn(browserPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stderrBuf = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          proc.kill();
        } catch {
          // ignore
        }
        reject(new Error(`Khởi chạy trình duyệt ngầm quá ${Math.round(startupTimeoutMs / 1000)}s.`));
      }
    }, startupTimeoutMs);

    const onChunk = (chunk) => {
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > 16000) stderrBuf = stderrBuf.slice(-16000);
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s\r\n]+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ proc, wsUrl: match[1] });
      }
    };

    proc.stderr?.on('data', onChunk);
    proc.stdout?.on('data', onChunk);

    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Không khởi chạy được trình duyệt ngầm: ${err.message}`));
      }
    });

    proc.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Trình duyệt ngầm thoát sớm (code ${code ?? 'unknown'}).`));
      }
    });
  });
}

async function terminateBrowserProcess(proc, cdp) {
  if (cdp) {
    try {
      await cdp.send('Browser.close', {}, undefined, 1500);
    } catch {
      // ignore
    }
    try {
      cdp.close();
    } catch {
      // ignore
    }
  }
  if (!proc || proc.exitCode !== null || proc.killed) return;

  await new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, 800);
    proc.once('exit', done);
  });

  if (proc.exitCode === null) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
  }

  if (process.platform === 'win32' && proc.pid && proc.exitCode === null) {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const t = setTimeout(resolve, 1500);
      killer.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      killer.once('error', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

function safeRemoveDir(dirPath) {
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
  } catch {
    // ignore transient Windows file lock
  }
}

function findCompletedDownloadFile(downloadDir) {
  try {
    const files = fs.readdirSync(downloadDir);
    for (const name of files) {
      if (name.endsWith('.crdownload') || name.endsWith('.tmp') || name.endsWith('.part')) continue;
      const fullPath = path.join(downloadDir, name);
      const stat = fs.statSync(fullPath);
      if (stat.isFile() && stat.size > 0) {
        return { fullPath, name, size: stat.size };
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Thu thập dữ liệu Operational tasks từ Qcadoo MES bằng trình duyệt Edge/Chrome chạy ngầm (CDP).
 * - Tái sử dụng cookie JSESSIONID hiện có (1 phiên duy nhất, không tạo vòng lặp đăng nhập).
 * - Chỉ chạy trên máy nội bộ, không lưu dữ liệu nghiệp vụ vào chẩn đoán.
 */
export async function collectQcadooMesViaBrowser({
  targetUrl,
  username = '',
  password = '',
  cookieJar = new Map(),
  extraCookie = '',
  strictTls = false,
  browserPath = '',
  desiredFilter = 'All',
  columnFilter = null,
  parseDelimitedText,
  parseHtmlTableWithRemaining,
  normalizeMesTasks,
  extractArrayFromMesJson,
  findQcadooGridInJson,
  decodeResponseBuffer,
  fetchWithRedirects,
  onRegisterActiveProcess,
  timeoutMs = 50000,
} = {}) {
  const startedAt = Date.now();
  const browser = detectLocalBrowserBinary(browserPath);
  const diagnostics = {
    browserFound: Boolean(browser),
    browserName: browser?.name || '',
    usedBrowserFallback: false,
    strategyUsed: 'none',
    navigatedPaths: [],
    usedMainShell: false,
    browserLoginUsed: false,
    exportTriggered: false,
    exportMethod: 'none',
    exportRedirectPath: '',
    selectedFilter: '',
    filterSwitched: false,
    filterXhrCaptured: false,
    columnFilterApplied: false,
    columnFilterXhrCaptured: false,
    manualInitTriggered: false,
    availableFilters: [],
    downloadedFileCount: 0,
    domTableRowCount: 0,
    exportDiagnostics: null,
    xhrSummary: [],
    elapsedMs: 0,
    error: '',
  };

  if (!browser) {
    diagnostics.error = 'Không tìm thấy trình duyệt Microsoft Edge hoặc Google Chrome trên máy chạy server.';
    return { ok: false, diagnostics };
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(targetUrl);
  } catch {
    diagnostics.error = 'URL MES không hợp lệ.';
    return { ok: false, diagnostics };
  }

  const origin = parsedTarget.origin;
  const viewMatch = parsedTarget.pathname.match(/^\/page\/([^/]+)\/([^/.]+)\.html$/i);
  const viewName = viewMatch ? viewMatch[2] : 'operationalTasksList';

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mes-cdp-'));
  const userDataDir = path.join(tempRoot, 'profile');
  const downloadDir = path.join(tempRoot, 'downloads');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  let proc = null;
  let cdp = null;
  const deadline = startedAt + Math.max(20000, timeoutMs);
  const timeLeft = () => Math.max(500, deadline - Date.now());

  const unregister = () => {
    if (typeof onRegisterActiveProcess === 'function') onRegisterActiveProcess(null);
  };

  try {
    diagnostics.usedBrowserFallback = true;
    const launched = await launchHeadlessBrowser(browser.path, {
      userDataDir,
      strictTls,
      startupTimeoutMs: Math.min(15000, timeLeft()),
    });
    proc = launched.proc;
    if (typeof onRegisterActiveProcess === 'function') {
      onRegisterActiveProcess(() => terminateBrowserProcess(proc, cdp));
    }

    cdp = await createCdpConnection(launched.wsUrl, { connectTimeoutMs: Math.min(10000, timeLeft()) });

    // Tìm page target ban đầu
    const targetsRes = await cdp.send('Target.getTargets', {});
    let pageTarget = (targetsRes.targetInfos || []).find((t) => t.type === 'page');
    if (!pageTarget) {
      const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
      pageTarget = { targetId: created.targetId };
    }

    const attached = await cdp.send('Target.attachToTarget', {
      targetId: pageTarget.targetId,
      flatten: true,
    });
    const mainSessionId = attached.sessionId;
    const activeSessions = new Set([mainSessionId]);

    // Cho phép tải file CSV vào thư mục tạm cô lập
    try {
      await cdp.send('Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: downloadDir,
        eventsEnabled: true,
      });
    } catch {
      try {
        await cdp.send(
          'Page.setDownloadBehavior',
          { behavior: 'allow', downloadPath: downloadDir },
          mainSessionId
        );
      } catch {
        // ignore if unsupported
      }
    }

    await cdp.send('Page.enable', {}, mainSessionId);
    await cdp.send('Runtime.enable', {}, mainSessionId);
    await cdp.send('Network.enable', {}, mainSessionId);
    try {
      await cdp.send(
        'Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        mainSessionId
      );
    } catch {
      // ignore if browser version doesn't need nested autoAttach
    }

    // Tự động bật Network trên các iframe/target mới
    cdp.on('Target.attachedToTarget', async (params) => {
      const sid = params?.sessionId;
      if (!sid || activeSessions.has(sid)) return;
      activeSessions.add(sid);
      try {
        await cdp.send('Network.enable', {}, sid, 3000);
        await cdp.send('Runtime.enable', {}, sid, 3000);
      } catch {
        // ignore
      }
    });

    // Theo dõi mọi XHR / JSON / CSV download từ máy chủ MES
    const requestsById = new Map();
    const responsesById = new Map();
    const inFlightPagePosts = new Set();
    const capturedGridResponses = [];
    const downloadStates = [];
    let exportRedirectUrl = '';
    let sawCsvFileRequest = false;
    let inlineCsvBuffer = null;
    let downloadCompleted = false;

    cdp.on('Browser.downloadProgress', (params) => {
      if (params?.state) {
        if (downloadStates.length < 10) downloadStates.push(String(params.state));
      }
      if (params?.state === 'completed') {
        downloadCompleted = true;
      }
    });

    cdp.on('Network.requestWillBeSent', (params, sessionId) => {
      const reqUrl = params?.request?.url || '';
      if (!reqUrl.startsWith(origin)) return;
      const reqId = `${sessionId}:${params.requestId}`;
      const method = String(params?.request?.method || 'GET').toUpperCase();
      const urlPath = sanitizeUrlPath(reqUrl);
      if (/\/files\/.*\.csv/i.test(urlPath) || /export_.*\.csv/i.test(urlPath)) {
        sawCsvFileRequest = true;
      }
      if (method === 'POST' && urlPath.includes(viewName) && !urlPath.includes('exportToCsv')) {
        inFlightPagePosts.add(reqId);
      }
      requestsById.set(reqId, {
        requestId: params.requestId,
        sessionId: sessionId || mainSessionId,
        url: reqUrl,
        path: urlPath,
        method,
        postData: params?.request?.postData || '',
        headers: params?.request?.headers || {},
      });
    });

    cdp.on('Network.loadingFailed', (params, sessionId) => {
      const reqId = `${sessionId}:${params.requestId}`;
      inFlightPagePosts.delete(reqId);
    });

    cdp.on('Network.responseReceived', (params, sessionId) => {
      const resUrl = params?.response?.url || '';
      if (!resUrl.startsWith(origin)) return;
      const reqId = `${sessionId}:${params.requestId}`;
      const status = Number(params?.response?.status || 0);
      const mimeType = String(params?.response?.mimeType || '').toLowerCase();
      const ct = String(
        params?.response?.headers?.['content-type'] ||
          params?.response?.headers?.['Content-Type'] ||
          mimeType
      ).toLowerCase();
      responsesById.set(reqId, {
        requestId: params.requestId,
        sessionId: sessionId || mainSessionId,
        url: resUrl,
        path: sanitizeUrlPath(resUrl),
        status,
        contentType: ct.split(';')[0].trim(),
        mimeType,
      });
    });

    cdp.on('Network.loadingFinished', async (params, sessionId) => {
      const reqId = `${sessionId}:${params.requestId}`;
      inFlightPagePosts.delete(reqId);
      const meta = responsesById.get(reqId);
      const reqMeta = requestsById.get(reqId);
      if (!meta) return;

      const isInteresting =
        meta.contentType.includes('json') ||
        meta.contentType.includes('csv') ||
        meta.contentType.includes('text/plain') ||
        meta.path.includes('exportToCsv') ||
        meta.path.includes(viewName) ||
        /\/files\/.*\.csv/i.test(meta.path);

      if (!isInteresting) return;

      let bodyText = '';
      let bodyBuf = null;
      try {
        const bodyRes = await cdp.send(
          'Network.getResponseBody',
          { requestId: meta.requestId },
          meta.sessionId,
          5000
        );
        if (bodyRes?.body) {
          bodyBuf = bodyRes.base64Encoded
            ? Buffer.from(bodyRes.body, 'base64')
            : Buffer.from(bodyRes.body, 'utf8');
          bodyText = decodeResponseBuffer ? decodeResponseBuffer(bodyBuf) : bodyBuf.toString('utf8');
        }
      } catch {
        // Khi response là file attachment download, Chrome sẽ tự ghi ra downloadDir và không lưu body trong Network cache
      }

      let hasEntities = false;
      let totalEntities = 0;

      if (bodyText) {
        const trimmed = bodyText.trim();
        // 1) Kiểm tra JSON redirect CSV (/exportToCsv/... trả { redirect: { url: "/files/...csv?clean" } })
        if (meta.contentType.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            const json = JSON.parse(trimmed);
            if (json?.redirect?.url && /\.csv/i.test(String(json.redirect.url))) {
              exportRedirectUrl = new URL(String(json.redirect.url), origin).toString();
              diagnostics.exportRedirectPath = sanitizeUrlPath(exportRedirectUrl);
            }
            const gridHit = findQcadooGridInJson ? findQcadooGridInJson(json, viewName) : null;
            const rawRows =
              gridHit && gridHit.page.entities.length > 0
                ? gridHit.page.entities
                : extractArrayFromMesJson
                  ? extractArrayFromMesJson(json)
                  : [];
            if (rawRows.length > 0) {
              const norm = normalizeMesTasks(rawRows);
              if (norm.taskCount > 0) {
                hasEntities = true;
                totalEntities = gridHit?.page?.totalEntities || norm.taskCount;
                let reqEventName = '';
                try {
                  const parsedPost = reqMeta?.postData ? JSON.parse(reqMeta.postData) : null;
                  if (parsedPost?.event?.name) reqEventName = String(parsedPost.event.name);
                } catch {}
                // Lưu bản sao nhẹ của response JSON (bỏ mảng entities nặng) để giữ trạng thái component mới nhất sau khi đổi bộ lọc
                let responseStateJson = null;
                if (gridHit && json && typeof json === 'object') {
                  try {
                    responseStateJson = JSON.parse(
                      JSON.stringify(json, (k, v) => (k === 'entities' && Array.isArray(v) ? [] : v))
                    );
                  } catch {}
                }
                capturedGridResponses.push({
                  url: meta.url,
                  path: meta.path,
                  method: reqMeta?.method || 'GET',
                  reqEventName,
                  postData: reqMeta?.postData || '',
                  responseStateJson,
                  rawList: rawRows,
                  gridPage: gridHit?.page || null,
                  gridComponentPath: gridHit?.componentPath || `window.mainTab.${viewName}`,
                  taskCount: norm.taskCount,
                  totalEntities,
                });
              }
            }
          } catch {
            // ignore non-JSON
          }
        } else if (
          meta.contentType.includes('csv') ||
          /\/files\/.*\.csv/i.test(meta.path) ||
          /export_.*\.csv/i.test(meta.path)
        ) {
          if (bodyBuf && bodyBuf.length > 20) {
            inlineCsvBuffer = bodyBuf;
          }
        }
      }

      if (diagnostics.xhrSummary.length < 15) {
        let reqEv = '';
        if (reqMeta?.postData && reqMeta.postData.startsWith('{')) {
          try {
            const p = JSON.parse(reqMeta.postData);
            if (p?.event?.name) reqEv = String(p.event.name);
          } catch {}
        }
        diagnostics.xhrSummary.push({
          method: reqMeta?.method || 'GET',
          path: meta.path,
          status: meta.status,
          contentType: meta.contentType,
          ...(reqEv ? { event: reqEv } : {}),
          hasEntities,
          totalEntities,
        });
      }
    });

    // Helper đánh giá biểu thức JS trên page chính
    const evalInMain = async (expression, evalTimeoutMs = 8000) => {
      const res = await cdp.send(
        'Runtime.evaluate',
        {
          expression,
          returnByValue: true,
          awaitPromise: true,
        },
        mainSessionId,
        evalTimeoutMs
      );
      if (res?.exceptionDetails) {
        return { __evalError: res.exceptionDetails.text || 'JS evaluation error' };
      }
      return res?.result?.value;
    };

    const syncCookiesFromBrowser = async () => {
      try {
        const res = await cdp.send('Network.getCookies', { urls: [origin] }, mainSessionId, 4000);
        for (const c of res?.cookies || []) {
          if (c?.name && c?.value !== undefined) {
            cookieJar.set(c.name, String(c.value));
          }
        }
      } catch {
        // ignore
      }
    };

    // 1) Bơm cookie JSESSIONID hiện có vào Edge (tái sử dụng đúng 1 phiên đã đăng nhập!)
    const cookiesToInject = new Map(cookieJar);
    if (extraCookie) {
      for (const seg of String(extraCookie).split(';')) {
        const idx = seg.indexOf('=');
        if (idx > 0) {
          const k = seg.slice(0, idx).trim();
          const v = seg.slice(idx + 1).trim();
          if (k && !cookiesToInject.has(k)) cookiesToInject.set(k, v);
        }
      }
    }
    for (const [name, value] of cookiesToInject.entries()) {
      try {
        await cdp.send(
          'Network.setCookie',
          { name, value: String(value), url: origin, path: '/' },
          mainSessionId,
          3000
        );
      } catch {
        // ignore individual cookie failures
      }
    }

    const navigateAndWait = async (urlToLoad, waitLoadMs = 12000) => {
      diagnostics.navigatedPaths.push(sanitizeUrlPath(urlToLoad));
      let loaded = false;
      const offLoad = cdp.on('Page.loadEventFired', (_p, sid) => {
        if (!sid || sid === mainSessionId) loaded = true;
      });
      await cdp.send('Page.navigate', { url: urlToLoad }, mainSessionId, 10000);
      const waitEnd = Date.now() + Math.min(waitLoadMs, timeLeft());
      while (!loaded && Date.now() < waitEnd) {
        await sleep(150);
      }
      offLoad();
      // Đợi thêm 600ms cho script DOMContentLoaded/init của Qcadoo chạy
      await sleep(600);
    };

    // 2) Mở thẳng URL Operational tasks từ .env
    await navigateAndWait(targetUrl);

    // 3) Nếu MES chuyển hướng về trang đăng nhập (cookie cũ hết hạn) -> đăng nhập 1 lần trong Edge và đồng bộ cookie
    const loginCheck = await evalInMain(`(() => {
      const hasPass = Boolean(document.querySelector('input[type="password"]'));
      const path = String(location.pathname || '');
      return { isLogin: hasPass || /(?:^|\\/)login(?:\\.html)?$/i.test(path), path };
    })()`);

    if (loginCheck?.isLogin && username && password) {
      diagnostics.browserLoginUsed = true;
      await evalInMain(`((u, p) => {
        const form = document.querySelector('form');
        const passEl = document.querySelector('input[type="password"]');
        const userEl =
          document.querySelector('input[name="j_username"]') ||
          document.querySelector('input[type="text"], input[type="email"]');
        if (userEl) {
          userEl.value = u;
          userEl.dispatchEvent(new Event('input', { bubbles: true }));
          userEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
        if (passEl) {
          passEl.value = p;
          passEl.dispatchEvent(new Event('input', { bubbles: true }));
          passEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const submitBtn = form && form.querySelector('button[type="submit"], input[type="submit"], button');
        if (submitBtn) submitBtn.click();
        else if (form) form.submit();
        return true;
      })(${JSON.stringify(username)}, ${JSON.stringify(password)})`);

      const loginEnd = Date.now() + Math.min(10000, timeLeft());
      while (Date.now() < loginEnd) {
        await sleep(300);
        const stillLogin = await evalInMain(
          `Boolean(document.querySelector('input[type="password"]'))`
        );
        if (stillLogin === false) break;
      }
      await syncCookiesFromBrowser();
      const postLoginPath = await evalInMain(`String(location.pathname || '')`);
      if (typeof postLoginPath === 'string' && !postLoginPath.includes(viewName)) {
        await navigateAndWait(targetUrl);
      }
    }

    // 4) Kiểm tra trạng thái khởi tạo của view Operational tasks (hỗ trợ cả standalone lẫn nằm trong /main.html iframe lồng nhiều tầng)
    const inspectViewStateExpr = `((vName) => {
      const inspectWin = (w) => {
        if (!w) return null;
        let hasController = false;
        let hasGridComponent = false;
        let hasInitFn = false;
        let hasCsvButton = false;
        let tableCount = 0;
        let bodyRowCount = 0;
        try { hasInitFn = typeof w.init === 'function'; } catch {}
        try {
          const ctrl = w.controller || w.mainController;
          hasController = Boolean(ctrl);
          let comp = null;
          try {
            if (typeof w.getComponent === 'function') {
              comp =
                w.getComponent('window.mainTab.' + vName) ||
                w.getComponent('window.mainTab.operationalTasksList') ||
                w.getComponent(vName);
            }
          } catch {}
          if (!comp && ctrl && typeof ctrl.getComponent === 'function') {
            try {
              comp =
                ctrl.getComponent('window.mainTab.' + vName) ||
                ctrl.getComponent('window.mainTab.operationalTasksList') ||
                ctrl.getComponent(vName);
            } catch {}
          }
          hasGridComponent = Boolean(comp && typeof comp.performEvent === 'function');
        } catch {}
        try {
          const doc = w.document;
          if (doc) {
            tableCount = doc.querySelectorAll('table').length;
            bodyRowCount = doc.querySelectorAll('table tbody tr, table tr td').length;
            hasCsvButton = Boolean(
              doc.querySelector('img[src*="exportToCsvIcon"], [title*="CSV" i], [id*="csv" i]')
            );
          }
        } catch {}
        return { hasController, hasGridComponent, hasInitFn, hasCsvButton, tableCount, bodyRowCount };
      };

      const searchFrames = (rootWin, depth) => {
        if (!rootWin || depth > 3) return null;
        const frames = Array.from(rootWin.document?.querySelectorAll('iframe') || []);
        for (let i = 0; i < frames.length; i += 1) {
          try {
            const fw = frames[i].contentWindow;
            if (!fw) continue;
            const fPath = String(fw.location?.pathname || frames[i].src || '');
            if (fPath.includes(vName) || fw.viewName === vName) {
              const st = inspectWin(fw);
              if (st) return { mode: 'iframe', frameIndex: i, ...st };
            }
            const nested = searchFrames(fw, depth + 1);
            if (nested) return nested;
          } catch {}
        }
        return null;
      };

      const direct = inspectWin(window);
      if (direct && (direct.hasGridComponent || direct.hasCsvButton || direct.bodyRowCount > 4)) {
        return { mode: 'direct', ...direct };
      }
      const frameHit = searchFrames(window, 0);
      if (frameHit) return frameHit;
      return { mode: 'direct', ...(direct || {}) };
    })(${JSON.stringify(viewName)})`;

    const waitForGridXhr = async (baseWaitMs, maxInFlightWaitMs, prevCount = 0) => {
      const start = Date.now();
      const baseEnd = start + Math.min(baseWaitMs, timeLeft());
      const maxEnd = start + Math.min(maxInFlightWaitMs, timeLeft());
      while (Date.now() < maxEnd) {
        if (capturedGridResponses.length > prevCount) {
          await sleep(300);
          return true;
        }
        if (Date.now() >= baseEnd && inFlightPagePosts.size === 0) {
          return false;
        }
        await sleep(200);
      }
      return capturedGridResponses.length > prevCount;
    };

    const waitForReady = async (maxWaitMs) => {
      const end = Date.now() + Math.min(maxWaitMs, timeLeft());
      let lastState = null;
      while (Date.now() < end) {
        if (capturedGridResponses.length > 0) {
          const completeHit = capturedGridResponses.find(
            (r) => !r.gridPage || r.gridPage.totalEntities <= r.gridPage.entities.length
          );
          if (completeHit) return { ready: true, state: lastState, completeXhr: completeHit };
        }
        lastState = await evalInMain(inspectViewStateExpr);
        if (lastState?.hasGridComponent || lastState?.hasCsvButton) {
          // Chờ ngắn 800ms xem Qcadoo có tự bắn XHR khởi tạo không; nếu có window.init mà chưa có XHR nào đang chạy thì trả về sớm để gọi window.init ngay!
          const initialWaitMs = lastState?.hasInitFn ? 800 : 3000;
          await waitForGridXhr(initialWaitMs, 8000, 0);
          const completeAfterHydrate = capturedGridResponses.find(
            (r) => !r.gridPage || r.gridPage.totalEntities <= r.gridPage.entities.length
          );
          return { ready: true, state: lastState, completeXhr: completeAfterHydrate || null };
        }
        await sleep(350);
      }
      return { ready: false, state: lastState, completeXhr: null };
    };

    let readyInfo = await waitForReady(5000);

    // Nếu mở thẳng /page/... mà chưa có bất kỳ XHR lưới nào trả về:
    // Gọi window.init(...) (Qcadoo tự tạo XHR POST /page/... chuẩn); KHÔNG truyền tham số thứ 3 'refresh' vào performEvent kẻo bị 404 /refresh/...
    if (capturedGridResponses.length === 0) {
      if (!readyInfo.ready && readyInfo.state?.hasInitFn && !readyInfo.state?.hasGridComponent) {
        diagnostics.manualInitTriggered = true;
        await evalInMain(`(() => {
          try {
            if (typeof window.init === 'function') {
              try {
                window.init(undefined, { width: 1440, height: 900 });
              } catch {
                window.init({}, { width: 1440, height: 900 });
              }
              return true;
            }
          } catch {}
          return false;
        })()`);
        readyInfo = await waitForReady(4000);
      } else if (readyInfo.state?.hasGridComponent) {
        const initCalled = await evalInMain(`((vName) => {
          const pickTargetWindow = (rootWin, depth) => {
            if (!rootWin || depth > 3) return null;
            const frames = Array.from(rootWin.document?.querySelectorAll('iframe') || []);
            for (const f of frames) {
              try {
                const fw = f.contentWindow;
                if (!fw) continue;
                const p = String(fw.location?.pathname || f.src || '');
                if (p.includes(vName) || fw.viewName === vName) return fw;
                const nested = pickTargetWindow(fw, depth + 1);
                if (nested) return nested;
              } catch {}
            }
            return null;
          };
          const w = pickTargetWindow(window, 0) || window;
          const hasFilterSelect = Array.from(w.document?.querySelectorAll('select') || []).some((sel) =>
            Array.from(sel.options || []).some((o) => /^(?:all|open|closed)$/i.test(String(o.textContent || o.value || '').trim()))
          );
          if (!hasFilterSelect && typeof w.init !== 'function') return false;
          if (typeof w.init === 'function') {
            try {
              w.init(undefined, { width: 1440, height: 900 });
              return true;
            } catch {
              try {
                w.init({}, { width: 1440, height: 900 });
                return true;
              } catch {}
            }
          }
          // Chỉ gọi performEvent('refresh', []) (KHÔNG truyền actionPrefix thứ 3) nếu trang không có window.init
          try {
            const ctrl = w.controller || w.mainController;
            const grid =
              (typeof w.getComponent === 'function' &&
                (w.getComponent('window.mainTab.' + vName) || w.getComponent('window.mainTab.operationalTasksList'))) ||
              (ctrl &&
                typeof ctrl.getComponent === 'function' &&
                (ctrl.getComponent('window.mainTab.' + vName) || ctrl.getComponent('window.mainTab.operationalTasksList')));
            if (grid && typeof grid.performEvent === 'function') {
              grid.performEvent('refresh', []);
              return true;
            }
          } catch {}
          return false;
        })(${JSON.stringify(viewName)})`);
        if (initCalled) {
          diagnostics.manualInitTriggered = true;
          await waitForGridXhr(4000, 9000, 0);
        }
      }
    }

    // Nếu mở trực tiếp /page/... vẫn không tải được dữ liệu lưới -> đi qua vỏ /main.html giống người dùng thật!
    if ((!readyInfo.ready || diagnostics.manualInitTriggered) && !readyInfo.completeXhr && capturedGridResponses.length === 0) {
      diagnostics.usedMainShell = true;
      await navigateAndWait(`${origin}/main.html`, 10000);

      // Mở Operational tasks từ menu Planning -> Operational tasks hoặc API điều hướng trong /main.html
      await evalInMain(`((vName, targetPath) => {
        try {
          // 1) Thử hàm điều hướng nội bộ của Qcadoo nếu có
          const go =
            (typeof window.goToPage === 'function' && window.goToPage) ||
            (window.QCD && typeof window.QCD.goToPage === 'function' && window.QCD.goToPage.bind(window.QCD)) ||
            (window.mainController && typeof window.mainController.goToPage === 'function' && window.mainController.goToPage.bind(window.mainController));
          if (go) {
            go(targetPath);
            return 'goToPage';
          }
          // 2) Tìm link/menu Operational tasks trong DOM /main.html
          const allEls = Array.from(document.querySelectorAll('a, li, span, div, button'));
          const findByText = (re) => allEls.find((el) => re.test((el.textContent || '').trim()) && el.children.length <= 2);
          const opTaskEl =
            allEls.find((el) => String(el.getAttribute('href') || el.getAttribute('onclick') || '').includes(vName)) ||
            findByText(/^operational\\s*tasks$/i);
          if (opTaskEl) {
            opTaskEl.click();
            return 'direct-menu-click';
          }
          // Nếu mục Planning đang đóng -> bấm mở Planning trước
          const planningEl = findByText(/^planning$/i);
          if (planningEl) {
            planningEl.click();
            setTimeout(() => {
              const afterEls = Array.from(document.querySelectorAll('a, li, span, div, button'));
              const item = afterEls.find((el) => /^operational\\s*tasks$/i.test((el.textContent || '').trim()));
              if (item) item.click();
            }, 400);
            return 'planning-then-click';
          }
        } catch {}
        return 'none';
      })(${JSON.stringify(viewName)}, ${JSON.stringify(parsedTarget.pathname)})`);

      readyInfo = await waitForReady(8000);
    }

    // Chuyển bộ lọc định sẵn trên lưới Operational tasks sang bộ lọc mong muốn (mặc định: "All" để có đủ Used quantity của cả tác vụ closed & open)
    const beforeFilterCapturedCount = capturedGridResponses.length;
    const filterInfo = await evalInMain(`((vName, targetFilter) => {
      const pickTargetWindow = (rootWin, depth) => {
        if (!rootWin || depth > 3) return null;
        const frames = Array.from(rootWin.document?.querySelectorAll('iframe') || []);
        for (const f of frames) {
          try {
            const fw = f.contentWindow;
            if (!fw) continue;
            const p = String(fw.location?.pathname || f.src || '');
            if (p.includes(vName) || fw.viewName === vName) return fw;
            const nested = pickTargetWindow(fw, depth + 1);
            if (nested) return nested;
          } catch {}
        }
        return null;
      };
      const w = pickTargetWindow(window, 0) || window;
      const selects = Array.from(w.document?.querySelectorAll('select') || []);
      const want = String(targetFilter || 'All').trim().toLowerCase();
      const matchesWant = (s) => String(s || '').trim().toLowerCase() === want;
      for (const sel of selects) {
        const opts = Array.from(sel.options || []).map((o) => ({
          value: String(o.value || ''),
          text: String(o.textContent || '').trim(),
        }));
        const looksLikeTaskFilter = opts.some(
          (o) => /^(?:all|open|closed)$/i.test(o.text) || /^(?:all|open|closed)$/i.test(o.value)
        );
        if (!looksLikeTaskFilter) continue;

        const targetIdx = opts.findIndex((o) => matchesWant(o.text) || matchesWant(o.value));
        const targetOpt = targetIdx >= 0 ? opts[targetIdx] : null;
        const currentText = String(sel.options?.[sel.selectedIndex]?.textContent || '').trim();
        const currentVal = String(sel.value || '');
        let changed = false;
        if (targetOpt && !matchesWant(currentText) && !matchesWant(currentVal)) {
          sel.selectedIndex = targetIdx;
          sel.value = targetOpt.value;
          sel.dispatchEvent(new Event('input', { bubbles: true }));
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          changed = true;
        }
        return {
          selectedFilter: changed && targetOpt ? targetOpt.text : currentText || currentVal,
          availableFilters: opts.map((o) => o.text || o.value).slice(0, 12),
          changed,
        };
      }
      return { selectedFilter: '', availableFilters: [], changed: false };
    })(${JSON.stringify(viewName)}, ${JSON.stringify(desiredFilter)})`);

    let activeGridResponses = capturedGridResponses;
    if (filterInfo && typeof filterInfo === 'object') {
      diagnostics.selectedFilter = String(filterInfo.selectedFilter || '');
      diagnostics.filterSwitched = Boolean(filterInfo.changed);
      diagnostics.availableFilters = Array.isArray(filterInfo.availableFilters)
        ? filterInfo.availableFilters
        : [];
      if (filterInfo.changed) {
        // Chờ lưới MES nạp xong XHR phản hồi của bộ lọc mới ("All") để không dùng nhầm XHR cũ của "open"
        let jqueryFallbackSent = false;
        let gridRefreshFallbackSent = false;
        const filterWaitStart = Date.now();
        const filterWaitDeadline = filterWaitStart + Math.min(12000, timeLeft());
        while (Date.now() < filterWaitDeadline) {
          if (capturedGridResponses.length > beforeFilterCapturedCount) {
            await sleep(450);
            break;
          }
          // Nếu native change event sau 1.5s chưa kích hoạt XHR (VD: jQuery plugin riêng của Qcadoo), thử trigger qua jQuery 1 lần
          if (!jqueryFallbackSent && inFlightPagePosts.size === 0 && Date.now() - filterWaitStart >= 1500) {
            jqueryFallbackSent = true;
            await evalInMain(`((vName) => {
              const pickTargetWindow = (rootWin, depth) => {
                if (!rootWin || depth > 3) return null;
                const frames = Array.from(rootWin.document?.querySelectorAll('iframe') || []);
                for (const f of frames) {
                  try {
                    const fw = f.contentWindow;
                    if (!fw) continue;
                    const p = String(fw.location?.pathname || f.src || '');
                    if (p.includes(vName) || fw.viewName === vName) return fw;
                    const nested = pickTargetWindow(fw, depth + 1);
                    if (nested) return nested;
                  } catch {}
                }
                return null;
              };
              const w = pickTargetWindow(window, 0) || window;
              const selects = Array.from(w.document?.querySelectorAll('select') || []);
              for (const sel of selects) {
                const opts = Array.from(sel.options || []).map((o) => String(o.textContent || o.value || '').trim());
                if (!opts.some((t) => /^(?:all|open|closed)$/i.test(t))) continue;
                try {
                  if (w.jQuery) w.jQuery(sel).trigger('change');
                } catch {}
                break;
              }
            })(${JSON.stringify(viewName)})`);
          }
          // Nếu sau 3.5s vẫn chưa có XHR mới -> gọi trực tiếp refresh trên GridComponent
          if (!gridRefreshFallbackSent && inFlightPagePosts.size === 0 && Date.now() - filterWaitStart >= 3500) {
            gridRefreshFallbackSent = true;
            await evalInMain(`((vName) => {
              const pickTargetWindow = (rootWin, depth) => {
                if (!rootWin || depth > 3) return null;
                const frames = Array.from(rootWin.document?.querySelectorAll('iframe') || []);
                for (const f of frames) {
                  try {
                    const fw = f.contentWindow;
                    if (!fw) continue;
                    const p = String(fw.location?.pathname || f.src || '');
                    if (p.includes(vName) || fw.viewName === vName) return fw;
                    const nested = pickTargetWindow(fw, depth + 1);
                    if (nested) return nested;
                  } catch {}
                }
                return null;
              };
              const w = pickTargetWindow(window, 0) || window;
              try {
                const ctrl = w.controller || w.mainController;
                const grid =
                  (typeof w.getComponent === 'function' &&
                    (w.getComponent('window.mainTab.' + vName) || w.getComponent('window.mainTab.operationalTasksList'))) ||
                  (ctrl &&
                    typeof ctrl.getComponent === 'function' &&
                    (ctrl.getComponent('window.mainTab.' + vName) || ctrl.getComponent('window.mainTab.operationalTasksList')));
                if (grid && typeof grid.performEvent === 'function') {
                  grid.performEvent('refresh', []);
                }
              } catch {}
            })(${JSON.stringify(viewName)})`);
          }
          await sleep(200);
        }
        if (capturedGridResponses.length > beforeFilterCapturedCount) {
          diagnostics.filterXhrCaptured = true;
          activeGridResponses = capturedGridResponses.slice(beforeFilterCapturedCount);
        }
      }
    }

    // Nếu yêu cầu lọc trực tiếp theo cột (VD: Wastes >0 cho trang Hàng lỗi công đoạn -> chỉ ~115 dòng thay vì 102k dòng!)
    if (columnFilter && columnFilter.value && timeLeft() > 2500) {
      const beforeColFilterCount = capturedGridResponses.length;
      const colFilterResult = await evalInMain(`((vName, colSpec) => {
        const pickTargetWindow = (rootWin, depth) => {
          if (!rootWin || depth > 3) return null;
          const frames = Array.from(rootWin.document?.querySelectorAll('iframe') || []);
          for (const f of frames) {
            try {
              const fw = f.contentWindow;
              if (!fw) continue;
              const p = String(fw.location?.pathname || f.src || '');
              if (p.includes(vName) || fw.viewName === vName) return fw;
              const nested = pickTargetWindow(fw, depth + 1);
              if (nested) return nested;
            } catch {}
          }
          return null;
        };
        const w = pickTargetWindow(window, 0) || window;
        const doc = w.document;
        if (!doc) return { applied: false, reason: 'no-doc' };

        const wantCols = Array.from(
          new Set(
            [
              ...(Array.isArray(colSpec.columns) ? colSpec.columns : []),
              colSpec.column,
            ]
              .map((v) => String(v || '').trim().toLowerCase())
              .filter(Boolean)
          )
        );
        const wantLabels = Array.from(
          new Set(
            [
              ...(Array.isArray(colSpec.labels) ? colSpec.labels : []),
              colSpec.label,
              colSpec.column,
            ]
              .map((v) => String(v || '').trim().toLowerCase())
              .filter(Boolean)
          )
        );
        const wantVal = String(colSpec.value || '').trim();

        const matchesMeta = (meta, tok) => {
          if (!tok || !meta) return false;
          if (tok.length <= 3) {
            return new RegExp('(?:^|[^a-z0-9])' + tok + '(?:[^a-z0-9]|$)').test(meta);
          }
          return meta.includes(tok);
        };

        const matchesHeaderText = (txt, lbl) => {
          if (!txt || !lbl) return false;
          if (txt === lbl) return true;
          if (lbl.length <= 3) {
            return txt.length <= 16 && new RegExp('(?:^|\\s|\\()' + lbl + '(?:\\s|\\)|$)').test(txt);
          }
          return txt.includes(lbl) && txt.length <= 24;
        };

        const findFilterInput = () => {
          const allInputs = Array.from(doc.querySelectorAll('input[type="text"], input:not([type]), input[type="search"]'))
            .filter((el) => {
              const st = w.getComputedStyle ? w.getComputedStyle(el) : null;
              return !st || (st.display !== 'none' && st.visibility !== 'hidden');
            });

          // 1) Khớp trực tiếp id / name / data-column chứa wastesQuantity / wastes / ngQuantity / ng
          for (const tok of wantCols) {
            for (const inp of allInputs) {
              const meta = [
                inp.id,
                inp.name,
                inp.getAttribute('data-column'),
                inp.getAttribute('data-field'),
                inp.parentElement?.id,
                inp.parentElement?.getAttribute('data-column'),
                inp.closest('th,td')?.id,
                inp.closest('th,td')?.className,
              ]
                .filter(Boolean)
                .join(' ')
                .toLowerCase();
              if (matchesMeta(meta, tok)) return inp;
            }
          }
          for (const lbl of wantLabels) {
            for (const inp of allInputs) {
              const meta = [
                inp.id,
                inp.name,
                inp.getAttribute('data-column'),
                inp.getAttribute('data-field'),
                inp.parentElement?.id,
                inp.parentElement?.getAttribute('data-column'),
                inp.closest('th,td')?.id,
                inp.closest('th,td')?.className,
              ]
                .filter(Boolean)
                .join(' ')
                .toLowerCase();
              if (matchesMeta(meta, lbl)) return inp;
            }
          }

          // 2) Khớp theo vị trí cột trong header bảng (ưu tiên nhãn "NG" mới rồi tới "Wastes" cũ)
          const tables = Array.from(doc.querySelectorAll('table'));
          for (const lbl of wantLabels) {
            for (const tbl of tables) {
              const rows = Array.from(tbl.querySelectorAll('thead tr, tr')).slice(0, 4);
              let targetIdx = -1;
              for (const row of rows) {
                const cells = Array.from(row.children || []);
                const idx = cells.findIndex((c) => {
                  const txt = String(c.textContent || '').trim().toLowerCase();
                  return matchesHeaderText(txt, lbl);
                });
                if (idx >= 0) {
                  targetIdx = idx;
                  break;
                }
              }
              if (targetIdx >= 0) {
                for (const row of rows) {
                  const cells = Array.from(row.children || []);
                  const cell = cells[targetIdx];
                  const inp = cell ? cell.querySelector('input') : null;
                  if (inp) return inp;
                }
              }
            }
          }
          return null;
        };

        let targetInput = findFilterInput();
        // Nếu thanh lọc đang bị ẩn (có nút "Show filter"), bấm mở thanh lọc
        if (!targetInput) {
          const btns = Array.from(doc.querySelectorAll('button, a, span, div'));
          const showBtn = btns.find((b) => /^show\s+filter/i.test(String(b.textContent || '').trim()));
          if (showBtn && typeof showBtn.click === 'function') {
            showBtn.click();
            targetInput = findFilterInput();
          }
        }
        if (!targetInput) return { applied: false, reason: 'input-not-found' };

        targetInput.focus();
        targetInput.value = wantVal;
        targetInput.dispatchEvent(new Event('input', { bubbles: true }));
        targetInput.dispatchEvent(new Event('change', { bubbles: true }));
        const enterInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
        targetInput.dispatchEvent(new KeyboardEvent('keydown', enterInit));
        targetInput.dispatchEvent(new KeyboardEvent('keypress', enterInit));
        targetInput.dispatchEvent(new KeyboardEvent('keyup', enterInit));
        try {
          if (w.jQuery) {
            const $el = w.jQuery(targetInput);
            $el.val(wantVal).trigger('input').trigger('change');
            const ev = w.jQuery.Event('keyup', { which: 13, keyCode: 13 });
            $el.trigger(ev);
          }
        } catch {}

        return {
          applied: true,
          inputId: String(targetInput.id || ''),
          inputName: String(targetInput.name || ''),
        };
      })(${JSON.stringify(viewName)}, ${JSON.stringify(columnFilter)})`);

      if (colFilterResult && colFilterResult.applied) {
        diagnostics.columnFilterApplied = true;
        const colWaitStart = Date.now();
        const colWaitDeadline = colWaitStart + Math.min(9000, timeLeft());
        let refreshNudgeSent = false;
        while (Date.now() < colWaitDeadline) {
          if (capturedGridResponses.length > beforeColFilterCount) {
            await sleep(400);
            break;
          }
          if (!refreshNudgeSent && inFlightPagePosts.size === 0 && Date.now() - colWaitStart >= 1800) {
            refreshNudgeSent = true;
            await evalInMain(`((vName) => {
              const pickTargetWindow = (rootWin, depth) => {
                if (!rootWin || depth > 3) return null;
                const frames = Array.from(rootWin.document?.querySelectorAll('iframe') || []);
                for (const f of frames) {
                  try {
                    const fw = f.contentWindow;
                    if (!fw) continue;
                    const p = String(fw.location?.pathname || f.src || '');
                    if (p.includes(vName) || fw.viewName === vName) return fw;
                    const nested = pickTargetWindow(fw, depth + 1);
                    if (nested) return nested;
                  } catch {}
                }
                return null;
              };
              const w = pickTargetWindow(window, 0) || window;
              try {
                const ctrl = w.controller || w.mainController;
                const grid =
                  (typeof w.getComponent === 'function' &&
                    (w.getComponent('window.mainTab.' + vName) || w.getComponent('window.mainTab.operationalTasksList'))) ||
                  (ctrl &&
                    typeof ctrl.getComponent === 'function' &&
                    (ctrl.getComponent('window.mainTab.' + vName) || ctrl.getComponent('window.mainTab.operationalTasksList')));
                if (grid && typeof grid.performEvent === 'function') {
                  grid.performEvent('refresh', []);
                }
              } catch {}
            })(${JSON.stringify(viewName)})`);
          }
          await sleep(200);
        }
        if (capturedGridResponses.length > beforeColFilterCount) {
          diagnostics.columnFilterXhrCaptured = true;
          activeGridResponses = capturedGridResponses.slice(beforeColFilterCount);
        }
      }
    }

    // CHIẾN LƯỢC 1 (Chỉ đọc tuyệt đối, 0 thao tác thừa):
    // Nếu XHR của đúng bộ lọc mong muốn đã trả đủ toàn bộ bản ghi -> trả kết quả ngay!
    const completeXhrHit = activeGridResponses.find(
      (r) => !r.gridPage || r.gridPage.totalEntities <= r.gridPage.entities.length
    );
    if (completeXhrHit) {
      await syncCookiesFromBrowser();
      diagnostics.strategyUsed = 'xhr-single';
      diagnostics.elapsedMs = Date.now() - startedAt;
      return {
        ok: true,
        format: 'json',
        rawList: completeXhrHit.rawList,
        partialXhr: completeXhrHit,
        finalPath: completeXhrHit.path,
        contentType: 'application/json',
        diagnostics,
      };
    }

    // Khi đang lấy bộ lọc "All" hoặc lọc cột Wastes >0 (hoặc lưới lớn > 4.000 dòng) và đã bắt được XHR chuẩn:
    // Chuyển thẳng sang phân trang chỉ đọc (không ép MES xuất file CSV lịch sử nhiều năm và tránh trễ exportToCsv)
    if (activeGridResponses.length > 0) {
      const latestGrid = activeGridResponses[activeGridResponses.length - 1];
      const preferPagination =
        Boolean(columnFilter && columnFilter.value) ||
        String(desiredFilter || '').trim().toLowerCase() === 'all' ||
        (latestGrid?.gridPage?.totalEntities || 0) > 4000;
      if (
        preferPagination &&
        latestGrid?.gridPage &&
        latestGrid.gridPage.totalEntities > latestGrid.gridPage.entities.length
      ) {
        await syncCookiesFromBrowser();
        diagnostics.strategyUsed = 'xhr-partial-needs-pagination';
        diagnostics.elapsedMs = Date.now() - startedAt;
        return {
          ok: false,
          partialXhr: latestGrid,
          diagnostics,
        };
      }
    }

    // CHIẾN LƯỢC 2: Kích hoạt đúng sự kiện Save as -> CSV của chính GridComponent Qcadoo trong Edge
    // (1 lượt tải duy nhất lấy đủ toàn bộ 3.400+ dòng, kèm ?clean tự dọn file tạm trên MES)
    const triggerExportResult = await evalInMain(`((vName) => {
      const pickTargetWindow = (rootWin, depth) => {
        if (!rootWin || depth > 3) return null;
        const frames = Array.from(rootWin.document?.querySelectorAll('iframe') || []);
        for (const f of frames) {
          try {
            const fw = f.contentWindow;
            if (!fw) continue;
            const p = String(fw.location?.pathname || f.src || '');
            if (p.includes(vName) || fw.viewName === vName) return fw;
            const nested = pickTargetWindow(fw, depth + 1);
            if (nested) return nested;
          } catch {}
        }
        return null;
      };

      const w = pickTargetWindow(window, 0) || window;
      try {
        const ctrl = w.controller || w.mainController;
        let grid = null;
        try {
          if (typeof w.getComponent === 'function') {
            grid =
              w.getComponent('window.mainTab.' + vName) ||
              w.getComponent('window.mainTab.operationalTasksList') ||
              w.getComponent(vName);
          }
        } catch {}
        if (!grid && ctrl && typeof ctrl.getComponent === 'function') {
          try {
            grid =
              ctrl.getComponent('window.mainTab.' + vName) ||
              ctrl.getComponent('window.mainTab.operationalTasksList') ||
              ctrl.getComponent(vName);
          } catch {}
        }
        if (grid && typeof grid.performEvent === 'function') {
          grid.performEvent('exportToCsv', [], 'exportToCsv');
          return { triggered: true, method: 'component-performEvent' };
        }
      } catch {}

      try {
        const doc = w.document;
        if (doc) {
          const csvImg = doc.querySelector('img[src*="exportToCsvIcon"]');
          if (csvImg) {
            const clickable = csvImg.closest('a, button, li, div') || csvImg;
            clickable.click();
            return { triggered: true, method: 'ribbon-icon-click' };
          }
          const buttons = Array.from(doc.querySelectorAll('a, button, li, span, div'));
          const saveAsBtn = buttons.find((el) => /^save\\s*as$/i.test((el.textContent || '').trim()));
          if (saveAsBtn) saveAsBtn.click();
          const csvBtn = buttons.find((el) => /^csv$/i.test((el.textContent || '').trim()));
          if (csvBtn) {
            csvBtn.click();
            return { triggered: true, method: 'ribbon-text-click' };
          }
        }
      } catch {}

      return { triggered: false, method: 'none' };
    })(${JSON.stringify(viewName)})`);

    if (triggerExportResult?.triggered) {
      diagnostics.exportTriggered = true;
      diagnostics.exportMethod = triggerExportResult.method || 'unknown';

      const exportDeadline = Date.now() + Math.min(20000, timeLeft());
      let downloadedFile = null;
      let redirectSeenAt = 0;

      while (Date.now() < exportDeadline) {
        if (exportRedirectUrl && !redirectSeenAt) {
          redirectSeenAt = Date.now();
        }

        // Trường hợp A: Chrome đã tải xong file CSV vào downloadDir
        downloadedFile = findCompletedDownloadFile(downloadDir);
        if (downloadedFile && (downloadCompleted || Date.now() - startedAt > 500)) {
          // Chờ nhẹ 150ms đảm bảo flush đĩa xong hoàn toàn
          await sleep(150);
          break;
        }

        // Trường hợp B: Response CSV được trả inline qua CDP Network
        if (inlineCsvBuffer && inlineCsvBuffer.length > 20) {
          break;
        }

        // Trường hợp C: Đã có URL redirect /files/...csv?clean nhưng Edge chưa tự tải -> tự GET 1 lần bằng Node HTTP
        const redirectFetchWaitMs = diagnostics.usedMainShell ? 2200 : 1000;
        if (
          exportRedirectUrl &&
          !sawCsvFileRequest &&
          redirectSeenAt > 0 &&
          Date.now() - redirectSeenAt >= redirectFetchWaitMs
        ) {
          break;
        }

        await sleep(250);
      }

      diagnostics.exportDiagnostics = {
        sawCsvFileRequest,
        downloadStates: [...downloadStates],
        downloadedFileBytes: downloadedFile ? downloadedFile.size : 0,
        inlineCsvBytes: inlineCsvBuffer ? inlineCsvBuffer.length : 0,
        redirectFetchStatus: 0,
        redirectFetchContentType: '',
        redirectFetchBytes: 0,
        redirectFetchRowCount: 0,
        redirectFetchHeaders: [],
      };

      if (downloadedFile) {
        const csvBuf = fs.readFileSync(downloadedFile.fullPath);
        const csvText = decodeResponseBuffer ? decodeResponseBuffer(csvBuf) : csvBuf.toString('utf8');
        const rawList = parseDelimitedText(csvText);
        const norm = normalizeMesTasks(rawList);
        diagnostics.downloadedFileCount = 1;
        diagnostics.exportDiagnostics.redirectFetchRowCount = rawList.length;
        if (rawList.length > 0) {
          diagnostics.exportDiagnostics.redirectFetchHeaders = Object.keys(rawList[0]).slice(0, 20);
        }
        if (norm.taskCount > 0) {
          await syncCookiesFromBrowser();
          diagnostics.strategyUsed = 'csv-download';
          diagnostics.elapsedMs = Date.now() - startedAt;
          return {
            ok: true,
            format: 'csv',
            rawList,
            finalPath: diagnostics.exportRedirectPath || sanitizeUrlPath(targetUrl),
            contentType: 'text/csv',
            diagnostics,
          };
        }
      }

      if (inlineCsvBuffer && inlineCsvBuffer.length > 20) {
        const csvText = decodeResponseBuffer
          ? decodeResponseBuffer(inlineCsvBuffer)
          : inlineCsvBuffer.toString('utf8');
        const rawList = parseDelimitedText(csvText);
        const norm = normalizeMesTasks(rawList);
        diagnostics.exportDiagnostics.redirectFetchRowCount = rawList.length;
        if (rawList.length > 0) {
          diagnostics.exportDiagnostics.redirectFetchHeaders = Object.keys(rawList[0]).slice(0, 20);
        }
        if (norm.taskCount > 0) {
          await syncCookiesFromBrowser();
          diagnostics.strategyUsed = 'csv-inline-network';
          diagnostics.elapsedMs = Date.now() - startedAt;
          return {
            ok: true,
            format: 'csv',
            rawList,
            finalPath: diagnostics.exportRedirectPath || sanitizeUrlPath(targetUrl),
            contentType: 'text/csv',
            diagnostics,
          };
        }
      }

      if (exportRedirectUrl && !sawCsvFileRequest && typeof fetchWithRedirects === 'function') {
        await syncCookiesFromBrowser();
        const dlRes = await fetchWithRedirects(exportRedirectUrl, {
          method: 'GET',
          headers: { Referer: targetUrl },
          cookieJar,
          extraCookie,
          strictTls,
          timeoutMs: Math.min(25000, timeLeft()),
        });
        diagnostics.exportDiagnostics.redirectFetchStatus = dlRes.status || 0;
        diagnostics.exportDiagnostics.redirectFetchContentType = String(
          dlRes.headers?.['content-type'] || ''
        ).split(';')[0];
        diagnostics.exportDiagnostics.redirectFetchBytes = (dlRes.bodyText || '').length;
        if (dlRes.status >= 200 && dlRes.status < 300) {
          const rawList = parseDelimitedText(dlRes.bodyText || '');
          diagnostics.exportDiagnostics.redirectFetchRowCount = rawList.length;
          if (rawList.length > 0) {
            diagnostics.exportDiagnostics.redirectFetchHeaders = Object.keys(rawList[0]).slice(0, 20);
          }
          const norm = normalizeMesTasks(rawList);
          if (norm.taskCount > 0) {
            diagnostics.strategyUsed = 'csv-redirect-fetch';
            diagnostics.elapsedMs = Date.now() - startedAt;
            return {
              ok: true,
              format: 'csv',
              rawList,
              finalPath: sanitizeUrlPath(dlRes.finalUrl || exportRedirectUrl),
              contentType: String(dlRes.headers['content-type'] || 'text/csv').split(';')[0],
              diagnostics,
            };
          }
        }
      }
    }

    // CHIẾN LƯỢC 3: Nếu Edge đã bắt được XHR lưới nhiều trang kèm postData chuẩn của trình duyệt -> trả lại để phân trang hoặc dùng trực tiếp
    if (activeGridResponses.length > 0) {
      await syncCookiesFromBrowser();
      const best = activeGridResponses[activeGridResponses.length - 1];
      if (!best.gridPage || best.gridPage.totalEntities <= best.gridPage.entities.length) {
        diagnostics.strategyUsed = 'xhr-captured';
        diagnostics.elapsedMs = Date.now() - startedAt;
        return {
          ok: true,
          format: 'json',
          rawList: best.rawList,
          finalPath: best.path,
          contentType: 'application/json',
          diagnostics,
        };
      }
      // Trả về metadata XHR + postData thật của trình duyệt để mesService có thể phân trang tiếp nếu cần
      diagnostics.strategyUsed = 'xhr-partial-needs-pagination';
      diagnostics.elapsedMs = Date.now() - startedAt;
      return {
        ok: false,
        partialXhr: best,
        diagnostics,
      };
    }

    // CHIẾN LƯỢC 4: Đọc trực tiếp bảng HTML đã render xong trong DOM của Edge (kể cả jqGrid tách header/body trong iframe lồng)
    const renderedHtml = await evalInMain(`((vName) => {
      const findHtml = (rootWin, depth) => {
        if (!rootWin || depth > 3) return '';
        const frames = Array.from(rootWin.document?.querySelectorAll('iframe') || []);
        for (const f of frames) {
          try {
            const fw = f.contentWindow;
            if (!fw) continue;
            const p = String(fw.location?.pathname || f.src || '');
            if ((p.includes(vName) || fw.viewName === vName) && fw.document?.documentElement) {
              return fw.document.documentElement.outerHTML;
            }
            const nested = findHtml(fw, depth + 1);
            if (nested) return nested;
          } catch {}
        }
        return '';
      };
      return findHtml(window, 0) || (document.documentElement ? document.documentElement.outerHTML : '');
    })(${JSON.stringify(viewName)})`);

    if (typeof renderedHtml === 'string' && renderedHtml.length > 100 && typeof parseHtmlTableWithRemaining === 'function') {
      const domRows = parseHtmlTableWithRemaining(renderedHtml);
      diagnostics.domTableRowCount = domRows.length;
      const norm = normalizeMesTasks(domRows);
      if (norm.taskCount > 0) {
        await syncCookiesFromBrowser();
        diagnostics.strategyUsed = 'dom-table';
        diagnostics.elapsedMs = Date.now() - startedAt;
        return {
          ok: true,
          format: 'html-table',
          rawList: domRows,
          finalPath: sanitizeUrlPath(targetUrl),
          contentType: 'text/html',
          diagnostics,
        };
      }
    }

    await syncCookiesFromBrowser();
    diagnostics.elapsedMs = Date.now() - startedAt;
    diagnostics.error =
      'Đã mở Qcadoo MES trên trình duyệt ngầm nhưng chưa thấy dữ liệu bảng Used quantity hoặc tệp CSV trả về.';
    return { ok: false, diagnostics };
  } catch (err) {
    diagnostics.elapsedMs = Date.now() - startedAt;
    diagnostics.error = err instanceof Error ? err.message : String(err);
    return { ok: false, diagnostics };
  } finally {
    unregister();
    await terminateBrowserProcess(proc, cdp);
    safeRemoveDir(tempRoot);
  }
}
