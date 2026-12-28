/**
 * setup-qc-query.mjs
 * Script đăng ký 1 lần Read-Only SQLQuery trên SAP B1 Service Layer cho bảng Lệnh kiểm tra chất lượng.
 * Tương tự setup-stage-query.js trong dự án Xometry.
 *
 * Cách chạy (PowerShell):
 *   $env:SAP_USERNAME="manager"; $env:SAP_PASSWORD="password"; npm run setup-qc-query
 *   (Thêm --recreate để xóa và tạo lại SQLQuery)
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

function stripQuotes(v) {
  const s = String(v ?? '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function parseDotEnv(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    out[t.slice(0, eq).trim()] = stripQuotes(t.slice(eq + 1)).replace(/\\\$/g, '$');
  }
  return out;
}

const dotEnv = parseDotEnv(path.resolve(process.cwd(), '.env'));
const env = { ...dotEnv, ...process.env };
const recreate = process.argv.includes('--recreate');

const targetRaw =
  stripQuotes(env.SAP_SERVICE_LAYER_TARGET) ||
  stripQuotes(env.SAP_SL_URL) ||
  stripQuotes(env.SAP_B1_URL) ||
  stripQuotes(env.SAP_BASE_URL) ||
  stripQuotes(env.VITE_SAP_BASE_URL);
const target = targetRaw && /^https?:\/\//i.test(targetRaw) ? new URL(targetRaw).origin : '';
const companyDb =
  stripQuotes(env.SAP_COMPANY_DB) ||
  stripQuotes(env.SAP_B1_COMPANY_DB) ||
  stripQuotes(env.VITE_SAP_COMPANY_DB);
const username =
  stripQuotes(env.SAP_USERNAME) ||
  stripQuotes(env.SAP_USER) ||
  stripQuotes(env.SAP_B1_USERNAME) ||
  stripQuotes(env.VITE_SAP_USERNAME);
const password =
  env.SAP_PASSWORD ??
  env.SAP_PASS ??
  env.SAP_B1_PASSWORD ??
  env.VITE_SAP_PASSWORD ??
  '';
const sqlCode = stripQuotes(env.SAP_QC_SQL_CODE || env.VITE_SAP_QC_SQL_CODE) || 'QC_ORDERS_REPORT';
const tableName = stripQuotes(env.SAP_QC_TABLE_NAME);

if (!target || !companyDb || !tableName) {
  console.error('❌ Thiếu SAP_SERVICE_LAYER_TARGET, VITE_SAP_COMPANY_DB hoặc SAP_QC_TABLE_NAME trong .env.');
  process.exit(1);
}
if (!username || !password) {
  console.error('❌ Thiếu SAP_USERNAME / SAP_PASSWORD trong biến môi trường.');
  process.exit(1);
}

// Validate table identifier strictly
if (!/^@?[A-Za-z0-9_]+$/.test(tableName)) {
  console.error(`❌ SAP_QC_TABLE_NAME không hợp lệ: "${tableName}"`);
  process.exit(1);
}

const baseUrl = `${target.replace(/\/+$/, '')}/b1s/v1`;
const caPath = stripQuotes(env.SAP_CA_CERT_PATH);
const strictTls = stripQuotes(env.SAP_TLS_REJECT_UNAUTHORIZED).toLowerCase() === 'true';
const httpsAgent = new https.Agent({
  rejectUnauthorized: caPath ? true : strictTls,
  ...(caPath && fs.existsSync(caPath) ? { ca: fs.readFileSync(caPath) } : {}),
});

function sapReq(urlStr, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const isHttps = parsed.protocol === 'https:';
    const client = isHttps ? https : http;
    const payload = body !== undefined ? String(body) : undefined;
    const reqHeaders = { ...headers };
    if (payload !== undefined) reqHeaders['Content-Length'] = String(Buffer.byteLength(payload));
    const req = client.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
        method,
        path: `${parsed.pathname}${parsed.search}`,
        headers: reqHeaders,
        agent: isHttps ? httpsAgent : undefined,
        timeout: 30000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch {
            data = { raw: text };
          }
          resolve({ ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300, status: res.statusCode, headers: res.headers, data });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function getCookie(headers, sessionId) {
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const pairs = list.map((c) => String(c).split(';')[0]?.trim()).filter(Boolean);
  if (!pairs.some((p) => p.startsWith('B1SESSION=')) && sessionId) pairs.unshift(`B1SESSION=${sessionId}`);
  return pairs.join('; ');
}

const SQL_VARIANTS = [
  { name: 'HANA quoted', sqlText: `SELECT * FROM "${tableName}"` },
  { name: 'SQL Server bracketed', sqlText: `SELECT * FROM [${tableName}]` },
];

async function main() {
  console.log(`\n⏳ Đang đăng nhập SAP Service Layer (${baseUrl}) — DB: ${companyDb}...`);
  const login = await sapReq(`${baseUrl}/Login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ CompanyDB: companyDb, UserName: username, Password: password }),
  });
  if (!login.ok) {
    console.error(`❌ Đăng nhập thất bại (HTTP ${login.status}):`, JSON.stringify(login.data, null, 2));
    process.exit(1);
  }

  const authHeaders = {
    Cookie: getCookie(login.headers, login.data?.SessionId),
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };

  try {
    const existing = await sapReq(`${baseUrl}/SQLQueries('${encodeURIComponent(sqlCode)}')`, {
      headers: authHeaders,
    });
    if (existing.ok && recreate) {
      await sapReq(`${baseUrl}/SQLQueries('${encodeURIComponent(sqlCode)}')`, {
        method: 'DELETE',
        headers: authHeaders,
      });
    }

    if (!existing.ok || recreate) {
      let ok = false;
      let last = null;
      for (const variant of SQL_VARIANTS) {
        const res = await sapReq(`${baseUrl}/SQLQueries`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            SqlCode: sqlCode,
            SqlName: `QC Inspection Orders (${tableName})`,
            SqlText: variant.sqlText,
          }),
        });
        if (res.ok) {
          console.log(`✅ Tạo thành công SQLQuery "${sqlCode}" (${variant.name}).`);
          ok = true;
          break;
        }
        last = res;
      }
      if (!ok) {
        console.error('❌ Không thể tạo SQLQuery:', JSON.stringify(last?.data, null, 2));
        console.error('💡 Kiểm tra bảng đã được khai báo trong conf/b1s_sqltable.conf trên SAP Service Layer chưa.');
        process.exitCode = 1;
        return;
      }
    } else {
      console.log(`ℹ️  SQLQuery "${sqlCode}" đã tồn tại trên SAP Service Layer.`);
    }

    const testRes = await sapReq(`${baseUrl}/SQLQueries('${encodeURIComponent(sqlCode)}')/List`, {
      headers: { ...authHeaders, Prefer: 'odata.maxpagesize=5' },
    });
    if (!testRes.ok) {
      console.error('❌ Lỗi khi chạy thử SQLQuery:', JSON.stringify(testRes.data, null, 2));
      process.exitCode = 1;
      return;
    }

    const rows = Array.isArray(testRes.data?.value) ? testRes.data.value : [];
    console.log(`\n🎉 THÀNH CÔNG! Đọc thử được ${rows.length} dòng từ "${tableName}".`);
    if (rows[0]) {
      console.log('   Danh sách cột trả về:', Object.keys(rows[0]).join(', '));
    }
  } finally {
    await sapReq(`${baseUrl}/Logout`, { method: 'POST', headers: authHeaders }).catch(() => {});
    httpsAgent.destroy();
  }
}

main().catch((err) => {
  console.error('❌ Lỗi:', err instanceof Error ? err.message : err);
  httpsAgent.destroy();
  process.exit(1);
});
