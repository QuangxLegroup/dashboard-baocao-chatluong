import { slugifyDepartmentName } from '../config/routes';
import { DEFAULT_PPM_TARGET, QUALITY_NOTICE_MAP } from '../constants/qcDefinitions';
import type {
  DepartmentFieldMode,
  DepartmentLineSummary,
  DepartmentPpmDenominatorMode,
  DepartmentPpmMetric,
  MesDailyRollup,
  MesLookupMaps,
  MesOperationalTask,
  NoticeDepartmentMatchSource,
  QualityNotice,
  QualityNoticeDailyPoint,
  QualityNoticeFieldKey,
  QualityNoticeFieldMapping,
  QualityNoticeFilterState,
  QualityNoticeSummary,
  QualityNoticeTypeCode,
} from '../types/qc';
import { deduplicateMesOutputTasks } from './mesQuantity';
import { resolveDateBounds } from '../utils/qcAnalytics';

function stripDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

function toStr(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return '';
}

export function parseNgNumber(val: unknown): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (val === null || val === undefined) return 0;
  let s = String(val).trim();
  if (!s) return 0;
  s = s.replace(/\s+/g, '');
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma > -1 && lastDot > -1) {
    if (lastComma > lastDot) {
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
  } else if (lastComma > -1) {
    const parts = s.split(',');
    const isThousands =
      parts.length > 1 &&
      parts.slice(1).every((p) => /^\d{3}$/.test(p)) &&
      /^-?\d{1,3}$/.test(parts[0]);
    s = isThousands ? s.replace(/,/g, '') : s.replace(',', '.');
  }
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function normalizeNoticeDate(val: unknown): { iso: string; raw: string } {
  const raw = toStr(val);
  if (!raw) return { iso: '', raw: '' };

  const ymd = raw.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
  if (ymd) {
    return {
      iso: `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`,
      raw,
    };
  }
  const compact = raw.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact) {
    return { iso: `${compact[1]}-${compact[2]}-${compact[3]}`, raw };
  }
  const dmy = raw.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/);
  if (dmy) {
    const year = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    return {
      iso: `${year}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`,
      raw,
    };
  }
  return { iso: '', raw };
}

/**
 * Chuẩn hóa 3 Loại thông báo chất lượng trên SAP B1 (@GNSPL):
 *  1 - Sự cố từ khách hàng
 *  2 - Sự cố từ NCC
 *  3 - Sự cố nội bộ
 */
export function classifyQualityNoticeType(rawVal: string): {
  code: QualityNoticeTypeCode;
  label: string;
} {
  const clean = rawVal.trim();
  if (!clean) return { code: 'OTHER', label: QUALITY_NOTICE_MAP.OTHER.name };

  const prefixMatch = clean.match(/^([1-3])(?:\s*[-:|]\s*.*)?$/);
  if (prefixMatch) {
    const code = prefixMatch[1] as Exclude<QualityNoticeTypeCode, 'OTHER'>;
    return { code, label: QUALITY_NOTICE_MAP[code].name };
  }

  const norm = stripDiacritics(clean);
  if (norm.includes('khach hang') || norm.includes('customer') || norm === 'kh') {
    return { code: '1', label: QUALITY_NOTICE_MAP['1'].name };
  }
  if (norm.includes('ncc') || norm.includes('nha cung cap') || norm.includes('supplier') || norm.includes('vendor')) {
    return { code: '2', label: QUALITY_NOTICE_MAP['2'].name };
  }
  if (norm.includes('noi bo') || norm.includes('internal') || norm === 'nb') {
    return { code: '3', label: QUALITY_NOTICE_MAP['3'].name };
  }

  return { code: 'OTHER', label: clean };
}

const SAP_SYSTEM_EXCLUDED = new Set([
  'docentry',
  'docnum',
  'period',
  'instance',
  'series',
  'handwrtten',
  'canceled',
  'object',
  'loginst',
  'usersign',
  'transfered',
  'createtime',
  'updatetime',
  'datasource',
  'requeststatus',
  'creator',
  'lineid',
  'visorder',
]);

// Ưu tiên tên UDF thực tế của @GNSPL trên SAP B1 LeGroup (U_sothongbao là dropdown Loại thông báo!)
const NOTICE_FIELD_CANDIDATES: Record<QualityNoticeFieldKey, string[]> = {
  code: ['Code', 'DocNum', 'DocEntry', 'U_Code', 'U_MaTB', 'Name'],
  noticeType: [
    'U_sothongbao',
    'U_SoThongBao',
    'U_LoaiThongBao',
    'U_LoaiTB',
    'U_LoaiSuCo',
    'U_Loai',
    'U_Type',
    'U_NoticeType',
    'U_PhanLoaiTB',
  ],
  ngQuantity: [
    'U_SoLuong',
    'U_Soluong',
    'U_soluong',
    'U_SL',
    'U_SLNG',
    'U_SoLuongNG',
    'U_SoLuongLoi',
    'U_Qty',
    'U_Quantity',
    'U_QuantityNG',
    'Quantity',
  ],
  itemCode: ['U_ItemCode', 'U_MaSP', 'U_MaSanPham', 'U_MSP', 'U_ProductCode', 'ItemCode'],
  itemName: ['U_ItemName', 'U_TenSP', 'U_TenSanPham', 'U_TSP', 'U_ProductName', 'ItemName'],
  issueDate: [
    'U_datephatsinh',
    'U_DatePhatSinh',
    'U_datephatsinhloi',
    'U_DatePhatSinhLoi',
    'U_DatePS',
    'U_NgayPhatSinh',
    'U_NgayPhatSinhLoi',
    'U_NgayPS',
    'U_NgayLoi',
    'U_NgayPSLoi',
    'U_IssueDate',
    'U_NgayTB',
  ],
  receivedDate: [
    'U_datenhan',
    'U_DateNhan',
    'U_datenhantt',
    'U_DateNhanTT',
    'U_datenhanthongtin',
    'U_DateNhanThongTin',
    'U_NgayNhan',
    'U_NgayNhanTT',
    'U_NgayNhanThongTin',
    'U_ReceivedDate',
  ],
  resolvedDate: [
    'U_dategiaiquyet',
    'U_DateGiaiQuyet',
    'U_dategiaiquyetloi',
    'U_DateGiaiQuyetLoi',
    'U_DateGQ',
    'U_NgayGiaiQuyet',
    'U_NgayGQLoi',
    'U_NgayGQ',
    'U_ResolvedDate',
  ],
  status: ['U_TrangThai', 'U_Status', 'Status'],
  reportDept: [
    'U_PhongBanTB',
    'U_PBThongBao',
    'U_PhongBanThongBao',
    'U_PB_TB',
    'U_PhongBan_TB',
    'U_BoPhanTB',
    'U_BoPhanThongBao',
    'U_BP_TB',
    'U_PBTB',
    'U_BPTB',
    'U_PhongBan',
    'U_BoPhan',
    'U_Department',
    'U_Dept',
  ],
  receiveDept: [
    'U_PhongBanTN',
    'U_PBTiepNhan',
    'U_PhongBanTiepNhan',
    'U_PB_TN',
    'U_PhongBan_TN',
    'U_BoPhanTN',
    'U_BoPhanTiepNhan',
    'U_BP_TN',
    'U_PBTN',
    'U_BPTN',
  ],
  resolveDept: [
    'U_PhongBanGQ',
    'U_PBGiaiQuyet',
    'U_PhongBanGiaiQuyet',
    'U_PBGQLoi',
    'U_PhongBanGQLoi',
    'U_PB_GQ',
    'U_PhongBan_GQ',
    'U_BoPhanGQ',
    'U_BoPhanGiaiQuyet',
    'U_BP_GQ',
    'U_PBGQ',
    'U_BPGQ',
    'U_Xuong',
    'U_PhanXuong',
    'U_Division',
  ],
  partner: ['U_DoiTac', 'U_DoiTacTB', 'U_CardName', 'U_CardCode', 'U_NCC', 'U_KhachHang', 'CardName'],
  stageCode: ['U_CongDoan', 'U_MaCD', 'U_MCongDoan', 'U_Stage'],
  prodOrder: ['U_ProductionOrder', 'U_ProdOrder', 'U_MaLenhSX', 'U_LenhSX', 'U_LSX'],
  problemDesc: ['U_MoTa', 'U_MoTaVanDe', 'U_Mota', 'U_VanDe', 'U_NoiDung', 'U_Problem', 'U_Description', 'Remark'],
};

const NOTICE_FUZZY_REGEX: Partial<Record<QualityNoticeFieldKey, RegExp[]>> = {
  noticeType: [/sothongbao/i, /loai.?t(hong)?b/i, /loai.?su.?co/i, /notice.?type/i],
  ngQuantity: [/so.?luong/i, /\bsl\b/i, /sl.?ng/i, /qty/i, /quant/i, /ng.?qty/i],
  itemCode: [/ma.?s(an)?p/i, /item.?code/i],
  itemName: [/ten.?s(an)?p/i, /item.?name/i, /dscription/i],
  issueDate: [/(?:date|ngay).?p(?:hat)?.?s/i, /(?:date|ngay).?loi/i, /phat.?sinh/i, /issue.?date/i],
  receivedDate: [/(?:date|ngay).?nhan/i, /receiv.?date/i],
  resolvedDate: [/(?:date|ngay).?g(?:iai)?.?q/i, /resolv.?date/i],
  status: [/trang.?thai/i, /u_status/i],
  reportDept: [
    /^u_?(?:phong.?ban|bo.?phan|don.?vi|pb|bp|dv|dept).*(?:tb|thong.?bao|report)/i,
    /^u_?(?:tb|thong.?bao).*(?:phong.?ban|bo.?phan|don.?vi|pb|bp|dv|dept)/i,
    /^u_?(?:phong.?ban|bo.?phan|don.?vi|department|dept)$/i,
  ],
  receiveDept: [
    /^u_?(?:phong.?ban|bo.?phan|don.?vi|pb|bp|dv|dept).*(?:tn|tiep.?nhan|nhan|receiv)/i,
    /^u_?(?:tn|tiep.?nhan).*(?:phong.?ban|bo.?phan|don.?vi|pb|bp|dv|dept)/i,
  ],
  resolveDept: [
    /^u_?(?:phong.?ban|bo.?phan|don.?vi|pb|bp|dv|dept).*(?:gq|giai.?quyet|xu.?ly|resolv)/i,
    /^u_?(?:gq|giai.?quyet).*(?:phong.?ban|bo.?phan|don.?vi|pb|bp|dv|dept)/i,
    /^u_?(?:phan.?xuong|xuong|division)$/i,
  ],
  partner: [/doi.?tac/i, /card.?name/i, /card.?code/i, /ncc/i, /khach/i],
  stageCode: [/cong.?doan/i, /ma.?cd/i],
  prodOrder: [/prod(uction)?.?order/i, /lenh.?sx/i],
  problemDesc: [/mo.?ta/i, /van.?de/i, /problem/i, /noi.?dung/i],
};

const NOTICE_SYSTEM_DATE_FALLBACKS: Partial<Record<QualityNoticeFieldKey, string[]>> = {
  issueDate: ['CreateDate', 'DocDate'],
  receivedDate: ['CreateDate'],
  resolvedDate: ['UpdateDate'],
};

const DEPT_FIELD_KEYS = new Set<QualityNoticeFieldKey>([
  'reportDept',
  'receiveDept',
  'resolveDept',
]);

// Cấm tuyệt đối các cột ngày/giờ/người/số lượng/mô tả/phòng ngừa bị nhận nhầm làm cột Bộ phận
const FORBIDDEN_DEPT_COL_RE =
  /(?:ngay|date|time|gio|nguoi|user|person|nhan.?vien|so.?luong|qty|quant|mota|mo.?ta|desc|remark|trang.?thai|status|phe.?duyet|lay.?hang|phan.?loai|sothongbao|loai|item|san.?pham|lenh|order|receipt|delivery|issue|cong.?doan|stage|doi.?tac|partner|card|nguyen.?nhan|giai.?phap|bien.?phap|khac.?phuc|phong.?ngua|bao.?cao|tra.?hang|tra.?loi|file|attach)/i;

export function isDateLikeString(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  if (/^\d{4}[-./]\d{1,2}[-./]\d{1,2}(?:[T\s].*)?$/.test(s)) return true;
  if (/^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}(?:[T\s].*)?$/.test(s)) return true;
  if (/^\d{8}$/.test(s)) return true;
  return false;
}

export function sanitizeDepartmentValue(raw: unknown): string {
  const s = toStr(raw);
  if (!s) return '';
  if (s.length > 80) return '';
  if (isDateLikeString(s)) return '';
  if (/^-?\d+(?:[.,\s]\d+)*$/.test(s)) return '';
  if (/^[-/_.]+$/.test(s) || /^(?:null|undefined|none|n\/a)$/i.test(s)) return '';
  return s;
}

function isValidDepartmentColumn(
  col: string,
  sample: Record<string, unknown>[],
  claimedCols: Set<string>
): boolean {
  if (!col || claimedCols.has(col.toLowerCase())) return false;
  if (FORBIDDEN_DEPT_COL_RE.test(col)) return false;

  const nonEmptyVals = sample.map((r) => toStr(r[col])).filter(Boolean);
  if (nonEmptyVals.length === 0) return true;

  let invalidCount = 0;
  for (const v of nonEmptyVals) {
    if (!sanitizeDepartmentValue(v)) invalidCount += 1;
  }
  // Nếu >= 40% giá trị mẫu là ngày tháng / số thuần / mô tả dài -> không phải cột bộ phận
  return invalidCount / nonEmptyVals.length < 0.4;
}

export function autoDetectNoticeMapping(
  columns: string[],
  rows: Record<string, unknown>[],
  overrideMapping?: QualityNoticeFieldMapping
): Record<QualityNoticeFieldKey, string> {
  const scalarCols = columns.filter((col) => {
    if (col.startsWith('odata.') || col.startsWith('@odata.') || /Collection$/i.test(col)) {
      return false;
    }
    const sampleVal = rows[0]?.[col];
    return !Array.isArray(sampleVal) && (sampleVal === null || typeof sampleVal !== 'object');
  });

  const lowerMap = new Map<string, string>();
  for (const col of scalarCols) lowerMap.set(col.toLowerCase(), col);

  const sample = rows.slice(0, 200);
  const candidateUserCols = scalarCols.filter((c) => !SAP_SYSTEM_EXCLUDED.has(c.toLowerCase()));

  // Nhận diện cột Loại thông báo dựa trên GIÁ TRỊ (1/2/3 hoặc 'sự cố từ khách hàng/ncc/nội bộ')
  let valueDetectedType = '';
  let bestTypeScore = -1;
  for (const col of candidateUserCols) {
    const colLower = col.toLowerCase();
    // Không bao giờ nhận nhầm cột trạng thái / phê duyệt làm Loại thông báo (1/2/3)
    if (/^(?:u_)?(?:trangthai|status|pheduyet|layhang)$/i.test(colLower)) continue;
    const vals = sample.map((r) => toStr(r[col])).filter(Boolean);
    if (vals.length === 0) continue;
    let matches = 0;
    const distinct = new Set<string>();
    for (const v of vals) {
      const cls = classifyQualityNoticeType(v);
      if (cls.code !== 'OTHER') {
        matches += 1;
        distinct.add(cls.code);
      }
    }
    const ratio = matches / vals.length;
    if (ratio >= 0.7 && matches >= 1) {
      const nameBonus =
        colLower === 'u_sothongbao'
          ? 80
          : /loai|thongbao|suco|type/i.test(colLower)
            ? 45
            : /trangthai|status|pheduyet|layhang/i.test(colLower)
              ? -40
              : 0;
      const score = ratio * 100 + distinct.size * 20 + nameBonus;
      if (score > bestTypeScore) {
        bestTypeScore = score;
        valueDetectedType = col;
      }
    }
  }

  // Nhận diện cột Số lượng NG dựa trên tên + giá trị số dương
  let valueDetectedQty = '';
  let bestQtyScore = -1;
  for (const col of candidateUserCols) {
    const colLower = col.toLowerCase();
    if (
      colLower === valueDetectedType.toLowerCase() ||
      /date|ngay|time|code|name|status|trangthai|po|so|order|entry|num|doc|dept|phong|mota|desc|workstation|machine|thietbi|khuon|(?:^|_)id$/i.test(
        colLower
      )
    ) {
      continue;
    }
    const vals = sample.map((r) => r[col]).filter((v) => v !== null && v !== undefined && String(v).trim() !== '');
    if (vals.length === 0) continue;
    const nums = vals.map((v) => parseNgNumber(v));
    const numericCount = vals.filter((v) => {
      const s = String(v).trim();
      return /^-?\d+(?:[.,]\d+)*$/.test(s);
    }).length;
    if (numericCount / vals.length < 0.8) continue;
    const maxVal = Math.max(0, ...nums);
    const hasPositive = nums.some((n) => n > 0);
    const nameMatch = /so.?luong|qty|quant|\bsl\b|sl.?ng|sl.?loi/i.test(colLower);
    if (!nameMatch && !hasPositive) continue;
    const score = (nameMatch ? 120 : 20) + (hasPositive ? 30 : 0) + (maxVal > 3 ? 25 : 0);
    if (score > bestQtyScore) {
      bestQtyScore = score;
      valueDetectedQty = col;
    }
  }

  // Giải quyết các cột ngày/số/nội dung TRƯỚC để đánh dấu vào claimedCols, tránh cột bộ phận lấy nhầm
  const allKeys = Object.keys(NOTICE_FIELD_CANDIDATES) as QualityNoticeFieldKey[];
  const orderedKeys: QualityNoticeFieldKey[] = [
    ...allKeys.filter((k) => !DEPT_FIELD_KEYS.has(k)),
    ...allKeys.filter((k) => DEPT_FIELD_KEYS.has(k)),
  ];

  const resolved = {} as Record<QualityNoticeFieldKey, string>;
  const claimedNonDeptCols = new Set<string>();
  const claimedDeptCols = new Set<string>();

  for (const key of orderedKeys) {
    const isDeptKey = DEPT_FIELD_KEYS.has(key);
    const explicit = overrideMapping?.[key]?.trim();
    if (explicit) {
      const chosen = lowerMap.get(explicit.toLowerCase()) || explicit;
      resolved[key] = chosen;
      if (isDeptKey) claimedDeptCols.add(chosen.toLowerCase());
      else claimedNonDeptCols.add(chosen.toLowerCase());
      continue;
    }

    if (key === 'noticeType' && valueDetectedType) {
      resolved[key] = valueDetectedType;
      claimedNonDeptCols.add(valueDetectedType.toLowerCase());
      continue;
    }

    const canUseCol = (col: string): boolean => {
      if (!isDeptKey) return true;
      if (claimedDeptCols.has(col.toLowerCase())) return false;
      return isValidDepartmentColumn(col, sample, claimedNonDeptCols);
    };

    let matched = '';
    for (const cand of NOTICE_FIELD_CANDIDATES[key]) {
      const hit = lowerMap.get(cand.toLowerCase());
      if (hit && canUseCol(hit)) {
        matched = hit;
        break;
      }
    }

    if (!matched) {
      const patterns = NOTICE_FUZZY_REGEX[key] || [];
      for (const re of patterns) {
        const hit = candidateUserCols.find((col) => re.test(col) && canUseCol(col));
        if (hit) {
          matched = hit;
          break;
        }
      }
    }

    if (!matched && key === 'ngQuantity' && valueDetectedQty) {
      matched = valueDetectedQty;
    }

    if (!matched && NOTICE_SYSTEM_DATE_FALLBACKS[key]) {
      for (const sysCand of NOTICE_SYSTEM_DATE_FALLBACKS[key]!) {
        const hit = lowerMap.get(sysCand.toLowerCase());
        if (hit) {
          matched = hit;
          break;
        }
      }
    }

    resolved[key] = matched;
    if (matched) {
      if (isDeptKey) claimedDeptCols.add(matched.toLowerCase());
      else claimedNonDeptCols.add(matched.toLowerCase());
    }
  }

  return resolved;
}

export function mapSapRowsToQualityNotices(
  rows: Record<string, unknown>[],
  overrideMapping?: QualityNoticeFieldMapping
): {
  notices: QualityNotice[];
  resolvedMapping: Record<QualityNoticeFieldKey, string>;
} {
  const keySet = new Set<string>();
  for (const r of rows.slice(0, 15)) {
    for (const k of Object.keys(r)) keySet.add(k);
  }
  const resolvedMapping = autoDetectNoticeMapping(Array.from(keySet), rows, overrideMapping);

  const notices: QualityNotice[] = rows.map((row, idx) => {
    const pick = (k: QualityNoticeFieldKey) => {
      const col = resolvedMapping[k];
      return col ? row[col] : undefined;
    };

    const code = toStr(pick('code')) || toStr(row.Code) || toStr(row.DocEntry) || `TB-${idx + 1}`;
    const noticeTypeRaw = toStr(pick('noticeType'));
    const typeCls = classifyQualityNoticeType(noticeTypeRaw);
    const ngQuantity = parseNgNumber(pick('ngQuantity'));

    const issueParsed = normalizeNoticeDate(pick('issueDate'));
    const receivedParsed = normalizeNoticeDate(pick('receivedDate'));
    const createParsed = normalizeNoticeDate(row.CreateDate ?? row.DocDate);
    const resolvedParsed = normalizeNoticeDate(pick('resolvedDate'));

    const hasCustomIssueDateCol =
      Boolean(resolvedMapping.issueDate) &&
      !/^(?:CreateDate|DocDate)$/i.test(resolvedMapping.issueDate);

    // Nếu bảng đã có cột Ngày phát sinh riêng (VD: U_datephatsinh) thì lấy đúng giá trị cột đó,
    // tuyệt đối không lấy CreateDate ghi đè lên khi ô Ngày phát sinh trên SAP bị để trống!
    const effectiveIso = hasCustomIssueDateCol
      ? issueParsed.iso
      : issueParsed.iso || receivedParsed.iso || createParsed.iso;
    const effectiveRaw = hasCustomIssueDateCol
      ? issueParsed.raw
      : issueParsed.raw || receivedParsed.raw || createParsed.raw;

    // Đọc thêm danh sách phòng ban từ bảng con GNSPLROW3Collection nếu có trên @GNSPL (lọc bỏ tuyệt đối ngày/số/phòng ngừa)
    const extraDepts: string[] = [];
    for (const [k, v] of Object.entries(row)) {
      if (!/GNSPLROW3/i.test(k) || !Array.isArray(v)) continue;
      for (const child of v) {
        if (!child || typeof child !== 'object') continue;
        for (const [ck, cv] of Object.entries(child as Record<string, unknown>)) {
          if (FORBIDDEN_DEPT_COL_RE.test(ck)) continue;
          if (/(?:phong.?ban|bo.?phan|dept|division|xuong|^u_?(?:pb|bp))/i.test(ck)) {
            const s = sanitizeDepartmentValue(cv);
            if (s && !extraDepts.includes(s)) extraDepts.push(s);
          }
        }
      }
    }

    return {
      id: `${code}-${idx}`,
      code,
      noticeTypeCode: typeCls.code,
      noticeTypeLabel: typeCls.label,
      noticeTypeRaw,
      ngQuantity,
      itemCode: toStr(pick('itemCode')),
      itemName: toStr(pick('itemName')),
      issueDate: effectiveIso,
      issueDateRaw: effectiveRaw,
      receivedDate: receivedParsed.iso,
      resolvedDate: resolvedParsed.iso,
      status: toStr(pick('status')),
      reportDept: sanitizeDepartmentValue(pick('reportDept')),
      receiveDept: sanitizeDepartmentValue(pick('receiveDept')),
      resolveDept: sanitizeDepartmentValue(pick('resolveDept')),
      extraDepts,
      partner: toStr(pick('partner')),
      stageCode: toStr(pick('stageCode')),
      prodOrder: toStr(pick('prodOrder')),
      problemDesc: toStr(pick('problemDesc')),
      raw: row,
    };
  });

  return { notices, resolvedMapping };
}

export function filterQualityNotices(
  notices: QualityNotice[],
  filters: QualityNoticeFilterState
): QualityNotice[] {
  const q = filters.search.trim().toLowerCase();
  const { from, to } = resolveDateBounds(
    filters.datePreset,
    filters.dateFrom,
    filters.dateTo,
    filters.dateMonth,
    filters.dateYear
  );

  return notices.filter((n) => {
    if (filters.noticeTypeCode !== 'ALL' && n.noticeTypeCode !== filters.noticeTypeCode) {
      return false;
    }
    if ((from || to) && !n.issueDate) return false;
    if (from && n.issueDate < from) return false;
    if (to && n.issueDate > to) return false;
    if (q) {
      const hay = [
        n.code,
        n.noticeTypeLabel,
        n.itemCode,
        n.itemName,
        n.partner,
        n.reportDept,
        n.receiveDept,
        n.resolveDept,
        n.stageCode,
        n.prodOrder,
        n.problemDesc,
        n.status,
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/**
 * Tỷ lệ PPM = Số hàng lỗi / Tổng sản lượng (đã gồm hàng lỗi) × 1.000.000.
 * `totalProducedQuantity` lấy từ MES; không cộng NG lần nữa vào mẫu số.
 */
export function calculatePpm(ngQuantity: number, totalProducedQuantity: number): number | null {
  if (!Number.isFinite(totalProducedQuantity) || totalProducedQuantity <= 0) return null;
  const ng = Number.isFinite(ngQuantity) && ngQuantity > 0 ? ngQuantity : 0;
  return (ng * 1_000_000) / totalProducedQuantity;
}

/** Ngân sách NG tối đa khi mẫu số đã là tổng sản lượng gồm NG. */
export function calculateMaxAllowedNg(
  totalProducedQuantity: number,
  targetPpm: number
): number | null {
  if (!Number.isFinite(totalProducedQuantity) || totalProducedQuantity <= 0) return null;
  if (!Number.isFinite(targetPpm) || targetPpm <= 0 || targetPpm >= 1_000_000) return null;
  return (targetPpm * totalProducedQuantity) / 1_000_000;
}

function isCanceledMesTask(state: string): boolean {
  const st = String(state || '').trim().toLowerCase();
  return Boolean(st && (st.includes('reject') || st.includes('abandon') || st.includes('cancel')));
}

function isFinishedMesTask(state: string): boolean {
  const st = String(state || '').trim().toLowerCase();
  return Boolean(st && (st.includes('finish') || st.includes('complet') || st.includes('closed')));
}

export function filterMesTasksByDateRange(
  tasks: MesOperationalTask[],
  options: {
    matchDateRange: boolean;
    dateFrom: string;
    dateTo: string;
    onlyOpen?: boolean;
  }
): MesOperationalTask[] {
  if (!tasks || tasks.length === 0) return [];
  const hasDateRange = Boolean(options.matchDateRange && (options.dateFrom || options.dateTo));

  return tasks.filter((t) => {
    if (isCanceledMesTask(t.state)) return false;
    if (options.onlyOpen && isFinishedMesTask(t.state)) return false;

    if (hasDateRange) {
      // Tác vụ đã hoàn tất dùng ngày Finish (fallback Start); tác vụ đang chạy dùng ngày Start (fallback Finish)
      const refDate = isFinishedMesTask(t.state) ? t.finish || t.start : t.start || t.finish;
      if (!refDate) return false;
      if (options.dateFrom && refDate < options.dateFrom) return false;
      if (options.dateTo && refDate > options.dateTo) return false;
    }
    return true;
  });
}

export function computeEffectiveMesUsedQuantity(
  tasks: MesOperationalTask[],
  fallbackTotal: number,
  options: {
    matchDateRange: boolean;
    dateFrom: string;
    dateTo: string;
    onlyOpen: boolean;
  }
): { totalUsed: number; matchedTaskCount: number } {
  if (!tasks || tasks.length === 0) {
    return { totalUsed: fallbackTotal, matchedTaskCount: 0 };
  }

  const matched = filterMesTasksByDateRange(deduplicateMesOutputTasks(tasks), options);
  let total = 0;
  for (const t of matched) {
    total += Math.max(0, Number(t.usedQuantity) || 0);
  }
  return { totalUsed: Math.round(total * 1000) / 1000, matchedTaskCount: matched.length };
}

export function computeEffectiveMesRemainingQuantity(
  tasks: MesOperationalTask[],
  fallbackTotal: number,
  options: {
    matchDateRange: boolean;
    dateFrom: string;
    dateTo: string;
    onlyOpen: boolean;
  }
): { totalRemaining: number; matchedTaskCount: number } {
  const res = computeEffectiveMesUsedQuantity(tasks, fallbackTotal, options);
  return { totalRemaining: res.totalUsed, matchedTaskCount: res.matchedTaskCount };
}

export function computeQualityNoticeSummary(
  notices: QualityNotice[],
  totalProducedQuantity: number,
  targetPpm = DEFAULT_PPM_TARGET
): QualityNoticeSummary {
  const byTypeCount: Record<QualityNoticeTypeCode, number> = { '1': 0, '2': 0, '3': 0, OTHER: 0 };
  const byTypeNg: Record<QualityNoticeTypeCode, number> = { '1': 0, '2': 0, '3': 0, OTHER: 0 };
  let totalNgQuantity = 0;

  for (const n of notices) {
    byTypeCount[n.noticeTypeCode] += 1;
    byTypeNg[n.noticeTypeCode] += n.ngQuantity;
    totalNgQuantity += n.ngQuantity;
  }

  const ppm = calculatePpm(totalNgQuantity, totalProducedQuantity);
  const isWithinTarget = ppm === null ? null : ppm <= targetPpm;
  // Positive = PPM still below target (safe margin); negative = over target (deficit).
  const deltaFromTarget = ppm === null ? null : targetPpm - ppm;

  return {
    totalNotices: notices.length,
    totalNgQuantity,
    byTypeCount,
    byTypeNg,
    totalProducedQuantity,
    // Giữ alias để tương thích với các thành phần giao diện đang đọc trường cũ.
    remainingQuantity: totalProducedQuantity,
    ppm,
    targetPpm,
    isWithinTarget,
    deltaFromTarget,
  };
}

function enumerateNoticeCalendarDates(fromIso: string, toIso: string, maxDays = 31): string[] {
  const mFrom = fromIso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const mTo = toIso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!mFrom || !mTo || fromIso > toIso) return [];
  const start = new Date(Number(mFrom[1]), Number(mFrom[2]) - 1, Number(mFrom[3]));
  const end = new Date(Number(mTo[1]), Number(mTo[2]) - 1, Number(mTo[3]));
  const diffDays = Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
  if (diffDays <= 0 || diffDays > maxDays) return [];
  const out: string[] = [];
  for (let i = 0; i < diffDays; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    out.push(`${y}-${m}-${day}`);
  }
  return out;
}

export function buildNoticeDailyTrend(
  notices: QualityNotice[],
  totalProducedQuantity: number,
  maxPoints = 0,
  dateBounds?: { from: string; to: string },
  fillEmptyRange = false
): QualityNoticeDailyPoint[] {
  const map = new Map<
    string,
    { count: number; ngQuantity: number; ngType1: number; ngType2: number; ngType3: number }
  >();

  for (const n of notices) {
    if (!n.issueDate) continue;
    const entry = map.get(n.issueDate) || {
      count: 0,
      ngQuantity: 0,
      ngType1: 0,
      ngType2: 0,
      ngType3: 0,
    };
    entry.count += 1;
    entry.ngQuantity += n.ngQuantity;
    if (n.noticeTypeCode === '1') entry.ngType1 += n.ngQuantity;
    else if (n.noticeTypeCode === '2') entry.ngType2 += n.ngQuantity;
    else if (n.noticeTypeCode === '3') entry.ngType3 += n.ngQuantity;
    map.set(n.issueDate, entry);
  }

  // Nếu kỳ đang chọn nằm trong khoảng <= 31 ngày (VD: trọn Tháng 1..12, 7 ngày, Hôm nay), điền đủ mọi ngày dương lịch
  if (dateBounds?.from && dateBounds?.to && (fillEmptyRange || map.size > 0)) {
    const calendarDates = enumerateNoticeCalendarDates(dateBounds.from, dateBounds.to, 31);
    for (const iso of calendarDates) {
      if (!map.has(iso)) {
        map.set(iso, { count: 0, ngQuantity: 0, ngType1: 0, ngType2: 0, ngType3: 0 });
      }
    }
  }

  const sorted = Array.from(map.keys()).sort();
  const dates = maxPoints > 0 ? sorted.slice(-maxPoints) : sorted;
  return dates.map((date) => {
    const b = map.get(date)!;
    const parts = date.split('-');
    const label = parts.length === 3 ? `${parts[2]}/${parts[1]}` : date;
    return {
      date,
      label,
      ...b,
      ppm: calculatePpm(b.ngQuantity, totalProducedQuantity),
    };
  });
}

export function buildTopNgItems(
  notices: QualityNotice[],
  totalProducedQuantity: number,
  limit = 8
): Array<{
  itemCode: string;
  itemName: string;
  count: number;
  ngQuantity: number;
  ppm: number | null;
}> {
  const map = new Map<
    string,
    { itemCode: string; itemName: string; count: number; ngQuantity: number }
  >();

  for (const n of notices) {
    const key = n.itemCode || '(Chưa có mã SP)';
    const entry = map.get(key) || {
      itemCode: key,
      itemName: n.itemName || '',
      count: 0,
      ngQuantity: 0,
    };
    entry.count += 1;
    entry.ngQuantity += n.ngQuantity;
    if (!entry.itemName && n.itemName) entry.itemName = n.itemName;
    map.set(key, entry);
  }

  return Array.from(map.values())
    .sort((a, b) => b.ngQuantity - a.ngQuantity || b.count - a.count)
    .slice(0, limit)
    .map((x) => ({
      ...x,
      ppm: calculatePpm(x.ngQuantity, totalProducedQuantity),
    }));
}

export const UNASSIGNED_DEPT_LABEL = 'Chưa gắn bộ phận';

const DEPT_CANONICAL_ALIASES: Record<string, string> = {
  'xu ly be mat': 'xlbm',
  'be mat': 'xlbm',
  'san xuat co khi cnc': 'sxckcnc',
  'sx co khi cnc': 'sxckcnc',
  'co khi cnc': 'sxckcnc',
  ckcnc: 'sxckcnc',
  'lap rap': 'lr',
};

function normalizeDeptKey(name: string): string {
  const cleaned = stripDiacritics(name)
    .replace(/\b(bo phan|phong ban|phan xuong|xuong|phong|ban|to|bp|pb|px)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return DEPT_CANONICAL_ALIASES[cleaned] || cleaned;
}

const productLookupCache = new Map<string, string[]>();

function normalizeProductLookupKeys(rawCode: string): string[] {
  const raw = toStr(rawCode);
  if (!raw) return [];
  const cached = productLookupCache.get(raw);
  if (cached) return cached;

  const clean = raw.toUpperCase().replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const keys = new Set<string>([clean]);
  const noSpace = clean.replace(/\s+/g, '');
  if (noSpace.length >= 4) keys.add(noSpace);
  // Tách mã sản phẩm gốc trước các hậu tố công đoạn như 'KT05 L1', 'VS01 L1', 'HA01 L1', 'iss1'
  const firstSpacePart = clean.split(/\s+/)[0] || '';
  if (firstSpacePart.length >= 5) keys.add(firstSpacePart);
  // Tách cả 2 vế mã ghép bằng dấu '/' (VD: '65400484A-R/65400177A-R HA01 L1' -> '65400484A-R', '65400177A-R')
  for (const part of firstSpacePart.split('/')) {
    const trimmed = part.trim();
    if (trimmed.length >= 5) keys.add(trimmed);
  }
  const result = Array.from(keys);
  if (productLookupCache.size > 10_000) productLookupCache.clear();
  productLookupCache.set(raw, result);
  return result;
}

function normalizeOrderLookupKey(rawOrder: string): string {
  return toStr(rawOrder).toUpperCase().replace(/\s+/g, '');
}

export interface MesDivisionDirectoryEntry {
  division: string;
  slug: string;
  normKey: string;
  usedQuantity: number;
  wastesQuantity: number;
  remainingQuantity: number;
  plannedQuantity: number;
  taskCount: number;
  productionLineCount: number;
  workstationCount: number;
  topProductionLines: DepartmentLineSummary[];
}

export interface MesDivisionDirectory {
  divisions: MesDivisionDirectoryEntry[];
  orderToDivision: Map<string, string>;
  productToDivision: Map<string, string>;
}

export function buildMesDivisionDirectory(
  tasks: MesOperationalTask[],
  onlyOpen = false
): MesDivisionDirectory {
  const divMap = new Map<
    string,
    {
      division: string;
      usedQuantity: number;
      wastesQuantity: number;
      remainingQuantity: number;
      plannedQuantity: number;
      taskCount: number;
      lines: Map<
        string,
        {
          line: string;
          usedQuantity: number;
          remainingQuantity: number;
          plannedQuantity: number;
          taskCount: number;
        }
      >;
      workstations: Set<string>;
    }
  >();

  // Chọn Division phù hợp cho từng lệnh SX / mã SP theo sản lượng đã khử trùng công đoạn.
  const orderVotes = new Map<string, Map<string, number>>();
  const productVotes = new Map<string, Map<string, number>>();

  const addVote = (store: Map<string, Map<string, number>>, key: string, division: string, weight: number) => {
    if (!key || !division) return;
    let map = store.get(key);
    if (!map) {
      map = new Map<string, number>();
      store.set(key, map);
    }
    map.set(division, (map.get(division) || 0) + Math.max(1, weight));
  };

  for (const t of tasks || []) {
    if (isCanceledMesTask(t.state)) continue;
    if (onlyOpen && isFinishedMesTask(t.state)) continue;
    const div = (t.division || '').trim();
    if (!div) continue;
    const key = div.toLowerCase();
    const cur = divMap.get(key) || {
      division: div,
      usedQuantity: 0,
      wastesQuantity: 0,
      remainingQuantity: 0,
      plannedQuantity: 0,
      taskCount: 0,
      lines: new Map(),
      workstations: new Set<string>(),
    };
    cur.remainingQuantity += t.remainingQuantity;
    if (isFinishedMesTask(t.state)) {
      cur.wastesQuantity += Math.max(0, Number(t.wastes) || 0);
    }
    cur.plannedQuantity += t.plannedQuantity;
    if (onlyOpen ? !isFinishedMesTask(t.state) : isFinishedMesTask(t.state)) {
      cur.taskCount += 1;
    }

    const lineName = (t.productionLine || t.workstation || '').trim();
    if (lineName) {
      const lKey = lineName.toLowerCase();
      const lCur = cur.lines.get(lKey) || {
        line: lineName,
        usedQuantity: 0,
        remainingQuantity: 0,
        plannedQuantity: 0,
        taskCount: 0,
      };
      lCur.remainingQuantity += t.remainingQuantity;
      lCur.plannedQuantity += t.plannedQuantity;
      if (onlyOpen ? !isFinishedMesTask(t.state) : isFinishedMesTask(t.state)) {
        lCur.taskCount += 1;
      }
      cur.lines.set(lKey, lCur);
    }
    const wsName = (t.workstation || '').trim();
    if (wsName) cur.workstations.add(wsName.toLowerCase());

    divMap.set(key, cur);

  }

  const distinctDivisionOutputs = deduplicateMesOutputTasks(
    (tasks || []).filter((task) =>
      onlyOpen ? !isFinishedMesTask(task.state) : isFinishedMesTask(task.state)
    ),
    { byDivision: true }
  );
  for (const t of distinctDivisionOutputs) {
    const div = (t.division || '').trim();
    if (!div) continue;
    const cur = divMap.get(div.toLowerCase());
    if (!cur) continue;
    const used = Math.max(0, Number(t.usedQuantity) || 0);
    cur.usedQuantity += used;

    const lineName = (t.productionLine || t.workstation || '').trim();
    if (lineName) {
      const line = cur.lines.get(lineName.toLowerCase());
      if (line) line.usedQuantity += used;
    }

    const voteWeight =
      used > 0
        ? used
        : t.remainingQuantity > 0
          ? t.remainingQuantity
          : t.plannedQuantity || 1;
    const orderKey = normalizeOrderLookupKey(t.orderNumber);
    if (orderKey) addVote(orderVotes, orderKey, cur.division, voteWeight);

    for (const pk of normalizeProductLookupKeys(t.productNumber)) {
      addVote(productVotes, pk, cur.division, voteWeight);
    }
  }

  const pickWinner = (store: Map<string, Map<string, number>>): Map<string, string> => {
    const out = new Map<string, string>();
    for (const [k, votes] of store.entries()) {
      let bestDiv = '';
      let bestScore = -1;
      for (const [div, score] of votes.entries()) {
        if (score > bestScore) {
          bestScore = score;
          bestDiv = div;
        }
      }
      if (bestDiv) out.set(k, bestDiv);
    }
    return out;
  };

  const divisions: MesDivisionDirectoryEntry[] = Array.from(divMap.values())
    .map((item) => ({
      division: item.division,
      slug: slugifyDepartmentName(item.division),
      normKey: normalizeDeptKey(item.division),
      usedQuantity: item.usedQuantity,
      wastesQuantity: item.wastesQuantity,
      remainingQuantity: item.remainingQuantity,
      plannedQuantity: item.plannedQuantity,
      taskCount: item.taskCount,
      productionLineCount: item.lines.size,
      workstationCount: item.workstations.size,
      topProductionLines: Array.from(item.lines.values())
        .sort(
          (a, b) =>
            b.usedQuantity - a.usedQuantity ||
            b.remainingQuantity - a.remainingQuantity ||
            b.taskCount - a.taskCount
        )
        .slice(0, 12),
    }))
    .sort(
      (a, b) =>
        b.usedQuantity - a.usedQuantity ||
        b.remainingQuantity - a.remainingQuantity ||
        b.taskCount - a.taskCount
    );

  return {
    divisions,
    orderToDivision: pickWinner(orderVotes),
    productToDivision: pickWinner(productVotes),
  };
}

export function filterMesRollupsByDateRange(
  rollups: MesDailyRollup[],
  options: {
    matchDateRange: boolean;
    dateFrom: string;
    dateTo: string;
  }
): MesDailyRollup[] {
  if (!rollups || rollups.length === 0) return [];
  const hasDateRange = Boolean(options.matchDateRange && (options.dateFrom || options.dateTo));
  if (!hasDateRange) return rollups;
  return rollups.filter((r) => {
    if (!r.date) return false;
    if (options.dateFrom && r.date < options.dateFrom) return false;
    if (options.dateTo && r.date > options.dateTo) return false;
    return true;
  });
}

export function buildMesDivisionDirectoryFromRollups(
  rollups: MesDailyRollup[],
  lookupMaps?: MesLookupMaps
): MesDivisionDirectory {
  const divMap = new Map<
    string,
    {
      division: string;
      usedQuantity: number;
      wastesQuantity: number;
      remainingQuantity: number;
      plannedQuantity: number;
      taskCount: number;
      lines: Map<
        string,
        {
          line: string;
          usedQuantity: number;
          remainingQuantity: number;
          plannedQuantity: number;
          taskCount: number;
        }
      >;
      workstations: Set<string>;
    }
  >();

  for (const r of rollups || []) {
    const div = (r.division || '').trim();
    if (!div) continue;
    const key = div.toLowerCase();
    const cur = divMap.get(key) || {
      division: div,
      usedQuantity: 0,
      wastesQuantity: 0,
      remainingQuantity: 0,
      plannedQuantity: 0,
      taskCount: 0,
      lines: new Map(),
      workstations: new Set<string>(),
    };
    cur.usedQuantity += r.usedQuantity || 0;
    if (Number(r.taskCount) > 0) {
      cur.wastesQuantity += Math.max(0, Number(r.wastes) || 0);
    }
    cur.remainingQuantity += r.remainingQuantity || 0;
    cur.plannedQuantity += r.plannedQuantity || 0;
    cur.taskCount += r.taskCount || 0;

    const lineName = (r.productionLine || r.workstation || '').trim();
    if (lineName) {
      const lKey = lineName.toLowerCase();
      const lCur = cur.lines.get(lKey) || {
        line: lineName,
        usedQuantity: 0,
        remainingQuantity: 0,
        plannedQuantity: 0,
        taskCount: 0,
      };
      lCur.usedQuantity += r.usedQuantity || 0;
      lCur.remainingQuantity += r.remainingQuantity || 0;
      lCur.plannedQuantity += r.plannedQuantity || 0;
      lCur.taskCount += r.taskCount || 0;
      cur.lines.set(lKey, lCur);
    }
    const wsName = (r.workstation || '').trim();
    if (wsName) cur.workstations.add(wsName.toLowerCase());
    divMap.set(key, cur);
  }

  const divisions: MesDivisionDirectoryEntry[] = Array.from(divMap.values())
    .map((item) => ({
      division: item.division,
      slug: slugifyDepartmentName(item.division),
      normKey: normalizeDeptKey(item.division),
      usedQuantity: Math.round(item.usedQuantity * 1000) / 1000,
      wastesQuantity: Math.round(item.wastesQuantity * 1000) / 1000,
      remainingQuantity: Math.round(item.remainingQuantity * 1000) / 1000,
      plannedQuantity: Math.round(item.plannedQuantity * 1000) / 1000,
      taskCount: item.taskCount,
      productionLineCount: item.lines.size,
      workstationCount: item.workstations.size,
      topProductionLines: Array.from(item.lines.values())
        .map((l) => ({
          ...l,
          usedQuantity: Math.round(l.usedQuantity * 1000) / 1000,
          remainingQuantity: Math.round(l.remainingQuantity * 1000) / 1000,
          plannedQuantity: Math.round(l.plannedQuantity * 1000) / 1000,
        }))
        .sort(
          (a, b) =>
            b.usedQuantity - a.usedQuantity ||
            b.remainingQuantity - a.remainingQuantity ||
            b.taskCount - a.taskCount
        )
        .slice(0, 12),
    }))
    .sort(
      (a, b) =>
        b.usedQuantity - a.usedQuantity ||
        b.remainingQuantity - a.remainingQuantity ||
        b.taskCount - a.taskCount
    );

  const orderToDivision = new Map<string, string>(
    Object.entries(lookupMaps?.orderToDivision || {})
  );
  const productToDivision = new Map<string, string>(
    Object.entries(lookupMaps?.productToDivision || {})
  );

  return {
    divisions,
    orderToDivision,
    productToDivision,
  };
}

export function buildMesDivisionRemainingMap(
  tasks: MesOperationalTask[],
  onlyOpen = true
): Array<{
  division: string;
  normKey: string;
  remainingQuantity: number;
  taskCount: number;
}> {
  return buildMesDivisionDirectory(tasks, onlyOpen).divisions.map((d) => ({
    division: d.division,
    normKey: d.normKey,
    remainingQuantity: d.remainingQuantity,
    taskCount: d.taskCount,
  }));
}

function findMatchedMesDivision(
  deptName: string,
  divisions: MesDivisionDirectoryEntry[]
): MesDivisionDirectoryEntry | null {
  if (!deptName || deptName === UNASSIGNED_DEPT_LABEL || divisions.length === 0) return null;
  const exactLow = stripDiacritics(deptName).trim();
  const slug = slugifyDepartmentName(deptName);
  const norm = normalizeDeptKey(deptName);

  const exactHit = divisions.find(
    (d) =>
      stripDiacritics(d.division).trim() === exactLow ||
      (slug && d.slug === slug) ||
      (norm && d.normKey === norm)
  );
  if (exactHit) return exactHit;

  if (norm.length >= 2) {
    const partialHit = divisions.find(
      (d) => d.normKey.length >= 2 && (d.normKey.includes(norm) || norm.includes(d.normKey))
    );
    if (partialHit) return partialHit;
  }
  return null;
}

export function resolveNoticeDepartmentDetailed(
  notice: QualityNotice,
  mode: DepartmentFieldMode = 'auto',
  mesDir?: MesDivisionDirectory
): { department: string; slug: string; source: NoticeDepartmentMatchSource } {
  const divisions = mesDir?.divisions || [];
  const canonicalize = (raw: string): string => {
    const clean = sanitizeDepartmentValue(raw);
    if (!clean) return '';
    const matched = findMatchedMesDivision(clean, divisions);
    return matched ? matched.division : clean;
  };

  const cleanResolve = sanitizeDepartmentValue(notice.resolveDept);
  const cleanReceive = sanitizeDepartmentValue(notice.receiveDept);
  const cleanExtra = (notice.extraDepts || []).map((d) => sanitizeDepartmentValue(d)).find(Boolean) || '';
  const cleanReport = sanitizeDepartmentValue(notice.reportDept);

  const make = (dept: string, source: NoticeDepartmentMatchSource) => {
    const finalName = dept || UNASSIGNED_DEPT_LABEL;
    return {
      department: finalName,
      slug: slugifyDepartmentName(finalName),
      source,
    };
  };

  if (mode === 'resolveDept') {
    return cleanResolve
      ? make(canonicalize(cleanResolve), 'sap-resolve')
      : make(UNASSIGNED_DEPT_LABEL, 'unassigned');
  }
  if (mode === 'receiveDept') {
    return cleanReceive
      ? make(canonicalize(cleanReceive), 'sap-receive')
      : make(UNASSIGNED_DEPT_LABEL, 'unassigned');
  }
  if (mode === 'reportDept') {
    return cleanReport
      ? make(canonicalize(cleanReport), 'sap-report')
      : make(UNASSIGNED_DEPT_LABEL, 'unassigned');
  }

  // Chế độ tự động: Ưu tiên PB giải quyết -> PB tiếp nhận -> Bảng con -> Liên kết Lệnh SX / Mã SP với MES Division -> PB thông báo
  if (cleanResolve) return make(canonicalize(cleanResolve), 'sap-resolve');
  if (cleanReceive) return make(canonicalize(cleanReceive), 'sap-receive');
  if (cleanExtra) return make(canonicalize(cleanExtra), 'sap-extra');

  if (mesDir) {
    const orderKey = normalizeOrderLookupKey(notice.prodOrder);
    if (orderKey && mesDir.orderToDivision.has(orderKey)) {
      return make(mesDir.orderToDivision.get(orderKey)!, 'mes-order');
    }
    for (const pk of normalizeProductLookupKeys(notice.itemCode)) {
      if (mesDir.productToDivision.has(pk)) {
        return make(mesDir.productToDivision.get(pk)!, 'mes-product');
      }
    }
  }

  if (cleanReport) return make(canonicalize(cleanReport), 'sap-report');
  return make(UNASSIGNED_DEPT_LABEL, 'unassigned');
}

export function resolveNoticeDepartment(
  notice: QualityNotice,
  mode: DepartmentFieldMode = 'auto',
  mesDir?: MesDivisionDirectory
): string {
  return resolveNoticeDepartmentDetailed(notice, mode, mesDir).department;
}

export function filterNoticesForDepartment(
  notices: QualityNotice[],
  departmentSlug: string,
  mode: DepartmentFieldMode = 'auto',
  mesDir?: MesDivisionDirectory
): Array<{ notice: QualityNotice; matchSource: NoticeDepartmentMatchSource }> {
  const targetSlug = slugifyDepartmentName(departmentSlug);
  if (!targetSlug) return [];
  const result: Array<{ notice: QualityNotice; matchSource: NoticeDepartmentMatchSource }> = [];
  for (const n of notices) {
    const info = resolveNoticeDepartmentDetailed(n, mode, mesDir);
    if (info.slug === targetSlug) {
      result.push({ notice: n, matchSource: info.source });
    }
  }
  return result;
}

/**
 * Tổng hợp chỉ số PPM cho TỪNG Bộ phận riêng biệt (VD: Hàn, SXCKCNC, XLBM, ...) so sánh với Target (mặc định 200 PPM).
 * - Tự động bao gồm TOÀN BỘ Division đang hoạt động trên MES (kể cả bộ phận 0 NG -> 0 PPM · Đạt mục tiêu).
 * - Chế độ mặc định 'division': Mỗi bộ phận chia cho Remaining MES riêng của Division đó (nếu bộ phận chưa có trên MES thì fallback Tổng nhà máy).
 * - Chế độ 'factory': Đóng góp PPM của từng bộ phận trên tổng Remaining MES toàn nhà máy.
 */
export function buildDepartmentPpmMetrics(
  notices: QualityNotice[],
  mesTasks: MesOperationalTask[],
  totalFactoryRemaining: number,
  options?: {
    fieldMode?: DepartmentFieldMode;
    denominatorMode?: DepartmentPpmDenominatorMode;
    targetPpm?: number;
    includeZeroNgMesDivisions?: boolean;
    /** Toàn bộ tác vụ MES (1 năm) dùng để nhận diện đủ các xưởng và ghép lệnh/mã SP khi mesTasks đã lọc theo kỳ ngắn */
    lookupTasks?: MesOperationalTask[];
    /** Danh bạ Division trong kỳ đã dựng sẵn (VD từ dailyRollups gọn) */
    periodDirectory?: MesDivisionDirectory;
    /** Danh bạ Division cả năm đã dựng sẵn để tránh quét lại ~77k tác vụ mỗi lần đổi bộ lọc */
    lookupDirectory?: MesDivisionDirectory;
  }
): DepartmentPpmMetric[] {
  const fieldMode = options?.fieldMode ?? 'auto';
  const denominatorMode = options?.denominatorMode ?? 'division';
  const targetPpm = options?.targetPpm ?? DEFAULT_PPM_TARGET;
  const includeZeroNgMesDivisions = options?.includeZeroNgMesDivisions ?? true;

  const periodMesDir =
    options?.periodDirectory ||
    (options?.lookupDirectory && options?.lookupTasks === mesTasks
      ? options.lookupDirectory
      : buildMesDivisionDirectory(mesTasks, false));
  const lookupSource =
    options?.lookupTasks && options.lookupTasks.length > 0 ? options.lookupTasks : mesTasks;
  const mesDir =
    options?.lookupDirectory ||
    (lookupSource === mesTasks ? periodMesDir : buildMesDivisionDirectory(lookupSource, false));
  let totalNgAll = 0;

  const groups = new Map<
    string,
    {
      department: string;
      slug: string;
      noticeCount: number;
      ngQuantity: number;
      ngType1: number;
      ngType2: number;
      ngType3: number;
      ngOther: number;
      sapMatchedNoticeCount: number;
      mesInferredNoticeCount: number;
    }
  >();

  // 1. Khởi tạo trước tất cả các bộ phận sản xuất (Division) đang chạy trên MES (Hàn, SXCKCNC, XLBM, ...)
  if (includeZeroNgMesDivisions) {
    for (const div of mesDir.divisions) {
      const key = div.slug || div.division.toLowerCase();
      if (!groups.has(key)) {
        groups.set(key, {
          department: div.division,
          slug: div.slug || slugifyDepartmentName(div.division),
          noticeCount: 0,
          ngQuantity: 0,
          ngType1: 0,
          ngType2: 0,
          ngType3: 0,
          ngOther: 0,
          sapMatchedNoticeCount: 0,
          mesInferredNoticeCount: 0,
        });
      }
    }
  }

  // 2. Cộng dồn phiếu @GNSPL vào đúng bộ phận
  for (const n of notices) {
    const info = resolveNoticeDepartmentDetailed(n, fieldMode, mesDir);
    const key = info.slug || info.department.toLowerCase();
    const g = groups.get(key) || {
      department: info.department,
      slug: info.slug || slugifyDepartmentName(info.department),
      noticeCount: 0,
      ngQuantity: 0,
      ngType1: 0,
      ngType2: 0,
      ngType3: 0,
      ngOther: 0,
      sapMatchedNoticeCount: 0,
      mesInferredNoticeCount: 0,
    };
    g.noticeCount += 1;
    g.ngQuantity += n.ngQuantity;
    if (n.noticeTypeCode === '1') g.ngType1 += n.ngQuantity;
    else if (n.noticeTypeCode === '2') g.ngType2 += n.ngQuantity;
    else if (n.noticeTypeCode === '3') g.ngType3 += n.ngQuantity;
    else g.ngOther += n.ngQuantity;

    if (info.source === 'mes-order' || info.source === 'mes-product') {
      g.mesInferredNoticeCount += 1;
    } else if (info.source !== 'unassigned') {
      g.sapMatchedNoticeCount += 1;
    }

    totalNgAll += n.ngQuantity;
    groups.set(key, g);
  }

  return Array.from(groups.values())
    .map((g) => {
      const matchedLookup = findMatchedMesDivision(g.department, mesDir.divisions);
      const matchedPeriod = findMatchedMesDivision(g.department, periodMesDir.divisions);
      const divUsed = matchedPeriod?.usedQuantity ?? 0;
      const divRem = matchedPeriod?.remainingQuantity ?? 0;
      const useDiv = denominatorMode === 'division' && divUsed > 0;
      const effectiveUsed = useDiv ? divUsed : totalFactoryRemaining;
      const ppm = calculatePpm(g.ngQuantity, effectiveUsed);
      return {
        ...g,
        shareOfNgPct: totalNgAll > 0 ? (g.ngQuantity / totalNgAll) * 100 : 0,
        hasMesDivision: Boolean(matchedPeriod || matchedLookup),
        divisionUsedQuantity: divUsed,
        divisionWastesQuantity: matchedPeriod?.wastesQuantity ?? 0,
        divisionRemainingQuantity: divRem,
        divisionPlannedQuantity: matchedPeriod?.plannedQuantity ?? 0,
        divisionTaskCount: matchedPeriod?.taskCount ?? 0,
        matchedMesDivision: matchedPeriod?.division ?? matchedLookup?.division ?? '',
        productionLineCount: matchedPeriod?.productionLineCount ?? matchedLookup?.productionLineCount ?? 0,
        workstationCount: matchedPeriod?.workstationCount ?? matchedLookup?.workstationCount ?? 0,
        topProductionLines: matchedPeriod?.topProductionLines ?? [],
        effectiveUsedQuantity: effectiveUsed,
        effectiveRemainingQuantity: effectiveUsed,
        usedDivisionDenominator: useDiv,
        ppm,
        deltaFromTarget: ppm === null ? null : targetPpm - ppm,
        isWithinTarget: ppm === null ? null : ppm <= targetPpm,
      };
    })
    .sort((a, b) => {
      // Luôn đẩy nhóm 'Chưa gắn bộ phận' xuống cuối danh sách
      const aUnassigned = a.department === UNASSIGNED_DEPT_LABEL ? 1 : 0;
      const bUnassigned = b.department === UNASSIGNED_DEPT_LABEL ? 1 : 0;
      if (aUnassigned !== bUnassigned) return aUnassigned - bUnassigned;
      // Ưu tiên bộ phận vượt ngưỡng lên đầu, sau đó theo PPM giảm dần, rồi đến bộ phận sản xuất MES có sản lượng lớn
      const exceedDiff = Number(b.isWithinTarget === false) - Number(a.isWithinTarget === false);
      if (exceedDiff !== 0) return exceedDiff;
      const mesDiff = Number(b.hasMesDivision) - Number(a.hasMesDivision);
      if (mesDiff !== 0 && a.ngQuantity === 0 && b.ngQuantity === 0) return mesDiff;
      const ngDiff = b.ngQuantity - a.ngQuantity;
      if (Math.abs(ngDiff) > 0.0001) {
        const ppmDiff = (b.ppm ?? -1) - (a.ppm ?? -1);
        if (Math.abs(ppmDiff) > 0.0001) return ppmDiff;
        return ngDiff;
      }
      if (mesDiff !== 0) return mesDiff;
      return (
        b.divisionUsedQuantity - a.divisionUsedQuantity ||
        b.divisionRemainingQuantity - a.divisionRemainingQuantity ||
        b.noticeCount - a.noticeCount
      );
    });
}

