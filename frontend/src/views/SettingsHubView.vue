<template>
  <div class="app-container">
    <div class="ruoyi-card">
      <el-tabs v-model="activeTab" type="card">
        <!-- Tab 1: 跨月遗留订单池 -->
        <el-tab-pane label="跨月遗留订单池" name="carryOver">
          <CarryOverPoolView />
        </el-tab-pane>

        <!-- Tab 2: QQ 邮箱收码配置 -->
        <el-tab-pane label="QQ 邮箱收码配置" name="email">
          <el-form :model="emailForm" label-width="120px" style="max-width: 620px; margin-top: 12px">
            <el-form-item label="IMAP 服务器">
              <el-input v-model="emailForm.imapHost" placeholder="imap.qq.com" />
            </el-form-item>
            <el-form-item label="IMAP 端口">
              <el-input-number v-model="emailForm.imapPort" :min="1" :max="65535" />
            </el-form-item>
            <el-form-item label="QQ 邮箱" required>
              <el-input v-model="emailForm.email" />
            </el-form-item>
            <el-form-item label="IMAP 授权码" required>
              <el-input v-model="emailForm.authCode" type="password" show-password />
            </el-form-item>
            <el-form-item>
              <el-button type="primary" :loading="savingEmail" @click="handleSaveEmail">保存配置</el-button>
              <el-button type="success" plain :loading="testingEmail" @click="handleTestEmail">
                测试连通并查看最近验证码
              </el-button>
            </el-form-item>
          </el-form>

          <div v-if="recentEmails.length > 0" style="margin-top: 16px">
            <div class="section-title">最近转发短信预览</div>
            <el-table :data="recentEmails" border stripe size="small">
              <el-table-column prop="date" label="接收时间" width="185" />
              <el-table-column prop="subject" label="主题" min-width="160" show-overflow-tooltip />
              <el-table-column prop="snippet" label="短信摘要" min-width="260" show-overflow-tooltip />
              <el-table-column label="提取码" width="110" align="center">
                <template #default="{ row }">
                  <el-tag v-if="row.extractedCode" type="success" size="small">{{ row.extractedCode }}</el-tag>
                  <span v-else class="text-muted">-</span>
                </template>
              </el-table-column>
            </el-table>
          </div>
        </el-tab-pane>

        <!-- Tab 3: 电商平台账号配置 -->
        <el-tab-pane label="平台店铺账号" name="accounts">
          <el-table :data="accounts" border stripe style="width: 100%; margin-top: 8px">
            <el-table-column label="电商渠道" width="120" align="center">
              <template #default="{ row }">
                <el-tag size="small" effect="plain">{{ CHANNEL_MAP[row.channel as ChannelCode] }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="店铺名称" min-width="180">
              <template #default="{ row }">
                <el-input v-model="row.shopName" size="small" />
              </template>
            </el-table-column>
            <el-table-column label="登录手机号" width="180">
              <template #default="{ row }">
                <el-input v-model="row.phone" size="small" />
              </template>
            </el-table-column>
            <el-table-column label="操作" width="100" align="center">
              <template #default="{ row }">
                <el-button type="primary" link size="small" @click="handleSaveAccount(row)">保存</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <!-- Tab 4: 核心核算规则（精简高频项） -->
        <el-tab-pane label="核算规则" name="rules">
          <el-table :data="rules" border stripe style="width: 100%; margin-top: 8px">
            <el-table-column prop="channelName" label="渠道" width="110" align="center" />
            <el-table-column label="收款匹配关键字" width="190">
              <template #default="{ row }">
                <el-input v-model="row.fundMatchKeyword" size="small" />
              </template>
            </el-table-column>
            <el-table-column label="差异容差(元)" width="140" align="center">
              <template #default="{ row }">
                <el-input-number v-model="row.diffTolerance" :min="0" :max="10" :step="0.01" :precision="2" size="small" />
              </template>
            </el-table-column>
            <el-table-column label="上月遗留仍未匹配清理（规则⑤）" width="230" align="center">
              <template #default="{ row }">
                <el-switch v-model="row.removeUnmatchedCarry" />
              </template>
            </el-table-column>
            <el-table-column label="操作" width="170" align="center">
              <template #default="{ row }">
                <el-button link type="primary" size="small" @click="handleSaveRule(row)">保存</el-button>
                <el-button link type="info" size="small" @click="handleResetRule(row.channel)">恢复默认</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { ElMessage } from 'element-plus';
import CarryOverPoolView from './CarryOverPoolView.vue';
import {
  getEmailOtpConfig,
  listChannelRules,
  listPlatformAccounts,
  resetChannelRule,
  saveEmailOtpConfig,
  savePlatformAccount,
  testEmailOtpConfig,
  updateChannelRule,
} from '@/api/reconciliation';
import { CHANNEL_MAP, type ChannelCode } from '@/types';

const route = useRoute();
const activeTab = ref('carryOver');
const savingEmail = ref(false);
const testingEmail = ref(false);
const recentEmails = ref<any[]>([]);
const accounts = ref<any[]>([]);
const rules = ref<any[]>([]);

const emailForm = reactive({
  imapHost: 'imap.qq.com',
  imapPort: 993,
  email: '',
  authCode: '',
});

async function loadConfigs() {
  const [eRes, aRes, rRes] = await Promise.all([
    getEmailOtpConfig(),
    listPlatformAccounts(),
    listChannelRules(),
  ]);
  if (eRes.data) Object.assign(emailForm, eRes.data);
  accounts.value = aRes.data || [];
  rules.value = (rRes.data || []).map((r: any) => ({ ...r, diffTolerance: Number(r.diffTolerance || 0) }));
}

async function handleSaveEmail() {
  savingEmail.value = true;
  try {
    await saveEmailOtpConfig({ ...emailForm });
    ElMessage.success('QQ 邮箱配置已保存');
  } finally {
    savingEmail.value = false;
  }
}

async function handleTestEmail() {
  testingEmail.value = true;
  try {
    const res = await testEmailOtpConfig({ ...emailForm });
    recentEmails.value = res.data.recentMessages || [];
    ElMessage.success(res.message);
  } finally {
    testingEmail.value = false;
  }
}

async function handleSaveAccount(row: any) {
  await savePlatformAccount(row.channel, {
    shopName: row.shopName,
    phone: row.phone,
    loginType: row.loginType || 'SMS_CODE',
    loginUrl: row.loginUrl,
    enabled: row.enabled ?? true,
  });
  ElMessage.success('账号配置已保存');
}

async function handleSaveRule(row: any) {
  await updateChannelRule(row.channel, row);
  ElMessage.success(`${row.channelName}规则已保存`);
}

async function handleResetRule(channel: ChannelCode) {
  await resetChannelRule(channel);
  ElMessage.success('已恢复 SOP 默认规则');
  await loadConfigs();
}

onMounted(() => {
  if (route.query.tab) {
    activeTab.value = String(route.query.tab);
  }
  loadConfigs();
});
</script>
