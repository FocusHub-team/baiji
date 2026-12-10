import Router from '@koa/router';
import { prisma } from '../lib/prisma';

export const reconciliationRouter = new Router({ prefix: '/api/reconciliation' });

// 查询【发货v收款】明细分页列表
reconciliationRouter.get('/items', async (ctx) => {
  const {
    batchId,
    channel,
    statusCategory,
    orderNo,
    isCarryOver,
    page = '1',
    pageSize = '20',
  } = ctx.query as Record<string, string>;

  const pageNum = Math.max(1, Number(page) || 1);
  const size = Math.min(200, Math.max(1, Number(pageSize) || 20));

  const where: any = {};
  if (batchId) where.batchId = batchId;
  if (channel) where.channel = channel;
  if (statusCategory) where.statusCategory = statusCategory;
  if (orderNo) where.orderNo = { contains: orderNo.trim() };
  if (isCarryOver === 'true') where.isCarryOver = true;
  if (isCarryOver === 'false') where.isCarryOver = false;

  const [total, items] = await Promise.all([
    prisma.reconciliationItem.count({ where }),
    prisma.reconciliationItem.findMany({
      where,
      include: {
        batch: { select: { period: true, title: true } },
      },
      orderBy: [{ statusCategory: 'asc' }, { orderNo: 'asc' }],
      skip: (pageNum - 1) * size,
      take: size,
    }),
  ]);

  ctx.body = {
    code: 200,
    data: {
      total,
      page: pageNum,
      pageSize: size,
      list: items,
    },
  };
});

// 人工复核/修改单条对账状态与备注
reconciliationRouter.patch('/items/:id', async (ctx) => {
  const { id } = ctx.params;
  const { statusCategory, remark, manualNote } = ctx.request.body as {
    statusCategory?: string;
    remark?: string;
    manualNote?: string;
  };

  const updated = await prisma.reconciliationItem.update({
    where: { id },
    data: {
      ...(statusCategory ? { statusCategory } : {}),
      ...(remark ? { remark } : {}),
      manualNote,
      isManualAdjusted: true,
    },
  });

  ctx.body = { code: 200, data: updated, message: '人工复核已保存' };
});

// 查询跨月遗留订单池
reconciliationRouter.get('/carry-over', async (ctx) => {
  const { channel, poolStatus, orderNo, page = '1', pageSize = '20' } = ctx.query as Record<
    string,
    string
  >;

  const pageNum = Math.max(1, Number(page) || 1);
  const size = Math.min(200, Math.max(1, Number(pageSize) || 20));

  const where: any = {};
  if (channel) where.channel = channel;
  if (poolStatus) where.poolStatus = poolStatus;
  if (orderNo) where.orderNo = { contains: orderNo.trim() };

  const [total, list] = await Promise.all([
    prisma.carryOverOrder.count({ where }),
    prisma.carryOverOrder.findMany({
      where,
      orderBy: [{ poolStatus: 'asc' }, { originPeriod: 'desc' }, { orderNo: 'asc' }],
      skip: (pageNum - 1) * size,
      take: size,
    }),
  ]);

  ctx.body = {
    code: 200,
    data: { total, page: pageNum, pageSize: size, list },
  };
});

// 手工调整跨月遗留订单状态（如人工闭环或清理）
reconciliationRouter.patch('/carry-over/:id', async (ctx) => {
  const { id } = ctx.params;
  const { poolStatus, resolvedPeriod, lastRemark } = ctx.request.body as {
    poolStatus?: string;
    resolvedPeriod?: string;
    lastRemark?: string;
  };

  const updated = await prisma.carryOverOrder.update({
    where: { id },
    data: {
      ...(poolStatus ? { poolStatus } : {}),
      ...(resolvedPeriod !== undefined ? { resolvedPeriod } : {}),
      ...(lastRemark ? { lastRemark } : {}),
    },
  });

  ctx.body = { code: 200, data: updated, message: '遗留订单状态已更新' };
});
