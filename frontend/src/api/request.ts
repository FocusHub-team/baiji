import axios from 'axios';
import { ElMessage } from 'element-plus';

// 支持相对路径 './api'（舒氧总控反代前缀下自动跟随）或构建期指定 VITE_API_BASE
export const API_BASE = ((import.meta as any).env?.VITE_API_BASE || './api').replace(/\/+$/, '');

export function buildApiUrl(subPath: string): string {
  const clean = subPath.startsWith('/') ? subPath : `/${subPath}`;
  return `${API_BASE}${clean}`;
}

export const request = axios.create({
  baseURL: API_BASE,
  timeout: 60000,
});

request.interceptors.response.use(
  (response) => {
    if (response.config.responseType === 'blob') {
      return response;
    }
    const res = response.data;
    if (res && typeof res.code === 'number' && res.code !== 200) {
      ElMessage.error(res.message || res.error || '请求失败');
      return Promise.reject(new Error(res.message || res.error || '请求失败'));
    }
    return res;
  },
  (error) => {
    const msg =
      error?.response?.data?.message ||
      error?.response?.data?.error ||
      error.message ||
      '网络异常，请检查后端服务是否启动';
    ElMessage.error(msg);
    return Promise.reject(error);
  }
);
