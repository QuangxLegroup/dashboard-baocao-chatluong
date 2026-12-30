import type {
  DatePreset,
  MesDailyRollup,
  MesOperationalTask,
  MesOperationalTasksResult,
  MesStageWasteTask,
  MesStageWastesResult,
  MesWarehouseScrapItem,
  MesWarehouseScrapRollup,
} from '../types/qc';
import { resolveDateBounds } from '../utils/qcAnalytics';
import { deduplicateMesOutputTasks } from './mesQuantity';
import { filterMesRollupsByDateRange, filterMesTasksByDateRange } from './qualityNoticeMapper';

export type StageDefectMaterialCategory = 'final' | 'semi';
export type StageDefectMaterialFilter = 'ALL' | StageDefectMaterialCategory;

export interface StageDefectFilterState {
  search: string;
  productNumber: string; // 'ALL' hoặc mã công đoạn cố định chính xác (Order product number)
  division: string; // 'ALL' hoặc tên bộ phận
  productionLine: string; // 'ALL' hoặc tên Line
  operationName?: string; // 'ALL' hoặc tên công đoạn (Name)
  materialCategory: StageDefectMaterialFilter;
  datePreset: DatePreset;
  dateMonth?: number;
  dateYear?: number;
  dateFrom: string;
  dateTo: string;
}

export interface StageDefectDimensionBreakdown {
  name: string;
  division?: string;
  wastes: number;
  taskCount: number;
  sharePct: number;
}

export interface StageDefectProductGroup {
  /** Khóa chuẩn hóa duy nhất theo đúng Order product number (không cắt hậu tố công đoạn) */
  key: string;
  /** Mã công đoạn cố định hiển thị nguyên bản từ cột Order product number trên MES */
  productNumber: string;
  /** Tên sản phẩm từ cột Order product name */
  productName: string;
  /** Phân loại Thành phẩm / Bán thành phẩm (ngoài Final product) / Hỗn hợp */
  materialCategory: StageDefectMaterialCategory | 'mixed';
  materialLabel: string;
  rawMaterialTypes: string[];
  /** Bộ phận chính (có Wastes lớn nhất) & danh sách tất cả bộ phận liên quan */
  primaryDivision: string;
  divisions: StageDefectDimensionBreakdown[];
  /** Line chính (có Wastes lớn nhất) & danh sách tất cả Line liên quan */
  primaryLine: string;
  productionLines: StageDefectDimensionBreakdown[];
  workstations: string[];
  operationNames: string[];
  /** Tổng số lượng hàng lỗi (Wastes) cộng dồn trong kỳ lọc của mã công đoạn này */
  totalWastes: number;
  totalUsedQuantity: number;
  totalPlannedQuantity: number;
  totalRemainingQuantity: number;
  /** Số lệnh SX / lượt công đoạn phát sinh Wastes > 0 */
  taskCount: number;
  /** Tỷ lệ lỗi = Wastes / (Used + Wastes) * 100 (%) */
  defectRatePct: number | null;
  /** Tỷ trọng trên tổng Wastes đang lọc (%) */
  shareOfWastesPct: number;
  unit: string;
  earliestDate: string;
  latestDate: string;
  /** Danh sách chi tiết từng lệnh MES đã cộng dồn vào mã công đoạn này */
  tasks: MesStageWasteTask[];
}

export interface StageDefectDailyPoint {
  date: string;
  label: string;
  wastes: number;
  finalWastes: number;
  semiWastes: number;
  taskCount: number;
  productCount: number;
}

export interface StageDefectMonthlyPoint {
  month: number;
  monthKey: string;
  label: string;
  shortLabel: string;
  planned: number;
  actual: number;
  wastes: number;
  taskCount: number;
  defectRatePct: number | null;
}

export interface StageDefectProductOption {
  productNumber: string;
  productName: string;
  primaryDivision: string;
  primaryLine: string;
  materialCategory: StageDefectMaterialCategory | 'mixed';
  totalWastes: number;
  taskCount: number;
}

export interface StageDefectFilterOptions {
  divisions: StageDefectDimensionBreakdown[];
  productionLines: StageDefectDimensionBreakdown[];
  productNumbers: StageDefectProductOption[];
}

export interface StageDefectSummary {
  totalWastes: number;
  finalProductWastes: number;
  semiProductWastes: number;
  finalProductTaskCount: number;
  semiProductTaskCount: number;
  totalTaskCount: number;
  uniqueProductCount: number;
  uniqueDivisionCount: number;
  uniqueLineCount: number;
  topProduct: StageDefectProductGroup | null;
  topDivision: StageDefectDimensionBreakdown | null;
  topLine: StageDefectDimensionBreakdown | null;
}

export const UNASSIGNED_DIVISION_VALUE = '__UNASSIGNED_DIVISION__';
export const UNASSIGNED_LINE_VALUE = '__UNASSIGNED_LINE__';
export const UNASSIGNED_OPERATION_VALUE = '__UNASSIGNED_OPERATION__';
export const UNASSIGNED_PRODUCT_LABEL = '(Chưa có mã công đoạn)';
export const UNASSIGNED_OPERATION_LABEL = 'Chưa gắn công đoạn';

function roundQty(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1000) / 1000;
}

function stripDiacritics(input: string): string {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

function isExcludedState(state: string): boolean {
  const st = String(state || '').trim().toLowerCase();
  if (!st) return false;
  return (
    st.includes('reject') ||
    st.includes('abandon') ||
    st.includes('cancel') ||
    st.includes('delet')
  );
}

function isFinishedState(state: string): boolean {
  const st = String(state || '').trim().toLowerCase();
  return Boolean(st && (st.includes('finish') || st.includes('complet') || st.includes('closed')));
}

export function normalizeStageProductKey(rawProductNumber: string): string {
  return String(rawProductNumber || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toUpperCase();
}

export function normalizeStageOperationName(rawOperationName?: string): string {
  return String(rawOperationName || '')
    .trim()
    .replace(/\s+/g, ' ');
}

export function classifyMesMaterialCategory(
  globalTypeOfMaterial?: string
): StageDefectMaterialCategory {
  const norm = String(globalTypeOfMaterial || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/^\d+/, '');
  return norm === 'finalproduct' ? 'final' : 'semi';
}

export function formatMaterialCategoryLabel(
  category: StageDefectMaterialCategory | 'mixed'
): string {
  if (category === 'final') return 'Thành phẩm';
  if (category === 'mixed') return 'TP & Bán TP';
  return 'Bán thành phẩm';
}

export function formatMesTaskStateLabel(state: string): string {
  const raw = String(state || '').trim();
  const st = raw.toLowerCase();
  if (!st) return '—';
  if (st.includes('finish') || st.includes('complet') || st.includes('closed')) return 'Hoàn tất';
  if (st.includes('partial')) return 'Dở dang';
  if (st.includes('workinprocess') || st.includes('progress')) return 'Đang chạy';
  if (st.includes('start')) return 'Đã bắt đầu';
  if (st.includes('pend')) return 'Chờ chạy';
  return raw;
}

export function getTaskEffectiveLine(task: Pick<MesStageWasteTask, 'productionLine' | 'workstation'>): string {
  return String(task.productionLine || '').trim() || String(task.workstation || '').trim();
}

export function getTaskReferenceIsoDate(
  task: Pick<MesStageWasteTask, 'date' | 'start' | 'finish' | 'state'>
): string {
  if (task.date && /^\d{4}-\d{2}-\d{2}$/.test(task.date)) return task.date;
  return isFinishedState(task.state)
    ? task.finish || task.start || ''
    : task.start || task.finish || '';
}

export function hasExplicitMaterialClassification(tasks: MesStageWasteTask[]): boolean {
  return (tasks || []).some((t) => Boolean(String(t.globalTypeOfMaterial || '').trim()));
}

/**
 * Lấy danh sách tác vụ MES có Wastes > 0 (bao gồm đầy đủ cả Thành phẩm và Bán thành phẩm ngoài Final product).
 * Hỗ trợ cả payload siêu nhẹ `/api/mes/stage-wastes` lẫn payload đầy đủ `/api/mes/operational-tasks`.
 */
export function extractStageWasteTasks(
  mesData: Pick<MesOperationalTasksResult, 'stageWasteTasks' | 'tasks'> | MesStageWastesResult
): MesStageWasteTask[] {
  if (Array.isArray(mesData.stageWasteTasks)) {
    return mesData.stageWasteTasks
      .filter((t) => Boolean(t) && !isExcludedState(t.state) && (Number(t.wastes) || 0) > 0)
      .map((t) => ({
        ...t,
        date: getTaskReferenceIsoDate(t),
        name: String(t.name || '').trim(),
        division: String(t.division || '').trim(),
        productionLine: String(t.productionLine || '').trim(),
        workstation: String(t.workstation || '').trim(),
        orderNumber: String(t.orderNumber || '').trim(),
        productNumber: String(t.productNumber || '').trim(),
        productName: String(t.productName || '').trim(),
        globalTypeOfMaterial: String(t.globalTypeOfMaterial || '').trim(),
        operationLevel: String(t.operationLevel || '').trim(),
        plannedQuantity: roundQty(Number(t.plannedQuantity) || 0),
        usedQuantity: roundQty(Number(t.usedQuantity) || 0),
        wastes: roundQty(Number(t.wastes) || 0),
        remainingQuantity: roundQty(Number(t.remainingQuantity) || 0),
        state: String(t.state || '').trim(),
        unit: String(t.unit || '').trim(),
      }));
  }

  const rawTasks = 'tasks' in mesData && Array.isArray(mesData.tasks) ? mesData.tasks : [];
  return rawTasks
    .filter((t) => Boolean(t) && !isExcludedState(t.state) && (Number(t.wastes) || 0) > 0)
    .map((t) => {
      const refDate = isFinishedState(t.state)
        ? t.finish || t.start || ''
        : t.start || t.finish || '';
      return {
        date: refDate,
        start: String(t.start || ''),
        finish: String(t.finish || ''),
        name: String(t.name || '').trim(),
        division: String(t.division || '').trim(),
        productionLine: String(t.productionLine || '').trim(),
        workstation: String(t.workstation || '').trim(),
        orderNumber: String(t.orderNumber || '').trim(),
        productNumber: String(t.productNumber || '').trim(),
        productName: String(t.productName || '').trim(),
        globalTypeOfMaterial: String(t.globalTypeOfMaterial || '').trim(),
        operationLevel: String(t.operationLevel || '').trim(),
        plannedQuantity: roundQty(Number(t.plannedQuantity) || 0),
        usedQuantity: roundQty(Number(t.usedQuantity) || 0),
        wastes: roundQty(Number(t.wastes) || 0),
        remainingQuantity: roundQty(Number(t.remainingQuantity) || 0),
        state: String(t.state || '').trim(),
        unit: String(t.unit || '').trim(),
      };
    })
    .sort((a, b) => {
      const dateDiff = (b.date || b.start || b.finish || '').localeCompare(
        a.date || a.start || a.finish || ''
      );
      if (dateDiff !== 0) return dateDiff;
      return b.wastes - a.wastes || a.productNumber.localeCompare(b.productNumber);
    });
}

export function filterStageWasteTasksByDate(
  tasks: MesStageWasteTask[],
  dateFilter: Pick<StageDefectFilterState, 'datePreset' | 'dateMonth' | 'dateYear' | 'dateFrom' | 'dateTo'>
): MesStageWasteTask[] {
  const { from, to } = resolveDateBounds(
    dateFilter.datePreset,
    dateFilter.dateFrom,
    dateFilter.dateTo,
    dateFilter.dateMonth,
    dateFilter.dateYear
  );
  if (!from && !to) return tasks;

  return tasks.filter((t) => {
    const refDate = getTaskReferenceIsoDate(t);
    if (!refDate) return false;
    if (from && refDate < from) return false;
    if (to && refDate > to) return false;
    return true;
  });
}

export function filterStageWasteTasksWithoutDate(
  tasks: MesStageWasteTask[],
  filters: Pick<
    StageDefectFilterState,
    'search' | 'productNumber' | 'division' | 'productionLine' | 'operationName' | 'materialCategory'
  >
): MesStageWasteTask[] {
  const selectedProdKey =
    filters.productNumber && filters.productNumber !== 'ALL'
      ? normalizeStageProductKey(filters.productNumber)
      : '';
  const selectedDiv = filters.division && filters.division !== 'ALL' ? filters.division : '';
  const selectedLine =
    filters.productionLine && filters.productionLine !== 'ALL' ? filters.productionLine : '';
  const selectedOp =
    filters.operationName && filters.operationName !== 'ALL'
      ? normalizeStageOperationName(filters.operationName)
      : '';
  const q = stripDiacritics(filters.search.trim());

  return (tasks || []).filter((t) => {
    if (filters.materialCategory !== 'ALL') {
      const cat = classifyMesMaterialCategory(t.globalTypeOfMaterial);
      if (cat !== filters.materialCategory) return false;
    }

    if (selectedDiv) {
      if (selectedDiv === UNASSIGNED_DIVISION_VALUE) {
        if (t.division) return false;
      } else if (t.division.toLowerCase() !== selectedDiv.toLowerCase()) {
        return false;
      }
    }

    if (selectedLine) {
      const effLine = getTaskEffectiveLine(t);
      if (selectedLine === UNASSIGNED_LINE_VALUE) {
        if (effLine) return false;
      } else if (effLine.toLowerCase() !== selectedLine.toLowerCase()) {
        return false;
      }
    }

    if (selectedOp) {
      const normOp = normalizeStageOperationName(t.name);
      if (selectedOp === UNASSIGNED_OPERATION_VALUE) {
        if (normOp) return false;
      } else if (normOp.toLowerCase() !== selectedOp.toLowerCase()) {
        return false;
      }
    }

    if (selectedProdKey) {
      if (normalizeStageProductKey(t.productNumber) !== selectedProdKey) return false;
    }

    if (q) {
      const hay = stripDiacritics(
        `${t.productNumber} ${t.productName} ${t.orderNumber} ${t.name} ${t.division} ${t.productionLine} ${t.workstation}`
      );
      if (!hay.includes(q)) return false;
    }

    return true;
  });
}

export function filterStageWasteTasks(
  tasks: MesStageWasteTask[],
  filters: StageDefectFilterState
): MesStageWasteTask[] {
  const dateScoped = filterStageWasteTasksByDate(tasks, filters);
  return filterStageWasteTasksWithoutDate(dateScoped, filters);
}

/**
 * Cộng dồn toàn bộ số lượng Wastes trong khoảng thời gian lọc theo đúng từng Mã công đoạn cố định
 * (Order product number) — KHÔNG gộp lẫn các mã công đoạn khác nhau (VD: DA07 L1 ≠ DA07 L2).
 */
export function aggregateStageDefectsByProduct(
  tasks: MesStageWasteTask[]
): StageDefectProductGroup[] {
  interface Accumulator {
    key: string;
    productNumber: string;
    productName: string;
    hasFinal: boolean;
    hasSemi: boolean;
    rawMaterialTypes: Set<string>;
    divisionMap: Map<string, { name: string; wastes: number; taskCount: number }>;
    lineMap: Map<string, { name: string; division: string; wastes: number; taskCount: number }>;
    workstations: Set<string>;
    operationNames: Set<string>;
    totalWastes: number;
    totalUsedQuantity: number;
    totalPlannedQuantity: number;
    totalRemainingQuantity: number;
    taskCount: number;
    unit: string;
    earliestDate: string;
    latestDate: string;
    tasks: MesStageWasteTask[];
  }

  const groups = new Map<string, Accumulator>();
  let grandTotalWastes = 0;

  for (const t of tasks || []) {
    const wastes = Number(t.wastes) || 0;
    if (wastes <= 0) continue;

    const cleanCode = String(t.productNumber || '').trim();
    const key = cleanCode ? normalizeStageProductKey(cleanCode) : '__EMPTY_PRODUCT__';
    let acc = groups.get(key);
    if (!acc) {
      acc = {
        key,
        productNumber: cleanCode || UNASSIGNED_PRODUCT_LABEL,
        productName: String(t.productName || '').trim(),
        hasFinal: false,
        hasSemi: false,
        rawMaterialTypes: new Set(),
        divisionMap: new Map(),
        lineMap: new Map(),
        workstations: new Set(),
        operationNames: new Set(),
        totalWastes: 0,
        totalUsedQuantity: 0,
        totalPlannedQuantity: 0,
        totalRemainingQuantity: 0,
        taskCount: 0,
        unit: String(t.unit || '').trim(),
        earliestDate: '',
        latestDate: '',
        tasks: [],
      };
      groups.set(key, acc);
    }

    if (!acc.productName && t.productName) acc.productName = String(t.productName).trim();
    if (!acc.unit && t.unit) acc.unit = String(t.unit).trim();

    const matCat = classifyMesMaterialCategory(t.globalTypeOfMaterial);
    if (matCat === 'final') acc.hasFinal = true;
    else acc.hasSemi = true;
    if (t.globalTypeOfMaterial) acc.rawMaterialTypes.add(t.globalTypeOfMaterial);

    const divLabel = String(t.division || '').trim() || 'Chưa gắn bộ phận';
    const divKey = divLabel.toLowerCase();
    const curDiv = acc.divisionMap.get(divKey) || { name: divLabel, wastes: 0, taskCount: 0 };
    curDiv.wastes += wastes;
    curDiv.taskCount += 1;
    acc.divisionMap.set(divKey, curDiv);

    const lineLabel = getTaskEffectiveLine(t) || 'Chưa gắn Line';
    const lineKey = `${divKey}|${lineLabel.toLowerCase()}`;
    const curLine = acc.lineMap.get(lineKey) || {
      name: lineLabel,
      division: divLabel,
      wastes: 0,
      taskCount: 0,
    };
    curLine.wastes += wastes;
    curLine.taskCount += 1;
    acc.lineMap.set(lineKey, curLine);

    if (t.workstation) acc.workstations.add(t.workstation);
    if (t.name) acc.operationNames.add(t.name);

    acc.totalWastes += wastes;
    acc.totalUsedQuantity += Number(t.usedQuantity) || 0;
    acc.totalPlannedQuantity += Number(t.plannedQuantity) || 0;
    acc.totalRemainingQuantity += Number(t.remainingQuantity) || 0;
    acc.taskCount += 1;

    const refDate = getTaskReferenceIsoDate(t);
    if (refDate) {
      if (!acc.earliestDate || refDate < acc.earliestDate) acc.earliestDate = refDate;
      if (!acc.latestDate || refDate > acc.latestDate) acc.latestDate = refDate;
    }

    acc.tasks.push(t);
    grandTotalWastes += wastes;
  }

  return Array.from(groups.values())
    .map((acc) => {
      const totalWastes = roundQty(acc.totalWastes);
      const totalUsedQuantity = roundQty(acc.totalUsedQuantity);
      const totalPlannedQuantity = roundQty(acc.totalPlannedQuantity);
      const totalRemainingQuantity = roundQty(acc.totalRemainingQuantity);
      const denom = totalUsedQuantity + totalWastes;
      const defectRatePct = denom > 0 ? Math.round((totalWastes / denom) * 10000) / 100 : null;
      const shareOfWastesPct =
        grandTotalWastes > 0 ? Math.round((totalWastes / grandTotalWastes) * 10000) / 100 : 0;

      const divisions: StageDefectDimensionBreakdown[] = Array.from(acc.divisionMap.values())
        .map((d) => ({
          name: d.name,
          wastes: roundQty(d.wastes),
          taskCount: d.taskCount,
          sharePct: totalWastes > 0 ? Math.round((d.wastes / totalWastes) * 1000) / 10 : 0,
        }))
        .sort((a, b) => b.wastes - a.wastes || b.taskCount - a.taskCount);

      const productionLines: StageDefectDimensionBreakdown[] = Array.from(acc.lineMap.values())
        .map((l) => ({
          name: l.name,
          division: l.division,
          wastes: roundQty(l.wastes),
          taskCount: l.taskCount,
          sharePct: totalWastes > 0 ? Math.round((l.wastes / totalWastes) * 1000) / 10 : 0,
        }))
        .sort((a, b) => b.wastes - a.wastes || b.taskCount - a.taskCount);

      const materialCategory: StageDefectMaterialCategory | 'mixed' =
        acc.hasFinal && acc.hasSemi ? 'mixed' : acc.hasFinal ? 'final' : 'semi';

      const sortedTasks = [...acc.tasks].sort((a, b) => {
        const dDiff = getTaskReferenceIsoDate(b).localeCompare(getTaskReferenceIsoDate(a));
        if (dDiff !== 0) return dDiff;
        return b.wastes - a.wastes;
      });

      return {
        key: acc.key,
        productNumber: acc.productNumber,
        productName: acc.productName,
        materialCategory,
        materialLabel: formatMaterialCategoryLabel(materialCategory),
        rawMaterialTypes: Array.from(acc.rawMaterialTypes),
        primaryDivision: divisions[0]?.name || 'Chưa gắn bộ phận',
        divisions,
        primaryLine: productionLines[0]?.name || 'Chưa gắn Line',
        productionLines,
        workstations: Array.from(acc.workstations),
        operationNames: Array.from(acc.operationNames),
        totalWastes,
        totalUsedQuantity,
        totalPlannedQuantity,
        totalRemainingQuantity,
        taskCount: acc.taskCount,
        defectRatePct,
        shareOfWastesPct,
        unit: acc.unit || 'PCS',
        earliestDate: acc.earliestDate,
        latestDate: acc.latestDate,
        tasks: sortedTasks,
      };
    })
    .sort(
      (a, b) =>
        b.totalWastes - a.totalWastes ||
        b.taskCount - a.taskCount ||
        a.productNumber.localeCompare(b.productNumber, 'vi')
    );
}

export function buildStageDefectsByDivision(
  tasks: MesStageWasteTask[]
): StageDefectDimensionBreakdown[] {
  const map = new Map<string, { name: string; wastes: number; taskCount: number }>();
  let total = 0;
  for (const t of tasks || []) {
    const w = Number(t.wastes) || 0;
    if (w <= 0) continue;
    const label = String(t.division || '').trim() || 'Chưa gắn bộ phận';
    const key = label.toLowerCase();
    const cur = map.get(key) || { name: label, wastes: 0, taskCount: 0 };
    cur.wastes += w;
    cur.taskCount += 1;
    map.set(key, cur);
    total += w;
  }
  return Array.from(map.values())
    .map((x) => ({
      name: x.name,
      wastes: roundQty(x.wastes),
      taskCount: x.taskCount,
      sharePct: total > 0 ? Math.round((x.wastes / total) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.wastes - a.wastes || b.taskCount - a.taskCount);
}

export function buildStageDefectsByLine(
  tasks: MesStageWasteTask[]
): StageDefectDimensionBreakdown[] {
  const map = new Map<string, { name: string; division: string; wastes: number; taskCount: number }>();
  let total = 0;
  for (const t of tasks || []) {
    const w = Number(t.wastes) || 0;
    if (w <= 0) continue;
    const divLabel = String(t.division || '').trim() || 'Chưa gắn bộ phận';
    const lineLabel = getTaskEffectiveLine(t) || 'Chưa gắn Line';
    const key = `${divLabel.toLowerCase()}|${lineLabel.toLowerCase()}`;
    const cur = map.get(key) || { name: lineLabel, division: divLabel, wastes: 0, taskCount: 0 };
    cur.wastes += w;
    cur.taskCount += 1;
    map.set(key, cur);
    total += w;
  }
  return Array.from(map.values())
    .map((x) => ({
      name: x.name,
      division: x.division,
      wastes: roundQty(x.wastes),
      taskCount: x.taskCount,
      sharePct: total > 0 ? Math.round((x.wastes / total) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.wastes - a.wastes || b.taskCount - a.taskCount);
}

export function buildStageDefectsByOperation(
  tasks: MesStageWasteTask[]
): StageDefectDimensionBreakdown[] {
  const map = new Map<string, { name: string; wastes: number; taskCount: number }>();
  let total = 0;
  for (const t of tasks || []) {
    const w = Number(t.wastes) || 0;
    if (w <= 0) continue;
    const label = normalizeStageOperationName(t.name) || UNASSIGNED_OPERATION_LABEL;
    const key = label.toLowerCase();
    const cur = map.get(key) || { name: label, wastes: 0, taskCount: 0 };
    cur.wastes += w;
    cur.taskCount += 1;
    map.set(key, cur);
    total += w;
  }
  return Array.from(map.values())
    .map((x) => ({
      name: x.name,
      wastes: roundQty(x.wastes),
      taskCount: x.taskCount,
      sharePct: total > 0 ? Math.round((x.wastes / total) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.wastes - a.wastes || b.taskCount - a.taskCount || a.name.localeCompare(b.name, 'vi'));
}

export function buildStageDefectMonthlySeries(
  tasks: MesStageWasteTask[],
  targetYear: number
): StageDefectMonthlyPoint[] {
  const yearPrefix = `${targetYear}-`;
  const buckets = Array.from({ length: 12 }, (_, idx) => ({
    month: idx + 1,
    monthKey: `${targetYear}-${String(idx + 1).padStart(2, '0')}`,
    planned: 0,
    actual: 0,
    wastes: 0,
    taskCount: 0,
  }));

  for (const t of tasks || []) {
    const w = Number(t.wastes) || 0;
    if (w <= 0) continue;
    const refDate = getTaskReferenceIsoDate(t);
    if (!refDate || !refDate.startsWith(yearPrefix)) continue;
    const monthNum = Number.parseInt(refDate.slice(5, 7), 10);
    if (!Number.isFinite(monthNum) || monthNum < 1 || monthNum > 12) continue;
    const b = buckets[monthNum - 1];
    b.planned += Number(t.plannedQuantity) || 0;
    b.actual += Number(t.usedQuantity) || 0;
    b.wastes += w;
    b.taskCount += 1;
  }

  return buckets.map((b) => {
    const planned = roundQty(b.planned);
    const actual = roundQty(b.actual);
    const wastes = roundQty(b.wastes);
    const denom = actual + wastes;
    return {
      month: b.month,
      monthKey: b.monthKey,
      label: `Tháng ${b.month}`,
      shortLabel: `T${b.month}`,
      planned,
      actual,
      wastes,
      taskCount: b.taskCount,
      defectRatePct: denom > 0 ? Math.round((wastes / denom) * 10000) / 100 : null,
    };
  });
}

function enumerateStageCalendarDates(fromIso: string, toIso: string, maxDays = 31): string[] {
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

export function buildStageDefectDailyTrend(
  tasks: MesStageWasteTask[],
  maxPoints = 0,
  dateBounds?: { from: string; to: string },
  fillEmptyRange = false
): StageDefectDailyPoint[] {
  const map = new Map<
    string,
    { wastes: number; finalWastes: number; semiWastes: number; taskCount: number; products: Set<string> }
  >();

  for (const t of tasks || []) {
    const w = Number(t.wastes) || 0;
    if (w <= 0) continue;
    const date = getTaskReferenceIsoDate(t);
    if (!date) continue;
    let cur = map.get(date);
    if (!cur) {
      cur = { wastes: 0, finalWastes: 0, semiWastes: 0, taskCount: 0, products: new Set() };
      map.set(date, cur);
    }
    cur.wastes += w;
    if (classifyMesMaterialCategory(t.globalTypeOfMaterial) === 'final') {
      cur.finalWastes += w;
    } else {
      cur.semiWastes += w;
    }
    cur.taskCount += 1;
    if (t.productNumber) cur.products.add(normalizeStageProductKey(t.productNumber));
  }

  // Nếu kỳ đang chọn nằm trong khoảng <= 31 ngày (Tháng 1..12, 7 ngày, Hôm nay), điền đủ toàn bộ các ngày dương lịch
  if (dateBounds?.from && dateBounds?.to && (fillEmptyRange || map.size > 0)) {
    const calendarDates = enumerateStageCalendarDates(dateBounds.from, dateBounds.to, 31);
    for (const iso of calendarDates) {
      if (!map.has(iso)) {
        map.set(iso, { wastes: 0, finalWastes: 0, semiWastes: 0, taskCount: 0, products: new Set() });
      }
    }
  }

  const sorted = Array.from(map.entries()).sort(([a], [b]) => a.localeCompare(b));
  const sliced = maxPoints > 0 ? sorted.slice(-maxPoints) : sorted;
  return sliced.map(([date, v]) => {
    const parts = date.split('-');
    const label = parts.length === 3 ? `${parts[2]}/${parts[1]}` : date;
    return {
      date,
      label,
      wastes: roundQty(v.wastes),
      finalWastes: roundQty(v.finalWastes),
      semiWastes: roundQty(v.semiWastes),
      taskCount: v.taskCount,
      productCount: v.products.size,
    };
  });
}

export function extractStageDefectFilterOptions(
  tasksInDateRange: MesStageWasteTask[],
  selectedDivision = 'ALL'
): StageDefectFilterOptions {
  const divisions = buildStageDefectsByDivision(tasksInDateRange);

  const lineSource =
    selectedDivision && selectedDivision !== 'ALL'
      ? tasksInDateRange.filter((t) =>
          selectedDivision === UNASSIGNED_DIVISION_VALUE
            ? !t.division
            : t.division.toLowerCase() === selectedDivision.toLowerCase()
        )
      : tasksInDateRange;

  const lineMap = new Map<string, { name: string; division: string; wastes: number; taskCount: number }>();
  let lineTotal = 0;
  for (const t of lineSource) {
    const w = Number(t.wastes) || 0;
    if (w <= 0) continue;
    const effLine = getTaskEffectiveLine(t) || 'Chưa gắn Line';
    const key = effLine.toLowerCase();
    const cur = lineMap.get(key) || {
      name: effLine,
      division: t.division || 'Chưa gắn bộ phận',
      wastes: 0,
      taskCount: 0,
    };
    cur.wastes += w;
    cur.taskCount += 1;
    lineMap.set(key, cur);
    lineTotal += w;
  }

  const productionLines: StageDefectDimensionBreakdown[] = Array.from(lineMap.values())
    .map((x) => ({
      name: x.name,
      division: x.division,
      wastes: roundQty(x.wastes),
      taskCount: x.taskCount,
      sharePct: lineTotal > 0 ? Math.round((x.wastes / lineTotal) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.wastes - a.wastes || a.name.localeCompare(b.name, 'vi'));

  const productGroups = aggregateStageDefectsByProduct(lineSource);
  const productNumbers: StageDefectProductOption[] = productGroups
    .filter((g) => g.productNumber !== UNASSIGNED_PRODUCT_LABEL)
    .map((g) => ({
      productNumber: g.productNumber,
      productName: g.productName,
      primaryDivision: g.primaryDivision,
      primaryLine: g.primaryLine,
      materialCategory: g.materialCategory,
      totalWastes: g.totalWastes,
      taskCount: g.taskCount,
    }));

  return {
    divisions,
    productionLines,
    productNumbers,
  };
}

export function computeStageDefectSummary(
  filteredTasks: MesStageWasteTask[],
  productGroups: StageDefectProductGroup[]
): StageDefectSummary {
  let totalWastes = 0;
  let finalProductWastes = 0;
  let semiProductWastes = 0;
  let finalProductTaskCount = 0;
  let semiProductTaskCount = 0;

  for (const t of filteredTasks || []) {
    const w = Number(t.wastes) || 0;
    if (w <= 0) continue;
    totalWastes += w;
    if (classifyMesMaterialCategory(t.globalTypeOfMaterial) === 'final') {
      finalProductWastes += w;
      finalProductTaskCount += 1;
    } else {
      semiProductWastes += w;
      semiProductTaskCount += 1;
    }
  }

  const byDiv = buildStageDefectsByDivision(filteredTasks);
  const byLine = buildStageDefectsByLine(filteredTasks);

  return {
    totalWastes: roundQty(totalWastes),
    finalProductWastes: roundQty(finalProductWastes),
    semiProductWastes: roundQty(semiProductWastes),
    finalProductTaskCount,
    semiProductTaskCount,
    totalTaskCount: filteredTasks.length,
    uniqueProductCount: productGroups.length,
    uniqueDivisionCount: byDiv.length,
    uniqueLineCount: byLine.length,
    topProduct: productGroups[0] || null,
    topDivision: byDiv[0] || null,
    topLine: byLine[0] || null,
  };
}

function escapeCsvCell(value: unknown): string {
  const s = String(value ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function buildStageDefectsCsv(
  groups: StageDefectProductGroup[],
  detailTasks: MesStageWasteTask[],
  viewMode: 'summary' | 'detail'
): string {
  const rows: string[][] = [];
  if (viewMode === 'summary') {
    rows.push([
      'Mã công đoạn (Order product number)',
      'Tên sản phẩm',
      'Loại hàng',
      'Bộ phận (Division)',
      'Line (Production Line)',
      'Máy/Tổ (Workstation)',
      'Công đoạn (Name)',
      'NG',
      'Đơn vị',
      'Số lệnh lỗi',
      'Used quantity (OK)',
      'Tỷ lệ lỗi (%)',
      'Tỷ trọng (%)',
      'Ngày phát sinh gần nhất',
    ]);
    for (const g of groups) {
      rows.push([
        g.productNumber,
        g.productName,
        g.materialLabel,
        g.divisions.map((d) => d.name).join(' / '),
        g.productionLines.map((l) => l.name).join(' / '),
        g.workstations.join(' / '),
        g.operationNames.join(' / '),
        String(g.totalWastes),
        g.unit,
        String(g.taskCount),
        String(g.totalUsedQuantity),
        g.defectRatePct !== null ? String(g.defectRatePct) : '',
        String(g.shareOfWastesPct),
        g.latestDate,
      ]);
    }
  } else {
    rows.push([
      'Mã công đoạn (Order product number)',
      'Tên sản phẩm',
      'Loại hàng',
      'Bộ phận (Division)',
      'Line (Production Line)',
      'Máy/Tổ (Workstation)',
      'Số lệnh SX (Order number)',
      'Công đoạn (Name)',
      'Bắt đầu (Start)',
      'Kết thúc (Finish)',
      'NG',
      'Used quantity (OK)',
      'Planned quantity',
      'Đơn vị',
      'Trạng thái MES',
    ]);
    for (const t of detailTasks) {
      rows.push([
        t.productNumber,
        t.productName,
        formatMaterialCategoryLabel(classifyMesMaterialCategory(t.globalTypeOfMaterial)),
        t.division,
        t.productionLine,
        t.workstation,
        t.orderNumber,
        t.name,
        t.start,
        t.finish,
        String(t.wastes),
        String(t.usedQuantity),
        String(t.plannedQuantity),
        t.unit || 'PCS',
        formatMesTaskStateLabel(t.state),
      ]);
    }
  }

  return '\uFEFF' + rows.map((r) => r.map(escapeCsvCell).join(',')).join('\r\n');
}

export function normalizeStageDivisionTargetKey(name: string): string {
  return String(name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .slice(0, 80);
}

export function classifyStageMaterialScope(
  rawType?: string
): 'final' | 'intermediate' | 'excluded' | 'unknown' {
  const norm = String(rawType || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/^\d+/, '');
  if (!norm) return 'unknown';
  if (norm.includes('banthanhpham') || norm.includes('intermed') || norm.includes('semi')) {
    return 'intermediate';
  }
  if (norm.includes('final') || norm.includes('thanhpham')) {
    return 'final';
  }
  if (
    ['tool', 'component', 'material', 'raw', 'consum', 'packag'].some((kw) => norm.includes(kw))
  ) {
    return 'excluded';
  }
  return 'unknown';
}

export interface StageDefectPpmScopeEntry {
  key: string;
  label: string;
  ngQuantity: number;
  denominatorNgQuantity: number;
  usedQuantity: number;
  denominator: number;
  ppm: number | null;
  targetPpm: number;
  hasCustomTarget: boolean;
  isWithinTarget: boolean | null;
  deltaFromTarget: number | null;
  wasteTaskCount: number;
  usedTaskCount: number;
  scrapQuantity: number;
  denominatorScrapQuantity: number;
  scrapDenominator: number;
  scrapPpm: number | null;
  scrapTargetPpm: number;
  hasCustomScrapTarget: boolean;
  scrapWithinTarget: boolean | null;
  scrapDeltaFromTarget: number | null;
  materialScopeLabel: string;
}

export interface StageDefectPpmBreakdown {
  usedAvailable: boolean;
  factory: StageDefectPpmScopeEntry;
  divisions: StageDefectPpmScopeEntry[];
  scrapAvailable: boolean;
  scrapQuantity: number;
  scrapWarehouseNumber: string;
  factoryFinalUsedQuantity: number;
  scrapPpm: number | null;
  scrapTargetPpm: number;
  scrapWithinTarget: boolean | null;
  scrapDeltaFromTarget: number | null;
}

export interface ComputeStageDefectPpmParams {
  dateScopedWasteTasks: MesStageWasteTask[];
  allWasteTasks?: MesStageWasteTask[];
  mesRollups?: MesDailyRollup[];
  fallbackMesTasks?: MesOperationalTask[];
  warehouseScrapRollups?: MesWarehouseScrapRollup[];
  warehouseScrapItems?: MesWarehouseScrapItem[];
  warehouseScrapAvailable?: boolean;
  warehouseScrapWarehouseNumber?: string;
  dateBounds?: { from: string; to: string };
  factoryTargetPpm?: number;
  divisionTargets?: Record<string, number>;
  scrapTargetPpm?: number;
  divisionScrapTargets?: Record<string, number>;
}

function buildPpmScopeEntry(params: {
  key: string;
  label: string;
  ngQuantity: number;
  denominatorNgQuantity?: number;
  usedQuantity: number;
  wasteTaskCount: number;
  usedTaskCount: number;
  usedAvailable: boolean;
  targetPpm: number;
  hasCustomTarget: boolean;
  scrapQuantity: number;
  denominatorScrapQuantity?: number;
  scrapDenominator: number;
  scrapAvailable: boolean;
  scrapTargetPpm: number;
  hasCustomScrapTarget: boolean;
  materialScopeLabel: string;
}): StageDefectPpmScopeEntry {
  const ng = roundQty(Math.max(0, params.ngQuantity));
  const denomNg = roundQty(Math.max(0, params.denominatorNgQuantity ?? params.ngQuantity));
  const used = roundQty(Math.max(0, params.usedQuantity));
  const denom = roundQty(denomNg + used);
  const ppm =
    params.usedAvailable && denom > 0
      ? Math.round((ng / denom) * 1_000_000 * 100) / 100
      : null;
  const isWithinTarget = ppm === null ? null : ppm <= params.targetPpm;
  const deltaFromTarget =
    ppm === null ? null : Math.round((ppm - params.targetPpm) * 100) / 100;

  const scrap = roundQty(Math.max(0, params.scrapQuantity));
  const denomScrap = roundQty(Math.max(0, params.denominatorScrapQuantity ?? params.scrapQuantity));
  const scrapDenom = roundQty(Math.max(0, params.scrapDenominator));
  const scrapPpm =
    params.scrapAvailable && params.usedAvailable && scrapDenom > 0
      ? Math.round((scrap / scrapDenom) * 1_000_000 * 100) / 100
      : null;
  const scrapWithinTarget = scrapPpm === null ? null : scrapPpm <= params.scrapTargetPpm;
  const scrapDeltaFromTarget =
    scrapPpm === null ? null : Math.round((scrapPpm - params.scrapTargetPpm) * 100) / 100;

  return {
    key: params.key,
    label: params.label,
    ngQuantity: ng,
    denominatorNgQuantity: denomNg,
    usedQuantity: used,
    denominator: denom,
    ppm,
    targetPpm: params.targetPpm,
    hasCustomTarget: params.hasCustomTarget,
    isWithinTarget,
    deltaFromTarget,
    wasteTaskCount: params.wasteTaskCount,
    usedTaskCount: params.usedTaskCount,
    scrapQuantity: scrap,
    denominatorScrapQuantity: denomScrap,
    scrapDenominator: scrapDenom,
    scrapPpm,
    scrapTargetPpm: params.scrapTargetPpm,
    hasCustomScrapTarget: params.hasCustomScrapTarget,
    scrapWithinTarget,
    scrapDeltaFromTarget,
    materialScopeLabel: params.materialScopeLabel,
  };
}

/**
 * Tính Tỷ lệ NG & Hàng hủy công đoạn theo đơn vị PPM:
 *   - Tổng nhà máy:
 *       + NG PPM = NG(Final + Intermediate) ÷ (Used Final + NG(Final + Intermediate)) × 1.000.000
 *       + Hàng hủy PPM = Hủy(Final + Intermediate) ÷ (Used Final + Hủy(Final + Intermediate)) × 1.000.000
 *   - Từng bộ phận: Cả Tử số & Mẫu số đều lấy Final product + Intermediate (loại bỏ Tools/Component)
 */
export function computeStageDefectPpmBreakdown({
  dateScopedWasteTasks,
  allWasteTasks = [],
  mesRollups = [],
  fallbackMesTasks = [],
  warehouseScrapRollups = [],
  warehouseScrapItems = [],
  warehouseScrapAvailable = false,
  warehouseScrapWarehouseNumber = 'HH001',
  dateBounds,
  factoryTargetPpm = 200,
  divisionTargets = {},
  scrapTargetPpm = 30,
  divisionScrapTargets = {},
}: ComputeStageDefectPpmParams): StageDefectPpmBreakdown {
  const hasRollups = Array.isArray(mesRollups) && mesRollups.length > 0;
  const hasFallbackTasks = Array.isArray(fallbackMesTasks) && fallbackMesTasks.length > 0;
  const usedAvailable = hasRollups || hasFallbackTasks;
  const hasDateBounds = Boolean(dateBounds?.from || dateBounds?.to);

  const divAcc = new Map<
    string,
    {
      key: string;
      label: string;
      ngQuantity: number;
      usedQuantity: number;
      scrapQuantity: number;
      wasteTaskCount: number;
      usedTaskCount: number;
    }
  >();

  const ensureDiv = (rawName: string) => {
    const label = String(rawName || '').trim() || 'Chưa gắn bộ phận';
    const key = normalizeStageDivisionTargetKey(label);
    let cur = divAcc.get(key);
    if (!cur) {
      cur = {
        key,
        label,
        ngQuantity: 0,
        usedQuantity: 0,
        scrapQuantity: 0,
        wasteTaskCount: 0,
        usedTaskCount: 0,
      };
      divAcc.set(key, cur);
    } else if (cur.label === 'Chưa gắn bộ phận' && label !== 'Chưa gắn bộ phận') {
      cur.label = label;
    }
    return cur;
  };

  // Đăng ký sẵn toàn bộ tên Bộ phận xuất hiện trong năm từ MES (kể cả khi tháng đang chọn chưa phát sinh lệnh, VD: KLK)
  for (const t of allWasteTasks || []) {
    const rawDiv = String(t.division || '').trim();
    if (rawDiv) ensureDiv(rawDiv);
  }
  for (const r of mesRollups || []) {
    const rawDiv = String(r.division || '').trim();
    if (rawDiv) ensureDiv(rawDiv);
  }
  for (const t of fallbackMesTasks || []) {
    const rawDiv = String(t.division || '').trim();
    if (rawDiv) ensureDiv(rawDiv);
  }
  for (const item of warehouseScrapItems || []) {
    const rawDiv = String(item.division || '').trim();
    if (rawDiv) ensureDiv(rawDiv);
  }

  let factoryAllNg = 0;
  let factoryAllWasteTasks = 0;
  for (const t of dateScopedWasteTasks || []) {
    const w = Math.max(0, Number(t.wastes) || 0);
    if (w <= 0) continue;
    const scope = classifyStageMaterialScope(t.globalTypeOfMaterial);
    if (scope === 'excluded') continue;

    factoryAllNg += w;
    factoryAllWasteTasks += 1;

    const acc = ensureDiv(t.division || '');
    acc.ngQuantity += w;
    acc.wasteTaskCount += 1;
  }

  let factoryFinalUsedQuantity = 0;
  let factoryFinalTaskCount = 0;

  if (hasRollups) {
    const scopedRollups = filterMesRollupsByDateRange(mesRollups, {
      matchDateRange: hasDateBounds,
      dateFrom: dateBounds?.from || '',
      dateTo: dateBounds?.to || '',
    });
    for (const r of scopedRollups) {
      const used = Math.max(0, Number(r.usedQuantity) || 0);
      const tCount = Math.max(0, Number(r.taskCount) || 0);
      factoryFinalUsedQuantity += Math.max(0, Number(r.factoryUsedQuantity) || 0);
      factoryFinalTaskCount += Math.max(0, Number(r.factoryTaskCount) || 0);
      if (used > 0 || tCount > 0 || (r.division || '').trim()) {
        const acc = ensureDiv(r.division || '');
        acc.usedQuantity += used;
        acc.usedTaskCount += tCount;
      }
    }
  } else if (hasFallbackTasks) {
    const scopedByDiv = filterMesTasksByDateRange(
      deduplicateMesOutputTasks(fallbackMesTasks, { byDivision: true }),
      {
        matchDateRange: hasDateBounds,
        dateFrom: dateBounds?.from || '',
        dateTo: dateBounds?.to || '',
        onlyOpen: false,
      }
    );
    for (const t of scopedByDiv) {
      if (classifyStageMaterialScope(t.globalTypeOfMaterial) === 'excluded') continue;
      const used = Math.max(0, Number(t.usedQuantity) || 0);
      const acc = ensureDiv(t.division || '');
      acc.usedQuantity += used;
      acc.usedTaskCount += 1;
    }

    const scopedFactory = filterMesTasksByDateRange(
      deduplicateMesOutputTasks(fallbackMesTasks),
      {
        matchDateRange: hasDateBounds,
        dateFrom: dateBounds?.from || '',
        dateTo: dateBounds?.to || '',
        onlyOpen: false,
      }
    );
    for (const t of scopedFactory) {
      factoryFinalUsedQuantity += Math.max(0, Number(t.usedQuantity) || 0);
      factoryFinalTaskCount += 1;
    }
  }

  // Hàng hủy Toàn nhà máy & Từng bộ phận: lấy cả Final product + Intermediate (bỏ Tools/Component)
  // Tổng nhà máy cộng thêm vào mẫu số Used Final; từng bộ phận cộng thêm vào mẫu số Used bộ phận
  let factoryScrapQuantity = 0;
  if (Array.isArray(warehouseScrapItems) && warehouseScrapItems.length > 0) {
    for (const item of warehouseScrapItems) {
      if (hasDateBounds) {
        if (!item.date) continue;
        if (dateBounds?.from && item.date < dateBounds.from) continue;
        if (dateBounds?.to && item.date > dateBounds.to) continue;
      }
      const qty = Math.max(0, Number(item.quantity) || 0);
      if (qty <= 0) continue;
      factoryScrapQuantity += qty;
      const acc = ensureDiv(item.division || '');
      acc.scrapQuantity += qty;
    }
  } else {
    for (const row of warehouseScrapRollups || []) {
      if (hasDateBounds) {
        if (!row.date) continue;
        if (dateBounds?.from && row.date < dateBounds.from) continue;
        if (dateBounds?.to && row.date > dateBounds.to) continue;
      }
      const qty = Math.max(0, Number(row.quantity) || 0);
      if (qty <= 0) continue;
      factoryScrapQuantity += qty;
    }
  }

  const unassignedKey = normalizeStageDivisionTargetKey('Chưa gắn bộ phận');
  const divisions: StageDefectPpmScopeEntry[] = Array.from(divAcc.values())
    .filter((d) => {
      if (d.key === unassignedKey) {
        return d.ngQuantity > 0 || d.usedQuantity > 0 || d.scrapQuantity > 0;
      }
      return true;
    })
    .map((d) => {
      const customNgTarget = divisionTargets?.[d.key];
      const hasCustomTarget =
        typeof customNgTarget === 'number' && Number.isFinite(customNgTarget) && customNgTarget > 0;
      const targetPpm = hasCustomTarget ? customNgTarget : factoryTargetPpm;

      const customScrapTarget = divisionScrapTargets?.[d.key];
      const hasCustomScrapTarget =
        typeof customScrapTarget === 'number' &&
        Number.isFinite(customScrapTarget) &&
        customScrapTarget > 0;
      const divScrapTargetPpm = hasCustomScrapTarget ? customScrapTarget : scrapTargetPpm;

      return buildPpmScopeEntry({
        key: d.key,
        label: d.label,
        ngQuantity: d.ngQuantity,
        denominatorNgQuantity: d.ngQuantity,
        usedQuantity: d.usedQuantity,
        wasteTaskCount: d.wasteTaskCount,
        usedTaskCount: d.usedTaskCount,
        usedAvailable,
        targetPpm,
        hasCustomTarget,
        scrapQuantity: d.scrapQuantity,
        denominatorScrapQuantity: d.scrapQuantity,
        scrapDenominator: roundQty(d.scrapQuantity + d.usedQuantity),
        scrapAvailable: Boolean(warehouseScrapAvailable),
        scrapTargetPpm: divScrapTargetPpm,
        hasCustomScrapTarget,
        materialScopeLabel: 'Final + Intermediate',
      });
    })
    .sort((a, b) => {
      const aPpm = a.ppm ?? -1;
      const bPpm = b.ppm ?? -1;
      if (bPpm !== aPpm) return bPpm - aPpm;
      if (b.ngQuantity !== a.ngQuantity) return b.ngQuantity - a.ngQuantity;
      if (b.usedQuantity !== a.usedQuantity) return b.usedQuantity - a.usedQuantity;
      return a.label.localeCompare(b.label, 'vi');
    });

  const roundedFactoryFinalUsed = roundQty(factoryFinalUsedQuantity);
  const roundedFactoryAllNg = roundQty(factoryAllNg);
  const roundedFactoryAllScrap = roundQty(factoryScrapQuantity);
  const factory = buildPpmScopeEntry({
    key: 'FACTORY',
    label: 'Tổng nhà máy',
    ngQuantity: roundedFactoryAllNg,
    denominatorNgQuantity: roundedFactoryAllNg,
    usedQuantity: roundedFactoryFinalUsed,
    wasteTaskCount: factoryAllWasteTasks,
    usedTaskCount: factoryFinalTaskCount,
    usedAvailable,
    targetPpm: factoryTargetPpm,
    hasCustomTarget: false,
    scrapQuantity: roundedFactoryAllScrap,
    denominatorScrapQuantity: roundedFactoryAllScrap,
    scrapDenominator: roundQty(roundedFactoryFinalUsed + roundedFactoryAllScrap),
    scrapAvailable: Boolean(warehouseScrapAvailable),
    scrapTargetPpm,
    hasCustomScrapTarget: false,
    materialScopeLabel: 'NG (Final + BTP) ÷ (Used Final + NG)',
  });

  return {
    usedAvailable,
    factory,
    divisions,
    scrapAvailable: Boolean(warehouseScrapAvailable),
    scrapQuantity: factory.scrapQuantity,
    scrapWarehouseNumber: warehouseScrapWarehouseNumber || 'HH001',
    factoryFinalUsedQuantity: roundedFactoryFinalUsed,
    scrapPpm: factory.scrapPpm,
    scrapTargetPpm: factory.scrapTargetPpm,
    scrapWithinTarget: factory.scrapWithinTarget,
    scrapDeltaFromTarget: factory.scrapDeltaFromTarget,
  };
}

export interface StageDefectMonthlyPpmPoint {
  month: number; // 1..12
  monthKey: string; // YYYY-MM
  label: string; // 'Tháng 1'..'Tháng 12'
  shortLabel: string; // 'T1'..'T12'
  ngQuantity: number;
  usedQuantity: number;
  denominator: number;
  ppm: number | null;
  wasteTaskCount: number;
  isWithinTarget: boolean | null;
}

export interface BuildStageDefectMonthlyPpmParams {
  allWasteTasks: MesStageWasteTask[];
  mesRollups?: MesDailyRollup[];
  fallbackMesTasks?: MesOperationalTask[];
  targetYear: number;
  scopeKey: string;
  targetPpm?: number;
}

/**
 * Dựng chuỗi 12 tháng (T1..T12) của 1 năm cho đúng phạm vi đang chọn:
 * - scopeKey = 'FACTORY': cộng toàn nhà máy
 * - scopeKey = <divisionKey>: chỉ tính riêng bộ phận đó
 */
export function buildStageDefectMonthlyPpmSeries({
  allWasteTasks,
  mesRollups = [],
  fallbackMesTasks = [],
  targetYear,
  scopeKey,
  targetPpm = 200,
}: BuildStageDefectMonthlyPpmParams): StageDefectMonthlyPpmPoint[] {
  const yearPrefix = `${targetYear}-`;
  const normalizedScope = normalizeStageDivisionTargetKey(scopeKey);
  const isFactory = !normalizedScope || normalizedScope === 'factory';
  const hasRollups = Array.isArray(mesRollups) && mesRollups.length > 0;
  const hasFallbackTasks = Array.isArray(fallbackMesTasks) && fallbackMesTasks.length > 0;
  const usedAvailable = hasRollups || hasFallbackTasks;

  const buckets = Array.from({ length: 12 }, (_, idx) => ({
    month: idx + 1,
    monthKey: `${targetYear}-${String(idx + 1).padStart(2, '0')}`,
    ngQuantity: 0,
    usedQuantity: 0,
    wasteTaskCount: 0,
  }));

  for (const t of allWasteTasks || []) {
    const w = Math.max(0, Number(t.wastes) || 0);
    if (w <= 0) continue;
    const scope = classifyStageMaterialScope(t.globalTypeOfMaterial);
    if (scope === 'excluded') continue;
    const refDate = getTaskReferenceIsoDate(t);
    if (!refDate || !refDate.startsWith(yearPrefix)) continue;
    if (!isFactory) {
      const divKey = normalizeStageDivisionTargetKey(t.division || 'Chưa gắn bộ phận');
      if (divKey !== normalizedScope) continue;
    }
    const monthNum = Number.parseInt(refDate.slice(5, 7), 10);
    if (!Number.isFinite(monthNum) || monthNum < 1 || monthNum > 12) continue;
    const b = buckets[monthNum - 1];
    b.ngQuantity += w;
    b.wasteTaskCount += 1;
  }

  if (hasRollups) {
    for (const r of mesRollups) {
      const d = String(r.date || '').trim();
      if (!d || !d.startsWith(yearPrefix)) continue;
      if (!isFactory) {
        const divKey = normalizeStageDivisionTargetKey(r.division || 'Chưa gắn bộ phận');
        if (divKey !== normalizedScope) continue;
      }
      const monthNum = Number.parseInt(d.slice(5, 7), 10);
      if (!Number.isFinite(monthNum) || monthNum < 1 || monthNum > 12) continue;
      buckets[monthNum - 1].usedQuantity += isFactory
        ? Math.max(0, Number(r.factoryUsedQuantity) || 0)
        : Math.max(0, Number(r.usedQuantity) || 0);
    }
  } else if (hasFallbackTasks) {
    const dedupedTasks = isFactory
      ? deduplicateMesOutputTasks(fallbackMesTasks)
      : deduplicateMesOutputTasks(fallbackMesTasks, { byDivision: true });
    for (const t of dedupedTasks) {
      if (!isFactory && classifyStageMaterialScope(t.globalTypeOfMaterial) === 'excluded') continue;
      const d = String(t.start || t.finish || '').trim().slice(0, 10);
      if (!d || !d.startsWith(yearPrefix)) continue;
      if (!isFactory) {
        const divKey = normalizeStageDivisionTargetKey(t.division || 'Chưa gắn bộ phận');
        if (divKey !== normalizedScope) continue;
      }
      const monthNum = Number.parseInt(d.slice(5, 7), 10);
      if (!Number.isFinite(monthNum) || monthNum < 1 || monthNum > 12) continue;
      buckets[monthNum - 1].usedQuantity += Math.max(0, Number(t.usedQuantity) || 0);
    }
  }

  return buckets.map((b) => {
    const ng = roundQty(b.ngQuantity);
    const used = roundQty(b.usedQuantity);
    const denom = roundQty(ng + used);
    const ppm =
      usedAvailable && denom > 0
        ? Math.round((ng / denom) * 1_000_000 * 100) / 100
        : null;
    return {
      month: b.month,
      monthKey: b.monthKey,
      label: `Tháng ${b.month}`,
      shortLabel: `T${b.month}`,
      ngQuantity: ng,
      usedQuantity: used,
      denominator: denom,
      ppm,
      wasteTaskCount: b.wasteTaskCount,
      isWithinTarget: ppm === null ? null : ppm <= targetPpm,
    };
  });
}
