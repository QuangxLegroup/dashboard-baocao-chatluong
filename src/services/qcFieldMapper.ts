import {
  QC_INSPECTION_MAP,
  QC_PD_DETAIL_MAP,
  QC_STATUS_MAP,
} from '../constants/qcDefinitions';
import type {
  QcFieldKey,
  QcFieldMapping,
  QcInspectionCode,
  QcOrder,
  QcPdDetailCode,
  QcStatusCode,
} from '../types/qc';

// Các cột hệ thống mặc định của UDO SAP B1 — KHÔNG được dùng cho value-based auto-detect của Loại KT / Trạng thái / KSCL chi tiết
const SAP_SYSTEM_FIELDS = new Set([
  'docentry',
  'docnum',
  'series',
  'period',
  'instance',
  'loginst',
  'usersign',
  'usersign2',
  'transfered',
  'handwrtten',
  'datasource',
  'status',
  'canceled',
  'object',
  'createdate',
  'createtime',
  'updatedate',
  'updatetime',
  'requeststatus',
  'creator',
  'remark',
  'lineid',
  'visorder',
]);

const FIELD_CANDIDATES: Record<QcFieldKey, string[]> = {
  orderNo: [
    'U_OrderNo',
    'U_SoLenh',
    'U_SoPhieu',
    'U_MaPhieu',
    'U_LenhKT',
    'U_QCO',
    'U_DocNum',
    'DocNum',
    'Code',
    'DocEntry',
  ],
  inspectionType: [
    'U_InspType',
    'U_InspectionType',
    'U_LoaiKT',
    'U_LoaiKiemTra',
    'U_KieuKT',
    'U_CheckType',
    'U_TypeCheck',
    'U_QCType',
    'U_QC_Type',
    'U_Type',
    'U_Loai',
    'U_KSCL',
    'InspectionType',
  ],
  detailType: [
    'U_DetailType',
    'U_KSCLCT',
    'U_KSCLChiTiet',
    'U_KSCL_CT',
    'U_LoaiCT',
    'U_LoaiChiTiet',
    'U_ChiTietKT',
    'U_SubType',
    'U_InspDetail',
    'U_Detail',
    'U_PDType',
    'U_TypeDetail',
    'DetailType',
  ],
  status: [
    'U_Status',
    'U_QCStatus',
    'U_TrangThai',
    'U_TrangThaiLenh',
    'U_TrangThaiKT',
    'U_TinhTrang',
    'U_KetQua',
    'U_KetLuan',
    'U_Stt',
    'U_DocStatus',
    'QC_STATUS',
    'Status',
  ],
  itemCode: [
    'U_ItemCode',
    'U_MaSP',
    'U_MaVT',
    'U_MaHang',
    'U_ItemNo',
    'U_ProductCode',
    'ItemCode',
  ],
  itemName: [
    'U_ItemName',
    'U_TenSP',
    'U_TenVT',
    'U_TenHang',
    'U_ItemDesc',
    'U_Description',
    'U_ProductName',
    'ItemName',
    'ItemDescription',
    'Dscription',
  ],
  docDate: [
    'U_DocDate',
    'U_NgayKT',
    'U_NgayKiemTra',
    'U_NgayCT',
    'U_NgayLap',
    'U_Ngay',
    'U_InspDate',
    'U_Date',
    'DocDate',
    'CreateDate',
    'TaxDate',
    'PostDate',
    'UpdateDate',
  ],
  prodOrder: [
    'U_ProdOrder',
    'U_LenhSX',
    'U_MaLenhSX',
    'U_LSX',
    'U_WORef',
    'U_WO',
    'U_WorkOrder',
    'U_BaseRef',
    'U_DocNumLSX',
    'ProdOrder',
    'BaseRef',
  ],
  stageCode: [
    'U_MCongDoan',
    'U_StageCode',
    'U_Stage',
    'U_CongDoan',
    'U_MaCD',
    'U_MaCongDoan',
    'U_Operation',
    'StageCode',
  ],
  supplierCode: [
    'U_SupplierCode',
    'U_CardCode',
    'U_MaNCC',
    'U_NCCCode',
    'U_VendorCode',
    'CardCode',
  ],
  supplierName: [
    'U_SupplierName',
    'U_CardName',
    'U_TenNCC',
    'U_NCC',
    'U_VendorName',
    'CardName',
  ],
  department: [
    'U_Department',
    'U_Dept',
    'U_BoPhan',
    'U_MaBoPhan',
    'U_MaBP',
    'U_PhongBan',
    'U_Xuong',
    'U_ToSX',
    'U_Workshop',
    'U_OcrCode',
    'Department',
    'OcrCode',
  ],
  warehouse: ['U_KhoNhap', 'U_Warehouse', 'U_WhsCode', 'U_Kho', 'U_MaKho', 'U_Whs', 'WhsCode'],
  batch: [
    'U_Batch',
    'U_BatchNum',
    'U_BatchNo',
    'U_MaMe',
    'U_Me',
    'U_SoLo',
    'U_Lo',
    'U_LotNo',
    'BatchNum',
    'DistNumber',
  ],
  equipmentCode: [
    'U_EquipCode',
    'U_EquipmentCode',
    'U_MachineCode',
    'U_MaTB',
    'U_MaThietBi',
    'U_MaMay',
    'U_May',
    'U_Resource',
    'EquipmentCode',
  ],
  equipmentName: [
    'U_EquipName',
    'U_EquipmentName',
    'U_MachineName',
    'U_TenTB',
    'U_TenThietBi',
    'U_TenMay',
    'U_ThietBi',
    'EquipmentName',
  ],
  requested: [
    'U_YcNhapkho',
    'U_Requested',
    'U_IsRequested',
    'U_DaYeuCau',
    'U_YeuCauLenh',
    'U_YCLenh',
    'U_YeuCau',
    'U_ReqQty',
    'U_SLYeuCau',
    'Requested',
  ],
};

const FIELD_FUZZY_PATTERNS: Record<QcFieldKey, RegExp[]> = {
  orderNo: [/order.?no/i, /so.?lenh/i, /so.?phieu/i, /lenh.?kt/i, /qco/i],
  inspectionType: [/insp.*type/i, /loai.*k(t|iem)/i, /kieu.*k(t|iem)/i, /check.*type/i, /qc.*type/i, /phan.?loai/i],
  detailType: [/detail.*type/i, /kscl.*c(t|hi)/i, /loai.*c(t|hi.?tiet)/i, /sub.?type/i, /pd.?type/i],
  status: [/trang.?thai/i, /tinh.?trang/i, /qc.*stat/i, /ket.?qua/i, /^u_st(t|at)/i],
  itemCode: [/item.?code/i, /ma.?sp/i, /ma.?vt/i, /ma.?hang/i, /prod.*code/i],
  itemName: [/item.?name/i, /item.?desc/i, /ten.?sp/i, /ten.?vt/i, /ten.?hang/i, /prod.*name/i],
  docDate: [/ngay.*k(t|iem)/i, /ngay.*c(t|hung)/i, /insp.*date/i, /doc.?date/i, /ngay/i],
  prodOrder: [/prod.*ord/i, /lenh.?sx/i, /lsx/i, /work.?ord/i, /wo.?ref/i, /base.?ref/i],
  stageCode: [/stage/i, /cong.?doan/i, /ma.?cd/i, /oper/i],
  supplierCode: [/supp.*code/i, /card.?code/i, /ma.?ncc/i, /vend.*code/i],
  supplierName: [/supp.*name/i, /card.?name/i, /ten.?ncc/i, /vend.*name/i, /^u_ncc$/i],
  department: [/dept/i, /depart/i, /bo.?phan/i, /ma.?bp/i, /phong.?ban/i, /xuong/i, /workshop/i],
  warehouse: [/whs/i, /wareh/i, /kho/i],
  batch: [/batch/i, /ma.?me/i, /so.?lo/i, /lot.?no/i, /^u_lo$/i, /^u_me$/i],
  equipmentCode: [/equip.*code/i, /mach.*code/i, /ma.?tb/i, /ma.?thiet/i, /ma.?may/i, /^u_may$/i],
  equipmentName: [/equip.*name/i, /mach.*name/i, /ten.?tb/i, /ten.?thiet/i, /ten.?may/i, /thiet.?bi/i],
  requested: [/request/i, /yeu.?cau/i, /yc.?lenh/i, /req.?qty/i],
};

function stripDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();
}

function toStringValue(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return '';
}

export function normalizeSapDate(val: unknown): { iso: string; raw: string } {
  const raw = toStringValue(val);
  if (!raw) return { iso: '', raw: '' };

  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return { iso: `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`, raw };

  const compactMatch = raw.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compactMatch) return { iso: `${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}`, raw };

  const vnMatch = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (vnMatch) {
    return {
      iso: `${vnMatch[3]}-${vnMatch[2].padStart(2, '0')}-${vnMatch[1].padStart(2, '0')}`,
      raw,
    };
  }

  const odataMatch = raw.match(/\/Date\((\d+)\)\//);
  if (odataMatch) {
    const d = new Date(Number(odataMatch[1]));
    if (!Number.isNaN(d.getTime())) return { iso: d.toISOString().slice(0, 10), raw };
  }

  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) return { iso: parsed.toISOString().slice(0, 10), raw };
  return { iso: '', raw };
}

/** Nhận diện mã KSCL Chi tiết Phòng đo (E, SP, MSA, HC) từ tiền tố số lệnh (VD: E1493, SP0021, MSA05, HC112) */
export function inferFromOrderNoPrefix(orderNo: string): {
  inspectionCode: QcInspectionCode;
  detailCode: QcPdDetailCode;
} | null {
  const clean = orderNo.trim().toUpperCase();
  if (!clean) return null;
  if (/^MSA[-_ ]?\d/.test(clean)) return { inspectionCode: 'PD', detailCode: 'MSA' };
  if (/^SP[-_ ]?\d/.test(clean)) return { inspectionCode: 'PD', detailCode: 'SP' };
  if (/^HC[-_ ]?\d/.test(clean)) return { inspectionCode: 'PD', detailCode: 'HC' };
  if (/^E[-_ ]?\d/.test(clean)) return { inspectionCode: 'PD', detailCode: 'E' };
  if (/^PD[-_ ]?\d/.test(clean)) return { inspectionCode: 'PD', detailCode: 'OTHER' };
  if (/^SX[-_ ]?\d/.test(clean)) return { inspectionCode: 'SX', detailCode: 'OTHER' };
  if (/^(?:GC|TTGC|DKGC)[-_ ]?\d/.test(clean)) return { inspectionCode: 'G', detailCode: 'OTHER' };
  if (/^(?:TV|HBTV|RT|SR)[-_ ]?\d/.test(clean)) return { inspectionCode: 'R', detailCode: 'OTHER' };
  if (/^I[-_ ]?\d/.test(clean)) return { inspectionCode: 'I', detailCode: 'OTHER' };
  if (/^P[-_ ]?\d/.test(clean)) return { inspectionCode: 'P', detailCode: 'OTHER' };
  if (/^O[-_ ]?\d/.test(clean)) return { inspectionCode: 'O', detailCode: 'OTHER' };
  if (/^G[-_ ]?\d/.test(clean)) return { inspectionCode: 'G', detailCode: 'OTHER' };
  if (/^R[-_ ]?\d/.test(clean)) return { inspectionCode: 'R', detailCode: 'OTHER' };
  return null;
}

/** Chuẩn hóa 7 Loại kiểm tra SAP B1: I, P, O, G, R, PD (bao gồm E, SP, MSA, HC), SX */
export function classifyInspectionCode(rawVal: string): {
  code: QcInspectionCode;
  label: string;
  inferredPdDetail?: QcPdDetailCode;
} {
  const clean = rawVal.trim();
  if (!clean) return { code: 'OTHER', label: QC_INSPECTION_MAP.OTHER.name };

  // Lấy tiền tố mã nếu SAP trả dạng "PD - Kiểm soát chất lượng phòng đo" hoặc lưu thẳng mã con Phòng đo E / SP / MSA / HC
  const upper = clean.toUpperCase();
  const pdChildMatch = upper.match(/^(E|SP|MSA|HC)(?:\s*[-:|]\s*.*)?$/);
  if (pdChildMatch) {
    const dt = pdChildMatch[1] as QcPdDetailCode;
    return {
      code: 'PD',
      label: QC_INSPECTION_MAP.PD.fullLabel,
      inferredPdDetail: dt,
    };
  }

  const prefixMatch = upper.match(/^(I|P|O|G|R|PD|SX)(?:\s*[-:|]\s*.*)?$/);
  if (prefixMatch) {
    const code = prefixMatch[1] as QcInspectionCode;
    return { code, label: QC_INSPECTION_MAP[code].fullLabel };
  }
  if (/^(?:GC|TTGC|DKGC|KTDKGC)(?:\s*[-:|]\s*.*)?$/.test(upper)) {
    return { code: 'G', label: QC_INSPECTION_MAP.G.fullLabel };
  }
  if (/^(?:TV|HBTV|RT|SR|RETURN)(?:\s*[-:|]\s*.*)?$/.test(upper)) {
    return { code: 'R', label: QC_INSPECTION_MAP.R.fullLabel };
  }

  const norm = stripDiacritics(clean);
  if (norm.includes('chi so do luong') || norm.includes('do luong')) {
    return { code: 'PD', label: QC_INSPECTION_MAP.PD.fullLabel, inferredPdDetail: 'E' };
  }
  if (norm.includes('chat luong san pham')) {
    return { code: 'PD', label: QC_INSPECTION_MAP.PD.fullLabel, inferredPdDetail: 'SP' };
  }
  if (norm.includes('msa')) {
    return { code: 'PD', label: QC_INSPECTION_MAP.PD.fullLabel, inferredPdDetail: 'MSA' };
  }
  if (norm.includes('hieu chuan') || norm.includes('calib')) {
    return { code: 'PD', label: QC_INSPECTION_MAP.PD.fullLabel, inferredPdDetail: 'HC' };
  }
  if (norm.includes('phong do') || norm === 'pd') {
    return { code: 'PD', label: QC_INSPECTION_MAP.PD.fullLabel };
  }
  if (norm.includes('tra ve tu san xuat') || norm.includes('tra ve tu sx') || norm === 'sx') {
    return { code: 'SX', label: QC_INSPECTION_MAP.SX.fullLabel };
  }
  if (norm.includes('hang ban tra ve') || norm.includes('tra ve') || norm === 'r') {
    return { code: 'R', label: QC_INSPECTION_MAP.R.fullLabel };
  }
  if (norm.includes('thong tin gia cong') || norm.includes('gia cong') || norm === 'g') {
    return { code: 'G', label: QC_INSPECTION_MAP.G.fullLabel };
  }
  if (norm.includes('dau vao') || norm.includes('iqc') || norm.includes('incoming')) {
    return { code: 'I', label: QC_INSPECTION_MAP.I.fullLabel };
  }
  if (norm.includes('cong doan') || norm.includes('ipqc') || norm.includes('pqc')) {
    return { code: 'P', label: QC_INSPECTION_MAP.P.fullLabel };
  }
  if (norm.includes('dau ra') || norm.includes('oqc') || norm.includes('fqc') || norm.includes('thanh pham')) {
    return { code: 'O', label: QC_INSPECTION_MAP.O.fullLabel };
  }

  return { code: 'OTHER', label: clean };
}

/** Chuẩn hóa 4 tiêu chí KSCL Chi tiết trong Phòng đo (PD): E, SP, MSA, HC */
export function classifyPdDetailCode(rawVal: string): {
  code: QcPdDetailCode;
  label: string;
} {
  const clean = rawVal.trim();
  if (!clean) return { code: 'OTHER', label: '' };

  const upper = clean.toUpperCase();
  const prefixMatch = upper.match(/^(E|SP|MSA|HC)(?:\s*[-:|]\s*.*)?$/);
  if (prefixMatch) {
    const code = prefixMatch[1] as QcPdDetailCode;
    return { code, label: QC_PD_DETAIL_MAP[code].fullLabel };
  }

  const norm = stripDiacritics(clean);
  if (norm.includes('chi so do luong') || norm.includes('do luong')) {
    return { code: 'E', label: QC_PD_DETAIL_MAP.E.fullLabel };
  }
  if (norm.includes('chat luong san pham') || norm.includes('san pham')) {
    return { code: 'SP', label: QC_PD_DETAIL_MAP.SP.fullLabel };
  }
  if (norm.includes('msa')) {
    return { code: 'MSA', label: QC_PD_DETAIL_MAP.MSA.fullLabel };
  }
  if (norm.includes('hieu chuan') || norm.includes('calib')) {
    return { code: 'HC', label: QC_PD_DETAIL_MAP.HC.fullLabel };
  }

  return { code: 'OTHER', label: clean };
}

/** Chuẩn hóa 5 Trạng thái lệnh SAP B1: 1 (Khởi tạo), 2 (Đã kiểm tra), 3 (Đã đóng), 4 (Đang kiểm tra), 5 (Đã kiểm tra 1 phần) */
export function classifyStatusCode(rawVal: string): {
  code: QcStatusCode;
  label: string;
} {
  const clean = rawVal.trim();
  if (!clean) return { code: 'OTHER', label: QC_STATUS_MAP.OTHER.name };

  const prefixMatch = clean.match(/^([1-5])(?:\s*[-:|]\s*.*)?$/);
  if (prefixMatch) {
    const code = prefixMatch[1] as QcStatusCode;
    return { code, label: QC_STATUS_MAP[code].name };
  }

  const norm = stripDiacritics(clean);
  if (norm.includes('1 phan') || norm.includes('mot phan') || norm.includes('partial')) {
    return { code: '5', label: QC_STATUS_MAP['5'].name };
  }
  if (norm.includes('dang kiem tra') || norm.includes('in progress') || norm.includes('inspecting')) {
    return { code: '4', label: QC_STATUS_MAP['4'].name };
  }
  if (
    norm.includes('da dong') ||
    norm.includes('tu choi') ||
    norm.includes('reject') ||
    norm === 'closed' ||
    norm === 'c' ||
    norm === 'bost_close'
  ) {
    return { code: '3', label: QC_STATUS_MAP['3'].name };
  }
  if (norm.includes('da kiem tra') || norm === 'inspected' || norm === 'checked' || norm === 'done') {
    return { code: '2', label: QC_STATUS_MAP['2'].name };
  }
  if (
    norm.includes('khoi tao') ||
    norm === 'open' ||
    norm === 'o' ||
    norm === 'new' ||
    norm === 'bost_open'
  ) {
    return { code: '1', label: QC_STATUS_MAP['1'].name };
  }

  return { code: 'OTHER', label: clean };
}

function normalizeRequested(val: unknown): {
  requested: boolean;
  qty: number | null;
  display: string;
} {
  if (val === null || val === undefined || val === '') {
    return { requested: false, qty: null, display: 'Chưa YC' };
  }
  if (typeof val === 'boolean') {
    return { requested: val, qty: null, display: val ? 'Đã YC' : 'Chưa YC' };
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    if (val === 0) return { requested: false, qty: 0, display: 'Chưa YC' };
    if (val === 1) return { requested: true, qty: 1, display: 'Đã YC' };
    return { requested: val > 0, qty: val, display: val.toLocaleString('vi-VN') };
  }
  const str = String(val).trim();
  const norm = stripDiacritics(str);
  if (['y', 'yes', 'tyes', 'true', 'co', 'da yeu cau', 'x', 'checked', '1'].includes(norm)) {
    return { requested: true, qty: null, display: 'Đã YC' };
  }
  if (['n', 'no', 'tno', 'false', 'khong', 'chua', 'chua yeu cau', '0'].includes(norm)) {
    return { requested: false, qty: null, display: 'Chưa YC' };
  }
  const num = Number(str.replace(/,/g, ''));
  if (Number.isFinite(num)) {
    return { requested: num > 0, qty: num, display: num.toLocaleString('vi-VN') };
  }
  return { requested: true, qty: null, display: str };
}

const VALID_INSP_CODES = new Set(['I', 'P', 'O', 'G', 'R', 'PD', 'SX']);
const VALID_DETAIL_CODES = new Set(['E', 'SP', 'MSA', 'HC']);
const VALID_STATUS_CODES = new Set(['1', '2', '3', '4', '5']);

/**
 * Nhận diện tự động dựa trên GIÁ TRỊ thực tế của các cột U_* trong tối đa 300 dòng đầu
 * (giúp khớp ngay đúng 7 Loại KT, 4 KSCL chi tiết, 5 Trạng thái của CHECKLIST_01 dù đặt tên cột tùy biến!)
 */
function detectColumnsByValue(
  rows: Record<string, unknown>[],
  scalarColumns: string[]
): Partial<QcFieldMapping> {
  const sample = rows.slice(0, 300);
  const candidateCols = scalarColumns.filter((c) => !SAP_SYSTEM_FIELDS.has(c.toLowerCase()));
  const detected: Partial<QcFieldMapping> = {};

  let bestInsp: { col: string; score: number } | null = null;
  let bestDetail: { col: string; score: number } | null = null;
  let bestStatus: { col: string; score: number } | null = null;

  for (const col of candidateCols) {
    const vals: string[] = [];
    for (const r of sample) {
      const s = toStringValue(r[col]);
      if (s) vals.push(s);
    }
    if (vals.length === 0) continue;

    // 1. Kiểm tra cột Loại kiểm tra (I, P, O, G, R, PD/E/SP/MSA/HC, SX)
    let inspMatches = 0;
    let pdChildOnlyCount = 0;
    const inspDistinct = new Set<string>();
    for (const v of vals) {
      const cls = classifyInspectionCode(v);
      if (cls.code !== 'OTHER' && VALID_INSP_CODES.has(cls.code)) {
        inspMatches += 1;
        inspDistinct.add(cls.code);
        if (cls.inferredPdDetail) pdChildOnlyCount += 1;
      }
    }
    const inspRatio = inspMatches / vals.length;
    if (inspRatio >= 0.85 && inspMatches >= 1) {
      const nameBonus = /type|loai|kieu|kscl|insp|qc/i.test(col) ? 50 : 0;
      const coverageBonus = (vals.length / sample.length) * 60;
      const onlyPdChildPenalty =
        inspDistinct.size === 1 && inspDistinct.has('PD') && pdChildOnlyCount === inspMatches
          ? -45
          : 0;
      const score =
        inspRatio * 100 + inspDistinct.size * 20 + coverageBonus + nameBonus + onlyPdChildPenalty;
      if (!bestInsp || score > bestInsp.score) {
        bestInsp = { col, score };
      }
    }

    // 2. Kiểm tra cột KSCL Chi tiết (E, SP, MSA, HC)
    let detailMatches = 0;
    const detailDistinct = new Set<string>();
    for (const v of vals) {
      const cls = classifyPdDetailCode(v);
      if (cls.code !== 'OTHER' && VALID_DETAIL_CODES.has(cls.code)) {
        detailMatches += 1;
        detailDistinct.add(cls.code);
      }
    }
    const detailRatio = detailMatches / vals.length;
    if (detailRatio >= 0.75 && detailMatches >= 1) {
      const nameBonus = /detail|ct|chitiet|kscl|pd|sub/i.test(col) ? 50 : 0;
      const score = detailRatio * 100 + detailDistinct.size * 15 + nameBonus;
      if (!bestDetail || score > bestDetail.score) {
        bestDetail = { col, score };
      }
    }

    // 3. Kiểm tra cột Trạng thái lệnh (1, 2, 3, 4, 5) — tránh nhầm cột số lượng / mã số
    if (!/qty|sl|soluong|so_luong|count|num|entry|line|order|lot|batch|me|ngay|date|time/i.test(col)) {
      let statusMatches = 0;
      const statusDistinct = new Set<string>();
      for (const v of vals) {
        const cls = classifyStatusCode(v);
        if (cls.code !== 'OTHER' && VALID_STATUS_CODES.has(cls.code)) {
          statusMatches += 1;
          statusDistinct.add(cls.code);
        }
      }
      const statusRatio = statusMatches / vals.length;
      if (statusRatio >= 0.92 && statusMatches >= 1) {
        const nameBonus = /stat|stt|trang|tinh|tt|status|ketqua/i.test(col) ? 80 : 0;
        const score = statusRatio * 100 + statusDistinct.size * 10 + nameBonus;
        if (!bestStatus || score > bestStatus.score) {
          bestStatus = { col, score };
        }
      }
    }
  }

  if (bestInsp) detected.inspectionType = bestInsp.col;
  if (bestDetail && bestDetail.col !== bestInsp?.col) detected.detailType = bestDetail.col;
  if (bestStatus && bestStatus.col !== bestInsp?.col && bestStatus.col !== bestDetail?.col) {
    detected.status = bestStatus.col;
  }

  return detected;
}

export function autoDetectFieldMapping(
  columns: string[],
  currentMapping?: Partial<QcFieldMapping>,
  sampleRows?: Record<string, unknown>[]
): QcFieldMapping {
  const scalarColumns = columns.filter(
    (c) => !c.startsWith('odata.') && !c.startsWith('@odata.') && !/Collection$/i.test(c)
  );
  const lowerMap = new Map<string, string>(scalarColumns.map((c) => [c.toLowerCase(), c]));
  const valueDetected =
    sampleRows && sampleRows.length > 0 ? detectColumnsByValue(sampleRows, scalarColumns) : {};

  const result = {} as QcFieldMapping;

  for (const key of Object.keys(FIELD_CANDIDATES) as QcFieldKey[]) {
    // 1) Ưu tiên ánh xạ tường minh từ .env CHỈ KHI cột đó thực sự tồn tại trong dữ liệu trả về.
    //    Nếu .env còn giữ tên cột cũ của bảng khác (VD: Code / U_Status / CreateDate khi dữ liệu là FQM0301 dùng U_OrderNo / U_TrangThai / U_DocDate)
    //    -> tự động rơi xuống bước nhận diện chuẩn để không bị mất trạng thái lệnh / ngày chứng từ!
    const existing = currentMapping?.[key]?.trim();
    if (existing) {
      const exactMatch = lowerMap.get(existing.toLowerCase());
      if (exactMatch) {
        result[key] = exactMatch;
        continue;
      }
      if (lowerMap.size === 0) {
        result[key] = existing;
        continue;
      }
    }

    // 2) Với 3 cột nghiệp vụ cốt lõi (inspectionType, detailType, status), ưu tiên nhận diện theo giá trị chuẩn SAP (I/P/O/G/R/PD/SX, E/SP/MSA/HC, 1..5)
    //    để KHÔNG bị nhầm sang cột hệ thống Status='O' của UDO SAP B1!
    if (valueDetected[key]) {
      result[key] = valueDetected[key]!;
      continue;
    }

    // 3) Khớp tên cột chuẩn
    let matched = '';
    for (const candidate of FIELD_CANDIDATES[key]) {
      const found = lowerMap.get(candidate.toLowerCase());
      if (found) {
        matched = found;
        break;
      }
    }

    // 4) Khớp mờ theo regex tên cột tiếng Việt / SAP UDF
    if (!matched) {
      const patterns = FIELD_FUZZY_PATTERNS[key] || [];
      for (const re of patterns) {
        const fuzzy = scalarColumns.find((col) => re.test(col));
        if (fuzzy) {
          matched = fuzzy;
          break;
        }
      }
    }

    if (!matched) {
      const token = key.toLowerCase();
      const fuzzy = scalarColumns.find((col) =>
        col.toLowerCase().replace(/[^a-z0-9]/g, '').includes(token)
      );
      if (fuzzy) matched = fuzzy;
    }
    result[key] = matched;
  }

  return result;
}

export function mapSapRowsToQcOrders(
  rows: Record<string, unknown>[],
  mapping: QcFieldMapping
): QcOrder[] {
  if (rows.length === 0) return [];

  const keySet = new Set<string>();
  for (const r of rows.slice(0, 10)) {
    for (const k of Object.keys(r)) keySet.add(k);
  }
  const resolvedMapping = autoDetectFieldMapping(Array.from(keySet), mapping, rows);

  return rows.map((row, idx) => {
    const pick = (key: QcFieldKey) => {
      const col = resolvedMapping[key];
      return col ? row[col] : undefined;
    };

    const isFqm0301Engine = row.U_SourceMode === 'FQM0301';
    const rawOrderNo = toStringValue(pick('orderNo'));
    const orderNo = rawOrderNo || (isFqm0301Engine ? '' : `QC-${idx + 1}`);
    const inspRaw = toStringValue(pick('inspectionType'));
    const detailRaw = toStringValue(pick('detailType'));
    let insp = classifyInspectionCode(inspRaw);
    let detail = classifyPdDetailCode(detailRaw);

    // 1) Nếu cột Loại kiểm tra lưu trực tiếp 4 mã con Phòng đo (E, SP, MSA, HC) -> tự gắn cả PD + detailCode!
    if (insp.inferredPdDetail && detail.code === 'OTHER') {
      detail = {
        code: insp.inferredPdDetail,
        label: QC_PD_DETAIL_MAP[insp.inferredPdDetail].fullLabel,
      };
    }

    // 2) Nếu cột Loại kiểm tra trống/OTHER nhưng cột KSCL Chi tiết có mã Phòng đo (E, SP, MSA, HC) -> tự xếp vào PD!
    if (insp.code === 'OTHER' && detail.code !== 'OTHER') {
      insp = { code: 'PD', label: QC_INSPECTION_MAP.PD.fullLabel };
    }

    // 3) Fallback theo tiền tố số lệnh trên FQM03 (VD: E1493 -> PD + E, SP001 -> PD + SP, MSA01 -> PD + MSA, HC01 -> PD + HC)
    const fromPrefix = orderNo ? inferFromOrderNoPrefix(orderNo) : null;
    if (fromPrefix) {
      if (insp.code === 'OTHER') {
        insp = {
          code: fromPrefix.inspectionCode,
          label: QC_INSPECTION_MAP[fromPrefix.inspectionCode].fullLabel,
        };
      }
      if (insp.code === 'PD' && detail.code === 'OTHER' && fromPrefix.detailCode !== 'OTHER') {
        detail = {
          code: fromPrefix.detailCode,
          label: QC_PD_DETAIL_MAP[fromPrefix.detailCode].fullLabel,
        };
      }
    }

    const statusRaw = toStringValue(pick('status'));
    const status = classifyStatusCode(statusRaw);

    const itemCode = toStringValue(pick('itemCode'));
    const itemName = toStringValue(pick('itemName'));
    const dateInfo = normalizeSapDate(pick('docDate'));
    const filterDateInfo = normalizeSapDate(row.U_FilterDate);
    const prodOrder = toStringValue(pick('prodOrder'));
    const stageCode = toStringValue(pick('stageCode'));
    const supplierCode = toStringValue(pick('supplierCode'));
    const supplierName = toStringValue(pick('supplierName'));
    const department = toStringValue(pick('department'));
    const warehouse = toStringValue(pick('warehouse'));
    const batch = toStringValue(pick('batch'));
    const equipmentCode = toStringValue(pick('equipmentCode'));
    const equipmentName = toStringValue(pick('equipmentName'));
    const reqInfo = normalizeRequested(pick('requested'));
    const rawTxnQty = row.U_Quantity ?? row.Quantity ?? row.quantity;
    const parsedTxnQty =
      typeof rawTxnQty === 'number'
        ? rawTxnQty
        : Number(String(rawTxnQty ?? '').trim().replace(/,/g, ''));
    const quantity = Number.isFinite(parsedTxnQty) ? Math.max(0, parsedTxnQty) : 0;
    const targetWarehouse = toStringValue(row.U_WhsCode2 ?? row.WhsCode2);

    return {
      id: orderNo ? `${orderNo}-${idx}` : `PENDING-${idx}`,
      orderNo,
      inspectionCode: insp.code,
      inspectionType: insp.label,
      inspectionRaw: inspRaw,
      detailCode: detail.code,
      detailType: detail.label,
      detailRaw,
      statusCode: status.code,
      status: status.label,
      statusRaw,
      itemCode,
      itemName,
      docDate: dateInfo.iso,
      filterDate: filterDateInfo.iso || dateInfo.iso,
      docDateRaw: dateInfo.raw,
      prodOrder,
      stageCode,
      supplierCode,
      supplierName,
      department,
      warehouse,
      batch,
      equipmentCode,
      equipmentName,
      requested: reqInfo.requested,
      requestedQty: reqInfo.qty,
      requestedDisplay: reqInfo.display,
      quantity,
      targetWarehouse,
      raw: row,
    };
  });
}

export function countMatchedColumns(
  columns: string[],
  mapping: QcFieldMapping,
  sampleRows?: Record<string, unknown>[]
): number {
  const detected = autoDetectFieldMapping(columns, mapping, sampleRows);
  return Object.values(detected).filter(Boolean).length;
}
