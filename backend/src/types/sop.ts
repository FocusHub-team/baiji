export type ChannelCode = 'YOUZAN' | 'KUAISHOU' | 'XIAOHONGSHU';

export type ReconStatusCategory =
  | 'MATCHED'
  | 'MISMATCH'
  | 'CLOSED'
  | 'SHIPPED_UNPAID'
  | 'UNSHIPPED'
  | 'REMOVED';

export interface OrderFieldMap {
  orderNo: string[];
  orderStatus: string[];
  orderCreatedAt: string[];
  shippedAt: string[];
  completedAt: string[];
  paidAmount: string[];
}

export interface FundFieldMap {
  orderNo: string[];
  fundType: string[];
  description: string[];
  incomeAmount: string[];
  expenseAmount: string[];
  netAmount: string[];
  bookedAt: string[];
}

export interface SettlementFieldMap {
  orderNo: string[];
  platformFee: string[];
  influencerFee: string[];
  refundAmount: string[];
  settlementAmount: string[];
  settledAt: string[];
}

export interface RemarkTemplates {
  matchedCurrent: string;
  matchedPrev: string;
  mismatchCurrent: string;
  mismatchPrev: string;
  closed: string;
  shippedUnpaid: string;
  unshipped: string;
  removedCarryOver: string;
}

export interface ChannelRuleDefinition {
  channel: ChannelCode;
  channelName: string;
  orderFieldMap: OrderFieldMap;
  fundFieldMap: FundFieldMap;
  settlementFieldMap: SettlementFieldMap;
  fundMatchKeyword: string;
  diffTolerance: number;
  closedStatusKeywords: string[];
  remarkTemplates: RemarkTemplates;
  removeUnmatchedCarry: boolean;
}

export interface PivotRow {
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

export interface FundPivotRow {
  category: string;
  count: number;
  incomeAmount: number;
  expenseAmount: number;
  netAmount: number;
}
