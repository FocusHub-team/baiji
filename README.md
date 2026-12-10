# 其他电商渠道月度财务核算系统

严格参照《其他电商渠道核算 SOP》构建的全栈月度财务核算与自动抓数模块，覆盖 **有赞平台**、**快手**、**小红书** 三大电商渠道。

## 核心功能

1. **自动抓数中心（RPA + QQ 邮箱 IMAP 自动收码）**
   - 单平台串行自动登录、QQ 邮箱 IMAP 精准匹配提取平台短信验证码与快手文件提取码；
   - 自动下载三渠道订单明细 / 资金明细 / 结算明细，自动解压 ZIP、自动解密快手 AES 加密订单表、自动识别 UTF-8/GBK 编码 CSV 并入库；
   - 有赞遇到滑块校验时通过独立弹出窗口 + CDP 实时 MJPEG 推流交互完成验证，通过后自动继续跑完剩余 SOP 流程。
2. **发货 v 收款三单自动勾稽引擎**
   - 自动匹配订单明细、资金明细（按渠道口径清洗）、结算明细（平台佣金/达人佣金/退款）及上月跨月遗留池；
   - 自动生成 SOP 规范备注分类与跨月遗留池结转。
3. **1:1 还原 SOP 样式多工作表 Excel 导出**
   - **有赞**：`订单明细 → 资金明细 → 货款收支 → 发货v收款 → 汇总`（含右侧透视汇总、`A/H/I/J` 整列高亮、`汇总` 表含公式与双分析表）；
   - **快手**：`资金账单 → 结算账单 → 订单明细 → 发货v收款 → 汇总`；
   - **小红书**：`资金明细 → 订单明细 → 结算明细（两级合并表头） → 发货v收款 → 汇总`。
4. **账期归档锁定 & 期初余额维护 & 规则配置**
   - 支持月度账期归档锁定/解锁、在线调整期初应收/资金余额、自定义渠道勾稽规则与跨月遗留池管理。

## 技术栈

- **前端**：Vue 3 + TypeScript + Vite + Vue Router + Element Plus（若依 RuoYi-Vue3 中后台风格）
- **后端**：Node.js + TypeScript + Koa + Prisma + Playwright + ExcelJS + ImapFlow + officecrypto-tool
- **数据库**：PostgreSQL

## 本地启动

### 1. 后端
```bash
cd backend
cp .env.example .env
pnpm install
pnpm prisma:push
pnpm prisma:seed
pnpm dev
```

### 2. 前端
```bash
cd frontend
pnpm install
pnpm dev
```
