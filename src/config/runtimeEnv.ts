import type { QcFieldKey, QcFieldMapping, SapConnectionSettings } from '../types/qc';

declare global {
  interface Window {
    __APP_ENV__?: Record<string, string | undefined>;
  }
}

export interface QcFieldMeta {
  key: QcFieldKey;
  envKey: string;
  label: string;
  placeholder: string;
}

export const QC_FIELD_META: readonly QcFieldMeta[] = [
  { key: 'orderNo', envKey: 'VITE_QC_FIELD_ORDER_NO', label: 'Số lệnh kiểm tra', placeholder: 'DocNum / U_OrderNo' },
  { key: 'inspectionType', envKey: 'VITE_QC_FIELD_INSPECTION_TYPE', label: 'Loại kiểm tra', placeholder: 'U_InspType / U_LoaiKT' },
  { key: 'detailType', envKey: 'VITE_QC_FIELD_DETAIL_TYPE', label: 'Loại kiểm tra chi tiết', placeholder: 'U_DetailType / U_LoaiCT' },
  { key: 'status', envKey: 'VITE_QC_FIELD_STATUS', label: 'Trạng thái', placeholder: 'Status / U_Status' },
  { key: 'itemCode', envKey: 'VITE_QC_FIELD_ITEM_CODE', label: 'Mã vật tư / SP', placeholder: 'ItemCode / U_ItemCode' },
  { key: 'itemName', envKey: 'VITE_QC_FIELD_ITEM_NAME', label: 'Tên vật tư / SP', placeholder: 'ItemName / U_ItemName' },
  { key: 'docDate', envKey: 'VITE_QC_FIELD_DOC_DATE', label: 'Ngày chứng từ', placeholder: 'DocDate / CreateDate' },
  { key: 'prodOrder', envKey: 'VITE_QC_FIELD_PROD_ORDER', label: 'Lệnh sản xuất (LSX)', placeholder: 'U_ProdOrder / BaseRef' },
  { key: 'stageCode', envKey: 'VITE_QC_FIELD_STAGE_CODE', label: 'Mã công đoạn', placeholder: 'U_StageCode / U_CongDoan' },
  { key: 'supplierCode', envKey: 'VITE_QC_FIELD_SUPPLIER_CODE', label: 'Mã nhà cung cấp', placeholder: 'CardCode / U_SupplierCode' },
  { key: 'supplierName', envKey: 'VITE_QC_FIELD_SUPPLIER_NAME', label: 'Tên nhà cung cấp', placeholder: 'CardName / U_SupplierName' },
  { key: 'department', envKey: 'VITE_QC_FIELD_DEPARTMENT', label: 'Bộ phận / Phân xưởng', placeholder: 'U_Department / U_BoPhan' },
  { key: 'warehouse', envKey: 'VITE_QC_FIELD_WAREHOUSE', label: 'Kho', placeholder: 'WhsCode / U_Warehouse' },
  { key: 'batch', envKey: 'VITE_QC_FIELD_BATCH', label: 'Số lô (Batch)', placeholder: 'BatchNum / U_Batch' },
  { key: 'equipmentCode', envKey: 'VITE_QC_FIELD_EQUIPMENT_CODE', label: 'Mã thiết bị / Máy', placeholder: 'U_EquipCode / APLATZ_ID' },
  { key: 'equipmentName', envKey: 'VITE_QC_FIELD_EQUIPMENT_NAME', label: 'Tên thiết bị / Máy', placeholder: 'U_EquipName / U_MachineName' },
  { key: 'requested', envKey: 'VITE_QC_FIELD_REQUESTED', label: 'Yêu cầu kiểm tra', placeholder: 'U_Requested / U_ReqQty' },
] as const;

const STORAGE_SETTINGS_KEY = 'legroup_qc_dashboard_sap_settings_v2';

function readEnvValue(key: string): string {
  const fromWindow = typeof window !== 'undefined' ? window.__APP_ENV__?.[key] : undefined;
  if (typeof fromWindow === 'string' && fromWindow.trim() !== '') {
    return fromWindow.trim();
  }
  const viteEnv = import.meta.env as Record<string, string | boolean | undefined>;
  const fromVite = viteEnv?.[key];
  if (typeof fromVite === 'string' && fromVite.trim() !== '') {
    return fromVite.trim();
  }
  return '';
}

function parsePositiveInt(raw: string, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function getBrandConfig(): { companyName: string; appTitle: string } {
  return {
    companyName: readEnvValue('VITE_COMPANY_NAME') || 'LeGroup',
    appTitle: readEnvValue('VITE_APP_TITLE') || 'Báo Cáo Kiểm Tra Chất Lượng',
  };
}

export function getEnvFieldMapping(): QcFieldMapping {
  const mapping = {} as QcFieldMapping;
  for (const field of QC_FIELD_META) {
    mapping[field.key] = readEnvValue(field.envKey);
  }
  return mapping;
}

export function getEnvDefaultSettings(): SapConnectionSettings {
  const companyDb = readEnvValue('VITE_SAP_COMPANY_DB');
  const sqlCode = readEnvValue('VITE_SAP_QC_SQL_CODE') || 'QC_ORDERS_REPORT';
  const udoEndpoint = readEnvValue('VITE_SAP_QC_UDO_ENDPOINT');
  const timeoutMs = parsePositiveInt(readEnvValue('VITE_SAP_TIMEOUT_MS'), 120000, 5000, 240000);
  const pollingIntervalSec = parsePositiveInt(
    readEnvValue('VITE_SAP_POLLING_INTERVAL_SEC'),
    300,
    60,
    3600
  );

  return {
    companyDb,
    sourceStrategy: 'auto',
    sqlCode,
    udoEndpoint,
    timeoutMs,
    pollingIntervalSec,
    fieldMapping: getEnvFieldMapping(),
  };
}

interface StoredSettingsPayload extends Partial<SapConnectionSettings> {
  _envSnapshot?: {
    companyDb: string;
    sqlCode: string;
    udoEndpoint: string;
  };
}

export function loadConnectionSettings(): SapConnectionSettings {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(STORAGE_SETTINGS_KEY);
    } catch {
      // Ignore storage access errors
    }
  }
  return getEnvDefaultSettings();
}

export function saveConnectionSettings(settings: SapConnectionSettings): void {
  if (typeof window === 'undefined') return;
  try {
    const defaults = getEnvDefaultSettings();
    const payload: StoredSettingsPayload = {
      ...settings,
      _envSnapshot: {
        companyDb: defaults.companyDb,
        sqlCode: defaults.sqlCode,
        udoEndpoint: defaults.udoEndpoint,
      },
    };
    window.localStorage.setItem(STORAGE_SETTINGS_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearSavedConnectionSettings(): SapConnectionSettings {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(STORAGE_SETTINGS_KEY);
    } catch {
      // Ignore
    }
  }
  return getEnvDefaultSettings();
}
