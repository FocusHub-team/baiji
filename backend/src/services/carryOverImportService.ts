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
import { previousPeriod } from './reconcileService';

export interface CarryOverImportResult {
  period: string;
  originPeriod: string;
  openingReceivable: number | null;
  openingCashBalance: number | null;
  carryOverCount: number;
  carryOverAmount: number;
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

  // 2. 发货v收款 → 未结清订单
  const reconSheetName = workbook.SheetNames.find((name) => name.includes('发货') || name.includes('收款'));
  const carryRows: Array<{
    orderNo: string;
    orderStatus: string;
    shippedAt: string | null;
    orderAmount: number;
    lastRemark: string;
  }> = [];

  if (reconSheetName) {
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(workbook.Sheets[reconSheetName], {
      defval: '',
      raw: false,
    });
    for (const row of rows) {
      const remarkValues = Object.entries(row)
        .filter(([key]) => /备注/.test(key))
        .map(([, value]) => cellText(value));
      const remark = remarkValues.join(' ') || '';
      if (!/未收款|未发货|发货未收/.test(remark)) continue;

      const orderNo =
        normalizeOrderNoLoose(row['订单号']) ||
        normalizeOrderNoLoose(row['主订单号']) ||
        normalizeOrderNoLoose(row['业务单号']);
      if (!orderNo) continue;

      const amountKeys = ['实付金额', '订单实付金额', '实付款', '商家应收金额', '应收', '订单金额'];
      let orderAmount = 0;
      for (const key of Object.keys(row)) {
        if (amountKeys.some((token) => key.includes(token))) {
          orderAmount = parseMoneyLoose(row[key]);
          if (orderAmount !== 0) break;
        }
      }
      if (orderAmount === 0) continue;

      carryRows.push({
        orderNo,
        orderStatus: cellText(row['订单状态']) || '已发货',
        shippedAt: cellText(row['发货时间']) || cellText(row['订单发货时间']) || null,
        orderAmount,
        lastRemark: remark.split(/\s{2,}/).filter(Boolean).pop() || remark,
      });
    }
    notes.push(`从「${reconSheetName}」识别到 ${carryRows.length} 笔未结清订单`);
  } else {
    notes.push('工作簿里没有「发货v收款」表，未导入遗留订单');
  }

  const carryOverAmount = round2(carryRows.reduce((acc, row) => acc + row.orderAmount, 0));

  await prisma.$transaction(async (tx) => {
    for (const row of carryRows) {
      await tx.carryOverOrder.upsert({
        where: { channel_orderNo: { channel, orderNo: row.orderNo } },
        update: {
          lastPeriod: originPeriod,
          orderStatus: row.orderStatus,
          shippedAt: row.shippedAt,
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
          orderCreatedAt: null,
          shippedAt: row.shippedAt,
          completedAt: null,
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

  return {
    period: batch.period,
    originPeriod,
    openingReceivable,
    openingCashBalance,
    carryOverCount: carryRows.length,
    carryOverAmount,
    sheets: workbook.SheetNames,
    notes,
  };
}
