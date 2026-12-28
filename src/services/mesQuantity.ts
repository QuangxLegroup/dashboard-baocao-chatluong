import type { MesOperationalTask } from '../types/qc';

function isExcludedTask(task: MesOperationalTask): boolean {
  const state = String(task.state || '').trim().toLowerCase();
  return Boolean(
    state &&
      (state.includes('reject') ||
        state.includes('abandon') ||
        state.includes('cancel') ||
        state.includes('delet'))
  );
}

function isFinishedTask(task: MesOperationalTask): boolean {
  const state = String(task.state || '').trim().toLowerCase();
  return Boolean(state && (state.includes('finish') || state.includes('complet') || state.includes('closed')));
}

function getTaskDate(task: MesOperationalTask): string {
  return isFinishedTask(task) ? task.finish || task.start : task.start || task.finish;
}

function getProductionOrderKey(task: MesOperationalTask): string {
  const order = String(task.orderNumber || '').toUpperCase().replace(/\s+/g, '').trim();
  if (!order) return '';
  const product = String(task.productNumber || '').toUpperCase().replace(/\s+/g, '').trim();
  return `${order}|${product}`;
}

function isFinalProductTask(task: MesOperationalTask): boolean {
  const type = String(task.globalTypeOfMaterial || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/^\d+/, '');
  return type === 'finalproduct';
}

function compareOperationLevels(left: string | undefined, right: string | undefined): number | null {
  const readParts = (value: string | undefined): number[] | null => {
    const matches = String(value || '').match(/\d+/g);
    return matches?.length ? matches.map(Number) : null;
  };
  const a = readParts(left);
  const b = readParts(right);
  if (!a || !b) return null;
  const count = Math.max(a.length, b.length);
  for (let index = 0; index < count; index += 1) {
    const diff = (a[index] || 0) - (b[index] || 0);
    if (diff !== 0) return Math.sign(diff);
  }
  return 0;
}

function preferTask(candidate: MesOperationalTask, current: MesOperationalTask): boolean {
  // Ưu tiên công đoạn sâu/lớn nhất trong Level; ngày chỉ dùng để phân định các tác vụ cùng cấp.
  const levelComparison = compareOperationLevels(candidate.operationLevel, current.operationLevel);
  if (levelComparison !== null && levelComparison !== 0) return levelComparison > 0;
  if (levelComparison === null) {
    const candidateHasLevel = compareOperationLevels(candidate.operationLevel, candidate.operationLevel) !== null;
    const currentHasLevel = compareOperationLevels(current.operationLevel, current.operationLevel) !== null;
    if (candidateHasLevel !== currentHasLevel) return candidateHasLevel;
  }

  const candidateDate = getTaskDate(candidate);
  const currentDate = getTaskDate(current);
  if (candidateDate !== currentDate) return candidateDate > currentDate;

  const candidateFinished = isFinishedTask(candidate);
  const currentFinished = isFinishedTask(current);
  if (candidateFinished !== currentFinished) return candidateFinished;

  const candidateUsed = Math.max(0, Number(candidate.usedQuantity) || 0);
  const currentUsed = Math.max(0, Number(current.usedQuantity) || 0);
  if (candidateUsed !== currentUsed) return candidateUsed > currentUsed;
  return false;
}

/**
 * MES repeats production orders across operation tasks. Factory output uses the
 * highest route Level once per order/product, and only
 * counts it when that terminal task is Finished. Department figures keep their
 * division-specific selection. Rows without an order number are kept as-is.
 */
export function deduplicateMesOutputTasks(
  tasks: MesOperationalTask[],
  options: { byDivision?: boolean } = {}
): MesOperationalTask[] {
  const byOrder = new Map<string, MesOperationalTask>();
  const withoutOrder: MesOperationalTask[] = [];

  for (const task of tasks || []) {
    if (!task) continue;
    if (!options.byDivision && !isFinalProductTask(task)) continue;
    // Factory selection must see rejected/cancelled terminal rows so an earlier
    // Finished operation is not mistaken for the final product output.
    if (options.byDivision && isExcludedTask(task)) continue;
    const orderKey = getProductionOrderKey(task);
    if (!orderKey) {
      withoutOrder.push(task);
      continue;
    }

    const divisionKey = options.byDivision ? String(task.division || '').trim().toLowerCase() : '';
    const key = `${divisionKey}|${orderKey}`;
    const current = byOrder.get(key);
    if (!current || preferTask(task, current)) byOrder.set(key, task);
  }

  const selected = [...byOrder.values(), ...withoutOrder];
  return options.byDivision
    ? selected
    : selected.filter((task) => !isExcludedTask(task) && isFinishedTask(task));
}

export function sumDistinctMesOutputQuantity(tasks: MesOperationalTask[]): number {
  const total = deduplicateMesOutputTasks(tasks).reduce(
    (sum, task) => sum + Math.max(0, Number(task.usedQuantity) || 0),
    0
  );
  return Math.round(total * 1000) / 1000;
}
