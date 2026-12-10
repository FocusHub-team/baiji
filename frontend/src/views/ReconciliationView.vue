<template>
  <div class="app-container">
    <!-- 顶部横向查询表单 -->
    <div class="ruoyi-search-form">
      <el-form :inline="true" :model="queryForm">
        <el-form-item label="核算账期">
          <el-select
            v-model="queryForm.batchId"
            placeholder="选择账期"
            clearable
            style="width: 230px"
            @change="handleSearch"
          >
            <el-option v-for="b in batches" :key="b.id" :label="b.title" :value="b.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="状态归类">
          <el-select v-model="queryForm.statusCategory" placeholder="全部状态" clearable style="width: 145px">
            <el-option label="收款一致" value="MATCHED" />
            <el-option label="收款不一致" value="MISMATCH" />
            <el-option label="已发货未收款" value="SHIPPED_UNPAID" />
            <el-option label="未发货" value="UNSHIPPED" />
            <el-option label="订单关闭" value="CLOSED" />
            <el-option label="规则⑤清理" value="REMOVED" />
          </el-select>
        </el-form-item>
        <el-form-item label="来源">
          <el-select v-model="queryForm.isCarryOver" placeholder="全部" clearable style="width: 120px">
            <el-option label="上月结转" value="true" />
            <el-option label="本月新增" value="false" />
          </el-select>
        </el-form-item>
        <el-form-item label="订单号">
          <el-input v-model="queryForm.orderNo" placeholder="请输入订单号" clearable style="width: 180px" />
        </el-form-item>
        <el-form-item>
          <el-button type="primary" :icon="Search" @click="handleSearch">搜索</el-button>
          <el-button :icon="Refresh" @click="resetQuery">重置</el-button>
        </el-form-item>
      </el-form>
    </div>

    <!-- 明细表格卡片 -->
    <div class="ruoyi-card">
      <div class="ruoyi-toolbar">
        <div class="ruoyi-toolbar-left">
          <el-button
            v-if="queryForm.batchId"
            type="primary"
            plain
            :icon="DocumentChecked"
            @click="router.push({ path: '/summary', query: { batchId: queryForm.batchId } })"
          >
            查看本账期汇总表
          </el-button>
          <el-button
            v-if="queryForm.batchId"
            type="success"
            plain
            :icon="Download"
            @click="exportExcel"
          >
            导出标准多 Sheet 核算表
          </el-button>
        </div>
        <div class="ruoyi-toolbar-right">
          <span class="text-muted" style="font-size: 12px">共 {{ total }} 条对账明细</span>
          <el-button circle size="small" :icon="Refresh" @click="fetchItems" />
        </div>
      </div>

      <el-table v-loading="loading" :data="items" border stripe style="width: 100%">
        <el-table-column prop="sourcePeriod" label="归属月份" width="95" align="center" />
        <el-table-column label="渠道" width="90" align="center">
          <template #default="{ row }">
            <el-tag size="small" effect="plain">{{ CHANNEL_MAP[row.channel as ChannelCode] }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="prevRemark" label="上月备注" width="145" show-overflow-tooltip>
          <template #default="{ row }">
            <el-tag v-if="row.isCarryOver" size="small" type="warning" effect="plain">
              {{ row.prevRemark || '上月结转' }}
            </el-tag>
            <span v-else class="text-muted">-</span>
          </template>
        </el-table-column>
        <el-table-column prop="orderNo" label="订单号" min-width="155" />
        <el-table-column prop="orderStatus" label="订单状态" width="95" align="center" />
        <el-table-column prop="shippedAt" label="发货时间" width="155" show-overflow-tooltip />
        <el-table-column label="实付/应收(元)" width="120" align="right">
          <template #default="{ row }">
            <span class="num-font">{{ fmt(row.orderAmount) }}</span>
          </template>
        </el-table-column>
        <el-table-column label="匹配收款(元)" width="115" align="right">
          <template #default="{ row }">
            <span v-if="row.matchedReceipt !== null && row.matchedReceipt !== undefined" class="num-font">
              {{ fmt(row.matchedReceipt) }}
            </span>
            <span v-else class="text-muted">#N/A</span>
          </template>
        </el-table-column>
        <el-table-column label="平台费/佣金" width="110" align="right">
          <template #default="{ row }">
            <span class="num-font">{{ fmt(row.platformFee) }}</span>
          </template>
        </el-table-column>
        <el-table-column label="达人/买手佣金" width="115" align="right">
          <template #default="{ row }">
            <span class="num-font">{{ fmt(row.influencerFee) }}</span>
          </template>
        </el-table-column>
        <el-table-column label="退款(元)" width="90" align="right">
          <template #default="{ row }">
            <span class="num-font">{{ fmt(row.refundAmount) }}</span>
          </template>
        </el-table-column>
        <el-table-column label="费用差异(元)" width="110" align="right">
          <template #default="{ row }">
            <span
              v-if="row.feeDiff !== null && row.feeDiff !== undefined"
              class="num-font"
              :class="Number(row.feeDiff) !== 0 ? 'text-danger' : 'text-success'"
            >
              {{ fmt(row.feeDiff) }}
            </span>
            <span v-else class="text-muted">-</span>
          </template>
        </el-table-column>
        <el-table-column label="状态归类" width="115" align="center">
          <template #default="{ row }">
            <el-tag size="small" :type="RECON_STATUS_MAP[row.statusCategory]?.type || 'info'">
              {{ RECON_STATUS_MAP[row.statusCategory]?.label || row.statusCategory }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="remark" label="SOP 标准备注" min-width="190" show-overflow-tooltip />
        <el-table-column label="操作" width="90" align="center" fixed="right">
          <template #default="{ row }">
            <el-button link type="primary" size="small" @click="openAdjustDialog(row)">复核</el-button>
          </template>
        </el-table-column>
      </el-table>

      <div class="ruoyi-pagination">
        <el-pagination
          v-model:current-page="page"
          v-model:page-size="pageSize"
          :page-sizes="[20, 50, 100]"
          :total="total"
          layout="total, sizes, prev, pager, next, jumper"
          @size-change="fetchItems"
          @current-change="fetchItems"
        />
      </div>
    </div>

    <!-- 人工复核弹窗 -->
    <el-dialog v-model="adjustVisible" title="人工复核与备注调整" width="460px">
      <el-form :model="adjustForm" label-width="96px">
        <el-form-item label="订单号">
          <el-input :model-value="adjustForm.orderNo" disabled />
        </el-form-item>
        <el-form-item label="状态归类">
          <el-select v-model="adjustForm.statusCategory" style="width: 100%">
            <el-option label="收款一致" value="MATCHED" />
            <el-option label="收款不一致" value="MISMATCH" />
            <el-option label="已发货未收款" value="SHIPPED_UNPAID" />
            <el-option label="未发货" value="UNSHIPPED" />
            <el-option label="订单关闭" value="CLOSED" />
            <el-option label="规则⑤清理" value="REMOVED" />
          </el-select>
        </el-form-item>
        <el-form-item label="标准备注">
          <el-input v-model="adjustForm.remark" />
        </el-form-item>
        <el-form-item label="复核说明">
          <el-input v-model="adjustForm.manualNote" type="textarea" :rows="3" placeholder="记录差异原因或人工核对说明" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="adjustVisible = false">取消</el-button>
        <el-button type="primary" @click="submitAdjust">保存复核</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { DocumentChecked, Download, Refresh, Search } from '@element-plus/icons-vue';
import {
  getSummaryExportUrl,
  listBatches,
  listReconciliationItems,
  updateReconciliationItem,
} from '@/api/reconciliation';
import {
  CHANNEL_MAP,
  RECON_STATUS_MAP,
  type AccountingBatch,
  type ChannelCode,
  type ReconciliationItem,
} from '@/types';

const route = useRoute();
const router = useRouter();

const loading = ref(false);
const batches = ref<AccountingBatch[]>([]);
const items = ref<ReconciliationItem[]>([]);
const total = ref(0);
const page = ref(1);
const pageSize = ref(20);

const queryForm = reactive({
  batchId: '',
  statusCategory: '',
  isCarryOver: '',
  orderNo: '',
});

const adjustVisible = ref(false);
const adjustForm = reactive({
  id: '',
  orderNo: '',
  statusCategory: '',
  remark: '',
  manualNote: '',
});

function fmt(val: number | string | null | undefined) {
  return Number(val || 0).toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

async function fetchBatches() {
  const res = await listBatches();
  batches.value = res.data || [];
  if (!queryForm.batchId && route.query.batchId) {
    queryForm.batchId = String(route.query.batchId);
  } else if (!queryForm.batchId && batches.value.length > 0) {
    queryForm.batchId = batches.value[0].id;
  }
}

async function fetchItems() {
  loading.value = true;
  try {
    const res = await listReconciliationItems({
      batchId: queryForm.batchId || undefined,
      statusCategory: queryForm.statusCategory || undefined,
      isCarryOver: queryForm.isCarryOver || undefined,
      orderNo: queryForm.orderNo || undefined,
      page: page.value,
      pageSize: pageSize.value,
    });
    items.value = res.data.list || [];
    total.value = res.data.total || 0;
  } finally {
    loading.value = false;
  }
}

function handleSearch() {
  page.value = 1;
  fetchItems();
}

function resetQuery() {
  queryForm.statusCategory = '';
  queryForm.isCarryOver = '';
  queryForm.orderNo = '';
  handleSearch();
}

function openAdjustDialog(row: ReconciliationItem) {
  adjustForm.id = row.id;
  adjustForm.orderNo = row.orderNo;
  adjustForm.statusCategory = row.statusCategory;
  adjustForm.remark = row.remark;
  adjustForm.manualNote = row.manualNote || '';
  adjustVisible.value = true;
}

async function submitAdjust() {
  await updateReconciliationItem(adjustForm.id, {
    statusCategory: adjustForm.statusCategory,
    remark: adjustForm.remark,
    manualNote: adjustForm.manualNote,
  });
  ElMessage.success('复核结果已保存');
  adjustVisible.value = false;
  await fetchItems();
}

function exportExcel() {
  if (!queryForm.batchId) return;
  window.open(getSummaryExportUrl(queryForm.batchId), '_blank');
}

onMounted(async () => {
  await fetchBatches();
  await fetchItems();
});
</script>
