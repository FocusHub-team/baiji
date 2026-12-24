import Router from '@koa/router';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma';
import { env } from '../config/env';
import { authMiddleware } from '../middlewares/auth';

const router = new Router({ prefix: '/api/auth' });

router.post('/login', async (ctx) => {
  const { username, password } = (ctx.request.body || {}) as { username?: string; password?: string };
  if (!username || !password) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '请输入用户名和密码' };
    return;
  }

  const user = await prisma.user.findUnique({ where: { username } });
  if (!user || user.status !== 1) {
    ctx.status = 401;
    ctx.body = { code: 401, message: '用户名或密码错误' };
    return;
  }

  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) {
    ctx.status = 401;
    ctx.body = { code: 401, message: '用户名或密码错误' };
    return;
  }

  const token = jwt.sign(
    { id: user.id, username: user.username, realName: user.realName, role: user.role },
    env.jwtSecret,
    { expiresIn: '7d' }
  );

  ctx.body = {
    code: 200,
    message: '登录成功',
    data: {
      token,
      user: {
        id: user.id,
        username: user.username,
        realName: user.realName,
        role: user.role,
      },
    },
  };
});

router.get('/me', authMiddleware, async (ctx) => {
  ctx.body = { code: 200, data: ctx.state.user };
});

router.post('/password', authMiddleware, async (ctx) => {
  const { oldPassword, newPassword } = (ctx.request.body || {}) as { oldPassword?: string; newPassword?: string };
  if (!oldPassword || !newPassword || newPassword.length < 6) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '请提供原密码与至少 6 位的新密码' };
    return;
  }
  const user = await prisma.user.findUnique({ where: { id: ctx.state.user.id } });
  if (!user || !(await bcrypt.compare(oldPassword, user.passwordHash))) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '原密码不正确' };
    return;
  }
  const hash = await bcrypt.hash(newPassword, 10);
  await prisma.user.update({ where: { id: user.id }, data: { passwordHash: hash } });
  ctx.body = { code: 200, message: '密码修改成功' };
});

export default router;
