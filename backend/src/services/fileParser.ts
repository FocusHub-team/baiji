import * as XLSX from 'xlsx';
import AdmZip from 'adm-zip';
import officeCrypto from 'officecrypto-tool';
import path from 'path';
import { ChannelCode, ChannelRuleDefinition } from '../types/sop';

export interface ParsedOrderRow {
  orderNo: string;
  orderStatus: string;
  orderCreatedAt?: string;
  shippedAt?: string;
  completedAt?: string;
  paidAmount: number;
  rawData: Record<string, any>;
}

export interface ParsedFundRow {
  orderNo?: string;
  fundType: string;
  description?: string;
  normalizedCategory: string;
  incomeAmount: number;
  expenseAmount: number;
  netAmount: number;
  bookedAt?: string;
  rawData: Record<string, any>;
}

export interface ParsedSettlementRow {
  orderNo: string;
  platformFee: number;
  influencerFee: number;
  refundAmount: number;
  settlementAmount: number;
  settledAt?: string;
  rawData: Record<string, any>;
}

/**
 * 清洗金额字符串为数字（兼容小红书文本型数字、带逗号、￥、空格等）
 */
export function parseMoney(val: unknown): number {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val === 'number') return Number.isFinite(val) ? round2(val) : 0;
  const cleaned = String(val)
    .replace(/[￥¥,\s]/g, '')
    .replace(/元/g, '')
    .trim();
  if (!cleaned || cleaned === '-' || cleaned === '--') return 0;
  const num = Number(cleaned);
  return Number.isFinite(num) ? round2(num) : 0;
}

export function round2(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

function cleanString(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val).replace(/^['`\t]+/, '').trim();
}

const ORDER_NO_SEPARATOR = /[\s'`"“”|]/g;

/**
 * 订单号归一化：去掉空白/引号、展开科学计数法、统一大写。
 *
 * 小红书结算明细里订单号常被 Excel 存成数字（`8.07854330568492E+17`），
 * 与订单明细里的字符串订单号拼不上，会造成「佣金漏匹配 → 虚假费用差异」。
 */
export function normalizeOrderNo(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  let text: string;

  if (typeof raw === 'number' && Number.isFinite(raw)) {
    text = Number.isInteger(raw) ? BigInt(raw).toString() : String(raw);
  } else {
    text = cleanString(raw).replace(ORDER_NO_SEPARATOR, '');
    // 1.2345678901234568E+17 / 1.23e17 这类科学计数法还原成整数串
    if (/^\d+(\.\d+)?[eE]\+?\d+$/.test(text)) {
      const num = Number(text);
      if (Number.isFinite(num)) text = BigInt(Math.round(num)).toString();
    }
    // 数值型但带小数点（Excel 把它当数字写成了 807854330568489600.0）
    if (/^\d+\.0+$/.test(text)) text = text.replace(/\.0+$/, '');
  }

  return text.toUpperCase();
}

function pickField(row: Record<string, any>, candidates: string[]): unknown {
  const keys = Object.keys(row);
  // 1. 精确匹配
  for (const name of candidates) {
    if (row[name] !== undefined && row[name] !== null && String(row[name]).trim() !== '') {
      return row[name];
    }
  }
  // 2. 去除首尾空白后匹配
  for (const name of candidates) {
    const foundKey = keys.find((k) => k.trim() === name.trim());
    if (foundKey && row[foundKey] !== undefined && String(row[foundKey]).trim() !== '') {
      return row[foundKey];
    }
  }
  // 3. 包含匹配（容错带单位/括号的表头）
  for (const name of candidates) {
    const foundKey = keys.find((k) => k.trim().includes(name.trim()));
    if (foundKey && row[foundKey] !== undefined && String(row[foundKey]).trim() !== '') {
      return row[foundKey];
    }
  }
  return undefined;
}

/**
 * 读取 xlsx / xls / csv / zip 文件并转为对象数组
 * - 支持快手结算单 ZIP 自动解压提取内部表格
 * - 支持快手 AES 加密订单表传入 password 参数自动解密（无需手工去 WPS 取消密码）
 */
export async function readTableBuffer(
  buffer: Buffer,
  fileName: string,
  password?: string
): Promise<{ rows: Record<string, any>[]; extractedName: string }> {
  const ext = path.extname(fileName).toLowerCase();
  let targetBuffer = buffer;
  let extractedName = fileName;

  if (ext === '.zip') {
    const zip = new AdmZip(buffer);
    const entry = zip
      .getEntries()
      .find(
        (e) =>
          !e.isDirectory &&
          ['.xlsx', '.xls', '.csv'].includes(path.extname(e.entryName).toLowerCase())
      );
    if (!entry) {
      throw new Error('ZIP 压缩包中未找到可解析的 Excel/CSV 文件');
    }
    targetBuffer = entry.getData();
    extractedName = path.basename(entry.entryName);
  }

  const isCsv = path.extname(extractedName).toLowerCase() === '.csv';

  // 仅对 Excel 二进制文件（.xlsx/.xls）检测 OOXML 加密；CSV 纯文本不可传给 officeCrypto.isEncrypted
  if (!isCsv) {
    let encrypted = false;
    try {
      encrypted = officeCrypto.isEncrypted(targetBuffer);
    } catch {
      encrypted = false;
    }
    if (password && encrypted) {
      try {
        targetBuffer = await officeCrypto.decrypt(targetBuffer, { password: password.trim() });
      } catch (err: any) {
        throw new Error(`文档密码解密失败，请核对快手文件提取码是否正确（${err?.message || err}）`);
      }
    } else if (encrypted) {
      throw new Error('文件已加密，请在上传表单中填写快手短信文件提取码/文档密码后重试');
    }
  }

  let workbook: XLSX.WorkBook;
  try {
    if (isCsv) {
      // 兼容 UTF-8 与 GBK/GB18030 编码的 CSV（快手 202611资金账单.csv 为 GBK 编码）
      let csvText: string;
      try {
        csvText = new TextDecoder('utf-8', { fatal: true }).decode(targetBuffer);
      } catch {
        csvText = new TextDecoder('gb18030').decode(targetBuffer);
      }
      workbook = XLSX.read(csvText, {
        type: 'string',
        cellDates: false,
        raw: true,
      });
    } else {
      workbook = XLSX.read(targetBuffer, {
        type: 'buffer',
        password: password || undefined,
        cellDates: false,
        raw: false,
      });
    }
  } catch (err: any) {
    const msg = String(err?.message || err);
    if (msg.toLowerCase().includes('password') || msg.toLowerCase().includes('encrypt')) {
      throw new Error('文件已加密，请在上传表单中填写快手短信提取码/文档密码后重试');
    }
    throw new Error(`表格解析失败：${msg}`);
  }

  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    throw new Error('表格文件中不包含任何工作表');
  }
  const sheet = workbook.Sheets[firstSheetName];
  let rows = XLSX.utils.sheet_to_json<Record<string, any>>(sheet, {
    defval: '',
    raw: false,
  });

  // 兼容小红书结算明细等“两级合并表头”文件（第1行为分组名，第2行才是真实列名如“订单号/平台佣金/买手佣金”）
  if (rows.length > 1) {
    const firstRowVals = Object.values(rows[0]).map((v) => String(v || '').trim());
    if (
      firstRowVals.includes('订单号') &&
      (firstRowVals.includes('平台佣金') || firstRowVals.includes('技术服务费') || firstRowVals.includes('动账金额'))
    ) {
      const matrix = XLSX.utils.sheet_to_json<any[]>(sheet, { header: 1, defval: '', raw: false });
      const realHeaders = (matrix[1] || []).map((h, i) => String(h || '').trim() || `列${i + 1}`);
      rows = matrix.slice(2).map((arr) => {
        const obj: Record<string, any> = {};
        realHeaders.forEach((h, i) => {
          obj[h] = arr[i] ?? '';
        });
        return obj;
      });
    }
  }

  return { rows, extractedName };
}

/**
 * 资金明细归类（SOP 各渠道规则）：
 * - 有赞：直接取「类型」字段（如 订单入账、提现、手续费 等）
 * - 快手：按 H 列「描述」取前缀值（如 “快手小店交易结算-订单xxx” -> “快手小店交易结算”）
 * - 小红书：按 G 列「备注/动账说明」抓取关键字重新备注（如含“订单结算”归为“订单结算”）
 */
export function normalizeFundCategory(
  channel: ChannelCode,
  fundType: string,
  description: string,
  fundMatchKeyword: string
): string {
  const typeText = cleanString(fundType);
  const descText = cleanString(description);

  if (channel === 'YOUZAN') {
    return typeText || descText || '其他';
  }

  if (channel === 'KUAISHOU') {
    const rawBase = (descText || typeText).replace(/^原因[:：]\s*/, '').trim();
    if (!rawBase) return '其他';
    // SOP：取前缀值（去掉“原因：”前缀与末尾数字单号，例如“快手小店交易结算”、“退货包运费服务费扣款”）
    const prefix = rawBase.split(/[-—:：\s(（]/)[0]?.replace(/\d+$/, '').trim();
    if (prefix) return prefix;
    return rawBase;
  }

  // 小红书：优先按 G 列「备注」前缀抓取关键字重新备注（如“结算入账-订单号xxx” -> “结算入账”，“运费宝-订单号xxx” -> “运费宝”）
  if (descText) {
    const prefix = descText.split(/[-—:：\s(（]/)[0]?.replace(/\d+$/, '').trim();
    if (prefix) return prefix;
  }
  const combined = `${typeText} ${descText}`.trim();
  if (!combined) return '其他';
  if (fundMatchKeyword && combined.includes(fundMatchKeyword)) {
    return fundMatchKeyword;
  }
  return typeText || '其他';
}

export function parseOrderRows(
  rows: Record<string, any>[],
  rule: ChannelRuleDefinition
): ParsedOrderRow[] {
  const result: ParsedOrderRow[] = [];
  for (const row of rows) {
    const orderNo = cleanString(pickField(row, rule.orderFieldMap.orderNo));
    if (!orderNo) continue;
    const orderStatus = cleanString(pickField(row, rule.orderFieldMap.orderStatus)) || '未知状态';
    const orderCreatedAt = cleanString(pickField(row, rule.orderFieldMap.orderCreatedAt)) || undefined;
    const shippedAt = cleanString(pickField(row, rule.orderFieldMap.shippedAt)) || undefined;
    const completedAt = cleanString(pickField(row, rule.orderFieldMap.completedAt)) || undefined;
    const paidAmount = parseMoney(pickField(row, rule.orderFieldMap.paidAmount));

    result.push({
      orderNo,
      orderStatus,
      orderCreatedAt,
      shippedAt,
      completedAt,
      paidAmount,
      rawData: row,
    });
  }
  return result;
}

export function parseFundRows(
  rows: Record<string, any>[],
  rule: ChannelRuleDefinition
): ParsedFundRow[] {
  const result: ParsedFundRow[] = [];
  for (const row of rows) {
    const orderNo = cleanString(pickField(row, rule.fundFieldMap.orderNo)) || undefined;
    const fundType = cleanString(pickField(row, rule.fundFieldMap.fundType));
    const description = cleanString(pickField(row, rule.fundFieldMap.description)) || undefined;
    const bookedAt = cleanString(pickField(row, rule.fundFieldMap.bookedAt)) || undefined;

    let incomeAmount = parseMoney(pickField(row, rule.fundFieldMap.incomeAmount));
    let expenseAmount = parseMoney(pickField(row, rule.fundFieldMap.expenseAmount));
    let netAmount = parseMoney(pickField(row, rule.fundFieldMap.netAmount));

    // 如果只有发生额（快手），反推收入/支出；如果只有收入/支出（有赞、小红书），计算净发生额
    if (netAmount !== 0 && incomeAmount === 0 && expenseAmount === 0) {
      if (netAmount > 0) {
        incomeAmount = netAmount;
      } else {
        expenseAmount = Math.abs(netAmount);
      }
    } else if (netAmount === 0 && (incomeAmount !== 0 || expenseAmount !== 0)) {
      netAmount = round2(incomeAmount - Math.abs(expenseAmount));
    }

    // 快手「退货包运费服务扣款」修复：
    // 导出表里账务方向常常仍写「收入」，但业务类型是「资金扣减」、描述里带「扣款/扣费」，
    // 这类流水必须落到支出侧，否则会被算进收款合计并把资金期末余额抬高。
    const descAll = `${cleanString(fundType)} ${cleanString(description)}`;
    const looksLikeDeduction =
      /(扣款|扣费|扣减|资金扣减)/.test(descAll) && !/(退款|返还|退回|退款成功)/.test(descAll);
    if (looksLikeDeduction && incomeAmount > 0) {
      expenseAmount = round2(Math.max(expenseAmount, incomeAmount));
      incomeAmount = 0;
      netAmount = round2(-expenseAmount);
    } else if (netAmount < 0) {
      // 发生额为负的一律按支出处理，收入清零
      expenseAmount = round2(Math.max(expenseAmount, Math.abs(netAmount)));
      incomeAmount = 0;
    }

    if (!orderNo && !fundType && !description && incomeAmount === 0 && expenseAmount === 0 && netAmount === 0) {
      continue;
    }

    const normalizedCategory = normalizeFundCategory(
      rule.channel,
      fundType,
      description || '',
      rule.fundMatchKeyword
    );

    result.push({
      orderNo,
      fundType: fundType || normalizedCategory,
      description,
      normalizedCategory,
      incomeAmount,
      expenseAmount: Math.abs(expenseAmount),
      netAmount,
      bookedAt,
      rawData: row,
    });
  }
  return result;
}

export function parseSettlementRows(
  rows: Record<string, any>[],
  rule: ChannelRuleDefinition
): ParsedSettlementRow[] {
  const result: ParsedSettlementRow[] = [];
  for (const row of rows) {
    const orderNo = cleanString(pickField(row, rule.settlementFieldMap.orderNo));
    if (!orderNo) continue;
    const platformFee = parseMoney(pickField(row, rule.settlementFieldMap.platformFee));
    const influencerFee = parseMoney(pickField(row, rule.settlementFieldMap.influencerFee));
    const refundAmount = parseMoney(pickField(row, rule.settlementFieldMap.refundAmount));
    const settlementAmount = parseMoney(pickField(row, rule.settlementFieldMap.settlementAmount));
    const settledAt = cleanString(pickField(row, rule.settlementFieldMap.settledAt)) || undefined;

    result.push({
      orderNo,
      platformFee,
      influencerFee,
      refundAmount,
      settlementAmount,
      settledAt,
      rawData: row,
    });
  }
  return result;
}
