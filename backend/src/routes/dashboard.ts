import Router from '@koa/router';
import { prisma } from '../lib/prisma';

export const dashboardRouter = new Router({ prefix: '/api/dashboard' });

dashboardRouter.get('/overview', async (ctx) => {
  const period = (ctx.query.period as string) || '';

  const batches = await prisma.accountingBatch.findMany({
    where: period ? { period } : undefined,
    include: { monthlySummary: true },
    orderBy: [{ period: 'desc' }, { channel: 'asc' }],
  });

  const openCarryOvers = await prisma.carryOverOrder.findMany({
    where: { poolStatus: 'OPEN' },
  });

  let totalOrderAmount = 0;
  let confirmedRevenue = 0;
  let totalMatchedReceipt = 0;
  let totalFees = 0;
  let totalDiffAmount = 0;
  let shippedUnpaidAmount = 0;

  for (const b of batches) {
    if (!b.monthlySummary) continue;
    totalOrderAmount += Number(b.monthlySummary.totalOrderAmount);
    confirmedRevenue += Number(b.monthlySummary.confirmedRevenue);
    totalMatchedReceipt += Number(b.monthlySummary.totalMatchedReceipt);
    totalFees +=
      Number(b.monthlySummary.totalPlatformFee) +
      Number(b.monthlySummary.totalInfluencerFee);
    totalDiffAmount += Number(b.monthlySummary.totalDiffAmount);
    shippedUnpaidAmount += Number(b.monthlySummary.shippedUnpaidAmount);
  }

  const mismatchCount = await prisma.reconciliationItem.count({
    where: {
      statusCategory: 'MISMATCH',
      ...(period ? { batch: { period } } : {}),
    },
  });

  const periods = await prisma.accountingBatch.findMany({
    select: { period: true },
    distinct: ['period'],
    orderBy: { period: 'desc' },
  });

  ctx.body = {
    code: 200,
    data: {
      periods: periods.map((p: any) => p.period),
      kpi: {
        totalOrderAmount: Number(totalOrderAmount.toFixed(2)),
        confirmedRevenue: Number(confirmedRevenue.toFixed(2)),
        totalMatchedReceipt: Number(totalMatchedReceipt.toFixed(2)),
        totalFees: Number(totalFees.toFixed(2)),
        totalDiffAmount: Number(totalDiffAmount.toFixed(2)),
        shippedUnpaidAmount: Number(shippedUnpaidAmount.toFixed(2)),
        mismatchCount,
        openCarryOverCount: openCarryOvers.length,
        openCarryOverAmount: Number(
          openCarryOvers.reduce((acc: number, i: any) => acc + Number(i.orderAmount), 0).toFixed(2)
        ),
      },
      batches: batches.map((b: any) => ({
        id: b.id,
        channel: b.channel,
        period: b.period,
        title: b.title,
        status: b.status,
        orderCount: b.orderCount,
        fundCount: b.fundCount,
        settlementCount: b.settlementCount,
        carryOverInCount: b.carryOverInCount,
        reconciledAt: b.reconciledAt,
        summary: b.monthlySummary
          ? {
              confirmedRevenue: Number(b.monthlySummary.confirmedRevenue),
              totalMatchedReceipt: Number(b.monthlySummary.totalMatchedReceipt),
              totalPlatformFee: Number(b.monthlySummary.totalPlatformFee),
              totalInfluencerFee: Number(b.monthlySummary.totalInfluencerFee),
              totalDiffAmount: Number(b.monthlySummary.totalDiffAmount),
              shippedUnpaidAmount: Number(b.monthlySummary.shippedUnpaidAmount),
              unshippedAmount: Number(b.monthlySummary.unshippedAmount),
            }
          : null,
      })),
    },
  };
});
