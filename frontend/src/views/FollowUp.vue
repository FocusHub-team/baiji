<template>
  <div class="app-page">
    <!-- 顶部汇总条 -->
    <el-row :gutter="12">
      <el-col :span="8">
        <div class="mini-stat">
          <span class="mini-label">待催办未回票单据</span>
          <span class="mini-val text-warning num-font">{{ pendingList.length }} 笔</span>
        </div>
      </el-col>
      <el-col :span="8">
        <div class="mini-stat">
          <span class="mini-label">涉及流程发起人</span>
          <span class="mini-val num-font">{{ initiatorCount }} 位</span>
        </div>
      </el-col>
      <el-col :span="8">
        <div class="mini-stat">
          <span class="mini-label">未回票涉及总金额</span>
          <span class="mini-val num-font">¥{{ formatMoney(pendingTotalAmount) }}</span>
        </div>
      </el-col>
    </el-row>

    <!-- 待催办未回票列表 -->
    <div class="ry-card">
      <div class="ry-toolbar">
        <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap">
          <span style="font-size: 14px; font-weight: 600">未回票待跟进采购付款单</span>
          <el-input
            v-model="initiatorFilter"
            placeholder="按发起人筛选"
            clearable
            size="small"
            style="width: 150px"
            @keyup.enter="fetchPending"
            @clear="fetchPending"
          />
          <el-button size="small" icon="Search" @click="fetchPending">筛选</el-button>
        </div>
        <div style="display: flex; gap: 8px; flex-wrap: wrap">
          <el-button
            v-if="selectedIds.length > 0"
            type="warning"
            size="small"
            :loading="batchLoading"
            @click="handleSendSelected"
          >
            合并催票选中项 ({{ selectedIds.length }})
          </el-button>
          <el-button type="primary" size="small" :loading="batchLoading" @click="handleBatchRemind(false)">
            执行本周合并催票（7天间隔）
          </el-button>
          <el-button type="warning" plain size="small" :loading="batchLoading" @click="handleBatchRemind(true)">
            强制全部合并催票
          </el-button>
        </div>
      </div>

      <el-alert
        type="info"
        :closable="false"
        style="margin-bottom: 12px"
        title="催票合并规则：同一发起人名下的多笔未回票将自动合并为 1 条飞书汇总卡片（含每笔「查看详情」审批直达链接），不刷屏；流程评论区上传发票后自动停止提醒。"
      />

      <el-table
        :data="pendingList"
        v-loading="loadingPending"
        border
        stripe
        size="small"
        empty-text="当前没有待催票流程"
        @selection-change="onSelectChange"
      >
        <el-table-column type="selection" width="42" align="center" />
        <el-table-column prop="applyCode" label="申请编号" width="135">
          <template #default="{ row }">
            <a v-if="row.applyLink" :href="row.applyLink" target="_blank" style="color: #409eff; text-decoration: none">
              {{ row.applyCode }}
            </a>
            <span v-else>{{ row.applyCode }}</span>
          </template>
        </el-table-column>
        <el-table-column prop="initiatorName" label="流程发起人" width="95" />
        <el-table-column prop="supplierName1" label="供应商名称1" min-width="160" show-overflow-tooltip />
        <el-table-column label="本次付款金额" width="120" align="right">
          <template #default="{ row }">
            <span class="num-font">¥{{ formatMoney(row.paymentAmount) }}</span>
          </template>
        </el-table-column>
        <el-table-column prop="paymentEntity" label="付款主体" min-width="175" show-overflow-tooltip />
        <el-table-column label="完成时间" width="145">
          <template #default="{ row }">{{ formatDateTime(row.completedAt) }}</template>
        </el-table-column>
        <el-table-column prop="remindCount" label="已催次数" width="80" align="center" />
        <el-table-column label="上次催票时间" width="145">
          <template #default="{ row }">{{ row.lastRemindedAt ? formatDateTime(row.lastRemindedAt) : '未催票' }}</template>
        </el-table-column>
        <el-table-column label="操作" width="95" align="center" fixed="right">
          <template #default="{ row }">
            <el-button type="primary" link size="small" @click="handleSendOne(row)">立即催票</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <!-- 催票发送历史记录 -->
    <div class="ry-card">
      <div class="ry-toolbar">
        <span style="font-size: 14px; font-weight: 600">催票发送历史记录</span>
        <div style="display: flex; gap: 8px">
          <el-input
            v-model="logQuery.keyword"
            placeholder="申请编号 / 发起人"
            clearable
            size="small"
            style="width: 180px"
            @keyup.enter="fetchLogs"
            @clear="fetchLogs"
          />
          <el-button size="small" icon="Search" @click="fetchLogs">搜索</el-button>
        </div>
      </div>

      <el-table :data="logs" v-loading="loadingLogs" border stripe size="small" empty-text="暂无催票发送记录">
        <el-table-column prop="applyCode" label="申请编号" width="135" />
        <el-table-column prop="initiatorName" label="接收发起人" width="100" />
        <el-table-column prop="messageContent" label="发送话术" min-width="220" show-overflow-tooltip />
        <el-table-column label="发送渠道" width="95" align="center">
          <template #default="{ row }">
            <el-tag size="small" :type="row.channel === 'FEISHU' ? 'primary' : 'info'">
              {{ row.channel === 'FEISHU' ? '飞书卡片' : '本地台账' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="发送状态" width="80" align="center">
          <template #default="{ row }">
            <el-tag size="small" :type="row.status === 'SUCCESS' ? 'success' : 'danger'">
              {{ row.status === 'SUCCESS' ? '成功' : '失败' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="errorMessage" label="备注 / 说明" min-width="180" show-overflow-tooltip />
        <el-table-column label="发送时间" width="155">
          <template #default="{ row }">{{ formatDateTime(row.sentAt) }}</template>
        </el-table-column>
      </el-table>

      <div class="ry-pagination">
        <el-pagination
          v-model:current-page="logQuery.page"
          v-model:page-size="logQuery.pageSize"
          :total="logTotal"
          size="small"
          layout="total, prev, pager, next"
          @current-change="fetchLogs"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { remindersApi } from '@/api';

const initiatorFilter = ref('');
const pendingList = ref<any[]>([]);
const selectedIds = ref<number[]>([]);
const loadingPending = ref(false);
const batchLoading = ref(false);

const logs = ref<any[]>([]);
const logTotal = ref(0);
const loadingLogs = ref(false);
const logQuery = reactive({ page: 1, pageSize: 15, keyword: '' });

const initiatorCount = computed(() => new Set(pendingList.value.map((r) => r.initiatorName || '未知')).size);
const pendingTotalAmount = computed(() => pendingList.value.reduce((s, r) => s + Number(r.paymentAmount || 0), 0));

function formatMoney(v: any) {
  return Number(v || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatDateTime(v: string) {
  if (!v) return '-';
  return new Date(v).toLocaleString('zh-CN', { hour12: false }).slice(0, 16);
}

function onSelectChange(rows: any[]) {
  selectedIds.value = rows.map((r) => r.id);
}

async function fetchPending() {
  loadingPending.value = true;
  try {
    const res: any = await remindersApi.pending(initiatorFilter.value);
    pendingList.value = res.data || [];
  } finally {
    loadingPending.value = false;
  }
}

async function fetchLogs() {
  loadingLogs.value = true;
  try {
    const res: any = await remindersApi.logs(logQuery);
    logs.value = res.data.items;
    logTotal.value = res.data.total;
  } finally {
    loadingLogs.value = false;
  }
}

async function handleSendOne(row: any) {
  await ElMessageBox.confirm(`确认向发起人「${row.initiatorName}」发送单据 ${row.applyCode} 的催票卡片？`, '发送催票', {
    type: 'warning',
  });
  const res: any = await remindersApi.sendOne(row.id);
  ElMessage.success(res.message || '催票已发送');
  await Promise.all([fetchPending(), fetchLogs()]);
}

async function handleSendSelected() {
  await ElMessageBox.confirm(
    `将按发起人自动合并（每人只发 1 条汇总卡片），确认对选中的 ${selectedIds.value.length} 笔单据发送催票？`,
    '合并催票确认',
    { type: 'warning' }
  );
  batchLoading.value = true;
  try {
    const res: any = await remindersApi.sendSelected(selectedIds.value);
    ElMessage.success(res.message || '合并催票完成');
    await Promise.all([fetchPending(), fetchLogs()]);
  } finally {
    batchLoading.value = false;
  }
}

async function handleBatchRemind(forceAll: boolean) {
  await ElMessageBox.confirm(
    forceAll
      ? '将忽略 7 天间隔、按发起人合并（每人只发 1 条汇总卡片）向所有未回票发起人发送催票，确认执行？'
      : '将按发起人合并（每人只发 1 条汇总卡片）执行本周催票（自动跳过 7 天内已催记录），确认执行？',
    '批量合并催票确认',
    { type: 'warning' }
  );
  batchLoading.value = true;
  try {
    const res: any = await remindersApi.runBatch(forceAll);
    ElMessage.success(res.message || '批量催票完成');
    await Promise.all([fetchPending(), fetchLogs()]);
  } finally {
    batchLoading.value = false;
  }
}

onMounted(() => {
  fetchPending();
  fetchLogs();
});
</script>

<style scoped>
.mini-stat {
  background: #ffffff;
  border: 1px solid #e6e9f0;
  border-radius: 6px;
  padding: 12px 18px;
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.mini-label {
  font-size: 13px;
  color: #606266;
}

.mini-val {
  font-size: 18px;
  font-weight: 600;
  color: #303133;
}

.text-warning {
  color: #e6a23c;
}
</style>
