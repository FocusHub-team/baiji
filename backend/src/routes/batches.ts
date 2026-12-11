import Router from '@koa/router';
import fs from 'fs';
import { prisma } from '../lib/prisma';
import { ChannelCode } from '../types/sop';
import { getChannelRule } from '../services/ruleService';
import {
  parseFundRows,
  parseOrderRows,
  parseSettlementRows,
  readTableBuffer,
} from '../services/fileParser';
import { reconcileBatch } from '../services/reconcileService';
import { detectWorkbookPeriod, importCarryOverWorkbook, nextPeriod } from '../services/carryOverImportService';
import { buildSampleDataset, generateSampleExcelBuffer } from '../services/sampleGenerator';

export const batchesRouter = new Router({ prefix: '/api/batches' });

const CHANNEL_TITLES: Record<ChannelCode, string> = {
  YOUZAN: '有赞平台',
  KUAISHOU: '快手',
  XIAOHONGSHU: '小红书',
};

// 查询账期列表
batchesRouter.get('/', async (ctx) => {
  const channel = ctx.query.channel as ChannelCode | undefined;
  const period = ctx.query.period as string | undefined;
  const status = ctx.query.status as string | undefined;

  const list = await prisma.accountingBatch.findMany({
    where: {
      ...(channel ? { channel } : {}),
      ...(period ? { period } : {}),
      ...(status ? { status: status as any } : {}),
    },
    include: { monthlySummary: true },
    orderBy: [{ period: 'desc' }, { createdAt: 'desc' }],
  });

  ctx.body = { code: 200, data: list };
});

// 新建核算账期
batchesRouter.post('/', async (ctx) => {
  const { channel, period, title, remark } = ctx.request.body as {
    channel: ChannelCode;
    period: string;
    title?: string;
    remark?: string;
  };

  if (!channel || !period) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '渠道与核算月份不能为空' };
    return;
  }

  const existing = await prisma.accountingBatch.findUnique({
    where: { channel_period: { channel, period } },
  });
  if (existing) {
    ctx.status = 409;
    ctx.body = { code: 409, message: `${CHANNEL_TITLES[channel]} ${period} 账期已存在` };
    return;
  }

  const batch = await prisma.accountingBatch.create({
    data: {
      channel,
      period,
      title: title || `${period} ${CHANNEL_TITLES[channel]}月度核算`,
      remark,
    },
  });

  ctx.body = { code: 200, data: batch, message: '创建成功' };
});

// 删除核算账期
batchesRouter.delete('/:id', async (ctx) => {
  const { id } = ctx.params;
  const batch = await prisma.accountingBatch.findUnique({ where: { id } });
  if (batch?.status === 'ARCHIVED') {
    ctx.status = 400;
    ctx.body = { code: 400, message: '已归档锁定的账期禁止删除，请先解锁' };
    return;
  }
  await prisma.accountingBatch.delete({ where: { id } });
  ctx.body = { code: 200, message: '账期已删除' };
});

// 归档锁定账期
batchesRouter.post('/:id/archive', async (ctx) => {
  const { id } = ctx.params;
  const batch = await prisma.accountingBatch.findUnique({ where: { id } });
  if (!batch) {
    ctx.status = 404;
    ctx.body = { code: 404, message: '账期不存在' };
    return;
  }
  if (batch.status !== 'RECONCILED') {
    ctx.status = 400;
    ctx.body = { code: 400, message: '仅已完成三单勾稽的账期支持归档锁定' };
    return;
  }
  const updated = await prisma.accountingBatch.update({
    where: { id },
    data: { status: 'ARCHIVED' },
  });
  ctx.body = { code: 200, data: updated, message: '账期已归档锁定' };
});

// 解锁已归档账期
batchesRouter.post('/:id/unarchive', async (ctx) => {
  const { id } = ctx.params;
  const updated = await prisma.accountingBatch.update({
    where: { id },
    data: { status: 'RECONCILED' },
  });
  ctx.body = { code: 200, data: updated, message: '账期已解锁，可重新导入或重算' };
});

// 上传原始账单文件（订单明细 / 资金明细 / 结算明细）
batchesRouter.post('/:id/upload', async (ctx) => {  const { id } = ctx.params;
  const batch = await prisma.accountingBatch.findUnique({ where: { id } });
  if (!batch) {
    ctx.status = 404;
    ctx.body = { code: 404, message: '账期不存在' };
    return;
  }

  const body = (ctx.request.body || {}) as { fileType?: string; password?: string };
  const fileType = (body.fileType || '').toUpperCase();
  const password = body.password || '';
  const files = ctx.request.files as Record<string, any> | undefined;
  const uploaded = files?.file;
  const fileObj = Array.isArray(uploaded) ? uploaded[0] : uploaded;

  if (!fileObj || !['ORDER', 'FUND', 'SETTLEMENT'].includes(fileType)) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '请上传有效文件并指定账单类型（ORDER / FUND / SETTLEMENT）' };
    return;
  }

  const rule = await getChannelRule(batch.channel as ChannelCode);
  const buffer = fs.readFileSync(fileObj.filepath);
  const fileName = fileObj.originalFilename || 'upload.xlsx';
  const { rows, extractedName } = await readTableBuffer(buffer, fileName, password);

  if (fileType === 'ORDER') {
    const parsed = parseOrderRows(rows, rule);
    await prisma.$transaction([
      prisma.orderRecord.deleteMany({ where: { batchId: id } }),
      prisma.orderRecord.createMany({
        data: parsed.map((r) => ({
          batchId: id,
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
        where: { id },
        data: {
          orderFileName: extractedName,
          orderCount: parsed.length,
          status: batch.status === 'DRAFT' ? 'IMPORTED' : batch.status,
        },
      }),
    ]);
    ctx.body = { code: 200, data: { count: parsed.length, fileName: extractedName }, message: `成功导入 ${parsed.length} 条订单明细` };
    return;
  }

  if (fileType === 'FUND') {
    const parsed = parseFundRows(rows, rule);
    await prisma.$transaction([
      prisma.fundRecord.deleteMany({ where: { batchId: id } }),
      prisma.fundRecord.createMany({
        data: parsed.map((r) => ({
          batchId: id,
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
        where: { id },
        data: {
          fundFileName: extractedName,
          fundCount: parsed.length,
          status: batch.status === 'DRAFT' ? 'IMPORTED' : batch.status,
        },
      }),
    ]);
    ctx.body = { code: 200, data: { count: parsed.length, fileName: extractedName }, message: `成功导入 ${parsed.length} 条资金明细` };
    return;
  }

  // SETTLEMENT
  const parsed = parseSettlementRows(rows, rule);
  await prisma.$transaction([
    prisma.settlementRecord.deleteMany({ where: { batchId: id } }),
    prisma.settlementRecord.createMany({
      data: parsed.map((r) => ({
        batchId: id,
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
      where: { id },
      data: {
        settlementFileName: extractedName,
        settlementCount: parsed.length,
        status: batch.status === 'DRAFT' ? 'IMPORTED' : batch.status,
      },
    }),
  ]);
  ctx.body = { code: 200, data: { count: parsed.length, fileName: extractedName }, message: `成功导入 ${parsed.length} 条结算明细` };
});

// 按渠道+月份直接导入上月人工表（结转底表），账期不存在时自动创建，方便在自动抓数前预先导入上月人工表
batchesRouter.post('/carry-over-import', async (ctx) => {
  const body = (ctx.request.body || {}) as {
    channel?: ChannelCode;
    period?: string;
    originPeriod?: string;
  };
  if (!body.channel || !body.period) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '缺少渠道（channel）或目标核算月份（period）' };
    return;
  }

  const files = ctx.request.files as Record<string, any> | undefined;
  const uploaded = files?.file;
  const fileObj = Array.isArray(uploaded) ? uploaded[0] : uploaded;
  if (!fileObj) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '请上传上月人工参考表（.xlsx）' };
    return;
  }

  const buffer = fs.readFileSync(fileObj.filepath);
  const fallbackYear = Number(String(body.period).split('-')[0]) || new Date().getFullYear();
  const detectedPeriod = detectWorkbookPeriod(buffer, fileObj.originalFilename, fallbackYear);

  // 智能防呆：若用户选了「2026-09」并上传「9月人工表」，说明用户想用 9月表做 10月(2026-10) 的期初结转底表，
  // 自动将目标账期落到 2026-10（originPeriod = 2026-09），避免误写进 2026-09 导致 10月期初仍为 0！
  let targetPeriod = body.period;
  let originPeriod = body.originPeriod;
  if (detectedPeriod && detectedPeriod === body.period) {
    targetPeriod = nextPeriod(detectedPeriod);
    originPeriod = detectedPeriod;
  } else if (detectedPeriod && !originPeriod) {
    originPeriod = detectedPeriod;
  }

  const batch = await prisma.accountingBatch.upsert({
    where: { channel_period: { channel: body.channel, period: targetPeriod } },
    update: {},
    create: {
      channel: body.channel,
      period: targetPeriod,
      title: `${targetPeriod} ${body.channel} 月度核算`,
    },
  });

  const result = await importCarryOverWorkbook(batch.id, buffer, {
    originPeriod,
    fileName: fileObj.originalFilename,
  });

  ctx.body = {
    code: 200,
    data: result,
    message: `已识别为 ${result.originPeriod} 人工表并写入 ${result.period} 期初：未结清订单 ${result.carryOverCount} 笔（合计 ¥${result.carryOverAmount}），期初应收 ${
      result.openingReceivable ?? '未识别'
    }，期初资金 ${result.openingCashBalance ?? '未识别'}`,
  };
});

// 导入上月对账底表（汇总 → 期初余额；发货v收款 → 未结清订单结转池）
batchesRouter.post('/:id/carry-over-import', async (ctx) => {
  const { id } = ctx.params;
  const batch = await prisma.accountingBatch.findUnique({ where: { id } });
  if (!batch) {
    ctx.status = 404;
    ctx.body = { code: 404, message: '账期不存在' };
    return;
  }

  const files = ctx.request.files as Record<string, any> | undefined;
  const uploaded = files?.file;
  const fileObj = Array.isArray(uploaded) ? uploaded[0] : uploaded;
  if (!fileObj) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '请上传上月导出的对账工作簿（.xlsx）' };
    return;
  }

  const body = (ctx.request.body || {}) as { originPeriod?: string };
  const buffer = fs.readFileSync(fileObj.filepath);
  const result = await importCarryOverWorkbook(id, buffer, {
    originPeriod: body.originPeriod,
    fileName: fileObj.originalFilename,
  });

  ctx.body = {
    code: 200,
    data: result,
    message: `已导入 ${result.originPeriod} 结转底表：未结清订单 ${result.carryOverCount} 笔（合计 ¥${result.carryOverAmount}），期初应收 ${
      result.openingReceivable ?? '未识别'
    }，期初资金 ${result.openingCashBalance ?? '未识别'}`,
  };
});

// 一键加载演示测试数据（含三单 + 上月遗留订单池），方便零准备完整体验 SOP
batchesRouter.post('/:id/load-demo', async (ctx) => {
  const { id } = ctx.params;
  const batch = await prisma.accountingBatch.findUnique({ where: { id } });
  if (!batch) {
    ctx.status = 404;
    ctx.body = { code: 404, message: '账期不存在' };
    return;
  }

  const channel = batch.channel as ChannelCode;
  const rule = await getChannelRule(channel);
  const sample = buildSampleDataset(channel, batch.period);

  const parsedOrders = parseOrderRows(sample.orderRows, rule);
  const parsedFunds = parseFundRows(sample.fundRows, rule);
  const parsedSettlements = parseSettlementRows(sample.settlementRows, rule);

  await prisma.$transaction(async (tx: any) => {
    await tx.orderRecord.deleteMany({ where: { batchId: id } });
    await tx.fundRecord.deleteMany({ where: { batchId: id } });
    await tx.settlementRecord.deleteMany({ where: { batchId: id } });

    if (parsedOrders.length) {
      await tx.orderRecord.createMany({
        data: parsedOrders.map((r) => ({
          batchId: id,
          orderNo: r.orderNo,
          orderStatus: r.orderStatus,
          orderCreatedAt: r.orderCreatedAt,
          shippedAt: r.shippedAt,
          completedAt: r.completedAt,
          paidAmount: r.paidAmount,
          rawData: r.rawData as any,
        })),
      });
    }

    if (parsedFunds.length) {
      await tx.fundRecord.createMany({
        data: parsedFunds.map((r) => ({
          batchId: id,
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
      });
    }

    if (parsedSettlements.length) {
      await tx.settlementRecord.createMany({
        data: parsedSettlements.map((r) => ({
          batchId: id,
          orderNo: r.orderNo,
          platformFee: r.platformFee,
          influencerFee: r.influencerFee,
          refundAmount: r.refundAmount,
          settlementAmount: r.settlementAmount,
          settledAt: r.settledAt,
          rawData: r.rawData as any,
        })),
      });
    }

    // 预置上月遗留订单池（演示跨月结转核销）
    for (const co of sample.prevCarryOver) {
      await tx.carryOverOrder.upsert({
        where: { channel_orderNo: { channel, orderNo: co.orderNo } },
        update: {
          poolStatus: 'OPEN',
          resolvedPeriod: null,
          lastRemark: co.lastRemark,
          originPeriod: co.originPeriod,
          lastPeriod: co.originPeriod,
        },
        create: {
          channel,
          originPeriod: co.originPeriod,
          lastPeriod: co.originPeriod,
          orderNo: co.orderNo,
          orderStatus: co.orderStatus,
          orderCreatedAt: co.orderCreatedAt ?? undefined,
          shippedAt: co.shippedAt ?? undefined,
          completedAt: co.completedAt ?? undefined,
          orderAmount: co.orderAmount,
          lastRemark: co.lastRemark,
          poolStatus: 'OPEN',
        },
      });
    }

    await tx.accountingBatch.update({
      where: { id },
      data: {
        orderFileName: `[演示]${batch.period}_${CHANNEL_TITLES[channel]}订单明细.xlsx`,
        fundFileName: `[演示]${batch.period}_${CHANNEL_TITLES[channel]}资金明细.xlsx`,
        settlementFileName:
          parsedSettlements.length > 0
            ? `[演示]${batch.period}_${CHANNEL_TITLES[channel]}结算明细.xlsx`
            : null,
        orderCount: parsedOrders.length,
        fundCount: parsedFunds.length,
        settlementCount: parsedSettlements.length,
        status: 'IMPORTED',
      },
    });
  });

  ctx.body = {
    code: 200,
    message: `已加载 ${CHANNEL_TITLES[channel]} 演示数据（订单 ${parsedOrders.length} 条、资金 ${parsedFunds.length} 条、结算 ${parsedSettlements.length} 条、上月遗留 ${sample.prevCarryOver.length} 条）`,
  };
});

// 下载标准测试样例 Excel 文件
batchesRouter.get('/sample/download', async (ctx) => {
  const channel = ((ctx.query.channel as string) || 'YOUZAN').toUpperCase() as ChannelCode;
  const fileType = ((ctx.query.fileType as string) || 'ORDER').toUpperCase() as
    | 'ORDER'
    | 'FUND'
    | 'SETTLEMENT';
  const period = (ctx.query.period as string) || '2026-10';

  const { buffer, fileName } = generateSampleExcelBuffer(channel, fileType, period);
  ctx.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  ctx.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  ctx.body = buffer;
});

// 获取账期资金明细预览与透视汇总
batchesRouter.get('/:id/funds', async (ctx) => {
  const { id } = ctx.params;
  const funds = await prisma.fundRecord.findMany({
    where: { batchId: id },
    orderBy: { bookedAt: 'asc' },
    take: 500,
  });

  const pivotMap = new Map<string, { category: string; count: number; incomeAmount: number; expenseAmount: number; netAmount: number }>();
  for (const f of funds) {
    const cur = pivotMap.get(f.normalizedCategory) || {
      category: f.normalizedCategory,
      count: 0,
      incomeAmount: 0,
      expenseAmount: 0,
      netAmount: 0,
    };
    cur.count += 1;
    cur.incomeAmount = Number((cur.incomeAmount + Number(f.incomeAmount)).toFixed(2));
    cur.expenseAmount = Number((cur.expenseAmount + Number(f.expenseAmount)).toFixed(2));
    cur.netAmount = Number((cur.netAmount + Number(f.netAmount)).toFixed(2));
    pivotMap.set(f.normalizedCategory, cur);
  }

  ctx.body = {
    code: 200,
    data: {
      records: funds,
      pivot: Array.from(pivotMap.values()),
    },
  };
});

// 执行三单自动勾稽（SOP 核心步骤）
batchesRouter.post('/:id/reconcile', async (ctx) => {
  const { id } = ctx.params;
  const batch = await prisma.accountingBatch.findUnique({
    where: { id },
    include: { orders: true, funds: true, settlements: true },
  });

  if (!batch) {
    ctx.status = 404;
    ctx.body = { code: 404, message: '账期不存在' };
    return;
  }

  if (batch.orders.length === 0 || batch.funds.length === 0) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '请先导入订单明细与资金明细后再执行三单勾稽' };
    return;
  }

  const outcome = await reconcileBatch(id);

  ctx.body = {
    code: 200,
    data: {
      totalItems: outcome.totalItems,
      carryOverInCount: outcome.carryOverInCount,
      confirmedRevenue: outcome.confirmedRevenue,
      totalDiffAmount: outcome.totalDiffAmount,
      grossReceipt: outcome.grossReceipt,
      totalExpense: outcome.totalExpense,
      adjustedReceivable: outcome.adjustedReceivable,
      openingReceivable: outcome.openingReceivable,
      openingCashBalance: outcome.openingCashBalance,
      closingCashBalance: outcome.closingCashBalance,
      openingSource: outcome.openingSource,
      itemsMissingFees: outcome.itemsMissingFees,
      cashCheck: outcome.cashCheck,
    },
    message: '三单自动勾稽完成',
  };
});
