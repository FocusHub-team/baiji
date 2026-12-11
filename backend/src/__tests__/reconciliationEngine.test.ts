import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CHANNEL_RULES } from '../config/defaultRules';
import { buildSampleDataset } from '../services/sampleGenerator';
import { parseFundRows, parseOrderRows, parseSettlementRows } from '../services/fileParser';
import { runReconciliationEngine } from '../services/reconciliationEngine';

test('有赞平台 SOP 勾稽：收款一致、差异、订单关闭、发货未收款、未发货、规则⑤清理', () => {
  const rule = DEFAULT_CHANNEL_RULES.YOUZAN;
  const sample = buildSampleDataset('YOUZAN', '2026-10');
  const orders = parseOrderRows(sample.orderRows, rule);
  const funds = parseFundRows(sample.fundRows, rule);

  const res = runReconciliationEngine({
    channel: 'YOUZAN',
    period: '2026-10',
    rule,
    orders,
    funds,
    settlements: [],
    carryOverOrders: sample.prevCarryOver,
  });

  const byOrder = new Map(res.items.map((i) => [i.orderNo, i]));

  // 上月遗留 E202609280001 本月回款 -> 闭环一致
  assert.equal(byOrder.get('E202609280001')?.statusCategory, 'MATCHED');
  assert.equal(byOrder.get('E202609280001')?.remark, '10月收款一致');
  assert.ok(res.resolvedCarryOverOrderNos.includes('E202609280001'));

  // 上月遗留 E202609290002 本月仍 #N/A -> 按有赞规则⑤标记 REMOVED
  assert.equal(byOrder.get('E202609290002')?.statusCategory, 'REMOVED');
  assert.ok(res.removedCarryOverOrderNos.includes('E202609290002'));

  // 当月收款一致
  assert.equal(byOrder.get('E202610050001')?.statusCategory, 'MATCHED');
  // 当月收款不一致（260 - 240 = 20）
  assert.equal(byOrder.get('E202610120003')?.statusCategory, 'MISMATCH');
  assert.equal(byOrder.get('E202610120003')?.feeDiff, 20);
  // 交易关闭
  assert.equal(byOrder.get('E202610180004')?.statusCategory, 'CLOSED');
  // 当月已发货未收款
  assert.equal(byOrder.get('E202610290005')?.statusCategory, 'SHIPPED_UNPAID');
  // 当月未发货（次月发货）
  assert.equal(byOrder.get('E202610310006')?.statusCategory, 'UNSHIPPED');
});

test('快手 SOP 勾稽：资金前缀过滤 + 结算单技术服务费/达人佣金/退款扣除后净差异', () => {
  const rule = DEFAULT_CHANNEL_RULES.KUAISHOU;
  const sample = buildSampleDataset('KUAISHOU', '2026-10');
  const orders = parseOrderRows(sample.orderRows, rule);
  const funds = parseFundRows(sample.fundRows, rule);
  const settlements = parseSettlementRows(sample.settlementRows, rule);

  const res = runReconciliationEngine({
    channel: 'KUAISHOU',
    period: '2026-10',
    rule,
    orders,
    funds,
    settlements,
    carryOverOrders: sample.prevCarryOver,
  });

  const byOrder = new Map(res.items.map((i) => [i.orderNo, i]));

  // 上月遗留 KS202609270001: 300 - 264 - 15 - 21 - 0 = 0
  assert.equal(byOrder.get('KS202609270001')?.statusCategory, 'MATCHED');
  assert.equal(byOrder.get('KS202609270001')?.remark, '9月发货10月收款一致-费用差异');

  // 本月 KS202610040001: 500 - 440 - 25 - 35 = 0
  assert.equal(byOrder.get('KS202610040001')?.statusCategory, 'MATCHED');
  assert.equal(byOrder.get('KS202610040001')?.remark, '10月发货收款一致-费用差异');

  // 本月 KS202610100002: 400 - 310 - 20 - 28 - 30 = 12 -> 差异
  assert.equal(byOrder.get('KS202610100002')?.statusCategory, 'MISMATCH');
  assert.equal(byOrder.get('KS202610100002')?.feeDiff, 12);

  // 已关闭 / 已发货未收款 / 未发货
  assert.equal(byOrder.get('KS202610150003')?.statusCategory, 'CLOSED');
  assert.equal(byOrder.get('KS202610280004')?.statusCategory, 'SHIPPED_UNPAID');
  assert.equal(byOrder.get('KS202610310005')?.statusCategory, 'UNSHIPPED');
});

test('小红书 SOP 勾稽：金额清洗 + 平台佣金/买手佣金费用差异公式', () => {
  const rule = DEFAULT_CHANNEL_RULES.XIAOHONGSHU;
  const sample = buildSampleDataset('XIAOHONGSHU', '2026-10');
  const orders = parseOrderRows(sample.orderRows, rule);
  const funds = parseFundRows(sample.fundRows, rule);
  const settlements = parseSettlementRows(sample.settlementRows, rule);

  const res = runReconciliationEngine({
    channel: 'XIAOHONGSHU',
    period: '2026-10',
    rule,
    orders,
    funds,
    settlements,
    carryOverOrders: sample.prevCarryOver,
  });

  const byOrder = new Map(res.items.map((i) => [i.orderNo, i]));

  // P202609290001: 360 - 306 = 54; 54 + (-18) + (-36) = 0
  assert.equal(byOrder.get('P202609290001')?.statusCategory, 'MATCHED');
  assert.equal(byOrder.get('P202609290001')?.remark, '9月发货10月收款一致-费用差异');

  // P202610060001: 420 - 357 = 63; 63 + (-21) + (-42) = 0
  assert.equal(byOrder.get('P202610060001')?.statusCategory, 'MATCHED');

  // P202610140002: 280 - 230 = 50; 50 + (-14) + (-28) = 8 -> 差异
  assert.equal(byOrder.get('P202610140002')?.statusCategory, 'MISMATCH');
  assert.equal(byOrder.get('P202610140002')?.feeDiff, 8);
});
