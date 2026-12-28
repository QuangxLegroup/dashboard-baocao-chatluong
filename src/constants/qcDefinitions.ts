import type {
  QcInspectionCode,
  QcPdDetailCode,
  QcStatusCode,
  QualityNoticeTypeCode,
} from '../types/qc';

export interface QcCodeDefinition<T extends string> {
  code: T;
  name: string;
  shortName: string;
  fullLabel: string;
  color: string;
  badgeClass: string;
  dotClass: string;
  pillActiveClass: string;
}

/** 7 Loại kiểm tra chuẩn trên màn hình SAP B1 "Lệnh kiểm tra chất lượng" */
export const QC_INSPECTION_TYPES: readonly QcCodeDefinition<Exclude<QcInspectionCode, 'OTHER'>>[] = [
  {
    code: 'I',
    name: 'Kiểm soát CL đầu vào',
    shortName: 'CL đầu vào',
    fullLabel: 'I - Kiểm soát CL đầu vào',
    color: '#6366f1',
    badgeClass: 'bg-indigo-50 text-indigo-700 border-indigo-200',
    dotClass: 'bg-indigo-500',
    pillActiveClass: 'bg-indigo-600 text-white border-indigo-600 shadow-sm',
  },
  {
    code: 'P',
    name: 'Kiểm soát CL công đoạn',
    shortName: 'CL công đoạn',
    fullLabel: 'P - Kiểm soát CL công đoạn',
    color: '#0284c7',
    badgeClass: 'bg-sky-50 text-sky-700 border-sky-200',
    dotClass: 'bg-sky-500',
    pillActiveClass: 'bg-sky-600 text-white border-sky-600 shadow-sm',
  },
  {
    code: 'O',
    name: 'Kiểm soát CL đầu ra',
    shortName: 'CL đầu ra',
    fullLabel: 'O - Kiểm soát CL đầu ra',
    color: '#0d9488',
    badgeClass: 'bg-teal-50 text-teal-700 border-teal-200',
    dotClass: 'bg-teal-500',
    pillActiveClass: 'bg-teal-600 text-white border-teal-600 shadow-sm',
  },
  {
    code: 'G',
    name: 'Kiểm soát thông tin gia công',
    shortName: 'TT gia công',
    fullLabel: 'G - Kiểm soát thông tin gia công',
    color: '#8b5cf6',
    badgeClass: 'bg-violet-50 text-violet-700 border-violet-200',
    dotClass: 'bg-violet-500',
    pillActiveClass: 'bg-violet-600 text-white border-violet-600 shadow-sm',
  },
  {
    code: 'R',
    name: 'Kiểm soát chất lượng hàng bán trả về',
    shortName: 'Hàng bán trả về',
    fullLabel: 'R - Kiểm soát chất lượng hàng bán trả về',
    color: '#e11d48',
    badgeClass: 'bg-rose-50 text-rose-700 border-rose-200',
    dotClass: 'bg-rose-500',
    pillActiveClass: 'bg-rose-600 text-white border-rose-600 shadow-sm',
  },
  {
    code: 'PD',
    name: 'Kiểm soát chất lượng phòng đo',
    shortName: 'Phòng đo',
    fullLabel: 'PD - Kiểm soát chất lượng phòng đo',
    color: '#0891b2',
    badgeClass: 'bg-cyan-50 text-cyan-800 border-cyan-200',
    dotClass: 'bg-cyan-500',
    pillActiveClass: 'bg-cyan-600 text-white border-cyan-600 shadow-sm',
  },
  {
    code: 'SX',
    name: 'KSCL Trả về từ sản xuất',
    shortName: 'Trả về từ SX',
    fullLabel: 'SX - KSCL Trả về từ sản xuất',
    color: '#ea580c',
    badgeClass: 'bg-orange-50 text-orange-700 border-orange-200',
    dotClass: 'bg-orange-500',
    pillActiveClass: 'bg-orange-600 text-white border-orange-600 shadow-sm',
  },
] as const;

export const QC_INSPECTION_MAP: Record<QcInspectionCode, QcCodeDefinition<QcInspectionCode>> = {
  I: QC_INSPECTION_TYPES[0],
  P: QC_INSPECTION_TYPES[1],
  O: QC_INSPECTION_TYPES[2],
  G: QC_INSPECTION_TYPES[3],
  R: QC_INSPECTION_TYPES[4],
  PD: QC_INSPECTION_TYPES[5],
  SX: QC_INSPECTION_TYPES[6],
  OTHER: {
    code: 'OTHER',
    name: 'Chưa phân loại',
    shortName: 'Khác',
    fullLabel: 'Khác / Chưa phân loại',
    color: '#64748b',
    badgeClass: 'bg-slate-100 text-slate-600 border-slate-200',
    dotClass: 'bg-slate-400',
    pillActiveClass: 'bg-slate-700 text-white border-slate-700 shadow-sm',
  },
};

/** 4 tiêu chí KSCL Chi tiết trong loại PD - Kiểm soát chất lượng phòng đo */
export const QC_PD_DETAIL_TYPES: readonly QcCodeDefinition<Exclude<QcPdDetailCode, 'OTHER'>>[] = [
  {
    code: 'E',
    name: 'Kiểm soát chỉ số đo lường',
    shortName: 'Chỉ số đo lường',
    fullLabel: 'E - Kiểm soát chỉ số đo lường',
    color: '#0284c7',
    badgeClass: 'bg-sky-50 text-sky-700 border-sky-200',
    dotClass: 'bg-sky-500',
    pillActiveClass: 'bg-sky-600 text-white border-sky-600 shadow-sm',
  },
  {
    code: 'SP',
    name: 'Kiểm soát chất lượng sản phẩm',
    shortName: 'CL sản phẩm',
    fullLabel: 'SP - Kiểm soát chất lượng sản phẩm',
    color: '#10b981',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    dotClass: 'bg-emerald-500',
    pillActiveClass: 'bg-emerald-600 text-white border-emerald-600 shadow-sm',
  },
  {
    code: 'MSA',
    name: 'Kiểm soát thông tin MSA',
    shortName: 'Thông tin MSA',
    fullLabel: 'MSA - Kiểm soát thông tin MSA',
    color: '#8b5cf6',
    badgeClass: 'bg-violet-50 text-violet-700 border-violet-200',
    dotClass: 'bg-violet-500',
    pillActiveClass: 'bg-violet-600 text-white border-violet-600 shadow-sm',
  },
  {
    code: 'HC',
    name: 'Kiểm soát hiệu chuẩn',
    shortName: 'Hiệu chuẩn',
    fullLabel: 'HC - Kiểm soát hiệu chuẩn',
    color: '#f59e0b',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    dotClass: 'bg-amber-500',
    pillActiveClass: 'bg-amber-600 text-white border-amber-600 shadow-sm',
  },
] as const;

export const QC_PD_DETAIL_MAP: Record<QcPdDetailCode, QcCodeDefinition<QcPdDetailCode>> = {
  E: QC_PD_DETAIL_TYPES[0],
  SP: QC_PD_DETAIL_TYPES[1],
  MSA: QC_PD_DETAIL_TYPES[2],
  HC: QC_PD_DETAIL_TYPES[3],
  OTHER: {
    code: 'OTHER',
    name: 'Chưa gắn KSCL chi tiết',
    shortName: 'Khác',
    fullLabel: 'Chưa gắn KSCL chi tiết',
    color: '#94a3b8',
    badgeClass: 'bg-slate-100 text-slate-600 border-slate-200',
    dotClass: 'bg-slate-400',
    pillActiveClass: 'bg-slate-700 text-white border-slate-700 shadow-sm',
  },
};

/** 5 Trạng thái lệnh chuẩn trên SAP B1 (1..5) */
export const QC_STATUS_TYPES: readonly QcCodeDefinition<Exclude<QcStatusCode, 'OTHER'>>[] = [
  {
    code: '1',
    name: 'Khởi tạo',
    shortName: 'Khởi tạo',
    fullLabel: '1 - Khởi tạo',
    color: '#f59e0b',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    dotClass: 'bg-amber-500',
    pillActiveClass: 'bg-amber-500 text-white border-amber-500 shadow-sm',
  },
  {
    code: '2',
    name: 'Đã kiểm tra',
    shortName: 'Đã kiểm tra',
    fullLabel: '2 - Đã kiểm tra',
    color: '#10b981',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    dotClass: 'bg-emerald-500',
    pillActiveClass: 'bg-emerald-600 text-white border-emerald-600 shadow-sm',
  },
  {
    code: '3',
    name: 'Đã đóng',
    shortName: 'Đã đóng',
    fullLabel: '3 - Đã đóng',
    color: '#0d9488',
    badgeClass: 'bg-teal-50 text-teal-700 border-teal-200',
    dotClass: 'bg-teal-500',
    pillActiveClass: 'bg-teal-600 text-white border-teal-600 shadow-sm',
  },
  {
    code: '4',
    name: 'Đang kiểm tra',
    shortName: 'Đang kiểm tra',
    fullLabel: '4 - Đang kiểm tra',
    color: '#0ea5e9',
    badgeClass: 'bg-sky-50 text-sky-700 border-sky-200',
    dotClass: 'bg-sky-500',
    pillActiveClass: 'bg-sky-600 text-white border-sky-600 shadow-sm',
  },
  {
    code: '5',
    name: 'Đã kiểm tra 1 phần',
    shortName: 'KT 1 phần',
    fullLabel: '5 - Đã kiểm tra 1 phần',
    color: '#8b5cf6',
    badgeClass: 'bg-violet-50 text-violet-700 border-violet-200',
    dotClass: 'bg-violet-500',
    pillActiveClass: 'bg-violet-600 text-white border-violet-600 shadow-sm',
  },
] as const;

export const QC_STATUS_MAP: Record<QcStatusCode, QcCodeDefinition<QcStatusCode>> = {
  '1': QC_STATUS_TYPES[0],
  '2': QC_STATUS_TYPES[1],
  '3': QC_STATUS_TYPES[2],
  '4': QC_STATUS_TYPES[3],
  '5': QC_STATUS_TYPES[4],
  OTHER: {
    code: 'OTHER',
    name: 'Khác / Chưa rõ',
    shortName: 'Khác',
    fullLabel: 'Khác / Chưa rõ',
    color: '#94a3b8',
    badgeClass: 'bg-slate-100 text-slate-600 border-slate-200',
    dotClass: 'bg-slate-400',
    pillActiveClass: 'bg-slate-700 text-white border-slate-700 shadow-sm',
  },
};

/** Mục tiêu PPM chuẩn nhà máy cho Thông báo chất lượng sản phẩm */
export const DEFAULT_PPM_TARGET = 200;

/** 3 Loại thông báo chất lượng sản phẩm chuẩn SAP B1 (@GNSPL) */
export const QUALITY_NOTICE_TYPES: readonly QcCodeDefinition<
  Exclude<QualityNoticeTypeCode, 'OTHER'>
>[] = [
  {
    code: '1',
    name: 'Sự cố từ khách hàng',
    shortName: 'Khách hàng',
    fullLabel: '1 - Sự cố từ khách hàng',
    color: '#e11d48',
    badgeClass: 'bg-rose-50 text-rose-700 border-rose-200',
    dotClass: 'bg-rose-500',
    pillActiveClass: 'bg-rose-600 text-white border-rose-600 shadow-sm',
  },
  {
    code: '2',
    name: 'Sự cố từ NCC',
    shortName: 'NCC',
    fullLabel: '2 - Sự cố từ NCC',
    color: '#f59e0b',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    dotClass: 'bg-amber-500',
    pillActiveClass: 'bg-amber-500 text-white border-amber-500 shadow-sm',
  },
  {
    code: '3',
    name: 'Sự cố nội bộ',
    shortName: 'Nội bộ',
    fullLabel: '3 - Sự cố nội bộ',
    color: '#0284c7',
    badgeClass: 'bg-sky-50 text-sky-700 border-sky-200',
    dotClass: 'bg-sky-500',
    pillActiveClass: 'bg-sky-600 text-white border-sky-600 shadow-sm',
  },
] as const;

export const QUALITY_NOTICE_MAP: Record<
  QualityNoticeTypeCode,
  QcCodeDefinition<QualityNoticeTypeCode>
> = {
  '1': QUALITY_NOTICE_TYPES[0],
  '2': QUALITY_NOTICE_TYPES[1],
  '3': QUALITY_NOTICE_TYPES[2],
  OTHER: {
    code: 'OTHER',
    name: 'Chưa phân loại',
    shortName: 'Khác',
    fullLabel: 'Chưa phân loại',
    color: '#94a3b8',
    badgeClass: 'bg-slate-100 text-slate-600 border-slate-200',
    dotClass: 'bg-slate-400',
    pillActiveClass: 'bg-slate-700 text-white border-slate-700 shadow-sm',
  },
};
