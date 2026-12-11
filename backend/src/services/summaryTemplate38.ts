/**
 * 快手 / 小红书「汇总页」38 行模板（人工版口径）。
 *
 * 与有赞 39 行模板的差异：没有「当月未发货收款退款一致」以外的上月三行细分，
 * 只有「上月订单本月发货收款一致」和「上月发货本月收款一致/不一致」两行，
 * 且本月确认收入用 `=C3-C7-C8+C9`、应收余额/调整/调整后三项按 C36/C37/C38 计算。
 */
import ExcelJS from 'exceljs';

export interface Summary38Context {
  /** 例：202611月快手-渐佳销售收入 */
  title: string;
  /** 上月结转 */
  openingReceivable: number;
  /** 当月订单总金额 */
  totalOrderAmount: number;
  /** 当月发货收款一致/不一致 */
  currentMatched: number;
  /** 当月发货未收款 */
  currentShippedUnpaid: number;
  /** 当月订单未发货 */
  currentUnshipped: number;
  /** 当月订单关闭 */
  currentClosed: number;
  /** 上月订单本月发货收款一致 */
  prevUnshippedNowPaid: number;
  /** 上月发货本月收款一致/不一致 */
  prevShippedNowPaid: number;
  /** 收款（到账 + 技术服务费/平台佣金 + 达人/买手佣金） */
  grossReceipt: number;
  /** 到账（净入账，用于 D13 校验） */
  netReceipt: number;
  /** 费用明细（按 SOP 行顺序） */
  expenseRows: Array<{ label: string; value: number }>;
  adRecharge: number;
  withdraw: number;
  openingCashBalance: number;
  channel: 'KUAISHOU' | 'XIAOHONGSHU';
}

const THIN: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: 'FF808080' } },
  left: { style: 'thin', color: { argb: 'FF808080' } },
  bottom: { style: 'thin', color: { argb: 'FF808080' } },
  right: { style: 'thin', color: { argb: 'FF808080' } },
};

function fillRow(ws: ExcelJS.Worksheet, row: number, from: number, to: number, argb: string, bold = false) {
  for (let c = from; c <= to; c++) {
    const cell = ws.getRow(row).getCell(c);
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
    if (bold) cell.font = { ...(cell.font || {}), bold: true, size: 10, name: '宋体' };
  }
}

export function writeSummary38(ws: ExcelJS.Worksheet, ctx: Summary38Context): void {
  const r = (row: number, col: number) => ws.getRow(row).getCell(col);
  const money = (row: number, value: any, formula?: string) => {
    const cached = typeof value === 'number' && Number.isFinite(value) ? value : 0;
    r(row, 3).value = formula ? ({ formula, result: cached } as any) : cached || null;
    r(row, 3).numFmt = '0.00';
    r(row, 3).alignment = { horizontal: 'right', vertical: 'middle' };
  };

  const isKs = ctx.channel === 'KUAISHOU';

  ws.getColumn(1).width = 18;
  ws.getColumn(2).width = 36;
  ws.getColumn(3).width = 20;
  ws.getColumn(4).width = 22;

  // 1 标题
  ws.mergeCells('A1:C1');
  const title = r(1, 1);
  title.value = ctx.title;
  title.font = { bold: true, size: 15, name: '宋体' };
  title.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(1).height = 28;

  // 2 期初应收
  ws.mergeCells('A2:B2');
  r(2, 1).value = '期初应收账款余额';
  r(2, 1).font = { bold: true, size: 12, name: '宋体' };
  r(2, 1).alignment = { horizontal: 'center', vertical: 'middle' };
  r(2, 3).value = ctx.openingReceivable;
  r(2, 3).font = { bold: true, size: 11, name: '宋体' };

  // 3 当月订单总金额
  r(3, 2).value = '当月订单总金额';
  r(3, 3).value = {
    formula: 'C4+C5+C6+C7+C8',
    result: ctx.totalOrderAmount,
  } as any;

  // 4~8 收入
  r(4, 1).value = '收入';
  r(4, 1).font = { bold: true, size: 11, name: '宋体' };
  r(4, 1).alignment = { horizontal: 'center', vertical: 'middle' };
  r(4, 1).border = THIN;
  for (let row = 4; row <= 8; row++) {
    r(row, 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDEDED' } };
  }
  r(4, 2).value = '当月发货收款一致/不一致';
  money(4, ctx.currentMatched);
  r(5, 2).value = '当月发货未收款';
  money(5, ctx.currentShippedUnpaid);
  r(6, 2).value = '当月未发货收款退款一致';
  money(6, 0);
  r(7, 2).value = '当月订单未发货';
  money(7, ctx.currentUnshipped);
  r(8, 2).value = '当月订单关闭';
  money(8, ctx.currentClosed);

  // 9~10 上月结转两行（人工版快手/小红书口径）
  r(9, 2).value = '上月订单本月发货收款一致';
  money(9, ctx.prevUnshippedNowPaid);
  r(10, 2).value = '上月发货本月收款一致/不一致';
  // 人工版这一行留空：上月发货未收的款已体现在「期初应收账款余额」里，
  // 再在本月计一次会造成同一笔回款重复入账（有赞除外，有赞模板保留 C11）。
  money(10, 0);

  // 11 本月确认收入 = C3-C7-C8+C9
  const confirmed = Math.round((ctx.totalOrderAmount - ctx.currentUnshipped - ctx.currentClosed + ctx.prevUnshippedNowPaid) * 100) / 100;
  r(11, 2).value = '本月确认收入';
  money(11, confirmed, 'C3-C7-C8+C9');
  fillRow(ws, 11, 1, 3, 'FFF8CBAD', true);

  // 12~16 收款
  r(12, 1).value = '收款';
  r(12, 1).font = { bold: true, size: 11, name: '宋体' };
  r(12, 1).alignment = { horizontal: 'center', vertical: 'middle' };
  for (let row = 12; row <= 15; row++) {
    r(row, 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDEDED' } };
  }
  r(12, 2).value = '0010002|交易收入-订单收入';
  money(12, ctx.grossReceipt);
  if (isKs) {
    r(12, 4).value = '包含费用';
    r(12, 4).font = { size: 10, name: '宋体' };
  }

  // 13 校验行：收款 - 技术服务费 - 达人佣金 = 到账（完全对齐人工版）
  const fee1 = ctx.expenseRows[0]?.value || 0;
  const fee2 = ctx.expenseRows[1]?.value || 0;
  const checkNet = Math.round((ctx.grossReceipt - fee1 - fee2) * 100) / 100;
  if (isKs) {
    money(13, checkNet, 'C12-C17-C18');
  } else {
    r(13, 4).value = { formula: 'C12-C17-C18', result: checkNet } as any;
    r(13, 4).numFmt = '0.00';
    r(13, 4).alignment = { horizontal: 'right', vertical: 'middle' };
    r(13, 4).font = { size: 10, name: '宋体' };
  }

  r(16, 2).value = '收款合计';
  if (isKs) {
    money(16, ctx.grossReceipt, 'C12');
  } else {
    money(16, ctx.grossReceipt, 'SUM(C12:C15)');
  }

  // 17~32 费用支出
  r(17, 1).value = '费用支出';
  r(17, 1).font = { bold: true, size: 11, name: '宋体' };
  r(17, 1).alignment = { horizontal: 'center', vertical: 'middle' };
  for (let row = 17; row <= 30; row++) {
    r(row, 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDEDED' } };
  }
  ctx.expenseRows.slice(0, 14).forEach((item, idx) => {
    r(17 + idx, 2).value = item.label;
    money(17 + idx, item.value);
  });

  r(31, 1).value = '推广费充值';
  r(31, 1).font = { bold: true, size: 11, name: '宋体' };
  r(31, 2).value = '0070004|转账-广告账户';
  money(31, ctx.adRecharge);

  r(32, 1).value = '提现';
  r(32, 1).font = { bold: true, size: 11, name: '宋体' };
  r(32, 2).value = isKs ? '提现' : '提现（渐佳公户）';
  money(32, ctx.withdraw);

  const expenseSum =
    Math.round(
      (ctx.expenseRows.reduce((a, b) => a + b.value, 0) + ctx.adRecharge + ctx.withdraw) * 100
    ) / 100;
  r(33, 2).value = '支出合计';
  money(33, expenseSum, 'SUM(C17:C32)');
  fillRow(ws, 33, 1, 3, 'FFFFE699', true);

  // 34~35 资金
  r(34, 2).value = '资金账户期初余额';
  money(34, ctx.openingCashBalance);
  fillRow(ws, 34, 1, 3, 'FFFFC000', true);
  const closingCash =
    Math.round((ctx.openingCashBalance + (isKs ? ctx.grossReceipt : ctx.grossReceipt) - expenseSum) * 100) / 100;
  r(35, 2).value = '资金账户期末余额';
  money(35, closingCash, isKs ? 'C34+C12-C33' : 'C34+C16-C33');
  fillRow(ws, 35, 1, 3, 'FFFFC000', true);

  // 36~38 应收
  const receivableBal = Math.round((ctx.openingReceivable + confirmed - ctx.grossReceipt) * 100) / 100;
  r(36, 2).value = '应收账款余额';
  money(36, receivableBal, isKs ? 'C2+C11-C12' : 'C2+C11-C12-C13');
  fillRow(ws, 36, 1, 3, 'FFACB9CA', true);

  const adj = Math.round((ctx.currentShippedUnpaid - receivableBal) * 100) / 100;
  r(37, 2).value = '应收账款调整';
  money(37, adj, 'C5-C36');

  const adjusted = Math.round((receivableBal + adj) * 100) / 100;
  r(38, 2).value = '调整后应收账款余额';
  money(38, adjusted, 'C36+C37');
  fillRow(ws, 38, 1, 3, 'FF92D050', true);

  // 左侧大类纵向合并（人工版：收入 A4:A8、收款 A12:A15、费用支出 A17:A30）
  ws.mergeCells('A4:A8');
  ws.mergeCells('A12:A15');
  ws.mergeCells('A17:A30');

  // 全表边框与行高（只画 A~C，D 列是校验备注，不画框）
  for (let row = 2; row <= 38; row++) {
    ws.getRow(row).height = 20;
    for (let col = 1; col <= 3; col++) {
      const cell = r(row, col);
      if (!cell.font) cell.font = { size: 10, name: '宋体' };
      cell.border = THIN;
    }
  }

  // SOP 标准配色
  fillRow(ws, 3, 1, 3, 'FFBFBFBF', true);
  fillRow(ws, 4, 2, 3, 'FFC6E0B4');
  fillRow(ws, 5, 2, 3, 'FFC6E0B4');
  fillRow(ws, 6, 2, 3, 'FFC6E0B4');
  fillRow(ws, 7, 2, 3, 'FFB4C6E7');
  fillRow(ws, 8, 2, 3, 'FFB4C6E7');
  fillRow(ws, 9, 2, 3, 'FFA9D08E');
  fillRow(ws, 10, 2, 3, 'FFA9D08E');
  fillRow(ws, 11, 1, 3, 'FFF8CBAD', true);
  fillRow(ws, 16, 1, 3, 'FF92D050', true);
  fillRow(ws, 17, 1, 3, 'FFEDEDED', true);
  ws.getRow(3).getCell(2).font = { bold: true, size: 10, name: '宋体' };
}
