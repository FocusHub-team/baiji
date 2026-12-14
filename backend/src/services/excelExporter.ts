import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { prisma } from '../lib/prisma';
import { FundPivotRow, PivotRow } from '../types/sop';
import { parseMoney, round2 } from './fileParser';
import { periodOfDate } from './reconciliationEngine';
import { writeSummary38 } from './summaryTemplate38';
import { getDownloadDir } from '../config/runtimePaths';

const CHANNEL_LABELS: Record<string, string> = {
  YOUZAN: '有赞',
  KUAISHOU: '快手',
  XIAOHONGSHU: '小红书',
};

const THIN_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: 'FFD0D7DE' } },
  left: { style: 'thin', color: { argb: 'FFD0D7DE' } },
  bottom: { style: 'thin', color: { argb: 'FFD0D7DE' } },
  right: { style: 'thin', color: { argb: 'FFD0D7DE' } },
};

const BLACK_BORDER: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: 'FF000000' } },
  left: { style: 'thin', color: { argb: 'FF000000' } },
  bottom: { style: 'thin', color: { argb: 'FF000000' } },
  right: { style: 'thin', color: { argb: 'FF000000' } },
};

function styleTableHeader(row: ExcelJS.Row, colCount: number, fgColor = 'FFEBF1F5') {
  row.height = 24;
  for (let c = 1; c <= colCount; c++) {
    const cell = row.getCell(c);
    cell.font = { bold: true, color: { argb: 'FF1F2D3D' }, size: 10, name: '宋体' };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fgColor } };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = THIN_BORDER;
  }
}

function stylePivotCell(cell: ExcelJS.Cell, isHeaderOrTotal = false) {
  cell.font = { bold: isHeaderOrTotal, color: { argb: 'FF000000' }, size: 10, name: '宋体' };
  if (isHeaderOrTotal) {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FF8EA9DB' } },
      bottom: { style: 'thin', color: { argb: 'FF8EA9DB' } },
    };
  } else {
    cell.border = {};
  }
}

const FUND_CATEGORY_ORDER = [
  '订单入账',
  '交易手续费',
  '手机验证收费',
  '退款',
  '消费者保障服务费-放心购',
  '消费者保障服务费-退货包运费',
  '小额打款',
  '云服务费',
];

function sortFundPivot(list: FundPivotRow[]): FundPivotRow[] {
  return [...list].sort((a, b) => {
    const ia = FUND_CATEGORY_ORDER.indexOf(a.category);
    const ib = FUND_CATEGORY_ORDER.indexOf(b.category);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.category.localeCompare(b.category, 'zh-CN');
  });
}

function fillRowColor(ws: ExcelJS.Worksheet, rowIdx: number, cols: number[], argb: string, bold = false) {
  const row = ws.getRow(rowIdx);
  for (const col of cols) {
    const cell = row.getCell(col);
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
    if (bold) {
      cell.font = { ...(cell.font || {}), bold: true, size: 11, name: '宋体' };
    }
  }
}

function colIndexToLetter(colIdx: number): string {
  let letter = '';
  let n = colIdx;
  while (n > 0) {
    const rem = (n - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    n = Math.floor((n - 1) / 26);
  }
  return letter;
}

const PREFERRED_ORDER_HEADERS = [
  '订单号', '外部订单编号', '归属店铺', '销售渠道', '订单状态', '订单类型',
  '订单创建时间', '交易成功时间', '买家付款时间', '订单发货时间', '收货人省份',
  '商品金额合计', '店铺优惠合计', '应收订单金额', '订单实付金额', '实付款', '商家应收金额(元)',
  '订单抵用积分数', '储值/礼品卡支付金额', '储值/礼品卡本金', '储值/礼品卡赠送金',
  '运费', '支付营销优惠', '店铺优惠方式', '付款方式', '支付流水号', '税费',
  '资金结算状态', '订单退款状态', '订单已退款金额',
];

/** 小红书《订单明细》原始 80 列顺序（PostgreSQL JSONB 不保键序，用此清单 1:1 还原人工表/千帆原导出列序） */
const XHS_ORDER_HEADERS = [
  '订单号', '订单状态', '售后状态', '订单类型', '订单标记',
  '收件人姓名', '收件人电话', '收件人地址', '省', '市', '区', '区域编码',
  '小红书编码', '条形码', '规格ID', '达人ID', '达人名称', 'SKU名称', 'SKU规格', 'SKU件数',
  '是否为赠品', '发票/Invoice', '商品总价(元)', '用户应付金额(元)', '平台优惠(元)',
  '店铺优惠(元)', '支付渠道优惠(元)', 'SKU商家改价(元)', '商家应收金额(元)（支付金额）',
  '支付方式', '支付渠道订单号', '支付期数', '利息费用', '手续费承担方', '支付时间',
  'sku净重(kg)', '包裹总净重(kg)', '包裹总运费(元)', '快递公司', '快递单号', '发货链接',
  '大头笔/Paint Marker', '集包地/Express Extend 1', '三段码/Express Extend 2',
  '订购人身份证姓名/ID Name', '订购人身份证号/ID Number', '收件人身份证姓名', '收件人身份证号',
  '订单创建时间', '预售订单开始发货时间', '预售订单截止发货时间', '承诺发货时间',
  '订单发货时间', '订单签收时间', '订单完成时间', '订单取消时间', '发货仓库',
  '确认收货类型', '是否延迟收货', '用户备注', '包裹备注标记', '包裹备注信息', '异常原因',
  '店铺名称', '用户编号', '运费模版名称', '物流方案名称', '第三方机构订单号', '国补模式',
  '供应商id', '供应商名称', '商家编码', '商品ID', '商品名称', '供货商ID', '供货商名称',
  '供货单号', '旧机回收单状态', '旧机型号', '旧机回收金额(元)',
];

/** 快手《订单明细》人工参考表标准 26 列顺序 */
const KS_ORDER_HEADERS = [
  '订单号', '赠品订单号', '订单创建时间', '订单支付时间', '预售定金支付时间', '交易成功时间',
  '订单状态', '实付款', '平台补贴', '主播补贴', '混资活动优惠', '支付优惠',
  '商品名称', '商品ID', '渠道', 'CPS达人ID', 'CPS达人昵称', '预估推广佣金', '预估推广者分佣比例',
  '团长ID', '团长昵称', '快赚客ID', '快赚客昵称', '授权推广者ID', '授权推广者昵称', '发货时间',
];

/** 快手《结算订单》人工参考表标准 41 列顺序 */
const KS_SETTLEMENT_HEADERS = [
  '商家ID', '订单号', '商品ID', '商品名称', '商品数量', '订单创建时间', '订单实付(元)',
  '政府补贴', '支付营销补贴', '平台补贴', '商家补贴(元)', '达人补贴', '达人补贴明细',
  '合计收入(元)', '订单退款(元)', '支付营销回退（元）', '技术服务费(元)', '预售增收技术服务费（元）',
  '达人ID', 'MCN机构ID', '达人佣金(元)', '团长id', '团长佣金(元)', '佣金模式',
  '快赚客ID', '快赚客佣金(元)', '服务商ID', '服务商佣金(元)', '分账基数', '其他收费', '其他收费明细',
  '合计支出(元)', '实际结算金额(元)', '实际结算时间', '结算规则', '资金渠道', '账户名称',
  '结算商户号', '备注', '消费金信息', '运费',
];

const PREFERRED_FUND_HEADERS = [
  '类型', '动账类型', '名称', '业务单号', '订单号', '关联订单号', '支付流水号', '关联单号',
  '交易来源地', '账务主体', '账户', '收入(元)', '支出(元)', '发生额', '发生额(元)', '余额(元)',
  '支付方式', '交易对手', '渠道', '下单时间', '入账时间', '动账时间', '交易时间',
  '操作人', '附加信息', '备注', '描述', '来源',
];

function extractRawHeaders(records: Array<{ rawData: any }>, preferred: string[] = []): string[] {
  const keySet = new Set<string>();
  for (const r of records.slice(0, 20)) {
    if (r.rawData && typeof r.rawData === 'object') {
      for (const k of Object.keys(r.rawData)) {
        if (k && !k.startsWith('__EMPTY')) keySet.add(k);
      }
    }
  }
  const all = Array.from(keySet);
  const ordered = preferred.filter((k) => keySet.has(k));
  const rest = all.filter((k) => !ordered.includes(k));
  return [...ordered, ...rest];
}

function isMoneyColumnName(name: string): boolean {
  return /(金额|收入|支出|余额|实付|应收|发生额|服务费|佣金|退款|运费|优惠|税费|差异)/.test(name);
}

const NUMERIC_TEXT = /^-?[\d,]+(\.\d+)?$/;
const DATE_TEXT = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
/** 单号 / 编号类列：任何情况下都不能转成数字（16~22 位会丢精度、且跨表类型不一致导致 VLOOKUP 命中不了） */
const ID_COLUMN = /(单号|编号|流水|订单号|商家ID|商品ID|ID|id|编码|代码|条形码|电话|手机|卡号|卡券|账号|商户号|IMEI|SN)/;

/**
 * 写原始行时的值处理：
 * - 只有「看起来真的是数字」才转数字，文本列（如「满减送(-10.00)」「退款成功（部分退款）」）原样保留；
 * - 单号/编号/ID 类列、前导 0 的串、>=12 位纯数字串一律保留字符串，避免精度丢失与跨表类型冲突；
 * - 日期用 `Date.UTC` 构造：ExcelJS 按 UTC 分量写序列值，用本地时间构造会整体倒退 8 小时；
 * - 其它保持字符串，空值保持空。
 */
export function coerceRawValue(header: string, value: unknown): any {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value;
  const text = String(value).replace(/^\t+/, '').trim();
  if (!text) return '';

  if (ID_COLUMN.test(header)) return text;

  const dateMatch = text.match(DATE_TEXT);
  if (dateMatch) {
    const [, y, mo, d, hh, mi, ss] = dateMatch;
    const date = new Date(
      Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(hh || 0), Number(mi || 0), Number(ss || 0))
    );
    if (!Number.isNaN(date.getTime())) return date;
  }

  const cleaned = text.replace(/[￥¥,\s元]/g, '');
  if (NUMERIC_TEXT.test(cleaned)) {
    // 前导 0（如 007xxx）或 >=12 位整数：保留字符串
    const digits = cleaned.replace(/^-/, '').split('.')[0];
    if (/^0\d+/.test(cleaned) || digits.length >= 12) return text;
    const num = Number(cleaned);
    if (!Number.isFinite(num)) return text;
    // 金额列保留 2 位；费率/比例这类保留原始精度，不四舍五入
    const decimals = (cleaned.split('.')[1] || '').length;
    return decimals > 2 ? num : round2(num);
  }
  return text;
}

/** 原始行落盘后的统一收尾：日期列给 numFmt、金额列右对齐。 */
function finishRawRow(row: ExcelJS.Row): void {
  row.font = { size: 10, name: '宋体' };
  row.eachCell((cell) => {
    if (cell.value instanceof Date) cell.numFmt = 'yyyy-mm-dd hh:mm:ss';
  });
}

/**
 * 严格按 SOP 1:1 还原全部 5 个子表（保留原始完整字段、实时 Excel 公式、右侧透视表与 SOP 视觉样式）：
 * Sheet 1: ×月订单明细（保留原始全部列 + 冻结首行）
 * Sheet 2: 资金明细 / 资金账单（保留原始全部列 + 右侧蓝底透视汇总表 + 实时 SUMIF/SUM 公式）
 * Sheet 3: 货款收支（有赞：保留原始订单入账列 + 右侧按业务单号透视）或 结算明细（快手/小红书：保留原始全部列）
 * Sheet 4: 发货v收款（严格对齐各渠道 SOP 列顺序 + 实时公式 + 新增列淡橙高亮 + 右侧透视汇总表）
 * Sheet 5: 汇总（左侧 A1:C39 严格 1:1 还原 SOP 模板 + 右侧 E:J 保留两张透视分析表）
 */
export async function exportBatchWorkbook(batchId: string): Promise<{
  buffer: Buffer;
  fileName: string;
}> {
  const batch = await prisma.accountingBatch.findUnique({
    where: { id: batchId },
    include: {
      monthlySummary: true,
      orders: true,
      funds: { orderBy: { bookedAt: 'asc' } },
      settlements: true,
      reconciliationItems: {
        orderBy: [{ isCarryOver: 'desc' }, { orderNo: 'asc' }],
      },
    },
  });

  if (!batch) {
    throw new Error('核算账期不存在');
  }

  const [yearStr, monthStr] = batch.period.split('-');
  const monthNum = Number(monthStr) || 10;
  const channelLabel = CHANNEL_LABELS[batch.channel] || batch.channel;
  const summary = batch.monthlySummary;

  const prevM = monthNum === 1 ? 12 : monthNum - 1;
  const prevY = monthNum === 1 ? Number(yearStr) - 1 : Number(yearStr);
  const prevPeriod = `${prevY}-${String(prevM).padStart(2, '0')}`;
  const prevBatch = await prisma.accountingBatch.findUnique({
    where: { channel_period: { channel: batch.channel, period: prevPeriod } },
    include: { monthlySummary: true },
  });
  const openingReceivable =
    summary?.openingReceivable !== null && summary?.openingReceivable !== undefined
      ? Number(summary.openingReceivable)
      : prevBatch?.monthlySummary
      ? Number(prevBatch.monthlySummary.shippedUnpaidAmount)
      : 0;

  const wb = new ExcelJS.Workbook();
  wb.creator = '电商渠道核算系统';
  wb.created = new Date();

  const yyyymm = `${yearStr}${String(monthNum).padStart(2, '0')}`;

  // 按渠道严格遵循 SOP 的底部子表名称与顺序：
  // 有赞：×月有赞订单明细 → 资金明细 → 货款收支 → 发货v收款 → 汇总
  // 快手：YYYYMM资金账单 → 结算账单 → 订单明细 → 发货v收款 → 汇总
  // 小红书：资金明细 → 订单明细 → 结算明细 → 发货v收款 → 汇总
  const orderSheetName =
    batch.channel === 'YOUZAN' ? `${monthNum}月${channelLabel}订单明细` : '订单明细';
  const fundSheetName =
    batch.channel === 'KUAISHOU' ? `${yyyymm}资金账单` : '资金明细';
  const thirdSheetName =
    batch.channel === 'YOUZAN'
      ? '货款收支'
      : batch.channel === 'KUAISHOU'
      ? '结算订单'
      : '结算明细';

  let wsOrders: ExcelJS.Worksheet;
  let wsFund: ExcelJS.Worksheet;
  let wsThird: ExcelJS.Worksheet;

  if (batch.channel === 'YOUZAN') {
    // 若已抓取到有赞「对账单明细」期末余额截图，则按人工参考表在最前面生成「1」子表并嵌入截图
    const shotCandidates = [
      path.join(getDownloadDir('youzan', batch.period), 'closing_balance_screenshot.png'),
      path.resolve(process.cwd(), '.rpa-downloads', 'youzan', batch.period, 'closing_balance_screenshot.png'),
      path.resolve(__dirname, '..', '..', '.rpa-downloads', 'youzan', batch.period, 'closing_balance_screenshot.png'),
    ];
    const shotPath = shotCandidates.find((p) => fs.existsSync(p));
    if (shotPath) {
      const wsShot = wb.addWorksheet('1');
      const imgId = wb.addImage({
        filename: shotPath,
        extension: 'png',
      });
      wsShot.addImage(imgId, {
        tl: { col: 0, row: 0 },
        ext: { width: 1360, height: 765 },
      });
    }
    wsOrders = wb.addWorksheet(orderSheetName);
    wsFund = wb.addWorksheet(fundSheetName);
    wsThird = wb.addWorksheet(thirdSheetName);
  } else if (batch.channel === 'KUAISHOU') {
    wsFund = wb.addWorksheet(fundSheetName);
    wsOrders = wb.addWorksheet(orderSheetName);
    wsThird = wb.addWorksheet(thirdSheetName);
  } else {
    // 小红书人工参考表顺序：资金明细 → 结算明细 → 订单明细 → 发货v收款 → 汇总
    wsFund = wb.addWorksheet(fundSheetName);
    wsThird = wb.addWorksheet(thirdSheetName);
    wsOrders = wb.addWorksheet(orderSheetName);
  }

  // ================= 订单明细 Sheet（保留原始导出全部列；快手严格对齐人工参考表 26 列） =================
  const orderRawHeaders =
    batch.channel === 'KUAISHOU'
      ? KS_ORDER_HEADERS
      : extractRawHeaders(
          batch.orders as any[],
          batch.channel === 'XIAOHONGSHU' ? XHS_ORDER_HEADERS : PREFERRED_ORDER_HEADERS
        );
  if (orderRawHeaders.length > 0) {
    wsOrders.columns = orderRawHeaders.map((h) => ({
      header: h,
      key: h,
      width: h.includes('时间') || h.includes('单号') || h.includes('流水') ? 22 : isMoneyColumnName(h) ? 14 : 15,
    }));
    styleTableHeader(wsOrders.getRow(1), orderRawHeaders.length);
    const currentPeriodOrders = (batch.orders as any[]).filter((o) => {
      const created = String(o.orderCreatedAt || '').replace(/\//g, '-');
      const ym = created.match(/^(\d{4})-(\d{1,2})/);
      if (!ym) return true;
      return `${ym[1]}-${ym[2].padStart(2, '0')}` === batch.period;
    });
    const orderedRows =
      batch.channel === 'KUAISHOU'
        ? [...currentPeriodOrders].sort((a, b) =>
            String(b.orderCreatedAt || b.orderNo || '').localeCompare(String(a.orderCreatedAt || a.orderNo || ''))
          )
        : currentPeriodOrders;
    for (const o of orderedRows) {
      const raw = o.rawData || {};
      const rowValues: Record<string, any> = {};
      for (const h of orderRawHeaders) {
        const v = raw[h] ?? '';
        rowValues[h] = coerceRawValue(h, v);
      }
      const added = wsOrders.addRow(rowValues);
      finishRawRow(added);
    }
  } else {
    wsOrders.columns = [
      { header: '订单号', key: 'orderNo', width: 26 },
      { header: '订单状态', key: 'orderStatus', width: 14 },
      { header: '订单创建时间', key: 'orderCreatedAt', width: 20 },
      { header: '交易成功时间', key: 'completedAt', width: 20 },
      { header: '订单发货时间', key: 'shippedAt', width: 20 },
      { header: batch.channel === 'XIAOHONGSHU' ? '商家应收金额(元)' : '订单实付金额', key: 'paidAmount', width: 16 },
    ];
    styleTableHeader(wsOrders.getRow(1), 6);
    batch.orders.forEach((o: any) => {
      const r = wsOrders.addRow({
        orderNo: o.orderNo,
        orderStatus: o.orderStatus,
        orderCreatedAt: o.orderCreatedAt || '',
        completedAt: o.completedAt || '',
        shippedAt: o.shippedAt || '',
        paidAmount: Number(o.paidAmount),
      });
      r.font = { size: 10, name: '宋体' };
    });
  }
  wsOrders.views = [{ state: 'frozen', ySplit: 1 }];

  // ================= 资金明细 / YYYYMM资金账单 Sheet =================
  const fundRawHeaders = extractRawHeaders(batch.funds as any[], PREFERRED_FUND_HEADERS);
  const hasFundRaw = fundRawHeaders.length > 0;
  const fundPivot = sortFundPivot((summary?.fundPivotJson as unknown as FundPivotRow[]) || []);

  if (batch.channel === 'KUAISHOU') {
    // 严格 1:1 还原快手 SOP《202611资金账单》A~I 列 + J~N 按收/支分列交叉透视表
    const ksFundCols = [
      { header: '账务流水号', key: 'serial', width: 24 },
      { header: '关联业务单号', key: 'orderNo', width: 20 },
      { header: '入账时间', key: 'bookedAt', width: 19 },
      { header: '账务方向', key: 'dir', width: 9 },
      { header: '发生额（元）', key: 'amount', width: 13 },
      { header: '期末余额（元）', key: 'balance', width: 14 },
      { header: '业务类型', key: 'bizType', width: 11 },
      { header: '描述', key: 'desc', width: 34 },
      { header: '备注', key: 'remark', width: 20 },
    ];
    wsFund.columns = ksFundCols;
    wsFund.getRow(1).font = { bold: false, size: 10, name: '宋体' };
    wsFund.getRow(1).height = 20;
    wsFund.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 9 } };

    for (const f of batch.funds as any[]) {
      const raw = f.rawData || {};
      const net = Number(f.netAmount);
      const isIncome = net >= 0;
      const rawDesc = String(f.description || raw['描述'] || raw['业务描述'] || '').replace(/^原因[:：]\s*/, '');
      const rawBal =
        raw['期末余额（元）'] ??
        raw['期末余额(元)'] ??
        raw['余额（元）'] ??
        raw['余额(元)'] ??
        raw['交易后余额_元'] ??
        '';
      const r = wsFund.addRow({
        serial: String(raw['财务流水号'] || raw['账务流水号'] || ''),
        orderNo: f.orderNo || '',
        bookedAt: f.bookedAt || '',
        dir: isIncome ? '收' : '支',
        amount: round2(Math.abs(net)),
        balance: rawBal !== '' ? parseMoney(rawBal) : '',
        bizType: f.fundType || '',
        desc: rawDesc,
        remark: f.normalizedCategory || '',
      });
      r.font = { size: 10, name: '宋体' };
      r.getCell(5).numFmt = '0.##';
      if (rawBal !== '') r.getCell(6).numFmt = '0.00';
    }

    // 右侧 J~N 列（1:1 还原快手人工参考表按「备注 × 账务方向(收/支)」交叉透视表）
    const ksLastRow = Math.max(2, batch.funds.length + 1);
    wsFund.getColumn(10).width = 22;
    wsFund.getColumn(11).width = 13;
    wsFund.getColumn(12).width = 13;
    wsFund.getColumn(13).width = 10;
    wsFund.getColumn(14).width = 13;

    wsFund.getRow(1).getCell(10).value = '求和项:发生额（元）';
    wsFund.getRow(1).getCell(11).value = '账务方向';
    for (let c = 10; c <= 14; c++) {
      wsFund.getRow(1).getCell(c).alignment = { horizontal: 'left', vertical: 'middle' };
      stylePivotCell(wsFund.getRow(1).getCell(c), true);
    }

    ['备注', '收', '支', '(空白)', '总计'].forEach((h, i) => {
      const c = wsFund.getRow(2).getCell(10 + i);
      c.value = h;
      c.alignment = { horizontal: i === 0 ? 'left' : 'right', vertical: 'middle' };
      stylePivotCell(c, true);
    });

    fundPivot.forEach((fp, idx) => {
      const rIdx = 3 + idx;
      const r = wsFund.getRow(rIdx);
      const incVal = round2(Math.abs(Number(fp.incomeAmount) || 0));
      const expVal = round2(Math.abs(Number(fp.expenseAmount) || 0));
      const rowTotal = round2(incVal + expVal);

      r.getCell(10).value = fp.category;
      r.getCell(10).alignment = { horizontal: 'left', vertical: 'middle' };

      r.getCell(11).value =
        incVal !== 0
          ? {
              formula: `SUMIFS($E$2:$E$${ksLastRow},$I$2:$I$${ksLastRow},J${rIdx},$D$2:$D$${ksLastRow},"收")`,
              result: incVal,
            }
          : null;
      r.getCell(12).value =
        expVal !== 0
          ? {
              formula: `SUMIFS($E$2:$E$${ksLastRow},$I$2:$I$${ksLastRow},J${rIdx},$D$2:$D$${ksLastRow},"支")`,
              result: expVal,
            }
          : null;
      r.getCell(13).value = null;
      r.getCell(14).value = { formula: `SUM(K${rIdx}:M${rIdx})`, result: rowTotal };

      [11, 12, 13, 14].forEach((colIdx) => {
        if (r.getCell(colIdx).value !== null) r.getCell(colIdx).numFmt = '0.##';
        r.getCell(colIdx).alignment = { horizontal: 'right', vertical: 'middle' };
      });
      for (let c = 10; c <= 14; c++) stylePivotCell(r.getCell(c), false);
    });

    const ksTotalIdx = 3 + fundPivot.length;
    const ksTr = wsFund.getRow(ksTotalIdx);
    const ksIncSum = round2(fundPivot.reduce((a, b) => a + Math.abs(Number(b.incomeAmount) || 0), 0));
    const ksExpSum = round2(fundPivot.reduce((a, b) => a + Math.abs(Number(b.expenseAmount) || 0), 0));
    const ksAllSum = round2(ksIncSum + ksExpSum);

    ksTr.getCell(10).value = '总计';
    ksTr.getCell(10).alignment = { horizontal: 'left', vertical: 'middle' };
    ksTr.getCell(11).value = fundPivot.length > 0 ? { formula: `SUM(K3:K${ksTotalIdx - 1})`, result: ksIncSum } : 0;
    ksTr.getCell(12).value = fundPivot.length > 0 ? { formula: `SUM(L3:L${ksTotalIdx - 1})`, result: ksExpSum } : 0;
    ksTr.getCell(13).value = null;
    ksTr.getCell(14).value = fundPivot.length > 0 ? { formula: `SUM(N3:N${ksTotalIdx - 1})`, result: ksAllSum } : 0;
    [11, 12, 14].forEach((colIdx) => {
      ksTr.getCell(colIdx).numFmt = '0.##';
      ksTr.getCell(colIdx).alignment = { horizontal: 'right', vertical: 'middle' };
    });
    for (let c = 10; c <= 14; c++) stylePivotCell(ksTr.getCell(c), true);
  } else if (batch.channel === 'XIAOHONGSHU') {
    // 严格 1:1 还原小红书人工参考表《资金明细》：
    // A动账时间 | B业务单号 | C动账场景 | D动账方向 | E收入 | F支出（负数） | G动账账户 | H动账后余额
    // I留空 | J~K: 透视表1（按B列业务单号汇总E列收入） | L~N: 透视表2（按C列动账场景汇总E收入/F支出）
    wsFund.columns = [
      { header: '动账时间', key: 'bookedAt', width: 20 },
      { header: '业务单号', key: 'orderNo', width: 22 },
      { header: '动账场景', key: 'scene', width: 12 },
      { header: '动账方向', key: 'direction', width: 10 },
      { header: '收入', key: 'income', width: 12 },
      { header: '支出', key: 'expense', width: 12 },
      { header: '动账账户', key: 'account', width: 12 },
      { header: '动账后余额', key: 'balance', width: 14 },
    ];
    wsFund.getRow(1).height = 28;
    for (let c = 1; c <= 8; c++) {
      const cell = wsFund.getRow(1).getCell(c);
      cell.font = { bold: true, size: 11, name: '宋体' };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFBFBFBF' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      cell.border = BLACK_BORDER;
    }
    wsFund.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 8 } };

    // 按动账时间倒序排列（对齐人工表：11-24 在顶部，11-02 在底部）
    const sortedXhsFunds = [...(batch.funds as any[])].sort((a, b) =>
      String(b.bookedAt || '').localeCompare(String(a.bookedAt || ''))
    );

    const xhsOrderIncomeMap = new Map<string, number>();
    for (const f of sortedXhsFunds) {
      const raw = f.rawData || {};
      const rawBal = raw['动账后余额'] ?? raw['账户余额（元）'] ?? raw['账户余额(元)'] ?? raw['余额(元)'] ?? '';
      const inc = round2(Number(f.incomeAmount) || 0);
      const exp = round2(Math.abs(Number(f.expenseAmount) || 0));
      const isExpense = exp > 0 && inc === 0;
      const scene = f.normalizedCategory || f.fundType || '';
      const account = String(raw['动账账户'] || raw['结算账户'] || raw['账户'] || '店铺余额');

      const r = wsFund.addRow({
        bookedAt: f.bookedAt || '',
        orderNo: f.orderNo || '',
        scene,
        direction: isExpense ? '支出' : '收入',
        income: inc !== 0 ? inc : null,
        expense: exp !== 0 ? -exp : null,
        account,
        balance: rawBal !== '' ? parseMoney(rawBal) : '',
      });
      r.font = { size: 10, name: '宋体' };
      if (inc !== 0) {
        r.getCell(5).numFmt = '0.##';
        r.getCell(5).alignment = { horizontal: 'right', vertical: 'middle' };
      }
      if (exp !== 0) {
        r.getCell(6).numFmt = '0.##';
        r.getCell(6).alignment = { horizontal: 'right', vertical: 'middle' };
      }
      if (rawBal !== '') {
        r.getCell(8).numFmt = '0.00';
        r.getCell(8).alignment = { horizontal: 'right', vertical: 'middle' };
      }

      if (f.orderNo) {
        xhsOrderIncomeMap.set(f.orderNo, round2((xhsOrderIncomeMap.get(f.orderNo) || 0) + inc));
      }
    }

    const xhsLastRow = Math.max(2, sortedXhsFunds.length + 1);
    wsFund.getColumn(9).width = 4; // I 列留白

    // 透视表 1（J~K 列：按业务单号汇总收入，对齐人工参考表）
    wsFund.getColumn(10).width = 24;
    wsFund.getColumn(11).width = 14;
    ['业务单号', '求和项:收入'].forEach((h, i) => {
      const c = wsFund.getRow(1).getCell(10 + i);
      c.value = h;
      c.alignment = { horizontal: i === 0 ? 'left' : 'right', vertical: 'middle' };
      stylePivotCell(c, true);
    });
    const sortedOrderEntries = Array.from(xhsOrderIncomeMap.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    let jIdx = 2;
    let jSum = 0;
    for (const [no, incVal] of sortedOrderEntries) {
      const r = wsFund.getRow(jIdx);
      r.getCell(10).value = no;
      r.getCell(10).alignment = { horizontal: 'left', vertical: 'middle' };
      r.getCell(11).value = incVal !== 0 ? { formula: `SUMIF($B$2:$B$${xhsLastRow},J${jIdx},$E$2:$E$${xhsLastRow})`, result: incVal } : null;
      if (incVal !== 0) r.getCell(11).numFmt = '0.##';
      r.getCell(11).alignment = { horizontal: 'right', vertical: 'middle' };
      stylePivotCell(r.getCell(10), false);
      stylePivotCell(r.getCell(11), false);
      jSum = round2(jSum + incVal);
      jIdx += 1;
    }
    const xhsTrOrder = wsFund.getRow(jIdx);
    xhsTrOrder.getCell(10).value = '总计';
    xhsTrOrder.getCell(10).alignment = { horizontal: 'left', vertical: 'middle' };
    xhsTrOrder.getCell(11).value =
      sortedOrderEntries.length > 0 ? { formula: `SUM(K2:K${jIdx - 1})`, result: jSum } : 0;
    xhsTrOrder.getCell(11).numFmt = '0.00';
    xhsTrOrder.getCell(11).alignment = { horizontal: 'right', vertical: 'middle' };
    stylePivotCell(xhsTrOrder.getCell(10), true);
    stylePivotCell(xhsTrOrder.getCell(11), true);

    // 透视表 2（L~N 列：按动账场景汇总收入/支出，支出保持负数，对齐人工参考表）
    wsFund.getColumn(12).width = 14;
    wsFund.getColumn(13).width = 14;
    wsFund.getColumn(14).width = 14;
    ['动账场景', '求和项:收入', '求和项:支出'].forEach((h, i) => {
      const c = wsFund.getRow(1).getCell(12 + i);
      c.value = h;
      c.alignment = { horizontal: i === 0 ? 'left' : 'right', vertical: 'middle' };
      stylePivotCell(c, true);
    });
    fundPivot.forEach((fp, idx) => {
      const rIdx = 2 + idx;
      const r = wsFund.getRow(rIdx);
      r.getCell(12).value = fp.category;
      r.getCell(12).alignment = { horizontal: 'left', vertical: 'middle' };
      r.getCell(13).value =
        fp.incomeAmount !== 0
          ? { formula: `SUMIF($C$2:$C$${xhsLastRow},L${rIdx},$E$2:$E$${xhsLastRow})`, result: fp.incomeAmount }
          : null;
      r.getCell(14).value =
        fp.expenseAmount !== 0
          ? { formula: `SUMIF($C$2:$C$${xhsLastRow},L${rIdx},$F$2:$F$${xhsLastRow})`, result: -Math.abs(fp.expenseAmount) }
          : null;
      if (fp.incomeAmount !== 0) r.getCell(13).numFmt = '0.00';
      if (fp.expenseAmount !== 0) r.getCell(14).numFmt = '0.00';
      r.getCell(13).alignment = { horizontal: 'right', vertical: 'middle' };
      r.getCell(14).alignment = { horizontal: 'right', vertical: 'middle' };
      for (let i = 0; i < 3; i++) stylePivotCell(r.getCell(12 + i), false);
    });
    const xhsSceneTotal = 2 + fundPivot.length;
    const xhsTrScene = wsFund.getRow(xhsSceneTotal);
    xhsTrScene.getCell(12).value = '总计';
    xhsTrScene.getCell(12).alignment = { horizontal: 'left', vertical: 'middle' };
    xhsTrScene.getCell(13).value =
      fundPivot.length > 0
        ? { formula: `SUM(M2:M${xhsSceneTotal - 1})`, result: round2(fundPivot.reduce((a, b) => a + b.incomeAmount, 0)) }
        : 0;
    xhsTrScene.getCell(14).value =
      fundPivot.length > 0
        ? {
            formula: `SUM(N2:N${xhsSceneTotal - 1})`,
            result: round2(fundPivot.reduce((a, b) => a - Math.abs(b.expenseAmount), 0)),
          }
        : 0;
    xhsTrScene.getCell(13).numFmt = '0.00';
    xhsTrScene.getCell(14).numFmt = '0.00';
    xhsTrScene.getCell(13).alignment = { horizontal: 'right', vertical: 'middle' };
    xhsTrScene.getCell(14).alignment = { horizontal: 'right', vertical: 'middle' };
    for (let i = 0; i < 3; i++) stylePivotCell(xhsTrScene.getCell(12 + i), true);
  } else {
    const fundHeaders = hasFundRaw
      ? batch.channel === 'YOUZAN'
        ? fundRawHeaders
        : [...fundRawHeaders, '归类备注']
      : ['业务单号/订单号', '类型', '归类备注', '收入(元)', '支出(元)', '发生额(元)', '入账时间', '描述'];

    wsFund.columns = fundHeaders.map((h) => ({
      header: h,
      key: h,
      width: h === '账户' || h === '支付方式' || h === '渠道' ? 10 : isMoneyColumnName(h) ? 10 : 11,
    }));
    wsFund.getRow(1).font = { bold: false, size: 10, name: '宋体' };
    wsFund.getRow(1).height = 20;
    wsFund.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: fundHeaders.length },
    };

    for (const f of batch.funds as any[]) {
      if (hasFundRaw) {
        const raw = f.rawData || {};
        const rowValues: Record<string, any> = {};
        for (const h of fundRawHeaders) {
          const v = raw[h] ?? '';
          const coerced = coerceRawValue(h, v);
          // 快手支出流水有些导出把「发生额」写成负数；人工表约定一律写正数，
          // 收支方向由「账务方向」列表达（否则透视的「支」变负数、总计 690.92 对不上 751.12）。
          rowValues[h] =
            (batch.channel as string) === 'KUAISHOU' && /发生额/.test(h) && typeof coerced === 'number'
              ? Math.abs(coerced)
              : coerced;
        }
        if (batch.channel !== 'YOUZAN') {
          rowValues['归类备注'] = f.normalizedCategory;
        }
        const r = wsFund.addRow(rowValues);
        finishRawRow(r);
      } else {
        const r = wsFund.addRow({
          '业务单号/订单号': f.orderNo || '',
          类型: f.fundType,
          归类备注: f.normalizedCategory,
          '收入(元)': Number(f.incomeAmount),
          '支出(元)': Number(f.expenseAmount),
          '发生额(元)': Number(f.netAmount),
          入账时间: f.bookedAt || '',
          描述: f.description || '',
        });
        r.font = { size: 10, name: '宋体' };
      }
    }

    // 右侧留空 1 列后，在 V2:X... 嵌入 1:1 还原 SOP 的经典 Excel 透视表样式
    if (fundPivot.length > 0) {
      const pStartCol = fundHeaders.length + 2;
      const fundLastRow = Math.max(2, batch.funds.length + 1);
      const catColIdx =
        batch.channel === 'YOUZAN'
          ? Math.max(1, fundHeaders.findIndex((h) => h === '类型' || h.includes('类型')) + 1)
          : Math.max(1, fundHeaders.indexOf('归类备注') + 1);
      const incColIdx = fundHeaders.findIndex((h) => h.includes('收入')) + 1;
      const expColIdx = fundHeaders.findIndex((h) => h.includes('支出')) + 1;

      const catColL = colIndexToLetter(catColIdx);
      const incColL = incColIdx > 0 ? colIndexToLetter(incColIdx) : '';
      const expColL = expColIdx > 0 ? colIndexToLetter(expColIdx) : '';
      const pCol0L = colIndexToLetter(pStartCol);
      const pCol1L = colIndexToLetter(pStartCol + 1);
      const pCol2L = colIndexToLetter(pStartCol + 2);

      wsFund.getColumn(pStartCol - 1).width = 6;
      wsFund.getColumn(pStartCol).width = 24;
      wsFund.getColumn(pStartCol + 1).width = 16;
      wsFund.getColumn(pStartCol + 2).width = 16;

      ['类型', '求和项:收入(元)', '求和项:支出(元)'].forEach((h, i) => {
        const c = wsFund.getRow(2).getCell(pStartCol + i);
        c.value = h;
        c.alignment = { horizontal: i === 0 ? 'left' : 'right', vertical: 'middle' };
        stylePivotCell(c, true);
      });

      fundPivot.forEach((fp, idx) => {
        const rIdx = 3 + idx;
        const r = wsFund.getRow(rIdx);
        r.getCell(pStartCol).value = fp.category;
        r.getCell(pStartCol).alignment = { horizontal: 'left', vertical: 'middle' };
        r.getCell(pStartCol + 1).value = incColL
          ? { formula: `SUMIF($${catColL}$2:$${catColL}$${fundLastRow},${pCol0L}${rIdx},$${incColL}$2:$${incColL}$${fundLastRow})`, result: fp.incomeAmount }
          : fp.incomeAmount;
        r.getCell(pStartCol + 2).value = expColL
          ? { formula: `SUMIF($${catColL}$2:$${catColL}$${fundLastRow},${pCol0L}${rIdx},$${expColL}$2:$${expColL}$${fundLastRow})`, result: fp.expenseAmount }
          : fp.expenseAmount;
        r.getCell(pStartCol + 1).numFmt = '0.##';
        r.getCell(pStartCol + 2).numFmt = '0.##';
        r.getCell(pStartCol + 1).alignment = { horizontal: 'right', vertical: 'middle' };
        r.getCell(pStartCol + 2).alignment = { horizontal: 'right', vertical: 'middle' };
        for (let i = 0; i < 3; i++) stylePivotCell(r.getCell(pStartCol + i), false);
      });

      const totalIdx = 3 + fundPivot.length;
      const lastPRow = Math.max(3, totalIdx - 1);
      const tr = wsFund.getRow(totalIdx);
      tr.getCell(pStartCol).value = '总计';
      tr.getCell(pStartCol).alignment = { horizontal: 'left', vertical: 'middle' };
      tr.getCell(pStartCol + 1).value = {
        formula: `SUM(${pCol1L}3:${pCol1L}${lastPRow})`,
        result: round2(fundPivot.reduce((a, b) => a + b.incomeAmount, 0)),
      };
      tr.getCell(pStartCol + 2).value = {
        formula: `SUM(${pCol2L}3:${pCol2L}${lastPRow})`,
        result: round2(fundPivot.reduce((a, b) => a + b.expenseAmount, 0)),
      };
      tr.getCell(pStartCol + 1).numFmt = '0.00';
      tr.getCell(pStartCol + 2).numFmt = '0.00';
      tr.getCell(pStartCol + 1).alignment = { horizontal: 'right', vertical: 'middle' };
      tr.getCell(pStartCol + 2).alignment = { horizontal: 'right', vertical: 'middle' };
      for (let i = 0; i < 3; i++) stylePivotCell(tr.getCell(pStartCol + i), true);
    }
  }
  wsFund.views = [{ state: 'frozen', ySplit: 1 }];

  // ================= 货款收支（有赞） / 结算账单（快手） / 结算明细（小红书） =================
  let goodsPivotStartColLetter = 'G';
  let goodsPivotIncomeColLetter = 'H';
  let goodsPivotLastRow = 2;

  if (batch.channel === 'YOUZAN') {
    const wsGoods = wsThird;
    const goodsFunds = (batch.funds as any[]).filter((f) => f.normalizedCategory.includes('订单入账'));
    const gHeaders = hasFundRaw ? fundRawHeaders : ['业务单号', '类型', '收入(元)', '支出(元)', '入账时间'];
    wsGoods.columns = gHeaders.map((h) => ({
      header: h,
      key: h,
      width: h === '账户' || h === '支付方式' || h === '渠道' ? 10 : isMoneyColumnName(h) ? 10 : 11,
    }));
    wsGoods.getRow(1).font = { bold: false, size: 10, name: '宋体' };
    wsGoods.getRow(1).height = 20;
    wsGoods.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: 1, column: gHeaders.length },
    };

    const goodsPivotMap = new Map<string, { income: number; expense: number }>();
    for (const f of goodsFunds) {
      const no = f.orderNo || '';
      if (hasFundRaw) {
        const raw = f.rawData || {};
        const rowValues: Record<string, any> = {};
        for (const h of fundRawHeaders) {
          const v = raw[h] ?? '';
          rowValues[h] = coerceRawValue(h, v);
        }
        const r = wsGoods.addRow(rowValues);
        finishRawRow(r);
      } else {
        const r = wsGoods.addRow({
          业务单号: no,
          类型: f.fundType,
          '收入(元)': Number(f.incomeAmount),
          '支出(元)': Number(f.expenseAmount),
          入账时间: f.bookedAt || '',
        });
        r.font = { size: 10, name: '宋体' };
      }
      if (no) {
        const cur = goodsPivotMap.get(no) || { income: 0, expense: 0 };
        cur.income = round2(cur.income + Number(f.incomeAmount));
        cur.expense = round2(cur.expense + Number(f.expenseAmount));
        goodsPivotMap.set(no, cur);
      }
    }

    const gpCol = gHeaders.length + 2;
    goodsPivotStartColLetter = colIndexToLetter(gpCol);
    goodsPivotIncomeColLetter = colIndexToLetter(gpCol + 1);
    const gpExpColL = colIndexToLetter(gpCol + 2);

    wsGoods.getColumn(gpCol).width = 26;
    wsGoods.getColumn(gpCol + 1).width = 16;
    wsGoods.getColumn(gpCol + 2).width = 16;
    ['业务单号', '求和项:收入(元)', '求和项:支出(元)'].forEach((h, i) => {
      const c = wsGoods.getRow(1).getCell(gpCol + i);
      c.value = h;
      c.alignment = { horizontal: 'center', vertical: 'middle' };
      stylePivotCell(c, true);
    });

    let gIdx = 2;
    let totalGInc = 0;
    let totalGExp = 0;
    for (const [no, val] of goodsPivotMap.entries()) {
      const r = wsGoods.getRow(gIdx);
      r.getCell(gpCol).value = no;
      r.getCell(gpCol + 1).value = val.income;
      r.getCell(gpCol + 2).value = val.expense;
      r.getCell(gpCol + 1).numFmt = '0.00';
      r.getCell(gpCol + 2).numFmt = '0.00';
      for (let i = 0; i < 3; i++) stylePivotCell(r.getCell(gpCol + i), false);
      totalGInc += val.income;
      totalGExp += val.expense;
      gIdx += 1;
    }
    goodsPivotLastRow = Math.max(2, gIdx - 1);
    const gTr = wsGoods.getRow(gIdx);
    gTr.getCell(gpCol).value = '总计';
    gTr.getCell(gpCol + 1).value = {
      formula: `SUM(${goodsPivotIncomeColLetter}2:${goodsPivotIncomeColLetter}${goodsPivotLastRow})`,
      result: round2(totalGInc),
    };
    gTr.getCell(gpCol + 2).value = {
      formula: `SUM(${gpExpColL}2:${gpExpColL}${goodsPivotLastRow})`,
      result: round2(totalGExp),
    };
    gTr.getCell(gpCol + 1).numFmt = '0.00';
    gTr.getCell(gpCol + 2).numFmt = '0.00';
    for (let i = 0; i < 3; i++) stylePivotCell(gTr.getCell(gpCol + i), true);
    wsGoods.views = [{ state: 'frozen', ySplit: 1 }];
  } else if (batch.channel === 'XIAOHONGSHU') {
    // 严格 1:1 还原小红书《结算明细》两级合并表头（A1:C1 订单信息 | D1:H1 结算信息 | I1:M1 收入信息 | N1:T1 支出信息）
    const wsSettle = wsThird;
    const xhsCols = [
      '订单号', '售后单号', '下单时间',
      '结算时间', '交易类型', '动账金额', '结算账户', '计佣基数',
      '收入合计', '商品实付/实退', '运费实付/实退', '平台优惠补贴', '政府券优惠补贴',
      '支出合计', '平台佣金', '买手佣金', '花呗分期手续费', '花呗分期手续费优惠', '出海服务费', '运营服务费',
    ];
    xhsCols.forEach((h, i) => {
      wsSettle.getColumn(i + 1).width = h.includes('单号') || h.includes('时间') ? 22 : 14;
    });

    wsSettle.mergeCells('A1:C1');
    wsSettle.getCell('A1').value = '订单信息';
    wsSettle.mergeCells('D1:H1');
    wsSettle.getCell('D1').value = '结算信息';
    wsSettle.mergeCells('I1:M1');
    wsSettle.getCell('I1').value = '收入信息';
    wsSettle.mergeCells('N1:T1');
    wsSettle.getCell('N1').value = '支出信息';
    wsSettle.getRow(1).height = 22;
    wsSettle.getRow(2).height = 24;

    for (let c = 1; c <= xhsCols.length; c++) {
      const c1 = wsSettle.getRow(1).getCell(c);
      c1.font = { bold: true, size: 11, name: '宋体' };
      c1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      c1.alignment = { horizontal: 'center', vertical: 'middle' };
      c1.border = BLACK_BORDER;

      const c2 = wsSettle.getRow(2).getCell(c);
      c2.value = xhsCols[c - 1];
      c2.font = { bold: true, size: 10, name: '宋体' };
      c2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9D9D9' } };
      c2.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      c2.border = BLACK_BORDER;
    }

    for (const s of batch.settlements as any[]) {
      const raw = s.rawData || {};
      const settledAtVal = s.settledAt || raw['结算时间'] || '';
      const settledPeriod = periodOfDate(settledAtVal ? String(settledAtVal) : null);
      // 过滤非本账期结算的记录（如 12 月才结算的行不能混入 11 月结算明细表）
      if (settledPeriod && settledPeriod !== batch.period) continue;
      const r = wsSettle.addRow(
        xhsCols.map((h) => {
          const v = raw[h] ?? '';
          if (v === '' || v === '-') return v;
          return isMoneyColumnName(h) || h === '计佣基数' || h === '收入合计' || h === '支出合计'
            ? parseMoney(v)
            : String(v);
        })
      );
      r.font = { size: 10, name: '宋体' };
      for (let c = 1; c <= xhsCols.length; c++) {
        const h = xhsCols[c - 1];
        if (isMoneyColumnName(h) || h === '计佣基数' || h === '收入合计' || h === '支出合计') {
          r.getCell(c).numFmt = '0.00';
        }
      }
    }
    wsSettle.views = [{ state: 'frozen', ySplit: 2 }];
  } else {
    const wsSettle = wsThird;
    const settleRawHeaders = extractRawHeaders(batch.settlements as any[], KS_SETTLEMENT_HEADERS);
    if (settleRawHeaders.length > 0) {
      wsSettle.columns = settleRawHeaders.map((h) => ({
        header: h,
        key: h,
        width: h.includes('单号') || h.includes('时间') ? 22 : isMoneyColumnName(h) ? 15 : 15,
      }));
      styleTableHeader(wsSettle.getRow(1), settleRawHeaders.length);
      for (const s of batch.settlements as any[]) {
        const raw = s.rawData || {};
        const rowValues: Record<string, any> = {};
        for (const h of settleRawHeaders) {
          const v = raw[h] ?? '';
          rowValues[h] = coerceRawValue(h, v);
        }
        const r = wsSettle.addRow(rowValues);
        finishRawRow(r);
      }
    } else {
      wsSettle.columns = [
        { header: '订单号', key: 'orderNo', width: 24 },
        { header: '技术服务费(元)', key: 'platformFee', width: 16 },
        { header: '达人佣金(元)', key: 'influencerFee', width: 16 },
        { header: '订单退款(元)', key: 'refundAmount', width: 14 },
        { header: '结算金额(元)', key: 'settlementAmount', width: 16 },
        { header: '结算时间', key: 'settledAt', width: 20 },
      ];
      styleTableHeader(wsSettle.getRow(1), 6);
      batch.settlements.forEach((s: any) => {
        const r = wsSettle.addRow({
          orderNo: s.orderNo,
          platformFee: Number(s.platformFee),
          influencerFee: Number(s.influencerFee),
          refundAmount: Number(s.refundAmount),
          settlementAmount: Number(s.settlementAmount),
          settledAt: s.settledAt || '',
        });
        r.font = { size: 10, name: '宋体' };
      });
    }
    wsSettle.views = [{ state: 'frozen', ySplit: 1 }];
  }

  // ================= Sheet 4: 发货v收款（严格对齐各渠道 SOP 列顺序 + 实时公式 + 右侧透视） =================
  const wsRecon = wb.addWorksheet('发货v收款');
  const activeReconItems = batch.reconciliationItems.filter((i: any) => i.statusCategory !== 'REMOVED');
  const reconPivot = (summary?.reconPivotJson as unknown as PivotRow[]) || [];

  if (batch.channel === 'YOUZAN') {
    wsRecon.columns = [
      { header: '上月备注', key: 'prevRemark', width: 20 },
      { header: '订单号', key: 'orderNo', width: 26 },
      { header: '订单状态', key: 'orderStatus', width: 12 },
      { header: '订单创建时间', key: 'orderCreatedAt', width: 20 },
      { header: '交易成功时间', key: 'completedAt', width: 20 },
      { header: '订单发货时间', key: 'shippedAt', width: 20 },
      { header: '订单实付金额', key: 'orderAmount', width: 15 },
      { header: '匹配收款', key: 'matchedReceipt', width: 14 },
      { header: '差异', key: 'feeDiff', width: 12 },
      { header: '备注', key: 'remark', width: 24 },
    ];
    styleTableHeader(wsRecon.getRow(1), 10);
    // SOP 视觉区分：A(上月备注)、H(匹配收款)、I(差异)、J(备注) 核算新增列使用浅橙高亮表头
    [1, 8, 9, 10].forEach((colIdx) => {
      wsRecon.getRow(1).getCell(colIdx).fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFFCE4D6' },
      };
    });

    activeReconItems.forEach((item: any, idx: number) => {
      const rIdx = 2 + idx;
      const hasRec = item.matchedReceipt !== null;
      const r = wsRecon.addRow({
        prevRemark: item.prevRemark || '',
        orderNo: item.orderNo,
        orderStatus: item.orderStatus,
        orderCreatedAt: item.orderCreatedAt || '',
        completedAt: item.completedAt || '',
        shippedAt: item.shippedAt || '',
        orderAmount: Number(item.orderAmount),
        matchedReceipt: hasRec
          ? {
              formula: `VLOOKUP(B${rIdx},货款收支!$${goodsPivotStartColLetter}$2:$${goodsPivotIncomeColLetter}$${goodsPivotLastRow},2,FALSE)`,
              result: Number(item.matchedReceipt),
            }
          : '#N/A',
        feeDiff: hasRec
          ? { formula: `IF(ISNUMBER(H${rIdx}),G${rIdx}-H${rIdx},"")`, result: Number(item.feeDiff ?? 0) }
          : '',
        remark: item.remark,
      });
      r.font = { size: 10, name: '宋体' };
      r.getCell(7).numFmt = '0.00';
      if (hasRec) {
        r.getCell(8).numFmt = '0.00';
        r.getCell(9).numFmt = '0.00';
      }
      // 整列统一浅橙底色（A:上月备注、H:匹配收款、I:差异、J:备注），与 SOP 原表一致
      [1, 8, 9, 10].forEach((colIdx) => {
        r.getCell(colIdx).fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFFCE4D6' },
        };
      });
      if (item.statusCategory === 'MISMATCH') {
        r.getCell(9).font = { size: 10, name: '宋体', bold: true, color: { argb: 'FFD93025' } };
      }
    });
    wsRecon.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 10 } };

    if (reconPivot.length > 0) {
      // 严格对齐有赞人工表《发货v收款》右侧透视格式（L~O 共 4 列，无「笔数」列，按「上月备注」分组展示，本账期归为「(空白)」）
      wsRecon.getColumn(12).width = 20;
      wsRecon.getColumn(13).width = 24;
      wsRecon.getColumn(14).width = 20;
      wsRecon.getColumn(15).width = 18;
      ['上月备注', '备注', '求和项:订单实付金额', '求和项:匹配收款'].forEach((h, i) => {
        const c = wsRecon.getRow(1).getCell(12 + i);
        c.value = h;
        c.alignment = { horizontal: i < 2 ? 'left' : 'right', vertical: 'middle' };
        stylePivotCell(c, true);
      });

      // 分组排序：有「上月备注」的组在前（按组名排序），无「上月备注」的当前月组「(空白)」在后；组内按备注名排序
      const sortedYouzanPivot = [...reconPivot].sort((a, b) => {
        const ga = a.subKey || '';
        const gb = b.subKey || '';
        if (Boolean(ga) !== Boolean(gb)) return ga ? -1 : 1;
        if (ga !== gb) return ga.localeCompare(gb, 'zh-CN');
        return a.key.localeCompare(b.key, 'zh-CN');
      });

      let lastGroupLabel: string | null = null;
      sortedYouzanPivot.forEach((rp, idx) => {
        const r = wsRecon.getRow(2 + idx);
        const groupLabel = rp.subKey ? rp.subKey : '(空白)';
        const isNewGroup = groupLabel !== lastGroupLabel;
        lastGroupLabel = groupLabel;

        const c12 = r.getCell(12);
        const c13 = r.getCell(13);
        const c14 = r.getCell(14);
        const c15 = r.getCell(15);

        c12.value = isNewGroup ? groupLabel : '';
        c13.value = rp.key;
        c14.value = Number(rp.orderAmount);
        c15.value = Number(rp.matchedReceipt) !== 0 ? Number(rp.matchedReceipt) : '';

        c12.alignment = { horizontal: 'left', vertical: 'middle' };
        c13.alignment = { horizontal: 'left', vertical: 'middle' };
        c14.alignment = { horizontal: 'right', vertical: 'middle' };
        c15.alignment = { horizontal: 'right', vertical: 'middle' };
        c14.numFmt = '0.##';
        if (c15.value !== '') c15.numFmt = '0.##';

        [c12, c13, c14, c15].forEach((cell) => {
          cell.font = { size: 10, name: '宋体' };
          if (isNewGroup) {
            cell.border = { top: { style: 'thin', color: { argb: 'FF9BC2E6' } } };
          }
        });
      });

      const totalRowIdx = 2 + sortedYouzanPivot.length;
      const tr = wsRecon.getRow(totalRowIdx);
      const lastDataRow = Math.max(2, totalRowIdx - 1);
      tr.getCell(12).value = '总计';
      tr.getCell(12).alignment = { horizontal: 'left', vertical: 'middle' };
      tr.getCell(13).value = '';
      tr.getCell(14).value = {
        formula: `SUM(N2:N${lastDataRow})`,
        result: round2(sortedYouzanPivot.reduce((a, b) => a + Number(b.orderAmount), 0)),
      };
      tr.getCell(15).value = {
        formula: `SUM(O2:O${lastDataRow})`,
        result: round2(sortedYouzanPivot.reduce((a, b) => a + Number(b.matchedReceipt), 0)),
      };
      tr.getCell(14).numFmt = '0.##';
      tr.getCell(15).numFmt = '0.##';
      tr.getCell(14).alignment = { horizontal: 'right', vertical: 'middle' };
      tr.getCell(15).alignment = { horizontal: 'right', vertical: 'middle' };
      for (let i = 0; i < 4; i++) stylePivotCell(tr.getCell(12 + i), true);
    }
  } else if (batch.channel === 'XIAOHONGSHU') {
    // 严格 1:1 还原小红书 SOP 步骤6~13《发货v收款》：
    // A月份 | B订单号 | C订单状态 | D商家应收金额(元)（支付金额） | E订单发货时间 | F订单完成时间
    // G收款 | H差异(=D-G) | I佣金 | J买手佣金 | K费用差异(=H+I+J) | L备注 | M空 | N~R 透视汇总(5列)
    wsRecon.columns = [
      { header: '月份', key: 'month', width: 9 },
      { header: '订单号', key: 'orderNo', width: 22 },
      { header: '订单状态', key: 'orderStatus', width: 11 },
      { header: '商家应收金额(元)（支付金额）', key: 'orderAmount', width: 26 },
      { header: '订单发货时间', key: 'shippedAt', width: 20 },
      { header: '订单完成时间', key: 'completedAt', width: 20 },
      { header: '收款', key: 'matchedReceipt', width: 12 },
      { header: '差异', key: 'rawDiff', width: 11 },
      { header: '平台佣金', key: 'platformFee', width: 11 },
      { header: '买手佣金', key: 'influencerFee', width: 12 },
      { header: '费用差异', key: 'feeDiff', width: 12 },
      { header: '备注', key: 'remark', width: 26 },
    ];
    styleTableHeader(wsRecon.getRow(1), 12);
    [1, 7, 8, 9, 10, 11, 12].forEach((colIdx) => {
      wsRecon.getRow(1).getCell(colIdx).fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFE2EFDA' },
      };
    });

    // 严格对齐小红书人工参考表行序：当月订单在前（按发货/创建时间倒序），上月跨月结转单在末尾
    const xhsSortedReconItems = [...activeReconItems].sort((a: any, b: any) => {
      if (Boolean(a.isCarryOver) !== Boolean(b.isCarryOver)) {
        return a.isCarryOver ? 1 : -1;
      }
      if (!a.isCarryOver) {
        const ta = String(a.shippedAt || a.orderCreatedAt || '');
        const tb = String(b.shippedAt || b.orderCreatedAt || '');
        return tb.localeCompare(ta);
      }
      return String(a.shippedAt || a.orderNo).localeCompare(String(b.shippedAt || b.orderNo));
    });

    xhsSortedReconItems.forEach((item: any, idx: number) => {
      const rIdx = 2 + idx;
      const hasRec = item.matchedReceipt !== null;
      const srcMonth = `${Number(String(item.sourcePeriod).split('-')[1]) || monthNum}月`;
      const r = wsRecon.addRow({
        month: srcMonth,
        orderNo: item.orderNo,
        orderStatus: item.orderStatus,
        orderAmount: Number(item.orderAmount),
        shippedAt: item.shippedAt || '',
        completedAt: item.completedAt || '',
        matchedReceipt: hasRec ? Number(item.matchedReceipt) : '#N/A',
        rawDiff: hasRec ? { formula: `D${rIdx}-G${rIdx}`, result: Number(item.rawDiff ?? 0) } : '',
        platformFee: hasRec ? Number(item.platformFee) : '',
        influencerFee: hasRec ? Number(item.influencerFee) : '',
        feeDiff: hasRec ? { formula: `H${rIdx}+I${rIdx}+J${rIdx}`, result: Number(item.feeDiff ?? 0) } : '',
        remark: item.remark,
      });
      r.font = { size: 10, name: '宋体' };
      r.getCell(4).numFmt = '0.00';
      if (hasRec) {
        [7, 8, 9, 10, 11].forEach((c) => (r.getCell(c).numFmt = '0.00'));
      }
      [1, 7, 8, 9, 10, 11, 12].forEach((colIdx) => {
        r.getCell(colIdx).fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFE2EFDA' },
        };
      });
    });
    wsRecon.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 12 } };

    // 右侧 N~R 列（SOP 步骤13 透视汇总：备注 | 商家应收 | 收款 | 佣金 | 买手佣金）
    if (reconPivot.length > 0) {
      const pCol = 14; // N列
      wsRecon.getColumn(13).width = 4; // M列留白
      wsRecon.getColumn(pCol).width = 26;
      wsRecon.getColumn(pCol + 1).width = 28;
      wsRecon.getColumn(pCol + 2).width = 14;
      wsRecon.getColumn(pCol + 3).width = 14;
      wsRecon.getColumn(pCol + 4).width = 16;

      ['备注', '求和项:商家应收金额(元)（支付金额）', '求和项:收款', '求和项:平台佣金', '求和项:买手佣金'].forEach(
        (h, i) => {
          const c = wsRecon.getRow(1).getCell(pCol + i);
          c.value = h;
          c.alignment = { horizontal: i === 0 ? 'left' : 'right', vertical: 'middle' };
          stylePivotCell(c, true);
        }
      );

      reconPivot.forEach((rp, idx) => {
        const r = wsRecon.getRow(2 + idx);
        [rp.key, rp.orderAmount, rp.matchedReceipt, -rp.platformFee, -rp.influencerFee].forEach((v, i) => {
          const c = r.getCell(pCol + i);
          c.value = v;
          if (i >= 1) {
            c.numFmt = '0.00';
            c.alignment = { horizontal: 'right', vertical: 'middle' };
          } else {
            c.alignment = { horizontal: 'left', vertical: 'middle' };
          }
          stylePivotCell(c, false);
        });
      });

      const totalRowIdx = 2 + reconPivot.length;
      const lastR = Math.max(2, totalRowIdx - 1);
      const tr = wsRecon.getRow(totalRowIdx);
      tr.getCell(pCol).value = '总计';
      tr.getCell(pCol).alignment = { horizontal: 'left', vertical: 'middle' };
      const sums = [
        round2(reconPivot.reduce((a, b) => a + b.orderAmount, 0)),
        round2(reconPivot.reduce((a, b) => a + b.matchedReceipt, 0)),
        round2(reconPivot.reduce((a, b) => a - b.platformFee, 0)),
        round2(reconPivot.reduce((a, b) => a - b.influencerFee, 0)),
      ];
      for (let i = 1; i <= 4; i++) {
        const colL = colIndexToLetter(pCol + i);
        tr.getCell(pCol + i).value = { formula: `SUM(${colL}2:${colL}${lastR})`, result: sums[i - 1] };
        tr.getCell(pCol + i).numFmt = '0.00';
        tr.getCell(pCol + i).alignment = { horizontal: 'right', vertical: 'middle' };
      }
      for (let i = 0; i <= 4; i++) stylePivotCell(tr.getCell(pCol + i), true);
    }
  } else {
    // 快手《发货v收款》：严格对齐人工参考表 A~M 13 列顺序 + O~T 右侧透视汇总
    // A月份 | B订单号 | C交易成功时间 | D订单状态 | E实付款 | F账户收款 | G差异(=E-F) | H发货时间 | I技术服务费(元) | J达人佣金(元) | K退款 | L费用差异(=E-F-I-J-K) | M备注
    wsRecon.columns = [
      { header: '月份', key: 'colA', width: 10 },
      { header: '订单号', key: 'orderNo', width: 22 },
      { header: '交易成功时间', key: 'completedAt', width: 20 },
      { header: '订单状态', key: 'orderStatus', width: 11 },
      { header: '实付款', key: 'orderAmount', width: 14 },
      { header: '账户收款', key: 'matchedReceipt', width: 13 },
      { header: '差异', key: 'rawDiff', width: 11 },
      { header: '发货时间', key: 'shippedAt', width: 20 },
      { header: '技术服务费(元)', key: 'platformFee', width: 15 },
      { header: '达人佣金(元)', key: 'influencerFee', width: 14 },
      { header: '退款', key: 'refundAmount', width: 11 },
      { header: '费用差异', key: 'feeDiff', width: 12 },
      { header: '备注', key: 'remark', width: 26 },
    ];
    styleTableHeader(wsRecon.getRow(1), 13);
    [1, 6, 7, 9, 10, 11, 12, 13].forEach((colIdx) => {
      wsRecon.getRow(1).getCell(colIdx).fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFE2EFDA' },
      };
    });

    // 对齐人工表行序：当月订单在前（按创建时间/订单号倒序），上月跨月结转单在末尾
    const ksSortedReconItems = [...activeReconItems].sort((a: any, b: any) => {
      if (Boolean(a.isCarryOver) !== Boolean(b.isCarryOver)) {
        return a.isCarryOver ? 1 : -1;
      }
      if (!a.isCarryOver) {
        return String(b.orderCreatedAt || b.orderNo || '').localeCompare(String(a.orderCreatedAt || a.orderNo || ''));
      }
      return String(a.orderNo || '').localeCompare(String(b.orderNo || ''));
    });

    ksSortedReconItems.forEach((item: any, idx: number) => {
      const rIdx = 2 + idx;
      const hasRec = item.matchedReceipt !== null;
      const srcMonth = `${Number(String(item.sourcePeriod).split('-')[1]) || monthNum}月`;
      const r = wsRecon.addRow({
        colA: srcMonth,
        orderNo: item.orderNo,
        completedAt: item.completedAt || '',
        orderStatus: item.orderStatus,
        orderAmount: Number(item.orderAmount),
        matchedReceipt: hasRec ? Number(item.matchedReceipt) : '#N/A',
        rawDiff: hasRec ? { formula: `E${rIdx}-F${rIdx}`, result: Number(item.rawDiff ?? 0) } : '',
        shippedAt: item.shippedAt || '',
        platformFee: hasRec ? Number(item.platformFee) : '',
        influencerFee: hasRec ? Number(item.influencerFee) : '',
        refundAmount: hasRec ? Number(item.refundAmount) : '',
        feeDiff: hasRec
          ? { formula: `E${rIdx}-F${rIdx}-I${rIdx}-J${rIdx}-K${rIdx}`, result: Number(item.feeDiff ?? 0) }
          : '',
        remark: item.remark,
      });
      r.font = { size: 10, name: '宋体' };
      r.getCell(5).numFmt = '0.00';
      if (hasRec) [6, 7, 9, 10, 11, 12].forEach((c) => (r.getCell(c).numFmt = '0.00'));
      [1, 6, 7, 9, 10, 11, 12, 13].forEach((colIdx) => {
        r.getCell(colIdx).fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFE2EFDA' },
        };
      });
    });
    wsRecon.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 13 } };

    if (reconPivot.length > 0) {
      // 对齐快手人工参考表右侧透视：N~R 列（不含退款列）
      const pCol = 14;
      wsRecon.getColumn(pCol).width = 28;
      for (let i = 1; i <= 4; i++) wsRecon.getColumn(pCol + i).width = 16;
      const pHeads = ['备注', '求和项:实付款', '求和项:账户收款', '求和项:技术服务费(元)', '求和项:达人佣金(元)'];
      pHeads.forEach((h, i) => {
        const c = wsRecon.getRow(1).getCell(pCol + i);
        c.value = h;
        c.alignment = { horizontal: i === 0 ? 'left' : 'right', vertical: 'middle' };
        stylePivotCell(c, true);
      });
      reconPivot.forEach((rp, idx) => {
        const r = wsRecon.getRow(2 + idx);
        [rp.key, rp.orderAmount, rp.matchedReceipt, rp.platformFee, rp.influencerFee].forEach((v, i) => {
          const c = r.getCell(pCol + i);
          c.value = v;
          if (i >= 1) {
            c.numFmt = '0.00';
            c.alignment = { horizontal: 'right', vertical: 'middle' };
          } else {
            c.alignment = { horizontal: 'left', vertical: 'middle' };
          }
          stylePivotCell(c, false);
        });
      });
      const totalRowIdx = 2 + reconPivot.length;
      const lastR = Math.max(2, totalRowIdx - 1);
      const tr = wsRecon.getRow(totalRowIdx);
      tr.getCell(pCol).value = '总计';
      tr.getCell(pCol).alignment = { horizontal: 'left', vertical: 'middle' };
      const totals = [
        round2(reconPivot.reduce((a, b) => a + Number(b.orderAmount), 0)),
        round2(reconPivot.reduce((a, b) => a + Number(b.matchedReceipt), 0)),
        round2(reconPivot.reduce((a, b) => a + Number(b.platformFee), 0)),
        round2(reconPivot.reduce((a, b) => a + Number(b.influencerFee), 0)),
      ];
      for (let i = 1; i <= 4; i++) {
        const colL = colIndexToLetter(pCol + i);
        tr.getCell(pCol + i).value = { formula: `SUM(${colL}2:${colL}${lastR})`, result: totals[i - 1] };
        tr.getCell(pCol + i).numFmt = '0.00';
        tr.getCell(pCol + i).alignment = { horizontal: 'right', vertical: 'middle' };
      }
      for (let i = 0; i <= 4; i++) stylePivotCell(tr.getCell(pCol + i), true);
    }
  }
  wsRecon.views = [{ state: 'frozen', ySplit: 1 }];

  // ================= Sheet 5: 汇总（左侧 A1:C39 严格 1:1 还原 SOP 模板 + 右侧 E:J 保留两张分析表） =================
  const wsSummary = wb.addWorksheet('汇总');

  // 快手 / 小红书：人工版是 38 行模板（与有赞 39 行结构不同），直接走专用模板后返回，
  // 不再套用有赞模板、也不在汇总页右侧塞分析表。
  const channelTag: string = batch.channel;
  if (channelTag !== 'YOUZAN') {
    const openingCash38 =
      summary?.openingCashBalance !== null && summary?.openingCashBalance !== undefined
        ? Number(summary.openingCashBalance)
        : 0;
    const isCurrent = (key: string) => !/^(\d{1,2})月发货\d{1,2}月/.test(key) && !key.includes('上月');
    const sumBy = (predicate: (row: PivotRow) => boolean) =>
      round2(reconPivot.filter(predicate).reduce((acc, row) => acc + Number(row.orderAmount), 0));

    const currentMatched = sumBy(
      (row) =>
        isCurrent(row.key) &&
        !row.subKey &&
        /发货收款一致/.test(row.key)
    );
    const currentShippedUnpaid = sumBy((row) => isCurrent(row.key) && !row.subKey && /发货未收款/.test(row.key));
    const currentUnshipped = sumBy((row) => isCurrent(row.key) && !row.subKey && /未发货/.test(row.key));
    const currentClosed = sumBy((row) => isCurrent(row.key) && !row.subKey && /订单关闭/.test(row.key));
    const prevUnshippedNowPaid = sumBy((row) => Boolean(row.subKey) && /未发货/.test(row.subKey || ''));
    const prevShippedNowPaid = sumBy((row) => Boolean(row.subKey) && !/未发货/.test(row.subKey || ''));

    const fixedFeeCats =
      batch.channel === 'KUAISHOU'
        ? ['安心钱包转到退货补运费（自动充值）', '平台补贴发票违约金扣款', '退货包运费服务扣款', '新疆集运物流费', '退款', '小额打款']
        : ['揽收超时主动赔付', '缺货赔付', '商家打款补偿', '退款', '运费报销赔付', '小额收款', '运费宝'];
    const feeRow = (label: string, candidates: string[]) => {
      const hit = fundPivot
        .filter((fp) => candidates.some((c) => fp.category.includes(c)))
        .reduce((acc, fp) => acc + Number(fp.expenseAmount), 0);
      return { label, value: round2(hit) };
    };
    const expenseRows = [
      {
        label: batch.channel === 'KUAISHOU' ? '技术服务费' : '平台佣金',
        value: round2(Number(summary?.totalPlatformFee ?? 0)),
      },
      {
        label: batch.channel === 'KUAISHOU' ? '达人佣金' : '买手佣金',
        value: round2(Number(summary?.totalInfluencerFee ?? 0)),
      },
      ...fixedFeeCats.map((label) => feeRow(label, [label.replace(/（.*）/, ''), label.slice(0, 4)])),
    ];

    const adRecharge = round2(
      fundPivot
        .filter((fp) => fp.category.includes('推广') || fp.category.includes('广告'))
        .reduce((acc, fp) => acc + Number(fp.expenseAmount), 0)
    );
    const withdraw = round2(fundPivot.filter((fp) => fp.category === '提现').reduce((acc, fp) => acc + Number(fp.expenseAmount), 0));

    writeSummary38(wsSummary, {
      title: `${yearStr}${String(monthNum).padStart(2, '0')}月${channelLabel}${
        batch.channel === 'KUAISHOU' ? '-渐佳' : ''
      }销售收入`,
      openingReceivable,
      totalOrderAmount: round2(
        currentMatched + currentShippedUnpaid + currentUnshipped + currentClosed
      ),
      currentMatched,
      currentShippedUnpaid,
      currentUnshipped,
      currentClosed,
      prevUnshippedNowPaid,
      prevShippedNowPaid,
      grossReceipt: round2(Number(summary?.grossReceipt ?? 0)),
      netReceipt: round2(Number(summary?.totalMatchedReceipt ?? 0)),
      expenseRows,
      adRecharge,
      withdraw,
      openingCashBalance: openingCash38,
      channel: channelTag as 'KUAISHOU' | 'XIAOHONGSHU',
    });

    const buffer38 = await wb.xlsx.writeBuffer();
    return {
      buffer: Buffer.from(buffer38),
      fileName: `${monthNum}月${channelLabel}核算汇总表.xlsx`,
    };
  }

  wsSummary.getColumn(1).width = 18;
  wsSummary.getColumn(2).width = 36;
  wsSummary.getColumn(3).width = 20;

  const sumItems = (predicate: (i: any) => boolean) =>
    round2(activeReconItems.filter(predicate).reduce((acc: number, i: any) => acc + Number(i.orderAmount), 0));

  const c4CurrentShippedPaid = sumItems(
    (i) => !i.isCarryOver && (i.statusCategory === 'MATCHED' || i.statusCategory === 'MISMATCH')
  );
  const c5CurrentShippedUnpaid = sumItems((i) => !i.isCarryOver && i.statusCategory === 'SHIPPED_UNPAID');
  const c6CurrentUnshippedRefund = 0;
  const c7CurrentUnshipped = sumItems((i) => !i.isCarryOver && i.statusCategory === 'UNSHIPPED');
  const c8CurrentClosed = sumItems((i) => !i.isCarryOver && i.statusCategory === 'CLOSED');

  const c9PrevUnshippedNowShippedUnpaid = sumItems(
    (i) => i.isCarryOver && (i.prevRemark || '').includes('未发货') && i.statusCategory === 'SHIPPED_UNPAID'
  );
  const c10PrevUnshippedNowPaid = sumItems(
    (i) =>
      i.isCarryOver &&
      (i.prevRemark || '').includes('未发货') &&
      (i.statusCategory === 'MATCHED' || i.statusCategory === 'MISMATCH')
  );
  const c11PrevShippedNowPaid = sumItems(
    (i) =>
      i.isCarryOver &&
      !(i.prevRemark || '').includes('未发货') &&
      (i.statusCategory === 'MATCHED' || i.statusCategory === 'MISMATCH')
  );

  const fundByCat = new Map<string, { income: number; expense: number }>();
  for (const fp of fundPivot) {
    fundByCat.set(fp.category, { income: fp.incomeAmount, expense: fp.expenseAmount });
  }

  const orderIncomeVal =
    batch.channel === 'YOUZAN'
      ? fundByCat.get('订单入账')?.income || 0
      : round2(fundPivot.reduce((acc, fp) => acc + fp.incomeAmount, 0));

  // 收款口径：快手 / 小红书按人工财务的「毛额」列示
  // 毛收款 = 结算实际入账（净）+ 平台技术服务费/平台佣金 + 达人/买手佣金，
  // 同时在费用支出里分项列示这些扣费，这样「期初 + 确认收入 - 收款」才能和应收对平。
  const platformFeeVal = round2(Number(summary?.totalPlatformFee ?? 0));
  const influencerFeeVal = round2(Number(summary?.totalInfluencerFee ?? 0));
  const useGrossReceipt = batch.channel === 'KUAISHOU' || batch.channel === 'XIAOHONGSHU';
  const grossReceiptVal =
    summary?.grossReceipt !== null && summary?.grossReceipt !== undefined
      ? round2(Number(summary.grossReceipt))
      : useGrossReceipt
      ? round2(orderIncomeVal + platformFeeVal + influencerFeeVal)
      : orderIncomeVal;
  const receiptForSummary = useGrossReceipt ? grossReceiptVal : orderIncomeVal;

  // 佣金类费用行（快手：技术服务费 / 达人佣金；小红书：平台佣金 / 买手佣金）
  const commissionExpenseRows: Array<{ label: string; value: number }> = [];
  if (batch.channel === 'KUAISHOU') {
    if (platformFeeVal) commissionExpenseRows.push({ label: '技术服务费', value: platformFeeVal });
    if (influencerFeeVal) commissionExpenseRows.push({ label: '达人佣金', value: influencerFeeVal });
  } else if (batch.channel === 'XIAOHONGSHU') {
    if (platformFeeVal) commissionExpenseRows.push({ label: '平台佣金', value: platformFeeVal });
    if (influencerFeeVal) commissionExpenseRows.push({ label: '买手佣金', value: influencerFeeVal });
  }

  const fixedExpenseCats = [
    '交易手续费',
    '手机验证收费',
    '退款',
    '消费者保障服务费-放心购',
    '消费者保障服务费-退货包运费',
    '小额打款',
  ];
  // 归类名与 SOP 行名不一致的映射（快手资金账单里叫「退货包运费服务扣款」）
  const categoryAlias: Record<string, string> = {
    退货包运费服务扣款: '消费者保障服务费-退货包运费',
    退货包运费: '消费者保障服务费-退货包运费',
  };
  const aliasedCategories = new Set(Object.keys(categoryAlias));
  const extraExpenseCats = fundPivot
    .filter(
      (fp) =>
        fp.expenseAmount > 0 &&
        fp.category !== '订单入账' &&
        fp.category !== '提现' &&
        !aliasedCategories.has(fp.category) &&
        !fp.category.includes('推广') &&
        !fp.category.includes('广告') &&
        !fixedExpenseCats.includes(fp.category)
    )
    .map((fp) => fp.category);

  const adRechargeExpense = round2(
    fundPivot
      .filter((fp) => fp.category.includes('推广') || fp.category.includes('广告'))
      .reduce((acc, fp) => acc + fp.expenseAmount, 0)
  );
  const withdrawExpense = fundByCat.get('提现')?.expense || 0;

  let openingCashBalance = 0;
  if (summary?.openingCashBalance !== null && summary?.openingCashBalance !== undefined) {
    openingCashBalance = Number(summary.openingCashBalance);
  } else if (batch.funds.length > 0) {
    const firstFund = batch.funds[0] as any;
    const rawBal = firstFund.rawData?.['余额(元)'] ?? firstFund.rawData?.['余额'] ?? firstFund.rawData?.['账户余额（元）'];
    if (rawBal !== undefined && rawBal !== '') {
      openingCashBalance = round2(
        parseMoney(rawBal) - Number(firstFund.incomeAmount) + Number(firstFund.expenseAmount)
      );
    }
  }

  wsSummary.mergeCells('A1:C1');
  const titleCell = wsSummary.getCell('A1');
  titleCell.value = `${yearStr}${monthNum}月${channelLabel}销售收入`;
  titleCell.font = { bold: true, size: 15, name: '宋体' };
  titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
  wsSummary.getRow(1).height = 28;

  wsSummary.mergeCells('A2:B2');
  wsSummary.getCell('A2').value = '期初应收账款余额';
  wsSummary.getCell('A2').font = { bold: true, size: 12, name: '宋体' };
  wsSummary.getCell('A2').alignment = { horizontal: 'center', vertical: 'middle' };
  wsSummary.getCell('C2').value = openingReceivable;
  wsSummary.getCell('C2').font = { bold: true, size: 11, name: '宋体' };

  wsSummary.getCell('B3').value = '当月订单总金额';
  wsSummary.getCell('C3').value = {
    formula: 'SUM(C4:C8)',
    result: round2(c4CurrentShippedPaid + c5CurrentShippedUnpaid + c6CurrentUnshippedRefund + c7CurrentUnshipped + c8CurrentClosed),
  };

  wsSummary.mergeCells('A4:A8');
  wsSummary.getCell('A4').value = '收入';
  wsSummary.getCell('A4').alignment = { horizontal: 'center', vertical: 'middle' };
  wsSummary.getCell('A4').font = { bold: true, size: 11, name: '宋体' };

  wsSummary.getCell('B4').value = '当月发货收款一致/不一致';
  wsSummary.getCell('C4').value = c4CurrentShippedPaid;
  wsSummary.getCell('B5').value = '当月发货未收款';
  wsSummary.getCell('C5').value = c5CurrentShippedUnpaid;
  wsSummary.getCell('B6').value = '当月未发货收款退款一致';
  wsSummary.getCell('C6').value = c6CurrentUnshippedRefund || null;
  wsSummary.getCell('B7').value = '当月订单未发货';
  wsSummary.getCell('C7').value = c7CurrentUnshipped;
  wsSummary.getCell('B8').value = '当月订单关闭';
  wsSummary.getCell('C8').value = c8CurrentClosed;

  wsSummary.getCell('B9').value = '上月订单本月发货未收款';
  wsSummary.getCell('C9').value = c9PrevUnshippedNowShippedUnpaid || null;
  wsSummary.getCell('B10').value = '上月订单本月发货收款一致/不一致';
  wsSummary.getCell('C10').value = c10PrevUnshippedNowPaid || null;
  wsSummary.getCell('B11').value = '上月发货本月收款一致/不一致';
  wsSummary.getCell('C11').value = c11PrevShippedNowPaid || null;

  const confirmedRevResult = round2(
    c4CurrentShippedPaid + c5CurrentShippedUnpaid + c6CurrentUnshippedRefund + c9PrevUnshippedNowShippedUnpaid + c10PrevUnshippedNowPaid
  );
  wsSummary.getCell('B12').value = '本月确认收入';
  wsSummary.getCell('C12').value = { formula: 'C3-C7-C8+C9+C10', result: confirmedRevResult };

  wsSummary.mergeCells('A13:A16');
  wsSummary.getCell('A13').value = '收款';
  wsSummary.getCell('A13').alignment = { horizontal: 'center', vertical: 'middle' };
  wsSummary.getCell('A13').font = { bold: true, size: 11, name: '宋体' };
  wsSummary.getCell('B13').value = '0010002|交易收入-订单收入';
  wsSummary.getCell('C13').value = receiptForSummary;

  wsSummary.getCell('B17').value = '收款合计';
  wsSummary.getCell('C17').value = { formula: 'SUM(C13:C16)', result: receiptForSummary };

  wsSummary.mergeCells('A18:A31');
  wsSummary.getCell('A18').value = '费用支出';
  wsSummary.getCell('A18').alignment = { horizontal: 'center', vertical: 'middle' };
  wsSummary.getCell('A18').font = { bold: true, size: 11, name: '宋体' };

  // 费用明细：佣金类费用（技术服务费/平台佣金、达人/买手佣金）优先占前两行，
  // 与人工版「收款记毛额 + 费用分项列示」的口径保持一致（快手应收账款调整才会是 0）。
  const expenseCats = [...commissionExpenseRows.map((r) => r.label), ...fixedExpenseCats, ...extraExpenseCats];
  const expenseRowsList = Array.from(new Set(expenseCats)).slice(0, 14);
  const commissionMap = new Map(commissionExpenseRows.map((r) => [r.label, r.value]));
  const aliasExpense = new Map<string, number>();
  for (const fp of fundPivot) {
    const target = categoryAlias[fp.category] || categoryAlias[fp.category.replace(/服务费?/g, '')];
    if (!target) continue;
    aliasExpense.set(target, round2((aliasExpense.get(target) || 0) + fp.expenseAmount));
  }
  let expenseSumResult = adRechargeExpense + withdrawExpense;
  expenseRowsList.forEach((cat, idx) => {
    const rIdx = 18 + idx;
    const val = commissionMap.has(cat)
      ? commissionMap.get(cat)!
      : aliasExpense.has(cat)
      ? aliasExpense.get(cat)!
      : fundByCat.get(cat)?.expense || 0;
    expenseSumResult = round2(expenseSumResult + val);
    wsSummary.getCell(`B${rIdx}`).value = cat;
    wsSummary.getCell(`C${rIdx}`).value = val || null;
  });

  wsSummary.getCell('A32').value = '推广费充值';
  wsSummary.getCell('A32').alignment = { horizontal: 'center', vertical: 'middle' };
  wsSummary.getCell('A32').font = { bold: true, size: 11, name: '宋体' };
  wsSummary.getCell('B32').value = '0070004|转账-广告账户';
  wsSummary.getCell('B32').font = { bold: true, size: 10, name: '宋体' };
  wsSummary.getCell('C32').value = adRechargeExpense || null;

  wsSummary.getCell('A33').value = '提现';
  wsSummary.getCell('A33').alignment = { horizontal: 'center', vertical: 'middle' };
  wsSummary.getCell('A33').font = { bold: true, size: 11, name: '宋体' };
  wsSummary.getCell('B33').value = '提现';
  wsSummary.getCell('B33').font = { bold: true, size: 10, name: '宋体' };
  wsSummary.getCell('C33').value = withdrawExpense || null;

  wsSummary.getCell('B34').value = '支出合计';
  wsSummary.getCell('C34').value = { formula: 'SUM(C18:C33)', result: expenseSumResult };

  const closingCashResult = round2(openingCashBalance + orderIncomeVal - expenseSumResult);
  wsSummary.getCell('B35').value = '资金账户期初余额';
  wsSummary.getCell('C35').value = openingCashBalance;
  wsSummary.getCell('B36').value = '资金账户期末余额';
  wsSummary.getCell('C36').value = { formula: 'C35+C17-C34', result: closingCashResult };

  const receivableBalResult = round2(openingReceivable + confirmedRevResult - orderIncomeVal);
  const adjustedReceivableResult = round2(c5CurrentShippedUnpaid + c9PrevUnshippedNowShippedUnpaid);
  const receivableAdjResult = round2(adjustedReceivableResult - receivableBalResult);

  wsSummary.getCell('B37').value = '应收账款余额';
  wsSummary.getCell('C37').value = { formula: 'C2+C12-C13-C14', result: receivableBalResult };
  wsSummary.getCell('B38').value = '应收账款调整';
  wsSummary.getCell('C38').value = { formula: 'C5+C9-C37', result: receivableAdjResult };
  wsSummary.getCell('B39').value = '调整后应收账款余额';
  wsSummary.getCell('C39').value = { formula: 'C37+C38', result: adjustedReceivableResult };

  for (let r = 2; r <= 39; r++) {
    const row = wsSummary.getRow(r);
    row.height = 20;
    for (let c = 1; c <= 3; c++) {
      const cell = row.getCell(c);
      if (!cell.font) cell.font = { size: 10, name: '宋体' };
      if (c === 3) {
        cell.numFmt = '0.00';
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
      } else if (c === 2 && r !== 2) {
        cell.alignment = { horizontal: 'left', vertical: 'middle' };
      }
      cell.border = BLACK_BORDER;
    }
  }

  fillRowColor(wsSummary, 3, [1, 2, 3], 'FFBFBFBF', true);
  fillRowColor(wsSummary, 4, [2, 3], 'FFC6E0B4', false);
  fillRowColor(wsSummary, 5, [2, 3], 'FFC6E0B4', false);
  fillRowColor(wsSummary, 6, [2, 3], 'FFC6E0B4', false);
  fillRowColor(wsSummary, 7, [2, 3], 'FFB4C6E7', false);
  fillRowColor(wsSummary, 8, [2, 3], 'FFB4C6E7', false);
  fillRowColor(wsSummary, 9, [2, 3], 'FFA9D08E', false);
  fillRowColor(wsSummary, 10, [2, 3], 'FFA9D08E', false);
  fillRowColor(wsSummary, 11, [2, 3], 'FFD9E1F2', false);
  fillRowColor(wsSummary, 12, [1, 2, 3], 'FFF8CBAD', true);
  fillRowColor(wsSummary, 17, [1, 2, 3], 'FF92D050', true);
  fillRowColor(wsSummary, 34, [1, 2, 3], 'FFFFE699', true);
  fillRowColor(wsSummary, 35, [1, 2, 3], 'FFFFC000', true);
  fillRowColor(wsSummary, 36, [1, 2, 3], 'FFFFC000', true);
  fillRowColor(wsSummary, 37, [1, 2, 3], 'FFACB9CA', true);
  wsSummary.getCell('B38').font = { bold: true, size: 10, name: '宋体' };
  wsSummary.getCell('C38').font = { bold: true, size: 10, name: '宋体' };
  fillRowColor(wsSummary, 39, [1, 2, 3], 'FF92D050', true);

  const arrayBuffer = await wb.xlsx.writeBuffer();
  const fileName =
    batch.channel === 'YOUZAN'
      ? `101235-${monthNum}月有赞资金明细.xlsx`
      : `${monthNum}月${channelLabel}核算汇总表.xlsx`;

  return {
    buffer: Buffer.from(arrayBuffer),
    fileName,
  };
}
