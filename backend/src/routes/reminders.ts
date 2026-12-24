import Router from '@koa/router';
import { prisma } from '../lib/prisma';
import { authMiddleware } from '../middlewares/auth';
import { runBatchReminders, sendSelectedReminders, sendSingleReminder } from '../services/reminder.service';

const router = new Router({ prefix: '/api/reminders' });
router.use(authMiddleware);

// 获取待跟进（未回票）采购付款单列表
router.get('/pending', async (ctx) => {
  const initiatorName = String(ctx.query.initiatorName || '').trim();
  const where: any = {
    applyStatus: '已通过',
    invoiceStatus: { not: '已开票' },
    commentHasInvoice: false,
    remindStopped: false,
  };
  if (initiatorName) {
    where.initiatorName = { contains: initiatorName, mode: 'insensitive' };
  }

  const items = await prisma.purchaseInvoiceRecord.findMany({
    where,
    orderBy: [{ lastRemindedAt: 'asc' }, { completedAt: 'asc' }],
  });
  ctx.body = { code: 200, data: items };
});

// 获取催票历史记录
router.get('/logs', async (ctx) => {
  const page = Math.max(1, Number(ctx.query.page || 1));
  const pageSize = Math.min(100, Math.max(1, Number(ctx.query.pageSize || 20)));
  const keyword = String(ctx.query.keyword || '').trim();
  const where: any = keyword
    ? {
        OR: [
          { applyCode: { contains: keyword, mode: 'insensitive' } },
          { initiatorName: { contains: keyword, mode: 'insensitive' } },
        ],
      }
    : {};

  const [total, items] = await Promise.all([
    prisma.reminderLog.count({ where }),
    prisma.reminderLog.findMany({
      where,
      orderBy: { sentAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);
  ctx.body = { code: 200, data: { total, page, pageSize, items } };
});

// 手动触发单条催票
router.post('/send/:recordId', async (ctx) => {
  const recordId = Number(ctx.params.recordId);
  const log = await sendSingleReminder(recordId);
  ctx.body = { code: 200, message: '催票操作已执行', data: log };
});

// 手动触发多条勾选催票（自动按发起人合并为每人 1 条汇总消息）
router.post('/send-selected', async (ctx) => {
  const { recordIds } = (ctx.request.body || {}) as { recordIds?: number[] };
  if (!Array.isArray(recordIds) || !recordIds.length) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '请选择需要催票的记录' };
    return;
  }
  const result = await sendSelectedReminders(recordIds.map(Number));
  ctx.body = {
    code: 200,
    message: `已按发起人合并发送：共 ${result.groupCount} 位发起人（发出 ${result.messageCount} 条汇总卡片，覆盖 ${result.sentCount} 笔单据）`,
    data: result,
  };
});

// 手动触发批量催票（支持 forceAll 强制忽略 7 天间隔，自动按发起人合并为每人 1 条汇总消息）
router.post('/run-batch', async (ctx) => {
  const { forceAll } = (ctx.request.body || {}) as { forceAll?: boolean };
  const result = await runBatchReminders(Boolean(forceAll));
  ctx.body = {
    code: 200,
    message: `批量合并催票完成：覆盖 ${result.sentCount} 笔单据，向 ${result.groupCount} 位发起人共发送 ${result.messageCount} 条汇总卡片`,
    data: result,
  };
});

export default router;
