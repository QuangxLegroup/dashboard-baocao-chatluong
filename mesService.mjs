import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import zlib from 'node:zlib';
import { collectQcadooMesViaBrowser, detectLocalBrowserBinary } from './mesBrowserCollector.mjs';

const DEFAULT_MES_CACHE_TTL_MS = 15 * 60 * 1000; // Cache 15 phút (Read-Only, tối ưu cho ~77k dòng 1 năm)
const DEFAULT_MES_SYNC_INTERVAL_MS = 15 * 60 * 1000; // Chu kỳ nền giữ phiên & đồng bộ tăng dần 15 phút/lần
const MES_STALE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // Luôn ưu tiên trả bản đệm tức thì (SWR) nếu còn hạn 7 ngày và tự đồng bộ ngầm
const MES_SWR_FAIL_COOLDOWN_MS = 60 * 1000; // Nghỉ 60s trước khi thử lại nền nếu vừa lỗi MES
const MES_FULL_SYNC_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // Chỉ quét lại đủ 1 năm mỗi 7 ngày; các lần khác chỉ tải 14 ngày gần nhất (~2-4s)
// Bumped when the MES collector begins enforcing the configured task filter.
const MES_DISK_CACHE_VERSION = 17;
const MES_MANUAL_REFRESH_COOLDOWN_MS = 15 * 1000; // Chống bấm Đồng bộ MES liên tục trong 15s
const MES_SESSION_TTL_MS = 25 * 60 * 1000; // Tái sử dụng 1 phiên JSESSIONID tối đa 25 phút
const MES_LOGIN_COOLDOWN_MS = 60 * 1000; // Tối thiểu 60 giây giữa 2 lần đăng nhập bình thường
const MES_MAX_LOGINS_PER_5M = 3; // Chặn tối đa 3 lần đăng nhập/5 phút kể cả khi Tomcat khởi động lại
const MES_BREAKER_MS = 10 * 60 * 1000; // Cầu dao tạm dừng 10 phút nếu sai tài khoản / bị từ chối MES

function roundMesQty(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1000) / 1000;
}

function isExcludedMesTaskState(state) {
  const st = String(state || '').trim().toLowerCase();
  if (!st) return false;
  return (
    st.includes('reject') ||
    st.includes('abandon') ||
    st.includes('cancel') ||
    st.includes('delet')
  );
}

function isFinishedMesTaskState(state) {
  const st = String(state || '').trim().toLowerCase();
  return Boolean(st && (st.includes('finish') || st.includes('complet') || st.includes('closed')));
}

function getTaskReferenceDate(task) {
  if (!task || typeof task !== 'object') return '';
  return isFinishedMesTaskState(task.state)
    ? task.finish || task.start || ''
    : task.start || task.finish || '';
}

function getMesOutputOrderKey(task) {
  const order = String(task?.orderNumber || '').toUpperCase().replace(/\s+/g, '').trim();
  if (!order) return '';
  const product = String(task?.productNumber || '').toUpperCase().replace(/\s+/g, '').trim();
  return `${order}|${product}`;
}

function normalizeMesMaterialType(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/^\d+/, '');
}

export const DEFAULT_MES_NG_WAREHOUSES = Object.freeze([
  { code: 'NG_CCDC', name: 'Kho NG CCDC' },
  { code: 'NG_CKCNC', name: 'Kho NG CK- CNC' },
  { code: 'NG_CT', name: 'Kho NG Chế tạo' },
  { code: 'NG_GC', name: 'Kho NG Gia công' },
  { code: 'NG_HAN', name: 'Kho NG Hàn' },
  { code: 'NG_LK', name: 'KHO NG LK' },
  { code: 'NG_QC', name: 'Kho NG QC' },
  { code: 'NG_TP', name: 'Kho NG thành phẩm' },
  { code: 'NG_TPGC', name: 'Kho NG TPGC' },
  { code: 'NG_VT', name: 'Kho NG vật tư' },
  { code: 'NG_XLBM', name: 'Kho NG XLBM' },
]);

export function isIncludedNgWarehouse(warehouseNumber) {
  const clean = String(warehouseNumber || '').trim();
  if (!clean || !/^NG/i.test(clean)) return false;
  const alnum = clean.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!alnum || alnum === 'NGNEWMD') return false;
  return true;
}

export function isMesRawMaterialType(rawValue) {
  const norm = normalizeMesMaterialType(rawValue);
  // Trên Qcadoo MES của nhà máy, loại "Material" mang mã nội bộ `01component` hoặc chuỗi `Material`.
  return norm === 'component' || norm === 'material' || norm === 'rawmaterial';
}

export function isNgVtWarehouse(warehouseNumber) {
  return String(warehouseNumber || '').trim().toUpperCase() === 'NG_VT';
}

export function isMesIntermediateType(rawValue) {
  const norm = normalizeMesMaterialType(rawValue);
  // Trên Qcadoo MES, loại "Intermediate" mang mã nội bộ `02intermediate` hoặc nhãn `Intermediate`.
  return norm === 'intermediate' || norm === 'semifinished' || norm === 'banthanhpham';
}

function normalizeTechnologyCode(value) {
  return String(value ?? '').toUpperCase().replace(/\s+/g, '').trim();
}

export function extractTechnologyCodesFromRow(row) {
  if (!row || typeof row !== 'object') return [];
  const TARGET_KEYS = new Set([
    'productnumber',
    'orderproductnumber',
    'number',
    'technologynumber',
    'masanpham',
    'masp',
  ]);
  const unwrapScalar = (value) => {
    let current = value;
    for (let depth = 0; depth < 3 && current && typeof current === 'object' && !Array.isArray(current); depth += 1) {
      const valueKey = ['value', 'fieldValue', 'displayValue', 'formattedValue', 'text', 'number'].find(
        (k) => k in current
      );
      if (!valueKey) break;
      current = current[valueKey];
    }
    return current;
  };
  const found = new Set();
  const visited = new Set();
  const walk = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 4 || visited.has(node)) return;
    visited.add(node);
    for (const [rawKey, rawVal] of Object.entries(node)) {
      const normKey = normalizeHeaderKey(rawKey);
      if (TARGET_KEYS.has(normKey)) {
        const unwrapped = unwrapScalar(rawVal);
        if (typeof unwrapped === 'string' || typeof unwrapped === 'number') {
          const code = normalizeTechnologyCode(unwrapped);
          if (code) found.add(code);
        }
      } else if (normKey === 'product' && rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
        const nestedNum = unwrapScalar(rawVal.number ?? rawVal.productNumber ?? rawVal.code);
        if (typeof nestedNum === 'string' || typeof nestedNum === 'number') {
          const code = normalizeTechnologyCode(nestedNum);
          if (code) found.add(code);
        }
      }
    }
    for (const key of ['values', 'fields', 'entity', 'data', 'content', 'row']) {
      if (node[key] && typeof node[key] === 'object') {
        walk(node[key], depth + 1);
      }
    }
  };
  walk(row);
  return Array.from(found);
}

export function filterNgComponentResources(rawRows, technologyCodesSet = new Set()) {
  const techSet =
    technologyCodesSet instanceof Set
      ? technologyCodesSet
      : new Set(Array.from(technologyCodesSet || []).map((c) => normalizeTechnologyCode(c)).filter(Boolean));
  const items = [];
  let candidateCount = 0;
  let excludedInTechnologiesCount = 0;
  let excludedNonNgVtCount = 0;
  let excludedNonIntermediateCount = 0;

  for (let idx = 0; idx < (rawRows || []).length; idx += 1) {
    const row = rawRows[idx];
    const warehouseNumber = String(findFieldValue(row, 'warehouseNumber') ?? '').trim();
    if (!isNgVtWarehouse(warehouseNumber)) {
      excludedNonNgVtCount += 1;
      continue;
    }

    const rawMatType = String(findFieldValue(row, 'globalTypeOfMaterial') ?? '').trim();
    if (!isMesIntermediateType(rawMatType)) {
      excludedNonIntermediateCount += 1;
      continue;
    }

    const quantity = Math.max(0, parseFlexibleNumber(findFieldValue(row, 'quantity')));
    if (quantity <= 0) continue;

    candidateCount += 1;
    const productNumber = String(findFieldValue(row, 'productNumber') ?? '').trim();
    const normProd = normalizeTechnologyCode(productNumber);
    if (normProd && techSet.has(normProd)) {
      excludedInTechnologiesCount += 1;
      continue;
    }

    const number = String(findFieldValue(row, 'resourceNumber') ?? '').trim();
    const productName = String(findFieldValue(row, 'productName') ?? '').trim();
    const unit = String(findFieldValue(row, 'unit') ?? '').trim() || 'PCS';
    const addQuantity = roundMesQty(Math.max(0, parseFlexibleNumber(findFieldValue(row, 'addQuantity'))));
    const addUnit = String(findFieldValue(row, 'addUnit') ?? '').trim();
    const batch = String(findFieldValue(row, 'batch') ?? '').trim();
    const date = normalizeMesDate(findFieldValue(row, 'date'));
    const receivedBy = String(findFieldValue(row, 'receivedBy') ?? '').trim();

    items.push({
      id: String(row?.id ?? `${warehouseNumber}-${number || idx}`),
      number,
      warehouseNumber: 'NG_VT',
      productNumber,
      productName,
      globalTypeOfMaterial: rawMatType,
      quantity: roundMesQty(quantity),
      unit,
      addQuantity,
      addUnit,
      batch,
      date,
      receivedBy,
    });
  }

  items.sort(
    (a, b) =>
      (b.date || '').localeCompare(a.date || '') ||
      b.quantity - a.quantity ||
      a.productNumber.localeCompare(b.productNumber)
  );

  const totalQuantity = roundMesQty(items.reduce((s, r) => s + r.quantity, 0));
  return {
    items,
    candidateCount,
    excludedInTechnologiesCount,
    excludedNonNgVtCount,
    excludedNonIntermediateCount,
    totalQuantity,
  };
}

function isFinalProductTask(task) {
  return normalizeMesMaterialType(task?.globalTypeOfMaterial) === 'finalproduct';
}

function compareMesOperationLevels(left, right) {
  const readParts = (value) => {
    const matches = String(value ?? '').match(/\d+/g);
    return matches?.length ? matches.map((part) => Number(part)) : null;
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

function isPreferredOutputTask(candidate, current) {
  // Level là số thứ tự cây Technology Operation Component; công đoạn sâu/lớn hơn là bước cuối tuyến.
  const levelComparison = compareMesOperationLevels(candidate?.operationLevel, current?.operationLevel);
  if (levelComparison !== null && levelComparison !== 0) return levelComparison > 0;
  if (levelComparison === null) {
    const candidateHasLevel = compareMesOperationLevels(candidate?.operationLevel, candidate?.operationLevel) !== null;
    const currentHasLevel = compareMesOperationLevels(current?.operationLevel, current?.operationLevel) !== null;
    if (candidateHasLevel !== currentHasLevel) return candidateHasLevel;
  }

  // Khi MES thiếu Level hoặc có nhiều tác vụ cùng cấp, dùng ngày và trạng thái làm tiêu chí phụ ổn định.
  const candidateDate = getTaskReferenceDate(candidate);
  const currentDate = getTaskReferenceDate(current);
  if (candidateDate !== currentDate) return candidateDate > currentDate;

  const candidateFinished = isFinishedMesTaskState(candidate?.state);
  const currentFinished = isFinishedMesTaskState(current?.state);
  if (candidateFinished !== currentFinished) return candidateFinished;

  const candidateUsed = Math.max(0, Number(candidate?.usedQuantity) || 0);
  const currentUsed = Math.max(0, Number(current?.usedQuantity) || 0);
  if (candidateUsed !== currentUsed) return candidateUsed > currentUsed;
  return false;
}

function getDistinctMesOutputTasks(tasks, { byDivision = false } = {}) {
  const byOrder = new Map();
  const withoutOrder = [];

  for (const task of tasks || []) {
    if (!task) continue;
    if (!byDivision && !isFinalProductTask(task)) continue;
    // Keep excluded terminal rows in factory selection so a previous operation
    // cannot be counted when the actual final operation was rejected/cancelled.
    if (byDivision && isExcludedMesTaskState(task.state)) continue;
    const orderKey = getMesOutputOrderKey(task);
    if (!orderKey) {
      withoutOrder.push(task);
      continue;
    }
    const divisionKey = byDivision ? String(task.division || '').trim().toLowerCase() : '';
    const key = `${divisionKey}|${orderKey}`;
    const current = byOrder.get(key);
    if (!current || isPreferredOutputTask(task, current)) byOrder.set(key, task);
  }

  const selected = [...byOrder.values(), ...withoutOrder];
  return byDivision
    ? selected
    : selected.filter((task) => !isExcludedMesTaskState(task.state) && isFinishedMesTaskState(task.state));
}

function sumDistinctMesOutputQuantity(tasks) {
  return roundMesQty(
    getDistinctMesOutputTasks(tasks).reduce(
      (sum, task) => sum + (Math.max(0, Number(task.usedQuantity) || 0)),
      0
    )
  );
}

function compactTasksForWire(tasks) {
  if (!Array.isArray(tasks) || tasks.length <= 5000) return tasks;
  return tasks.map((t) => {
    const hasWaste = (Number(t.wastes) || 0) > 0;
    return {
      id: t.id || '',
      name: hasWaste ? t.name || '' : '',
      operationLevel: t.operationLevel || '',
      start: t.start || '',
      finish: t.finish || '',
      division: t.division || '',
      workstation: t.workstation || '',
      productionLine: t.productionLine || '',
      orderNumber: t.orderNumber || '',
      productNumber: t.productNumber || '',
      globalTypeOfMaterial: t.globalTypeOfMaterial || '',
      productName: hasWaste ? t.productName || '' : '',
      plannedQuantity: t.plannedQuantity || 0,
      usedQuantity: t.usedQuantity || 0,
      wastes: t.wastes || 0,
      remainingQuantity: t.remainingQuantity || 0,
      state: t.state || '',
      unit: hasWaste ? t.unit || '' : '',
    };
  });
}

function summarizeNormalizedTasks(tasks) {
  let totalRemainingQuantity = 0;
  let totalPlannedQuantity = 0;
  let totalWastes = 0;
  for (const t of tasks || []) {
    if (!t) continue;
    if (isExcludedMesTaskState(t.state)) continue;
    totalRemainingQuantity += Number(t.remainingQuantity) || 0;
    totalPlannedQuantity += Number(t.plannedQuantity) || 0;
    if (isFinishedMesTaskState(t.state)) totalWastes += Number(t.wastes) || 0;
  }
  const totalUsedQuantity = sumDistinctMesOutputQuantity(tasks);
  return {
    taskCount: Array.isArray(tasks) ? tasks.length : 0,
    totalRemainingQuantity: roundMesQty(totalRemainingQuantity),
    totalPlannedQuantity: roundMesQty(totalPlannedQuantity),
    totalUsedQuantity: roundMesQty(totalUsedQuantity),
    totalWastes: roundMesQty(totalWastes),
  };
}

export function mergeIncrementalMesTasks(
  baselineTasks,
  freshTasks,
  { incrementalCutoffIso = '', lookbackCutoffIso = '' } = {}
) {
  const freshList = Array.isArray(freshTasks) ? freshTasks : [];
  const baseList = Array.isArray(baselineTasks) ? baselineTasks : [];
  const freshIds = new Set();
  for (const t of freshList) {
    if (t && t.id) freshIds.add(String(t.id));
  }

  const merged = [...freshList];
  for (const old of baseList) {
    if (!old) continue;
    if (old.id && freshIds.has(String(old.id))) continue;
    const refDate = getTaskReferenceDate(old);
    if (lookbackCutoffIso && refDate && refDate < lookbackCutoffIso) continue;
    if (incrementalCutoffIso && refDate && refDate >= incrementalCutoffIso) continue;
    merged.push(old);
  }
  return merged;
}

function normalizeServerProductKeys(rawCode) {
  const clean = String(rawCode || '').toUpperCase().replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const keys = new Set([clean]);
  const noSpace = clean.replace(/\s+/g, '');
  if (noSpace.length >= 4) keys.add(noSpace);
  const firstSpacePart = clean.split(/\s+/)[0] || '';
  if (firstSpacePart.length >= 5) keys.add(firstSpacePart);
  for (const part of firstSpacePart.split('/')) {
    const trimmed = part.trim();
    if (trimmed.length >= 5) keys.add(trimmed);
  }
  return Array.from(keys);
}

/**
 * Tổng hợp ~77k tác vụ MES phía server thành bảng gom gọn theo (ngày × bộ phận × chuyền × máy).
 * Used quantity toàn nhà máy chỉ lấy Final product ở công đoạn Level cuối đã Finished;
 * số theo bộ phận cũng chỉ cộng tác vụ Finished để khớp sản lượng đã hoàn thành trên MES.
 * cùng từ điển tra cứu Lệnh SX / Mã SP -> Bộ phận, giảm dung lượng truyền xuống trình duyệt ~20 lần
 * và giúp trình duyệt lưu thẳng vào IndexedDB (hiển thị 0ms mỗi lần đăng nhập / F5).
 */
export function buildCompactMesBundle(tasks) {
  const bucketMap = new Map();
  const stageWasteTasks = [];
  const factoryOutputByOrder = new Map();
  const divisionOutputByOrder = new Map();
  const factoryOutputWithoutOrder = [];
  const divisionOutputWithoutOrder = [];
  const orderVotes = new Map();
  const productVotes = new Map();
  const productKeysCache = new Map();

  const addVote = (store, key, division, weight) => {
    if (!key || !division) return;
    let votes = store.get(key);
    if (!votes) {
      votes = new Map();
      store.set(key, votes);
    }
    votes.set(division, (votes.get(division) || 0) + Math.max(1, weight));
  };

  for (const t of tasks || []) {
    if (!t || isExcludedMesTaskState(t.state)) continue;
    const refDate = getTaskReferenceDate(t);
    const division = String(t.division || '').trim();
    const productionLine = String(t.productionLine || '').trim();
    const workstation = String(t.workstation || '').trim();
    const used = Number(t.usedQuantity) || 0;
    const planned = Number(t.plannedQuantity) || 0;
    const remaining = Number(t.remainingQuantity) || 0;
    const wastes = Number(t.wastes) || 0;

    if (wastes > 0) {
      stageWasteTasks.push({
        ...(t.id ? { id: String(t.id) } : {}),
        date: refDate,
        start: String(t.start || ''),
        finish: String(t.finish || ''),
        name: String(t.name || '').trim(),
        division,
        productionLine,
        workstation,
        orderNumber: String(t.orderNumber || '').trim(),
        productNumber: String(t.productNumber || '').trim(),
        productName: String(t.productName || '').trim(),
        globalTypeOfMaterial: String(t.globalTypeOfMaterial || '').trim(),
        operationLevel: String(t.operationLevel || '').trim(),
        plannedQuantity: roundMesQty(planned),
        usedQuantity: roundMesQty(used),
        wastes: roundMesQty(wastes),
        remainingQuantity: roundMesQty(remaining),
        state: String(t.state || '').trim(),
        unit: String(t.unit || '').trim(),
      });
    }

    const bKey = `${refDate}|${division.toLowerCase()}|${productionLine.toLowerCase()}|${workstation.toLowerCase()}`;
    let cur = bucketMap.get(bKey);
    if (!cur) {
      cur = {
        date: refDate,
        division,
        productionLine,
        workstation,
        usedQuantity: 0,
        factoryUsedQuantity: 0,
        factoryTaskCount: 0,
        plannedQuantity: 0,
        remainingQuantity: 0,
        wastes: 0,
        taskCount: 0,
      };
      bucketMap.set(bKey, cur);
    }
    cur.plannedQuantity += planned;
    cur.remainingQuantity += remaining;
    if (isFinishedMesTaskState(t.state)) {
      cur.wastes += wastes;
      cur.taskCount += 1;
    }

    const outputEntry = { task: t, bucketKey: bKey };
    const orderKey = getMesOutputOrderKey(t);
    if (!orderKey) {
      if (isFinalProductTask(t) && isFinishedMesTaskState(t.state)) factoryOutputWithoutOrder.push(outputEntry);
      if (division && isFinishedMesTaskState(t.state)) divisionOutputWithoutOrder.push(outputEntry);
    } else {
      if (isFinalProductTask(t)) {
        const currentFactoryOutput = factoryOutputByOrder.get(orderKey);
        if (!currentFactoryOutput || isPreferredOutputTask(t, currentFactoryOutput.task)) {
          factoryOutputByOrder.set(orderKey, outputEntry);
        }
      }
      if (division && isFinishedMesTaskState(t.state)) {
        const divisionOrderKey = `${division.toLowerCase()}|${orderKey}`;
        const currentDivisionOutput = divisionOutputByOrder.get(divisionOrderKey);
        if (!currentDivisionOutput || isPreferredOutputTask(t, currentDivisionOutput.task)) {
          divisionOutputByOrder.set(divisionOrderKey, outputEntry);
        }
      }
    }

    if (division) {
      const voteWeight = used > 0 ? used : remaining > 0 ? remaining : planned || 1;
      const orderKey = String(t.orderNumber || '').toUpperCase().replace(/\s+/g, '');
      if (orderKey) addVote(orderVotes, orderKey, division, voteWeight);

      const rawProd = String(t.productNumber || '');
      if (rawProd) {
        let pKeys = productKeysCache.get(rawProd);
        if (!pKeys) {
          pKeys = normalizeServerProductKeys(rawProd);
          if (productKeysCache.size > 15000) productKeysCache.clear();
          productKeysCache.set(rawProd, pKeys);
        }
        for (const pk of pKeys) addVote(productVotes, pk, division, voteWeight);
      }
    }
  }

  for (const entry of [...divisionOutputByOrder.values(), ...divisionOutputWithoutOrder]) {
    const bucket = bucketMap.get(entry.bucketKey);
    if (bucket) bucket.usedQuantity += Math.max(0, Number(entry.task.usedQuantity) || 0);
  }
  for (const entry of [...factoryOutputByOrder.values(), ...factoryOutputWithoutOrder]) {
    if (isExcludedMesTaskState(entry.task.state) || !isFinishedMesTaskState(entry.task.state)) continue;
    const bucket = bucketMap.get(entry.bucketKey);
    if (bucket) {
      bucket.factoryUsedQuantity += Math.max(0, Number(entry.task.usedQuantity) || 0);
      bucket.factoryTaskCount += 1;
    }
  }

  const pickWinners = (store) => {
    const out = {};
    for (const [k, votes] of store.entries()) {
      let bestDiv = '';
      let bestScore = -1;
      for (const [div, score] of votes.entries()) {
        if (score > bestScore) {
          bestScore = score;
          bestDiv = div;
        }
      }
      if (bestDiv) out[k] = bestDiv;
    }
    return out;
  };

  const dailyRollups = Array.from(bucketMap.values()).map((b) => ({
    ...b,
    usedQuantity: roundMesQty(b.usedQuantity),
    factoryUsedQuantity: roundMesQty(b.factoryUsedQuantity),
    factoryTaskCount: b.factoryTaskCount,
    plannedQuantity: roundMesQty(b.plannedQuantity),
    remainingQuantity: roundMesQty(b.remainingQuantity),
    wastes: roundMesQty(b.wastes),
  }));

  stageWasteTasks.sort((a, b) => {
    const dateDiff = (b.date || b.start || b.finish || '').localeCompare(
      a.date || a.start || a.finish || ''
    );
    if (dateDiff !== 0) return dateDiff;
    return b.wastes - a.wastes || a.productNumber.localeCompare(b.productNumber);
  });

  return {
    dailyRollups,
    stageWasteTasks,
    lookupMaps: {
      orderToDivision: pickWinners(orderVotes),
      productToDivision: pickWinners(productVotes),
    },
  };
}

export function attachDivisionsToScrapItems(rawItems, tasks = [], lookupMaps = null) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return [];
  const exactVotes = new Map();
  for (const t of tasks || []) {
    if (!t || isExcludedMesTaskState(t.state)) continue;
    const division = String(t.division || '').trim();
    if (!division) continue;
    const exactProd = String(t.productNumber || '')
      .toUpperCase()
      .replace(/\s+/g, ' ')
      .trim();
    if (!exactProd) continue;
    let votes = exactVotes.get(exactProd);
    if (!votes) {
      votes = new Map();
      exactVotes.set(exactProd, votes);
    }
    const used = Number(t.usedQuantity) || 0;
    const rem = Number(t.remainingQuantity) || 0;
    const planned = Number(t.plannedQuantity) || 0;
    const weight = used > 0 ? used : rem > 0 ? rem : planned || 1;
    votes.set(division, (votes.get(division) || 0) + Math.max(1, weight));
  }

  const exactWinners = new Map();
  for (const [k, votes] of exactVotes.entries()) {
    let bestDiv = '';
    let bestScore = -1;
    for (const [div, score] of votes.entries()) {
      if (score > bestScore) {
        bestScore = score;
        bestDiv = div;
      }
    }
    if (bestDiv) exactWinners.set(k, bestDiv);
  }

  const fallbackMap = lookupMaps?.productToDivision || {};
  return rawItems.map((item) => {
    const cleanProd = String(item?.productNumber || '')
      .toUpperCase()
      .replace(/\s+/g, ' ')
      .trim();
    let division = cleanProd ? exactWinners.get(cleanProd) || '' : '';
    if (!division && cleanProd) {
      for (const pk of normalizeServerProductKeys(cleanProd)) {
        if (fallbackMap[pk]) {
          division = fallbackMap[pk];
          break;
        }
      }
    }
    if (!division && item?.division) {
      division = String(item.division).trim();
    }
    return {
      date: String(item?.date || ''),
      productNumber: String(item?.productNumber || '').trim(),
      materialCategory: item?.materialCategory === 'intermediate' ? 'intermediate' : 'final',
      division,
      quantity: roundMesQty(Number(item?.quantity) || 0),
    };
  });
}

function stripQuotes(v) {
  const s = String(v ?? '').trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function firstEnv(env, keys, raw = false) {
  for (const k of keys) {
    const val = env?.[k];
    if (val !== undefined && String(val).trim() !== '') {
      return raw ? String(val) : stripQuotes(val);
    }
  }
  return '';
}

function stripDiacritics(input) {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

export function parseFlexibleNumber(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (val === null || val === undefined) return 0;
  let s = String(val).trim();
  if (!s) return 0;
  // Loại bỏ đơn vị phía sau (kể cả tiếng Việt như cái/chiếc/bộ hoặc pcs/kg/%) và mọi khoảng trắng phân cách nghìn
  s = s.replace(/\s+[^\d.,+-]+$/, '').replace(/[\s\u00A0\u202F]+/g, '');
  // Nếu vẫn còn ký tự chữ không phải số ở đầu/cuối, tách phần số đầu tiên
  const numToken = s.match(/^-?\d+(?:[.,]\d+)*/);
  if (numToken) s = numToken[0];
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma > -1 && lastDot > -1) {
    if (lastComma > lastDot) {
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
  } else if (lastComma > -1) {
    const parts = s.split(',');
    const isThousands =
      parts.length > 1 &&
      parts.slice(1).every((p) => /^\d{3}$/.test(p)) &&
      /^-?\d{1,3}$/.test(parts[0]);
    if (isThousands) {
      s = s.replace(/,/g, '');
    } else {
      s = s.replace(',', '.');
    }
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

export function normalizeMesDate(val) {
  if (val === null || val === undefined || val === '') return '';
  if (typeof val === 'number' && val > 25000 && val < 90000) {
    const utcMs = Math.round((val - 25569) * 86400 * 1000);
    const d = new Date(utcMs);
    if (!Number.isNaN(d.getTime())) {
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    }
  }
  const s = String(val).trim();
  const ymd = s.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/);
  if (ymd) return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
  const dmy = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/);
  if (dmy) {
    const year = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    return `${year}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  }
  return '';
}

function normalizeHeaderKey(raw) {
  return stripDiacritics(raw).replace(/[^a-z0-9]/g, '');
}

const MES_COL_ALIASES = {
  remainingQuantity: [
    'remainingquantity',
    'remainningquantity',
    'remainingqty',
    'remainqty',
    'remaining',
    'quantityremaining',
    'qtyremaining',
    'leftquantity',
    'quantityleft',
    'openquantity',
    'quantitytoproduce',
    'toproduce',
    'missingquantity',
    'slconlai',
    'soluongconlai',
    'conlai',
  ],
  plannedQuantity: ['plannedquantity', 'plannedqty', 'orderquantity', 'slkehoach', 'soluongkehoach', 'planned'],
  usedQuantity: [
    'usedquantity',
    'quantityused',
    'usedqty',
    'qtyused',
    'used',
    'donequantity',
    'quantitydone',
    'doneqty',
    'done',
    'producedquantity',
    'quantityproduced',
    'producedqty',
    'produced',
    'completedquantity',
    'actualquantity',
    'realizedquantity',
    'registeredquantity',
    'executedquantity',
    'finishedquantity',
    'outputquantity',
    'effectivequantity',
    'goodquantity',
    'okquantity',
    'sldasudung',
    'soluongdasudung',
    'slhoanthanh',
    'soluonghoanthanh',
    'sldasanxuat',
    'soluongdasanxuat',
  ],
  wastes: ['wastesquantity', 'wastequantity', 'wastesqty', 'wasteqty', 'ngquantity', 'ngqty', 'ng', 'soluongng', 'slng', 'scrapquantity', 'wastes', 'waste', 'phepham', 'scrap'],
  start: ['start', 'startdate', 'starttime', 'ngaybatdau', 'batdau'],
  finish: ['finish', 'finishdate', 'finishtime', 'enddate', 'ngayketthuc', 'ketthuc'],
  name: ['name', 'taskname', 'operationname', 'operationcomponentname', 'tencongdoan', 'congdoan'],
  division: ['division', 'divisionname', 'divisionnumber', 'workstationdivision', 'department', 'bophan', 'phanxuong', 'xuong'],
  workstation: ['workstation', 'workstationnumber', 'workstationname', 'machine', 'may', 'thietbi'],
  productionLine: ['productionline', 'productionlinenumber', 'productionlinename', 'line', 'daychuyen'],
  orderNumber: ['ordernumber', 'orderno', 'lenhsx', 'malenh'],
  productNumber: ['orderproductnumber', 'productnumber', 'itemcode', 'masanpham', 'masp', 'number'],
  operationLevel: ['technologyoperationcomponentnodenumber', 'operationlevel', 'level', 'nodenumber'],
  globalTypeOfMaterial: [
    'productglobaltypeofmaterial',
    'globtypeofmat',
    'globaltypeofmat',
    'globtypeofmaterial',
    'globaltypeofmaterial',
    'globaltypeofmaterialname',
  ],
  productName: ['orderproductname', 'productname', 'itemname', 'tensanpham', 'tensp'],
  resourceNumber: ['resourcenumber', 'number', 'docnumber', 'sochungtu'],
  batch: ['batch', 'batchnumber', 'lot', 'lotnumber', 'mame'],
  addQuantity: ['quantityinadditionalunit', 'additionalquantity', 'addquantity', 'addqty'],
  addUnit: ['givenunit', 'additionalunit', 'addunit'],
  receivedBy: ['username', 'receivedby', 'user', 'createdby', 'nguoinhan'],
  quantity: ['qty', 'quantity', 'resourcequantity', 'basequantity'],
  // Qcadoo's material resources grid calls this field `locationNumber`.
  warehouseNumber: ['warehousenumber', 'locationnumber', 'warehousecode', 'warehouse', 'whs', 'whscode'],
  locationName: ['name', 'locationname', 'warehousename', 'tenkho'],
  // The resources grid stores its resource date as `time`.
  date: ['date', 'time', 'resourcedate', 'entrydate', 'creationdate', 'ngay'],
  state: ['state', 'status', 'trangthai'],
  unit: ['prunit', 'productunit', 'unit', 'uom', 'dvt'],
};

function isMesQuantityHeader(value) {
  const key = normalizeHeaderKey(value);
  if (!key) return false;
  if (key.includes('remaining') || key.includes('remainning')) return true;
  if (key === 'used') return true;
  return ['usedquantity', 'quantityused', 'usedqty', 'qtyused'].some((alias) => key.includes(alias));
}

function findFieldValue(obj, canonicalKey) {
  if (!obj || typeof obj !== 'object') return undefined;
  const aliases = MES_COL_ALIASES[canonicalKey] || [];
  const visited = new Set();
  const unwrap = (value) => {
    let current = value;
    for (let depth = 0; depth < 3 && current && typeof current === 'object' && !Array.isArray(current); depth += 1) {
      const valueKey = ['value', 'fieldValue', 'displayValue', 'formattedValue', 'text'].find((key) => key in current);
      if (!valueKey) break;
      current = current[valueKey];
    }
    return current;
  };
  const find = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 4 || visited.has(node)) return undefined;
    visited.add(node);
    const entries = Object.entries(node);
    for (const alias of aliases) {
      for (const [key, value] of entries) {
        if (normalizeHeaderKey(key) === alias) return unwrap(value);
      }
    }
    if (canonicalKey === 'remainingQuantity') {
      for (const [key, value] of entries) {
        const normalizedKey = normalizeHeaderKey(key);
        if (normalizedKey.includes('remaining') || normalizedKey.includes('remainning')) return unwrap(value);
      }
    }
    if (canonicalKey === 'usedQuantity') {
      for (const [key, value] of entries) {
        const normalizedKey = normalizeHeaderKey(key);
        if (normalizedKey.includes('usedquantity') || normalizedKey.includes('usedqty') || normalizedKey === 'used') {
          return unwrap(value);
        }
      }
    }
    for (const key of ['values', 'fields', 'entity', 'data', 'content', 'row']) {
      if (node[key] && typeof node[key] === 'object') {
        const nested = find(node[key], depth + 1);
        if (nested !== undefined) return nested;
      }
    }
    return undefined;
  };
  return find(obj);
}

function maskNumericPattern(raw) {
  if (raw === undefined || raw === null) return '';
  return String(raw)
    .trim()
    .slice(0, 24)
    .replace(/\d/g, '9')
    .replace(/[A-Za-zÀ-ỹ]/g, 'a');
}

export function normalizeMesTasks(rawList) {
  const tasks = [];
  let totalRemainingQuantity = 0;
  let totalPlannedQuantity = 0;
  let totalWastes = 0;
  let nonZeroRemainingCount = 0;
  let emptyRemainingCount = 0;
  let nonZeroPlannedCount = 0;
  let nonZeroUsedCount = 0;
  let nonZeroWastesCount = 0;
  let rejectedTaskCount = 0;
  let excludedUsedQuantity = 0;
  const stateCounts = {};
  const sampleRemShapes = [];
  const samplePlannedShapes = [];
  const sampleHeaders =
    Array.isArray(rawList) && rawList[0] && typeof rawList[0] === 'object'
      ? Object.keys(rawList[0]).slice(0, 30)
      : [];
  const sampleNestedFields =
    Array.isArray(rawList) && rawList[0] && typeof rawList[0] === 'object' && rawList[0].fields && typeof rawList[0].fields === 'object'
      ? Object.keys(rawList[0].fields).slice(0, 40)
      : [];
  const nonEmptyByHeader = {};
  for (const h of sampleHeaders) nonEmptyByHeader[h] = 0;
  const nonEmptyByFieldKey = {};
  const nonZeroNumericByFieldKey = {};
  for (const fk of sampleNestedFields) {
    nonEmptyByFieldKey[fk] = 0;
    nonZeroNumericByFieldKey[fk] = 0;
  }

  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    for (const h of sampleHeaders) {
      const v = raw[h];
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        nonEmptyByHeader[h] += 1;
      }
    }
    if (sampleNestedFields.length > 0 && raw.fields && typeof raw.fields === 'object') {
      for (const fk of sampleNestedFields) {
        const fv = raw.fields[fk];
        const unwrapped =
          fv && typeof fv === 'object' && !Array.isArray(fv)
            ? fv.value ?? fv.fieldValue ?? fv.displayValue ?? fv.formattedValue ?? fv.text
            : fv;
        if (unwrapped !== undefined && unwrapped !== null && String(unwrapped).trim() !== '') {
          nonEmptyByFieldKey[fk] += 1;
          const parsedNum = parseFlexibleNumber(unwrapped);
          if (parsedNum > 0) nonZeroNumericByFieldKey[fk] += 1;
        }
      }
    }

    const rawRem = findFieldValue(raw, 'remainingQuantity');
    const rawPlanned = findFieldValue(raw, 'plannedQuantity');
    const rawUsed = findFieldValue(raw, 'usedQuantity');
    const rawWastes = findFieldValue(raw, 'wastes');

    const hasExplicitRem = rawRem !== undefined && rawRem !== null && String(rawRem).trim() !== '';
    const hasExplicitPlanned =
      rawPlanned !== undefined && rawPlanned !== null && String(rawPlanned).trim() !== '';

    if (!hasExplicitRem) {
      emptyRemainingCount += 1;
    } else if (sampleRemShapes.length < 3) {
      const masked = maskNumericPattern(rawRem);
      if (masked && !sampleRemShapes.includes(masked)) sampleRemShapes.push(masked);
    }
    if (hasExplicitPlanned && samplePlannedShapes.length < 3) {
      const masked = maskNumericPattern(rawPlanned);
      if (masked && !samplePlannedShapes.includes(masked)) samplePlannedShapes.push(masked);
    }

    let remainingQuantity = parseFlexibleNumber(rawRem);
    const plannedQuantity = parseFlexibleNumber(rawPlanned);
    const usedQuantity = parseFlexibleNumber(rawUsed);
    const wastes = parseFlexibleNumber(rawWastes);

    if (!hasExplicitRem && hasExplicitPlanned) {
      remainingQuantity = Math.max(0, plannedQuantity - usedQuantity);
    }

    const orderNumber = String(findFieldValue(raw, 'orderNumber') ?? '').trim();
    const productNumber = String(findFieldValue(raw, 'productNumber') ?? '').trim();
    const name = String(findFieldValue(raw, 'name') ?? '').trim();
    const globalTypeOfMaterial = String(findFieldValue(raw, 'globalTypeOfMaterial') ?? '').trim();

    if (
      !orderNumber &&
      !productNumber &&
      !name &&
      remainingQuantity === 0 &&
      plannedQuantity === 0 &&
      usedQuantity === 0 &&
      wastes === 0
    ) {
      continue;
    }

    const state = String(findFieldValue(raw, 'state') ?? '').trim();
    const stateKey = state || '(empty)';
    stateCounts[stateKey] = (stateCounts[stateKey] || 0) + 1;
    const isRejected = isExcludedMesTaskState(state);

    if (isRejected) {
      rejectedTaskCount += 1;
      excludedUsedQuantity += usedQuantity;
    } else {
      if (remainingQuantity > 0) nonZeroRemainingCount += 1;
      if (plannedQuantity > 0) nonZeroPlannedCount += 1;
      if (usedQuantity > 0) nonZeroUsedCount += 1;
      if (isFinishedMesTaskState(state) && wastes > 0) nonZeroWastesCount += 1;

      totalRemainingQuantity += remainingQuantity;
      totalPlannedQuantity += plannedQuantity;
      if (isFinishedMesTaskState(state)) totalWastes += wastes;
    }

    const rawId =
      raw.id !== undefined && raw.id !== null && String(raw.id).trim() !== ''
        ? String(raw.id).trim()
        : '';

    tasks.push({
      ...(rawId ? { id: rawId } : {}),
      name,
      globalTypeOfMaterial,
      operationLevel: String(findFieldValue(raw, 'operationLevel') ?? '').trim(),
      start: normalizeMesDate(findFieldValue(raw, 'start')),
      finish: normalizeMesDate(findFieldValue(raw, 'finish')),
      division: String(findFieldValue(raw, 'division') ?? '').trim(),
      workstation: String(findFieldValue(raw, 'workstation') ?? '').trim(),
      productionLine: String(findFieldValue(raw, 'productionLine') ?? '').trim(),
      orderNumber,
      productNumber,
      productName: String(findFieldValue(raw, 'productName') ?? '').trim(),
      plannedQuantity,
      usedQuantity,
      wastes,
      remainingQuantity,
      state,
      unit: String(findFieldValue(raw, 'unit') ?? '').trim(),
    });
  }

  const roundedRemaining = roundMesQty(totalRemainingQuantity);
  const roundedPlanned = roundMesQty(totalPlannedQuantity);
  const roundedUsed = sumDistinctMesOutputQuantity(tasks);
  const roundedWastes = roundMesQty(totalWastes);
  const roundedExcludedUsed = roundMesQty(excludedUsedQuantity);

  return {
    tasks,
    taskCount: tasks.length,
    totalRemainingQuantity: roundedRemaining,
    totalPlannedQuantity: roundedPlanned,
    totalUsedQuantity: roundedUsed,
    totalWastes: roundedWastes,
    summaryDiagnostics: {
      rawRowCount: Array.isArray(rawList) ? rawList.length : 0,
      headers: sampleHeaders,
      fieldKeys: sampleNestedFields,
      nonEmptyByHeader,
      ...(sampleNestedFields.length > 0
        ? { nonEmptyByFieldKey, nonZeroNumericByFieldKey }
        : {}),
      nonZeroRemainingCount,
      emptyRemainingCount,
      nonZeroPlannedCount,
      nonZeroUsedCount,
      globalTypeOfMaterialCount: tasks.filter((task) => String(task.globalTypeOfMaterial || '').trim()).length,
      operationLevelCount: tasks.filter((task) => String(task.operationLevel || '').trim()).length,
      finalProductTaskCount: tasks.filter(isFinalProductTask).length,
      distinctFinalProductOrderCount: getDistinctMesOutputTasks(tasks).length,
      nonZeroWastesCount,
      rejectedTaskCount,
      excludedUsedQuantity: roundedExcludedUsed,
      totalPlannedQuantity: roundedPlanned,
      totalUsedQuantity: roundedUsed,
      totalWastes: roundedWastes,
      sampleRemShapes,
      samplePlannedShapes,
      stateCounts,
    },
  };
}

export function parseDelimitedText(rawText) {
  const text = String(rawText || '').replace(/^\uFEFF/, '');
  const lines = [];
  let cur = '';
  let inQuotes = false;

  const sampleLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(0, 6);
  const headerLikeLine =
    sampleLines.find((l) => {
      const k = normalizeHeaderKey(l);
      return (
        isMesQuantityHeader(l) ||
        k.includes('ordernumber') ||
        k.includes('plannedquantity')
      );
    }) ||
    sampleLines.sort(
      (a, b) =>
        ((b.match(/[\t;,]/g) || []).length) - ((a.match(/[\t;,]/g) || []).length)
    )[0] ||
    '';
  const tabCount = (headerLikeLine.match(/\t/g) || []).length;
  const semiCount = (headerLikeLine.match(/;/g) || []).length;
  const commaCount = (headerLikeLine.match(/,/g) || []).length;
  const delimiter =
    tabCount >= semiCount && tabCount >= commaCount && tabCount > 0
      ? '\t'
      : semiCount > commaCount
        ? ';'
        : ',';

  let row = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        const nextCh = text[i + 1];
        if (nextCh === '"') {
          cur += '"';
          i += 1;
        } else if (
          nextCh === undefined ||
          nextCh === delimiter ||
          nextCh === '\r' ||
          nextCh === '\n'
        ) {
          inQuotes = false;
        } else {
          // Dấu " nằm giữa chuỗi sản phẩm (VD: ống 2") không kết thúc ô
          cur += '"';
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"' && cur.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cur);
      cur = '';
    } else if (ch === '\r') {
      // skip
    } else if (ch === '\n') {
      row.push(cur);
      if (row.some((cell) => cell.trim() !== '')) lines.push(row);
      row = [];
      cur = '';
    } else {
      cur += ch;
    }
  }
  row.push(cur);
  if (row.some((cell) => cell.trim() !== '')) lines.push(row);

  if (lines.length < 2) return [];

  let headerIdx = -1;
  for (let r = 0; r < Math.min(8, lines.length); r += 1) {
    const joined = lines[r].map(normalizeHeaderKey).join('|');
    if (
      lines[r].some(isMesQuantityHeader) ||
      joined.includes('ordernumber') ||
      joined.includes('plannedquantity')
    ) {
      headerIdx = r;
      break;
    }
  }
  if (headerIdx < 0) {
    for (let r = 0; r < Math.min(8, lines.length); r += 1) {
      if (lines[r].length < 4) continue;
      const joined = lines[r].map(normalizeHeaderKey).join('|');
      if (
        (joined.includes('name') || joined.includes('ten') || joined.includes('tacvu')) &&
        (joined.includes('quantity') ||
          joined.includes('soluong') ||
          joined.includes('state') ||
          joined.includes('trangthai') ||
          joined.includes('order') ||
          joined.includes('lenh'))
      ) {
        headerIdx = r;
        break;
      }
    }
  }
  if (headerIdx < 0) return [];

  const headers = lines[headerIdx].map((h, idx) => h.trim() || `Col_${idx + 1}`);
  const objects = [];
  for (let r = headerIdx + 1; r < lines.length; r += 1) {
    const cells = lines[r];
    const obj = {};
    for (let c = 0; c < headers.length; c += 1) {
      obj[headers[c]] = cells[c] ?? '';
    }
    objects.push(obj);
  }
  return objects;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function stripHtmlTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractHtmlDiagnosticSummary(html, maxLength = 400) {
  const src = String(html || '');
  const body = src.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] || src;
  const visibleText = body
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(table|form)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--([\s\S]*?)-->/g, ' ');
  return stripHtmlTags(visibleText).slice(0, maxLength);
}

/** Parse bảng HTML có cột Used quantity hoặc Remaining quantity (bảng đơn và jqGrid tách header/body) */
export function parseHtmlTableWithRemaining(html) {
  const tables = String(html || '').match(/<table\b[^>]*>[\s\S]*?<\/table>/gi) || [];

  // 1) Bảng đơn: header có cột Used quantity hoặc Remaining quantity.
  for (const tbl of tables) {
    const trMatches = tbl.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
    if (trMatches.length < 2) continue;

    let headerIdx = -1;
    let headers = [];
    for (let r = 0; r < Math.min(5, trMatches.length); r += 1) {
      const cells = trMatches[r].match(/<(?:th|td)\b[^>]*>[\s\S]*?<\/(?:th|td)>/gi) || [];
      const texts = cells.map(stripHtmlTags);
      if (texts.some(isMesQuantityHeader)) {
        headerIdx = r;
        headers = texts.map((t, idx) => t || `Col_${idx + 1}`);
        break;
      }
    }
    if (headerIdx < 0) continue;

    const objects = [];
    for (let r = headerIdx + 1; r < trMatches.length; r += 1) {
      const cells = trMatches[r].match(/<td\b[^>]*>[\s\S]*?<\/td>/gi) || [];
      if (cells.length === 0) continue;
      const texts = cells.map(stripHtmlTags);
      const obj = {};
      for (let c = 0; c < headers.length; c += 1) {
        obj[headers[c]] = texts[c] ?? '';
      }
      objects.push(obj);
    }
    if (objects.length > 0) return objects;
  }

  // 2) jqGrid / Qcadoo tách bảng header và bảng body.
  for (let t = 0; t < tables.length - 1; t += 1) {
    const trMatches = tables[t].match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
    let headers = null;
    for (const tr of trMatches.slice(0, 4)) {
      const cells = tr.match(/<(?:th|td)\b[^>]*>[\s\S]*?<\/(?:th|td)>/gi) || [];
      const texts = cells.map(stripHtmlTags);
      if (texts.some(isMesQuantityHeader)) {
        headers = texts.map((txt, idx) => txt || `Col_${idx + 1}`);
        break;
      }
    }
    if (!headers) continue;

    for (let b = t + 1; b < Math.min(tables.length, t + 4); b += 1) {
      const bodyRows = tables[b].match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
      const objects = [];
      for (const tr of bodyRows) {
        const cells = tr.match(/<td\b[^>]*>[\s\S]*?<\/td>/gi) || [];
        if (cells.length < Math.min(4, headers.length)) continue;
        const texts = cells.map(stripHtmlTags);
        const obj = {};
        for (let c = 0; c < headers.length; c += 1) {
          obj[headers[c]] = texts[c] ?? '';
        }
        objects.push(obj);
      }
      if (objects.length > 0) return objects;
    }
  }

  return [];
}

/** Trích xuất gợi ý URL / nút CSV / cấu trúc kỹ thuật từ HTML Qcadoo (100% không lưu dữ liệu nghiệp vụ) */
export function inspectQcadooHtmlStructure(html, pageUrl) {
  const src = String(html || '');
  const origin = (() => {
    try {
      return new URL(pageUrl).origin;
    } catch {
      return '';
    }
  })();

  const tables = src.match(/<table\b[^>]*>/gi) || [];
  const formActions = [];
  const formRegex = /<form\b[^>]*\baction=["']([^"']+)["']/gi;
  let fm;
  while ((fm = formRegex.exec(src)) !== null) {
    const act = decodeHtmlEntities(fm[1]).split('?')[0];
    if (act && !formActions.includes(act)) formActions.push(act);
  }

  // Tìm các đường dẫn kỹ thuật trong HTML / script có liên quan csv, grid, export, rest, operationalTask, page, component
  const rawCandidateUrls = [];
  const urlPatterns = [
    /(?:href|src|action|data-url|url)\s*[:=]\s*["']([^"'<>\s]{3,240})["']/gi,
    /["'](\/[a-zA-Z0-9_./-]{3,160}(?:\?[a-zA-Z0-9_=&%-]{1,120})?)["']/g,
  ];
  const interestingRe = /(csv|export|grid|record|rest|operationaltask|perform|action|component|view|data|list)/i;
  const ignoreAssetRe = /\.(?:js|css|png|jpg|jpeg|gif|ico|svg|woff2?|ttf|eot)(?:$|\?)/i;

  for (const re of urlPatterns) {
    let m;
    while ((m = re.exec(src)) !== null) {
      const u = decodeHtmlEntities(m[1]).trim();
      if (!u || u.startsWith('#') || u.startsWith('javascript:')) continue;
      if (ignoreAssetRe.test(u)) continue;
      if (!interestingRe.test(u)) continue;
      if (!rawCandidateUrls.includes(u)) rawCandidateUrls.push(u);
      if (rawCandidateUrls.length >= 40) break;
    }
  }

  // Chuẩn hóa danh sách URL an toàn (chỉ đường dẫn + tên tham số, ẩn giá trị tham số nếu có)
  const sanitizedScriptUrls = [];
  const probeUrls = [];
  const pushProbe = (u) => {
    if (!u || !origin) return;
    try {
      const full = new URL(u, pageUrl);
      if (full.origin !== origin) return;
      if (full.pathname === new URL(pageUrl).pathname && !full.search) return;
      const fullStr = full.toString();
      if (!probeUrls.includes(fullStr)) probeUrls.push(fullStr);
    } catch {
      // ignore invalid
    }
  };

  for (const u of rawCandidateUrls) {
    try {
      const parsed = new URL(u, pageUrl);
      const qKeys = Array.from(parsed.searchParams.keys());
      const safeSig = qKeys.length > 0 ? `${parsed.pathname}?[${qKeys.join(',')}]` : parsed.pathname;
      if (!sanitizedScriptUrls.includes(safeSig)) sanitizedScriptUrls.push(safeSig);
      if (/(rest|grid.*json|grid.*data|operationaltask)/i.test(u) && !/(csv|export)/i.test(u)) {
        pushProbe(u);
      }
    } catch {
      // ignore
    }
  }

  // Thêm một số đường dẫn REST chỉ đọc có thể cung cấp dữ liệu lưới.
  try {
    const pu = new URL(pageUrl);
    pushProbe('/v3/api-docs');
    pushProbe('/v2/api-docs');
    pushProbe('/api-docs');
    pushProbe('/swagger.json');
    pushProbe('/openapi.json');
    pushProbe('/swagger-ui.html');
    const pageMatch = pu.pathname.match(/^\/page\/([^/]+)\/([^/.]+)\.html$/i);
    if (pageMatch) {
      const [, plugin, viewName] = pageMatch;
      pushProbe(`/integration/rest/${viewName}.html`);
      pushProbe(`/rest/${plugin}/${viewName}`);
      pushProbe(`/rest/${plugin}/operationalTasks`);
    }
    pushProbe('/rest/operationalTasks');
    pushProbe('/rest/v1/operationalTasks');
  } catch {
    // ignore
  }

  // Trích tên hàm/thuộc tính quanh nút CSV trong HTML (chỉ lấy ký tự ASCII kỹ thuật, không lấy dữ liệu tiếng Việt/tên SP)
  const csvHints = [];
  const csvRe = /[^\n]{0,80}\b(?:csv|exportToCsv|saveAsCsv|grid\.export)\b[^\n]{0,120}/gi;
  let cm;
  while ((cm = csvRe.exec(src)) !== null && csvHints.length < 5) {
    const snippet = cm[0]
      .replace(/[^\x20-\x7E]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180);
    if (snippet && !csvHints.includes(snippet)) csvHints.push(snippet);
  }

  // Phát hiện các thẻ có id/class của grid Qcadoo (VD: window_mainTab_grid, componentName...)
  const componentHints = [];
  const compRe = /\b(?:componentName|gridId|id)\s*[:=]\s*["']([a-zA-Z0-9_.-]*(?:grid|csv|task|export|table|ribbon)[a-zA-Z0-9_.-]*)["']/gi;
  let k;
  while ((k = compRe.exec(src)) !== null && componentHints.length < 15) {
    if (!componentHints.includes(k[1])) componentHints.push(k[1]);
  }

  // Give API documentation and operational task endpoints priority over
  // incidental URLs found in the page scripts, so the diagnostic probe cap
  // cannot hide the only useful contract information.
  const probeRank = (url) => {
    let pathname = '';
    try { pathname = new URL(url).pathname.toLowerCase(); } catch { pathname = String(url).toLowerCase(); }
    if (/\/(?:v[23]\/api-docs|api-docs|swagger\.json|openapi\.json)$/.test(pathname)) return 0;
    if (/\/rest\/(?:v\d+\/)?operationaltasks\/?$/.test(pathname)) return 1;
    if (/\/integration\/rest\/operationaltaskslist\.html$/.test(pathname)) return 2;
    if (/\/swagger-ui(?:\/index\.html|\.html)?$/.test(pathname)) return 3;
    if (/\/(?:rest|integration\/rest)\//.test(pathname) && /operationaltask|grid.*(?:json|data)/.test(pathname)) return 4;
    return 5;
  };
  const prioritizedProbeUrls = [...probeUrls].sort((a, b) => probeRank(a) - probeRank(b));

  return {
    htmlLength: src.length,
    tableCount: tables.length,
    formActions: formActions.slice(0, 10),
    scriptActionUrls: sanitizedScriptUrls.slice(0, 20),
    csvHints,
    componentHints,
    probeUrls: prioritizedProbeUrls.slice(0, 12),
  };
}

function decodeResponseBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return '';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1];
      swapped[i - 1] = buf[i];
    }
    return swapped.toString('utf16le');
  }
  return buf.toString('utf8');
}

const QCADOO_SERVER_ONLY_KEYS = new Set(['updateState', 'messages', 'redirect', 'errors', 'errorMessages']);

/** Làm sạch các trường chỉ-phía-server (updateState, messages...) khi gửi lại client state của window */
function sanitizeQcadooComponentTree(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(sanitizeQcadooComponentTree);
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (QCADOO_SERVER_ONLY_KEYS.has(k)) continue;
    if (k === 'components' && v && typeof v === 'object' && !Array.isArray(v)) {
      const childMap = {};
      for (const [ck, cv] of Object.entries(v)) {
        childMap[ck] = sanitizeQcadooComponentTree(cv);
      }
      out.components = childMap;
    } else {
      out[k] = v;
    }
  }
  return out;
}

function sanitizeQcadooComponentState(componentState) {
  if (!componentState || typeof componentState !== 'object' || Array.isArray(componentState)) {
    return componentState;
  }
  const out = {};
  for (const [k, v] of Object.entries(componentState)) {
    if (QCADOO_SERVER_ONLY_KEYS.has(k)) continue;
    out[k] = sanitizeQcadooComponentTree(v);
  }
  return out;
}
/** Tìm JSON object cân bằng ngoặc {} bắt đầu tại vị trí startIdx */
function extractBalancedJsonObject(src, startIdx) {
  if (startIdx < 0 || src[startIdx] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return src.slice(startIdx, i + 1);
      }
    }
  }
  return null;
}

/**
 * Trích xuất trạng thái component phẳng chuẩn Qcadoo và cấu hình grid nhúng trong HTML view.
 */
export function extractQcadooGridConfig(html, pageUrl) {
  const src = String(html || '');
  let pagePostUrl = '';
  let viewName = 'operationalTasksList';

  try {
    const pu = new URL(pageUrl);
    const m = pu.pathname.match(/^\/page\/([^/]+)\/([^/.]+)\.html$/i);
    if (m) {
      viewName = m[2];
      pagePostUrl = `${pu.origin}/page/${m[1]}/${m[2]}.html`;
    }
  } catch {
    return null;
  }
  if (!pagePostUrl) return null;

  // 1) Thu thập các tham chiếu component Qcadoo thực sự (lọc bỏ DOM wrapper ID như _grid, _gridHeader, _gridFooter)
  const domOnlySuffixRe = /_(?:grid|gridHeader|gridFooter|body|header|footer|pager|wrapper|container)$/i;
  const viewComponent = `window.mainTab.${viewName}`;
  const componentRefs = new Set(['window', 'window.mainTab', viewComponent]);
  const refRegex = /["'](window(?:\.[a-zA-Z0-9_]+)+)["']/g;
  let rm;
  while ((rm = refRegex.exec(src)) !== null) {
    const ref = rm[1];
    if (!ref || ref.length > 120) continue;
    const normalizedRef = ref.replace(domOnlySuffixRe, '');
    if (normalizedRef && !domOnlySuffixRe.test(normalizedRef)) {
      componentRefs.add(normalizedRef);
    }
  }

  // Trên Qcadoo (VD: window.mainTab.operationalTasksList), bản thân viewComponent chính là GridComponent.
  const gridComponent = viewComponent;

  // 2) Chỉ lấy JSON `components` nhúng sẵn nếu thực sự có cấu trúc cây window/mainTab hợp lệ (tránh nhầm JSON nút ribbon)
  let extractedFullComponents = null;
  const searchAnchors = [/"components"\s*:\s*\{/g, /"window"\s*:\s*\{\s*"enabled"\s*:/g];
  for (const re of searchAnchors) {
    let m;
    while ((m = re.exec(src)) !== null) {
      const bracePos = src.indexOf('{', m.index);
      const rawJson = extractBalancedJsonObject(src, bracePos);
      if (!rawJson || rawJson.length < 40 || !rawJson.includes(viewName)) continue;
      try {
        const parsed = JSON.parse(rawJson);
        if (parsed && typeof parsed === 'object') {
          if (parsed.window && typeof parsed.window === 'object' && parsed.window.components?.mainTab) {
            extractedFullComponents = parsed;
            break;
          }
          if (
            ('enabled' in parsed || 'visible' in parsed) &&
            parsed.components &&
            typeof parsed.components === 'object' &&
            parsed.components.mainTab
          ) {
            extractedFullComponents = { window: parsed };
            break;
          }
        }
      } catch {
        // ignore
      }
    }
    if (extractedFullComponents) break;
  }

  // Ghi lại đoạn preview ngắn của <script> khởi tạo Qcadoo (chỉ ASCII kỹ thuật, không chứa dữ liệu sản xuất)
  let scriptInitPreview = '';
  const inlineScripts = src.match(/<script\b[^>]*>([\s\S]*?)<\/script>/gi) || [];
  for (const sc of inlineScripts) {
    if (sc.includes(viewName) || sc.includes('QCD') || sc.includes('mainController')) {
      scriptInitPreview = sc
        .replace(/^<script\b[^>]*>|<\/script>$/gi, '')
        .replace(/[^\x20-\x7E]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 500);
      if (scriptInitPreview) break;
    }
  }

  // 3) Xây dựng các payload bootstrap sạch cho Qcadoo:
  //    - minimalWindowComponents: chỉ gửi gốc `window` để server tự khởi tạo các component con từ XML view
  //    - cleanNestedComponents: cây component lồng sạch (không chứa DOM ID giả *_grid/_gridHeader/_gridFooter và không gán value="")
  //    - flatComponents: bản đồ phẳng từng đã được Qcadoo 192.168.0.34:8080 chấp nhận ở sự kiện onLoad
  const minimalWindowComponents = {
    window: {
      enabled: true,
      visible: true,
      permanentlyDisabled: false,
    },
  };

  const flatComponents = {};
  for (const ref of componentRefs) {
    flatComponents[ref] = {
      enabled: true,
      visible: true,
      permanentlyDisabled: false,
      hasFocus: false,
      value: '',
    };
  }

  const cleanNestedComponents = {};
  for (const reference of componentRefs) {
    const parts = reference.split('.').filter(Boolean);
    let target = cleanNestedComponents;
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      const existing = target[part] && typeof target[part] === 'object' ? target[part] : {};
      const baseState = {
        enabled: true,
        visible: true,
        permanentlyDisabled: false,
        ...existing,
      };
      if (index === parts.length - 1) {
        target[part] = baseState;
        continue;
      }
      const children =
        baseState.components && typeof baseState.components === 'object'
          ? baseState.components
          : {};
      target[part] = { ...baseState, components: children };
      target = children;
    }
  }

  return {
    pagePostUrl,
    viewName,
    gridComponent,
    viewComponent,
    extractedFromHtml: Boolean(extractedFullComponents),
    scriptInitPreview,
    minimalWindowComponents,
    cleanNestedComponents,
    flatComponents,
    initialComponents: extractedFullComponents || cleanNestedComponents,
    extractedFullComponents,
    componentRefs: [...componentRefs],
  };
}

function colLettersToIndex(letters) {
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function extractZipEntries(buf) {
  const entries = new Map();
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('File XLSX không hợp lệ.');
  }
  const cdCount = buf.readUInt16LE(eocdOffset + 10);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);

  for (let n = 0; n < cdCount && cdOffset + 46 <= buf.length; n += 1) {
    if (buf.readUInt32LE(cdOffset) !== 0x02014b50) break;
    const compression = buf.readUInt16LE(cdOffset + 10);
    const compressedSize = buf.readUInt32LE(cdOffset + 20);
    const nameLen = buf.readUInt16LE(cdOffset + 28);
    const extraLen = buf.readUInt16LE(cdOffset + 30);
    const commentLen = buf.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = buf.readUInt32LE(cdOffset + 42);
    const name = buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8');
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (!name.startsWith('xl/worksheets/sheet') && name !== 'xl/sharedStrings.xml') continue;
    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressedData = buf.subarray(dataStart, dataStart + compressedSize);
    try {
      if (compression === 0) entries.set(name, compressedData.toString('utf8'));
      else if (compression === 8) entries.set(name, zlib.inflateRawSync(compressedData).toString('utf8'));
    } catch {
      // ignore
    }
  }
  return entries;
}

export function parseXlsxBuffer(buf) {
  const entries = extractZipEntries(buf);
  const sharedStrings = [];
  const ssXml = entries.get('xl/sharedStrings.xml');
  if (ssXml) {
    const siMatches = ssXml.match(/<si\b[^>]*>[\s\S]*?<\/si>/g) || [];
    for (const si of siMatches) {
      const tMatches = si.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
      sharedStrings.push(
        tMatches.map((t) => decodeHtmlEntities(t.replace(/^<t\b[^>]*>|<\/t>$/g, ''))).join('')
      );
    }
  }
  const sheetKey = entries.has('xl/worksheets/sheet1.xml')
    ? 'xl/worksheets/sheet1.xml'
    : Array.from(entries.keys())
        .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
        .sort()[0];
  if (!sheetKey) return [];

  const sheetXml = entries.get(sheetKey) || '';
  const rowMatches = sheetXml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) || [];
  const matrix = [];
  for (const rowXml of rowMatches) {
    const rowArr = [];
    const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
    let m;
    while ((m = cellRegex.exec(rowXml)) !== null) {
      const attrs = m[1] || '';
      const inner = m[2] || '';
      const refMatch = attrs.match(/\br="([A-Z]+)\d+"/i);
      const typeMatch = attrs.match(/\bt="([^"]+)"/i);
      const colIdx = refMatch ? colLettersToIndex(refMatch[1].toUpperCase()) : rowArr.length;
      const cellType = typeMatch ? typeMatch[1] : '';
      let value = '';
      if (cellType === 'inlineStr') {
        const tMatches = inner.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
        value = tMatches
          .map((t) => decodeHtmlEntities(t.replace(/^<t\b[^>]*>|<\/t>$/g, '')))
          .join('');
      } else {
        const vMatch = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        const rawV = vMatch ? decodeHtmlEntities(vMatch[1]) : '';
        if (cellType === 's') {
          const idx = Number.parseInt(rawV, 10);
          value = Number.isFinite(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : '';
        } else if (cellType === 'str' || cellType === 'e') {
          value = rawV;
        } else if (rawV !== '') {
          const n = Number(rawV);
          value = Number.isFinite(n) ? n : rawV;
        }
      }
      rowArr[colIdx] = value;
    }
    if (rowArr.some((cell) => cell !== undefined && String(cell).trim() !== '')) {
      matrix.push(rowArr);
    }
  }
  if (matrix.length < 2) return [];
  let headerIdx = -1;
  for (let r = 0; r < Math.min(8, matrix.length); r += 1) {
    const joined = matrix[r].map((c) => normalizeHeaderKey(c ?? '')).join('|');
    if (matrix[r].some(isMesQuantityHeader) || joined.includes('ordernumber')) {
      headerIdx = r;
      break;
    }
  }
  if (headerIdx < 0) return [];
  const headers = matrix[headerIdx].map((h, idx) => String(h ?? '').trim() || `Col_${idx + 1}`);
  const objects = [];
  for (let r = headerIdx + 1; r < matrix.length; r += 1) {
    const obj = {};
    for (let c = 0; c < headers.length; c += 1) obj[headers[c]] = matrix[r][c] ?? '';
    objects.push(obj);
  }
  return objects;
}

function normalizeQcadooComponentState(responseJson) {
  if (!responseJson || typeof responseJson !== 'object' || Array.isArray(responseJson)) return null;
  if (responseJson.components?.window && typeof responseJson.components.window === 'object') {
    return responseJson.components;
  }
  if (responseJson.window && typeof responseJson.window === 'object') {
    return responseJson;
  }
  if (responseJson.components && typeof responseJson.components === 'object' && !Array.isArray(responseJson.components)) {
    if (
      'enabled' in responseJson ||
      'visible' in responseJson ||
      'updateState' in responseJson ||
      'permanentlyDisabled' in responseJson ||
      responseJson.components.mainTab
    ) {
      return { window: responseJson };
    }
  }
  return null;
}

function mapQcadooContentEntities(content) {
  const rawEntities = Array.isArray(content?.entities)
    ? content.entities
    : Array.isArray(content?.rows)
      ? content.rows
      : [];
  const cols = Array.isArray(content?.columns)
    ? content.columns.map((c, idx) =>
        typeof c === 'string' ? c : String(c?.name || c?.field || c?.id || `Col_${idx + 1}`)
      )
    : [];
  if (cols.length === 0) return rawEntities;
  return rawEntities.map((item) => {
    if (Array.isArray(item)) {
      const obj = {};
      cols.forEach((col, idx) => {
        obj[col] = item[idx] ?? '';
      });
      return obj;
    }
    if (item && typeof item === 'object' && Array.isArray(item.cells)) {
      const obj = { ...item };
      cols.forEach((col, idx) => {
        obj[col] = item.cells[idx] ?? '';
      });
      return obj;
    }
    if (item && typeof item === 'object' && Array.isArray(item.values)) {
      const obj = { ...item };
      cols.forEach((col, idx) => {
        obj[col] = item.values[idx] ?? '';
      });
      return obj;
    }
    return item;
  });
}

function findQcadooGridInJson(json, preferredViewName = 'operationalTasksList') {
  if (!json || typeof json !== 'object') return null;

  let windowNode = null;
  if (json.components?.window && typeof json.components.window === 'object') {
    windowNode = json.components.window;
  } else if (json.window && typeof json.window === 'object') {
    windowNode = json.window;
  } else if (json.components && typeof json.components === 'object' && !Array.isArray(json.components)) {
    windowNode = json;
  }
  if (!windowNode) return null;

  const isGridContent = (content) =>
    Boolean(
      content &&
        typeof content === 'object' &&
        !Array.isArray(content) &&
        (Array.isArray(content.entities) ||
          'totalEntities' in content ||
          'firstEntity' in content ||
          'maxEntities' in content ||
          Array.isArray(content.rows))
    );

  const toResult = (content, componentPath) => ({
    componentPath,
    content,
    page: {
      entities: mapQcadooContentEntities(content),
      firstEntity: Number(content.firstEntity) || 0,
      maxEntities: Number(content.maxEntities) || 0,
      totalEntities: Number(content.totalEntities) || 0,
    },
  });

  const mainTab = windowNode.components?.mainTab;
  if (mainTab && typeof mainTab === 'object' && mainTab.components && typeof mainTab.components === 'object') {
    for (const key of [preferredViewName, 'operationalTasksList', `${preferredViewName}_grid`, 'grid']) {
      if (!key) continue;
      const comp = mainTab.components[key];
      if (comp && isGridContent(comp.content)) {
        return toResult(comp.content, `window.mainTab.${key}`);
      }
    }
  }

  const matches = [];
  const visited = new Set();
  const walk = (node, compPath, depth = 0) => {
    if (!node || typeof node !== 'object' || visited.has(node) || depth > 8) return;
    visited.add(node);
    if (isGridContent(node.content)) {
      matches.push(toResult(node.content, compPath));
    }
    if (node.components && typeof node.components === 'object' && !Array.isArray(node.components)) {
      for (const [childKey, childVal] of Object.entries(node.components)) {
        walk(childVal, compPath ? `${compPath}.${childKey}` : childKey, depth + 1);
      }
    }
  };
  walk(windowNode, 'window');

  if (matches.length === 0) return null;
  matches.sort((a, b) => {
    const score = (m) =>
      (m.page.entities.length > 0 ? 4 : 0) +
      (m.page.totalEntities > 0 ? 2 : 0) +
      (m.componentPath.includes(preferredViewName) ? 1 : 0);
    return score(b) - score(a);
  });
  return matches[0];
}

function extractQcadooOperationalTasksPage(json, preferredViewName = 'operationalTasksList') {
  return findQcadooGridInJson(json, preferredViewName)?.page || null;
}

function getQcadooOperationalTasksContent(componentState, componentPath = 'window.mainTab.operationalTasksList') {
  if (!componentState || typeof componentState !== 'object') return null;
  const parts = String(componentPath || '').split('.').filter(Boolean);
  if (parts.length > 0) {
    let cur = componentState[parts[0]];
    for (let i = 1; i < parts.length; i += 1) {
      if (!cur || typeof cur !== 'object') {
        cur = null;
        break;
      }
      cur = cur.components?.[parts[i]];
    }
    if (cur && typeof cur.content === 'object' && cur.content !== null) {
      return cur.content;
    }
  }
  return findQcadooGridInJson(componentState)?.content || null;
}

function extractArrayFromMesJson(json) {
  const qcadooPage = extractQcadooOperationalTasksPage(json);
  if (qcadooPage?.entities.length && normalizeMesTasks(qcadooPage.entities).taskCount > 0) {
    return qcadooPage.entities;
  }

  const preferredKeys = ['rows', 'records', 'items', 'entities', 'results', 'data', 'content', 'value'];
  const seen = new Set();
  const candidates = [];

  const rowsFromMatrix = (matrix) => {
    if (matrix.length < 2) return [];
    let headerIndex = -1;
    for (let rowIndex = 0; rowIndex < Math.min(8, matrix.length); rowIndex += 1) {
      if (matrix[rowIndex].some(isMesQuantityHeader)) {
        headerIndex = rowIndex;
        break;
      }
    }
    if (headerIndex < 0) return [];
    const headers = matrix[headerIndex].map((cell, index) => String(cell ?? '').trim() || `Col_${index + 1}`);
    return matrix.slice(headerIndex + 1).filter(Array.isArray).map((cells) => {
      const row = {};
      headers.forEach((header, index) => { row[header] = cells[index] ?? ''; });
      return row;
    });
  };

  const visit = (node, path = '$', depth = 0) => {
    if (!node || typeof node !== 'object' || seen.has(node) || depth > 9) return;
    seen.add(node);

    if (Array.isArray(node)) {
      if (node.length > 0 && node.some((item) => item && typeof item === 'object' && !Array.isArray(item))) {
        candidates.push({ rows: node, path });
      }
      if (node.length > 1 && node.every(Array.isArray)) {
        const matrixRows = rowsFromMatrix(node);
        if (matrixRows.length > 0) candidates.push({ rows: matrixRows, path: `${path}[matrix]` });
      }
      node.slice(0, 2000).forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1));
      return;
    }

    const entries = Object.entries(node);
    entries.sort(([a], [b]) => {
      const ai = preferredKeys.indexOf(a.toLowerCase());
      const bi = preferredKeys.indexOf(b.toLowerCase());
      return (ai < 0 ? preferredKeys.length : ai) - (bi < 0 ? preferredKeys.length : bi);
    });
    for (const [key, value] of entries) visit(value, `${path}.${key}`, depth + 1);
  };

  visit(json);

  // Prefer the first nested array that actually contains task shaped rows. This
  // avoids treating Qcadoo's component-state arrays as grid data.
  for (const candidate of candidates) {
    const normalized = normalizeMesTasks(candidate.rows);
    if (normalized.taskCount > 0) return candidate.rows;
  }
  return candidates[0]?.rows || [];
}

/** Summarizes response structure for diagnostics without including cell values. */
function summarizeMesJsonShape(value, maxDepth = 5, maxNodes = 60) {
  const summary = [];
  const visit = (node, path = '$', depth = 0) => {
    if (!node || typeof node !== 'object' || summary.length >= maxNodes || depth > maxDepth) return;
    const keys = Array.isArray(node) ? [] : Object.keys(node).slice(0, 20);
    summary.push({
      path,
      type: Array.isArray(node) ? 'array' : 'object',
      length: Array.isArray(node) ? node.length : undefined,
      keys: keys.length ? keys : undefined,
    });
    if (Array.isArray(node)) {
      if (node[0] && typeof node[0] === 'object') visit(node[0], `${path}[0]`, depth + 1);
      return;
    }
    for (const key of keys) {
      const child = node[key];
      if (child && typeof child === 'object') visit(child, `${path}.${key}`, depth + 1);
      if (summary.length >= maxNodes) break;
    }
  };
  visit(value);
  return summary;
}

function summarizeOperationalTasksApiContract(spec) {
  const paths = spec?.paths;
  if (!paths || typeof paths !== 'object') return null;
  const pathEntry = Object.entries(paths).find(([pathName]) => /\/rest\/operationalTasks\/?$/i.test(pathName));
  if (!pathEntry) return null;

  const [pathName, pathItem] = pathEntry;
  const operation = pathItem?.post;
  if (!operation || typeof operation !== 'object') return { path: pathName, post: false };
  const bodyParameter = Array.isArray(operation.parameters)
    ? operation.parameters.find((parameter) => parameter?.in === 'body')
    : null;
  const requestBody = operation.requestBody;
  const requestSchema = bodyParameter?.schema ||
    requestBody?.content?.['application/json']?.schema ||
    requestBody?.content?.['application/*+json']?.schema ||
    null;
  const ref = typeof requestSchema?.$ref === 'string' ? requestSchema.$ref : '';
  const refParts = ref.split('/').filter(Boolean);
  const schemaName = refParts[refParts.length - 1] || '';
  const resolvedSchema = schemaName
    ? spec?.definitions?.[schemaName] || spec?.components?.schemas?.[schemaName] || null
    : requestSchema;

  return {
    path: pathName,
    post: true,
    summary: String(operation.summary || operation.description || '').slice(0, 180),
    operationId: String(operation.operationId || '').slice(0, 100),
    bodyRequired: Boolean(requestBody?.required || bodyParameter?.required),
    bodySchemaRef: ref,
    bodyFields: Object.keys(resolvedSchema?.properties || {}).slice(0, 40),
    parameterNames: Array.isArray(operation.parameters)
      ? operation.parameters.map((parameter) => String(parameter?.name || '')).filter(Boolean).slice(0, 30)
      : [],
    responseStatuses: Object.keys(operation.responses || {}).slice(0, 12),
  };
}

function mergeSetCookies(cookieJar, setCookieHeader) {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const raw of list) {
    const firstPart = String(raw || '').split(';')[0].trim();
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = firstPart.slice(0, eqIdx).trim();
    const val = firstPart.slice(eqIdx + 1).trim();
    if (name) cookieJar.set(name, val);
  }
}

function serializeCookieJar(cookieJar, extraCookie = '') {
  const parts = [];
  for (const [k, v] of cookieJar.entries()) {
    parts.push(`${k}=${v}`);
  }
  if (extraCookie) {
    for (const seg of extraCookie.split(';')) {
      const s = seg.trim();
      if (!s) continue;
      const eq = s.indexOf('=');
      if (eq > 0 && !cookieJar.has(s.slice(0, eq).trim())) {
        parts.push(s);
      }
    }
  }
  return parts.join('; ');
}

function isHtmlLoginDocument(text, finalUrl = '') {
  const lower = String(text || '').toLowerCase();
  const urlLower = String(finalUrl || '').toLowerCase();
  if (
    /<input\b[^>]*type=["']?password["']?/i.test(lower) ||
    lower.includes('j_spring_security_check') ||
    lower.includes('j_username') ||
    lower.includes('j_password')
  ) {
    return true;
  }
  if (/(?:^|\/)login(?:\.html)?(?:$|\?|#)/i.test(urlLower) && lower.includes('<form')) {
    return true;
  }
  return false;
}

function parseLoginFormFromHtml(html, pageUrl) {
  const formMatch = String(html || '').match(/<form\b([^>]*)>([\s\S]*?)<\/form>/i);
  const attrs = formMatch ? formMatch[1] || '' : '';
  const body = formMatch ? formMatch[2] || '' : String(html || '');

  const actionMatch = attrs.match(/\baction=["']([^"']+)["']/i);
  const rawAction = actionMatch ? decodeHtmlEntities(actionMatch[1]) : '/j_spring_security_check';
  let actionUrl;
  try {
    actionUrl = new URL(rawAction, pageUrl).toString();
  } catch {
    actionUrl = new URL('/j_spring_security_check', pageUrl).toString();
  }

  let userField = 'j_username';
  let passField = 'j_password';
  const hiddenFields = {};

  const inputMatches = body.match(/<input\b[^>]*>/gi) || [];
  for (const tag of inputMatches) {
    const nameMatch = tag.match(/\bname=["']([^"']+)["']/i);
    if (!nameMatch) continue;
    const name = nameMatch[1];
    const typeMatch = tag.match(/\btype=["']([^"']+)["']/i);
    const type = (typeMatch ? typeMatch[1] : 'text').toLowerCase();
    const valMatch = tag.match(/\bvalue=["']([^"']*)["']/i);
    const val = valMatch ? decodeHtmlEntities(valMatch[1]) : '';

    if (type === 'password' || /pass/i.test(name)) {
      passField = name;
    } else if (type === 'hidden') {
      hiddenFields[name] = val;
    } else if ((type === 'text' || type === 'email') && /user|login|name|email/i.test(name)) {
      userField = name;
    }
  }

  return { actionUrl, userField, passField, hiddenFields };
}

function sendSingleHttp(urlStr, { method = 'GET', headers = {}, body = undefined, strictTls = false, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      reject(Object.assign(new Error(`URL MES không hợp lệ: "${urlStr}"`), { statusCode: 400 }));
      return;
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      reject(Object.assign(new Error('URL MES chỉ hỗ trợ giao thức http:// hoặc https://.'), { statusCode: 400 }));
      return;
    }

    const isHttps = parsed.protocol === 'https:';
    const client = isHttps ? https : http;
    const agent = isHttps
      ? new https.Agent({
          rejectUnauthorized: strictTls,
          ...(crypto.constants?.SSL_OP_LEGACY_SERVER_CONNECT && !strictTls
            ? { secureOptions: crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT }
            : {}),
        })
      : undefined;

    const reqHeaders = {
      Accept: 'application/json, text/csv, text/plain, text/html, */*',
      ...headers,
    };
    const buf =
      body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    if (buf) reqHeaders['Content-Length'] = String(buf.length);

    const req = client.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
        method,
        path: `${parsed.pathname}${parsed.search}`,
        headers: reqHeaders,
        agent,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          agent?.destroy();
          const bodyBuf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode || 502,
            headers: res.headers,
            bodyBuf,
            bodyText: decodeResponseBuffer(bodyBuf),
            url: parsed.toString(),
          });
        });
      }
    );

    req.on('timeout', () => {
      agent?.destroy();
      req.destroy(new Error(`MES timeout sau ${Math.round(timeoutMs / 1000)} giây.`));
    });
    req.on('error', (err) => {
      agent?.destroy();
      reject(new Error(`Không kết nối được tới máy chủ MES (${parsed.host}): ${err.message}`));
    });
    if (buf) req.write(buf);
    req.end();
  });
}

async function fetchWithRedirects(
  startUrl,
  { method = 'GET', headers = {}, body = undefined, cookieJar = new Map(), extraCookie = '', strictTls = false, timeoutMs = 30000, maxRedirects = 5 } = {}
) {
  let currentUrl = startUrl;
  let currentMethod = method;
  let currentBody = body;
  let currentHeaders = { ...headers };
  const redirectChain = [];

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const cookieHeader = serializeCookieJar(cookieJar, extraCookie);
    const reqHeaders = { ...currentHeaders };
    if (cookieHeader) reqHeaders.Cookie = cookieHeader;

    const res = await sendSingleHttp(currentUrl, {
      method: currentMethod,
      headers: reqHeaders,
      body: currentBody,
      strictTls,
      timeoutMs,
    });
    mergeSetCookies(cookieJar, res.headers['set-cookie']);

    const loc = res.headers.location;
    if (loc && [301, 302, 303, 307, 308].includes(res.status) && hop < maxRedirects) {
      let nextUrl;
      try {
        nextUrl = new URL(loc, currentUrl).toString();
      } catch {
        return { ...res, finalUrl: currentUrl, redirectChain };
      }
      redirectChain.push({ status: res.status, toPath: new URL(nextUrl).pathname });
      currentUrl = nextUrl;
      if (res.status === 301 || res.status === 302 || res.status === 303) {
        currentMethod = 'GET';
        currentBody = undefined;
        delete currentHeaders['Content-Type'];
      }
      continue;
    }

    return { ...res, finalUrl: currentUrl, redirectChain };
  }

  throw new Error('MES chuyển hướng quá nhiều lần (redirect loop).');
}

export function createMesService(env = process.env) {
  const strictTls = firstEnv(env, ['MES_TLS_REJECT_UNAUTHORIZED']).toLowerCase() === 'true';

  const config = {
    apiUrl: firstEnv(env, [
      'MES_API_URL',
      'MES_OPERATIONAL_TASKS_URL',
      'MES_URL',
      'MES_BASE_URL',
      'MES_HOST',
      'VITE_MES_API_URL',
      'VITE_MES_URL',
    ]),
    username: firstEnv(env, ['MES_USERNAME', 'MES_USER', 'MES_ACCOUNT', 'VITE_MES_USERNAME']),
    password: firstEnv(env, ['MES_PASSWORD', 'MES_PASS', 'VITE_MES_PASSWORD'], true),
    cookie: firstEnv(env, ['MES_COOKIE']),
    authHeader: firstEnv(env, ['MES_AUTH_HEADER']),
    browserPath: firstEnv(env, ['MES_BROWSER_PATH']),
    browserMode: firstEnv(env, ['MES_USE_BROWSER']).toLowerCase() || 'auto',
    desiredFilter: firstEnv(env, ['MES_FILTER', 'MES_TASK_FILTER']) || 'All',
    scrapWarehouseNumber: firstEnv(env, ['MES_SCRAP_WAREHOUSE_NUMBER']) || 'HH001',
    lookbackDays: Math.max(
      0,
      Number.parseInt(firstEnv(env, ['MES_LOOKBACK_DAYS']) || '365', 10) || 365
    ),
    cacheTtlMs: Math.max(
      30_000,
      Number.parseInt(firstEnv(env, ['MES_CACHE_TTL_MS']) || String(DEFAULT_MES_CACHE_TTL_MS), 10) ||
        DEFAULT_MES_CACHE_TTL_MS
    ),
    syncIntervalMs: Math.max(
      60_000,
      Number.parseInt(
        firstEnv(env, ['MES_SYNC_INTERVAL_MS']) || String(DEFAULT_MES_SYNC_INTERVAL_MS),
        10
      ) || DEFAULT_MES_SYNC_INTERVAL_MS
    ),
    diskCachePath: firstEnv(env, ['MES_DISK_CACHE_PATH']),
  };

  // Chuẩn hóa nếu người dùng chỉ ghi IP:PORT mà thiếu http://
  if (config.apiUrl && !/^https?:\/\//i.test(config.apiUrl)) {
    config.apiUrl = `http://${config.apiUrl}`;
  }

  let cookieJar = new Map();
  let sessionLoggedInAt = 0;
  let lastLoginAttemptAt = 0;
  let loginTimestamps = [];
  let loginAttempts = 0;
  let loginInFlight = null;
  let fetchInFlight = null;
  let syncStage = 'idle';
  let syncStartedAt = 0;
  let lastSyncError = '';
  let lastSyncErrorAt = 0;
  let activeBrowserCleanup = null;
  let backgroundSyncTimer = null;
  let consecutiveSyncFailures = 0;
  let destroyed = false;
  let resolvedDataUrl = '';
  let cachedGridContext = null;
  let wasteGridContext = null;
  let stageWasteInFlight = null;
  let lastStageWasteDiagnostics = null;
  let ngMaterialsInFlight = null;
  let lastNgMaterialsDiagnostics = null;
  let ngComponentsInFlight = null;
  let lastNgComponentsDiagnostics = null;
  let technologyCodesInFlight = null;
  let lastTechnologiesDiagnostics = null;
  let fullLastBgFailAt = 0;
  let stageWasteLastBgFailAt = 0;
  let ngMaterialsLastBgFailAt = 0;
  let ngComponentsLastBgFailAt = 0;
  let cachedProductTypes = {};
  let productTypesFetchedAt = 0;
  let cachedTechnologyCodes = new Set();
  let technologyCodesFetchedAt = 0;
  let cachedWarehouseScrapRollups = [];
  let cachedWarehouseScrapItems = [];
  let warehouseScrapFetchedAt = 0;
  let warehouseScrapInFlight = null;
  let breaker = { openUntil: 0, reason: '' };

  let apiCache = { fetchedAt: 0, fullSyncedAt: 0, payload: null, compactPayload: null };
  let stageWasteCache = { fetchedAt: 0, payload: null };
  let ngMaterialsCache = { fetchedAt: 0, payload: null };
  let ngComponentsCache = { fetchedAt: 0, payload: null };
  let mesSessionQueue = Promise.resolve();
  function runSerializedMesOp(fn) {
    const next = mesSessionQueue.then(fn, fn);
    mesSessionQueue = next.catch(() => {});
    return next;
  }
  const stageWasteCachePath = config.diskCachePath
    ? path.join(path.dirname(config.diskCachePath), 'mes-stage-wastes.json.gz')
    : '';
  const ngMaterialsCachePath = config.diskCachePath
    ? path.join(path.dirname(config.diskCachePath), 'mes-ng-materials.json.gz')
    : '';
  const ngComponentsCachePath = config.diskCachePath
    ? path.join(path.dirname(config.diskCachePath), 'mes-ng-components.json.gz')
    : '';
  const technologyCodesCachePath = config.diskCachePath
    ? path.join(path.dirname(config.diskCachePath), 'mes-technologies-codes.json.gz')
    : '';

  function buildCompactPayloadFromFull(fullPayload) {
    if (!fullPayload) return null;
    const tasks = fullPayload.tasks || [];
    const { dailyRollups, stageWasteTasks, lookupMaps } = buildCompactMesBundle(tasks);
    const warehouseScrapItems = attachDivisionsToScrapItems(
      fullPayload.warehouseScrapItems || [],
      tasks,
      lookupMaps
    );
    return {
      sourceMode: fullPayload.sourceMode,
      sourceLabel: fullPayload.sourceLabel,
      apiConfigured: fullPayload.apiConfigured,
      apiHost: fullPayload.apiHost,
      fileName: fullPayload.fileName || '',
      note: fullPayload.note || '',
      tasks: [],
      dailyRollups,
      stageWasteTasks,
      lookupMaps,
      compact: true,
      taskCount: fullPayload.taskCount,
      totalUsedQuantity: fullPayload.totalUsedQuantity,
      totalRemainingQuantity: fullPayload.totalRemainingQuantity,
      totalPlannedQuantity: fullPayload.totalPlannedQuantity,
      warehouseScrapRollups: fullPayload.warehouseScrapRollups || [],
      warehouseScrapItems,
      warehouseScrapWarehouseNumber: fullPayload.warehouseScrapWarehouseNumber || config.scrapWarehouseNumber,
      warehouseScrapAvailable: Boolean(fullPayload.warehouseScrapAvailable),
      cached: fullPayload.cached,
      latencyMs: fullPayload.latencyMs,
      updatedAt: fullPayload.updatedAt,
    };
  }

  function loadDiskCache() {
    if (!config.diskCachePath || !config.apiUrl) return;
    try {
      if (!fs.existsSync(config.diskCachePath)) return;
      const gzBuf = fs.readFileSync(config.diskCachePath);
      const rawJson = gzBuf.length >= 2 && gzBuf[0] === 0x1f && gzBuf[1] === 0x8b
        ? zlib.gunzipSync(gzBuf).toString('utf8')
        : gzBuf.toString('utf8');
      const parsed = JSON.parse(rawJson);
      const { host } = (() => {
        try {
          return { host: new URL(config.apiUrl).host };
        } catch {
          return { host: '' };
        }
      })();
      const cachedTasks = Array.isArray(parsed?.payload?.tasks) ? parsed.payload.tasks : [];
      const legacyStates = new Set(cachedTasks.map((task) => String(task?.state || '').trim().toLowerCase()).filter(Boolean));
      const legacyLevelCount = cachedTasks.filter((task) => String(task?.operationLevel || '').trim()).length;
      const hasLegacyFinishedFinalProductLevel = cachedTasks.some(
        (task) => isFinishedMesTaskState(task?.state) && isFinalProductTask(task) && String(task?.operationLevel || '').trim()
      );
      // Migrate a prior full-history snapshot only when it clearly contains more
      // than the default Open-only grid (the bad snapshot has 302 in-progress rows).
      const isTrustedLegacySnapshot =
        [10, 11].includes(Number(parsed?.version)) &&
        cachedTasks.length >= 5000 &&
        legacyStates.size >= 2 &&
        legacyLevelCount / cachedTasks.length >= 0.5 &&
        hasLegacyFinishedFinalProductLevel;
      const needsScrapStateMigration = [12, 13, 14, 15].includes(Number(parsed?.version));
      const isV16Snapshot = Number(parsed?.version) === 16;
      const canLoadCache =
        parsed?.version === MES_DISK_CACHE_VERSION ||
        isV16Snapshot ||
        isTrustedLegacySnapshot ||
        needsScrapStateMigration;
      if (
        canLoadCache &&
        parsed.apiHost === host &&
        parsed.desiredFilter === config.desiredFilter &&
        Number(parsed.lookbackDays) === config.lookbackDays &&
        parsed.payload &&
        Array.isArray(parsed.payload.tasks) &&
        parsed.payload.tasks.length > 0
      ) {
        const isCurrentVersion = Number(parsed.version) === MES_DISK_CACHE_VERSION;
        const cachedPayload = isTrustedLegacySnapshot || needsScrapStateMigration
          ? {
              ...parsed.payload,
              ...summarizeNormalizedTasks(cachedTasks),
              // Scrap rollups from older versions also included Intermediate stock.
              warehouseScrapRollups: [],
              warehouseScrapItems: [],
              warehouseScrapWarehouseNumber: config.scrapWarehouseNumber,
              warehouseScrapAvailable: false,
              warehouseScrapFetchedAt: 0,
            }
          : isV16Snapshot
            ? {
                ...parsed.payload,
                warehouseScrapItems: Array.isArray(parsed.payload.warehouseScrapItems)
                  ? parsed.payload.warehouseScrapItems
                  : [],
              }
            : parsed.payload;
        if (
          isCurrentVersion &&
          parsed.payload.warehouseScrapAvailable === true &&
          Array.isArray(parsed.payload.warehouseScrapRollups)
        ) {
          cachedWarehouseScrapRollups = parsed.payload.warehouseScrapRollups;
          cachedWarehouseScrapItems = Array.isArray(parsed.payload.warehouseScrapItems)
            ? parsed.payload.warehouseScrapItems
            : [];
          warehouseScrapFetchedAt = Number(parsed.payload.warehouseScrapFetchedAt) || Number(parsed.fetchedAt) || 0;
        } else if (
          isV16Snapshot &&
          parsed.payload.warehouseScrapAvailable === true &&
          Array.isArray(parsed.payload.warehouseScrapRollups)
        ) {
          cachedWarehouseScrapRollups = parsed.payload.warehouseScrapRollups;
          cachedWarehouseScrapItems = [];
          warehouseScrapFetchedAt = 0; // Làm mới nền kho HH001 ~1s để lấy thêm Intermediate theo bộ phận
        }
        apiCache = {
          fetchedAt: Number(parsed.fetchedAt) || Date.now(),
          fullSyncedAt: Number(parsed.fullSyncedAt) || Number(parsed.fetchedAt) || Date.now(),
          payload: cachedPayload,
          compactPayload: buildCompactPayloadFromFull(cachedPayload),
        };
        if (
          parsed.cachedGridContext &&
          typeof parsed.cachedGridContext === 'object' &&
          parsed.cachedGridContext.pagePostUrl &&
          parsed.cachedGridContext.componentState &&
          String(parsed.cachedGridContext.desiredFilter || '').trim().toLowerCase() ===
            String(config.desiredFilter || '').trim().toLowerCase()
        ) {
          cachedGridContext = parsed.cachedGridContext;
        }
        if (parsed.productTypes && typeof parsed.productTypes === 'object' && !Array.isArray(parsed.productTypes)) {
          cachedProductTypes = parsed.productTypes;
          productTypesFetchedAt = Number(parsed.productTypesFetchedAt) || 0;
        }
        if (isTrustedLegacySnapshot || needsScrapStateMigration) {
          saveDiskCache(apiCache);
          console.log(`[QC Dashboard] MES cache cũ được tái sử dụng và tổng hợp lại (${cachedPayload.taskCount.toLocaleString('vi-VN')} tác vụ)`);
        }
      }
    } catch {
      // Bỏ qua cache đĩa hỏng/cũ
    }
  }

  function saveDiskCache(cacheEntry) {
    if (!config.diskCachePath || !cacheEntry?.payload) return;
    try {
      const dir = path.dirname(config.diskCachePath);
      fs.mkdirSync(dir, { recursive: true });
      const { host } = getApiParts();
      const snapshot = {
        version: MES_DISK_CACHE_VERSION,
        apiHost: host,
        desiredFilter: config.desiredFilter,
        lookbackDays: config.lookbackDays,
        fetchedAt: cacheEntry.fetchedAt,
        fullSyncedAt: cacheEntry.fullSyncedAt,
        payload: cacheEntry.payload,
        // Chỉ lưu cấu trúc component lưới Qcadoo (không chứa mật khẩu hay cookie) để tái sử dụng không cần mở lại Edge!
        cachedGridContext: cachedGridContext || null,
        productTypes: cachedProductTypes,
        productTypesFetchedAt,
      };
      const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify(snapshot), 'utf8'), { level: 6 });
      const tmpPath = `${config.diskCachePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, gzBuf);
      fs.renameSync(tmpPath, config.diskCachePath);
    } catch {
      // Không làm lỗi luồng chính nếu đĩa bận/chỉ đọc
    }
  }

  function normalizeProductNumber(value) {
    return String(value ?? '').toUpperCase().replace(/\s+/g, '').trim();
  }

  async function loadQcadooProductTypes({ forceRefresh = false } = {}) {
    const cachedEntries = Object.keys(cachedProductTypes).length;
    if (!forceRefresh && cachedEntries > 0 && Date.now() - productTypesFetchedAt < 6 * 60 * 60 * 1000) {
      return { map: cachedProductTypes, cached: true };
    }

    const { origin } = getApiParts();
    const diagnostics = {
      pagePath: '/page/basic/productsList.html',
      status: 0,
      totalEntities: 0,
      loadedEntities: 0,
      productCount: 0,
      finalProductCount: 0,
      pages: 0,
      lastEvent: '',
      lastContentType: '',
      lastBodyLength: 0,
      lastFinalPath: '',
      lastResponseSummary: '',
      error: '',
    };
    try {
      if (!origin) throw new Error('MES origin is unavailable');
      if (!isFormSessionAlive() && config.username && config.password) await performFormLogin(null);

      const pageUrl = `${origin}/page/basic/productsList.html?iframe=true`;
      const pageRes = await fetchWithRedirects(pageUrl, {
        method: 'GET',
        headers: isFormSessionAlive() ? {} : buildBasicHeaders(),
        cookieJar,
        extraCookie: config.cookie,
        strictTls,
        timeoutMs: 25000,
      });
      diagnostics.status = pageRes.status;
      if (pageRes.status < 200 || pageRes.status >= 300 || isHtmlLoginDocument(pageRes.bodyText, pageRes.finalUrl)) {
        throw new Error(`Products page returned HTTP ${pageRes.status}`);
      }

      const productGrid = extractQcadooGridConfig(pageRes.bodyText, pageRes.finalUrl);
      if (!productGrid) throw new Error('Products page did not expose Qcadoo grid config');
      const productGridComponent =
        productGrid.componentRefs.find((component) => component === 'window.mainTab.products') ||
        productGrid.componentRefs.find((component) => component.startsWith('window.mainTab.') && component !== 'window.mainTab' && component !== productGrid.viewComponent) ||
        productGrid.viewComponent;
      const productGridReferer = `${origin}/page/basic/productsList.html?iframe=true`;
      const productGridState = {
        window: {
          enabled: true,
          visible: true,
          permanentlyDisabled: false,
          content: { tabsSelectionState: { activeTab: 'mainTab' } },
          components: {
            mainTab: {
              enabled: true,
              visible: true,
              permanentlyDisabled: false,
              content: {},
              components: {
                products: {
                  enabled: true,
                  visible: true,
                  permanentlyDisabled: false,
                  content: {
                    selectedEntityId: null,
                    selectedEntities: null,
                    filtersEnabled: true,
                    newButtonClickedBefore: false,
                    rowLinkClickedBefore: false,
                    addExistingButtonClickedBefore: false,
                    multiselectMode: false,
                    isEditable: true,
                    multiSearchEnabled: false,
                    userHiddenColumns: [],
                    deleteEnabled: false,
                    firstEntity: 0,
                    maxEntities: 200,
                    order: [
                      { column: 'name', direction: 'asc' },
                      { column: 'unit', direction: 'asc' },
                    ],
                    belongsToEntityId: null,
                    filters: {},
                  },
                },
              },
            },
          },
        },
      };

      const postGridEvent = async (components, event, referer = productGridReferer) => {
        diagnostics.lastEvent = String(event?.name || '');
        const gridRes = await fetchWithRedirects(productGrid.pagePostUrl, {
          method: 'POST',
          headers: {
            ...(isFormSessionAlive() ? {} : buildBasicHeaders()),
            'Content-Type': 'application/json; charset=UTF-8',
            Accept: 'application/json, text/plain, */*',
            'X-Requested-With': 'XMLHttpRequest',
            Referer: referer,
          },
          body: JSON.stringify({ components, event }),
          cookieJar,
          extraCookie: config.cookie,
          strictTls,
          timeoutMs: 30000,
        });
        diagnostics.lastContentType = String(gridRes.headers['content-type'] || '').split(';')[0];
        diagnostics.lastBodyLength = String(gridRes.bodyText || '').length;
        diagnostics.lastFinalPath = (() => {
          try { return new URL(gridRes.finalUrl).pathname; } catch { return productGrid.pagePostUrl; }
        })();
        diagnostics.lastResponseSummary = extractHtmlDiagnosticSummary(gridRes.bodyText, 320)
          .replace(/jsessionid=[^\s&;'"<>]+/gi, 'jsessionid=***');
        if (gridRes.status < 200 || gridRes.status >= 300 || isHtmlLoginDocument(gridRes.bodyText, gridRes.finalUrl)) {
          throw new Error(`Products grid returned HTTP ${gridRes.status}`);
        }
        let json;
        try {
          json = JSON.parse(gridRes.bodyText);
        } catch {
          throw new Error(`Products grid response was not JSON (${diagnostics.lastContentType || 'unknown content type'})`);
        }
        const foundGrid = findQcadooGridInJson(
          json,
          productGridComponent.split('.').filter(Boolean).pop() || productGrid.viewName
        );
        return {
          page: foundGrid?.page || null,
          gridPath: foundGrid?.componentPath || productGrid.viewComponent,
          componentState: normalizeQcadooComponentState(json),
          finalUrl: gridRes.finalUrl,
        };
      };

      let loaded = null;
      let initializeError = '';
      try {
        // Match the actual Products grid XHR: its GridComponent is named "products"
        // inside mainTab, not the page view name "productsList".
        loaded = await postGridEvent(
          productGridState,
          { name: 'refresh', component: productGridComponent, args: [] }
        );
      } catch (error) {
        initializeError = error instanceof Error ? error.message : String(error);
      }
      if (!loaded?.page?.entities?.length) {
        const initialized = await postGridEvent(productGrid.initialComponents, { name: 'initialize' }).catch((error) => {
          initializeError = error instanceof Error ? error.message : String(error);
          return null;
        });
        const seedComponents = initialized?.componentState || productGridState;
        const componentsToTry = [...new Set([productGridComponent, productGrid.viewComponent])];
        for (const component of componentsToTry) {
          try {
            const refreshed = await postGridEvent(
              seedComponents,
              { name: 'refresh', component, args: [] }
            );
            if (refreshed.page?.entities?.length) {
              loaded = refreshed;
              break;
            }
            loaded = refreshed;
          } catch (error) {
            initializeError = error instanceof Error ? error.message : String(error);
          }
        }
      }
      if (!loaded?.page?.entities?.length) {
        throw new Error(initializeError || 'Products grid returned no rows');
      }
      if (!loaded.page?.entities?.length) throw new Error('Products grid returned no rows');

      const allProducts = [...loaded.page.entities];
      diagnostics.pages = 1;
      diagnostics.totalEntities = Math.max(loaded.page.totalEntities || 0, loaded.page.entities.length);
      let page = loaded.page;
      let state = loaded.componentState || productGrid.initialComponents;
      let offset = page.firstEntity + page.entities.length;
      const initialPageSize = Math.min(500, Math.max(page.maxEntities || 0, diagnostics.totalEntities, 200));
      let activePageSize = initialPageSize;
      let productConcurrency = 3;
      const maxProductPages = Math.min(
        800,
        Math.max(120, Math.ceil(diagnostics.totalEntities / Math.max(1, page.entities.length)) + 20)
      );

      const fetchProductPage = async (reqOffset, reqSize) => {
        const pageComponents = JSON.parse(JSON.stringify(state));
        const content = getQcadooOperationalTasksContent(pageComponents, loaded.gridPath);
        if (!content) throw new Error('Products grid component content was unavailable for paging');
        content.firstEntity = reqOffset;
        if (reqSize === null) {
          delete content.maxEntities;
        } else {
          content.maxEntities = reqSize;
        }
        return postGridEvent(
          pageComponents,
          { name: 'refresh', component: productGridComponent, args: [] }
        );
      };

      while (offset < diagnostics.totalEntities && diagnostics.pages < maxProductPages) {
        const batchOffsets = [];
        for (let b = 0; b < productConcurrency; b += 1) {
          const cand = offset + b * Math.max(1, activePageSize);
          if (cand >= diagnostics.totalEntities) break;
          batchOffsets.push(cand);
        }
        if (batchOffsets.length === 0) break;

        const batchResults = await Promise.all(
          batchOffsets.map(async (reqOffset) => {
            try {
              const attempt = await fetchProductPage(reqOffset, activePageSize);
              return { reqOffset, attempt, error: '' };
            } catch (err) {
              return { reqOffset, attempt: null, error: err instanceof Error ? err.message : String(err) };
            }
          })
        );

        let batchAdvanced = false;
        for (const item of batchResults) {
          let next = item.attempt;
          if (!next?.page?.entities?.length) {
            productConcurrency = 1;
            const sizeCandidates = [...new Set([activePageSize, 200, null].filter((s) => s === null || s <= activePageSize))];
            for (const candidateSize of sizeCandidates) {
              try {
                const retryAttempt = await fetchProductPage(offset, candidateSize);
                if (retryAttempt?.page?.entities?.length) {
                  next = retryAttempt;
                  activePageSize =
                    candidateSize === null
                      ? Math.max(1, retryAttempt.page.maxEntities || retryAttempt.page.entities.length)
                      : Math.min(candidateSize, retryAttempt.page.maxEntities || candidateSize);
                  break;
                }
              } catch {
                // Step down to smaller page size or server default.
              }
            }
            if (!next?.page?.entities?.length) throw new Error(`Products grid stopped at row ${offset}`);
            allProducts.push(...next.page.entities);
            state = next.componentState || state;
            page = next.page;
            diagnostics.pages += 1;
            if (page.totalEntities > 0) diagnostics.totalEntities = page.totalEntities;
            offset = page.firstEntity + page.entities.length;
            batchAdvanced = true;
            break;
          }

          if (item.reqOffset !== offset) break;
          allProducts.push(...next.page.entities);
          state = next.componentState || state;
          page = next.page;
          diagnostics.pages += 1;
          if (page.totalEntities > 0) diagnostics.totalEntities = page.totalEntities;
          offset = page.firstEntity + page.entities.length;
          batchAdvanced = true;
          if (next.page.entities.length < activePageSize) {
            if (next.page.maxEntities > 0 && next.page.maxEntities < activePageSize) {
              activePageSize = next.page.maxEntities;
            }
            break;
          }
        }
        if (!batchAdvanced) throw new Error(`Products grid stopped at row ${offset}`);
      }
      if (offset < diagnostics.totalEntities) throw new Error('Products grid pagination did not reach the end');
      if (diagnostics.totalEntities > 0 && allProducts.length < diagnostics.totalEntities) {
        throw new Error(`Products grid loaded ${allProducts.length}/${diagnostics.totalEntities} records`);
      }

      const nextMap = {};
      for (const product of allProducts) {
        const number = normalizeProductNumber(findFieldValue(product, 'productNumber'));
        const type = String(findFieldValue(product, 'globalTypeOfMaterial') ?? '').trim();
        if (number && type) nextMap[number] = type;
      }
      diagnostics.loadedEntities = allProducts.length;
      diagnostics.productCount = Object.keys(nextMap).length;
      diagnostics.finalProductCount = Object.values(nextMap).filter((type) => {
        return normalizeMesMaterialType(type) === 'finalproduct';
      }).length;
      if (diagnostics.finalProductCount === 0) throw new Error('Products grid contained no Final product classifications');

      cachedProductTypes = nextMap;
      productTypesFetchedAt = Date.now();
      lastDiagnostics.qcadooProducts = diagnostics;
      return { map: cachedProductTypes, cached: false };
    } catch (error) {
      diagnostics.error = error instanceof Error ? error.message : String(error);
      lastDiagnostics.qcadooProducts = diagnostics;
      if (cachedEntries > 0) return { map: cachedProductTypes, cached: true, error: diagnostics.error };
      throw Object.assign(new Error(`Could not load MES Products material types: ${diagnostics.error}`), { statusCode: 422 });
    }
  }

  async function loadQcadooScrapWarehouse({ forceRefresh = false } = {}) {
    const warehouseNumber = String(config.scrapWarehouseNumber || '').trim();
    const hasCachedData = warehouseScrapFetchedAt > 0;
    const cachedResult = (error = '') => ({
      rollups: cachedWarehouseScrapRollups,
      items: cachedWarehouseScrapItems,
      available: hasCachedData,
      warehouseNumber,
      cached: true,
      ...(error ? { error } : {}),
    });
    if (!warehouseNumber) return { rollups: [], items: [], available: false, warehouseNumber: '', cached: false };
    if (!forceRefresh && hasCachedData && Date.now() - warehouseScrapFetchedAt < 10 * 60 * 1000) {
      return cachedResult();
    }
    if (warehouseScrapInFlight) return warehouseScrapInFlight;

    warehouseScrapInFlight = (async () => {
      const diagnostics = {
        pagePath: '/page/materialFlowResources/resourcesList.html',
        warehouseNumber,
        status: 0,
        component: '',
        filterKey: '',
        loadedEntities: 0,
        matchedEntities: 0,
        totalEntities: 0,
        columnKeys: [],
        sampleEntityKeys: [],
        sampleFieldKeys: [],
        totalQuantity: 0,
        finalProductCount: 0,
        intermediateExcludedCount: 0,
        intermediateIncludedCount: 0,
        nonProductionExcludedCount: 0,
        unknownMaterialTypeCount: 0,
        unitSkippedCount: 0,
        pages: 0,
        lastContentType: '',
        error: '',
      };
      try {
        const { origin } = getApiParts();
        if (!origin) throw new Error('MES origin unavailable');
        if (!isFormSessionAlive() && config.username && config.password) await performFormLogin(null);

        const pageUrl = `${origin}/page/materialFlowResources/resourcesList.html?iframe=true`;
        const pageRes = await fetchWithRedirects(pageUrl, {
          method: 'GET',
          headers: isFormSessionAlive() ? {} : buildBasicHeaders(),
          cookieJar,
          extraCookie: config.cookie,
          strictTls,
          timeoutMs: 25000,
        });
        diagnostics.status = pageRes.status;
        if (pageRes.status < 200 || pageRes.status >= 300 || isHtmlLoginDocument(pageRes.bodyText, pageRes.finalUrl)) {
          throw new Error(`Resources page returned HTTP ${pageRes.status}`);
        }

        const resourcesGrid = extractQcadooGridConfig(pageRes.bodyText, pageRes.finalUrl);
        if (!resourcesGrid) throw new Error('Resources page did not expose Qcadoo grid config');
        const gridCandidates = [
          ...resourcesGrid.componentRefs.filter(
            (component) =>
              component.startsWith('window.mainTab.') &&
              component !== 'window.mainTab' &&
              component !== resourcesGrid.viewComponent &&
              /resource/i.test(component)
          ),
          resourcesGrid.viewComponent,
        ];
        const uniqueCandidates = [...new Set(gridCandidates.filter(Boolean))];
        const pageSize = 500;
        const maxEntities = 5000;
        const buildGridState = (baseState, componentPath, firstEntity, filterKey = 'locationNumber') => {
          const state = JSON.parse(JSON.stringify(baseState || resourcesGrid.initialComponents || {}));
          if (!state.window) state.window = { enabled: true, visible: true, permanentlyDisabled: false };
          let node = state.window;
          const parts = String(componentPath || resourcesGrid.viewComponent).split('.').filter(Boolean).slice(1);
          for (const part of parts) {
            if (!node.components || typeof node.components !== 'object') node.components = {};
            if (!node.components[part] || typeof node.components[part] !== 'object') {
              node.components[part] = { enabled: true, visible: true, permanentlyDisabled: false };
            }
            node = node.components[part];
          }
          if (!node.content || typeof node.content !== 'object') node.content = {};
          node.content.firstEntity = firstEntity;
          node.content.maxEntities = pageSize;
          node.content.filtersEnabled = true;
          node.content.filters = filterKey
            ? {
                ...(node.content.filters && typeof node.content.filters === 'object' ? node.content.filters : {}),
                [filterKey]: warehouseNumber.toLowerCase(),
              }
            : {};
          if (!Array.isArray(node.content.order)) node.content.order = [{ column: 'date', direction: 'desc' }];
          return state;
        };
        const postGridEvent = async (components, component, event = 'refresh') => {
          const response = await fetchWithRedirects(resourcesGrid.pagePostUrl, {
            method: 'POST',
            headers: {
              ...(isFormSessionAlive() ? {} : buildBasicHeaders()),
              'Content-Type': 'application/json; charset=UTF-8',
              Accept: 'application/json, text/plain, */*',
              'X-Requested-With': 'XMLHttpRequest',
              Referer: pageRes.finalUrl,
            },
            body: JSON.stringify({
              components,
              event: event === 'initialize' ? { name: 'initialize' } : { name: 'refresh', component, args: [] },
            }),
            cookieJar,
            extraCookie: config.cookie,
            strictTls,
            timeoutMs: 30000,
          });
          diagnostics.lastContentType = String(response.headers['content-type'] || '').split(';')[0];
          if (response.status < 200 || response.status >= 300 || isHtmlLoginDocument(response.bodyText, response.finalUrl)) {
            throw new Error(`Resources grid returned HTTP ${response.status}`);
          }
          const json = JSON.parse(response.bodyText);
          const found = findQcadooGridInJson(json, component.split('.').filter(Boolean).pop() || resourcesGrid.viewName);
          return {
            page: found?.page || null,
            columns: Array.isArray(found?.content?.columns)
              ? found.content.columns.map((column) =>
                  typeof column === 'string' ? column : String(column?.name || column?.field || column?.id || '')
                ).filter(Boolean)
              : [],
            gridPath: found?.componentPath || component,
            state: normalizeQcadooComponentState(json),
          };
        };

        let loaded = null;
        let activeComponent = '';
        let activeFilterKey = '';
        let lastError = '';
        let oversizedResult = null;
        let unverifiedResult = null;
        for (const component of uniqueCandidates) {
          // The Qcadoo resources grid exposes the warehouse column as `locationNumber`.
          for (const filterKey of ['locationNumber', 'warehouseNumber', 'warehouse', 'warehouseNumber_filter']) {
            try {
              const state = buildGridState(resourcesGrid.initialComponents, component, 0, filterKey);
              let result = await postGridEvent(state, component);
              if (!result.page) {
                const initialized = await postGridEvent(resourcesGrid.initialComponents, component, 'initialize');
                result = await postGridEvent(
                  buildGridState(initialized.state || resourcesGrid.initialComponents, component, 0, filterKey),
                  component
                );
              }
              if (result.page) {
                const returnedTotal = Math.max(result.page.totalEntities || 0, result.page.entities.length);
                if (returnedTotal > maxEntities) {
                  oversizedResult = { result, component, filterKey, returnedTotal };
                  continue;
                }
                const pageRowsMatchWarehouse = result.page.entities.length > 0 && result.page.entities.every((row) =>
                  String(findFieldValue(row, 'warehouseNumber') ?? '').trim().toLowerCase() === warehouseNumber.toLowerCase()
                );
                if ((returnedTotal === 0 && filterKey === 'locationNumber') || pageRowsMatchWarehouse) {
                  loaded = result;
                  activeComponent = component;
                  activeFilterKey = filterKey;
                  break;
                }
                unverifiedResult = { result, component, filterKey, returnedTotal };
              }
            } catch (error) {
              lastError = error instanceof Error ? error.message : String(error);
            }
          }
          if (loaded?.page) break;
        }
        if (!loaded?.page && oversizedResult) {
          diagnostics.component = oversizedResult.component;
          diagnostics.filterKey = oversizedResult.filterKey;
          diagnostics.totalEntities = oversizedResult.returnedTotal;
          diagnostics.columnKeys = oversizedResult.result.columns || [];
          diagnostics.sampleEntityKeys = Object.keys(oversizedResult.result.page.entities?.[0] || {}).slice(0, 40);
          diagnostics.sampleFieldKeys = Object.keys(oversizedResult.result.page.entities?.[0]?.fields || {}).slice(0, 40);
          throw new Error(`Warehouse filter was not applied; MES returned ${oversizedResult.returnedTotal} resources`);
        }
        if (!loaded?.page && unverifiedResult) {
          diagnostics.component = unverifiedResult.component;
          diagnostics.filterKey = unverifiedResult.filterKey;
          diagnostics.totalEntities = unverifiedResult.returnedTotal;
          diagnostics.columnKeys = unverifiedResult.result.columns || [];
          diagnostics.sampleEntityKeys = Object.keys(unverifiedResult.result.page.entities?.[0] || {}).slice(0, 40);
          diagnostics.sampleFieldKeys = Object.keys(unverifiedResult.result.page.entities?.[0]?.fields || {}).slice(0, 40);
          throw new Error(`Warehouse filter could not be verified; MES returned ${unverifiedResult.returnedTotal} resources`);
        }
        if (!loaded?.page) throw new Error(lastError || 'Resources grid returned no page');
        if (loaded.page.entities.length === 0 && loaded.page.totalEntities === 0) {
          const unfiltered = await postGridEvent(
            buildGridState(resourcesGrid.initialComponents, activeComponent, 0, ''),
            activeComponent
          ).catch(() => null);
          if (unfiltered?.page && (unfiltered.page.entities.length > 0 || unfiltered.page.totalEntities > 0)) {
            loaded = unfiltered;
            activeFilterKey = '';
          }
        }
        diagnostics.component = activeComponent;
        diagnostics.filterKey = activeFilterKey;
        diagnostics.totalEntities = Math.max(loaded.page.totalEntities || 0, loaded.page.entities.length);
        diagnostics.columnKeys = loaded.columns || [];
        diagnostics.sampleEntityKeys = Object.keys(loaded.page.entities?.[0] || {}).slice(0, 40);
        diagnostics.sampleFieldKeys = Object.keys(loaded.page.entities?.[0]?.fields || {}).slice(0, 40);

        const allResources = [...loaded.page.entities];
        diagnostics.pages = 1;
        let currentPage = loaded.page;
        let componentState = loaded.state || resourcesGrid.initialComponents;
        let offset = currentPage.firstEntity + currentPage.entities.length;
        const totalEntities = Math.max(currentPage.totalEntities || 0, currentPage.entities.length);
        if (totalEntities > maxEntities) {
          throw new Error(`Resources grid exceeds safe read limit (${totalEntities} rows)`);
        }
        while (offset < totalEntities && diagnostics.pages < 120) {
          const nextResult = await postGridEvent(
            buildGridState(componentState, loaded.gridPath || activeComponent, offset, activeFilterKey),
            activeComponent
          );
          if (!nextResult.page?.entities?.length) throw new Error(`Resources grid stopped at row ${offset}`);
          allResources.push(...nextResult.page.entities);
          componentState = nextResult.state || componentState;
          currentPage = nextResult.page;
          diagnostics.pages += 1;
          offset = currentPage.firstEntity + currentPage.entities.length;
        }
        if (offset < totalEntities || allResources.length < totalEntities) {
          throw new Error(`Resources grid loaded ${allResources.length}/${totalEntities} rows`);
        }

        const warehouseKey = warehouseNumber.toLowerCase();
        const mismatchedWarehouseCount = allResources.filter((row) =>
          String(findFieldValue(row, 'warehouseNumber') ?? '').trim().toLowerCase() !== warehouseKey
        ).length;
        if (mismatchedWarehouseCount > 0) {
          throw new Error(`Warehouse filter returned ${mismatchedWarehouseCount} rows outside ${warehouseNumber}`);
        }

        const daily = new Map();
        const itemMap = new Map();
        let warehouseFieldCount = 0;
        for (const row of allResources) {
          const rowWarehouse = String(findFieldValue(row, 'warehouseNumber') ?? '').trim();
          if (rowWarehouse) warehouseFieldCount += 1;
          if (rowWarehouse.toLowerCase() !== warehouseKey) continue;
          const materialType = normalizeMesMaterialType(findFieldValue(row, 'globalTypeOfMaterial'));
          const isFinal = materialType === 'finalproduct';
          const isIntermediate = materialType === 'intermediate';
          const isNonProductionType =
            Boolean(materialType) &&
            ['tool', 'component', 'material', 'rawmaterial', 'waste', 'packaging', 'consumable'].some(
              (kw) => materialType.includes(kw)
            );
          if (!isFinal && !isIntermediate) {
            if (isNonProductionType) {
              diagnostics.nonProductionExcludedCount += 1;
            } else {
              diagnostics.unknownMaterialTypeCount += 1;
            }
            continue;
          }
          if (isFinal) {
            diagnostics.finalProductCount += 1;
          } else {
            diagnostics.intermediateExcludedCount += 1;
            diagnostics.intermediateIncludedCount += 1;
          }
          const unit = normalizeHeaderKey(findFieldValue(row, 'unit') ?? '');
          if (!['pcs', 'pc', 'piece', 'pieces', 'cai', 'chiec'].includes(unit)) {
            diagnostics.unitSkippedCount += 1;
            continue;
          }
          const quantity = Math.max(0, parseFlexibleNumber(findFieldValue(row, 'quantity')));
          if (quantity <= 0) continue;
          const date = normalizeMesDate(findFieldValue(row, 'date'));
          if (isFinal) {
            daily.set(date, (daily.get(date) || 0) + quantity);
            diagnostics.matchedEntities += 1;
            diagnostics.totalQuantity += quantity;
          }
          const productNumber = String(findFieldValue(row, 'productNumber') ?? '').trim();
          const materialCategory = isFinal ? 'final' : 'intermediate';
          const itemKey = `${date}|${productNumber.toLowerCase()}|${materialCategory}`;
          const existingItem = itemMap.get(itemKey);
          if (existingItem) {
            existingItem.quantity += quantity;
          } else {
            itemMap.set(itemKey, {
              date,
              productNumber,
              materialCategory,
              quantity,
            });
          }
        }
        if (allResources.length > 0 && warehouseFieldCount === 0) {
          throw new Error('Resources grid did not expose the warehouse number field');
        }
        if (diagnostics.unknownMaterialTypeCount > 0) {
          throw new Error(`Resources grid did not expose a recognized material type for ${diagnostics.unknownMaterialTypeCount} rows`);
        }
        const rollups = [...daily.entries()]
          .map(([date, quantity]) => ({ date, quantity: roundMesQty(quantity) }))
          .sort((a, b) => a.date.localeCompare(b.date));
        const items = [...itemMap.values()]
          .map((it) => ({ ...it, quantity: roundMesQty(it.quantity) }))
          .sort((a, b) => a.date.localeCompare(b.date) || a.productNumber.localeCompare(b.productNumber));
        diagnostics.loadedEntities = allResources.length;
        diagnostics.totalQuantity = roundMesQty(diagnostics.totalQuantity);
        cachedWarehouseScrapRollups = rollups;
        cachedWarehouseScrapItems = items;
        warehouseScrapFetchedAt = Date.now();
        lastDiagnostics.qcadooScrapResources = diagnostics;
        return { rollups, items, available: true, warehouseNumber, cached: false };
      } catch (error) {
        diagnostics.error = error instanceof Error ? error.message : String(error);
        lastDiagnostics.qcadooScrapResources = diagnostics;
        return cachedResult(diagnostics.error);
      }
    })();
    try {
      return await warehouseScrapInFlight;
    } finally {
      warehouseScrapInFlight = null;
    }
  }

  async function enrichMesTasksWithProductTypes(rawList, { forceRefresh = false } = {}) {
    const needsCatalog = (rawList || []).some((row) => !String(findFieldValue(row, 'globalTypeOfMaterial') ?? '').trim());
    if (!needsCatalog) return rawList;

    const loadedCatalog = await loadQcadooProductTypes({ forceRefresh });
    const map = loadedCatalog.map || {};
    let matched = 0;
    let classified = 0;
    const enriched = (rawList || []).map((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
      const directType = String(findFieldValue(row, 'globalTypeOfMaterial') ?? '').trim();
      const productNumber = normalizeProductNumber(findFieldValue(row, 'productNumber'));
      const catalogType = productNumber ? String(map[productNumber] || '').trim() : '';
      if (catalogType) matched += 1;
      const type = directType || catalogType;
      if (type) classified += 1;
      return directType || !catalogType ? row : { ...row, globalTypeOfMaterial: catalogType };
    });
    const finalProductTaskCount = enriched.filter((row) => isFinalProductTask({
      globalTypeOfMaterial: findFieldValue(row, 'globalTypeOfMaterial') || map[normalizeProductNumber(findFieldValue(row, 'productNumber'))] || '',
    })).length;
    lastDiagnostics.qcadooProducts = {
      ...(lastDiagnostics.qcadooProducts || {}),
      matchedTaskCount: matched,
      classifiedTaskCount: classified,
      unclassifiedTaskCount: Math.max(0, enriched.length - classified),
      finalProductTaskCount,
      catalogCached: Boolean(loadedCatalog.cached),
      ...(loadedCatalog.error ? { cacheFallbackError: loadedCatalog.error } : {}),
    };
    if (finalProductTaskCount === 0) {
      throw Object.assign(new Error('MES returned no tasks classified as Final product after joining the Products catalog'), { statusCode: 422 });
    }
    return enriched;
  }

  function loadStageWasteDiskCache() {
    if (!stageWasteCachePath || !config.apiUrl) return;
    try {
      if (!fs.existsSync(stageWasteCachePath)) return;
      const gzBuf = fs.readFileSync(stageWasteCachePath);
      const rawJson =
        gzBuf.length >= 2 && gzBuf[0] === 0x1f && gzBuf[1] === 0x8b
          ? zlib.gunzipSync(gzBuf).toString('utf8')
          : gzBuf.toString('utf8');
      const parsed = JSON.parse(rawJson);
      const { host } = (() => {
        try {
          return { host: new URL(config.apiUrl).host };
        } catch {
          return { host: '' };
        }
      })();
      if (
        parsed?.version === 1 &&
        parsed.apiHost === host &&
        parsed.desiredFilter === config.desiredFilter &&
        parsed.payload &&
        Array.isArray(parsed.payload.stageWasteTasks)
      ) {
        stageWasteCache = {
          fetchedAt: Number(parsed.fetchedAt) || Date.now(),
          payload: parsed.payload,
        };
        if (
          parsed.wasteGridContext &&
          typeof parsed.wasteGridContext === 'object' &&
          parsed.wasteGridContext.pagePostUrl &&
          parsed.wasteGridContext.componentState
        ) {
          wasteGridContext = parsed.wasteGridContext;
        }
        if (
          !cachedGridContext &&
          parsed.cachedGridContext &&
          typeof parsed.cachedGridContext === 'object' &&
          parsed.cachedGridContext.pagePostUrl &&
          parsed.cachedGridContext.componentState &&
          String(parsed.cachedGridContext.desiredFilter || '').trim().toLowerCase() ===
            String(config.desiredFilter || '').trim().toLowerCase()
        ) {
          cachedGridContext = parsed.cachedGridContext;
        }
      }
    } catch {
      // Bỏ qua cache đĩa hỏng/cũ
    }
  }

  function saveStageWasteDiskCache(cacheEntry) {
    if (!stageWasteCachePath || !cacheEntry?.payload) return;
    try {
      const dir = path.dirname(stageWasteCachePath);
      fs.mkdirSync(dir, { recursive: true });
      const { host } = getApiParts();
      const snapshot = {
        version: 1,
        apiHost: host,
        desiredFilter: config.desiredFilter,
        fetchedAt: cacheEntry.fetchedAt,
        payload: cacheEntry.payload,
        wasteGridContext: wasteGridContext || null,
        cachedGridContext: cachedGridContext || null,
      };
      const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify(snapshot), 'utf8'), { level: 6 });
      const tmpPath = `${stageWasteCachePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, gzBuf);
      fs.renameSync(tmpPath, stageWasteCachePath);
    } catch {
      // Không làm lỗi luồng chính nếu đĩa bận/chỉ đọc
    }
  }

  loadDiskCache();
  loadStageWasteDiskCache();
  (function loadNgMaterialsDiskCache() {
    if (!ngMaterialsCachePath || !config.apiUrl) return;
    try {
      if (!fs.existsSync(ngMaterialsCachePath)) return;
      const gzBuf = fs.readFileSync(ngMaterialsCachePath);
      const rawJson = gzBuf.length >= 2 && gzBuf[0] === 0x1f && gzBuf[1] === 0x8b
        ? zlib.gunzipSync(gzBuf).toString('utf8')
        : gzBuf.toString('utf8');
      const parsed = JSON.parse(rawJson);
      const { host } = (() => {
        try { return { host: new URL(config.apiUrl).host }; } catch { return { host: '' }; }
      })();
      if (
        Number(parsed?.version) === 1 &&
        parsed.apiHost === host &&
        parsed.payload &&
        Array.isArray(parsed.payload.items)
      ) {
        ngMaterialsCache = {
          fetchedAt: Number(parsed.fetchedAt) || 0,
          payload: parsed.payload,
        };
      }
    } catch {
      // ignore corrupted disk cache
    }
  })();

  function saveNgMaterialsDiskCache(cacheEntry) {
    if (!ngMaterialsCachePath || !cacheEntry?.payload) return;
    try {
      const dir = path.dirname(ngMaterialsCachePath);
      fs.mkdirSync(dir, { recursive: true });
      const { host } = getApiParts();
      const snapshot = {
        version: 1,
        apiHost: host,
        fetchedAt: cacheEntry.fetchedAt,
        payload: cacheEntry.payload,
      };
      const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify(snapshot), 'utf8'), { level: 6 });
      const tmpPath = `${ngMaterialsCachePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, gzBuf);
      fs.renameSync(tmpPath, ngMaterialsCachePath);
    } catch {
      // ignore disk write issues
    }
  }

  (function loadNgComponentsDiskCache() {
    if (!ngComponentsCachePath || !config.apiUrl) return;
    try {
      if (!fs.existsSync(ngComponentsCachePath)) return;
      const gzBuf = fs.readFileSync(ngComponentsCachePath);
      const rawJson = gzBuf.length >= 2 && gzBuf[0] === 0x1f && gzBuf[1] === 0x8b
        ? zlib.gunzipSync(gzBuf).toString('utf8')
        : gzBuf.toString('utf8');
      const parsed = JSON.parse(rawJson);
      const { host } = (() => {
        try { return { host: new URL(config.apiUrl).host }; } catch { return { host: '' }; }
      })();
      if (
        Number(parsed?.version) === 1 &&
        parsed.apiHost === host &&
        parsed.payload &&
        Array.isArray(parsed.payload.items)
      ) {
        ngComponentsCache = {
          fetchedAt: Number(parsed.fetchedAt) || 0,
          payload: parsed.payload,
        };
      }
    } catch {
      // ignore corrupted disk cache
    }
  })();

  function saveNgComponentsDiskCache(cacheEntry) {
    if (!ngComponentsCachePath || !cacheEntry?.payload) return;
    try {
      const dir = path.dirname(ngComponentsCachePath);
      fs.mkdirSync(dir, { recursive: true });
      const { host } = getApiParts();
      const snapshot = {
        version: 1,
        apiHost: host,
        fetchedAt: cacheEntry.fetchedAt,
        payload: cacheEntry.payload,
      };
      const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify(snapshot), 'utf8'), { level: 6 });
      const tmpPath = `${ngComponentsCachePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, gzBuf);
      fs.renameSync(tmpPath, ngComponentsCachePath);
    } catch {
      // ignore disk write issues
    }
  }

  (function loadTechnologyCodesDiskCache() {
    if (!technologyCodesCachePath || !config.apiUrl) return;
    try {
      if (!fs.existsSync(technologyCodesCachePath)) return;
      const gzBuf = fs.readFileSync(technologyCodesCachePath);
      const rawJson = gzBuf.length >= 2 && gzBuf[0] === 0x1f && gzBuf[1] === 0x8b
        ? zlib.gunzipSync(gzBuf).toString('utf8')
        : gzBuf.toString('utf8');
      const parsed = JSON.parse(rawJson);
      const { host } = (() => {
        try { return { host: new URL(config.apiUrl).host }; } catch { return { host: '' }; }
      })();
      if (
        Number(parsed?.version) === 1 &&
        parsed.apiHost === host &&
        Array.isArray(parsed.codes) &&
        parsed.codes.length > 0
      ) {
        cachedTechnologyCodes = new Set(
          parsed.codes.map((c) => normalizeTechnologyCode(c)).filter(Boolean)
        );
        technologyCodesFetchedAt = Number(parsed.fetchedAt) || 0;
      }
    } catch {
      // ignore corrupted disk cache
    }
  })();

  function saveTechnologyCodesDiskCache() {
    if (!technologyCodesCachePath || cachedTechnologyCodes.size === 0) return;
    try {
      const dir = path.dirname(technologyCodesCachePath);
      fs.mkdirSync(dir, { recursive: true });
      const { host } = getApiParts();
      const snapshot = {
        version: 1,
        apiHost: host,
        fetchedAt: technologyCodesFetchedAt || Date.now(),
        codes: Array.from(cachedTechnologyCodes),
      };
      const gzBuf = zlib.gzipSync(Buffer.from(JSON.stringify(snapshot), 'utf8'), { level: 6 });
      const tmpPath = `${technologyCodesCachePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, gzBuf);
      fs.renameSync(tmpPath, technologyCodesCachePath);
    } catch {
      // ignore disk write issues
    }
  }
  let lastDiagnostics = {
    authMode: 'none',
    loginHttpStatus: null,
    loginFormAction: '',
    dataHttpStatus: null,
    finalPath: '',
    contentType: '',
    detectedFormat: '',
    isLoginPage: false,
    taskCount: 0,
    totalUsedQuantity: 0,
    totalRemainingQuantity: 0,
    htmlStructure: null,
    probedEndpoints: [],
    qcadooGrid: null,
    browserCollector: null,
    csvDiagnostics: null,
    error: '',
    checkedAt: '',
  };

  function getApiParts() {
    if (!config.apiUrl) return { origin: '', host: '', path: '' };
    try {
      const u = new URL(config.apiUrl);
      return { origin: u.origin, host: u.host, path: `${u.pathname}${u.search}` };
    } catch {
      return { origin: '', host: '', path: '' };
    }
  }

  function buildBasicHeaders() {
    const headers = {};
    if (config.authHeader) {
      headers.Authorization = config.authHeader;
    } else if (config.username && config.password) {
      const token = Buffer.from(`${config.username}:${config.password}`, 'utf8').toString('base64');
      headers.Authorization = `Basic ${token}`;
    }
    return headers;
  }

  function isFormSessionAlive() {
    return cookieJar.size > 0 && sessionLoggedInAt > 0 && Date.now() - sessionLoggedInAt < MES_SESSION_TTL_MS;
  }

  async function performFormLogin(loginPageRes = null, { forceRelogin = false } = {}) {
    if (!config.username || !config.password) {
      throw Object.assign(
        new Error('MES yêu cầu đăng nhập nhưng chưa có MES_USERNAME / MES_PASSWORD trong file .env.'),
        { statusCode: 401 }
      );
    }

    const now = Date.now();
    if (breaker.openUntil > now) {
      const remain = Math.ceil((breaker.openUntil - now) / 1000);
      throw Object.assign(
        new Error(`Tạm dừng đăng nhập MES (${remain}s): ${breaker.reason}`),
        { statusCode: 401 }
      );
    }

    if (loginInFlight) return loginInFlight;

    loginInFlight = (async () => {
      const nowInFlight = Date.now();
      loginTimestamps = loginTimestamps.filter((ts) => nowInFlight - ts < 5 * 60 * 1000);
      if (loginTimestamps.length >= MES_MAX_LOGINS_PER_5M) {
        if (isFormSessionAlive() && !forceRelogin) return;
        throw Object.assign(
          new Error(
            'Đã đạt giới hạn 3 lần đăng nhập MES trong 5 phút để bảo vệ tài khoản. Hệ thống sẽ dùng bản đệm an toàn.'
          ),
          { statusCode: 429 }
        );
      }
      if (!forceRelogin && lastLoginAttemptAt > 0 && nowInFlight - lastLoginAttemptAt < MES_LOGIN_COOLDOWN_MS) {
        if (isFormSessionAlive()) return;
        const waitSec = Math.ceil((MES_LOGIN_COOLDOWN_MS - (nowInFlight - lastLoginAttemptAt)) / 1000);
        throw Object.assign(
          new Error(
            `Đang giới hạn tần suất đăng nhập MES (chờ ${waitSec}s) để tránh tạo nhiều phiên / khóa tài khoản MES.`
          ),
          { statusCode: 429 }
        );
      }
      lastLoginAttemptAt = nowInFlight;
      loginTimestamps.push(nowInFlight);
      loginAttempts += 1;

      const { origin } = getApiParts();
      if (!origin) {
        throw Object.assign(new Error('MES_API_URL trong .env không hợp lệ.'), { statusCode: 400 });
      }

      const freshJar = new Map();
      let pageRes = loginPageRes;
      if (pageRes?.headers?.['set-cookie']) {
        mergeSetCookies(freshJar, pageRes.headers['set-cookie']);
      }

      if (!pageRes || !isHtmlLoginDocument(pageRes.bodyText, pageRes.finalUrl)) {
        for (const loginPath of ['/login.html', '/login', '/']) {
          const probe = await fetchWithRedirects(`${origin}${loginPath}`, {
            method: 'GET',
            cookieJar: freshJar,
            strictTls,
            timeoutMs: 20000,
          });
          if (probe.status === 200 && isHtmlLoginDocument(probe.bodyText, probe.finalUrl)) {
            pageRes = probe;
            break;
          }
        }
      }

      const pageUrl = pageRes?.finalUrl || `${origin}/login.html`;
      const formInfo = pageRes
        ? parseLoginFormFromHtml(pageRes.bodyText, pageUrl)
        : {
            actionUrl: `${origin}/j_spring_security_check`,
            userField: 'j_username',
            passField: 'j_password',
            hiddenFields: {},
          };

      lastDiagnostics.authMode = 'form-login';
      try {
        lastDiagnostics.loginFormAction = new URL(formInfo.actionUrl).pathname.replace(/;jsessionid=[^/?#]*/i, '');
      } catch {
        lastDiagnostics.loginFormAction = String(formInfo.actionUrl).replace(/;jsessionid=[^/?#]*/i, '');
      }

      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(formInfo.hiddenFields)) {
        params.set(k, v);
      }
      params.set(formInfo.userField, config.username);
      params.set(formInfo.passField, config.password);

      const loginPost = await fetchWithRedirects(formInfo.actionUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: pageUrl,
        },
        body: params.toString(),
        cookieJar: freshJar,
        strictTls,
        timeoutMs: 25000,
      });

      lastDiagnostics.loginHttpStatus = loginPost.status;

      const failedLogin =
        loginPost.status === 401 ||
        loginPost.status === 403 ||
        /[?&](?:error|login_error|failed)/i.test(loginPost.finalUrl) ||
        isHtmlLoginDocument(loginPost.bodyText, loginPost.finalUrl);

      if (failedLogin || freshJar.size === 0) {
        const reason =
          freshJar.size === 0
            ? `MES không cấp cookie phiên đăng nhập tại ${lastDiagnostics.loginFormAction} (HTTP ${loginPost.status}).`
            : `Sai tài khoản/mật khẩu MES hoặc MES từ chối đăng nhập tại ${lastDiagnostics.loginFormAction} (HTTP ${loginPost.status}).`;
        breaker = { openUntil: Date.now() + MES_BREAKER_MS, reason };
        throw Object.assign(new Error(reason), { statusCode: 401 });
      }

      cookieJar = freshJar;
      sessionLoggedInAt = Date.now();
      breaker = { openUntil: 0, reason: '' };
    })();

    try {
      await loginInFlight;
    } finally {
      loginInFlight = null;
    }
  }

  function parseMesPayload(res) {
    const contentType = String(res.headers['content-type'] || '').toLowerCase();
    const buf = res.bodyBuf || Buffer.alloc(0);
    const text = res.bodyText || '';
    const trimmed = text.trim();

    // 1) XLSX binary (ZIP header 'PK')
    if (
      contentType.includes('spreadsheetml') ||
      (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b)
    ) {
      return { format: 'xlsx', rawList: parseXlsxBuffer(buf) };
    }

    // 2) JSON
    if (contentType.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const json = JSON.parse(trimmed);
        return { format: 'json', rawList: extractArrayFromMesJson(json) };
      } catch {
        // Fall through
      }
    }

    // 3) HTML (phân biệt trang Login vs bảng HTML có cột số lượng vs trang vỏ giao diện)
    if (contentType.includes('text/html') || /^<!doctype\s+html|^<html\b/i.test(trimmed)) {
      const tableRows = parseHtmlTableWithRemaining(text);
      if (tableRows.length > 0) {
        return { format: 'html-table', rawList: tableRows };
      }
      return { format: 'html-no-table', rawList: [] };
    }

    // 4) CSV / TSV (nút Save as -> CSV của Qcadoo MES)
    return { format: 'csv', rawList: parseDelimitedText(trimmed) };
  }

  async function fetchFromApi({ forceRefresh = false } = {}) {
    const { host, path: apiPath } = getApiParts();
    if (!config.apiUrl || !host) {
      const msg =
        'Chưa cấu hình MES_API_URL trong file .env (VD: MES_API_URL=http://<ip-mes>:<port>/<link-csv-hoac-api>).';
      lastDiagnostics = { ...lastDiagnostics, error: msg, checkedAt: new Date().toISOString() };
      throw Object.assign(new Error(msg), { statusCode: 400 });
    }

    if (apiCache.payload) {
      const age = Date.now() - apiCache.fetchedAt;
      if (!forceRefresh && age < config.cacheTtlMs) {
        return { ...apiCache.payload, cached: true };
      }
      if (forceRefresh && age < MES_MANUAL_REFRESH_COOLDOWN_MS) {
        return { ...apiCache.payload, cached: true };
      }
      // Stale-While-Revalidate: nếu không ép tải mới và cache vẫn còn hạn -> trả ngay dữ liệu cũ (<5ms) rồi tự làm mới nền (cooldown 60s nếu vừa lỗi)
      if (!forceRefresh && age < MES_STALE_MAX_AGE_MS) {
        if (!fetchInFlight && Date.now() - fullLastBgFailAt >= MES_SWR_FAIL_COOLDOWN_MS) {
          fetchFromApi({ forceRefresh: true }).then(
            () => {
              fullLastBgFailAt = 0;
            },
            () => {
              fullLastBgFailAt = Date.now();
            }
          );
        }
        return { ...apiCache.payload, cached: true, ...(fetchInFlight ? { stale: true } : {}) };
      }
    }

    if (fetchInFlight) {
      return fetchInFlight;
    }

    const startedAt = Date.now();
    syncStage = 'login';
    syncStartedAt = startedAt;
    lastSyncError = '';
    lastSyncErrorAt = 0;
    const basicHeaders = buildBasicHeaders();
    lastDiagnostics = {
      ...lastDiagnostics,
      authMode: isFormSessionAlive() ? 'form-session-reuse' : config.username ? 'basic-or-form' : 'anonymous',
      error: '',
      checkedAt: new Date().toISOString(),
    };

    fetchInFlight = runSerializedMesOp(async () => {
    try {
      const targetUrl = resolvedDataUrl || config.apiUrl;
      const isQcadooPageUrl = /\/page\/[^/]+\/[^/.]+\.html(?:$|\?)/i.test(targetUrl);

      // Với trang Qcadoo /page/... -> dùng lại Form Session để tải dữ liệu view/grid.
      if (isQcadooPageUrl && !isFormSessionAlive() && config.username && config.password) {
        try {
          await performFormLogin(null);
        } catch {
          // Nếu máy chủ MES tắt Form Login mà chỉ dùng Basic Auth thì tiếp tục bằng Basic Auth bên dưới
        }
      }

      let res = await fetchWithRedirects(targetUrl, {
        method: 'GET',
        headers: isFormSessionAlive() ? {} : basicHeaders,
        cookieJar,
        extraCookie: config.cookie,
        strictTls,
        timeoutMs: 30000,
      });

      const needsFormLogin =
        res.status === 401 ||
        res.status === 403 ||
        isHtmlLoginDocument(res.bodyText, res.finalUrl);

      if (needsFormLogin && config.username && config.password) {
        await performFormLogin(res);
        res = await fetchWithRedirects(targetUrl, {
          method: 'GET',
          headers: {},
          cookieJar,
          extraCookie: config.cookie,
          strictTls,
          timeoutMs: 30000,
        });
      }

      const contentType = String(res.headers['content-type'] || '');
      let finalPath = apiPath.replace(/;jsessionid=[^/?#]*/gi, '');
      try {
        const fu = new URL(res.finalUrl);
        finalPath = `${fu.pathname.replace(/;jsessionid=[^/?#]*/gi, '')}${fu.search}`;
      } catch {
        // ignore
      }

      lastDiagnostics.dataHttpStatus = res.status;
      lastDiagnostics.finalPath = finalPath;
      lastDiagnostics.contentType = contentType;
      lastDiagnostics.isLoginPage = isHtmlLoginDocument(res.bodyText, res.finalUrl);

      if (res.status < 200 || res.status >= 300) {
        if (resolvedDataUrl) resolvedDataUrl = '';
        throw Object.assign(
          new Error(
            `MES (${host}) trả về HTTP ${res.status} tại ${finalPath}. Kiểm tra lại MES_API_URL, MES_USERNAME, MES_PASSWORD trong file .env.`
          ),
          { statusCode: res.status === 401 || res.status === 403 ? res.status : 502 }
        );
      }

      if (lastDiagnostics.isLoginPage) {
        throw Object.assign(
          new Error(
            `MES (${host}) vẫn trả về trang đăng nhập sau khi gửi tài khoản .env. Kiểm tra lại MES_USERNAME / MES_PASSWORD hoặc kiểm tra /api/mes/debug.`
          ),
          { statusCode: 401 }
        );
      }

      let { format, rawList } = parseMesPayload(res);
      lastDiagnostics.detectedFormat = format;
      lastDiagnostics.htmlStructure = null;
      lastDiagnostics.probedEndpoints = [];
      lastDiagnostics.qcadooGrid = null;
      lastDiagnostics.browserCollector = null;
      lastDiagnostics.csvDiagnostics = null;

      // Với trang Qcadoo, đọc dữ liệu từ sự kiện tải view/grid; không gọi chức năng xuất tệp.
      let incrementalMergeMeta = null;
      if (format === 'html-no-table') {
        const structure = inspectQcadooHtmlStructure(res.bodyText, res.finalUrl);
        lastDiagnostics.htmlStructure = {
          htmlLength: structure.htmlLength,
          tableCount: structure.tableCount,
          formActions: structure.formActions,
          scriptActionUrls: structure.scriptActionUrls,
          csvHints: structure.csvHints,
          componentHints: structure.componentHints,
        };

        let foundWinner = null;
        const qGrid = extractQcadooGridConfig(res.bodyText, res.finalUrl);
        const loadAttempts = [];
        let pagination = null;
        let detectedGridPath = qGrid?.viewComponent || 'window.mainTab.operationalTasksList';
        // Qcadoo refresh events target the view component. A nested *_grid path
        // may hold the returned content, but posting the event to that wrapper
        // can produce a server NullPointerException.
        let gridEventComponent = qGrid?.viewComponent || detectedGridPath;

        const updateGridDiagnostics = (probed = []) => {
          const wp = foundWinner?.qcadooPage || null;
          lastDiagnostics.qcadooGrid = {
            pagePath: qGrid ? new URL(qGrid.pagePostUrl).pathname : '',
            refreshComponent: gridEventComponent,
            gridComponent: detectedGridPath || qGrid?.gridComponent || '',
            extractedFromHtml: Boolean(qGrid?.extractedFromHtml),
            loadAttempts,
            dataSource: foundWinner?.dataSource || '',
            loadedEntities: wp ? wp.entities.length : 0,
            firstEntity: wp ? wp.firstEntity : 0,
            maxEntities: wp ? wp.maxEntities : 0,
            totalEntities: wp ? wp.totalEntities : 0,
            paginationComplete: wp
              ? Boolean(pagination ? pagination.complete : wp.entities.length >= Math.max(1, wp.totalEntities))
              : false,
            pagination,
            probedEndpoints: probed,
          };
        };

        if (qGrid) {
          lastDiagnostics.htmlStructure.scriptInitPreview = qGrid.scriptInitPreview;
          let componentState = null;
          let alternateComponentState = null;
          let useSanitizedState = false;

          const runGridPost = async ({ label, event, components }) => {
            try {
              const gridRes = await fetchWithRedirects(qGrid.pagePostUrl, {
                method: 'POST',
                headers: {
                  ...(isFormSessionAlive() ? {} : basicHeaders),
                  'Content-Type': 'application/json; charset=UTF-8',
                  Accept: 'application/json, text/plain, */*',
                  'X-Requested-With': 'XMLHttpRequest',
                  Referer: res.finalUrl,
                },
                body: JSON.stringify({ components, event }),
                cookieJar,
                extraCookie: config.cookie,
                strictTls,
                timeoutMs: 30000,
              });

              const responseContentType = String(gridRes.headers['content-type'] || '').split(';')[0];
              const responseKind = responseContentType.includes('json')
                ? 'json'
                : responseContentType.includes('html') || /^\s*<(?:!doctype\s+html|html\b)/i.test(gridRes.bodyText || '')
                  ? 'html'
                  : 'other';
              let responseKeys = [];
              let responseShape = [];
              let qcadooPage = null;
              let parsedGrid = { format: 'unknown', rawList: [] };

              if (gridRes.status >= 200 && gridRes.status < 300 && !isHtmlLoginDocument(gridRes.bodyText, gridRes.finalUrl)) {
                parsedGrid = parseMesPayload(gridRes);
                if (responseKind === 'json' || /^\s*[\[{]/.test(gridRes.bodyText || '')) {
                  try {
                    const responseJson = JSON.parse(gridRes.bodyText);
                    if (responseJson && typeof responseJson === 'object') {
                      responseKeys = Object.keys(responseJson).slice(0, 12);
                      responseShape = summarizeMesJsonShape(responseJson, 8, 80);
                      const foundGridNode = findQcadooGridInJson(responseJson, qGrid.viewName);
                      if (foundGridNode) {
                        qcadooPage = foundGridNode.page;
                        if (foundGridNode.componentPath) detectedGridPath = foundGridNode.componentPath;
                      }
                      const normalizedState = normalizeQcadooComponentState(responseJson);
                      if (normalizedState) {
                        componentState = normalizedState;
                      }
                    }
                  } catch {
                    // parseMesPayload already falls back safely for malformed JSON.
                  }
                }
                const effectiveRawList =
                  qcadooPage && qcadooPage.entities.length > 0 ? qcadooPage.entities : parsedGrid.rawList;
                const normalizedGrid = normalizeMesTasks(effectiveRawList);
                if (normalizedGrid.taskCount > 0) {
                  foundWinner = {
                    format: parsedGrid.format === 'unknown' ? 'json' : parsedGrid.format,
                    rawList: effectiveRawList,
                    qcadooPage,
                    finalPath: (() => {
                      try {
                        return new URL(gridRes.finalUrl).pathname.replace(/;jsessionid=[^/?#]*/gi, '');
                      } catch {
                        return qGrid.pagePostUrl;
                      }
                    })(),
                    contentType: responseContentType,
                    dataSource: 'qcadoo-view-grid',
                  };
                }
                loadAttempts.push({
                  label,
                  component: event.component || 'window',
                  event: event.name,
                  status: gridRes.status,
                  contentType: responseContentType,
                  responseKind,
                  bodyLength: (gridRes.bodyText || '').length,
                  responseKeys,
                  responseShape,
                  detectedGridPath,
                  taskCount: normalizedGrid.taskCount,
                  loadedEntities: qcadooPage ? qcadooPage.entities.length : 0,
                  firstEntity: qcadooPage ? qcadooPage.firstEntity : 0,
                  maxEntities: qcadooPage ? qcadooPage.maxEntities : 0,
                  totalEntities: qcadooPage ? qcadooPage.totalEntities : 0,
                  paginationComplete: qcadooPage
                    ? qcadooPage.entities.length >= Math.max(1, qcadooPage.totalEntities)
                    : undefined,
                  responseSummary:
                    responseKind === 'html'
                      ? extractHtmlDiagnosticSummary(gridRes.bodyText, 500).replace(/jsessionid=[^\s&;'"<>]+/gi, 'jsessionid=***')
                      : '',
                });
                return { ok: true, responseKind, taskCount: normalizedGrid.taskCount };
              }

              loadAttempts.push({
                label,
                component: event.component || 'window',
                event: event.name,
                status: gridRes.status,
                contentType: responseContentType,
                responseKind,
                bodyLength: (gridRes.bodyText || '').length,
                responseKeys,
                taskCount: 0,
                isLoginPage: isHtmlLoginDocument(gridRes.bodyText, gridRes.finalUrl),
              });
              return { ok: false, responseKind, taskCount: 0 };
            } catch (gridErr) {
              loadAttempts.push({
                label,
                component: event.component || 'window',
                event: event.name,
                status: 0,
                contentType: '',
                responseKind: 'error',
                taskCount: 0,
                error: gridErr instanceof Error ? gridErr.message : String(gridErr),
              });
              return { ok: false, responseKind: 'error', taskCount: 0 };
            }
          };

          // Bước 0 (Fast Path - không cần mở Edge, tự động phục hồi nếu phiên Tomcat hết hạn sớm):
          // Dùng lại componentState chuẩn bộ lọc "All" (đã lưu RAM & đĩa) -> POST trực tiếp lấy trang 1 ngay!
          const requiresConfiguredFilter = Boolean(String(config.desiredFilter || '').trim());
          const canUseBrowser =
            config.browserMode !== 'false' && Boolean(detectLocalBrowserBinary(config.browserPath));
          if (
            !foundWinner &&
            cachedGridContext &&
            cachedGridContext.pagePostUrl === qGrid.pagePostUrl &&
            cachedGridContext.componentState &&
            String(cachedGridContext.desiredFilter || '').trim().toLowerCase() ===
              String(config.desiredFilter || '').trim().toLowerCase()
          ) {
            const tryFastPath = async () => {
              const reuseState = cachedGridContext.useSanitizedState
                ? sanitizeQcadooComponentState(cachedGridContext.componentState)
                : cachedGridContext.componentState;
              const reqComp = JSON.parse(JSON.stringify(reuseState));
              const reqContent = getQcadooOperationalTasksContent(
                reqComp,
                cachedGridContext.detectedGridPath || detectedGridPath
              );
              if (!reqContent) return { ok: false, expired: false };
              reqContent.firstEntity = 0;
              if (cachedGridContext.effectivePageSize > 0) {
                reqContent.maxEntities = Math.min(1500, cachedGridContext.effectivePageSize);
              }
              const fastRes = await fetchWithRedirects(qGrid.pagePostUrl, {
                method: 'POST',
                headers: {
                  ...(isFormSessionAlive() ? {} : basicHeaders),
                  'Content-Type': 'application/json; charset=UTF-8',
                  Accept: 'application/json, text/plain, */*',
                  'X-Requested-With': 'XMLHttpRequest',
                  Referer: res.finalUrl,
                },
                body: JSON.stringify({
                  components: reqComp,
                  event: {
                    name: 'refresh',
                    component: cachedGridContext.gridEventComponent || gridEventComponent,
                    args: [],
                  },
                }),
                cookieJar,
                extraCookie: config.cookie,
                strictTls,
                timeoutMs: 25000,
              });
              const expired =
                fastRes.status === 401 ||
                fastRes.status === 403 ||
                isHtmlLoginDocument(fastRes.bodyText, fastRes.finalUrl);
              if (expired) return { ok: false, expired: true, fastRes };
              if (fastRes.status < 200 || fastRes.status >= 300) return { ok: false, expired: false };
              let fastJson = null;
              try {
                fastJson = JSON.parse(fastRes.bodyText);
              } catch {
                fastJson = null;
              }
              const fastPage = fastJson
                ? extractQcadooOperationalTasksPage(fastJson, qGrid.viewName)
                : null;
              if (fastPage && fastPage.entities.length > 0 && fastPage.totalEntities > 0) {
                return { ok: true, fastPage };
              }
              return { ok: false, expired: false };
            };

            try {
              let fp = await tryFastPath();
              // Nếu phiên Tomcat bị thu hồi sớm -> tự đăng nhập lại 1 lần qua pure-HTTP rồi thử lại Fast Path (vẫn KHÔNG cần mở Edge!)
              if (!fp.ok && fp.expired && config.username && config.password) {
                await performFormLogin(fp.fastRes, { forceRelogin: true });
                await fetchWithRedirects(targetUrl, {
                  method: 'GET',
                  headers: {},
                  cookieJar,
                  extraCookie: config.cookie,
                  strictTls,
                  timeoutMs: 20000,
                });
                fp = await tryFastPath();
              }
              if (fp.ok && fp.fastPage) {
                componentState = cachedGridContext.componentState;
                useSanitizedState = cachedGridContext.useSanitizedState;
                detectedGridPath = cachedGridContext.detectedGridPath || detectedGridPath;
                gridEventComponent = cachedGridContext.gridEventComponent || gridEventComponent;
                foundWinner = {
                  format: 'json',
                  rawList: fp.fastPage.entities,
                  qcadooPage: fp.fastPage,
                  finalPath,
                  contentType: 'application/json',
                  dataSource: 'cached-grid-context:direct-http',
                };
              } else if (!fp.expired) {
                // Chỉ xóa cachedGridContext khi server từ chối cấu trúc lưới (không xóa khi chỉ là rớt phiên/mạng tạm)
                cachedGridContext = null;
              }
            } catch {
              // Giữ lại cachedGridContext nếu chỉ là lỗi mạng tạm thời để lần sau tiếp tục chạy Fast Path
            }
          }

          // Không nhận initialize mặc định khi có filter cấu hình: phản hồi nhanh có thể chỉ là lưới Open.
          // Lần đầu phải để Chromium áp dụng filter rồi mới lấy dữ liệu.
          if (!foundWinner && config.browserMode !== 'true' && !requiresConfiguredFilter) {
            await runGridPost({
              label: 'initialize-clean-nested',
              event: { name: 'initialize' },
              components: qGrid.initialComponents,
            });
          }

          // Bước 1B (Hướng thu thập chính cho Qcadoo MES):
          // Dùng Microsoft Edge / Chrome chạy ngầm (CDP) tái sử dụng đúng 1 cookie JSESSIONID hiện có
          // để chính JS của Qcadoo tự khởi tạo view, bắt XHR / kích hoạt Save as -> CSV (?clean).
          if (!foundWinner && canUseBrowser) {
            syncStage = 'browser';
            const browserRes = await collectQcadooMesViaBrowser({
              targetUrl: res.finalUrl || targetUrl,
              username: config.username,
              password: config.password,
              cookieJar,
              extraCookie: config.cookie,
              strictTls,
              browserPath: config.browserPath,
              desiredFilter: config.desiredFilter,
              parseDelimitedText,
              parseHtmlTableWithRemaining,
              normalizeMesTasks,
              extractArrayFromMesJson,
              findQcadooGridInJson,
              decodeResponseBuffer,
              fetchWithRedirects,
              onRegisterActiveProcess: (cleanupFn) => {
                activeBrowserCleanup = cleanupFn;
              },
              timeoutMs: 55000,
            });
            lastDiagnostics.browserCollector = browserRes.diagnostics;
            const selectedFilter = String(browserRes.diagnostics?.selectedFilter || '').trim();
            if (
              requiresConfiguredFilter &&
              selectedFilter.toLowerCase() !== String(config.desiredFilter || '').trim().toLowerCase()
            ) {
              const available = Array.isArray(browserRes.diagnostics?.availableFilters)
                ? browserRes.diagnostics.availableFilters.join(', ')
                : '';
              throw Object.assign(
                new Error(
                  `MES chưa áp dụng được bộ lọc "${config.desiredFilter}" (đang chọn "${selectedFilter || 'không xác định'}"${available ? `; tùy chọn: ${available}` : ''}). Không dùng danh sách mặc định vì có thể chỉ chứa tác vụ đang mở.`
                ),
                { statusCode: 422 }
              );
            }
            if (cookieJar.size > 0 && !sessionLoggedInAt) {
              sessionLoggedInAt = Date.now();
            }
            if (browserRes.ok && Array.isArray(browserRes.rawList) && browserRes.rawList.length > 0) {
              foundWinner = {
                format: browserRes.format || 'csv',
                rawList: browserRes.rawList,
                qcadooPage: null,
                finalPath: browserRes.finalPath || finalPath,
                contentType: browserRes.contentType || 'text/csv',
                dataSource: `headless-browser:${browserRes.diagnostics?.strategyUsed || 'cdp'}`,
              };
            } else if (browserRes.partialXhr?.gridPage) {
              // Nếu Edge bắt được XHR lưới nhiều trang kèm postData/responseState chuẩn từ trình duyệt -> tiếp nối phân trang chỉ đọc
              let capturedState = null;
              let responseState = null;
              try {
                const capturedPost = browserRes.partialXhr.postData
                  ? JSON.parse(browserRes.partialXhr.postData)
                  : null;
                capturedState = capturedPost?.components
                  ? normalizeQcadooComponentState(capturedPost)
                  : null;
              } catch {
                // ignore malformed captured postData
              }
              try {
                if (browserRes.partialXhr.responseStateJson) {
                  const normResp = normalizeQcadooComponentState(browserRes.partialXhr.responseStateJson);
                  if (normResp) responseState = sanitizeQcadooComponentState(normResp);
                }
              } catch {
                // ignore malformed responseStateJson
              }
              if (browserRes.partialXhr.gridComponentPath) {
                detectedGridPath = browserRes.partialXhr.gridComponentPath;
              }
              const reqEv = String(browserRes.partialXhr.reqEventName || '').toLowerCase();
              const isFilterChangeEv = Boolean(reqEv) && !['initialize', 'onload', 'refresh'].includes(reqEv);
              if (isFilterChangeEv && responseState && getQcadooOperationalTasksContent(responseState, detectedGridPath)) {
                componentState = responseState;
                alternateComponentState = capturedState;
              } else if (capturedState) {
                componentState = capturedState;
                alternateComponentState =
                  responseState && getQcadooOperationalTasksContent(responseState, detectedGridPath)
                    ? responseState
                    : null;
              } else if (responseState) {
                componentState = responseState;
              }
              foundWinner = {
                format: 'json',
                rawList: browserRes.partialXhr.rawList,
                qcadooPage: browserRes.partialXhr.gridPage,
                finalPath: browserRes.partialXhr.path || finalPath,
                contentType: 'application/json',
                dataSource: 'headless-browser:xhr-pagination',
              };
            }
          }

          if (!foundWinner && requiresConfiguredFilter && !canUseBrowser) {
            throw Object.assign(
              new Error('MES_FILTER=All cần Chromium để đổi bộ lọc trên lưới; kiểm tra MES_USE_BROWSER và MES_BROWSER_PATH.'),
              { statusCode: 422 }
            );
          }

          // Bước 2..7 (Fallback thuần HTTP nếu máy không có Edge/Chrome hoặc chế độ trình duyệt chưa trả dữ liệu)
          if (!foundWinner && !componentState) {
            await runGridPost({
              label: 'initialize-minimal-window',
              event: { name: 'initialize' },
              components: qGrid.minimalWindowComponents,
            });
          }

          // Bước 3: onLoad trên window (ưu tiên dùng componentState từ server nếu đã có)
          if (!foundWinner) {
            await runGridPost({
              label: componentState ? 'onLoad-window-state' : 'onLoad-minimal-window',
              event: { name: 'onLoad', component: 'window', args: [] },
              components: componentState || qGrid.minimalWindowComponents,
            });
          }

          // Bước 4: fallback onLoad dạng phẳng từng đã nhận HTTP 200 JSON trên 192.168.0.34:8080
          if (!foundWinner && !componentState) {
            await runGridPost({
              label: 'onLoad-flat-components',
              event: { name: 'onLoad', component: 'window', args: [] },
              components: qGrid.flatComponents,
            });
          }

          // Bước 5: nếu đã khởi tạo view nhưng lưới chưa tải dòng -> gửi sự kiện refresh chỉ đọc cho GridComponent
          if (!foundWinner) {
            await runGridPost({
              label: 'refresh-grid-raw',
              event: { name: 'refresh', component: gridEventComponent, args: [] },
              components: componentState || qGrid.cleanNestedComponents,
            });
            // Thử path con chỉ khi request chuẩn theo Network chưa trả được grid.
            if (!foundWinner && detectedGridPath && detectedGridPath !== gridEventComponent) {
              await runGridPost({
                label: 'refresh-grid-detected-component',
                event: { name: 'refresh', component: detectedGridPath, args: [] },
                components: componentState || qGrid.cleanNestedComponents,
              });
            }
            // Bước 6: nếu bản raw chưa trả dòng (VD: server từ chối trường updateState/messages) -> thử bản đã làm sạch
            if (!foundWinner && componentState) {
              const cleanRefreshRes = await runGridPost({
                label: 'refresh-grid-sanitized',
                event: { name: 'refresh', component: gridEventComponent, args: [] },
                components: sanitizeQcadooComponentState(componentState),
              });
              if (cleanRefreshRes.ok && cleanRefreshRes.responseKind === 'json') {
                useSanitizedState = true;
              }
              if (!foundWinner && detectedGridPath && detectedGridPath !== gridEventComponent) {
                await runGridPost({
                  label: 'refresh-grid-detected-component-sanitized',
                  event: { name: 'refresh', component: detectedGridPath, args: [] },
                  components: sanitizeQcadooComponentState(componentState),
                });
              }
            }
          }

          // Bước 7: thử onLoad trực tiếp trên GridComponent nếu vẫn chưa có dòng
          if (!foundWinner) {
            await runGridPost({
              label: 'onLoad-grid',
              event: { name: 'onLoad', component: gridEventComponent, args: [] },
              components:
                (useSanitizedState && componentState ? sanitizeQcadooComponentState(componentState) : componentState) ||
                qGrid.cleanNestedComponents,
            });
            if (!foundWinner && detectedGridPath && detectedGridPath !== gridEventComponent) {
              await runGridPost({
                label: 'onLoad-detected-component',
                event: { name: 'onLoad', component: detectedGridPath, args: [] },
                components:
                  (useSanitizedState && componentState ? sanitizeQcadooComponentState(componentState) : componentState) ||
                  qGrid.cleanNestedComponents,
              });
            }
          }

          // Ghi nhận chẩn đoán ngay sau vòng tải lưới để /api/mes/debug luôn có đủ chi tiết
          updateGridDiagnostics([]);

          const firstPage = foundWinner?.qcadooPage || null;
          if (firstPage && firstPage.totalEntities > firstPage.entities.length && componentState) {
            const allEntities = [];
            const seenEntityIds = new Set();
            const appendEntities = (items) => {
              for (const item of items) {
                if (item && typeof item === 'object' && item.id !== undefined && item.id !== null && item.id !== '') {
                  const idKey = String(item.id);
                  if (seenEntityIds.has(idKey)) continue;
                  seenEntityIds.add(idKey);
                }
                allEntities.push(item);
              }
            };
            appendEntities(firstPage.entities);

            const pageAttempts = [];
            const baseFirstEntity = firstPage.firstEntity;
            const defaultPageSize = Math.max(1, firstPage.maxEntities || firstPage.entities.length);
            let effectivePageSize = defaultPageSize;
            let requestedMaxEntities = firstPage.maxEntities || defaultPageSize;
            let latestTotalEntities = firstPage.totalEntities;
            let lastPage = firstPage;
            let pageError = '';
            let nextOffset = baseFirstEntity + firstPage.entities.length;
            let sessionRecoverInFlight = null;

            const recoverPaginationSession = async (expiredRes, needsRelogin) => {
              if (sessionRecoverInFlight) return sessionRecoverInFlight;
              sessionRecoverInFlight = (async () => {
                if (needsRelogin && config.username && config.password) {
                  await performFormLogin(expiredRes, { forceRelogin: true }).catch(() => {});
                }
                await fetchWithRedirects(targetUrl, {
                  method: 'GET',
                  headers: isFormSessionAlive() ? {} : basicHeaders,
                  cookieJar,
                  extraCookie: config.cookie,
                  strictTls,
                  timeoutMs: 25000,
                }).catch(() => {});
              })();
              try {
                await sessionRecoverInFlight;
              } finally {
                sessionRecoverInFlight = null;
              }
            };

            const fetchSingleGridPage = async (
              requestedFirstEntity,
              { overrideMaxEntities = null, sanitized = useSanitizedState, retriedSession = false } = {}
            ) => {
              const sourceState = sanitized ? sanitizeQcadooComponentState(componentState) : componentState;
              const requestComponents = JSON.parse(JSON.stringify(sourceState));
              const requestContent = getQcadooOperationalTasksContent(requestComponents, detectedGridPath);
              if (!requestContent) {
                return { error: `component state is missing ${detectedGridPath}.content` };
              }
              requestContent.firstEntity = requestedFirstEntity;
              if (overrideMaxEntities !== null && overrideMaxEntities > 0) {
                requestContent.maxEntities = overrideMaxEntities;
              }

              try {
                const pageRes = await fetchWithRedirects(qGrid.pagePostUrl, {
                  method: 'POST',
                  headers: {
                    ...(isFormSessionAlive() ? {} : basicHeaders),
                    'Content-Type': 'application/json; charset=UTF-8',
                    Accept: 'application/json, text/plain, */*',
                    'X-Requested-With': 'XMLHttpRequest',
                    Referer: res.finalUrl,
                  },
                  body: JSON.stringify({
                    components: requestComponents,
                    event: { name: 'refresh', component: gridEventComponent, args: [] },
                  }),
                  cookieJar,
                  extraCookie: config.cookie,
                  strictTls,
                  timeoutMs: 30000,
                });
                let pageJson = null;
                try {
                  pageJson = JSON.parse(pageRes.bodyText);
                } catch {
                  pageJson = null;
                }
                const page = pageJson ? extractQcadooOperationalTasksPage(pageJson, qGrid.viewName) : null;
                const respCt = String(pageRes.headers['content-type'] || '').split(';')[0];
                const isHtmlSessionBounce =
                  !page &&
                  (pageRes.status === 401 ||
                    pageRes.status === 403 ||
                    isHtmlLoginDocument(pageRes.bodyText, pageRes.finalUrl) ||
                    respCt.toLowerCase().includes('text/html'));
                if (isHtmlSessionBounce && !retriedSession) {
                  const needsRelogin =
                    pageRes.status === 401 ||
                    pageRes.status === 403 ||
                    isHtmlLoginDocument(pageRes.bodyText, pageRes.finalUrl);
                  await recoverPaginationSession(pageRes, needsRelogin);
                  return fetchSingleGridPage(requestedFirstEntity, {
                    overrideMaxEntities,
                    sanitized,
                    retriedSession: true,
                  });
                }
                const attempt = {
                  requestedFirstEntity,
                  requestedMaxEntities: overrideMaxEntities ?? requestContent.maxEntities ?? null,
                  status: pageRes.status,
                  contentType: respCt,
                  returnedFirstEntity: page ? page.firstEntity : null,
                  loadedEntities: page ? page.entities.length : 0,
                  totalEntities: page ? page.totalEntities : 0,
                };
                if (pageRes.status < 200 || pageRes.status >= 300) {
                  return { attempt, error: `refresh returned HTTP ${pageRes.status}`, retrySanitized: !sanitized };
                }
                if (!page) {
                  return { attempt, error: 'refresh did not return Qcadoo grid page JSON', retrySanitized: !sanitized };
                }
                const currentTotal = page.totalEntities || latestTotalEntities;
                const beyondEnd = requestedFirstEntity >= baseFirstEntity + currentTotal;
                if (page.entities.length === 0) {
                  if (beyondEnd) {
                    return { attempt, page, reachedEnd: true };
                  }
                  return { attempt, error: 'refresh returned 0 entities before end of grid' };
                }
                if (page.firstEntity !== requestedFirstEntity && requestedFirstEntity > baseFirstEntity && page.firstEntity === baseFirstEntity) {
                  return { attempt, error: 'refresh ignored firstEntity and returned page 1 again' };
                }
                if (page.firstEntity !== requestedFirstEntity && !beyondEnd) {
                  return { attempt, error: `refresh returned firstEntity=${page.firstEntity} instead of ${requestedFirstEntity}` };
                }
                return { attempt, page };
              } catch (pageErr) {
                return {
                  error: pageErr instanceof Error ? pageErr.message : String(pageErr),
                  attempt: { requestedFirstEntity, status: 0, loadedEntities: 0 },
                };
              }
            };

            // Thăm dò cỡ trang lớn ([1500, 1000, 500, 200]) + tự động chạy đồng bộ tăng dần (14 ngày) nếu đã có nền 1 năm
            const shiftIsoDays = (deltaDays) => {
              const d = new Date();
              d.setDate(d.getDate() - deltaDays);
              return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            };
            const lookbackCutoffIso = config.lookbackDays > 0 ? shiftIsoDays(config.lookbackDays) : '';
            const hasValidFullBaseline = Boolean(
              apiCache.payload &&
                Array.isArray(apiCache.payload.tasks) &&
                apiCache.payload.tasks.length > 0 &&
                apiCache.fullSyncedAt > 0 &&
                Date.now() - apiCache.fullSyncedAt < MES_FULL_SYNC_INTERVAL_MS
            );
            const elapsedDaysSinceCache = apiCache.fetchedAt > 0
              ? Math.max(0, Math.ceil((Date.now() - apiCache.fetchedAt) / 86400000))
              : 0;
            const incrementalDays = Math.min(
              Math.max(14, config.lookbackDays),
              Math.max(14, elapsedDaysSinceCache + 10)
            );
            const useIncrementalWindow =
              hasValidFullBaseline && config.lookbackDays > 30 && incrementalDays < config.lookbackDays;
            const incrementalCutoffIso = useIncrementalWindow ? shiftIsoDays(incrementalDays) : '';
            const safetyCutoffIso = useIncrementalWindow
              ? shiftIsoDays(incrementalDays + 7)
              : config.lookbackDays > 0
                ? shiftIsoDays(config.lookbackDays + 35)
                : '';
            let stoppedAtDateCutoff = false;
            let consecutiveOlderPages = 0;

            const isPageStrictlyOlderThanSafetyCutoff = (entities) => {
              if (!safetyCutoffIso || !Array.isArray(entities) || entities.length === 0) return false;
              let datedCount = 0;
              let maxDate = '';
              for (const item of entities) {
                const startIso = normalizeMesDate(findFieldValue(item, 'start'));
                const finishIso = normalizeMesDate(findFieldValue(item, 'finish'));
                const d = startIso && finishIso ? (startIso > finishIso ? startIso : finishIso) : startIso || finishIso;
                if (d) {
                  datedCount += 1;
                  if (d > maxDate) maxDate = d;
                }
              }
              return datedCount >= Math.max(1, Math.floor(entities.length * 0.5)) && maxDate < safetyCutoffIso;
            };

            // Chỉ bật cơ chế dừng sớm theo ngày khi trang đầu tiên thực sự có dữ liệu gần đây (lưới đang xếp giảm dần theo ngày mới nhất ở trên).
            // Nếu lưới xếp tăng dần (dữ liệu cũ ở đầu) -> KHÔNG được dừng sớm ở các trang đầu kẻo bỏ sót dữ liệu hiện tại!
            const canEarlyStopByDate =
              Boolean(safetyCutoffIso) &&
              Array.isArray(firstPage.entities) &&
              firstPage.entities.some((item) => {
                const s = normalizeMesDate(findFieldValue(item, 'start'));
                const f = normalizeMesDate(findFieldValue(item, 'finish'));
                return (f && f >= safetyCutoffIso) || (s && s >= safetyCutoffIso);
              });

            if (nextOffset < baseFirstEntity + latestTotalEntities) {
              // 500 dòng/trang là mức ổn định và nhanh nhất trên Qcadoo (tránh timeout ở 1500/1000)
              const probeCandidates =
                firstPage.totalEntities > 400 && defaultPageSize > 0 && defaultPageSize < 500
                  ? [Math.min(500, firstPage.totalEntities), Math.min(200, firstPage.totalEntities)]
                  : firstPage.totalEntities > 150 && defaultPageSize > 0 && defaultPageSize < 200
                    ? [Math.min(200, firstPage.totalEntities)]
                    : [];
              const uniqueProbes = [...new Set(probeCandidates.filter((n) => n > defaultPageSize))];
              let firstNextRes = null;
              let usedProbeMax = null;

              for (const probeSize of uniqueProbes) {
                const resTry = await fetchSingleGridPage(nextOffset, {
                  overrideMaxEntities: probeSize,
                  sanitized: useSanitizedState,
                });
                if (!resTry.error) {
                  firstNextRes = resTry;
                  usedProbeMax = probeSize;
                  break;
                }
              }
              if (!firstNextRes) {
                firstNextRes = await fetchSingleGridPage(nextOffset, {
                  overrideMaxEntities: null,
                  sanitized: useSanitizedState,
                });
              }
              if (firstNextRes.error && firstNextRes.retrySanitized && !useSanitizedState) {
                const sanRes = await fetchSingleGridPage(nextOffset, {
                  overrideMaxEntities: null,
                  sanitized: true,
                });
                if (!sanRes.error) {
                  useSanitizedState = true;
                  firstNextRes = sanRes;
                }
              }
              // Nếu trạng thái ưu tiên báo lỗi hoặc làm tổng dòng tụt mạnh (VD: rớt từ "All" về "open") -> tự đổi sang alternateComponentState!
              const droppedTotalFilter =
                !firstNextRes.error &&
                firstNextRes.page &&
                firstPage.totalEntities > 100 &&
                firstNextRes.page.totalEntities > 0 &&
                firstNextRes.page.totalEntities < firstPage.totalEntities * 0.75;
              if ((firstNextRes.error || droppedTotalFilter) && alternateComponentState) {
                const prevState = componentState;
                componentState = alternateComponentState;
                const altRes = await fetchSingleGridPage(nextOffset, {
                  overrideMaxEntities: usedProbeMax,
                  sanitized: false,
                });
                if (
                  !altRes.error &&
                  altRes.page &&
                  (firstNextRes.error || altRes.page.totalEntities >= firstPage.totalEntities * 0.75)
                ) {
                  useSanitizedState = false;
                  firstNextRes = altRes;
                } else {
                  componentState = prevState;
                }
              }
              if (firstNextRes.attempt) pageAttempts.push(firstNextRes.attempt);
              if (firstNextRes.error) {
                pageError = firstNextRes.error;
              } else if (firstNextRes.page) {
                appendEntities(firstNextRes.page.entities);
                lastPage = firstNextRes.page;
                if (firstNextRes.page.totalEntities > 0) latestTotalEntities = firstNextRes.page.totalEntities;
                nextOffset += firstNextRes.page.entities.length;
                if (
                  usedProbeMax !== null &&
                  firstNextRes.page.entities.length > defaultPageSize
                ) {
                  effectivePageSize = firstNextRes.page.maxEntities || firstNextRes.page.entities.length;
                  requestedMaxEntities = effectivePageSize;
                }
                if (canEarlyStopByDate && isPageStrictlyOlderThanSafetyCutoff(firstNextRes.page.entities)) {
                  consecutiveOlderPages += 1;
                }
              }
            }

            if (!pageError && nextOffset < baseFirstEntity + latestTotalEntities) {
              const maxPageRequests = Math.min(
                2200,
                Math.ceil((latestTotalEntities - allEntities.length) / Math.max(1, Math.min(effectivePageSize, 200))) * 4 + 16
              );
              let pageRequestCount = 0;
              syncStage = 'pagination';
              // Tải song song vừa phải (6 trang × 500 dòng) giúp tải ~86k dòng nhanh hơn;
              // nếu Qcadoo có lỗi tải -> tự hạ concurrency (6 -> 3 -> 1) và giảm cỡ trang an toàn.
              let concurrency = effectivePageSize >= 200 ? 6 : 2;
              let lastProgressLogCount = 0;
              const paginationStartedAt = Date.now();

              const updateLivePagination = () => {
                if (lastDiagnostics.qcadooGrid) {
                  lastDiagnostics.qcadooGrid.loadedEntities = allEntities.length;
                  lastDiagnostics.qcadooGrid.maxEntities = effectivePageSize;
                  lastDiagnostics.qcadooGrid.totalEntities = latestTotalEntities;
                  lastDiagnostics.qcadooGrid.pagination = {
                    syncMode: useIncrementalWindow ? 'incremental' : 'full',
                    inProgress: true,
                    concurrency,
                    requestedPages: pageAttempts.length,
                    loadedEntities: allEntities.length,
                    totalEntities: latestTotalEntities,
                    maxEntities: effectivePageSize,
                    elapsedMs: Date.now() - paginationStartedAt,
                    complete: false,
                    error: '',
                  };
                }
              };

              console.log(
                `[QC Dashboard] MES bắt đầu tải lưới (${config.desiredFilter}, ${latestTotalEntities.toLocaleString('vi-VN')} dòng, ${effectivePageSize}/trang, x${concurrency} song song)...`
              );
              updateLivePagination();

              const fetchWithFallback = async (targetOffset) => {
                const sizeCandidates = [...new Set([
                  requestedMaxEntities !== defaultPageSize ? requestedMaxEntities : effectivePageSize,
                  Math.floor(effectivePageSize / 2),
                  200,
                  defaultPageSize,
                ].filter((size) => Number(size) > 0))];
                let lastErr = '';
                for (const pageSize of sizeCandidates) {
                  let result = await fetchSingleGridPage(targetOffset, {
                    overrideMaxEntities: pageSize,
                    sanitized: useSanitizedState,
                  });
                  pageRequestCount += 1;
                  if (result.attempt) pageAttempts.push(result.attempt);

                  if (result.error && result.retrySanitized && !useSanitizedState) {
                    const sanitizedResult = await fetchSingleGridPage(targetOffset, {
                      overrideMaxEntities: pageSize,
                      sanitized: true,
                    });
                    pageRequestCount += 1;
                    if (sanitizedResult.attempt) pageAttempts.push(sanitizedResult.attempt);
                    if (!sanitizedResult.error) {
                      useSanitizedState = true;
                      result = sanitizedResult;
                    }
                  }

                  if (!result.error && result.page) {
                    return { result, pageSize };
                  }
                  lastErr = result.error || 'refresh did not return Qcadoo grid page JSON';
                }
                return { result: null, error: lastErr };
              };

              let hitEnd = false;
              while (nextOffset < baseFirstEntity + latestTotalEntities && pageRequestCount < maxPageRequests) {
                const batchOffsets = [];
                const batchStep = Math.max(1, effectivePageSize);
                const reqSize = requestedMaxEntities !== defaultPageSize ? requestedMaxEntities : effectivePageSize;
                for (let b = 0; b < concurrency; b += 1) {
                  const candOffset = nextOffset + b * batchStep;
                  if (candOffset >= baseFirstEntity + latestTotalEntities) break;
                  batchOffsets.push(candOffset);
                }
                if (batchOffsets.length === 0) break;

                const batchResponses = await Promise.all(
                  batchOffsets.map(async (reqOff) => {
                    const result = await fetchSingleGridPage(reqOff, {
                      overrideMaxEntities: reqSize,
                      sanitized: useSanitizedState,
                    });
                    pageRequestCount += 1;
                    if (result.attempt) pageAttempts.push(result.attempt);
                    return { reqOff, result };
                  })
                );

                let recoveredInBatch = false;
                for (const entry of batchResponses) {
                  let resObj = entry.result;
                  // Nếu trang trong batch bị lỗi -> hạ concurrency và thử lại tuần tự đúng tại nextOffset
                  if (resObj.error || !resObj.page) {
                    concurrency = concurrency > 3 ? 3 : 1;
                    const recovered = await fetchWithFallback(nextOffset);
                    if (!recovered.result?.page) {
                      pageError = recovered.error || resObj.error || 'refresh did not return Qcadoo grid page JSON';
                      break;
                    }
                    resObj = recovered.result;
                    recoveredInBatch = true;
                    if (resObj.page.maxEntities > 0 && resObj.page.maxEntities < effectivePageSize) {
                      effectivePageSize = resObj.page.maxEntities;
                      requestedMaxEntities = effectivePageSize;
                    }
                  } else if (entry.reqOff !== nextOffset) {
                    // Offset trước đó đã trả ít dòng hơn dự kiến -> dừng batch để đồng bộ lại từ nextOffset mới
                    break;
                  }

                  if (resObj.reachedEnd || resObj.page.entities.length === 0) {
                    hitEnd = true;
                    break;
                  }

                  const nextPage = resObj.page;
                  appendEntities(nextPage.entities);
                  lastPage = nextPage;
                  if (nextPage.totalEntities > 0) latestTotalEntities = nextPage.totalEntities;
                  nextOffset = nextPage.firstEntity + nextPage.entities.length;

                  if (canEarlyStopByDate && isPageStrictlyOlderThanSafetyCutoff(nextPage.entities)) {
                    consecutiveOlderPages += 1;
                  } else {
                    consecutiveOlderPages = 0;
                  }
                  if (canEarlyStopByDate && consecutiveOlderPages >= 3) {
                    stoppedAtDateCutoff = true;
                    break;
                  }
                  if (recoveredInBatch || nextPage.entities.length < batchStep) {
                    if (nextOffset >= baseFirstEntity + latestTotalEntities) {
                      hitEnd = true;
                    }
                    break;
                  }
                }

                updateLivePagination();
                if (allEntities.length - lastProgressLogCount >= 15000) {
                  lastProgressLogCount = allEntities.length;
                  console.log(
                    `[QC Dashboard] MES đang tải lưới: ${allEntities.length.toLocaleString('vi-VN')} / ${latestTotalEntities.toLocaleString('vi-VN')} dòng (${pageAttempts.length} trang, ${((Date.now() - paginationStartedAt) / 1000).toFixed(1)}s)...`
                  );
                }

                if (pageError || stoppedAtDateCutoff || hitEnd) break;
              }

              if (!pageError && !stoppedAtDateCutoff && !hitEnd && nextOffset < baseFirstEntity + latestTotalEntities) {
                pageError = 'page request limit reached before all entities were loaded';
              }
            }

            const expectedMinTotal = Math.min(firstPage.totalEntities, latestTotalEntities || firstPage.totalEntities);
            if (!pageError && !stoppedAtDateCutoff && allEntities.length < expectedMinTotal) {
              // Cho phép sai lệch nhẹ nếu MES đang phát sinh/đóng lệnh realtime trên xưởng nhưng đã duyệt hết offset cuối
              const lastRequestedOffset =
                pageAttempts.length > 0 ? pageAttempts[pageAttempts.length - 1].requestedFirstEntity : baseFirstEntity;
              if (lastRequestedOffset + Math.max(1, effectivePageSize) < baseFirstEntity + expectedMinTotal) {
                pageError = 'page request limit reached before all entities were loaded';
              }
            }

            const didIncrementalSync = Boolean(useIncrementalWindow && stoppedAtDateCutoff);
            const trimCutoffIso = didIncrementalSync ? incrementalCutoffIso : lookbackCutoffIso;

            // Giới hạn giữ đúng cửa sổ thời gian (14 ngày cho đồng bộ tăng dần hoặc 1 năm cho đồng bộ đầy đủ)
            let scopedEntities = allEntities;
            if (trimCutoffIso && (stoppedAtDateCutoff || allEntities.length > 4000)) {
              const withinCutoff = allEntities.filter((item) => {
                const s = normalizeMesDate(findFieldValue(item, 'start'));
                const f = normalizeMesDate(findFieldValue(item, 'finish'));
                if (!s && !f) return true;
                return (f && f >= trimCutoffIso) || (s && s >= trimCutoffIso);
              });
              if (withinCutoff.length > 0) {
                scopedEntities = withinCutoff;
              }
            }

            if (!pageError && componentState) {
              cachedGridContext = {
                pagePostUrl: qGrid.pagePostUrl,
                detectedGridPath,
                gridEventComponent,
                componentState,
                useSanitizedState,
                effectivePageSize,
                desiredFilter: config.desiredFilter,
              };
            }

            foundWinner.rawList = scopedEntities;
            foundWinner.incrementalMerge = didIncrementalSync
              ? { incrementalCutoffIso, lookbackCutoffIso }
              : null;
            foundWinner.qcadooPage = {
              ...lastPage,
              firstEntity: firstPage.firstEntity,
              maxEntities: effectivePageSize,
              totalEntities: latestTotalEntities || firstPage.totalEntities,
              entities: scopedEntities,
            };

            const compactAttempts =
              pageAttempts.length <= 12
                ? pageAttempts
                : [
                    ...pageAttempts.slice(0, 4),
                    ...pageAttempts.slice(4, -4).filter((a) => a.status < 200 || a.status >= 300 || a.loadedEntities === 0).slice(0, 4),
                    ...pageAttempts.slice(-4),
                  ];

            pagination = {
              syncMode: didIncrementalSync ? 'incremental' : 'full',
              requestedPages: pageAttempts.length,
              loadedEntities: scopedEntities.length,
              rawLoadedBeforeCutoff: allEntities.length,
              totalEntities: latestTotalEntities || firstPage.totalEntities,
              firstEntity: firstPage.firstEntity,
              maxEntities: effectivePageSize,
              dateCutoff: trimCutoffIso,
              stoppedAtDateCutoff,
              complete: !pageError,
              error: pageError,
              attempts: compactAttempts,
            };
          }
        }

        updateGridDiagnostics([]);

        // Chỉ dò các endpoint đọc dữ liệu đã được phát hiện trên trang MES.
        if (!foundWinner) {
          const probed = [];
          for (const candidateUrl of structure.probeUrls) {
            try {
              const pRes = await fetchWithRedirects(candidateUrl, {
                method: 'GET',
                headers: {
                  ...(isFormSessionAlive() ? {} : basicHeaders),
                  Referer: res.finalUrl,
                },
                cookieJar,
                extraCookie: config.cookie,
                strictTls,
                timeoutMs: 25000,
              });
              const pCt = String(pRes.headers['content-type'] || '');
              const pPath = (() => {
                try {
                  return new URL(pRes.finalUrl).pathname.replace(/;jsessionid=[^/?#]*/gi, '');
                } catch {
                  return candidateUrl;
                }
              })();

              let pTaskCount = 0;
              let pFmt = '';
              let apiContract = null;
              if (pRes.status >= 200 && pRes.status < 300 && !isHtmlLoginDocument(pRes.bodyText, pRes.finalUrl)) {
                const parsedCand = parseMesPayload(pRes);
                pFmt = parsedCand.format;
                pTaskCount = normalizeMesTasks(parsedCand.rawList).taskCount;
                if (/\/(?:v[23]\/api-docs|api-docs|swagger\.json|openapi\.json)$/i.test(pPath) && pFmt === 'json') {
                  try {
                    apiContract = summarizeOperationalTasksApiContract(JSON.parse(pRes.bodyText));
                  } catch {
                    apiContract = null;
                  }
                }
                if (pTaskCount > 0) {
                  foundWinner = {
                    url: candidateUrl,
                    format: parsedCand.format,
                    rawList: parsedCand.rawList,
                    finalPath: pPath,
                    contentType: pCt,
                    dataSource: 'read-only-endpoint',
                  };
                }
              }
              probed.push({
                path: pPath,
                status: pRes.status,
                allow: String(pRes.headers.allow || ''),
                contentType: pCt.split(';')[0],
                format: pFmt,
                taskCount: pTaskCount,
                apiContract,
              });
              if (foundWinner) break;
            } catch {
              probed.push({ path: candidateUrl, status: 0, allow: '', contentType: '', format: 'err', taskCount: 0, apiContract: null });
            }
          }
          lastDiagnostics.probedEndpoints = probed;
          updateGridDiagnostics(probed);
        }

        const loadedPage = foundWinner?.qcadooPage || null;
        const paginationIncomplete = pagination
          ? !pagination.complete
          : Boolean(loadedPage && loadedPage.totalEntities > loadedPage.entities.length);
        if (loadedPage && paginationIncomplete) {
          throw Object.assign(
            new Error(
              `MES mới trả ${loadedPage.entities.length}/${loadedPage.totalEntities} tác vụ${pagination?.error ? ` (${pagination.error})` : ''}. Cần tải đủ tất cả các trang trước khi tính Used quantity tổng.`
            ),
            { statusCode: 422 }
          );
        }

        if (foundWinner) {
          if (foundWinner.url) resolvedDataUrl = foundWinner.url;
          format = foundWinner.format;
          rawList = foundWinner.rawList;
          incrementalMergeMeta = foundWinner.incrementalMerge || null;
          lastDiagnostics.detectedFormat = format;
          lastDiagnostics.finalPath = foundWinner.finalPath;
          lastDiagnostics.contentType = foundWinner.contentType;
          if (lastDiagnostics.qcadooGrid) {
            lastDiagnostics.qcadooGrid.dataSource = foundWinner.dataSource;
          }
        } else {
          throw Object.assign(
            new Error(
              `Đăng nhập MES (${host}) thành công tại ${finalPath} nhưng chưa đọc được dữ liệu lưới có cột "Used quantity". Kiểm tra chi tiết tải lưới tại http://localhost:5560/api/mes/debug.`
            ),
            { statusCode: 422 }
          );
        }
      }

      syncStage = 'products';
      rawList = await enrichMesTasksWithProductTypes(rawList, { forceRefresh });
      const normalized = normalizeMesTasks(rawList);
      if (normalized.taskCount === 0) {
        throw Object.assign(
          new Error(
            `MES (${host}) trả về định dạng ${format.toUpperCase()} nhưng không có dòng nào chứa cột "Used quantity" (0 tasks). Kiểm tra lại MES_API_URL trong .env.`
          ),
          { statusCode: 422 }
        );
      }
      syncStage = 'scrap';
      const warehouseScrap = await loadQcadooScrapWarehouse({ forceRefresh });

      const finalTasks =
        incrementalMergeMeta && apiCache.payload?.tasks?.length > 0
          ? mergeIncrementalMesTasks(
              apiCache.payload.tasks,
              normalized.tasks,
              incrementalMergeMeta
            )
          : normalized.tasks;
      const wireTasks = compactTasksForWire(finalTasks);
      const totals =
        finalTasks === normalized.tasks
          ? {
              taskCount: normalized.taskCount,
              totalUsedQuantity: normalized.totalUsedQuantity,
              totalRemainingQuantity: normalized.totalRemainingQuantity,
              totalPlannedQuantity: normalized.totalPlannedQuantity,
            }
          : summarizeNormalizedTasks(finalTasks);

      lastDiagnostics.taskCount = totals.taskCount;
      lastDiagnostics.totalUsedQuantity = totals.totalUsedQuantity;
      lastDiagnostics.totalRemainingQuantity = totals.totalRemainingQuantity;
      lastDiagnostics.csvDiagnostics = normalized.summaryDiagnostics;
      lastDiagnostics.error = '';

      const nowTs = Date.now();
      const payload = {
        sourceMode: 'api',
        sourceLabel: `MES (.env · ${host} · ${format.toUpperCase()})`,
        apiConfigured: true,
        apiHost: host,
        fileName: '',
        note: '',
        tasks: wireTasks,
        taskCount: totals.taskCount,
        totalUsedQuantity: totals.totalUsedQuantity,
        totalRemainingQuantity: totals.totalRemainingQuantity,
        totalPlannedQuantity: totals.totalPlannedQuantity,
        warehouseScrapRollups: warehouseScrap.rollups,
        warehouseScrapItems: attachDivisionsToScrapItems(warehouseScrap.items || [], finalTasks),
        warehouseScrapWarehouseNumber: warehouseScrap.warehouseNumber,
        warehouseScrapAvailable: warehouseScrap.available,
        warehouseScrapFetchedAt: warehouseScrapFetchedAt || 0,
        cached: false,
        latencyMs: nowTs - startedAt,
        updatedAt: new Date(nowTs).toISOString(),
      };
      apiCache = {
        fetchedAt: nowTs,
        fullSyncedAt: incrementalMergeMeta && apiCache.fullSyncedAt > 0 ? apiCache.fullSyncedAt : nowTs,
        payload,
        compactPayload: buildCompactPayloadFromFull(payload),
      };
      syncStage = 'saving';
      consecutiveSyncFailures = 0;
      lastSyncError = '';
      lastSyncErrorAt = 0;
      saveDiskCache(apiCache);
      return payload;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastDiagnostics.error = msg;
      lastSyncError = msg;
      lastSyncErrorAt = Date.now();
      throw err;
    }
    });

    try {
      return await fetchInFlight;
    } finally {
      fetchInFlight = null;
      syncStage = 'idle';
      syncStartedAt = 0;
    }
  }

  async function destroy() {
    destroyed = true;
    if (backgroundSyncTimer) {
      clearTimeout(backgroundSyncTimer);
      backgroundSyncTimer = null;
    }
    if (typeof activeBrowserCleanup === 'function') {
      try {
        await activeBrowserCleanup();
      } catch {
        // ignore
      }
      activeBrowserCleanup = null;
    }
    if (!isFormSessionAlive()) {
      cookieJar.clear();
      sessionLoggedInAt = 0;
      return;
    }
    const { origin } = getApiParts();
    const cookieHeader = serializeCookieJar(cookieJar, config.cookie);
    cookieJar.clear();
    sessionLoggedInAt = 0;
    if (!origin || !cookieHeader) return;
    try {
      await sendSingleHttp(`${origin}/j_spring_security_logout`, {
        method: 'GET',
        headers: { Cookie: cookieHeader },
        strictTls,
        timeoutMs: 5000,
      });
    } catch {
      // Bỏ qua lỗi khi dọn phiên lúc tắt server
    }
  }

  function getSyncStatus() {
    const pg = lastDiagnostics.qcadooGrid?.pagination || null;
    const loadedEntities = Number(pg?.loadedEntities ?? lastDiagnostics.qcadooGrid?.loadedEntities ?? 0);
    const totalEntities = Number(pg?.totalEntities ?? lastDiagnostics.qcadooGrid?.totalEntities ?? 0);
    const stageLabels = {
      login: 'Đang đăng nhập máy chủ MES...',
      browser: 'Đang mở lưới Operational tasks và áp dụng bộ lọc All...',
      pagination:
        totalEntities > 0
          ? `Đang tải dữ liệu MES: ${loadedEntities.toLocaleString('vi-VN')} / ${totalEntities.toLocaleString('vi-VN')} dòng`
          : 'Đang tải các trang dữ liệu MES...',
      products: 'Đang nạp phân loại Thành phẩm / Bán thành phẩm từ danh mục Products...',
      scrap: 'Đang đồng bộ dữ liệu kho hủy...',
      saving: 'Đang lưu bộ nhớ đệm đĩa (các lần sau nạp dưới 1 giây)...',
      idle: '',
    };
    return {
      syncing: Boolean(fetchInFlight),
      stage: fetchInFlight ? syncStage : 'idle',
      stageLabel: fetchInFlight ? stageLabels[syncStage] || 'Đang đồng bộ dữ liệu MES...' : '',
      loadedEntities,
      totalEntities,
      requestedPages: Number(pg?.requestedPages || 0),
      elapsedMs: fetchInFlight && syncStartedAt > 0 ? Date.now() - syncStartedAt : 0,
      hasCachedData: Boolean(apiCache.payload && apiCache.payload.taskCount > 0),
      lastError: !fetchInFlight ? lastSyncError : '',
    };
  }

  async function getOperationalTasks({
    forceRefresh = false,
    compact = false,
    allowStaleFallback = true,
    nonBlocking = false,
    nonBlockingWaitMs = 2500,
  } = {}) {
    if (!config.apiUrl) {
      return {
        sourceMode: 'none',
        sourceLabel: 'Chưa cấu hình MES_API_URL trong .env',
        apiConfigured: false,
        apiHost: '',
        fileName: '',
        note: '',
        tasks: [],
        ...(compact
          ? { dailyRollups: [], stageWasteTasks: [], lookupMaps: { orderToDivision: {}, productToDivision: {} }, compact: true }
          : {}),
        warehouseScrapRollups: [],
        warehouseScrapItems: [],
        warehouseScrapWarehouseNumber: config.scrapWarehouseNumber,
        warehouseScrapAvailable: false,
        taskCount: 0,
        totalUsedQuantity: 0,
        totalRemainingQuantity: 0,
        totalPlannedQuantity: 0,
        cached: false,
        latencyMs: 0,
        updatedAt: '',
      };
    }

    const formatOut = (fullRes) => {
      if (!compact) return fullRes;
      const baseCompact =
        apiCache.compactPayload && apiCache.payload?.updatedAt === fullRes.updatedAt
          ? apiCache.compactPayload
          : buildCompactPayloadFromFull(fullRes);
      return {
        ...baseCompact,
        cached: Boolean(fullRes.cached),
        ...(fullRes.stale ? { stale: true } : {}),
        ...(fullRes.staleFallback ? { staleFallback: true } : {}),
        ...(fullRes.syncing ? { syncing: true } : {}),
        ...(fullRes.syncProgress ? { syncProgress: fullRes.syncProgress } : {}),
        ...(fullRes.note ? { note: fullRes.note } : {}),
      };
    };

    const ensureWarehouseScrap = async (fullRes) => {
      const cacheFresh = warehouseScrapFetchedAt > 0 && Date.now() - warehouseScrapFetchedAt < 10 * 60 * 1000;
      const hasPopulatedScrapItems =
        Array.isArray(fullRes.warehouseScrapItems) &&
        (fullRes.warehouseScrapItems.length > 0 || warehouseScrapFetchedAt > 0);
      if (fullRes.warehouseScrapAvailable && cacheFresh && hasPopulatedScrapItems) return fullRes;
      const warehouseScrap = await loadQcadooScrapWarehouse({ forceRefresh: !cacheFresh });
      if (!warehouseScrap.available) {
        if (fullRes.warehouseScrapAvailable) return fullRes;
        return {
          ...fullRes,
          warehouseScrapRollups: [],
          warehouseScrapItems: [],
          warehouseScrapWarehouseNumber: warehouseScrap.warehouseNumber || config.scrapWarehouseNumber,
          warehouseScrapAvailable: false,
        };
      }
      const rollups = warehouseScrap.rollups || [];
      const items = attachDivisionsToScrapItems(
        warehouseScrap.items || [],
        fullRes.tasks || [],
        apiCache.compactPayload?.lookupMaps || null
      );
      const changed =
        !fullRes.warehouseScrapAvailable ||
        fullRes.warehouseScrapWarehouseNumber !== warehouseScrap.warehouseNumber ||
        JSON.stringify(fullRes.warehouseScrapRollups || []) !== JSON.stringify(rollups) ||
        JSON.stringify(fullRes.warehouseScrapItems || []) !== JSON.stringify(items);
      const next = {
        ...fullRes,
        warehouseScrapRollups: rollups,
        warehouseScrapItems: items,
        warehouseScrapWarehouseNumber: warehouseScrap.warehouseNumber,
        warehouseScrapAvailable: true,
        warehouseScrapFetchedAt: warehouseScrapFetchedAt || 0,
        ...(changed || !warehouseScrap.cached ? { updatedAt: new Date().toISOString() } : {}),
      };
      if (apiCache.payload) {
        apiCache.payload = { ...apiCache.payload, ...next };
        apiCache.compactPayload = buildCompactPayloadFromFull(apiCache.payload);
        saveDiskCache(apiCache);
      }
      return next;
    };

    // Chế độ non-blocking cho giao diện trình duyệt:
    // - Nếu đã có cache -> trả ngay (<5ms)
    // - Nếu đang đồng bộ lần đầu mất vài phút -> không treo HTTP request đến mức timeout,
    //   trả ngay { syncing: true, syncProgress } để giao diện hiện thanh tiến độ trực tiếp và tự nạp ngay khi xong!
    if (nonBlocking) {
      const hasValidCache = Boolean(apiCache.payload && apiCache.payload.taskCount > 0);
      if (!hasValidCache && !fetchInFlight && !forceRefresh && lastSyncError && Date.now() - lastSyncErrorAt < 25_000) {
        throw Object.assign(new Error(lastSyncError), { statusCode: 502 });
      }
      if (hasValidCache && !forceRefresh) {
        const res = await fetchFromApi({ forceRefresh: false });
        // Không bao giờ chặn request trình duyệt chỉ để làm mới kho hủy khi đã có số liệu chi tiết sẵn -> trả ngay <5ms và cập nhật nền!
        const scrapFresh =
          warehouseScrapFetchedAt > 0 && Date.now() - warehouseScrapFetchedAt < 10 * 60 * 1000;
        const hasScrapItems =
          Array.isArray(res.warehouseScrapItems) &&
          (res.warehouseScrapItems.length > 0 || warehouseScrapFetchedAt > 0);
        if (res.warehouseScrapAvailable && hasScrapItems) {
          if (!scrapFresh) {
            refreshWarehouseScrapSnapshot().catch(() => {});
          }
          return formatOut(
            fetchInFlight ? { ...res, syncing: true, syncProgress: getSyncStatus() } : res
          );
        }
        const out = await ensureWarehouseScrap(res);
        return formatOut(
          fetchInFlight ? { ...out, syncing: true, syncProgress: getSyncStatus() } : out
        );
      }

      const wasAlreadyRunning = Boolean(fetchInFlight);
      const waitMs = wasAlreadyRunning ? 120 : Math.max(200, nonBlockingWaitMs);
      const pendingPromise = fetchFromApi({ forceRefresh });
      // Gắn catch phụ để tránh UnhandledPromiseRejection nếu chạy tiếp ở nền sau khi hết waitMs
      pendingPromise.catch(() => {});

      const WAIT_SENTINEL = Symbol('mes-still-syncing');
      let waitTimer = null;
      const raced = await Promise.race([
        pendingPromise,
        new Promise((resolve) => {
          waitTimer = setTimeout(() => resolve(WAIT_SENTINEL), waitMs);
        }),
      ]).finally(() => {
        if (waitTimer) clearTimeout(waitTimer);
      });

      if (raced !== WAIT_SENTINEL) {
        return formatOut(await ensureWarehouseScrap(raced));
      }

      if (hasValidCache) {
        return formatOut({
          ...apiCache.payload,
          cached: true,
          syncing: true,
          syncProgress: getSyncStatus(),
        });
      }

      const { host } = getApiParts();
      return {
        sourceMode: 'api',
        sourceLabel: 'Đang đồng bộ dữ liệu MES...',
        apiConfigured: true,
        apiHost: host,
        fileName: '',
        note: '',
        tasks: [],
        ...(compact
          ? { dailyRollups: [], stageWasteTasks: [], lookupMaps: { orderToDivision: {}, productToDivision: {} }, compact: true }
          : {}),
        warehouseScrapRollups: [],
        warehouseScrapItems: [],
        warehouseScrapWarehouseNumber: config.scrapWarehouseNumber,
        warehouseScrapAvailable: false,
        taskCount: 0,
        totalUsedQuantity: 0,
        totalRemainingQuantity: 0,
        totalPlannedQuantity: 0,
        cached: false,
        syncing: true,
        syncProgress: getSyncStatus(),
        latencyMs: 0,
        updatedAt: '',
      };
    }

    try {
      const res = await fetchFromApi({ forceRefresh });
      return formatOut(await ensureWarehouseScrap(res));
    } catch (err) {
      // Phục hồi duyên dáng (Zero Downtime): nếu MES tạm gián đoạn nhưng đang có bản đệm hợp lệ -> trả bản đệm an toàn thay vì làm trắng màn hình!
      if (allowStaleFallback && apiCache.payload && apiCache.payload.taskCount > 0) {
        const shortErr = err instanceof Error ? err.message.slice(0, 140) : 'MES tạm gián đoạn';
        return formatOut(await ensureWarehouseScrap({
          ...apiCache.payload,
          cached: true,
          staleFallback: true,
          note: `Đang dùng bản đệm ổn định (${shortErr})`,
        }));
      }
      throw err;
    }
  }

  /**
   * Luồng tải siêu nhẹ CHỈ lấy các dòng có Wastes > 0 trên MES Operational tasks (~115 dòng = 1 trang)
   * cho trang Hàng lỗi công đoạn — bao gồm đầy đủ cả Thành phẩm và Bán thành phẩm (ngoài Final product),
   * KHÔNG tải 102.462 dòng wastes=0, KHÔNG tải 10.000 danh mục Products hay kho hủy.
   */
  async function fetchStageWasteTasks({ forceRefresh = false } = {}) {
    const { host, path: apiPath } = getApiParts();
    if (!config.apiUrl || !host) {
      throw Object.assign(
        new Error('Chưa cấu hình MES_API_URL trong file .env.'),
        { statusCode: 400 }
      );
    }

    if (stageWasteCache.payload) {
      const age = Date.now() - stageWasteCache.fetchedAt;
      if (!forceRefresh && age < config.cacheTtlMs) {
        return { ...stageWasteCache.payload, cached: true };
      }
      if (forceRefresh && age < MES_MANUAL_REFRESH_COOLDOWN_MS) {
        return { ...stageWasteCache.payload, cached: true };
      }
      if (!forceRefresh && age < MES_STALE_MAX_AGE_MS) {
        if (!stageWasteInFlight && Date.now() - stageWasteLastBgFailAt >= MES_SWR_FAIL_COOLDOWN_MS) {
          fetchStageWasteTasks({ forceRefresh: true }).then(
            () => {
              stageWasteLastBgFailAt = 0;
            },
            () => {
              stageWasteLastBgFailAt = Date.now();
            }
          );
        }
        return {
          ...stageWasteCache.payload,
          cached: true,
          ...(stageWasteInFlight || fetchInFlight ? { stale: true } : {}),
        };
      }
    }

    // Nếu kho đầy đủ 102k dòng đang có sẵn và còn tươi -> trích trực tiếp stageWasteTasks (<5ms)
    if (!forceRefresh && apiCache.payload && apiCache.payload.taskCount > 0) {
      const fullAge = Date.now() - apiCache.fetchedAt;
      if (fullAge < config.cacheTtlMs) {
        const bundle = apiCache.compactPayload || buildCompactPayloadFromFull(apiCache.payload);
        const list = Array.isArray(bundle?.stageWasteTasks) ? bundle.stageWasteTasks : [];
        const totalWastes = roundMesQty(list.reduce((s, r) => s + (Number(r.wastes) || 0), 0));
        return {
          sourceMode: 'api',
          sourceLabel: `MES NG > 0 (${host})`,
          apiConfigured: true,
          apiHost: host,
          stageWasteTasks: list,
          wasteTaskCount: list.length,
          totalWastes,
          cached: true,
          latencyMs: 0,
          updatedAt: apiCache.payload.updatedAt || new Date().toISOString(),
        };
      }
    }

    if (stageWasteInFlight) {
      return stageWasteInFlight;
    }

    // Nếu luồng đồng bộ đầy đủ đang chạy -> KHÔNG xen ngang vào cùng phiên JSESSIONID Qcadoo!
    // (Nếu đã có cache Wastes -> trả ngay cache; nếu chưa có -> đợi luồng chính xong rồi trích <5ms!)
    if (fetchInFlight && !forceRefresh && stageWasteCache.payload && stageWasteCache.payload.wasteTaskCount > 0) {
      return { ...stageWasteCache.payload, cached: true, stale: true };
    }

    const startedAt = Date.now();
    const diag = {
      strategy: '',
      filterKey: '',
      totalEntities: 0,
      loadedEntities: 0,
      pages: 0,
      elapsedMs: 0,
      error: '',
      checkedAt: new Date().toISOString(),
    };
    lastStageWasteDiagnostics = diag;

    stageWasteInFlight = runSerializedMesOp(async () => {
      try {
        // Nếu luồng đồng bộ đầy đủ vừa hoàn tất trước lượt này -> trích ngay Wastes > 0 (<5ms), không cần gọi thêm MES!
        if (!forceRefresh && apiCache.payload && apiCache.payload.taskCount > 0 && Date.now() - apiCache.fetchedAt < config.cacheTtlMs) {
          const bundle = apiCache.compactPayload || buildCompactPayloadFromFull(apiCache.payload);
          const list = Array.isArray(bundle?.stageWasteTasks) ? bundle.stageWasteTasks : [];
          const totalWastes = roundMesQty(list.reduce((s, r) => s + (Number(r.wastes) || 0), 0));
          const nowTs = Date.now();
          diag.strategy = 'derived-from-full-sync';
          diag.totalEntities = list.length;
          diag.loadedEntities = list.length;
          diag.elapsedMs = nowTs - startedAt;
          const derivedPayload = {
            sourceMode: 'api',
            sourceLabel: `MES NG > 0 (${host})`,
            apiConfigured: true,
            apiHost: host,
            stageWasteTasks: list,
            wasteTaskCount: list.length,
            totalWastes,
            cached: true,
            latencyMs: nowTs - startedAt,
            updatedAt: apiCache.payload.updatedAt || new Date(nowTs).toISOString(),
          };
          stageWasteCache = { fetchedAt: nowTs, payload: derivedPayload };
          saveStageWasteDiskCache(stageWasteCache);
          return derivedPayload;
        }

        const targetUrl = resolvedDataUrl || config.apiUrl;
        const isQcadooPageUrl = /\/page\/[^/]+\/[^/.]+\.html(?:$|\?)/i.test(targetUrl);
        const basicHeaders = buildBasicHeaders();

        if (isQcadooPageUrl && !isFormSessionAlive() && config.username && config.password) {
          try {
            await performFormLogin(null);
          } catch {
            // fallback to Basic Auth / login redirect below
          }
        }

        let res = await fetchWithRedirects(targetUrl, {
          method: 'GET',
          headers: isFormSessionAlive() ? {} : basicHeaders,
          cookieJar,
          extraCookie: config.cookie,
          strictTls,
          timeoutMs: 25000,
        });

        const needsFormLogin =
          res.status === 401 ||
          res.status === 403 ||
          isHtmlLoginDocument(res.bodyText, res.finalUrl);

        if (needsFormLogin && config.username && config.password) {
          await performFormLogin(res);
          res = await fetchWithRedirects(targetUrl, {
            method: 'GET',
            headers: {},
            cookieJar,
            extraCookie: config.cookie,
            strictTls,
            timeoutMs: 25000,
          });
        }

        if (res.status < 200 || res.status >= 300 || isHtmlLoginDocument(res.bodyText, res.finalUrl)) {
          throw Object.assign(
            new Error(`MES (${host}) từ chối truy cập hoặc trả về HTTP ${res.status} tại ${apiPath}.`),
            { statusCode: res.status === 401 || res.status === 403 ? res.status : 502 }
          );
        }

        let { format, rawList } = parseMesPayload(res);

        if (format === 'html-no-table') {
          const qGrid = extractQcadooGridConfig(res.bodyText, res.finalUrl);
          if (!qGrid) {
            throw Object.assign(
              new Error('Không tìm thấy cấu hình lưới Qcadoo Operational tasks trên MES.'),
              { statusCode: 422 }
            );
          }

          const postWastePage = async (stateObj, { gridPath, eventComponent, firstEntity = 0, maxEntities = 500, filterKey = '', sanitized = false }) => {
            const baseState = sanitized ? sanitizeQcadooComponentState(stateObj) : stateObj;
            const reqComp = JSON.parse(JSON.stringify(baseState));
            const content = getQcadooOperationalTasksContent(reqComp, gridPath);
            if (!content) return { ok: false, expired: false, error: 'missing-grid-content' };
            content.firstEntity = firstEntity;
            content.maxEntities = maxEntities;
            if (filterKey) {
              content.filtersEnabled = true;
              content.filters = {
                ...(content.filters && typeof content.filters === 'object' ? content.filters : {}),
                [filterKey]: '>0',
              };
            }
            const postRes = await fetchWithRedirects(qGrid.pagePostUrl, {
              method: 'POST',
              headers: {
                ...(isFormSessionAlive() ? {} : basicHeaders),
                'Content-Type': 'application/json; charset=UTF-8',
                Accept: 'application/json, text/plain, */*',
                'X-Requested-With': 'XMLHttpRequest',
                Referer: res.finalUrl,
              },
              body: JSON.stringify({
                components: reqComp,
                event: { name: 'refresh', component: eventComponent, args: [] },
              }),
              cookieJar,
              extraCookie: config.cookie,
              strictTls,
              timeoutMs: 25000,
            });
            const expired =
              postRes.status === 401 ||
              postRes.status === 403 ||
              isHtmlLoginDocument(postRes.bodyText, postRes.finalUrl);
            if (expired) return { ok: false, expired: true, postRes };
            if (postRes.status < 200 || postRes.status >= 300) {
              return { ok: false, expired: false, error: `HTTP ${postRes.status}` };
            }
            let json = null;
            try {
              json = JSON.parse(postRes.bodyText);
            } catch {
              return { ok: false, expired: false, error: 'non-json' };
            }
            const page = extractQcadooOperationalTasksPage(json, qGrid.viewName);
            if (!page) return { ok: false, expired: false, error: 'no-grid-page' };
            return { ok: true, page, reqComp, responseJson: json };
          };

          const isVerifiedWastePage = (page) => {
            if (!page) return false;
            const total = Math.max(page.totalEntities || 0, page.entities.length);
            if (total > 10000) return false; // Chưa áp dụng được lọc Wastes >0 (còn nguyên 102k dòng)
            if (page.entities.length === 0) return total === 0;
            return page.entities.every((e) => parseFlexibleNumber(findFieldValue(e, 'wastes')) > 0);
          };

          const loadAllPagesFromWasteContext = async (ctx, filterKeysToTry) => {
            const gPath = ctx.detectedGridPath || qGrid.viewComponent;
            const evComp = ctx.gridEventComponent || qGrid.viewComponent;
            const keys = Array.isArray(filterKeysToTry) && filterKeysToTry.length > 0 ? filterKeysToTry : [''];

            for (const fk of keys) {
              let attempt = await postWastePage(ctx.componentState, {
                gridPath: gPath,
                eventComponent: evComp,
                firstEntity: 0,
                maxEntities: 500,
                filterKey: fk,
                sanitized: Boolean(ctx.useSanitizedState),
              });
              if (!attempt.ok && attempt.expired && config.username && config.password) {
                await performFormLogin(attempt.postRes, { forceRelogin: true });
                await fetchWithRedirects(targetUrl, {
                  method: 'GET',
                  headers: {},
                  cookieJar,
                  extraCookie: config.cookie,
                  strictTls,
                  timeoutMs: 20000,
                });
                attempt = await postWastePage(ctx.componentState, {
                  gridPath: gPath,
                  eventComponent: evComp,
                  firstEntity: 0,
                  maxEntities: 500,
                  filterKey: fk,
                  sanitized: Boolean(ctx.useSanitizedState),
                });
              }
              if (!attempt.ok && !ctx.useSanitizedState) {
                attempt = await postWastePage(ctx.componentState, {
                  gridPath: gPath,
                  eventComponent: evComp,
                  firstEntity: 0,
                  maxEntities: 500,
                  filterKey: fk,
                  sanitized: true,
                });
              }
              if (!attempt.ok || !isVerifiedWastePage(attempt.page)) continue;

              const allRows = [...attempt.page.entities];
              const seenIds = new Set(allRows.map((x) => (x?.id != null ? String(x.id) : '')).filter(Boolean));
              let offset = attempt.page.firstEntity + attempt.page.entities.length;
              const total = Math.max(attempt.page.totalEntities || 0, allRows.length);
              let pages = 1;
              while (offset < total && pages < 25) {
                const nextTry = await postWastePage(attempt.reqComp, {
                  gridPath: gPath,
                  eventComponent: evComp,
                  firstEntity: offset,
                  maxEntities: 500,
                  filterKey: '',
                  sanitized: false,
                });
                if (!nextTry.ok || !nextTry.page?.entities?.length) break;
                for (const row of nextTry.page.entities) {
                  const idKey = row?.id != null ? String(row.id) : '';
                  if (idKey && seenIds.has(idKey)) continue;
                  if (idKey) seenIds.add(idKey);
                  allRows.push(row);
                }
                pages += 1;
                offset = nextTry.page.firstEntity + nextTry.page.entities.length;
              }
              diag.filterKey = fk || 'saved-waste-state';
              diag.totalEntities = total;
              diag.loadedEntities = allRows.length;
              diag.pages = pages;
              wasteGridContext = {
                pagePostUrl: qGrid.pagePostUrl,
                detectedGridPath: gPath,
                gridEventComponent: evComp,
                componentState: attempt.reqComp,
                useSanitizedState: false,
                desiredFilter: config.desiredFilter,
              };
              return { ok: true, rows: allRows };
            }
            return { ok: false, rows: [] };
          };

          let wasteRows = null;

          // Hướng 1 (0.5s, 0 Edge): dùng lại wasteGridContext đã lưu từ lần lọc Wastes >0 trước
          if (
            wasteGridContext &&
            wasteGridContext.pagePostUrl === qGrid.pagePostUrl &&
            wasteGridContext.componentState
          ) {
            const fastA = await loadAllPagesFromWasteContext(wasteGridContext, ['']);
            if (fastA.ok) {
              diag.strategy = 'pure-http:saved-waste-context';
              wasteRows = fastA.rows;
            }
          }

          // Hướng 2 (0.5s, 0 Edge): dùng cachedGridContext ("All") + ghép bộ lọc wastesQuantity: '>0'
          if (
            !wasteRows &&
            cachedGridContext &&
            cachedGridContext.pagePostUrl === qGrid.pagePostUrl &&
            cachedGridContext.componentState &&
            String(cachedGridContext.desiredFilter || '').trim().toLowerCase() ===
              String(config.desiredFilter || '').trim().toLowerCase()
          ) {
            const fastB = await loadAllPagesFromWasteContext(cachedGridContext, ['wastesQuantity', 'wastes', 'ngQuantity', 'ng']);
            if (fastB.ok) {
              diag.strategy = 'pure-http:all-context-plus-waste-filter';
              wasteRows = fastB.rows;
            }
          }

          // Hướng 3 (chỉ chạy 1 lần đầu ~15-18s): Edge mở bộ lọc "All" + điền ">0" vào cột Wastes,
          // lưu lại wasteGridContext để mọi lần sau chạy pure-HTTP 0.5s!
          if (!wasteRows) {
            const canUseBrowser =
              config.browserMode !== 'false' && Boolean(detectLocalBrowserBinary(config.browserPath));
            if (!canUseBrowser) {
              throw Object.assign(
                new Error('Cần Microsoft Edge/Chromium ở lần đồng bộ đầu tiên để kích hoạt bộ lọc NG > 0 trên MES.'),
                { statusCode: 422 }
              );
            }
            const browserRes = await collectQcadooMesViaBrowser({
              targetUrl: res.finalUrl || targetUrl,
              username: config.username,
              password: config.password,
              cookieJar,
              extraCookie: config.cookie,
              strictTls,
              browserPath: config.browserPath,
              desiredFilter: config.desiredFilter,
              columnFilter: { column: 'wastesQuantity', columns: ['wastesQuantity', 'wastes', 'ngQuantity', 'ng'], label: 'ng', labels: ['ng', 'wastes'], value: '>0' },
              parseDelimitedText,
              parseHtmlTableWithRemaining,
              normalizeMesTasks,
              extractArrayFromMesJson,
              findQcadooGridInJson,
              decodeResponseBuffer,
              fetchWithRedirects,
              onRegisterActiveProcess: (cleanupFn) => {
                activeBrowserCleanup = cleanupFn;
              },
              timeoutMs: 45000,
            });
            lastDiagnostics.browserCollector = browserRes.diagnostics;
            if (cookieJar.size > 0 && !sessionLoggedInAt) sessionLoggedInAt = Date.now();

            let capturedState = null;
            let responseState = null;
            if (browserRes.partialXhr?.postData) {
              try {
                const parsedPost = JSON.parse(browserRes.partialXhr.postData);
                if (parsedPost?.components) capturedState = normalizeQcadooComponentState(parsedPost);
              } catch {
                // ignore
              }
            }
            if (browserRes.partialXhr?.responseStateJson) {
              try {
                const normResp = normalizeQcadooComponentState(browserRes.partialXhr.responseStateJson);
                if (normResp) responseState = sanitizeQcadooComponentState(normResp);
              } catch {
                // ignore
              }
            }
            const gPath = browserRes.partialXhr?.gridComponentPath || qGrid.viewComponent;
            const evComp = qGrid.viewComponent || gPath;
            const bestState = capturedState || responseState;

            if (browserRes.ok && Array.isArray(browserRes.rawList) && browserRes.rawList.length <= 10000) {
              // Edge đã trả trọn gói trong 1 trang (VD: <= 30 dòng Wastes > 0)
              wasteRows = browserRes.rawList;
              diag.strategy = 'edge:single-page-wastes';
              diag.loadedEntities = wasteRows.length;
              diag.totalEntities = wasteRows.length;
              diag.pages = 1;
              if (bestState) {
                wasteGridContext = {
                  pagePostUrl: qGrid.pagePostUrl,
                  detectedGridPath: gPath,
                  gridEventComponent: evComp,
                  componentState: bestState,
                  useSanitizedState: false,
                  desiredFilter: config.desiredFilter,
                };
              }
            } else if (browserRes.partialXhr?.gridPage && bestState) {
              const page = browserRes.partialXhr.gridPage;
              if (isVerifiedWastePage(page)) {
                // Edge đã áp dụng thành công lọc Wastes >0 (VD: 115 dòng, trang đầu 30 dòng) -> 1 POST 500 dòng lấy trọn bộ!
                const ctx = {
                  pagePostUrl: qGrid.pagePostUrl,
                  detectedGridPath: gPath,
                  gridEventComponent: evComp,
                  componentState: bestState,
                  useSanitizedState: false,
                  desiredFilter: config.desiredFilter,
                };
                const fetched = await loadAllPagesFromWasteContext(ctx, ['']);
                if (fetched.ok) {
                  diag.strategy = 'edge-plus-1post:wastes';
                  wasteRows = fetched.rows;
                } else if (responseState) {
                  const fetchedResp = await loadAllPagesFromWasteContext(
                    { ...ctx, componentState: responseState },
                    ['wastesQuantity', 'wastes', 'ngQuantity', 'ng']
                  );
                  if (fetchedResp.ok) {
                    diag.strategy = 'edge-plus-1post:wastes-resp-state';
                    wasteRows = fetchedResp.rows;
                  }
                }
              } else {
                // Edge đã chuyển xong bộ lọc "All" (102k dòng) -> lưu lại cachedGridContext và áp lọc Wastes >0 bằng 1 POST HTTP!
                cachedGridContext = {
                  pagePostUrl: qGrid.pagePostUrl,
                  detectedGridPath: gPath,
                  gridEventComponent: evComp,
                  componentState: responseState || bestState,
                  useSanitizedState: false,
                  effectivePageSize: 500,
                  desiredFilter: config.desiredFilter,
                };
                const fetchedFromAll = await loadAllPagesFromWasteContext(cachedGridContext, [
                  'wastesQuantity',
                  'wastes',
                  'ngQuantity',
                  'ng',
                ]);
                if (fetchedFromAll.ok) {
                  diag.strategy = 'edge-all-plus-1post:wastes';
                  wasteRows = fetchedFromAll.rows;
                }
              }
            }
          }

          if (!wasteRows) {
            throw Object.assign(
              new Error('Không lọc được các dòng NG > 0 trực tiếp trên lưới MES Operational tasks.'),
              { statusCode: 422 }
            );
          }
          rawList = wasteRows;
        }

        // Gắn phân loại vật tư nếu đã có sẵn trong RAM (KHÔNG tải lại 10.000 sản phẩm!)
        const hasCachedTypes = Object.keys(cachedProductTypes).length > 0;
        const normalized = normalizeMesTasks(rawList);
        const stageWasteTasks = normalized.tasks
          .filter((t) => Boolean(t) && !isExcludedMesTaskState(t.state) && (Number(t.wastes) || 0) > 0)
          .map((t) => {
            const pKey = normalizeProductNumber(t.productNumber);
            const matType =
              String(t.globalTypeOfMaterial || '').trim() ||
              (hasCachedTypes && pKey ? String(cachedProductTypes[pKey] || '').trim() : '');
            return {
              ...(t.id ? { id: String(t.id) } : {}),
              date: getTaskReferenceDate(t),
              start: String(t.start || ''),
              finish: String(t.finish || ''),
              name: String(t.name || '').trim(),
              division: String(t.division || '').trim(),
              productionLine: String(t.productionLine || '').trim(),
              workstation: String(t.workstation || '').trim(),
              orderNumber: String(t.orderNumber || '').trim(),
              productNumber: String(t.productNumber || '').trim(),
              productName: String(t.productName || '').trim(),
              globalTypeOfMaterial: matType,
              operationLevel: String(t.operationLevel || '').trim(),
              plannedQuantity: roundMesQty(t.plannedQuantity),
              usedQuantity: roundMesQty(t.usedQuantity),
              wastes: roundMesQty(t.wastes),
              remainingQuantity: roundMesQty(t.remainingQuantity),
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

        const totalWastes = roundMesQty(stageWasteTasks.reduce((s, r) => s + r.wastes, 0));
        const nowTs = Date.now();
        diag.loadedEntities = stageWasteTasks.length;
        diag.elapsedMs = nowTs - startedAt;
        diag.error = '';

        const payload = {
          sourceMode: 'api',
          sourceLabel: `MES NG > 0 (${host})`,
          apiConfigured: true,
          apiHost: host,
          stageWasteTasks,
          wasteTaskCount: stageWasteTasks.length,
          totalWastes,
          cached: false,
          latencyMs: nowTs - startedAt,
          updatedAt: new Date(nowTs).toISOString(),
        };
        stageWasteCache = { fetchedAt: nowTs, payload };
        saveStageWasteDiskCache(stageWasteCache);
        console.log(
          `[QC Dashboard] MES Hàng lỗi công đoạn (Wastes > 0): ${stageWasteTasks.length} lệnh (${totalWastes.toLocaleString('vi-VN')} Wastes) trong ${(payload.latencyMs / 1000).toFixed(1)}s [${diag.strategy || format}]`
        );
        return payload;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        diag.error = msg;
        diag.elapsedMs = Date.now() - startedAt;
        throw err;
      }
    });

    try {
      return await stageWasteInFlight;
    } finally {
      stageWasteInFlight = null;
    }
  }

  async function getStageWasteTasks({ forceRefresh = false, allowStaleFallback = true } = {}) {
    if (!config.apiUrl) {
      return {
        sourceMode: 'none',
        sourceLabel: 'Chưa cấu hình MES_API_URL trong .env',
        apiConfigured: false,
        apiHost: '',
        stageWasteTasks: [],
        wasteTaskCount: 0,
        totalWastes: 0,
        cached: false,
        latencyMs: 0,
        updatedAt: '',
      };
    }
    try {
      return await fetchStageWasteTasks({ forceRefresh });
    } catch (err) {
      if (allowStaleFallback && stageWasteCache.payload) {
        return {
          ...stageWasteCache.payload,
          cached: true,
          staleFallback: true,
        };
      }
      throw err;
    }
  }

  async function loadQcadooNgLocations() {
    const fallbackList = DEFAULT_MES_NG_WAREHOUSES.map((w) => ({ ...w }));
    try {
      const { origin } = getApiParts();
      if (!origin) return fallbackList;
      if (!isFormSessionAlive() && config.username && config.password) await performFormLogin(null);

      const pageUrl = `${origin}/page/materialFlow/locationsList.html?iframe=true`;
      const pageRes = await fetchWithRedirects(pageUrl, {
        method: 'GET',
        headers: isFormSessionAlive() ? {} : buildBasicHeaders(),
        cookieJar,
        extraCookie: config.cookie,
        strictTls,
        timeoutMs: 20000,
      });
      if (pageRes.status < 200 || pageRes.status >= 300 || isHtmlLoginDocument(pageRes.bodyText, pageRes.finalUrl)) {
        return fallbackList;
      }

      const locGrid = extractQcadooGridConfig(pageRes.bodyText, pageRes.finalUrl);
      if (!locGrid) return fallbackList;

      const candidates = [
        ...locGrid.componentRefs.filter(
          (c) =>
            c.startsWith('window.mainTab.') &&
            c !== 'window.mainTab' &&
            c !== locGrid.viewComponent &&
            /location/i.test(c)
        ),
        locGrid.viewComponent,
      ].filter(Boolean);
      const componentPath = [...new Set(candidates)][0] || locGrid.viewComponent;
      const compName = componentPath.split('.').filter(Boolean).pop() || locGrid.viewName;

      const buildLocState = (baseState, filterKey = 'number') => {
        const state = JSON.parse(JSON.stringify(baseState || locGrid.initialComponents || {}));
        if (!state.window) state.window = { enabled: true, visible: true, permanentlyDisabled: false };
        let node = state.window;
        for (const part of String(componentPath).split('.').filter(Boolean).slice(1)) {
          if (!node.components || typeof node.components !== 'object') node.components = {};
          if (!node.components[part] || typeof node.components[part] !== 'object') {
            node.components[part] = { enabled: true, visible: true, permanentlyDisabled: false };
          }
          node = node.components[part];
        }
        if (!node.content || typeof node.content !== 'object') node.content = {};
        node.content.firstEntity = 0;
        node.content.maxEntities = 200;
        node.content.filtersEnabled = Boolean(filterKey);
        node.content.filters = filterKey ? { [filterKey]: 'ng' } : {};
        return state;
      };

      let stateRes = await fetchWithRedirects(locGrid.pagePostUrl, {
        method: 'POST',
        headers: {
          ...(isFormSessionAlive() ? {} : buildBasicHeaders()),
          'Content-Type': 'application/json; charset=UTF-8',
          Accept: 'application/json, text/plain, */*',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: pageRes.finalUrl,
        },
        body: JSON.stringify({
          components: buildLocState(locGrid.initialComponents, 'number'),
          event: { name: 'refresh', component: componentPath, args: [] },
        }),
        cookieJar,
        extraCookie: config.cookie,
        strictTls,
        timeoutMs: 20000,
      });

      let found = null;
      if (stateRes.status >= 200 && stateRes.status < 300) {
        try {
          found = findQcadooGridInJson(JSON.parse(stateRes.bodyText), compName);
        } catch {
          found = null;
        }
      }
      if (!found?.page) {
        const initRes = await fetchWithRedirects(locGrid.pagePostUrl, {
          method: 'POST',
          headers: {
            ...(isFormSessionAlive() ? {} : buildBasicHeaders()),
            'Content-Type': 'application/json; charset=UTF-8',
            Accept: 'application/json, text/plain, */*',
            'X-Requested-With': 'XMLHttpRequest',
            Referer: pageRes.finalUrl,
          },
          body: JSON.stringify({
            components: locGrid.initialComponents || {},
            event: { name: 'initialize' },
          }),
          cookieJar,
          extraCookie: config.cookie,
          strictTls,
          timeoutMs: 20000,
        });
        if (initRes.status >= 200 && initRes.status < 300) {
          const initState = normalizeQcadooComponentState(JSON.parse(initRes.bodyText));
          stateRes = await fetchWithRedirects(locGrid.pagePostUrl, {
            method: 'POST',
            headers: {
              ...(isFormSessionAlive() ? {} : buildBasicHeaders()),
              'Content-Type': 'application/json; charset=UTF-8',
              Accept: 'application/json, text/plain, */*',
              'X-Requested-With': 'XMLHttpRequest',
              Referer: pageRes.finalUrl,
            },
            body: JSON.stringify({
              components: buildLocState(initState, 'number'),
              event: { name: 'refresh', component: componentPath, args: [] },
            }),
            cookieJar,
            extraCookie: config.cookie,
            strictTls,
            timeoutMs: 20000,
          });
          if (stateRes.status >= 200 && stateRes.status < 300) {
            try {
              found = findQcadooGridInJson(JSON.parse(stateRes.bodyText), compName);
            } catch {
              found = null;
            }
          }
        }
      }

      const byCode = new Map(fallbackList.map((w) => [w.code.toUpperCase(), { ...w }]));
      const rows = found?.page?.entities || [];
      for (const row of rows) {
        const code = String(findFieldValue(row, 'warehouseNumber') ?? findFieldValue(row, 'resourceNumber') ?? '').trim();
        if (!isIncludedNgWarehouse(code)) continue;
        const name = String(findFieldValue(row, 'locationName') ?? '').trim();
        const key = code.toUpperCase();
        const prev = byCode.get(key);
        if (prev) {
          if (name) prev.name = name;
        } else {
          byCode.set(key, { code, name: name || code });
        }
      }
      return Array.from(byCode.values()).sort((a, b) => a.code.localeCompare(b.code));
    } catch {
      return fallbackList;
    }
  }

  async function fetchNgMaterials({ forceRefresh = false } = {}) {
    const { host } = getApiParts();
    if (!config.apiUrl || !host) {
      throw Object.assign(
        new Error('Chưa cấu hình MES_API_URL trong file .env.'),
        { statusCode: 400 }
      );
    }

    if (ngMaterialsCache.payload) {
      const age = Date.now() - ngMaterialsCache.fetchedAt;
      if (!forceRefresh && age < config.cacheTtlMs) {
        return { ...ngMaterialsCache.payload, cached: true };
      }
      if (forceRefresh && age < MES_MANUAL_REFRESH_COOLDOWN_MS) {
        return { ...ngMaterialsCache.payload, cached: true };
      }
      if (!forceRefresh && age < MES_STALE_MAX_AGE_MS) {
        if (!ngMaterialsInFlight && Date.now() - ngMaterialsLastBgFailAt >= MES_SWR_FAIL_COOLDOWN_MS) {
          fetchNgMaterials({ forceRefresh: true }).then(
            () => {
              ngMaterialsLastBgFailAt = 0;
            },
            () => {
              ngMaterialsLastBgFailAt = Date.now();
            }
          );
        }
        return {
          ...ngMaterialsCache.payload,
          cached: true,
          ...(ngMaterialsInFlight ? { stale: true } : {}),
        };
      }
    }

    if (ngMaterialsInFlight) return ngMaterialsInFlight;

    const startedAt = Date.now();
    const diag = {
      pagePath: '/page/materialFlowResources/resourcesList.html',
      warehousePrefix: 'NG',
      excludedWarehouses: ['NG_NewMD'],
      materialFilter: 'Material (01component)',
      status: 0,
      component: '',
      filterKey: '',
      totalEntities: 0,
      loadedEntities: 0,
      matchedItems: 0,
      excludedNewMdCount: 0,
      excludedNonMaterialCount: 0,
      totalQuantity: 0,
      pages: 0,
      elapsedMs: 0,
      error: '',
      checkedAt: new Date().toISOString(),
    };
    lastNgMaterialsDiagnostics = diag;

    ngMaterialsInFlight = runSerializedMesOp(async () => {
      try {
        const { origin } = getApiParts();
        if (!origin) throw new Error('MES origin unavailable');
        if (!isFormSessionAlive() && config.username && config.password) await performFormLogin(null);

        const warehouses = await loadQcadooNgLocations();

        const pageUrl = `${origin}/page/materialFlowResources/resourcesList.html?iframe=true`;
        const pageRes = await fetchWithRedirects(pageUrl, {
          method: 'GET',
          headers: isFormSessionAlive() ? {} : buildBasicHeaders(),
          cookieJar,
          extraCookie: config.cookie,
          strictTls,
          timeoutMs: 25000,
        });
        diag.status = pageRes.status;
        if (pageRes.status < 200 || pageRes.status >= 300 || isHtmlLoginDocument(pageRes.bodyText, pageRes.finalUrl)) {
          throw new Error(`Resources page returned HTTP ${pageRes.status}`);
        }

        const resourcesGrid = extractQcadooGridConfig(pageRes.bodyText, pageRes.finalUrl);
        if (!resourcesGrid) throw new Error('Resources page did not expose Qcadoo grid config');
        const gridCandidates = [
          ...resourcesGrid.componentRefs.filter(
            (component) =>
              component.startsWith('window.mainTab.') &&
              component !== 'window.mainTab' &&
              component !== resourcesGrid.viewComponent &&
              /resource/i.test(component)
          ),
          resourcesGrid.viewComponent,
        ];
        const uniqueCandidates = [...new Set(gridCandidates.filter(Boolean))];
        const pageSize = 500;
        const maxEntities = 5000;

        const buildGridState = (baseState, componentPath, firstEntity, filterKey = 'locationNumber') => {
          const state = JSON.parse(JSON.stringify(baseState || resourcesGrid.initialComponents || {}));
          if (!state.window) state.window = { enabled: true, visible: true, permanentlyDisabled: false };
          let node = state.window;
          const parts = String(componentPath || resourcesGrid.viewComponent).split('.').filter(Boolean).slice(1);
          for (const part of parts) {
            if (!node.components || typeof node.components !== 'object') node.components = {};
            if (!node.components[part] || typeof node.components[part] !== 'object') {
              node.components[part] = { enabled: true, visible: true, permanentlyDisabled: false };
            }
            node = node.components[part];
          }
          if (!node.content || typeof node.content !== 'object') node.content = {};
          node.content.firstEntity = firstEntity;
          node.content.maxEntities = pageSize;
          node.content.filtersEnabled = Boolean(filterKey);
          node.content.filters = filterKey
            ? {
                ...(node.content.filters && typeof node.content.filters === 'object' ? node.content.filters : {}),
                [filterKey]: 'ng',
              }
            : {};
          if (!Array.isArray(node.content.order)) node.content.order = [{ column: 'date', direction: 'desc' }];
          return state;
        };

        const postGridEvent = async (components, component, event = 'refresh') => {
          const response = await fetchWithRedirects(resourcesGrid.pagePostUrl, {
            method: 'POST',
            headers: {
              ...(isFormSessionAlive() ? {} : buildBasicHeaders()),
              'Content-Type': 'application/json; charset=UTF-8',
              Accept: 'application/json, text/plain, */*',
              'X-Requested-With': 'XMLHttpRequest',
              Referer: pageRes.finalUrl,
            },
            body: JSON.stringify({
              components,
              event: event === 'initialize' ? { name: 'initialize' } : { name: 'refresh', component, args: [] },
            }),
            cookieJar,
            extraCookie: config.cookie,
            strictTls,
            timeoutMs: 30000,
          });
          if (response.status < 200 || response.status >= 300 || isHtmlLoginDocument(response.bodyText, response.finalUrl)) {
            throw new Error(`Resources grid returned HTTP ${response.status}`);
          }
          const json = JSON.parse(response.bodyText);
          const found = findQcadooGridInJson(json, component.split('.').filter(Boolean).pop() || resourcesGrid.viewName);
          return {
            page: found?.page || null,
            gridPath: found?.componentPath || component,
            state: normalizeQcadooComponentState(json),
          };
        };

        let loaded = null;
        let activeComponent = '';
        let activeFilterKey = '';
        let lastError = '';
        let oversizedResult = null;
        for (const component of uniqueCandidates) {
          for (const filterKey of ['locationNumber', 'warehouseNumber', 'warehouse', 'warehouseNumber_filter']) {
            try {
              const state = buildGridState(resourcesGrid.initialComponents, component, 0, filterKey);
              let result = await postGridEvent(state, component);
              if (!result.page) {
                const initialized = await postGridEvent(resourcesGrid.initialComponents, component, 'initialize');
                result = await postGridEvent(
                  buildGridState(initialized.state || resourcesGrid.initialComponents, component, 0, filterKey),
                  component
                );
              }
              if (result.page) {
                const returnedTotal = Math.max(result.page.totalEntities || 0, result.page.entities.length);
                if (returnedTotal > maxEntities) {
                  oversizedResult = returnedTotal;
                  continue;
                }
                const pageRowsMatchNg =
                  result.page.entities.length > 0 &&
                  result.page.entities.every((row) =>
                    String(findFieldValue(row, 'warehouseNumber') ?? '').trim().toLowerCase().includes('ng')
                  );
                if ((returnedTotal === 0 && filterKey === 'locationNumber') || pageRowsMatchNg) {
                  loaded = result;
                  activeComponent = component;
                  activeFilterKey = filterKey;
                  break;
                }
              }
            } catch (error) {
              lastError = error instanceof Error ? error.message : String(error);
            }
          }
          if (loaded?.page) break;
        }

        if (!loaded?.page) {
          throw new Error(
            lastError ||
              (oversizedResult
                ? `Bộ lọc kho NG chưa được áp dụng (MES trả ${oversizedResult} dòng)`
                : 'Không đọc được danh sách kho NG từ MES Resources')
          );
        }

        diag.component = activeComponent;
        diag.filterKey = activeFilterKey;
        const allResources = [...loaded.page.entities];
        diag.pages = 1;
        let currentPage = loaded.page;
        let componentState = loaded.state || resourcesGrid.initialComponents;
        let offset = currentPage.firstEntity + currentPage.entities.length;
        const totalEntities = Math.max(currentPage.totalEntities || 0, currentPage.entities.length);
        diag.totalEntities = totalEntities;
        if (totalEntities > maxEntities) {
          throw new Error(`Kho NG MES vượt giới hạn an toàn (${totalEntities} dòng)`);
        }
        while (offset < totalEntities && diag.pages < 120) {
          const nextResult = await postGridEvent(
            buildGridState(componentState, loaded.gridPath || activeComponent, offset, activeFilterKey),
            activeComponent
          );
          if (!nextResult.page?.entities?.length) break;
          allResources.push(...nextResult.page.entities);
          componentState = nextResult.state || componentState;
          currentPage = nextResult.page;
          diag.pages += 1;
          offset = currentPage.firstEntity + currentPage.entities.length;
        }

        const warehouseByCode = new Map(warehouses.map((w) => [w.code.toUpperCase(), { ...w }]));
        const items = [];
        for (let idx = 0; idx < allResources.length; idx += 1) {
          const row = allResources[idx];
          const warehouseNumber = String(findFieldValue(row, 'warehouseNumber') ?? '').trim();
          if (/^NG/i.test(warehouseNumber) && !isIncludedNgWarehouse(warehouseNumber)) {
            diag.excludedNewMdCount += 1;
            continue;
          }
          if (!isIncludedNgWarehouse(warehouseNumber)) continue;

          const whsUpper = warehouseNumber.toUpperCase();
          if (!warehouseByCode.has(whsUpper)) {
            warehouseByCode.set(whsUpper, { code: warehouseNumber, name: warehouseNumber });
          }

          const rawMatType = String(findFieldValue(row, 'globalTypeOfMaterial') ?? '').trim();
          if (!isMesRawMaterialType(rawMatType)) {
            diag.excludedNonMaterialCount += 1;
            continue;
          }

          const quantity = Math.max(0, parseFlexibleNumber(findFieldValue(row, 'quantity')));
          if (quantity <= 0) continue;

          const number = String(findFieldValue(row, 'resourceNumber') ?? '').trim();
          const productNumber = String(findFieldValue(row, 'productNumber') ?? '').trim();
          const productName = String(findFieldValue(row, 'productName') ?? '').trim();
          const unit = String(findFieldValue(row, 'unit') ?? '').trim() || 'KG';
          const addQuantity = roundMesQty(Math.max(0, parseFlexibleNumber(findFieldValue(row, 'addQuantity'))));
          const addUnit = String(findFieldValue(row, 'addUnit') ?? '').trim();
          const batch = String(findFieldValue(row, 'batch') ?? '').trim();
          const date = normalizeMesDate(findFieldValue(row, 'date'));
          const receivedBy = String(findFieldValue(row, 'receivedBy') ?? '').trim();

          items.push({
            id: String(row?.id ?? `${warehouseNumber}-${number || idx}`),
            number,
            warehouseNumber,
            productNumber,
            productName,
            globalTypeOfMaterial: rawMatType,
            quantity: roundMesQty(quantity),
            unit,
            addQuantity,
            addUnit,
            batch,
            date,
            receivedBy,
          });
        }

        items.sort(
          (a, b) =>
            (b.date || '').localeCompare(a.date || '') ||
            a.warehouseNumber.localeCompare(b.warehouseNumber) ||
            b.quantity - a.quantity
        );

        const totalQuantity = roundMesQty(items.reduce((s, r) => s + r.quantity, 0));
        const mergedWarehouses = Array.from(warehouseByCode.values()).sort((a, b) =>
          a.code.localeCompare(b.code)
        );
        const nowTs = Date.now();
        diag.loadedEntities = allResources.length;
        diag.matchedItems = items.length;
        diag.totalQuantity = totalQuantity;
        diag.elapsedMs = nowTs - startedAt;
        diag.error = '';

        const payload = {
          sourceMode: 'api',
          sourceLabel: `MES Kho NG · Material (${host})`,
          apiConfigured: true,
          apiHost: host,
          items,
          itemCount: items.length,
          totalQuantity,
          warehouses: mergedWarehouses,
          cached: false,
          latencyMs: nowTs - startedAt,
          updatedAt: new Date(nowTs).toISOString(),
        };
        ngMaterialsCache = { fetchedAt: nowTs, payload };
        saveNgMaterialsDiskCache(ngMaterialsCache);
        console.log(
          `[QC Dashboard] MES Kho NG Nguyên vật liệu: ${items.length} lô (${totalQuantity.toLocaleString('vi-VN')} KG, ${mergedWarehouses.length} kho) trong ${(payload.latencyMs / 1000).toFixed(1)}s`
        );
        return payload;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        diag.error = msg;
        diag.elapsedMs = Date.now() - startedAt;
        throw err;
      }
    });

    try {
      return await ngMaterialsInFlight;
    } finally {
      ngMaterialsInFlight = null;
    }
  }

  async function getNgMaterials({ forceRefresh = false, allowStaleFallback = true } = {}) {
    if (!config.apiUrl) {
      return {
        sourceMode: 'none',
        sourceLabel: 'Chưa cấu hình MES_API_URL trong .env',
        apiConfigured: false,
        apiHost: '',
        items: [],
        itemCount: 0,
        totalQuantity: 0,
        warehouses: DEFAULT_MES_NG_WAREHOUSES.map((w) => ({ ...w })),
        cached: false,
        latencyMs: 0,
        updatedAt: '',
      };
    }
    try {
      return await fetchNgMaterials({ forceRefresh });
    } catch (err) {
      if (allowStaleFallback && ngMaterialsCache.payload) {
        return {
          ...ngMaterialsCache.payload,
          cached: true,
          staleFallback: true,
        };
      }
      throw err;
    }
  }

  async function loadQcadooTechnologyCodes({ forceRefresh = false } = {}) {
    const ttlMs = forceRefresh ? 10 * 60 * 1000 : 6 * 60 * 60 * 1000;
    if (cachedTechnologyCodes.size > 0 && Date.now() - technologyCodesFetchedAt < ttlMs) {
      return { codes: cachedTechnologyCodes, cached: true };
    }
    if (technologyCodesInFlight) return technologyCodesInFlight;

    const startedAt = Date.now();
    const { origin } = getApiParts();
    const diagnostics = {
      pagePath: '/page/technologies/technologiesList.html',
      status: 0,
      component: '',
      totalEntities: 0,
      loadedEntities: 0,
      codeCount: 0,
      pages: 0,
      elapsedMs: 0,
      error: '',
      checkedAt: new Date().toISOString(),
    };
    lastTechnologiesDiagnostics = diagnostics;

    technologyCodesInFlight = (async () => {
      try {
        if (!origin) throw new Error('MES origin unavailable');
        if (!isFormSessionAlive() && config.username && config.password) await performFormLogin(null);

        const pageUrl = `${origin}/page/technologies/technologiesList.html?iframe=true`;
        const pageRes = await fetchWithRedirects(pageUrl, {
          method: 'GET',
          headers: isFormSessionAlive() ? {} : buildBasicHeaders(),
          cookieJar,
          extraCookie: config.cookie,
          strictTls,
          timeoutMs: 25000,
        });
        diagnostics.status = pageRes.status;
        if (pageRes.status < 200 || pageRes.status >= 300 || isHtmlLoginDocument(pageRes.bodyText, pageRes.finalUrl)) {
          throw new Error(`Technologies page returned HTTP ${pageRes.status}`);
        }

        const techGrid = extractQcadooGridConfig(pageRes.bodyText, pageRes.finalUrl);
        if (!techGrid) throw new Error('Technologies page did not expose Qcadoo grid config');

        const componentCandidates = [
          techGrid.componentRefs.find((c) => c === 'window.mainTab.technologies'),
          ...techGrid.componentRefs.filter(
            (c) =>
              c.startsWith('window.mainTab.') &&
              c !== 'window.mainTab' &&
              c !== techGrid.viewComponent &&
              /technolog/i.test(c)
          ),
          ...techGrid.componentRefs.filter(
            (c) => c.startsWith('window.mainTab.') && c !== 'window.mainTab' && c !== techGrid.viewComponent
          ),
          techGrid.viewComponent,
        ];
        const uniqueCandidates = [...new Set(componentCandidates.filter(Boolean))];
        const referer = pageRes.finalUrl || pageUrl;

        const buildTechState = (baseState, componentPath, firstEntity = 0, reqSize = 500) => {
          const state = JSON.parse(JSON.stringify(baseState || techGrid.initialComponents || {}));
          if (!state.window) state.window = { enabled: true, visible: true, permanentlyDisabled: false };
          let node = state.window;
          const parts = String(componentPath || techGrid.viewComponent).split('.').filter(Boolean).slice(1);
          for (const part of parts) {
            if (!node.components || typeof node.components !== 'object') node.components = {};
            if (!node.components[part] || typeof node.components[part] !== 'object') {
              node.components[part] = { enabled: true, visible: true, permanentlyDisabled: false };
            }
            node = node.components[part];
          }
          if (!node.content || typeof node.content !== 'object') node.content = {};
          node.content.firstEntity = firstEntity;
          if (reqSize === null) {
            delete node.content.maxEntities;
          } else {
            node.content.maxEntities = reqSize;
          }
          node.content.filtersEnabled = false;
          node.content.filters = {};
          return state;
        };

        const postTechEvent = async (components, component, event = 'refresh') => {
          const res = await fetchWithRedirects(techGrid.pagePostUrl, {
            method: 'POST',
            headers: {
              ...(isFormSessionAlive() ? {} : buildBasicHeaders()),
              'Content-Type': 'application/json; charset=UTF-8',
              Accept: 'application/json, text/plain, */*',
              'X-Requested-With': 'XMLHttpRequest',
              Referer: referer,
            },
            body: JSON.stringify({
              components,
              event: event === 'initialize' ? { name: 'initialize' } : { name: 'refresh', component, args: [] },
            }),
            cookieJar,
            extraCookie: config.cookie,
            strictTls,
            timeoutMs: 30000,
          });
          if (res.status < 200 || res.status >= 300 || isHtmlLoginDocument(res.bodyText, res.finalUrl)) {
            throw new Error(`Technologies grid returned HTTP ${res.status}`);
          }
          const json = JSON.parse(res.bodyText);
          const found = findQcadooGridInJson(json, component.split('.').filter(Boolean).pop() || techGrid.viewName);
          return {
            page: found?.page || null,
            gridPath: found?.componentPath || component,
            state: normalizeQcadooComponentState(json),
          };
        };

        let loaded = null;
        let activeComponent = '';
        let lastErr = '';
        for (const component of uniqueCandidates) {
          try {
            let res = await postTechEvent(buildTechState(techGrid.initialComponents, component, 0, 500), component);
            if (!res.page?.entities?.length) {
              const init = await postTechEvent(techGrid.initialComponents, component, 'initialize');
              res = await postTechEvent(
                buildTechState(init.state || techGrid.initialComponents, component, 0, 500),
                component
              );
            }
            if (res.page?.entities?.length) {
              loaded = res;
              activeComponent = component;
              break;
            }
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }
        if (!loaded?.page?.entities?.length) {
          throw new Error(lastErr || 'Technologies grid returned no rows');
        }

        diagnostics.component = activeComponent;
        const allRows = [...loaded.page.entities];
        diagnostics.pages = 1;
        diagnostics.totalEntities = Math.max(loaded.page.totalEntities || 0, loaded.page.entities.length);
        let page = loaded.page;
        let state = loaded.state || techGrid.initialComponents;
        let offset = page.firstEntity + page.entities.length;
        let activePageSize = Math.min(500, Math.max(page.maxEntities || 0, diagnostics.totalEntities, 200));
        let concurrency = 3;
        const maxPages = Math.min(
          600,
          Math.max(120, Math.ceil(diagnostics.totalEntities / Math.max(1, page.entities.length)) + 20)
        );

        const fetchTechPage = async (reqOffset, reqSize) => {
          return postTechEvent(
            buildTechState(state, loaded.gridPath || activeComponent, reqOffset, reqSize),
            activeComponent
          );
        };

        while (offset < diagnostics.totalEntities && diagnostics.pages < maxPages) {
          const batchOffsets = [];
          for (let b = 0; b < concurrency; b += 1) {
            const cand = offset + b * Math.max(1, activePageSize);
            if (cand >= diagnostics.totalEntities) break;
            batchOffsets.push(cand);
          }
          if (batchOffsets.length === 0) break;

          const batchResults = await Promise.all(
            batchOffsets.map(async (reqOffset) => {
              try {
                const attempt = await fetchTechPage(reqOffset, activePageSize);
                return { reqOffset, attempt, error: '' };
              } catch (err) {
                return { reqOffset, attempt: null, error: err instanceof Error ? err.message : String(err) };
              }
            })
          );

          let batchAdvanced = false;
          for (const item of batchResults) {
            let next = item.attempt;
            if (!next?.page?.entities?.length) {
              concurrency = 1;
              const sizeCandidates = [...new Set([activePageSize, 200, null].filter((s) => s === null || s <= activePageSize))];
              for (const candidateSize of sizeCandidates) {
                try {
                  const retryAttempt = await fetchTechPage(offset, candidateSize);
                  if (retryAttempt?.page?.entities?.length) {
                    next = retryAttempt;
                    activePageSize =
                      candidateSize === null
                        ? Math.max(1, retryAttempt.page.maxEntities || retryAttempt.page.entities.length)
                        : Math.min(candidateSize, retryAttempt.page.maxEntities || candidateSize);
                    break;
                  }
                } catch {
                  // step down
                }
              }
              if (!next?.page?.entities?.length) {
                throw new Error(`Technologies grid stopped at row ${offset}`);
              }
              allRows.push(...next.page.entities);
              state = next.state || state;
              page = next.page;
              diagnostics.pages += 1;
              if (page.totalEntities > 0) diagnostics.totalEntities = page.totalEntities;
              offset = page.firstEntity + page.entities.length;
              batchAdvanced = true;
              break;
            }

            if (item.reqOffset !== offset) break;
            allRows.push(...next.page.entities);
            state = next.state || state;
            page = next.page;
            diagnostics.pages += 1;
            if (page.totalEntities > 0) diagnostics.totalEntities = page.totalEntities;
            offset = page.firstEntity + page.entities.length;
            batchAdvanced = true;
            if (next.page.entities.length < activePageSize) {
              if (next.page.maxEntities > 0 && next.page.maxEntities < activePageSize) {
                activePageSize = next.page.maxEntities;
              }
              break;
            }
          }
          if (!batchAdvanced) {
            throw new Error(`Technologies grid stopped at row ${offset}`);
          }
        }

        if (diagnostics.totalEntities > 0 && allRows.length < diagnostics.totalEntities) {
          throw new Error(`Technologies grid loaded ${allRows.length}/${diagnostics.totalEntities} records`);
        }

        const nextCodes = new Set();
        for (const row of allRows) {
          for (const code of extractTechnologyCodesFromRow(row)) {
            nextCodes.add(code);
          }
        }
        if (nextCodes.size === 0) {
          throw new Error('Technologies grid contained no product codes');
        }

        cachedTechnologyCodes = nextCodes;
        technologyCodesFetchedAt = Date.now();
        saveTechnologyCodesDiskCache();
        diagnostics.loadedEntities = allRows.length;
        diagnostics.codeCount = nextCodes.size;
        diagnostics.elapsedMs = Date.now() - startedAt;
        diagnostics.error = '';
        console.log(
          `[QC Dashboard] MES Technologies: nạp ${allRows.length.toLocaleString('vi-VN')} dòng (${nextCodes.size.toLocaleString('vi-VN')} mã duy nhất) trong ${(diagnostics.elapsedMs / 1000).toFixed(1)}s`
        );
        return { codes: cachedTechnologyCodes, cached: false };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        diagnostics.error = msg;
        diagnostics.elapsedMs = Date.now() - startedAt;
        if (cachedTechnologyCodes.size > 0) {
          console.warn(`[QC Dashboard] MES Technologies tạm dùng cache cũ (${cachedTechnologyCodes.size} mã): ${msg}`);
          return { codes: cachedTechnologyCodes, cached: true, staleFallback: true, error: msg };
        }
        throw err;
      }
    })();

    try {
      return await technologyCodesInFlight;
    } finally {
      technologyCodesInFlight = null;
    }
  }

  async function fetchNgComponents({ forceRefresh = false } = {}) {
    const { host } = getApiParts();
    if (!config.apiUrl || !host) {
      throw Object.assign(
        new Error('Chưa cấu hình MES_API_URL trong file .env.'),
        { statusCode: 400 }
      );
    }

    if (ngComponentsCache.payload) {
      const age = Date.now() - ngComponentsCache.fetchedAt;
      if (!forceRefresh && age < config.cacheTtlMs) {
        return { ...ngComponentsCache.payload, cached: true };
      }
      if (forceRefresh && age < MES_MANUAL_REFRESH_COOLDOWN_MS) {
        return { ...ngComponentsCache.payload, cached: true };
      }
      if (!forceRefresh && age < MES_STALE_MAX_AGE_MS) {
        if (!ngComponentsInFlight && Date.now() - ngComponentsLastBgFailAt >= MES_SWR_FAIL_COOLDOWN_MS) {
          fetchNgComponents({ forceRefresh: true }).then(
            () => {
              ngComponentsLastBgFailAt = 0;
            },
            () => {
              ngComponentsLastBgFailAt = Date.now();
            }
          );
        }
        return {
          ...ngComponentsCache.payload,
          cached: true,
          ...(ngComponentsInFlight ? { stale: true } : {}),
        };
      }
    }

    if (ngComponentsInFlight) return ngComponentsInFlight;

    const startedAt = Date.now();
    const diag = {
      pagePath: '/page/materialFlowResources/resourcesList.html',
      warehouseNumber: 'NG_VT',
      materialFilter: 'Intermediate (02intermediate)',
      excludeTechnologies: true,
      status: 0,
      component: '',
      filterKey: '',
      totalEntities: 0,
      loadedEntities: 0,
      candidateCount: 0,
      excludedNonNgVtCount: 0,
      excludedNonIntermediateCount: 0,
      excludedInTechnologiesCount: 0,
      technologyCodesCount: 0,
      matchedItems: 0,
      totalQuantity: 0,
      pages: 0,
      elapsedMs: 0,
      error: '',
      checkedAt: new Date().toISOString(),
    };
    lastNgComponentsDiagnostics = diag;

    ngComponentsInFlight = runSerializedMesOp(async () => {
      try {
        const { origin } = getApiParts();
        if (!origin) throw new Error('MES origin unavailable');
        if (!isFormSessionAlive() && config.username && config.password) await performFormLogin(null);

        const pageUrl = `${origin}/page/materialFlowResources/resourcesList.html?iframe=true`;
        const pageRes = await fetchWithRedirects(pageUrl, {
          method: 'GET',
          headers: isFormSessionAlive() ? {} : buildBasicHeaders(),
          cookieJar,
          extraCookie: config.cookie,
          strictTls,
          timeoutMs: 25000,
        });
        diag.status = pageRes.status;
        if (pageRes.status < 200 || pageRes.status >= 300 || isHtmlLoginDocument(pageRes.bodyText, pageRes.finalUrl)) {
          throw new Error(`Resources page returned HTTP ${pageRes.status}`);
        }

        const resourcesGrid = extractQcadooGridConfig(pageRes.bodyText, pageRes.finalUrl);
        if (!resourcesGrid) throw new Error('Resources page did not expose Qcadoo grid config');
        const gridCandidates = [
          ...resourcesGrid.componentRefs.filter(
            (component) =>
              component.startsWith('window.mainTab.') &&
              component !== 'window.mainTab' &&
              component !== resourcesGrid.viewComponent &&
              /resource/i.test(component)
          ),
          resourcesGrid.viewComponent,
        ];
        const uniqueCandidates = [...new Set(gridCandidates.filter(Boolean))];
        const pageSize = 500;
        const maxEntities = 5000;

        const buildGridState = (baseState, componentPath, firstEntity, filterKey = 'locationNumber') => {
          const state = JSON.parse(JSON.stringify(baseState || resourcesGrid.initialComponents || {}));
          if (!state.window) state.window = { enabled: true, visible: true, permanentlyDisabled: false };
          let node = state.window;
          const parts = String(componentPath || resourcesGrid.viewComponent).split('.').filter(Boolean).slice(1);
          for (const part of parts) {
            if (!node.components || typeof node.components !== 'object') node.components = {};
            if (!node.components[part] || typeof node.components[part] !== 'object') {
              node.components[part] = { enabled: true, visible: true, permanentlyDisabled: false };
            }
            node = node.components[part];
          }
          if (!node.content || typeof node.content !== 'object') node.content = {};
          node.content.firstEntity = firstEntity;
          node.content.maxEntities = pageSize;
          node.content.filtersEnabled = Boolean(filterKey);
          node.content.filters = filterKey
            ? {
                ...(node.content.filters && typeof node.content.filters === 'object' ? node.content.filters : {}),
                [filterKey]: 'ng_vt',
              }
            : {};
          if (!Array.isArray(node.content.order)) node.content.order = [{ column: 'date', direction: 'desc' }];
          return state;
        };

        const postGridEvent = async (components, component, event = 'refresh') => {
          const response = await fetchWithRedirects(resourcesGrid.pagePostUrl, {
            method: 'POST',
            headers: {
              ...(isFormSessionAlive() ? {} : buildBasicHeaders()),
              'Content-Type': 'application/json; charset=UTF-8',
              Accept: 'application/json, text/plain, */*',
              'X-Requested-With': 'XMLHttpRequest',
              Referer: pageRes.finalUrl,
            },
            body: JSON.stringify({
              components,
              event: event === 'initialize' ? { name: 'initialize' } : { name: 'refresh', component, args: [] },
            }),
            cookieJar,
            extraCookie: config.cookie,
            strictTls,
            timeoutMs: 30000,
          });
          if (response.status < 200 || response.status >= 300 || isHtmlLoginDocument(response.bodyText, response.finalUrl)) {
            throw new Error(`Resources grid returned HTTP ${response.status}`);
          }
          const json = JSON.parse(response.bodyText);
          const found = findQcadooGridInJson(json, component.split('.').filter(Boolean).pop() || resourcesGrid.viewName);
          return {
            page: found?.page || null,
            gridPath: found?.componentPath || component,
            state: normalizeQcadooComponentState(json),
          };
        };

        let loaded = null;
        let activeComponent = '';
        let activeFilterKey = '';
        let lastError = '';
        let oversizedResult = null;
        for (const component of uniqueCandidates) {
          for (const filterKey of ['locationNumber', 'warehouseNumber', 'warehouse', 'warehouseNumber_filter']) {
            try {
              const state = buildGridState(resourcesGrid.initialComponents, component, 0, filterKey);
              let result = await postGridEvent(state, component);
              if (!result.page) {
                const initialized = await postGridEvent(resourcesGrid.initialComponents, component, 'initialize');
                result = await postGridEvent(
                  buildGridState(initialized.state || resourcesGrid.initialComponents, component, 0, filterKey),
                  component
                );
              }
              if (result.page) {
                const returnedTotal = Math.max(result.page.totalEntities || 0, result.page.entities.length);
                if (returnedTotal > maxEntities) {
                  oversizedResult = returnedTotal;
                  continue;
                }
                const pageRowsMatchNgVt =
                  result.page.entities.length > 0 &&
                  result.page.entities.every((row) =>
                    String(findFieldValue(row, 'warehouseNumber') ?? '').trim().toLowerCase().includes('ng_vt')
                  );
                if ((returnedTotal === 0 && filterKey === 'locationNumber') || pageRowsMatchNgVt) {
                  loaded = result;
                  activeComponent = component;
                  activeFilterKey = filterKey;
                  break;
                }
              }
            } catch (error) {
              lastError = error instanceof Error ? error.message : String(error);
            }
          }
          if (loaded?.page) break;
        }

        if (!loaded?.page) {
          throw new Error(
            lastError ||
              (oversizedResult
                ? `Bộ lọc kho NG_VT chưa được áp dụng (MES trả ${oversizedResult} dòng)`
                : 'Không đọc được dữ liệu kho NG_VT từ MES Resources')
          );
        }

        diag.component = activeComponent;
        diag.filterKey = activeFilterKey;
        const allResources = [...loaded.page.entities];
        diag.pages = 1;
        let currentPage = loaded.page;
        let componentState = loaded.state || resourcesGrid.initialComponents;
        let offset = currentPage.firstEntity + currentPage.entities.length;
        const totalEntities = Math.max(currentPage.totalEntities || 0, currentPage.entities.length);
        diag.totalEntities = totalEntities;
        if (totalEntities > maxEntities) {
          throw new Error(`Kho NG_VT MES vượt giới hạn an toàn (${totalEntities} dòng)`);
        }
        while (offset < totalEntities && diag.pages < 120) {
          const nextResult = await postGridEvent(
            buildGridState(componentState, loaded.gridPath || activeComponent, offset, activeFilterKey),
            activeComponent
          );
          if (!nextResult.page?.entities?.length) break;
          allResources.push(...nextResult.page.entities);
          componentState = nextResult.state || componentState;
          currentPage = nextResult.page;
          diag.pages += 1;
          offset = currentPage.firstEntity + currentPage.entities.length;
        }

        const preFilter = filterNgComponentResources(allResources, new Set());
        let techCodes = cachedTechnologyCodes;
        if (preFilter.candidateCount > 0 || cachedTechnologyCodes.size === 0) {
          try {
            const techResult = await loadQcadooTechnologyCodes({ forceRefresh });
            techCodes = techResult.codes;
          } catch (techErr) {
            if (preFilter.candidateCount > 0 && cachedTechnologyCodes.size === 0) {
              throw new Error(
                `Không đối chiếu được bảng Technologies trên MES: ${
                  techErr instanceof Error ? techErr.message : String(techErr)
                }`
              );
            }
          }
        }

        const filtered = filterNgComponentResources(allResources, techCodes);
        const nowTs = Date.now();
        diag.loadedEntities = allResources.length;
        diag.candidateCount = filtered.candidateCount;
        diag.excludedNonNgVtCount = filtered.excludedNonNgVtCount;
        diag.excludedNonIntermediateCount = filtered.excludedNonIntermediateCount;
        diag.excludedInTechnologiesCount = filtered.excludedInTechnologiesCount;
        diag.technologyCodesCount = techCodes.size;
        diag.matchedItems = filtered.items.length;
        diag.totalQuantity = filtered.totalQuantity;
        diag.elapsedMs = nowTs - startedAt;
        diag.error = '';

        const payload = {
          sourceMode: 'api',
          sourceLabel: `MES Kho NG_VT · Linh kiện (${host})`,
          apiConfigured: true,
          apiHost: host,
          warehouseNumber: 'NG_VT',
          items: filtered.items,
          itemCount: filtered.items.length,
          totalQuantity: filtered.totalQuantity,
          excludedInTechnologiesCount: filtered.excludedInTechnologiesCount,
          technologyCodesCount: techCodes.size,
          cached: false,
          latencyMs: nowTs - startedAt,
          updatedAt: new Date(nowTs).toISOString(),
        };
        ngComponentsCache = { fetchedAt: nowTs, payload };
        saveNgComponentsDiskCache(ngComponentsCache);
        console.log(
          `[QC Dashboard] MES Kho NG_VT Linh kiện: ${filtered.items.length} lô (${filtered.totalQuantity.toLocaleString('vi-VN')} PCS, loại ${filtered.excludedInTechnologiesCount} lô có trong Technologies) trong ${(payload.latencyMs / 1000).toFixed(1)}s`
        );
        return payload;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        diag.error = msg;
        diag.elapsedMs = Date.now() - startedAt;
        throw err;
      }
    });

    try {
      return await ngComponentsInFlight;
    } finally {
      ngComponentsInFlight = null;
    }
  }

  async function getNgComponents({ forceRefresh = false, allowStaleFallback = true } = {}) {
    if (!config.apiUrl) {
      return {
        sourceMode: 'none',
        sourceLabel: 'Chưa cấu hình MES_API_URL trong .env',
        apiConfigured: false,
        apiHost: '',
        warehouseNumber: 'NG_VT',
        items: [],
        itemCount: 0,
        totalQuantity: 0,
        excludedInTechnologiesCount: 0,
        technologyCodesCount: 0,
        cached: false,
        latencyMs: 0,
        updatedAt: '',
      };
    }
    try {
      return await fetchNgComponents({ forceRefresh });
    } catch (err) {
      if (allowStaleFallback && ngComponentsCache.payload) {
        return {
          ...ngComponentsCache.payload,
          cached: true,
          staleFallback: true,
        };
      }
      throw err;
    }
  }

  function getDebugDiagnostics() {
    const { host, path: apiPath } = getApiParts();
    return {
      privacyMode: 'diagnostics-only',
      apiConfigured: Boolean(config.apiUrl && host),
      apiHost: host,
      apiPath,
      hasCredentials: Boolean(config.username && config.password),
      hasStaticCookie: Boolean(config.cookie),
      sessionActive: isFormSessionAlive(),
      hasCachedGridContext: Boolean(cachedGridContext),
      hasWasteGridContext: Boolean(wasteGridContext),
      hasCachedData: Boolean(apiCache.payload && apiCache.payload.taskCount > 0),
      hasCachedStageWastes: Boolean(stageWasteCache.payload),
      stageWasteCount: stageWasteCache.payload?.wasteTaskCount || 0,
      hasCachedNgMaterials: Boolean(ngMaterialsCache.payload),
      ngMaterialCount: ngMaterialsCache.payload?.itemCount || 0,
      hasCachedNgComponents: Boolean(ngComponentsCache.payload),
      ngComponentCount: ngComponentsCache.payload?.itemCount || 0,
      technologyCodesCount: cachedTechnologyCodes.size,
      backgroundSyncActive: Boolean(backgroundSyncTimer),
      loginAttempts,
      circuitBreakerOpen: breaker.openUntil > Date.now(),
      circuitBreakerReason: breaker.openUntil > Date.now() ? breaker.reason : '',
      lastStageWasteDiagnostics,
      lastNgMaterialsDiagnostics,
      lastNgComponentsDiagnostics,
      lastTechnologiesDiagnostics,
      lastDiagnostics,
    };
  }

  function scheduleNextBackgroundSync(delayMs) {
    if (destroyed || !config.apiUrl) return;
    if (backgroundSyncTimer) clearTimeout(backgroundSyncTimer);
    backgroundSyncTimer = setTimeout(async () => {
      backgroundSyncTimer = null;
      if (destroyed) return;
      if (breaker.openUntil > Date.now()) {
        scheduleNextBackgroundSync(Math.max(60_000, breaker.openUntil - Date.now() + 5000));
        return;
      }
      try {
        // Luôn giữ nóng các kho MES (Hàng lỗi Wastes > 0, Kho NG NVL và Sản lượng PPM) 24/7 để người dùng vào là có số liệu ngay!
        await fetchStageWasteTasks({ forceRefresh: true }).catch(() => {});
        await fetchNgMaterials({ forceRefresh: true }).catch(() => {});
        await fetchNgComponents({ forceRefresh: true }).catch(() => {});
        const res = await fetchFromApi({ forceRefresh: true });
        if (res && !res.cached) {
          const mode = lastDiagnostics.qcadooGrid?.pagination?.syncMode || 'sync';
          console.log(
            `[QC Dashboard] MES đồng bộ nền (${mode}): ${res.taskCount.toLocaleString('vi-VN')} tác vụ (${(res.latencyMs / 1000).toFixed(1)}s)`
          );
        }
        consecutiveSyncFailures = 0;
        scheduleNextBackgroundSync(config.syncIntervalMs);
      } catch (err) {
        consecutiveSyncFailures += 1;
        const backoffMs =
          consecutiveSyncFailures === 1
            ? 2 * 60 * 1000
            : consecutiveSyncFailures === 2
              ? 5 * 60 * 1000
              : config.syncIntervalMs;
        console.warn(
          `[QC Dashboard] MES đồng bộ nền tạm lỗi (sẽ tự thử lại sau ${Math.round(backoffMs / 60000)} phút): ${
            err instanceof Error ? err.message : String(err)
          }`
        );
        scheduleNextBackgroundSync(backoffMs);
      }
    }, delayMs);
    if (typeof backgroundSyncTimer.unref === 'function') {
      backgroundSyncTimer.unref();
    }
  }

  async function refreshWarehouseScrapSnapshot() {
    const result = await loadQcadooScrapWarehouse({
      forceRefresh: warehouseScrapFetchedAt === 0 || Date.now() - warehouseScrapFetchedAt >= 10 * 60 * 1000,
    });
    if (!apiCache.payload || !result.available) return result;
    const nextRollups = result.rollups || [];
    const nextItems = attachDivisionsToScrapItems(
      result.items || [],
      apiCache.payload.tasks || [],
      apiCache.compactPayload?.lookupMaps || null
    );
    const changed =
      !apiCache.payload.warehouseScrapAvailable ||
      apiCache.payload.warehouseScrapWarehouseNumber !== result.warehouseNumber ||
      JSON.stringify(apiCache.payload.warehouseScrapRollups || []) !== JSON.stringify(nextRollups) ||
      JSON.stringify(apiCache.payload.warehouseScrapItems || []) !== JSON.stringify(nextItems);
    if (changed) {
      const updatedAt = new Date().toISOString();
      apiCache.payload = {
        ...apiCache.payload,
        warehouseScrapRollups: nextRollups,
        warehouseScrapItems: nextItems,
        warehouseScrapWarehouseNumber: result.warehouseNumber,
        warehouseScrapAvailable: true,
        warehouseScrapFetchedAt: warehouseScrapFetchedAt || Date.now(),
        updatedAt,
      };
      apiCache.compactPayload = buildCompactPayloadFromFull(apiCache.payload);
      saveDiskCache(apiCache);
    }
    return result;
  }

  function prewarm() {
    if (!config.apiUrl) return;
    const now = Date.now();
    const hasStageWaste = Boolean(stageWasteCache.payload && stageWasteCache.payload.wasteTaskCount > 0);
    const stageWasteExpired = !hasStageWaste || now - stageWasteCache.fetchedAt >= config.cacheTtlMs;
    const hasNgMaterials = Boolean(ngMaterialsCache.payload);
    const ngMaterialsExpired = !hasNgMaterials || now - ngMaterialsCache.fetchedAt >= config.cacheTtlMs;
    const hasNgComponents = Boolean(ngComponentsCache.payload);
    const ngComponentsExpired = !hasNgComponents || now - ngComponentsCache.fetchedAt >= config.cacheTtlMs;
    const hasFullCache = Boolean(apiCache.payload && apiCache.payload.taskCount > 0);
    const fullCacheExpired = !hasFullCache || now - apiCache.fetchedAt >= config.cacheTtlMs;

    if (hasStageWaste) {
      const wAge = now - stageWasteCache.fetchedAt;
      console.log(
        `[QC Dashboard] MES cache Hàng lỗi công đoạn đã nạp tức thì (${stageWasteCache.payload.wasteTaskCount} lệnh Wastes > 0, tuổi ${Math.round(wAge / 60000)} phút)`
      );
    }
    if (hasFullCache) {
      const age = now - apiCache.fetchedAt;
      console.log(
        `[QC Dashboard] MES cache đĩa đã nạp tức thì (${apiCache.payload.taskCount.toLocaleString('vi-VN')} tác vụ, tuổi ${Math.round(age / 60000)} phút${cachedGridContext ? ', sẵn sàng Fast Path không cần Edge' : ''})`
      );
      if (
        !apiCache.payload.warehouseScrapAvailable ||
        !Array.isArray(apiCache.payload.warehouseScrapItems) ||
        (apiCache.payload.warehouseScrapItems.length === 0 && warehouseScrapFetchedAt === 0)
      ) {
        refreshWarehouseScrapSnapshot().catch((error) => {
          console.warn(
            `[QC Dashboard] MES kho hủy chưa đồng bộ: ${error instanceof Error ? error.message : String(error)}`
          );
        });
      }
    }

    // Tự động làm ấm tuần tự ở nền khi khởi động máy chủ (lần đầu hoặc khi bản đệm cũ):
    // 1) Tải trước Hàng lỗi công đoạn (~115 dòng ~3-5s) -> sẵn sàng ngay trang Hàng lỗi + lưu luôn cachedGridContext
    // 2) Sau đó mới tải kho sản lượng PPM ở nền (tái dùng cachedGridContext vừa lưu, người dùng vào trang PPM sẽ có dữ liệu sẵn!)
    if (stageWasteExpired || ngMaterialsExpired || ngComponentsExpired || fullCacheExpired) {
      const bootWarmTimer = setTimeout(async () => {
        if (destroyed || breaker.openUntil > Date.now()) return;
        if (stageWasteExpired) {
          await fetchStageWasteTasks({ forceRefresh: false }).catch((err) => {
            console.warn(
              `[QC Dashboard] MES làm ấm nền Hàng lỗi công đoạn chưa xong: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          });
        }
        if (destroyed || breaker.openUntil > Date.now()) return;
        if (ngMaterialsExpired) {
          await fetchNgMaterials({ forceRefresh: false }).catch((err) => {
            console.warn(
              `[QC Dashboard] MES làm ấm nền Kho NG Nguyên vật liệu chưa xong: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          });
        }
        if (destroyed || breaker.openUntil > Date.now()) return;
        if (ngComponentsExpired) {
          await fetchNgComponents({ forceRefresh: false }).catch((err) => {
            console.warn(
              `[QC Dashboard] MES làm ấm nền Kho NG_VT Linh kiện chưa xong: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          });
        }
        if (destroyed || breaker.openUntil > Date.now()) return;
        if (fullCacheExpired) {
          if (!hasFullCache) {
            console.log(
              '[QC Dashboard] Đang tự làm ấm nền kho sản lượng MES lần đầu vào ổ đĩa (lần mở tiếp theo sẽ tải dưới 1 giây)...'
            );
          }
          await fetchFromApi({ forceRefresh: false }).catch((err) => {
            console.warn(
              `[QC Dashboard] MES làm ấm nền kho sản lượng chưa xong: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          });
        }
      }, 1500);
      if (typeof bootWarmTimer.unref === 'function') bootWarmTimer.unref();
    }
  }

  function startBackgroundSync() {
    if (!config.apiUrl || destroyed) return;
    prewarm();
    const initialDelay = apiCache.payload
      ? Math.max(60_000, config.syncIntervalMs - Math.max(0, Date.now() - apiCache.fetchedAt))
      : config.syncIntervalMs;
    scheduleNextBackgroundSync(initialDelay);
  }

  return {
    getOperationalTasks,
    getStageWasteTasks,
    getNgMaterials,
    getNgComponents,
    getSyncStatus,
    fetchFromApi,
    getDebugDiagnostics,
    prewarm,
    startBackgroundSync,
    destroy,
  };
}
