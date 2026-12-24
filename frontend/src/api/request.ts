import axios from 'axios';
import { ElMessage } from 'element-plus';

const request = axios.create({
  baseURL: './api',
  timeout: 30000,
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
    const msg = error?.response?.data?.message || error.message || '网络请求异常';
    ElMessage.error(msg);
    return Promise.reject(error);
  }
);

export default request;
