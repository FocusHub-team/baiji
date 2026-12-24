import { prisma } from '../lib/prisma';

export interface AppSettings {
  feishu: {
    appId: string;
    appSecret: string;
    bitableWriteAppId: string;
    bitableWriteAppSecret: string;
    imAppId: string;
    imAppSecret: string;
    approvalCode: string;
    bitableAppToken: string;
    bitableTableId: string;
    autoWriteBack: boolean;
  };
  ocr: {
    enabled: boolean;
    apiBaseUrl: string;
    apiKey: string;
    model: string;
  };
  reminder: {
    cronEnabled: boolean;
    cronExpression: string;
    intervalDays: number;
    messageTemplate: string;
  };
}

export async function getAllSettingsMap(): Promise<Record<string, string>> {
  const rows = await prisma.systemSetting.findMany();
  const map: Record<string, string> = {};
  for (const r of rows) {
    map[r.key] = r.value;
  }
  return map;
}

export async function getTypedSettings(): Promise<AppSettings> {
  const m = await getAllSettingsMap();
  return {
    feishu: {
      appId: m['feishu.appId'] || process.env.FEISHU_APP_ID || '',
      appSecret: m['feishu.appSecret'] || process.env.FEISHU_APP_SECRET || '',
      bitableWriteAppId: m['feishu.bitableWriteAppId'] || process.env.FEISHU_BITABLE_WRITE_APP_ID || '',
      bitableWriteAppSecret: m['feishu.bitableWriteAppSecret'] || process.env.FEISHU_BITABLE_WRITE_APP_SECRET || '',
      imAppId: m['feishu.imAppId'] || process.env.FEISHU_IM_APP_ID || '',
      imAppSecret: m['feishu.imAppSecret'] || process.env.FEISHU_IM_APP_SECRET || '',
      approvalCode: m['feishu.approvalCode'] || process.env.FEISHU_APPROVAL_CODE || '',
      bitableAppToken: m['feishu.bitableAppToken'] || process.env.FEISHU_BITABLE_APP_TOKEN || 'EkRFbei4IamwkAshYvHcko5fnKT',
      bitableTableId: m['feishu.bitableTableId'] || process.env.FEISHU_BITABLE_TABLE_ID || '',
      autoWriteBack: (m['feishu.autoWriteBack'] ?? 'true') === 'true',
    },
    ocr: {
      enabled: (m['ocr.enabled'] ?? 'false') === 'true',
      apiBaseUrl: m['ocr.apiBaseUrl'] || process.env.OCR_API_BASE_URL || '',
      apiKey: m['ocr.apiKey'] || process.env.OCR_API_KEY || '',
      model: m['ocr.model'] || process.env.OCR_MODEL || 'gpt-4o-mini',
    },
    reminder: {
      cronEnabled: (m['reminder.cronEnabled'] ?? 'true') === 'true',
      cronExpression: m['reminder.cronExpression'] || '30 9 * * 5',
      intervalDays: Number(m['reminder.intervalDays'] || 7),
      messageTemplate: m['reminder.messageTemplate'] || '辛苦看下这个发票有开出来吗',
    },
  };
}

export async function updateSettingsBatch(entries: Record<string, string>) {
  const ops = Object.entries(entries).map(([key, value]) => {
    const category = key.split('.')[0] || 'general';
    return prisma.systemSetting.upsert({
      where: { key },
      update: { value: String(value ?? '') },
      create: { key, value: String(value ?? ''), category },
    });
  });
  await prisma.$transaction(ops);
}
