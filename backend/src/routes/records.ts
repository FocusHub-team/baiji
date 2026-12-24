import Router from '@koa/router';
import multer from '@koa/multer';
import path from 'path';
import fs from 'fs';
import { prisma } from '../lib/prisma';
import { env } from '../config/env';
import { authMiddleware } from '../middlewares/auth';
import {
  calcTaxIncludedUnitPrice,
  checkSellerMatch,
  parseInvoiceFile,
} from '../services/invoiceParser.service';
import { ensureSupplierOption } from '../services/sync.service';
import { syncRecordToBitable } from '../services/feishu.service';
import { sendSingleReminder } from '../services/reminder.service';
import { buildSopInvoiceWorkbook } from '../services/export.service';

const uploadDir = path.join(env.uploadDir, 'invoices');
fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req: any, _file: any, cb: any) => cb(null, uploadDir),
  filename: (_req: any, file: any, cb: any) => {
    const ext = path.extname(file.originalname || '.pdf');
    cb(null, `inv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 } });

const router = new Router({ prefix: '/api/records' });
router.use(authMiddleware);

function buildWhere(query: Record<string, any>) {
  const where: any = {};
  if (query.applyStatus) where.applyStatus = String(query.applyStatus);
  if (query.invoiceStatus === 'PENDING') {
    where.invoiceStatus = { not: '已开票' };
  } else if (query.invoiceStatus) {
    where.invoiceStatus = String(query.invoiceStatus);
  }
  if (query.approvalInvoiceTag) where.approvalInvoiceTag = String(query.approvalInvoiceTag);
  if (query.supplierName1) where.supplierName1 = { contains: String(query.supplierName1), mode: 'insensitive' };
  if (query.initiatorName) where.initiatorName = { contains: String(query.initiatorName), mode: 'insensitive' };
  if (query.sellerMatchStatus) where.sellerMatchStatus = String(query.sellerMatchStatus);
  if (query.keyword) {
    const kw = String(query.keyword).trim();
    where.OR = [
      { applyCode: { contains: kw, mode: 'insensitive' } },
      { supplierName1: { contains: kw, mode: 'insensitive' } },
      { invoiceNumber: { contains: kw, mode: 'insensitive' } },
      { paymentEntity: { contains: kw, mode: 'insensitive' } },
      { bankAccountName: { contains: kw, mode: 'insensitive' } },
      { category: { contains: kw, mode: 'insensitive' } },
    ];
  }
  return where;
}

// 分页列表查询
router.get('/', async (ctx) => {
  const page = Math.max(1, Number(ctx.query.page || 1));
  const pageSize = Math.min(100, Math.max(1, Number(ctx.query.pageSize || 20)));
  const where = buildWhere(ctx.query);

  const [total, items] = await Promise.all([
    prisma.purchaseInvoiceRecord.count({ where }),
    prisma.purchaseInvoiceRecord.findMany({
      where,
      orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);

  ctx.body = { code: 200, data: { total, page, pageSize, items } };
});

// 纯本地预览解析发票 PDF（不写入数据库，方便快速测试识别效果）
router.post('/parse-preview', upload.single('file'), async (ctx) => {
  const file = (ctx as any).file;
  if (!file) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '请上传发票 PDF 文件' };
    return;
  }
  try {
    const parsed = await parseInvoiceFile(file.path);
    ctx.body = { code: 200, message: '本地识别完成', data: parsed };
  } finally {
    fs.unlink(file.path, () => {});
  }
});

// 还原 SOP 样式 Excel 导出
router.get('/export', async (ctx) => {
  const where = buildWhere(ctx.query);
  const records = await prisma.purchaseInvoiceRecord.findMany({
    where,
    orderBy: [{ completedAt: 'asc' }, { id: 'asc' }],
  });

  const buffer = await buildSopInvoiceWorkbook(records);
  const filename = encodeURIComponent(`采购进项发票登记表_${new Date().toISOString().slice(0, 10)}.xlsx`);
  ctx.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  ctx.set('Content-Disposition', `attachment; filename*=UTF-8''${filename}`);
  ctx.body = buffer;
});

// 新增采购付款单台账记录
router.post('/', async (ctx) => {
  const body = (ctx.request.body || {}) as any;
  if (!body.applyCode) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '申请编号不能为空' };
    return;
  }

  const exists = await prisma.purchaseInvoiceRecord.findUnique({ where: { applyCode: String(body.applyCode).trim() } });
  if (exists) {
    ctx.status = 400;
    ctx.body = { code: 400, message: `申请编号 ${body.applyCode} 已存在` };
    return;
  }

  if (body.supplierName1) {
    await ensureSupplierOption(body.supplierName1);
  }

  const quantity = body.quantity !== undefined && body.quantity !== '' && body.quantity !== null ? Number(body.quantity) : null;
  const totalAmount = body.totalAmount !== undefined && body.totalAmount !== '' && body.totalAmount !== null ? Number(body.totalAmount) : null;
  const taxIncludedUnitPrice = calcTaxIncludedUnitPrice(totalAmount, quantity);
  const sellerMatchStatus = checkSellerMatch(body.bankAccountName, body.sellerNameOnInvoice);

  const created = await prisma.purchaseInvoiceRecord.create({
    data: {
      applyCode: String(body.applyCode).trim(),
      applyStatus: body.applyStatus || '已通过',
      approvalType: body.approvalType || '采购付款单',
      completedAt: body.completedAt ? new Date(body.completedAt) : new Date(),
      initiatorName: body.initiatorName || '',
      initiatorOpenId: body.initiatorOpenId || null,
      approvalSupplierName: body.approvalSupplierName || body.supplierName1 || null,
      supplierName1: body.supplierName1 || null,
      paymentAmount: Number(body.paymentAmount || 0),
      paymentEntity: body.paymentEntity || null,
      bankAccountName: body.bankAccountName || null,
      bankAccountNo: body.bankAccountNo || null,
      bankName: body.bankName || null,
      approvalInvoiceTag: body.approvalInvoiceTag || '待开票',
      invoiceStatus: body.invoiceStatus || '',
      invoiceType: body.invoiceType || null,
      invoiceNumber: body.invoiceNumber || null,
      taxRate: body.taxRate || null,
      category: body.category || null,
      quantity,
      taxIncludedUnitPrice,
      amountExclTax: body.amountExclTax !== undefined && body.amountExclTax !== '' && body.amountExclTax !== null ? Number(body.amountExclTax) : null,
      taxAmount: body.taxAmount !== undefined && body.taxAmount !== '' && body.taxAmount !== null ? Number(body.taxAmount) : null,
      totalAmount,
      invoiceDate: body.invoiceDate || null,
      sellerNameOnInvoice: body.sellerNameOnInvoice || null,
      buyerNameOnInvoice: body.buyerNameOnInvoice || null,
      sellerMatchStatus,
      commentHasInvoice: Boolean(body.commentHasInvoice),
      remindStopped: body.invoiceStatus === '已开票' || Boolean(body.commentHasInvoice),
      remark: body.remark || null,
    },
  });

  ctx.body = { code: 200, message: '新增成功', data: created };
});

// 更新台账记录（自动重算含税单价与户名销售方核对状态）
router.put('/:id', async (ctx) => {
  const id = Number(ctx.params.id);
  const existing = await prisma.purchaseInvoiceRecord.findUnique({ where: { id } });
  if (!existing) {
    ctx.status = 404;
    ctx.body = { code: 404, message: '记录不存在' };
    return;
  }

  const body = (ctx.request.body || {}) as any;
  if (body.supplierName1) {
    await ensureSupplierOption(body.supplierName1);
  }

  const quantity =
    body.quantity !== undefined
      ? body.quantity === '' || body.quantity === null
        ? null
        : Number(body.quantity)
      : existing.quantity !== null
        ? Number(existing.quantity)
        : null;
  const totalAmount =
    body.totalAmount !== undefined
      ? body.totalAmount === '' || body.totalAmount === null
        ? null
        : Number(body.totalAmount)
      : existing.totalAmount !== null
        ? Number(existing.totalAmount)
        : null;

  const taxIncludedUnitPrice = calcTaxIncludedUnitPrice(totalAmount, quantity);
  const bankAccountName = body.bankAccountName !== undefined ? body.bankAccountName : existing.bankAccountName;
  const sellerNameOnInvoice = body.sellerNameOnInvoice !== undefined ? body.sellerNameOnInvoice : existing.sellerNameOnInvoice;
  const sellerMatchStatus = checkSellerMatch(bankAccountName, sellerNameOnInvoice);
  const invoiceStatus = body.invoiceStatus !== undefined ? body.invoiceStatus : existing.invoiceStatus;
  const commentHasInvoice = body.commentHasInvoice !== undefined ? Boolean(body.commentHasInvoice) : existing.commentHasInvoice;

  const updated = await prisma.purchaseInvoiceRecord.update({
    where: { id },
    data: {
      applyStatus: body.applyStatus ?? existing.applyStatus,
      completedAt: body.completedAt ? new Date(body.completedAt) : existing.completedAt,
      initiatorName: body.initiatorName ?? existing.initiatorName,
      initiatorOpenId: body.initiatorOpenId !== undefined ? body.initiatorOpenId : existing.initiatorOpenId,
      approvalSupplierName: body.approvalSupplierName ?? existing.approvalSupplierName,
      supplierName1: body.supplierName1 !== undefined ? body.supplierName1 : existing.supplierName1,
      paymentAmount: body.paymentAmount !== undefined ? Number(body.paymentAmount) : existing.paymentAmount,
      paymentEntity: body.paymentEntity !== undefined ? body.paymentEntity : existing.paymentEntity,
      bankAccountName,
      approvalInvoiceTag: body.approvalInvoiceTag ?? existing.approvalInvoiceTag,
      invoiceStatus,
      invoiceType: body.invoiceType !== undefined ? body.invoiceType : existing.invoiceType,
      invoiceNumber: body.invoiceNumber !== undefined ? body.invoiceNumber : existing.invoiceNumber,
      taxRate: body.taxRate !== undefined ? body.taxRate : existing.taxRate,
      category: body.category !== undefined ? body.category : existing.category,
      quantity,
      taxIncludedUnitPrice,
      amountExclTax:
        body.amountExclTax !== undefined
          ? body.amountExclTax === '' || body.amountExclTax === null
            ? null
            : Number(body.amountExclTax)
          : existing.amountExclTax,
      taxAmount:
        body.taxAmount !== undefined
          ? body.taxAmount === '' || body.taxAmount === null
            ? null
            : Number(body.taxAmount)
          : existing.taxAmount,
      totalAmount,
      invoiceDate: body.invoiceDate !== undefined ? body.invoiceDate : existing.invoiceDate,
      sellerNameOnInvoice,
      buyerNameOnInvoice: body.buyerNameOnInvoice !== undefined ? body.buyerNameOnInvoice : existing.buyerNameOnInvoice,
      sellerMatchStatus,
      commentHasInvoice,
      remindStopped: invoiceStatus === '已开票' || commentHasInvoice ? true : (body.remindStopped ?? existing.remindStopped),
      remark: body.remark !== undefined ? body.remark : existing.remark,
    },
  });

  ctx.body = { code: 200, message: '更新成功', data: updated };
});

// 删除记录
router.delete('/:id', async (ctx) => {
  const id = Number(ctx.params.id);
  await prisma.purchaseInvoiceRecord.delete({ where: { id } });
  ctx.body = { code: 200, message: '删除成功' };
});

// 上传发票 PDF / 图片并自动解析回填该条记录
router.post('/:id/upload-invoice', upload.single('file'), async (ctx) => {
  const id = Number(ctx.params.id);
  const existing = await prisma.purchaseInvoiceRecord.findUnique({ where: { id } });
  if (!existing) {
    ctx.status = 404;
    ctx.body = { code: 404, message: '记录不存在' };
    return;
  }

  const file = (ctx as any).file;
  if (!file) {
    ctx.status = 400;
    ctx.body = { code: 400, message: '请上传发票文件（PDF 或图片）' };
    return;
  }

  const parsed = await parseInvoiceFile(file.path);
  const sellerMatchStatus = checkSellerMatch(existing.bankAccountName, parsed.sellerName);
  const source = String((ctx.request.body as any)?.source || 'MANUAL');

  const updated = await prisma.purchaseInvoiceRecord.update({
    where: { id },
    data: {
      invoiceStatus: '已开票',
      invoiceType: parsed.invoiceType || existing.invoiceType,
      invoiceNumber: parsed.invoiceNumber || existing.invoiceNumber,
      taxRate: parsed.taxRate || existing.taxRate,
      category: parsed.category || existing.category,
      quantity: parsed.quantity ?? existing.quantity,
      taxIncludedUnitPrice: parsed.taxIncludedUnitPrice ?? existing.taxIncludedUnitPrice,
      amountExclTax: parsed.amountExclTax ?? existing.amountExclTax,
      taxAmount: parsed.taxAmount ?? existing.taxAmount,
      totalAmount: parsed.totalAmount ?? existing.totalAmount,
      invoiceDate: parsed.invoiceDate || existing.invoiceDate,
      sellerNameOnInvoice: parsed.sellerName || existing.sellerNameOnInvoice,
      buyerNameOnInvoice: parsed.buyerName || existing.buyerNameOnInvoice,
      sellerMatchStatus,
      invoiceSource: source,
      invoiceFileName: Buffer.from(file.originalname, 'latin1').toString('utf8'),
      invoiceFilePath: file.path,
      commentHasInvoice: source === 'COMMENT' ? true : existing.commentHasInvoice,
      remindStopped: true,
    },
  });

  ctx.body = {
    code: 200,
    message: sellerMatchStatus === 'MISMATCH' ? '发票解析已回填，但销售方名称与收款户名不一致，请人工复核' : '发票解析成功并已自动回填',
    data: { record: updated, parsed },
  };
});

// 批量回写飞书多维表格（传 recordIds 回写指定行；不传则自动回写全部“已开票且户名一致”或“未开票但有供应商名称1”且尚未回写的记录）
router.post('/batch-sync-bitable', async (ctx) => {
  const { recordIds } = (ctx.request.body || {}) as { recordIds?: number[] };
  const where: any =
    Array.isArray(recordIds) && recordIds.length > 0
      ? { id: { in: recordIds.map(Number) } }
      : {
          bitableSynced: false,
          OR: [
            { invoiceStatus: '已开票', sellerMatchStatus: 'MATCHED' },
            { invoiceStatus: { not: '已开票' }, supplierName1: { not: null } },
          ],
        };

  const records = await prisma.purchaseInvoiceRecord.findMany({ where });
  if (!records.length) {
    ctx.body = { code: 200, message: '当前没有待回填的记录', data: { total: 0, success: 0, failed: 0 } };
    return;
  }

  let success = 0;
  let failed = 0;
  const errors: string[] = [];

  for (const rec of records) {
    try {
      const res = await syncRecordToBitable(rec);
      if (res.synced) {
        success++;
        await prisma.purchaseInvoiceRecord.update({
          where: { id: rec.id },
          data: {
            bitableSynced: true,
            bitableSyncedAt: new Date(),
            feishuRecordId: res.feishuRecordId || rec.feishuRecordId,
          },
        });
      } else {
        failed++;
        errors.push(`${rec.applyCode}: ${res.message}`);
      }
    } catch (e: any) {
      failed++;
      const reason = e?.response?.data?.msg || e.message;
      console.error(`[BatchSync Error] ${rec.applyCode}:`, reason, e?.response?.data || '');
      errors.push(`${rec.applyCode}: ${reason}`);
    }
  }

  ctx.body = {
    code: 200,
    message:
      failed > 0
        ? `批量回填完成：成功 ${success} 条，失败 ${failed} 条（${errors.slice(0, 2).join('；')}）`
        : `批量回填完成：成功 ${success} 条`,
    data: { total: records.length, success, failed, errors },
  };
});

// 单条回写飞书多维表格
router.post('/:id/sync-bitable', async (ctx) => {
  const id = Number(ctx.params.id);
  const record = await prisma.purchaseInvoiceRecord.findUnique({ where: { id } });
  if (!record) {
    ctx.status = 404;
    ctx.body = { code: 404, message: '记录不存在' };
    return;
  }

  const res = await syncRecordToBitable(record);
  if (res.synced) {
    await prisma.purchaseInvoiceRecord.update({
      where: { id },
      data: {
        bitableSynced: true,
        bitableSyncedAt: new Date(),
        feishuRecordId: res.feishuRecordId || record.feishuRecordId,
      },
    });
  }
  ctx.body = { code: 200, message: res.message, data: res };
});

// 单条发送催票提醒
router.post('/:id/remind', async (ctx) => {
  const id = Number(ctx.params.id);
  const log = await sendSingleReminder(id);
  ctx.body = {
    code: 200,
    message: log.channel === 'FEISHU' ? '已向发起人发送飞书催票消息' : log.errorMessage || '已记录催票跟进',
    data: log,
  };
});

export default router;
