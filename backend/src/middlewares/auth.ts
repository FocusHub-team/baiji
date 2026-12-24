import { Context, Next } from 'koa';
import { env } from '../config/env';

export interface AuthUser {
  id: number;
  username: string;
  realName: string;
  role: string;
  department?: string;
}

function decodeHeaderVal(val: string | string[] | undefined, fallback: string): string {
  const raw = Array.isArray(val) ? val[0] : val;
  if (!raw) return fallback;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * 舒氧总控网关鉴权与操作人透传中间件：
 * - 若配置了 WORKBENCH_TOKEN，则校验请求头 X-Workbench-Token
 * - 自动读取总控透传的 X-Shuyang-User / X-Shuyang-Display-Name / X-Shuyang-Department / X-Shuyang-Role
 */
export async function authMiddleware(ctx: Context, next: Next) {
  if (env.workbenchToken) {
    const incoming = String(ctx.headers['x-workbench-token'] || '').trim();
    if (incoming !== env.workbenchToken) {
      ctx.status = 401;
      ctx.body = { code: 401, error: '无效的内部网关凭证（X-Workbench-Token）', message: '无效的内部网关凭证' };
      return;
    }
  }

  ctx.state.user = {
    id: 1,
    username: decodeHeaderVal(ctx.headers['x-shuyang-user'], 'finance'),
    realName: decodeHeaderVal(ctx.headers['x-shuyang-display-name'], '财务专员'),
    role: decodeHeaderVal(ctx.headers['x-shuyang-role'], 'admin'),
    department: decodeHeaderVal(ctx.headers['x-shuyang-department'], '财务部'),
  } as AuthUser;

  await next();
}
