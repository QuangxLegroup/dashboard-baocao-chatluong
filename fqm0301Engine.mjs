/**
 * Pure Read-Only in-memory query engine implementing SAP HANA Stored Procedure
 * `USP_LEGROUPLOADFQM0301` across all 7 QC inspection types (I, P, O, G, R, PD, SX),
 * 4 PD detail criteria (SP, E, MSA, HC), and 6 statuses (1..6).
 */

function str(v) {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

function num(v) {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function toIsoDate(v) {
  const s = str(v);
  if (!s) return '';

  // YYYY-MM-DD, YYYY/MM/DD, YYYY.MM.DD (with optional time suffix)
  const ymd = s.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})(?:$|\D)/);
  if (ymd) {
    return `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
  }

  // YYYYMMDD (with optional trailing non-digit)
  const compact = s.match(/^(\d{4})(\d{2})(\d{2})(?:$|\D)/);
  if (compact) return `${compact[1]}-${compact[2]}-${compact[3]}`;

  // DD.MM.YYYY, DD/MM/YYYY, DD-MM-YYYY, or DD.MM.YY (with optional trailing time)
  const dmy = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})(?:$|\s|T)/);
  if (dmy) {
    const day = dmy[1].padStart(2, '0');
    const month = dmy[2].padStart(2, '0');
    const year = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    return `${year}-${month}-${day}`;
  }

  return '';
}

function ym(isoDate) {
  return isoDate && isoDate.length >= 7 ? isoDate.slice(0, 7) : '';
}

function inRange(isoDate, fromDate, toDate) {
  if (!isoDate) return false;
  if (fromDate && isoDate < fromDate) return false;
  if (toDate && isoDate > toDate) return false;
  return true;
}

function isActiveDoc(doc) {
  if (!doc || typeof doc !== 'object') return false;
  const canceled = str(doc.CANCELED).toUpperCase();
  if (canceled === 'Y' || canceled === 'C') return false;
  const slCancelled = str(doc.Cancelled).toLowerCase();
  if (slCancelled === 'tyes' || slCancelled === 'y' || slCancelled === 'true') return false;
  const cancelStatus = str(doc.CancelStatus).toLowerCase();
  if (cancelStatus === 'cscancellation' || cancelStatus === 'csyes') return false;
  return true;
}

/**
 * Chỉ giữ chứng từ và dòng ở trạng thái Open trên SAP B1 (DocumentStatus = bost_Open / O, LineStatus = bost_Open / O, chưa hủy).
 * Dùng cho Goods Receipt PO (OPDN - loại I) và Returns (ORDN - loại R).
 */
function isOpenDoc(doc) {
  if (!isActiveDoc(doc)) return false;
  const docStatus = str(doc.DocumentStatus || doc.DocStatus).toLowerCase();
  if (docStatus && docStatus !== 'bost_open' && docStatus !== 'o' && docStatus !== 'open') {
    return false;
  }
  const lineStatus = str(doc.LineStatus).toLowerCase();
  if (lineStatus && lineStatus !== 'bost_open' && lineStatus !== 'o' && lineStatus !== 'open') {
    return false;
  }
  return true;
}

function mapStatus(v) {
  const s = str(v);
  if (!s) return '1';
  return s;
}

function pushToGroupMap(map, key, val) {
  const list = map.get(key);
  if (list) list.push(val);
  else map.set(key, [val]);
}

function toKhoMap(rawMap) {
  if (!rawMap) return new Map();
  if (rawMap instanceof Map) return rawMap;
  const out = new Map();
  for (const [k, v] of Object.entries(rawMap)) {
    out.set(str(k), str(v));
  }
  return out;
}

function makeNormalizedRow({
  orderNo = '',
  loaiKiemTra = '',
  detailType = '',
  trangThai = '1',
  itemCode = '',
  itemName = '',
  docDate = '',
  filterDate = '',
  maLenhSX = '',
  mCongDoan = '',
  tenCongDoan = '',
  cardCode = '',
  cardName = '',
  boPhan = '',
  khoNhap = '',
  whsCode2 = '',
  maMe = '',
  maThietBi = '',
  tenThietBi = '',
  ycNhapkho = 'N',
  quantity = 0,
  daKT = 'N',
  docNumInvoice = null,
  goodsReceiptPO = 0,
  comments = '',
}) {
  return {
    U_SourceMode: 'FQM0301',
    U_OrderNo: orderNo,
    U_LoaiKiemTra: loaiKiemTra,
    U_DetailType: detailType,
    U_TrangThai: trangThai,
    U_ItemCode: itemCode,
    U_ItemName: itemName,
    U_DocDate: docDate,
    U_FilterDate: filterDate || docDate,
    U_MaLenhSX: maLenhSX,
    U_MCongDoan: mCongDoan,
    U_TenCongDoan: tenCongDoan,
    U_CardCode: cardCode,
    U_CardName: cardName,
    U_BoPhan: boPhan,
    U_KhoNhap: khoNhap || whsCode2 || '',
    U_WhsCode2: whsCode2,
    U_MaMe: maMe,
    U_MaThietBi: maThietBi,
    U_TenThietBi: tenThietBi,
    U_YcNhapkho: ycNhapkho,
    U_Quantity: quantity,
    U_DaKT: daKT,
    U_DocNumInvoice: docNumInvoice,
    U_GoodsReceiptPO: goodsReceiptPO,
    U_Comments: comments,
  };
}

/**
 * @param {object} tables
 * @param {object} [options]
 */
export function buildFqm0301Dataset(tables = {}, { fromDate = '', toDate = '', dpName = '' } = {}) {
  const fqm03 = Array.isArray(tables.fqm03) ? tables.fqm03 : [];
  const meslsxCqc = Array.isArray(tables.meslsxCqc) ? tables.meslsxCqc : [];
  const meslsxCd = Array.isArray(tables.meslsxCd) ? tables.meslsxCd : [];
  const meslsxTp = Array.isArray(tables.meslsxTp) ? tables.meslsxTp : [];
  const mtOrder = Array.isArray(tables.mtOrder) ? tables.mtOrder : [];
  const mtPlan = Array.isArray(tables.mtPlan) ? tables.mtPlan : [];
  const fqm02Dr = Array.isArray(tables.fqm02Dr) ? tables.fqm02Dr : [];
  const fqm02Tb = Array.isArray(tables.fqm02Tb) ? tables.fqm02Tb : [];
  const fqm02 = Array.isArray(tables.fqm02) ? tables.fqm02 : [];
  const fqm02Cd = Array.isArray(tables.fqm02Cd) ? tables.fqm02Cd : [];
  const oitm = Array.isArray(tables.oitm) ? tables.oitm : [];
  const ufd1KhoMap = toKhoMap(tables.ufd1KhoMap);
  const opdnLines = Array.isArray(tables.opdnLines) ? tables.opdnLines : [];
  const oignLines = Array.isArray(tables.oignLines) ? tables.oignLines : [];
  const ordnLines = Array.isArray(tables.ordnLines) ? tables.ordnLines : [];
  const ksclSx = Array.isArray(tables.ksclSx) ? tables.ksclSx : [];

  const normFrom = toIsoDate(fromDate) || fromDate || '';
  const normTo = toIsoDate(toDate) || toDate || '';
  const normDp = str(dpName);

  // --- Build O(1) lookup indexes ---
  const fqm03SpMap = new Map();
  const fqm03EMap = new Map();
  const fqm03HcMap = new Map();
  const fqm03MsaList = [];
  const fqm03AllEquipCount = new Map();
  const fqm03BySpoItemLine = new Map();
  const fqm03GBySpoItemLine = new Map();
  const fqm03PMap = new Map();
  const fqm03OMap = new Map();
  const fqm03SxMap = new Map();

  for (const r of fqm03) {
    if (!r || typeof r !== 'object') continue;
    const lo = str(r.U_LoKiemTra || r.U_LoaiKiemTra).toUpperCase();
    const maTb = str(r.U_MaThietBi);
    const itemCode = str(r.U_ItemCode);
    const pdIso = toIsoDate(r.U_PlannedDate || r.CreateDate);
    const pdYm = ym(pdIso);

    if (maTb) {
      fqm03AllEquipCount.set(maTb, (fqm03AllEquipCount.get(maTb) || 0) + 1);
    }

    if (lo === 'SP') {
      const effectiveItem = maTb || itemCode;
      if (effectiveItem && pdYm) pushToGroupMap(fqm03SpMap, `${effectiveItem}|${pdYm}`, r);
    } else if (lo === 'E') {
      if (maTb && pdYm) pushToGroupMap(fqm03EMap, `${maTb}|${pdYm}`, r);
    } else if (lo === 'HC') {
      if (maTb && pdYm) pushToGroupMap(fqm03HcMap, `${maTb}|${pdYm}`, r);
    } else if (lo === 'MSA') {
      fqm03MsaList.push(r);
    } else if (lo === 'P') {
      pushToGroupMap(fqm03PMap, `${itemCode}|${str(r.U_MCongDoan)}|${str(r.U_MaLenhSX)}`, r);
    } else if (lo === 'O') {
      pushToGroupMap(fqm03OMap, `${itemCode}|${str(r.U_MaLenhSX)}`, r);
    } else if (lo === 'SX') {
      pushToGroupMap(fqm03SxMap, itemCode, r);
    }

    const spo = num(r.U_SPO);
    if (spo > 0 && itemCode) {
      const spoKey = `${spo}|${itemCode}|${num(r.Name || 0)}`;
      pushToGroupMap(fqm03BySpoItemLine, spoKey, r);
      if (lo === 'G') {
        pushToGroupMap(fqm03GBySpoItemLine, spoKey, r);
      }
    }
  }

  const fqm02DrByItem = new Map();
  for (const r of fqm02Dr) {
    const ic = str(r?.U_ItemCode);
    if (ic) pushToGroupMap(fqm02DrByItem, ic, r);
  }

  const fqm02ByItem = new Map();
  for (const r of fqm02) {
    const ic = str(r?.U_ItemCode);
    if (ic) pushToGroupMap(fqm02ByItem, ic, r);
  }

  const fqm02CdByItem = new Map();
  for (const r of fqm02Cd) {
    const ic = str(r?.U_ItemCode);
    if (ic) pushToGroupMap(fqm02CdByItem, ic, r);
  }

  const fqm02TbActiveByMaTb = new Map();
  for (const r of fqm02Tb) {
    if (!r || num(r.U_Status) !== 1) continue;
    const tb = str(r.U_MaTB);
    if (tb) pushToGroupMap(fqm02TbActiveByMaTb, tb, r);
  }

  const mtPlanByCode = new Map();
  for (const r of mtPlan) {
    const c = str(r?.Code);
    if (c) mtPlanByCode.set(c, r);
  }

  const oitmByCode = new Map();
  for (const r of oitm) {
    const ic = str(r?.ItemCode);
    if (ic) oitmByCode.set(ic, r);
  }

  const khoDescrForItem = (itemCode) => {
    const itm = oitmByCode.get(itemCode);
    if (!itm) return '';
    const khoCode = str(itm.U_KHO);
    return khoCode ? ufd1KhoMap.get(khoCode) || '' : '';
  };

  const passDpFilterForItem = (itemCode) => {
    if (!normDp) return true;
    const itm = oitmByCode.get(itemCode);
    return itm ? str(itm.U_BP) === normDp : false;
  };

  const rows = [];

  // =========================================================================
  // 1. PD: ((SP UNION E UNION MSA) UNION ALL HC)
  // =========================================================================
  const pdUnionRows = [];

  // 1a. PD -> SP (@MESLSX U_TypeProduct='CQC' LEFT JOIN @FQM02DR & @FQM03 'SP')
  for (const r of meslsxCqc) {
    if (str(r?.U_TypeProduct) !== 'CQC') continue;
    const itemCode = str(r.U_NBProduct);
    if (!itemCode) continue;
    if (!passDpFilterForItem(itemCode)) continue;

    const plannedIso = toIsoDate(r.U_StartDate);
    const f2List = fqm02DrByItem.get(itemCode) || [null];
    const spList = (plannedIso ? fqm03SpMap.get(`${itemCode}|${ym(plannedIso)}`) : null) || [null];

    for (const f2 of f2List) {
      for (const sp of spList) {
        const spPlanned = sp ? toIsoDate(sp.U_PlannedDate) : '';
        const docDate = sp ? spPlanned || plannedIso : plannedIso;
        const filterIso = sp ? spPlanned || toIsoDate(sp.CreateDate) || plannedIso : plannedIso;
        if (!inRange(filterIso, normFrom, normTo)) continue;

        pdUnionRows.push(
          makeNormalizedRow({
            orderNo: sp ? str(sp.Code) : '',
            loaiKiemTra: 'PD',
            detailType: 'SP',
            trangThai: sp ? mapStatus(sp.U_TrangThai) : '1',
            itemCode,
            itemName: str(r.U_NameProduct),
            docDate,
            filterDate: filterIso,
            maLenhSX: str(r.U_NBLenh),
            cardCode: str(r.U_CardCode),
            whsCode2: khoDescrForItem(itemCode),
            ycNhapkho: str(r.U_YcNhapkho) === 'Y' ? 'Y' : 'N',
            daKT: f2 && str(f2.U_ItemCode) ? 'Y' : 'N',
            docNumInvoice: f2 ? f2.DocEntry ?? null : null,
          })
        );
      }
    }
  }

  // 1b. PD -> E (@MT_ORDER + @MT_PLAN U_Depart='QC', U_StatusEquip='1', U_TypeOfQC='0', @FQM02TB U_KSCL='2', U_Status=1)
  for (const t0 of mtOrder) {
    if (!t0) continue;
    const t1 = mtPlanByCode.get(str(t0.U_PlanID));
    if (!t1) continue;
    if (str(t1.U_Depart) !== 'QC') continue;
    if (str(t0.U_StatusEquip ?? t1.U_StatusEquip) !== '1') continue;
    if (str(t1.U_TypeOfQC) !== '0') continue;

    const mCode = str(t1.U_MCode);
    if (!mCode) continue;
    if (!passDpFilterForItem(mCode)) continue;

    const plannedIso = toIsoDate(t0.U_PlannedDate ?? t1.U_PlannedDate);
    if (!inRange(plannedIso, normFrom, normTo)) continue;

    const tbList = (fqm02TbActiveByMaTb.get(mCode) || []).filter((tb) => str(tb.U_KSCL) === '2');
    if (tbList.length === 0) continue;

    const eList = fqm03EMap.get(`${mCode}|${ym(plannedIso)}`) || [null];

    for (const tb of tbList) {
      for (const eRow of eList) {
        const docDate = eRow ? toIsoDate(eRow.U_PlannedDate || eRow.CreateDate || plannedIso) : plannedIso;
        pdUnionRows.push(
          makeNormalizedRow({
            orderNo: eRow ? str(eRow.Code) : '',
            loaiKiemTra: 'PD',
            detailType: 'E',
            trangThai: eRow ? mapStatus(eRow.U_TrangThai) : '1',
            itemCode: str(tb.U_MaTB) || mCode,
            itemName: str(t1.U_MDes),
            docDate,
            filterDate: plannedIso,
            whsCode2: khoDescrForItem(str(tb.U_MaTB) || mCode),
            maThietBi: str(tb.U_MaTB) || mCode,
            tenThietBi: str(t1.U_MDes),
            daKT: str(tb.U_ItemCode) ? 'Y' : 'N',
            docNumInvoice: tb.DocEntry ?? null,
          })
        );
      }
    }
  }

  // 1c. PD -> MSA (MT_ORDER/MT_PLAN TypeOfQC='1' + FQM02TB KSCL='1' UNION ALL @FQM03 'MSA')
  const applyMsaStatus = (itemCode, baseStatus) => {
    const cnt = itemCode ? fqm03AllEquipCount.get(itemCode) || 0 : 0;
    if (cnt === 3) return '2';
    if (cnt > 1 && cnt < 3) return '4';
    if (cnt === 1) return '1';
    return baseStatus;
  };

  for (const t0 of mtOrder) {
    if (!t0) continue;
    const t1 = mtPlanByCode.get(str(t0.U_PlanID));
    if (!t1) continue;
    if (str(t1.U_Depart) !== 'QC') continue;
    if (str(t0.U_StatusEquip ?? t1.U_StatusEquip) !== '1') continue;
    if (str(t1.U_TypeOfQC) !== '1') continue;

    const mCode = str(t1.U_MCode);
    const tbList = (fqm02TbActiveByMaTb.get(mCode) || []).filter((tb) => str(tb.U_KSCL) === '1');
    if (tbList.length === 0) continue;

    const docDate = toIsoDate(t0.U_PlannedDate ?? t1.U_PlannedDate);
    if (!inRange(docDate, normFrom, normTo)) continue;

    for (const tb of tbList) {
      const itemCode = str(tb.U_MaTB) || mCode;
      if (!passDpFilterForItem(itemCode)) continue;
      pdUnionRows.push(
        makeNormalizedRow({
          orderNo: '',
          loaiKiemTra: 'PD',
          detailType: 'MSA',
          trangThai: applyMsaStatus(itemCode, '1'),
          itemCode,
          itemName: str(t1.U_MDes),
          docDate,
          whsCode2: khoDescrForItem(itemCode),
          maThietBi: itemCode,
          tenThietBi: str(t1.U_MDes),
          daKT: 'Y',
          docNumInvoice: tb.DocEntry ?? null,
        })
      );
    }
  }

  for (const r of fqm03MsaList) {
    const itemCode = str(r.U_MaThietBi);
    if (!passDpFilterForItem(itemCode)) continue;
    const docDate = toIsoDate(r.U_PlannedDate || r.CreateDate);
    if (!inRange(docDate, normFrom, normTo)) continue;

    pdUnionRows.push(
      makeNormalizedRow({
        orderNo: str(r.Code),
        loaiKiemTra: 'PD',
        detailType: 'MSA',
        trangThai: applyMsaStatus(itemCode, mapStatus(r.U_TrangThai)),
        itemCode,
        itemName: str(r.U_TenThietBi),
        docDate,
        whsCode2: khoDescrForItem(itemCode),
        maThietBi: itemCode,
        tenThietBi: str(r.U_TenThietBi),
        daKT: itemCode ? 'Y' : 'N',
        docNumInvoice: null,
      })
    );
  }

  // SQL `UNION` deduplication across SP, E, MSA
  const pdSeen = new Set();
  for (const row of pdUnionRows) {
    const dedupKey = [
      row.U_DetailType,
      row.U_OrderNo,
      row.U_ItemCode,
      row.U_ItemName,
      row.U_DocDate,
      row.U_CardCode,
      row.U_TrangThai,
      row.U_MaLenhSX,
      row.U_DocNumInvoice ?? '',
      row.U_DaKT,
    ].join('|');
    if (pdSeen.has(dedupKey)) continue;
    pdSeen.add(dedupKey);
    rows.push(row);
  }

  // 1d. PD -> HC (UNION ALL: MT_ORDER/MT_PLAN TypeOfQC='0' + FQM02TB KSCL='3' + LEFT JOIN @FQM03 'HC')
  for (const t0 of mtOrder) {
    if (!t0) continue;
    const t1 = mtPlanByCode.get(str(t0.U_PlanID));
    if (!t1) continue;
    if (str(t1.U_Depart) !== 'QC') continue;
    if (str(t0.U_StatusEquip ?? t1.U_StatusEquip) !== '1') continue;
    if (str(t1.U_TypeOfQC) !== '0') continue;

    const mCode = str(t1.U_MCode);
    const plannedIso = toIsoDate(t0.U_PlannedDate ?? t1.U_PlannedDate);
    if (!inRange(plannedIso, normFrom, normTo)) continue;

    const tbList = (fqm02TbActiveByMaTb.get(mCode) || []).filter((tb) => str(tb.U_KSCL) === '3');
    if (tbList.length === 0) continue;

    const hcList = fqm03HcMap.get(`${mCode}|${ym(plannedIso)}`) || [null];

    for (const tb of tbList) {
      const itemCode = str(tb.U_MaTB) || mCode;
      if (!passDpFilterForItem(itemCode)) continue;
      for (const hc of hcList) {
        const docDate = toIsoDate(plannedIso || tb.CreateDate);
        rows.push(
          makeNormalizedRow({
            orderNo: hc ? str(hc.Code) : '',
            loaiKiemTra: 'PD',
            detailType: 'HC',
            trangThai: hc ? mapStatus(hc.U_TrangThai) : '1',
            itemCode,
            itemName: str(tb.U_TenTB || t1.U_MDes),
            docDate,
            filterDate: plannedIso,
            whsCode2: khoDescrForItem(itemCode),
            maThietBi: itemCode,
            tenThietBi: str(tb.U_TenTB || t1.U_MDes),
            daKT: str(tb.U_ItemCode) ? 'Y' : 'N',
            docNumInvoice: tb.DocEntry ?? null,
          })
        );
      }
    }
  }

  // =========================================================================
  // 2. I — Kiểm soát chất lượng đầu vào (OPDN/PDN1 — chỉ lấy chứng từ & dòng trạng thái Open)
  // =========================================================================
  const validIGroups = new Set([101, 102, 106]);
  for (const line of opdnLines) {
    if (!isOpenDoc(line)) continue;
    const whs = str(line.WarehouseCode);
    if (whs !== 'QC' && whs !== 'TG005') continue;
    const docDate = toIsoDate(line.DocDate);
    if (!inRange(docDate, normFrom, normTo)) continue;

    const itemCode = str(line.ItemCode);
    const itm = oitmByCode.get(itemCode);
    if (!itm || !validIGroups.has(num(itm.ItemsGroupCode))) continue;
    if (ufd1KhoMap.size > 0 && !ufd1KhoMap.has(str(itm.U_KHO))) continue;
    if (normDp && str(itm.U_BP) !== normDp) continue;

    const whs2 = khoDescrForItem(itemCode);
    const docEntry = num(line.DocEntry);
    const lineNum = num(line.LineNum);
    const f3List = fqm03BySpoItemLine.get(`${docEntry}|${itemCode}|${lineNum}`) || [null];
    const f2List = fqm02ByItem.get(itemCode) || [null];

    for (const t3 of f3List) {
      for (const t5 of f2List) {
        rows.push(
          makeNormalizedRow({
            orderNo: t3 ? str(t3.Code) : '',
            loaiKiemTra: 'I',
            trangThai: t3 ? mapStatus(t3.U_TrangThai) : '1',
            itemCode,
            itemName: str(line.ItemDescription || line.Dscription || itm.ItemName),
            docDate,
            mCongDoan: t3 ? str(t3.U_MCongDoan) : '',
            cardCode: str(line.CardCode),
            cardName: str(line.CardName),
            khoNhap: whs,
            whsCode2: whs2,
            quantity: num(line.Quantity),
            daKT: t5 && str(t5.U_ItemCode) ? 'Y' : 'N',
            docNumInvoice: line.DocNum ?? null,
            goodsReceiptPO: docEntry,
            comments: str(line.Comments),
          })
        );
      }
    }
  }

  // =========================================================================
  // 3. R — Kiểm soát chất lượng hàng bán trả về (ORDN/RDN1 — chỉ lấy chứng từ & dòng trạng thái Open)
  // =========================================================================
  const validRGroups = new Set([102, 103]);
  for (const line of ordnLines) {
    if (!isOpenDoc(line)) continue;
    const docDate = toIsoDate(line.DocDate);
    if (!inRange(docDate, normFrom, normTo)) continue;

    const itemCode = str(line.ItemCode);
    const itm = oitmByCode.get(itemCode);
    if (!itm || !validRGroups.has(num(itm.ItemsGroupCode))) continue;
    if (ufd1KhoMap.size > 0 && !ufd1KhoMap.has(str(itm.U_KHO))) continue;

    const whs2 = khoDescrForItem(itemCode);
    const docEntry = num(line.DocEntry);
    const lineNum = num(line.LineNum);
    const f3List = fqm03BySpoItemLine.get(`${docEntry}|${itemCode}|${lineNum}`) || [null];

    for (const t3 of f3List) {
      rows.push(
        makeNormalizedRow({
          orderNo: t3 ? str(t3.Code) : '',
          loaiKiemTra: 'R',
          trangThai: t3 ? mapStatus(t3.U_TrangThai) : '1',
          itemCode,
          itemName: str(line.ItemDescription || line.Dscription || itm.ItemName),
          docDate,
          mCongDoan: t3 ? str(t3.U_MCongDoan) : '',
          cardCode: str(line.CardCode),
          cardName: str(line.CardName),
          khoNhap: str(line.WarehouseCode),
          whsCode2: whs2,
          quantity: num(line.Quantity),
          daKT: 'N',
          docNumInvoice: line.DocNum ?? null,
          goodsReceiptPO: docEntry,
          comments: str(line.Comments),
        })
      );
    }
  }

  // =========================================================================
  // 4. P — Kiểm soát chất lượng công đoạn (@MESLSX U_FinProduct='CD')
  // =========================================================================
  const pGroups = new Map();
  for (const r of meslsxCd) {
    if (!r || str(r.U_FinProduct) !== 'CD') continue;
    const startIso = toIsoDate(r.U_StartDate);
    if (!inRange(startIso, normFrom, normTo)) continue;

    const qty = num(r.U_Quantity);
    const boPhan = str(r.U_NBBoPhan);
    const stageCode = str(r.U_NBCongDoan);
    const nameProd = str(r.U_NameProduct);
    const nameStage = str(r.U_NameCongDoan);
    const itemCode = str(r.U_NBProduct);
    const maLenhSX = str(r.U_NBLenh);
    const ngayNhapKho = str(r.U_NgayNhapkho);
    const cardCode = str(r.U_CardCode);

    const gKey = [
      qty,
      boPhan,
      startIso,
      stageCode,
      nameProd,
      nameStage,
      itemCode,
      maLenhSX,
      ngayNhapKho,
      cardCode,
    ].join('|');

    const yc = str(r.U_YcNhapkho) === 'Y' ? 'Y' : 'N';
    const existing = pGroups.get(gKey);
    if (existing) {
      if (yc === 'Y') existing.ycNhapkho = 'Y';
    } else {
      pGroups.set(gKey, {
        qty,
        boPhan,
        startIso,
        stageCode,
        nameProd,
        nameStage,
        itemCode,
        maLenhSX,
        ngayNhapKho,
        cardCode,
        ycNhapkho: yc,
      });
    }
  }

  for (const g of pGroups.values()) {
    const itm = oitmByCode.get(g.itemCode);
    const whs2 = khoDescrForItem(g.itemCode);
    const f3List = fqm03PMap.get(`${g.itemCode}|${g.stageCode}|${g.maLenhSX}`) || [null];
    const f2List = fqm02CdByItem.get(g.itemCode) || [null];

    for (const t3 of f3List) {
      for (const t1 of f2List) {
        rows.push(
          makeNormalizedRow({
            orderNo: t3 ? str(t3.Code) : '',
            loaiKiemTra: 'P',
            trangThai: t3 ? mapStatus(t3.U_TrangThai) : '1',
            itemCode: g.itemCode,
            itemName: str(itm?.ItemName || g.nameProd),
            docDate: g.startIso,
            maLenhSX: g.maLenhSX,
            mCongDoan: g.stageCode,
            tenCongDoan: g.nameStage,
            cardCode: g.cardCode,
            boPhan: g.boPhan,
            whsCode2: whs2,
            ycNhapkho: g.ycNhapkho,
            quantity: g.qty,
            daKT: t1 && str(t1.U_ItemCode) ? 'Y' : 'N',
          })
        );
      }
    }
  }

  // =========================================================================
  // 5. O — Kiểm soát chất lượng đầu ra (@MESLSX U_FinProduct='TP', Quantity<>0)
  // =========================================================================
  const oGroups = new Map();
  for (const r of meslsxTp) {
    if (!r || str(r.U_FinProduct) !== 'TP') continue;
    const qty = num(r.U_Quantity);
    if (qty === 0) continue;
    const startIso = toIsoDate(r.U_StartDate);
    if (!inRange(startIso, normFrom, normTo)) continue;

    const itemCode = str(r.U_NBProduct);
    const itm = oitmByCode.get(itemCode);
    if (!itm || !validRGroups.has(num(itm.ItemsGroupCode))) continue;

    const maLenhSX = str(r.U_NBLenh);
    const nameProd = str(r.U_NameProduct);
    const ngayNhapKho = str(r.U_NgayNhapkho);
    const cardCode = str(r.U_CardCode);

    const gKey = [qty, maLenhSX, nameProd, startIso, itemCode, ngayNhapKho, cardCode].join('|');
    const yc = str(r.U_YcNhapkho) === 'Y' ? 'Y' : 'N';
    const existing = oGroups.get(gKey);
    if (existing) {
      if (yc === 'Y') existing.ycNhapkho = 'Y';
    } else {
      oGroups.set(gKey, {
        qty,
        maLenhSX,
        nameProd,
        startIso,
        itemCode,
        ngayNhapKho,
        cardCode,
        ycNhapkho: yc,
      });
    }
  }

  for (const g of oGroups.values()) {
    const whs2 = khoDescrForItem(g.itemCode);
    const f3List = fqm03OMap.get(`${g.itemCode}|${g.maLenhSX}`) || [null];
    const f2List = fqm02DrByItem.get(g.itemCode) || [null];

    for (const t3 of f3List) {
      for (const t5 of f2List) {
        rows.push(
          makeNormalizedRow({
            orderNo: t3 ? str(t3.Code) : '',
            loaiKiemTra: 'O',
            trangThai: t3 ? mapStatus(t3.U_TrangThai) : '1',
            itemCode: g.itemCode,
            itemName: g.nameProd,
            docDate: g.startIso,
            maLenhSX: g.maLenhSX,
            cardCode: g.cardCode,
            whsCode2: whs2,
            ycNhapkho: g.ycNhapkho,
            quantity: g.qty,
            daKT: t5 && str(t5.U_ItemCode) ? 'Y' : 'N',
          })
        );
      }
    }
  }

  // =========================================================================
  // 6. G — Kiểm soát thông tin gia công (OIGN/IGN1 WhsCode='QC')
  // =========================================================================
  for (const line of oignLines) {
    if (!isActiveDoc(line)) continue;
    if (str(line.WarehouseCode) !== 'QC') continue;
    const docDate = toIsoDate(line.DocDate);
    if (!inRange(docDate, normFrom, normTo)) continue;

    const itemCode = str(line.ItemCode);
    const docEntry = num(line.DocEntry);
    const lineNum = num(line.LineNum);
    const whs2 = khoDescrForItem(itemCode);
    const f3List = fqm03GBySpoItemLine.get(`${docEntry}|${itemCode}|${lineNum}`) || [null];

    for (const t3 of f3List) {
      rows.push(
        makeNormalizedRow({
          orderNo: t3 ? str(t3.Code) : '',
          loaiKiemTra: 'G',
          trangThai: t3 ? mapStatus(t3.U_TrangThai) : '1',
          itemCode,
          itemName: str(line.ItemDescription || line.Dscription || oitmByCode.get(itemCode)?.ItemName),
          docDate,
          mCongDoan: t3 ? str(t3.U_MCongDoan) : '',
          cardCode: str(line.CardCode),
          cardName: str(line.CardName),
          khoNhap: 'QC',
          whsCode2: whs2,
          quantity: num(line.Quantity),
          daKT: 'N',
          docNumInvoice: line.DocNum ?? null,
          goodsReceiptPO: docEntry,
          comments: str(line.Comments),
        })
      );
    }
  }

  // =========================================================================
  // 7. SX — KSCL Trả về từ sản xuất (KSCL_SX JOIN @FQM03 'SX', fallback @FQM03 'SX')
  // =========================================================================
  let sxFallback = false;
  if (ksclSx.length > 0) {
    const sxSeen = new Set();
    for (const t0 of ksclSx) {
      if (!t0) continue;
      const docDate = toIsoDate(t0.NgayTao);
      if (!inRange(docDate, normFrom, normTo)) continue;
      const itemCode = str(t0.MaHang);
      const itm = oitmByCode.get(itemCode);
      const whs2 = khoDescrForItem(itemCode);
      const f3List = fqm03SxMap.get(itemCode) || [null];

      for (const t1 of f3List) {
        const row = makeNormalizedRow({
          orderNo: t1 ? str(t1.Code) : '',
          loaiKiemTra: 'SX',
          trangThai: t1 ? mapStatus(t1.U_TrangThai) : '1',
          itemCode,
          itemName: str(itm?.ItemName),
          docDate,
          cardCode: str(t0.U_CardCode || t1?.U_CardCode),
          boPhan: str(t0.MaBoPhan),
          khoNhap: str(t0.MaDenKho),
          whsCode2: whs2,
          maMe: str(t0.SoLo),
          quantity: num(t0.SoLuong),
          daKT: 'N',
          goodsReceiptPO: num(t0.id_Phieu),
        });
        const k = [
          row.U_OrderNo,
          row.U_ItemCode,
          row.U_DocDate,
          row.U_TrangThai,
          row.U_KhoNhap,
          row.U_MaMe,
          row.U_Quantity,
          row.U_GoodsReceiptPO,
          row.U_BoPhan,
        ].join('|');
        if (sxSeen.has(k)) continue;
        sxSeen.add(k);
        rows.push(row);
      }
    }
  } else {
    sxFallback = true;
    for (const list of fqm03SxMap.values()) {
      for (const r of list) {
        const docDate = toIsoDate(r.CreateDate || r.U_PlannedDate);
        if (!inRange(docDate, normFrom, normTo)) continue;
        const itemCode = str(r.U_ItemCode);
        rows.push(
          makeNormalizedRow({
            orderNo: str(r.Code),
            loaiKiemTra: 'SX',
            trangThai: mapStatus(r.U_TrangThai),
            itemCode,
            itemName: str(r.U_ItemName || oitmByCode.get(itemCode)?.ItemName),
            docDate,
            maLenhSX: str(r.U_MaLenhSX),
            mCongDoan: str(r.U_MCongDoan),
            cardCode: str(r.U_CardCode),
            khoNhap: str(r.U_KhoNhap),
            whsCode2: khoDescrForItem(itemCode),
            maMe: str(r.U_MaMe),
            quantity: num(r.U_SLKeHoach),
            daKT: 'N',
          })
        );
      }
    }
  }

  // --- Aggregate stats ---
  const byType = { I: 0, P: 0, O: 0, G: 0, R: 0, PD: 0, SX: 0 };
  const byPdDetail = { SP: 0, E: 0, MSA: 0, HC: 0 };
  const byStatus = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, OTHER: 0 };

  for (const r of rows) {
    if (r.U_LoaiKiemTra in byType) byType[r.U_LoaiKiemTra] += 1;
    if (r.U_LoaiKiemTra === 'PD' && r.U_DetailType in byPdDetail) {
      byPdDetail[r.U_DetailType] += 1;
    }
    if (r.U_TrangThai in byStatus) byStatus[r.U_TrangThai] += 1;
    else byStatus.OTHER += 1;
  }

  return {
    rows,
    stats: {
      total: rows.length,
      byType,
      byPdDetail,
      byStatus,
      sxFallback,
    },
  };
}
