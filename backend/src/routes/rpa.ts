import Router from '@koa/router';
import { prisma } from '../lib/prisma';
import { ChannelCode } from '../types/sop';
import { testImapConnection } from '../services/imapOtpService';
import {
  cancelRpaFetchTask,
  createTaskMjpegStream,
  debugRpaTaskSlider,
  fetchAndFillOtpForTask,
  getTaskProgress,
  getTaskScreenshot,
  interactWithTaskPage,
  navigateTaskToPreset,
  reconcileBatchById,
  resumeRpaFetchTask,
  solveRpaTaskSlider,
  startRpaFetchTask,
} from '../services/rpaFetcherService';

export const rpaRouter = new Router({ prefix: '/api/rpa' });

// 获取 QQ 邮箱收码配置
rpaRouter.get('/email-config', async (ctx) => {
  const cfg = await prisma.emailOtpConfig.findUnique({ where: { id: 'default' } });
  ctx.body = { code: 200, data: cfg };
});

// 保存 QQ 邮箱收码配置
rpaRouter.put('/email-config', async (ctx) => {
  const body = ctx.request.body as {
    imapHost?: string;
    imapPort?: number;
    email: string;
    authCode: string;
    subjectHints?: string;
  };

  if (!body.email || !body.authCode) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '邮箱地址与授权码不能为空' };
    return;
  }

  const saved = await prisma.emailOtpConfig.upsert({
    where: { id: 'default' },
    update: {
      imapHost: body.imapHost || 'imap.qq.com',
      imapPort: Number(body.imapPort) || 993,
      email: body.email.trim(),
      authCode: body.authCode.trim(),
      subjectHints: body.subjectHints || '验证码,短信,转发,有赞,快手,小红书',
    },
    create: {
      id: 'default',
      imapHost: body.imapHost || 'imap.qq.com',
      imapPort: Number(body.imapPort) || 993,
      email: body.email.trim(),
      authCode: body.authCode.trim(),
      subjectHints: body.subjectHints || '验证码,短信,转发,有赞,快手,小红书',
    },
  });

  ctx.body = { code: 200, data: saved, message: 'QQ 邮箱配置已保存' };
});

// 测试 QQ 邮箱 IMAP 连通性并拉取最近转发短信预览
rpaRouter.post('/email-config/test', async (ctx) => {
  const body = (ctx.request.body || {}) as {
    imapHost?: string;
    imapPort?: number;
    email?: string;
    authCode?: string;
  };

  const dbCfg = await prisma.emailOtpConfig.findUnique({ where: { id: 'default' } });
  const email = body.email || dbCfg?.email;
  const authCode = body.authCode || dbCfg?.authCode;
  const imapHost = body.imapHost || dbCfg?.imapHost || 'imap.qq.com';
  const imapPort = Number(body.imapPort || dbCfg?.imapPort || 993);

  if (!email || !authCode) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '请先填写 QQ 邮箱地址与授权码' };
    return;
  }

  const result = await testImapConnection({ imapHost, imapPort, email, authCode });

  if (dbCfg) {
    await prisma.emailOtpConfig.update({
      where: { id: 'default' },
      data: { lastTestedAt: new Date(), lastTestOk: true },
    });
  }

  ctx.body = {
    code: 200,
    data: result,
    message: `QQ 邮箱连接成功，收件箱共 ${result.totalMessages} 封邮件`,
  };
});

// 获取三渠道店铺账号配置
rpaRouter.get('/accounts', async (ctx) => {
  const list = await prisma.platformAccount.findMany({
    orderBy: { channel: 'asc' },
  });
  ctx.body = { code: 200, data: list };
});

// 保存或更新单个渠道店铺账号配置
rpaRouter.put('/accounts/:channel', async (ctx) => {
  const channel = ctx.params.channel.toUpperCase() as ChannelCode;
  const body = ctx.request.body as {
    shopName: string;
    phone: string;
    loginType?: string;
    loginUrl: string;
    enabled?: boolean;
  };

  const saved = await prisma.platformAccount.upsert({
    where: { channel },
    update: {
      shopName: body.shopName,
      phone: body.phone,
      loginType: body.loginType || 'SMS_CODE',
      loginUrl: body.loginUrl,
      enabled: body.enabled ?? true,
    },
    create: {
      channel,
      shopName: body.shopName,
      phone: body.phone,
      loginType: body.loginType || 'SMS_CODE',
      loginUrl: body.loginUrl,
      enabled: body.enabled ?? true,
    },
  });

  ctx.body = { code: 200, data: saved, message: '平台账号配置已保存' };
});

// 触发一键自动抓数任务
rpaRouter.post('/fetch', async (ctx) => {
  const { channel, period } = ctx.request.body as { channel: ChannelCode; period: string };
  if (!channel || !period) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '请选择电商渠道与核算月份' };
    return;
  }

  const res = await startRpaFetchTask({ channel, period });
  ctx.body = { code: 200, data: res, message: '自动抓数任务已启动，正在打开浏览器并连接 QQ 邮箱收码' };
});

// 查询自动抓数任务列表
rpaRouter.get('/tasks', async (ctx) => {
  const list = await prisma.rpaFetchTask.findMany({
    orderBy: { startedAt: 'desc' },
    take: 30,
  });
  ctx.body = {
    code: 200,
    data: list.map((t: any) => ({
      ...t,
      progress: t.status === 'SUCCESS' ? 100 : getTaskProgress(t.id) ?? (t.status === 'CANCELLED' ? 0 : 15),
    })),
  };
});

// 查询单个抓数任务详情（含实时日志与进度）
rpaRouter.get('/tasks/:id', async (ctx) => {
  const task = await prisma.rpaFetchTask.findUnique({ where: { id: ctx.params.id } });
  if (!task) {
    ctx.status = 404;
    ctx.body = { code: 404, message: '任务不存在' };
    return;
  }
  ctx.body = {
    code: 200,
    data: {
      ...task,
      progress:
        task.status === 'SUCCESS'
          ? 100
          : getTaskProgress(task.id) ?? (task.status === 'CANCELLED' ? 0 : 15),
    },
  };
});

// 停止正在执行的抓数任务
rpaRouter.post('/tasks/:id/cancel', async (ctx) => {
  await cancelRpaFetchTask(ctx.params.id);
  ctx.body = { code: 200, message: '已停止抓数任务' };
});

// 人工确认后继续自动执行后续步骤
rpaRouter.post('/tasks/:id/resume', async (ctx) => {
  await resumeRpaFetchTask(ctx.params.id);
  ctx.body = { code: 200, message: '已通知后台继续自动执行' };
});

// 获取前端可视化实时画面（JPEG）
rpaRouter.get('/tasks/:id/screen', async (ctx) => {
  const snap = await getTaskScreenshot(ctx.params.id);
  if (!snap) {
    ctx.status = 404;
    ctx.body = { code: 404, message: '浏览器画面未启动或已关闭' };
    return;
  }
  ctx.set('Content-Type', 'image/jpeg');
  ctx.set('Cache-Control', 'no-store');
  ctx.set('X-Page-Url', encodeURIComponent(snap.url));
  ctx.body = snap.buffer;
});

// 实时高帧率 CDP Screencast MJPEG 视频流（用于独立弹出窗口丝滑拖动滑块）
rpaRouter.get('/tasks/:id/stream', async (ctx) => {
  const res = await createTaskMjpegStream(ctx.params.id);
  if (!res) {
    ctx.status = 404;
    ctx.body = { code: 404, message: '浏览器会话未启动或已关闭' };
    return;
  }
  ctx.req.on('close', () => {
    res.stop();
  });
  ctx.status = 200;
  ctx.set('Content-Type', 'multipart/x-mixed-replace; boundary=frame');
  ctx.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  ctx.set('Connection', 'keep-alive');
  ctx.body = res.stream;
});

// 前端可视化交互透传（点击 / 拖拽滑块 / 输入 / 滚轮 / 跳转）
rpaRouter.post('/tasks/:id/interact', async (ctx) => {
  const result = await interactWithTaskPage(ctx.params.id, ctx.request.body as any);
  ctx.body = { code: 200, data: result };
});

// 现场诊断滑块（返回元素/取图/各判据分数，图片落盘到 backend/.rpa-debug）
rpaRouter.get('/tasks/:id/slider-debug', async (ctx) => {
  try {
    const data = await debugRpaTaskSlider(ctx.params.id);
    ctx.body = { code: 200, data };
  } catch (error: any) {
    ctx.status = 400;
    ctx.body = { code: 400, message: error?.message || '滑块诊断失败' };
  }
});

// 立即让后台自动过一次滑块（正常流程无需调用，出现异常时可手动触发）
rpaRouter.post('/tasks/:id/solve-slider', async (ctx) => {
  try {
    const result = await solveRpaTaskSlider(ctx.params.id);
    ctx.body = { code: 200, data: result, message: result.note };
  } catch (error: any) {
    ctx.status = 400;
    ctx.body = { code: 400, message: error?.message || '滑块自动求解失败' };
  }
});

// 一键从 QQ 邮箱提取最新验证码并填入当前页面
rpaRouter.post('/tasks/:id/fetch-otp', async (ctx) => {
  const result = await fetchAndFillOtpForTask(ctx.params.id);
  ctx.body = { code: 200, data: result, message: `已提取并填入验证码：${result.code}` };
});

// 快捷跳转至 SOP 预设菜单页（订单页 / 导出记录 / 资金页 / 结算页）
rpaRouter.post('/tasks/:id/navigate', async (ctx) => {
  const { target } = ctx.request.body as { target: 'ORDER' | 'ORDER_EXPORT' | 'FUND' | 'SETTLEMENT' };
  const result = await navigateTaskToPreset(ctx.params.id, target);
  ctx.body = { code: 200, data: result, message: '已切换页面' };
});

// 在可视化控制台中直接触发已入库报表的三单勾稽
rpaRouter.post('/tasks/:id/reconcile-now', async (ctx) => {
  const task = await prisma.rpaFetchTask.findUnique({ where: { id: ctx.params.id } });
  if (!task?.batchId) {
    ctx.status = 404;
    ctx.body = { code: 404, message: '任务未关联核算账期' };
    return;
  }
  const res = await reconcileBatchById(task.batchId);
  ctx.body = {
    code: 200,
    data: res,
    message: `勾稽完成：共 ${res.totalItems} 单，确认收入 ¥${res.confirmedRevenue.toFixed(2)}`,
  };
});

// 批量接口已禁用并发：强制一次仅允许启动单个平台
rpaRouter.post('/fetch-batch', async (ctx) => {
  const { channels, period } = ctx.request.body as { channels: ChannelCode[]; period: string };
  if (!Array.isArray(channels) || channels.length !== 1 || !period) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '系统限定一次只能执行一个平台，请逐个渠道启动抓数' };
    return;
  }
  const r = await startRpaFetchTask({ channel: channels[0], period });
  ctx.body = { code: 200, data: [{ channel: channels[0], ...r }], message: '已启动单渠道自动抓数任务' };
});
