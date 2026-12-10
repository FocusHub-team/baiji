import { prisma } from '../lib/prisma';
import { DEFAULT_CHANNEL_RULES } from '../config/defaultRules';
import { ChannelCode, ChannelRuleDefinition } from '../types/sop';

export async function getChannelRule(channel: ChannelCode): Promise<ChannelRuleDefinition> {
  const dbRule = await prisma.channelRuleConfig.findUnique({ where: { channel } });
  if (!dbRule) {
    return DEFAULT_CHANNEL_RULES[channel];
  }
  return {
    channel: dbRule.channel as ChannelCode,
    channelName: dbRule.channelName,
    orderFieldMap: dbRule.orderFieldMap as any,
    fundFieldMap: dbRule.fundFieldMap as any,
    settlementFieldMap: dbRule.settlementFieldMap as any,
    fundMatchKeyword: dbRule.fundMatchKeyword,
    diffTolerance: Number(dbRule.diffTolerance),
    closedStatusKeywords: dbRule.closedStatusKeywords as any,
    remarkTemplates: dbRule.remarkTemplates as any,
    removeUnmatchedCarry: dbRule.removeUnmatchedCarry,
  };
}

export async function ensureDefaultRulesSeeded(): Promise<void> {
  for (const rule of Object.values(DEFAULT_CHANNEL_RULES)) {
    await prisma.channelRuleConfig.upsert({
      where: { channel: rule.channel },
      update: {},
      create: {
        channel: rule.channel,
        channelName: rule.channelName,
        orderFieldMap: rule.orderFieldMap as any,
        fundFieldMap: rule.fundFieldMap as any,
        settlementFieldMap: rule.settlementFieldMap as any,
        fundMatchKeyword: rule.fundMatchKeyword,
        diffTolerance: rule.diffTolerance,
        closedStatusKeywords: rule.closedStatusKeywords as any,
        remarkTemplates: rule.remarkTemplates as any,
        removeUnmatchedCarry: rule.removeUnmatchedCarry,
      },
    });
  }
}
