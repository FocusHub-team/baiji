# 舒氧 · 采购进项发票登记与跟进系统

基于《采购进项发票登记表》SOP 开发的采购进项发票自动登记、校验与每周催票跟进全栈系统。

## 技术栈
- **前端**：Vue 3 + TypeScript + Vite + Vue Router + Element Plus（若依 RuoYi-Vue3 经典中后台风格）
- **后端**：Node.js + TypeScript + Koa + node-cron + pdf-parse + ExcelJS
- **数据库**：PostgreSQL + Prisma

## 核心功能（严格还原 SOP）
1. **飞书采购付款单对接**：通过飞书开放平台 API 拉取审批状态为「已通过」的采购付款单、审批详情、附件与评论区文件；跳过已登记记录（含「发票列待开票 + 发票状态列已开票」人工已登记跳过规则）。
2. **供应商名称1自动回填与字典维护**：从审批单提取供应商名称填入「供应商名称1」，无对应选项时自动创建。
3. **数电发票自动解析与校验**：评论区优先于附件；本地免费离线解析数电 PDF，支持配置 OpenAI 兼容视觉模型兜底扫描件/图片；自动核对「收款银行户名 == 发票销售方名称」（兼容中英文括号）；「含税单价」严格按公式 `价税合计 / 数量` 自动计算。
4. **飞书多维表格自动回写与 SOP 样式 Excel 导出**：支持自动回写飞书多维表格，以及使用 ExcelJS 导出带公式、样式与合计行的 SOP 表格。
5. **每周五采购发票跟进（催票闭环）**：定时扫描未回票流程，按 7 天间隔向流程发起人发送飞书消息（固定话术：`辛苦看下这个发票有开出来吗` + 采购付款单卡片），流程评论区上传发票后自动停止提醒。

## 本地启动
```bash
# 1. 后端初始化与启动
cd backend
pnpm install
pnpm prisma:generate
pnpm prisma:push
pnpm prisma:seed
pnpm dev

# 2. 前端启动
cd frontend
pnpm install
pnpm dev
```

默认登录账号：`admin` / `admin123`
