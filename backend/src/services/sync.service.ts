import path from 'path';
import { prisma } from '../lib/prisma';
import { env } from '../config/env';
import { getTypedSettings } from './settings.service';
import {
  downloadFeishuFile,
  FeishuApprovalFile,
  getApprovalInstanceDetail,
  listBitableApprovedRecords,
  syncRecordToBitable,
} from './feishu.service';
import { calcTaxIncludedUnitPrice, checkSellerMatch, parseInvoiceFile } from './invoiceParser.service';
import { runBatchReminders } from './reminder.service';

function isInvoiceCandidate(file: FeishuApprovalFile): boolean {
  const lower = (file.name || '').toLowerCase();
  if (lower.endsWith('.pdf')) return true;
  if (/\.(png|jpg|jpeg|webp)$/.test(lower) && /发票|invoice|fp/i.test(lower)) return true;
  return false;
}

/**
 * 确保「供应商名称1」字典存在该选项（SOP：复制后选项无名称的直接创建选项）
 */
export async function ensureSupplierOption(supplierName?: string | null) {
  const trimmed = (supplierName || '').trim();
  if (!trimmed) return;
  await prisma.supplierOption.upsert({
    where: { name: trimmed },
    update: {},
    create: { name: trimmed },
  });
}

/**
 * 执行 SOP 全流程同步任务：
 * 1. 从飞书多维表格「采购付款单」拉取 申请状态=已通过 的全量记录，同步到本地 PostgreSQL 台账与供应商字典
 * 2. 对未开票记录，若已开通飞书审批详情权限，则自动拉取审批详情、评论区与附件发票（评论优先），自动解析并核对户名，回写多维表格
 * 3. 若 taskScope 包含催票，则执行每周未回票跟进
 */
export async function runSopSyncTask(
  triggerType: 'MANUAL' | 'CRON' = 'MANUAL',
  taskScope: 'ALL' | 'SYNC_ONLY' | 'SYNC_AND_WRITEBACK' | 'REMIND_ONLY' = 'ALL'
) {
  const taskLog = await prisma.syncTaskLog.create({
    data: {
      triggerType,
      taskScope,
      status: 'RUNNING',
      summary: '任务执行中...',
    },
  });

  const details: string[] = [];
  let totalScanned = 0;
  let newlyRegistered = 0;
  let skippedCount = 0;
  let mismatchCount = 0;
  let writeBackCount = 0;
  let reminderSentCount = 0;
  let errorCount = 0;
  let approvalPermDenied = false;

  try {
    const settings = await getTypedSettings();
    // SYNC_AND_WRITEBACK 强制开启一致自动回填；SYNC_ONLY 强制仅同步本地不回填；ALL 遵循系统设置 autoWriteBack
    const shouldWriteBack =
      taskScope === 'SYNC_AND_WRITEBACK'
        ? true
        : taskScope === 'SYNC_ONLY'
          ? false
          : settings.feishu.autoWriteBack;

    if (taskScope === 'ALL' || taskScope === 'SYNC_ONLY' || taskScope === 'SYNC_AND_WRITEBACK') {
      if (!settings.feishu.appId || !settings.feishu.appSecret || !settings.feishu.bitableAppToken || !settings.feishu.bitableTableId) {
        details.push('提示：未完整配置飞书 App ID / App Secret / 多维表格参数，跳过飞书远端拉取。');
      } else {
        const bitableRows = await listBitableApprovedRecords();
        totalScanned = bitableRows.length;
        details.push(`从飞书多维表格拉取到 ${bitableRows.length} 条「已通过」采购付款单`);

        for (const row of bitableRows) {
          try {
            const supplierName1 = row.supplierName1 || row.rawSupplierName || '';
            if (supplierName1) {
              await ensureSupplierOption(supplierName1);
            }

            const existing = await prisma.purchaseInvoiceRecord.findUnique({
              where: { applyCode: row.applyCode },
            });

            // 基础字段同步（保留本地已解析的发票字段不被空值覆盖）
            const alreadyRegisteredInBitable = row.invoiceStatus === '已开票';
            const alreadyRegisteredLocal = existing?.invoiceStatus === '已开票';
            const isAlreadyRegistered = alreadyRegisteredInBitable || alreadyRegisteredLocal;

            const baseData: any = {
              feishuRecordId: row.feishuRecordId,
              applyLink: row.applyLink || existing?.applyLink || null,
              feishuInstanceCode: row.feishuInstanceCode || existing?.feishuInstanceCode || null,
              applyStatus: row.applyStatus,
              approvalType: row.approvalType,
              completedAt: row.completedAt,
              initiatorName: row.initiatorName || existing?.initiatorName || '',
              initiatorOpenId: row.initiatorOpenId || existing?.initiatorOpenId || null,
              currentHandler: row.currentHandler || null,
              rawSupplierName: row.rawSupplierName || null,
              supplierName1: supplierName1 || existing?.supplierName1 || null,
              paymentAmount: row.paymentAmount,
              paymentEntity: row.paymentEntity || null,
              bankAccountName: row.bankAccountName || existing?.bankAccountName || null,
              bankName: row.bankName || existing?.bankName || null,
              approvalInvoiceTag: row.approvalInvoiceTag,
              attachmentCount: row.attachmentCount,
              remark: row.remark || existing?.remark || null,
            };

            if (alreadyRegisteredInBitable) {
              Object.assign(baseData, {
                invoiceStatus: '已开票',
                invoiceType: row.invoiceType || existing?.invoiceType || null,
                invoiceNumber: row.invoiceNumber || existing?.invoiceNumber || null,
                taxRate: row.taxRate || existing?.taxRate || null,
                category: row.category || existing?.category || null,
                quantity: row.quantity ?? existing?.quantity ?? null,
                taxIncludedUnitPrice:
                  row.taxIncludedUnitPrice ??
                  calcTaxIncludedUnitPrice(row.totalAmount, row.quantity) ??
                  existing?.taxIncludedUnitPrice ??
                  null,
                amountExclTax: row.amountExclTax ?? existing?.amountExclTax ?? null,
                taxAmount: row.taxAmount ?? existing?.taxAmount ?? null,
                totalAmount: row.totalAmount ?? existing?.totalAmount ?? null,
                invoiceDate: row.invoiceDate || existing?.invoiceDate || null,
                bitableSynced: true,
                remindStopped: true,
              });
            }

            const saved = await prisma.purchaseInvoiceRecord.upsert({
              where: { applyCode: row.applyCode },
              update: baseData,
              create: {
                applyCode: row.applyCode,
                ...baseData,
              },
            });

            // SOP：已登记的跳过（包括 发票列待开票 + 发票状态列已开票）
            if (isAlreadyRegistered) {
              // 若本地已登记且户名核对一致、但尚未回写多维表格（例如之前仅本地同步或无写权限），本次开启回填时自动补回写
              if (
                shouldWriteBack &&
                !alreadyRegisteredInBitable &&
                saved.invoiceStatus === '已开票' &&
                !saved.bitableSynced &&
                saved.sellerMatchStatus === 'MATCHED'
              ) {
                const wb = await syncRecordToBitable(saved);
                if (wb.synced) {
                  writeBackCount++;
                  await prisma.purchaseInvoiceRecord.update({
                    where: { id: saved.id },
                    data: { bitableSynced: true, bitableSyncedAt: new Date() },
                  });
                  details.push(`[自动补回填] ${saved.applyCode} 户名一致，已自动回填飞书多维表格`);
                }
              }
              skippedCount++;
              continue;
            }

            // 对未开票记录，尝试拉取飞书审批详情中的评论区/附件发票
            if (!approvalPermDenied && saved.feishuInstanceCode && /^[0-9A-F-]{36}$/i.test(saved.feishuInstanceCode)) {
              try {
                const detail = await getApprovalInstanceDetail(saved.feishuInstanceCode);
                const supFromApproval = detail.approvalSupplierName || saved.supplierName1 || '';
                if (supFromApproval) {
                  await ensureSupplierOption(supFromApproval);
                }

                const commentInvoices = detail.commentFiles.filter(isInvoiceCandidate);
                const attachInvoices = detail.attachments.filter(isInvoiceCandidate);
                const candidates = [...commentInvoices, ...attachInvoices];

                const updateObj: any = {
                  approvalSupplierName: detail.approvalSupplierName || saved.approvalSupplierName,
                  supplierName1: saved.supplierName1 || supFromApproval || null,
                  bankAccountName: detail.bankAccountName || saved.bankAccountName,
                  attachmentsJson: detail.attachments,
                  commentFilesJson: detail.commentFiles,
                  commentHasInvoice: commentInvoices.length > 0,
                };

                // 按“评论区优先于附件”的顺序尝试下载并识别，仅当确认解析出有效发票号码或价税合计时才认定为发票（过滤对账单 PDF）
                let matchedInvoice: { file: FeishuApprovalFile; savePath: string; parsed: Awaited<ReturnType<typeof parseInvoiceFile>> } | null = null;
                for (const candidate of candidates) {
                  try {
                    const safeName = `${saved.applyCode}_${Date.now()}_${path.basename(candidate.name).replace(/[^\w.\-\u4e00-\u9fa5]/g, '_')}`;
                    const savePath = path.join(env.uploadDir, 'invoices', safeName);
                    await downloadFeishuFile(candidate.url, savePath);
                    const parsed = await parseInvoiceFile(savePath);
                    if (parsed.invoiceNumber || (parsed.totalAmount !== null && parsed.invoiceDate)) {
                      matchedInvoice = { file: candidate, savePath, parsed };
                      break;
                    }
                  } catch {
                    // 非发票或无法解析的附件跳过，继续检查下一个候选文件
                  }
                }

                if (matchedInvoice) {
                  const { file: targetFile, savePath, parsed } = matchedInvoice;
                  const matchStatus = checkSellerMatch(updateObj.bankAccountName, parsed.sellerName);
                  if (matchStatus === 'MISMATCH') mismatchCount++;

                  Object.assign(updateObj, {
                    invoiceStatus: '已开票',
                    invoiceType: parsed.invoiceType,
                    invoiceNumber: parsed.invoiceNumber,
                    taxRate: parsed.taxRate,
                    category: parsed.category,
                    quantity: parsed.quantity,
                    taxIncludedUnitPrice: parsed.taxIncludedUnitPrice,
                    amountExclTax: parsed.amountExclTax,
                    taxAmount: parsed.taxAmount,
                    totalAmount: parsed.totalAmount,
                    invoiceDate: parsed.invoiceDate,
                    sellerNameOnInvoice: parsed.sellerName,
                    buyerNameOnInvoice: parsed.buyerName,
                    sellerMatchStatus: matchStatus,
                    invoiceSource: targetFile.source,
                    invoiceFileName: targetFile.name,
                    invoiceFilePath: savePath,
                    commentHasInvoice: targetFile.source === 'COMMENT' ? true : updateObj.commentHasInvoice,
                    remindStopped: true,
                  });
                  newlyRegistered++;
                  details.push(`[自动登记] ${saved.applyCode} (${targetFile.source === 'COMMENT' ? '评论区' : '附件'}: ${targetFile.name}) 发票号=${parsed.invoiceNumber} 户名核对=${matchStatus}`);
                } else if (updateObj.commentHasInvoice) {
                  updateObj.remindStopped = true;
                }

                const finalSaved = await prisma.purchaseInvoiceRecord.update({
                  where: { id: saved.id },
                  data: updateObj,
                });

                // 风控与 SOP 回填规则：
                // 1) 已开票 + 户名一致（MATCHED）：自动回填供应商名称1 + 全部发票字段
                // 2) 已开票 + 户名不一致：保留在本地待人工复核，不自动回填发票字段
                // 3) 未开票 + 已有供应商名称1（且多维表格原值为空或未回写）：自动回填「供应商名称1」
                if (shouldWriteBack) {
                  if (finalSaved.invoiceStatus === '已开票') {
                    if (finalSaved.sellerMatchStatus === 'MATCHED') {
                      const wb = await syncRecordToBitable(finalSaved);
                      if (wb.synced) {
                        writeBackCount++;
                        await prisma.purchaseInvoiceRecord.update({
                          where: { id: finalSaved.id },
                          data: { bitableSynced: true, bitableSyncedAt: new Date() },
                        });
                        details.push(`[已自动回填] ${saved.applyCode} 户名一致，已回写供应商与全部发票字段`);
                      }
                    } else {
                      details.push(
                        `[保留未回写] ${saved.applyCode} 发票核对状态=${finalSaved.sellerMatchStatus}（收款户名「${finalSaved.bankAccountName || '空'}」 vs 发票销售方「${finalSaved.sellerNameOnInvoice || '空'}」），已保留在本地待人工复核`
                      );
                    }
                  } else if (finalSaved.supplierName1 && (!row.supplierName1 || !finalSaved.bitableSynced)) {
                    const wb = await syncRecordToBitable(finalSaved);
                    if (wb.synced) {
                      writeBackCount++;
                      await prisma.purchaseInvoiceRecord.update({
                        where: { id: finalSaved.id },
                        data: { bitableSynced: true, bitableSyncedAt: new Date() },
                      });
                      details.push(`[已回填供应商] ${saved.applyCode} 未开票，已回写供应商名称1「${finalSaved.supplierName1}」`);
                    }
                  }
                }
              } catch (apErr: any) {
                const msg = apErr?.response?.data?.msg || apErr.message || '';
                if (msg.includes('99991672') || msg.includes('approval:approval')) {
                  approvalPermDenied = true;
                  details.push('提示：机器人尚未开通审批详情权限（approval:approval:readonly），本次仅同步多维表格台账，跳过自动拉取审批评论与附件发票。');
                } else {
                  errorCount++;
                  details.push(`[审批拉取异常] ${saved.applyCode}: ${msg}`);
                }
              }
            }
          } catch (itemErr: any) {
            errorCount++;
            details.push(`[记录同步异常] ${row.applyCode}: ${itemErr.message}`);
          }
        }
      }
    }

    if (taskScope === 'ALL' || taskScope === 'REMIND_ONLY') {
      const remRes = await runBatchReminders();
      reminderSentCount = remRes.sentCount;
      errorCount += remRes.failedCount;
      details.push(`催票检查完成：符合条件 ${remRes.eligibleCount} 条，成功 ${remRes.sentCount} 条，失败 ${remRes.failedCount} 条`);
    }

    const summary = `扫描 ${totalScanned} 条，新登记 ${newlyRegistered} 条，自动回填 ${writeBackCount} 条，已登记跳过 ${skippedCount} 条，户名不符 ${mismatchCount} 条，催票 ${reminderSentCount} 条，异常 ${errorCount} 条`;

    return await prisma.syncTaskLog.update({
      where: { id: taskLog.id },
      data: {
        status: 'SUCCESS',
        totalScanned,
        newlyRegistered,
        skippedCount,
        mismatchCount,
        reminderSentCount,
        errorCount,
        summary,
        detailJson: details,
        finishedAt: new Date(),
      },
    });
  } catch (err: any) {
    return await prisma.syncTaskLog.update({
      where: { id: taskLog.id },
      data: {
        status: 'FAILED',
        totalScanned,
        newlyRegistered,
        skippedCount,
        mismatchCount,
        reminderSentCount,
        errorCount: errorCount + 1,
        summary: `执行失败: ${err.message}`,
        detailJson: [...details, `致命异常: ${err.message}`],
        finishedAt: new Date(),
      },
    });
  }
}
