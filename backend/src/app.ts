import Koa from 'koa';
import cors from '@koa/cors';
import { koaBody } from 'koa-body';
import fs from 'fs';
import path from 'path';
import { dashboardRouter } from './routes/dashboard';
import { batchesRouter } from './routes/batches';
import { reconciliationRouter } from './routes/reconciliation';
import { summaryRouter } from './routes/summary';
import { rulesRouter } from './routes/rules';
import { rpaRouter } from './routes/rpa';
import { getFrontendDistDir, getServiceName } from './config/runtimePaths';

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function decodeHeaderValue(raw: string | string[] | undefined): string {
  const str = Array.isArray(raw) ? raw[0] : raw;
  if (!str) return '';
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

export function createApp(): Koa {
  const app = new Koa();
  const serviceName = getServiceName();
  const internalToken = (process.env.INTERNAL_TOKEN || process.env.WORKBENCH_TOKEN || '').trim();
  const frontendDistDir = getFrontendDistDir();

  app.use(
    cors({
      exposeHeaders: ['Content-Disposition'],
    })
  );

  // 允许舒氧总控同源 iframe 嵌入（禁止 X-Frame-Options: DENY）
  app.use(async (ctx, next) => {
    ctx.set('X-Frame-Options', 'SAMEORIGIN');
    await next();
  });

  // 全局错误处理（同时兼容 { code, message } 与舒氧规范 { ok: false, code, error }）
  app.use(async (ctx, next) => {
    try {
      await next();
    } catch (err: any) {
      console.error('[API Error]', err?.message || err);
      const status = err.status || 500;
      const msg = err.message || '服务器内部错误';
      ctx.status = status;
      ctx.body = {
        ok: false,
        code: status,
        error: msg,
        message: msg,
      };
    }
  });

  // 舒氧总控健康检查（500ms 内返回，不依赖鉴权）
  app.use(async (ctx, next) => {
    if (ctx.path === '/api/health') {
      ctx.status = 200;
      ctx.body = {
        ok: true,
        service: serviceName,
        code: 200,
        status: 'ok',
        time: new Date().toISOString(),
      };
      return;
    }
    await next();
  });

  // 内部 Token 校验 + 舒氧总控操作人上下文透传
  app.use(async (ctx, next) => {
    if (ctx.path.startsWith('/api/')) {
      if (internalToken) {
        const provided = String(ctx.get('X-Workbench-Token') || '').trim();
        if (provided !== internalToken) {
          ctx.status = 401;
          ctx.body = {
            ok: false,
            code: 'UNAUTHORIZED',
            error: '缺少或无效的内部访问令牌（X-Workbench-Token）',
            message: '缺少或无效的内部访问令牌（X-Workbench-Token）',
          };
          return;
        }
      }

      const operator = {
        user: decodeHeaderValue(ctx.headers['x-shuyang-user']),
        displayName: decodeHeaderValue(ctx.headers['x-shuyang-display-name']),
        department: decodeHeaderValue(ctx.headers['x-shuyang-department']),
        role: decodeHeaderValue(ctx.headers['x-shuyang-role']),
      };
      ctx.state.operator = operator;
    }
    await next();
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

  app.use(dashboardRouter.routes()).use(dashboardRouter.allowedMethods());
  app.use(batchesRouter.routes()).use(batchesRouter.allowedMethods());
  app.use(reconciliationRouter.routes()).use(reconciliationRouter.allowedMethods());
  app.use(summaryRouter.routes()).use(summaryRouter.allowedMethods());
  app.use(rulesRouter.routes()).use(rulesRouter.allowedMethods());
  app.use(rpaRouter.routes()).use(rpaRouter.allowedMethods());

  // 方案 B：后端直接托管前端构建产物（frontend/dist），支持总控反代直挂与防路径穿越
  app.use(async (ctx, next) => {
    if (ctx.path.startsWith('/api/') || (ctx.method !== 'GET' && ctx.method !== 'HEAD')) {
      await next();
      return;
    }
    if (!fs.existsSync(frontendDistDir)) {
      await next();
      return;
    }

    const rawPath = decodeURIComponent(ctx.path || '/').replace(/^\/+/, '');
    const candidate = path.resolve(frontendDistDir, rawPath || 'index.html');
    const safeRoot = frontendDistDir.endsWith(path.sep) ? frontendDistDir : `${frontendDistDir}${path.sep}`;
    const isInside = candidate === frontendDistDir || candidate.startsWith(safeRoot);

    let targetFile = '';
    if (isInside && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      targetFile = candidate;
    } else {
      const indexFile = path.join(frontendDistDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        targetFile = indexFile;
      }
    }

    if (!targetFile) {
      await next();
      return;
    }

    const ext = path.extname(targetFile).toLowerCase();
    ctx.type = MIME_MAP[ext] || 'application/octet-stream';
    if (ext === '.html') {
      ctx.set('Cache-Control', 'no-cache');
    } else if (rawPath.startsWith('assets/')) {
      ctx.set('Cache-Control', 'public, max-age=31536000, immutable');
    }
    ctx.body = fs.createReadStream(targetFile);
  });

  return app;
}
