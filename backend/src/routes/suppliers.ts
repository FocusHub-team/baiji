import Router from '@koa/router';
import { prisma } from '../lib/prisma';
import { authMiddleware } from '../middlewares/auth';

const router = new Router({ prefix: '/api/suppliers' });
router.use(authMiddleware);

router.get('/', async (ctx) => {
  const keyword = String(ctx.query.keyword || '').trim();
  const where = keyword ? { name: { contains: keyword, mode: 'insensitive' as const } } : {};
  const items = await prisma.supplierOption.findMany({
    where,
    orderBy: { createdAt: 'desc' },
  });
  ctx.body = { code: 200, data: items };
});

router.post('/', async (ctx) => {
  const { name, color, remark } = (ctx.request.body || {}) as any;
  const trimmed = String(name || '').trim();
  if (!trimmed) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '供应商名称不能为空' };
    return;
  }
  const item = await prisma.supplierOption.upsert({
    where: { name: trimmed },
    update: { color: color || '#409EFF', remark: remark || null },
    create: { name: trimmed, color: color || '#409EFF', remark: remark || null },
  });
  ctx.body = { code: 200, message: '保存成功', data: item };
});

router.put('/:id', async (ctx) => {
  const id = Number(ctx.params.id);
  const { name, color, remark } = (ctx.request.body || {}) as any;
  const item = await prisma.supplierOption.update({
    where: { id },
    data: {
      ...(name ? { name: String(name).trim() } : {}),
      ...(color ? { color } : {}),
      ...(remark !== undefined ? { remark } : {}),
    },
  });
  ctx.body = { code: 200, message: '更新成功', data: item };
});

router.delete('/:id', async (ctx) => {
  const id = Number(ctx.params.id);
  await prisma.supplierOption.delete({ where: { id } });
  ctx.body = { code: 200, message: '删除成功' };
});

export default router;
