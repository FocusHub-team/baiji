import {
  ChannelCode,
  ChannelRuleDefinition,
  FundPivotRow,
  PivotRow,
  ReconStatusCategory,
} from '../types/sop';
import { ParsedFundRow, ParsedOrderRow, ParsedSettlementRow, round2 } from './fileParser';

export interface CarryOverInput {
  originPeriod: string;
  orderNo: string;
  orderStatus: string;
  orderCreatedAt?: string | null;
  shippedAt?: string | null;
  completedAt?: string | null;
  orderAmount: number;
  lastRemark: string;
}

export interface ComputedReconciliationItem {
  channel: ChannelCode;
  sourcePeriod: string;
  prevRemark: string | null;
  orderNo: string;
  orderStatus: string;
  orderCreatedAt: string | null;
  shippedAt: string | null;
  completedAt: string | null;
  orderAmount: number;
  matchedReceipt: number | null;
  rawDiff: number | null;
  platformFee: number;
  influencerFee: number;
  refundAmount: number;
  feeDiff: number | null;
  statusCategory: ReconStatusCategory;
  remark: string;
  isCarryOver: boolean;
}

export interface ComputedSummary {
  totalOrderAmount: number;
  confirmedRevenue: number;
  totalMatchedReceipt: number;
  totalPlatformFee: number;
  totalInfluencerFee: number;
  totalRefundAmount: number;
  totalDiffAmount: number;
  shippedUnpaidAmount: number;
  unshippedAmount: number;
  closedAmount: number;
  fundPivot: FundPivotRow[];
  reconPivot: PivotRow[];
}

export interface ReconciliationResult {
  items: ComputedReconciliationItem[];
  summary: ComputedSummary;
  nextCarryOverUpserts: Array<{
    originPeriod: string;
    orderNo: string;
    orderStatus: string;
    orderCreatedAt: string | null;
    shippedAt: string | null;
    completedAt: string | null;
    orderAmount: number;
    lastRemark: string;
  }>;
  resolvedCarryOverOrderNos: string[];
  removedCarryOverOrderNos: string[];
}

function getMonthNumber(period: string): number {
  const parts = period.split('-');
  return parts.length >= 2 ? Number(parts[1]) : Number(period) || 1;
}

function isDateInPeriod(dateStr: string | null | undefined, period: string): boolean {
  if (!dateStr) return false;
  const trimmed = dateStr.trim();
  const normalized = trimmed.replace(/\//g, '-');
  if (normalized.startsWith(period)) return true;

  // 兼容 YYYY-M-D 或 M/D/YY 格式
  const ymd = normalized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (ymd) {
    const ym = `${ymd[1]}-${ymd[2].padStart(2, '0')}`;
    return ym === period;
  }
  const mdy = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (mdy) {
    const year = mdy[3].length === 2 ? `20${mdy[3]}` : mdy[3];
    const ym = `${year}-${mdy[1].padStart(2, '0')}`;
    return ym === period;
  }
  return false;
}

function formatTemplate(tpl: string, currentMonth: number, sourceMonth: number): string {
  return tpl
    .replace(/\{M\}/g, String(currentMonth))
    .replace(/\{PM\}/g, String(sourceMonth));
}

function isOrderClosed(status: string, keywords: string[]): boolean {
  const s = (status || '').trim();
  return keywords.some((kw) => s.includes(kw));
}

/**
 * 核心三单勾稽计算引擎（纯函数，便于单元测试与业务复用）
 * 严格遵循《其他电商渠道核算SOP》中有赞、快手、小红书三条核算分支
 */
export function runReconciliationEngine(params: {
  channel: ChannelCode;
  period: string; // 如 "2026-10"
  rule: ChannelRuleDefinition;
  orders: ParsedOrderRow[];
  funds: ParsedFundRow[];
  settlements: ParsedSettlementRow[];
  carryOverOrders: CarryOverInput[];
}): ReconciliationResult {
  const { channel, period, rule, orders, funds, settlements, carryOverOrders } = params;
  const currentMonth = getMonthNumber(period);
  const tolerance = Number(rule.diffTolerance || 0);

  // 1. 构建【资金明细】透视汇总
  const fundPivotMap = new Map<string, FundPivotRow>();
  for (const f of funds) {
    const cat = f.normalizedCategory || '其他';
    const existing = fundPivotMap.get(cat) || {
      category: cat,
      count: 0,
      incomeAmount: 0,
      expenseAmount: 0,
      netAmount: 0,
    };
    existing.count += 1;
    existing.incomeAmount = round2(existing.incomeAmount + f.incomeAmount);
    existing.expenseAmount = round2(existing.expenseAmount + f.expenseAmount);
    existing.netAmount = round2(existing.netAmount + f.netAmount);
    fundPivotMap.set(cat, existing);
  }
  const fundPivot = Array.from(fundPivotMap.values());

  // 2. 按订单号聚合「货款收款」（仅取符合各渠道资金匹配关键字的记录）
  //    - 有赞：类型 == "订单入账"，取收入汇总（SOP 货款收支子表）
  //    - 快手：备注 == "快手小店交易结算"，取发生额汇总
  //    - 小红书：动账关键字匹配（或同订单号收入汇总，SOP 步骤5透视）
  const receiptByOrder = new Map<string, number>();
  for (const f of funds) {
    if (!f.orderNo) continue;
    const matchKeyword = (rule.fundMatchKeyword || '').trim();
    const isMatch =
      !matchKeyword ||
      f.normalizedCategory === matchKeyword ||
      f.normalizedCategory.includes(matchKeyword);
    if (!isMatch) continue;

    const amount = channel === 'KUAISHOU' ? f.netAmount : f.incomeAmount || f.netAmount;
    receiptByOrder.set(f.orderNo, round2((receiptByOrder.get(f.orderNo) || 0) + amount));
  }

  // 3. 按订单号聚合【结算明细】（快手、小红书使用）
  const settlementByOrder = new Map<
    string,
    { platformFee: number; influencerFee: number; refundAmount: number }
  >();
  for (const s of settlements) {
    const cur = settlementByOrder.get(s.orderNo) || {
      platformFee: 0,
      influencerFee: 0,
      refundAmount: 0,
    };
    cur.platformFee = round2(cur.platformFee + s.platformFee);
    cur.influencerFee = round2(cur.influencerFee + s.influencerFee);
    cur.refundAmount = round2(cur.refundAmount + s.refundAmount);
    settlementByOrder.set(s.orderNo, cur);
  }

  // 4. 合并本月订单与上月遗留订单（按 orderNo 去重，优先保留上月结转标记）
  const mergedRows: Array<{
    sourcePeriod: string;
    prevRemark: string | null;
    orderNo: string;
    orderStatus: string;
    orderCreatedAt: string | null;
    shippedAt: string | null;
    completedAt: string | null;
    orderAmount: number;
    isCarryOver: boolean;
  }> = [];

  const seenOrderNos = new Set<string>();

  for (const co of carryOverOrders) {
    seenOrderNos.add(co.orderNo);
    mergedRows.push({
      sourcePeriod: co.originPeriod,
      prevRemark: co.lastRemark,
      orderNo: co.orderNo,
      orderStatus: co.orderStatus,
      orderCreatedAt: co.orderCreatedAt ?? null,
      shippedAt: co.shippedAt ?? null,
      completedAt: co.completedAt ?? null,
      orderAmount: round2(co.orderAmount),
      isCarryOver: true,
    });
  }

  for (const o of orders) {
    if (seenOrderNos.has(o.orderNo)) {
      // 如果本月订单表里也出现了同订单号，更新最新状态/发货时间
      const target = mergedRows.find((r) => r.orderNo === o.orderNo);
      if (target) {
        target.orderStatus = o.orderStatus || target.orderStatus;
        target.shippedAt = o.shippedAt || target.shippedAt;
        target.completedAt = o.completedAt || target.completedAt;
      }
      continue;
    }
    seenOrderNos.add(o.orderNo);
    mergedRows.push({
      sourcePeriod: period,
      prevRemark: null,
      orderNo: o.orderNo,
      orderStatus: o.orderStatus,
      orderCreatedAt: o.orderCreatedAt ?? null,
      shippedAt: o.shippedAt ?? null,
      completedAt: o.completedAt ?? null,
      orderAmount: round2(o.paidAmount),
      isCarryOver: false,
    });
  }

  // 5. 逐行执行勾稽公式与 SOP 状态打标
  const items: ComputedReconciliationItem[] = [];
  const nextCarryOverUpserts: ReconciliationResult['nextCarryOverUpserts'] = [];
  const resolvedCarryOverOrderNos: string[] = [];
  const removedCarryOverOrderNos: string[] = [];

  for (const row of mergedRows) {
    const sourceMonth = getMonthNumber(row.sourcePeriod);
    const hasReceipt = receiptByOrder.has(row.orderNo);
    const receiptVal = hasReceipt ? receiptByOrder.get(row.orderNo)! : null;
    const isUnmatched = receiptVal === null || (channel !== 'YOUZAN' && receiptVal === 0);

    const settle = settlementByOrder.get(row.orderNo) || {
      platformFee: 0,
      influencerFee: 0,
      refundAmount: 0,
    };

    let rawDiff: number | null = null;
    let feeDiff: number | null = null;
    let statusCategory: ReconStatusCategory;
    let remark: string;

    if (!isUnmatched && receiptVal !== null) {
      // 有匹配收款
      rawDiff = round2(row.orderAmount - receiptVal);

      if (channel === 'YOUZAN') {
        // 有赞：直接看 差异 I列 = G - H
        feeDiff = rawDiff;
      } else if (channel === 'KUAISHOU') {
        // 快手 SOP：L列 = E(实付) - F(账户收款) - I(技术服务费) - J(达人佣金) - K(退款)
        feeDiff = round2(
          row.orderAmount -
            receiptVal -
            settle.platformFee -
            settle.influencerFee -
            settle.refundAmount
        );
      } else {
        // 小红书 SOP：H列 = D - G；K列 = H + I(平台佣金) + J(买手佣金)
        // 注意：实际小红书结算表中佣金可能导出为负数（直接相加），也可能导出为正数（应相减）
        // 为兼容两种常见导出符号：若佣金为负数按 H + I + J，若为正数则按 H - I - J，确保核对精准
        const adjPlatformFee = settle.platformFee < 0 ? settle.platformFee : -settle.platformFee;
        const adjInfluencerFee = settle.influencerFee < 0 ? settle.influencerFee : -settle.influencerFee;
        feeDiff = round2(rawDiff + adjPlatformFee + adjInfluencerFee);
      }

      if (Math.abs(feeDiff) <= tolerance) {
        statusCategory = 'MATCHED';
        remark = row.isCarryOver
          ? formatTemplate(rule.remarkTemplates.matchedPrev, currentMonth, sourceMonth)
          : formatTemplate(rule.remarkTemplates.matchedCurrent, currentMonth, sourceMonth);
        if (row.isCarryOver) {
          resolvedCarryOverOrderNos.push(row.orderNo);
        }
      } else {
        statusCategory = 'MISMATCH';
        remark = row.isCarryOver
          ? formatTemplate(rule.remarkTemplates.mismatchPrev, currentMonth, sourceMonth)
          : formatTemplate(rule.remarkTemplates.mismatchCurrent, currentMonth, sourceMonth);
        // 有赞 SOP 五-2：除“×月收款一致”外其余均结转至下月（收款不一致也进入遗留池，下月若无入账再按规则⑤清理）
        if (channel === 'YOUZAN') {
          nextCarryOverUpserts.push({
            originPeriod: row.sourcePeriod,
            orderNo: row.orderNo,
            orderStatus: row.orderStatus,
            orderCreatedAt: row.orderCreatedAt,
            shippedAt: row.shippedAt,
            completedAt: row.completedAt,
            orderAmount: row.orderAmount,
            lastRemark: remark,
          });
        }
      }
    } else {
      // 未匹配到收款（#N/A 或 0）
      if (row.isCarryOver && rule.removeUnmatchedCarry) {
        // 有赞规则⑤：筛选上月备注列为非空白，匹配收款列为#N/A，该部分数据直接删除/标记清理
        statusCategory = 'REMOVED';
        remark = formatTemplate(rule.remarkTemplates.removedCarryOver, currentMonth, sourceMonth);
        removedCarryOverOrderNos.push(row.orderNo);
      } else if (isOrderClosed(row.orderStatus, rule.closedStatusKeywords)) {
        statusCategory = 'CLOSED';
        remark = formatTemplate(rule.remarkTemplates.closed, currentMonth, sourceMonth);
        if (row.isCarryOver) {
          resolvedCarryOverOrderNos.push(row.orderNo);
        }
      } else if (isDateInPeriod(row.shippedAt, row.isCarryOver ? row.sourcePeriod : period)) {
        statusCategory = 'SHIPPED_UNPAID';
        remark = formatTemplate(rule.remarkTemplates.shippedUnpaid, currentMonth, sourceMonth);
        nextCarryOverUpserts.push({
          originPeriod: row.sourcePeriod,
          orderNo: row.orderNo,
          orderStatus: row.orderStatus,
          orderCreatedAt: row.orderCreatedAt,
          shippedAt: row.shippedAt,
          completedAt: row.completedAt,
          orderAmount: row.orderAmount,
          lastRemark: remark,
        });
      } else {
        statusCategory = 'UNSHIPPED';
        remark = formatTemplate(rule.remarkTemplates.unshipped, currentMonth, sourceMonth);
        nextCarryOverUpserts.push({
          originPeriod: row.sourcePeriod,
          orderNo: row.orderNo,
          orderStatus: row.orderStatus,
          orderCreatedAt: row.orderCreatedAt,
          shippedAt: row.shippedAt,
          completedAt: row.completedAt,
          orderAmount: row.orderAmount,
          lastRemark: remark,
        });
      }
    }

    items.push({
      channel,
      sourcePeriod: row.sourcePeriod,
      prevRemark: row.prevRemark,
      orderNo: row.orderNo,
      orderStatus: row.orderStatus,
      orderCreatedAt: row.orderCreatedAt,
      shippedAt: row.shippedAt,
      completedAt: row.completedAt,
      orderAmount: row.orderAmount,
      matchedReceipt: isUnmatched ? null : receiptVal,
      rawDiff,
      platformFee: settle.platformFee,
      influencerFee: settle.influencerFee,
      refundAmount: settle.refundAmount,
      feeDiff,
      statusCategory,
      remark,
      isCarryOver: row.isCarryOver,
    });
  }

  // 6. 构建【发货v收款】透视汇总 & 月度【汇总表】指标
  const activeItems = items.filter((i) => i.statusCategory !== 'REMOVED');
  const reconPivotMap = new Map<string, PivotRow>();

  let totalOrderAmount = 0;
  let confirmedRevenue = 0;
  let totalMatchedReceipt = 0;
  let totalPlatformFee = 0;
  let totalInfluencerFee = 0;
  let totalRefundAmount = 0;
  let totalDiffAmount = 0;
  let shippedUnpaidAmount = 0;
  let unshippedAmount = 0;
  let closedAmount = 0;

  for (const item of activeItems) {
    const pivotKey = item.prevRemark ? `${item.remark}（上月：${item.prevRemark}）` : item.remark;
    const row = reconPivotMap.get(pivotKey) || {
      key: item.remark,
      subKey: item.prevRemark || undefined,
      count: 0,
      orderAmount: 0,
      matchedReceipt: 0,
      platformFee: 0,
      influencerFee: 0,
      refundAmount: 0,
      diffAmount: 0,
    };

    const receipt = item.matchedReceipt ?? 0;
    const diff = item.feeDiff ?? 0;

    row.count += 1;
    row.orderAmount = round2(row.orderAmount + item.orderAmount);
    row.matchedReceipt = round2(row.matchedReceipt + receipt);
    row.platformFee = round2(row.platformFee + Math.abs(item.platformFee));
    row.influencerFee = round2(row.influencerFee + Math.abs(item.influencerFee));
    row.refundAmount = round2(row.refundAmount + Math.abs(item.refundAmount));
    row.diffAmount = round2(row.diffAmount + diff);
    reconPivotMap.set(pivotKey, row);

    totalOrderAmount = round2(totalOrderAmount + item.orderAmount);
    totalMatchedReceipt = round2(totalMatchedReceipt + receipt);
    totalPlatformFee = round2(totalPlatformFee + Math.abs(item.platformFee));
    totalInfluencerFee = round2(totalInfluencerFee + Math.abs(item.influencerFee));
    totalRefundAmount = round2(totalRefundAmount + Math.abs(item.refundAmount));

    if (item.statusCategory === 'MATCHED') {
      confirmedRevenue = round2(confirmedRevenue + item.orderAmount);
    } else if (item.statusCategory === 'MISMATCH') {
      totalDiffAmount = round2(totalDiffAmount + diff);
    } else if (item.statusCategory === 'SHIPPED_UNPAID') {
      shippedUnpaidAmount = round2(shippedUnpaidAmount + item.orderAmount);
    } else if (item.statusCategory === 'UNSHIPPED') {
      unshippedAmount = round2(unshippedAmount + item.orderAmount);
    } else if (item.statusCategory === 'CLOSED') {
      closedAmount = round2(closedAmount + item.orderAmount);
    }
  }

  // 有赞 SOP 六-2：费用支出板块与退款来自【资金明细】透视汇总
  if (channel === 'YOUZAN') {
    let yzExpenseTotal = 0;
    let yzRefundTotal = 0;
    for (const fp of fundPivot) {
      if (fp.category === '退款') {
        yzRefundTotal = round2(yzRefundTotal + fp.expenseAmount);
      } else if (fp.category !== '订单入账' && fp.category !== '提现') {
        yzExpenseTotal = round2(yzExpenseTotal + fp.expenseAmount);
      }
    }
    totalPlatformFee = yzExpenseTotal;
    totalRefundAmount = yzRefundTotal;
  }

  return {
    items,
    summary: {
      totalOrderAmount,
      confirmedRevenue,
      totalMatchedReceipt,
      totalPlatformFee,
      totalInfluencerFee,
      totalRefundAmount,
      totalDiffAmount,
      shippedUnpaidAmount,
      unshippedAmount,
      closedAmount,
      fundPivot,
      reconPivot: Array.from(reconPivotMap.values()),
    },
    nextCarryOverUpserts,
    resolvedCarryOverOrderNos,
    removedCarryOverOrderNos,
  };
}
