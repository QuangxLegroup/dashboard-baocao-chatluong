export type SapSourceStrategy = 'auto' | 'sql' | 'udo';

export type AppPageId = 'qc-orders' | 'quality-notices' | 'stage-defects';

export type AppRouteId =
  | 'qc-overview'
  | 'qc-detail'
  | 'qc-incoming-materials'
  | 'qc-incoming-components'
  | 'notices-overview'
  | 'notices-departments'
  | 'stage-defects';

export type DepartmentFieldMode = 'auto' | 'resolveDept' | 'receiveDept' | 'reportDept';
export type DepartmentPpmDenominatorMode = 'factory' | 'division';
export type NoticeDepartmentMatchSource =
  | 'sap-resolve'
  | 'sap-receive'
  | 'sap-extra'
  | 'mes-order'
  | 'mes-product'
  | 'sap-report'
  | 'unassigned';

export type DashboardViewMode =
  | 'factory'
  | 'filtered'
  | 'incoming-materials'
  | 'incoming-components';

/** 3 Loại thông báo chất lượng sản phẩm trên SAP B1 (@GNSPL) + OTHER */
export type QualityNoticeTypeCode = '1' | '2' | '3' | 'OTHER';

/** 7 Loại kiểm tra trên SAP B1 + OTHER fallback */
export type QcInspectionCode = 'I' | 'P' | 'O' | 'G' | 'R' | 'PD' | 'SX' | 'OTHER';

/** 4 tiêu chí KSCL Chi tiết trong loại PD (Phòng đo) + OTHER fallback */
export type QcPdDetailCode = 'E' | 'SP' | 'MSA' | 'HC' | 'OTHER';

/** 5 Trạng thái lệnh trên SAP B1 (1..5) + OTHER fallback */
export type QcStatusCode = '1' | '2' | '3' | '4' | '5' | 'OTHER';

export type QcFieldKey =
  | 'orderNo'
  | 'inspectionType'
  | 'detailType'
  | 'status'
  | 'itemCode'
  | 'itemName'
  | 'docDate'
  | 'prodOrder'
  | 'stageCode'
  | 'supplierCode'
  | 'supplierName'
  | 'department'
  | 'warehouse'
  | 'batch'
  | 'equipmentCode'
  | 'equipmentName'
  | 'requested';

export type QcFieldMapping = Record<QcFieldKey, string>;

export interface QcOrder {
  id: string;
  orderNo: string;
  inspectionCode: QcInspectionCode;
  inspectionType: string;
  inspectionRaw: string;
  detailCode: QcPdDetailCode;
  detailType: string;
  detailRaw: string;
  statusCode: QcStatusCode;
  status: string;
  statusRaw: string;
  itemCode: string;
  itemName: string;
  docDate: string; // YYYY-MM-DD
  filterDate?: string; // YYYY-MM-DD (ngày lọc chuẩn SAP B1, VD: U_PlannedDate của MT_ORDER)
  docDateRaw: string;
  prodOrder: string;
  stageCode: string;
  supplierCode: string;
  supplierName: string;
  department: string;
  warehouse: string;
  batch: string;
  equipmentCode: string;
  equipmentName: string;
  requested: boolean;
  requestedQty: number | null;
  requestedDisplay: string;
  /** Số lượng giao dịch trên lệnh KTCL SAP (U_Quantity) */
  quantity?: number;
  /** Kho đích nhận hàng (U_WhsCode2, VD: VT001, LK001, CC001) */
  targetWarehouse?: string;
  raw?: Record<string, unknown>;
}

export interface SapConnectionSettings {
  companyDb: string;
  sourceStrategy: SapSourceStrategy;
  sqlCode: string;
  udoEndpoint: string;
  timeoutMs: number;
  pollingIntervalSec: number;
  fieldMapping: QcFieldMapping;
}

export interface SapCredentials {
  targetUrl?: string;
  username: string;
  password: string;
}

export interface SapHealthInfo {
  ok: boolean;
  service?: string;
  sapConfigured: boolean;
  sapTargetHost: string;
  sapTargetOrigin: string;
  b1sPrefix: string;
  hasServerCredentials: boolean;
  companyDb: string;
  username: string;
  sqlCode: string;
  udoEndpoint: string;
  sessionActive: boolean;
  sessionVersion: string;
  sessionTimeoutMin: number;
  sessionIdleSec: number | null;
  loginCount: number;
  sapRequestCount: number;
  cacheTtlSec: number;
  pageSize: number;
  maxPages: number;
  lookbackDays: number;
  circuitBreakerOpen: boolean;
  circuitBreakerReason: string;
  circuitBreakerRemainSec: number;
}

export interface SapDiagnosticStep {
  label: string;
  status: 'ok' | 'warn' | 'error';
  detail: string;
}

export interface SapConnectionDiagnostics {
  ok: boolean;
  latencyMs: number;
  serverVersion?: string;
  sessionTimeout?: number;
  resolvedSource?: string;
  rowCount?: number;
  detectedColumns: string[];
  matchedFieldCount?: number;
  sampleRow?: Record<string, unknown>;
  steps: SapDiagnosticStep[];
  errorMessage?: string;
}

export interface SapDiscoverResult {
  qcUdos: Array<{ Code?: string; Name?: string; TableName?: string; rowCount?: number | null }>;
  allUdos: Array<{ Code?: string; Name?: string; TableName?: string; rowCount?: number | null }>;
  allUdoCount: number;
  qcTables: Array<{ TableName?: string; TableDescription?: string; TableType?: string }>;
  allTables: Array<{ TableName?: string; TableDescription?: string; TableType?: string }>;
  allTableCount: number;
  qcSqlQueries: Array<{ SqlCode?: string; SqlName?: string }>;
  allSqlQueries: Array<{ SqlCode?: string; SqlName?: string }>;
}

export interface SapFetchResult {
  orders: QcOrder[];
  rawRows: Record<string, unknown>[];
  rawCount: number;
  totalAvailable: number | null;
  dateCutoff: string;
  loadedFrom?: string;
  loadedTo?: string;
  lookbackDays: number;
  sourceUsed: string;
  detectedColumns: string[];
  cached: boolean;
  stale?: boolean;
  cachedMonths?: number[];
  cachedMonthKeys?: string[];
  completeRange?: boolean;
  pendingMonths?: number[];
  pendingMonthKeys?: string[];
  etag?: string;
  notModified?: boolean;
  latencyMs: number;
  fetchedAt: string;
}

export type DatePreset = 'today' | '7d' | 'month' | 'year' | '30d' | '90d' | 'all' | 'custom';

export interface QcFilterState {
  search: string;
  datePreset: DatePreset;
  dateMonth?: number; // 1..12 trong năm (khi datePreset === 'month')
  dateYear?: number; // năm đang chọn (khi datePreset === 'month' | 'year')
  dateFrom: string;
  dateTo: string;
  inspectionCode: QcInspectionCode | 'ALL';
  detailCode: QcPdDetailCode | 'ALL';
  statusCode: QcStatusCode | 'ALL';
  department: string;
  warehouse: string;
  stageCode: string;
  requestedFilter: 'ALL' | 'Y' | 'N';
}

export interface QcSummaryMetrics {
  total: number;
  byStatus: Record<QcStatusCode, number>;
  byInspection: Record<QcInspectionCode, number>;
  byPdDetail: Record<QcPdDetailCode, number>;
  pdTotal: number;
  completedCount: number; // 2 (Đã kiểm tra) + 3 (Đã đóng)
  inProgressCount: number; // 4 (Đang kiểm tra) + 5 (Đã kiểm tra 1 phần)
  pendingCount: number; // 1 (Khởi tạo)
  requestedCount: number;
  completionRate: number;
}

export interface DailyTrendPoint {
  date: string;
  label: string;
  total: number;
  s1: number; // Khởi tạo
  s2: number; // Đã kiểm tra
  s3: number; // Đã đóng
  s4: number; // Đang kiểm tra
  s5: number; // Đã kiểm tra 1 phần
  other: number;
}

export interface CategoryBreakdownItem {
  key: string;
  label: string;
  total: number;
  s1: number;
  s2: number;
  s3: number;
  s4: number;
  s5: number;
  completed: number;
  completionRate: number;
}

export type QualityNoticeFieldKey =
  | 'code'
  | 'noticeType'
  | 'ngQuantity'
  | 'itemCode'
  | 'itemName'
  | 'issueDate'
  | 'receivedDate'
  | 'resolvedDate'
  | 'status'
  | 'reportDept'
  | 'receiveDept'
  | 'resolveDept'
  | 'partner'
  | 'stageCode'
  | 'prodOrder'
  | 'problemDesc';

export type QualityNoticeFieldMapping = Partial<Record<QualityNoticeFieldKey, string>>;

export interface QualityNotice {
  id: string;
  code: string;
  noticeTypeCode: QualityNoticeTypeCode;
  noticeTypeLabel: string;
  noticeTypeRaw: string;
  ngQuantity: number;
  itemCode: string;
  itemName: string;
  issueDate: string; // YYYY-MM-DD (fallback receivedDate / CreateDate)
  issueDateRaw: string;
  receivedDate: string;
  resolvedDate: string;
  status: string;
  reportDept: string;
  receiveDept: string;
  resolveDept: string;
  extraDepts?: string[];
  partner: string;
  stageCode: string;
  prodOrder: string;
  problemDesc: string;
  raw?: Record<string, unknown>;
}

export interface QualityNoticeFilterState {
  search: string;
  noticeTypeCode: QualityNoticeTypeCode | 'ALL';
  datePreset: DatePreset;
  dateMonth?: number; // 1..12 trong năm (khi datePreset === 'month')
  dateYear?: number; // năm đang chọn (khi datePreset === 'month' | 'year')
  dateFrom: string;
  dateTo: string;
}

export interface QualityNoticeTypeSummary {
  code: Exclude<QualityNoticeTypeCode, 'OTHER'>;
  count: number;
  ngQuantity: number;
  ppm: number | null;
}

export interface QualityNoticeSummary {
  totalNotices: number;
  totalNgQuantity: number;
  byTypeCount: Record<QualityNoticeTypeCode, number>;
  byTypeNg: Record<QualityNoticeTypeCode, number>;
  /** Tổng sản lượng thành phẩm từ MES, đã gồm hàng lỗi; dùng làm mẫu số PPM. */
  totalProducedQuantity: number;
  /** Alias cũ để tương thích với giao diện hiện tại. */
  remainingQuantity: number;
  ppm: number | null;
  targetPpm: number;
  isWithinTarget: boolean | null;
  deltaFromTarget: number | null;
}

export interface DepartmentLineSummary {
  line: string;
  usedQuantity: number;
  remainingQuantity: number;
  plannedQuantity: number;
  taskCount: number;
}

export interface DepartmentPpmMetric {
  department: string;
  slug: string;
  noticeCount: number;
  ngQuantity: number;
  ngType1: number;
  ngType2: number;
  ngType3: number;
  ngOther: number;
  shareOfNgPct: number;
  /** Có khớp trực tiếp Division trên MES hay không */
  hasMesDivision: boolean;
  /** Used quantity khớp riêng theo cột Division trên MES (nếu có) */
  divisionUsedQuantity: number;
  /** Wastes quantity MES của các tác vụ thuộc Division trong kỳ */
  divisionWastesQuantity: number;
  /** Remaining quantity khớp riêng theo cột Division trên MES (nếu có) */
  divisionRemainingQuantity: number;
  divisionPlannedQuantity: number;
  divisionTaskCount: number;
  matchedMesDivision: string;
  productionLineCount: number;
  workstationCount: number;
  topProductionLines: DepartmentLineSummary[];
  /** Số phiếu khớp trực tiếp từ SAP vs tự suy luận qua Lệnh SX / Mã SP trên MES */
  sapMatchedNoticeCount: number;
  mesInferredNoticeCount: number;
  /** Mẫu số Used quantity thực tế đang dùng để tính PPM theo chế độ hiện chọn */
  effectiveUsedQuantity: number;
  /** Alias tương thích cho mẫu số đang dùng */
  effectiveRemainingQuantity: number;
  usedDivisionDenominator: boolean;
  ppm: number | null;
  deltaFromTarget: number | null;
  isWithinTarget: boolean | null;
}

export interface SidebarDepartmentShortcut {
  department: string;
  slug: string;
  ppm: number | null;
  isWithinTarget: boolean | null;
  ngQuantity: number;
  hasMesDivision: boolean;
}

export interface QualityNoticeDailyPoint {
  date: string;
  label: string;
  count: number;
  ngQuantity: number;
  ngType1: number;
  ngType2: number;
  ngType3: number;
  ppm: number | null;
}

export interface QualityNoticeFetchResult {
  rawRows: Record<string, unknown>[];
  rawCount: number;
  totalAvailable: number | null;
  sourceUsed: string;
  detectedColumns: string[];
  cached: boolean;
  stale?: boolean;
  latencyMs: number;
  fetchedAt: string;
}

export interface QualityNoticeColumnMeta {
  key: string;
  label: string;
  fieldId?: number;
  validValues?: Record<string, string>;
}

export interface QualityNoticeDetailMetadata {
  headerLabels: Record<string, string>;
  headerValidValues: Record<string, Record<string, string>>;
  causeColumns: QualityNoticeColumnMeta[];
  attachmentColumns: QualityNoticeColumnMeta[];
  departments: Record<string, string>;
  qualityCatalog: Record<string, string>;
}

export interface QualityNoticeImageAttachment {
  index: number;
  lineId?: number;
  rawPath: string;
  fileName: string;
  mimeType: string;
}

export interface QualityNoticeDetailResult {
  docEntry: string | number;
  code: string;
  entityName: string;
  document: Record<string, unknown>;
  causeRows: Record<string, unknown>[];
  attachmentRows: Record<string, unknown>[];
  departmentRows: Record<string, unknown>[];
  imageAttachments?: QualityNoticeImageAttachment[];
  metadata: QualityNoticeDetailMetadata;
  cached: boolean;
  latencyMs: number;
  fetchedAt: string;
}

export interface MesOperationalTask {
  name: string;
  operationLevel?: string;
  globalTypeOfMaterial?: string;
  start: string;
  finish: string;
  division: string;
  workstation: string;
  productionLine: string;
  orderNumber: string;
  productNumber: string;
  productName: string;
  plannedQuantity: number;
  usedQuantity: number;
  wastes: number;
  remainingQuantity: number;
  state: string;
  unit: string;
}

export interface MesDailyRollup {
  date: string; // YYYY-MM-DD (Finish cho tác vụ hoàn tất, Start cho tác vụ đang mở)
  division: string;
  productionLine: string;
  workstation: string;
  /** Sản lượng đếm một lần cho mỗi lệnh SX trong bộ phận */
  usedQuantity: number;
  /** Sản lượng thành phẩm Finished ở công đoạn cuối, đếm một lần/lệnh SX toàn nhà máy */
  factoryUsedQuantity?: number;
  factoryTaskCount?: number;
  plannedQuantity: number;
  remainingQuantity: number;
  wastes: number;
  taskCount: number;
}

export interface MesWarehouseScrapRollup {
  date: string;
  quantity: number;
}

export interface MesWarehouseScrapItem {
  date: string;
  productNumber: string;
  materialCategory: 'final' | 'intermediate';
  division: string;
  quantity: number;
}

export interface MesStageWasteTask {
  id?: string;
  /** Ngày tham chiếu YYYY-MM-DD (Finish cho tác vụ hoàn tất, Start cho tác vụ đang mở) */
  date: string;
  start: string;
  finish: string;
  /** Tên công đoạn trên MES (VD: Kiểm tra ngoại quan, Nong rộng) */
  name: string;
  /** Bộ phận (Division) */
  division: string;
  /** Line sản xuất (Production Line) */
  productionLine: string;
  /** Máy / Tổ (Workstation) */
  workstation: string;
  /** Số lệnh sản xuất (Order number) */
  orderNumber: string;
  /** Mã công đoạn cố định (Order product number) */
  productNumber: string;
  /** Tên sản phẩm (Order product name) */
  productName: string;
  /** Phân loại vật tư trên MES (Final product / Intermediate / bán thành phẩm...) */
  globalTypeOfMaterial?: string;
  operationLevel?: string;
  plannedQuantity: number;
  usedQuantity: number;
  /** Số lượng hàng lỗi ở cột Wastes (> 0) */
  wastes: number;
  remainingQuantity: number;
  state: string;
  unit: string;
}

export interface MesSyncProgress {
  syncing: boolean;
  stage: string;
  stageLabel: string;
  loadedEntities: number;
  totalEntities: number;
  requestedPages: number;
  elapsedMs: number;
  hasCachedData: boolean;
  lastError?: string;
}

export interface MesLookupMaps {
  orderToDivision: Record<string, string>;
  productToDivision: Record<string, string>;
}

export type MesSourceMode = 'none' | 'api' | 'file' | 'manual';

export interface MesOperationalTasksResult {
  sourceMode: MesSourceMode;
  sourceLabel: string;
  apiConfigured: boolean;
  apiHost: string;
  fileName: string;
  note: string;
  tasks: MesOperationalTask[];
  /** Bản tổng hợp gọn theo (ngày × bộ phận × chuyền × máy) do server dựng sẵn (~20x nhỏ hơn 77k tasks) */
  dailyRollups?: MesDailyRollup[];
  /** Danh sách đầy đủ các tác vụ có Wastes > 0 (cả thành phẩm và bán thành phẩm) cho trang Hàng lỗi công đoạn */
  stageWasteTasks?: MesStageWasteTask[];
  /** Từ điển tra cứu Lệnh SX / Mã SP -> Bộ phận do server dựng sẵn */
  lookupMaps?: MesLookupMaps;
  /** Tổng tồn kho của kho hủy, gom theo ngày; không chia theo bộ phận */
  warehouseScrapRollups?: MesWarehouseScrapRollup[];
  /** Chi tiết hàng hủy trong kho HH001 (Final + Intermediate, loại bỏ Tools), đã ánh xạ Bộ phận qua mã công đoạn */
  warehouseScrapItems?: MesWarehouseScrapItem[];
  warehouseScrapWarehouseNumber?: string;
  warehouseScrapAvailable?: boolean;
  compact?: boolean;
  stale?: boolean;
  staleFallback?: boolean;
  syncing?: boolean;
  syncProgress?: MesSyncProgress;
  etag?: string;
  taskCount: number;
  /** Used quantity Final product ở công đoạn cuối đã Finished, khử trùng theo lệnh SX + mã SP */
  totalUsedQuantity: number;
  totalRemainingQuantity: number;
  totalPlannedQuantity: number;
  cached: boolean;
  latencyMs: number;
  updatedAt: string;
}

export interface MesStageWastesResult {
  sourceMode: MesSourceMode;
  sourceLabel: string;
  apiConfigured: boolean;
  apiHost: string;
  stageWasteTasks: MesStageWasteTask[];
  wasteTaskCount: number;
  totalWastes: number;
  cached: boolean;
  stale?: boolean;
  staleFallback?: boolean;
  etag?: string;
  latencyMs: number;
  updatedAt: string;
}

export interface MesNgWarehouseInfo {
  code: string;
  name: string;
}

export interface MesNgMaterialItem {
  id: string;
  number: string;
  warehouseNumber: string;
  productNumber: string;
  productName: string;
  globalTypeOfMaterial: string;
  quantity: number;
  unit: string;
  addQuantity: number;
  addUnit: string;
  batch: string;
  date: string;
  receivedBy: string;
}

export interface MesNgMaterialsResult {
  sourceMode: MesSourceMode;
  sourceLabel: string;
  apiConfigured: boolean;
  apiHost: string;
  items: MesNgMaterialItem[];
  itemCount: number;
  totalQuantity: number;
  warehouses: MesNgWarehouseInfo[];
  cached: boolean;
  stale?: boolean;
  staleFallback?: boolean;
  etag?: string;
  latencyMs: number;
  updatedAt: string;
}

export interface MesNgComponentsResult {
  sourceMode: MesSourceMode;
  sourceLabel: string;
  apiConfigured: boolean;
  apiHost: string;
  warehouseNumber: string;
  items: MesNgMaterialItem[];
  itemCount: number;
  totalQuantity: number;
  excludedInTechnologiesCount?: number;
  technologyCodesCount?: number;
  cached: boolean;
  stale?: boolean;
  staleFallback?: boolean;
  etag?: string;
  latencyMs: number;
  updatedAt: string;
}

export interface SapGrpoMaterialReceiptItem {
  id: string;
  docEntry: number;
  docNum: number;
  lineNum: number;
  docDate: string;
  status: string;
  statusCode: 'O' | 'C';
  itemCode: string;
  itemName: string;
  warehouseCode: string;
  targetWarehouse: string;
  quantity: number;
  inventoryQuantity: number;
  uom: string;
  cardCode: string;
  cardName: string;
}

export interface SapGrpoMaterialReceiptsResult {
  year: number;
  sourceUsed: string;
  items: SapGrpoMaterialReceiptItem[];
  itemCount: number;
  totalQuantity: number;
  openCount: number;
  closedCount: number;
  excludedCancelledCount?: number;
  excludedNonKgCount?: number;
  excludedNonMaterialCount?: number;
  cached?: boolean;
  stale?: boolean;
  etag?: string;
  fetchedAt: string;
}

export interface DashboardTargetsConfig {
  factoryNgPpm: number;
  factoryScrapPpm: number;
  stageDefectNgPpm: number;
  stageDefectDivisionTargets: Record<string, number>;
  stageDefectDivisionScrapTargets: Record<string, number>;
  incomingMaterialNgPct: number;
  incomingMaterialWarehouseTargets: Record<string, number>;
  updatedAt: string;
}

export interface DashboardTargetsPatch {
  factoryNgPpm?: number;
  factoryScrapPpm?: number;
  stageDefectNgPpm?: number;
  stageDefectDivisionTargets?: Record<string, number | null>;
  stageDefectDivisionScrapTargets?: Record<string, number | null>;
  incomingMaterialNgPct?: number;
  incomingMaterialWarehouseTargets?: Record<string, number | null>;
}
