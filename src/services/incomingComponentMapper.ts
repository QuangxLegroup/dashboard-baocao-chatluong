import type {
  DatePreset,
  MesNgMaterialItem,
  QcOrder,
} from '../types/qc';
import { filterOrdersByDate, resolveDateBounds } from '../utils/qcAnalytics';
import { getSapOrderTransactionQty } from './incomingMaterialMapper';

export { getSapOrderTransactionQty };

function roundQty(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1000) / 1000;
}

function roundPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10000) / 10000;
}

export function normalizeComponentProductKey(rawCode: string): string {
  return String(rawCode || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

export function isNgVtWarehouseCode(warehouseNumber?: string): boolean {
  return String(warehouseNumber || '').trim().toUpperCase() === 'NG_VT';
}

export function isMesIntermediateCategory(rawType?: string): boolean {
  const norm = String(rawType || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/^\d+/, '');
  if (!norm) return true; // backend đã lọc sẵn Intermediate; giữ dự phòng nếu cột rỗng
  return norm === 'intermediate' || norm === 'semifinished' || norm === 'banthanhpham';
}

export function isIncomingComponentSapOrder(order: QcOrder): boolean {
  if (!order || order.inspectionCode !== 'I') return false;
  const targetWhs = String(
    order.targetWarehouse ?? order.raw?.U_WhsCode2 ?? ''
  )
    .trim()
    .toUpperCase();
  return targetWhs === 'LK001';
}

export interface IncomingComponentProductEntry {
  key: string;
  productNumber: string;
  productName: string;
  unit: string;
  ngQuantity: number;
  incomingQuantity: number;
  ngRatePct: number | null;
  ngRowCount: number;
  incomingOrderCount: number;
  shareOfNgPct: number;
}

export interface IncomingComponentAnalytics {
  ngQuantity: number;
  incomingQuantity: number;
  ngRatePct: number | null;
  ngRowCount: number;
  incomingOrderCount: number;
  primaryUnit: string;
  byProduct: IncomingComponentProductEntry[];
  scopedNgItems: MesNgMaterialItem[];
  scopedIncomingOrders: QcOrder[];
}

export interface ComputeIncomingComponentParams {
  sapOrders: QcOrder[];
  ngItems: MesNgMaterialItem[];
  datePreset: DatePreset;
  dateMonth?: number;
  dateYear?: number;
  dateFrom: string;
  dateTo: string;
}

export function computeIncomingComponentAnalytics({
  sapOrders,
  ngItems,
  datePreset,
  dateMonth,
  dateYear,
  dateFrom,
  dateTo,
}: ComputeIncomingComponentParams): IncomingComponentAnalytics {
  const bounds = resolveDateBounds(datePreset, dateFrom, dateTo, dateMonth, dateYear);
  const hasBounds = Boolean(bounds.from || bounds.to);

  // 1. Mẫu số: Tổng số lượng giao dịch của các lệnh Kiểm soát CL đầu vào (I), tất cả trạng thái, kho đích LK001
  const dateScopedSap = filterOrdersByDate(sapOrders || [], datePreset, dateFrom, dateTo, dateMonth, dateYear);
  const scopedIncomingOrders: QcOrder[] = [];
  let incomingQuantity = 0;
  for (const order of dateScopedSap) {
    if (!isIncomingComponentSapOrder(order)) continue;
    scopedIncomingOrders.push(order);
    incomingQuantity += getSapOrderTransactionQty(order);
  }
  incomingQuantity = roundQty(incomingQuantity);

  // 2. Tử số: Tổng Qty của các lô Intermediate trong kho NG_VT đã loại bỏ mã có trong bảng Technologies (lọc ở backend)
  const scopedNgItems: MesNgMaterialItem[] = [];
  let ngQuantity = 0;
  const unitCounts = new Map<string, number>();
  const productMap = new Map<
    string,
    {
      key: string;
      productNumber: string;
      productName: string;
      unit: string;
      ngQuantity: number;
      ngRowCount: number;
    }
  >();

  for (const item of ngItems || []) {
    if (!item || !isNgVtWarehouseCode(item.warehouseNumber)) continue;
    if (!isMesIntermediateCategory(item.globalTypeOfMaterial)) continue;
    const qty = Math.max(0, Number(item.quantity) || 0);
    if (qty <= 0) continue;

    if (hasBounds) {
      const d = String(item.date || '').trim().slice(0, 10);
      if (!d) continue;
      if (bounds.from && d < bounds.from) continue;
      if (bounds.to && d > bounds.to) continue;
    }

    scopedNgItems.push(item);
    ngQuantity += qty;
    const unit = String(item.unit || 'PCS').trim() || 'PCS';
    unitCounts.set(unit, (unitCounts.get(unit) || 0) + qty);

    const productNumber = String(item.productNumber || '').trim() || '(Chưa có mã)';
    const key = normalizeComponentProductKey(productNumber) || '(UNKNOWN)';
    const existing = productMap.get(key);
    if (!existing) {
      productMap.set(key, {
        key,
        productNumber,
        productName: String(item.productName || '').trim(),
        unit,
        ngQuantity: qty,
        ngRowCount: 1,
      });
    } else {
      existing.ngQuantity += qty;
      existing.ngRowCount += 1;
      if (!existing.productName && item.productName) {
        existing.productName = String(item.productName).trim();
      }
    }
  }

  ngQuantity = roundQty(ngQuantity);
  const ngRatePct =
    incomingQuantity > 0 ? roundPct((ngQuantity / incomingQuantity) * 100) : null;

  let primaryUnit = 'PCS';
  let bestUnitQty = -1;
  for (const [u, uQty] of unitCounts.entries()) {
    if (uQty > bestUnitQty) {
      bestUnitQty = uQty;
      primaryUnit = u;
    }
  }

  const byProduct: IncomingComponentProductEntry[] = Array.from(productMap.values())
    .map((p) => {
      const roundedNg = roundQty(p.ngQuantity);
      return {
        key: p.key,
        productNumber: p.productNumber,
        productName: p.productName,
        unit: p.unit,
        ngQuantity: roundedNg,
        incomingQuantity,
        ngRatePct:
          incomingQuantity > 0 ? roundPct((roundedNg / incomingQuantity) * 100) : null,
        ngRowCount: p.ngRowCount,
        incomingOrderCount: scopedIncomingOrders.length,
        shareOfNgPct:
          ngQuantity > 0 ? Math.round((roundedNg / ngQuantity) * 1000) / 10 : 0,
      };
    })
    .sort(
      (a, b) =>
        b.ngQuantity - a.ngQuantity ||
        b.ngRowCount - a.ngRowCount ||
        a.productNumber.localeCompare(b.productNumber)
    );

  return {
    ngQuantity,
    incomingQuantity,
    ngRatePct,
    ngRowCount: scopedNgItems.length,
    incomingOrderCount: scopedIncomingOrders.length,
    primaryUnit,
    byProduct,
    scopedNgItems,
    scopedIncomingOrders,
  };
}

export interface IncomingComponentMonthlyPoint {
  month: number;
  monthKey: string;
  label: string;
  shortLabel: string;
  ngQuantity: number;
  incomingQuantity: number;
  ngRatePct: number | null;
  ngRowCount: number;
  incomingOrderCount: number;
}

export function buildIncomingComponentMonthlySeries(params: {
  sapOrders: QcOrder[];
  ngItems: MesNgMaterialItem[];
  targetYear: number;
  productFilter?: string;
}): IncomingComponentMonthlyPoint[] {
  const { sapOrders, ngItems, targetYear, productFilter = 'ALL' } = params;
  const yearPrefix = `${targetYear}-`;
  const normFilter = normalizeComponentProductKey(productFilter);
  const isAll = !normFilter || normFilter === 'ALL';

  const buckets = Array.from({ length: 12 }, (_, idx) => ({
    month: idx + 1,
    monthKey: `${targetYear}-${String(idx + 1).padStart(2, '0')}`,
    ngQuantity: 0,
    incomingQuantity: 0,
    ngRowCount: 0,
    incomingOrderCount: 0,
  }));

  for (const order of sapOrders || []) {
    if (!isIncomingComponentSapOrder(order)) continue;
    const effDate = String(order.filterDate || order.docDate || '').trim();
    if (!effDate.startsWith(yearPrefix)) continue;
    const m = Number.parseInt(effDate.slice(5, 7), 10);
    if (!Number.isFinite(m) || m < 1 || m > 12) continue;
    const qty = getSapOrderTransactionQty(order);
    buckets[m - 1].incomingQuantity += qty;
    buckets[m - 1].incomingOrderCount += 1;
  }

  for (const item of ngItems || []) {
    if (!item || !isNgVtWarehouseCode(item.warehouseNumber)) continue;
    if (!isMesIntermediateCategory(item.globalTypeOfMaterial)) continue;
    if (!isAll && normalizeComponentProductKey(item.productNumber) !== normFilter) continue;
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
    };
  });
}
