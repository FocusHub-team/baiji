import { PrismaClient } from '@prisma/client';
import { DEFAULT_CHANNEL_RULES } from '../src/config/defaultRules';

const prisma = new PrismaClient();

async function main() {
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
  console.log('三渠道默认核算规则初始化完成。');
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
