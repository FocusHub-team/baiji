import fs from 'fs/promises';
import path from 'path';
import https from 'https';
import axios from 'axios';
import { PurchaseInvoiceRecord } from '@prisma/client';
import { getTypedSettings } from './settings.service';

const FEISHU_BASE = 'https://open.feishu.cn/open-apis';

// 专用飞书 HTTP 客户端：禁用易触发 Windows TLS ECONNRESET 的连接复用，并在网络瞬断时自动重试最多 3 次
const feishuHttp = axios.create({
  httpsAgent: new https.Agent({ keepAlive: false }),
  timeout: 25000,
});

feishuHttp.interceptors.response.use(undefined, async (error) => {
  const cfg = error?.config as any;
  const code = error?.code || '';
  const msg = String(error?.message || '');
  const isTransient =
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNABORTED' ||
    msg.includes('socket disconnected') ||
    msg.includes('TLS');

  if (cfg && isTransient) {
    cfg.__retryCount = (cfg.__retryCount || 0) + 1;
    if (cfg.__retryCount <= 3) {
      await new Promise((r) => setTimeout(r, 500 * cfg.__retryCount));
      return feishuHttp.request(cfg);
    }
  }
  return Promise.reject(error);
});

const tokenCache = new Map<string, { token: string; expireAt: number }>();

export async function getTenantAccessTokenByCreds(appId: string, appSecret: string): Promise<string> {
  if (!appId || !appSecret) {
    throw new Error('未配置飞书 App ID / App Secret，请先在「飞书与系统配置」中配置');
  }

  const cached = tokenCache.get(appId);
  if (cached && Date.now() < cached.expireAt - 120_000) {
    return cached.token;
  }

  const resp = await feishuHttp.post(
    `${FEISHU_BASE}/auth/v3/tenant_access_token/internal`,
    {
      app_id: appId,
      app_secret: appSecret,
    },
    { timeout: 15000 }
  );

  if (resp.data?.code !== 0 || !resp.data?.tenant_access_token) {
    throw new Error(`获取飞书 tenant_access_token 失败: ${resp.data?.msg || JSON.stringify(resp.data)}`);
  }

  tokenCache.set(appId, {
    token: resp.data.tenant_access_token,
    expireAt: Date.now() + Number(resp.data.expire || 7200) * 1000,
  });
  return resp.data.tenant_access_token;
}

export async function getTenantAccessToken(): Promise<string> {
  const { feishu } = await getTypedSettings();
  return getTenantAccessTokenByCreds(feishu.appId, feishu.appSecret);
}

/**
 * 跨应用 open_id 映射缓存（当使用独立催票机器人时，通过催票机器人读取多维表格发起人列自动获取该应用下的 open_id）
 */
let imUserOpenIdCache: { appId: string; expireAt: number; nameToOpenId: Map<string, string> } | null = null;

async function resolveImOpenId(
  imAppId: string,
  imAppSecret: string,
  record: PurchaseInvoiceRecord
): Promise<string> {
  const { feishu } = await getTypedSettings();
  // 如果催票机器人与主机器人是同一个应用，直接使用记录上的 initiatorOpenId
  if (imAppId === feishu.appId && record.initiatorOpenId) {
    return record.initiatorOpenId;
  }

  const name = (record.initiatorName || '').trim();
  if (!name) {
    throw new Error(`记录 ${record.applyCode} 缺少发起人姓名，无法定位催票机器人对应的飞书 open_id`);
  }

  if (!imUserOpenIdCache || imUserOpenIdCache.appId !== imAppId || Date.now() > imUserOpenIdCache.expireAt) {
    const token = await getTenantAccessTokenByCreds(imAppId, imAppSecret);
    const map = new Map<string, string>();
    // 1. 优先从多维表格发起人列获取该应用下的 open_id
    if (feishu.bitableAppToken && feishu.bitableTableId) {
      try {
        let pageToken = '';
        do {
          const resp = await feishuHttp.post(
            `${FEISHU_BASE}/bitable/v1/apps/${feishu.bitableAppToken}/tables/${feishu.bitableTableId}/records/search`,
            {
              page_size: 200,
              field_names: ['发起人'],
              ...(pageToken ? { page_token: pageToken } : {}),
            },
            { headers: { Authorization: `Bearer ${token}` }, timeout: 20000 }
          );
          const items: any[] = resp.data?.data?.items || [];
          for (const item of items) {
            const users: any[] = item.fields?.['发起人'] || [];
            for (const u of users) {
              if (u?.name && u?.id) {
                map.set(String(u.name).trim(), String(u.id));
              }
            }
          }
          pageToken = resp.data?.data?.has_more ? resp.data?.data?.page_token || '' : '';
        } while (pageToken);
      } catch {
        // 独立测试机器人无该多维表格权限时忽略，走下方群成员回退
      }
    }
    // 2. 回退：从催票机器人所在群聊的成员列表补充 姓名 -> open_id 映射
    try {
      const cResp = await feishuHttp.get(`${FEISHU_BASE}/im/v1/chats`, {
        headers: { Authorization: `Bearer ${token}` },
        params: { page_size: 50 },
        timeout: 15000,
      });
      for (const ch of cResp.data?.data?.items || []) {
        const mResp = await feishuHttp.get(`${FEISHU_BASE}/im/v1/chats/${ch.chat_id}/members`, {
          headers: { Authorization: `Bearer ${token}` },
          params: { member_id_type: 'open_id', page_size: 100 },
          timeout: 15000,
        });
        for (const m of mResp.data?.data?.items || []) {
          if (m?.name && m?.member_id && !map.has(String(m.name).trim())) {
            map.set(String(m.name).trim(), String(m.member_id));
          }
        }
      }
    } catch {
      // ignore
    }
    imUserOpenIdCache = {
      appId: imAppId,
      expireAt: Date.now() + 3600_000,
      nameToOpenId: map,
    };
  }

  let openId = imUserOpenIdCache.nameToOpenId.get(name);
  if (!openId) {
    // 模糊包含匹配（兼容如 "周久丁(白芨)"）
    for (const [k, v] of imUserOpenIdCache.nameToOpenId.entries()) {
      if (k.includes(name) || name.includes(k)) {
        openId = v;
        break;
      }
    }
  }
  if (!openId) {
    throw new Error(`未能通过催票机器人匹配到发起人「${name}」的飞书 open_id`);
  }
  return openId;
}

export async function testFeishuConnection() {
  const { feishu } = await getTypedSettings();
  const token = await getTenantAccessToken();
  const result: Record<string, any> = {
    tokenOk: true,
    bitableOk: false,
    bitableTables: [],
  };

  if (feishu.bitableAppToken) {
    try {
      const resp = await feishuHttp.get(`${FEISHU_BASE}/bitable/v1/apps/${feishu.bitableAppToken}/tables`, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 15000,
      });
      if (resp.data?.code === 0) {
        result.bitableOk = true;
        result.bitableTables = (resp.data.data?.items || []).map((t: any) => ({
          tableId: t.table_id,
          name: t.name,
        }));
      } else {
        result.bitableError = resp.data?.msg;
      }
    } catch (e: any) {
      result.bitableError = e?.response?.data?.msg || e.message;
    }
  }

  return result;
}

/**
 * 拉取飞书「采购付款单」审批实例列表（默认拉取近 90 天）
 */
export async function listApprovalInstances(startTimeMs?: number, endTimeMs?: number): Promise<string[]> {
  const { feishu } = await getTypedSettings();
  if (!feishu.approvalCode) {
    throw new Error('未配置飞书「采购付款单」审批定义 Code（feishu.approvalCode）');
  }
  const token = await getTenantAccessToken();
  const end = endTimeMs || Date.now();
  const start = startTimeMs || end - 90 * 24 * 3600 * 1000;

  const instanceCodes: string[] = [];
  let pageToken = '';

  do {
    const resp = await feishuHttp.get(`${FEISHU_BASE}/approval/v4/instances`, {
      headers: { Authorization: `Bearer ${token}` },
      params: {
        approval_code: feishu.approvalCode,
        start_time: String(start),
        end_time: String(end),
        page_size: 100,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
      timeout: 20000,
    });
    if (resp.data?.code !== 0) {
      throw new Error(`拉取审批实例列表失败: ${resp.data?.msg}`);
    }
    const list: string[] = resp.data?.data?.instance_code_list || [];
    instanceCodes.push(...list);
    pageToken = resp.data?.data?.has_more ? resp.data?.data?.page_token || '' : '';
  } while (pageToken);

  return instanceCodes;
}

export interface FeishuApprovalFile {
  name: string;
  url: string;
  source: 'COMMENT' | 'ATTACHMENT';
}

export interface ParsedFeishuApproval {
  instanceCode: string;
  applyCode: string;
  applyStatus: string;
  completedAt: Date | null;
  initiatorName: string;
  initiatorOpenId: string;
  approvalSupplierName: string;
  paymentAmount: number;
  paymentEntity: string;
  bankAccountName: string;
  bankAccountNo: string;
  bankName: string;
  approvalInvoiceTag: string;
  attachments: FeishuApprovalFile[];
  commentFiles: FeishuApprovalFile[];
}

function mapFeishuApprovalStatus(status: string): string {
  const map: Record<string, string> = {
    APPROVED: '已通过',
    PENDING: '审批中',
    REJECTED: '已拒绝',
    CANCELED: '已撤回',
    DELETED: '已删除',
  };
  return map[status] || status;
}

/**
 * 获取单个采购付款单审批详情 + 评论区附件
 */
export async function getApprovalInstanceDetail(instanceCode: string): Promise<ParsedFeishuApproval> {
  const token = await getTenantAccessToken();
  const resp = await feishuHttp.get(`${FEISHU_BASE}/approval/v4/instances/${instanceCode}`, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 20000,
  });

  if (resp.data?.code !== 0) {
    throw new Error(`获取审批实例 ${instanceCode} 详情失败: ${resp.data?.msg}`);
  }

  const d = resp.data.data || {};
  let formItems: any[] = [];
  try {
    formItems = typeof d.form === 'string' ? JSON.parse(d.form) : d.form || [];
  } catch {
    formItems = [];
  }

  const findField = (keywords: string[]) =>
    formItems.find((f: any) => keywords.some((kw) => String(f.name || '').trim() === kw)) ||
    formItems.find((f: any) => keywords.some((kw) => String(f.name || '').includes(kw)));

  const supplierField = findField(['供应商名称', '供应商']);
  const amountField = findField(['本次付款金额', '付款金额']);
  const entityField = findField(['付款主体']);
  const invoiceTagField = findField(['发票']);
  const bankField = findField(['收款银行账户', '收款账户', '银行账户']);

  // 解析收款银行账户中的户名、账号、银行（适配飞书 account 控件的 widgetAccountName / widgetAccountNumber）
  let bankAccountName = '';
  let bankAccountNo = '';
  let bankName = '';
  if (bankField?.value) {
    const bv = typeof bankField.value === 'string' ? bankField.value : JSON.stringify(bankField.value);
    if (typeof bankField.value === 'object' && bankField.value !== null) {
      bankAccountName =
        bankField.value.widgetAccountName ||
        bankField.value.account_name ||
        bankField.value.name ||
        bankField.value['户名'] ||
        '';
      bankAccountNo =
        bankField.value.widgetAccountNumber ||
        bankField.value.account_no ||
        bankField.value.card_no ||
        bankField.value['账号'] ||
        '';
      try {
        const branchObj =
          typeof bankField.value.widgetAccountBankBranch?.text === 'string'
            ? JSON.parse(bankField.value.widgetAccountBankBranch.text)
            : null;
        bankName = branchObj?.name || bankField.value.bank_name || bankField.value['银行'] || '';
      } catch {
        bankName = bankField.value.bank_name || bankField.value['银行'] || '';
      }
    } else {
      const mName = bv.match(/户名[：:\s]*([^\n,，}]+)/);
      if (mName) bankAccountName = mName[1].trim();
    }
  }
  const explicitAccountNameField = findField(['户名', '收款方户名']);
  if (!bankAccountName && explicitAccountNameField?.value) {
    bankAccountName = String(explicitAccountNameField.value).trim();
  }

  // 解析表单附件（飞书 attachmentV2 的文件名在 ext 中以逗号分隔，与 value URL 数组一一对应）
  const attachments: FeishuApprovalFile[] = [];
  for (const f of formItems) {
    if (f.type === 'attachmentV2' || f.type === 'attachment' || String(f.name || '').includes('附件')) {
      const list = Array.isArray(f.value) ? f.value : [];
      const extNames = typeof f.ext === 'string' && f.ext.trim() ? f.ext.split(',').map((s: string) => s.trim()) : [];
      list.forEach((item: any, idx: number) => {
        if (typeof item === 'string' && item.startsWith('http')) {
          attachments.push({
            name: extNames[idx] || path.basename(item.split('?')[0]) || `attachment_${idx + 1}.pdf`,
            url: item,
            source: 'ATTACHMENT',
          });
        } else if (item && typeof item === 'object' && (item.url || item.file_url)) {
          attachments.push({
            name: item.title || item.name || item.file_name || extNames[idx] || `attachment_${idx + 1}.pdf`,
            url: item.url || item.file_url,
            source: 'ATTACHMENT',
          });
        }
      });
    }
  }

  // 解析评论区文件（SOP：如果有以评论上传为主；飞书评论文件名为 title）
  const commentFiles: FeishuApprovalFile[] = [];
  const comments: any[] = d.comment_list || [];
  for (const c of comments) {
    const files: any[] = c.files || c.attachments || [];
    for (const f of files) {
      if (f?.url) {
        commentFiles.push({
          name: f.title || f.name || f.filename || 'comment_invoice.pdf',
          url: f.url,
          source: 'COMMENT',
        });
      }
    }
  }

  return {
    instanceCode,
    applyCode: String(d.serial_number || instanceCode),
    applyStatus: mapFeishuApprovalStatus(d.status || ''),
    completedAt: d.end_time ? new Date(Number(d.end_time)) : null,
    initiatorName: d.user_name || d.open_id || '',
    initiatorOpenId: d.open_id || '',
    approvalSupplierName: String(supplierField?.value || '').trim(),
    paymentAmount: Number(amountField?.value || 0) || 0,
    paymentEntity: String(entityField?.value || '').trim(),
    bankAccountName,
    bankAccountNo,
    bankName,
    approvalInvoiceTag: String(invoiceTagField?.value || '待开票').trim(),
    attachments,
    commentFiles,
  };
}

/**
 * 下载飞书文件到本地（兼容审批附件内部流链接与评论区 feishucdn 签名直链）
 */
export async function downloadFeishuFile(fileUrl: string, savePath: string): Promise<string> {
  await fs.mkdir(path.dirname(savePath), { recursive: true });
  const isSignedCdn = fileUrl.includes('feishucdn.com') || fileUrl.includes('x-signature=');
  const headers: Record<string, string> = {};
  if (!isSignedCdn) {
    const token = await getTenantAccessToken();
    headers.Authorization = `Bearer ${token}`;
  }
  const resp = await feishuHttp.get(fileUrl, {
    headers,
    responseType: 'arraybuffer',
    timeout: 30000,
  });
  await fs.writeFile(savePath, Buffer.from(resp.data));
  return savePath;
}

/**
 * 从多维表格拉取「采购付款单」全部记录（筛选 申请状态 = 已通过）
 */
export interface ParsedBitableRecord {
  feishuRecordId: string;
  applyCode: string;
  applyLink: string;
  feishuInstanceCode: string;
  applyStatus: string;
  approvalType: string;
  completedAt: Date | null;
  initiatorName: string;
  initiatorOpenId: string;
  currentHandler: string;
  rawSupplierName: string;
  supplierName1: string;
  paymentAmount: number;
  paymentEntity: string;
  bankAccountName: string;
  bankName: string;
  approvalInvoiceTag: string;
  attachmentCount: number;
  invoiceStatus: string;
  invoiceType: string;
  invoiceNumber: string;
  taxRate: string;
  category: string;
  quantity: number | null;
  taxIncludedUnitPrice: number | null;
  amountExclTax: number | null;
  taxAmount: number | null;
  totalAmount: number | null;
  invoiceDate: string;
  remark: string;
}

function extractBitableText(val: any): string {
  if (!val) return '';
  if (typeof val === 'string') return val.trim();
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === 'string' ? item : item?.text || item?.name || ''))
      .join('')
      .trim();
  }
  if (typeof val === 'object' && val.text) return String(val.text).trim();
  return String(val).trim();
}

function extractBitableSelect(val: any): string {
  if (!val) return '';
  if (Array.isArray(val)) return String(val[0] || '').trim();
  return String(val).trim();
}

function extractInstanceCodeFromSourceId(sourceId: string): string {
  if (!sourceId) return '';
  try {
    const decoded = Buffer.from(sourceId, 'base64').toString('utf8');
    // 形如: 7647788016207121340:05187611-1CB4-4F46-9731-6C0A777DDF5-1:...
    const uuidMatch = decoded.match(/[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}/i);
    if (uuidMatch) return uuidMatch[0];
  } catch {
    // ignore
  }
  return '';
}

export async function listBitableApprovedRecords(): Promise<ParsedBitableRecord[]> {
  const { feishu } = await getTypedSettings();
  if (!feishu.bitableAppToken || !feishu.bitableTableId) {
    throw new Error('未配置飞书多维表格 App Token 或 Table ID');
  }
  const token = await getTenantAccessToken();
  const url = `${FEISHU_BASE}/bitable/v1/apps/${feishu.bitableAppToken}/tables/${feishu.bitableTableId}/records/search`;

  const all: ParsedBitableRecord[] = [];
  let pageToken = '';

  do {
    const resp = await feishuHttp.post(
      url,
      {
        page_size: 200,
        ...(pageToken ? { page_token: pageToken } : {}),
        filter: {
          conjunction: 'and',
          conditions: [{ field_name: '申请状态', operator: 'is', value: ['已通过'] }],
        },
      },
      { headers: { Authorization: `Bearer ${token}` }, timeout: 25000 }
    );

    if (resp.data?.code !== 0) {
      throw new Error(`读取飞书多维表格失败: ${resp.data?.msg}`);
    }

    const items: any[] = resp.data?.data?.items || [];
    for (const item of items) {
      const f = item.fields || {};
      const applyCode = extractBitableText(f['申请编号']);
      if (!applyCode) continue;

      const applyLink = typeof f['申请编号'] === 'object' ? f['申请编号']?.link || '' : '';
      const sourceId = extractBitableText(f['SourceID']);
      const instanceCode =
        extractInstanceCodeFromSourceId(sourceId) ||
        (applyLink.match(/instanceId=(\d+)/)?.[1] || '');

      const initiatorArr = Array.isArray(f['发起人']) ? f['发起人'] : [];
      const handlerArr = Array.isArray(f['当前处理人']) ? f['当前处理人'] : [];

      const bankText = extractBitableText(f['收款银行账户']);
      const bankParts = bankText.split('/');
      const bankAccountName = (bankParts[0] || '').trim();
      const bankName = (bankParts[1] || '').trim();

      const attachText = extractBitableText(f['附件']);
      const attachNumMatch = attachText.match(/(\d+)/);

      const unitPriceVal = f['含税单价']?.value?.[0];

      all.push({
        feishuRecordId: item.record_id,
        applyCode,
        applyLink,
        feishuInstanceCode: instanceCode,
        applyStatus: extractBitableSelect(f['申请状态']) || '已通过',
        approvalType: extractBitableSelect(f['审批流程']) || '采购付款单',
        completedAt: f['完成时间'] ? new Date(Number(f['完成时间'])) : null,
        initiatorName: initiatorArr[0]?.name || '',
        initiatorOpenId: initiatorArr[0]?.id || '',
        currentHandler: handlerArr[0]?.name || '',
        rawSupplierName: extractBitableText(f['供应商名称']),
        supplierName1: extractBitableSelect(f['供应商名称1']),
        paymentAmount: Number(f['本次付款金额'] || 0) || 0,
        paymentEntity: extractBitableSelect(f['付款主体']),
        bankAccountName,
        bankName,
        approvalInvoiceTag: extractBitableSelect(f['发票']) || '待开票',
        attachmentCount: attachNumMatch ? Number(attachNumMatch[1]) : 0,
        invoiceStatus: extractBitableSelect(f['发票状态']),
        invoiceType: extractBitableSelect(f['发票类型']),
        invoiceNumber: extractBitableText(f['数电发票号码']),
        taxRate: extractBitableSelect(f['税率']),
        category: extractBitableText(f['类目']),
        quantity: f['数量'] !== undefined && f['数量'] !== null ? Number(f['数量']) : null,
        taxIncludedUnitPrice: unitPriceVal !== undefined && unitPriceVal !== null && Number.isFinite(Number(unitPriceVal)) ? Number(unitPriceVal) : null,
        amountExclTax: f['不含税金额'] !== undefined && f['不含税金额'] !== null ? Number(f['不含税金额']) : null,
        taxAmount: f['税额'] !== undefined && f['税额'] !== null ? Number(f['税额']) : null,
        totalAmount: f['价税合计'] !== undefined && f['价税合计'] !== null ? Number(f['价税合计']) : null,
        invoiceDate: extractBitableText(f['开票日期']),
        remark: extractBitableText(f['备注']),
      });
    }

    pageToken = resp.data?.data?.has_more ? resp.data?.data?.page_token || '' : '';
  } while (pageToken);

  return all;
}

/**
 * 回写飞书多维表格（适配真实字段类型：供应商名称1为单选字符串，发票状态/发票类型/税率为多选数组；不写含税单价公式列）
 */
export async function syncRecordToBitable(record: PurchaseInvoiceRecord): Promise<{ synced: boolean; feishuRecordId?: string; message: string }> {
  const { feishu } = await getTypedSettings();
  const writeAppId = feishu.bitableWriteAppId || feishu.appId;
  const writeAppSecret = feishu.bitableWriteAppSecret || feishu.appSecret;
  if (!writeAppId || !writeAppSecret || !feishu.bitableAppToken || !feishu.bitableTableId) {
    return { synced: false, message: '未完整配置飞书多维表格参数，跳过远端回写' };
  }

  const token = await getTenantAccessTokenByCreds(writeAppId, writeAppSecret);
  const baseUrl = `${FEISHU_BASE}/bitable/v1/apps/${feishu.bitableAppToken}/tables/${feishu.bitableTableId}`;

  // 构建待回写字段（严格匹配真实多维表格 Schema：含税单价为公式列不写，供应商名称列不用管）
  const fields: Record<string, any> = {};
  if (record.supplierName1) fields['供应商名称1'] = record.supplierName1;
  if (record.invoiceStatus) fields['发票状态'] = [record.invoiceStatus];
  if (record.invoiceType) fields['发票类型'] = [record.invoiceType];
  if (record.invoiceNumber) fields['数电发票号码'] = record.invoiceNumber;
  if (record.taxRate) fields['税率'] = [record.taxRate];
  if (record.category) fields['类目'] = record.category;
  if (record.quantity !== null && record.quantity !== undefined) fields['数量'] = Number(record.quantity);
  if (record.amountExclTax !== null && record.amountExclTax !== undefined) fields['不含税金额'] = Number(record.amountExclTax);
  if (record.taxAmount !== null && record.taxAmount !== undefined) fields['税额'] = Number(record.taxAmount);
  if (record.totalAmount !== null && record.totalAmount !== undefined) fields['价税合计'] = Number(record.totalAmount);
  if (record.invoiceDate) fields['开票日期'] = record.invoiceDate;
  if (record.remark) fields['备注'] = record.remark;

  let targetRecordId = record.feishuRecordId || '';

  // 如果还没有 record_id，按「申请编号」搜索
  if (!targetRecordId) {
    const searchResp = await feishuHttp.post(
      `${baseUrl}/records/search`,
      {
        filter: {
          conjunction: 'and',
          conditions: [{ field_name: '申请编号', operator: 'contains', value: [record.applyCode] }],
        },
        page_size: 5,
      },
      { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 }
    );
    const items = searchResp.data?.data?.items || [];
    if (items.length > 0) {
      targetRecordId = items[0].record_id;
    }
  }

  if (targetRecordId) {
    const updateResp = await feishuHttp.put(
      `${baseUrl}/records/${targetRecordId}`,
      { fields },
      { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 }
    );
    if (updateResp.data?.code !== 0) {
      throw new Error(`回写飞书多维表格失败: ${updateResp.data?.msg}`);
    }
    return { synced: true, feishuRecordId: targetRecordId, message: '已更新飞书多维表格记录' };
  } else {
    fields['申请编号'] = record.applyCode;
    const createResp = await feishuHttp.post(
      `${baseUrl}/records`,
      { fields },
      { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 }
    );
    if (createResp.data?.code !== 0) {
      throw new Error(`新增飞书多维表格记录失败: ${createResp.data?.msg}`);
    }
    return {
      synced: true,
      feishuRecordId: createResp.data?.data?.record?.record_id,
      message: '已新增并同步至飞书多维表格',
    };
  }
}

function buildApprovalDetailUrl(record: PurchaseInvoiceRecord): string {
  return (
    (record as any).applyLink ||
    (record.feishuInstanceCode
      ? `https://applink.feishu.cn/client/mini_program/open?appId=cli_9cb844403dbb9108&mode=appCenter&path_pc=pc/pages/in-process/index?instanceCode=${record.feishuInstanceCode}&path=pages/detail/index?instanceCode=${record.feishuInstanceCode}`
      : '')
  );
}

/**
 * 向同一流程发起人发送「合并汇总」飞书催票消息（1人只发1条消息卡片，多笔单据与直达链接折叠在同一卡片内，绝不刷屏）
 */
export async function sendFeishuGroupedReminder(
  records: PurchaseInvoiceRecord[],
  messageTemplate: string
): Promise<{ messageId: string; openId: string }> {
  if (!records.length) {
    throw new Error('待催票记录列表为空');
  }
  const first = records[0];
  const { feishu } = await getTypedSettings();
  const imAppId = feishu.imAppId || feishu.appId;
  const imAppSecret = feishu.imAppSecret || feishu.appSecret;

  const token = await getTenantAccessTokenByCreds(imAppId, imAppSecret);
  const receiveOpenId = await resolveImOpenId(imAppId, imAppSecret, first);

  const count = records.length;
  const totalAmt = records.reduce((sum, r) => sum + Number(r.paymentAmount || 0), 0);

  const cardElements: any[] = [
    {
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `<at id=${receiveOpenId}></at> ${messageTemplate}`,
      },
    },
    { tag: 'hr' },
  ];

  if (count === 1) {
    const r = first;
    const detailUrl = buildApprovalDetailUrl(r);
    cardElements.push({
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `**申请编号**：${r.applyCode}\n**供应商名称**：${r.supplierName1 || r.approvalSupplierName || '-'}\n**本次付款金额**：¥${Number(r.paymentAmount || 0).toFixed(2)}\n**付款主体**：${r.paymentEntity || '-'}`,
      },
    });
    if (detailUrl) {
      cardElements.push({
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '查看详情' },
            type: 'primary',
            url: detailUrl,
          },
        ],
      });
    }
  } else {
    // 多笔单据折叠汇总在同一张卡片中，每笔一行附带「查看详情」直达链接
    const lines = records.map((r, idx) => {
      const sup = r.supplierName1 || r.approvalSupplierName || '未填供应商';
      const amt = Number(r.paymentAmount || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const url = buildApprovalDetailUrl(r);
      const linkPart = url ? `  [查看详情](${url})` : '';
      return `${idx + 1}. **${r.applyCode}** ｜ ${sup} ｜ ¥${amt}${linkPart}`;
    });

    cardElements.push({
      tag: 'div',
      text: {
        tag: 'lark_md',
        content: `**待回票采购付款单汇总（共 ${count} 笔，合计 ¥${totalAmt.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}）**\n\n${lines.join('\n')}`,
      },
    });
  }

  cardElements.push({
    tag: 'note',
    elements: [{ tag: 'plain_text', content: '点击对应单据的「查看详情」在审批评论区上传发票 PDF 后，将自动停止该单提醒。' }],
  });

  const cardContent = {
    config: { wide_screen_mode: true },
    header: {
      title: {
        tag: 'plain_text',
        content: count === 1 ? '采购付款单 · 发票催办' : `采购付款单 · 发票催办汇总（共 ${count} 笔）`,
      },
      template: 'wathet',
    },
    elements: cardElements,
  };

  const resp = await feishuHttp.post(
    `${FEISHU_BASE}/im/v1/messages?receive_id_type=open_id`,
    {
      receive_id: receiveOpenId,
      msg_type: 'interactive',
      content: JSON.stringify(cardContent),
    },
    { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 }
  );

  if (resp.data?.code !== 0) {
    throw new Error(`发送飞书催票卡片失败: ${resp.data?.msg}`);
  }

  return { messageId: resp.data?.data?.message_id || '', openId: receiveOpenId };
}

/**
 * 兼容单条发送入口（复用合并卡片，1单只发1条消息）
 */
export async function sendFeishuReminder(
  record: PurchaseInvoiceRecord,
  messageTemplate: string
): Promise<{ messageId: string; openId: string }> {
  return sendFeishuGroupedReminder([record], messageTemplate);
}
