import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_DASHBOARD_TARGETS = Object.freeze({
  factoryNgPpm: 200,
  factoryScrapPpm: 30,
  stageDefectNgPpm: 200,
  stageDefectDivisionTargets: {},
  stageDefectDivisionScrapTargets: {},
  incomingMaterialNgPct: 1,
  incomingMaterialWarehouseTargets: {},
  updatedAt: '',
});

const MAX_TARGET_PPM = 1_000_000;
const MAX_TARGET_PCT = 100;
const MAX_DIVISION_KEYS = 100;

export function normalizeDivisionTargetKey(rawKey) {
  return String(rawKey ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .slice(0, 80);
}

export function sanitizeTargetValue(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const num =
    typeof raw === 'number'
      ? raw
      : Number(String(raw).trim().replace(/\s+/g, '').replace(',', '.'));
  if (!Number.isFinite(num) || num <= 0 || num > MAX_TARGET_PPM) return null;
  return Math.round(num * 100) / 100;
}

export function sanitizePctTargetValue(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const num =
    typeof raw === 'number'
      ? raw
      : Number(String(raw).trim().replace(/\s+/g, '').replace(',', '.'));
  if (!Number.isFinite(num) || num <= 0 || num > MAX_TARGET_PCT) return null;
  return Math.round(num * 10000) / 10000;
}

function sanitizeDivisionTargetMap(rawMap, sanitizer = sanitizeTargetValue) {
  const divisionMap = {};
  if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
    for (const [k, v] of Object.entries(rawMap)) {
      if (Object.keys(divisionMap).length >= MAX_DIVISION_KEYS) break;
      const normKey = normalizeDivisionTargetKey(k);
      const val = sanitizer(v);
      if (normKey && val !== null) {
        divisionMap[normKey] = val;
      }
    }
  }
  return divisionMap;
}

function sanitizeTargetsPayload(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const factoryNgPpm = sanitizeTargetValue(src.factoryNgPpm) ?? DEFAULT_DASHBOARD_TARGETS.factoryNgPpm;
  const factoryScrapPpm =
    sanitizeTargetValue(src.factoryScrapPpm) ?? DEFAULT_DASHBOARD_TARGETS.factoryScrapPpm;
  const stageDefectNgPpm =
    sanitizeTargetValue(src.stageDefectNgPpm) ?? DEFAULT_DASHBOARD_TARGETS.stageDefectNgPpm;
  const incomingMaterialNgPct =
    sanitizePctTargetValue(src.incomingMaterialNgPct) ?? DEFAULT_DASHBOARD_TARGETS.incomingMaterialNgPct;

  return {
    factoryNgPpm,
    factoryScrapPpm,
    stageDefectNgPpm,
    stageDefectDivisionTargets: sanitizeDivisionTargetMap(src.stageDefectDivisionTargets),
    stageDefectDivisionScrapTargets: sanitizeDivisionTargetMap(src.stageDefectDivisionScrapTargets),
    incomingMaterialNgPct,
    incomingMaterialWarehouseTargets: sanitizeDivisionTargetMap(
      src.incomingMaterialWarehouseTargets,
      sanitizePctTargetValue
    ),
    updatedAt: typeof src.updatedAt === 'string' ? src.updatedAt : '',
  };
}

function cloneTargets(t) {
  return {
    factoryNgPpm: t.factoryNgPpm,
    factoryScrapPpm: t.factoryScrapPpm,
    stageDefectNgPpm: t.stageDefectNgPpm,
    stageDefectDivisionTargets: { ...(t.stageDefectDivisionTargets || {}) },
    stageDefectDivisionScrapTargets: { ...(t.stageDefectDivisionScrapTargets || {}) },
    incomingMaterialNgPct: t.incomingMaterialNgPct ?? DEFAULT_DASHBOARD_TARGETS.incomingMaterialNgPct,
    incomingMaterialWarehouseTargets: { ...(t.incomingMaterialWarehouseTargets || {}) },
    updatedAt: t.updatedAt || '',
  };
}

export function createDashboardSettingsStore({ cacheDir = '' } = {}) {
  const dir = String(cacheDir || '').trim();
  const filePath = dir ? path.join(dir, 'dashboard-targets.json') : '';
  let state = cloneTargets(DEFAULT_DASHBOARD_TARGETS);
  let lastRaw = '';

  function loadFromDiskIfChanged() {
    if (!filePath) return;
    try {
      if (!fs.existsSync(filePath)) return;
      const raw = fs.readFileSync(filePath, 'utf8');
      if (raw === lastRaw) return;
      const parsed = JSON.parse(raw);
      state = sanitizeTargetsPayload(parsed);
      lastRaw = raw;
    } catch {
      // ignore corrupted/partial reads; keep last known good state
    }
  }

  function saveToDisk(nextState) {
    if (!filePath) return;
    const parent = path.dirname(filePath);
    fs.mkdirSync(parent, { recursive: true });
    const serialized = JSON.stringify(nextState, null, 2);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup errors
      }
      fs.writeFileSync(filePath, serialized, 'utf8');
    }
    lastRaw = serialized;
  }

  loadFromDiskIfChanged();

  function getTargets() {
    loadFromDiskIfChanged();
    return cloneTargets(state);
  }

  function updateTargets(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw Object.assign(new Error('Dữ liệu mục tiêu không hợp lệ.'), { statusCode: 400 });
    }
    loadFromDiskIfChanged();
    const next = cloneTargets(state);
    let changed = false;

    const scalarFields = [
      'factoryNgPpm',
      'factoryScrapPpm',
      'stageDefectNgPpm',
    ];
      for (const field of scalarFields) {
      if (Object.prototype.hasOwnProperty.call(patch, field) && patch[field] !== undefined) {
        const val = sanitizeTargetValue(patch[field]);
        if (val === null) {
          throw Object.assign(
            new Error(`Giá trị mục tiêu "${field}" phải là số dương (0 < target ≤ 1.000.000).`),
            { statusCode: 400 }
          );
        }
        next[field] = val;
        changed = true;
      }
    }

    if (
      Object.prototype.hasOwnProperty.call(patch, 'incomingMaterialNgPct') &&
      patch.incomingMaterialNgPct !== undefined
    ) {
      const pctVal = sanitizePctTargetValue(patch.incomingMaterialNgPct);
      if (pctVal === null) {
        throw Object.assign(
          new Error('Mục tiêu tỷ lệ NG Nguyên Vật Liệu (%) phải > 0 và ≤ 100%.'),
          { statusCode: 400 }
        );
      }
      next.incomingMaterialNgPct = pctVal;
      changed = true;
    }

    const applyDivisionPatch = (targetMapField, patchObj, sanitizer = sanitizeTargetValue, maxHint = '1.000.000') => {
      if (!Object.prototype.hasOwnProperty.call(patch, targetMapField) || patchObj === undefined) {
        return;
      }
      if (!patchObj || typeof patchObj !== 'object' || Array.isArray(patchObj)) {
        throw Object.assign(new Error('Danh sách mục tiêu không hợp lệ.'), {
          statusCode: 400,
        });
      }
      for (const [rawKey, rawVal] of Object.entries(patchObj)) {
        const normKey = normalizeDivisionTargetKey(rawKey);
        if (!normKey) continue;
        if (rawVal === null || rawVal === '') {
          if (Object.prototype.hasOwnProperty.call(next[targetMapField], normKey)) {
            delete next[targetMapField][normKey];
            changed = true;
          }
          continue;
        }
        const val = sanitizer(rawVal);
        if (val === null) {
          throw Object.assign(
            new Error(`Mục tiêu "${rawKey}" phải là số dương (0 < target ≤ ${maxHint}).`),
            { statusCode: 400 }
          );
        }
        if (
          !Object.prototype.hasOwnProperty.call(next[targetMapField], normKey) &&
          Object.keys(next[targetMapField]).length >= MAX_DIVISION_KEYS
        ) {
          throw Object.assign(new Error('Vượt quá giới hạn số mục tiêu lưu trữ.'), {
            statusCode: 400,
          });
        }
        next[targetMapField][normKey] = val;
        changed = true;
      }
    };

    applyDivisionPatch('stageDefectDivisionTargets', patch.stageDefectDivisionTargets);
    applyDivisionPatch('stageDefectDivisionScrapTargets', patch.stageDefectDivisionScrapTargets);
    applyDivisionPatch(
      'incomingMaterialWarehouseTargets',
      patch.incomingMaterialWarehouseTargets,
      sanitizePctTargetValue,
      '100%'
    );

    if (!changed) {
      throw Object.assign(new Error('Không có giá trị mục tiêu hợp lệ nào để cập nhật.'), {
        statusCode: 400,
      });
    }

    next.updatedAt = new Date().toISOString();
    saveToDisk(next);
    state = next;
    return cloneTargets(state);
  }

  return {
    filePath,
    getTargets,
    updateTargets,
  };
}
