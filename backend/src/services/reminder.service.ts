import { PurchaseInvoiceRecord } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { getTypedSettings } from './settings.service';
import { sendFeishuGroupedReminder } from './feishu.service';

/**
 * 按发起人合并发送催票消息：同一个发起人无论有多少笔未回票，只发 1 条汇总卡片消息
 */
export async function sendGroupedReminders(records: PurchaseInvoiceRecord[]) {
  const settings = await getTypedSettings();
  const messageContent = settings.reminder.messageTemplate || '辛苦看下这个发票有开出来吗';
  const hasImBot = Boolean(settings.feishu.imAppId && settings.feishu.imAppSecret);
  const hasMainBot = Boolean(settings.feishu.appId && settings.feishu.appSecret);

  // 按发起人分组
  const groups = new Map<string, PurchaseInvoiceRecord[]>();
  for (const r of records) {
    const key = (r.initiatorName || r.initiatorOpenId || '未知发起人').trim();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }

  let sentCount = 0;
  let failedCount = 0;
  let messageCount = 0;
  const logs = [];

  for (const [initiatorKey, groupRecords] of groups.entries()) {
    const feishuConfigured = (hasImBot || hasMainBot) && Boolean(groupRecords[0].initiatorName || groupRecords[0].initiatorOpenId);

    let status: 'SUCCESS' | 'FAILED' = 'SUCCESS';
    let channel: 'FEISHU' | 'LOCAL_SIMULATION' = 'FEISHU';
    let feishuMessageId: string | null = null;
    let resolvedOpenId: string | null = groupRecords[0].initiatorOpenId;
    let errorMessage: string | null = null;

    if (feishuConfigured) {
      try {
        const res = await sendFeishuGroupedReminder(groupRecords, messageContent);
        feishuMessageId = res.messageId;
        resolvedOpenId = res.openId;
        messageCount++;
      } catch (err: any) {
        status = 'FAILED';
        errorMessage = err?.response?.data?.msg || err.message;
      }
    } else {
      channel = 'LOCAL_SIMULATION';
      errorMessage = '未配置飞书机器人凭证或缺少发起人信息，已记录本地催票台账';
    }

    const now = new Date();
    for (const r of groupRecords) {
      const log = await prisma.reminderLog.create({
        data: {
          recordId: r.id,
          applyCode: r.applyCode,
          initiatorName: r.initiatorName || initiatorKey,
          initiatorOpenId: resolvedOpenId,
          messageContent:
            groupRecords.length > 1
              ? `${messageContent}（已与同发起人共 ${groupRecords.length} 笔合并发送）`
              : messageContent,
          channel,
          status,
          feishuMessageId,
          errorMessage,
        },
      });
      logs.push(log);

      if (status === 'SUCCESS') {
        sentCount++;
        await prisma.purchaseInvoiceRecord.update({
          where: { id: r.id },
          data: {
            lastRemindedAt: now,
            remindCount: { increment: 1 },
          },
        });
      } else {
        failedCount++;
      }
    }
  }

  return {
    groupCount: groups.size,
    messageCount,
    sentCount,
    failedCount,
    logs,
  };
}

/**
 * 发送单条记录催票消息
 */
export async function sendSingleReminder(recordId: number) {
  const record = await prisma.purchaseInvoiceRecord.findUnique({ where: { id: recordId } });
  if (!record) {
    throw new Error('台账记录不存在');
  }
  if (record.commentHasInvoice || record.invoiceStatus === '已开票' || record.remindStopped) {
    throw new Error('该流程已回票或已停止催票，无需继续提醒');
  }

  const res = await sendGroupedReminders([record]);
  return res.logs[0];
}

/**
 * 批量发送指定多条记录催票（自动按发起人合并为每人 1 条卡片）
 */
export async function sendSelectedReminders(recordIds: number[]) {
  const records = await prisma.purchaseInvoiceRecord.findMany({
    where: {
      id: { in: recordIds },
      invoiceStatus: { not: '已开票' },
      commentHasInvoice: false,
      remindStopped: false,
    },
    orderBy: { completedAt: 'asc' },
  });
  if (!records.length) {
    throw new Error('所选记录中没有符合催票条件的未回票单据');
  }
  const res = await sendGroupedReminders(records);
  return {
    eligibleCount: records.length,
    ...res,
  };
}

/**
 * 批量执行每周催票检查（按发起人自动合并发送，每人仅发 1 条汇总卡片）
 */
export async function runBatchReminders(forceAll = false) {
  const settings = await getTypedSettings();
  const intervalMs = Math.max(1, settings.reminder.intervalDays || 7) * 24 * 3600 * 1000;
  const now = Date.now();

  const candidates = await prisma.purchaseInvoiceRecord.findMany({
    where: {
      applyStatus: '已通过',
      invoiceStatus: { not: '已开票' },
      commentHasInvoice: false,
      remindStopped: false,
    },
    orderBy: { completedAt: 'asc' },
  });

  const eligible = candidates.filter((r) => {
    if (forceAll) return true;
    if (!r.lastRemindedAt) return true;
    return now - new Date(r.lastRemindedAt).getTime() >= intervalMs;
  });

  if (!eligible.length) {
    return {
      totalCandidates: candidates.length,
      eligibleCount: 0,
      groupCount: 0,
      messageCount: 0,
      sentCount: 0,
      failedCount: 0,
      logs: [],
    };
  }

  const res = await sendGroupedReminders(eligible);
  return {
    totalCandidates: candidates.length,
    eligibleCount: eligible.length,
    ...res,
  };
}
