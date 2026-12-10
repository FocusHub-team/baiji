import Koa from 'koa';
import cors from '@koa/cors';
import { koaBody } from 'koa-body';
import { dashboardRouter } from './routes/dashboard';
import { batchesRouter } from './routes/batches';
import { reconciliationRouter } from './routes/reconciliation';
import { summaryRouter } from './routes/summary';
import { rulesRouter } from './routes/rules';
import { rpaRouter } from './routes/rpa';

export function createApp(): Koa {
  const app = new Koa();

  app.use(
    cors({
      exposeHeaders: ['Content-Disposition'],
    })
  );

  // 全局错误处理
  app.use(async (ctx, next) => {
    try {
      await next();
    } catch (err: any) {
      console.error('[API Error]', err);
      ctx.status = err.status || 500;
      ctx.body = {
        code: ctx.status,
        message: err.message || '服务器内部错误',
      };
    }
  });

  app.use(
    koaBody({
      multipart: true,
      formidable: {
        maxFileSize: 50 * 1024 * 1024, // 50MB
        keepExtensions: true,
      },
    })
  );

  app.use(async (ctx, next) => {
    if (ctx.path === '/api/health') {
      ctx.body = { code: 200, status: 'ok', time: new Date().toISOString() };
      return;
    }
    await next();
  });

  app.use(dashboardRouter.routes()).use(dashboardRouter.allowedMethods());
  app.use(batchesRouter.routes()).use(batchesRouter.allowedMethods());
  app.use(reconciliationRouter.routes()).use(reconciliationRouter.allowedMethods());
  app.use(summaryRouter.routes()).use(summaryRouter.allowedMethods());
  app.use(rulesRouter.routes()).use(rulesRouter.allowedMethods());
  app.use(rpaRouter.routes()).use(rpaRouter.allowedMethods());

  return app;
}
