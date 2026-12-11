import {
  ChannelCode,
  ChannelRuleDefinition,
  FundPivotRow,
  PivotRow,
  ReconStatusCategory,
} from '../types/sop';
import { normalizeOrderNo, ParsedFundRow, ParsedOrderRow, ParsedSettlementRow, round2 } from './fileParser';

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
  /** 收款（毛口径）：净入账 + 平台技术服务费 + 达人/买手佣金（有赞即货款入账） */
  grossReceipt: number;
  /** 费用支出合计：平台费 + 达人佣金 + 退款 + 其他资金支出 */
  totalExpense: number;
  /** 调整后期末应收账款 = 当月发货未收款 + 上月未发货本月发货未收款 */
  adjustedReceivable: number;
  fundPivot: FundPivotRow[];
  reconPivot: PivotRow[];
}

export interface ReconciliationResult {
  items: ComputedReconciliationItem[];
  summary: ComputedSummary;
  /** 有收款、但结算明细里完全没有该订单佣金行的订单号（差异 3 类问题，需补导结算明细） */
  itemsMissingFees: Array<{ orderNo: string; receipt: number; rawDiff: number }>;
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

/** 取日期所属月份（YYYY-MM）；识别不出返回 null。 */
export function periodOfDate(dateStr: string | null | undefined): string | null {
  if (!dateStr) return null;
  const trimmed = String(dateStr).trim();
  const normalized = trimmed.replace(/\//g, '-');
  const ymd = normalized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (ymd) return `${ymd[1]}-${ymd[2].padStart(2, '0')}`;
  const mdy = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (mdy) {
    const year = mdy[3].length === 2 ? `20${mdy[3]}` : mdy[3];
    return `${year}-${mdy[1].padStart(2, '0')}`;
  }
  return null;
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
  //    快手「退货包运费服务扣款」这类流水，导入表里可能仍记在收入侧（账务方向=收入），
  //    这里按「扣款/扣费/扣减」关键字再兜底纠正一次，存量数据也能算对。
  const fundPivotMap = new Map<string, FundPivotRow>();
  const isDeductionRow = (f: ParsedFundRow): boolean => {
    if (channel !== 'KUAISHOU') return false;
    const text = `${f.fundType} ${f.description || ''} ${f.normalizedCategory}`;
    return /(扣款|扣费|扣减)/.test(text) && !/(退款|返还|退回)/.test(text);
  };
  for (const f of funds) {
    const deduction = isDeductionRow(f);
    const incomeValue = deduction ? 0 : f.incomeAmount;
    const expenseValue = deduction ? round2(Math.max(f.expenseAmount, f.incomeAmount)) : f.expenseAmount;
    const netValue = deduction ? round2(-expenseValue) : f.netAmount;
    const cat = f.normalizedCategory || '其他';
    const existing = fundPivotMap.get(cat) || {
      category: cat,
      count: 0,
      incomeAmount: 0,
      expenseAmount: 0,
      netAmount: 0,
    };
    existing.count += 1;
    existing.incomeAmount = round2(existing.incomeAmount + incomeValue);
    existing.expenseAmount = round2(existing.expenseAmount + expenseValue);
    existing.netAmount = round2(existing.netAmount + netValue);
    fundPivotMap.set(cat, existing);
  }
  const fundPivot = Array.from(fundPivotMap.values());

  // 2. 按订单号聚合「货款收款」（仅取符合各渠道资金匹配关键字的记录）
  //    - 有赞：类型 == "订单入账"，取收入汇总（SOP 货款收支子表）
  //    - 快手：备注 == "快手小店交易结算"，取收入汇总
  //    - 小红书：动账关键字匹配（或同订单号收入汇总，SOP 步骤5透视）
  // 订单号统一走 normalizeOrderNo，避免结算/资金表里订单号带空格或科学计数法导致漏匹配。
  const receiptByOrder = new Map<string, number>();
  for (const f of funds) {
    const key = normalizeOrderNo(f.orderNo);
    if (!key) continue;
    if (isDeductionRow(f)) continue;
    const matchKeyword = (rule.fundMatchKeyword || '').trim();
    const isMatch =
      !matchKeyword ||
      f.normalizedCategory === matchKeyword ||
      f.normalizedCategory.includes(matchKeyword);
    if (!isMatch) continue;

    // 一律取「收入」侧金额；快手历史数据只有发生额时，正数即入账
    const amount = f.incomeAmount > 0 ? f.incomeAmount : Math.max(0, f.netAmount);
    if (amount === 0) continue;
    receiptByOrder.set(key, round2((receiptByOrder.get(key) || 0) + amount));
  }

  // 2.1 从资金明细里兜底提取「平台佣金 / 买手佣金」（小红书结算明细偶尔缺行，
  //     人工版就是靠资金流水的佣金动账把差异补齐的）
  const feeFromFunds = new Map<string, { platformFee: number; influencerFee: number }>();
  for (const f of funds) {
    const key = normalizeOrderNo(f.orderNo);
    if (!key) continue;
    const text = `${f.fundType} ${f.description || ''} ${f.normalizedCategory}`;
    const amount = Math.abs(f.expenseAmount || f.incomeAmount || f.netAmount);
    if (amount === 0) continue;
    const current = feeFromFunds.get(key) || { platformFee: 0, influencerFee: 0 };
    if (/(平台佣金|平台服务费|技术服务费)/.test(text)) {
      current.platformFee = round2(current.platformFee + amount);
      feeFromFunds.set(key, current);
    } else if (/(买手佣金|达人佣金|主播佣金)/.test(text)) {
      current.influencerFee = round2(current.influencerFee + amount);
      feeFromFunds.set(key, current);
    }
  }

  // 3. 按订单号聚合【结算明细】（快手、小红书使用）
  const settlementByOrder = new Map<
    string,
    { platformFee: number; influencerFee: number; refundAmount: number }
  >();
  const settlementMetaByOrder = new Map<
    string,
    { orderAmount: number; orderCreatedAt: string | null }
  >();
  for (const s of settlements) {
    const key = normalizeOrderNo(s.orderNo);
    if (!key) continue;
    // 只在「本账期结算」的记录参与本月费用确认：12 月才结算的佣金不能算进 11 月
    const settledPeriod = periodOfDate(s.settledAt);
    if (settledPeriod && settledPeriod !== period) continue;
    const cur = settlementByOrder.get(key) || {
      platformFee: 0,
      influencerFee: 0,
      refundAmount: 0,
    };
    cur.platformFee = round2(cur.platformFee + s.platformFee);
    cur.influencerFee = round2(cur.influencerFee + s.influencerFee);
    cur.refundAmount = round2(cur.refundAmount + s.refundAmount);
    settlementByOrder.set(key, cur);

    const raw = (s.rawData || {}) as Record<string, any>;
    // 优先取「合计收入(元) / 收入合计」（已包含平台补贴，如 39.56 实付 + 0.34 平台补贴 = 39.90），再回退「订单实付(元)」
    const rawOrderAmt =
      raw['合计收入(元)'] ??
      raw['合计收入（元）'] ??
      raw['收入合计'] ??
      raw['订单实付(元)'] ??
      raw['订单实付（元）'] ??
      raw['商品实付/实退'] ??
      raw['计佣基数'];
    const parsedOrderAmt =
      rawOrderAmt !== undefined && rawOrderAmt !== null && String(rawOrderAmt).trim() !== ''
        ? Math.abs(Number(String(rawOrderAmt).replace(/[￥¥,\s元]/g, '')))
        : 0;
    const rawCreatedAt = String(raw['订单创建时间'] || raw['下单时间'] || '').trim() || null;
    const prevMeta = settlementMetaByOrder.get(key);
    settlementMetaByOrder.set(key, {
      orderAmount: Number.isFinite(parsedOrderAmt) && parsedOrderAmt > 0 ? round2(parsedOrderAmt) : prevMeta?.orderAmount || 0,
      orderCreatedAt: rawCreatedAt || prevMeta?.orderCreatedAt || null,
    });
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
    const key = normalizeOrderNo(co.orderNo);
    if (!key || seenOrderNos.has(key)) continue;
    seenOrderNos.add(key);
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
    const key = normalizeOrderNo(o.orderNo);
    if (!key) continue;
    if (seenOrderNos.has(key)) {
      // 如果本月订单表里也出现了同订单号，更新最新状态/发货时间
      const target = mergedRows.find((r) => normalizeOrderNo(r.orderNo) === key);
      if (target) {
        target.orderStatus = o.orderStatus || target.orderStatus;
        target.shippedAt = o.shippedAt || target.shippedAt;
        target.completedAt = o.completedAt || target.completedAt;
      }
      continue;
    }
    seenOrderNos.add(key);

    // 订单范围：只保留「订单创建时间」在本账期的订单（小红书 183→9 笔的关键）。
    // 上月订单只能来自上月结转清单（carryOverOrders），不能按发货月份从本月订单里推断，
    // 否则 6~12 月创建的历史订单会被错误地算进本月。
    const createdPeriod = periodOfDate(o.orderCreatedAt);
    if (createdPeriod && createdPeriod !== period) {
      // 非本月创建的订单：只要在本账期有回款或本账期结算（无论 8/9/10 月等哪个月下单），
      // 均按「下单月发货本月收款」纳入本月核算，确保整月结算数据一笔不漏。
      const legacyReceipt = receiptByOrder.get(key);
      if ((legacyReceipt && legacyReceipt > 0) || settlementByOrder.has(key)) {
        mergedRows.push({
          sourcePeriod: createdPeriod,
          prevRemark: `${getMonthNumber(createdPeriod)}月订单发货未收款`,
          orderNo: o.orderNo,
          orderStatus: o.orderStatus,
          orderCreatedAt: o.orderCreatedAt ?? null,
          shippedAt: o.shippedAt ?? null,
          completedAt: o.completedAt ?? null,
          orderAmount: round2(o.paidAmount),
          isCarryOver: true,
        });
      }
      continue;
    }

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

  // 4.1 兜底承接「本月有回款、但订单明细里根本没有该订单」的上月单
  //     （快手 10 月订单不在 11 月订单导出里，只在结算/资金流水里出现）。
  //     不补这一步，资金流水里真实收到的回款会丢，期末资金就和平台账单对不上。
  const [periodYear, periodMonth] = period.split('-').map(Number);
  const prevPeriod =
    periodYear && periodMonth
      ? periodMonth === 1
        ? `${periodYear - 1}-12`
        : `${periodYear}-${String(periodMonth - 1).padStart(2, '0')}`
      : period;
  const unmatchedReceiptKeys = Array.from(receiptByOrder.keys()).filter((k) => !seenOrderNos.has(k));
  for (const key of unmatchedReceiptKeys) {
    const receipt = receiptByOrder.get(key) || 0;
    if (receipt <= 0) continue;
    const settle = settlementByOrder.get(key);
    const meta = settlementMetaByOrder.get(key);
    const srcPeriod = (meta?.orderCreatedAt ? periodOfDate(meta.orderCreatedAt) : null) || prevPeriod;
    const srcMonth = getMonthNumber(srcPeriod);
    // 快手/小红书资金流水入账为扣除佣金后的净额，兜底承接上月单时须还原为订单实付毛额，
    // 否则 实付款=净入账 再减佣金会产生负费用差异并误判为「收款不一致」。
    const fallbackOrderAmount =
      channel === 'YOUZAN'
        ? round2(receipt)
        : meta?.orderAmount && meta.orderAmount > 0
        ? round2(meta.orderAmount)
        : round2(
            receipt +
              Math.abs(settle?.platformFee || 0) +
              Math.abs(settle?.influencerFee || 0) +
              Math.abs(settle?.refundAmount || 0)
          );
    mergedRows.push({
      sourcePeriod: srcPeriod,
      prevRemark: `${srcMonth}月订单发货未收款`,
      orderNo: key,
      orderStatus: '已发货',
      orderCreatedAt: meta?.orderCreatedAt ?? null,
      shippedAt: null,
      completedAt: null,
      orderAmount: fallbackOrderAmount,
      isCarryOver: true,
    });
  }

  // 5. 逐行执行勾稽公式与 SOP 状态打标
  const items: ComputedReconciliationItem[] = [];
  const nextCarryOverUpserts: ReconciliationResult['nextCarryOverUpserts'] = [];
  const resolvedCarryOverOrderNos: string[] = [];
  const removedCarryOverOrderNos: string[] = [];

  for (const row of mergedRows) {
    const key = normalizeOrderNo(row.orderNo);
    const sourceMonth = getMonthNumber(row.sourcePeriod);
    const hasReceipt = receiptByOrder.has(key);
    const receiptVal = hasReceipt ? receiptByOrder.get(key)! : null;
    const isUnmatched = receiptVal === null || (channel !== 'YOUZAN' && receiptVal === 0);

    const settleFromTableRaw = settlementByOrder.get(key);
    const settleFromFunds = isUnmatched ? undefined : feeFromFunds.get(key);
    const settleFromTable = isUnmatched ? undefined : settleFromTableRaw;
    const tableIsEmpty =
      !settleFromTable ||
      (settleFromTable.platformFee === 0 &&
        settleFromTable.influencerFee === 0 &&
        settleFromTable.refundAmount === 0);
    // 结算明细缺行 / 佣金为 0 时，用资金流水里的佣金动账兜底（小红书差异 3）
    const settle =
      tableIsEmpty && settleFromFunds
        ? {
            platformFee: settleFromFunds.platformFee,
            influencerFee: settleFromFunds.influencerFee,
            refundAmount: settleFromTable?.refundAmount ?? 0,
          }
        : settleFromTable || { platformFee: 0, influencerFee: 0, refundAmount: 0 };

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
      if (row.isCarryOver && (rule.removeUnmatchedCarry || channel === 'XIAOHONGSHU')) {
        // 有赞/小红书：上月结转单本月仍未收到款（#N/A）直接标记清理出发货v收款（与人工参考表一致，差额在汇总表应收调整列示）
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
      // 确认收入在循环后按 SOP 的 C12 口径统一计算，这里不再累加
    } else if (item.statusCategory === 'MISMATCH') {
      totalDiffAmount = round2(totalDiffAmount + diff);
    } else if (item.statusCategory === 'SHIPPED_UNPAID') {
      // 与汇总表 C5 一致：只算「当月发货未收款」；上月发货本月仍未收款的订单属于上月应收，
      // 不再重复计入本月的发货未收款（否则会把 6 月/12 月发货的历史订单也算进来）。
      if (!item.isCarryOver) {
        shippedUnpaidAmount = round2(shippedUnpaidAmount + item.orderAmount);
      }
    } else if (item.statusCategory === 'UNSHIPPED') {
      unshippedAmount = round2(unshippedAmount + item.orderAmount);
    } else if (item.statusCategory === 'CLOSED') {
      closedAmount = round2(closedAmount + item.orderAmount);
    }
  }

  // SOP 汇总表 C12「本月确认收入」= C4 + C5 + C6 + C9 + C10：
  //   C4 当月发货收款一致/不一致、C5 当月发货未收款、C6 当月未发货收款退款一致(=0)、
  //   C9 上月订单本月发货未收款、C10 上月订单本月发货收款一致/不一致。
  // 注意：C11「上月发货本月收款」不计入本月确认收入（那是上月的收入、本月的回款）。
  for (const item of activeItems) {
    const isAccrual =
      item.statusCategory === 'MATCHED' ||
      item.statusCategory === 'MISMATCH' ||
      item.statusCategory === 'SHIPPED_UNPAID';
    if (!isAccrual) continue;
    const prevUnshipped = item.isCarryOver && (item.prevRemark || '').includes('未发货');
    if (!item.isCarryOver || prevUnshipped) {
      confirmedRevenue = round2(confirmedRevenue + item.orderAmount);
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

  // 收款 / 费用 / 调整后应收（对齐人工财务口径）
  // - 有赞：收款就是「订单入账」货款收入（资金流水口径，包含未挂订单的入账），费用来自资金流水
  // - 快手 / 小红书：收款记毛额（净入账 + 平台技术服务费 + 达人/买手佣金），费用支出里分项列示
  const netReceipt = totalMatchedReceipt;
  const fundExpense = round2(
    fundPivot
      .filter((fp) => fp.category !== '订单入账' && fp.category !== '提现')
      .reduce((acc, fp) => acc + fp.expenseAmount, 0)
  );
  const youzanOrderIncome = round2(
    fundPivot.filter((fp) => fp.category === '订单入账').reduce((acc, fp) => acc + fp.incomeAmount, 0)
  );
  const grossReceipt =
    channel === 'YOUZAN'
      ? youzanOrderIncome
      : round2(netReceipt + totalPlatformFee + totalInfluencerFee);
  const totalExpense =
    channel === 'YOUZAN'
      ? round2(totalPlatformFee + totalRefundAmount)
      : round2(totalPlatformFee + totalInfluencerFee + fundExpense);

  let adjustedReceivable = 0;
  for (const item of activeItems) {
    if (item.statusCategory !== 'SHIPPED_UNPAID') continue;
    const isPrevUnshipped = item.isCarryOver && (item.prevRemark || '').includes('未发货');
    if (!item.isCarryOver || isPrevUnshipped) {
      adjustedReceivable = round2(adjustedReceivable + item.orderAmount);
    }
  }

  // 差异 3 的诊断：有收款、有差异，但平台/达人佣金全都是 0 —— 基本可以判定是
  // 结算明细里缺这个订单的行（订单号写法不一致或导出范围不同），需要补导结算明细。
  const itemsMissingFees: Array<{ orderNo: string; receipt: number; rawDiff: number }> = [];
  if (channel !== 'YOUZAN') {
    for (const item of activeItems) {
      if (item.statusCategory !== 'MISMATCH') continue;
      if (item.matchedReceipt === null) continue;
      if (item.platformFee !== 0 || item.influencerFee !== 0) continue;
      itemsMissingFees.push({
        orderNo: item.orderNo,
        receipt: item.matchedReceipt,
        rawDiff: item.rawDiff ?? 0,
      });
    }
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
      grossReceipt,
      totalExpense,
      adjustedReceivable,
      fundPivot,
      reconPivot: Array.from(reconPivotMap.values()),
    },
    itemsMissingFees,
    nextCarryOverUpserts,
    resolvedCarryOverOrderNos,
    removedCarryOverOrderNos,
  };
}
