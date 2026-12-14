import { chromium, BrowserContext, Page, Download } from 'playwright';
import { PassThrough } from 'stream';
import fs from 'fs';
import path from 'path';
import { prisma } from '../lib/prisma';
import { ChannelCode } from '../types/sop';
import { pollLatestVerificationCode, ImapConfigInput } from './imapOtpService';
import { getChannelRule } from './ruleService';
import {
  parseFundRows,
  parseOrderRows,
  parseSettlementRows,
  readTableBuffer,
} from './fileParser';
import { reconcileBatch } from './reconcileService';
import {
  autoSolveSliderChallenge,
  debugSliderChallenge,
  sliderAutoEnabled,
  sliderChallengePresent,
  trajectorySummary,
} from './slider/sliderAuto';
import { getDebugLogDir, getDownloadDir, getProfileDir } from '../config/runtimePaths';

const activeContexts = new Map<string, BrowserContext>();
const activeClosers = new Map<string, () => Promise<void>>();
const activePages = new Map<string, Page>();
const cancelledTasks = new Set<string>();
const resumeSignals = new Set<string>();
const taskProgressMap = new Map<string, number>();
const VIEWPORT = { width: 1280, height: 760 };

export const CHANNEL_RPA_PRESETS: Record<
  ChannelCode,
  {
    name: string;
    loginUrl: string;
    keywords: string[];
    loggedInHostHints: string[];
    orderUrl: string;
    orderExportListUrl?: string;
    fundUrl: string;
    settlementUrl?: string;
  }
> = {
  YOUZAN: {
    name: '有赞平台',
    loginUrl: 'https://account.youzan.com/login',
    keywords: ['有赞'],
    loggedInHostHints: ['www.youzan.com/v4', 'www.youzan.com/v2', 'store.youzan.com'],
    orderUrl: 'https://www.youzan.com/v4/trade/order/index',
    orderExportListUrl: 'https://www.youzan.com/v4/trade/order/export-list',
    fundUrl: 'https://www.youzan.com/v4/assets/record',
  },
  KUAISHOU: {
    name: '快手',
    loginUrl: 'https://s.kwaixiaodian.com/zone/order/list',
    keywords: ['快手'],
    loggedInHostHints: ['s.kwaixiaodian.com/zone'],
    orderUrl: 'https://s.kwaixiaodian.com/zone/order/list',
    orderExportListUrl: 'https://s.kwaixiaodian.com/zone/order/exportList',
    fundUrl: 'https://s.kwaixiaodian.com/zone/fund/accounting/account-bill',
    settlementUrl: 'https://s.kwaixiaodian.com/zone/fund/accounting/export-list',
  },
  XIAOHONGSHU: {
    name: '小红书',
    loginUrl: 'https://ark.xiaohongshu.com/app-system/home',
    keywords: ['小红书'],
    loggedInHostHints: ['ark.xiaohongshu.com'],
    orderUrl: 'https://ark.xiaohongshu.com/app-order/order/query',
    fundUrl: 'https://ark.xiaohongshu.com/app-merchant/third-settle/account',
    settlementUrl: 'https://ark.xiaohongshu.com/app-finance/bill/to-settle',
  },
};

export function getTaskProgress(taskId: string): number | undefined {
  return taskProgressMap.get(taskId);
}

function getPeriodDateRange(period: string): { startDate: string; endDate: string } {
  const [y, m] = period.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  return {
    startDate: `${y}-${String(m).padStart(2, '0')}-01`,
    endDate: `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
  };
}

async function appendTaskLog(
  taskId: string,
  message: string,
  patch?: {
    status?: string;
    currentStep?: string;
    progress?: number;
    errorMessage?: string;
    downloadedJson?: any;
    finishedAt?: Date;
  }
) {
  if (patch?.progress !== undefined) {
    taskProgressMap.set(taskId, patch.progress);
  }
  const existing = await prisma.rpaFetchTask.findUnique({ where: { id: taskId } });
  const logs = Array.isArray(existing?.logsJson) ? [...(existing!.logsJson as any[])] : [];
  logs.push({
    time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    message,
  });

  await prisma.rpaFetchTask.update({
    where: { id: taskId },
    data: {
      logsJson: logs as any,
      ...(patch?.status ? { status: patch.status } : {}),
      ...(patch?.currentStep ? { currentStep: patch.currentStep } : {}),
      ...(patch?.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
      ...(patch?.downloadedJson !== undefined ? { downloadedJson: patch.downloadedJson } : {}),
      ...(patch?.finishedAt ? { finishedAt: patch.finishedAt } : {}),
    },
  });
}

function classifyFileType(fileName: string, headers: string[]): 'ORDER' | 'FUND' | 'SETTLEMENT' {
  const lower = fileName.toLowerCase();
  const headerStr = headers.join(',');
  // 1. 先按真实表头精准识别（小红书资金明细文件名为“货款明细xxxx.xlsx”，绝不可按文件名误判为结算单）
  if (
    headerStr.includes('技术服务费') ||
    headerStr.includes('买手佣金') ||
    headerStr.includes('平台佣金') ||
    headerStr.includes('实际结算金额')
  ) {
    return 'SETTLEMENT';
  }
  if (
    headerStr.includes('入账时间') ||
    headerStr.includes('动账时间') ||
    headerStr.includes('发生额') ||
    headerStr.includes('交易类型描述') ||
    headerStr.includes('账务主体') ||
    headerStr.includes('收入（元）') ||
    headerStr.includes('支出（元）')
  ) {
    return 'FUND';
  }
  // 2. 表头未命中时再按文件名兜底
  if (lower.includes('结算') || lower.includes('订单流水导出')) {
    return 'SETTLEMENT';
  }
  if (
    lower.includes('资金') ||
    lower.includes('货款') ||
    lower.includes('对账') ||
    lower.includes('动账') ||
    lower.includes('收支') ||
    lower.includes('record')
  ) {
    return 'FUND';
  }
  return 'ORDER';
}

async function importDownloadedFileToBatch(
  batchId: string,
  channel: ChannelCode,
  filePath: string,
  originalName: string,
  password?: string
): Promise<{ fileType: 'ORDER' | 'FUND' | 'SETTLEMENT'; count: number; fileName: string }> {
  const rule = await getChannelRule(channel);
  const buffer = fs.readFileSync(filePath);
  const { rows, extractedName } = await readTableBuffer(buffer, originalName, password);
  const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
  const fileType = classifyFileType(extractedName, headers);

  // 有赞订单明细月份校验：防止导出记录页误点到上月历史报表（如把 11 月的 2446 条订单误当 12 月入库导致 12 月订单明细为空）
  if (channel === 'YOUZAN' && fileType === 'ORDER') {
    const batchRow = await prisma.accountingBatch.findUnique({ where: { id: batchId } });
    const period = batchRow?.period;
    if (period && rows.length > 0) {
      const createdKey = headers.find((h) => /订单创建时间|下单时间/.test(h));
      if (createdKey) {
        const inPeriod = rows.filter((r) => String(r[createdKey] || '').includes(period)).length;
        if (inPeriod / rows.length < 0.5) {
          throw new Error(
            `有赞订单明细月份不符：仅 ${inPeriod}/${rows.length} 条订单属于 ${period}，已拒收（避免抓错月份）`
          );
        }
      }
    }
  }

  // 有赞资金账单月份校验（第三版曾误下载 10 月对账单，导致 11 月订单收款全不中）：
  // ① 文件名里的「YYYY年MM月DD日」必须落在本账期；② 超过一半流水的入账时间不在本账期 → 拒收。
  if (channel === 'YOUZAN' && fileType === 'FUND') {
    const batchRow = await prisma.accountingBatch.findUnique({ where: { id: batchId } });
    const period = batchRow?.period;
    if (period) {
      const cnDate = extractedName.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
      if (cnDate) {
        const fileMonth = `${cnDate[1]}-${String(cnDate[2]).padStart(2, '0')}`;
        if (fileMonth !== period) {
          throw new Error(
            `有赞资金账单月份不符：文件名是 ${fileMonth}，本账期是 ${period}，已拒收该文件（避免抓错月份）`
          );
        }
      }
      const bookedKey = headers.find((h) => /入账时间|记账时间|交易时间/.test(h));
      if (bookedKey) {
        const inPeriod = rows.filter((r) => String(r[bookedKey] || '').includes(period)).length;
        if (rows.length > 0 && inPeriod / rows.length < 0.5) {
          throw new Error(
            `有赞资金账单时间不符：仅 ${inPeriod}/${rows.length} 条流水属于 ${period}，已拒收（避免抓错月份）`
          );
        }
      }
    }
  }

  if (fileType === 'ORDER') {
    const parsed = parseOrderRows(rows, rule);
    await prisma.$transaction([
      prisma.orderRecord.deleteMany({ where: { batchId } }),
      prisma.orderRecord.createMany({
        data: parsed.map((r) => ({
          batchId,
          orderNo: r.orderNo,
          orderStatus: r.orderStatus,
          orderCreatedAt: r.orderCreatedAt,
          shippedAt: r.shippedAt,
          completedAt: r.completedAt,
          paidAmount: r.paidAmount,
          rawData: r.rawData as any,
        })),
      }),
      prisma.accountingBatch.update({
        where: { id: batchId },
        data: { orderFileName: extractedName, orderCount: parsed.length, status: 'IMPORTED' },
      }),
    ]);
    return { fileType, count: parsed.length, fileName: extractedName };
  }

  if (fileType === 'FUND') {
    const parsed = parseFundRows(rows, rule);
    await prisma.$transaction([
      prisma.fundRecord.deleteMany({ where: { batchId } }),
      prisma.fundRecord.createMany({
        data: parsed.map((r) => ({
          batchId,
          orderNo: r.orderNo,
          fundType: r.fundType,
          description: r.description,
          normalizedCategory: r.normalizedCategory,
          incomeAmount: r.incomeAmount,
          expenseAmount: r.expenseAmount,
          netAmount: r.netAmount,
          bookedAt: r.bookedAt,
          rawData: r.rawData as any,
        })),
      }),
      prisma.accountingBatch.update({
        where: { id: batchId },
        data: { fundFileName: extractedName, fundCount: parsed.length, status: 'IMPORTED' },
      }),
    ]);
    return { fileType, count: parsed.length, fileName: extractedName };
  }

  const parsed = parseSettlementRows(rows, rule);
  // 结算明细按订单「合并」入库，不再整表覆盖：
  // 小红书的结算导出会随日期筛选变化（这次 11 月单结算在 11-02，下次可能只有 12 月的），
  // 覆盖式入库会把上一份文件里 11 月结算的行冲掉，导致佣金匹配不上、出现虚假费用差异。
  const existing = await prisma.settlementRecord.findMany({ where: { batchId } });
  const existingKeys = new Set(existing.map((s) => `${s.orderNo}|${s.settledAt || ''}`));
  const toCreate = parsed.filter((r) => !existingKeys.has(`${r.orderNo}|${r.settledAt || ''}`));
  const parsedOrderNos = new Set(parsed.map((r) => r.orderNo));
  const sameOrderOld = existing.filter((s) => parsedOrderNos.has(s.orderNo));

  await prisma.$transaction([
    // 同一订单号的新记录覆盖旧记录（避免重复累计佣金）
    ...(sameOrderOld.length
      ? [prisma.settlementRecord.deleteMany({ where: { id: { in: sameOrderOld.map((s) => s.id) } } })]
      : []),
    prisma.settlementRecord.createMany({
      data: parsed.map((r) => ({
        batchId,
        orderNo: r.orderNo,
        platformFee: r.platformFee,
        influencerFee: r.influencerFee,
        refundAmount: r.refundAmount,
        settlementAmount: r.settlementAmount,
        settledAt: r.settledAt,
        rawData: r.rawData as any,
      })),
    }),
    prisma.accountingBatch.update({
      where: { id: batchId },
      data: {
        settlementFileName: extractedName,
        settlementCount: existing.length - sameOrderOld.length + parsed.length,
        status: 'IMPORTED',
      },
    }),
  ]);
  void toCreate;
  return { fileType, count: parsed.length, fileName: extractedName };
}


/**
 * 从小红书「结算明细」页面上直接读取表格并入库（真实数据，不做任何写死）。
 *
 * 用途：平台的历史报表只提供「按下单时间」口径时，11 月结算但 10 月下单的单会漏掉
 * （例如 P807854330568489561：10-18 下单、11-02 结算）。这里按页面表格的列名取值，
 * 与导出文件按订单号合并。
 */
async function scrapeSettlementTableIntoBatch(
  page: Page,
  taskId: string,
  batchId: string,
  period: string
): Promise<number> {
  const rows = await page.evaluate(() => {
    const tables = Array.from(document.querySelectorAll('table'));
    const out: Array<Record<string, string>> = [];
    for (const table of tables) {
      const headCells = Array.from(table.querySelectorAll('thead th, thead td')) as HTMLElement[];
      const headers = headCells.map((c) => (c.innerText || '').replace(/\s+/g, ''));
      if (!headers.some((h) => h.includes('订单号')) && !headers.some((h) => h.includes('结算时间'))) {
        continue;
      }
      const bodyRows = Array.from(table.querySelectorAll('tbody tr')) as HTMLElement[];
      for (const tr of bodyRows) {
        const cells = Array.from(tr.querySelectorAll('td')) as HTMLElement[];
        if (!cells.length) continue;
        const obj: Record<string, string> = {};
        cells.forEach((td, i) => {
          const key = headers[i] || `col${i}`;
          obj[key] = (td.innerText || '').replace(/\s+/g, ' ').trim();
        });
        out.push(obj);
      }
      if (out.length) break;
    }
    return out;
  }).catch(() => [] as Array<Record<string, string>>);

  const pick = (row: Record<string, string>, keywords: string[]): string => {
    for (const key of Object.keys(row)) {
      if (keywords.some((k) => key.includes(k))) return row[key];
    }
    return '';
  };
  const num = (text: string): number => {
    const cleaned = String(text || '').replace(/[￥¥,\s元]/g, '');
    const value = Number(cleaned);
    return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
  };

  const parsed = rows
    .map((row) => ({
      orderNo: pick(row, ['订单号']).trim(),
      settledAt: pick(row, ['结算时间']),
      transactionType: pick(row, ['交易类型']),
      amount: num(pick(row, ['动账金额'])),
      platformFee: num(pick(row, ['平台佣金'])),
      influencerFee: num(pick(row, ['买手佣金'])),
      refundAmount: num(pick(row, ['售后', '退款'])),
    }))
    .filter((r) => r.orderNo && /^[A-Za-z0-9_-]{6,}$/.test(r.orderNo))
    .filter((r) => {
      const ym = (r.settledAt || '').replace(/\//g, '-').match(/^(\d{4})-(\d{1,2})/);
      if (!ym) return true; // 页面没显示结算时间就保留，交给后续按账期过滤
      return `${ym[1]}-${ym[2].padStart(2, '0')}` === period;
    });

  if (!parsed.length) {
    // 页面不是标准 <table>（千帆用的是 div 虚拟列表）：把 DOM 落盘，便于按真实结构写取值器
    try {
      const fsMod = await import('fs');
      const pathMod = await import('path');
      const dir = getDebugLogDir();
      fsMod.mkdirSync(dir, { recursive: true });
      const html = await page.content();
      fsMod.writeFileSync(pathMod.join(dir, `xhs-settlement-${Date.now()}.html`), html, 'utf8');
      const rowLike = await page.locator('[role="row"], .d-table-row, .ant-table-row, [class*="row"]').count().catch(() => 0);
      await appendTaskLog(
        taskId,
        `页面结算明细未解析到本账期结算行：已落盘 DOM 到 ${dir}（疑似行元素 ${rowLike} 个），等待按真实结构适配`
      );
    } catch {
      await appendTaskLog(taskId, '页面结算明细未解析到「本账期结算」的记录（可能没切到结算时间口径）');
    }
    return 0;
  }

  let merged = 0;
  for (const row of parsed) {
    const existing = await prisma.settlementRecord.findFirst({
      where: { batchId, orderNo: row.orderNo },
    });
    const data = {
      batchId,
      orderNo: row.orderNo,
      platformFee: row.platformFee,
      influencerFee: row.influencerFee,
      refundAmount: row.refundAmount,
      settlementAmount: row.amount,
      settledAt: row.settledAt || null,
      rawData: row as any,
    };
    if (existing) {
      await prisma.settlementRecord.update({ where: { id: existing.id }, data });
    } else {
      await prisma.settlementRecord.create({ data });
    }
    merged += 1;
  }
  await appendTaskLog(
    taskId,
    `已从页面结算明细补入 ${merged} 条「${period} 结算」记录（含平台佣金/买手佣金真实值）`
  );
  return merged;
}

async function findFirstVisible(page: Page, selectors: string[]) {
  const frames = [page.mainFrame(), ...page.frames().filter((f) => f !== page.mainFrame())];
  for (const frame of frames) {
    for (const sel of selectors) {
      const loc = frame.locator(sel).first();
      if (await loc.isVisible({ timeout: 450 }).catch(() => false)) {
        return { loc, sel };
      }
    }
  }
  return null;
}

/**
 * 检测页面是否出现滑块/图形人机验证弹窗（绝不绕过，触发前端自动弹出可视化页面交由人工滑一次）
 */
async function hasVisibleCaptcha(page: Page): Promise<boolean> {
  const captchaFound = await findFirstVisible(page, [
    'text=向右拖动滑块',
    'text=请完成安全验证',
    'text=拖动下方滑块',
    'text=点击依次',
    '[class*="captcha-modal"]',
    '[class*="geetest_popup"]',
    '[class*="yidun_popup"]',
    '[class*="tcaptcha"]',
  ]);
  return Boolean(captchaFound);
}

// ─────────────────────────── 滑块全自动求解（互斥 + 后台监听） ───────────────────────────
let downloadTargetOverride: { batchId: string; types: Set<string> } | null = null;
const sliderBusy = new Set<string>();
/** 正在跑的那次求解（Promise），让并发的调用方「等它」而不是直接判失败 */
const sliderRuns = new Map<string, Promise<boolean>>();
const sliderWatchers = new Map<string, NodeJS.Timeout>();
const sliderEvidenceDumped = new Set<string>();

/**
 * 自动求解失败时把现场落盘（背景图 / 拼图 / 标注图 + 各判据分数），
 * 每个任务只存一份，方便事后据此调选择器与阈值。
 */
async function dumpSliderEvidence(page: Page, taskId: string): Promise<void> {
  if (sliderEvidenceDumped.has(taskId)) return;
  sliderEvidenceDumped.add(taskId);
  try {
    const outDir = getDebugLogDir();
    const report = await debugSliderChallenge(page, outDir);
    const summary = report.chosen
      ? `选中 ${report.chosen.method} x=${report.chosen.x} score=${report.chosen.score.toFixed(2)}`
      : '未选出缺口';
    await appendTaskLog(
      taskId,
      `【滑块自动化】失败现场已落盘（${outDir}）：${summary}；判据 ${report.methods
        .map((m) => `${m.name}=${m.score !== undefined ? m.score.toFixed(2) : '-'}`)
        .join(' ')}`
    );
  } catch (error: any) {
    await appendTaskLog(taskId, `【滑块自动化】现场落盘失败：${error?.message || error}`).catch(() => {});
  }
}

/**
 * 全自动过滑块：识别缺口 / 判断拖动距离 / 真人轨迹拖动 / 校验与自愈，全部在后台完成。
 * 用互斥集合避免「主流程」与「后台监听」同时抢鼠标。
 */
/** 求解器说没通过时再确认一下：给几秒宽限，滑块可能刚被并发的后台监听滑掉。 */
async function confirmSliderGone(page: Page, tries = 5): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (!(await sliderChallengePresent(page))) return true;
    await page.waitForTimeout(1200);
  }
  return false;
}

async function autoSolveSlider(
  page: Page,
  taskId: string,
  options: { attempts?: number; rounds?: number; silent?: boolean } = {}
): Promise<boolean> {
  if (!sliderAutoEnabled()) return false;

  // 已经有一次自动求解在跑（后台监听或主流程）：等它结束，不要当成失败——
  // 以前这里直接 return false，导致主流程判定「自动求解未通过」并弹人工窗口，
  // 而实际上后台监听 1 秒后就把滑块滑过去了。
  const running = sliderRuns.get(taskId);
  if (running) {
    const result = await running.catch(() => false);
    if (result) return true;
    if (!(await sliderChallengePresent(page))) return true;
    return false;
  }

  sliderBusy.add(taskId);
  const run = runAutoSolveSlider(page, taskId, options);
  sliderRuns.set(taskId, run);
  try {
    return await run;
  } finally {
    sliderRuns.delete(taskId);
    sliderBusy.delete(taskId);
  }
}

async function runAutoSolveSlider(
  page: Page,
  taskId: string,
  options: { attempts?: number; rounds?: number; silent?: boolean } = {}
): Promise<boolean> {
  try {
    const report = await autoSolveSliderChallenge(page, {
      attempts: options.attempts ?? 3,
      rounds: options.rounds ?? 2,
      onLog: options.silent
        ? undefined
        : (message: string) => appendTaskLog(taskId, `【滑块自动化】${message}`),
    });
    if (!report) return false;
    if (!report.solved) {
      await appendTaskLog(taskId, '【滑块自动化】本轮未能自动通过，将在后台继续尝试（必要时才转人工小窗）').catch(
        () => {}
      );
      await dumpSliderEvidence(page, taskId);
    }
    return report.solved;
  } catch (error: any) {
    await appendTaskLog(taskId, `【滑块自动化】求解异常：${error?.message || error}`).catch(() => {});
    return false;
  }
}

/** 整个抓数流程期间常驻监听滑块，出现即自动滑掉。 */
function startSliderWatcher(page: Page, taskId: string): void {
  stopSliderWatcher(taskId);
  if (!sliderAutoEnabled()) return;
  let ticks = 0;
  const timer = setInterval(() => {
    if (cancelledTasks.has(taskId) || page.isClosed()) return;
    if (sliderBusy.has(taskId)) return;
    ticks += 1;
    // 前 12 轮按 3.5s 积极尝试；之后降频到约 17.5s，避免长时间等待时反复拖动被判风控
    if (ticks > 12 && ticks % 5 !== 0) return;
    void autoSolveSlider(page, taskId, { attempts: 2, rounds: 1 });
  }, 3500);
  timer.unref?.();
  sliderWatchers.set(taskId, timer);
}

function stopSliderWatcher(taskId: string): void {
  const timer = sliderWatchers.get(taskId);
  if (timer) {
    clearInterval(timer);
    sliderWatchers.delete(taskId);
  }
}

async function ensureYouzanShopEntered(
  page: Page,
  taskId: string,
  shopName = '舒氧旗舰店'
): Promise<boolean> {
  if (!page.url().includes('/shop-list')) return true;
  await appendTaskLog(taskId, `检测到已登录有赞账号并处于店铺列表页，正在自动点击「进入工作台」进入【${shopName}】...`, {
    currentStep: `正在进入【${shopName}】工作台`,
    progress: 29,
  });
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.waitForTimeout(1200);

  // 注意：有赞店铺页中“舒氧旗舰店”是纯标题文字不可点，真正可点的是微商城卡片里的“进入工作台 >”
  const candidates = [
    'text=进入工作台',
    'a:has-text("进入工作台")',
    'span:has-text("进入工作台")',
    'div:has-text("进入工作台"):not(:has(div))',
    'text=微商城',
    '.shop-item',
    '[class*="shop-card"]',
  ];

  for (let attempt = 0; attempt < 4; attempt++) {
    if (!page.url().includes('/shop-list')) return true;
    const found = await findFirstVisible(page, candidates);
    if (found) {
      await found.loc.scrollIntoViewIfNeeded().catch(() => {});
      await found.loc.click({ force: true, timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(3500);
      if (!page.url().includes('/shop-list')) {
        await appendTaskLog(taskId, `已自动进入有赞店铺工作台（${page.url()}）`, {
          currentStep: '已进入店铺后台，准备导出报表',
          progress: 32,
        });
        return true;
      }
    }
    await page.waitForTimeout(1500);
  }
  return !page.url().includes('/shop-list');
}

async function ensureChannelShopEntered(
  page: Page,
  channel: ChannelCode,
  taskId: string,
  shopName: string
): Promise<void> {
  if (channel === 'YOUZAN') {
    await ensureYouzanShopEntered(page, taskId, shopName);
    return;
  }
  // 快手 / 小红书如登录后出现“选择店铺/进入店铺/进入工作台”中转页，一并自动点进
  const url = page.url();
  if (
    url.includes('shop-select') ||
    url.includes('choose-shop') ||
    url.includes('select-shop') ||
    url.includes('merchant/shop')
  ) {
    const enterBtn = await findFirstVisible(page, [
      'text=进入工作台',
      'text=进入店铺',
      'text=进入后台',
      `text=${shopName}`,
    ]);
    if (enterBtn) {
      await enterBtn.loc.click({ force: true, timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(3000);
    }
  }
}

async function performSmsLoginIfNeeded(
  page: Page,
  channel: ChannelCode,
  phone: string,
  shopName: string,
  imapConfig: ImapConfigInput,
  taskId: string
): Promise<void> {
  const meta = CHANNEL_RPA_PRESETS[channel];
  await appendTaskLog(taskId, `正在打开 ${meta.name} 登录入口...`, {
    currentStep: '打开平台登录页',
    progress: 10,
  });
  await page.goto(meta.loginUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page.waitForLoadState('networkidle', { timeout: 6_000 }).catch(() => {});
  await page.waitForTimeout(2500);

  const hasLoginFormVisible = async () => {
    // 严格只匹配“登录页专属元素”，绝不匹配普通“手机号”输入框（防止把订单列表里的“收货人手机号”筛选框误判成登录页！）
    const loginEl = await findFirstVisible(page, [
      'text=短信登录',
      'text=验证码登录',
      'text=密码登录',
      'text=账号登录',
      'text=扫码登录',
      'text=快手商家账号登录',
      'button:has-text("发送验证码")',
      'button:has-text("获取验证码")',
    ]);
    return Boolean(loginEl);
  };

  const isLoggedIn = async () => {
    const u = page.url();
    try {
      const parsed = new URL(u);
      const hostAndPath = `${parsed.hostname}${parsed.pathname}`;
      if (parsed.hostname.includes('login') || parsed.hostname.includes('account.') || parsed.hostname.includes('customer.')) {
        return false;
      }
      if (parsed.pathname.includes('/login')) return false;
      if (channel === 'YOUZAN' && parsed.pathname.includes('/shop-list')) return false;
      if (!meta.loggedInHostHints.some((hint) => hostAndPath.includes(hint))) return false;
      // 关键防误判：小红书千帆等 SPA 在未登录时 URL 仍短暂/持续停留在 ark.xiaohongshu.com，必须确认页面上没有登录表单
      if (await hasLoginFormVisible()) return false;
      return true;
    } catch {
      return false;
    }
  };

  // 小红书/快手/有赞 SSO 复用登录态时跳转约需 3~5 秒，先等跳转稳定并自动过选店中转页
  for (let i = 0; i < 4; i++) {
    await ensureChannelShopEntered(page, channel, taskId, shopName);
    if (await isLoggedIn()) break;
    await page.waitForTimeout(1000);
  }

  if (await isLoggedIn()) {
    await appendTaskLog(taskId, `检测到已存在有效登录态（${page.url()}），跳过登录直接采集`, {
      currentStep: '已自动复用登录态',
      progress: 30,
    });
    return;
  }

  await appendTaskLog(taskId, `正在切换至短信验证码登录并填入手机号 ${phone}...`, {
    currentStep: '自动填入手机号并发送验证码',
    progress: 15,
  });

  const switchSteps: string[][] =
    channel === 'YOUZAN'
      ? [
          ['.switch-type', '[class*="switch-type"]'],
          ['text=验证码登录', 'text=短信登录', 'text=手机验证码登录'],
        ]
      : channel === 'KUAISHOU'
      ? [
          ['text=我是员工', 'text=快手商家子账号登录', 'text=员工'],
          ['text=短信登录', 'text=验证码登录'],
        ]
      : [['text=短信登录', 'text=验证码登录']];

  for (const group of switchSteps) {
    const found = await findFirstVisible(page, group);
    if (found) {
      await found.loc.click({ timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(900);
    }
  }

  let phoneFound = await findFirstVisible(page, [
    'input[placeholder*="请输入手机号"]',
    'input[placeholder*="手机号"]',
    'input[placeholder*="手机"]',
    'input[type="tel"]',
    'input[name*="phone"]',
    'input[name*="mobile"]',
  ]);

  // 登录页有时还在渲染（快手首屏较慢），轮询等待表单，并重试「我是员工 / 短信登录」切换
  if (!phoneFound) {
    for (let waitTry = 0; waitTry < 10 && !phoneFound; waitTry++) {
      await page.waitForTimeout(1200);
      for (const group of switchSteps) {
        const foundTab = await findFirstVisible(page, group);
        if (foundTab) {
          await foundTab.loc.click({ timeout: 4000 }).catch(() => {});
          await page.waitForTimeout(600);
        }
      }
      phoneFound = await findFirstVisible(page, [
        'input[placeholder*="请输入手机号"]',
        'input[placeholder*="手机号"]',
        'input[placeholder*="手机"]',
        'input[type="tel"]',
        'input[name*="phone"]',
        'input[name*="mobile"]',
      ]);
    }
    if (phoneFound) {
      await appendTaskLog(taskId, '登录表单延迟渲染，已等待并自动填入手机号');
    }
  }

  if (phoneFound) {
    await phoneFound.loc.click({ timeout: 3000 }).catch(() => {});
    await phoneFound.loc.fill(phone, { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(400);
  }

  // 统一勾选登录协议复选框（有赞/快手/小红书均需勾选，直接点 checkbox 避免误点协议链接）
  const checkboxes = page.locator('input[type="checkbox"]');
  const cbCount = await checkboxes.count().catch(() => 0);
  if (cbCount > 0) {
    const agreeBox = checkboxes.nth(cbCount - 1);
    const checked = await agreeBox.isChecked().catch(() => false);
    if (!checked) {
      await agreeBox.click({ force: true, timeout: 3000 }).catch(() => {});
    }
  } else if (channel === 'KUAISHOU') {
    const ksAgree = await findFirstVisible(page, [
      '[class*="checkbox"]',
      '[role="checkbox"]',
    ]);
    if (ksAgree) {
      await ksAgree.loc.click({ force: true, timeout: 3000 }).catch(() => {});
    }
  }

  const triggerTime = new Date();
  let clickedSend = false;
  if (phoneFound) {
    const sendFound = await findFirstVisible(page, [
      'button:has-text("发送验证码")',
      'span:has-text("发送验证码")',
      'div:has-text("发送验证码"):not(:has(div))',
      'button:has-text("获取验证码")',
      'span:has-text("获取验证码")',
      'div:has-text("获取验证码"):not(:has(div))',
      'a:has-text("获取验证码")',
    ]);
    if (sendFound) {
      await sendFound.loc.click({ timeout: 5000 }).catch(() => {});
      clickedSend = true;
      await page.waitForTimeout(1800);
    }
  }

  // 再次检查是否已在等待期间通过 SSO 自动进入后台（避免已登录仍误报等待登录）
  await ensureChannelShopEntered(page, channel, taskId, shopName);
  if (await isLoggedIn()) {
    await appendTaskLog(taskId, `已自动进入商家后台（${page.url()}），直接开始导出报表`, {
      status: 'RUNNING',
      currentStep: '已进入后台，开始自动导出报表',
      progress: 32,
    });
    return;
  }

  // 检测是否弹出了滑块验证，或点击“获取验证码”后未进入倒计时（说明被滑块/安全校验拦住）
  await page.waitForTimeout(2000);
  const sendBtnStillIdle = await findFirstVisible(page, [
    'button:text-is("获取验证码")',
    'span:text-is("获取验证码")',
    'button:text-is("发送验证码")',
    'span:text-is("发送验证码")',
  ]);
  const needManualCaptcha = (await hasVisibleCaptcha(page)) || (clickedSend && Boolean(sendBtnStillIdle));

  if (needManualCaptcha) {
    await page.bringToFront().catch(() => {});
    await appendTaskLog(taskId, '检测到滑块/安全验证，正在启动全自动求解器（识别缺口 + 真人轨迹拖动）...', {
      status: 'RUNNING',
      currentStep: '全自动处理滑块验证',
      progress: 20,
    });

    const autoPassed =
      (await autoSolveSlider(page, taskId, { attempts: 3, rounds: 2 })) || (await confirmSliderGone(page));
    if (autoPassed) {
      await appendTaskLog(taskId, '滑块已全自动通过，继续自动收码并登录...', {
        status: 'RUNNING',
        currentStep: '滑块已自动通过，继续收码登录',
        progress: 22,
      });
    } else {
      await appendTaskLog(
        taskId,
        '自动求解未通过（可能需要人工确认一次），已弹出独立 Chrome 验证窗口：请在其中向右拖动滑块，通过后系统立即自动继续。',
        { status: 'WAITING_CAPTCHA', currentStep: '自动求解未通过，请在独立窗口拖动滑块', progress: 20 }
      );
    }
    // 等待自动流逝 / 人工兜底：滑块通过且短信倒计时真正启动（若返回“非法token”且“获取验证码”仍在，不抢跑）
    const capDeadline = Date.now() + 180_000;
    while (Date.now() < capDeadline) {
      if (cancelledTasks.has(taskId)) throw new Error('任务已被用户取消');
      if (resumeSignals.has(taskId)) {
        resumeSignals.delete(taskId);
        await appendTaskLog(taskId, '已按人工指令继续执行，正在检查登录/收码状态...', {
          status: 'RUNNING',
          currentStep: '继续执行登录与收码',
          progress: 23,
        });
        break;
      }
      if (await isLoggedIn()) break;
      // 每轮都先尝试自动滑（自动失败会自己点「重试 / 刷新验证码」），再判断是否已放行
      if (await sliderChallengePresent(page)) {
        await autoSolveSlider(page, taskId, { attempts: 2, rounds: 1, silent: true });
      }
      const captchaStillOpen = await hasVisibleCaptcha(page);
      const sendBtnStillReady = await findFirstVisible(page, [
        'button:text-is("获取验证码")',
        'span:text-is("获取验证码")',
        'button:text-is("发送验证码")',
        'span:text-is("发送验证码")',
      ]);
      if (!captchaStillOpen && !sendBtnStillReady) {
        await appendTaskLog(taskId, '滑块验证已通过且短信已发出，正从 QQ 邮箱收取验证码...', {
          status: 'WAITING_SMS',
          currentStep: '从 QQ 邮箱自动收取登录验证码',
          progress: 23,
        });
        break;
      }
      await page.waitForTimeout(1500);
    }
  } else if (clickedSend) {
    await appendTaskLog(taskId, `已发送短信验证码，正在从 QQ 邮箱严格匹配【${meta.keywords[0]}】验证码...`, {
      status: 'WAITING_SMS',
      currentStep: '从 QQ 邮箱自动收取登录验证码',
      progress: 22,
    });
  } else {
    // 找不到手机号输入框 / 发送按钮：先自己重进登录页再试（外层 executeRpaFlow 会重跑登录），
    // 只有多轮都失败才会真正转人工，避免登录页偶尔渲染慢就弹窗。
    await appendTaskLog(
      taskId,
      `未在登录页定位到手机号输入框（当前 ${page.url()}），将自动重进登录入口再试`,
      { status: 'RUNNING', currentStep: '自动重试登录', progress: 18 }
    );
    await page.goto(meta.loginUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
    await page.waitForTimeout(3000);
  }

  if (clickedSend) {
    const MAX_OTP_RETRIES = 5;
    let otp: { code: string; subject: string } | null = null;
    let curTriggerTime = triggerTime;
    let lastOtpErr = '';

    for (let otpTry = 1; otpTry <= MAX_OTP_RETRIES; otpTry++) {
      if (cancelledTasks.has(taskId)) throw new Error('任务已被用户取消');
      if (otpTry > 1) {
        await appendTaskLog(
          taskId,
          `第 ${otpTry - 1}/${MAX_OTP_RETRIES} 次收取【${meta.keywords[0]}】短信验证码超时，正在重新点击获取验证码（第 ${otpTry}/${MAX_OTP_RETRIES} 次）...`,
          {
            status: 'WAITING_SMS',
            currentStep: `收码超时，重新获取验证码（第 ${otpTry}/${MAX_OTP_RETRIES} 次）`,
            progress: 22,
          }
        );
        const resendSelectors = [
          'button:has-text("重新发送")',
          'button:has-text("重新获取")',
          'span:has-text("重新发送")',
          'span:has-text("重新获取")',
          'div:has-text("重新发送"):not(:has(div))',
          'div:has-text("重新获取"):not(:has(div))',
          'a:has-text("重新获取")',
          'a:has-text("重新发送")',
          'button:has-text("获取验证码")',
          'button:has-text("发送验证码")',
          'button:has-text("获取短信验证码")',
          'span:has-text("获取验证码")',
          'span:has-text("发送验证码")',
          'div:has-text("获取验证码"):not(:has(div))',
          'div:has-text("发送验证码"):not(:has(div))',
          'a:has-text("获取验证码")',
          'a:has-text("发送验证码")',
        ];
        // 等待倒计时结束、按钮可点击（最多等 15 秒）
        let resendBtn = null;
        for (let w = 0; w < 10; w++) {
          resendBtn = await findFirstVisible(page, resendSelectors);
          if (resendBtn) {
            const disabled = await resendBtn.loc.isDisabled().catch(() => false);
            if (!disabled) break;
          }
          await page.waitForTimeout(1500);
        }
        curTriggerTime = new Date();
        if (resendBtn) {
          await resendBtn.loc.click({ force: true, timeout: 5000 }).catch(() => {});
          await appendTaskLog(taskId, `已重新点击获取验证码按钮，等待短信/安全验证（第 ${otpTry}/${MAX_OTP_RETRIES} 次）...`);
          await page.waitForTimeout(2000);
          if ((await sliderChallengePresent(page)) || (await hasVisibleCaptcha(page))) {
            await autoSolveSlider(page, taskId, { attempts: 3, rounds: 2 });
            await page.waitForTimeout(1500);
          }
        } else {
          await appendTaskLog(taskId, `未定位到可点击的「获取验证码/重新发送」按钮（可能仍在倒计时），继续轮询 QQ 邮箱...`);
        }
      }

      try {
        otp = await pollLatestVerificationCode(imapConfig, {
          platformKeywords: meta.keywords,
          sinceDate: curTriggerTime,
          timeoutMs: 65_000,
          pollIntervalMs: 3_000,
        });
        if (otp) break;
      } catch (err: any) {
        lastOtpErr = err?.message || '收码超时';
      }
    }

    if (!otp) {
      const errMsg = `收取【${meta.keywords[0]}】登录短信验证码连续 ${MAX_OTP_RETRIES} 次超时（${lastOtpErr || 'QQ 邮箱未收到转发短信'}），请检查手机短信转发服务是否正常`;
      await appendTaskLog(taskId, errMsg, {
        status: 'FAILED',
        currentStep: `登录收码超时（已重试 ${MAX_OTP_RETRIES} 次）`,
        errorMessage: errMsg,
        progress: 22,
      });
      throw new Error(errMsg);
    }

    await appendTaskLog(
      taskId,
      `已从 QQ 邮箱精准提取【${meta.keywords[0]}】验证码：${otp.code}（${otp.subject}），正在自动填入登录...`,
      { status: 'RUNNING', currentStep: '自动回填验证码并登录', progress: 26 }
    );

    const codeFound = await findFirstVisible(page, [
      'input[placeholder*="短信验证码"]',
      'input[placeholder*="验证码"]',
      'input[name*="code"]',
      'input[maxlength="6"]',
    ]);
    if (codeFound) {
      await codeFound.loc.click({ timeout: 3000 }).catch(() => {});
      await codeFound.loc.fill(otp.code, { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(400);
    }

    // 再次确认协议复选框已勾选（部分平台输入验证码后才出现或需重新勾选）
    const postCbs = page.locator('input[type="checkbox"]');
    const postCbCnt = await postCbs.count().catch(() => 0);
    if (postCbCnt > 0) {
      const box = postCbs.nth(postCbCnt - 1);
      if (!(await box.isChecked().catch(() => false))) {
        await box.click({ force: true, timeout: 2000 }).catch(() => {});
      }
    }

    // 精确匹配底部提交按钮，绝不误点顶部“短信登录/验证码登录”标签
    const loginBtnFound = await findFirstVisible(page, [
      'button:has-text("快手商家账号登录")',
      'text=快手商家账号登录',
      'button[type="submit"]',
      'button:text-is("登录")',
      'button:text-is("登 录")',
      'button:has-text("立即登录")',
      'button:has-text("登录/注册")',
      'button:has-text("确认登录")',
      'button:has-text("登录"):not(:has-text("短信")):not(:has-text("账号")):not(:has-text("密码")):not(:has-text("扫码"))',
      'div:text-is("登录")',
      'span:text-is("登录")',
    ]);
    if (loginBtnFound) {
      await loginBtnFound.loc.click({ force: true, timeout: 5000 }).catch(() => {});
    } else {
      await page.keyboard.press('Enter').catch(() => {});
    }
    await page.waitForTimeout(3000);
    // 部分平台（如快手）点击登录后若弹出协议确认弹窗（“同意并登录”/“确定”），自动点掉
    const agreeConfirm = await findFirstVisible(page, [
      'button:has-text("同意并登录")',
      'button:has-text("同意")',
    ]);
    if (agreeConfirm) {
      await agreeConfirm.loc.click({ force: true, timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(2000);
    }
  }

  const waitDeadline = Date.now() + 180_000;
  while (Date.now() < waitDeadline) {
    if (cancelledTasks.has(taskId)) throw new Error('任务已被用户取消');
    if (resumeSignals.has(taskId)) {
      resumeSignals.delete(taskId);
      await ensureChannelShopEntered(page, channel, taskId, shopName);
      await appendTaskLog(taskId, `已按人工指令继续执行，当前页面：${page.url()}`, {
        status: 'RUNNING',
        currentStep: '继续按 SOP 自动导出报表',
        progress: 32,
      });
      return;
    }
    await ensureChannelShopEntered(page, channel, taskId, shopName);
    if (await isLoggedIn()) {
      await appendTaskLog(taskId, `登录成功，已进入商家后台：${page.url()}`, {
        status: 'RUNNING',
        currentStep: '登录成功，开始按 SOP 自动导出报表',
        progress: 32,
      });
      return;
    }
    await page.waitForTimeout(2000);
  }

  throw new Error('等待登录商家后台超时');
}

/**
 * 辅助：尝试在页面的日期范围输入框中填入 startDate ~ endDate
 */
async function tryFillDateRange(page: Page, startVal: string, endVal: string) {
  // 优先匹配小红书千帆 Delight UI 的 .d-daterangepicker-input-start / -end（它们没有 placeholder 属性！）
  const dStart = page.locator('.d-daterangepicker-input-start input').first();
  const dEnd = page.locator('.d-daterangepicker-input-end input').first();
  if ((await dStart.isVisible({ timeout: 500 }).catch(() => false)) && (await dEnd.isVisible({ timeout: 500 }).catch(() => false))) {
    await dStart.click({ force: true }).catch(() => {});
    await page.keyboard.press('Control+a').catch(() => {});
    await dStart.fill(startVal).catch(async () => {
      await page.keyboard.type(startVal, { delay: 15 }).catch(() => {});
    });
    await page.keyboard.press('Enter').catch(() => {});
    await page.waitForTimeout(300);
    await dEnd.click({ force: true }).catch(() => {});
    await page.keyboard.press('Control+a').catch(() => {});
    await dEnd.fill(endVal).catch(async () => {
      await page.keyboard.type(endVal, { delay: 15 }).catch(() => {});
    });
    await page.keyboard.press('Enter').catch(() => {});
    await page.waitForTimeout(600);
    return;
  }

  const rangeInputs = page.locator(
    'input[placeholder*="开始"], input[placeholder*="起始"], input[placeholder*="结束"]'
  );
  const count = await rangeInputs.count().catch(() => 0);
  if (count >= 2) {
    const startInput = rangeInputs.nth(0);
    const endInput = rangeInputs.nth(1);
    if (await startInput.isVisible().catch(() => false)) {
      await startInput.click({ force: true }).catch(() => {});
      await page.keyboard.press('Control+a').catch(() => {});
      await startInput.fill(startVal).catch(async () => {
        await page.keyboard.type(startVal, { delay: 15 }).catch(() => {});
      });
      await endInput.click({ force: true }).catch(() => {});
      await page.keyboard.press('Control+a').catch(() => {});
      await endInput.fill(endVal).catch(async () => {
        await page.keyboard.type(endVal, { delay: 15 }).catch(() => {});
      });
      await page.keyboard.press('Enter').catch(() => {});
      await page.waitForTimeout(800);
    }
  }
}

/**
 * 固化按 SOP 自动执行各渠道报表导出（有赞 / 快手 / 小红书）
 */
async function runChannelAutoExports(params: {
  batchId: string;
  phone: string;
  page: Page;
  channel: ChannelCode;
  period: string;
  shopName: string;
  taskId: string;
  imapConfig: ImapConfigInput;
  downloadedTypes: Set<string>;
}) {
  const { batchId, phone, page, channel, period, shopName, taskId, imapConfig, downloadedTypes } = params;
  const meta = CHANNEL_RPA_PRESETS[channel];
  const { startDate, endDate } = getPeriodDateRange(period);

  // 导出过程中若被踢回登录页（登录态过期 / 风控），先自动重登再继续，不打断任务
  const loginFormNow = await findFirstVisible(page, [
    'text=短信登录',
    'text=验证码登录',
    'text=扫码登录',
    'text=快手商家账号登录',
    'button:has-text("发送验证码")',
    'span:has-text("发送验证码")',
  ]);
  if (loginFormNow || /login|account\.|passport/i.test(page.url())) {
    await appendTaskLog(taskId, '检测到已跳回登录页（登录态失效），正在自动重新登录后继续导出...', {
      status: 'RUNNING',
      currentStep: '登录态失效，自动重登中',
      progress: 20,
    });
    await performSmsLoginIfNeeded(page, channel, phone, shopName, imapConfig, taskId);
    await page.waitForTimeout(2000);
  }
  const startDt = `${startDate} 00:00:00`;
  const endDt = `${endDate} 23:59:59`;

  if (channel === 'YOUZAN') {
    await ensureYouzanShopEntered(page, taskId, shopName);
    const startMs = new Date(`${startDate}T00:00:00+08:00`).getTime();
    const endMs = new Date(`${endDate}T23:59:59.999+08:00`).getTime();

    // 清理有赞新会话首次进入页面时弹出的全屏新手引导遮罩（如“客户消息移到这里了~ [我知道了]”），防止挡住导出/查看报表按钮
    const dismissYouzanGuides = async () => {
      for (let i = 0; i < 4; i++) {
        const guideBtn = await findFirstVisible(page, [
          'button:has-text("我知道了")',
          'text=我知道了',
          'button:has-text("知道了")',
          'button:has-text("跳过")',
        ]);
        if (!guideBtn) break;
        await guideBtn.loc.click({ force: true }).catch(() => {});
        await page.waitForTimeout(500);
      }
    };

    // 1. 有赞订单明细（聚水潭模板）——已入库则跳过，避免重复覆盖
    if (!downloadedTypes.has('ORDER')) {
      await appendTaskLog(taskId, `[1/2] 正在自动导出有赞订单明细（${startDate} ~ ${endDate}）...`, {
        currentStep: '自动导出有赞订单明细（聚水潭模板）',
        progress: 42,
      });

      const triggerOrderDownloadOnExportList = async (): Promise<boolean> => {
        if (!meta.orderExportListUrl) return false;
        await page.goto(meta.orderExportListUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
        await page.waitForTimeout(3500);
        await dismissYouzanGuides();

        // 严格匹配「下单时间：startDate」（避免 11月报表的结束时间/导出时间含 2026-12-01 而误点到上月历史报表）
        const orderStartRe = new RegExp(`下单时间[：:\\s]*${startDate}`);
        const findMatchingDownloadBtn = async () => {
          const dlButtons = page.locator(
            'a:has-text("下载自定义报表"), button:has-text("下载自定义报表"), a:has-text("下载订单报表"), button:has-text("下载订单报表"), a:has-text("下载报表"), button:has-text("下载报表")'
          );
          const cnt = await dlButtons.count().catch(() => 0);
          for (let i = 0; i < cnt; i++) {
            const btn = dlButtons.nth(i);
            if (!(await btn.isVisible({ timeout: 500 }).catch(() => false))) continue;
            const ancestorText = await btn
              .evaluate((el) => {
                let p: HTMLElement | null = el.parentElement;
                for (let d = 0; d < 6 && p; d++) {
                  if ((p.innerText || '').includes('下单时间')) return p.innerText;
                  p = p.parentElement;
                }
                return el.parentElement?.innerText || '';
              })
              .catch(() => '');
            if (orderStartRe.test(ancestorText)) {
              return btn;
            }
          }
          return null;
        };

        // 轮询等待目标月份（下单时间以 startDate 开头）的导出卡片生成就绪（最多 36 秒），绝不误点上月旧报表
        let targetBtn = null;
        for (let waitIdx = 0; waitIdx < 12; waitIdx++) {
          targetBtn = await findMatchingDownloadBtn();
          if (targetBtn) break;
          await page.waitForTimeout(3000);
          if (waitIdx === 3 || waitIdx === 7) {
            await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
            await page.waitForTimeout(2000);
          }
        }
        if (!targetBtn) {
          await appendTaskLog(taskId, '未在有赞导出记录页找到“下载自定义报表”按钮，跳过直接继续对账单...');
          return false;
        }

        await appendTaskLog(taskId, '已定位有赞订单报表下载按钮，正在点击触发下载/校验...');
        await targetBtn.scrollIntoViewIfNeeded().catch(() => {});
        await targetBtn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(2500);

        // 检测有赞下载报表前的“验证手机号”弹窗（自动点击获取验证码并从 QQ 邮箱收码填入；若遇滑块则立即弹出画面让人工滑一次）
        const sendCodeBtn = page.getByText('获取验证码').first();
        if (await sendCodeBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
          const t0 = new Date();
          await sendCodeBtn.click().catch(() => {});
          await page.waitForTimeout(2000);

          // 检测点“获取验证码”后是否弹出滑块/安全校验（或按钮仍未进入倒计时）：优先后台全自动滑
          const dlNeedCaptcha =
            (await hasVisibleCaptcha(page)) ||
            (await sendCodeBtn.isVisible({ timeout: 500 }).catch(() => false));
          if (dlNeedCaptcha) {
            await page.bringToFront().catch(() => {});
            await appendTaskLog(taskId, '有赞下载报表触发安全校验，正在全自动求解滑块...', {
              status: 'RUNNING',
              currentStep: '全自动处理有赞下载滑块验证',
              progress: 50,
            });
            const dlAutoPassed =
              (await autoSolveSlider(page, taskId, { attempts: 3, rounds: 2 })) || (await confirmSliderGone(page));
            if (dlAutoPassed) {
              await appendTaskLog(taskId, '有赞下载滑块已全自动通过，继续自动收码下载...', {
                status: 'RUNNING',
                progress: 52,
              });
            } else {
              await appendTaskLog(
                taskId,
                '自动求解未通过，已弹出独立 Chrome 验证窗口，请在其中完成一次滑块，通过后系统立即自动继续。',
                {
                  status: 'WAITING_CAPTCHA',
                  currentStep: '有赞下载报表滑块（自动未通过，可人工补一次）',
                  progress: 50,
                }
              );
            }
            const dlCapDeadline = Date.now() + 180_000;
            while (Date.now() < dlCapDeadline) {
              if (cancelledTasks.has(taskId)) throw new Error('任务已被用户取消');
              if (resumeSignals.has(taskId)) {
                resumeSignals.delete(taskId);
                break;
              }
              if (await sliderChallengePresent(page)) {
                await autoSolveSlider(page, taskId, { attempts: 2, rounds: 1, silent: true });
              }
              const capOpen = await hasVisibleCaptcha(page);
              const btnIdle = await sendCodeBtn.isVisible({ timeout: 400 }).catch(() => false);
              if (!capOpen && !btnIdle) break;
              await page.waitForTimeout(1500);
            }
          }

          await appendTaskLog(taskId, '有赞订单下载已发送短信校验，正在从 QQ 邮箱自动收取验证码...', {
            status: 'WAITING_SMS',
            currentStep: '收取有赞报表下载验证码',
            progress: 54,
          });
          try {
            const otp = await pollLatestVerificationCode(imapConfig, {
              platformKeywords: ['有赞'],
              sinceDate: t0,
              timeoutMs: 65_000,
            });
            const codeBox = await findFirstVisible(page, [
              '.zent-dialog-r input',
              '[class*="dialog"] input',
              '[class*="modal"] input',
              'input[placeholder*="验证码"]',
              'input[maxlength="6"]',
            ]);
            if (codeBox) {
              await codeBox.loc.click().catch(() => {});
              await codeBox.loc.fill(otp.code).catch(() => {});
            }
            const okBtn = await findFirstVisible(page, [
              '.zent-dialog-r button:has-text("确定")',
              '[class*="dialog"] button:has-text("确定")',
              'button:has-text("确定")',
              'button:has-text("确认")',
              'button:has-text("验证")',
            ]);
            if (okBtn) await okBtn.loc.click().catch(() => {});
            await appendTaskLog(taskId, `已自动填入下载验证码 ${otp.code}，等待订单文件下载完成...`, {
              status: 'RUNNING',
              progress: 58,
            });
            // 验证通过后若弹窗关闭但未自动触发下载，3秒后再补点一次下载按钮
            await page.waitForTimeout(4000);
            if (!downloadedTypes.has('ORDER')) {
              await targetBtn.click().catch(() => {});
              await page.waitForTimeout(5000);
            }
          } catch {
            await appendTaskLog(taskId, '下载验证码超时，请在可视化画面协助点一下确认', {
              status: 'WAITING_CAPTCHA',
              currentStep: '等待确认订单下载验证码',
            });
          }
        } else {
          await page.waitForTimeout(5000);
        }
        return true;
      };

      // 先检查导出列表是否已有该月份最新生成的订单维度报表，有则直接触发下载；否则先去订单页发起导出
      // 注意：① 必须精确匹配「下单时间：startDate」（避免 11月报表的结束时间/导出时间含 2026-12-01 而误判）；
      //      ② 若目标账期是当前自然月（尚未封账，每天都有新订单），始终重新导出最新报表，不复用历史旧导出！
      const nowObj = new Date();
      const currentCalendarPeriod = `${nowObj.getFullYear()}-${String(nowObj.getMonth() + 1).padStart(2, '0')}`;
      const isCurrentInProgressMonth = period === currentCalendarPeriod;
      let hasExistingForPeriod = false;
      if (meta.orderExportListUrl && !isCurrentInProgressMonth) {
        await page.goto(meta.orderExportListUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
        await page.waitForTimeout(3000);
        const bodyTxt = await page.evaluate(() => document.body.innerText).catch(() => '');
        const strictStartRe = new RegExp(`下单时间[：:\\s]*${startDate}`);
        hasExistingForPeriod = strictStartRe.test(bodyTxt) && bodyTxt.includes('下载自定义报表');
      }

      if (!hasExistingForPeriod) {
        // 直接通过 URL Hash 参数精确传入 start_time / end_time，彻底绕开有赞 Zent 日期框 .fill() 失效导致报「请选择起止时间」的问题
        const exactOrderUrl = `${meta.orderUrl}#/?buy_way=all&cc_identity_status=all&end_time=${encodeURIComponent(endDt)}&express_type=all&feedback=all&marketing_channel=all&order=desc&order_label=outer_transaction_number&order_label_v2=aggregateSearchText&orderby=book_time&p=1&page_size=20&start_time=${encodeURIComponent(startDt)}&state=all&states=all&sub_shop_kdt_id=0&timeType=book_time&type=all`;
        if (page.url().includes('/trade/order/index')) {
          await page.goto('about:blank').catch(() => {});
        }
        await page.goto(exactOrderUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
        await page.waitForTimeout(3500);
        if (page.url().includes('/shop-list')) {
          await ensureYouzanShopEntered(page, taskId, shopName);
          await page.goto(exactOrderUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
          await page.waitForTimeout(3500);
        }
        await dismissYouzanGuides();
        const filterBtn = await findFirstVisible(page, ['button:has-text("筛选")', 'button:has-text("查询")']);
        if (filterBtn) {
          await filterBtn.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(2500);
        }
        const exportBtn = await findFirstVisible(page, ['button:has-text("导出")', 'span:has-text("导出")']);
        if (exportBtn) {
          await exportBtn.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(2000);
          const confirmBtn = await findFirstVisible(page, [
            '.zent-dialog-r button:has-text("确认导出")',
            'button:has-text("确认导出")',
            'button:has-text("确定")',
          ]);
          if (confirmBtn) {
            await confirmBtn.loc.click({ force: true }).catch(() => {});
            await page.waitForTimeout(6000);
          }
        }
      } else {
        await appendTaskLog(taskId, `检测到导出记录中已有 ${startDate} 订单报表，直接自动下载入库...`, {
          progress: 48,
        });
      }

      await triggerOrderDownloadOnExportList();
    }

    // 2. 有赞对账单明细——直接通过 URL 参数精确传入 startTime/endTime 毫秒时间戳，彻底绕开日期控件误选近7天问题
    if (!downloadedTypes.has('FUND')) {
      await appendTaskLog(taskId, `[2/2] 正在自动导出有赞对账单明细（${startDate} ~ ${endDate}）...`, {
        status: 'RUNNING',
        currentStep: '自动导出有赞对账单明细',
        progress: 70,
      });
      const exactFundUrl = `${meta.fundUrl}?accountType=&active=&bizType=&chooseDays=&dateType=SETTLE_TIME&startTime=${startMs}&endTime=${endMs}&page=1&pageSize=10&payMethod=&tradeChannel=&waterNo=`;
      await page.goto(exactFundUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
      await page.waitForTimeout(3500);
      await dismissYouzanGuides();

      // 截取有赞「对账单明细」期末余额页面截图（作为导出 Excel 首个子表「1」的余额核对留底，对齐人工参考表）
      // 临时加宽视口到 1600x900，防止右侧固定「操作」列遮挡「余额(元)」和「支付方式」列
      if (!page.url().includes('/login')) {
        const origVp = page.viewportSize();
        try {
          await page.setViewportSize({ width: 1600, height: 900 });
          await page.waitForTimeout(1500);
          const shotDir = getDownloadDir('youzan', period);
          fs.mkdirSync(shotDir, { recursive: true });
          const shotPath = path.join(shotDir, 'closing_balance_screenshot.png');
          await page.screenshot({ path: shotPath, fullPage: false });
          await appendTaskLog(taskId, `已自动截取有赞 ${period} 对账单明细完整期末余额截图（1600×900，导出时自动嵌入首表「1」）`);
        } catch {
          // 截图失败不影响主流程
        } finally {
          if (origVp) {
            await page.setViewportSize(origVp).catch(() => {});
          }
        }
      }

      // 点击“导出报表”触发该精确时间区间的报表生成；若弹窗未自动打开则点击旁边的“查看报表”，再等待可用（非 disabled）的“下载报表”按钮就绪后点击
      const expFundBtn = await findFirstVisible(page, [
        'button:has-text("导出报表"):not([disabled]):not(.zent-btn-disabled)',
        'button:has-text("导出"):not([disabled])',
      ]);
      if (expFundBtn) {
        await expFundBtn.loc.click().catch(() => {});
        await page.waitForTimeout(3000);
      }

      // 若“报表下载”弹窗未自动出现，点击“查看报表”打开下载弹窗
      const modalReady = await findFirstVisible(page, ['button:has-text("下载报表")', 'a:has-text("下载报表")']);
      if (!modalReady) {
        const viewReportBtn = await findFirstVisible(page, [
          'button:has-text("查看报表")',
          'a:has-text("查看报表")',
          'text=历史账单明细下载',
        ]);
        if (viewReportBtn) {
          await viewReportBtn.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(2500);
        }
      }

      // 行级精确匹配：只点「时间区间等于本账期」的那一行，且必须等它从 disabled 变为可点。
      // 绝不能在目标行还没生成好时回退去点别的月份（曾把 10 月历史账单当 11 月下载）。
      const rowMatchesPeriod = async (): Promise<{ loc: any; ready: boolean } | null> => {
        const toCn = (d: string) =>
          `${d.slice(0, 4)}年${d.slice(5, 7)}月${d.slice(8, 10)}日`;
        const altStart = toCn(startDate);
        const altEnd = toCn(endDate);
        const candidates = page.locator(
          'tr:has-text("下载报表"), tr:has-text("下载"), li:has-text("下载报表"), div[class*="row"], div[class*="record"]'
        );
        const count = await candidates.count().catch(() => 0);
        for (let i = 0; i < Math.min(count, 40); i++) {
          const row = candidates.nth(i);
          const text = ((await row.innerText().catch(() => '')) || '').replace(/\s+/g, ' ');
          if (!text.includes('下载')) continue;
          const startOk = text.includes(startDate) || text.includes(altStart);
          const endOk = text.includes(endDate) || text.includes(altEnd);
          if (!startOk || !endOk) continue;
          const btn = row.locator('button:has-text("下载报表"), a:has-text("下载报表")').first();
          if (!(await btn.count().catch(() => 0))) continue;
          const disabled =
            (await btn.isDisabled?.().catch(() => false)) ||
            ((await btn.getAttribute('class').catch(() => '')) || '').includes('disabled');
          return { loc: btn, ready: !disabled };
        }
        return null;
      };

      let fundDownloaded = false;
      for (let w = 0; w < 20; w++) {
        const target = await rowMatchesPeriod();
        if (target?.ready) {
          await appendTaskLog(
            taskId,
            `已定位有赞对账单（${startDate} ~ ${endDate}）对应行，正在点击下载入库...`
          );
          await target.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(6000);
          fundDownloaded = true;
          break;
        }
        if (w === 0) {
          await appendTaskLog(
            taskId,
            `有赞对账单（${startDate} ~ ${endDate}）报表仍在生成中，等待其变为可下载（不会去点其他月份的历史报表）...`
          );
        }
        await page.waitForTimeout(3000);
      }
      if (!fundDownloaded) {
        await appendTaskLog(
          taskId,
          `等待有赞对账单（${startDate} ~ ${endDate}）生成超时，本轮暂不下载该文件（避免误下其他月份账单）`
        );
      }
    }
    return;
  }

  if (channel === 'KUAISHOU') {
    const KS_QUERY = ['button:has-text("查询"):not(:has-text("设置"))', 'button:has-text("查 询")'];
    const KS_EXPORT = ['button:has-text("导出数据")', 'button:has-text("导出")', 'button:has-text("导 出")'];
    const KS_CONFIRM = [
      '.ant-modal-confirm-btns .ant-btn-primary',
      '.ant-modal-footer .ant-btn-primary',
      'button:has-text("确认导出")',
      'button:has-text("确定")',
      'button:has-text("确 定")',
      'button:has-text("确认")',
      'button:has-text("确 认")',
      'button:has-text("知道了")',
    ];
    const KS_DOWNLOAD = ['text=下载报表', 'a:has-text("下载")', 'button:has-text("下载")', 'button:has-text("下 载")', 'span:has-text("下 载")'];

    const dismissKsModals = async () => {
      for (let i = 0; i < 3; i++) {
        const closeBtn = page.locator('.ant-modal-close, button[aria-label="Close"]').first();
        if (await closeBtn.isVisible({ timeout: 450 }).catch(() => false)) {
          await closeBtn.click({ force: true }).catch(() => {});
          await page.waitForTimeout(350);
        } else {
          break;
        }
      }
    };

    const pickKsAntDateRange = async (
      startInputLoc: ReturnType<Page['locator']>,
      d1: string,
      d2: string | null,
      withTime: boolean
    ) => {
      await startInputLoc.click({ force: true }).catch(() => {});
      await page.waitForTimeout(550);
      const pickCell = async (dateStr: string) => {
        for (let i = 0; i < 12; i++) {
          const cell = page
            .locator(`[class*="picker-dropdown"]:visible td[title="${dateStr}"][class*="in-view"]:not([class*="disabled"])`)
            .first();
          if (await cell.isVisible({ timeout: 300 }).catch(() => false)) {
            await cell.click({ force: true }).catch(() => {});
            await page.waitForTimeout(350);
            return true;
          }
          const prev = page.locator('[class*="picker-dropdown"]:visible button[class*="header-prev-btn"]').first();
          if (await prev.isVisible({ timeout: 300 }).catch(() => false)) {
            await prev.click({ force: true }).catch(() => {});
            await page.waitForTimeout(250);
          } else {
            break;
          }
        }
        return false;
      };
      const pickTime = async (hh: string, mm: string, ss: string) => {
        const cols = page.locator('[class*="picker-dropdown"]:visible ul[class*="time-panel-column"]');
        if ((await cols.count().catch(() => 0)) >= 3) {
          await cols.nth(0).locator(`li:has-text("${hh}")`).first().click({ force: true }).catch(() => {});
          await cols.nth(1).locator(`li:has-text("${mm}")`).first().click({ force: true }).catch(() => {});
          await cols.nth(2).locator(`li:has-text("${ss}")`).first().click({ force: true }).catch(() => {});
          await page.waitForTimeout(200);
        }
      };

      await pickCell(d1);
      if (withTime) {
        await pickTime('00', '00', '00');
        const ok1 = page.locator('[class*="picker-dropdown"]:visible [class*="picker-ok"] button:not([disabled])').first();
        if (await ok1.isVisible({ timeout: 400 }).catch(() => false)) {
          await ok1.click({ force: true }).catch(() => {});
          await page.waitForTimeout(350);
        }
      }
      if (d2) {
        await pickCell(d2);
        if (withTime) {
          await pickTime('23', '59', '59');
          const ok2 = page.locator('[class*="picker-dropdown"]:visible [class*="picker-ok"] button:not([disabled])').first();
          if (await ok2.isVisible({ timeout: 400 }).catch(() => false)) {
            await ok2.click({ force: true }).catch(() => {});
            await page.waitForTimeout(350);
          }
        }
      }
    };

    // 1. 快手资金账单：优先在「账务明细」按目标账期直采官方 account/bill 接口，避免导出记录页误下错月份
    if (!downloadedTypes.has('FUND')) {
      await appendTaskLog(taskId, `[1/3] 正在快手「账务明细」拉取 ${period} 真实资金账单...`, {
        currentStep: '拉取快手资金账单',
        progress: 45,
      });
      const capturedBills = new Map<string, any>();
      const onBillResp = async (res: any) => {
        if (!res.url().includes('/funds/wallet/query/account/bill')) return;
        try {
          const json = await res.json();
          const list = json?.accountBillRecord || json?.data?.accountBillRecord || [];
          for (const rec of list) {
            if (rec?.bookTransNo) capturedBills.set(String(rec.bookTransNo), rec);
          }
        } catch {}
      };
      page.on('response', onBillResp);
      try {
        await page.goto(meta.fundUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
        await page.waitForTimeout(3000);
        const detailTab = await findFirstVisible(page, ['text=账务明细']);
        if (detailTab) {
          await detailTab.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(2000);
        }
        const startInp = page.locator('input[placeholder="开始日期"]:visible').first();
        if (await startInp.isVisible({ timeout: 2500 }).catch(() => false)) {
          await pickKsAntDateRange(startInp, startDate, null, false);
        }
        const qFund = await findFirstVisible(page, KS_QUERY);
        if (qFund) {
          await qFund.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(2500);
        }
        for (let pIdx = 2; pIdx <= 12; pIdx++) {
          const nextBtn = page.locator('li[class*="pagination-next"]:not([class*="disabled"]) button').first();
          if (!(await nextBtn.isVisible({ timeout: 600 }).catch(() => false))) break;
          await nextBtn.click({ force: true }).catch(() => {});
          await page.waitForTimeout(1600);
        }
      } finally {
        page.off('response', onBillResp);
      }

      const periodBills = Array.from(capturedBills.values())
        .filter((r) => String(r.createTime || '').startsWith(period))
        .sort((a, b) => String(a.createTime || '').localeCompare(String(b.createTime || '')));

      if (periodBills.length > 0) {
        const BIZ_LABEL: Record<string, string> = {
          ORDER_SETTLE: '货款结算',
          FUND_DEDUCT: '资金扣减',
          WITHDRAW: '提现',
          REFUND: '售后退款',
          RECHARGE: '充值',
        };
        const escCsv = (v: unknown) => {
          const s = String(v ?? '');
          return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const csvLines = ['账务流水号,关联业务单号,入账时间,账务方向,发生额（元）,期末余额（元）,业务类型,描述,备注'];
        for (const r of periodBills) {
          const dir = Number(r.inOutType) === 1 ? '收' : '支';
          const bizType = BIZ_LABEL[String(r.bizType || '')] || String(r.bizType || '');
          const remarkText = String(r.remark || '');
          const orderNo =
            bizType === '货款结算' || /订单号|订单编号/.test(remarkText)
              ? String(r.outOperationNo || '')
              : '';
          csvLines.push(
            [
              r.bookTransNo || '',
              orderNo,
              r.createTime || '',
              dir,
              r.amount || '0',
              r.balance || '',
              bizType,
              remarkText,
              r.attach || '',
            ]
              .map(escCsv)
              .join(',')
          );
        }
        const dlDir = getDownloadDir('kuaishou', period);
        fs.mkdirSync(dlDir, { recursive: true });
        const csvName = `${period.replace('-', '')}资金账单.csv`;
        const csvPath = path.join(dlDir, `${Date.now()}_${csvName}`);
        fs.writeFileSync(csvPath, '\uFEFF' + csvLines.join('\r\n'), 'utf8');
        const imported = await importDownloadedFileToBatch(batchId, channel, csvPath, csvName);
        downloadedTypes.add(imported.fileType);
        await appendTaskLog(taskId, `已成功拉取并入库快手 ${period} 资金账单（${periodBills.length} 条真实流水）`);
      }
    }

    // 2. 快手结算账单（及资金账单兜底）
    if (!downloadedTypes.has('FUND') || !downloadedTypes.has('SETTLEMENT')) {
      await appendTaskLog(taskId, `[2/3] 正在快手资金导出记录页自动下载结算账单（${startDate} ~ ${endDate}）...`, {
        currentStep: '自动下载快手结算账单',
        progress: 55,
      });
      await page.goto('https://s.kwaixiaodian.com/zone/fund/accounting/export-list', {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      }).catch(() => {});
      await page.waitForTimeout(4000);

      const dlButtons = page.locator('button:has-text("下 载"), button:has-text("下载"), a:has-text("下 载"), a:has-text("下载")');
      const btnCount = await dlButtons.count().catch(() => 0);
      let clickedFund = false;
      let clickedSettle = false;
      for (let i = 0; i < Math.min(btnCount, 12); i++) {
        if (downloadedTypes.has('FUND') && downloadedTypes.has('SETTLEMENT')) break;
        const btn = dlButtons.nth(i);
        if (!(await btn.isVisible({ timeout: 400 }).catch(() => false))) continue;
        const rowText = await btn
          .evaluate((el) => {
            let p: HTMLElement | null = el.parentElement;
            for (let d = 0; d < 5 && p; d++) {
              if (p.tagName === 'TR' || (p.innerText || '').length > 20) return p.innerText;
              p = p.parentElement;
            }
            return '';
          })
          .catch(() => '');

        const isSettleRow = rowText.includes('结算') || rowText.includes('订单流水') || rowText.includes('货款');
        const isFundRow = rowText.includes('资金') || rowText.includes('账务') || rowText.includes('收支') || rowText.includes('动账') || rowText.includes('月账单');

        if (!downloadedTypes.has('SETTLEMENT') && !clickedSettle && isSettleRow) {
          clickedSettle = true;
          await appendTaskLog(taskId, '已匹配快手结算账单导出记录，正在自动下载入库...');
          await btn.click({ force: true }).catch(() => {});
          await page.waitForTimeout(4500);
        } else if (!downloadedTypes.has('FUND') && !clickedFund && isFundRow) {
          clickedFund = true;
          await appendTaskLog(taskId, '已匹配快手资金账单导出记录，正在自动下载入库...');
          await btn.click({ force: true }).catch(() => {});
          await page.waitForTimeout(4500);
        }
      }

      if (!downloadedTypes.has('SETTLEMENT') && btnCount > 0 && !clickedSettle) {
        const firstBtn = dlButtons.first();
        if (await firstBtn.isVisible({ timeout: 400 }).catch(() => false)) {
          await appendTaskLog(taskId, '正在下载快手最新导出记录（自动识别报表类型并入库）...');
          await firstBtn.click({ force: true }).catch(() => {});
          await page.waitForTimeout(4500);
        }
      }
    }

    // 3. 快手订单明细（关闭弹窗 → 展开全部 → 选中「下单时间」起止时间 → 精确点击查询 → 导出 → 按目标日期下载解密）
    if (!downloadedTypes.has('ORDER')) {
      await appendTaskLog(taskId, `[3/3] 正在后台自动导出快手订单明细（${startDt} ~ ${endDt}）...`, {
        currentStep: '后台自动导出快手订单明细',
        progress: 74,
      });
      await page.goto(meta.orderUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
      await page.waitForTimeout(3500);
      await dismissKsModals();

      const expandBtn = page.locator('text=展开全部').first();
      if (await expandBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
        await expandBtn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(900);
      }

      const orderTimePicker = page
        .locator('.ant-form-item:has-text("下单时间") .ant-picker-range input')
        .first();
      if (await orderTimePicker.isVisible({ timeout: 1500 }).catch(() => false)) {
        await pickKsAntDateRange(orderTimePicker, startDate, endDate, true);
      } else {
        const fallbackPicker = page.locator('.ant-picker-range').nth(1).locator('input').first();
        if (await fallbackPicker.isVisible({ timeout: 1500 }).catch(() => false)) {
          await pickKsAntDateRange(fallbackPicker, startDate, endDate, true);
        } else {
          await tryFillDateRange(page, startDt, endDt);
        }
      }

      const q3 = await findFirstVisible(page, KS_QUERY);
      if (q3) {
        await q3.loc.click({ force: true }).catch(() => {});
        await page.waitForTimeout(2500);
      }
      const e3 = await findFirstVisible(page, KS_EXPORT);
      if (e3) {
        await e3.loc.click({ force: true }).catch(() => {});
        await page.waitForTimeout(1500);
        const customTab = await findFirstVisible(page, ['text=自定义报表']);
        if (customTab) {
          await customTab.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(1000);
        }
        const doExp = await findFirstVisible(page, [
          '.ant-drawer-footer .ant-btn-primary',
          '.ant-drawer-content button.ant-btn-primary:has-text("导出")',
          '.ant-modal-footer .ant-btn-primary',
          'button:has-text("导出")',
          'button:has-text("导 出")',
        ]);
        if (doExp) {
          await doExp.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(1500);
        }
        const getSms = await findFirstVisible(page, ['button:has-text("获取验证码")', 'span:has-text("获取验证码")']);
        if (getSms) {
          const t0 = new Date();
          await getSms.loc.click({ force: true }).catch(() => {});
          await appendTaskLog(taskId, '已触发快手订单导出验证码，正在从 QQ 邮箱提取...', {
            currentStep: '收取快手订单导出验证码',
            progress: 78,
          });
          try {
            const otp = await pollLatestVerificationCode(imapConfig, {
              platformKeywords: ['快手'],
              sinceDate: t0,
              timeoutMs: 60_000,
            });
            const box = await findFirstVisible(page, ['input[placeholder*="验证码"]']);
            if (box) await box.loc.fill(otp.code).catch(() => {});
            const genBtn = await findFirstVisible(page, ['button:has-text("生成报表")', ...KS_CONFIRM]);
            if (genBtn) await genBtn.loc.click({ force: true }).catch(() => {});
            await page.waitForTimeout(3000);
          } catch {
            // fallback handled below
          }
        }
      }
      if (meta.orderExportListUrl) {
        await page.goto(meta.orderExportListUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
        // 轮询等待包含当前月份 startDate 的导出卡片生成就绪
        let targetCard: ReturnType<Page['locator']> | null = null;
        for (let w = 0; w < 6; w++) {
          await page.waitForTimeout(3000);
          const matchedCard = page.locator(`div:has-text("${startDate}"):has(button:has-text("下载报表"))`).last();
          if (await matchedCard.isVisible({ timeout: 500 }).catch(() => false)) {
            targetCard = matchedCard;
            break;
          }
          const anySend = await findFirstVisible(page, ['text=发送文件提取码', 'button:has-text("发送文件提取码")']);
          if (w >= 3 && anySend) break;
          await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        }
        const sendPwdBtn = targetCard
          ? targetCard.locator('button:has-text("发送文件提取码")').first()
          : (await findFirstVisible(page, ['text=发送文件提取码', 'button:has-text("发送文件提取码")']))?.loc;
        if (sendPwdBtn && (await sendPwdBtn.isVisible({ timeout: 1500 }).catch(() => false))) {
          await sendPwdBtn.click({ force: true }).catch(() => {});
          await page.waitForTimeout(1500);
          const okPwd = await findFirstVisible(page, KS_CONFIRM);
          if (okPwd) {
            await okPwd.loc.click({ force: true }).catch(() => {});
            await appendTaskLog(taskId, '已自动确认发送快手订单文件提取码，正在下载加密订单表...');
          }
          await page.waitForTimeout(2500);
        }
        const dl3 = targetCard
          ? targetCard.locator('button:has-text("下载报表")').first()
          : (await findFirstVisible(page, KS_DOWNLOAD))?.loc;
        if (dl3 && (await dl3.isVisible({ timeout: 1500 }).catch(() => false))) {
          await dl3.click({ force: true }).catch(() => {});
          await page.waitForTimeout(5000);
        }
      }
    }
    return;
  }

  // 小红书 3 份自动导出（先清理可能挡住页面的营销弹窗 .d-modal-mask）
  const dismissXhsModals = async () => {
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('Escape').catch(() => {});
      const closeBtn = page
        .locator('.d-modal-close, [class*="modal-close"], button:has-text("知道了"), button:has-text("跳过")')
        .first();
      if (await closeBtn.isVisible({ timeout: 350 }).catch(() => false)) {
        await closeBtn.click({ force: true }).catch(() => {});
      }
      await page.waitForTimeout(300);
    }
  };

  if (!downloadedTypes.has('ORDER')) {
    await appendTaskLog(taskId, `[1/3] 正在后台自动导出小红书订单明细（${startDate} ~ ${endDate}）...`, {
      currentStep: '后台自动导出小红书订单明细',
      progress: 40,
    });
    await page.goto(meta.orderUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(3500);
    await dismissXhsModals();
    await tryFillDateRange(page, startDt, endDt);
    const xq1 = await findFirstVisible(page, ['button:has-text("查询")']);
    if (xq1) {
      await xq1.loc.click({ force: true }).catch(() => {});
      await page.waitForTimeout(2000);
    }
    const xe1 = await findFirstVisible(page, ['button:has-text("导出订单")', 'button:has-text("全部导出")', 'button:has-text("导出")']);
    if (xe1) {
      await xe1.loc.click({ force: true }).catch(() => {});
      await page.waitForTimeout(1500);
      const byQuery = await findFirstVisible(page, ['text=按查询结果导出', 'text=查询结果导出']);
      if (byQuery) {
        await byQuery.loc.click({ force: true }).catch(() => {});
        await page.waitForTimeout(800);
      }
      const xok1 = await findFirstVisible(page, ['button:has-text("确定")', 'button:has-text("确认")', 'button:has-text("导出")']);
      if (xok1) {
        await xok1.loc.click({ force: true }).catch(() => {});
        await page.waitForTimeout(6000);
      }
    }
  }

  if (!downloadedTypes.has('FUND')) {
    await appendTaskLog(taskId, `[2/3] 正在后台自动导出小红书资金明细（${startDate} ~ ${endDate}）...`, {
      currentStep: '后台自动导出小红书资金明细',
      progress: 60,
    });
    await page.goto(meta.fundUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(3500);
    await dismissXhsModals();
    await tryFillDateRange(page, startDate, endDate);
    const xq2 = await findFirstVisible(page, ['button:has-text("查询")']);
    if (xq2) {
      await xq2.loc.click({ force: true }).catch(() => {});
      await page.waitForTimeout(2000);
    }
    const xe2 = await findFirstVisible(page, ['button:has-text("导出")']);
    if (xe2) {
      await xe2.loc.click({ force: true }).catch(() => {});
      await page.waitForTimeout(5000);
    }
  }

  if (!downloadedTypes.has('SETTLEMENT') && meta.settlementUrl) {
    await appendTaskLog(taskId, `[3/3] 正在后台自动导出小红书结算明细（按结算时间 ${startDate} ~ ${endDate}，不限下单月份）...`, {
      currentStep: '后台自动导出小红书结算明细',
      progress: 78,
    });
    await page.goto(meta.settlementUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(3500);
    await dismissXhsModals();

    // 1. 切换到「结算明细」主标签（默认常打开在待结算）
    const settleTab = await findFirstVisible(page, [
      '[role="tab"]:has-text("结算明细")',
      '.d-tab-item:has-text("结算明细")',
      '.ant-tabs-tab:has-text("结算明细")',
      'text=结算明细',
    ]);
    if (settleTab) {
      await settleTab.loc.click({ force: true }).catch(() => {});
      await page.waitForTimeout(2500);
    }

    // 2. 先确保时间维度为「结算时间」，且清空可能存在的独立「下单时间」筛选，
    //    确保只要在目标月份结算，不管几月份下的单（如 10月/9月下单、11月结算）全部纳入。
    const selectSettleTimeMode = async () => {
      // 2.1 若存在日期类型下拉/单选（例如默认显示「下单时间」可切换为「结算时间」），先切到「结算时间」
      const orderTimeTrigger = await findFirstVisible(page, [
        '.d-select:has-text("下单时间")',
        '.ant-select:has-text("下单时间")',
        'button:has-text("下单时间")',
        '[role="combobox"]:has-text("下单时间")',
      ]);
      if (orderTimeTrigger) {
        await orderTimeTrigger.loc.click({ force: true }).catch(() => {});
        await page.waitForTimeout(600);
        const opt = await findFirstVisible(page, [
          '[role="option"]:has-text("结算时间")',
          '.d-option:has-text("结算时间")',
          '.ant-select-item-option:has-text("结算时间")',
          'li:has-text("结算时间")',
        ]);
        if (opt) {
          await opt.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(800);
          await appendTaskLog(taskId, '小红书结算明细已通过下拉框切换为「结算时间」口径');
        }
      } else {
        // 非表头的「结算时间」Tab / Radio 控件（严禁点到表格 th 表头）
        const modeCtrl = await findFirstVisible(page, [
          '[role="tab"]:has-text("结算时间")',
          'label:has-text("结算时间")',
          '[class*="radio"]:has-text("结算时间")',
          '[class*="tab"]:has-text("结算时间")',
        ]);
        if (modeCtrl) {
          await modeCtrl.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(800);
          await appendTaskLog(taskId, '小红书结算明细已切换为「结算时间」筛选口径');
        }
      }

      // 2.2 若页面同时存在独立的「下单时间」表单项，主动清空下单时间区间，避免过滤掉上月及更早下单的跨月结算单
      const orderTimeItem = page
        .locator('.d-form-item, .ant-form-item, [class*="form-item"], [class*="search-item"], [class*="filter-item"]')
        .filter({ hasText: '下单时间' })
        .first();
      if (await orderTimeItem.isVisible({ timeout: 500 }).catch(() => false)) {
        const hasSettleText = await orderTimeItem
          .innerText()
          .then((t) => t.includes('结算时间'))
          .catch(() => false);
        if (!hasSettleText) {
          await orderTimeItem.hover().catch(() => {});
          const clearBtn = orderTimeItem
            .locator('[class*="clear"], [aria-label*="close"], .d-icon-close, .ant-picker-clear')
            .first();
          if (await clearBtn.isVisible({ timeout: 400 }).catch(() => false)) {
            await clearBtn.click({ force: true }).catch(() => {});
            await page.waitForTimeout(400);
            await appendTaskLog(taskId, '已清空独立的「下单时间」筛选条件，确保跨月下单本月结算的订单全部拉取');
          }
        }
      }
    };

    // 3. 精准填写「结算时间」日期区间（startDate ~ endDate），自动适配 YYYY-MM-DD / YYYY-MM-DD HH:mm:ss
    //    并在受控/readonly 输入框回滚时通过日历弹窗点选月份与首尾日期兜底
    const fillXhsSettlementDateRange = async () => {
      const [targetY, targetM] = period.split('-').map(Number);
      const lastDay = Number(endDate.split('-')[2]) || 30;

      // 优先匹配小红书千帆 Delight UI 真实 DOM：.d-daterangepicker-input-start input / .d-daterangepicker-input-end input
      // （千帆的日期输入框没有 placeholder 属性，仅靠 class 区分起止框）
      let startInput = page.locator('.d-daterangepicker-input-start input').first();
      let endInput = page.locator('.d-daterangepicker-input-end input').first();
      const hasDelightPicker =
        (await startInput.isVisible({ timeout: 800 }).catch(() => false)) &&
        (await endInput.isVisible({ timeout: 800 }).catch(() => false));

      if (!hasDelightPicker) {
        let scope: any = page;
        const settleFormItem = page
          .locator('.d-form-item, .ant-form-item, [class*="form-item"], [class*="search-item"], [class*="filter-item"]')
          .filter({ hasText: '结算时间' })
          .first();
        if (await settleFormItem.isVisible({ timeout: 600 }).catch(() => false)) {
          const scopedCount = await settleFormItem.locator('input').count().catch(() => 0);
          if (scopedCount >= 2) scope = settleFormItem;
        }
        const rangeInputs = scope.locator(
          'input[placeholder*="开始"], input[placeholder*="起始"], input[placeholder*="结束"], input[placeholder*="日期"], input[placeholder*="时间"]'
        );
        const cnt = await rangeInputs.count().catch(() => 0);
        startInput = cnt >= 2 ? rangeInputs.nth(0) : page.locator('input[placeholder*="开始"], input[placeholder*="起始"]').first();
        endInput = cnt >= 2 ? rangeInputs.nth(1) : page.locator('input[placeholder*="结束"]').first();
      }

      const beforeStart = await startInput.inputValue().catch(() => '');
      const beforeEnd = await endInput.inputValue().catch(() => '');
      const needsTime = beforeStart.includes(':') || beforeEnd.includes(':');
      const wantStart = needsTime ? startDt : startDate;
      const wantEnd = needsTime ? endDt : endDate;

      // 方案 A：键盘输入 + 回车 + 点击日历确定按钮
      if (await startInput.isVisible({ timeout: 800 }).catch(() => false)) {
        await startInput.click({ force: true }).catch(() => {});
        await page.waitForTimeout(300);
        await page.keyboard.press('Control+a').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await startInput.fill(wantStart).catch(async () => {
          await page.keyboard.type(wantStart, { delay: 18 }).catch(() => {});
        });
        await page.keyboard.press('Enter').catch(() => {});
        await page.waitForTimeout(400);
      }
      if (await endInput.isVisible({ timeout: 800 }).catch(() => false)) {
        await endInput.click({ force: true }).catch(() => {});
        await page.waitForTimeout(300);
        await page.keyboard.press('Control+a').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await endInput.fill(wantEnd).catch(async () => {
          await page.keyboard.type(wantEnd, { delay: 18 }).catch(() => {});
        });
        await page.keyboard.press('Enter').catch(() => {});
        await page.waitForTimeout(400);
      }
      const confirmPickerBtn = await findFirstVisible(page, [
        '.d-datepicker-footer button:has-text("确定")',
        '.ant-picker-ok button',
        '[class*="picker"] button:has-text("确定")',
      ]);
      if (confirmPickerBtn) {
        await confirmPickerBtn.loc.click({ force: true }).catch(() => {});
        await page.waitForTimeout(400);
      }

      let afterStart = await startInput.inputValue().catch(() => '');
      let afterEnd = await endInput.inputValue().catch(() => '');

      // 方案 B：若输入框为 readonly / 受控组件导致值回滚（仍不含 startDate 或 endDate），通过日历弹窗点选目标月 1 日 ~ 月末日
      if ((!afterStart.includes(startDate) || !afterEnd.includes(endDate)) && (await startInput.isVisible({ timeout: 500 }).catch(() => false))) {
        await startInput.click({ force: true }).catch(() => {});
        await page.waitForTimeout(600);
        const panel = page.locator('[class*="picker-dropdown"], [class*="datepicker-panel"], [class*="calendar"], .d-popover-content').filter({ hasText: '年' }).first();
        if (await panel.isVisible({ timeout: 1000 }).catch(() => false)) {
          // 最多翻 12 次月，把左侧/当前日历面板翻到 targetY 年 targetM 月
          for (let step = 0; step < 12; step++) {
            const headerTxt = await panel.innerText().catch(() => '');
            const ymMatch = headerTxt.match(/(20\d{2})\s*[年\-/.]\s*(\d{1,2})\s*月?/);
            if (!ymMatch) break;
            const curY = Number(ymMatch[1]);
            const curM = Number(ymMatch[2]);
            const diffMonths = (targetY - curY) * 12 + (targetM - curM);
            if (diffMonths === 0) break;
            const arrowSel =
              diffMonths < 0
                ? '[class*="prev-month"], [class*="header-prev"], button[aria-label*="上一月"], button:has-text("<")'
                : '[class*="next-month"], [class*="header-next"], button[aria-label*="下一月"], button:has-text(">")';
            const arrow = panel.locator(arrowSel).first();
            if (!(await arrow.isVisible({ timeout: 400 }).catch(() => false))) break;
            await arrow.click({ force: true }).catch(() => {});
            await page.waitForTimeout(300);
          }
          // 在当前月份单元格中依次点击 1 号与月末日（lastDay）
          const clickDayInPanel = async (dayNum: number) => {
            const cells = panel.locator(
              `td:not([class*="disabled"]):not([class*="outside"]):not([class*="other"]), [class*="day"]:not([class*="disabled"]):not([class*="outside"])`
            );
            const cCnt = await cells.count().catch(() => 0);
            for (let i = 0; i < cCnt; i++) {
              const txt = (await cells.nth(i).innerText().catch(() => '')).trim();
              if (txt === String(dayNum)) {
                await cells.nth(i).click({ force: true }).catch(() => {});
                await page.waitForTimeout(300);
                return true;
              }
            }
            return false;
          };
          await clickDayInPanel(1);
          await clickDayInPanel(lastDay);
          const okBtn = panel.locator('button:has-text("确定")').first();
          if (await okBtn.isVisible({ timeout: 400 }).catch(() => false)) {
            await okBtn.click({ force: true }).catch(() => {});
            await page.waitForTimeout(400);
          }
        }
        afterStart = await startInput.inputValue().catch(() => '');
        afterEnd = await endInput.inputValue().catch(() => '');
      }

      await appendTaskLog(
        taskId,
        `小红书结算时间区间：填前[${beforeStart} ~ ${beforeEnd}] → 填后[${afterStart} ~ ${afterEnd}]（目标 ${startDate} ~ ${endDate}）`
      );
    };

    await selectSettleTimeMode();
    await fillXhsSettlementDateRange();

    // 4. 点击「查询」并等待表格刷新
    const xq3 = await findFirstVisible(page, ['button:has-text("查询")']);
    if (xq3) {
      await xq3.loc.click({ force: true }).catch(() => {});
      await page.waitForTimeout(2500);
    }

    // 5. 趁主页面结算明细表格处于可见状态，先抓取页面上的本账期结算行合并入库（不限下单月份）
    const mergedFromPage = await scrapeSettlementTableIntoBatch(page, taskId, batchId, period);
    if (mergedFromPage > 0) {
      await appendTaskLog(taskId, `页面结算明细已合并 ${mergedFromPage} 条 ${period} 结算记录`);
    }

    // 6. 触发按当前查询条件导出结算订单明细
    const xe3 = await findFirstVisible(page, ['button:has-text("导出查询订单明细")', 'button:has-text("导出查询明细")', 'button:has-text("导出")']);
    if (xe3) {
      await xe3.loc.click({ force: true }).catch(() => {});
      await page.waitForTimeout(1800);
      const xok3 = await findFirstVisible(page, ['button:has-text("确定")', 'button:has-text("确认")']);
      if (xok3) {
        await xok3.loc.click({ force: true }).catch(() => {});
        await page.waitForTimeout(4000);
      }
    }

    // 7. 打开「历史报表」轮询等待刚触发的本账期（period）结算报表生成并下载
    //    注意：必须按「结算时间区间（YYYY-MM-DD ~ YYYY-MM-DD）」严格匹配目标月份，
    //    绝不能用 rowTxt.includes(`${period}-`)，否则在 12 月导出 11 月报表时，11 月报表的「导出时间 2026-12-11」会被误判成 12 月报表！
    const hist = await findFirstVisible(page, ['text=历史报表', 'button:has-text("历史报表")']);
    if (hist) {
      await hist.loc.click({ force: true }).catch(() => {});
      await page.waitForTimeout(3500);
      let chosenBtn: any = null;
      let chosenRangeText = '';
      let sampleRows: string[] = [];
      for (let round = 0; round < 12; round++) {
        const dlLinks = page.locator('a:has-text("下载"), button:has-text("下载"), span:text-is("下载")');
        const dlCnt = await dlLinks.count().catch(() => 0);
        let periodMatchBtn: any = null;
        let periodMatchRange = '';
        const roundSamples: string[] = [];
        for (let i = 0; i < Math.min(dlCnt, 15); i++) {
          const el = dlLinks.nth(i);
          if (!(await el.isVisible({ timeout: 400 }).catch(() => false))) continue;
          const rowTxt = await el
            .evaluate((node) => {
              let p: HTMLElement | null = node.parentElement;
              for (let d = 0; d < 6 && p; d++) {
                const t = p.innerText || '';
                if (t.includes('结算时间') || t.includes('报表-')) return t;
                p = p.parentElement;
              }
              return '';
            })
            .catch(() => '');
          const cleanTxt = rowTxt.replace(/\s+/g, ' ').trim();
          if (i < 4 && cleanTxt) roundSamples.push(cleanTxt.slice(0, 140));

          const isOrderSettle =
            (cleanTxt.includes('订单货款-导出订单') || cleanTxt.includes('结算订单明细')) &&
            !cleanTxt.includes('其他服务款');
          if (!isOrderSettle || !cleanTxt.includes('可下载')) continue;

          // 提取查询条件中的起止日期区间（兼容 2026-12-01 ~ 2026-12-31 以及当月截止到今天的 2026-12-01 ~ 2026-12-12）
          const rangeMatch = cleanTxt.match(
            /(20\d{2})[-/](\d{2})[-/](\d{2})(?:\s+\d{2}:\d{2}:\d{2})?\s*[~～至-]\s*(20\d{2})[-/](\d{2})[-/](\d{2})/
          );
          if (rangeMatch) {
            const rStart = `${rangeMatch[1]}-${rangeMatch[2]}-${rangeMatch[3]}`;
            const rEnd = `${rangeMatch[4]}-${rangeMatch[5]}-${rangeMatch[6]}`;
            if (rStart.startsWith(period) && rEnd.startsWith(period)) {
              periodMatchBtn = el;
              periodMatchRange = `${rStart} ~ ${rEnd}`;
              break;
            }
          }
        }
        sampleRows = roundSamples;
        if (periodMatchBtn) {
          chosenBtn = periodMatchBtn;
          chosenRangeText = periodMatchRange;
          break;
        }
        const refreshBtn = await findFirstVisible(page, ['button:has-text("刷新")', 'text=刷新']);
        if (refreshBtn) await refreshBtn.loc.click({ force: true }).catch(() => {});
        await page.waitForTimeout(3000);
      }

      if (chosenBtn) {
        await appendTaskLog(
          taskId,
          `已匹配小红书【订单货款-导出订单（${chosenRangeText || `${startDate} ~ ${endDate}`}）】精确月份报表，正在下载入库...`
        );
        await chosenBtn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(5000);
      } else {
        await appendTaskLog(
          taskId,
          `未在小红书历史报表中找到 ${period} 结算明细（已跳过其他月份旧报表；当前顶部行：${sampleRows.slice(0, 2).join(' || ') || '无'}）`
        );
      }
    }
  }
  void downloadedTypes;
}

export async function reconcileBatchById(batchId: string): Promise<{
  totalItems: number;
  confirmedRevenue: number;
  totalDiffAmount: number;
}> {
  const outcome = await reconcileBatch(batchId);
  return {
    totalItems: outcome.totalItems,
    confirmedRevenue: outcome.confirmedRevenue,
    totalDiffAmount: outcome.totalDiffAmount,
  };
}

export async function startRpaFetchTask(params: {
  channel: ChannelCode;
  period: string;
}): Promise<{ taskId: string; batchId: string }> {
  const { channel, period } = params;
  const meta = CHANNEL_RPA_PRESETS[channel];

  // 硬性限制：同一时间只允许运行一个平台的自动抓数任务，避免多平台并发抢占验证码/弹窗
  if (activeContexts.size > 0) {
    throw new Error('当前已有渠道正在执行抓数任务，系统限定一次仅运行一个平台，请等待当前任务完成或先停止后再启动下一个');
  }

  const [emailConfig, account] = await Promise.all([
    prisma.emailOtpConfig.findUnique({ where: { id: 'default' } }),
    prisma.platformAccount.findUnique({ where: { channel } }),
  ]);

  if (!emailConfig || !emailConfig.email || !emailConfig.authCode) {
    throw new Error('请先在「QQ 邮箱收码配置」中保存邮箱账号与 IMAP 授权码');
  }
  if (!account || !account.phone) {
    throw new Error(`请先在「电商平台账号配置」中配置 ${meta.name} 的登录手机号`);
  }

  const batch = await prisma.accountingBatch.upsert({
    where: { channel_period: { channel, period } },
    update: {},
    create: {
      channel,
      period,
      title: `${period} ${meta.name}月度核算`,
      remark: '通过全自动抓数引擎创建',
    },
  });

  if (batch.status === 'ARCHIVED') {
    throw new Error(`${batch.title} 已归档锁定，如需重新抓数请先解锁`);
  }

  const task = await prisma.rpaFetchTask.create({
    data: {
      channel,
      period,
      batchId: batch.id,
      status: 'RUNNING',
      currentStep: '启动后台静默抓数引擎',
      logsJson: [
        {
          time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
          message: `已启动 ${meta.name} ${period} 全自动抓数任务（后台静默模式：滑块与文件提取码全部自动处理，不再弹人工窗口）`,
        },
      ],
    },
  });
  taskProgressMap.set(task.id, 5);

  executeRpaFlow(task.id, batch.id, channel, period, account.phone, account.shopName || '舒氧旗舰店', {
    imapHost: emailConfig.imapHost,
    imapPort: emailConfig.imapPort,
    email: emailConfig.email,
    authCode: emailConfig.authCode,
  }).catch(async (err) => {
    await appendTaskLog(task.id, `任务异常终止：${err.message}`, {
      status: 'FAILED',
      currentStep: `执行失败：${err.message}`,
      errorMessage: err.message,
      finishedAt: new Date(),
    });
  });

  return { taskId: task.id, batchId: batch.id };
}

/**
 * 自动补齐上月结转（期初应收 / 期初资金 / 上月未结清订单）。
 *
 * 财务口径要求本月「期初应收账款 = 上月调整后期末应收」，所以系统自己去把上月账期
 * 抓一遍并勾稽完，本月直接继承，不需要人手工上传 10 月底表。
 * 只在「上月账期不存在或还没勾稽」时触发，且失败不影响本月继续（只是期初为 0 + 日志告警）。
 */
async function ensurePreviousPeriodReady(
  page: Page,
  channel: ChannelCode,
  period: string,
  taskId: string,
  imapConfig: ImapConfigInput,
  shopName: string,
  phone: string
): Promise<void> {
  try {
    // 若当前账期已通过人工上传「上月结转底表」（openingSource = CARRY_IMPORT），直接尊重人工底表，
    // 不再去自动补抓/重算上月，避免覆盖人工表的期初应收和上月备注遗留订单池。
    const curBatch = await prisma.accountingBatch.findUnique({
      where: { channel_period: { channel, period } },
      include: { monthlySummary: true },
    });
    if (curBatch?.monthlySummary?.openingSource === 'CARRY_IMPORT') {
      await appendTaskLog(
        taskId,
        `检测到本期（${period}）已导入上月人工结转底表（期初应收 ¥${Number(
          curBatch.monthlySummary.openingReceivable ?? 0
        ).toFixed(2)}），跳过上月自动补抓，直接使用人工底表承接期初与上月备注`,
        { progress: 12 }
      );
      return;
    }

    const [y, m] = period.split('-').map(Number);
    const prevPeriod = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    const prevBatch = await prisma.accountingBatch.findUnique({
      where: { channel_period: { channel, period: prevPeriod } },
      include: { monthlySummary: true },
    });
    if (prevBatch?.monthlySummary) {
      await appendTaskLog(
        taskId,
        `检测到上月账期 ${prevPeriod} 已完成勾稽，本月期初将自动继承其「调整后应收账款」与「资金账户期末余额」`,
        { progress: 12 }
      );
      return;
    }

    await appendTaskLog(
      taskId,
      `上月账期 ${prevPeriod} 尚未核算：正在自动抓取并勾稽该月数据，用于承接本月期初（无需人工上传结转底表）...`,
      { status: 'RUNNING', currentStep: `自动补抓上月（${prevPeriod}）结转数据`, progress: 10 }
    );

    const prevBatchRow = await prisma.accountingBatch.upsert({
      where: { channel_period: { channel, period: prevPeriod } },
      update: {},
      create: { channel, period: prevPeriod, title: `${prevPeriod} 自动结转底表`, remark: '系统自动补抓，用于本月期初承接' },
    });

    const prevDownloaded = new Set<string>();
    downloadTargetOverride = { batchId: prevBatchRow.id, types: prevDownloaded };
    const prevRequired = channel === 'YOUZAN' ? ['ORDER', 'FUND'] : ['ORDER', 'FUND', 'SETTLEMENT'];

    // 上月报表偶尔会卡在「加密表提取码未到 / 下载慢」，自动再来一轮，不让人去补
    for (let prevTry = 1; prevTry <= 2; prevTry++) {
      if (cancelledTasks.has(taskId)) break;
      await runChannelAutoExports({
        page,
        channel,
        period: prevPeriod,
        shopName,
        taskId,
        imapConfig,
        batchId: prevBatchRow.id,
        phone,
        downloadedTypes: prevDownloaded,
      });
      const waitUntil = Date.now() + 90_000;
      while (Date.now() < waitUntil) {
        if (prevRequired.every((t) => prevDownloaded.has(t))) break;
        await page.waitForTimeout(2000);
      }
      if (prevRequired.every((t) => prevDownloaded.has(t))) break;
      if (prevTry === 1) {
        await appendTaskLog(
          taskId,
          `上月（${prevPeriod}）报表未抓全（已有：${[...prevDownloaded].join(', ') || '无'}），正在自动重试一轮...`
        );
        await page.waitForTimeout(3000);
      }
    }
    downloadTargetOverride = null;

    const prevDone = await prisma.accountingBatch.findUnique({ where: { id: prevBatchRow.id } });
    if (prevDone && prevDone.orderCount > 0 && prevDone.fundCount > 0) {
      const rec = await reconcileBatchById(prevBatchRow.id);
      await appendTaskLog(
        taskId,
        `上月（${prevPeriod}）已自动勾稽完成：${rec.totalItems} 单，调整后期末应收/资金期末余额将作为本月期初（确认收入 ¥${rec.confirmedRevenue.toFixed(2)}）`,
        { progress: 14 }
      );
    } else {
      await appendTaskLog(
        taskId,
        `上月（${prevPeriod}）自动补抓未取到完整报表，本月期初将退化为 0（如需精确结转，请稍后重跑一次本渠道）`
      );
    }
  } catch (error: any) {
    await appendTaskLog(
      taskId,
      `自动补抓上月结转失败（${error?.message || error}），本月期初暂按 0 处理，不影响本月抓数`
    );
  }
}

async function executeRpaFlow(
  taskId: string,
  batchId: string,
  channel: ChannelCode,
  period: string,
  phone: string,
  shopName: string,
  imapConfig: ImapConfigInput
) {
  const profileDir = getProfileDir(channel);
  const downloadDir = getDownloadDir(channel, period);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  const downloadedSummary: Array<{ fileType: string; fileName: string; count: number }> = [];
  const downloadedTypes = new Set<string>();
  const requiredTypes = channel === 'YOUZAN' ? ['ORDER', 'FUND'] : ['ORDER', 'FUND', 'SETTLEMENT'];

  // 三渠道统一后台静默（headless: true）运行；兼容 Windows Chrome/Edge 与 Ubuntu Linux Google Chrome / Playwright Chromium
  const commonLaunchOpts = {
    headless: true,
    acceptDownloads: true,
    viewport: VIEWPORT,
    args: [
      '--disable-blink-features=AutomationControlled',
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    ],
  };
  const customChrome = (process.env.CHROME_EXECUTABLE_PATH || '').trim();
  let context: BrowserContext;
  if (customChrome && fs.existsSync(customChrome)) {
    context = await chromium.launchPersistentContext(profileDir, {
      ...commonLaunchOpts,
      executablePath: customChrome,
    });
  } else {
    try {
      context = await chromium.launchPersistentContext(profileDir, {
        ...commonLaunchOpts,
        channel: 'chrome',
      });
    } catch {
      try {
        context = await chromium.launchPersistentContext(profileDir, {
          ...commonLaunchOpts,
          channel: 'msedge',
        });
      } catch {
        context = await chromium.launchPersistentContext(profileDir, commonLaunchOpts);
      }
    }
  }
  const closeBrowser = async () => {
    await context.close().catch(() => {});
  };

  activeContexts.set(taskId, context);
  activeClosers.set(taskId, closeBrowser);

  try {
    const page = context.pages()[0] || (await context.newPage());
    activePages.set(taskId, page);

    // 整个流程期间常驻监听滑块：一出现就自动识别 + 真人轨迹拖动，不再依赖人工小窗
    startSliderWatcher(page, taskId);
    if (sliderAutoEnabled()) {
      await appendTaskLog(taskId, '滑块自动化已启用（缺口识别 + 真人轨迹库 ' +
        `${trajectorySummary()}），验证码将全部由后台自动通过。`);
    }

    const handleDownload = async (download: Download) => {
      const suggested = download.suggestedFilename();
      // 补抓上月时，下载的报表要入到上月账期，不能污染本月
      const targetBatchId = downloadTargetOverride?.batchId ?? batchId;
      const targetTypes = downloadTargetOverride?.types ?? downloadedTypes;
      const savePath = path.join(downloadDir, `${Date.now()}_${suggested}`);
      await download.saveAs(savePath);
      await appendTaskLog(taskId, `已自动捕获报表：${suggested}，正在解析入库...`);

      try {
        let imported;
        try {
          imported = await importDownloadedFileToBatch(targetBatchId, channel, savePath, suggested);
        } catch (err: any) {
          if (channel === 'KUAISHOU' && String(err.message).includes('加密')) {
            await appendTaskLog(taskId, '检测到快手加密订单表，正从 QQ 邮箱自动获取提取码解密...');
            // 只认「提取码」邮件，且从现在往前找（不能用 15 分钟窗口，
            // 否则会把刚才的登录短信验证码当成文件密码，解密必然失败）
            let imported2: any = null;
            let lastError: any = null;
            for (let tryIdx = 1; tryIdx <= 2; tryIdx++) {
              const pwdTrigger = new Date();
              try {
                const otp = await pollLatestVerificationCode(imapConfig, {
                  platformKeywords: ['提取码'],
                  mustInclude: ['提取码'],
                  sinceDate: pwdTrigger,
                  timeoutMs: 60_000,
                });
                await appendTaskLog(taskId, `已取到快手文件提取码：${otp.code}，正在解密订单表（第 ${tryIdx}/2 次）...`);
                imported2 = await importDownloadedFileToBatch(targetBatchId, channel, savePath, suggested, otp.code);
                break;
              } catch (pwdErr: any) {
                lastError = pwdErr;
                await appendTaskLog(
                  taskId,
                  `第 ${tryIdx}/2 次解密未成功（${pwdErr?.message || pwdErr}），将重新获取提取码再试...`
                );
                await page.waitForTimeout(2000);
              }
            }
            if (!imported2) throw lastError || new Error('快手订单表解密失败');
            imported = imported2;
          } else {
            throw err;
          }
        }

        // 忽略小红书误下的“其他服务款项结算明细”空表，避免覆盖或误判结算明细已齐
        if (channel === 'XIAOHONGSHU' && imported.fileType === 'SETTLEMENT' && imported.count === 0 && suggested.includes('其他服务')) {
          await appendTaskLog(taskId, `忽略空表 ${suggested}（非订单结算明细），继续匹配正确报表...`);
          return;
        }

        targetTypes.add(imported.fileType);
        const idx = downloadedSummary.findIndex((d) => d.fileType === imported.fileType);
        if (idx >= 0) downloadedSummary[idx] = imported;
        else downloadedSummary.push(imported);

        const pct = Math.min(88, 45 + Math.round((downloadedTypes.size / requiredTypes.length) * 40));
        await appendTaskLog(
          taskId,
          `已自动入库 [${imported.fileType}]：${imported.fileName}（${imported.count} 条）`,
          { downloadedJson: downloadedSummary, progress: pct }
        );
      } catch (err: any) {
        await appendTaskLog(taskId, `文件 ${suggested} 入库失败：${err.message}`);
      }
    };

    context.on('page', (newPage) => {
      newPage.on('download', handleDownload);
      // 忽略“用户协议/规则中心”等无关说明弹窗页，避免抢占可视化画面
      newPage.waitForLoadState('domcontentloaded').then(() => {
        const u = newPage.url();
        if (u.includes('/rule/') || u.includes('agreement') || u.includes('privacy')) {
          newPage.close().catch(() => {});
        } else {
          activePages.set(taskId, newPage);
        }
      }).catch(() => {});
    });
    page.on('download', handleDownload);

    // 步骤 1：自动登录（遇滑块由后台自动求解，全部通过后继续，无需人工）
    // 跳出登录页说明没登录成功：最多自动重登 3 轮（每轮重新走「短信登录→收码→提交」），
    // 只有 3 轮都失败才转人工，避免登录页偶发跳转就卡住等人。
    const stillOnLoginPage = async (): Promise<boolean> => {
      const url = page.url();
      if (/login|account\.|passport/i.test(url)) return true;
      const loginForm = await findFirstVisible(page, [
        'text=短信登录',
        'text=验证码登录',
        'text=扫码登录',
        'text=快手商家账号登录',
        'button:has-text("发送验证码")',
        'span:has-text("发送验证码")',
      ]);
      return Boolean(loginForm);
    };

    for (let loginRound = 1; loginRound <= 3; loginRound++) {
      if (cancelledTasks.has(taskId)) throw new Error('任务已被用户取消');
      await performSmsLoginIfNeeded(page, channel, phone, shopName, imapConfig, taskId);
      await page.waitForTimeout(2500);
      if (!(await stillOnLoginPage())) break;
      if (loginRound === 3) {
        await appendTaskLog(
          taskId,
          '连续 3 轮自动登录后仍停留在登录页（多为短信未收到或被风控），已转为人工接管窗口',
          { status: 'WAITING_CAPTCHA', currentStep: '自动登录未成功，请人工完成一次登录', progress: 20 }
        );
      } else {
        await appendTaskLog(taskId, `第 ${loginRound}/3 轮登录后仍在登录页，正在自动重新登录（重新获取短信验证码）...`, {
          status: 'RUNNING',
          currentStep: `自动重试登录（${loginRound}/3）`,
          progress: 18,
        });
      }
    }

    // 步骤 1.5：登录成功后，自动补齐「上月结转」（期初应收/资金 + 上月未结清订单）
    await ensurePreviousPeriodReady(page, channel, period, taskId, imapConfig, shopName, phone);

    // 步骤 2：全自动按 SOP 依次导出该渠道全部报表
    await runChannelAutoExports({ page, channel, period, shopName, taskId, imapConfig, batchId, phone, downloadedTypes });

    // 若自动点击后尚有报表未落盘，短暂等待下载完成（期间继续自动处理可能出现的滑块）
    const waitDownloadDeadline = Date.now() + 90_000;
    while (Date.now() < waitDownloadDeadline) {
      if (cancelledTasks.has(taskId)) throw new Error('任务已被用户取消');
      if (requiredTypes.every((t) => downloadedTypes.has(t))) break;
      if (await sliderChallengePresent(page)) {
        await autoSolveSlider(page, taskId, { attempts: 2, rounds: 1, silent: true });
      }
      await page.waitForTimeout(2000);
    }

    // 步骤 3：自动执行三单勾稽并返回结果
    const updatedBatch = await prisma.accountingBatch.findUnique({ where: { id: batchId } });
    if (updatedBatch && updatedBatch.orderCount > 0 && updatedBatch.fundCount > 0) {
      await appendTaskLog(taskId, '报表已集齐，正在自动执行【发货v收款】三单勾稽...', {
        status: 'RUNNING',
        currentStep: '正在执行三单自动勾稽',
        progress: 92,
      });
      const rec = await reconcileBatchById(batchId);
      await appendTaskLog(
        taskId,
        `全流程自动完成！共核对 ${rec.totalItems} 单，确认收入 ¥${rec.confirmedRevenue.toFixed(2)}，未平差异 ¥${rec.totalDiffAmount.toFixed(2)}。`,
        {
          status: 'SUCCESS',
          currentStep: `已完成：${rec.totalItems} 单 | 确认收入 ¥${rec.confirmedRevenue.toFixed(2)} | 差异 ¥${rec.totalDiffAmount.toFixed(2)}`,
          progress: 100,
          finishedAt: new Date(),
        }
      );
    } else {
      const typeLabelMap: Record<string, string> = {
        ORDER: '订单明细',
        FUND: '资金/对账单明细',
        SETTLEMENT: '结算明细',
      };
      const missingLabels = requiredTypes
        .filter((t) => !downloadedTypes.has(t))
        .map((t) => typeLabelMap[t] || t)
        .join('、');

      // 缺报表先自己补：重新点一遍导出/下载（例如快手加密表解密失败、下载还没落盘），
      // 全程保持 RUNNING 状态，不弹人工窗口。补 3 轮还不行才交人工。
      await appendTaskLog(
        taskId,
        `缺少【${missingLabels || '部分报表'}】，先由后台自动重试导出（不弹窗），请稍候...`,
        { status: 'RUNNING', currentStep: `后台自动补导出：${missingLabels}`, progress: 72 }
      );
      for (let retry = 1; retry <= 3; retry++) {
        if (cancelledTasks.has(taskId)) throw new Error('任务已被用户取消');
        if (requiredTypes.every((t) => downloadedTypes.has(t))) break;
        await page.waitForTimeout(6000);
        await appendTaskLog(taskId, `第 ${retry}/3 轮自动补导出：${missingLabels}`, { progress: 72 + retry * 2 });
        try {
          await runChannelAutoExports({ page, channel, period, shopName, taskId, imapConfig, batchId, phone, downloadedTypes });
        } catch (err: any) {
          await appendTaskLog(taskId, `第 ${retry}/3 轮自动补导出未成功：${err?.message || err}`);
        }
        const waitUntil = Date.now() + 25_000;
        while (Date.now() < waitUntil) {
          if (requiredTypes.every((t) => downloadedTypes.has(t))) break;
          await page.waitForTimeout(2000);
        }
      }

      if (requiredTypes.every((t) => downloadedTypes.has(t))) {
        const rec = await reconcileBatchById(batchId);
        await appendTaskLog(
          taskId,
          `后台自动补导出成功并已自动勾稽！共 ${rec.totalItems} 单，确认收入 ¥${rec.confirmedRevenue.toFixed(2)}，差异 ¥${rec.totalDiffAmount.toFixed(2)}。`,
          {
            status: 'SUCCESS',
            currentStep: `已完成：${rec.totalItems} 单 | 确认收入 ¥${rec.confirmedRevenue.toFixed(2)}`,
            progress: 100,
            finishedAt: new Date(),
          }
        );
        return;
      }

      await appendTaskLog(
        taskId,
        `多轮自动补导出仍未成功，缺少【${missingLabels || '部分报表'}】（已入库：${Array.from(downloadedTypes).join(', ') || '无'}），已转为可人工接管的窗口。`,
        {
          status: 'WAITING_CAPTCHA',
          currentStep: `待补点下载：${missingLabels || '剩余报表'}（点完下载自动继续）`,
          progress: 75,
        }
      );
      // 保留会话 8 分钟供用户在前端可视化画面接管补点或点击「继续自动执行」
      const takeoverDeadline = Date.now() + 8 * 60_000;
      while (Date.now() < takeoverDeadline) {
        if (cancelledTasks.has(taskId)) break;

        if (resumeSignals.has(taskId)) {
          resumeSignals.delete(taskId);
          await appendTaskLog(taskId, '收到「继续自动执行」指令，正在重新执行未完成的 SOP 报表导出...', {
            status: 'RUNNING',
            currentStep: '正在重新自动导出剩余报表',
            progress: 55,
          });
          await runChannelAutoExports({ page, channel, period, shopName, taskId, imapConfig, batchId, phone, downloadedTypes });
          const retryWait = Date.now() + 25_000;
          while (Date.now() < retryWait) {
            if (cancelledTasks.has(taskId)) break;
            if (requiredTypes.every((t) => downloadedTypes.has(t))) break;
            await page.waitForTimeout(1500);
          }
          const latestBatch = await prisma.accountingBatch.findUnique({ where: { id: batchId } });
          if (latestBatch && latestBatch.orderCount > 0 && latestBatch.fundCount > 0 && requiredTypes.every((t) => downloadedTypes.has(t))) {
            const rec = await reconcileBatchById(batchId);
            await appendTaskLog(
              taskId,
              `继续执行完成并已自动勾稽！共 ${rec.totalItems} 单，确认收入 ¥${rec.confirmedRevenue.toFixed(2)}，差异 ¥${rec.totalDiffAmount.toFixed(2)}。`,
              {
                status: 'SUCCESS',
                currentStep: `已完成：${rec.totalItems} 单 | 确认收入 ¥${rec.confirmedRevenue.toFixed(2)}`,
                progress: 100,
                finishedAt: new Date(),
              }
            );
            break;
          }
          await appendTaskLog(
            taskId,
            `本轮继续执行结束（已入库：${Array.from(downloadedTypes).join(', ') || '无'}），如仍有缺失可在画面补点后再次点击「继续自动执行」或「立即执行三单勾稽」。`,
            {
              status: 'WAITING_CAPTCHA',
              currentStep: '部分报表待补点导出（可点击继续自动执行）',
              progress: 75,
            }
          );
        }

        if (requiredTypes.every((t) => downloadedTypes.has(t))) {
          const rec = await reconcileBatchById(batchId);
          await appendTaskLog(
            taskId,
            `接管补点完成并已自动勾稽！共 ${rec.totalItems} 单，确认收入 ¥${rec.confirmedRevenue.toFixed(2)}。`,
            {
              status: 'SUCCESS',
              currentStep: `已完成：${rec.totalItems} 单 | 确认收入 ¥${rec.confirmedRevenue.toFixed(2)}`,
              progress: 100,
              finishedAt: new Date(),
            }
          );
          break;
        }

        // 滑块由后台监听器全自动处理；这里再补一次「静默自动滑」，仍不通过才需要人工
        if (await sliderChallengePresent(page)) {
          await autoSolveSlider(page, taskId, { attempts: 2, rounds: 1, silent: true });
        }

        // 快手订单导出记录页：如果弹窗刚确认完（弹窗已消失）但尚未点“下载报表”，自动补点一次“下载报表”立刻继续！
        if (
          channel === 'KUAISHOU' &&
          !downloadedTypes.has('ORDER') &&
          page.url().includes('/order/exportList')
        ) {
          const modalOpen = await findFirstVisible(page, ['.ant-modal-content', '.ant-modal-confirm']);
          if (!modalOpen) {
            const autoDl = await findFirstVisible(page, ['text=下载报表']);
            if (autoDl) {
              await autoDl.loc.click({ force: true }).catch(() => {});
              await page.waitForTimeout(4000);
            }
          }
        }
        await page.waitForTimeout(2000);
      }
    }
  } finally {
    stopSliderWatcher(taskId);
    sliderBusy.delete(taskId);
    sliderEvidenceDumped.delete(taskId);
    activePages.delete(taskId);
    activeContexts.delete(taskId);
    const closer = activeClosers.get(taskId);
    activeClosers.delete(taskId);
    cancelledTasks.delete(taskId);
    resumeSignals.delete(taskId);
    if (closer) {
      await closer().catch(() => {});
    } else {
      await context.close().catch(() => {});
    }
  }
}

/**
 * 现场诊断滑块（排查用）：返回定位到的元素、取图尺寸、各判据分数与拖动距离，
 * 并把背景图/拼图/标注图落盘到 backend/.rpa-debug/。
 * 调试期间会临时暂停后台自动拖动 45 秒，避免刚截完图画面就被拖走。
 */
export async function debugRpaTaskSlider(taskId: string): Promise<any> {
  const page = activePages.get(taskId);
  if (!page || page.isClosed()) {
    throw new Error('当前任务的浏览器会话已关闭');
  }
  sliderBusy.add(taskId);
  setTimeout(() => sliderBusy.delete(taskId), 45_000).unref?.();
  const outDir = path.resolve(process.cwd(), '.rpa-debug');
  return debugSliderChallenge(page, outDir);
}

/**
 * 手动触发一次「全自动过滑块」（前端按钮 / 排查用）。
 * 正常流程里由后台监听器自动调用，不需要人工点。
 */
export async function solveRpaTaskSlider(
  taskId: string
): Promise<{ solved: boolean; note: string; attempts: number }> {
  const page = activePages.get(taskId);
  if (!page || page.isClosed()) {
    throw new Error('当前任务的浏览器会话已关闭');
  }
  if (!sliderAutoEnabled()) {
    throw new Error('滑块自动化已被环境变量 SLIDER_AUTO=0 关闭');
  }
  if (sliderBusy.has(taskId)) {
    return { solved: false, note: '后台正在自动处理这个滑块，请稍等几秒再看结果', attempts: 0 };
  }
  const report = await autoSolveSliderChallenge(page, {
    attempts: 3,
    rounds: 2,
    onLog: (message: string) => appendTaskLog(taskId, `【滑块自动化】${message}`),
  });
  if (!report) {
    await appendTaskLog(taskId, '当前页面没有检测到滑块验证码。');
    return { solved: false, note: '页面未检测到滑块', attempts: 0 };
  }
  await appendTaskLog(
    taskId,
    report.solved
      ? `滑块自动求解成功（${report.attempts.length} 次尝试）。`
      : `滑块自动求解未通过（${report.attempts.length} 次尝试），可人工在小窗补一次。`
  );
  return { solved: report.solved, note: report.note, attempts: report.attempts.length };
}

export async function resumeRpaFetchTask(taskId: string): Promise<void> {
  const page = activePages.get(taskId);
  if (!page || page.isClosed()) {
    throw new Error('当前任务的浏览器会话已关闭，请重新启动抓数任务');
  }
  resumeSignals.add(taskId);
  await appendTaskLog(taskId, '已触发「继续自动执行」，系统即将恢复后续自动化步骤...', {
    status: 'RUNNING',
    currentStep: '正在恢复自动执行...',
  });
}

export async function cancelRpaFetchTask(taskId: string): Promise<void> {
  cancelledTasks.add(taskId);
  stopSliderWatcher(taskId);
  sliderBusy.delete(taskId);
  sliderEvidenceDumped.delete(taskId);
  activePages.delete(taskId);
  taskProgressMap.delete(taskId);
  const closer = activeClosers.get(taskId);
  activeClosers.delete(taskId);
  const ctx = activeContexts.get(taskId);
  activeContexts.delete(taskId);
  if (closer) {
    await closer().catch(() => {});
  } else if (ctx) {
    await ctx.close().catch(() => {});
  }
  await prisma.rpaFetchTask.update({
    where: { id: taskId },
    data: { status: 'CANCELLED', currentStep: '已手动停止', finishedAt: new Date() },
  });
}

export async function getTaskScreenshot(
  taskId: string
): Promise<{ buffer: Buffer; url: string; viewport: { width: number; height: number } } | null> {
  const page = activePages.get(taskId);
  if (!page || page.isClosed()) return null;
  const buffer = await page.screenshot({ type: 'jpeg', quality: 72 });
  return { buffer, url: page.url(), viewport: VIEWPORT };
}

export async function createTaskMjpegStream(
  taskId: string
): Promise<{ stream: PassThrough; stop: () => void } | null> {
  const page = activePages.get(taskId);
  const ctx = activeContexts.get(taskId);
  if (!page || page.isClosed() || !ctx) return null;

  const stream = new PassThrough();
  const cdp = await ctx.newCDPSession(page);
  let stopped = false;

  const pushFrame = (buf: Buffer) => {
    if (stopped || stream.destroyed) return;
    stream.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`);
    stream.write(buf);
    stream.write('\r\n');
  };

  // 先推送首帧，确保打开窗口 0ms 见画面
  const initialBuf = await page.screenshot({ type: 'jpeg', quality: 68 }).catch(() => null);
  if (initialBuf) pushFrame(initialBuf);

  cdp.on('Page.screencastFrame', async (event: any) => {
    if (stopped) return;
    try {
      pushFrame(Buffer.from(event.data, 'base64'));
      await cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
    } catch {
      // ignore
    }
  });

  await cdp
    .send('Page.startScreencast', {
      format: 'jpeg',
      quality: 68,
      maxWidth: VIEWPORT.width,
      maxHeight: VIEWPORT.height,
      everyNthFrame: 1,
    })
    .catch(() => {});

  const stop = () => {
    if (stopped) return;
    stopped = true;
    cdp.send('Page.stopScreencast').catch(() => {});
    cdp.detach().catch(() => {});
    if (!stream.destroyed) stream.end();
  };

  page.once('close', stop);
  return { stream, stop };
}

export async function interactWithTaskPage(
  taskId: string,
  action: {
    type: 'click' | 'mousedown' | 'mousemove' | 'mouseup' | 'drag' | 'type' | 'key' | 'wheel' | 'goto';
    x?: number;
    y?: number;
    endX?: number;
    endY?: number;
    points?: Array<{ x: number; y: number }>;
    text?: string;
    key?: string;
    deltaY?: number;
    url?: string;
  }
): Promise<{ url: string }> {
  const page = activePages.get(taskId);
  if (!page || page.isClosed()) {
    throw new Error('当前任务的浏览器会话已关闭');
  }

  if (action.type === 'mousedown' && action.x !== undefined && action.y !== undefined) {
    await page.mouse.move(action.x, action.y);
    await page.mouse.down();
    return { url: page.url() };
  } else if (action.type === 'mousemove' && action.x !== undefined && action.y !== undefined) {
    await page.mouse.move(action.x, action.y);
    return { url: page.url() };
  } else if (action.type === 'mouseup') {
    if (action.x !== undefined && action.y !== undefined) {
      await page.mouse.move(action.x, action.y);
    }
    await page.mouse.up();
    return { url: page.url() };
  } else if (action.type === 'click' && action.x !== undefined && action.y !== undefined) {
    await page.mouse.click(action.x, action.y);
  } else if (
    action.type === 'drag' &&
    action.x !== undefined &&
    action.y !== undefined &&
    action.endX !== undefined &&
    action.endY !== undefined
  ) {
    await page.mouse.move(action.x, action.y);
    await page.mouse.down();
    if (Array.isArray(action.points) && action.points.length > 1) {
      for (const pt of action.points) {
        await page.mouse.move(pt.x, pt.y);
        await page.waitForTimeout(18);
      }
    } else {
      await page.mouse.move(action.endX, action.endY, { steps: 20 });
    }
    await page.mouse.up();
  } else if (action.type === 'type' && action.text) {
    await page.keyboard.type(action.text, { delay: 30 });
  } else if (action.type === 'key' && action.key) {
    await page.keyboard.press(action.key);
  } else if (action.type === 'wheel') {
    await page.mouse.wheel(0, action.deltaY ?? 300);
  } else if (action.type === 'goto' && action.url) {
    await page.goto(action.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  }

  await page.waitForTimeout(200);
  return { url: page.url() };
}

export async function navigateTaskToPreset(
  taskId: string,
  target: 'ORDER' | 'ORDER_EXPORT' | 'FUND' | 'SETTLEMENT'
): Promise<{ url: string }> {
  const task = await prisma.rpaFetchTask.findUnique({ where: { id: taskId } });
  const page = activePages.get(taskId);
  if (!task || !page || page.isClosed()) {
    throw new Error('当前任务的浏览器会话未运行');
  }
  const preset = CHANNEL_RPA_PRESETS[task.channel as ChannelCode];
  const targetUrl =
    target === 'ORDER'
      ? preset.orderUrl
      : target === 'ORDER_EXPORT'
      ? preset.orderExportListUrl || preset.orderUrl
      : target === 'FUND'
      ? preset.fundUrl
      : preset.settlementUrl || preset.fundUrl;

  await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await appendTaskLog(taskId, `已快捷跳转至 [${target}] 页面：${targetUrl}`);
  return { url: page.url() };
}

export async function fetchAndFillOtpForTask(taskId: string): Promise<{ code: string; subject: string }> {
  const task = await prisma.rpaFetchTask.findUnique({ where: { id: taskId } });
  const emailConfig = await prisma.emailOtpConfig.findUnique({ where: { id: 'default' } });
  if (!task || !emailConfig) {
    throw new Error('任务或 QQ 邮箱配置不存在');
  }

  const meta = CHANNEL_RPA_PRESETS[task.channel as ChannelCode];
  const otp = await pollLatestVerificationCode(
    {
      imapHost: emailConfig.imapHost,
      imapPort: emailConfig.imapPort,
      email: emailConfig.email,
      authCode: emailConfig.authCode,
    },
    {
      platformKeywords: meta?.keywords || ['验证码'],
      sinceDate: new Date(Date.now() - 5 * 60_000),
      timeoutMs: 15_000,
      pollIntervalMs: 2_500,
    }
  );

  const page = activePages.get(taskId);
  if (page && !page.isClosed()) {
    const codeFound = await findFirstVisible(page, [
      'input[placeholder*="短信验证码"]',
      'input[placeholder*="验证码"]',
      'input[name*="code"]',
      'input[maxlength="6"]',
    ]);
    if (codeFound) {
      await codeFound.loc.fill(otp.code).catch(() => {});
    } else {
      await page.keyboard.type(otp.code, { delay: 30 }).catch(() => {});
    }
  }

  await appendTaskLog(taskId, `已从 QQ 邮箱提取并填入验证码：${otp.code}（${otp.subject}）`);
  return { code: otp.code, subject: otp.subject };
}
