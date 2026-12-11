/**
 * 《202611_AI与人工对账差异及代码修正说明》里 5 条代码修正的回归测试。
 *
 * 1. 快手「退货包运费服务扣款」方向（收入 → 支出）
 * 2. 快手/小红书收款改「毛额」+ 费用分项列示
 * 3. 按实际发货时间归属月份（跨月单不计入本月确认收入）
 * 4. 小红书佣金漏匹配（订单号空白/科学计数法）
 * 5. 调整后期末应收 = 当月发货未收款 + 上月未发货本月发货未收款
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { DEFAULT_CHANNEL_RULES } from '../config/defaultRules';
import { normalizeOrderNo, parseFundRows, parseSettlementRows, round2 } from '../services/fileParser';
import { periodOfDate, runReconciliationEngine } from '../services/reconciliationEngine';
import { previousPeriod } from '../services/reconcileService';

const KUAISHOU = DEFAULT_CHANNEL_RULES.KUAISHOU;
const XIAOHONGSHU = DEFAULT_CHANNEL_RULES.XIAOHONGSHU;

test('快手：退货包运费服务扣款即使账务方向写「收入」也必须落支出', () => {
  const rows = [
    {
      订单号: '2633002081900892',
      动账类型: '资金扣减',
      描述: '退货包运费服务费扣款-2633002081900892',
      收入: '10.00',
      支出: '',
      发生额: '10.00',
      交易时间: '2026-11-26 13:58:35',
    },
    {
      订单号: '2633102081844852',
      动账类型: '收入',
      描述: '快手小店交易结算-2633102081844852',
      收入: '90.00',
      支出: '',
      发生额: '90.00',
      交易时间: '2026-11-27 12:56:36',
    },
  ];

  const parsed = parseFundRows(rows, KUAISHOU);
  const deduction = parsed.find((p) => p.normalizedCategory.includes('退货包运费'));
  assert.ok(deduction, '应识别出退货包运费流水');
  assert.equal(deduction!.incomeAmount, 0, '不能再计入收入');
  assert.equal(deduction!.expenseAmount, 10, '必须计入支出');
  assert.equal(deduction!.netAmount, -10, '发生额应为负');

  const income = parsed.find((p) => p.normalizedCategory.includes('快手小店交易结算'));
  assert.equal(income!.incomeAmount, 90);
  assert.equal(income!.expenseAmount, 0);
});

test('快手：收款记毛额、费用分项列示、调整后应收对齐人工口径', () => {
  const rule = KUAISHOU;
  const orders = [
    {
      orderNo: 'A1',
      orderStatus: '已发货',
      orderCreatedAt: '2026-11-01 10:00:00',
      shippedAt: '2026-11-02 10:00:00',
      completedAt: '',
      rawData: {},
      paidAmount: 100,
    },
    {
      // 10 月创建的单被订单导出混进来 → 必须被「当月创建」范围过滤掉，
      // 它的收款与费用只能通过上月结转清单（carryOverOrders）参与本月核算
      orderNo: 'A2',
      orderStatus: '已发货',
      orderCreatedAt: '2026-10-18 10:00:00',
      shippedAt: '2026-10-19 10:00:00',
      completedAt: '',
      rawData: {},
      paidAmount: 60,
    },
    {
      // 11 月发货未收款 → 调整后应收
      orderNo: 'A3',
      orderStatus: '已发货',
      orderCreatedAt: '2026-11-25 10:00:00',
      shippedAt: '2026-11-26 10:00:00',
      completedAt: '',
      rawData: {},
      paidAmount: 30,
    },
  ];

  const funds = [
    {
      orderNo: 'A1',
      fundType: '结算',
      description: '快手小店交易结算-A1',
      normalizedCategory: '快手小店交易结算',
      incomeAmount: 90,
      expenseAmount: 0,
      netAmount: 90,
      bookedAt: '2026-11-03 10:00:00',
      rawData: {},
    },
    {
      orderNo: 'A2',
      fundType: '结算',
      description: '快手小店交易结算-A2',
      normalizedCategory: '快手小店交易结算',
      incomeAmount: 55,
      expenseAmount: 0,
      netAmount: 55,
      bookedAt: '2026-11-04 10:00:00',
      rawData: {},
    },
    {
      orderNo: undefined,
      fundType: '资金扣减',
      description: '退货包运费服务费扣款',
      normalizedCategory: '退货包运费服务费扣款',
      incomeAmount: 0,
      expenseAmount: 10,
      netAmount: -10,
      bookedAt: '2026-11-26 10:00:00',
      rawData: {},
    },
  ];

  const settlements = [
    {
      orderNo: 'A1',
      platformFee: 5,
      influencerFee: 5,
      refundAmount: 0,
      settlementAmount: 90,
      rawData: {},
    },
    {
      orderNo: 'A2',
      platformFee: 2,
      influencerFee: 3,
      refundAmount: 0,
      settlementAmount: 55,
      rawData: {},
    },
  ];

  const result = runReconciliationEngine({
    channel: 'KUAISHOU',
    period: '2026-11',
    rule,
    orders,
    funds,
    settlements,
    // A2 是 10 月订单：只能通过上月结转清单进入本月（对应人工表「10月发货11月收款一致-费用差异」）
    carryOverOrders: [
      {
        originPeriod: '2026-10',
        orderNo: 'A2',
        orderStatus: '已发货',
        orderCreatedAt: '2026-10-18 10:00:00',
        shippedAt: '2026-10-19 10:00:00',
        completedAt: null,
        orderAmount: 60,
        lastRemark: '10月订单发货未收款',
      },
    ],
  });

  // 毛收款 = 净入账 (A1 90 + A2 结转 55) + 技术服务费 (5 + 2) + 达人佣金 (5 + 3) = 160
  assert.equal(result.summary.totalMatchedReceipt, 145);
  assert.equal(result.summary.grossReceipt, 160);
  // 费用 = 平台费 7 + 佣金 8 + 退货包运费 10 = 25
  assert.equal(result.summary.totalExpense, 25);
  // 本月确认收入按 SOP C12：A1(100) + A3 发货未收款(30) = 130；A2 属上月发货本月收款，不计入
  assert.equal(result.summary.confirmedRevenue, 130);
  // 调整后应收 = 当月发货未收款 30
  assert.equal(result.summary.adjustedReceivable, 30);

  const carryRow = result.items.find((i) => i.orderNo === 'A2')!;
  assert.equal(carryRow.sourcePeriod, '2026-10');
  assert.equal(carryRow.isCarryOver, true);
  assert.equal(carryRow.statusCategory, 'MATCHED');
  assert.equal(carryRow.remark, '10月发货11月收款一致-费用差异');
});

test('小红书：10 月创建的订单即使出现在订单导出里也一律过滤，不计入当月任何金额', () => {
  const rule = XIAOHONGSHU;
  const result = runReconciliationEngine({
    channel: 'XIAOHONGSHU',
    period: '2026-11',
    rule,
    orders: [
      {
        orderNo: 'P6',
        orderStatus: '已取消',
        orderCreatedAt: '2026-06-11 10:00:00',
        shippedAt: '',
        completedAt: '',
        rawData: {},
        paidAmount: 120,
      },
      {
        orderNo: 'P12',
        orderStatus: '待发货',
        orderCreatedAt: '2026-12-02 10:00:00',
        shippedAt: '',
        completedAt: '',
        rawData: {},
        paidAmount: 88,
      },
      {
        orderNo: 'P11',
        orderStatus: '已完成',
        orderCreatedAt: '2026-11-09 10:00:00',
        shippedAt: '2026-11-10 10:00:00',
        completedAt: '2026-11-18 10:00:00',
        rawData: {},
        paidAmount: 49.9,
      },
    ],
    funds: [],
    settlements: [],
    carryOverOrders: [],
  });

  assert.deepEqual(
    result.items.map((i) => i.orderNo),
    ['P11'],
    '6 月 / 12 月创建的订单必须被过滤'
  );
  assert.equal(result.summary.totalOrderAmount, 49.9);
  assert.equal(result.summary.closedAmount, 0);
  assert.equal(result.summary.unshippedAmount, 0);
});

test('小红书：订单号带空白 / 科学计数法也能匹配到平台佣金与买手佣金', () => {
  const rule = XIAOHONGSHU;
  const orderNo = 'P807854330568489561';

  const orders = [
    {
      orderNo,
      orderStatus: '已发货',
      orderCreatedAt: '2026-11-02 10:00:00',
      shippedAt: '2026-11-03 10:00:00',
      completedAt: '',
      rawData: {},
      paidAmount: 49.9,
    },
  ];
  const funds = [
    {
      orderNo: ` ${orderNo} `,
      fundType: '结算入账',
      description: `结算入账-${orderNo}`,
      normalizedCategory: '结算入账',
      incomeAmount: 34.92,
      expenseAmount: 0,
      netAmount: 34.92,
      bookedAt: '2026-11-05 10:00:00',
      rawData: {},
    },
  ];
  const settlements = parseSettlementRows(
    [{ 订单号: `${orderNo}\u00a0 `, 平台佣金: '-2.50', 买手佣金: '-12.48', 动账金额: '34.92' }],
    rule
  );

  const result = runReconciliationEngine({
    channel: 'XIAOHONGSHU',
    period: '2026-11',
    rule,
    orders,
    funds,
    settlements,
    carryOverOrders: [],
  });

  const item = result.items[0];
  assert.equal(item.matchedReceipt, 34.92, '收款应匹配上（订单号归一化）');
  assert.equal(item.platformFee, -2.5);
  assert.equal(item.influencerFee, -12.48);
  assert.equal(round2(item.feeDiff ?? 0), 0, `费用差异应为 0，实际 ${item.feeDiff}`);
  assert.equal(item.statusCategory, 'MATCHED');
});

test('订单号归一化：空白、全角空格、引号、科学计数法', () => {
  assert.equal(normalizeOrderNo(' p807854330568489561 '), 'P807854330568489561');
  assert.equal(normalizeOrderNo("'E20261121102104085206167"), 'E20261121102104085206167');
  assert.equal(normalizeOrderNo('E2026 1121 1021 0408 5206 167'), 'E20261121102104085206167');
  const sci = normalizeOrderNo('8.07854330568492E+17');
  assert.match(sci, /^\d+$/, '科学计数法必须展开成整数串');
  assert.ok(sci.startsWith('8078543305684'), `展开结果不合理：${sci}`);
  assert.equal(normalizeOrderNo(807854330568489600), '807854330568489600');
});

test('期间工具函数：上月推断与发货月份解析', () => {
  assert.equal(previousPeriod('2026-11'), '2026-10');
  assert.equal(previousPeriod('2026-01'), '2025-12');
  assert.equal(periodOfDate('2026-10-19 15:10:33'), '2026-10');
  assert.equal(periodOfDate('2026/10/30 11:33:20'), '2026-10');
  assert.equal(periodOfDate('10/30/2026 11:33:20'), '2026-10');
  assert.equal(periodOfDate(''), null);
});

test('小红书：未收款订单不挂佣金，非本账期结算的佣金不计入本月', () => {
  const rule = XIAOHONGSHU;
  const result = runReconciliationEngine({
    channel: 'XIAOHONGSHU',
    period: '2026-11',
    rule,
    orders: [
      {
        // 11 月发货未收款：12-08 才结算，本月不得挂佣金
        orderNo: 'P810983329538468941',
        orderStatus: '已完成',
        orderCreatedAt: '2026-11-23 18:55:29',
        shippedAt: '2026-11-24 10:00:00',
        completedAt: '2026-11-30 10:00:00',
        rawData: {},
        paidAmount: 189.9,
      },
      {
        orderNo: 'P809179012499307221',
        orderStatus: '已完成',
        orderCreatedAt: '2026-11-02 21:43:32',
        shippedAt: '2026-11-03 10:00:00',
        completedAt: '2026-11-16 10:00:00',
        rawData: {},
        paidAmount: 189.9,
      },
    ],
    funds: [
      {
        orderNo: 'P809179012499307221',
        fundType: '结算入账',
        description: '结算入账-P809179012499307221',
        normalizedCategory: '结算入账',
        incomeAmount: 180.4,
        expenseAmount: 0,
        netAmount: 180.4,
        bookedAt: '2026-11-16 21:43:29',
        rawData: {},
      },
    ],
    settlements: [
      { orderNo: 'P809179012499307221', platformFee: -9.5, influencerFee: 0, refundAmount: 0, settlementAmount: 180.4, settledAt: '2026-11-16 21:43:29', rawData: {} },
      // 12 月 8 日才结算 → 必须被过滤掉
      { orderNo: 'P810983329538468941', platformFee: -9.5, influencerFee: 0, refundAmount: 0, settlementAmount: 180.4, settledAt: '2026-12-08 12:13:04', rawData: {} },
    ],
    carryOverOrders: [],
  });

  const unpaid = result.items.find((i) => i.orderNo === 'P810983329538468941')!;
  assert.equal(unpaid.statusCategory, 'SHIPPED_UNPAID');
  assert.equal(unpaid.platformFee, 0, '未收款订单本月不确认佣金');
  assert.equal(unpaid.feeDiff, null);
  assert.equal(result.summary.totalPlatformFee, 9.5, '只算本账期结算的 9.50');
  // 毛收款 = 到账 180.40 + 平台佣金 9.50
  assert.equal(result.summary.totalMatchedReceipt, 180.4);
  assert.equal(result.summary.grossReceipt, 189.9);
});

test('无上月结转时，10 月创建订单的 11 月回款自动兜底为「上月发货本月收款」', () => {
  const rule = XIAOHONGSHU;
  const result = runReconciliationEngine({
    channel: 'XIAOHONGSHU',
    period: '2026-11',
    rule,
    orders: [
      {
        orderNo: 'P808828794210347941',
        orderStatus: '已完成',
        orderCreatedAt: '2026-10-29 20:26:34',
        shippedAt: '2026-10-30 10:00:00',
        completedAt: '2026-11-13 10:00:00',
        rawData: {},
        paidAmount: 169.9,
      },
      {
        // 10 月创建但本月没有任何回款 → 不参与本月
        orderNo: 'P600000000000000001',
        orderStatus: '已取消',
        orderCreatedAt: '2026-10-02 10:00:00',
        shippedAt: '',
        completedAt: '',
        rawData: {},
        paidAmount: 88,
      },
    ],
    funds: [
      {
        orderNo: 'P808828794210347941',
        fundType: '结算入账',
        description: '结算入账-P808828794210347941',
        normalizedCategory: '结算入账',
        incomeAmount: 144.41,
        expenseAmount: 0,
        netAmount: 144.41,
        bookedAt: '2026-11-13 13:15:04',
        rawData: {},
      },
    ],
    settlements: [],
    carryOverOrders: [],
  });

  assert.equal(result.summary.totalMatchedReceipt, 144.41, '跨月回款必须计入本月收款');
  assert.equal(result.items.length, 1, '无回款的 10 月单不进入本月明细');
  const row = result.items[0];
  assert.equal(row.isCarryOver, true);
  assert.equal(row.sourcePeriod, '2026-10');
  assert.ok(!row.remark.includes('11月发货收款一致'), `跨月单不应标成本月发货，实际：${row.remark}`);
});

test('快手：仅在资金/结算表出现的 10 月跨月回款兜底单须正确归属 10 月并还原毛实付款', () => {
  const result = runReconciliationEngine({
    channel: 'KUAISHOU',
    period: '2026-11',
    rule: KUAISHOU,
    orders: [],
    funds: [
      {
        orderNo: '2629101681898705',
        fundType: '货款结算',
        description: '快手小店交易结算-订单号：2629101681898705',
        normalizedCategory: '快手小店交易结算',
        incomeAmount: 29.13,
        expenseAmount: 0,
        netAmount: 29.13,
        bookedAt: '2026-11-05 01:25:54',
        rawData: {},
      },
    ],
    settlements: [
      {
        orderNo: '2629101681898705',
        platformFee: 2,
        influencerFee: 8.77,
        refundAmount: 0,
        settlementAmount: 29.13,
        settledAt: '2026-11-05 01:25:54',
        rawData: {
          '订单实付(元)': '39.90',
          订单创建时间: '2026-10-18 12:00:00',
        },
      },
    ],
    carryOverOrders: [],
  });

  assert.equal(result.items.length, 1);
  const item = result.items[0];
  assert.equal(item.sourcePeriod, '2026-10');
  assert.equal(item.orderAmount, 39.9);
  assert.equal(item.matchedReceipt, 29.13);
  assert.equal(item.feeDiff, 0);
  assert.equal(item.statusCategory, 'MATCHED');
  assert.equal(item.remark, '10月发货11月收款一致-费用差异');
});

test('小红书：只要在 11 月结算，无论 8 月/9 月/10 月下单均全部纳入本月结算与佣金核算', () => {
  const result = runReconciliationEngine({
    channel: 'XIAOHONGSHU',
    period: '2026-11',
    rule: XIAOHONGSHU,
    orders: [
      {
        orderNo: 'P_AUG_001',
        orderStatus: '已完成',
        orderCreatedAt: '2026-08-25 10:00:00',
        shippedAt: '2026-08-26 10:00:00',
        completedAt: '2026-09-02 10:00:00',
        paidAmount: 100,
        rawData: {},
      },
      {
        orderNo: 'P807854330568489561',
        orderStatus: '已完成',
        orderCreatedAt: '2026-10-18 13:45:30',
        shippedAt: '2026-10-19 15:10:33',
        completedAt: '2026-10-26 15:10:34',
        paidAmount: 49.9,
        rawData: {},
      },
    ],
    funds: [
      {
        orderNo: 'P_AUG_001',
        fundType: '结算入账',
        description: '结算入账-订单号P_AUG_001',
        normalizedCategory: '结算入账',
        incomeAmount: 90,
        expenseAmount: 0,
        netAmount: 90,
        bookedAt: '2026-11-01 08:00:00',
        rawData: {},
      },
      {
        orderNo: 'P807854330568489561',
        fundType: '结算入账',
        description: '结算入账-订单号P807854330568489561',
        normalizedCategory: '结算入账',
        incomeAmount: 34.92,
        expenseAmount: 0,
        netAmount: 34.92,
        bookedAt: '2026-11-02 17:43:00',
        rawData: {},
      },
    ],
    settlements: [
      {
        orderNo: 'P_AUG_001',
        platformFee: -5,
        influencerFee: -5,
        refundAmount: 0,
        settlementAmount: 90,
        settledAt: '2026-11-01 08:00:00',
        rawData: { 收入合计: '100.00', 下单时间: '2026-08-25 10:00:00' },
      },
      {
        orderNo: 'P807854330568489561',
        platformFee: -2.5,
        influencerFee: -12.48,
        refundAmount: 0,
        settlementAmount: 34.92,
        settledAt: '2026-11-02 17:42:59',
        rawData: { 收入合计: '49.90', 下单时间: '2026-10-18 13:45:30' },
      },
    ],
    carryOverOrders: [],
  });

  assert.equal(result.items.length, 2);
  const aug = result.items.find((i) => i.orderNo === 'P_AUG_001')!;
  const oct = result.items.find((i) => i.orderNo === 'P807854330568489561')!;
  assert.equal(aug.sourcePeriod, '2026-08');
  assert.equal(aug.statusCategory, 'MATCHED');
  assert.equal(aug.remark, '8月发货11月收款一致-费用差异');
  assert.equal(oct.sourcePeriod, '2026-10');
  assert.equal(oct.statusCategory, 'MATCHED');
  assert.equal(oct.remark, '10月发货11月收款一致-费用差异');
  assert.equal(result.summary.totalPlatformFee, 7.5);
  assert.equal(result.summary.totalInfluencerFee, 17.48);
  assert.equal(result.summary.grossReceipt, 149.9);
});
