<template>
  <div class="app-container">
    <!-- 查询表单（若依经典横向查询栏） -->
    <div class="ruoyi-search-form">
      <el-form :inline="true" :model="queryForm">
        <el-form-item label="电商渠道">
          <el-select v-model="queryForm.channel" placeholder="全部渠道" clearable style="width: 140px">
            <el-option label="有赞平台" value="YOUZAN" />
            <el-option label="快手" value="KUAISHOU" />
            <el-option label="小红书" value="XIAOHONGSHU" />
          </el-select>
        </el-form-item>
        <el-form-item label="核算月份">
          <el-date-picker
            v-model="queryForm.period"
            type="month"
            value-format="YYYY-MM"
            placeholder="选择月份"
            clearable
            style="width: 150px"
          />
        </el-form-item>
        <el-form-item label="核算状态">
          <el-select v-model="queryForm.status" placeholder="全部状态" clearable style="width: 130px">
            <el-option label="待导入" value="DRAFT" />
            <el-option label="已导入" value="IMPORTED" />
            <el-option label="已勾稽" value="RECONCILED" />
          </el-select>
        </el-form-item>
        <el-form-item>
          <el-button type="primary" :icon="Search" @click="fetchBatches">搜索</el-button>
          <el-button :icon="Refresh" @click="resetQuery">重置</el-button>
        </el-form-item>
      </el-form>
    </div>

    <!-- 主内容卡片 -->
    <div class="ruoyi-card">
      <div class="ruoyi-toolbar">
        <div class="ruoyi-toolbar-left">
          <el-button type="primary" plain :icon="Plus" @click="openCreateDialog">新增核算账期</el-button>
          <el-dropdown @command="handleSampleDownload">
            <el-button plain :icon="Download">
              下载标准样例 Excel<el-icon class="el-icon--right"><ArrowDown /></el-icon>
            </el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="YOUZAN|ORDER">有赞 - 订单明细样例</el-dropdown-item>
                <el-dropdown-item command="YOUZAN|FUND">有赞 - 资金明细样例</el-dropdown-item>
                <el-dropdown-item divided command="KUAISHOU|ORDER">快手 - 订单明细样例</el-dropdown-item>
                <el-dropdown-item command="KUAISHOU|FUND">快手 - 资金明细样例</el-dropdown-item>
                <el-dropdown-item command="KUAISHOU|SETTLEMENT">快手 - 结算明细样例</el-dropdown-item>
                <el-dropdown-item divided command="XIAOHONGSHU|ORDER">小红书 - 订单明细样例</el-dropdown-item>
                <el-dropdown-item command="XIAOHONGSHU|FUND">小红书 - 资金明细样例</el-dropdown-item>
                <el-dropdown-item command="XIAOHONGSHU|SETTLEMENT">小红书 - 结算明细样例</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
        <div class="ruoyi-toolbar-right">
          <el-button circle size="small" :icon="Refresh" @click="fetchBatches" />
        </div>
      </div>

      <el-table v-loading="loading" :data="batches" border stripe style="width: 100%">
        <el-table-column prop="period" label="核算月份" width="105" align="center" />
        <el-table-column label="电商渠道" width="105" align="center">
          <template #default="{ row }">
            <el-tag size="small" effect="plain">{{ CHANNEL_MAP[row.channel as ChannelCode] }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="title" label="账期名称" min-width="170" />
        <el-table-column label="状态" width="90" align="center">
          <template #default="{ row }">
            <el-tag size="small" :type="BATCH_STATUS_MAP[row.status]?.type || 'info'">
              {{ BATCH_STATUS_MAP[row.status]?.label || row.status }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="订单明细" min-width="150">
          <template #default="{ row }">
            <span v-if="row.orderCount > 0">{{ row.orderCount }} 条</span>
            <span v-else class="text-muted">未导入</span>
          </template>
        </el-table-column>
        <el-table-column label="资金明细" min-width="150">
          <template #default="{ row }">
            <span v-if="row.fundCount > 0">{{ row.fundCount }} 条</span>
            <span v-else class="text-muted">未导入</span>
          </template>
        </el-table-column>
        <el-table-column label="结算明细" min-width="120">
          <template #default="{ row }">
            <span v-if="row.channel === 'YOUZAN'" class="text-muted">无需单独导入</span>
            <span v-else-if="row.settlementCount > 0">{{ row.settlementCount }} 条</span>
            <span v-else class="text-muted">未导入</span>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="380" align="center" fixed="right">
          <template #default="{ row }">
            <el-button link type="primary" size="small" :disabled="row.status === 'ARCHIVED'" @click="openUploadDrawer(row)">上传账单</el-button>
            <el-button link type="warning" size="small" :disabled="row.status === 'ARCHIVED'" @click="handleLoadDemo(row)">演示数据</el-button>
            <el-button link type="success" size="small" :disabled="row.status === 'ARCHIVED'" @click="handleReconcile(row)">执行勾稽</el-button>
            <el-button link type="primary" size="small" @click="openFundPreview(row)">资金透视</el-button>
            <el-button
              v-if="row.status === 'RECONCILED'"
              link
              type="info"
              size="small"
              @click="handleArchive(row)"
            >
              归档锁定
            </el-button>
            <el-button
              v-if="row.status === 'ARCHIVED'"
              link
              type="warning"
              size="small"
              @click="handleUnarchive(row)"
            >
              解锁
            </el-button>
            <el-button link type="danger" size="small" :disabled="row.status === 'ARCHIVED'" @click="handleDelete(row)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <!-- 新增核算账期弹窗 -->
    <el-dialog v-model="createVisible" title="新增核算账期" width="480px" destroy-on-close>
      <el-form ref="createFormRef" :model="createForm" label-width="96px">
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
            placeholder="请选择核算月份"
            style="width: 100%"
          />
        </el-form-item>
        <el-form-item label="账期名称">
          <el-input v-model="createForm.title" placeholder="留空将自动按「月份+渠道」命名" />
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="createForm.remark" type="textarea" :rows="2" placeholder="选填" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="createVisible = false">取消</el-button>
        <el-button type="primary" :loading="submitting" @click="submitCreate">确定创建</el-button>
      </template>
    </el-dialog>

    <!-- 上传三单抽屉（含快手加密密码支持与 ZIP 自动解压提示） -->
    <el-drawer
      v-model="uploadVisible"
      :title="`上传原始账单 - ${activeBatch?.title || ''}`"
      size="540px"
    >
      <template v-if="activeBatch">
        <el-alert
          type="info"
          :closable="false"
          show-icon
          style="margin-bottom: 16px"
          :title="channelImportTip(activeBatch.channel)"
        />

        <!-- 1. 订单明细 -->
        <div class="upload-block">
          <div class="upload-header">
            <span class="upload-title">1. 订单明细（支持 .xlsx / .xls / .csv）</span>
            <el-tag size="small" :type="activeBatch.orderCount > 0 ? 'success' : 'info'">
              {{ activeBatch.orderCount > 0 ? `已导入 ${activeBatch.orderCount} 条` : '未导入' }}
            </el-tag>
          </div>
          <div v-if="activeBatch.channel === 'KUAISHOU'" style="margin-bottom: 10px">
            <el-input
              v-model="orderPassword"
              placeholder="若快手订单表带文档密码，请输入短信提取码（未加密留空）"
              clearable
              size="small"
            />
          </div>
          <el-upload
            :show-file-list="false"
            :http-request="(opt: any) => doUpload('ORDER', opt.file)"
            accept=".xlsx,.xls,.csv,.zip"
          >
            <el-button type="primary" plain size="small" :icon="Upload">选择并上传订单明细</el-button>
          </el-upload>
        </div>

        <!-- 2. 资金明细 -->
        <div class="upload-block">
          <div class="upload-header">
            <span class="upload-title">2. 资金明细 / 对账单明细</span>
            <el-tag size="small" :type="activeBatch.fundCount > 0 ? 'success' : 'info'">
              {{ activeBatch.fundCount > 0 ? `已导入 ${activeBatch.fundCount} 条` : '未导入' }}
            </el-tag>
          </div>
          <el-upload
            :show-file-list="false"
            :http-request="(opt: any) => doUpload('FUND', opt.file)"
            accept=".xlsx,.xls,.csv,.zip"
          >
            <el-button type="primary" plain size="small" :icon="Upload">选择并上传资金明细</el-button>
          </el-upload>
        </div>

        <!-- 3. 结算明细（快手/小红书） -->
        <div v-if="activeBatch.channel !== 'YOUZAN'" class="upload-block">
          <div class="upload-header">
            <span class="upload-title">3. 结算明细 / 货款账单（支持 .zip 自动解压）</span>
            <el-tag size="small" :type="activeBatch.settlementCount > 0 ? 'success' : 'info'">
              {{ activeBatch.settlementCount > 0 ? `已导入 ${activeBatch.settlementCount} 条` : '未导入' }}
            </el-tag>
          </div>
          <el-upload
            :show-file-list="false"
            :http-request="(opt: any) => doUpload('SETTLEMENT', opt.file)"
            accept=".xlsx,.xls,.csv,.zip"
          >
            <el-button type="primary" plain size="small" :icon="Upload">选择并上传结算明细</el-button>
          </el-upload>
        </div>

        <div style="margin-top: 24px; display: flex; gap: 10px">
          <el-button type="success" :loading="reconciling" @click="handleReconcile(activeBatch)">
            立即执行三单自动勾稽
          </el-button>
          <el-button @click="uploadVisible = false">关闭</el-button>
        </div>
      </template>
    </el-drawer>

    <!-- 资金明细分类透视预览弹窗 -->
    <el-dialog v-model="fundPreviewVisible" title="资金明细清洗与透视汇总预览" width="760px">
      <el-table :data="fundPivotData" border stripe size="small" style="margin-bottom: 16px">
        <el-table-column prop="category" label="归类备注（清洗后）" min-width="180" />
        <el-table-column prop="count" label="笔数" width="80" align="center" />
        <el-table-column label="收入汇总(元)" width="130" align="right">
          <template #default="{ row }">{{ fmt(row.incomeAmount) }}</template>
        </el-table-column>
        <el-table-column label="支出汇总(元)" width="130" align="right">
          <template #default="{ row }">{{ fmt(row.expenseAmount) }}</template>
        </el-table-column>
        <el-table-column label="净发生额(元)" width="130" align="right">
          <template #default="{ row }">{{ fmt(row.netAmount) }}</template>
        </el-table-column>
      </el-table>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElMessageBox } from 'element-plus';
import { ArrowDown, Download, Plus, Refresh, Search, Upload } from '@element-plus/icons-vue';
import {
  archiveBatch,
  createBatch,
  deleteBatch,
  getBatchFunds,
  getSampleDownloadUrl,
  listBatches,
  loadBatchDemoData,
  runBatchReconcile,
  unarchiveBatch,
  uploadBatchFile,
} from '@/api/reconciliation';
import { BATCH_STATUS_MAP, CHANNEL_MAP, type AccountingBatch, type ChannelCode } from '@/types';

const router = useRouter();
const loading = ref(false);
const submitting = ref(false);
const reconciling = ref(false);
const batches = ref<AccountingBatch[]>([]);

const queryForm = reactive({
  channel: '',
  period: '',
  status: '',
});

const createVisible = ref(false);
const createForm = reactive({
  channel: 'YOUZAN' as ChannelCode,
  period: '2026-10',
  title: '',
  remark: '',
});

const uploadVisible = ref(false);
const activeBatch = ref<AccountingBatch | null>(null);
const orderPassword = ref('');

const fundPreviewVisible = ref(false);
const fundPivotData = ref<any[]>([]);

function fmt(val: number | string) {
  return Number(val || 0).toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function channelImportTip(channel: ChannelCode) {
  if (channel === 'YOUZAN') {
    return '有赞 SOP：导出聚水潭订单模板与对账单明细；系统将自动筛选“订单入账”构建【货款收支】透视表。';
  }
  if (channel === 'KUAISHOU') {
    return '快手 SOP：支持输入短信提取码直接解密订单表，结算单 ZIP 压缩包将自动解压并提取技术服务费/达人佣金/退款。';
  }
  return '小红书 SOP：自动将资金表文本型金额清洗为数字，并按关键字重新备注与透视汇总。';
}

async function fetchBatches() {
  loading.value = true;
  try {
    const res = await listBatches({
      channel: queryForm.channel || undefined,
      period: queryForm.period || undefined,
      status: queryForm.status || undefined,
    });
    batches.value = res.data || [];
    if (activeBatch.value) {
      const updated = batches.value.find((b) => b.id === activeBatch.value?.id);
      if (updated) activeBatch.value = updated;
    }
  } finally {
    loading.value = false;
  }
}

function resetQuery() {
  queryForm.channel = '';
  queryForm.period = '';
  queryForm.status = '';
  fetchBatches();
}

function openCreateDialog() {
  createForm.title = '';
  createForm.remark = '';
  createVisible.value = true;
}

async function submitCreate() {
  if (!createForm.channel || !createForm.period) {
    ElMessage.warning('请选择电商渠道与核算月份');
    return;
  }
  submitting.value = true;
  try {
    await createBatch({ ...createForm });
    ElMessage.success('核算账期创建成功');
    createVisible.value = false;
    await fetchBatches();
  } finally {
    submitting.value = false;
  }
}

function openUploadDrawer(row: AccountingBatch) {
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
  await fetchBatches();
}

async function handleLoadDemo(row: AccountingBatch) {
  await ElMessageBox.confirm(
    `将为「${row.title}」写入符合 SOP 规范的测试三单与上月遗留订单数据（会覆盖当前账期已导入明细），是否继续？`,
    '加载演示数据',
    { type: 'warning' }
  );
  const res = await loadBatchDemoData(row.id);
  ElMessage.success(res.message);
  await fetchBatches();
}

async function handleReconcile(row: AccountingBatch) {
  reconciling.value = true;
  try {
    const res = await runBatchReconcile(row.id);
    ElMessage.success(res.message || '三单勾稽完成');
    await fetchBatches();
    ElMessageBox.confirm('三单勾稽已完成，是否立即前往【发货v收款勾稽】查看核对明细？', '提示', {
      confirmButtonText: '立即查看',
      cancelButtonText: '留在本页',
      type: 'success',
    })
      .then(() => {
        router.push({ path: '/reconciliation', query: { batchId: row.id } });
      })
      .catch(() => {});
  } finally {
    reconciling.value = false;
  }
}

async function openFundPreview(row: AccountingBatch) {
  const res = await getBatchFunds(row.id);
  fundPivotData.value = res.data.pivot || [];
  fundPreviewVisible.value = true;
}

async function handleArchive(row: AccountingBatch) {
  await ElMessageBox.confirm(`归档锁定后「${row.title}」将禁止修改、覆盖上传或删除，是否继续？`, '归档锁定', {
    type: 'info',
  });
  await archiveBatch(row.id);
  ElMessage.success('已归档锁定');
  await fetchBatches();
}

async function handleUnarchive(row: AccountingBatch) {
  await unarchiveBatch(row.id);
  ElMessage.success('已解锁');
  await fetchBatches();
}

async function handleDelete(row: AccountingBatch) {
  await ElMessageBox.confirm(`确认删除账期「${row.title}」及其全部导入与勾稽数据吗？`, '删除确认', {
    type: 'warning',
  });
  await deleteBatch(row.id);
  ElMessage.success('删除成功');
  await fetchBatches();
}

function handleSampleDownload(cmd: string) {
  const [channel, fileType] = cmd.split('|') as [ChannelCode, 'ORDER' | 'FUND' | 'SETTLEMENT'];
  window.open(getSampleDownloadUrl(channel, fileType, '2026-10'), '_blank');
}

onMounted(fetchBatches);
</script>

<style scoped lang="scss">
.upload-block {
  border: 1px solid #e6ebf5;
  border-radius: 2px;
  padding: 14px 16px;
  margin-bottom: 14px;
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
