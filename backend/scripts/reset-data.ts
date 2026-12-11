/**
 * 一键重置到「全新可测」状态。
 *
 * 默认行为：
 *   1) 清空全部业务数据：账期 / 订单 / 资金 / 结算 / 勾稽明细 / 跨月遗留池 / 月度汇总 / 抓数任务；
 *   2) 删除浏览器登录态与下载缓存：backend/.rpa-profile/<channel>（Cookie、localStorage、IndexedDB）、
 *      backend/.rpa-downloads/<channel>/<period>；
 *   3) **保留**基础配置：渠道勾稽规则、QQ 邮箱收码配置、三平台账号（否则登录没法重测）。
 *
 * 用法：
 *   pnpm.cmd exec tsx scripts/reset-data.ts              # 清业务数据 + 清浏览器登录态
 *   pnpm.cmd exec tsx scripts/reset-data.ts --all         # 连基础配置一起清（邮箱/账号/规则）
 *   pnpm.cmd exec tsx scripts/reset-data.ts --keep-profile # 只清数据库，保留浏览器登录态
 *   pnpm.cmd exec tsx scripts/reset-data.ts --dry-run     # 只看会清掉什么，不动手
 */
import fs from 'fs';
import path from 'path';
import { prisma } from '../src/lib/prisma';

const args = new Set(process.argv.slice(2));
const wipeConfig = args.has('--all');
const keepProfile = args.has('--keep-profile');
const dryRun = args.has('--dry-run');

interface Counter {
  name: string;
  count: () => Promise<number>;
}

const businessTables: Counter[] = [
  { name: 'ReconciliationItem', count: () => prisma.reconciliationItem.count() },
  { name: 'CarryOverOrder', count: () => prisma.carryOverOrder.count() },
  { name: 'OrderRecord', count: () => prisma.orderRecord.count() },
  { name: 'FundRecord', count: () => prisma.fundRecord.count() },
  { name: 'SettlementRecord', count: () => prisma.settlementRecord.count() },
  { name: 'MonthlySummary', count: () => prisma.monthlySummary.count() },
  { name: 'RpaFetchTask', count: () => prisma.rpaFetchTask.count() },
];

const configTables: Counter[] = [
  { name: 'ChannelRuleConfig', count: () => prisma.channelRuleConfig.count() },
  { name: 'EmailOtpConfig', count: () => prisma.emailOtpConfig.count() },
  { name: 'PlatformAccount', count: () => prisma.platformAccount.count() },
];

const ROOT = path.resolve(__dirname, '..');
const PROFILE_DIR = path.join(ROOT, '.rpa-profile');
const DOWNLOAD_DIR = path.join(ROOT, '.rpa-downloads');

function dirStat(dir: string): { exists: boolean; files: number; bytes: number } {
  if (!fs.existsSync(dir)) return { exists: false, files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        files += 1;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          // 浏览器锁住的临时文件读不到大小，忽略
        }
      }
    }
  };
  walk(dir);
  return { exists: true, files, bytes };
}

function human(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

async function snapshot(label: string): Promise<void> {
  console.log(`\n[${label}] 数据库现状`);
  for (const table of [...businessTables, ...configTables]) {
    const count = await table.count();
    console.log(`  ${table.name.padEnd(20, ' ')} ${count}`);
  }
  const batches = await prisma.accountingBatch.count();
  console.log(`  ${'AccountingBatch'.padEnd(20, ' ')} ${batches}`);
}

async function findRunningTasks(): Promise<number> {
  const running = await prisma.rpaFetchTask.count({
    where: { status: { in: ['RUNNING', 'WAITING_SMS', 'WAITING_CAPTCHA'] } },
  });
  if (running > 0) {
    console.warn(
      `\n⚠ 有 ${running} 个任务处于 RUNNING/WAITING 状态：请先在后端停止它们，否则清库后它们写日志会报 Record not found。`
    );
  }
  return running;
}

async function wipeDatabase(): Promise<void> {
  // 子表先删，父表（AccountingBatch）最后删，避免外键约束
  await prisma.reconciliationItem.deleteMany({});
  await prisma.carryOverOrder.deleteMany({});
  await prisma.orderRecord.deleteMany({});
  await prisma.fundRecord.deleteMany({});
  await prisma.settlementRecord.deleteMany({});
  await prisma.monthlySummary.deleteMany({});
  await prisma.rpaFetchTask.deleteMany({});
  await prisma.accountingBatch.deleteMany({});
  if (wipeConfig) {
    await prisma.channelRuleConfig.deleteMany({});
    await prisma.emailOtpConfig.deleteMany({});
    await prisma.platformAccount.deleteMany({});
  }
}

async function main(): Promise<void> {
  await snapshot('清理前');
  await findRunningTasks();

  const profile = dirStat(PROFILE_DIR);
  const downloads = dirStat(DOWNLOAD_DIR);
  console.log(`\n[浏览器登录态] ${PROFILE_DIR}`);
  console.log(`  ${profile.exists ? `${profile.files} 个文件 / ${human(profile.bytes)}` : '不存在'}`);
  console.log(`[下载缓存] ${DOWNLOAD_DIR}`);
  console.log(`  ${downloads.exists ? `${downloads.files} 个文件 / ${human(downloads.bytes)}` : '不存在'}`);
  console.log(`\n配置表：${wipeConfig ? '将一并清空（含 QQ 邮箱授权码 / 平台手机号 / 勾稽规则）' : '保留（规则 / 邮箱收码 / 平台账号）'}`);

  if (dryRun) {
    console.log('\n--dry-run：只看不做，未改动任何数据。');
    return;
  }

  await wipeDatabase();
  console.log('\n✔ 业务数据已清空');

  if (wipeConfig) {
    console.log('✔ 基础配置已清空（下次启动自动抓数前需要重新填邮箱与手机号）');
  }

  if (!keepProfile) {
    for (const [dir, label] of [
      [PROFILE_DIR, '浏览器登录态'],
      [DOWNLOAD_DIR, '下载缓存'],
    ] as const) {
      if (fs.existsSync(dir)) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          console.log(`✔ 已删除${label}：${dir}`);
        } catch (error: any) {
          console.warn(
            `⚠ 删除${label}失败（多为浏览器仍占用文件）：${error?.message}\n  先停掉自动抓数任务/关闭对应 Chrome 进程后再执行一次。`
          );
        }
      }
    }
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
    fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  } else {
    console.log('- 按 --keep-profile，浏览器登录态与下载缓存保留');
  }

  await snapshot('清理后');
  console.log('\n完成。现在从「自动抓数中心」重新启动任务，就是完全从零开始（需要重新扫码/短信登录）。');
}

main()
  .catch((error) => {
    console.error('重置失败：', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
