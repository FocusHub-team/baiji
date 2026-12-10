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
import { runReconciliationEngine } from '../services/reconciliationEngine';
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
batchesRouter.post('/:id/upload', async (ctx) => {
  const { id } = ctx.params;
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

  const channel = batch.channel as ChannelCode;
  const rule = await getChannelRule(channel);

  // 读取该渠道早于当前账期的 OPEN 遗留订单池
  const openCarryOvers = await prisma.carryOverOrder.findMany({
    where: {
      channel,
      poolStatus: 'OPEN',
      originPeriod: { lt: batch.period },
    },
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
    await tx.reconciliationItem.deleteMany({ where: { batchId: id } });

    if (result.items.length > 0) {
      await tx.reconciliationItem.createMany({
        data: result.items.map((item) => ({
          batchId: id,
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
      where: { batchId: id },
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
        batchId: id,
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

    // 更新跨月遗留池：已闭环核销
    if (result.resolvedCarryOverOrderNos.length > 0) {
      await tx.carryOverOrder.updateMany({
        where: { channel, orderNo: { in: result.resolvedCarryOverOrderNos } },
        data: { poolStatus: 'RESOLVED', resolvedPeriod: batch.period, lastPeriod: batch.period },
      });
    }
    // 更新跨月遗留池：按有赞规则⑤清理
    if (result.removedCarryOverOrderNos.length > 0) {
      await tx.carryOverOrder.updateMany({
        where: { channel, orderNo: { in: result.removedCarryOverOrderNos } },
        data: { poolStatus: 'REMOVED', resolvedPeriod: batch.period, lastPeriod: batch.period },
      });
    }
    // 写入新的未收款/未发货遗留订单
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
      where: { id },
      data: {
        status: 'RECONCILED',
        carryOverInCount: openCarryOvers.length,
        reconciledAt: new Date(),
      },
    });
  });

  ctx.body = {
    code: 200,
    data: {
      totalItems: result.items.length,
      carryOverInCount: openCarryOvers.length,
      summary: result.summary,
    },
    message: '三单自动勾稽完成',
  };
});
