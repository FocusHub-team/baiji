import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const dataDir = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(__dirname, '../../uploads');

export const env = {
  host: process.env.HOST || '127.0.0.1',
  port: Number(process.env.PORT || 3015),
  jwtSecret: process.env.JWT_SECRET || 'shuyang-invoice-secret-2026',
  databaseUrl: process.env.DATABASE_URL || '',
  dataDir,
  uploadDir: path.join(dataDir, 'uploads'),
  frontendDistDir: process.env.FRONTEND_DIST_DIR
    ? path.resolve(process.env.FRONTEND_DIST_DIR)
    : path.resolve(__dirname, '../../../frontend/dist'),
  workbenchToken: (process.env.WORKBENCH_TOKEN || '').trim(),
  pythonBin: process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3'),
};
