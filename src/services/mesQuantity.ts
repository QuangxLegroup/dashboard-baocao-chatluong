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

function isToolMaterialTask(task: MesOperationalTask): boolean {
  const type = String(task.globalTypeOfMaterial || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/^\d+/, '');
  return type === 'tool' || type === 'tools';
}

/**
 * Sum MES Used quantity across all valid operation steps (both Final product
 * and Intermediate, including Finished / Partial / Work in process), excluding
 * only Tools and rejected/cancelled tasks.
 */
export function deduplicateMesOutputTasks(
  tasks: MesOperationalTask[],
  _options: { byDivision?: boolean } = {}
): MesOperationalTask[] {
  return (tasks || []).filter(
    (task) =>
      Boolean(task) &&
      !isExcludedTask(task) &&
      !isToolMaterialTask(task)
  );
}

export function sumDistinctMesOutputQuantity(tasks: MesOperationalTask[]): number {
  const total = deduplicateMesOutputTasks(tasks).reduce(
    (sum, task) => sum + Math.max(0, Number(task.usedQuantity) || 0),
    0
  );
  return Math.round(total * 1000) / 1000;
}
