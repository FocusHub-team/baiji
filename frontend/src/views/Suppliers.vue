<template>
  <div class="app-page">
    <div class="ry-card">
      <div class="ry-toolbar">
        <div style="display: flex; gap: 8px; align-items: center">
          <el-input
            v-model="keyword"
            placeholder="搜索供应商名称1"
            clearable
            style="width: 240px"
            @keyup.enter="fetchList"
          />
          <el-button type="primary" icon="Search" @click="fetchList">搜索</el-button>
          <el-button type="primary" plain icon="Plus" @click="openDialog()">新增供应商选项</el-button>
        </div>
        <el-button circle icon="Refresh" @click="fetchList" />
      </div>

      <el-alert
        type="info"
        :closable="false"
        style="margin-bottom: 12px"
        title="对应 SOP 规则：从采购付款单复制供应商名称填入「供应商名称1」列时，若选项中不存在该名称，系统将自动在此字典中新建。"
      />

      <el-table :data="list" v-loading="loading" border stripe size="small">
        <el-table-column prop="id" label="ID" width="70" align="center" />
        <el-table-column label="供应商名称1" min-width="240">
          <template #default="{ row }">
            <el-tag :style="{ borderColor: row.color, color: row.color }" effect="plain">
              {{ row.name }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="remark" label="备注" min-width="200" />
        <el-table-column label="创建时间" width="165">
          <template #default="{ row }">{{ new Date(row.createdAt).toLocaleString('zh-CN', { hour12: false }) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="140" align="center">
          <template #default="{ row }">
            <el-button type="primary" link size="small" @click="openDialog(row)">编辑</el-button>
            <el-button type="danger" link size="small" @click="handleDelete(row)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <el-dialog v-model="visible" :title="editId ? '编辑供应商选项' : '新增供应商选项'" width="460px">
      <el-form :model="form" label-width="100px">
        <el-form-item label="供应商名称" required>
          <el-input v-model="form.name" placeholder="输入供应商名称" />
        </el-form-item>
        <el-form-item label="标签颜色">
          <el-color-picker v-model="form.color" />
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="form.remark" type="textarea" :rows="2" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="visible = false">取消</el-button>
        <el-button type="primary" :loading="saving" @click="handleSave">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { suppliersApi } from '@/api';

const keyword = ref('');
const list = ref<any[]>([]);
const loading = ref(false);
const visible = ref(false);
const saving = ref(false);
const editId = ref<number | null>(null);
const form = reactive({ name: '', color: '#409EFF', remark: '' });

async function fetchList() {
  loading.value = true;
  try {
    const res: any = await suppliersApi.list(keyword.value);
    list.value = res.data || [];
  } finally {
    loading.value = false;
  }
}

function openDialog(row?: any) {
  if (row) {
    editId.value = row.id;
    form.name = row.name;
    form.color = row.color || '#409EFF';
    form.remark = row.remark || '';
  } else {
    editId.value = null;
    form.name = '';
    form.color = '#409EFF';
    form.remark = '';
  }
  visible.value = true;
}

async function handleSave() {
  if (!form.name.trim()) {
    ElMessage.warning('请输入供应商名称');
    return;
  }
  saving.value = true;
  try {
    if (editId.value) {
      await suppliersApi.update(editId.value, form);
    } else {
      await suppliersApi.create(form);
    }
    ElMessage.success('保存成功');
    visible.value = false;
    await fetchList();
  } finally {
    saving.value = false;
  }
}

async function handleDelete(row: any) {
  await ElMessageBox.confirm(`确认删除供应商选项「${row.name}」？`, '删除确认', { type: 'warning' });
  await suppliersApi.remove(row.id);
  ElMessage.success('已删除');
  await fetchList();
}

onMounted(fetchList);
</script>
