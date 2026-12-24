import ExcelJS from 'exceljs';
import { PurchaseInvoiceRecord } from '@prisma/client';

/**
 * 严格还原 SOP「采购进项发票登记表」多维表格列结构与企业级打印样式
 * 包含公式列：含税单价 = IF(数量>0, 价税合计/数量, "")
 */
export async function buildSopInvoiceWorkbook(records: PurchaseInvoiceRecord[]): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = '舒氧采购进项发票登记系统';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('采购付款单', {
    views: [{ state: 'frozen', ySplit: 2, xSplit: 1 }],
    pageSetup: {
      orientation: 'landscape',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      paperSize: 9, // A4
    },
  });

  const columns = [
    { header: '申请编号', key: 'applyCode', width: 17 },
    { header: '申请状态', key: 'applyStatus', width: 11 },
    { header: '完成时间', key: 'completedAt', width: 18 },
    { header: '发起人', key: 'initiatorName', width: 11 },
    { header: '供应商名称1', key: 'supplierName1', width: 24 },
    { header: '本次付款金额', key: 'paymentAmount', width: 15 },
    { header: '付款主体', key: 'paymentEntity', width: 26 },
    { header: '收款户名', key: 'bankAccountName', width: 24 },
    { header: '发票', key: 'approvalInvoiceTag', width: 11 },
    { header: '发票状态', key: 'invoiceStatus', width: 11 },
    { header: '发票类型', key: 'invoiceType', width: 18 },
    { header: '数电发票号码', key: 'invoiceNumber', width: 25 },
    { header: '税率', key: 'taxRate', width: 9 },
    { header: '类目', key: 'category', width: 18 },
    { header: '数量', key: 'quantity', width: 12 },
    { header: '含税单价', key: 'taxIncludedUnitPrice', width: 15 },
    { header: '不含税金额', key: 'amountExclTax', width: 15 },
    { header: '税额', key: 'taxAmount', width: 13 },
    { header: '价税合计', key: 'totalAmount', width: 15 },
    { header: '开票日期', key: 'invoiceDate', width: 16 },
    { header: '户名销售方核对', key: 'sellerMatchStatus', width: 15 },
  ];

  // 设置列宽
  sheet.columns = columns.map((c) => ({ key: c.key, width: c.width }));

  // 第 1 行：大标题行（合并 A1:U1）
  sheet.mergeCells(1, 1, 1, columns.length);
  const titleCell = sheet.getCell(1, 1);
  titleCell.value = '采购进项发票登记表（采购付款单）';
  titleCell.font = { name: '微软雅黑', size: 14, bold: true, color: { argb: 'FF1F2329' } };
  titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
  titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F0FE' } };
  sheet.getRow(1).height = 30;

  // 第 2 行：表头行
  const headerRow = sheet.getRow(2);
  headerRow.height = 24;
  columns.forEach((col, idx) => {
    const cell = headerRow.getCell(idx + 1);
    cell.value = col.header;
    cell.font = { name: '微软雅黑', size: 10, bold: true, color: { argb: 'FF1F2329' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    // 区分审批源列（淡灰蓝）与财务登记列（淡蓝高亮，呼应 SOP 红框区）
    const isRegisterCol = idx >= 9 && idx <= 19;
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: isRegisterCol ? 'FFD9E8FF' : 'FFF2F3F5' },
    };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFBFBFBF' } },
      bottom: { style: 'medium', color: { argb: 'FF8C8C8C' } },
      left: { style: 'thin', color: { argb: 'FFBFBFBF' } },
      right: { style: 'thin', color: { argb: 'FFBFBFBF' } },
    };
  });

  const matchMap: Record<string, string> = {
    MATCHED: '一致',
    MISMATCH: '不一致',
    UNCHECKED: '待核对',
  };

  // 数据行（从第 3 行开始）
  records.forEach((rec, i) => {
    const rowIdx = i + 3;
    const row = sheet.getRow(rowIdx);
    row.height = 22;

    const completedStr = rec.completedAt
      ? new Date(rec.completedAt).toISOString().replace('T', ' ').slice(0, 16)
      : '';

    const values: any[] = [
      rec.applyCode,
      rec.applyStatus,
      completedStr,
      rec.initiatorName || '',
      rec.supplierName1 || '',
      rec.paymentAmount !== null ? Number(rec.paymentAmount) : null,
      rec.paymentEntity || '',
      rec.bankAccountName || '',
      rec.approvalInvoiceTag || '',
      rec.invoiceStatus || '',
      rec.invoiceType || '',
      rec.invoiceNumber || '',
      rec.taxRate || '',
      rec.category || '',
      rec.quantity !== null && rec.quantity !== undefined ? Number(rec.quantity) : null,
      // 含税单价使用 Excel 公式自动运算：S 列(价税合计) / O 列(数量)
      rec.quantity !== null && rec.totalAmount !== null
        ? {
            formula: `IF(O${rowIdx}>0,S${rowIdx}/O${rowIdx},"")`,
            result: rec.taxIncludedUnitPrice !== null ? Number(rec.taxIncludedUnitPrice) : undefined,
          }
        : null,
      rec.amountExclTax !== null && rec.amountExclTax !== undefined ? Number(rec.amountExclTax) : null,
      rec.taxAmount !== null && rec.taxAmount !== undefined ? Number(rec.taxAmount) : null,
      rec.totalAmount !== null && rec.totalAmount !== undefined ? Number(rec.totalAmount) : null,
      rec.invoiceDate || '',
      matchMap[rec.sellerMatchStatus] || '待核对',
    ];

    values.forEach((val, colIdx) => {
      const cell = row.getCell(colIdx + 1);
      cell.value = val;
      cell.font = { name: '微软雅黑', size: 10, color: { argb: 'FF303133' } };
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFD9D9D9' } },
        bottom: { style: 'thin', color: { argb: 'FFD9D9D9' } },
        left: { style: 'thin', color: { argb: 'FFD9D9D9' } },
        right: { style: 'thin', color: { argb: 'FFD9D9D9' } },
      };

      // 对齐与数字格式
      if ([5, 14, 15, 16, 17, 18].includes(colIdx)) {
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
        if (colIdx === 14) cell.numFmt = '#,##0';
        else if (colIdx === 15) cell.numFmt = '0.000000';
        else cell.numFmt = '#,##0.00';
      } else if ([0, 1, 2, 3, 8, 9, 10, 11, 12, 19, 20].includes(colIdx)) {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      } else {
        cell.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
      }

      // 状态色标记
      if (colIdx === 9 && val === '已开票') {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE1F3D8' } };
        cell.font = { name: '微软雅黑', size: 10, color: { argb: 'FF529B2E' }, bold: true };
      } else if (colIdx === 8 && val === '待开票') {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFAECD8' } };
        cell.font = { name: '微软雅黑', size: 10, color: { argb: 'FFB88230' } };
      } else if (colIdx === 20 && val === '不一致') {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDE2E2' } };
        cell.font = { name: '微软雅黑', size: 10, color: { argb: 'FFC45656' }, bold: true };
      }
    });
  });

  // 合计行
  if (records.length > 0) {
    const sumRowIdx = records.length + 3;
    const sumRow = sheet.getRow(sumRowIdx);
    sumRow.height = 24;
    sumRow.getCell(1).value = `合计（${records.length} 条）`;
    sumRow.getCell(6).value = { formula: `SUM(F3:F${sumRowIdx - 1})` };
    sumRow.getCell(15).value = { formula: `SUM(O3:O${sumRowIdx - 1})` };
    sumRow.getCell(17).value = { formula: `SUM(Q3:Q${sumRowIdx - 1})` };
    sumRow.getCell(18).value = { formula: `SUM(R3:R${sumRowIdx - 1})` };
    sumRow.getCell(19).value = { formula: `SUM(S3:S${sumRowIdx - 1})` };

    for (let c = 1; c <= columns.length; c++) {
      const cell = sumRow.getCell(c);
      cell.font = { name: '微软雅黑', size: 10, bold: true, color: { argb: 'FF1F2329' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F7FA' } };
      cell.border = {
        top: { style: 'medium', color: { argb: 'FF8C8C8C' } },
        bottom: { style: 'medium', color: { argb: 'FF8C8C8C' } },
        left: { style: 'thin', color: { argb: 'FFBFBFBF' } },
        right: { style: 'thin', color: { argb: 'FFBFBFBF' } },
      };
      if ([6, 17, 18, 19].includes(c)) {
        cell.numFmt = '#,##0.00';
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
      } else if (c === 15) {
        cell.numFmt = '#,##0';
        cell.alignment = { horizontal: 'right', vertical: 'middle' };
      } else {
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
      }
    }
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}
