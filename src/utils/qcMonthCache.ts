import { normalizeSapDate } from '../services/qcFieldMapper';
import type { SapConnectionSettings } from '../types/qc';

export interface DateRangeIso {
  from: string;
  to: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function getMonthRangeIso(year: number, month: number): DateRangeIso & { monthKey: string } {
  const lastDay = new Date(year, month, 0).getDate();
  return {
    monthKey: `${year}-${pad2(month)}`,
    from: `${year}-${pad2(month)}-01`,
    to: `${year}-${pad2(month)}-${pad2(lastDay)}`,
  };
}

export function getCurrentMonthRangeIso(now = new Date()): DateRangeIso & { monthKey: string } {
  return getMonthRangeIso(now.getFullYear(), now.getMonth() + 1);
}

/** Danh sách các khóa tháng (YYYY-MM) từ Tháng 1 tới tháng hiện tại trong năm. */
export function getExpectedYearMonthKeys(now = new Date()): string[] {
  const year = now.getFullYear();
  const maxMonth = now.getMonth() + 1;
  const keys: string[] = [];
  for (let m = 1; m <= maxMonth; m++) {
    keys.push(`${year}-${pad2(m)}`);
  }
  return keys;
}

/** Toàn bộ các tháng dương lịch (YYYY-MM) mà khoảng [fromIso, toIso] chạm tới (tối đa 18 tháng). */
export function getSpannedMonthKeys(fromIso: string, toIso: string): string[] {
  const mFrom = String(fromIso || '').match(/^(\d{4})-(\d{2})-\d{2}$/);
  const mTo = String(toIso || '').match(/^(\d{4})-(\d{2})-\d{2}$/);
  if (!mFrom || !mTo || fromIso > toIso) return [];
  const startY = Number(mFrom[1]);
  const startM = Number(mFrom[2]);
  const endY = Number(mTo[1]);
  const endM = Number(mTo[2]);
  const span = (endY - startY) * 12 + (endM - startM) + 1;
  if (span <= 0 || span > 18) return [];

  const keys: string[] = [];
  let y = startY;
  let m = startM;
  for (let i = 0; i < span; i++) {
    keys.push(`${y}-${pad2(m)}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return keys;
}

/** Chỉ trả về các tháng dương lịch (YYYY-MM) được bao phủ TRỌN VẸN từ ngày 01 đến cuối tháng bởi [fromIso, toIso]. */
export function extractCoveredFullMonthKeys(fromIso: string, toIso: string): string[] {
  const spanned = getSpannedMonthKeys(fromIso, toIso);
  const full: string[] = [];
  for (const mk of spanned) {
    const [yStr, mStr] = mk.split('-');
    const bounds = getMonthRangeIso(Number(yStr), Number(mStr));
    if (fromIso <= bounds.from && toIso >= bounds.to) {
      full.push(mk);
    }
  }
  return full;
}

export function mergeMonthKeySets(existing: string[], added: string[]): string[] {
  const set = new Set<string>();
  for (const k of existing) {
    if (/^\d{4}-\d{2}$/.test(k)) set.add(k);
  }
  for (const k of added) {
    if (/^\d{4}-\d{2}$/.test(k)) set.add(k);
  }
  return Array.from(set).sort();
}

export function isContiguousMonthKeys(monthKeys: string[]): boolean {
  if (monthKeys.length === 0) return false;
  const sorted = Array.from(new Set(monthKeys)).sort();
  const [y0, m0] = sorted[0].split('-').map(Number);
  const [y1, m1] = sorted[sorted.length - 1].split('-').map(Number);
  if (!y0 || !m0 || !y1 || !m1) return false;
  const expectedCount = (y1 - y0) * 12 + (m1 - m0) + 1;
  return expectedCount === sorted.length;
}

export function rangeCoversWindow(outer: DateRangeIso, inner: DateRangeIso): boolean {
  return (
    Boolean(outer.from && outer.to && inner.from && inner.to) &&
    outer.from <= inner.from &&
    outer.to >= inner.to
  );
}

/**
 * Kiểm tra kỳ đang chọn đã có sẵn dữ liệu trong bộ đệm trình duyệt hay chưa:
 * - Ưu tiên kiểm tra theo tập tháng đã tải (loadedMonths) -> chuyển tháng bất kỳ tức thì 0ms.
 * - Fallback kiểm tra theo khoảng liên tục loadedRange (cho kỳ tùy chọn hoặc snapshot cũ).
 */
export function isWindowCoveredByCache(
  windowRange: DateRangeIso | null,
  loadedRange: DateRangeIso,
  loadedMonths: string[]
): boolean {
  if (!windowRange || !windowRange.from || !windowRange.to) return true;
  if (loadedMonths.length > 0) {
    const needed = getSpannedMonthKeys(windowRange.from, windowRange.to);
    if (needed.length > 0 && needed.every((mk) => loadedMonths.includes(mk))) {
      return true;
    }
  }
  return rangeCoversWindow(loadedRange, windowRange);
}

/** Kiểm tra đã nạp đủ toàn bộ các tháng từ Tháng 1 đến tháng hiện tại trong năm chưa. */
export function hasAllExpectedYearMonths(loadedMonths: string[], now = new Date()): boolean {
  const expected = getExpectedYearMonthKeys(now);
  return expected.every((mk) => loadedMonths.includes(mk));
}

function getRowEffectiveDate(
  row: Record<string, unknown>,
  mapping: SapConnectionSettings['fieldMapping']
): string {
  const dateFields = [
    'U_FilterDate',
    mapping.docDate,
    'U_PlannedDate',
    'U_DocDate',
    'DocDate',
    'CreateDate',
    'UpdateDate',
    'NgayCT',
    'NgayChungTu',
  ];
  for (const field of dateFields) {
    if (!field) continue;
    const iso = normalizeSapDate(row[field]).iso;
    if (iso) return iso;
  }
  return '';
}

/**
 * Gộp dữ liệu của một tập tháng dương lịch cụ thể (VD: ['2026-02'] hoặc ['2026-01'..'2026-11'])
 * vào kho rawRows hiện có mà KHÔNG làm mất dữ liệu các tháng khác đã tải trước đó.
 */
export function mergeRowsForMonthKeys(
  existingRows: Record<string, unknown>[],
  incomingRows: Record<string, unknown>[],
  monthKeys: string[],
  mapping: SapConnectionSettings['fieldMapping']
): Record<string, unknown>[] {
  if (monthKeys.length === 0) return existingRows;
  const targetMonths = new Set(monthKeys);
  if (existingRows.length === 0) {
    return incomingRows.filter((row) => {
      const iso = getRowEffectiveDate(row, mapping);
      return !iso || targetMonths.has(iso.slice(0, 7));
    });
  }

  const keepExisting: Record<string, unknown>[] = [];
  const existingUndatedCounts = new Map<string, number>();

  for (const row of existingRows) {
    const iso = getRowEffectiveDate(row, mapping);
    if (!iso) {
      keepExisting.push(row);
      const key = JSON.stringify(row);
      existingUndatedCounts.set(key, (existingUndatedCounts.get(key) || 0) + 1);
      continue;
    }
    if (!targetMonths.has(iso.slice(0, 7))) {
      keepExisting.push(row);
    }
  }

  const acceptedIncoming: Record<string, unknown>[] = [];
  const incomingUndatedCounts = new Map<string, number>();

  for (const row of incomingRows) {
    const iso = getRowEffectiveDate(row, mapping);
    if (iso) {
      if (targetMonths.has(iso.slice(0, 7))) {
        acceptedIncoming.push(row);
      }
      continue;
    }
    const key = JSON.stringify(row);
    const seenCount = incomingUndatedCounts.get(key) || 0;
    const existingCount = existingUndatedCounts.get(key) || 0;
    if (seenCount >= existingCount) {
      acceptedIncoming.push(row);
    }
    incomingUndatedCounts.set(key, seenCount + 1);
  }

  return [...keepExisting, ...acceptedIncoming];
}
