import type {
  DatePreset,
  MesNgMaterialItem,
  MesNgWarehouseInfo,
  QcOrder,
  SapGrpoMaterialReceiptItem,
} from '../types/qc';
import { resolveDateBounds } from '../utils/qcAnalytics';

export const DEFAULT_NG_WAREHOUSES: readonly MesNgWarehouseInfo[] = [
  { code: 'NG_CCDC', name: 'Kho NG CCDC' },
  { code: 'NG_CKCNC', name: 'Kho NG CK- CNC' },
  { code: 'NG_CT', name: 'Kho NG Chế tạo' },
  { code: 'NG_GC', name: 'Kho NG Gia công' },
  { code: 'NG_HAN', name: 'Kho NG Hàn' },
  { code: 'NG_LK', name: 'KHO NG LK' },
  { code: 'NG_QC', name: 'Kho NG QC' },
  { code: 'NG_TP', name: 'Kho NG thành phẩm' },
  { code: 'NG_TPGC', name: 'Kho NG TPGC' },
  { code: 'NG_VT', name: 'Kho NG vật tư' },
  { code: 'NG_XLBM', name: 'Kho NG XLBM' },
];

function roundQty(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1000) / 1000;
}

function roundPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10000) / 10000;
}

export function normalizeNgWarehouseKey(rawCode: string): string {
  return String(rawCode || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .slice(0, 80);
}

export function isIncludedNgWarehouseCode(warehouseNumber?: string): boolean {
  const clean = String(warehouseNumber || '').trim();
  if (!clean || !/^NG/i.test(clean)) return false;
  const alnum = clean.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!alnum || alnum === 'NGNEWMD') return false;
  return true;
}

export function isMesMaterialCategory(rawType?: string): boolean {
  const norm = String(rawType || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/^\d+/, '');
  if (!norm) return true; // backend đã lọc sẵn Material; giữ dự phòng nếu cột rỗng
  return norm === 'component' || norm === 'material' || norm === 'rawmaterial';
}

export function isIncomingMaterialSapOrder(order: QcOrder): boolean {
  if (!order || order.inspectionCode !== 'I') return false;
  const targetWhs = String(
    order.targetWarehouse ?? order.raw?.U_WhsCode2 ?? ''
  )
    .trim()
    .toUpperCase();
  return targetWhs === 'VT001';
}

export function getSapOrderTransactionQty(order: QcOrder): number {
  if (typeof order.quantity === 'number' && Number.isFinite(order.quantity)) {
    return Math.max(0, order.quantity);
  }
  const rawVal = order.raw?.U_Quantity ?? order.raw?.Quantity;
  if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
    return Math.max(0, rawVal);
  }
  const parsed = Number(String(rawVal ?? '').trim().replace(/,/g, ''));
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

export interface IncomingMaterialScopeEntry {
  key: string;
  code: string;
  label: string;
  ngQuantity: number;
  incomingQuantity: number;
  ngRatePct: number | null;
  targetPct: number;
  hasCustomTarget: boolean;
  isWithinTarget: boolean | null;
  deltaFromTarget: number | null;
  ngRowCount: number;
  incomingOrderCount: number;
  shareOfNgPct: number;
}

export interface IncomingMaterialAnalytics {
  factory: IncomingMaterialScopeEntry;
  warehouses: IncomingMaterialScopeEntry[];
  scopedNgItems: MesNgMaterialItem[];
  scopedIncomingReceipts: SapGrpoMaterialReceiptItem[];
  activeWarehouseCount: number;
}

export function filterGrpoReceiptsByDate(
  receipts: SapGrpoMaterialReceiptItem[],
  datePreset: DatePreset,
  dateFrom: string,
  dateTo: string,
  dateMonth?: number,
  dateYear?: number
): SapGrpoMaterialReceiptItem[] {
  const bounds = resolveDateBounds(datePreset, dateFrom, dateTo, dateMonth, dateYear);
  const hasBounds = Boolean(bounds.from || bounds.to);
  if (!hasBounds) return receipts || [];
  return (receipts || []).filter((r) => {
    const d = String(r.docDate || '').trim().slice(0, 10);
    if (!d) return false;
    if (bounds.from && d < bounds.from) return false;
    if (bounds.to && d > bounds.to) return false;
    return true;
  });
}

function buildScopeEntry(params: {
  key: string;
  code: string;
  label: string;
  ngQuantity: number;
  incomingQuantity: number;
  targetPct: number;
  hasCustomTarget: boolean;
  ngRowCount: number;
  incomingOrderCount: number;
  totalNgQuantity: number;
}): IncomingMaterialScopeEntry {
  const ngQuantity = roundQty(Math.max(0, params.ngQuantity));
  const incomingQuantity = roundQty(Math.max(0, params.incomingQuantity));
  const ngRatePct =
    incomingQuantity > 0 ? roundPct((ngQuantity / incomingQuantity) * 100) : null;
  const isWithinTarget = ngRatePct === null ? null : ngRatePct <= params.targetPct;
  const deltaFromTarget =
    ngRatePct === null ? null : roundPct(ngRatePct - params.targetPct);
  const shareOfNgPct =
    params.totalNgQuantity > 0
      ? Math.round((ngQuantity / params.totalNgQuantity) * 1000) / 10
      : 0;

  return {
    key: params.key,
    code: params.code,
    label: params.label,
    ngQuantity,
    incomingQuantity,
    ngRatePct,
    targetPct: params.targetPct,
    hasCustomTarget: params.hasCustomTarget,
    isWithinTarget,
    deltaFromTarget,
    ngRowCount: params.ngRowCount,
    incomingOrderCount: params.incomingOrderCount,
    shareOfNgPct,
  };
}

export interface ComputeIncomingMaterialParams {
  grpoReceipts: SapGrpoMaterialReceiptItem[];
  ngItems: MesNgMaterialItem[];
  ngWarehouses?: MesNgWarehouseInfo[];
  datePreset: DatePreset;
  dateMonth?: number;
  dateYear?: number;
  dateFrom: string;
  dateTo: string;
  factoryTargetPct?: number;
  warehouseTargets?: Record<string, number>;
}

export function computeIncomingMaterialAnalytics({
  grpoReceipts,
  ngItems,
  ngWarehouses = [],
  datePreset,
  dateMonth,
  dateYear,
  dateFrom,
  dateTo,
  factoryTargetPct = 1,
  warehouseTargets = {},
}: ComputeIncomingMaterialParams): IncomingMaterialAnalytics {
  const bounds = resolveDateBounds(datePreset, dateFrom, dateTo, dateMonth, dateYear);
  const hasBounds = Boolean(bounds.from || bounds.to);

  // 1. Mẫu số: Tổng số lượng (KG) từ Phiếu nhập kho hàng mua (PurchaseDeliveryNotes · ĐVT = KG · VT001)
  const scopedIncomingReceipts = filterGrpoReceiptsByDate(
    grpoReceipts || [],
    datePreset,
    dateFrom,
    dateTo,
    dateMonth,
    dateYear
  );
  let incomingQuantity = 0;
  for (const r of scopedIncomingReceipts) {
    incomingQuantity += Math.max(0, Number(r.quantity) || 0);
  }
  incomingQuantity = roundQty(incomingQuantity);

  // 2. Đăng ký sẵn toàn bộ kho NG (trừ NG_NewMD) để hiển thị đủ kể cả kho đang 0
  const whsMap = new Map<
    string,
    { key: string; code: string; label: string; ngQuantity: number; ngRowCount: number }
  >();
  const registerWhs = (code: string, name?: string) => {
    if (!isIncludedNgWarehouseCode(code)) return;
    const key = normalizeNgWarehouseKey(code);
    const existing = whsMap.get(key);
    if (!existing) {
      whsMap.set(key, {
        key,
        code: code.trim(),
        label: String(name || code).trim(),
        ngQuantity: 0,
        ngRowCount: 0,
      });
    } else if (name && existing.label === existing.code) {
      existing.label = name.trim();
    }
  };

  for (const w of DEFAULT_NG_WAREHOUSES) registerWhs(w.code, w.name);
  for (const w of ngWarehouses || []) registerWhs(w.code, w.name);

  // 3. Tử số: Tổng Qty của các lô Material (01component) trong kho bắt đầu bằng NG (trừ NG_NewMD)
  const scopedNgItems: MesNgMaterialItem[] = [];
  let totalNgQuantity = 0;
  for (const item of ngItems || []) {
    if (!item || !isIncludedNgWarehouseCode(item.warehouseNumber)) continue;
    if (!isMesMaterialCategory(item.globalTypeOfMaterial)) continue;
    const qty = Math.max(0, Number(item.quantity) || 0);
    if (qty <= 0) continue;
    registerWhs(item.warehouseNumber);

    if (hasBounds) {
      const d = String(item.date || '').trim().slice(0, 10);
      if (!d) continue;
      if (bounds.from && d < bounds.from) continue;
      if (bounds.to && d > bounds.to) continue;
    }

    scopedNgItems.push(item);
    totalNgQuantity += qty;
    const key = normalizeNgWarehouseKey(item.warehouseNumber);
    const acc = whsMap.get(key);
    if (acc) {
      acc.ngQuantity += qty;
      acc.ngRowCount += 1;
    }
  }
  totalNgQuantity = roundQty(totalNgQuantity);

  const factory = buildScopeEntry({
    key: 'FACTORY',
    code: 'FACTORY',
    label: 'Tổng nhà máy',
    ngQuantity: totalNgQuantity,
    incomingQuantity,
    targetPct: factoryTargetPct,
    hasCustomTarget: false,
    ngRowCount: scopedNgItems.length,
    incomingOrderCount: scopedIncomingReceipts.length,
    totalNgQuantity,
  });

  const warehouses: IncomingMaterialScopeEntry[] = Array.from(whsMap.values())
    .map((w) => {
      const customTarget = warehouseTargets?.[w.key];
      const hasCustomTarget =
        typeof customTarget === 'number' && Number.isFinite(customTarget) && customTarget > 0;
      return buildScopeEntry({
        key: w.key,
        code: w.code,
        label: w.label,
        ngQuantity: w.ngQuantity,
        incomingQuantity,
        targetPct: hasCustomTarget ? customTarget : factoryTargetPct,
        hasCustomTarget,
        ngRowCount: w.ngRowCount,
        incomingOrderCount: scopedIncomingReceipts.length,
        totalNgQuantity,
      });
    })
    .sort(
      (a, b) =>
        b.ngQuantity - a.ngQuantity ||
        b.ngRowCount - a.ngRowCount ||
        a.code.localeCompare(b.code)
    );

  const activeWarehouseCount = warehouses.filter((w) => w.ngQuantity > 0).length;

  return {
    factory,
    warehouses,
    scopedNgItems,
    scopedIncomingReceipts,
    activeWarehouseCount,
  };
}

export interface IncomingMaterialMonthlyPoint {
  month: number;
  monthKey: string;
  label: string;
  shortLabel: string;
  ngQuantity: number;
  incomingQuantity: number;
  ngRatePct: number | null;
  ngRowCount: number;
  incomingOrderCount: number;
  isWithinTarget: boolean | null;
}

export function buildIncomingMaterialMonthlySeries(params: {
  grpoReceipts: SapGrpoMaterialReceiptItem[];
  ngItems: MesNgMaterialItem[];
  targetYear: number;
  scopeKey: string;
  targetPct?: number;
}): IncomingMaterialMonthlyPoint[] {
  const { grpoReceipts, ngItems, targetYear, scopeKey, targetPct = 1 } = params;
  const yearPrefix = `${targetYear}-`;
  const normScope = normalizeNgWarehouseKey(scopeKey);
  const isFactory = !normScope || normScope === 'factory';

  const buckets = Array.from({ length: 12 }, (_, idx) => ({
    month: idx + 1,
    monthKey: `${targetYear}-${String(idx + 1).padStart(2, '0')}`,
    ngQuantity: 0,
    incomingQuantity: 0,
    ngRowCount: 0,
    incomingOrderCount: 0,
  }));

  for (const r of grpoReceipts || []) {
    const effDate = String(r.docDate || '').trim();
    if (!effDate.startsWith(yearPrefix)) continue;
    const m = Number.parseInt(effDate.slice(5, 7), 10);
    if (!Number.isFinite(m) || m < 1 || m > 12) continue;
    const qty = Math.max(0, Number(r.quantity) || 0);
    buckets[m - 1].incomingQuantity += qty;
    buckets[m - 1].incomingOrderCount += 1;
  }

  for (const item of ngItems || []) {
    if (!item || !isIncludedNgWarehouseCode(item.warehouseNumber)) continue;
    if (!isMesMaterialCategory(item.globalTypeOfMaterial)) continue;
    if (!isFactory && normalizeNgWarehouseKey(item.warehouseNumber) !== normScope) continue;
    const d = String(item.date || '').trim();
    if (!d.startsWith(yearPrefix)) continue;
    const m = Number.parseInt(d.slice(5, 7), 10);
    if (!Number.isFinite(m) || m < 1 || m > 12) continue;
    const qty = Math.max(0, Number(item.quantity) || 0);
    if (qty <= 0) continue;
    buckets[m - 1].ngQuantity += qty;
    buckets[m - 1].ngRowCount += 1;
  }

  return buckets.map((b) => {
    const ngQuantity = roundQty(b.ngQuantity);
    const incomingQuantity = roundQty(b.incomingQuantity);
    const ngRatePct =
      incomingQuantity > 0 ? roundPct((ngQuantity / incomingQuantity) * 100) : null;
    return {
      month: b.month,
      monthKey: b.monthKey,
      label: `Tháng ${b.month}`,
      shortLabel: `T${b.month}`,
      ngQuantity,
      incomingQuantity,
      ngRatePct,
      ngRowCount: b.ngRowCount,
      incomingOrderCount: b.incomingOrderCount,
      isWithinTarget: ngRatePct === null ? null : ngRatePct <= targetPct,
    };
  });
}

function escapeCsvCell(value: unknown): string {
  const s = String(value ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function buildIncomingMaterialCsv(
  ngItems: MesNgMaterialItem[],
  incomingOrders: QcOrder[],
  tab: 'ng-items' | 'sap-orders'
): string {
  const rows: string[][] = [];
  if (tab === 'ng-items') {
    rows.push([
      'Số phiếu (Number)',
      'Kho NG (Warehouse)',
      'Mã nguyên vật liệu',
      'Tên nguyên vật liệu',
      'Loại vật tư',
      'Số lượng NG (Qty)',
      'Đơn vị',
      'SL quy đổi',
      'ĐVT quy đổi',
      'Số lô (Batch)',
      'Ngày (Date)',
      'Người nhận',
    ]);
    for (const item of ngItems) {
      rows.push([
        item.number,
        item.warehouseNumber,
        item.productNumber,
        item.productName,
        'Material',
        String(item.quantity),
        item.unit,
        String(item.addQuantity || ''),
        item.addUnit || '',
        item.batch,
        item.date,
        item.receivedBy,
      ]);
    }
  } else {
    rows.push([
      'Lệnh kiểm tra',
      'Ngày phát sinh',
      'Trạng thái',
      'Mã nguyên vật liệu',
      'Tên nguyên vật liệu',
      'Kho đích',
      'Số lượng giao dịch',
      'Nhà cung cấp',
    ]);
    for (const o of incomingOrders) {
      rows.push([
        o.orderNo || 'Chờ tạo lệnh',
        o.docDate,
        o.status,
        o.itemCode,
        o.itemName,
        o.targetWarehouse || '',
        String(getSapOrderTransactionQty(o)),
        o.supplierName || o.supplierCode || '',
      ]);
    }
  }
  return '\uFEFF' + rows.map((r) => r.map(escapeCsvCell).join(',')).join('\r\n');
}
