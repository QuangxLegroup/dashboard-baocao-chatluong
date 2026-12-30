import type {
  MesNgComponentsResult,
  MesNgMaterialsResult,
  MesOperationalTasksResult,
  MesStageWastesResult,
  SapConnectionSettings,
  SapGrpoMaterialReceiptsResult,
} from '../types/qc';

const DATABASE_NAME = 'legroup-qc-dashboard';
const DATABASE_VERSION = 1;
const SNAPSHOT_STORE = 'snapshots';

export interface QcBrowserSnapshot {
  key: string;
  rawRows: Record<string, unknown>[];
  totalAvailable: number | null;
  dateCutoff: string;
  loadedFrom: string;
  loadedTo: string;
  /** Danh sách các tháng dương lịch (YYYY-MM) đã nạp đầy đủ trong rawRows (VD: ['2026-01', ..., '2026-12']). */
  loadedMonths?: string[];
  yearWarmEtag?: string;
  lookbackDays: number;
  sourceUsed: string;
  detectedColumns: string[];
  lastSyncedAt: string;
  lastFullSyncAt: string;
}

let databasePromise: Promise<IDBDatabase | null> | null = null;

function openDatabase(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (databasePromise) return databasePromise;

  databasePromise = new Promise((resolve) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(SNAPSHOT_STORE)) {
        database.createObjectStore(SNAPSHOT_STORE, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });

  return databasePromise;
}

export function getQcBrowserCacheKey(
  settings: SapConnectionSettings,
  origin = typeof window === 'undefined' ? '' : window.location.origin
): string {
  return JSON.stringify([
    origin,
    settings.companyDb.trim().toUpperCase(),
    settings.sourceStrategy,
    settings.sqlCode.trim(),
    settings.udoEndpoint.trim().toUpperCase(),
  ]);
}

export async function readQcBrowserSnapshot(key: string): Promise<QcBrowserSnapshot | null> {
  try {
    const database = await openDatabase();
    if (!database) return null;
    return await new Promise((resolve, reject) => {
      const request = database.transaction(SNAPSHOT_STORE, 'readonly').objectStore(SNAPSHOT_STORE).get(key);
      request.onsuccess = () => {
        const value = request.result as QcBrowserSnapshot | undefined;
        resolve(
          value && Array.isArray(value.rawRows) && value.sourceUsed !== 'UDO (FQM03)'
            ? value
            : null
        );
      };
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

export async function writeQcBrowserSnapshot(snapshot: QcBrowserSnapshot): Promise<void> {
  try {
    const database = await openDatabase();
    if (!database) return;
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(SNAPSHOT_STORE, 'readwrite');
      transaction.objectStore(SNAPSHOT_STORE).put(snapshot);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    // Browser quota or privacy mode must not prevent the live dashboard from working.
  }
}

export interface MesBrowserSnapshot {
  key: string;
  data: MesOperationalTasksResult;
  etag: string;
  savedAt: string;
}

export function getMesBrowserCacheKey(
  origin = typeof window === 'undefined' ? '' : window.location.origin
): string {
  // v13 buộc trình duyệt làm mới snapshot sau khi chuyển Used quantity sang cộng toàn bộ các bước công đoạn hợp lệ.
  return `mes-compact-v13::${origin}`;
}

export async function readMesBrowserSnapshot(
  key = getMesBrowserCacheKey()
): Promise<MesBrowserSnapshot | null> {
  try {
    const database = await openDatabase();
    if (!database) return null;
    return await new Promise((resolve, reject) => {
      const request = database
        .transaction(SNAPSHOT_STORE, 'readonly')
        .objectStore(SNAPSHOT_STORE)
        .get(key);
      request.onsuccess = () => {
        const value = request.result as MesBrowserSnapshot | undefined;
        resolve(
          value &&
            value.data &&
            (value.data.taskCount > 0 ||
              (value.data.dailyRollups?.length ?? 0) > 0 ||
              (value.data.stageWasteTasks?.length ?? 0) > 0)
            ? value
            : null
        );
      };
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

export async function writeMesBrowserSnapshot(
  data: MesOperationalTasksResult,
  etag = data.etag || '',
  key = getMesBrowserCacheKey()
): Promise<void> {
  try {
    const database = await openDatabase();
    if (!database) return;
    const record: MesBrowserSnapshot = {
      key,
      data: {
        ...data,
        // Nếu đã có dailyRollups gọn thì không lưu mảng tasks thô lớn vào IndexedDB
        tasks: Array.isArray(data.dailyRollups) && data.dailyRollups.length > 0 ? [] : data.tasks,
        etag,
      },
      etag,
      savedAt: new Date().toISOString(),
    };
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(SNAPSHOT_STORE, 'readwrite');
      transaction.objectStore(SNAPSHOT_STORE).put(record);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    // Browser quota or privacy mode must not prevent the live dashboard from working.
  }
}

export interface StageWastesBrowserSnapshot {
  key: string;
  data: MesStageWastesResult;
  etag: string;
  savedAt: string;
}

export function getStageWastesBrowserCacheKey(
  origin = typeof window === 'undefined' ? '' : window.location.origin
): string {
  return `mes-stage-wastes-v1::${origin}`;
}

export async function readStageWastesBrowserSnapshot(
  key = getStageWastesBrowserCacheKey()
): Promise<StageWastesBrowserSnapshot | null> {
  try {
    const database = await openDatabase();
    if (!database) return null;
    return await new Promise((resolve, reject) => {
      const request = database
        .transaction(SNAPSHOT_STORE, 'readonly')
        .objectStore(SNAPSHOT_STORE)
        .get(key);
      request.onsuccess = () => {
        const value = request.result as StageWastesBrowserSnapshot | undefined;
        resolve(
          value && value.data && Array.isArray(value.data.stageWasteTasks)
            ? value
            : null
        );
      };
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

export async function writeStageWastesBrowserSnapshot(
  data: MesStageWastesResult,
  etag = data.etag || '',
  key = getStageWastesBrowserCacheKey()
): Promise<void> {
  try {
    const database = await openDatabase();
    if (!database) return;
    const record: StageWastesBrowserSnapshot = {
      key,
      data: { ...data, etag },
      etag,
      savedAt: new Date().toISOString(),
    };
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(SNAPSHOT_STORE, 'readwrite');
      transaction.objectStore(SNAPSHOT_STORE).put(record);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    // ignore storage errors
  }
}

export interface NgMaterialsBrowserSnapshot {
  key: string;
  data: MesNgMaterialsResult;
  etag: string;
  savedAt: string;
}

export function getNgMaterialsBrowserCacheKey(
  origin = typeof window === 'undefined' ? '' : window.location.origin
): string {
  return `mes-ng-materials-v1::${origin}`;
}

export async function readNgMaterialsBrowserSnapshot(
  key = getNgMaterialsBrowserCacheKey()
): Promise<NgMaterialsBrowserSnapshot | null> {
  try {
    const database = await openDatabase();
    if (!database) return null;
    return await new Promise((resolve, reject) => {
      const request = database
        .transaction(SNAPSHOT_STORE, 'readonly')
        .objectStore(SNAPSHOT_STORE)
        .get(key);
      request.onsuccess = () => {
        const value = request.result as NgMaterialsBrowserSnapshot | undefined;
        resolve(
          value && value.data && Array.isArray(value.data.items)
            ? value
            : null
        );
      };
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

export async function writeNgMaterialsBrowserSnapshot(
  data: MesNgMaterialsResult,
  etag = data.etag || '',
  key = getNgMaterialsBrowserCacheKey()
): Promise<void> {
  try {
    const database = await openDatabase();
    if (!database) return;
    const record: NgMaterialsBrowserSnapshot = {
      key,
      data: { ...data, etag },
      etag,
      savedAt: new Date().toISOString(),
    };
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(SNAPSHOT_STORE, 'readwrite');
      transaction.objectStore(SNAPSHOT_STORE).put(record);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    // ignore storage errors
  }
}

export interface NgComponentsBrowserSnapshot {
  key: string;
  data: MesNgComponentsResult;
  etag: string;
  savedAt: string;
}

export function getNgComponentsBrowserCacheKey(
  origin = typeof window === 'undefined' ? '' : window.location.origin
): string {
  return `mes-ng-components-v1::${origin}`;
}

export async function readNgComponentsBrowserSnapshot(
  key = getNgComponentsBrowserCacheKey()
): Promise<NgComponentsBrowserSnapshot | null> {
  try {
    const database = await openDatabase();
    if (!database) return null;
    return await new Promise((resolve, reject) => {
      const request = database
        .transaction(SNAPSHOT_STORE, 'readonly')
        .objectStore(SNAPSHOT_STORE)
        .get(key);
      request.onsuccess = () => {
        const value = request.result as NgComponentsBrowserSnapshot | undefined;
        resolve(
          value && value.data && Array.isArray(value.data.items)
            ? value
            : null
        );
      };
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

export async function writeNgComponentsBrowserSnapshot(
  data: MesNgComponentsResult,
  etag = data.etag || '',
  key = getNgComponentsBrowserCacheKey()
): Promise<void> {
  try {
    const database = await openDatabase();
    if (!database) return;
    const record: NgComponentsBrowserSnapshot = {
      key,
      data: { ...data, etag },
      etag,
      savedAt: new Date().toISOString(),
    };
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(SNAPSHOT_STORE, 'readwrite');
      transaction.objectStore(SNAPSHOT_STORE).put(record);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    // ignore storage errors
  }
}

export interface GrpoMaterialsBrowserSnapshot {
  key: string;
  data: SapGrpoMaterialReceiptsResult;
  etag: string;
  savedAt: string;
}

export function getGrpoMaterialsBrowserCacheKey(
  year = new Date().getFullYear(),
  origin = typeof window === 'undefined' ? '' : window.location.origin
): string {
  return `sap-grpo-materials-v1::${year}::${origin}`;
}

export async function readGrpoMaterialsBrowserSnapshot(
  year = new Date().getFullYear(),
  key = getGrpoMaterialsBrowserCacheKey(year)
): Promise<GrpoMaterialsBrowserSnapshot | null> {
  try {
    const database = await openDatabase();
    if (!database) return null;
    return await new Promise((resolve, reject) => {
      const request = database
        .transaction(SNAPSHOT_STORE, 'readonly')
        .objectStore(SNAPSHOT_STORE)
        .get(key);
      request.onsuccess = () => {
        const value = request.result as GrpoMaterialsBrowserSnapshot | undefined;
        resolve(value && value.data && Array.isArray(value.data.items) ? value : null);
      };
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

export async function writeGrpoMaterialsBrowserSnapshot(
  data: SapGrpoMaterialReceiptsResult,
  etag = data.etag || '',
  key = getGrpoMaterialsBrowserCacheKey(data.year)
): Promise<void> {
  try {
    const database = await openDatabase();
    if (!database) return;
    const record: GrpoMaterialsBrowserSnapshot = {
      key,
      data: { ...data, etag },
      etag,
      savedAt: new Date().toISOString(),
    };
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(SNAPSHOT_STORE, 'readwrite');
      transaction.objectStore(SNAPSHOT_STORE).put(record);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    // ignore storage errors
  }
}

export interface NoticesBrowserSnapshot {
  key: string;
  rawRows: Record<string, unknown>[];
  detectedColumns: string[];
  sourceUsed: string;
  fetchedAt: string;
  etag: string;
  savedAt: string;
}

function isValidGnsplNoticeSnapshot(snapshot: NoticesBrowserSnapshot | undefined): boolean {
  if (!snapshot || !Array.isArray(snapshot.rawRows)) return false;
  if (/\bCHECKLIST(?:_01)?\b/i.test(String(snapshot.sourceUsed || ''))) return false;
  const first = snapshot.rawRows[0];
  if (first && typeof first === 'object') {
    const obj = String(first.Object ?? '').trim();
    if (obj && !/GNSPL/i.test(obj)) return false;
    if ('U_Workstation_ID' in first && !('U_sothongbao' in first) && !('U_SoLuong' in first)) {
      return false;
    }
  }
  return true;
}

export function getNoticesBrowserCacheKey(
  origin = typeof window === 'undefined' ? '' : window.location.origin
): string {
  // v2 loại bỏ hoàn toàn snapshot cũ nếu từng nạp nhầm UDO khác ngoài @GNSPL
  return `sap-qc-notices-v2::${origin}`;
}

export async function readNoticesBrowserSnapshot(
  key = getNoticesBrowserCacheKey()
): Promise<NoticesBrowserSnapshot | null> {
  try {
    const database = await openDatabase();
    if (!database) return null;
    return await new Promise((resolve, reject) => {
      const request = database
        .transaction(SNAPSHOT_STORE, 'readonly')
        .objectStore(SNAPSHOT_STORE)
        .get(key);
      request.onsuccess = () => {
        const value = request.result as NoticesBrowserSnapshot | undefined;
        resolve(isValidGnsplNoticeSnapshot(value) ? value! : null);
      };
      request.onerror = () => reject(request.error);
    });
  } catch {
    return null;
  }
}

export async function writeNoticesBrowserSnapshot(
  snapshot: Omit<NoticesBrowserSnapshot, 'key' | 'savedAt'>,
  key = getNoticesBrowserCacheKey()
): Promise<void> {
  try {
    const record: NoticesBrowserSnapshot = {
      ...snapshot,
      key,
      savedAt: new Date().toISOString(),
    };
    if (!isValidGnsplNoticeSnapshot(record)) return;
    const database = await openDatabase();
    if (!database) return;
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(SNAPSHOT_STORE, 'readwrite');
      transaction.objectStore(SNAPSHOT_STORE).put(record);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } catch {
    // ignore storage errors
  }
}
