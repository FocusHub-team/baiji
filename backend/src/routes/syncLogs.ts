import Router from '@koa/router';
import { prisma } from '../lib/prisma';
import { authMiddleware } from '../middlewares/auth';
import { runSopSyncTask } from '../services/sync.service';

const router = new Router({ prefix: '/api/sync' });
router.use(authMiddleware);

router.get('/logs', async (ctx) => {
  const page = Math.max(1, Number(ctx.query.page || 1));
  const pageSize = Math.min(100, Math.max(1, Number(ctx.query.pageSize || 20)));

  const [total, items] = await Promise.all([
    prisma.syncTaskLog.count(),
    prisma.syncTaskLog.findMany({
      orderBy: { startedAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  ctx.body = { code: 200, data: { total, page, pageSize, items } };
});

router.post('/run', async (ctx) => {
  const { taskScope } = (ctx.request.body || {}) as { taskScope?: 'ALL' | 'SYNC_ONLY' | 'SYNC_AND_WRITEBACK' | 'REMIND_ONLY' };
  const log = await runSopSyncTask('MANUAL', taskScope || 'ALL');
  ctx.body = { code: 200, message: log.summary || '同步任务已完成', data: log };
});

export default router;
