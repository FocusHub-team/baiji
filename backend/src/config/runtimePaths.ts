import path from 'path';

/**
 * 舒氧总控集成运行目录约定：
 * - 生产环境通过 DATA_DIR=/var/lib/shuyang-ecommerce-reconcile 统一隔离持久化数据、浏览器 Profile、下载缓存与日志；
 * - 本地开发未设置 DATA_DIR 时，保持原有项目相对目录（.rpa-profile / .rpa-downloads / .rpa-debug），零破坏兼容。
 */
export function getDataRoot(): string | null {
  const raw = (process.env.DATA_DIR || '').trim();
  return raw ? path.resolve(raw) : null;
}

export function getProfileDir(channel: string): string {
  const root = getDataRoot();
  if (root) {
    return path.join(root, 'browser-profile', channel.toLowerCase());
  }
  return path.resolve(process.cwd(), '.rpa-profile', channel.toLowerCase());
}

export function getDownloadDir(channel: string, period: string): string {
  const root = getDataRoot();
  if (root) {
    return path.join(root, 'downloads', channel.toLowerCase(), period);
  }
  return path.resolve(process.cwd(), '.rpa-downloads', channel.toLowerCase(), period);
}

export function getDebugLogDir(): string {
  const root = getDataRoot();
  if (root) {
    return path.join(root, 'logs');
  }
  return path.resolve(process.cwd(), '.rpa-debug');
}

export function getFrontendDistDir(): string {
  const custom = (process.env.FRONTEND_DIST_DIR || '').trim();
  if (custom) return path.resolve(custom);
  return path.resolve(__dirname, '..', '..', '..', 'frontend', 'dist');
}

export function getServiceName(): string {
  return (process.env.SERVICE_NAME || 'shuyang-ecommerce-reconcile').trim();
}
