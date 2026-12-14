import 'dotenv/config';
import { createApp } from './app';
import { ensureDefaultRulesSeeded } from './services/ruleService';

const HOST = (process.env.HOST || '127.0.0.1').trim();
const PORT = Number(process.env.PORT || 3011);

async function bootstrap() {
  try {
    await ensureDefaultRulesSeeded();
  } catch (err) {
    console.warn('初始化默认渠道规则时数据库暂不可用，请确认 PostgreSQL 已启动并执行 prisma db push：', (err as Error).message);
  }

  const app = createApp();
  app.listen(PORT, HOST, () => {
    console.log(`电商渠道核算后端服务已启动：http://${HOST}:${PORT}`);
  });
}

bootstrap();
