import Router from '@koa/router';
import { authMiddleware } from '../middlewares/auth';
import { getAllSettingsMap, updateSettingsBatch } from '../services/settings.service';
import { testFeishuConnection } from '../services/feishu.service';
import { getSchedulerStatus, reloadScheduler } from '../jobs/scheduler';

const router = new Router({ prefix: '/api/settings' });
router.use(authMiddleware);

router.get('/', async (ctx) => {
  const map = await getAllSettingsMap();
  ctx.body = {
    code: 200,
    data: {
      settings: map,
      scheduler: getSchedulerStatus(),
    },
  };
});

router.put('/', async (ctx) => {
  const body = (ctx.request.body || {}) as Record<string, string>;
  await updateSettingsBatch(body);
  await reloadScheduler();
  ctx.body = {
    code: 200,
    message: '系统配置已保存并立即生效',
    data: { scheduler: getSchedulerStatus() },
  };
});

router.post('/test-feishu', async (ctx) => {
  const res = await testFeishuConnection();
  ctx.body = { code: 200, message: '飞书连接测试完成', data: res };
});

export default router;
