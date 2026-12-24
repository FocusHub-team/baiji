import { createRouter, createWebHashHistory } from 'vue-router';
import MainLayout from '@/layout/MainLayout.vue';

const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/',
      component: MainLayout,
      redirect: '/dashboard',
      children: [
        {
          path: 'dashboard',
          name: 'Dashboard',
          component: () => import('@/views/Dashboard.vue'),
          meta: { title: '工作台概览', icon: 'DataBoard', affix: true },
        },
        {
          path: 'invoices',
          name: 'InvoiceRegister',
          component: () => import('@/views/InvoiceRegister.vue'),
          meta: { title: '采购进项发票登记表', icon: 'Document' },
        },
        {
          path: 'followup',
          name: 'FollowUp',
          component: () => import('@/views/FollowUp.vue'),
          meta: { title: '采购发票跟进', icon: 'Bell' },
        },
        {
          path: 'suppliers',
          name: 'Suppliers',
          component: () => import('@/views/Suppliers.vue'),
          meta: { title: '供应商字典管理', icon: 'OfficeBuilding' },
        },
        {
          path: 'sync-tasks',
          name: 'SyncTasks',
          component: () => import('@/views/SyncTasks.vue'),
          meta: { title: '同步与执行日志', icon: 'Refresh' },
        },
        {
          path: 'settings',
          name: 'Settings',
          component: () => import('@/views/Settings.vue'),
          meta: { title: '飞书与系统配置', icon: 'Setting' },
        },
      ],
    },
    {
      path: '/:pathMatch(.*)*',
      redirect: '/dashboard',
    },
  ],
});

export default router;
