import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import { prisma } from '../lib/prisma';
import { getTypedSettings } from '../services/settings.service';
import { runSopSyncTask } from '../services/sync.service';

const LOCK_FILE = process.env.REMIND_LOCK_FILE || path.resolve(__dirname, '../../uploads/weekly-remind.lock');

function acquireLock(): boolean {
  try {
    fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
    if (fs.existsSync(LOCK_FILE)) {
      const stat = fs.statSync(LOCK_FILE);
      // 超过 30 分钟视为僵尸锁自动清理
      if (Date.now() - stat.mtimeMs < 30 * 60 * 1000) {
        return false;
      }
      fs.unlinkSync(LOCK_FILE);
    }
    fs.writeFileSync(LOCK_FILE, `${process.pid}\n${new Date().toISOString()}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function releaseLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) fs.unlinkSync(LOCK_FILE);
  } catch {
    // ignore
  }
}

async function main() {
  if (!acquireLock()) {
    console.log('[WeeklyRemind] 检测到已有运行中的定时催票进程，跳过本次触发。');
    return;
  }

  try {
    const settings = await getTypedSettings();
    if (!settings.reminder.cronEnabled) {
      console.log('[WeeklyRemind] 系统配置中「自动定时催票」处于关闭状态，跳过本次执行。');
      return;
    }

    console.log(`[WeeklyRemind] 开始执行每周定时 SOP 同步、自动回填与合并催票 (${new Date().toISOString()})`);
    const result = await runSopSyncTask('CRON', 'ALL');
    console.log(`[WeeklyRemind] 执行结束 status=${result.status} | ${result.summary}`);

    if (result.status === 'FAILED') {
      process.exitCode = 1;
    }
  } finally {
    releaseLock();
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('[WeeklyRemind] 执行异常:', err);
  releaseLock();
  process.exit(1);
});
