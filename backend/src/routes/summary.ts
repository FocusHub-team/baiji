import Router from '@koa/router';
import { prisma } from '../lib/prisma';
import { exportBatchWorkbook } from '../services/excelExporter';

export const summaryRouter = new Router({ prefix: '/api/summary' });

// 获取指定账期的月度汇总表（含资金透视 & 发货v收款透视）
summaryRouter.get('/:batchId', async (ctx) => {
  const { batchId } = ctx.params;
  const batch = await prisma.accountingBatch.findUnique({
    where: { id: batchId },
    include: { monthlySummary: true },
  });

  if (!batch) {
    ctx.status = 404;
    ctx.body = { code: 404, message: '账期不存在' };
    return;
  }

  ctx.body = {
    code: 200,
    data: {
      batch: {
        id: batch.id,
        channel: batch.channel,
        period: batch.period,
        title: batch.title,
        status: batch.status,
        reconciledAt: batch.reconciledAt,
      },
      summary: batch.monthlySummary,
    },
  };
});

// 更新汇总表期初余额调账（期初应收账款余额 / 资金账户期初余额）
summaryRouter.patch('/:batchId/adjust', async (ctx) => {
  const { batchId } = ctx.params;
  const { openingReceivable, openingCashBalance } = ctx.request.body as {
    openingReceivable?: number | null;
    openingCashBalance?: number | null;
  };

  const batch = await prisma.accountingBatch.findUnique({ where: { id: batchId } });
  if (batch?.status === 'ARCHIVED') {
    ctx.status = 400;
    ctx.body = { code: 400, message: '已归档锁定的账期禁止修改期初余额，请先解锁' };
    return;
  }

  const updated = await prisma.monthlySummary.update({
    where: { batchId },
    data: {
      ...(openingReceivable !== undefined ? { openingReceivable } : {}),
      ...(openingCashBalance !== undefined ? { openingCashBalance } : {}),
      // 人工填过就以人工为准，下次重新勾稽不会被上月继承覆盖
      ...(openingReceivable !== undefined || openingCashBalance !== undefined
        ? { openingSource: 'MANUAL' }
        : {}),
    },
  });

  ctx.body = { code: 200, data: updated, message: '期初余额调账已保存，导出 Excel 将自动应用' };
});

// 导出符合 SOP 规范的多 Sheet Excel 核算工作簿
summaryRouter.get('/:batchId/export', async (ctx) => {
  const { batchId } = ctx.params;
  const { buffer, fileName } = await exportBatchWorkbook(batchId);
  ctx.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  ctx.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  ctx.body = buffer;
});
