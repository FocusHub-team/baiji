import Router from '@koa/router';
import { prisma } from '../lib/prisma';
import { DEFAULT_CHANNEL_RULES } from '../config/defaultRules';
import { ensureDefaultRulesSeeded } from '../services/ruleService';
import { ChannelCode } from '../types/sop';

export const rulesRouter = new Router({ prefix: '/api/rules' });

// 获取全部渠道映射与核算规则
rulesRouter.get('/', async (ctx) => {
  await ensureDefaultRulesSeeded();
  const list = await prisma.channelRuleConfig.findMany({
    orderBy: { channel: 'asc' },
  });
  ctx.body = { code: 200, data: list };
});

// 更新指定渠道规则
rulesRouter.put('/:channel', async (ctx) => {
  const channel = ctx.params.channel.toUpperCase() as ChannelCode;
  const body = ctx.request.body as any;

  const updated = await prisma.channelRuleConfig.update({
    where: { channel },
    data: {
      orderFieldMap: body.orderFieldMap,
      fundFieldMap: body.fundFieldMap,
      settlementFieldMap: body.settlementFieldMap,
      fundMatchKeyword: body.fundMatchKeyword,
      diffTolerance: Number(body.diffTolerance ?? 0),
      closedStatusKeywords: body.closedStatusKeywords,
      remarkTemplates: body.remarkTemplates,
      removeUnmatchedCarry: Boolean(body.removeUnmatchedCarry),
    },
  });

  ctx.body = { code: 200, data: updated, message: '渠道核算规则已保存' };
});

// 恢复 SOP 默认规则
rulesRouter.post('/:channel/reset', async (ctx) => {
  const channel = ctx.params.channel.toUpperCase() as ChannelCode;
  const def = DEFAULT_CHANNEL_RULES[channel];
  if (!def) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '不支持的渠道类型' };
    return;
  }

  const reset = await prisma.channelRuleConfig.upsert({
    where: { channel },
    update: {
      channelName: def.channelName,
      orderFieldMap: def.orderFieldMap as any,
      fundFieldMap: def.fundFieldMap as any,
      settlementFieldMap: def.settlementFieldMap as any,
      fundMatchKeyword: def.fundMatchKeyword,
      diffTolerance: def.diffTolerance,
      closedStatusKeywords: def.closedStatusKeywords as any,
      remarkTemplates: def.remarkTemplates as any,
      removeUnmatchedCarry: def.removeUnmatchedCarry,
    },
    create: {
      channel: def.channel,
      channelName: def.channelName,
      orderFieldMap: def.orderFieldMap as any,
      fundFieldMap: def.fundFieldMap as any,
      settlementFieldMap: def.settlementFieldMap as any,
      fundMatchKeyword: def.fundMatchKeyword,
      diffTolerance: def.diffTolerance,
      closedStatusKeywords: def.closedStatusKeywords as any,
      remarkTemplates: def.remarkTemplates as any,
      removeUnmatchedCarry: def.removeUnmatchedCarry,
    },
  });

  ctx.body = { code: 200, data: reset, message: '已恢复为 SOP 默认配置' };
});
