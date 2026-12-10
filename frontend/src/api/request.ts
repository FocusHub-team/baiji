import axios from 'axios';
import { ElMessage } from 'element-plus';

export const request = axios.create({
  baseURL: '/api',
  timeout: 60000,
});

request.interceptors.response.use(
  (response) => {
    if (response.config.responseType === 'blob') {
      return response;
    }
    const res = response.data;
    if (res && typeof res.code === 'number' && res.code !== 200) {
      ElMessage.error(res.message || '请求失败');
      return Promise.reject(new Error(res.message || '请求失败'));
    }
    return res;
  },
  (error) => {
    const msg = error?.response?.data?.message || error.message || '网络异常，请检查后端服务是否启动';
    ElMessage.error(msg);
    return Promise.reject(error);
  }
);
