import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const IMAGE_MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

const SYSTEM_ATTACHMENT_KEYS = new Set([
  'docentry',
  'lineid',
  'visorder',
  'object',
  'loginst',
]);

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)(?:[?#].*)?$/i;
const UNSAFE_SMB_CHARS_RE = /[\r\n\0"';`]/;
const SMB_CACHE_TTL_MS = 10 * 60 * 1000;
const SMB_CACHE_MAX_ITEMS = 40;
const smbImageCache = new Map();

function getImageExt(raw) {
  const m = String(raw || '').trim().match(IMAGE_EXT_RE);
  return m ? `.${m[1].toLowerCase()}` : '';
}

function getFileNameFromRawPath(raw) {
  const clean = String(raw || '').trim().split(/[?#]/)[0];
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || clean;
}

function findAttachmentRawPath(row) {
  if (!row || typeof row !== 'object') return '';
  const entries = Object.entries(row).filter(
    ([k, v]) => !SYSTEM_ATTACHMENT_KEYS.has(k.toLowerCase()) && v !== null && v !== undefined && String(v).trim() !== ''
  );

  // 1. Ưu tiên cột chứa path/link/url/duong_dan có đuôi ảnh
  for (const [k, v] of entries) {
    const s = String(v).trim();
    if (/(?:path|duong.?dan|link|url|att|file)/i.test(k) && getImageExt(s)) {
      return s;
    }
  }

  // 2. Bất kỳ chuỗi nào có đuôi ảnh hợp lệ
  for (const [, v] of entries) {
    const s = String(v).trim();
    if (getImageExt(s)) {
      return s;
    }
  }

  // 3. Nếu SAP tách 2 cột (Thư mục + Tên file ảnh)
  let dirPart = '';
  let filePart = '';
  for (const [k, v] of entries) {
    const s = String(v).trim();
    if (!dirPart && /(?:path|dir|folder|thu.?muc|duong.?dan)/i.test(k)) dirPart = s;
    if (!filePart && /(?:file.?name|ten.?file|file)/i.test(k) && getImageExt(s)) filePart = s;
  }
  if (dirPart && filePart) {
    const sep = dirPart.includes('\\') ? '\\' : '/';
    return `${dirPart.replace(/[\\/]+$/, '')}${sep}${filePart.replace(/^[\\/]+/, '')}`;
  }

  return '';
}

export function extractImageAttachments(attachmentRows) {
  if (!Array.isArray(attachmentRows)) return [];
  const results = [];
  for (const row of attachmentRows) {
    const rawPath = findAttachmentRawPath(row);
    if (!rawPath) continue;
    const ext = getImageExt(rawPath);
    const mimeType = IMAGE_MIME_TYPES[ext];
    if (!mimeType) continue;
    const lineIdNum = Number(row?.LineId ?? row?.VisOrder);
    results.push({
      index: results.length,
      ...(Number.isFinite(lineIdNum) ? { lineId: lineIdNum } : {}),
      rawPath,
      fileName: getFileNameFromRawPath(rawPath),
      ext,
      mimeType,
    });
  }
  return results;
}

function normalizeSlashPath(p) {
  return String(p || '').trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '');
}

export function parseWindowsUncPath(rawPath) {
  const clean = String(rawPath || '').trim();
  if (!clean || UNSAFE_SMB_CHARS_RE.test(clean) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(clean)) {
    return null;
  }
  const match = clean.match(/^\\\\([^\\/]+)[\\/]([^\\/]+)[\\/](.+)$/);
  if (!match) return null;
  const host = match[1].trim();
  const share = match[2].trim();
  const segments = match[3]
    .split(/[\\/]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!host || !share || segments.length === 0) return null;
  if (segments.some((s) => s === '.' || s === '..' || UNSAFE_SMB_CHARS_RE.test(s))) {
    return null;
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(host) || UNSAFE_SMB_CHARS_RE.test(share)) {
    return null;
  }
  return {
    host,
    share,
    remotePath: segments.join('\\'),
  };
}

function resolveSmbMaxProtocol(rawVers) {
  const v = String(rawVers || '').trim();
  if (!v) return 'SMB3';
  if (v === '1' || v === '1.0' || /^nt1$/i.test(v)) return 'NT1';
  if (v === '2.0' || v === '2') return 'SMB2_02';
  if (v === '2.1') return 'SMB2_10';
  if (/^3(?:\.\d+)?$/.test(v) || /^smb3/i.test(v)) return 'SMB3';
  return 'SMB3';
}

export function resolveSmbConfig(env = process.env) {
  const hostOverride = String(env.SAP_SMB_HOST || env.DOCKER_SMB_HOST || '').trim();
  const username = String(env.SAP_SMB_USERNAME || env.DOCKER_SMB_USERNAME || '').trim();
  const rawSapPass = env.SAP_SMB_PASSWORD;
  const rawDockerPass = env.DOCKER_SMB_PASSWORD;
  const password =
    rawSapPass !== undefined && (rawSapPass !== '' || !rawDockerPass)
      ? String(rawSapPass)
      : String(rawDockerPass ?? '');
  const rawDomain = String(env.SAP_SMB_DOMAIN || env.DOCKER_SMB_DOMAIN || '').trim();
  const domain = /^your_domain$/i.test(rawDomain) ? '' : rawDomain;
  const maxProtocol = resolveSmbMaxProtocol(env.SAP_SMB_VERS || env.DOCKER_SMB_VERS);
  return { hostOverride, username, password, domain, maxProtocol };
}

function joinWithBaseDir(baseDir, relPath) {
  const trimmedBase = String(baseDir || '').trim();
  const trimmedRel = String(relPath || '').trim().replace(/^[\\/]+/, '');
  if (!trimmedBase || !trimmedRel) return trimmedRel || trimmedBase;
  const sep = trimmedBase.includes('\\') || /^\\\\/.test(trimmedBase) ? '\\' : '/';
  return `${trimmedBase.replace(/[\\/]+$/, '')}${sep}${trimmedRel.replace(/[\\/]+/g, sep)}`;
}

function isUsableLocalDir(dirPath, existsSyncFn) {
  if (!dirPath) return false;
  try {
    return Boolean(existsSyncFn(dirPath));
  } catch {
    return false;
  }
}

export function resolveAttachmentTarget(
  rawPath,
  env = process.env,
  platform = process.platform,
  { existsSync = fs.existsSync } = {}
) {
  const clean = String(rawPath || '').trim();
  if (!clean || /[\r\n\0]/.test(clean) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(clean)) {
    return { kind: 'invalid', reason: 'Đường dẫn tệp không hợp lệ.' };
  }

  const ext = getImageExt(clean);
  if (!ext || !IMAGE_MIME_TYPES[ext]) {
    return { kind: 'unsupported', reason: 'Tệp đính kèm không phải định dạng ảnh được hỗ trợ.' };
  }

  if (/^https?:\/\//i.test(clean)) {
    return { kind: 'http', url: clean, ext, mimeType: IMAGE_MIME_TYPES[ext] };
  }

  const uncPrefix = String(
    env.SAP_ATTACHMENT_UNC_PREFIX || env.SAP_ATTACHMENTS_DIR || env.SAP_PICTURES_DIR || ''
  ).trim();
  const configuredLocalRoot = String(
    env.SAP_ATTACHMENT_LOCAL_ROOT || env.DOCKER_CONTAINER_ATTACHMENTS_DIR || ''
  ).trim();
  const localRootExists = isUsableLocalDir(configuredLocalRoot, existsSync);

  // 1. Nếu đã mount thư mục local và thư mục thực sự tồn tại trên container/máy chủ -> đọc trực tiếp
  if (uncPrefix && localRootExists) {
    const normInput = normalizeSlashPath(clean);
    const normPrefix = normalizeSlashPath(uncPrefix);
    if (
      normInput.toLowerCase() === normPrefix.toLowerCase() ||
      normInput.toLowerCase().startsWith(`${normPrefix.toLowerCase()}/`)
    ) {
      const rel = normInput.slice(normPrefix.length).replace(/^\/+/, '');
      const rootAbs = path.resolve(configuredLocalRoot);
      const joined = path.resolve(rootAbs, ...rel.split('/').filter(Boolean));
      if (joined === rootAbs || joined.startsWith(`${rootAbs}${path.sep}`)) {
        return { kind: 'file', filePath: joined, ext, mimeType: IMAGE_MIME_TYPES[ext] };
      }
      return { kind: 'invalid', reason: 'Đường dẫn vượt ra ngoài thư mục đính kèm.' };
    }
  }

  // 2. Đường dẫn UNC Windows (\\dc01\ERP\Attachment\...)
  if (/^\\\\[^\\]+[\\/][^\\]+/.test(clean)) {
    if (platform === 'win32') {
      return { kind: 'file', filePath: clean, ext, mimeType: IMAGE_MIME_TYPES[ext] };
    }
    const parsedUnc = parseWindowsUncPath(clean);
    if (!parsedUnc) {
      return { kind: 'invalid', reason: 'Đường dẫn chia sẻ mạng (UNC) không hợp lệ.' };
    }
    return {
      kind: 'smb',
      host: parsedUnc.host,
      share: parsedUnc.share,
      remotePath: parsedUnc.remotePath,
      rawPath: clean,
      ext,
      mimeType: IMAGE_MIME_TYPES[ext],
    };
  }

  // 3. Đường dẫn ổ đĩa Windows (C:\...)
  if (/^[a-zA-Z]:[\\/]/.test(clean)) {
    if (platform === 'win32') {
      return { kind: 'file', filePath: clean, ext, mimeType: IMAGE_MIME_TYPES[ext] };
    }
    return { kind: 'unmapped-unc', rawPath: clean, ext, mimeType: IMAGE_MIME_TYPES[ext] };
  }

  // 4. Đường dẫn tuyệt đối Linux/macOS
  if (clean.startsWith('/')) {
    return { kind: 'file', filePath: clean, ext, mimeType: IMAGE_MIME_TYPES[ext] };
  }

  // 5. Đường dẫn tương đối (chỉ tên file hoặc thư mục con)
  if (localRootExists) {
    const rootAbs = path.resolve(configuredLocalRoot);
    const joined = path.resolve(rootAbs, ...normalizeSlashPath(clean).split('/').filter(Boolean));
    if (joined === rootAbs || joined.startsWith(`${rootAbs}${path.sep}`)) {
      return { kind: 'file', filePath: joined, ext, mimeType: IMAGE_MIME_TYPES[ext] };
    }
  }

  const baseDir = String(env.SAP_ATTACHMENTS_DIR || env.SAP_PICTURES_DIR || '').trim();
  if (baseDir) {
    const combined = joinWithBaseDir(baseDir, clean);
    if (/^\\\\[^\\]+[\\/][^\\]+/.test(combined)) {
      if (platform === 'win32') {
        return { kind: 'file', filePath: combined, ext, mimeType: IMAGE_MIME_TYPES[ext] };
      }
      const parsedUnc = parseWindowsUncPath(combined);
      if (!parsedUnc) {
        return { kind: 'invalid', reason: 'Đường dẫn chia sẻ mạng (UNC) không hợp lệ.' };
      }
      return {
        kind: 'smb',
        host: parsedUnc.host,
        share: parsedUnc.share,
        remotePath: parsedUnc.remotePath,
        rawPath: combined,
        ext,
        mimeType: IMAGE_MIME_TYPES[ext],
      };
    }
    if (/^[a-zA-Z]:[\\/]/.test(combined)) {
      if (platform === 'win32') {
        return { kind: 'file', filePath: combined, ext, mimeType: IMAGE_MIME_TYPES[ext] };
      }
      return { kind: 'unmapped-unc', rawPath: combined, ext, mimeType: IMAGE_MIME_TYPES[ext] };
    }
    if (combined.startsWith('/')) {
      return { kind: 'file', filePath: combined, ext, mimeType: IMAGE_MIME_TYPES[ext] };
    }
  }

  return { kind: 'invalid', reason: 'Không xác định được đường dẫn ảnh hợp lệ.' };
}

function getCachedSmbImage(cacheKey) {
  const entry = smbImageCache.get(cacheKey);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > SMB_CACHE_TTL_MS) {
    smbImageCache.delete(cacheKey);
    return null;
  }
  return entry.buffer;
}

function setCachedSmbImage(cacheKey, buffer) {
  if (smbImageCache.size >= SMB_CACHE_MAX_ITEMS) {
    const oldestKey = smbImageCache.keys().next().value;
    if (oldestKey !== undefined) smbImageCache.delete(oldestKey);
  }
  smbImageCache.set(cacheKey, { buffer, savedAt: Date.now() });
}

export function clearSmbImageCache() {
  smbImageCache.clear();
}

function runExecFile(cmd, args, options) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, options, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function buildSmbError(err, fileName, host) {
  if (err && typeof err === 'object' && 'statusCode' in err) return err;
  const code = err && typeof err === 'object' ? err.code : '';
  const detail = [err?.stderr, err?.stdout, err?.message].filter(Boolean).join('\n');

  if (code === 'ENOENT') {
    return Object.assign(
      new Error('Container chưa có smbclient. Hãy build lại Docker image để đọc ảnh từ \\\\dc01.'),
      { statusCode: 500 }
    );
  }
  if (/NT_STATUS_(?:OBJECT_NAME_NOT_FOUND|OBJECT_PATH_NOT_FOUND|NO_SUCH_FILE)/i.test(detail)) {
    return Object.assign(
      new Error(`Không tìm thấy tệp ảnh đính kèm trên máy chủ tệp: ${fileName}`),
      { statusCode: 404 }
    );
  }
  if (/NT_STATUS_(?:LOGON_FAILURE|ACCESS_DENIED|WRONG_PASSWORD|ACCOUNT_LOCKED_OUT)/i.test(detail)) {
    return Object.assign(
      new Error(
        `Không đủ quyền đăng nhập SMB để đọc ảnh ${fileName}. Kiểm tra DOCKER_SMB_USERNAME / DOCKER_SMB_PASSWORD / DOCKER_SMB_DOMAIN trong .env.`
      ),
      { statusCode: 403 }
    );
  }
  if (/Connection to .* failed|NT_STATUS_(?:UNSUCCESSFUL|BAD_NETWORK_NAME|IO_TIMEOUT|HOST_UNREACHABLE)/i.test(detail)) {
    return Object.assign(
      new Error(
        `Không kết nối được máy chủ chia sẻ tệp ${host}. Hãy kiểm tra mạng hoặc đặt DOCKER_SMB_HOST=<IP_của_${host}> trong .env.`
      ),
      { statusCode: 502 }
    );
  }
  return Object.assign(
    new Error(`Không đọc được tệp ảnh ${fileName} qua SMB.`),
    { statusCode: 502 }
  );
}

async function readViaSmbClient(
  target,
  env = process.env,
  { maxBytes = 15 * 1024 * 1024, timeoutMs = 15000 } = {}
) {
  const fileName = getFileNameFromRawPath(target.rawPath);
  if (UNSAFE_SMB_CHARS_RE.test(target.remotePath)) {
    throw Object.assign(new Error('Đường dẫn tệp SMB chứa ký tự không hợp lệ.'), { statusCode: 400 });
  }

  const smbCfg = resolveSmbConfig(env);
  const validHostOverride =
    smbCfg.hostOverride && /^[a-zA-Z0-9._:-]+$/.test(smbCfg.hostOverride)
      ? smbCfg.hostOverride
      : '';
  const connectHost = validHostOverride || target.host;
  const serviceUrl = `//${connectHost}/${target.share}`;

  const token = crypto.randomBytes(12).toString('hex');
  const tmpDir = os.tmpdir();
  const tmpOutPath = path.join(tmpDir, `sap-att-${token}${target.ext}`);
  let authFilePath = '';

  try {
    const args = [serviceUrl];
    if (smbCfg.username) {
      authFilePath = path.join(tmpDir, `sap-smb-auth-${token}.cred`);
      const lines = [
        `username=${smbCfg.username}`,
        `password=${smbCfg.password}`,
        ...(smbCfg.domain ? [`domain=${smbCfg.domain}`] : []),
      ];
      await fs.promises.writeFile(authFilePath, `${lines.join('\n')}\n`, { mode: 0o600 });
      args.push('-A', authFilePath);
    } else {
      args.push('-N');
    }
    args.push('-m', smbCfg.maxProtocol, '-c', `get "${target.remotePath}" "${tmpOutPath}"`);

    await runExecFile('smbclient', args, {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });

    const stat = await fs.promises.stat(tmpOutPath);
    if (!stat.isFile()) {
      throw Object.assign(new Error(`Không tìm thấy tệp ảnh đính kèm: ${fileName}`), {
        statusCode: 404,
      });
    }
    if (stat.size > maxBytes) {
      throw Object.assign(new Error('Dung lượng ảnh đính kèm vượt quá giới hạn 15MB.'), {
        statusCode: 413,
      });
    }
    return await fs.promises.readFile(tmpOutPath);
  } catch (err) {
    throw buildSmbError(err, fileName, connectHost);
  } finally {
    if (authFilePath) {
      await fs.promises.unlink(authFilePath).catch(() => {});
    }
    await fs.promises.unlink(tmpOutPath).catch(() => {});
  }
}

export async function readAttachmentImageBuffer(
  rawPath,
  env = process.env,
  {
    maxBytes = 15 * 1024 * 1024,
    timeoutMs = 15000,
    platform = process.platform,
    existsSync = fs.existsSync,
    smbFetcher = null,
    useCache = true,
  } = {}
) {
  const target = resolveAttachmentTarget(rawPath, env, platform, { existsSync });
  const fileName = getFileNameFromRawPath(rawPath);

  if (target.kind === 'invalid' || target.kind === 'unsupported') {
    throw Object.assign(new Error(target.reason), { statusCode: 400 });
  }

  if (target.kind === 'unmapped-unc') {
    throw Object.assign(
      new Error(
        `Máy chủ Linux/Docker chưa ánh xạ thư mục Windows (${target.rawPath}). Hãy mount thư mục và cấu hình SAP_ATTACHMENT_UNC_PREFIX / SAP_ATTACHMENT_LOCAL_ROOT trong .env.`
      ),
      { statusCode: 422 }
    );
  }

  if (target.kind === 'smb') {
    const cacheKey = `${target.host}|${target.share}|${target.remotePath}`.toLowerCase();
    if (useCache) {
      const cachedBuf = getCachedSmbImage(cacheKey);
      if (cachedBuf) {
        return { buffer: cachedBuf, mimeType: target.mimeType, fileName };
      }
    }
    const buffer = smbFetcher
      ? await smbFetcher(target, env, { maxBytes, timeoutMs })
      : await readViaSmbClient(target, env, { maxBytes, timeoutMs });
    if (buffer.length > maxBytes) {
      throw Object.assign(new Error('Dung lượng ảnh đính kèm vượt quá giới hạn 15MB.'), {
        statusCode: 413,
      });
    }
    if (useCache) {
      setCachedSmbImage(cacheKey, buffer);
    }
    return { buffer, mimeType: target.mimeType, fileName };
  }

  if (target.kind === 'http') {
    const res = await fetch(target.url, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw Object.assign(
        new Error(`Không tải được ảnh đính kèm từ URL (HTTP ${res.status}).`),
        { statusCode: res.status === 404 ? 404 : 502 }
      );
    }
    const lenHeader = Number(res.headers.get('content-length') || 0);
    if (lenHeader > maxBytes) {
      throw Object.assign(new Error('Dung lượng ảnh đính kèm vượt quá giới hạn 15MB.'), {
        statusCode: 413,
      });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw Object.assign(new Error('Dung lượng ảnh đính kèm vượt quá giới hạn 15MB.'), {
        statusCode: 413,
      });
    }
    return { buffer: buf, mimeType: target.mimeType, fileName };
  }

  try {
    const stat = await fs.promises.stat(target.filePath);
    if (!stat.isFile()) {
      throw Object.assign(new Error('Đường dẫn đính kèm không phải là tệp hợp lệ.'), {
        statusCode: 404,
      });
    }
    if (stat.size > maxBytes) {
      throw Object.assign(new Error('Dung lượng ảnh đính kèm vượt quá giới hạn 15MB.'), {
        statusCode: 413,
      });
    }
    const buffer = await fs.promises.readFile(target.filePath);
    return { buffer, mimeType: target.mimeType, fileName };
  } catch (err) {
    if (err && typeof err === 'object' && 'statusCode' in err) throw err;
    const code = err && typeof err === 'object' ? err.code : '';
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw Object.assign(new Error(`Không tìm thấy tệp ảnh đính kèm: ${fileName}`), {
        statusCode: 404,
      });
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw Object.assign(new Error(`Máy chủ không có quyền truy cập tệp ảnh: ${fileName}`), {
        statusCode: 403,
      });
    }
    throw Object.assign(
      new Error(err instanceof Error ? err.message : 'Không đọc được tệp ảnh đính kèm.'),
      { statusCode: 502 }
    );
  }
}
