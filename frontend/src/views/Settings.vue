<template>
  <div class="app-page" v-loading="loading">
    <div class="ry-card">
      <el-tabs v-model="activeTab">
        <el-tab-pane label="飞书开放平台对接" name="feishu">
          <el-form :model="form" label-width="170px" style="max-width: 700px; margin-top: 10px">
            <el-form-item label="审批读取机器人 App ID">
              <el-input v-model="form['feishu.appId']" placeholder="负责拉取采购付款单审批与发票附件，如 cli_xxxx" />
            </el-form-item>
            <el-form-item label="审批读取机器人 Secret">
              <el-input v-model="form['feishu.appSecret']" type="password" show-password placeholder="审批读取机器人 App Secret" />
            </el-form-item>
            <el-form-item label="多维表格回写 App ID">
              <el-input v-model="form['feishu.bitableWriteAppId']" placeholder="负责回写多维表格（留空默认用主机器人）" />
            </el-form-item>
            <el-form-item label="多维表格回写 Secret">
              <el-input v-model="form['feishu.bitableWriteAppSecret']" type="password" show-password placeholder="多维表格回写机器人 App Secret" />
            </el-form-item>
            <el-form-item label="催票机器人 App ID">
              <el-input v-model="form['feishu.imAppId']" placeholder="负责发送飞书催票消息（留空默认用主机器人）" />
            </el-form-item>
            <el-form-item label="催票机器人 App Secret">
              <el-input v-model="form['feishu.imAppSecret']" type="password" show-password placeholder="催票专用机器人 App Secret" />
            </el-form-item>
            <el-form-item label="采购付款单审批 Code">
              <el-input v-model="form['feishu.approvalCode']" placeholder="审批定义 approval_code" />
            </el-form-item>
            <el-form-item label="多维表格 App Token">
              <el-input v-model="form['feishu.bitableAppToken']" placeholder="如 EkRFbei4IamwkAshYvHcko5fnKT" />
            </el-form-item>
            <el-form-item label="多维表格 Table ID">
              <el-input v-model="form['feishu.bitableTableId']" placeholder="点击下方测试连接可自动获取表列表" />
            </el-form-item>
            <el-form-item label="自动回写多维表格">
              <el-switch v-model="autoWriteBack" active-text="开启" inactive-text="关闭" />
            </el-form-item>
            <el-form-item>
              <el-button type="primary" :loading="saving" @click="handleSave">保存配置</el-button>
              <el-button :loading="testing" @click="handleTestFeishu">测试飞书连通性</el-button>
            </el-form-item>
          </el-form>

          <el-alert
            v-if="testResult"
            :type="testResult.bitableOk ? 'success' : 'warning'"
            :closable="false"
            style="max-width: 700px; margin-top: 10px"
            :title="testResult.bitableOk ? '飞书凭证与多维表格连接正常' : `连接结果：Token正常，多维表格：${testResult.bitableError || '未配置'}`"
          >
            <div v-if="testResult.bitableTables?.length" style="margin-top: 6px; font-size: 12px">
              检测到的数据表：
              <span v-for="t in testResult.bitableTables" :key="t.tableId" style="margin-right: 12px">
                {{ t.name }} (<code>{{ t.tableId }}</code>)
              </span>
            </div>
          </el-alert>
        </el-tab-pane>

        <el-tab-pane label="每周催票与定时调度" name="reminder">
          <el-form :model="form" label-width="170px" style="max-width: 720px; margin-top: 10px">
            <el-form-item label="定时调度状态">
              <el-tag :type="scheduler.running ? 'success' : 'info'">
                {{ scheduler.running ? `运行中 · ${scheduler.mode === 'SYSTEMD_TIMER' ? '总控 systemd.timer' : '进程内 node-cron'}` : '已停用' }}
              </el-tag>
              <span style="margin-left: 10px; font-size: 12px; color: #909399">
                {{ cronHumanPreview }}
              </span>
            </el-form-item>
            <el-form-item label="启用定时自动执行">
              <el-switch v-model="cronEnabled" active-text="启用" inactive-text="停用" />
            </el-form-item>
            <el-form-item label="执行星期">
              <el-checkbox-group v-model="selectedWeekdays" @change="syncCronFromVisual">
                <el-checkbox value="1">周一</el-checkbox>
                <el-checkbox value="2">周二</el-checkbox>
                <el-checkbox value="3">周三</el-checkbox>
                <el-checkbox value="4">周四</el-checkbox>
                <el-checkbox value="5">周五</el-checkbox>
                <el-checkbox value="6">周六</el-checkbox>
                <el-checkbox value="0">周日</el-checkbox>
              </el-checkbox-group>
            </el-form-item>
            <el-form-item label="执行时间（上海时区）">
              <el-time-picker
                v-model="selectedTime"
                format="HH:mm"
                value-format="HH:mm"
                placeholder="选择时间"
                style="width: 150px"
                @change="syncCronFromVisual"
              />
              <span style="margin-left: 12px; font-size: 12px; color: #909399">
                对应 Cron：<code>{{ form['reminder.cronExpression'] }}</code>
              </span>
            </el-form-item>
            <el-form-item label="重复提醒间隔（天）">
              <el-input-number v-model="intervalDays" :min="1" :max="60" />
            </el-form-item>
            <el-form-item label="飞书催票固定话术">
              <el-input v-model="form['reminder.messageTemplate']" type="textarea" :rows="3" />
            </el-form-item>
            <el-form-item>
              <el-button type="primary" :loading="saving" @click="handleSave">保存并重载定时任务</el-button>
            </el-form-item>
          </el-form>
        </el-tab-pane>

        <el-tab-pane label="发票 OCR / AI 识别配置" name="ocr">
          <el-alert
            type="info"
            :closable="false"
            style="max-width: 700px; margin-bottom: 14px"
            title="开启 DeepSeek（deepseek-chat）后，PDF 与图片（经 RapidOCR 本地识图）文本将交由 DeepSeek 进行高精度结构化提取与会计校验；未开启时使用纯本地正则解析。"
          />
          <el-form :model="form" label-width="170px" style="max-width: 700px">
            <el-form-item label="启用 AI 精提取">
              <el-switch v-model="ocrEnabled" active-text="启用" inactive-text="关闭" />
            </el-form-item>
            <el-form-item label="API Base URL">
              <el-input v-model="form['ocr.apiBaseUrl']" placeholder="https://api.deepseek.com/v1（兼容 OpenAI 格式）" />
            </el-form-item>
            <el-form-item label="API Key">
              <el-input v-model="form['ocr.apiKey']" type="password" show-password />
            </el-form-item>
            <el-form-item label="模型名称">
              <el-input v-model="form['ocr.model']" placeholder="deepseek-chat / gpt-4o-mini / qwen-vl-max" />
            </el-form-item>
            <el-form-item>
              <el-button type="primary" :loading="saving" @click="handleSave">保存配置</el-button>
            </el-form-item>
          </el-form>
        </el-tab-pane>
      </el-tabs>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { settingsApi } from '@/api';

const activeTab = ref('feishu');
const loading = ref(false);
const saving = ref(false);
const testing = ref(false);
const testResult = ref<any>(null);
const scheduler = ref<any>({ running: false, mode: 'NODE_CRON', cronExpression: '30 9 * * 5' });
const form = reactive<Record<string, string>>({});
const selectedWeekdays = ref<string[]>(['5']);
const selectedTime = ref<string>('09:30');

const weekdayLabelMap: Record<string, string> = {
  '1': '周一',
  '2': '周二',
  '3': '周三',
  '4': '周四',
  '5': '周五',
  '6': '周六',
  '0': '周日',
};

const cronHumanPreview = computed(() => {
  const days = selectedWeekdays.value.map((d) => weekdayLabelMap[d]).filter(Boolean).join('、') || '每周五';
  return `每${days} ${selectedTime.value || '09:30'} 自动执行同步回填 + 合并催票`;
});

function parseCronToVisual(expr?: string) {
  const parts = String(expr || '30 9 * * 5').trim().split(/\s+/);
  if (parts.length === 5) {
    const mm = parts[0].padStart(2, '0');
    const hh = parts[1].padStart(2, '0');
    selectedTime.value = `${hh}:${mm}`;
    const dow = parts[4];
    selectedWeekdays.value = dow === '*' ? ['1', '2', '3', '4', '5', '6', '0'] : dow.split(',').filter(Boolean);
  }
}

function syncCronFromVisual() {
  const [hh, mm] = (selectedTime.value || '09:30').split(':');
  const dow = selectedWeekdays.value.length ? selectedWeekdays.value.join(',') : '5';
  form['reminder.cronExpression'] = `${Number(mm || 0)} ${Number(hh || 9)} * * ${dow}`;
}

const autoWriteBack = computed({
  get: () => (form['feishu.autoWriteBack'] ?? 'true') === 'true',
  set: (v: boolean) => {
    form['feishu.autoWriteBack'] = v ? 'true' : 'false';
  },
});

const cronEnabled = computed({
  get: () => (form['reminder.cronEnabled'] ?? 'true') === 'true',
  set: (v: boolean) => {
    form['reminder.cronEnabled'] = v ? 'true' : 'false';
  },
});

const ocrEnabled = computed({
  get: () => (form['ocr.enabled'] ?? 'false') === 'true',
  set: (v: boolean) => {
    form['ocr.enabled'] = v ? 'true' : 'false';
  },
});

const intervalDays = computed({
  get: () => Number(form['reminder.intervalDays'] || 7),
  set: (v: number) => {
    form['reminder.intervalDays'] = String(v || 7);
  },
});

async function fetchSettings() {
  loading.value = true;
  try {
    const res: any = await settingsApi.get();
    Object.assign(form, res.data.settings || {});
    scheduler.value = res.data.scheduler || {};
    parseCronToVisual(form['reminder.cronExpression']);
  } finally {
    loading.value = false;
  }
}

async function handleSave() {
  saving.value = true;
  try {
    const res: any = await settingsApi.save(form);
    scheduler.value = res.data?.scheduler || scheduler.value;
    ElMessage.success(res.message || '配置已保存');
  } finally {
    saving.value = false;
  }
}

async function handleTestFeishu() {
  await handleSave();
  testing.value = true;
  try {
    const res: any = await settingsApi.testFeishu();
    testResult.value = res.data;
    ElMessage.success('飞书连通性测试完成');
  } finally {
    testing.value = false;
  }
}

onMounted(fetchSettings);
</script>
