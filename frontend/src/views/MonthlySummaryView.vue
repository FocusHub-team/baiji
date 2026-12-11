<template>
  <div class="app-container">
    <div class="ruoyi-search-form">
      <el-form :inline="true">
        <el-form-item label="选择核算账期">
          <el-select
            v-model="selectedBatchId"
            placeholder="请选择已勾稽的账期"
            style="width: 260px"
            @change="loadSummary"
          >
            <el-option v-for="b in batches" :key="b.id" :label="b.title" :value="b.id" />
          </el-select>
        </el-form-item>
        <el-form-item>
          <el-button type="primary" :icon="Refresh" @click="loadSummary">刷新汇总</el-button>
          <el-button
            type="success"
            plain
            :icon="Download"
            :disabled="!summary"
            @click="exportExcel"
          >
            导出 SOP 标准多 Sheet Excel
          </el-button>
        </el-form-item>
      </el-form>
    </div>

    <el-empty v-if="!summary" description="当前账期尚未生成月度汇总，请先完成账单导入并执行三单勾稽" />

    <template v-else>
      <!-- 期初余额在线调账条（与导出 Excel A2/C35 自动同步） -->
      <div class="ruoyi-card" style="padding: 12px 20px">
        <el-form :inline="true" size="small" style="margin-bottom: -14px">
          <el-form-item label="期初应收账款余额(元)">
            <el-input-number
              v-model="adjustForm.openingReceivable"
              :precision="2"
              :controls="false"
              placeholder="默认结转上月"
              style="width: 150px"
            />
          </el-form-item>
          <el-form-item label="资金账户期初余额(元)">
            <el-input-number
              v-model="adjustForm.openingCashBalance"
              :precision="2"
              :controls="false"
              placeholder="默认由资金首行反推"
              style="width: 160px"
            />
          </el-form-item>
          <el-form-item>
            <el-button
              type="primary"
              plain
              :loading="savingAdjust"
              :disabled="batchInfo.status === 'ARCHIVED'"
              @click="saveAdjust"
            >
              保存期初调账
            </el-button>
            <el-button
              type="warning"
              plain
              :loading="importingCarry"
              :disabled="batchInfo.status === 'ARCHIVED'"
              @click="pickCarryOverFile"
            >
              导入上月结转底表
            </el-button>
            <input
              ref="carryFileRef"
              type="file"
              accept=".xlsx,.xls"
              style="display: none"
              @change="onCarryFileChange"
            />
            <el-tag size="small" type="info" style="margin-left: 8px">
              期初来源：{{ openingSourceLabel }}
            </el-tag>
            <el-tag v-if="batchInfo.status === 'ARCHIVED'" size="small" type="info" style="margin-left: 8px">
              已归档锁定
            </el-tag>
          </el-form-item>
        </el-form>
      </div>

      <!-- 1. SOP 汇总表核心板块（收入 / 收款 / 费用支出） -->
      <div class="ruoyi-card">
        <div class="section-title">
          月度核算汇总表（{{ CHANNEL_MAP[batchInfo.channel as ChannelCode] }} · {{ batchInfo.period }}）
        </div>
        <el-table :data="summaryPlateRows" border stripe style="width: 100%">
          <el-table-column prop="section" label="核算板块" width="150" align="center" />
          <el-table-column prop="item" label="核算科目/项目" min-width="220" />
          <el-table-column label="汇总金额(元)" width="160" align="right">
            <template #default="{ row }">
              <span class="num-font" :class="row.highlightClass">¥{{ fmt(row.amount) }}</span>
            </template>
          </el-table-column>
          <el-table-column prop="source" label="SOP 数据口径说明" min-width="280" />
        </el-table>
      </div>

      <!-- 2. 发货v收款 透视汇总表 -->
      <div class="ruoyi-card">
        <div class="section-title">【发货v收款】透视汇总表</div>
        <el-table :data="summary.reconPivotJson || []" border stripe show-summary style="width: 100%">
          <el-table-column label="状态备注" min-width="220">
            <template #default="{ row }">
              {{ row.subKey ? `${row.key}（上月：${row.subKey}）` : row.key }}
            </template>
          </el-table-column>
          <el-table-column prop="count" label="订单笔数" width="100" align="center" />
          <el-table-column prop="orderAmount" label="实付/应收汇总(元)" width="150" align="right">
            <template #default="{ row }">{{ fmt(row.orderAmount) }}</template>
          </el-table-column>
          <el-table-column prop="matchedReceipt" label="匹配收款汇总(元)" width="150" align="right">
            <template #default="{ row }">{{ fmt(row.matchedReceipt) }}</template>
          </el-table-column>
          <el-table-column
            prop="platformFee"
            :label="batchInfo.channel === 'XIAOHONGSHU' ? '平台佣金(元)' : '技术服务费(元)'"
            width="140"
            align="right"
          >
            <template #default="{ row }">{{ fmt(row.platformFee) }}</template>
          </el-table-column>
          <el-table-column
            prop="influencerFee"
            :label="batchInfo.channel === 'XIAOHONGSHU' ? '买手佣金(元)' : '达人佣金(元)'"
            width="140"
            align="right"
          >
            <template #default="{ row }">{{ fmt(row.influencerFee) }}</template>
          </el-table-column>
          <el-table-column prop="refundAmount" label="退款汇总(元)" width="125" align="right">
            <template #default="{ row }">{{ fmt(row.refundAmount) }}</template>
          </el-table-column>
          <el-table-column prop="diffAmount" label="净差异(元)" width="120" align="right">
            <template #default="{ row }">
              <span :class="Number(row.diffAmount) !== 0 ? 'text-danger' : 'text-success'">
                {{ fmt(row.diffAmount) }}
              </span>
            </template>
          </el-table-column>
        </el-table>
      </div>

      <!-- 3. 资金明细 透视汇总表 -->
      <div class="ruoyi-card">
        <div class="section-title">【资金明细】分类透视汇总表</div>
        <el-table :data="summary.fundPivotJson || []" border stripe show-summary style="width: 100%">
          <el-table-column prop="category" label="资金类型/归类备注" min-width="220" />
          <el-table-column prop="count" label="流水笔数" width="110" align="center" />
          <el-table-column prop="incomeAmount" label="收入汇总(元)" width="160" align="right">
            <template #default="{ row }">{{ fmt(row.incomeAmount) }}</template>
          </el-table-column>
          <el-table-column prop="expenseAmount" label="支出汇总(元)" width="160" align="right">
            <template #default="{ row }">{{ fmt(row.expenseAmount) }}</template>
          </el-table-column>
          <el-table-column prop="netAmount" label="净发生额(元)" width="160" align="right">
            <template #default="{ row }">{{ fmt(row.netAmount) }}</template>
          </el-table-column>
        </el-table>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { ElMessage } from 'element-plus';
import { Download, Refresh } from '@element-plus/icons-vue';
import {
  adjustMonthlySummary,
  getMonthlySummary,
  getSummaryExportUrl,
  importCarryOverWorkbook,
  listBatches,
} from '@/api/reconciliation';
import { CHANNEL_MAP, type AccountingBatch, type ChannelCode, type MonthlySummary } from '@/types';

const route = useRoute();
const batches = ref<AccountingBatch[]>([]);
const selectedBatchId = ref('');
const batchInfo = ref<any>({});
const summary = ref<MonthlySummary | null>(null);
const savingAdjust = ref(false);
const importingCarry = ref(false);
const carryFileRef = ref<HTMLInputElement | null>(null);
const adjustForm = reactive<{ openingReceivable: number | undefined; openingCashBalance: number | undefined }>({
  openingReceivable: undefined,
  openingCashBalance: undefined,
});

function fmt(val: number | string | undefined) {
  return Number(val || 0).toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

const summaryPlateRows = computed(() => {
  if (!summary.value) return [];
  const s = summary.value;
  const isXhs = batchInfo.value.channel === 'XIAOHONGSHU';
  const isKs = batchInfo.value.channel === 'KUAISHOU';
  const isYz = batchInfo.value.channel === 'YOUZAN';
  const fundOrderIncome = (s.fundPivotJson || []).find((f) => f.category === '订单入账')?.incomeAmount ?? 0;

  return [
    {
      section: '收入板块',
      item: '确认收入（收款一致订单实付/应收汇总）',
      amount: s.confirmedRevenue,
      highlightClass: 'text-success',
      source: '对应 SOP 汇总表：备注为收款一致/费用差异为0的实付汇总',
    },
    {
      section: '收入板块',
      item: '本月已发货未收款',
      amount: s.shippedUnpaidAmount,
      highlightClass: 'text-warning',
      source: '已写入跨月遗留池，下月自动带入核销',
    },
    {
      section: '收入板块',
      item: '本月未发货',
      amount: s.unshippedAmount,
      highlightClass: '',
      source: '发货时间在次月/非核算月，下月继续追踪',
    },
    {
      section: '收入板块',
      item: '本月订单关闭',
      amount: s.closedAmount,
      highlightClass: 'text-muted',
      source: '订单状态为交易关闭/已关闭',
    },
    ...(isYz
      ? [
          {
            section: '收款板块',
            item: '资金明细 - 订单入账总收入',
            amount: fundOrderIncome,
            highlightClass: 'text-success',
            source: '来自【资金明细】透视汇总（含上月遗留本月入账，对应 SOP 六-2）',
          },
        ]
      : []),
    {
      section: '收款板块',
      item: isYz ? '收款合计（订单入账货款）' : '收款合计（毛额：净入账 + 平台费 + 佣金）',
      amount: (s as any).grossReceipt ?? s.totalMatchedReceipt,
      highlightClass: 'text-success',
      source: isYz
        ? '资金明细「订单入账」收入合计，与人工版 105,634.73 口径一致'
        : '人工财务口径：结算实际入账 + 技术服务费/平台佣金 + 达人/买手佣金，费用在支出侧分项列示',
    },
    {
      section: '收款板块',
      item: '匹配到账收款总额（本账期订单）',
      amount: s.totalMatchedReceipt,
      highlightClass: '',
      source: '按订单号关联资金明细入账汇总（净额）',
    },
    {
      section: '费用支出板块',
      item: isXhs ? '平台佣金' : isKs ? '技术服务费(元)' : '平台费用支出合计（手续费/服务费/小额打款等）',
      amount: s.totalPlatformFee,
      highlightClass: '',
      source: isYz ? '来自【资金明细】透视汇总（不含提现与退款，对应 SOP 六-2）' : '来自发货v收款透视汇总',
    },
    ...(isYz
      ? []
      : [
          {
            section: '费用支出板块',
            item: isXhs ? '买手佣金' : '达人佣金(元)',
            amount: s.totalInfluencerFee,
            highlightClass: '',
            source: '来自发货v收款透视汇总',
          },
        ]),
    {
      section: '费用支出板块',
      item: '订单退款汇总',
      amount: s.totalRefundAmount,
      highlightClass: '',
      source: isYz ? '来自【资金明细】透视汇总（类型：退款）' : '来自结算明细关联退款',
    },
    {
      section: '费用支出板块',
      item: '费用支出合计（含佣金与退货包运费）',
      amount: (s as any).totalExpense ?? 0,
      highlightClass: '',
      source: '平台费 + 达人/买手佣金 + 退款 + 退货包运费等服务扣款，与汇总表「支出合计」一致',
    },
    {
      section: '期末结余',
      item: '调整后期末应收账款余额',
      amount: (s as any).adjustedReceivable ?? s.shippedUnpaidAmount,
      highlightClass: 'text-warning',
      source: '当月发货未收款 + 上月未发货本月发货未收款（SOP 汇总表 C39）',
    },
    {
      section: '期末结余',
      item: '资金账户期末余额（期内变动）',
      amount: (s as any).closingCashBalance ?? 0,
      highlightClass: 'text-success',
      source: '期初资金 + 收款毛额 - 费用支出合计（SOP 汇总表 C36）',
    },
    {
      section: '异常核对',
      item: '未平差异净额',
      amount: s.totalDiffAmount,
      highlightClass: Number(s.totalDiffAmount) !== 0 ? 'text-danger' : 'text-success',
      source: '收款不一致订单净差异，需人工复核',
    },
  ];
});

const openingSourceLabel = computed(() => {
  const map: Record<string, string> = {
    MANUAL: '人工填写',
    PREV_SUMMARY: '上月汇总继承',
    CARRY_IMPORT: '上月结转底表导入',
    NONE: '未设置（无上月数据）',
  };
  const key = String((summary.value as any)?.openingSource || 'NONE');
  return map[key] || key;
});

async function loadBatches() {
  const res = await listBatches();
  batches.value = res.data || [];
  if (route.query.batchId) {
    selectedBatchId.value = String(route.query.batchId);
  } else if (batches.value.length > 0) {
    selectedBatchId.value = batches.value[0].id;
  }
}

async function loadSummary() {
  if (!selectedBatchId.value) return;
  const res = await getMonthlySummary(selectedBatchId.value);
  batchInfo.value = res.data.batch || {};
  summary.value = res.data.summary || null;
  adjustForm.openingReceivable =
    res.data.summary?.openingReceivable !== null && res.data.summary?.openingReceivable !== undefined
      ? Number(res.data.summary.openingReceivable)
      : undefined;
  adjustForm.openingCashBalance =
    res.data.summary?.openingCashBalance !== null && res.data.summary?.openingCashBalance !== undefined
      ? Number(res.data.summary.openingCashBalance)
      : undefined;
}

async function saveAdjust() {
  if (!selectedBatchId.value) return;
  savingAdjust.value = true;
  try {
    const res = await adjustMonthlySummary(selectedBatchId.value, {
      openingReceivable: adjustForm.openingReceivable ?? null,
      openingCashBalance: adjustForm.openingCashBalance ?? null,
    });
    ElMessage.success(res.message);
    await loadSummary();
  } finally {
    savingAdjust.value = false;
  }
}

function exportExcel() {
  if (!selectedBatchId.value) return;
  window.open(getSummaryExportUrl(selectedBatchId.value), '_blank');
}

function pickCarryOverFile() {
  carryFileRef.value?.click();
}

async function onCarryFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || !selectedBatchId.value) return;
  importingCarry.value = true;
  try {
    const res = await importCarryOverWorkbook(selectedBatchId.value, file);
    ElMessage.success(res.message);
    await loadSummary();
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.message || err?.message || '导入失败');
  } finally {
    importingCarry.value = false;
  }
}

onMounted(async () => {
  await loadBatches();
  await loadSummary();
});
</script>
