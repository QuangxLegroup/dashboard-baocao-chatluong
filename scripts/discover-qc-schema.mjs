/**
 * discover-qc-schema.mjs
 * Script tự động quét SAP B1 Service Layer (Read-Only) để tìm UDO, UserTables, SQLQueries
 * và gợi ý ánh xạ 17 trường VITE_QC_FIELD_* cho file .env.
 *
 * Cách chạy (PowerShell):
 *   $env:SAP_USERNAME="manager"; $env:SAP_PASSWORD="password"; npm run discover-qc
 *   (Tùy chọn: $env:SAP_QC_SAMPLE_ENDPOINT="UDO_QC_ORDER" để đọc mẫu trực tiếp 1 endpoint)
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
const explicitSampleEndpoint = stripQuotes(
  env.SAP_QC_SAMPLE_ENDPOINT || env.SAP_QC_UDO_ENDPOINT || env.VITE_SAP_QC_UDO_ENDPOINT
);
const explicitSqlCode =
  stripQuotes(env.SAP_QC_SQL_CODE || env.VITE_SAP_QC_SQL_CODE) || 'QC_ORDERS_REPORT';

if (!target || !companyDb) {
  console.error('❌ Thiếu SAP_SERVICE_LAYER_TARGET hoặc VITE_SAP_COMPANY_DB trong .env.');
  process.exit(1);
}
if (!username || !password) {
  console.error('❌ Thiếu SAP_USERNAME / SAP_PASSWORD trong biến môi trường.');
  console.error('   Ví dụ PowerShell:');
  console.error('   $env:SAP_USERNAME="manager"; $env:SAP_PASSWORD="your-password"; npm run discover-qc');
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
          resolve({
            ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
            status: res.statusCode,
            headers: res.headers,
            data,
          });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('SAP Service Layer timeout (30s)')));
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

const QC_KEYWORD_RE =
  /(qc|qual|inspect|insp|kiem|ktcl|kcs|qsft|qco|qms|iqc|pqc|ipqc|fqc|oqc|eqc|lkt|chatluong|ncr|test|check)/i;
const writeEnvFlag = process.argv.includes('--write-env');

function upsertEnvKeys(envPath, updates) {
  let content = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const lines = content ? content.split(/\r?\n/) : [];
  const remaining = new Map(Object.entries(updates).filter(([, v]) => v !== undefined && v !== ''));

  const updatedLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) return line;
    const key = trimmed.slice(0, eqIdx).trim();
    if (remaining.has(key)) {
      const val = remaining.get(key);
      remaining.delete(key);
      return `${key}=${val}`;
    }
    return line;
  });

  if (remaining.size > 0) {
    updatedLines.push('');
    updatedLines.push('# Auto-filled by npm run discover-qc -- --write-env');
    for (const [k, v] of remaining.entries()) {
      updatedLines.push(`${k}=${v}`);
    }
  }

  fs.writeFileSync(envPath, `${updatedLines.join('\n').replace(/\n+$/, '')}\n`, 'utf8');
}

const FIELD_CANDIDATES = {
  VITE_QC_FIELD_ORDER_NO: ['U_OrderNo', 'OrderNo', 'DocNum', 'Code', 'DocEntry', 'QSFT_ID', 'U_DocNum', 'U_QCO'],
  VITE_QC_FIELD_INSPECTION_TYPE: ['U_InspType', 'U_InspectionType', 'InspectionType', 'U_LoaiKT', 'U_Type', 'QC_TYPE'],
  VITE_QC_FIELD_DETAIL_TYPE: ['U_DetailType', 'DetailType', 'U_SubType', 'U_LoaiCT', 'U_InspDetail', 'SUB_TYPE'],
  VITE_QC_FIELD_STATUS: ['U_Status', 'Status', 'U_TrangThai', 'DocStatus', 'QC_STATUS', 'Canceled'],
  VITE_QC_FIELD_ITEM_CODE: ['U_ItemCode', 'ItemCode', 'ITEMCODE', 'U_MaVT', 'U_MaSP'],
  VITE_QC_FIELD_ITEM_NAME: ['U_ItemName', 'ItemName', 'ItemDescription', 'Dscription', 'U_TenVT', 'U_TenSP'],
  VITE_QC_FIELD_DOC_DATE: ['U_DocDate', 'DocDate', 'CreateDate', 'TaxDate', 'U_InspDate', 'DATUM'],
  VITE_QC_FIELD_PROD_ORDER: ['U_ProdOrder', 'ProdOrder', 'U_WORef', 'BaseRef', 'BELNR_ID', 'U_LSX'],
  VITE_QC_FIELD_STAGE_CODE: ['U_StageCode', 'StageCode', 'U_Stage', 'U_CongDoan', 'POS_ID', 'AG_ID'],
  VITE_QC_FIELD_SUPPLIER_CODE: ['U_SupplierCode', 'U_CardCode', 'CardCode', 'SupplierCode', 'U_MaNCC'],
  VITE_QC_FIELD_SUPPLIER_NAME: ['U_SupplierName', 'U_CardName', 'CardName', 'SupplierName', 'U_TenNCC'],
  VITE_QC_FIELD_DEPARTMENT: ['U_Department', 'U_Dept', 'Department', 'U_BoPhan', 'U_Workshop', 'OcrCode'],
  VITE_QC_FIELD_WAREHOUSE: ['U_Warehouse', 'U_WhsCode', 'WhsCode', 'Warehouse', 'U_Kho'],
  VITE_QC_FIELD_BATCH: ['U_Batch', 'U_BatchNum', 'BatchNum', 'DistNumber', 'U_SoLo', 'Batch'],
  VITE_QC_FIELD_EQUIPMENT_CODE: ['U_EquipCode', 'U_EquipmentCode', 'U_MachineCode', 'EquipmentCode', 'APLATZ_ID', 'U_MaTB'],
  VITE_QC_FIELD_EQUIPMENT_NAME: ['U_EquipName', 'U_EquipmentName', 'U_MachineName', 'EquipmentName', 'U_TenTB'],
  VITE_QC_FIELD_REQUESTED: ['U_Requested', 'Requested', 'U_IsRequested', 'U_ReqQty', 'U_YeuCau', 'RequestedQty'],
};

function suggestMappings(sampleRow) {
  const keys = Object.keys(sampleRow || {});
  const lowerMap = new Map(keys.map((k) => [k.toLowerCase(), k]));
  const suggestions = {};

  for (const [envKey, candidates] of Object.entries(FIELD_CANDIDATES)) {
    let matched = '';
    for (const c of candidates) {
      if (lowerMap.has(c.toLowerCase())) {
        matched = lowerMap.get(c.toLowerCase());
        break;
      }
    }
    if (!matched) {
      const token = envKey.replace('VITE_QC_FIELD_', '').toLowerCase().replace(/_/g, '');
      const fuzzy = keys.find((k) => k.toLowerCase().replace(/[^a-z0-9]/g, '').includes(token));
      if (fuzzy) matched = fuzzy;
    }
    suggestions[envKey] = matched;
  }
  return suggestions;
}

async function main() {
  console.log(`\n🔍 Kết nối SAP B1 Service Layer (${baseUrl}) — CompanyDB: ${companyDb}...`);
  const login = await sapReq(`${baseUrl}/Login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ CompanyDB: companyDb, UserName: username, Password: password }),
  });

  if (!login.ok) {
    console.error(`❌ Đăng nhập thất bại (HTTP ${login.status}):`, JSON.stringify(login.data, null, 2));
    process.exit(1);
  }

  console.log(`✅ Đăng nhập thành công! Service Layer v${login.data?.Version || 'unknown'}`);

  const authHeaders = {
    Cookie: getCookie(login.headers, login.data?.SessionId),
    Accept: 'application/json',
    Prefer: 'odata.maxpagesize=200',
  };

  try {
    // 1. Quét UDO (UserObjectsMD)
    console.log('\n[1/4] Đang quét danh sách UDO (UserObjectsMD)...');
    const udoRes = await sapReq(`${baseUrl}/UserObjectsMD?$select=Code,Name,TableName`, {
      headers: authHeaders,
    });
    const allUdos = Array.isArray(udoRes.data?.value) ? udoRes.data.value : [];
    const qcUdos = allUdos.filter((u) =>
      QC_KEYWORD_RE.test(`${u.Code || ''} ${u.Name || ''} ${u.TableName || ''}`)
    );
    console.log(`   Tìm thấy ${allUdos.length} UDO tổng cộng, ${qcUdos.length} UDO liên quan QC:`);
    for (const u of qcUdos.length > 0 ? qcUdos : allUdos.slice(0, 40)) {
      console.log(`   • Code: ${u.Code} | Name: ${u.Name} | Table: @${u.TableName}`);
    }

    // 2. Quét UserTablesMD
    console.log('\n[2/4] Đang quét danh sách User Tables (UserTablesMD)...');
    const tblRes = await sapReq(`${baseUrl}/UserTablesMD?$select=TableName,TableDescription,TableType`, {
      headers: authHeaders,
    });
    const allTables = Array.isArray(tblRes.data?.value) ? tblRes.data.value : [];
    const qcTables = allTables.filter((t) =>
      QC_KEYWORD_RE.test(`${t.TableName || ''} ${t.TableDescription || ''}`)
    );
    console.log(`   Tìm thấy ${allTables.length} UserTables tổng cộng, ${qcTables.length} bảng liên quan QC:`);
    for (const t of qcTables.length > 0 ? qcTables : allTables.slice(0, 40)) {
      console.log(`   • Table: @${t.TableName} | Mô tả: ${t.TableDescription} | Loại: ${t.TableType}`);
    }

    // 3. Quét SQLQueries
    console.log('\n[3/4] Đang quét SQLQueries đã đăng ký...');
    const sqlRes = await sapReq(`${baseUrl}/SQLQueries?$select=SqlCode,SqlName`, {
      headers: authHeaders,
    });
    const allSql = Array.isArray(sqlRes.data?.value) ? sqlRes.data.value : [];
    const qcSql = allSql.filter(
      (q) =>
        QC_KEYWORD_RE.test(`${q.SqlCode || ''} ${q.SqlName || ''}`) || q.SqlCode === explicitSqlCode
    );
    console.log(`   Tìm thấy ${allSql.length} SQLQueries tổng cộng, ${qcSql.length} query liên quan QC:`);
    for (const q of qcSql.length > 0 ? qcSql : allSql.slice(0, 40)) {
      console.log(`   • SqlCode: ${q.SqlCode} | Name: ${q.SqlName}`);
    }

    // 4. Đọc thử dữ liệu mẫu và gợi ý field mapping
    console.log('\n[4/4] Kiểm tra dữ liệu mẫu và gợi ý ánh xạ cột .env...');
    const sampleTargets = [];
    if (explicitSampleEndpoint) {
      sampleTargets.push({
        type: 'udo',
        code: explicitSampleEndpoint,
        label: `UDO ${explicitSampleEndpoint}`,
        path: `/${explicitSampleEndpoint}?$top=3`,
      });
    }
    for (const q of qcSql) {
      if (q.SqlCode) {
        sampleTargets.push({
          type: 'sql',
          code: q.SqlCode,
          label: `SQLQuery ${q.SqlCode}`,
          path: `/SQLQueries('${encodeURIComponent(q.SqlCode)}')/List`,
        });
      }
    }
    for (const u of qcUdos.slice(0, 5)) {
      if (u.Code && u.Code !== explicitSampleEndpoint) {
        sampleTargets.push({
          type: 'udo',
          code: u.Code,
          tableName: u.TableName ? `@${u.TableName}` : '',
          label: `UDO ${u.Code}`,
          path: `/${encodeURIComponent(u.Code)}?$top=3`,
        });
      }
    }

    let sampleRow = null;
    let matchedTarget = null;
    for (const candidate of sampleTargets) {
      const r = await sapReq(`${baseUrl}${candidate.path}`, {
        headers: { ...authHeaders, Prefer: 'odata.maxpagesize=3' },
      });
      if (r.ok && Array.isArray(r.data?.value) && r.data.value.length > 0) {
        sampleRow = r.data.value[0];
        matchedTarget = candidate;
        console.log(`   ✅ Đọc mẫu thành công từ ${candidate.label} (${r.data.value.length} dòng).`);
        break;
      }
    }

    if (sampleRow && matchedTarget) {
      const keys = Object.keys(sampleRow);
      console.log(`\n📋 Danh sách ${keys.length} cột từ ${matchedTarget.label}:`);
      console.log('  ', keys.join(', '));

      const suggested = suggestMappings(sampleRow);
      const envUpdates = { ...suggested };
      if (matchedTarget.type === 'sql') {
        envUpdates.VITE_SAP_QC_SQL_CODE = matchedTarget.code;
      } else if (matchedTarget.type === 'udo') {
        envUpdates.VITE_SAP_QC_UDO_ENDPOINT = matchedTarget.code;
        if (matchedTarget.tableName) envUpdates.SAP_QC_TABLE_NAME = matchedTarget.tableName;
      }

      console.log('\n✨ Gợi ý cấu hình cho file .env:');
      console.log('------------------------------------------------------------');
      for (const [envKey, col] of Object.entries(envUpdates)) {
        if (col) console.log(`${envKey}=${col}`);
      }
      console.log('------------------------------------------------------------');

      if (writeEnvFlag) {
        const envPath = path.resolve(process.cwd(), '.env');
        upsertEnvKeys(envPath, envUpdates);
        console.log(`\n✅ Đã tự động ghi cấu hình SQLQuery/UDO và ánh xạ cột vào ${envPath}`);
      } else {
        console.log('\n💡 Chạy thêm cờ --write-env để tự điền luôn các dòng trên vào file .env:');
        console.log('   npm run discover-qc -- --write-env');
      }
    } else if (qcTables[0]?.TableName) {
      const suggestedTable = `@${qcTables[0].TableName}`;
      console.log(`\n💡 Tìm thấy bảng QC "${suggestedTable}" nhưng chưa có SQLQuery/UDO hoạt động.`);
      if (writeEnvFlag) {
        const envPath = path.resolve(process.cwd(), '.env');
        upsertEnvKeys(envPath, { SAP_QC_TABLE_NAME: suggestedTable });
        console.log(`✅ Đã ghi SAP_QC_TABLE_NAME=${suggestedTable} vào .env. Tiếp theo hãy chạy: npm run setup-qc-query`);
      } else {
        console.log(`   Điền SAP_QC_TABLE_NAME=${suggestedTable} vào .env (hoặc chạy: npm run discover-qc -- --write-env) rồi chạy: npm run setup-qc-query`);
      }
    } else {
      console.log(
        '   ℹ️  Chưa đọc được dòng mẫu tự động. Hãy chọn tên bảng từ danh sách trên, điền SAP_QC_TABLE_NAME vào .env rồi chạy: npm run setup-qc-query'
      );
      console.log(
        '      Hoặc đặt $env:SAP_QC_SAMPLE_ENDPOINT="<Tên_UDO>" rồi chạy lại npm run discover-qc -- --write-env.'
      );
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
