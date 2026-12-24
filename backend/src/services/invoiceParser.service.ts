import fs from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import axios from 'axios';
import pdfParse from 'pdf-parse';
import { createWorker } from 'tesseract.js';
import { env } from '../config/env';
import { getTypedSettings } from './settings.service';

const execFileAsync = promisify(execFile);

export interface ParsedInvoiceData {
  invoiceType: string;          // 增值税专用发票 | 增值税普通发票
  invoiceNumber: string;        // 20位或8位发票号码
  invoiceDate: string;          // 如 2026年11月13日
  buyerName: string;            // 购买方名称
  sellerName: string;           // 销售方名称
  category: string;             // 类目 / 项目名称，如 *服装*内裤
  quantity: number | null;      // 数量
  taxRate: string;              // 税率，如 13% / 1%
  amountExclTax: number | null; // 不含税金额
  taxAmount: number | null;     // 税额
  totalAmount: number | null;   // 价税合计
  taxIncludedUnitPrice: number | null; // 自动计算：价税合计 / 数量
  parseMethod: 'PDF_TEXT' | 'LOCAL_OCR' | 'OCR_AI';
  rawTextPreview?: string;
}

/**
 * 标准化公司名称（兼容中英文括号、空格、全半角），用于 SOP 规则：
 * "不用核对流程里供应商名称与销售方名称是否一致，只要流程里户名和发票销售方信息一致就行"
 */
export function normalizeCompanyName(name?: string | null): string {
  if (!name) return '';
  return name
    .replace(/\s+/g, '')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/[，。、；：""''·]/g, '')
    .trim()
    .toLowerCase();
}

export function checkSellerMatch(
  bankAccountName?: string | null,
  sellerNameOnInvoice?: string | null
): 'MATCHED' | 'MISMATCH' | 'UNCHECKED' {
  const a = normalizeCompanyName(bankAccountName);
  const b = normalizeCompanyName(sellerNameOnInvoice);
  if (!a || !b) return 'UNCHECKED';
  return a === b ? 'MATCHED' : 'MISMATCH';
}

export function calcTaxIncludedUnitPrice(
  totalAmount?: number | null,
  quantity?: number | null
): number | null {
  if (
    totalAmount === null ||
    totalAmount === undefined ||
    quantity === null ||
    quantity === undefined ||
    Number(quantity) === 0
  ) {
    return null;
  }
  const val = Number(totalAmount) / Number(quantity);
  if (!Number.isFinite(val)) return null;
  return Number(val.toFixed(8));
}

function parseNumber(str?: string): number | null {
  if (!str) return null;
  const cleaned = str.replace(/[¥￥,\s]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/**
 * 从数电发票 PDF 文本层正则解析全部 SOP 所需字段
 */
export function parseInvoiceFromText(rawText: string): ParsedInvoiceData {
  const text = rawText.replace(/\r/g, '\n');

  // 1. 发票类型
  let invoiceType = '增值税普通发票';
  if (/专用发票/.test(text)) {
    invoiceType = '增值税专用发票';
  } else if (/普通发票/.test(text)) {
    invoiceType = '增值税普通发票';
  }

  // 2. 数电发票号码（20位）或传统8位发票号码
  let invoiceNumber = '';
  const numMatch =
    text.match(/发票号码[：:\s]*(\d{18,22})/) ||
    text.match(/(\d{20})/) ||
    text.match(/发票号码[：:\s]*(\d{8,12})/);
  if (numMatch) invoiceNumber = numMatch[1];

  // 3. 开票日期
  let invoiceDate = '';
  const dateMatch =
    text.match(/开票日期[：:\s]*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日)/) ||
    text.match(/(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日)/);
  if (dateMatch) {
    invoiceDate = dateMatch[1].replace(/\s+/g, '');
  }

  // 4. 购买方与销售方名称
  // 优先适配国税标准数电发票 PDF 排版：紧邻 18 位统一社会信用代码上一行即为公司名称
  let buyerName = '';
  let sellerName = '';
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const creditCodeIndices: number[] = [];
  lines.forEach((line, idx) => {
    if (/^[0-9A-HJ-NPQRTUWXY]{18}$/.test(line)) {
      creditCodeIndices.push(idx);
    }
  });
  if (creditCodeIndices.length >= 2) {
    buyerName = lines[creditCodeIndices[0] - 1] || '';
    sellerName = lines[creditCodeIndices[1] - 1] || '';
  }

  // 兜底：传统同行排版（名称：xxx）
  if (!buyerName || !sellerName) {
    const nameMatches = [
      ...text.matchAll(
        /名\s*称[：:\s]+([^\n\r\s统一纳税人]+(?:有限公司|有限责任公司|厂|部|店|商行|中心|工作室|公司))/g
      ),
    ].map((m) => m[1].trim());
    if (!buyerName && nameMatches[0]) buyerName = nameMatches[0];
    if (!sellerName && nameMatches[1]) sellerName = nameMatches[1];
  }

  // 5. 类目（项目名称，形如 *服装*内裤）
  let category = '';
  const catMatch = text.match(/(\*[^\*\n\r]{1,20}\*[^\s\n\r]{1,30})/);
  if (catMatch) {
    category = catMatch[1].trim();
  }

  // 6. 税率
  let taxRate = '';
  const rateMatch = text.match(/(\d{1,2}(?:\.\d+)?%)/);
  if (rateMatch) {
    taxRate = rateMatch[1];
  } else if (/免税/.test(text)) {
    taxRate = '免税';
  }

  // 7. 价税合计（小写）与不含税金额/税额
  let amountExclTax: number | null = null;
  let taxAmount: number | null = null;
  let totalAmount: number | null = null;

  const yenAmounts = [...text.matchAll(/[¥￥]\s*([\d,]+\.\d{2})/g)].map((m) => parseNumber(m[1]));
  const totalExplicit = text.match(/[（(]小写[)）]\s*[¥￥]?\s*([\d,]+\.\d{2})/);
  if (totalExplicit) {
    totalAmount = parseNumber(totalExplicit[1]);
  }
  const sumLineMatch = text.match(/合\s*计[\s\S]{0,80}?[¥￥]\s*([\d,]+\.\d{2})\s+[¥￥]\s*([\d,]+\.\d{2})/);
  const sumLineGlued = text.match(/合\s*计[\s\S]{0,80}?[¥￥]\s*([\d,]+\.\d{2})[¥￥]\s*([\d,]+\.\d{2})/);
  if (sumLineMatch) {
    amountExclTax = parseNumber(sumLineMatch[1]);
    taxAmount = parseNumber(sumLineMatch[2]);
  } else if (sumLineGlued) {
    amountExclTax = parseNumber(sumLineGlued[1]);
    taxAmount = parseNumber(sumLineGlued[2]);
  } else {
    // 尝试从项目行提取：<金额> <税率%> <税额>
    const itemAmtMatch = text.match(/([\d,]+\.\d{2})\s+\d{1,2}(?:\.\d+)?%\s+([\d,]+\.\d{2})/);
    if (itemAmtMatch) {
      amountExclTax = parseNumber(itemAmtMatch[1]);
      taxAmount = parseNumber(itemAmtMatch[2]);
    } else if (yenAmounts.length >= 2) {
      // 如果已有 totalAmount，排除掉 totalAmount 再取不含税和税额
      const nonTotal = totalAmount !== null ? yenAmounts.filter((v) => v !== null && Math.abs(v - totalAmount!) > 0.001) : yenAmounts;
      if (nonTotal.length >= 2) {
        amountExclTax = nonTotal[0];
        taxAmount = nonTotal[1];
      } else if (nonTotal.length === 1 && totalAmount !== null) {
        taxAmount = nonTotal[0];
        amountExclTax = Number((totalAmount - taxAmount!).toFixed(2));
      } else {
        amountExclTax = yenAmounts[0];
        taxAmount = yenAmounts[1];
      }
      if (totalAmount === null && yenAmounts.length >= 3) {
        totalAmount = yenAmounts[2];
      }
    }
  }
  if (totalAmount === null && amountExclTax !== null && taxAmount !== null) {
    totalAmount = Number((amountExclTax + taxAmount).toFixed(2));
  }
  if (amountExclTax === null && totalAmount !== null && taxAmount !== null) {
    amountExclTax = Number((totalAmount - taxAmount).toFixed(2));
  }

  // 8. 数量提取（兼容国税数电 PDF 粘连行、空格分隔行、以及 OCR 漏检细小数量时用 金额/单价 自动反推）
  let quantity: number | null = null;
  if (category) {
    const idx = text.indexOf(category);
    const segment = text.slice(idx, idx + 260);
    // 情况 A：数电 PDF 粘连行：<税率><单位><不含税金额><税额><不含税单价><数量>
    if (amountExclTax !== null && taxAmount !== null) {
      const exclStr = amountExclTax.toFixed(2);
      const taxStr = taxAmount.toFixed(2);
      const gluedPrefix = `${exclStr}${taxStr}`;
      const gluedPos = segment.indexOf(gluedPrefix);
      if (gluedPos !== -1) {
        const tail = segment.slice(gluedPos + gluedPrefix.length).match(/^[\d.]+/)?.[0] || '';
        let bestQty: number | null = null;
        let bestDiff = Infinity;
        for (let split = 1; split < tail.length; split++) {
          const leftStr = tail.slice(0, split);
          const rightStr = tail.slice(split);
          if (rightStr.startsWith('.') || leftStr.endsWith('.')) continue;
          const unitP = Number(leftStr);
          const qty = Number(rightStr);
          if (!Number.isFinite(unitP) || !Number.isFinite(qty) || qty <= 0 || unitP <= 0) continue;
          const diff = Math.abs(unitP * qty - amountExclTax);
          if (diff < 0.1 && diff < bestDiff) {
            bestDiff = diff;
            bestQty = qty;
          }
        }
        if (bestQty !== null) {
          quantity = bestQty;
        }
      }
    }
    // 情况 B：OCR / 空格分隔的项目行（取类目所在行，匹配数量或通过 金额/单价 反推）
    if (quantity === null) {
      const firstLine = segment.split('\n')[0] || segment;
      const lineNums = [...firstLine.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)(?!%)/g)].map((m) => Number(m[1]));
      if (amountExclTax !== null && lineNums.length >= 2) {
        // 先找是否有一对 (qty, unitPrice) 满足 qty * unitPrice ≈ amountExclTax
        for (let i = 0; i < lineNums.length; i++) {
          for (let j = i + 1; j < lineNums.length; j++) {
            if (Math.abs(lineNums[i] * lineNums[j] - amountExclTax) < 0.05) {
              // 通常前面是数量、后面是单价
              quantity = lineNums[i];
              break;
            }
          }
          if (quantity !== null) break;
        }
        // 如果 OCR 漏检了数量（例如极细的 "1"），但识别出了高精度单价（小数位 > 2），用 金额/单价 反推整数数量
        if (quantity === null) {
          const highPrecisionPrice = lineNums.find((n) => n > 0 && String(n).includes('.') && String(n).split('.')[1].length >= 4);
          if (highPrecisionPrice) {
            const est = amountExclTax / highPrecisionPrice;
            const rounded = Math.round(est);
            if (rounded > 0 && Math.abs(rounded * highPrecisionPrice - amountExclTax) < 0.05) {
              quantity = rounded;
            }
          }
        }
      }
      if (quantity === null && lineNums.length >= 4) {
        quantity = lineNums[0];
      }
    }
  }

  const taxIncludedUnitPrice = calcTaxIncludedUnitPrice(totalAmount, quantity);

  return {
    invoiceType,
    invoiceNumber,
    invoiceDate,
    buyerName,
    sellerName,
    category,
    quantity,
    taxRate,
    amountExclTax,
    taxAmount,
    totalAmount,
    taxIncludedUnitPrice,
    parseMethod: 'PDF_TEXT',
    rawTextPreview: text.slice(0, 600),
  };
}

/**
 * 可选：调用 OpenAI 兼容视觉模型进行扫描件/图片发票解析兜底
 */
async function parseInvoiceWithOcrAi(buffer: Buffer, mimeType: string): Promise<ParsedInvoiceData> {
  const settings = await getTypedSettings();
  if (!settings.ocr.enabled || !settings.ocr.apiBaseUrl || !settings.ocr.apiKey) {
    throw new Error('当前文件为图片或扫描件发票，请在「系统设置」中启用并配置 OCR / AI 视觉模型 API');
  }

  const base64 = buffer.toString('base64');
  const dataUrl = `data:${mimeType};base64,${base64}`;
  const endpoint = `${settings.ocr.apiBaseUrl.replace(/\/+$/, '')}/chat/completions`;

  const prompt = `你是一个中国增值税电子发票信息提取助手。请从图片中提取以下字段并严格输出纯 JSON（不要包含 markdown 代码块）：
{
  "invoiceType": "增值税专用发票 或 增值税普通发票",
  "invoiceNumber": "数电发票号码（20位数字）",
  "invoiceDate": "YYYY年MM月DD日",
  "buyerName": "购买方名称",
  "sellerName": "销售方名称",
  "category": "项目名称/类目，例如 *服装*内裤",
  "quantity": 数字或null,
  "taxRate": "例如 13% 或 1%",
  "amountExclTax": 不含税金额数字或null,
  "taxAmount": 税额数字或null,
  "totalAmount": 价税合计小写数字或null
}`;

  const resp = await axios.post(
    endpoint,
    {
      model: settings.ocr.model || 'gpt-4o-mini',
      temperature: 0,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
    },
    {
      headers: {
        Authorization: `Bearer ${settings.ocr.apiKey}`,
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    }
  );

  const content = resp.data?.choices?.[0]?.message?.content || '{}';
  const jsonStr = content.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
  const parsed = JSON.parse(jsonStr);

  const quantity = parsed.quantity !== null && parsed.quantity !== undefined ? Number(parsed.quantity) : null;
  const totalAmount = parsed.totalAmount !== null && parsed.totalAmount !== undefined ? Number(parsed.totalAmount) : null;

  return {
    invoiceType: parsed.invoiceType || '增值税普通发票',
    invoiceNumber: String(parsed.invoiceNumber || ''),
    invoiceDate: String(parsed.invoiceDate || ''),
    buyerName: String(parsed.buyerName || ''),
    sellerName: String(parsed.sellerName || ''),
    category: String(parsed.category || ''),
    quantity: Number.isFinite(quantity) ? quantity : null,
    taxRate: String(parsed.taxRate || ''),
    amountExclTax: parsed.amountExclTax !== null && parsed.amountExclTax !== undefined ? Number(parsed.amountExclTax) : null,
    taxAmount: parsed.taxAmount !== null && parsed.taxAmount !== undefined ? Number(parsed.taxAmount) : null,
    totalAmount: Number.isFinite(totalAmount) ? totalAmount : null,
    taxIncludedUnitPrice: calcTaxIncludedUnitPrice(totalAmount, quantity),
    parseMethod: 'OCR_AI',
  };
}

/**
 * 纯本地离线图片 OCR：优先使用 RapidOCR（PP-OCRv4 ONNX，中文表格发票精度高），若环境无 Python 则降级到 tesseract.js
 */
async function parseInvoiceWithLocalOcr(filePath: string): Promise<ParsedInvoiceData> {
  const scriptPath = path.resolve(__dirname, '../../scripts/local_ocr.py');
  try {
    const { stdout } = await execFileAsync(env.pythonBin, [scriptPath, filePath], {
      timeout: 45000,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    const res = JSON.parse(stdout.trim());
    if (res?.ok && typeof res.text === 'string' && res.text.trim().length > 0) {
      const parsed = parseInvoiceFromText(res.text);
      return {
        ...parsed,
        parseMethod: 'LOCAL_OCR',
        rawTextPreview: res.text.slice(0, 1200),
      };
    }
  } catch (err) {
    console.warn('[LocalOCR] RapidOCR 调用失败，自动降级为 tesseract.js:', (err as any)?.message || err);
  }

  const worker = await createWorker(['chi_sim', 'eng']);
  try {
    const { data } = await worker.recognize(filePath);
    const rawText = (data?.text || '').trim();
    const parsed = parseInvoiceFromText(rawText);
    return {
      ...parsed,
      parseMethod: 'LOCAL_OCR',
      rawTextPreview: rawText.slice(0, 1000),
    };
  } finally {
    await worker.terminate();
  }
}

/**
 * 使用文本大模型（如 DeepSeek deepseek-chat）对本地提取的 PDF/OCR 文本进行高精度语义结构化提取
 */
async function extractInvoiceWithTextLlm(rawText: string): Promise<ParsedInvoiceData> {
  const settings = await getTypedSettings();
  const endpoint = `${settings.ocr.apiBaseUrl.replace(/\/+$/, '')}/chat/completions`;

  const prompt = `你是一个专业的中国财务增值税发票结构化提取专家。
请从下方发票文本（可能来自数电 PDF 文本层或 RapidOCR 识图结果）中精准提取字段，并严格输出纯 JSON 对象（不要包含任何解释或 markdown 标记）：
{
  "invoiceType": "增值税专用发票 或 增值税普通发票",
  "invoiceNumber": "数电发票号码（通常为20位数字）",
  "invoiceDate": "YYYY年MM月DD日",
  "buyerName": "购买方完整公司名称",
  "sellerName": "销售方完整公司名称",
  "category": "项目名称/类目，如 *服装*内裤（如有多项取第一项或主要项）",
  "quantity": 总数量数字或null（若原文漏检细小数量1，可根据 不含税金额 / 单价 反推整数数量）,
  "taxRate": "如 13% 或 3% 或 1%",
  "amountExclTax": 合计不含税金额数字或null,
  "taxAmount": 合计税额数字或null,
  "totalAmount": 价税合计小写数字或null
}

注意会计校验：不含税金额 + 税额 应等于 价税合计；若某一项被 OCR 漏检请通过另外两项推算补齐。

以下是发票原始文本：
${rawText.slice(0, 4000)}`;

  const resp = await axios.post(
    endpoint,
    {
      model: settings.ocr.model || 'deepseek-chat',
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: prompt }],
    },
    {
      headers: {
        Authorization: `Bearer ${settings.ocr.apiKey}`,
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    }
  );

  const content = resp.data?.choices?.[0]?.message?.content || '{}';
  const jsonStr = content.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
  const parsed = JSON.parse(jsonStr);

  const quantity = parsed.quantity !== null && parsed.quantity !== undefined && parsed.quantity !== '' ? Number(parsed.quantity) : null;
  const totalAmount = parsed.totalAmount !== null && parsed.totalAmount !== undefined && parsed.totalAmount !== '' ? Number(parsed.totalAmount) : null;
  const amountExclTax = parsed.amountExclTax !== null && parsed.amountExclTax !== undefined && parsed.amountExclTax !== '' ? Number(parsed.amountExclTax) : null;
  const taxAmount = parsed.taxAmount !== null && parsed.taxAmount !== undefined && parsed.taxAmount !== '' ? Number(parsed.taxAmount) : null;

  return {
    invoiceType: parsed.invoiceType || '增值税普通发票',
    invoiceNumber: String(parsed.invoiceNumber || '').replace(/\s+/g, ''),
    invoiceDate: String(parsed.invoiceDate || '').replace(/\s+/g, ''),
    buyerName: String(parsed.buyerName || '').trim(),
    sellerName: String(parsed.sellerName || '').trim(),
    category: String(parsed.category || '').trim(),
    quantity: quantity !== null && Number.isFinite(quantity) ? quantity : null,
    taxRate: String(parsed.taxRate || '').trim(),
    amountExclTax: amountExclTax !== null && Number.isFinite(amountExclTax) ? amountExclTax : null,
    taxAmount: taxAmount !== null && Number.isFinite(taxAmount) ? taxAmount : null,
    totalAmount: totalAmount !== null && Number.isFinite(totalAmount) ? totalAmount : null,
    taxIncludedUnitPrice: calcTaxIncludedUnitPrice(totalAmount, quantity),
    parseMethod: 'OCR_AI',
    rawTextPreview: rawText.slice(0, 1200),
  };
}

/**
 * 统一发票文件解析入口：
 * - 若启用了 DeepSeek（文本大模型）：PDF(pdf-parse) / 图片(RapidOCR) 先在本地抽出原文，再由 DeepSeek 精准结构化提取（异常自动降级本地正则）
 * - 若启用了多模态视觉模型（如 gpt-4o / qwen-vl）：图片直接走视觉模型
 * - 若未启用 AI：纯本地 PDF 文本直解析 / RapidOCR 离线解析
 */
export async function parseInvoiceFile(filePath: string): Promise<ParsedInvoiceData> {
  const ext = path.extname(filePath).toLowerCase();
  const buffer = await fs.readFile(filePath);
  const settings = await getTypedSettings();
  const aiEnabled = Boolean(settings.ocr.enabled && settings.ocr.apiBaseUrl && settings.ocr.apiKey);
  const isTextOnlyLlm =
    /deepseek/i.test(settings.ocr.apiBaseUrl || '') ||
    /deepseek/i.test(settings.ocr.model || '');

  if (ext === '.pdf') {
    const pdfData = await pdfParse(buffer);
    const text = (pdfData.text || '').trim();
    if (text.length >= 30) {
      if (aiEnabled && isTextOnlyLlm) {
        try {
          return await extractInvoiceWithTextLlm(text);
        } catch (err: any) {
          console.warn('[DeepSeek] PDF 结构化提取失败，降级本地正则:', err?.response?.data || err.message);
        }
      }
      return parseInvoiceFromText(text);
    }
    if (aiEnabled && !isTextOnlyLlm) {
      return parseInvoiceWithOcrAi(buffer, 'application/pdf');
    }
    throw new Error('该 PDF 为无文本层的纯图片扫描件，请转为 PNG/JPG 图片上传（将自动走 RapidOCR + DeepSeek 识别）');
  }

  const mimeMap: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
  };
  const mime = mimeMap[ext] || 'image/png';

  if (aiEnabled && !isTextOnlyLlm) {
    return parseInvoiceWithOcrAi(buffer, mime);
  }

  // 先通过本地 RapidOCR（或 tesseract 降级）提取图片文本
  const localResult = await parseInvoiceWithLocalOcr(filePath);
  if (aiEnabled && isTextOnlyLlm && localResult.rawTextPreview) {
    try {
      return await extractInvoiceWithTextLlm(localResult.rawTextPreview);
    } catch (err: any) {
      console.warn('[DeepSeek] 图片 OCR 文本结构化提取失败，降级本地正则:', err?.response?.data || err.message);
    }
  }
  return localResult;
}
