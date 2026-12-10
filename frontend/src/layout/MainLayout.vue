<template>
  <div class="ruoyi-layout">
    <!-- 左侧深色侧边栏（若依经典 #304156） -->
    <aside class="sidebar-container" :class="{ collapsed: isCollapse }">
      <div class="sidebar-logo" @click="router.push('/dashboard')">
        <span class="logo-mark">算</span>
        <span v-if="!isCollapse" class="logo-title">电商渠道核算系统</span>
      </div>
      <el-scrollbar class="sidebar-scroll">
        <el-menu
          :default-active="route.path"
          :collapse="isCollapse"
          :collapse-transition="false"
          background-color="#304156"
          text-color="#bfcbd9"
          active-text-color="#409EFF"
          router
        >
          <el-menu-item index="/dashboard">
            <el-icon><DataBoard /></el-icon>
            <template #title>核算工作台</template>
          </el-menu-item>
          <el-menu-item index="/auto-fetch">
            <el-icon><Connection /></el-icon>
            <template #title>自动抓数中心</template>
          </el-menu-item>
          <el-menu-item index="/reconciliation">
            <el-icon><Finished /></el-icon>
            <template #title>发货v收款对账</template>
          </el-menu-item>
          <el-menu-item index="/summary">
            <el-icon><DocumentChecked /></el-icon>
            <template #title>月度汇总与导出</template>
          </el-menu-item>
          <el-menu-item index="/settings">
            <el-icon><Setting /></el-icon>
            <template #title>遗留池与配置</template>
          </el-menu-item>
        </el-menu>
      </el-scrollbar>
    </aside>

    <!-- 右侧主体区 -->
    <div class="main-container">
      <!-- 顶部导航栏：折叠按钮 + 面包屑 + 快捷操作 -->
      <header class="navbar">
        <div class="navbar-left">
          <el-icon class="hamburger" @click="isCollapse = !isCollapse">
            <Expand v-if="isCollapse" />
            <Fold v-else />
          </el-icon>
          <el-breadcrumb separator="/">
            <el-breadcrumb-item :to="{ path: '/dashboard' }">财务核算</el-breadcrumb-item>
            <el-breadcrumb-item>{{ currentTitle }}</el-breadcrumb-item>
          </el-breadcrumb>
        </div>
        <div class="navbar-right">
          <el-tag size="small" type="info" effect="plain">
            支持渠道：有赞 / 快手 / 小红书
          </el-tag>
          <el-tooltip content="刷新当前视图" placement="bottom">
            <el-button circle size="small" :icon="Refresh" @click="refreshView" />
          </el-tooltip>
        </div>
      </header>

      <!-- 若依经典可关闭多标签页 TagsView -->
      <div class="tags-view-container">
        <div
          v-for="tag in visitedTags"
          :key="tag.path"
          class="tags-view-item"
          :class="{ active: tag.path === route.path }"
          @click="router.push(tag.path)"
        >
          <span v-if="tag.path === route.path" class="active-dot" />
          <span>{{ tag.title }}</span>
          <el-icon
            v-if="!tag.affix"
            class="close-icon"
            @click.stop="closeTag(tag.path)"
          >
            <Close />
          </el-icon>
        </div>
      </div>

      <!-- 主内容区（#F0F2F5 底色） -->
      <main class="app-main">
        <router-view :key="viewKey" />
      </main>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Refresh } from '@element-plus/icons-vue';

interface TagItem {
  path: string;
  title: string;
  affix?: boolean;
}

const route = useRoute();
const router = useRouter();
const isCollapse = ref(false);
const viewKey = ref(0);

const visitedTags = ref<TagItem[]>([
  { path: '/dashboard', title: '核算工作台', affix: true },
]);

const currentTitle = computed(() => String(route.meta?.title || '核算总览'));

watch(
  () => route.path,
  (newPath) => {
    const title = String(route.meta?.title || '');
    if (!title) return;
    if (!visitedTags.value.some((t) => t.path === newPath)) {
      visitedTags.value.push({
        path: newPath,
        title,
        affix: Boolean(route.meta?.affix),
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
    const next = visitedTags.value[idx - 1] || visitedTags.value[0];
    if (next) router.push(next.path);
  }
}

function refreshView() {
  viewKey.value += 1;
}
</script>

<style scoped lang="scss">
.ruoyi-layout {
  display: flex;
  width: 100%;
  height: 100vh;
  overflow: hidden;
}

.sidebar-container {
  width: 210px;
  height: 100%;
  background-color: #304156;
  transition: width 0.2s ease;
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  border-right: 1px solid #263445;

  &.collapsed {
    width: 64px;
  }

  .sidebar-logo {
    height: 50px;
    background-color: #2b2f3a;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    cursor: pointer;
    padding: 0 12px;
    overflow: hidden;

    .logo-mark {
      width: 28px;
      height: 28px;
      line-height: 28px;
      text-align: center;
      border-radius: 4px;
      background-color: #409eff;
      color: #ffffff;
      font-weight: 700;
      font-size: 14px;
      flex-shrink: 0;
    }

    .logo-title {
      color: #ffffff;
      font-size: 15px;
      font-weight: 600;
      white-space: nowrap;
      letter-spacing: 0.5px;
    }
  }

  .sidebar-scroll {
    flex: 1;
    overflow: hidden;
  }

  :deep(.el-menu) {
    border-right: none;
  }

  :deep(.el-menu-item.is-active) {
    background-color: #263445 !important;
    font-weight: 500;
  }
}

.main-container {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  height: 100vh;
  background-color: #f0f2f5;
}

.navbar {
  height: 50px;
  background: #ffffff;
  border-bottom: 1px solid #e6ebf5;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 16px;
  flex-shrink: 0;

  .navbar-left {
    display: flex;
    align-items: center;
    gap: 14px;

    .hamburger {
      font-size: 18px;
      cursor: pointer;
      color: #5a5e66;
      &:hover {
        color: #409eff;
      }
    }
  }

  .navbar-right {
    display: flex;
    align-items: center;
    gap: 12px;
  }
}

.tags-view-container {
  height: 34px;
  background: #ffffff;
  border-bottom: 1px solid #d8dce5;
  display: flex;
  align-items: center;
  padding: 0 14px;
  gap: 6px;
  overflow-x: auto;
  flex-shrink: 0;

  .tags-view-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 26px;
    padding: 0 10px;
    font-size: 12px;
    color: #495060;
    background: #ffffff;
    border: 1px solid #d8dce5;
    border-radius: 2px;
    cursor: pointer;
    white-space: nowrap;

    &.active {
      background-color: #409eff;
      color: #ffffff;
      border-color: #409eff;
    }

    .active-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #ffffff;
    }

    .close-icon {
      font-size: 11px;
      border-radius: 50%;
      padding: 1px;
      &:hover {
        background-color: rgba(0, 0, 0, 0.2);
      }
    }
  }
}

.app-main {
  flex: 1;
  overflow-y: auto;
  background-color: #f0f2f5;
}
</style>
