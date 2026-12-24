import Router from '@koa/router';
import { prisma } from '../lib/prisma';
import { authMiddleware } from '../middlewares/auth';
import { getSchedulerStatus } from '../jobs/scheduler';

const router = new Router({ prefix: '/api/dashboard' });
router.use(authMiddleware);

router.get('/overview', async (ctx) => {
  const [
    totalApproved,
    invoicedCount,
    pendingInvoiceCount,
    mismatchCount,
    paymentAgg,
    invoiceAgg,
    recentReminders,
    recentSyncLogs,
    pendingByInitiator,
  ] = await Promise.all([
    prisma.purchaseInvoiceRecord.count({ where: { applyStatus: '已通过' } }),
    prisma.purchaseInvoiceRecord.count({ where: { applyStatus: '已通过', invoiceStatus: '已开票' } }),
    prisma.purchaseInvoiceRecord.count({
      where: { applyStatus: '已通过', invoiceStatus: { not: '已开票' }, remindStopped: false },
    }),
    prisma.purchaseInvoiceRecord.count({ where: { sellerMatchStatus: 'MISMATCH' } }),
    prisma.purchaseInvoiceRecord.aggregate({
      where: { applyStatus: '已通过' },
      _sum: { paymentAmount: true },
    }),
    prisma.purchaseInvoiceRecord.aggregate({
      where: { applyStatus: '已通过', invoiceStatus: '已开票' },
      _sum: { totalAmount: true, taxAmount: true, amountExclTax: true },
    }),
    prisma.reminderLog.findMany({ orderBy: { sentAt: 'desc' }, take: 8 }),
    prisma.syncTaskLog.findMany({ orderBy: { startedAt: 'desc' }, take: 6 }),
    prisma.purchaseInvoiceRecord.groupBy({
      by: ['initiatorName'],
      where: { applyStatus: '已通过', invoiceStatus: { not: '已开票' }, remindStopped: false },
      _count: { id: true },
      _sum: { paymentAmount: true },
    }),
  ]);

  ctx.body = {
    code: 200,
    data: {
      stats: {
        totalApproved,
        invoicedCount,
        pendingInvoiceCount,
        mismatchCount,
        totalPaymentAmount: Number(paymentAgg._sum.paymentAmount || 0),
        totalInvoicedAmount: Number(invoiceAgg._sum.totalAmount || 0),
        totalTaxAmount: Number(invoiceAgg._sum.taxAmount || 0),
      },
      scheduler: getSchedulerStatus(),
      pendingByInitiator: pendingByInitiator.map((item) => ({
        initiatorName: item.initiatorName || '未填写',
        count: item._count.id,
        amount: Number(item._sum.paymentAmount || 0),
      })),
      recentReminders,
      recentSyncLogs,
    },
  };
});

export default router;
