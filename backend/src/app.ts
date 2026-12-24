import fs from 'fs';
import path from 'path';
import Koa from 'koa';
import cors from '@koa/cors';
import bodyParser from 'koa-bodyparser';
import Router from '@koa/router';
import { env } from './config/env';
import authRouter from './routes/auth';
import dashboardRouter from './routes/dashboard';
import recordsRouter from './routes/records';
import suppliersRouter from './routes/suppliers';
import remindersRouter from './routes/reminders';
import syncLogsRouter from './routes/syncLogs';
import settingsRouter from './routes/settings';

const app = new Koa();

app.use(cors());

// 允许舒氧任务总控同源 iframe 嵌入
app.use(async (ctx, next) => {
  ctx.set('X-Frame-Options', 'SAMEORIGIN');
  await next();
});

// 全局异常兜底（透传飞书等下游 API 的具体中文错误原因）
app.use(async (ctx, next) => {
  try {
    await next();
  } catch (err: any) {
    const feishuMsg = err?.response?.data?.msg;
    console.error('[API Error]', feishuMsg || err.message || err);
    ctx.status = err.status || err?.response?.status || 500;
    ctx.body = {
      code: ctx.status,
      error: feishuMsg || err.message || '服务器内部错误',
      message: feishuMsg || err.message || '服务器内部错误',
    };
  }
});

app.use(bodyParser({ jsonLimit: '10mb' }));

const healthRouter = new Router();
healthRouter.get('/api/health', (ctx) => {
  ctx.body = {
    ok: true,
    code: 200,
    service: 'shuyang-purchase-invoice',
    message: 'ok',
    timestamp: new Date().toISOString(),
  };
});

app.use(healthRouter.routes()).use(healthRouter.allowedMethods());
app.use(authRouter.routes()).use(authRouter.allowedMethods());
app.use(dashboardRouter.routes()).use(dashboardRouter.allowedMethods());
app.use(recordsRouter.routes()).use(recordsRouter.allowedMethods());
app.use(suppliersRouter.routes()).use(suppliersRouter.allowedMethods());
app.use(remindersRouter.routes()).use(remindersRouter.allowedMethods());
app.use(syncLogsRouter.routes()).use(syncLogsRouter.allowedMethods());
app.use(settingsRouter.routes()).use(settingsRouter.allowedMethods());

// 单端口静态托管前端构建产物（方案 B：支持总控反代嵌入与独立直接访问）
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.json': 'application/json; charset=utf-8',
};

app.use(async (ctx) => {
  if (ctx.path.startsWith('/api/')) return;
  const distDir = env.frontendDistDir;
  if (!fs.existsSync(distDir)) return;

  const reqPath = ctx.path === '/' ? '/index.html' : ctx.path;
  const safePath = path.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, '');
  let targetFile = path.join(distDir, safePath);

  if (!targetFile.startsWith(distDir) || !fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
    targetFile = path.join(distDir, 'index.html');
  }

  if (fs.existsSync(targetFile)) {
    const ext = path.extname(targetFile).toLowerCase();
    ctx.type = MIME_TYPES[ext] || 'application/octet-stream';
    ctx.body = fs.createReadStream(targetFile);
  }
});

export default app;
