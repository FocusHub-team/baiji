import cron, { ScheduledTask } from 'node-cron';
import { getTypedSettings } from '../services/settings.service';
import { runSopSyncTask } from '../services/sync.service';

let currentTask: ScheduledTask | null = null;
let currentExpr = '';

function isExternalSystemdTimer(): boolean {
  return String(process.env.DISABLE_INTERNAL_CRON || '').toLowerCase() === 'true';
}

export async function reloadScheduler() {
  if (currentTask) {
    currentTask.stop();
    currentTask = null;
  }

  try {
    const settings = await getTypedSettings();
    const { cronEnabled, cronExpression } = settings.reminder;
    const expr = cron.validate(cronExpression) ? cronExpression : '30 9 * * 5';
    currentExpr = expr;

    if (isExternalSystemdTimer()) {
      console.log(`[Scheduler] 已配置 DISABLE_INTERNAL_CRON=true，由总控 systemd timer 统一触发 (${expr})`);
      return;
    }

    if (!cronEnabled) {
      console.log('[Scheduler] 定时登记与催票任务已关闭');
      return;
    }

    currentTask = cron.schedule(expr, async () => {
      console.log(`[Scheduler] 触发定时 SOP 登记与催票任务 (${expr})`);
      try {
        await runSopSyncTask('CRON', 'ALL');
      } catch (e) {
        console.error('[Scheduler] 定时任务执行异常:', e);
      }
    });
    console.log(`[Scheduler] 已启动定时任务，Cron: ${expr}（默认每周五 09:30）`);
  } catch (e) {
    console.error('[Scheduler] 初始化定时任务失败:', e);
  }
}

export function getSchedulerStatus() {
  return {
    running: isExternalSystemdTimer() ? true : Boolean(currentTask),
    mode: isExternalSystemdTimer() ? 'SYSTEMD_TIMER' : 'NODE_CRON',
    cronExpression: currentExpr || '30 9 * * 5',
  };
}
