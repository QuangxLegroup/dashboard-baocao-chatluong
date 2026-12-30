import type {
  CategoryBreakdownItem,
  DailyTrendPoint,
  DatePreset,
  QcFilterState,
  QcInspectionCode,
  QcOrder,
  QcPdDetailCode,
  QcStatusCode,
  QcSummaryMetrics,
} from '../types/qc';

const searchTextByOrder = new WeakMap<QcOrder, string>();

function getOrderSearchText(o: QcOrder): string {
  let value = searchTextByOrder.get(o);
  if (value === undefined) {
    value = [
      o.orderNo,
      o.itemCode,
      o.itemName,
      o.prodOrder,
      o.stageCode,
      o.supplierCode,
      o.supplierName,
      o.department,
      o.warehouse,
      o.batch,
      o.equipmentCode,
      o.equipmentName,
      o.inspectionType,
      o.inspectionCode,
      o.detailType,
      o.detailCode,
      o.status,
    ].join(' ').toLowerCase();
    searchTextByOrder.set(o, value);
  }
  return value;
}

function createSummaryAccumulator() {
  return {
    total: 0,
    requestedCount: 0,
    byStatus: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0, OTHER: 0 } as Record<QcStatusCode, number>,
    byInspection: { I: 0, P: 0, O: 0, G: 0, R: 0, PD: 0, SX: 0, OTHER: 0 } as Record<QcInspectionCode, number>,
    byPdDetail: { E: 0, SP: 0, MSA: 0, HC: 0, OTHER: 0 } as Record<QcPdDetailCode, number>,
  };
}

function addToSummary(
  summary: ReturnType<typeof createSummaryAccumulator>,
  o: QcOrder
): void {
  summary.total += 1;
  if (o.requested) summary.requestedCount += 1;
  summary.byStatus[o.statusCode] += 1;
  summary.byInspection[o.inspectionCode] += 1;
  if (o.inspectionCode === 'PD') summary.byPdDetail[o.detailCode] += 1;
}

function finishSummary(
  summary: ReturnType<typeof createSummaryAccumulator>
): QcSummaryMetrics {
  const completedCount = summary.byStatus['2'] + summary.byStatus['3'];
  return {
    ...summary,
    pdTotal: summary.byInspection.PD,
    completedCount,
    inProgressCount: summary.byStatus['4'] + summary.byStatus['5'],
    pendingCount: summary.byStatus['1'],
    completionRate: summary.total > 0 ? (completedCount / summary.total) * 100 : 0,
  };
}

function addToDailyTrend(
  map: Map<string, Omit<DailyTrendPoint, 'date' | 'label'>>,
  o: QcOrder
): void {
  const effDate = o.filterDate || o.docDate;
  if (!effDate) return;
  let entry = map.get(effDate);
  if (!entry) {
    entry = { total: 0, s1: 0, s2: 0, s3: 0, s4: 0, s5: 0, other: 0 };
    map.set(effDate, entry);
  }
  entry.total += 1;
  if (o.statusCode === '1') entry.s1 += 1;
  else if (o.statusCode === '2') entry.s2 += 1;
  else if (o.statusCode === '3') entry.s3 += 1;
  else if (o.statusCode === '4') entry.s4 += 1;
  else if (o.statusCode === '5') entry.s5 += 1;
  else entry.other += 1;
}

function enumerateIsoDatesInRange(fromIso: string, toIso: string, maxDays = 31): string[] {
  const mFrom = fromIso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const mTo = toIso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!mFrom || !mTo || fromIso > toIso) return [];
  const start = new Date(Number(mFrom[1]), Number(mFrom[2]) - 1, Number(mFrom[3]));
  const end = new Date(Number(mTo[1]), Number(mTo[2]) - 1, Number(mTo[3]));
  const diffDays = Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
  if (diffDays <= 0 || diffDays > maxDays) return [];
  const result: string[] = [];
  for (let i = 0; i < diffDays; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    result.push(toIsoLocalDate(d));
  }
  return result;
}

function finishDailyTrend(
  map: Map<string, Omit<DailyTrendPoint, 'date' | 'label'>>,
  maxPoints: number,
  dateBounds?: { from: string; to: string }
): DailyTrendPoint[] {
  // Nếu kỳ đang chọn nằm trong khoảng <= 31 ngày (VD: trọn Tháng 1..12 hoặc 7 ngày), điền đủ toàn bộ các ngày dương lịch
  if (dateBounds?.from && dateBounds?.to && map.size > 0) {
    const calendarDates = enumerateIsoDatesInRange(dateBounds.from, dateBounds.to, 31);
    for (const iso of calendarDates) {
      if (!map.has(iso)) {
        map.set(iso, { total: 0, s1: 0, s2: 0, s3: 0, s4: 0, s5: 0, other: 0 });
      }
    }
  }
  const sortedKeys = Array.from(map.keys()).sort();
  const sliced = maxPoints > 0 ? sortedKeys.slice(-maxPoints) : sortedKeys;
  return sliced.map((date) => {
    const parts = date.split('-');
    return {
      date,
      label: parts.length === 3 ? `${parts[2]}/${parts[1]}` : date,
      ...map.get(date)!,
    };
  });
}

export interface QcDashboardSelection {
  filteredOrders: QcOrder[];
  filteredSummary: QcSummaryMetrics;
  filteredDailyTrend: DailyTrendPoint[];
  summaryForInspectionCounts: QcSummaryMetrics;
  summaryForPdCounts: QcSummaryMetrics;
  summaryForStatusCounts: QcSummaryMetrics;
}

/** One source pass for the filtered rows and all filter-bar counters. */
export function selectQcDashboardData(
  orders: QcOrder[],
  filters: QcFilterState
): QcDashboardSelection {
  const query = filters.search.trim().toLowerCase();
  const { from, to } = resolveDateBounds(
    filters.datePreset,
    filters.dateFrom,
    filters.dateTo,
    filters.dateMonth,
    filters.dateYear
  );
  const selectedInspection = filters.inspectionCode;
  const selectedDetail = filters.detailCode;
  const selectedStatus = filters.statusCode;
  const filteredOrders: QcOrder[] = [];
  const filteredSummary = createSummaryAccumulator();
  const summaryForInspectionCounts = createSummaryAccumulator();
  const summaryForPdCounts = createSummaryAccumulator();
  const summaryForStatusCounts = createSummaryAccumulator();
  const dailyTrend = new Map<string, Omit<DailyTrendPoint, 'date' | 'label'>>();

  for (const o of orders) {
    if (filters.department && o.department !== filters.department) continue;
    if (filters.warehouse && o.warehouse !== filters.warehouse) continue;
    if (filters.stageCode && o.stageCode !== filters.stageCode) continue;
    if (filters.requestedFilter === 'Y' && !o.requested) continue;
    if (filters.requestedFilter === 'N' && o.requested) continue;
    const effDate = o.filterDate || o.docDate;
    if (from && effDate && effDate < from) continue;
    if (to && effDate && effDate > to) continue;
    if (query && !getOrderSearchText(o).includes(query)) continue;

    // The category counters honor the selected status but ignore inspection/detail.
    if (selectedStatus === 'ALL' || o.statusCode === selectedStatus) {
      addToSummary(summaryForInspectionCounts, o);
      if (o.inspectionCode === 'PD') addToSummary(summaryForPdCounts, o);
    }

    const matchesInspection = selectedInspection === 'ALL' || o.inspectionCode === selectedInspection;
    const matchesDetail =
      selectedInspection !== 'PD' || selectedDetail === 'ALL' || o.detailCode === selectedDetail;
    if (!matchesInspection || !matchesDetail) continue;

    // Status counters keep inspection/detail but intentionally ignore status.
    addToSummary(summaryForStatusCounts, o);
    if (selectedStatus !== 'ALL' && o.statusCode !== selectedStatus) continue;

    filteredOrders.push(o);
    addToSummary(filteredSummary, o);
    addToDailyTrend(dailyTrend, o);
  }

  return {
    filteredOrders,
    filteredSummary: finishSummary(filteredSummary),
    filteredDailyTrend: finishDailyTrend(dailyTrend, 62, { from, to }),
    summaryForInspectionCounts: finishSummary(summaryForInspectionCounts),
    summaryForPdCounts: finishSummary(summaryForPdCounts),
    summaryForStatusCounts: finishSummary(summaryForStatusCounts),
  };
}

function toIsoLocalDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function resolveDateBounds(
  preset: DatePreset,
  customFrom: string,
  customTo: string,
  selectedMonth?: number,
  selectedYear?: number
): { from: string; to: string } {
  const today = new Date();
  const todayIso = toIsoLocalDate(today);
  const year =
    typeof selectedYear === 'number' && selectedYear >= 2000 && selectedYear <= 2100
      ? Math.floor(selectedYear)
      : today.getFullYear();

  if (preset === 'all') return { from: '', to: '' };
  if (preset === 'custom') return { from: customFrom, to: customTo };
  if (preset === 'today') return { from: todayIso, to: todayIso };
  if (preset === 'year') {
    return { from: `${year}-01-01`, to: `${year}-12-31` };
  }
  if (preset === 'month') {
    const month =
      typeof selectedMonth === 'number' && selectedMonth >= 1 && selectedMonth <= 12
        ? Math.floor(selectedMonth)
        : today.getMonth() + 1;
    const mm = String(month).padStart(2, '0');
    const lastDay = new Date(year, month, 0).getDate();
    return {
      from: `${year}-${mm}-01`,
      to: `${year}-${mm}-${String(lastDay).padStart(2, '0')}`,
    };
  }

  const days = preset === '7d' ? 6 : preset === '30d' ? 29 : 89;
  const start = new Date(today);
  start.setDate(start.getDate() - days);
  return { from: toIsoLocalDate(start), to: todayIso };
}

export function filterOrdersByDate(
  orders: QcOrder[],
  preset: DatePreset,
  dateFrom: string,
  dateTo: string,
  dateMonth?: number,
  dateYear?: number
): QcOrder[] {
  const { from, to } = resolveDateBounds(preset, dateFrom, dateTo, dateMonth, dateYear);
  if (!from && !to) return orders;
  return orders.filter((o) => {
    const effDate = o.filterDate || o.docDate;
    if (from && effDate && effDate < from) return false;
    if (to && effDate && effDate > to) return false;
    return true;
  });
}

export function filterQcOrders(orders: QcOrder[], filters: QcFilterState): QcOrder[] {
  const query = filters.search.trim().toLowerCase();
  const { from, to } = resolveDateBounds(
    filters.datePreset,
    filters.dateFrom,
    filters.dateTo,
    filters.dateMonth,
    filters.dateYear
  );

  return orders.filter((o) => {
    if (filters.inspectionCode !== 'ALL' && o.inspectionCode !== filters.inspectionCode) {
      return false;
    }
    if (
      filters.inspectionCode === 'PD' &&
      filters.detailCode !== 'ALL' &&
      o.detailCode !== filters.detailCode
    ) {
      return false;
    }
    if (filters.statusCode !== 'ALL' && o.statusCode !== filters.statusCode) {
      return false;
    }
    if (filters.department && o.department !== filters.department) {
      return false;
    }
    if (filters.warehouse && o.warehouse !== filters.warehouse) {
      return false;
    }
    if (filters.stageCode && o.stageCode !== filters.stageCode) {
      return false;
    }
    if (filters.requestedFilter === 'Y' && !o.requested) {
      return false;
    }
    if (filters.requestedFilter === 'N' && o.requested) {
      return false;
    }
    const effDate = o.filterDate || o.docDate;
    if (from && effDate && effDate < from) {
      return false;
    }
    if (to && effDate && effDate > to) {
      return false;
    }
    if (query && !getOrderSearchText(o).includes(query)) return false;
    return true;
  });
}

export function computeQcSummary(orders: QcOrder[]): QcSummaryMetrics {
  const summary = createSummaryAccumulator();
  for (const o of orders) addToSummary(summary, o);
  return finishSummary(summary);
}

export function buildDailyTrend(
  orders: QcOrder[],
  maxPoints = 62,
  dateBounds?: { from: string; to: string }
): DailyTrendPoint[] {
  const map = new Map<string, Omit<DailyTrendPoint, 'date' | 'label'>>();
  for (const o of orders) addToDailyTrend(map, o);
  return finishDailyTrend(map, maxPoints, dateBounds);
}

export function computeQcSummaryAndDailyTrend(
  orders: QcOrder[],
  maxPoints = 62,
  dateBounds?: { from: string; to: string }
): { summary: QcSummaryMetrics; dailyTrend: DailyTrendPoint[] } {
  const summary = createSummaryAccumulator();
  const dailyTrend = new Map<string, Omit<DailyTrendPoint, 'date' | 'label'>>();
  for (const o of orders) {
    addToSummary(summary, o);
    addToDailyTrend(dailyTrend, o);
  }
  return {
    summary: finishSummary(summary),
    dailyTrend: finishDailyTrend(dailyTrend, maxPoints, dateBounds),
  };
}

export function buildCategoryBreakdown(
  orders: QcOrder[],
  getKey: (order: QcOrder) => string,
  getLabel?: (order: QcOrder) => string,
  emptyLabel = 'Chưa phân loại'
): CategoryBreakdownItem[] {
  const map = new Map<
    string,
    {
      label: string;
      total: number;
      s1: number;
      s2: number;
      s3: number;
      s4: number;
      s5: number;
    }
  >();

  for (const o of orders) {
    const rawKey = getKey(o).trim();
    const key = rawKey || '__EMPTY__';
    const label = (getLabel ? getLabel(o).trim() : rawKey) || emptyLabel;
    const entry = map.get(key) || { label, total: 0, s1: 0, s2: 0, s3: 0, s4: 0, s5: 0 };
    entry.total += 1;
    if (o.statusCode === '1') entry.s1 += 1;
    else if (o.statusCode === '2') entry.s2 += 1;
    else if (o.statusCode === '3') entry.s3 += 1;
    else if (o.statusCode === '4') entry.s4 += 1;
    else if (o.statusCode === '5') entry.s5 += 1;
    map.set(key, entry);
  }

  return Array.from(map.entries())
    .map(([key, item]) => {
      const completed = item.s2 + item.s3;
      return {
        key,
        label: item.label,
        total: item.total,
        s1: item.s1,
        s2: item.s2,
        s3: item.s3,
        s4: item.s4,
        s5: item.s5,
        completed,
        completionRate: item.total > 0 ? (completed / item.total) * 100 : 0,
      };
    })
    .sort((a, b) => b.total - a.total);
}

export function extractFilterOptions(orders: QcOrder[]): {
  departments: string[];
  warehouses: string[];
  stageCodes: string[];
} {
  const depts = new Set<string>();
  const whs = new Set<string>();
  const stages = new Set<string>();

  for (const o of orders) {
    if (o.department) depts.add(o.department);
    if (o.warehouse) whs.add(o.warehouse);
    if (o.stageCode) stages.add(o.stageCode);
  }

  return {
    departments: Array.from(depts).sort((a, b) => a.localeCompare(b, 'vi')),
    warehouses: Array.from(whs).sort((a, b) => a.localeCompare(b, 'vi')),
    stageCodes: Array.from(stages).sort((a, b) => a.localeCompare(b, 'vi')),
  };
}

