<template>
  <div class="app-page">
    <div class="ry-card">
      <div class="ry-toolbar">
        <div style="display: flex; gap: 8px; flex-wrap: wrap">
          <el-button type="primary" :loading="running" @click="runTask('ALL')">
            执行完整 SOP 任务（同步回填 + 催票）
          </el-button>
          <el-button type="success" :loading="running" @click="runTask('SYNC_AND_WRITEBACK')">
            同步飞书审批与发票并自动回填
          </el-button>
          <el-button type="success" plain :loading="running" @click="runTask('SYNC_ONLY')">
            仅同步到本地（不回填）
          </el-button>
          <el-button type="warning" plain :loading="running" @click="runTask('REMIND_ONLY')">
            仅执行未回票催办
          </el-button>
        </div>
        <el-button circle icon="Refresh" @click="fetchLogs" />
      </div>

      <el-table :data="list" v-loading="loading" border stripe size="small">
        <el-table-column prop="id" label="ID" width="65" align="center" />
        <el-table-column label="触发方式" width="95" align="center">
          <template #default="{ row }">
            <el-tag size="small" :type="row.triggerType === 'CRON' ? 'warning' : 'info'">
              {{ row.triggerType === 'CRON' ? '定时触发' : '手动触发' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="taskScope" label="任务范围" width="115" align="center" />
        <el-table-column label="状态" width="85" align="center">
          <template #default="{ row }">
            <el-tag size="small" :type="row.status === 'SUCCESS' ? 'success' : row.status === 'FAILED' ? 'danger' : 'warning'">
              {{ row.status }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="totalScanned" label="扫描" width="65" align="center" />
        <el-table-column prop="newlyRegistered" label="新登记" width="75" align="center" />
        <el-table-column prop="skippedCount" label="跳过" width="65" align="center" />
        <el-table-column prop="reminderSentCount" label="催票" width="65" align="center" />
        <el-table-column prop="errorCount" label="异常" width="65" align="center" />
        <el-table-column prop="summary" label="执行摘要" min-width="240" show-overflow-tooltip />
        <el-table-column label="开始时间" width="155">
          <template #default="{ row }">{{ new Date(row.startedAt).toLocaleString('zh-CN', { hour12: false }) }}</template>
        </el-table-column>
        <el-table-column label="明细" width="75" align="center" fixed="right">
          <template #default="{ row }">
            <el-button type="primary" link size="small" @click="showDetail(row)">查看</el-button>
          </template>
        </el-table-column>
      </el-table>

      <div class="ry-pagination">
        <el-pagination
          v-model:current-page="query.page"
          v-model:page-size="query.pageSize"
          :total="total"
          layout="total, prev, pager, next"
          @current-change="fetchLogs"
        />
      </div>
    </div>

    <el-dialog v-model="detailVisible" title="同步任务执行明细" width="640px">
      <div v-if="detailRow" style="font-size: 13px">
        <p><strong>摘要：</strong>{{ detailRow.summary }}</p>
        <div class="log-box">
          <div v-for="(line, idx) in detailRow.detailJson || []" :key="idx" class="log-line">
            {{ idx + 1 }}. {{ line }}
          </div>
          <div v-if="!(detailRow.detailJson || []).length" style="color: #909399">无明细记录</div>
        </div>
      </div>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { settingsApi, syncApi } from '@/api';

const list = ref<any[]>([]);
const total = ref(0);
const loading = ref(false);
const running = ref(false);
const query = reactive({ page: 1, pageSize: 20 });
const scheduler = ref<any>({ running: true, cronExpression: '30 9 * * 5' });

const detailVisible = ref(false);
const detailRow = ref<any>(null);

async function fetchLogs() {
  loading.value = true;
  try {
    const [res, setRes]: any = await Promise.all([syncApi.logs(query), settingsApi.get()]);
    list.value = res.data.items;
    total.value = res.data.total;
    scheduler.value = setRes.data?.scheduler || scheduler.value;
  } finally {
    loading.value = false;
  }
}

async function runTask(scope: 'ALL' | 'SYNC_ONLY' | 'SYNC_AND_WRITEBACK' | 'REMIND_ONLY') {
  if (scope === 'ALL' || scope === 'REMIND_ONLY') {
    const expr = scheduler.value?.cronExpression || '30 9 * * 5';
    const schedText = scheduler.value?.running
      ? expr === '30 9 * * 5'
        ? '每周五 09:30（Cron: 30 9 * * 5）'
        : `定时表达式 ${expr}`
      : '当前未开启自动定时催票';
    try {
      await ElMessageBox.confirm(
        `该操作将向符合条件（未回票且满 7 天间隔）的流程发起人发送飞书催票汇总卡片。\n\n系统自动催票时间点：${schedText}\n\n确认现在立即执行吗？`,
        scope === 'ALL' ? '确认执行完整 SOP 任务（含催票）' : '确认立即执行未回票催办',
        { type: 'warning', confirmButtonText: '确认发送', cancelButtonText: '取消' }
      );
    } catch {
      return;
    }
  }
  running.value = true;
  try {
    const res: any = await syncApi.run(scope);
    ElMessage.success(res.message || '执行完成');
    await fetchLogs();
  } finally {
    running.value = false;
  }
}

function showDetail(row: any) {
  detailRow.value = row;
  detailVisible.value = true;
}

onMounted(fetchLogs);
</script>

<style scoped>
.log-box {
  background: #f5f7fa;
  border: 1px solid #e4e7ed;
  border-radius: 4px;
  padding: 12px;
  max-height: 360px;
  overflow: auto;
  font-family: Consolas, monospace;
  font-size: 12px;
  line-height: 1.7;
}
</style>
