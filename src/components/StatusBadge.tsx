import {
  QC_INSPECTION_MAP,
  QC_PD_DETAIL_MAP,
  QC_STATUS_MAP,
} from '../constants/qcDefinitions';
import type { QcInspectionCode, QcPdDetailCode, QcStatusCode } from '../types/qc';

export function StatusBadge({
  code,
  label,
}: {
  code: QcStatusCode;
  label?: string;
}) {
  const meta = QC_STATUS_MAP[code];
  const display = code === 'OTHER' ? label || meta.name : `${code} - ${meta.name}`;
  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold border whitespace-nowrap ${meta.badgeClass}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${meta.dotClass}`} />
      {display}
    </span>
  );
}

export function InspectionBadge({
  code,
  label,
}: {
  code: QcInspectionCode;
  label?: string;
}) {
  const meta = QC_INSPECTION_MAP[code];
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-semibold border whitespace-nowrap ${meta.badgeClass}`}
      title={label || meta.fullLabel}
    >
      <span className="font-bold">{code === 'OTHER' ? 'Khác' : code}</span>
      {code !== 'OTHER' && <span className="font-normal opacity-90">· {meta.shortName}</span>}
    </span>
  );
}

export function PdDetailBadge({
  code,
  label,
}: {
  code: QcPdDetailCode;
  label?: string;
}) {
  if (code === 'OTHER' && !label) {
    return <span className="text-slate-400 text-xs">—</span>;
  }
  const meta = QC_PD_DETAIL_MAP[code];
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-xs font-semibold border whitespace-nowrap ${meta.badgeClass}`}
      title={label || meta.fullLabel}
    >
      {code === 'OTHER' ? label : `${code} - ${meta.shortName}`}
    </span>
  );
}
