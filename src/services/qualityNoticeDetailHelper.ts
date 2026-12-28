import type {
  QualityNotice,
  QualityNoticeColumnMeta,
  QualityNoticeDetailMetadata,
  QualityNoticeDetailResult,
} from '../types/qc';
import { buildNoticeAttachmentImageUrl } from './sapClient';

export const DEFECT_IMAGES_COLUMN_KEY = '__defectImages';

export const DEFAULT_STATUS_LABELS: Record<string, string> = {
  '1': 'Theo dõi',
  '2': 'Đóng',
};

export const DEFAULT_RETURN_GOODS_LABELS: Record<string, string> = {
  '1': 'Có',
  '2': 'Không',
};

export const DEFAULT_NOTICE_TYPE_LABELS: Record<string, string> = {
  '1': 'Sự cố từ khách hàng',
  '2': 'Sự cố từ NCC',
  '3': 'Sự cố nội bộ',
};

export const DEFAULT_DEPARTMENT_LABELS: Record<string, string> = {
  QC: 'Kiểm soát chất lượng',
};

const EMPTY_METADATA: QualityNoticeDetailMetadata = {
  headerLabels: {},
  headerValidValues: {},
  causeColumns: [],
  attachmentColumns: [],
  departments: {},
  qualityCatalog: {},
};

export interface NoticeDetailFieldItem {
  key: string;
  label: string;
  value: string;
}

export interface NoticeDetailColumnDef {
  key: string;
  label: string;
  validValues?: Record<string, string>;
}

export interface NoticeDetailTableRow {
  rowNumber: number;
  cells: Record<string, string>;
}

export interface NoticeDetailImageItem {
  index: number;
  fileName: string;
  rawPath: string;
  mimeType: string;
  url: string;
}

export interface NoticeDetailViewModel {
  leftFields: NoticeDetailFieldItem[];
  rightFields: NoticeDetailFieldItem[];
  problemDesc: string;
  statusRaw: string;
  statusLabel: string;
  statusTone: 'tracking' | 'closed' | 'neutral';
  causeColumns: NoticeDetailColumnDef[];
  causeRows: NoticeDetailTableRow[];
  attachmentColumns: NoticeDetailColumnDef[];
  attachmentRows: NoticeDetailTableRow[];
  defectImages: NoticeDetailImageItem[];
}

function cleanStr(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return '';
}

function pickDocValue(doc: Record<string, unknown>, keys: string[]): unknown {
  const lowerMap = new Map<string, string>();
  for (const k of Object.keys(doc)) {
    lowerMap.set(k.toLowerCase(), k);
  }
  for (const cand of keys) {
    if (cand in doc && doc[cand] !== null && doc[cand] !== undefined && String(doc[cand]).trim() !== '') {
      return doc[cand];
    }
    const exactKey = lowerMap.get(cand.toLowerCase());
    if (exactKey && doc[exactKey] !== null && doc[exactKey] !== undefined && String(doc[exactKey]).trim() !== '') {
      return doc[exactKey];
    }
  }
  return undefined;
}

export function formatNoticeDetailDate(val: unknown): string {
  const s = cleanStr(val);
  if (!s) return '';

  const iso = s.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
  if (iso) {
    return `${iso[3].padStart(2, '0')}/${iso[2].padStart(2, '0')}/${iso[1]}`;
  }

  const compact = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact) {
    return `${compact[3]}/${compact[2]}/${compact[1]}`;
  }

  const dmy = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})(?:\s.*)?$/);
  if (dmy) {
    const year = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    return `${dmy[1].padStart(2, '0')}/${dmy[2].padStart(2, '0')}/${year}`;
  }

  return s;
}

export function formatNoticeDetailQty(val: unknown): string {
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return '';
    return val.toLocaleString('vi-VN', { maximumFractionDigits: 3 });
  }
  const s = cleanStr(val);
  if (!s) return '';
  const n = Number(s.replace(/,/g, ''));
  if (Number.isFinite(n)) {
    return n.toLocaleString('vi-VN', { maximumFractionDigits: 3 });
  }
  return s;
}

function getHeaderValidMap(
  meta: QualityNoticeDetailMetadata,
  fieldKeys: string[]
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, map] of Object.entries(meta.headerValidValues)) {
    if (fieldKeys.some((fk) => fk.toLowerCase() === k.toLowerCase())) {
      Object.assign(out, map);
    }
  }
  return out;
}

function decodeValue(
  raw: unknown,
  maps: Array<Record<string, string> | undefined>,
  options?: { combineCodeAndDesc?: boolean }
): string {
  const s = cleanStr(raw);
  if (!s) return '';
  for (const dict of maps) {
    if (!dict) continue;
    const exact = dict[s];
    if (exact) {
      if (options?.combineCodeAndDesc && !exact.toLowerCase().startsWith(s.toLowerCase())) {
        return `${s}-${exact}`;
      }
      return exact;
    }
    const ciKey = Object.keys(dict).find((k) => k.toLowerCase() === s.toLowerCase());
    if (ciKey && dict[ciKey]) {
      const desc = dict[ciKey];
      if (options?.combineCodeAndDesc && !desc.toLowerCase().startsWith(s.toLowerCase())) {
        return `${s}-${desc}`;
      }
      return desc;
    }
  }
  return s;
}

const DEFAULT_CAUSE_COLUMNS: NoticeDetailColumnDef[] = [
  { key: 'U_MaNguyenNhan', label: 'Mã nguyên nhân' },
  { key: 'U_MoTaNguyenNhan', label: 'Mô tả nguyên nhân' },
  { key: 'U_BienPhapKhacPhuc', label: 'Biện pháp khắc phục' },
  { key: 'U_MoTaBienPhap', label: 'Mô tả biện pháp' },
  { key: 'U_GiaiPhapPhongNgua', label: 'Giải pháp phòng ngừa' },
  { key: 'U_MoTaGiaiPhap', label: 'Mô tả giải pháp' },
  { key: 'U_NgayHTPhongNgua', label: 'Ngày HT Phòng ngừa' },
  { key: 'U_NgayTraLoiDoiSach', label: 'Ngày trả lời đối sách' },
];

const DEFAULT_ATTACHMENT_COLUMNS: NoticeDetailColumnDef[] = [
  { key: 'U_FileName', label: 'Tên file' },
  { key: 'U_FilePath', label: 'Đường dẫn' },
  { key: 'U_AttachDate', label: 'Ngày đính kèm' },
  { key: 'U_Note', label: 'Ghi chú' },
];

const SYSTEM_ROW_KEYS = new Set([
  'docentry',
  'lineid',
  'visorder',
  'object',
  'loginst',
]);

const UI_ACTION_ROW_COL_RE = /^(?:u_?)?(?:delete(?:.?row)?|del.?row)$/i;

const EXCLUDED_RED_COLUMN_PATTERNS: readonly RegExp[] = [
  /dang.?thong.?tin|info.?type|^u_?dang.?t/i,
  /phat.?hanh|bao.?cao|report.?issue/i,
  /ngay.?nhap|receipt.?date|import.?date/i,
  /ngay.?xuat|delivery.?date|export.?date/i,
  /ngay.?tra.?hang|tra.?hang|return.?ncc/i,
  /lay.?hang|u_?hang.?ve|pickup.?date/i,
];

function stripDiacriticsLower(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase();
}

export function isExcludedDetailColumn(key: string, label = ''): boolean {
  const cleanKey = key.trim();
  if (cleanKey && UI_ACTION_ROW_COL_RE.test(cleanKey)) return true;
  const normKey = stripDiacriticsLower(cleanKey);
  const normLabel = stripDiacriticsLower(label.trim());
  return EXCLUDED_RED_COLUMN_PATTERNS.some(
    (re) => (normKey && re.test(normKey)) || (normLabel && re.test(normLabel))
  );
}

const FRIENDLY_ROW_LABELS: Array<[RegExp, string]> = [
  [/ma.?n(?:guyen)?n|cause.?code|nguyen.?nhan.?id/i, 'Mã nguyên nhân'],
  [/mo.?ta.?n(?:guyen)?n|mtnn|cause.?desc/i, 'Mô tả nguyên nhân'],
  [/bien.?phap|khac.?phuc|correct/i, 'Biện pháp khắc phục'],
  [/mo.?ta.?b(?:ien)?p|mtbp/i, 'Mô tả biện pháp'],
  [/giai.?phap|phong.?ngua|prevent/i, 'Giải pháp phòng ngừa'],
  [/mo.?ta.?g(?:iai)?p|mtgp/i, 'Mô tả giải pháp'],
  [/ngay.?tra.?hang|tra.?hang.?ncc|return.?ncc/i, 'Ngày trả hàng lại NCC'],
  [/ngay.?lay.?hang|lay.?hang.?ve|pickup.?date/i, 'Ngày lấy hàng về'],
  [/ngay.?tra.?loi|doi.?sach|reply.?date/i, 'Ngày trả lời đối sách'],
  [/ngay.?ht|ht.?phong.?ngua|complete.?date|ngay.?hoan/i, 'Ngày HT Phòng ngừa'],
  [/dang.?thong.?tin|info.?type/i, 'Dạng thông tin'],
  [/phat.?hanh|bao.?cao|report/i, 'Phát hành báo cáo'],
  [/file.?name|ten.?file/i, 'Tên file'],
  [/path|duong.?dan|url|link/i, 'Đường dẫn'],
  [/ngay|date/i, 'Ngày'],
  [/note|ghi.?chu|remark|des/i, 'Ghi chú'],
];

export function normalizeColumnLabel(label: string): string {
  return String(label || '')
    .trim()
    .replace(/(^|\s)Mo(?=\s+tả(?:\s|$))/g, '$1Mô')
    .replace(/(^|\s)mo(?=\s+tả(?:\s|$))/g, '$1mô');
}

function inferColumnLabel(key: string): string {
  for (const [re, label] of FRIENDLY_ROW_LABELS) {
    if (re.test(key)) return label;
  }
  return key.replace(/^U_/i, '');
}

function isSapDateString(s: string): boolean {
  return (
    /^\d{4}[-./]\d{1,2}[-./]\d{1,2}(?:[T\s].*)?$/.test(s) ||
    /^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/.test(s)
  );
}

function formatCellValue(
  key: string,
  val: unknown,
  col: NoticeDetailColumnDef,
  meta: QualityNoticeDetailMetadata
): string {
  const s = cleanStr(val);
  if (!s) return '';
  if (/ngay|date/i.test(key) || /ngay|date/i.test(col.label) || isSapDateString(s)) {
    return formatNoticeDetailDate(s);
  }
  const combine = /ma|code/i.test(key) || /mã/i.test(col.label);
  const decoded = decodeValue(s, [col.validValues, meta.qualityCatalog], {
    combineCodeAndDesc: combine,
  });
  return decoded;
}

function buildDynamicColumnsAndRows(
  rawRows: Record<string, unknown>[],
  metaCols: QualityNoticeColumnMeta[],
  fallbackCols: NoticeDetailColumnDef[],
  meta: QualityNoticeDetailMetadata
): { columns: NoticeDetailColumnDef[]; rows: NoticeDetailTableRow[] } {
  const cols: NoticeDetailColumnDef[] = [];
  const seenKeys = new Set<string>();

  for (const mc of metaCols) {
    const k = mc.key.trim();
    const label = normalizeColumnLabel(mc.label || inferColumnLabel(k));
    if (!k || isExcludedDetailColumn(k, label) || seenKeys.has(k.toLowerCase())) continue;
    seenKeys.add(k.toLowerCase());
    cols.push({
      key: k,
      label,
      ...(mc.validValues ? { validValues: mc.validValues } : {}),
    });
  }

  for (const row of rawRows) {
    for (const k of Object.keys(row)) {
      if (SYSTEM_ROW_KEYS.has(k.toLowerCase())) continue;
      const label = normalizeColumnLabel(inferColumnLabel(k));
      if (isExcludedDetailColumn(k, label)) continue;
      if (seenKeys.has(k.toLowerCase())) continue;
      seenKeys.add(k.toLowerCase());
      cols.push({ key: k, label });
    }
  }

  const effectiveCols = cols.length > 0 ? cols : fallbackCols;

  const nonEmptyRows = rawRows.filter((row) =>
    Object.entries(row).some(([ck, cv]) => {
      if (SYSTEM_ROW_KEYS.has(ck.toLowerCase())) return false;
      if (isExcludedDetailColumn(ck, inferColumnLabel(ck))) return false;
      return cleanStr(cv) !== '';
    })
  );

  const formattedRows: NoticeDetailTableRow[] = nonEmptyRows.map((row, idx) => {
    const cells: Record<string, string> = {};
    for (const col of effectiveCols) {
      const rawVal = pickDocValue(row, [col.key]);
      cells[col.key] = formatCellValue(col.key, rawVal, col, meta);
    }
    const visNum = Number(row.VisOrder ?? row.LineId);
    const rowNumber = Number.isFinite(visNum) && visNum > 0 ? visNum : idx + 1;
    return { rowNumber, cells };
  });

  return { columns: effectiveCols, rows: formattedRows };
}

export function buildNoticeDetailViewModel(
  notice: QualityNotice,
  detail: QualityNoticeDetailResult | null
): NoticeDetailViewModel {
  const meta = detail?.metadata ?? EMPTY_METADATA;
  const doc: Record<string, unknown> = {
    ...(notice.raw || {}),
    ...(detail?.document || {}),
  };

  // --- CỘT TRÁI (11 trường theo thứ tự SAP B1 @GNSPL) ---
  const codeVal = cleanStr(pickDocValue(doc, ['DocNum', 'Code', 'DocEntry'])) || notice.code;
  const itemCodeVal = cleanStr(pickDocValue(doc, ['U_ItemCode', 'ItemCode'])) || notice.itemCode;
  const itemNameVal = cleanStr(pickDocValue(doc, ['U_ItemName', 'ItemName'])) || notice.itemName;
  const rawQty = pickDocValue(doc, ['U_Qty', 'U_SoLuong', 'U_Soluong', 'U_Quantity', 'Quantity']);
  const qtyVal = formatNoticeDetailQty(rawQty ?? notice.ngQuantity);

  const rawReportDept = cleanStr(
    pickDocValue(doc, ['U_Department', 'U_PhongBanTB', 'U_PBTB', 'U_BoPhanTB'])
  ) || notice.reportDept;
  const reportDeptVal = decodeValue(rawReportDept, [
    getHeaderValidMap(meta, ['U_Department', 'U_PhongBanTB']),
    meta.departments,
    DEFAULT_DEPARTMENT_LABELS,
  ]);

  const poVal = cleanStr(pickDocValue(doc, ['U_PO', 'U_PurchaseOrder']));
  const soVal = cleanStr(pickDocValue(doc, ['U_SO', 'U_SaleOrder', 'U_SalesOrder']));
  const prodVal = cleanStr(pickDocValue(doc, ['U_Prod', 'U_ProductionOrder', 'U_ProdOrder'])) || notice.prodOrder;
  const goodIssueVal = cleanStr(pickDocValue(doc, ['U_OIGE', 'U_GoodIssue', 'U_GoodsIssue']));
  const resolveDeptVal =
    decodeValue(
      cleanStr(pickDocValue(doc, ['U_OUDPGQ', 'U_PhongBanGQ', 'U_PBGQ'])) || notice.resolveDept,
      [getHeaderValidMap(meta, ['U_OUDPGQ', 'U_PhongBanGQ']), meta.departments]
    );
  const receivedDateVal =
    formatNoticeDetailDate(
      pickDocValue(doc, ['U_ThongTin', 'U_NgayNhan', 'U_datenhan', 'U_ReceivedDate'])
    ) || formatNoticeDetailDate(notice.receivedDate);

  const leftFields: NoticeDetailFieldItem[] = [
    { key: 'Code', label: 'Code', value: codeVal },
    { key: 'U_ItemCode', label: 'Mã sản phẩm', value: itemCodeVal },
    { key: 'U_ItemName', label: 'Tên sản phẩm', value: itemNameVal },
    { key: 'U_Qty', label: 'Số lượng', value: qtyVal },
    { key: 'U_Department', label: 'Phòng ban thông báo', value: reportDeptVal },
    { key: 'U_PO', label: 'Purchase order', value: poVal },
    { key: 'U_SO', label: 'Sale Order', value: soVal },
    { key: 'U_Prod', label: 'Production order', value: prodVal },
    { key: 'U_OIGE', label: 'Good issue', value: goodIssueVal },
    { key: 'U_OUDPGQ', label: 'Phòng ban giải quyết', value: resolveDeptVal },
    { key: 'U_ThongTin', label: 'Ngày nhận thông tin', value: receivedDateVal },
  ];

  // --- CỘT PHẢI (13 trường theo thứ tự SAP B1 @GNSPL) ---
  const rawNoticeType = cleanStr(pickDocValue(doc, ['U_sothongbao', 'U_LoaiThongBao'])) || notice.noticeTypeRaw;
  const noticeTypeVal =
    decodeValue(rawNoticeType, [
      getHeaderValidMap(meta, ['U_sothongbao', 'U_LoaiThongBao']),
      DEFAULT_NOTICE_TYPE_LABELS,
    ]) || notice.noticeTypeLabel;

  const statusRaw = cleanStr(pickDocValue(doc, ['U_status', 'U_TrangThai', 'U_Status'])) || notice.status;
  const statusLabel = decodeValue(statusRaw, [
    getHeaderValidMap(meta, ['U_status', 'U_TrangThai', 'U_Status']),
    DEFAULT_STATUS_LABELS,
  ]);
  const statusLower = statusLabel.toLowerCase();
  const statusTone: 'tracking' | 'closed' | 'neutral' =
    statusRaw === '2' || statusLower.includes('đóng') || statusLower.includes('closed')
      ? 'closed'
      : statusRaw === '1' || statusLower.includes('theo dõi') || statusLower.includes('tracking')
        ? 'tracking'
        : 'neutral';

  const issueDateVal =
    formatNoticeDetailDate(
      pickDocValue(doc, ['U_datephatsinh', 'U_NgayPhatSinh', 'U_IssueDate'])
    ) || formatNoticeDetailDate(notice.issueDate || notice.issueDateRaw);
  const resolvedDateVal =
    formatNoticeDetailDate(
      pickDocValue(doc, ['U_dategiaiquyet', 'U_NgayGiaiQuyet', 'U_ResolvedDate'])
    ) || formatNoticeDetailDate(notice.resolvedDate);

  const partnerVal =
    cleanStr(pickDocValue(doc, ['U_BP', 'U_DoiTac', 'U_CardName', 'U_CardCode'])) || notice.partner;

  const receiveDeptParts: string[] = [];
  const mainReceiveDept = decodeValue(
    cleanStr(pickDocValue(doc, ['U_OUDPTN', 'U_PhongBanTN', 'U_PBTN'])) || notice.receiveDept,
    [getHeaderValidMap(meta, ['U_OUDPTN', 'U_PhongBanTN']), meta.departments]
  );
  if (mainReceiveDept) receiveDeptParts.push(mainReceiveDept);
  if (detail?.departmentRows) {
    for (const r of detail.departmentRows) {
      for (const [ck, cv] of Object.entries(r)) {
        if (SYSTEM_ROW_KEYS.has(ck.toLowerCase())) continue;
        if (/phong.?ban|bo.?phan|dept|oudp|pb|bp|name|ten/i.test(ck)) {
          const val = decodeValue(cleanStr(cv), [meta.departments]);
          if (val && !receiveDeptParts.some((x) => x.toLowerCase() === val.toLowerCase())) {
            receiveDeptParts.push(val);
          }
        }
      }
    }
  } else if (notice.extraDepts) {
    for (const dep of notice.extraDepts) {
      const val = dep.trim();
      if (val && !receiveDeptParts.some((x) => x.toLowerCase() === val.toLowerCase())) {
        receiveDeptParts.push(val);
      }
    }
  }
  const receiveDeptVal = receiveDeptParts.join(', ');

  const gpoVal = cleanStr(pickDocValue(doc, ['U_GPO', 'U_GoodReceiptPO', 'U_GoodsReceiptPO']));
  const deliveryVal = cleanStr(pickDocValue(doc, ['U_Delivery', 'U_ODLN']));
  const stageVal = cleanStr(pickDocValue(doc, ['U_congdoan', 'U_CongDoan', 'U_Stage'])) || notice.stageCode;
  const solverVal = cleanStr(pickDocValue(doc, ['U_OUSR', 'U_NguoiGiaiQuyet', 'U_UserGQ']));
  const classifyVal = decodeValue(cleanStr(pickDocValue(doc, ['U_Phanloai', 'U_PhanLoai'])), [
    getHeaderValidMap(meta, ['U_Phanloai', 'U_PhanLoai']),
  ]);
  const approvalVal = decodeValue(cleanStr(pickDocValue(doc, ['U_PheDuyet'])), [
    getHeaderValidMap(meta, ['U_PheDuyet']),
    DEFAULT_RETURN_GOODS_LABELS,
  ]);

  const rightFields: NoticeDetailFieldItem[] = [
    { key: 'U_sothongbao', label: 'Loại thông báo', value: noticeTypeVal },
    { key: 'U_status', label: 'Trạng thái', value: statusLabel },
    { key: 'U_datephatsinh', label: 'Ngày phát sinh lỗi', value: issueDateVal },
    { key: 'U_dategiaiquyet', label: 'Ngày giải quyết lỗi', value: resolvedDateVal },
    { key: 'U_BP', label: 'Đối tác thông báo', value: partnerVal },
    { key: 'U_OUDPTN', label: 'Phòng ban tiếp nhận', value: receiveDeptVal },
    { key: 'U_GPO', label: 'Good Receipt PO', value: gpoVal },
    { key: 'U_Delivery', label: 'Delivery', value: deliveryVal },
    { key: 'U_congdoan', label: 'Công đoạn', value: stageVal },
    { key: 'U_OUSR', label: 'Người giải quyết', value: solverVal },
    { key: 'U_Phanloai', label: 'Phân loại thông báo', value: classifyVal },
    { key: 'U_PheDuyet', label: 'Phê duyệt', value: approvalVal },
  ];

  const problemDesc =
    cleanStr(pickDocValue(doc, ['U_des', 'U_MoTaVanDe', 'U_MoTa'])) ||
    notice.problemDesc ||
    cleanStr(pickDocValue(doc, ['Remark']));

  const cause = buildDynamicColumnsAndRows(
    detail?.causeRows ?? [],
    meta.causeColumns,
    DEFAULT_CAUSE_COLUMNS,
    meta
  );

  const attachments = buildDynamicColumnsAndRows(
    detail?.attachmentRows ?? [],
    meta.attachmentColumns,
    DEFAULT_ATTACHMENT_COLUMNS,
    meta
  );

  const docLookupId = cleanStr(detail?.docEntry ?? doc.DocEntry ?? doc.DocNum) || notice.code;
  const codeParam = cleanStr(detail?.code) || notice.code;

  let defectImages: NoticeDetailImageItem[] = [];
  if (Array.isArray(detail?.imageAttachments) && detail.imageAttachments.length > 0) {
    defectImages = detail.imageAttachments.map((img, i) => {
      const idx = typeof img.index === 'number' ? img.index : i;
      return {
        index: idx,
        fileName: img.fileName || img.rawPath.split(/[\\/]/).pop() || `image-${idx + 1}`,
        rawPath: img.rawPath,
        mimeType: img.mimeType || 'image/png',
        url: buildNoticeAttachmentImageUrl(docLookupId, idx, codeParam),
      };
    });
  } else if (Array.isArray(detail?.attachmentRows) && detail.attachmentRows.length > 0) {
    const extRe = /\.(png|jpe?g|webp|gif|bmp)(?:[?#].*)?$/i;
    for (const row of detail.attachmentRows) {
      let matchedPath = '';
      for (const [k, v] of Object.entries(row)) {
        if (SYSTEM_ROW_KEYS.has(k.toLowerCase())) continue;
        const s = cleanStr(v);
        if (s && extRe.test(s)) {
          matchedPath = s;
          break;
        }
      }
      if (!matchedPath) continue;
      const idx = defectImages.length;
      defectImages.push({
        index: idx,
        fileName: matchedPath.split(/[\\/]/).filter(Boolean).pop() || matchedPath,
        rawPath: matchedPath,
        mimeType: 'image/png',
        url: buildNoticeAttachmentImageUrl(docLookupId, idx, codeParam),
      });
    }
  }

  // Chèn cột "Hình ảnh lỗi" ngay sau cột "Mô tả nguyên nhân"
  const causeColumnsWithImages = [...cause.columns];
  const causeDescIdx = causeColumnsWithImages.findIndex((c) => {
    const norm = stripDiacriticsLower(c.label);
    return norm.includes('mo ta nguyen nhan') || /mo.?ta.?n(?:guyen)?n|mtnn/i.test(c.key);
  });
  const causeCodeIdx = causeColumnsWithImages.findIndex((c) => {
    const norm = stripDiacriticsLower(c.label);
    return norm.includes('ma nguyen nhan') || /ma.?n(?:guyen)?n|cause.?code/i.test(c.key);
  });
  const insertAt = causeDescIdx >= 0 ? causeDescIdx + 1 : causeCodeIdx >= 0 ? causeCodeIdx + 1 : 0;
  causeColumnsWithImages.splice(insertAt, 0, {
    key: DEFECT_IMAGES_COLUMN_KEY,
    label: 'Hình ảnh lỗi',
  });

  const causeRowsWithImages =
    cause.rows.length > 0
      ? cause.rows
      : defectImages.length > 0
        ? [{ rowNumber: 1, cells: {} }]
        : [];

  return {
    leftFields,
    rightFields,
    problemDesc,
    statusRaw,
    statusLabel,
    statusTone,
    causeColumns: causeColumnsWithImages,
    causeRows: causeRowsWithImages,
    attachmentColumns: attachments.columns,
    attachmentRows: attachments.rows,
    defectImages,
  };
}

function getNoticeItemKey(n: QualityNotice): string {
  return (n.itemCode || cleanStr(n.raw?.U_ItemCode)).trim().toLowerCase();
}

function getNoticeUniqueKey(n: QualityNotice): string {
  const docId = cleanStr(n.raw?.DocEntry ?? n.raw?.DocNum);
  return docId ? `doc:${docId}` : `id:${n.code}|${n.id}`;
}

function compareNoticesNewestFirst(a: QualityNotice, b: QualityNotice): number {
  const dateCmp = (b.issueDate || '').localeCompare(a.issueDate || '');
  if (dateCmp !== 0) return dateCmp;
  const numA = Number(a.code);
  const numB = Number(b.code);
  if (Number.isFinite(numA) && Number.isFinite(numB) && numA !== numB) {
    return numB - numA;
  }
  return b.code.localeCompare(a.code, 'vi');
}

/**
 * Tìm tất cả phiếu Thông báo chất lượng có cùng Mã sản phẩm (1 mã có thể có nhiều phiếu),
 * khử trùng theo DocEntry/DocNum và sắp xếp phiếu mới nhất lên đầu.
 */
export function findRelatedNoticesForItem(
  targetNotice: QualityNotice,
  allNotices: QualityNotice[]
): QualityNotice[] {
  const targetItemKey = getNoticeItemKey(targetNotice);
  if (!targetItemKey) return [targetNotice];

  const uniqueMap = new Map<string, QualityNotice>();
  for (const n of allNotices) {
    if (getNoticeItemKey(n) !== targetItemKey) continue;
    const uk = getNoticeUniqueKey(n);
    if (!uniqueMap.has(uk)) uniqueMap.set(uk, n);
  }
  const targetUk = getNoticeUniqueKey(targetNotice);
  if (!uniqueMap.has(targetUk)) {
    uniqueMap.set(targetUk, targetNotice);
  }

  return Array.from(uniqueMap.values()).sort(compareNoticesNewestFirst);
}

/**
 * Gom tất cả phiếu Thông báo chất lượng theo từng Mã sản phẩm (chuẩn hóa chữ thường),
 * khử trùng theo DocEntry/DocNum và sắp xếp mới nhất lên đầu.
 */
export function buildNoticesByItemCodeMap(
  notices: QualityNotice[]
): Map<string, QualityNotice[]> {
  const buckets = new Map<string, Map<string, QualityNotice>>();
  for (const n of notices) {
    const itemKey = getNoticeItemKey(n);
    if (!itemKey) continue;
    let uniqueMap = buckets.get(itemKey);
    if (!uniqueMap) {
      uniqueMap = new Map<string, QualityNotice>();
      buckets.set(itemKey, uniqueMap);
    }
    const uk = getNoticeUniqueKey(n);
    if (!uniqueMap.has(uk)) {
      uniqueMap.set(uk, n);
    }
  }

  const out = new Map<string, QualityNotice[]>();
  for (const [itemKey, uniqueMap] of buckets.entries()) {
    out.set(itemKey, Array.from(uniqueMap.values()).sort(compareNoticesNewestFirst));
  }
  return out;
}

export function lookupNoticesByProductCode(
  map: Map<string, QualityNotice[]>,
  productCode: string
): QualityNotice[] {
  const key = cleanStr(productCode).toLowerCase();
  if (!key) return [];
  return map.get(key) ?? [];
}
