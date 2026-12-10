<template>
  <div>
    <div style="margin-bottom: 12px">
      <el-form :inline="true" :model="queryForm" size="small">
        <el-form-item label="电商渠道">
          <el-select v-model="queryForm.channel" placeholder="全部渠道" clearable style="width: 140px">
            <el-option label="有赞平台" value="YOUZAN" />
            <el-option label="快手" value="KUAISHOU" />
            <el-option label="小红书" value="XIAOHONGSHU" />
          </el-select>
        </el-form-item>
        <el-form-item label="追踪状态">
          <el-select v-model="queryForm.poolStatus" placeholder="全部状态" clearable style="width: 140px">
            <el-option label="待核销（OPEN）" value="OPEN" />
            <el-option label="已闭环（RESOLVED）" value="RESOLVED" />
            <el-option label="已清理（REMOVED）" value="REMOVED" />
          </el-select>
        </el-form-item>
        <el-form-item label="订单号">
          <el-input v-model="queryForm.orderNo" placeholder="输入订单号" clearable style="width: 180px" />
        </el-form-item>
        <el-form-item>
          <el-button type="primary" :icon="Search" @click="handleSearch">搜索</el-button>
          <el-button :icon="Refresh" @click="resetQuery">重置</el-button>
        </el-form-item>
      </el-form>
    </div>

    <div>
      <el-table v-loading="loading" :data="list" border stripe style="width: 100%">
        <el-table-column label="渠道" width="100" align="center">
          <template #default="{ row }">
            <el-tag size="small" effect="plain">{{ CHANNEL_MAP[row.channel as ChannelCode] }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="originPeriod" label="首次产生月份" width="120" align="center" />
        <el-table-column prop="lastPeriod" label="最近追踪月份" width="120" align="center" />
        <el-table-column prop="orderNo" label="订单号" min-width="165" />
        <el-table-column prop="orderStatus" label="订单状态" width="105" align="center" />
        <el-table-column prop="shippedAt" label="发货时间" width="160" show-overflow-tooltip />
        <el-table-column label="订单金额(元)" width="125" align="right">
          <template #default="{ row }">
            <span class="num-font">{{ fmt(row.orderAmount) }}</span>
          </template>
        </el-table-column>
        <el-table-column prop="lastRemark" label="上次核算备注" min-width="170" />
        <el-table-column label="遗留池状态" width="110" align="center">
          <template #default="{ row }">
            <el-tag
              size="small"
              :type="row.poolStatus === 'OPEN' ? 'warning' : row.poolStatus === 'RESOLVED' ? 'success' : 'info'"
            >
              {{ row.poolStatus === 'OPEN' ? '待核销' : row.poolStatus === 'RESOLVED' ? '已闭环' : '已清理' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="resolvedPeriod" label="闭环月份" width="105" align="center">
          <template #default="{ row }">{{ row.resolvedPeriod || '-' }}</template>
        </el-table-column>
        <el-table-column label="操作" width="150" align="center" fixed="right">
          <template #default="{ row }">
            <el-button
              v-if="row.poolStatus === 'OPEN'"
              link
              type="success"
              size="small"
              @click="markStatus(row, 'RESOLVED')"
            >
              手工闭环
            </el-button>
            <el-button
              v-if="row.poolStatus === 'OPEN'"
              link
              type="info"
              size="small"
              @click="markStatus(row, 'REMOVED')"
            >
              清理
            </el-button>
            <el-button
              v-if="row.poolStatus !== 'OPEN'"
              link
              type="warning"
              size="small"
              @click="markStatus(row, 'OPEN')"
            >
              重新打开
            </el-button>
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
          @size-change="fetchData"
          @current-change="fetchData"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { Refresh, Search } from '@element-plus/icons-vue';
import { listCarryOverOrders, updateCarryOverOrder } from '@/api/reconciliation';
import { CHANNEL_MAP, type CarryOverOrder, type ChannelCode } from '@/types';

const loading = ref(false);
const list = ref<CarryOverOrder[]>([]);
const total = ref(0);
const page = ref(1);
const pageSize = ref(20);

const queryForm = reactive({
  channel: '',
  poolStatus: '',
  orderNo: '',
});

function fmt(val: number | string) {
  return Number(val || 0).toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

async function fetchData() {
  loading.value = true;
  try {
    const res = await listCarryOverOrders({
      channel: queryForm.channel || undefined,
      poolStatus: queryForm.poolStatus || undefined,
      orderNo: queryForm.orderNo || undefined,
      page: page.value,
      pageSize: pageSize.value,
    });
    list.value = res.data.list || [];
    total.value = res.data.total || 0;
  } finally {
    loading.value = false;
  }
}

function handleSearch() {
  page.value = 1;
  fetchData();
}

function resetQuery() {
  queryForm.channel = '';
  queryForm.poolStatus = '';
  queryForm.orderNo = '';
  handleSearch();
}

async function markStatus(row: CarryOverOrder, status: 'OPEN' | 'RESOLVED' | 'REMOVED') {
  await updateCarryOverOrder(row.id, {
    poolStatus: status,
    resolvedPeriod: status === 'OPEN' ? '' : row.lastPeriod,
  });
  ElMessage.success('状态已更新');
  await fetchData();
}

onMounted(fetchData);
</script>
