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
import { runReconciliationEngine } from './reconciliationEngine';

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
  await prisma.$transaction([
    prisma.settlementRecord.deleteMany({ where: { batchId } }),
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
      data: { settlementFileName: extractedName, settlementCount: parsed.length, status: 'IMPORTED' },
    }),
  ]);
  return { fileType, count: parsed.length, fileName: extractedName };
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

  const phoneFound = await findFirstVisible(page, [
    'input[placeholder*="请输入手机号"]',
    'input[placeholder*="手机号"]',
    'input[placeholder*="手机"]',
    'input[type="tel"]',
    'input[name*="phone"]',
    'input[name*="mobile"]',
  ]);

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
    await appendTaskLog(
      taskId,
      '检测到需要滑块/安全验证！请在桌面弹出的独立 Chrome 浏览器窗口中向右拖动滑块，验证通过且进入倒计时后系统将自动继续。',
      { status: 'WAITING_CAPTCHA', currentStep: '需要滑块验证（请在独立 Chrome 窗口拖动滑块）', progress: 20 }
    );
    // 等待用户完成滑块且短信倒计时真正启动（若滑块失败返回“非法token”且“获取验证码”仍在，不抢跑）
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
    await appendTaskLog(
      taskId,
      '未自动定位到发送按钮，已弹出可视化页面，请在画面中完成登录操作，通过后将自动继续。',
      { status: 'WAITING_CAPTCHA', currentStep: '等待可视化页面完成登录', progress: 20 }
    );
  }

  if (clickedSend) {
    try {
      const otp = await pollLatestVerificationCode(imapConfig, {
        platformKeywords: meta.keywords,
        sinceDate: triggerTime,
        timeoutMs: 120_000,
        pollIntervalMs: 3_000,
      });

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
    } catch (err: any) {
      await appendTaskLog(
        taskId,
        `自动收码超时（${err.message}），请在弹出的可视化页面手动完成登录。`,
        { status: 'WAITING_CAPTCHA', currentStep: '等待人工完成登录', progress: 22 }
      );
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
  page: Page;
  channel: ChannelCode;
  period: string;
  shopName: string;
  taskId: string;
  imapConfig: ImapConfigInput;
  downloadedTypes: Set<string>;
}) {
  const { page, channel, period, shopName, taskId, imapConfig, downloadedTypes } = params;
  const meta = CHANNEL_RPA_PRESETS[channel];
  const { startDate, endDate } = getPeriodDateRange(period);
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

        // 优先查找匹配当前账期 startDate（如 2026-11-01）的卡片里的“下载自定义报表：订单维度”按钮
        const findMatchingDownloadBtn = async () => {
          const dlButtons = page.getByText('下载自定义报表');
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
            if (ancestorText.includes(startDate)) {
              return btn;
            }
          }
          if (cnt > 0 && (await dlButtons.first().isVisible({ timeout: 500 }).catch(() => false))) {
            return dlButtons.first();
          }
          return null;
        };

        let targetBtn = await findMatchingDownloadBtn();
        if (!targetBtn) {
          const fallback = await findFirstVisible(page, [
            'button:has-text("下载报表")',
            'a:has-text("下载报表")',
            'a:text-is("下载")',
            'button:text-is("下载")',
          ]);
          targetBtn = fallback?.loc || null;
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

          // 检测点“获取验证码”后是否弹出滑块/安全校验（或按钮仍未进入倒计时）
          const dlNeedCaptcha =
            (await hasVisibleCaptcha(page)) ||
            (await sendCodeBtn.isVisible({ timeout: 500 }).catch(() => false));
          if (dlNeedCaptcha) {
            await page.bringToFront().catch(() => {});
            await appendTaskLog(
              taskId,
              '有赞下载订单报表需要滑块/短信校验，请直接在弹出的独立 Chrome 浏览器窗口中完成点击/滑块，通过后系统将自动收码并跑完剩余全部步骤。',
              { status: 'WAITING_CAPTCHA', currentStep: '有赞下载报表需要滑块验证（请在独立Chrome窗口操作）', progress: 50 }
            );
            const dlCapDeadline = Date.now() + 180_000;
            while (Date.now() < dlCapDeadline) {
              if (cancelledTasks.has(taskId)) throw new Error('任务已被用户取消');
              if (resumeSignals.has(taskId)) {
                resumeSignals.delete(taskId);
                break;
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
      let hasExistingForPeriod = false;
      if (meta.orderExportListUrl) {
        await page.goto(meta.orderExportListUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
        await page.waitForTimeout(3000);
        const bodyTxt = await page.evaluate(() => document.body.innerText).catch(() => '');
        hasExistingForPeriod = bodyTxt.includes(startDate) && bodyTxt.includes('下载自定义报表');
      }

      if (!hasExistingForPeriod) {
        await page.goto(meta.orderUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
        await page.waitForTimeout(3000);
        if (page.url().includes('/shop-list')) {
          await ensureYouzanShopEntered(page, taskId, shopName);
          await page.goto(meta.orderUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
          await page.waitForTimeout(3000);
        }
        await tryFillDateRange(page, startDt, endDt);
        const filterBtn = await findFirstVisible(page, ['button:has-text("筛选")', 'button:has-text("查询")']);
        if (filterBtn) {
          await filterBtn.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(2000);
        }
        const exportBtn = await findFirstVisible(page, ['button:has-text("导出")', 'span:has-text("导出")']);
        if (exportBtn) {
          await exportBtn.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(1500);
          const jstTpl = await findFirstVisible(page, ['text=聚水潭导入订单模板', 'text=聚水潭']);
          if (jstTpl) {
            await jstTpl.loc.click({ force: true }).catch(() => {});
            await page.waitForTimeout(600);
          }
          const confirmBtn = await findFirstVisible(page, ['button:has-text("确认导出")', 'button:has-text("确定")']);
          if (confirmBtn) {
            await confirmBtn.loc.click({ force: true }).catch(() => {});
            await page.waitForTimeout(8000);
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

      for (let w = 0; w < 12; w++) {
        const dlFundBtn = await findFirstVisible(page, [
          'button:has-text("下载报表"):not([disabled]):not(.zent-btn-disabled)',
          'a:has-text("下载报表"):not(.disabled)',
        ]);
        if (dlFundBtn) {
          await appendTaskLog(taskId, `已定位有赞对账单（${startDate} ~ ${endDate}）可用下载按钮，正在下载入库...`);
          await dlFundBtn.loc.click().catch(() => {});
          await page.waitForTimeout(6000);
          break;
        }
        await page.waitForTimeout(2500);
      }
    }
    return;
  }

  if (channel === 'KUAISHOU') {
    const KS_QUERY = ['button:has-text("查询")', 'button:has-text("查 询")'];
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

    // 1 & 2. 快手资金账单 + 结算账单（先尝试从导出记录页直接下载对应月份的资金/结算报表）
    if (!downloadedTypes.has('FUND') || !downloadedTypes.has('SETTLEMENT')) {
      await appendTaskLog(taskId, `[1/3 & 2/3] 正在快手资金导出记录页自动下载资金账单与结算账单（${startDate} ~ ${endDate}）...`, {
        currentStep: '自动下载快手资金账单与结算账单',
        progress: 45,
      });
      await page.goto('https://s.kwaixiaodian.com/zone/fund/accounting/export-list', {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      }).catch(() => {});
      await page.waitForTimeout(4000);

      // 逐行扫描导出记录，自动点击匹配“资金/账务/收支”与“结算/货款/订单流水”的「下 载」按钮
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

      // 如果导出记录表头不含关键字，只点击第 1 条最新记录（避免覆盖成更早月份的 11 条结算单）
      if (!downloadedTypes.has('SETTLEMENT') && btnCount > 0 && !clickedSettle) {
        const firstBtn = dlButtons.first();
        if (await firstBtn.isVisible({ timeout: 400 }).catch(() => false)) {
          await appendTaskLog(taskId, '正在下载快手最新导出记录（自动识别报表类型并入库）...');
          await firstBtn.click({ force: true }).catch(() => {});
          await page.waitForTimeout(4500);
        }
      }

      // 若资金账单仍未入库，跳转至资金账单页 -> 月账单 / 账务明细尝试导出
      if (!downloadedTypes.has('FUND')) {
        await appendTaskLog(taskId, `[1/3] 正在尝试自动导出快手资金账单（${startDate} ~ ${endDate}）...`, {
          currentStep: '自动导出快手资金账单',
          progress: 55,
        });
        await page.goto(meta.fundUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
        await page.waitForTimeout(3500);
        const detailTab = await findFirstVisible(page, ['text=账务明细', 'text=月账单']);
        if (detailTab) {
          await detailTab.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(2000);
        }
        await tryFillDateRange(page, startDate, endDate);
        const qFund = await findFirstVisible(page, KS_QUERY);
        if (qFund) {
          await qFund.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(2500);
        }
        const eFund = await findFirstVisible(page, KS_EXPORT);
        if (eFund) {
          await eFund.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(2000);
          const okFund = await findFirstVisible(page, KS_CONFIRM);
          if (okFund) {
            await okFund.loc.click({ force: true }).catch(() => {});
            await page.waitForTimeout(3500);
          }
        }
        const dlFund = await findFirstVisible(page, KS_DOWNLOAD);
        if (dlFund) {
          await dlFund.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(4500);
        }
      }
    }

    // 3. 快手订单明细（含自动发导出验证码 + 自动发送文件提取码 + 自动解密）
    if (!downloadedTypes.has('ORDER')) {
      await appendTaskLog(taskId, `[3/3] 正在后台自动导出快手订单明细（${startDate} ~ ${endDate}）...`, {
        currentStep: '后台自动导出快手订单明细',
        progress: 74,
      });
      await page.goto(meta.orderUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
      await page.waitForTimeout(3000);
      await tryFillDateRange(page, startDt, endDt);
      const q3 = await findFirstVisible(page, KS_QUERY);
      if (q3) {
        await q3.loc.click({ force: true }).catch(() => {});
        await page.waitForTimeout(2000);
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
        const doExp = await findFirstVisible(page, ['button:has-text("导出")', 'button:has-text("导 出")']);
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
        // 轮询等待快手导出记录页加载就绪（最多 12 秒），避免首次登录后页面慢半拍漏点
        let sendPwdBtn = null;
        for (let w = 0; w < 4; w++) {
          await page.waitForTimeout(3000);
          sendPwdBtn = await findFirstVisible(page, ['text=发送文件提取码', 'button:has-text("发送文件提取码")']);
          if (sendPwdBtn) break;
        }
        if (sendPwdBtn) {
          await sendPwdBtn.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(1500);
          const okPwd = await findFirstVisible(page, KS_CONFIRM);
          if (okPwd) {
            await okPwd.loc.click({ force: true }).catch(() => {});
            await appendTaskLog(taskId, '已自动确认发送快手订单文件提取码，正在下载加密订单表...');
          }
          await page.waitForTimeout(2500);
        }
        const dl3 = await findFirstVisible(page, KS_DOWNLOAD);
        if (dl3) {
          await dl3.loc.click({ force: true }).catch(() => {});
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
    await appendTaskLog(taskId, `[3/3] 正在后台自动导出小红书结算明细（${startDate} ~ ${endDate}）...`, {
      currentStep: '后台自动导出小红书结算明细',
      progress: 78,
    });
    await page.goto(meta.settlementUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(3500);
    await dismissXhsModals();
    // 切换到「结算明细」标签（默认打开在待结算）
    const settleTab = await findFirstVisible(page, ['text=结算明细']);
    if (settleTab) {
      await settleTab.loc.click({ force: true }).catch(() => {});
      await page.waitForTimeout(2500);
    }
    await tryFillDateRange(page, startDt, endDt);
    const xq3 = await findFirstVisible(page, ['button:has-text("查询")']);
    if (xq3) {
      await xq3.loc.click({ force: true }).catch(() => {});
      await page.waitForTimeout(2000);
    }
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
    const hist = await findFirstVisible(page, ['text=历史报表', 'button:has-text("历史报表")']);
    if (hist) {
      await hist.loc.click({ force: true }).catch(() => {});
      await page.waitForTimeout(3500);
      // 精准匹配包含“订单货款-导出订单”（且排除“其他服务款”）且优先匹配当前核算月份（如 2026-11-）的“可下载”行
      const dlLinks = page.locator('a:has-text("下载"), button:has-text("下载"), span:text-is("下载")');
      const dlCnt = await dlLinks.count().catch(() => 0);
      let bestMonthBtn: any = null;
      let fallbackOrderBtn: any = null;
      for (let i = 0; i < Math.min(dlCnt, 12); i++) {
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
        const isOrderSettle =
          (rowTxt.includes('订单货款-导出订单') || rowTxt.includes('结算订单明细')) &&
          !rowTxt.includes('其他服务款');
        if (isOrderSettle && rowTxt.includes('可下载')) {
          if (!fallbackOrderBtn) fallbackOrderBtn = el;
          if (!bestMonthBtn && rowTxt.includes(`${period}-`)) {
            bestMonthBtn = el;
            break;
          }
        }
      }
      const chosenBtn = bestMonthBtn || fallbackOrderBtn;
      if (chosenBtn) {
        await appendTaskLog(taskId, `已精准匹配小红书【订单货款-导出订单（${period}）】行，正在下载入库...`);
        await chosenBtn.click({ force: true }).catch(() => {});
        await page.waitForTimeout(5000);
      } else {
        const xdl3 = await findFirstVisible(page, ['a:has-text("下载")', 'button:has-text("下载")', 'span:has-text("下载")']);
        if (xdl3) {
          await xdl3.loc.click({ force: true }).catch(() => {});
          await page.waitForTimeout(5000);
        }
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
  const batch = await prisma.accountingBatch.findUnique({
    where: { id: batchId },
    include: { orders: true, funds: true, settlements: true },
  });
  if (!batch) throw new Error('账期不存在');
  if (batch.orders.length === 0 || batch.funds.length === 0) {
    throw new Error('需先采集到订单明细与资金明细才能执行勾稽');
  }

  const channel = batch.channel as ChannelCode;
  const rule = await getChannelRule(channel);
  const openCarryOvers = await prisma.carryOverOrder.findMany({
    where: { channel, poolStatus: 'OPEN', originPeriod: { lt: batch.period } },
  });

  const result = runReconciliationEngine({
    channel,
    period: batch.period,
    rule,
    orders: batch.orders.map((o: any) => ({
      orderNo: o.orderNo,
      orderStatus: o.orderStatus,
      orderCreatedAt: o.orderCreatedAt ?? undefined,
      shippedAt: o.shippedAt ?? undefined,
      completedAt: o.completedAt ?? undefined,
      paidAmount: Number(o.paidAmount),
      rawData: (o.rawData as any) || {},
    })),
    funds: batch.funds.map((f: any) => ({
      orderNo: f.orderNo ?? undefined,
      fundType: f.fundType,
      description: f.description ?? undefined,
      normalizedCategory: f.normalizedCategory,
      incomeAmount: Number(f.incomeAmount),
      expenseAmount: Number(f.expenseAmount),
      netAmount: Number(f.netAmount),
      bookedAt: f.bookedAt ?? undefined,
      rawData: (f.rawData as any) || {},
    })),
    settlements: batch.settlements.map((s: any) => ({
      orderNo: s.orderNo,
      platformFee: Number(s.platformFee),
      influencerFee: Number(s.influencerFee),
      refundAmount: Number(s.refundAmount),
      settlementAmount: Number(s.settlementAmount),
      settledAt: s.settledAt ?? undefined,
      rawData: (s.rawData as any) || {},
    })),
    carryOverOrders: openCarryOvers.map((co: any) => ({
      originPeriod: co.originPeriod,
      orderNo: co.orderNo,
      orderStatus: co.orderStatus,
      orderCreatedAt: co.orderCreatedAt,
      shippedAt: co.shippedAt,
      completedAt: co.completedAt,
      orderAmount: Number(co.orderAmount),
      lastRemark: co.lastRemark,
    })),
  });

  await prisma.$transaction(async (tx: any) => {
    await tx.reconciliationItem.deleteMany({ where: { batchId } });
    if (result.items.length > 0) {
      await tx.reconciliationItem.createMany({
        data: result.items.map((item) => ({
          batchId,
          channel,
          sourcePeriod: item.sourcePeriod,
          prevRemark: item.prevRemark,
          orderNo: item.orderNo,
          orderStatus: item.orderStatus,
          orderCreatedAt: item.orderCreatedAt,
          shippedAt: item.shippedAt,
          completedAt: item.completedAt,
          orderAmount: item.orderAmount,
          matchedReceipt: item.matchedReceipt,
          rawDiff: item.rawDiff,
          platformFee: item.platformFee,
          influencerFee: item.influencerFee,
          refundAmount: item.refundAmount,
          feeDiff: item.feeDiff,
          statusCategory: item.statusCategory,
          remark: item.remark,
          isCarryOver: item.isCarryOver,
        })),
      });
    }
    await tx.monthlySummary.upsert({
      where: { batchId },
      update: {
        totalOrderAmount: result.summary.totalOrderAmount,
        confirmedRevenue: result.summary.confirmedRevenue,
        totalMatchedReceipt: result.summary.totalMatchedReceipt,
        totalPlatformFee: result.summary.totalPlatformFee,
        totalInfluencerFee: result.summary.totalInfluencerFee,
        totalRefundAmount: result.summary.totalRefundAmount,
        totalDiffAmount: result.summary.totalDiffAmount,
        shippedUnpaidAmount: result.summary.shippedUnpaidAmount,
        unshippedAmount: result.summary.unshippedAmount,
        closedAmount: result.summary.closedAmount,
        fundPivotJson: result.summary.fundPivot as any,
        reconPivotJson: result.summary.reconPivot as any,
      },
      create: {
        batchId,
        channel,
        period: batch.period,
        totalOrderAmount: result.summary.totalOrderAmount,
        confirmedRevenue: result.summary.confirmedRevenue,
        totalMatchedReceipt: result.summary.totalMatchedReceipt,
        totalPlatformFee: result.summary.totalPlatformFee,
        totalInfluencerFee: result.summary.totalInfluencerFee,
        totalRefundAmount: result.summary.totalRefundAmount,
        totalDiffAmount: result.summary.totalDiffAmount,
        shippedUnpaidAmount: result.summary.shippedUnpaidAmount,
        unshippedAmount: result.summary.unshippedAmount,
        closedAmount: result.summary.closedAmount,
        fundPivotJson: result.summary.fundPivot as any,
        reconPivotJson: result.summary.reconPivot as any,
      },
    });
    if (result.resolvedCarryOverOrderNos.length > 0) {
      await tx.carryOverOrder.updateMany({
        where: { channel, orderNo: { in: result.resolvedCarryOverOrderNos } },
        data: { poolStatus: 'RESOLVED', resolvedPeriod: batch.period, lastPeriod: batch.period },
      });
    }
    if (result.removedCarryOverOrderNos.length > 0) {
      await tx.carryOverOrder.updateMany({
        where: { channel, orderNo: { in: result.removedCarryOverOrderNos } },
        data: { poolStatus: 'REMOVED', resolvedPeriod: batch.period, lastPeriod: batch.period },
      });
    }
    for (const up of result.nextCarryOverUpserts) {
      await tx.carryOverOrder.upsert({
        where: { channel_orderNo: { channel, orderNo: up.orderNo } },
        update: {
          lastPeriod: batch.period,
          orderStatus: up.orderStatus,
          shippedAt: up.shippedAt,
          completedAt: up.completedAt,
          lastRemark: up.lastRemark,
          poolStatus: 'OPEN',
        },
        create: {
          channel,
          originPeriod: up.originPeriod,
          lastPeriod: batch.period,
          orderNo: up.orderNo,
          orderStatus: up.orderStatus,
          orderCreatedAt: up.orderCreatedAt,
          shippedAt: up.shippedAt,
          completedAt: up.completedAt,
          orderAmount: up.orderAmount,
          lastRemark: up.lastRemark,
          poolStatus: 'OPEN',
        },
      });
    }
    await tx.accountingBatch.update({
      where: { id: batchId },
      data: {
        status: 'RECONCILED',
        carryOverInCount: openCarryOvers.length,
        reconciledAt: new Date(),
      },
    });
  });

  return {
    totalItems: result.items.length,
    confirmedRevenue: result.summary.confirmedRevenue,
    totalDiffAmount: result.summary.totalDiffAmount,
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
          message: `已启动 ${meta.name} ${period} 全自动抓数任务（后台静默模式，如遇滑块将自动在网页弹出验证画面）`,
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

async function executeRpaFlow(
  taskId: string,
  batchId: string,
  channel: ChannelCode,
  period: string,
  phone: string,
  shopName: string,
  imapConfig: ImapConfigInput
) {
  const profileDir = path.resolve(process.cwd(), '.rpa-profile', channel.toLowerCase());
  const downloadDir = path.resolve(process.cwd(), '.rpa-downloads', channel.toLowerCase(), period);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(downloadDir, { recursive: true });

  const downloadedSummary: Array<{ fileType: string; fileName: string; count: number }> = [];
  const downloadedTypes = new Set<string>();
  const requiredTypes = channel === 'YOUZAN' ? ['ORDER', 'FUND'] : ['ORDER', 'FUND', 'SETTLEMENT'];

  // 三渠道统一后台静默（headless: true）运行；遇到滑块时前端自动弹出独立浏览器小窗并通过 CDP 实时 MJPEG 流畅推流交互
  let context: BrowserContext;
  try {
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: true,
      acceptDownloads: true,
      viewport: VIEWPORT,
      args: ['--disable-blink-features=AutomationControlled'],
    });
  } catch {
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'msedge',
      headless: true,
      acceptDownloads: true,
      viewport: VIEWPORT,
    });
  }
  const closeBrowser = async () => {
    await context.close().catch(() => {});
  };

  activeContexts.set(taskId, context);
  activeClosers.set(taskId, closeBrowser);

  try {
    const page = context.pages()[0] || (await context.newPage());
    activePages.set(taskId, page);

    const handleDownload = async (download: Download) => {
      const suggested = download.suggestedFilename();
      const savePath = path.join(downloadDir, `${Date.now()}_${suggested}`);
      await download.saveAs(savePath);
      await appendTaskLog(taskId, `已自动捕获报表：${suggested}，正在解析入库...`);

      try {
        let imported;
        try {
          imported = await importDownloadedFileToBatch(batchId, channel, savePath, suggested);
        } catch (err: any) {
          if (channel === 'KUAISHOU' && String(err.message).includes('加密')) {
            await appendTaskLog(taskId, '检测到快手加密订单表，正从 QQ 邮箱自动获取提取码解密...');
            const otp = await pollLatestVerificationCode(imapConfig, {
              platformKeywords: ['提取码', '快手'],
              sinceDate: new Date(Date.now() - 15 * 60_000),
              timeoutMs: 45_000,
            });
            imported = await importDownloadedFileToBatch(batchId, channel, savePath, suggested, otp.code);
          } else {
            throw err;
          }
        }

        // 忽略小红书误下的“其他服务款项结算明细”空表，避免覆盖或误判结算明细已齐
        if (channel === 'XIAOHONGSHU' && imported.fileType === 'SETTLEMENT' && imported.count === 0 && suggested.includes('其他服务')) {
          await appendTaskLog(taskId, `忽略空表 ${suggested}（非订单结算明细），继续匹配正确报表...`);
          return;
        }

        downloadedTypes.add(imported.fileType);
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

    // 步骤 1：自动登录（遇滑块则前端自动弹出可操作验证窗口）
    await performSmsLoginIfNeeded(page, channel, phone, shopName, imapConfig, taskId);

    // 步骤 2：全自动按 SOP 依次导出该渠道全部报表
    await runChannelAutoExports({ page, channel, period, shopName, taskId, imapConfig, downloadedTypes });

    // 若自动点击后尚有报表未落盘，短暂等待下载完成或允许用户在可视化画面补点
    const waitDownloadDeadline = Date.now() + 90_000;
    while (Date.now() < waitDownloadDeadline) {
      if (cancelledTasks.has(taskId)) throw new Error('任务已被用户取消');
      if (requiredTypes.every((t) => downloadedTypes.has(t))) break;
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
      await appendTaskLog(
        taskId,
        `还缺少【${missingLabels || '部分报表'}】未自动捕获（当前已入库：${Array.from(downloadedTypes).join(', ') || '无'}），请在弹出画面中点击对应报表下载（下载后自动继续并勾稽）。`,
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
          await runChannelAutoExports({ page, channel, period, shopName, taskId, imapConfig, downloadedTypes });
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

        // 快手订单导出记录页：如果用户在弹窗里刚点完“确定”（弹窗已消失）但尚未点“下载报表”，自动补点一次“下载报表”立刻继续！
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
