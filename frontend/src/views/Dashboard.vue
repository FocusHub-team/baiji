<template>
  <div class="app-page" v-loading="loading">
    <!-- 顶部 4 张核心 KPI 卡片（带语义图标与点击钻取） -->
    <el-row :gutter="12">
      <el-col :span="6">
        <div class="kpi-card" @click="goInvoices({})">
          <div class="kpi-icon bg-blue">
            <el-icon :size="20" color="#409EFF"><Tickets /></el-icon>
          </div>
          <div class="kpi-body">
            <div class="kpi-top">
              <span class="kpi-label">已通过采购付款单</span>
              <span class="kpi-arrow">查看 →</span>
            </div>
            <div class="kpi-value num-font">{{ overview.stats.totalApproved }}</div>
            <div class="kpi-sub num-font">累计付款 ¥{{ formatMoney(overview.stats.totalPaymentAmount) }}</div>
          </div>
        </div>
      </el-col>
      <el-col :span="6">
        <div class="kpi-card" @click="goInvoices({ invoiceStatus: '已开票' })">
          <div class="kpi-icon bg-green">
            <el-icon :size="20" color="#67C23A"><CircleCheck /></el-icon>
          </div>
          <div class="kpi-body">
            <div class="kpi-top">
              <span class="kpi-label">已开票登记（回票率 {{ invoiceRate }}%）</span>
              <span class="kpi-arrow">明细 →</span>
            </div>
            <div class="kpi-value text-success num-font">{{ overview.stats.invoicedCount }}</div>
            <el-progress :percentage="invoiceRate" :show-text="false" :stroke-width="5" color="#67C23A" style="margin-top: 6px" />
          </div>
        </div>
      </el-col>
      <el-col :span="6">
        <div class="kpi-card" @click="goInvoices({ invoiceStatus: 'PENDING' })">
          <div class="kpi-icon bg-orange">
            <el-icon :size="20" color="#E6A23C"><Bell /></el-icon>
          </div>
          <div class="kpi-body">
            <div class="kpi-top">
              <span class="kpi-label">未回票待跟进</span>
              <span class="kpi-arrow">去处理 →</span>
            </div>
            <div class="kpi-value text-warning num-font">{{ overview.stats.pendingInvoiceCount }}</div>
            <div class="kpi-sub">
              定时催票：{{ overview.scheduler.running ? `每周五 (${overview.scheduler.cronExpression})` : '未开启' }}
            </div>
          </div>
        </div>
      </el-col>
      <el-col :span="6">
        <div class="kpi-card" @click="goInvoices({ sellerMatchStatus: 'MISMATCH' })">
          <div class="kpi-icon bg-red">
            <el-icon :size="20" color="#F56C6C"><Warning /></el-icon>
          </div>
          <div class="kpi-body">
            <div class="kpi-top">
              <span class="kpi-label">户名 / 销售方核对异常</span>
              <span class="kpi-arrow">去复核 →</span>
            </div>
            <div class="kpi-value text-danger num-font">{{ overview.stats.mismatchCount }}</div>
            <div class="kpi-sub num-font">累计进项税额 ¥{{ formatMoney(overview.stats.totalTaxAmount) }}</div>
          </div>
        </div>
      </el-col>
    </el-row>

    <!-- SOP 三步日常工作流引导栏 -->
    <div class="ry-card workflow-bar">
      <div class="workflow-step">
        <div class="step-head">
          <span class="step-num">1</span>
          <span class="step-title">同步审批与自动回填</span>
        </div>
        <div class="step-desc">拉取飞书已通过付款单，识别评论/附件发票，户名一致自动回填多维表格</div>
        <div class="step-btns">
          <el-button type="primary" size="small" icon="Refresh" :loading="runningSync" @click="triggerSync('SYNC_AND_WRITEBACK')">
            同步并自动回填
          </el-button>
          <el-button size="small" plain :loading="runningSync" @click="triggerSync('SYNC_ONLY')">
            仅同步本地
          </el-button>
        </div>
      </div>

      <div class="workflow-divider"></div>

      <div class="workflow-step">
        <div class="step-head">
          <span class="step-num">2</span>
          <span class="step-title">核对异常与导出台账</span>
        </div>
        <div class="step-desc">核对户名不一致记录、手工补录扫描件或按 SOP 原样导出 Excel</div>
        <div class="step-btns">
          <el-button type="primary" plain size="small" icon="Document" @click="goInvoices({ invoiceStatus: 'PENDING' })">
            进入登记表
          </el-button>
          <el-button type="success" plain size="small" icon="Download" :loading="exporting" @click="handleQuickExport">
            导出 SOP Excel
          </el-button>
        </div>
      </div>

      <div class="workflow-divider"></div>

      <div class="workflow-step">
        <div class="step-head">
          <span class="step-num">3</span>
          <span class="step-title">未回票合并催办</span>
        </div>
        <div class="step-desc">按发起人合并为 1 条飞书汇总卡片催票，评论区传票后自动停催</div>
        <div class="step-btns">
          <el-button type="warning" plain size="small" icon="Bell" @click="router.push('/followup')">
            跟进清单 ({{ overview.stats.pendingInvoiceCount }})
          </el-button>
          <el-button type="warning" size="small" :loading="runningSync" @click="triggerSync('ALL')">
            全流程（含催票）
          </el-button>
        </div>
      </div>
    </div>

    <!-- 中部：按发起人未回票统计 + 近期催票记录（左右强制等高，轻量列表风格） -->
    <el-row :gutter="12" class="equal-row">
      <el-col :span="12" class="equal-col">
        <div class="ry-card equal-card">
          <div class="card-header">
            <div class="card-title-wrap">
              <span class="card-title">未回票待跟进</span>
              <span class="card-subtitle">按流程发起人汇总</span>
            </div>
            <el-button type="primary" link size="small" @click="router.push('/followup')">进入催票跟进 →</el-button>
          </div>

          <div v-if="overview.pendingByInitiator.length" class="clean-list">
            <div v-for="row in overview.pendingByInitiator" :key="row.initiatorName" class="initiator-item">
              <div class="initiator-left">
                <div class="initiator-avatar">{{ (row.initiatorName || '未').slice(0, 1) }}</div>
                <div class="initiator-meta">
                  <div class="initiator-name">{{ row.initiatorName }}</div>
                  <div class="initiator-sub">
                    待回票 <strong class="text-warning">{{ row.count }}</strong> 笔
                  </div>
                </div>
              </div>
              <div class="initiator-right">
                <div class="initiator-amount num-font">¥{{ formatMoney(row.amount) }}</div>
                <div class="initiator-ops">
                  <el-button
                    type="primary"
                    link
                    size="small"
                    @click="goInvoices({ invoiceStatus: 'PENDING', initiatorName: row.initiatorName })"
                  >
                    查明细
                  </el-button>
                  <el-divider direction="vertical" />
                  <el-button type="warning" link size="small" @click="router.push('/followup')">去催票</el-button>
                </div>
              </div>
            </div>
          </div>
          <div v-else class="empty-center">
            <el-empty :image-size="44" description="当前全部已回票，暂无待跟进流程" />
          </div>
        </div>
      </el-col>

      <el-col :span="12" class="equal-col">
        <div class="ry-card equal-card">
          <div class="card-header">
            <div class="card-title-wrap">
              <span class="card-title">近期催票记录</span>
              <span class="card-subtitle">最近 8 条飞书推送</span>
            </div>
            <el-button type="primary" link size="small" @click="router.push('/followup')">查看全部 →</el-button>
          </div>

          <div v-if="overview.recentReminders.length" class="clean-list">
            <div v-for="row in overview.recentReminders.slice(0, 5)" :key="row.id" class="reminder-item">
              <div class="reminder-left">
                <el-tag size="small" :type="row.status === 'SUCCESS' ? 'success' : 'danger'" effect="light">
                  {{ row.status === 'SUCCESS' ? '已发' : '失败' }}
                </el-tag>
                <span class="reminder-code num-font">{{ row.applyCode }}</span>
                <span class="reminder-user">{{ row.initiatorName }}</span>
              </div>
              <div class="reminder-right">
                <el-tag size="small" :type="row.channel === 'FEISHU' ? 'primary' : 'info'" effect="plain">
                  {{ row.channel === 'FEISHU' ? '飞书' : '本地' }}
                </el-tag>
                <span class="reminder-time num-font">{{ formatDateTime(row.sentAt).slice(5, 16) }}</span>
              </div>
            </div>
          </div>
          <div v-else class="empty-center">
            <el-empty :image-size="44" description="暂无催票记录，每周五 09:30 自动检查发送" />
          </div>
        </div>
      </el-col>
    </el-row>

    <!-- 底部：近期同步执行日志 -->
    <div class="ry-card">
      <div class="card-header">
        <span class="card-title">近期同步与自动登记日志</span>
        <el-button size="small" link type="primary" @click="router.push('/sync-tasks')">查看全部日志 →</el-button>
      </div>
      <el-table :data="overview.recentSyncLogs" border stripe size="small" empty-text="暂无同步执行记录">
        <el-table-column label="触发方式" width="95" align="center">
          <template #default="{ row }">
            <el-tag size="small" :type="row.triggerType === 'CRON' ? 'warning' : 'info'">
              {{ row.triggerType === 'CRON' ? '周五定时' : '手动触发' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="模式" width="130" align="center">
          <template #default="{ row }">
            <el-tag size="small" effect="plain">
              {{ scopeLabel(row.taskScope) }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="82" align="center">
          <template #default="{ row }">
            <el-tag size="small" :type="row.status === 'SUCCESS' ? 'success' : row.status === 'FAILED' ? 'danger' : 'warning'">
              {{ row.status }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="summary" label="执行摘要" min-width="280" show-overflow-tooltip />
        <el-table-column label="开始时间" width="160">
          <template #default="{ row }">{{ formatDateTime(row.startedAt) }}</template>
        </el-table-column>
      </el-table>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { dashboardApi, recordsApi, syncApi } from '@/api';

const router = useRouter();
const loading = ref(false);
const runningSync = ref(false);
const exporting = ref(false);

const overview = ref<any>({
  stats: {
    totalApproved: 0,
    invoicedCount: 0,
    pendingInvoiceCount: 0,
    mismatchCount: 0,
    totalPaymentAmount: 0,
    totalInvoicedAmount: 0,
    totalTaxAmount: 0,
  },
  scheduler: { running: false, cronExpression: '' },
  pendingByInitiator: [],
  recentReminders: [],
  recentSyncLogs: [],
});

const invoiceRate = computed(() => {
  const total = Number(overview.value.stats.totalApproved || 0);
  const inv = Number(overview.value.stats.invoicedCount || 0);
  if (!total) return 0;
  return Number(((inv / total) * 100).toFixed(1));
});

function scopeLabel(scope: string) {
  const map: Record<string, string> = {
    ALL: '全流程(含催票)',
    SYNC_AND_WRITEBACK: '同步并自动回填',
    SYNC_ONLY: '仅同步本地',
    REMIND_ONLY: '仅催票',
  };
  return map[scope] || scope;
}

function formatMoney(v: any) {
  const n = Number(v || 0);
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatDateTime(v: string) {
  if (!v) return '-';
  return new Date(v).toLocaleString('zh-CN', { hour12: false });
}

function goInvoices(query: Record<string, string>) {
  router.push({ path: '/invoices', query });
}

async function fetchOverview() {
  loading.value = true;
  try {
    const res: any = await dashboardApi.overview();
    overview.value = res.data;
  } finally {
    loading.value = false;
  }
}

function formatCronHuman(expr: string, running: boolean) {
  if (!running) return '当前未开启自动定时催票';
  if (expr === '30 9 * * 5') return '每周五 09:30（Cron: 30 9 * * 5）';
  return `定时表达式 ${expr || '30 9 * * 5'}`;
}

async function triggerSync(scope: 'ALL' | 'SYNC_ONLY' | 'SYNC_AND_WRITEBACK') {
  if (scope === 'ALL') {
    const scheduleDesc = formatCronHuman(overview.value.scheduler?.cronExpression, Boolean(overview.value.scheduler?.running));
    try {
      await ElMessageBox.confirm(
        `本次操作会先同步并识别发票，然后立即向所有未回票（且满 7 天间隔）的流程发起人发送飞书催票卡片。\n\n系统自动催票时间点：${scheduleDesc}\n\n确认现在立即手动执行全流程吗？`,
        '确认执行 SOP 全流程（含发送催票）',
        { type: 'warning', confirmButtonText: '确认执行并催票', cancelButtonText: '取消' }
      );
    } catch {
      return;
    }
  }
  runningSync.value = true;
  try {
    const res: any = await syncApi.run(scope);
    ElMessage.success(res.message || '同步完成');
    await fetchOverview();
  } finally {
    runningSync.value = false;
  }
}

async function handleQuickExport() {
  exporting.value = true;
  try {
    const resp: any = await recordsApi.exportExcel({ applyStatus: '已通过' });
    const blob = new Blob([resp.data], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `采购进项发票登记表_${new Date().toISOString().slice(0, 10)}.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
  } finally {
    exporting.value = false;
  }
}

onMounted(fetchOverview);
</script>

<style scoped>
.kpi-card {
  background: #ffffff;
  border: 1px solid #e6e9f0;
  border-radius: 6px;
  padding: 16px 18px;
  display: flex;
  align-items: flex-start;
  gap: 14px;
  cursor: pointer;
  transition: border-color 0.15s, background-color 0.15s;
}

.kpi-card:hover {
  border-color: #409eff;
  background-color: #fafcff;
}

.kpi-icon {
  width: 42px;
  height: 42px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 2px;
}

.bg-blue {
  background: #ecf5ff;
}

.bg-green {
  background: #f0f9eb;
}

.bg-orange {
  background: #fdf6ec;
}

.bg-red {
  background: #fef0f0;
}

.kpi-body {
  flex: 1;
  min-width: 0;
}

.kpi-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
}

.kpi-label {
  font-size: 12.5px;
  color: #606266;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.kpi-arrow {
  font-size: 12px;
  color: #409eff;
  flex-shrink: 0;
}

.kpi-value {
  font-size: 26px;
  font-weight: 600;
  color: #303133;
  line-height: 1.25;
  margin: 6px 0 4px;
}

.kpi-sub {
  font-size: 12px;
  color: #909399;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.workflow-bar {
  display: flex;
  align-items: stretch;
  justify-content: space-between;
  gap: 18px;
  padding: 14px 18px;
}

.workflow-step {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.workflow-divider {
  width: 1px;
  background: #ebeef5;
  flex-shrink: 0;
}

.step-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.step-num {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: #409eff;
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.step-title {
  font-size: 13.5px;
  font-weight: 600;
  color: #303133;
}

.step-desc {
  font-size: 12px;
  color: #909399;
  line-height: 1.45;
  margin-bottom: 4px;
}

.step-btns {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.text-success {
  color: #67c23a;
}

.text-warning {
  color: #e6a23c;
}

.text-danger {
  color: #f56c6c;
}

.card-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid #f0f2f5;
}

.card-title-wrap {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.card-title {
  font-size: 14px;
  font-weight: 600;
  color: #303133;
}

.card-subtitle {
  font-size: 12px;
  color: #909399;
}

.equal-row {
  display: flex;
  align-items: stretch;
}

.equal-col {
  display: flex;
}

.equal-card {
  width: 100%;
  display: flex;
  flex-direction: column;
  min-height: 196px;
}

.clean-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.initiator-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  background: #f8fafc;
  border: 1px solid #ebeef5;
  border-radius: 6px;
  transition: border-color 0.15s;
}

.initiator-item:hover {
  border-color: #c6e2ff;
  background: #f4f9ff;
}

.initiator-left {
  display: flex;
  align-items: center;
  gap: 10px;
}

.initiator-avatar {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  background: #ecf5ff;
  color: #409eff;
  font-size: 14px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: center;
}

.initiator-name {
  font-size: 13.5px;
  font-weight: 600;
  color: #303133;
}

.initiator-sub {
  font-size: 12px;
  color: #909399;
  margin-top: 2px;
}

.initiator-right {
  display: flex;
  align-items: center;
  gap: 16px;
}

.initiator-amount {
  font-size: 15px;
  font-weight: 600;
  color: #303133;
}

.initiator-ops {
  display: flex;
  align-items: center;
}

.reminder-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  border-radius: 4px;
  background: #fafafa;
  border: 1px solid #f0f2f5;
  font-size: 12.5px;
}

.reminder-left,
.reminder-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.reminder-code {
  font-weight: 500;
  color: #303133;
}

.reminder-user {
  color: #606266;
}

.reminder-time {
  color: #909399;
  font-size: 12px;
}

.empty-center {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
}

.empty-center :deep(.el-empty) {
  padding: 12px 0;
}
</style>
