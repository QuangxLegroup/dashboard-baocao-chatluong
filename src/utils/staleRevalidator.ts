export type StaleResourceKey =
  | 'orders'
  | 'notices'
  | 'stageWastes'
  | 'ngMaterials'
  | 'ngComponents'
  | 'grpoMaterials'
  | 'mesTasks';

export const DEFAULT_STALE_FOLLOWUP_DELAYS_MS = [8000, 10000] as const;

export interface StaleRevalidatorOptions {
  delaysMs?: readonly number[];
  isHidden?: () => boolean;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface StaleRevalidator {
  schedule: (key: StaleResourceKey, task: () => void) => boolean;
  reset: (key: StaleResourceKey) => void;
  clearAll: () => void;
  getAttemptCount: (key: StaleResourceKey) => number;
}

/**
 * Hẹn kiểm tra lại nhẹ khi server vừa trả bản STALE (đang làm mới nền),
 * tối đa 2 nhịp ngắn (8s rồi 10s) để tự nhảy giờ mới mà không spam server.
 */
export function createStaleRevalidator(options?: StaleRevalidatorOptions): StaleRevalidator {
  const delaysMs =
    options?.delaysMs && options.delaysMs.length > 0
      ? options.delaysMs
      : DEFAULT_STALE_FOLLOWUP_DELAYS_MS;
  const isHidden =
    options?.isHidden ?? (() => (typeof document !== 'undefined' ? document.hidden : false));
  const setTimer =
    options?.setTimeoutFn ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const clearTimer =
    options?.clearTimeoutFn ?? ((id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id));

  const timers = new Map<StaleResourceKey, ReturnType<typeof setTimeout>>();
  const attempts = new Map<StaleResourceKey, number>();

  const cancelTimerOnly = (key: StaleResourceKey) => {
    const existing = timers.get(key);
    if (existing !== undefined) {
      clearTimer(existing);
      timers.delete(key);
    }
  };

  const reset = (key: StaleResourceKey) => {
    cancelTimerOnly(key);
    attempts.delete(key);
  };

  const schedule = (key: StaleResourceKey, task: () => void): boolean => {
    cancelTimerOnly(key);
    const attempt = attempts.get(key) ?? 0;
    if (attempt >= delaysMs.length) {
      return false;
    }
    const delayMs = delaysMs[attempt];
    attempts.set(key, attempt + 1);
    const id = setTimer(() => {
      timers.delete(key);
      if (isHidden()) return;
      task();
    }, delayMs);
    timers.set(key, id);
    return true;
  };

  const clearAll = () => {
    for (const id of timers.values()) {
      clearTimer(id);
    }
    timers.clear();
    attempts.clear();
  };

  const getAttemptCount = (key: StaleResourceKey): number => attempts.get(key) ?? 0;

  return { schedule, reset, clearAll, getAttemptCount };
}
