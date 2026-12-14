<template>
  <div class="rpa-popup-root">
    <div class="rpa-popup-bar">
      <div class="bar-left">
        <el-tag v-if="task" size="small" :type="task.status === 'WAITING_CAPTCHA' ? 'warning' : 'success'">
          {{ task.status === 'WAITING_CAPTCHA' ? '自动求解未过（可人工兜底）' : task.status === 'SUCCESS' ? '已完成' : '执行中' }}
        </el-tag>
        <span class="step-text">{{ task?.currentStep || '正在连接实时画面...' }}</span>
      </div>
      <div class="bar-right">
        <el-button
          v-if="task && ['WAITING_CAPTCHA', 'WAITING_SMS'].includes(task.status)"
          size="small"
          type="warning"
          @click="handleAutoSolve"
        >
          自动再过一次滑块
        </el-button>
        <el-button
          v-if="task && ['WAITING_CAPTCHA', 'WAITING_SMS'].includes(task.status)"
          size="small"
          type="primary"
          @click="handleResume"
        >
          继续自动执行
        </el-button>
        <el-button size="small" @click="reloadStream">重连画面</el-button>
        <el-button size="small" type="danger" plain @click="closeWindow">关闭窗口</el-button>
      </div>
    </div>

    <div class="rpa-stage" @wheel.prevent="onWheel">
      <img
        ref="imgRef"
        :src="streamUrl"
        class="rpa-stream-img"
        draggable="false"
        @mousedown.prevent="onMouseDown"
        @mousemove.prevent="onMouseMove"
        @mouseup.prevent="onMouseUp"
        @mouseleave="onMouseLeave"
        @error="onStreamError"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import { ElMessage } from 'element-plus';
import { getRpaTask, interactRpaTask, resumeRpaTask, solveRpaTaskSlider } from '@/api/reconciliation';
import { buildApiUrl } from '@/api/request';

const route = useRoute();
const taskId = String(route.params.taskId || '');
const imgRef = ref<HTMLImageElement | null>(null);
const task = ref<any>(null);
const streamKey = ref(Date.now());
const streamUrl = ref(buildApiUrl(`/rpa/tasks/${taskId}/stream?t=${streamKey.value}`));

let isMouseDown = false;
let lastMoveSent = 0;
let pollTimer: number | null = null;
let wasWaitingCaptcha = false;

function mapCoords(e: MouseEvent): { x: number; y: number } | null {
  const img = imgRef.value;
  if (!img) return null;
  const rect = img.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const x = Math.max(0, Math.min(1280, Math.round(((e.clientX - rect.left) / rect.width) * 1280)));
  const y = Math.max(0, Math.min(760, Math.round(((e.clientY - rect.top) / rect.height) * 760)));
  return { x, y };
}

function onMouseDown(e: MouseEvent) {
  const pt = mapCoords(e);
  if (!pt) return;
  isMouseDown = true;
  lastMoveSent = Date.now();
  interactRpaTask(taskId, { type: 'mousedown', x: pt.x, y: pt.y }).catch(() => {});
}

function onMouseMove(e: MouseEvent) {
  if (!isMouseDown) return;
  const now = Date.now();
  if (now - lastMoveSent < 28) return;
  lastMoveSent = now;
  const pt = mapCoords(e);
  if (!pt) return;
  interactRpaTask(taskId, { type: 'mousemove', x: pt.x, y: pt.y }).catch(() => {});
}

function onMouseUp(e: MouseEvent) {
  if (!isMouseDown) return;
  isMouseDown = false;
  const pt = mapCoords(e);
  interactRpaTask(taskId, { type: 'mouseup', x: pt?.x, y: pt?.y }).catch(() => {});
}

function onMouseLeave(e: MouseEvent) {
  if (isMouseDown) {
    onMouseUp(e);
  }
}

function onWheel(e: WheelEvent) {
  interactRpaTask(taskId, { type: 'wheel', deltaY: e.deltaY }).catch(() => {});
}

function reloadStream() {
  streamKey.value = Date.now();
  streamUrl.value = buildApiUrl(`/rpa/tasks/${taskId}/stream?t=${streamKey.value}`);
}

let retryCount = 0;
function onStreamError() {
  if (retryCount < 15) {
    retryCount += 1;
    setTimeout(reloadStream, 1000);
  }
}

async function handleResume() {
  await resumeRpaTask(taskId);
  ElMessage.success('已通知后台继续自动执行');
}

// 让后台再自动识别 + 拖动一次（正常流程无需人工，这里只是兜底）
async function handleAutoSolve() {
  ElMessage.info('正在后台自动识别缺口并拖动...');
  const res = await solveRpaTaskSlider(taskId);
  if (res.data?.solved) ElMessage.success('滑块已全自动通过，后台继续执行');
  else ElMessage.warning(res.message || '自动求解未通过，可人工拖一次');
}

function closeWindow() {
  window.close();
}

async function pollTask() {
  try {
    const res = await getRpaTask(taskId);
    task.value = res.data;
    if (res.data?.status === 'WAITING_CAPTCHA') {
      wasWaitingCaptcha = true;
    } else if (wasWaitingCaptcha && ['WAITING_SMS', 'RUNNING', 'SUCCESS'].includes(res.data?.status)) {
      ElMessage.success('验证已通过，后台正在自动继续执行，本窗口将自动关闭');
      setTimeout(() => window.close(), 1200);
    }
  } catch {
    // ignore
  }
}

onMounted(() => {
  document.title = '安全验证独立操作窗口';
  pollTask();
  pollTimer = window.setInterval(pollTask, 1500);
});

onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer);
});
</script>

<style scoped>
.rpa-popup-root {
  display: flex;
  flex-direction: column;
  width: 100vw;
  height: 100vh;
  background: #1a1d24;
  overflow: hidden;
  user-select: none;
}
.rpa-popup-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 14px;
  background: #ffffff;
  border-bottom: 1px solid #dcdfe6;
  gap: 12px;
}
.bar-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.step-text {
  font-size: 13px;
  color: #303133;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.bar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}
.rpa-stage {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  background: #14171d;
}
.rpa-stream-img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  cursor: pointer;
}
</style>
