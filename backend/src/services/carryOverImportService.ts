/**
 * 上月（或任一早于本期的）对账底表导入：解决「AI 未接入上月结转 → 期初全 0」的核心差异。
 *
 * 从一份上月导出的工作簿里读出两样东西：
 * 1. `汇总` 表：`调整后应收账款余额` → 本月期初应收；`资金账户期末余额` → 本月期初资金；
 * 2. `发货v收款` 表：备注里带「发货未收款 / 未发货 / 已发货未收款」的未结清订单 → 跨月遗留池。
 *
 * 若工作簿里没有 `汇总`（只有明细）也能导入订单，只是期初余额需要手工填。
 */
import * as XLSX from 'xlsx';
import { prisma } from '../lib/prisma';
import { ChannelCode } from '../types/sop';
import { round2 } from './fileParser';
import { previousPeriod, reconcileBatch } from './reconcileService';

export interface CarryOverImportResult {
  batchId: string;
  period: string;
  originPeriod: string;
  openingReceivable: number | null;
  openingCashBalance: number | null;
  carryOverCount: number;
  carryOverAmount: number;
  reconciled: boolean;
  sheets: string[];
  notes: string[];
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

export function parseMoneyLoose(value: unknown): number {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? round2(value) : 0;
  const cleaned = String(value).replace(/[￥¥,\s元]/g, '').trim();
  const num = Number(cleaned);
  return Number.isFinite(num) ? round2(num) : 0;
}

/** 在「汇总」表里按标签找右侧（C 列及以后）第一个数值。 */
function findSummaryValue(matrix: unknown[][], labels: string[]): number | null {
  for (const row of matrix) {
    if (!Array.isArray(row)) continue;
    for (let c = 0; c < row.length; c++) {
      const text = cellText(row[c]);
      if (!text) continue;
      if (!labels.some((label) => text.includes(label))) continue;
      for (let k = c + 1; k < row.length; k++) {
        const value = parseMoneyLoose(row[k]);
        if (value !== 0) return value;
      }
      // 找到了标签但值为 0，也认为是有效读数（期初可能真是 0）
      return 0;
    }
  }
  return null;
}

function normalizeOrderNoLoose(value: unknown): string {
  const text = cellText(value).replace(/[\s'`"“”|]/g, '');
  return text.toUpperCase();
}

/** 下一个核算月份：2026-09 → 2026-10（跨年 2026-12 → 2027-01）。 */
export function nextPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number);
  if (!y || !m) return period;
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

/** 从工作簿「汇总」表头或文件名识别该表所属月份（如 202609月有赞销售收入 → 2026-09）。 */
export function detectWorkbookPeriod(buffer: Buffer, fileName?: string, fallbackYear?: number): string | null {
  try {
    const wb = XLSX.read(buffer, { type: 'buffer', cellDates: false, raw: false, sheetRows: 5 });
    const sumName = wb.SheetNames.find((n) => n.includes('汇总'));
    if (sumName) {
      const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sumName], { header: 1, defval: '', raw: false });
      for (const row of rows.slice(0, 3)) {
        for (const cell of row || []) {
          const text = cellText(cell);
          const m = text.match(/(20\d{2})\s*[-/年]?\s*(1[0-2]|0?[1-9])(?!\d)\s*月?/);
          if (m) return `${m[1]}-${String(Number(m[2])).padStart(2, '0')}`;
        }
      }
    }
  } catch {
    // ignore
  }
  if (fileName) {
    const full = fileName.match(/(20\d{2})\s*[-/年]?\s*(1[0-2]|0?[1-9])(?!\d)\s*月/);
    if (full) return `${full[1]}-${String(Number(full[2])).padStart(2, '0')}`;
    const monOnly = fileName.match(/(?:^|[^\d])(1[0-2]|0?[1-9])(?!\d)\s*月/);
    if (monOnly && fallbackYear) {
      return `${fallbackYear}-${String(Number(monOnly[1])).padStart(2, '0')}`;
    }
  }
  return null;
}

export async function importCarryOverWorkbook(
  batchId: string,
  buffer: Buffer,
  options: { originPeriod?: string; fileName?: string } = {}
): Promise<CarryOverImportResult> {
  const batch = await prisma.accountingBatch.findUnique({ where: { id: batchId } });
  if (!batch) throw new Error('账期不存在');
  if (batch.status === 'ARCHIVED') throw new Error('已归档锁定的账期禁止导入上月结转底表');

  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: false, raw: false });
  const channel = batch.channel as ChannelCode;
  const originPeriod = options.originPeriod || previousPeriod(batch.period);
  const notes: string[] = [];

  // 1. 汇总表 → 期初余额
  const summarySheetName = workbook.SheetNames.find((name) => name.includes('汇总'));
  let openingReceivable: number | null = null;
  let openingCashBalance: number | null = null;
  if (summarySheetName) {
    const matrix = XLSX.utils.sheet_to_json<unknown[]>(workbook.Sheets[summarySheetName], {
      header: 1,
      defval: '',
      raw: false,
    });
    openingReceivable = findSummaryValue(matrix, ['调整后应收账款余额', '调整后期末应收账款余额']);
    openingCashBalance = findSummaryValue(matrix, ['资金账户期末余额', '期末资金', '资金账户余额']);
    notes.push(
      `从「${summarySheetName}」读到期初应收 ${openingReceivable ?? '未识别'}、期初资金 ${openingCashBalance ?? '未识别'}`
    );
  } else {
    notes.push('工作簿里没有「汇总」表，期初余额需要手工填写（本次只导入未结清订单）');
  }

  // 2. 发货v收款 → 未结清订单（严格对齐人工表 9→10→11 月结转规则）：
  //    ① 只看当月「备注」列（绝不把「上月备注」混进来，否则上月已收款一致的订单会被误重复结转）；
  //    ② 若存在「上月备注」且非空（已是两月前的旧单），不再二次结转；
  //    ③ 只结转当月「备注」为「发货未收款 / 未发货」的未闭环订单（排除「收款一致 / 收款不一致 / 关闭」）。
  const reconSheetName = workbook.SheetNames.find((name) => name.includes('发货') || name.includes('收款'));
  const carryRows: Array<{
    orderNo: string;
    orderStatus: string;
    orderCreatedAt: string | null;
    shippedAt: string | null;
    completedAt: string | null;
    orderAmount: number;
    lastRemark: string;
  }> = [];

  if (reconSheetName) {
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(workbook.Sheets[reconSheetName], {
      defval: '',
      raw: false,
    });
    const originMonth = Number(originPeriod.split('-')[1]) || 0;
    const seenOrderNos = new Set<string>();
    for (const row of rows) {
      const keys = Object.keys(row);
      const monthKey = keys.find((k) => k.trim() === '月份');
      const prevRemarkKey = keys.find((k) => k.includes('上月备注'));
      const curRemarkKey =
        keys.find((k) => k.trim() === '备注') ||
        keys.find((k) => k.includes('备注') && !k.includes('上月'));

      const prevRemark = prevRemarkKey ? cellText(row[prevRemarkKey]) : '';
      const curRemark = curRemarkKey ? cellText(row[curRemarkKey]) : '';

      // ① 有赞：已有「上月备注」的旧遗留单不再带入下下个月
      if (prevRemark) continue;
      // ② 快手/小红书：无「上月备注」列但有「月份」列，若行月份早于本人工表所属月份且备注未标为本月，则跳过两月前的旧行
      if (monthKey && originMonth > 0) {
        const mText = cellText(row[monthKey]);
        const mMatch = mText.match(/(\d{1,2})\s*月/);
        if (mMatch) {
          const rowMonth = Number(mMatch[1]);
          if (rowMonth !== originMonth && !curRemark.includes(`${originMonth}月`)) continue;
        }
      }
      // ③ 仅结转当月「发货未收款 / 已发货未收款 / 未发货」的未闭环订单（排除「收款一致 / 收款不一致 / 关闭」）
      if (!curRemark || !/未收款|未发货|发货未收/.test(curRemark)) continue;
      if (/收款一致|收款不一致|关闭/.test(curRemark)) continue;

      const orderNo =
        normalizeOrderNoLoose(row['订单号']) ||
        normalizeOrderNoLoose(row['主订单号']) ||
        normalizeOrderNoLoose(row['业务单号']);
      if (!orderNo || seenOrderNos.has(orderNo)) continue;
      seenOrderNos.add(orderNo);

      const amountKeys = ['订单实付金额', '实付金额', '实付款', '商家应收金额', '应收', '订单金额'];
      let orderAmount = 0;
      for (const token of amountKeys) {
        const matchedKey = keys.find((k) => k.includes(token) && !k.includes('求和项'));
        if (matchedKey) {
          orderAmount = parseMoneyLoose(row[matchedKey]);
          if (orderAmount !== 0) break;
        }
      }

      const createdAt = cellText(row['订单创建时间']) || cellText(row['下单时间']) || null;
      const shippedAt = cellText(row['订单发货时间']) || cellText(row['发货时间']) || null;
      const completedAt = cellText(row['交易成功时间']) || cellText(row['订单完成时间']) || null;

      carryRows.push({
        orderNo,
        orderStatus: cellText(row['订单状态']) || '已发货',
        orderCreatedAt: createdAt,
        shippedAt,
        completedAt,
        orderAmount,
        lastRemark: curRemark,
      });
    }
    notes.push(`从「${reconSheetName}」识别到 ${carryRows.length} 笔未结清订单（已严格过滤已收款及旧结转行）`);
  } else {
    notes.push('工作簿里没有「发货v收款」表，未导入遗留订单');
  }

  const carryOverAmount = round2(carryRows.reduce((acc, row) => acc + row.orderAmount, 0));

  await prisma.$transaction(async (tx) => {
    // 导入人工上月结转底表时，清空该渠道早于本账期的旧 OPEN 遗留池，完全以人工底表为准
    if (reconSheetName) {
      await tx.carryOverOrder.deleteMany({
        where: { channel, originPeriod: { lt: batch.period }, poolStatus: 'OPEN' },
      });
    }

    for (const row of carryRows) {
      await tx.carryOverOrder.upsert({
        where: { channel_orderNo: { channel, orderNo: row.orderNo } },
        update: {
          originPeriod,
          lastPeriod: originPeriod,
          orderStatus: row.orderStatus,
          orderCreatedAt: row.orderCreatedAt,
          shippedAt: row.shippedAt,
          completedAt: row.completedAt,
          orderAmount: row.orderAmount,
          lastRemark: row.lastRemark,
          poolStatus: 'OPEN',
        },
        create: {
          channel,
          originPeriod,
          lastPeriod: originPeriod,
          orderNo: row.orderNo,
          orderStatus: row.orderStatus,
          orderCreatedAt: row.orderCreatedAt,
          shippedAt: row.shippedAt,
          completedAt: row.completedAt,
          orderAmount: row.orderAmount,
          lastRemark: row.lastRemark,
          poolStatus: 'OPEN',
        },
      });
    }

    // 期初余额写进本月汇总行；标记来源=上月结转导入，重新勾稽时不会被自动继承覆盖
    const existing = await tx.monthlySummary.findUnique({ where: { batchId } });
    const patch = {
      ...(openingReceivable !== null ? { openingReceivable } : {}),
      ...(openingCashBalance !== null ? { openingCashBalance } : {}),
      openingSource: 'CARRY_IMPORT',
    };
    if (existing) {
      await tx.monthlySummary.update({ where: { batchId }, data: patch });
    } else {
      await tx.monthlySummary.create({
        data: {
          batchId,
          channel,
          period: batch.period,
          openingReceivable: openingReceivable ?? null,
          openingCashBalance: openingCashBalance ?? null,
          openingSource: 'CARRY_IMPORT',
          fundPivotJson: [] as any,
          reconPivotJson: [] as any,
        },
      });
    }
  });

  // 若本账期已经导入/抓好了订单与资金流水，则自动重跑勾稽让发货v收款「上月备注」和汇总「期初应收」立刻生效
  let reconciled = false;
  const counts = await prisma.accountingBatch.findUnique({
    where: { id: batchId },
    select: { _count: { select: { orders: true, funds: true } } },
  });
  if (counts && counts._count.orders > 0 && counts._count.funds > 0) {
    await reconcileBatch(batchId);
    reconciled = true;
    notes.push('本账期已有订单与资金明细，已自动重新执行三单勾稽并更新汇总');
  }

  return {
    batchId,
    period: batch.period,
    originPeriod,
    openingReceivable,
    openingCashBalance,
    carryOverCount: carryRows.length,
    carryOverAmount,
    reconciled,
    sheets: workbook.SheetNames,
    notes,
  };
}
