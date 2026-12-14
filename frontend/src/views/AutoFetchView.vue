<template>
  <div class="app-container">
    <div class="ruoyi-card">
      <el-tabs v-model="activeTab" type="card">
        <!-- Tab 1: 一键自动抓数与实时日志 -->
        <el-tab-pane label="一键自动抓数" name="fetch">
          <div class="ruoyi-toolbar" style="margin-top: 8px">
            <el-form :inline="true" :model="fetchForm">
              <el-form-item label="目标渠道">
                <el-select v-model="fetchForm.channel" style="width: 150px">
                  <el-option label="有赞平台（舒氧旗舰店）" value="YOUZAN" />
                  <el-option label="快手（舒氧渐佳专卖店）" value="KUAISHOU" />
                  <el-option label="小红书（舒氧旗舰店）" value="XIAOHONGSHU" />
                </el-select>
              </el-form-item>
              <el-form-item label="核算月份">
                <el-date-picker
                  v-model="fetchForm.period"
                  type="month"
                  value-format="YYYY-MM"
                  placeholder="选择月份"
                  style="width: 150px"
                />
              </el-form-item>
              <el-form-item>
                <el-button
                  type="primary"
                  :loading="starting"
                  :disabled="hasActiveTask"
                  :icon="VideoPlay"
                  @click="handleStartFetch"
                >
                  {{ hasActiveTask ? '当前有平台正在抓数中...' : '启动自动抓数（单平台）' }}
                </el-button>
                <el-upload
                  :show-file-list="false"
                  accept=".xlsx,.xls"
                  :before-upload="handleImportCarryOver"
                  style="display: inline-block; margin: 0 8px"
                >
                  <el-button :loading="importingCarryOver" :icon="Upload">
                    导入上月人工表（结转底表）
                  </el-button>
                </el-upload>
                <el-button :icon="Refresh" @click="loadTasks">刷新任务</el-button>
              </el-form-item>
            </el-form>
          </div>

          <el-alert
            type="info"
            :closable="false"
            show-icon
            style="margin-bottom: 14px"
            title="全自动静默运行：点击启动后后端将按 SOP 自动静默执行「登录 → QQ邮箱收码 → 滑块自动通过 → 导出全部报表 → 自动解压/解密入库 → 三单自动勾稽」并实时推进进度条；滑块由后端自动识别缺口并回放真人轨迹拖动通过，无需人工；只有自动求解连续失败时才会弹出可操作窗口让你补一次。"
          />

          <el-table :data="tasks" border stripe style="width: 100%">
            <el-table-column prop="period" label="核算月份" width="105" align="center" />
            <el-table-column label="渠道" width="105" align="center">
              <template #default="{ row }">
                <el-tag size="small" effect="plain">{{ CHANNEL_MAP[row.channel as ChannelCode] }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="任务状态" width="130" align="center">
              <template #default="{ row }">
                <el-tag size="small" :type="taskStatusType(row.status)">
                  {{ taskStatusLabel(row.status) }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column label="执行进度" width="180" align="center">
              <template #default="{ row }">
                <el-progress
                  :percentage="calcTaskProgress(row)"
                  :status="row.status === 'SUCCESS' ? 'success' : row.status === 'FAILED' ? 'exception' : undefined"
                  :stroke-width="10"
                />
              </template>
            </el-table-column>
            <el-table-column prop="currentStep" label="当前步骤 / 结果" min-width="220" show-overflow-tooltip />
            <el-table-column label="已自动入库报表" min-width="200">
              <template #default="{ row }">
                <template v-if="Array.isArray(row.downloadedJson) && row.downloadedJson.length > 0">
                  <el-tag
                    v-for="d in row.downloadedJson"
                    :key="d.fileType"
                    size="small"
                    type="success"
                    style="margin-right: 6px"
                  >
                    {{ d.fileType }} ({{ d.count }}条)
                  </el-tag>
                </template>
                <span v-else class="text-muted">等待下载</span>
              </template>
            </el-table-column>
            <el-table-column label="操作" width="260" align="center" fixed="right">
              <template #default="{ row }">
                <el-button
                  v-if="['WAITING_CAPTCHA', 'WAITING_SMS'].includes(row.status)"
                  link
                  type="warning"
                  size="small"
                  @click="openRpaPopupWindow(row.id)"
                >
                  弹出操作窗口
                </el-button>
                <el-button link type="primary" size="small" @click="openLogDrawer(row)">执行日志</el-button>
                <el-button
                  v-if="['WAITING_SMS', 'WAITING_CAPTCHA'].includes(row.status)"
                  link
                  type="success"
                  size="small"
                  @click="handleResumeTask(row.id)"
                >
                  继续执行
                </el-button>
                <el-button
                  v-if="['RUNNING', 'WAITING_SMS', 'WAITING_CAPTCHA'].includes(row.status)"
                  link
                  type="danger"
                  size="small"
                  @click="handleCancelTask(row.id)"
                >
                  停止
                </el-button>
                <el-button
                  v-if="row.batchId && row.status === 'SUCCESS'"
                  link
                  type="success"
                  size="small"
                  @click="exportBatchExcel(row.batchId)"
                >
                  导出Excel
                </el-button>
                <el-button
                  v-if="row.batchId"
                  link
                  type="primary"
                  size="small"
                  @click="router.push({ path: '/summary', query: { batchId: row.batchId } })"
                >
                  汇总
                </el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <!-- Tab 2: QQ 邮箱自动收码配置 -->
        <el-tab-pane label="QQ 邮箱收码配置" name="email">
          <el-form :model="emailForm" label-width="140px" style="max-width: 680px; margin-top: 12px">
            <el-form-item label="IMAP 服务器">
              <el-input v-model="emailForm.imapHost" placeholder="imap.qq.com" />
            </el-form-item>
            <el-form-item label="IMAP 端口">
              <el-input-number v-model="emailForm.imapPort" :min="1" :max="65535" />
            </el-form-item>
            <el-form-item label="QQ 邮箱地址" required>
              <el-input v-model="emailForm.email" placeholder="例如：1249252880@qq.com" />
            </el-form-item>
            <el-form-item label="邮箱授权码" required>
              <el-input v-model="emailForm.authCode" type="password" show-password placeholder="QQ 邮箱 IMAP/SMTP 授权码" />
            </el-form-item>
            <el-form-item label="匹配关键字">
              <el-input v-model="emailForm.subjectHints" placeholder="验证码,短信,转发,有赞,快手,小红书" />
            </el-form-item>
            <el-form-item>
              <el-button type="primary" :loading="savingEmail" @click="handleSaveEmail">保存配置</el-button>
              <el-button type="success" plain :loading="testingEmail" @click="handleTestEmail">
                测试连通并查看最近转发短信
              </el-button>
            </el-form-item>
          </el-form>

          <div v-if="recentEmails.length > 0" style="margin-top: 18px">
            <div class="section-title">收件箱最近邮件预览（验证自动提取码效果）</div>
            <el-table :data="recentEmails" border stripe size="small">
              <el-table-column prop="date" label="接收时间" width="185" />
              <el-table-column prop="subject" label="邮件主题" min-width="180" show-overflow-tooltip />
              <el-table-column prop="snippet" label="正文摘要" min-width="260" show-overflow-tooltip />
              <el-table-column label="自动提取验证码" width="130" align="center">
                <template #default="{ row }">
                  <el-tag v-if="row.extractedCode" type="success" size="small">{{ row.extractedCode }}</el-tag>
                  <span v-else class="text-muted">未识别</span>
                </template>
              </el-table-column>
            </el-table>
          </div>
        </el-tab-pane>

        <!-- Tab 3: 电商平台店铺账号配置 -->
        <el-tab-pane label="电商平台账号配置" name="accounts">
          <el-table :data="accounts" border stripe style="width: 100%; margin-top: 8px">
            <el-table-column label="电商渠道" width="120" align="center">
              <template #default="{ row }">
                <el-tag size="small" effect="plain">{{ CHANNEL_MAP[row.channel as ChannelCode] }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="店铺名称" min-width="160">
              <template #default="{ row }">
                <el-input v-model="row.shopName" size="small" />
              </template>
            </el-table-column>
            <el-table-column label="登录手机号" width="160">
              <template #default="{ row }">
                <el-input v-model="row.phone" size="small" />
              </template>
            </el-table-column>
            <el-table-column label="登录入口 URL" min-width="260">
              <template #default="{ row }">
                <el-input v-model="row.loginUrl" size="small" />
              </template>
            </el-table-column>
            <el-table-column label="操作" width="100" align="center">
              <template #default="{ row }">
                <el-button type="primary" link size="small" @click="handleSaveAccount(row)">保存</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </div>

    <!-- 实时执行日志与任务控制抽屉（不再内置卡顿的远程截图画面，有赞滑块直接在桌面独立 Chrome 窗口操作） -->
    <el-drawer
      v-model="logDrawerVisible"
      title="实时执行日志与任务控制"
      size="560px"
      destroy-on-close
      @closed="stopScreenPolling"
    >
      <template v-if="activeTask">
        <el-alert
          v-if="activeTask.status === 'WAITING_CAPTCHA'"
          type="warning"
          :closable="false"
          show-icon
          style="margin-bottom: 12px"
          :title="
            activeTask.currentStep?.includes('滑块')
              ? '滑块默认已由后台全自动识别缺口 + 真人轨迹拖动通过；当前这一轮自动求解未过（多数是缺口识别置信度不足）。可点「自动再过一次滑块」，仍不行再在弹出的独立窗口里人工补一次。'
              : `${activeTask.currentStep || '等待人工协助'} — 如已完成窗口内操作，可点击下方「继续自动执行」。`
          "
        />

        <div class="drawer-actions">
          <el-button
            v-if="activeTask.status === 'WAITING_CAPTCHA'"
            size="small"
            type="warning"
            :loading="solvingSlider"
            @click="handleAutoSolveSlider(activeTask.id)"
          >
            自动再过一次滑块
          </el-button>
          <el-button
            v-if="['WAITING_SMS', 'WAITING_CAPTCHA'].includes(activeTask.status)"
            size="small"
            type="primary"
            :loading="resumingTask"
            @click="handleResumeTask(activeTask.id)"
          >
            继续自动执行
          </el-button>
          <el-button
            v-if="['RUNNING', 'WAITING_SMS', 'WAITING_CAPTCHA'].includes(activeTask.status)"
            size="small"
            type="success"
            :loading="fetchingOtp"
            @click="handleFetchOtp"
          >
            QQ邮箱取码并填入
          </el-button>
          <el-button
            v-if="activeTask.batchId"
            size="small"
            type="primary"
            plain
            :loading="reconcilingNow"
            @click="handleReconcileNow"
          >
            立即执行三单勾稽
          </el-button>
          <el-button
            v-if="['RUNNING', 'WAITING_SMS', 'WAITING_CAPTCHA'].includes(activeTask.status)"
            size="small"
            type="danger"
            plain
            @click="handleCancelTask(activeTask.id)"
          >
            停止任务
          </el-button>
        </div>

        <el-descriptions :column="1" border size="small" style="margin-bottom: 12px">
          <el-descriptions-item label="渠道 / 账期">
            {{ CHANNEL_MAP[activeTask.channel as ChannelCode] }} · {{ activeTask.period }}
          </el-descriptions-item>
          <el-descriptions-item label="当前状态">
            <el-tag size="small" :type="taskStatusType(activeTask.status)">
              {{ taskStatusLabel(activeTask.status) }}
            </el-tag>
          </el-descriptions-item>
          <el-descriptions-item label="当前步骤">{{ activeTask.currentStep }}</el-descriptions-item>
          <el-descriptions-item label="已捕获入库">
            <template v-if="Array.isArray(activeTask.downloadedJson) && activeTask.downloadedJson.length > 0">
              <el-tag
                v-for="d in activeTask.downloadedJson"
                :key="d.fileType"
                size="small"
                type="success"
                style="margin-right: 4px"
              >
                {{ d.fileType }}({{ d.count }})
              </el-tag>
            </template>
            <span v-else class="text-muted">等待导出下载</span>
          </el-descriptions-item>
        </el-descriptions>

        <div class="log-box" style="height: calc(100vh - 320px)">
          <div v-for="(item, idx) in activeTask.logsJson || []" :key="idx" class="log-line">
            <span class="log-time">[{{ item.time }}]</span>
            <span class="log-msg">{{ item.message }}</span>
          </div>
        </div>
      </template>
    </el-drawer>

    <!-- 抓数前确认弹窗：询问是否导入上月人工表（结转底表），支持有赞 / 快手 / 小红书 -->
    <el-dialog
      v-model="carryDialogVisible"
      :title="`${currentChannelName} ${fetchForm.period} 抓数前确认`"
      width="520px"
      :close-on-click-modal="false"
    >
      <div style="line-height: 1.7; color: #303133; margin-bottom: 14px">
        是否需要先导入上月（<b>{{ prevPeriodLabel }}</b>）{{ currentChannelName }}人工参考表作为结转底表？
        <div style="font-size: 12px; color: #606266; margin-top: 6px">
          • 导入后将自动锁定本期《汇总》期初应收账款余额与期初资金余额，并把上月未收款/未发货订单复制到本期《发货v收款》{{ carryColumnHint }}，再立即开始自动抓数。<br />
          • 若本期已导入过或只需按系统库内数据承接，可直接点「不需要，直接开始抓数」。
        </div>
      </div>

      <el-upload
        ref="carryUploadRef"
        drag
        action="#"
        :auto-upload="false"
        :limit="1"
        accept=".xlsx,.xls"
        :on-change="handleCarryDialogFileChange"
        :on-remove="handleCarryDialogFileRemove"
        :on-exceed="handleCarryDialogFileExceed"
      >
        <div style="padding: 12px 0">
          <div style="font-size: 14px; color: #409eff; font-weight: 500">点击选择或拖拽上月人工表（.xlsx）到此处</div>
          <div style="font-size: 12px; color: #909399; margin-top: 6px">
            例如：{{ carryFileHint }}
          </div>
        </div>
      </el-upload>

      <template #footer>
        <el-button :disabled="carryDialogSubmitting" @click="carryDialogVisible = false">取消</el-button>
        <el-button :loading="starting && !selectedCarryFile" :disabled="carryDialogSubmitting" @click="handleStartWithoutCarry">
          不需要，直接开始抓数
        </el-button>
        <el-button
          type="primary"
          :loading="carryDialogSubmitting"
          :disabled="!selectedCarryFile"
          @click="handleImportAndStartFetch"
        >
          导入并开始抓数
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage, ElNotification } from 'element-plus';
import { Refresh, Upload, VideoPlay } from '@element-plus/icons-vue';
import {
  cancelRpaTask,
  fetchOtpForRpaTask,
  getEmailOtpConfig,
  getRpaScreenUrl,
  getRpaTask,
  getSummaryExportUrl,
  importCarryOverByPeriod,
  interactRpaTask,
  listPlatformAccounts,
  listRpaTasks,
  navigateRpaPreset,
  reconcileRpaTaskNow,
  resumeRpaTask,
  saveEmailOtpConfig,
  savePlatformAccount,
  solveRpaTaskSlider,
  startRpaFetch,
  testEmailOtpConfig,
} from '@/api/reconciliation';
import { CHANNEL_MAP, type ChannelCode } from '@/types';

const router = useRouter();
const activeTab = ref('fetch');
const starting = ref(false);
const importingCarryOver = ref(false);
const carryDialogVisible = ref(false);
const carryDialogSubmitting = ref(false);
const selectedCarryFile = ref<File | null>(null);
const carryUploadRef = ref<any>(null);
const savingEmail = ref(false);
const testingEmail = ref(false);

const fetchForm = reactive({
  channel: 'YOUZAN' as ChannelCode,
  period: '2026-11',
});

const emailForm = reactive({
  imapHost: 'imap.qq.com',
  imapPort: 993,
  email: '',
  authCode: '',
  subjectHints: '验证码,短信,转发,有赞,快手,小红书',
});

const recentEmails = ref<any[]>([]);
const accounts = ref<any[]>([]);
const tasks = ref<any[]>([]);
const hasActiveTask = computed(() =>
  tasks.value.some((t) => ['RUNNING', 'WAITING_SMS', 'WAITING_CAPTCHA'].includes(t.status))
);
const logDrawerVisible = ref(false);
const activeTask = ref<any>(null);
const screenImgRef = ref<HTMLImageElement | null>(null);
const screenSrc = ref('');
const screenError = ref(false);
const gotoUrl = ref('');
const typeText = ref('');
const fetchingOtp = ref(false);
const reconcilingNow = ref(false);
const resumingTask = ref(false);
const solvingSlider = ref(false);
let dragStart: { x: number; y: number } | null = null;
let dragPoints: Array<{ x: number; y: number }> = [];
let lastMoveTime = 0;
let pollTimer: number | null = null;
let screenTimer: number | null = null;

async function handleImportCarryOver(file: File) {
  if (!fetchForm.channel || !fetchForm.period) {
    ElMessage.warning('请先选择目标渠道和核算月份');
    return false;
  }
  importingCarryOver.value = true;
  try {
    const res = await importCarryOverByPeriod(fetchForm.channel, fetchForm.period, file);
    ElNotification.success({
      title: `已导入 ${res.data.originPeriod} 人工结转底表`,
      message: `${res.message}${res.data.reconciled ? '（已自动重跑勾稽）' : '（后续启动抓数将直接承接该底表）'}`,
      duration: 6000,
    });
    await loadTasks();
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.message || err?.message || '导入上月人工表失败');
  } finally {
    importingCarryOver.value = false;
  }
  return false;
}

function taskStatusLabel(status: string) {
  const map: Record<string, string> = {
    PENDING: '排队中',
    RUNNING: '执行中',
    WAITING_SMS: '等待收码',
    WAITING_CAPTCHA: '等待人工验证',
    SUCCESS: '已完成',
    FAILED: '失败',
    CANCELLED: '已停止',
  };
  return map[status] || status;
}

function taskStatusType(status: string): 'success' | 'danger' | 'warning' | 'info' | 'primary' {
  if (status === 'SUCCESS') return 'success';
  if (status === 'FAILED') return 'danger';
  if (status === 'WAITING_CAPTCHA' || status === 'WAITING_SMS') return 'warning';
  if (status === 'RUNNING') return 'primary';
  return 'info';
}

function calcTaskProgress(row: any): number {
  if (typeof row.progress === 'number') return row.progress;
  if (row.status === 'SUCCESS') return 100;
  if (row.status === 'CANCELLED') return 0;
  return 15;
}

const autoPoppedTaskIds = new Set<string>();

async function loadAll() {
  const [eRes, aRes, tRes] = await Promise.all([
    getEmailOtpConfig(),
    listPlatformAccounts(),
    listRpaTasks(),
  ]);
  if (eRes.data) {
    Object.assign(emailForm, eRes.data);
  }
  accounts.value = aRes.data || [];
  tasks.value = tRes.data || [];
}

function openRpaPopupWindow(taskId: string) {
  const w = 1160;
  const h = 760;
  const left = Math.max(0, Math.round((window.screen.width - w) / 2));
  const top = Math.max(0, Math.round((window.screen.height - h) / 2));
  const win = window.open(
    `./#/rpa-window/${taskId}`,
    `rpa_win_${taskId}`,
    `width=${w},height=${h},left=${left},top=${top},menubar=no,toolbar=no,location=no,status=no,resizable=yes`
  );
  if (!win) {
    ElMessage.warning('浏览器拦截了自动弹窗，请点击操作列的「弹出操作窗口」按钮手动打开');
  } else {
    win.focus();
  }
}

async function loadTasks() {
  const res = await listRpaTasks();
  tasks.value = res.data || [];

  // 若任一任务触发了滑块/安全验证（WAITING_CAPTCHA），按「任务ID+当前步骤」去重，确保同一任务遇到第二次滑块也能自动弹出！
  const needCaptcha = tasks.value.find(
    (t) => t.status === 'WAITING_CAPTCHA' && !autoPoppedTaskIds.has(`${t.id}:${t.currentStep || ''}`)
  );
  if (needCaptcha) {
    autoPoppedTaskIds.add(`${needCaptcha.id}:${needCaptcha.currentStep || ''}`);
    openRpaPopupWindow(needCaptcha.id);
    ElNotification({
      title: `${CHANNEL_MAP[needCaptcha.channel as ChannelCode]} 滑块自动求解未通过`,
      message:
        '后台已自动重试多轮仍未通过，已弹出独立操作窗口作为兜底：如被拦截请点列表中「弹出操作窗口」，人工拖一次后系统会立即自动继续跑完 SOP。也可先在日志抽屉点「自动再过一次滑块」。',
      type: 'warning',
      duration: 12000,
    });
  }

  if (activeTask.value) {
    const tRes = await getRpaTask(activeTask.value.id);
    activeTask.value = tRes.data;
  }
}

async function handleSaveEmail() {
  savingEmail.value = true;
  try {
    await saveEmailOtpConfig({ ...emailForm });
    ElMessage.success('QQ 邮箱收码配置已保存');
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
  ElMessage.success(`${CHANNEL_MAP[row.channel as ChannelCode]}账号配置已保存`);
}

const prevPeriodLabel = computed(() => {
  const [y, m] = (fetchForm.period || '').split('-').map(Number);
  if (!y || !m) return '';
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
});

const currentChannelName = computed(() => CHANNEL_MAP[fetchForm.channel] || fetchForm.channel);

const carryFileHint = computed(() => {
  const prevMonth = Number(prevPeriodLabel.value.split('-')[1]) || '';
  if (fetchForm.channel === 'KUAISHOU') return `${prevMonth}月快手资金账单汇总.xlsx`;
  if (fetchForm.channel === 'XIAOHONGSHU') return `${prevMonth}月小红书资金明细汇总.xlsx`;
  return `101235-${prevMonth}月有赞资金明细.xlsx`;
});

const carryColumnHint = computed(() => {
  if (fetchForm.channel === 'YOUZAN') return '「上月备注」列';
  return '上月结转行（月份列标为上月）';
});

function handleCarryDialogFileChange(uploadFile: any) {
  selectedCarryFile.value = uploadFile?.raw || null;
}

function handleCarryDialogFileRemove() {
  selectedCarryFile.value = null;
}

function handleCarryDialogFileExceed(files: File[]) {
  if (carryUploadRef.value && files.length > 0) {
    carryUploadRef.value.clearFiles();
    carryUploadRef.value.handleStart(files[0]);
    selectedCarryFile.value = files[0];
  }
}

async function doStartFetch() {
  starting.value = true;
  try {
    await startRpaFetch({ ...fetchForm });
    ElMessage.success('已启动后台全自动抓数，请查看下方实时进度条（滑块由后台自动识别并通过）');
    await loadTasks();
  } finally {
    starting.value = false;
  }
}

async function handleStartFetch() {
  if (hasActiveTask.value) {
    ElMessage.warning('当前已有平台正在抓数中，请等待完成或先停止后再启动下一个平台');
    return;
  }
  if (!fetchForm.period) {
    ElMessage.warning('请先选择核算月份');
    return;
  }
  // 有赞 / 快手 / 小红书每次抓数前均先询问是否需要导入上月人工参考表
  selectedCarryFile.value = null;
  carryUploadRef.value?.clearFiles?.();
  carryDialogVisible.value = true;
}

async function handleStartWithoutCarry() {
  carryDialogVisible.value = false;
  await doStartFetch();
}

async function handleImportAndStartFetch() {
  if (!selectedCarryFile.value) {
    ElMessage.warning('请先选择上月人工参考表文件');
    return;
  }
  carryDialogSubmitting.value = true;
  try {
    const res = await importCarryOverByPeriod(fetchForm.channel, fetchForm.period, selectedCarryFile.value);
    ElNotification.success({
      title: `已导入 ${res.data.originPeriod} ${currentChannelName.value}人工表`,
      message: `${res.message}，正在自动启动 ${fetchForm.period} 抓数...`,
      duration: 6000,
    });
    carryDialogVisible.value = false;
    selectedCarryFile.value = null;
    carryUploadRef.value?.clearFiles?.();
    await doStartFetch();
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.message || err?.message || '导入上月人工表失败');
  } finally {
    carryDialogSubmitting.value = false;
  }
}

async function handlePresetNav(target: 'ORDER' | 'ORDER_EXPORT' | 'FUND' | 'SETTLEMENT') {
  if (!activeTask.value) return;
  await navigateRpaPreset(activeTask.value.id, target);
  setTimeout(refreshScreenNow, 600);
}

async function handleReconcileNow() {
  if (!activeTask.value) return;
  reconcilingNow.value = true;
  try {
    const res = await reconcileRpaTaskNow(activeTask.value.id);
    ElMessage.success(res.message);
    await loadTasks();
  } finally {
    reconcilingNow.value = false;
  }
}

async function handleCancelTask(taskId: string) {
  await cancelRpaTask(taskId);
  ElMessage.info('已发送停止信号');
  await loadTasks();
}

function exportBatchExcel(batchId: string) {
  window.open(getSummaryExportUrl(batchId), '_blank');
}

function openLogDrawer(task: any) {
  activeTask.value = task;
  logDrawerVisible.value = true;
  screenError.value = false;
  refreshScreenNow();
  startScreenPolling();
}

function refreshScreenNow() {
  if (!activeTask.value) return;
  screenError.value = false;
  screenSrc.value = getRpaScreenUrl(activeTask.value.id);
}

function startScreenPolling() {
  stopScreenPolling();
  screenTimer = window.setInterval(() => {
    if (!logDrawerVisible.value || !activeTask.value) return;
    if (['RUNNING', 'WAITING_SMS', 'WAITING_CAPTCHA'].includes(activeTask.value.status)) {
      screenSrc.value = getRpaScreenUrl(activeTask.value.id);
    }
  }, 1000);
}

function stopScreenPolling() {
  if (screenTimer) {
    clearInterval(screenTimer);
    screenTimer = null;
  }
}

function mapClientToViewport(e: MouseEvent) {
  const img = screenImgRef.value;
  if (!img) return null;
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const x = Math.round(((e.clientX - rect.left) / rect.width) * 1280);
  const y = Math.round(((e.clientY - rect.top) / rect.height) * 760);
  return { x: Math.max(0, Math.min(1280, x)), y: Math.max(0, Math.min(760, y)) };
}

function onStageMouseDown(e: MouseEvent) {
  dragStart = mapClientToViewport(e);
  dragPoints = dragStart ? [dragStart] : [];
  lastMoveTime = Date.now();
}

function onStageMouseMove(e: MouseEvent) {
  if (!dragStart) return;
  const now = Date.now();
  if (now - lastMoveTime < 22) return;
  const pt = mapClientToViewport(e);
  if (pt) {
    dragPoints.push(pt);
    lastMoveTime = now;
  }
}

async function onStageMouseUp(e: MouseEvent) {
  if (!activeTask.value || !dragStart) return;
  const end = mapClientToViewport(e);
  const start = dragStart;
  const points = [...dragPoints];
  dragStart = null;
  dragPoints = [];
  if (!end) return;
  points.push(end);

  const dist = Math.hypot(end.x - start.x, end.y - start.y);
  if (dist > 10) {
    await interactRpaTask(activeTask.value.id, {
      type: 'drag',
      x: start.x,
      y: start.y,
      endX: end.x,
      endY: end.y,
      points,
    });
  } else {
    await interactRpaTask(activeTask.value.id, {
      type: 'click',
      x: end.x,
      y: end.y,
    });
  }
  setTimeout(refreshScreenNow, 250);
}

async function handleWheel(e: WheelEvent) {
  if (!activeTask.value) return;
  await interactRpaTask(activeTask.value.id, { type: 'wheel', deltaY: e.deltaY });
  setTimeout(refreshScreenNow, 250);
}

async function handleTypeText() {
  if (!activeTask.value || !typeText.value) return;
  await interactRpaTask(activeTask.value.id, { type: 'type', text: typeText.value });
  typeText.value = '';
  setTimeout(refreshScreenNow, 250);
}

async function sendKey(key: string) {
  if (!activeTask.value) return;
  await interactRpaTask(activeTask.value.id, { type: 'key', key });
  setTimeout(refreshScreenNow, 250);
}

async function handleGoto() {
  if (!activeTask.value || !gotoUrl.value.trim()) return;
  const url = gotoUrl.value.trim().startsWith('http')
    ? gotoUrl.value.trim()
    : `https://${gotoUrl.value.trim()}`;
  await interactRpaTask(activeTask.value.id, { type: 'goto', url });
  setTimeout(refreshScreenNow, 500);
}

async function handleFetchOtp() {
  if (!activeTask.value) return;
  fetchingOtp.value = true;
  try {
    const res = await fetchOtpForRpaTask(activeTask.value.id);
    ElMessage.success(res.message);
    await loadTasks();
    setTimeout(refreshScreenNow, 300);
  } finally {
    fetchingOtp.value = false;
  }
}

async function handleResumeTask(taskId: string) {
  resumingTask.value = true;
  try {
    const res = await resumeRpaTask(taskId);
    ElMessage.success(res.message || '已通知后台继续自动执行');
    await loadTasks();
    setTimeout(refreshScreenNow, 400);
  } finally {
    resumingTask.value = false;
  }
}

// 立即让后台自动过一次滑块（默认全程自动，这里只是异常时的兜底按钮）
async function handleAutoSolveSlider(taskId: string) {
  solvingSlider.value = true;
  try {
    const res = await solveRpaTaskSlider(taskId);
    if (res.data?.solved) ElMessage.success('滑块已全自动通过');
    else ElMessage.warning(res.message || '自动求解未通过，可人工补一次');
    await loadTasks();
    setTimeout(refreshScreenNow, 400);
  } finally {
    solvingSlider.value = false;
  }
}

onMounted(async () => {
  await loadAll();
  pollTimer = window.setInterval(() => {
    const hasRunning = tasks.value.some((t) =>
      ['RUNNING', 'WAITING_SMS', 'WAITING_CAPTCHA'].includes(t.status)
    );
    if (hasRunning || logDrawerVisible.value) {
      loadTasks();
    }
  }, 2000);
});

onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer);
  stopScreenPolling();
});
</script>

<style scoped lang="scss">
.console-layout {
  display: flex;
  gap: 14px;
  height: calc(100vh - 100px);
}

.browser-pane {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid #dcdfe6;
  border-radius: 2px;
  background: #f5f7fa;
  padding: 10px;
}

.browser-toolbar {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-bottom: 8px;
}

.preset-bar {
  display: flex;
  gap: 6px;
  align-items: center;
  margin-bottom: 8px;
  flex-wrap: wrap;

  .preset-label {
    font-size: 12px;
    color: #606266;
    font-weight: 500;
  }
}

.browser-stage {
  flex: 1;
  min-height: 0;
  background: #1f2329;
  border: 1px solid #303133;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  position: relative;
}

.browser-img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  cursor: crosshair;
  user-select: none;
}

.browser-empty {
  color: #c0c4cc;
  font-size: 13px;
  padding: 24px;
  text-align: center;
}

.browser-input-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  flex-wrap: wrap;
}

.stage-hint {
  font-size: 12px;
  color: #909399;
}

.log-pane {
  width: 340px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
}

.log-box {
  flex: 1;
  background: #1e242b;
  color: #e6edf3;
  border-radius: 2px;
  padding: 10px 12px;
  font-family: Consolas, 'Courier New', monospace;
  font-size: 12px;
  line-height: 1.65;
  overflow-y: auto;

  .log-line {
    margin-bottom: 4px;
    word-break: break-all;
  }

  .log-time {
    color: #8b949e;
    margin-right: 6px;
  }
}
</style>
