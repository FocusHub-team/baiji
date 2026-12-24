<template>
  <div class="login-page">
    <div class="login-box">
      <div class="login-header">
        <el-icon :size="28" color="#409EFF"><DocumentChecked /></el-icon>
        <div>
          <h2 class="login-title">采购进项发票登记与跟进系统</h2>
          <p class="login-subtitle">舒氧财务中后台 · 飞书审批与多维表格协同</p>
        </div>
      </div>

      <el-form ref="formRef" :model="form" :rules="rules" label-position="top" @keyup.enter="handleLogin">
        <el-form-item label="账号" prop="username">
          <el-input v-model="form.username" placeholder="请输入登录账号" prefix-icon="User" clearable />
        </el-form-item>
        <el-form-item label="密码" prop="password">
          <el-input
            v-model="form.password"
            type="password"
            placeholder="请输入登录密码"
            prefix-icon="Lock"
            show-password
          />
        </el-form-item>
        <el-form-item style="margin-top: 22px">
          <el-button type="primary" :loading="loading" style="width: 100%" @click="handleLogin">
            登 录
          </el-button>
        </el-form-item>
      </el-form>

      <div class="login-tip">默认初始账号：admin / admin123</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, FormInstance } from 'element-plus';
import { authApi } from '@/api';

const router = useRouter();
const formRef = ref<FormInstance>();
const loading = ref(false);

const form = reactive({
  username: 'admin',
  password: '',
});

const rules = {
  username: [{ required: true, message: '请输入账号', trigger: 'blur' }],
  password: [{ required: true, message: '请输入密码', trigger: 'blur' }],
};

async function handleLogin() {
  if (!formRef.value) return;
  await formRef.value.validate(async (valid) => {
    if (!valid) return;
    loading.value = true;
    try {
      const res: any = await authApi.login(form);
      localStorage.setItem('shuyang_token', res.data.token);
      localStorage.setItem('shuyang_user', JSON.stringify(res.data.user));
      ElMessage.success('登录成功');
      router.push('/dashboard');
    } finally {
      loading.value = false;
    }
  });
}
</script>

<style scoped>
.login-page {
  width: 100%;
  height: 100vh;
  background-color: #2d3a4b;
  display: flex;
  align-items: center;
  justify-content: center;
}

.login-box {
  width: 400px;
  background: #ffffff;
  border-radius: 4px;
  padding: 32px 34px 26px;
  border: 1px solid #dcdfe6;
}

.login-header {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 24px;
  padding-bottom: 16px;
  border-bottom: 1px solid #ebeef5;
}

.login-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: #303133;
}

.login-subtitle {
  margin: 4px 0 0;
  font-size: 12px;
  color: #909399;
}

.login-tip {
  text-align: center;
  font-size: 12px;
  color: #909399;
  margin-top: 8px;
}
</style>
