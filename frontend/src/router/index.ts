import { createRouter, createWebHashHistory, RouteRecordRaw } from 'vue-router';
import MainLayout from '@/layout/MainLayout.vue';

const routes: RouteRecordRaw[] = [
  {
    path: '/rpa-window/:taskId',
    name: 'RpaWindow',
    component: () => import('@/views/RpaWindowView.vue'),
    meta: { title: '独立验证操作窗口' },
  },
  {
    path: '/',
    component: MainLayout,
    redirect: '/dashboard',
    children: [
      {
        path: 'dashboard',
        name: 'Dashboard',
        component: () => import('@/views/DashboardView.vue'),
        meta: { title: '核算工作台', affix: true },
      },
      {
        path: 'auto-fetch',
        name: 'AutoFetch',
        component: () => import('@/views/AutoFetchView.vue'),
        meta: { title: '自动抓数中心' },
      },
      {
        path: 'reconciliation',
        name: 'Reconciliation',
        component: () => import('@/views/ReconciliationView.vue'),
        meta: { title: '发货v收款对账' },
      },
      {
        path: 'summary',
        name: 'MonthlySummary',
        component: () => import('@/views/MonthlySummaryView.vue'),
        meta: { title: '月度汇总与导出' },
      },
      {
        path: 'settings',
        name: 'SettingsHub',
        component: () => import('@/views/SettingsHubView.vue'),
        meta: { title: '遗留池与配置' },
      },
      // 兼容旧链接重定向
      { path: 'import', redirect: '/dashboard' },
      { path: 'carry-over', redirect: '/settings?tab=carryOver' },
      { path: 'rules', redirect: '/settings?tab=rules' },
    ],
  },
];

export const router = createRouter({
  history: createWebHashHistory(),
  routes,
});
