import request from './request';

export const authApi = {
  login: (data: { username: string; password: string }) => request.post('/auth/login', data),
  me: () => request.get('/auth/me'),
  changePassword: (data: { oldPassword: string; newPassword: string }) => request.post('/auth/password', data),
};

export const dashboardApi = {
  overview: () => request.get('/dashboard/overview'),
};

export const recordsApi = {
  list: (params: Record<string, any>) => request.get('/records', { params }),
  create: (data: Record<string, any>) => request.post('/records', data),
  update: (id: number, data: Record<string, any>) => request.put(`/records/${id}`, data),
  remove: (id: number) => request.delete(`/records/${id}`),
  parsePreview: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return request.post('/records/parse-preview', fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 120000,
    });
  },
  uploadInvoice: (id: number, file: File, source = 'MANUAL') => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('source', source);
    return request.post(`/records/${id}/upload-invoice`, fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 120000,
    });
  },
  syncBitable: (id: number) => request.post(`/records/${id}/sync-bitable`),
  batchSyncBitable: (recordIds?: number[]) => request.post('/records/batch-sync-bitable', { recordIds }),
  remind: (id: number) => request.post(`/records/${id}/remind`),
  exportExcel: (params: Record<string, any>) =>
    request.get('/records/export', { params, responseType: 'blob' }),
};

export const suppliersApi = {
  list: (keyword = '') => request.get('/suppliers', { params: { keyword } }),
  create: (data: { name: string; color?: string; remark?: string }) => request.post('/suppliers', data),
  update: (id: number, data: { name?: string; color?: string; remark?: string }) =>
    request.put(`/suppliers/${id}`, data),
  remove: (id: number) => request.delete(`/suppliers/${id}`),
};

export const remindersApi = {
  pending: (initiatorName = '') => request.get('/reminders/pending', { params: { initiatorName } }),
  logs: (params: Record<string, any>) => request.get('/reminders/logs', { params }),
  sendOne: (recordId: number) => request.post(`/reminders/send/${recordId}`),
  sendSelected: (recordIds: number[]) => request.post('/reminders/send-selected', { recordIds }),
  runBatch: (forceAll = false) => request.post('/reminders/run-batch', { forceAll }),
};

export const syncApi = {
  logs: (params: Record<string, any>) => request.get('/sync/logs', { params }),
  run: (taskScope: 'ALL' | 'SYNC_ONLY' | 'SYNC_AND_WRITEBACK' | 'REMIND_ONLY' = 'ALL') =>
    request.post('/sync/run', { taskScope }),
};

export const settingsApi = {
  get: () => request.get('/settings'),
  save: (data: Record<string, string>) => request.put('/settings', data),
  testFeishu: () => request.post('/settings/test-feishu'),
};
