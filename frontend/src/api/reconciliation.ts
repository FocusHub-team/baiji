import { buildApiUrl, request } from './request';
import type {
  AccountingBatch,
  CarryOverOrder,
  ChannelCode,
  ChannelRuleConfig,
  ReconciliationItem,
} from '@/types';

export function getDashboardOverview(period?: string) {
  return request.get('/dashboard/overview', { params: { period } }) as Promise<{ data: any }>;
}

export function listBatches(params?: { channel?: string; period?: string; status?: string }) {
  return request.get('/batches', { params }) as Promise<{ data: AccountingBatch[] }>;
}

export function createBatch(payload: {
  channel: ChannelCode;
  period: string;
  title?: string;
  remark?: string;
}) {
  return request.post('/batches', payload) as Promise<{ data: AccountingBatch; message: string }>;
}

export function deleteBatch(id: string) {
  return request.delete(`/batches/${id}`) as Promise<{ message: string }>;
}

export function archiveBatch(id: string) {
  return request.post(`/batches/${id}/archive`) as Promise<{ message: string }>;
}

export function unarchiveBatch(id: string) {
  return request.post(`/batches/${id}/unarchive`) as Promise<{ message: string }>;
}

export function uploadBatchFile(
  batchId: string,
  fileType: 'ORDER' | 'FUND' | 'SETTLEMENT',
  file: File,
  password?: string
) {
  const formData = new FormData();
  formData.append('fileType', fileType);
  formData.append('file', file);
  if (password) {
    formData.append('password', password);
  }
  return request.post(`/batches/${batchId}/upload`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }) as Promise<{ data: { count: number; fileName: string }; message: string }>;
}

export function loadBatchDemoData(batchId: string) {
  return request.post(`/batches/${batchId}/load-demo`) as Promise<{ message: string }>;
}

// 按渠道+目标月份直接导入上月人工表（结转底表），账期未创建时自动创建
export function importCarryOverByPeriod(channel: ChannelCode, period: string, file: File, originPeriod?: string) {
  const formData = new FormData();
  formData.append('channel', channel);
  formData.append('period', period);
  formData.append('file', file);
  if (originPeriod) formData.append('originPeriod', originPeriod);
  return request.post('/batches/carry-over-import', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }) as Promise<{
    data: {
      batchId: string;
      period: string;
      originPeriod: string;
      openingReceivable: number | null;
      openingCashBalance: number | null;
      carryOverCount: number;
      carryOverAmount: number;
      reconciled: boolean;
      notes: string[];
    };
    message: string;
  }>;
}

// 导入上月对账底表：读「汇总」得期初余额，读「发货v收款」得未结清订单结转池
export function importCarryOverWorkbook(batchId: string, file: File, originPeriod?: string) {
  const formData = new FormData();
  formData.append('file', file);
  if (originPeriod) formData.append('originPeriod', originPeriod);
  return request.post(`/batches/${batchId}/carry-over-import`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }) as Promise<{
    data: {
      period: string;
      originPeriod: string;
      openingReceivable: number | null;
      openingCashBalance: number | null;
      carryOverCount: number;
      carryOverAmount: number;
      notes: string[];
    };
    message: string;
  }>;
}

export function runBatchReconcile(batchId: string) {
  return request.post(`/batches/${batchId}/reconcile`) as Promise<{ data: any; message: string }>;
}

export function getBatchFunds(batchId: string) {
  return request.get(`/batches/${batchId}/funds`) as Promise<{
    data: { records: any[]; pivot: any[] };
  }>;
}

export function getSampleDownloadUrl(
  channel: ChannelCode,
  fileType: 'ORDER' | 'FUND' | 'SETTLEMENT',
  period = '2026-10'
) {
  return buildApiUrl(`/batches/sample/download?channel=${channel}&fileType=${fileType}&period=${period}`);
}

export function listReconciliationItems(params: Record<string, any>) {
  return request.get('/reconciliation/items', { params }) as Promise<{
    data: { total: number; page: number; pageSize: number; list: ReconciliationItem[] };
  }>;
}

export function updateReconciliationItem(
  id: string,
  payload: { statusCategory?: string; remark?: string; manualNote?: string }
) {
  return request.patch(`/reconciliation/items/${id}`, payload) as Promise<{ message: string }>;
}

export function listCarryOverOrders(params: Record<string, any>) {
  return request.get('/reconciliation/carry-over', { params }) as Promise<{
    data: { total: number; page: number; pageSize: number; list: CarryOverOrder[] };
  }>;
}

export function updateCarryOverOrder(
  id: string,
  payload: { poolStatus?: string; resolvedPeriod?: string; lastRemark?: string }
) {
  return request.patch(`/reconciliation/carry-over/${id}`, payload) as Promise<{ message: string }>;
}

export function getMonthlySummary(batchId: string) {
  return request.get(`/summary/${batchId}`) as Promise<{ data: any }>;
}

export function adjustMonthlySummary(
  batchId: string,
  payload: { openingReceivable?: number | null; openingCashBalance?: number | null }
) {
  return request.patch(`/summary/${batchId}/adjust`, payload) as Promise<{ data: any; message: string }>;
}

export function getSummaryExportUrl(batchId: string) {
  return buildApiUrl(`/summary/${batchId}/export`);
}

export function listChannelRules() {
  return request.get('/rules') as Promise<{ data: ChannelRuleConfig[] }>;
}

export function updateChannelRule(channel: ChannelCode, payload: Partial<ChannelRuleConfig>) {
  return request.put(`/rules/${channel}`, payload) as Promise<{ message: string }>;
}

export function resetChannelRule(channel: ChannelCode) {
  return request.post(`/rules/${channel}/reset`) as Promise<{ data: ChannelRuleConfig; message: string }>;
}

// ============ 自动抓数与 QQ 邮箱收码 API ============
export function getEmailOtpConfig() {
  return request.get('/rpa/email-config') as Promise<{ data: any }>;
}

export function saveEmailOtpConfig(payload: {
  imapHost?: string;
  imapPort?: number;
  email: string;
  authCode: string;
  subjectHints?: string;
}) {
  return request.put('/rpa/email-config', payload) as Promise<{ data: any; message: string }>;
}

export function testEmailOtpConfig(payload?: {
  imapHost?: string;
  imapPort?: number;
  email?: string;
  authCode?: string;
}) {
  return request.post('/rpa/email-config/test', payload || {}) as Promise<{
    data: { ok: boolean; totalMessages: number; recentMessages: any[] };
    message: string;
  }>;
}

export function listPlatformAccounts() {
  return request.get('/rpa/accounts') as Promise<{ data: any[] }>;
}

export function savePlatformAccount(
  channel: ChannelCode,
  payload: { shopName: string; phone: string; loginType?: string; loginUrl: string; enabled?: boolean }
) {
  return request.put(`/rpa/accounts/${channel}`, payload) as Promise<{ data: any; message: string }>;
}

export function startRpaFetch(payload: { channel: ChannelCode; period: string }) {
  return request.post('/rpa/fetch', payload) as Promise<{
    data: { taskId: string; batchId: string };
    message: string;
  }>;
}

export function listRpaTasks() {
  return request.get('/rpa/tasks') as Promise<{ data: any[] }>;
}

export function getRpaTask(taskId: string) {
  return request.get(`/rpa/tasks/${taskId}`) as Promise<{ data: any }>;
}

export function cancelRpaTask(taskId: string) {
  return request.post(`/rpa/tasks/${taskId}/cancel`) as Promise<{ message: string }>;
}

export function resumeRpaTask(taskId: string) {
  return request.post(`/rpa/tasks/${taskId}/resume`) as Promise<{ message: string }>;
}

export function getRpaScreenUrl(taskId: string) {
  return buildApiUrl(`/rpa/tasks/${taskId}/screen?t=${Date.now()}`);
}

export function interactRpaTask(
  taskId: string,
  payload: {
    type: 'click' | 'mousedown' | 'mousemove' | 'mouseup' | 'drag' | 'type' | 'key' | 'wheel' | 'goto';
    x?: number;
    y?: number;
    endX?: number;
    endY?: number;
    points?: Array<{ x: number; y: number }>;
    text?: string;
    key?: string;
    deltaY?: number;
    url?: string;
  }
) {
  return request.post(`/rpa/tasks/${taskId}/interact`, payload) as Promise<{ data: { url: string } }>;
}

export function fetchOtpForRpaTask(taskId: string) {
  return request.post(`/rpa/tasks/${taskId}/fetch-otp`) as Promise<{
    data: { code: string; subject: string };
    message: string;
  }>;
}

// 手动触发一次「全自动过滑块」（正常流程无需调用，异常时兜底）
export function solveRpaTaskSlider(taskId: string) {
  return request.post(`/rpa/tasks/${taskId}/solve-slider`) as Promise<{
    data: { solved: boolean; note: string; attempts: number };
    message: string;
  }>;
}

export function startRpaFetchBatch(payload: { channels: ChannelCode[]; period: string }) {
  return request.post('/rpa/fetch-batch', payload) as Promise<{
    data: Array<{ channel: ChannelCode; taskId: string; batchId: string }>;
    message: string;
  }>;
}

export function navigateRpaPreset(
  taskId: string,
  target: 'ORDER' | 'ORDER_EXPORT' | 'FUND' | 'SETTLEMENT'
) {
  return request.post(`/rpa/tasks/${taskId}/navigate`, { target }) as Promise<{
    data: { url: string };
    message: string;
  }>;
}

export function reconcileRpaTaskNow(taskId: string) {
  return request.post(`/rpa/tasks/${taskId}/reconcile-now`) as Promise<{
    data: { totalItems: number; confirmedRevenue: number; totalDiffAmount: number };
    message: string;
  }>;
}
