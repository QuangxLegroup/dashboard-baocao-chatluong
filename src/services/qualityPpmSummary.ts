import type { MesDailyRollup, MesOperationalTask } from '../types/qc';
export const FACTORY_SCRAP_TARGET_PPM = 30;

function isFinishedMesTaskState(state: unknown): boolean {
  const normalized = String(state || '').trim().toLowerCase();
  return Boolean(
    normalized &&
      (normalized.includes('finish') || normalized.includes('complet') || normalized.includes('closed'))
  );
}

export function sumMesScrapQuantity(
  rollups: MesDailyRollup[],
  tasks: MesOperationalTask[]
): number {
  const total = rollups.length
    ? rollups.reduce(
        (sum, row) =>
          sum + (row.taskCount > 0 ? Math.max(0, Number(row.wastes) || 0) : 0),
        0
      )
    : tasks.reduce(
        (sum, task) =>
          sum +
          (isFinishedMesTaskState(task.state) ? Math.max(0, Number(task.wastes) || 0) : 0),
        0
      );
  return Math.round(total * 1000) / 1000;
}
