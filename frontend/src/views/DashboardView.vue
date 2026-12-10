<template>
  <div class="app-container">
    <!-- 顶部紧凑工具条 -->
    <div class="ruoyi-search-form">
      <el-form :inline="true" size="default">
        <el-form-item label="核算月份">
          <el-select
            v-model="selectedPeriod"
            placeholder="全部月份"
            clearable
            style="width: 150px"
            @change="loadData"
          >
            <el-option v-for="p in periods" :key="p" :label="p" :value="p" />
          </el-select>
        </el-form-item>
        <el-form-item>
          <el-button type="primary" :icon="Search" @click="loadData">查询</el-button>
          <el-button :icon="Refresh" @click="resetFilter">重置</el-button>
        </el-form-item>
        <el-form-item style="float: right; margin-right: 0">
          <el-button type="primary" :icon="Connection" @click="router.push('/auto-fetch')">
            一键自动抓数
          </el-button>
          <el-button plain :icon="Plus" @click="openCreateDialog">新建账期</el-button>
        </el-form-item>
      </el-form>
    </div>

    <!-- 关键核算指标栏 -->
    <el-row :gutter="12" class="kpi-row">
      <el-col :xs="12" :sm="8" :md="4">
        <div class="kpi-card accent-blue">
          <div class="kpi-label">确认收入（收款一致）</div>
          <div class="kpi-value num-font">¥{{ fmt(kpi.confirmedRevenue) }}</div>
          <div class="kpi-sub">订单总额 ¥{{ fmt(kpi.totalOrderAmount) }}</div>
        </div>
      </el-col>
      <el-col :xs="12" :sm="8" :md="4">
        <div class="kpi-card accent-green">
          <div class="kpi-label">匹配到账收款</div>
          <div class="kpi-value num-font text-success">¥{{ fmt(kpi.totalMatchedReceipt) }}</div>
          <div class="kpi-sub">资金表订单入账关联</div>
        </div>
      </el-col>
      <el-col :xs="12" :sm="8" :md="4">
        <div class="kpi-card accent-slate">
          <div class="kpi-label">平台服务费与佣金</div>
          <div class="kpi-value num-font">¥{{ fmt(kpi.totalFees) }}</div>
          <div class="kpi-sub">手续费 / 服务费 / 达人买手佣金</div>
        </div>
      </el-col>
      <el-col :xs="12" :sm="8" :md="4">
        <div class="kpi-card" :class="kpi.totalDiffAmount !== 0 ? 'accent-red' : 'accent-green'">
          <div class="kpi-label">未平差异金额</div>
          <div class="kpi-value num-font" :class="kpi.totalDiffAmount !== 0 ? 'text-danger' : 'text-success'">
            ¥{{ fmt(kpi.totalDiffAmount) }}
          </div>
          <div class="kpi-sub">异常订单 {{ kpi.mismatchCount }} 笔</div>
        </div>
      </el-col>
      <el-col :xs="12" :sm="8" :md="4">
        <div class="kpi-card accent-orange">
          <div class="kpi-label">本月已发货未收款</div>
          <div class="kpi-value num-font text-warning">¥{{ fmt(kpi.shippedUnpaidAmount) }}</div>
          <div class="kpi-sub">自动结转下月核销</div>
        </div>
      </el-col>
      <el-col :xs="12" :sm="8" :md="4">
        <div class="kpi-card accent-slate" style="cursor: pointer" @click="router.push('/settings?tab=carryOver')">
          <div class="kpi-label">跨月遗留池（待核销）</div>
          <div class="kpi-value num-font">{{ kpi.openCarryOverCount }} 单</div>
          <div class="kpi-sub">涉及 ¥{{ fmt(kpi.openCarryOverAmount) }} · 点击查看</div>
        </div>
      </el-col>
    </el-row>

    <!-- 各渠道月度核算一览（一屏直达：上传 / 勾稽 / 明细 / 汇总 / 导出 / 归档） -->
    <div class="ruoyi-card">
      <div class="ruoyi-toolbar">
        <div class="section-title" style="margin-bottom: 0">各渠道月度核算一览</div>
        <div class="ruoyi-toolbar-right">
          <span class="text-muted" style="font-size: 12px">共 {{ batches.length }} 个账期</span>
          <el-button circle size="small" :icon="Refresh" @click="loadData" />
        </div>
      </div>

      <el-table v-loading="loading" :data="batches" border stripe style="width: 100%">
        <el-table-column prop="period" label="核算月份" width="100" align="center" />
        <el-table-column label="渠道" width="100" align="center">
          <template #default="{ row }">
            <el-tag size="small" effect="plain">{{ CHANNEL_MAP[row.channel as ChannelCode] }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="title" label="账期名称" min-width="175" />
        <el-table-column label="状态" width="90" align="center">
          <template #default="{ row }">
            <el-tag size="small" :type="BATCH_STATUS_MAP[row.status]?.type || 'info'">
              {{ BATCH_STATUS_MAP[row.status]?.label || row.status }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="数据量（订/资/结）" width="150" align="center">
          <template #default="{ row }">
            <span class="num-font">
              {{ row.orderCount }} / {{ row.fundCount }} / {{ row.channel === 'YOUZAN' ? '-' : row.settlementCount }}
            </span>
          </template>
        </el-table-column>
        <el-table-column label="确认收入(元)" width="125" align="right">
          <template #default="{ row }">
            <span class="num-font">{{ row.summary ? fmt(row.summary.confirmedRevenue) : '-' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="匹配收款(元)" width="125" align="right">
          <template #default="{ row }">
            <span class="num-font text-success">{{ row.summary ? fmt(row.summary.totalMatchedReceipt) : '-' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="未平差异(元)" width="115" align="right">
          <template #default="{ row }">
            <span
              class="num-font"
              :class="row.summary && row.summary.totalDiffAmount !== 0 ? 'text-danger' : ''"
            >
              {{ row.summary ? fmt(row.summary.totalDiffAmount) : '-' }}
            </span>
          </template>
        </el-table-column>
        <el-table-column label="快捷操作" width="370" align="center" fixed="right">
          <template #default="{ row }">
            <el-button link type="primary" size="small" :disabled="row.status === 'ARCHIVED'" @click="openUploadDrawer(row)">
              补传账单
            </el-button>
            <el-button link type="success" size="small" :disabled="row.status === 'ARCHIVED'" @click="handleReconcile(row)">
              勾稽
            </el-button>
            <el-button link type="primary" size="small" @click="router.push({ path: '/reconciliation', query: { batchId: row.id } })">
              明细
            </el-button>
            <el-button link type="primary" size="small" @click="router.push({ path: '/summary', query: { batchId: row.id } })">
              汇总
            </el-button>
            <el-button link type="success" size="small" :disabled="!row.summary" @click="exportExcel(row.id)">
              导出Excel
            </el-button>
            <el-button v-if="row.status === 'RECONCILED'" link type="info" size="small" @click="handleArchive(row)">
              归档
            </el-button>
            <el-button v-if="row.status === 'ARCHIVED'" link type="warning" size="small" @click="handleUnarchive(row)">
              解锁
            </el-button>
            <el-button link type="danger" size="small" :disabled="row.status === 'ARCHIVED'" @click="handleDelete(row)">
              删除
            </el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <!-- 新建账期弹窗 -->
    <el-dialog v-model="createVisible" title="新建核算账期" width="440px" destroy-on-close>
      <el-form :model="createForm" label-width="88px">
        <el-form-item label="电商渠道" required>
          <el-select v-model="createForm.channel" style="width: 100%">
            <el-option label="有赞平台" value="YOUZAN" />
            <el-option label="快手" value="KUAISHOU" />
            <el-option label="小红书" value="XIAOHONGSHU" />
          </el-select>
        </el-form-item>
        <el-form-item label="核算月份" required>
          <el-date-picker
            v-model="createForm.period"
            type="month"
            value-format="YYYY-MM"
            placeholder="选择月份"
            style="width: 100%"
          />
        </el-form-item>
        <el-form-item label="账期名称">
          <el-input v-model="createForm.title" placeholder="留空自动按「月份+渠道」命名" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="createVisible = false">取消</el-button>
        <el-button type="primary" :loading="submitting" @click="submitCreate">确定</el-button>
      </template>
    </el-dialog>

    <!-- 手工补传原始账单抽屉 -->
    <el-drawer v-model="uploadVisible" :title="`手工补传账单 - ${activeBatch?.title || ''}`" size="480px">
      <template v-if="activeBatch">
        <div class="upload-block">
          <div class="upload-header">
            <span class="upload-title">1. 订单明细（.xlsx / .csv）</span>
            <el-tag size="small" :type="activeBatch.orderCount > 0 ? 'success' : 'info'">
              {{ activeBatch.orderCount > 0 ? `${activeBatch.orderCount} 条` : '未导入' }}
            </el-tag>
          </div>
          <el-input
            v-if="activeBatch.channel === 'KUAISHOU'"
            v-model="orderPassword"
            placeholder="快手加密订单表请填写短信文件提取码"
            clearable
            size="small"
            style="margin-bottom: 10px"
          />
          <el-upload :show-file-list="false" :http-request="(opt: any) => doUpload('ORDER', opt.file)" accept=".xlsx,.xls,.csv,.zip">
            <el-button type="primary" plain size="small" :icon="Upload">上传订单明细</el-button>
          </el-upload>
        </div>

        <div class="upload-block">
          <div class="upload-header">
            <span class="upload-title">2. 资金明细 / 对账单明细</span>
            <el-tag size="small" :type="activeBatch.fundCount > 0 ? 'success' : 'info'">
              {{ activeBatch.fundCount > 0 ? `${activeBatch.fundCount} 条` : '未导入' }}
            </el-tag>
          </div>
          <el-upload :show-file-list="false" :http-request="(opt: any) => doUpload('FUND', opt.file)" accept=".xlsx,.xls,.csv,.zip">
            <el-button type="primary" plain size="small" :icon="Upload">上传资金明细</el-button>
          </el-upload>
        </div>

        <div v-if="activeBatch.channel !== 'YOUZAN'" class="upload-block">
          <div class="upload-header">
            <span class="upload-title">3. 结算明细（支持 .zip 自动解压）</span>
            <el-tag size="small" :type="activeBatch.settlementCount > 0 ? 'success' : 'info'">
              {{ activeBatch.settlementCount > 0 ? `${activeBatch.settlementCount} 条` : '未导入' }}
            </el-tag>
          </div>
          <el-upload :show-file-list="false" :http-request="(opt: any) => doUpload('SETTLEMENT', opt.file)" accept=".xlsx,.xls,.csv,.zip">
            <el-button type="primary" plain size="small" :icon="Upload">上传结算明细</el-button>
          </el-upload>
        </div>

        <div style="margin-top: 20px; display: flex; gap: 10px">
          <el-button type="success" @click="handleReconcile(activeBatch)">立即执行三单勾稽</el-button>
          <el-button @click="uploadVisible = false">关闭</el-button>
        </div>
      </template>
    </el-drawer>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Connection, Plus, Refresh, Search, Upload } from '@element-plus/icons-vue';
import {
  archiveBatch,
  createBatch,
  deleteBatch,
  getDashboardOverview,
  getSummaryExportUrl,
  runBatchReconcile,
  unarchiveBatch,
  uploadBatchFile,
} from '@/api/reconciliation';
import { BATCH_STATUS_MAP, CHANNEL_MAP, type ChannelCode } from '@/types';

const router = useRouter();
const loading = ref(false);
const submitting = ref(false);
const selectedPeriod = ref('');
const periods = ref<string[]>([]);
const batches = ref<any[]>([]);

const kpi = reactive({
  totalOrderAmount: 0,
  confirmedRevenue: 0,
  totalMatchedReceipt: 0,
  totalFees: 0,
  totalDiffAmount: 0,
  shippedUnpaidAmount: 0,
  mismatchCount: 0,
  openCarryOverCount: 0,
  openCarryOverAmount: 0,
});

const createVisible = ref(false);
const createForm = reactive({
  channel: 'YOUZAN' as ChannelCode,
  period: '2026-11',
  title: '',
});

const uploadVisible = ref(false);
const activeBatch = ref<any>(null);
const orderPassword = ref('');

function fmt(val: number | string | undefined) {
  return Number(val || 0).toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

async function loadData() {
  loading.value = true;
  try {
    const res = await getDashboardOverview(selectedPeriod.value || undefined);
    periods.value = res.data.periods || [];
    Object.assign(kpi, res.data.kpi);
    batches.value = res.data.batches || [];
    if (activeBatch.value) {
      const updated = batches.value.find((b) => b.id === activeBatch.value.id);
      if (updated) activeBatch.value = updated;
    }
  } finally {
    loading.value = false;
  }
}

function resetFilter() {
  selectedPeriod.value = '';
  loadData();
}

function openCreateDialog() {
  createForm.title = '';
  createVisible.value = true;
}

async function submitCreate() {
  if (!createForm.channel || !createForm.period) {
    ElMessage.warning('请选择渠道与月份');
    return;
  }
  submitting.value = true;
  try {
    await createBatch({ ...createForm });
    ElMessage.success('账期已创建');
    createVisible.value = false;
    await loadData();
  } finally {
    submitting.value = false;
  }
}

function openUploadDrawer(row: any) {
  activeBatch.value = row;
  orderPassword.value = '';
  uploadVisible.value = true;
}

async function doUpload(fileType: 'ORDER' | 'FUND' | 'SETTLEMENT', file: File) {
  if (!activeBatch.value) return;
  const res = await uploadBatchFile(
    activeBatch.value.id,
    fileType,
    file,
    fileType === 'ORDER' ? orderPassword.value : undefined
  );
  ElMessage.success(res.message || '上传成功');
  await loadData();
}

async function handleReconcile(row: any) {
  const res = await runBatchReconcile(row.id);
  ElMessage.success(res.message || '勾稽完成');
  await loadData();
}

function exportExcel(batchId: string) {
  window.open(getSummaryExportUrl(batchId), '_blank');
}

async function handleArchive(row: any) {
  await ElMessageBox.confirm(`归档锁定后「${row.title}」将不可修改或删除，是否继续？`, '归档锁定', { type: 'info' });
  await archiveBatch(row.id);
  ElMessage.success('已归档锁定');
  await loadData();
}

async function handleUnarchive(row: any) {
  await unarchiveBatch(row.id);
  ElMessage.success('已解锁');
  await loadData();
}

async function handleDelete(row: any) {
  await ElMessageBox.confirm(`确认删除账期「${row.title}」吗？`, '删除确认', { type: 'warning' });
  await deleteBatch(row.id);
  ElMessage.success('已删除');
  await loadData();
}

onMounted(loadData);
</script>

<style scoped lang="scss">
.kpi-row {
  margin-bottom: 12px;
}

.kpi-card {
  background: #ffffff;
  border: 1px solid #e4e7ed;
  border-top: 2px solid #dcdfe6;
  border-radius: 4px;
  padding: 14px 16px;
  margin-bottom: 8px;
  transition: border-color 0.15s ease;

  &.accent-blue { border-top-color: #409eff; }
  &.accent-green { border-top-color: #67c23a; }
  &.accent-orange { border-top-color: #e6a23c; }
  &.accent-red { border-top-color: #f56c6c; }
  &.accent-slate { border-top-color: #606266; }

  .kpi-label {
    font-size: 12px;
    color: #909399;
    margin-bottom: 8px;
  }

  .kpi-value {
    font-size: 20px;
    font-weight: 600;
    color: #1f2d3d;
    line-height: 1.3;
    margin-bottom: 6px;
  }

  .kpi-sub {
    font-size: 12px;
    color: #909399;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
}

.upload-block {
  border: 1px solid #e4e7ed;
  border-radius: 4px;
  padding: 14px 16px;
  margin-bottom: 12px;
  background: #fafafa;

  .upload-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 10px;
  }

  .upload-title {
    font-weight: 600;
    color: #303133;
    font-size: 13px;
  }
}
</style>
