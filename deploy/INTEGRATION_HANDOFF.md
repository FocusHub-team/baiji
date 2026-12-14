# 舒氧任务总控（财务部）集成交付清单

> 对应规范：《舒氧任务总控（财务部）Web 项目部署与集成对接规范》

## 一、基础模块信息

| 字段 | 交付值 |
| :--- | :--- |
| **模块名称与菜单显示名** | `其他电商渠道财务核算`（挂在左侧「任务管理 → 财务部」下） |
| **英文标识（`module_slug` / `task_key`）** | `ecommerce-reconcile` / `shuyang.ecommerce_reconcile` |
| **归属部门 / 可见性** | `财务部` / `department` |
| **程序安装目录** | `/opt/shuyang-ecommerce-reconcile/` |
| **数据与日志目录** | `/var/lib/shuyang-ecommerce-reconcile/`（含 `browser-profile/`、`downloads/`、`logs/`） |
| **systemd 服务名** | `shuyang-ecommerce-reconcile.service`（显式使用 `/opt/shuyang-control/node/bin/node`，`Restart=on-failure`） |
| **本机监听地址** | `http://127.0.0.1:19810`（严格仅回环，不监听 `0.0.0.0`） |
| **健康检查接口** | `GET http://127.0.0.1:19810/api/health` → `200 OK` + `{"ok": true, "service": "shuyang-ecommerce-reconcile"}` |
| **内部 Token 鉴权** | 已启用：从 `/etc/shuyang-ecommerce-reconcile/service.env` 读取 `INTERNAL_TOKEN`，除 `/api/health` 外的所有 `/api/*` 请求校验 `X-Workbench-Token`，不匹配返回 `401` |
| **操作人请求头透传** | 已支持解码 `X-Shuyang-User`、`X-Shuyang-Display-Name`、`X-Shuyang-Department`、`X-Shuyang-Role` |

## 二、前端集成方式（方案 B：独立静态页面同源嵌入）

- **托管方式**：后端服务直接托管 `frontend/dist` 静态产物，页面入口为 `http://127.0.0.1:19810/`（总控反代挂入财务部菜单即可）。
- **已满足全部 4 条硬约束**：
  1. **相对路径访问**：Vite 构建 `base: './'` + Vue Router `Hash` 路由 + 所有 API/导出/截图流走 `./api/...`（或 `VITE_API_BASE`），无任何硬编码 `127.0.0.1` 或根路径 `/api/`；
  2. **无独立登录拦截**：页面打开直接进入财务核算工作台；
  3. **允许同源嵌入**：响应头 `X-Frame-Options: SAMEORIGIN`，嵌入 iframe 时左侧菜单自动折叠以适配 `1280px`～`1920px`；
  4. **响应式自适应**：标准若依中后台布局，无冗余动效。

## 三、后端接口权限清单（`view` vs `control`）

### 只读接口（对应总控 `view` 权限，无写入副作用）
- `GET /api/health` — 健康检查（免 Token）
- `GET /api/dashboard/overview` — 核算工作台总览
- `GET /api/batches` — 账期列表查询
- `GET /api/batches/:id/funds` — 资金明细与透视预览
- `GET /api/batches/sample/download` — 样例账单下载（`.xlsx`）
- `GET /api/reconciliation/items` — 发货v收款对账明细分页查询
- `GET /api/reconciliation/carry-over` — 跨月遗留订单池查询
- `GET /api/summary/:batchId` — 月度汇总表查询
- `GET /api/summary/:batchId/export` — 1:1 SOP Excel 核算工作簿导出下载（`.xlsx`，UTF-8 `Content-Disposition`）
- `GET /api/rules` — 三渠道核算规则查询
- `GET /api/rpa/email-config` — QQ 邮箱收码配置查询（授权码脱敏）
- `GET /api/rpa/accounts` — 平台账号配置查询
- `GET /api/rpa/tasks` — 自动抓数异步任务列表与进度查询
- `GET /api/rpa/tasks/:id` — 单个任务详情与实时日志查询
- `GET /api/rpa/tasks/:id/screen` — 验证兜底静态截图
- `GET /api/rpa/tasks/:id/stream` — 验证兜底 MJPEG 实时画面流

### 写操作接口（对应总控 `control` 权限）
- `POST /api/batches` / `DELETE /api/batches/:id` — 新建/删除账期
- `POST /api/batches/:id/archive` / `unarchive` — 归档锁定/解锁账期
- `POST /api/batches/:id/upload` — 手工上传订单/资金/结算明细（multipart，上限 50MB）
- `POST /api/batches/carry-over-import` / `POST /api/batches/:id/carry-over-import` — 导入上月人工参考表（`.xlsx`，上限 50MB）
- `POST /api/batches/:id/reconcile` — 执行三单自动勾稽（幂等可重跑）
- `PATCH /api/reconciliation/items/:id` / `PATCH /api/reconciliation/carry-over/:id` — 人工调整状态/备注
- `PATCH /api/summary/:batchId/adjust` — 手工调整期初应收/期初资金余额
- `PUT /api/rules/:channel` / `POST /api/rules/:channel/reset` — 修改/重置渠道核算规则
- `PUT /api/rpa/email-config` / `POST /api/rpa/email-config/test` — 保存/测试 QQ 邮箱收码配置
- `PUT /api/rpa/accounts/:channel` — 保存平台账号配置
- `POST /api/rpa/fetch` / `POST /api/rpa/fetch-batch` — 异步启动自动抓数任务（立刻返回 `taskId`，前端轮询 `GET /api/rpa/tasks/:id`）
- `POST /api/rpa/tasks/:id/cancel` / `resume` / `interact` / `fetch-otp` / `solve-slider` / `navigate` / `reconcile-now` — 任务控制与兜底交互

## 四、敏感配置与部署步骤

1. **敏感配置（安全通道单独提供给管理员写入 `/etc/shuyang-ecommerce-reconcile/service.env`，权限 `600`）**：
   - `INTERNAL_TOKEN`：与总控反代一致的 32 位以上随机字符串
   - `DATABASE_URL`：管理员在 PostgreSQL 中新建的独立库 `shuyang_ecommerce_reconcile` 连接串（不触碰 `shuyang-control` 主库）
   - 平台登录手机号与 QQ 邮箱 IMAP 授权码均可在服务上线后通过财务部页面直接录入并持久化至独立库
2. **上线部署步骤（通过 `http://192.168.3.35:8080/` → `舒氧总控 (ubuntu-new)`）**：
   - 上传本地生成的 `release/shuyang-ecommerce-reconcile-*.tar.gz` 到 `/tmp/lan-deploy/ecommerce-reconcile` 并勾选自动解压；
   - 在网页终端执行：
     ```bash
     cd /tmp/lan-deploy/ecommerce-reconcile
     chmod +x deploy/install-ubuntu.sh
     nohup bash deploy/install-ubuntu.sh > /tmp/shuyang-ecom-install.log 2>&1 &
     tail -f /tmp/shuyang-ecom-install.log
     ```
   - 管理员补齐 `/etc/shuyang-ecommerce-reconcile/service.env` 中的 `DATABASE_URL` 与 `INTERNAL_TOKEN` 后，执行 `prisma db push` 并重启服务：
     ```bash
     set -a && source /etc/shuyang-ecommerce-reconcile/service.env && set +a
     cd /opt/shuyang-ecommerce-reconcile/backend && /opt/shuyang-control/node/bin/npx prisma db push
     sudo systemctl restart shuyang-ecommerce-reconcile.service
     curl -s http://127.0.0.1:19810/api/health
     ss -tlnp | grep 19810
     ```
