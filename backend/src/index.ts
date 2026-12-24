import app from './app';
import { env } from './config/env';
import { reloadScheduler } from './jobs/scheduler';

async function bootstrap() {
  app.listen(env.port, env.host, () => {
    console.log(`[Server] 舒氧采购进项发票登记系统后端已启动: http://${env.host}:${env.port}`);
  });
  await reloadScheduler();
}

bootstrap();
