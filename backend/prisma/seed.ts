import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

async function main() {
  console.log('开始初始化舒氧采购进项发票登记系统数据库...');

  // 1. 初始化默认管理员账号
  const passwordHash = await bcrypt.hash('admin123', 10);
  await prisma.user.upsert({
    where: { username: 'admin' },
    update: {},
    create: {
      username: 'admin',
      passwordHash,
      realName: '财务管理员',
      role: 'admin',
      status: 1,
    },
  });

  // 2. 初始化系统配置
  const defaultSettings = [
    { key: 'feishu.appId', value: process.env.FEISHU_APP_ID || '', category: 'feishu', description: '飞书自建应用 App ID' },
    { key: 'feishu.appSecret', value: process.env.FEISHU_APP_SECRET || '', category: 'feishu', description: '飞书自建应用 App Secret' },
    { key: 'feishu.approvalCode', value: process.env.FEISHU_APPROVAL_CODE || '', category: 'feishu', description: '采购付款单审批定义 Code' },
    { key: 'feishu.bitableAppToken', value: process.env.FEISHU_BITABLE_APP_TOKEN || 'EkRFbei4IamwkAshYvHcko5fnKT', category: 'feishu', description: '多维表格 App Token' },
    { key: 'feishu.bitableTableId', value: process.env.FEISHU_BITABLE_TABLE_ID || '', category: 'feishu', description: '采购付款单数据表 Table ID' },
    { key: 'feishu.autoWriteBack', value: 'true', category: 'feishu', description: '登记后自动回写飞书多维表格' },
    { key: 'ocr.enabled', value: 'false', category: 'ocr', description: '启用第三方 OCR / AI 视觉兜底（图片/扫描件发票）' },
    { key: 'ocr.apiBaseUrl', value: process.env.OCR_API_BASE_URL || '', category: 'ocr', description: 'OpenAI 兼容视觉接口地址' },
    { key: 'ocr.apiKey', value: process.env.OCR_API_KEY || '', category: 'ocr', description: '视觉接口 API Key' },
    { key: 'ocr.model', value: process.env.OCR_MODEL || 'gpt-4o-mini', category: 'ocr', description: '视觉模型名称' },
    { key: 'reminder.cronEnabled', value: 'true', category: 'reminder', description: '启用每周五自动登记与催票定时任务' },
    { key: 'reminder.cronExpression', value: '30 9 * * 5', category: 'reminder', description: '定时任务 Cron 表达式（默认每周五 09:30）' },
    { key: 'reminder.intervalDays', value: '7', category: 'reminder', description: '未回票重复提醒间隔（天）' },
    { key: 'reminder.messageTemplate', value: '辛苦看下这个发票有开出来吗', category: 'reminder', description: '飞书催票固定话术' },
  ];

  for (const s of defaultSettings) {
    await prisma.systemSetting.upsert({
      where: { key: s.key },
      update: {},
      create: s,
    });
  }

  // 3. 初始化供应商名称1 字典选项
  const supplierNames = [
    { name: '义乌市浩裕服饰有限公司', color: '#409EFF' },
    { name: '浩芬田', color: '#67C23A' },
    { name: '姿璐', color: '#E6A23C' },
    { name: '娇灿', color: '#F56C6C' },
    { name: '贴心暖', color: '#909399' },
    { name: '左尔', color: '#409EFF' },
    { name: '健裕', color: '#67C23A' },
    { name: '雪豹', color: '#E6A23C' },
    { name: '东阳市凯丽达印刷有限公司', color: '#909399' },
  ];

  for (const sup of supplierNames) {
    await prisma.supplierOption.upsert({
      where: { name: sup.name },
      update: {},
      create: sup,
    });
  }

  // 4. 初始化符合 SOP 各类业务场景的初始台账记录（仅在表为空时写入）
  const existingCount = await prisma.purchaseInvoiceRecord.count();
  if (existingCount === 0) {
    const sampleRecords = [
      {
        applyCode: '202611160014',
        applyStatus: '已通过',
        approvalType: '采购付款单',
        completedAt: new Date('2026-11-16T15:02:00+08:00'),
        initiatorName: '李萍',
        approvalSupplierName: '义乌市浩裕服饰有限公司',
        supplierName1: '义乌市浩裕服饰有限公司',
        paymentAmount: 101500.0,
        paymentEntity: '东阳市仲有贸易有限公司',
        bankAccountName: '棉航服饰(义乌)有限公司',
        bankAccountNo: '3308 0020 2010 0019 0549',
        bankName: '浙江泰隆商业银行金华义乌支行',
        approvalInvoiceTag: '已开票',
        attachmentCount: 3,
        invoiceStatus: '已开票',
        invoiceType: '增值税普通发票',
        invoiceNumber: '263320000009875422006',
        taxRate: '1%',
        category: '*服装*内裤',
        quantity: 11941,
        taxIncludedUnitPrice: 101500.0 / 11941,
        amountExclTax: 100495.05,
        taxAmount: 1004.95,
        totalAmount: 101500.0,
        invoiceDate: '2026年11月13日',
        sellerNameOnInvoice: '棉航服饰（义乌）有限公司',
        buyerNameOnInvoice: '东阳市仲有贸易有限公司',
        sellerMatchStatus: 'MATCHED',
        invoiceSource: 'ATTACHMENT',
        invoiceFileName: '东阳市仲有贸易有限公司101500.pdf',
        commentHasInvoice: false,
        bitableSynced: true,
        bitableSyncedAt: new Date('2026-11-18T10:00:00+08:00'),
        remindStopped: true,
      },
      {
        applyCode: '202611090014',
        applyStatus: '已通过',
        approvalType: '采购付款单',
        completedAt: new Date('2026-11-09T18:20:00+08:00'),
        initiatorName: '李萍',
        approvalSupplierName: '姿璐',
        supplierName1: '姿璐',
        paymentAmount: 10597.5,
        paymentEntity: '丝隐（杭州）品牌管理有限公司',
        bankAccountName: '义乌市姿璐服饰有限公司',
        approvalInvoiceTag: '待开票',
        attachmentCount: 1,
        invoiceStatus: '已开票',
        invoiceType: '增值税专用发票',
        invoiceNumber: '263320000009796373476',
        taxRate: '13%',
        category: '服装*打底衫',
        quantity: 375,
        taxIncludedUnitPrice: 10597.5 / 375,
        amountExclTax: 9378.32,
        taxAmount: 1219.18,
        totalAmount: 10597.5,
        invoiceDate: '2026年11月11日',
        sellerNameOnInvoice: '义乌市姿璐服饰有限公司',
        buyerNameOnInvoice: '丝隐（杭州）品牌管理有限公司',
        sellerMatchStatus: 'MATCHED',
        invoiceSource: 'COMMENT',
        invoiceFileName: '姿璐10597.5pdf.pdf',
        commentHasInvoice: true,
        bitableSynced: true,
        bitableSyncedAt: new Date('2026-11-13T09:30:00+08:00'),
        remindStopped: true,
        remark: '评论区补传发票，人工已登记跳过',
      },
      {
        applyCode: '202611110015',
        applyStatus: '已通过',
        approvalType: '采购付款单',
        completedAt: new Date('2026-11-12T18:27:00+08:00'),
        initiatorName: '李萍',
        approvalSupplierName: '浩芬田',
        supplierName1: '浩芬田',
        paymentAmount: 213302.26,
        paymentEntity: '丝隐（杭州）品牌管理有限公司',
        bankAccountName: '浦江县浩芬田服饰有限公司',
        approvalInvoiceTag: '待开票',
        attachmentCount: 1,
        invoiceStatus: '已开票',
        invoiceType: '增值税专用发票',
        invoiceNumber: '263320000010006936651',
        taxRate: '13%',
        category: '服装*裤子',
        quantity: 6991,
        taxIncludedUnitPrice: 213302.26 / 6991,
        amountExclTax: 188763.06,
        taxAmount: 24539.2,
        totalAmount: 213302.26,
        invoiceDate: '2026年11月18日',
        sellerNameOnInvoice: '浦江县浩芬田服饰有限公司',
        buyerNameOnInvoice: '丝隐（杭州）品牌管理有限公司',
        sellerMatchStatus: 'MATCHED',
        invoiceSource: 'COMMENT',
        invoiceFileName: '213302.26.pdf',
        commentHasInvoice: true,
        bitableSynced: true,
        bitableSyncedAt: new Date('2026-11-20T09:35:00+08:00'),
        remindStopped: true,
      },
      {
        applyCode: '202612070007',
        applyStatus: '已通过',
        approvalType: '采购付款单',
        completedAt: new Date('2026-12-08T15:57:00+08:00'),
        initiatorName: '李萍',
        approvalSupplierName: '贴心暖',
        supplierName1: '贴心暖',
        paymentAmount: 22295.5,
        paymentEntity: '丝隐（杭州）品牌管理有限公司',
        bankAccountName: '温州立极暖服饰有限公司',
        approvalInvoiceTag: '待开票',
        attachmentCount: 1,
        invoiceStatus: '',
        sellerMatchStatus: 'UNCHECKED',
        commentHasInvoice: false,
        bitableSynced: false,
        remindCount: 1,
        lastRemindedAt: new Date('2026-12-11T09:30:00+08:00'),
        remindStopped: false,
        remark: '未回票，每周五持续跟进',
      },
      {
        applyCode: '202612140005',
        applyStatus: '已通过',
        approvalType: '采购付款单',
        completedAt: new Date('2026-12-14T12:01:00+08:00'),
        initiatorName: '潘江美',
        approvalSupplierName: '佛山市斌进服装辅料有限公司',
        supplierName1: '佛山市斌进服装辅料有限公司',
        paymentAmount: 29808.0,
        paymentEntity: '丝隐（杭州）品牌管理有限公司',
        bankAccountName: '佛山市斌进服装辅料有限公司',
        approvalInvoiceTag: '待开票',
        attachmentCount: 1,
        invoiceStatus: '',
        sellerMatchStatus: 'UNCHECKED',
        commentHasInvoice: false,
        bitableSynced: false,
        remindCount: 0,
        remindStopped: false,
      },
      {
        applyCode: '202612150023',
        applyStatus: '已通过',
        approvalType: '采购付款单',
        completedAt: new Date('2026-12-15T18:55:00+08:00'),
        initiatorName: '李萍',
        approvalSupplierName: '浩芬田',
        supplierName1: '浩芬田',
        paymentAmount: 321000.0,
        paymentEntity: '浙江舒氧供应链有限公司',
        bankAccountName: '浦江县浩芬田服饰有限公司',
        approvalInvoiceTag: '待开票',
        attachmentCount: 2,
        invoiceStatus: '',
        sellerMatchStatus: 'UNCHECKED',
        commentHasInvoice: false,
        bitableSynced: false,
        remindCount: 0,
        remindStopped: false,
      },
    ];

    for (const rec of sampleRecords) {
      await prisma.purchaseInvoiceRecord.create({ data: rec });
    }

    // 补充一条催票记录示例
    const tianxinnuan = await prisma.purchaseInvoiceRecord.findUnique({
      where: { applyCode: '202612070007' },
    });
    if (tianxinnuan) {
      await prisma.reminderLog.create({
        data: {
          recordId: tianxinnuan.id,
          applyCode: tianxinnuan.applyCode,
          initiatorName: tianxinnuan.initiatorName,
          messageContent: '辛苦看下这个发票有开出来吗',
          channel: 'FEISHU',
          status: 'SUCCESS',
          sentAt: new Date('2026-12-11T09:30:00+08:00'),
        },
      });
    }
  }

  console.log('数据库初始化完成！默认账号：admin / admin123');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
