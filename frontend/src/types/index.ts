export type ChannelCode = 'YOUZAN' | 'KUAISHOU' | 'XIAOHONGSHU';

export const CHANNEL_MAP: Record<ChannelCode, string> = {
  YOUZAN: '有赞平台',
  KUAISHOU: '快手',
  XIAOHONGSHU: '小红书',
};

export const BATCH_STATUS_MAP: Record<string, { label: string; type: 'info' | 'warning' | 'success' | 'primary' }> = {
  DRAFT: { label: '待导入', type: 'info' },
  IMPORTED: { label: '已导入', type: 'warning' },
  RECONCILED: { label: '已勾稽', type: 'success' },
  ARCHIVED: { label: '已归档', type: 'primary' },
};

export const RECON_STATUS_MAP: Record<
  string,
  { label: string; type: 'success' | 'danger' | 'info' | 'warning' }
> = {
  MATCHED: { label: '收款一致', type: 'success' },
  MISMATCH: { label: '收款不一致', type: 'danger' },
  CLOSED: { label: '订单关闭', type: 'info' },
  SHIPPED_UNPAID: { label: '已发货未收款', type: 'warning' },
  UNSHIPPED: { label: '未发货', type: 'warning' },
  REMOVED: { label: '规则⑤清理', type: 'info' },
};

export interface AccountingBatch {
  id: string;
  channel: ChannelCode;
  period: string;
  title: string;
  status: string;
  orderFileName?: string | null;
  fundFileName?: string | null;
  settlementFileName?: string | null;
  orderCount: number;
  fundCount: number;
  settlementCount: number;
  carryOverInCount: number;
  reconciledAt?: string | null;
  remark?: string | null;
  createdAt: string;
  monthlySummary?: MonthlySummary | null;
}

export interface FundPivotRow {
  category: string;
  count: number;
  incomeAmount: number;
  expenseAmount: number;
  netAmount: number;
}

export interface ReconPivotRow {
  key: string;
  subKey?: string;
  count: number;
  orderAmount: number;
  matchedReceipt: number;
  platformFee: number;
  influencerFee: number;
  refundAmount: number;
  diffAmount: number;
}

export interface MonthlySummary {
  id: string;
  batchId: string;
  channel: ChannelCode;
  period: string;
  totalOrderAmount: number | string;
  confirmedRevenue: number | string;
  totalMatchedReceipt: number | string;
  totalPlatformFee: number | string;
  totalInfluencerFee: number | string;
  totalRefundAmount: number | string;
  totalDiffAmount: number | string;
  shippedUnpaidAmount: number | string;
  unshippedAmount: number | string;
  closedAmount: number | string;
  fundPivotJson: FundPivotRow[];
  reconPivotJson: ReconPivotRow[];
}

export interface ReconciliationItem {
  id: string;
  batchId: string;
  channel: ChannelCode;
  sourcePeriod: string;
  prevRemark?: string | null;
  orderNo: string;
  orderStatus: string;
  orderCreatedAt?: string | null;
  shippedAt?: string | null;
  completedAt?: string | null;
  orderAmount: number | string;
  matchedReceipt?: number | string | null;
  rawDiff?: number | string | null;
  platformFee: number | string;
  influencerFee: number | string;
  refundAmount: number | string;
  feeDiff?: number | string | null;
  statusCategory: string;
  remark: string;
  isCarryOver: boolean;
  isManualAdjusted: boolean;
  manualNote?: string | null;
  batch?: { period: string; title: string };
}

export interface CarryOverOrder {
  id: string;
  channel: ChannelCode;
  originPeriod: string;
  lastPeriod: string;
  orderNo: string;
  orderStatus: string;
  shippedAt?: string | null;
  orderAmount: number | string;
  lastRemark: string;
  poolStatus: 'OPEN' | 'RESOLVED' | 'REMOVED';
  resolvedPeriod?: string | null;
}

export interface ChannelRuleConfig {
  id: string;
  channel: ChannelCode;
  channelName: string;
  orderFieldMap: Record<string, string[]>;
  fundFieldMap: Record<string, string[]>;
  settlementFieldMap: Record<string, string[]>;
  fundMatchKeyword: string;
  diffTolerance: number | string;
  closedStatusKeywords: string[];
  remarkTemplates: Record<string, string>;
  removeUnmatchedCarry: boolean;
}
