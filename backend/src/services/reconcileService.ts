/**
 * 三单勾稽的统一落库服务。
 *
 * 之前 `routes/batches.ts` 与 `services/rpaFetcherService.ts` 各写了一份同样的逻辑，
 * 这里收口成一份，顺带实现「上月结转 / 期初余额继承」：
 *
 * 1. 期初应收账款 = 上月汇总的「调整后期末应收账款」；
 * 2. 期初资金账户余额 = 上月汇总的「资金账户期末余额」（快手流水不带余额列时必须靠它）；
 * 3. 人工在汇总页手填过（openingSource = MANUAL）则永远以手填为准；
 * 4. 本月算完后把期末资金 / 调整后应收写回自己的汇总行，供下个月继承。
 */
import { ChannelCode } from '../types/sop';
import { prisma } from '../lib/prisma';
import { getChannelRule } from './ruleService';
import { round2 } from './fileParser';
import { runReconciliationEngine } from './reconciliationEngine';

export interface ReconcileOutcome {
  totalItems: number;
  confirmedRevenue: number;
  totalDiffAmount: number;
  grossReceipt: number;
  totalExpense: number;
  adjustedReceivable: number;
  openingReceivable: number;
  openingCashBalance: number;
  closingCashBalance: number;
  carryOverInCount: number;
  openingSource: string;
  /** 疑似结算明细缺佣金行的订单（差异 3 类） */
  itemsMissingFees: Array<{ orderNo: string; receipt: number; rawDiff: number }>;
  /** 自检：期末资金应等于资金流水最后一笔的余额 */
  cashCheck: { closing: number; lastBalance: number | null; ok: boolean };
}

/** 从资金流水原始行里取「余额」类字段。 */
function pickBalance(raw: Record<string, any> | null | undefined): number | null {
  if (!raw || typeof raw !== 'object') return null;
  for (const [key, value] of Object.entries(raw)) {
    if (!/余额/.test(key)) continue;
    if (value === '' || value === null || value === undefined) continue;
    const num = Number(String(value).replace(/[￥¥,\s元]/g, ''));
    if (Number.isFinite(num)) return round2(num);
  }
  return null;
}

/**
 * 期初资金余额 = 最早一笔流水的「余额」− 该笔收入 + 该笔支出。
 * 三个平台人工版都是这么算出来的（有赞 60,399.67 / 快手 20,182.33 / 小红书 12,624.13）。
 */
function deriveOpeningCash(
  funds: Array<{ bookedAt?: string | null; incomeAmount: number; expenseAmount: number; rawData: any }>
): number | null {
  const withBalance = funds
    .map((f) => ({ fund: f, balance: pickBalance(f.rawData) }))
    .filter((item): item is { fund: (typeof item)['fund']; balance: number } => item.balance !== null);
  if (!withBalance.length) return null;
  withBalance.sort((a, b) => String(a.fund.bookedAt || '').localeCompare(String(b.fund.bookedAt || '')));
  const first = withBalance[0];
  return round2(first.balance - first.fund.incomeAmount + first.fund.expenseAmount);
}

/** 上一个核算月份：2026-11 → 2026-10（跨年 2026-01 → 2025-12）。 */
export function previousPeriod(period: string): string {
  const [y, m] = period.split('-').map(Number);
  if (!y || !m) return period;
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

export async function reconcileBatch(batchId: string): Promise<ReconcileOutcome> {
  const batch = await prisma.accountingBatch.findUnique({
    where: { id: batchId },
    include: { orders: true, funds: true, settlements: true, monthlySummary: true },
  });
  if (!batch) throw new Error('账期不存在');
  if (batch.orders.length === 0 || batch.funds.length === 0) {
    throw new Error('需先采集到订单明细与资金明细才能执行勾稽');
  }

  const channel = batch.channel as ChannelCode;
  const rule = await getChannelRule(channel);

  // 该渠道早于当前账期的遗留订单池：包含 OPEN 以及「被本账期自身闭环/清理过」的历史结转单，
  // 确保同一账期重复抓数/重复勾稽时完全幂等，不会丢失上月人工表导入的「上月备注」分组。
  const openCarryOvers = await prisma.carryOverOrder.findMany({
    where: {
      channel,
      originPeriod: { lt: batch.period },
      OR: [{ poolStatus: 'OPEN' }, { resolvedPeriod: batch.period }],
    },
  });

  // 从历史账期（如 10 月）的 OrderRecord 表中回填「本月有回款/结算、但不在本月订单导出里」的跨月订单，
  // 确保发货v收款中上月跨月单的订单状态、发货时间、完成时间、实付金额与人工表 100% 一致（不再空白或写死“已发货”）。
  const currentOrderNos = new Set(batch.orders.map((o) => o.orderNo));
  const missingOrderNoSet = new Set<string>();
  for (const f of batch.funds) {
    if (f.orderNo && !currentOrderNos.has(f.orderNo)) missingOrderNoSet.add(f.orderNo);
  }
  for (const s of batch.settlements) {
    if (s.orderNo && !currentOrderNos.has(s.orderNo)) missingOrderNoSet.add(s.orderNo);
  }
  const historicalOrders =
    missingOrderNoSet.size > 0
      ? await prisma.orderRecord.findMany({
          where: {
            orderNo: { in: Array.from(missingOrderNoSet) },
            batch: { channel, period: { lt: batch.period } },
          },
          orderBy: { createdAt: 'desc' },
        })
      : [];
  const seenHist = new Set<string>();
  const dedupHistoricalOrders = historicalOrders.filter((o) => {
    if (seenHist.has(o.orderNo)) return false;
    seenHist.add(o.orderNo);
    return true;
  });

  const combinedOrders = [...batch.orders, ...dedupHistoricalOrders];

  const result = runReconciliationEngine({
    channel,
    period: batch.period,
    rule,
    orders: combinedOrders.map((o) => ({
      orderNo: o.orderNo,
      orderStatus: o.orderStatus,
      orderCreatedAt: o.orderCreatedAt ?? undefined,
      shippedAt: o.shippedAt ?? undefined,
      completedAt: o.completedAt ?? undefined,
      paidAmount: Number(o.paidAmount),
      rawData: (o.rawData as any) || {},
    })),
    funds: batch.funds.map((f) => ({
      orderNo: f.orderNo ?? undefined,
      fundType: f.fundType,
      description: f.description ?? undefined,
      normalizedCategory: f.normalizedCategory,
      incomeAmount: Number(f.incomeAmount),
      expenseAmount: Number(f.expenseAmount),
      netAmount: Number(f.netAmount),
      bookedAt: f.bookedAt ?? undefined,
      rawData: (f.rawData as any) || {},
    })),
    settlements: batch.settlements.map((s) => ({
      orderNo: s.orderNo,
      platformFee: Number(s.platformFee),
      influencerFee: Number(s.influencerFee),
      refundAmount: Number(s.refundAmount),
      settlementAmount: Number(s.settlementAmount),
      settledAt: s.settledAt ?? undefined,
      rawData: (s.rawData as any) || {},
    })),
    carryOverOrders: openCarryOvers.map((co) => ({
      originPeriod: co.originPeriod,
      orderNo: co.orderNo,
      orderStatus: co.orderStatus,
      orderCreatedAt: co.orderCreatedAt,
      shippedAt: co.shippedAt,
      completedAt: co.completedAt,
      orderAmount: Number(co.orderAmount),
      lastRemark: co.lastRemark,
    })),
  });

  // ---------- 期初余额继承 ----------
  // 期初应收优先级：人工手填(MANUAL) / 上月结转导入(CARRY_IMPORT) > 上月汇总继承(PREV_SUMMARY) > 0
  // 期初资金优先级：人工手填(MANUAL) / 上月结转导入(CARRY_IMPORT) > 本月资金流水首笔余额反推(FUND_BALANCE) > 上月汇总继承(PREV_SUMMARY) > 0
  // 说明：当本月资金账单自带余额列（有赞/快手/小红书均自带）时，用首笔余额反推期初资金是平台账单的权威真值，
  //       避免因上月测试批次或历史脏数据把期末余额错误继承为本月期初。
  const existing = batch.monthlySummary;
  const manualReceivable =
    existing?.openingReceivable !== null && existing?.openingReceivable !== undefined
      ? Number(existing.openingReceivable)
      : null;
  const manualCash =
    existing?.openingCashBalance !== null && existing?.openingCashBalance !== undefined
      ? Number(existing.openingCashBalance)
      : null;
  const pinned = existing?.openingSource === 'MANUAL' || existing?.openingSource === 'CARRY_IMPORT';

  const prevPeriod = previousPeriod(batch.period);
  const prevBatch = await prisma.accountingBatch.findUnique({
    where: { channel_period: { channel, period: prevPeriod } },
    include: { monthlySummary: true },
  });
  const prevSummary = prevBatch?.monthlySummary;

  const derivedCash = deriveOpeningCash(
    batch.funds.map((f) => ({
      bookedAt: f.bookedAt,
      incomeAmount: Number(f.incomeAmount),
      expenseAmount: Number(f.expenseAmount),
      rawData: f.rawData as any,
    }))
  );

  let openingSource = existing?.openingSource || '';
  let openingReceivable: number;
  let openingCashBalance: number;

  if (pinned) {
    openingReceivable = manualReceivable ?? 0;
    openingCashBalance = manualCash ?? derivedCash ?? 0;
  } else {
    openingReceivable = prevSummary ? Number(prevSummary.adjustedReceivable) : manualReceivable ?? 0;
    if (derivedCash !== null) {
      openingCashBalance = derivedCash;
      openingSource = prevSummary ? 'PREV_SUMMARY' : 'FUND_BALANCE';
    } else if (prevSummary?.closingCashBalance !== null && prevSummary?.closingCashBalance !== undefined) {
      openingCashBalance = Number(prevSummary.closingCashBalance);
      openingSource = 'PREV_SUMMARY';
    } else {
      openingCashBalance = 0;
      openingSource = prevSummary ? 'PREV_SUMMARY' : 'NONE';
    }
  }

  const grossReceipt = round2(result.summary.grossReceipt);
  const totalExpense = round2(result.summary.totalExpense);
  const closingCashBalance = round2(Number(openingCashBalance || 0) + grossReceipt - totalExpense);
  const adjustedReceivable = round2(result.summary.adjustedReceivable);

  // 自检：期末资金必须等于资金流水最后一笔的余额（人工版三个平台都能对上）
  // 取「时间最晚的那笔流水」的余额（不能直接用数组末位，不同渠道排序字段不一样）
  const balanceRows = batch.funds
    .map((f) => ({ bookedAt: String(f.bookedAt || ''), balance: pickBalance(f.rawData as any) }))
    .filter((item): item is { bookedAt: string; balance: number } => item.balance !== null);
  balanceRows.sort((a, b) => a.bookedAt.localeCompare(b.bookedAt));
  const lastBalance = balanceRows.length ? balanceRows[balanceRows.length - 1].balance : null;
  const cashCheck = {
    closing: closingCashBalance,
    lastBalance,
    ok: lastBalance === null ? true : Math.abs(lastBalance - closingCashBalance) <= 0.05,
  };

  const summaryPayload = {
    totalOrderAmount: result.summary.totalOrderAmount,
    confirmedRevenue: result.summary.confirmedRevenue,
    totalMatchedReceipt: result.summary.totalMatchedReceipt,
    totalPlatformFee: result.summary.totalPlatformFee,
    totalInfluencerFee: result.summary.totalInfluencerFee,
    totalRefundAmount: result.summary.totalRefundAmount,
    totalDiffAmount: result.summary.totalDiffAmount,
    shippedUnpaidAmount: result.summary.shippedUnpaidAmount,
    unshippedAmount: result.summary.unshippedAmount,
    closedAmount: result.summary.closedAmount,
    grossReceipt,
    totalExpense,
    adjustedReceivable,
    closingCashBalance,
    openingReceivable,
    openingCashBalance,
    openingSource,
    fundPivotJson: result.summary.fundPivot as any,
    reconPivotJson: result.summary.reconPivot as any,
  };

  await prisma.$transaction(async (tx) => {
    await tx.reconciliationItem.deleteMany({ where: { batchId } });

    if (result.items.length > 0) {
      await tx.reconciliationItem.createMany({
        data: result.items.map((item) => ({
          batchId,
          channel,
          sourcePeriod: item.sourcePeriod,
          prevRemark: item.prevRemark,
          orderNo: item.orderNo,
          orderStatus: item.orderStatus,
          orderCreatedAt: item.orderCreatedAt,
          shippedAt: item.shippedAt,
          completedAt: item.completedAt,
          orderAmount: item.orderAmount,
          matchedReceipt: item.matchedReceipt,
          rawDiff: item.rawDiff,
          platformFee: item.platformFee,
          influencerFee: item.influencerFee,
          refundAmount: item.refundAmount,
          feeDiff: item.feeDiff,
          statusCategory: item.statusCategory,
          remark: item.remark,
          isCarryOver: item.isCarryOver,
        })),
      });
    }

    await tx.monthlySummary.upsert({
      where: { batchId },
      update: summaryPayload,
      create: {
        batchId,
        channel,
        period: batch.period,
        ...summaryPayload,
      },
    });

    // 跨月遗留池：已闭环 / 按规则清理 / 新增结转
    if (result.resolvedCarryOverOrderNos.length > 0) {
      await tx.carryOverOrder.updateMany({
        where: { channel, orderNo: { in: result.resolvedCarryOverOrderNos } },
        data: { poolStatus: 'RESOLVED', resolvedPeriod: batch.period, lastPeriod: batch.period },
      });
    }
    if (result.removedCarryOverOrderNos.length > 0) {
      await tx.carryOverOrder.updateMany({
        where: { channel, orderNo: { in: result.removedCarryOverOrderNos } },
        data: { poolStatus: 'REMOVED', resolvedPeriod: batch.period, lastPeriod: batch.period },
      });
    }
    for (const up of result.nextCarryOverUpserts) {
      // 对于早于本期的旧结转单（如 9月单在 10月收款不一致），保留其原始「上月备注」不覆写，
      // 防止重复勾稽本期时把「上月备注」污染成「10月收款不一致」。
      const isFromEarlierPeriod = up.originPeriod < batch.period;
      await tx.carryOverOrder.upsert({
        where: { channel_orderNo: { channel, orderNo: up.orderNo } },
        update: {
          lastPeriod: batch.period,
          orderStatus: up.orderStatus,
          shippedAt: up.shippedAt,
          completedAt: up.completedAt,
          ...(isFromEarlierPeriod ? {} : { lastRemark: up.lastRemark }),
          poolStatus: 'OPEN',
        },
        create: {
          channel,
          originPeriod: up.originPeriod,
          lastPeriod: batch.period,
          orderNo: up.orderNo,
          orderStatus: up.orderStatus,
          orderCreatedAt: up.orderCreatedAt,
          shippedAt: up.shippedAt,
          completedAt: up.completedAt,
          orderAmount: up.orderAmount,
          lastRemark: up.lastRemark,
          poolStatus: 'OPEN',
        },
      });
    }

    await tx.accountingBatch.update({
      where: { id: batchId },
      data: {
        status: 'RECONCILED',
        carryOverInCount: openCarryOvers.length,
        reconciledAt: new Date(),
      },
    });
  }, { maxWait: 15_000, timeout: 60_000 });

  return {
    totalItems: result.items.length,
    confirmedRevenue: result.summary.confirmedRevenue,
    totalDiffAmount: result.summary.totalDiffAmount,
    grossReceipt,
    totalExpense,
    adjustedReceivable,
    openingReceivable: Number(openingReceivable || 0),
    openingCashBalance: Number(openingCashBalance || 0),
    closingCashBalance,
    carryOverInCount: openCarryOvers.length,
    openingSource,
    itemsMissingFees: result.itemsMissingFees,
    cashCheck,
  };
}
