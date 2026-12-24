<template>
  <div class="ry-layout" :class="{ 'embed-mode': isEmbed }">
    <!-- 独立模式：若依经典深灰蓝侧边栏 -->
    <aside v-if="!isEmbed" class="ry-sidebar" :class="{ collapsed: isCollapse }">
      <div class="ry-logo" @click="router.push('/dashboard')">
        <div class="ry-logo-badge">氧</div>
        <div v-if="!isCollapse" class="ry-logo-titles">
          <span class="ry-logo-text">舒氧财务中后台</span>
          <span class="ry-logo-sub">进项发票登记与跟进</span>
        </div>
      </div>
      <el-scrollbar class="ry-menu-scroll">
        <el-menu
          :default-active="route.path"
          :collapse="isCollapse"
          background-color="#304156"
          text-color="#bfcbd9"
          active-text-color="#ffffff"
          router
          :collapse-transition="false"
        >
          <el-menu-item index="/dashboard">
            <el-icon><DataBoard /></el-icon>
            <template #title>工作台概览</template>
          </el-menu-item>
          <el-menu-item index="/invoices">
            <el-icon><Document /></el-icon>
            <template #title>采购进项发票登记表</template>
          </el-menu-item>
          <el-menu-item index="/followup">
            <el-icon><Bell /></el-icon>
            <template #title>采购发票跟进</template>
          </el-menu-item>
          <el-menu-item index="/suppliers">
            <el-icon><OfficeBuilding /></el-icon>
            <template #title>供应商字典管理</template>
          </el-menu-item>
          <el-menu-item index="/sync-tasks">
            <el-icon><Refresh /></el-icon>
            <template #title>同步与执行日志</template>
          </el-menu-item>
          <el-menu-item index="/settings">
            <el-icon><Setting /></el-icon>
            <template #title>飞书与系统配置</template>
          </el-menu-item>
        </el-menu>
      </el-scrollbar>
    </aside>

    <!-- 右侧主体 -->
    <div class="ry-main-container">
      <!-- 总控嵌入模式：顶部单行精简子导航（无套娃侧边栏） -->
      <header v-if="isEmbed" class="embed-topbar">
        <div class="embed-nav-tabs">
          <div
            v-for="item in navItems"
            :key="item.path"
            class="embed-nav-item"
            :class="{ active: route.path === item.path }"
            @click="router.push(item.path)"
          >
            {{ item.title }}
          </div>
        </div>
        <div class="ry-navbar-right">
          <div class="cron-pill" @click="router.push('/settings')" title="点击修改定时任务配置">
            <span class="cron-dot"></span>
            <span>每周五 09:30 自动催票</span>
          </div>
          <el-button size="small" type="primary" plain :loading="syncing" @click="handleQuickSync">
            <el-icon><Refresh /></el-icon>
            <span>立即同步飞书</span>
          </el-button>
        </div>
      </header>

      <!-- 独立模式：顶部导航栏 -->
      <header v-if="!isEmbed" class="ry-navbar">
        <div class="ry-navbar-left">
          <div class="ry-hamburger" @click="isCollapse = !isCollapse" :title="isCollapse ? '展开菜单' : '收起菜单'">
            <el-icon :size="18">
              <Expand v-if="isCollapse" />
              <Fold v-else />
            </el-icon>
          </div>
          <el-breadcrumb separator="/">
            <el-breadcrumb-item :to="{ path: '/dashboard' }">首页</el-breadcrumb-item>
            <el-breadcrumb-item v-if="route.path !== '/dashboard'">
              {{ route.meta.title }}
            </el-breadcrumb-item>
          </el-breadcrumb>
        </div>

        <div class="ry-navbar-right">
          <div class="cron-pill" @click="router.push('/settings')" title="点击修改定时任务配置">
            <span class="cron-dot"></span>
            <span>每周五 09:30 自动登记与催票</span>
          </div>
          <el-button
            size="small"
            type="primary"
            plain
            :loading="syncing"
            @click="handleQuickSync"
          >
            <el-icon><Refresh /></el-icon>
            <span>立即同步飞书</span>
          </el-button>
          <el-dropdown @command="handleUserCmd">
            <span class="ry-user-dropdown">
              <el-avatar :size="26" style="background: #409eff; font-size: 12px; font-weight: 600">财</el-avatar>
              <span class="ry-user-name">财务模块</span>
              <el-icon><ArrowDown /></el-icon>
            </span>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="settings">飞书与系统配置</el-dropdown-item>
                <el-dropdown-item command="logs">查看同步日志</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
      </header>

      <!-- 若依 TagsView 多标签页（仅独立模式显示） -->
      <div v-if="!isEmbed" class="ry-tags-view">
        <div class="ry-tags-list">
          <div
            v-for="tag in visitedTags"
            :key="tag.path"
            class="ry-tag-item"
            :class="{ active: tag.path === route.path }"
            @click="router.push(tag.path)"
          >
            <span v-if="tag.path === route.path" class="ry-tag-dot"></span>
            <span>{{ tag.title }}</span>
            <el-icon
              v-if="!tag.affix"
              class="ry-tag-close"
              :size="12"
              @click.stop="closeTag(tag.path)"
            >
              <Close />
            </el-icon>
          </div>
        </div>
        <el-button
          v-if="visitedTags.length > 2"
          link
          size="small"
          style="font-size: 12px; color: #909399; flex-shrink: 0"
          @click="closeOtherTags"
        >
          关闭其他
        </el-button>
      </div>

      <!-- 主内容区 -->
      <main class="ry-app-main">
        <router-view />
      </main>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { syncApi } from '@/api';

interface TagItem {
  path: string;
  title: string;
  affix?: boolean;
}

const route = useRoute();
const router = useRouter();
const isCollapse = ref(false);
const syncing = ref(false);

const navItems = [
  { path: '/dashboard', title: '工作台概览' },
  { path: '/invoices', title: '采购进项发票登记表' },
  { path: '/followup', title: '采购发票跟进' },
  { path: '/suppliers', title: '供应商字典' },
  { path: '/sync-tasks', title: '同步日志' },
  { path: '/settings', title: '飞书与系统配置' },
];

const isEmbed = ref(
  window.self !== window.top ||
    new URLSearchParams(window.location.search).get('embed') === '1' ||
    window.location.hash.includes('embed=1')
);

const visitedTags = ref<TagItem[]>([
  { path: '/dashboard', title: '工作台概览', affix: true },
]);

watch(
  () => route.path,
  (newPath) => {
    const title = String(route.meta.title || '');
    if (title && !visitedTags.value.some((t) => t.path === newPath)) {
      visitedTags.value.push({
        path: newPath,
        title,
        affix: Boolean(route.meta.affix),
      });
    }
  },
  { immediate: true }
);

function closeTag(path: string) {
  const idx = visitedTags.value.findIndex((t) => t.path === path);
  if (idx === -1) return;
  visitedTags.value.splice(idx, 1);
  if (route.path === path) {
    const next = visitedTags.value[Math.max(0, idx - 1)];
    router.push(next ? next.path : '/dashboard');
  }
}

function closeOtherTags() {
  visitedTags.value = visitedTags.value.filter((t) => t.affix || t.path === route.path);
}

async function handleQuickSync() {
  syncing.value = true;
  try {
    const res: any = await syncApi.run('SYNC_ONLY');
    ElMessage.success(res.message || '同步任务已完成（仅同步，未发送催票）');
  } finally {
    syncing.value = false;
  }
}

function handleUserCmd(cmd: string) {
  if (cmd === 'settings') router.push('/settings');
  else if (cmd === 'logs') router.push('/sync-tasks');
}
</script>

<style scoped>
.ry-layout {
  display: flex;
  width: 100%;
  height: 100vh;
  overflow: hidden;
}

.ry-sidebar {
  width: 216px;
  background-color: #304156;
  display: flex;
  flex-direction: column;
  transition: width 0.2s;
  flex-shrink: 0;
  box-shadow: 1px 0 4px rgba(0, 21, 41, 0.08);
  z-index: 10;
}

.ry-sidebar.collapsed {
  width: 64px;
}

.ry-logo {
  height: 54px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  background-color: #263445;
  padding: 0 12px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
}

.ry-logo-badge {
  width: 28px;
  height: 28px;
  border-radius: 6px;
  background: #409eff;
  color: #ffffff;
  font-size: 14px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.ry-logo-titles {
  display: flex;
  flex-direction: column;
  line-height: 1.25;
}

.ry-logo-text {
  color: #ffffff;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.3px;
}

.ry-logo-sub {
  color: #8fa1b5;
  font-size: 11px;
}

.ry-menu-scroll {
  flex: 1;
}

.ry-menu-scroll :deep(.el-menu) {
  border-right: none;
  padding: 6px 0;
}

.ry-menu-scroll :deep(.el-menu-item) {
  height: 44px;
  line-height: 44px;
  font-size: 13.5px;
  margin: 2px 0;
}

.ry-menu-scroll :deep(.el-menu-item.is-active) {
  background-color: #263445 !important;
  border-left: 3px solid #409eff;
  padding-left: 17px !important;
  font-weight: 500;
}

.ry-menu-scroll :deep(.el-menu-item:hover) {
  background-color: #263445 !important;
}

.ry-main-container {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  background-color: #f0f2f5;
}

.ry-navbar {
  height: 50px;
  background: #ffffff;
  border-bottom: 1px solid #e6e9f0;
  padding: 0 18px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
}

.ry-navbar-left {
  display: flex;
  align-items: center;
  gap: 12px;
}

.ry-hamburger {
  width: 32px;
  height: 32px;
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  color: #606266;
}

.ry-hamburger:hover {
  background: #f5f7fa;
  color: #409eff;
}

.ry-navbar-right {
  display: flex;
  align-items: center;
  gap: 14px;
}

.cron-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: #606266;
  background: #f5f7fa;
  border: 1px solid #e4e7ed;
  border-radius: 14px;
  padding: 4px 10px;
  cursor: pointer;
}

.cron-pill:hover {
  border-color: #c6e2ff;
  color: #409eff;
}

.cron-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #67c23a;
}

.ry-user-dropdown {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  color: #303133;
  font-size: 13px;
}

.ry-tags-view {
  height: 36px;
  background: #ffffff;
  border-bottom: 1px solid #e4e7ed;
  padding: 0 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-shrink: 0;
}

.ry-tags-list {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
}

.ry-tag-item {
  height: 26px;
  line-height: 26px;
  padding: 0 10px;
  font-size: 12px;
  color: #495060;
  background: #ffffff;
  border: 1px solid #dcdfe6;
  border-radius: 3px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  white-space: nowrap;
  transition: all 0.15s;
}

.ry-tag-item:hover {
  border-color: #c6e2ff;
  color: #409eff;
}

.ry-tag-item.active {
  background-color: #409eff;
  color: #ffffff;
  border-color: #409eff;
}

.ry-tag-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #ffffff;
}

.ry-tag-close:hover {
  background: rgba(0, 0, 0, 0.18);
  border-radius: 50%;
}

.ry-app-main {
  flex: 1;
  padding: 12px 14px;
  overflow: auto;
}

.embed-topbar {
  height: 44px;
  background: #ffffff;
  border-bottom: 1px solid #e6e9f0;
  padding: 0 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-shrink: 0;
}

.embed-nav-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  overflow-x: auto;
}

.embed-nav-item {
  height: 30px;
  line-height: 30px;
  padding: 0 12px;
  font-size: 13px;
  color: #606266;
  border-radius: 4px;
  cursor: pointer;
  white-space: nowrap;
  transition: all 0.15s;
}

.embed-nav-item:hover {
  background: #f5f7fa;
  color: #409eff;
}

.embed-nav-item.active {
  background: #ecf5ff;
  color: #409eff;
  font-weight: 600;
}
</style>
