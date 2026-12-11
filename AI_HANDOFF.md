# 《其他电商渠道月度财务核算系统》AI 开发交接说明

## 1. 项目概览与仓库信息

- **GitHub 仓库**：`https://github.com/FocusHub-team/baiji`（主分支 `main`）
- **本地目录**：`C:\Users\123\.gemini\antigravity\scratch\ecommerce-reconciliation`
- **业务背景**：严格参照《其他电商渠道核算 SOP》构建的内部月度财务核算功能模块（**不需要登录鉴权与 RBAC 权限模块**），覆盖 **有赞平台 (`YOUZAN`)**、**快手 (`KUAISHOU`)**、**小红书 (`XIAOHONGSHU`)** 三大电商渠道的自动抓数、三单自动勾稽、跨月遗留池结转与 1:1 SOP 样式多工作表 Excel 导出。

---

## 2. 技术栈与开发规范（必须遵守）

- **前端**：Vue 3 + TypeScript + Vite + Vue Router + Element Plus
  - **UI 风格**：若依（RuoYi-Vue3）中后台风格（`#304156` 深色侧边栏、`#F0F2F5` 浅灰主背景、`#409EFF` 标准主色），保持真实克制的企业级产品质感，禁用蓝紫渐变、霓虹发光、毛玻璃与无意义装饰卡片。
- **后端**：Node.js + TypeScript + Koa (`@koa/router`) + Prisma + PostgreSQL
  - 核心依赖：`playwright`（RPA 自动抓数与 CDP 推流）、`imapflow`（QQ 邮箱 IMAP 自动收码）、`exceljs`（1:1 还原 SOP 表格样式导出）、`xlsx`、`adm-zip`、`officecrypto-tool`（快手 AES 加密订单表自动解密）。
  - **滑块验证码全自动求解**：`backend/src/services/slider/` 是纯 TypeScript 实现（PNG 解码 + 图像算子 + 缺口识别 + 真人轨迹库 + CDP 流水线拖动），**不依赖 Python / OpenCV / numpy**，生产环境无需额外安装任何东西。
- **接口与数据原则**：列表、筛选、配置、勾稽、汇总、导出全部走真实后端 API 与 PostgreSQL 实时持久化，**严禁前端写死假数据或仅用 localStorage 替代后端接口**。
- **导出样式原则**：导出的 Excel 必须严格还原 SOP 原表的工作表顺序、名称、多级合并表头、配色、整列高亮与右侧透视表公式（`SUMIF` / `SUM`），不得降级为无样式二维表。

---

## 3. 目录结构与核心文件索引

### 后端 (`backend/`)
- `backend/prisma/schema.prisma`：PostgreSQL 数据模型定义
  - 业务数据表：`AccountingBatch`、`OrderRecord`、`FundRecord`、`SettlementRecord`、`ReconciliationItem`、`CarryOverOrder`、`MonthlySummary`、`RpaFetchTask`
  - 基础配置表：`ChannelRuleConfig`、`EmailOtpConfig`、`PlatformAccount`
- `backend/prisma/seed.ts`：默认渠道规则与初始化配置
- `backend/src/services/rpaFetcherService.ts`：三渠道 RPA 自动抓数、单平台串行锁、登录态检测、滑块自动求解接入与 CDP MJPEG 推流
- `backend/src/services/slider/`：滑块验证码全自动求解（原 `/opt/shuyang-slider` 的 sliderkit 移植到 TypeScript）
  - `png.ts`：零依赖 PNG 解码（IHDR/IDAT/PLTE/tRNS，位深 8/16，不支持 Adam7）
  - `image.ts`：灰度化、积分图、盒式/高斯模糊、Sobel、3×3 形态学、连通域、`TM_CCOEFF_NORMED` 等价实现
  - `gapSolver.ts`：四种互补判据 `band`（水平带暗色模板匹配）→ `edge`（边缘互相关）→ `complement`（形状互补 IoU）→ `contour`（暗色凹槽轮廓）
  - `trajectory.ts` + `tracks.json`：492 条真人滑动轨迹（由 `dy-database.db` 导出）与轨迹生成/回放
  - `drag.ts`：CDP 流水线逐点拖动（不等单次回包，避免被拉长到 2 秒触发风控）
  - `sliderAuto.ts`：全帧扫描定位 → 取图 → 算缺口 → 拖动 → 校验 → 点重试/刷新验证码自愈
- `backend/scripts/slider-selftest.ts`：本地仿真验证码页的端到端自测（不访问任何线上站点）
- `backend/src/services/imapOtpService.ts`：QQ 邮箱 IMAP 自动轮询与按平台关键词精准提取短信验证码 / 快手文件提取码
- `backend/src/services/fileParser.ts`：多格式报表解析（ZIP 自动解压、AES 加密 Excel 自动解密、UTF-8/GB18030 CSV 自动解码、小红书两级合并表头自动提升）
- `backend/src/services/reconciliationEngine.ts`：发货 v 收款三单勾稽核心引擎与跨月遗留池结转逻辑
- `backend/src/services/excelExporter.ts`：有赞 / 快手 / 小红书 1:1 SOP 多工作表样式导出
- `backend/src/routes/`：REST API 路由（`rpa.ts`、`batches.ts`、`reconciliation.ts`、`summary.ts`、`rules.ts`、`dashboard.ts`）
- `backend/src/__tests__/reconciliationEngine.test.ts`：勾稽核心引擎单元测试

### 前端 (`frontend/`)
- `frontend/src/layout/MainLayout.vue`：若依风格主框架（5 个菜单：核算工作台 `/dashboard`、自动抓数中心 `/auto-fetch`、发货v收款对账 `/reconciliation`、月度汇总与导出 `/summary`、遗留池与配置 `/settings`）
- `frontend/src/views/AutoFetchView.vue`：单平台自动抓数控制台、QQ 邮箱配置、三渠道账号配置、实时进度条与执行日志抽屉
- `frontend/src/views/RpaWindowView.vue`：独立滑块验证操作小窗（路由 `/rpa-window/:taskId`，接入 `/api/rpa/tasks/:id/stream` 实时 MJPEG 推流与 `mousedown/mousemove/mouseup` 鼠标透传）
- `frontend/src/views/DashboardView.vue`：核算工作台（账期列表、归档锁定/解锁、统计卡片、手动补传入口）
- `frontend/src/views/ReconciliationView.vue`：发货 v 收款对账明细查询与筛选
- `frontend/src/views/MonthlySummaryView.vue`：月度汇总看板、期初应收/资金余额在线编辑、1:1 SOP Excel 导出
- `frontend/src/views/SettingsHubView.vue`：跨月遗留池管理与渠道勾稽规则配置
- `frontend/src/api/reconciliation.ts`：前端接口封装

---

## 4. 已实现并实测通过的能力

1. **三渠道 2026-11 真实全流程已端到端验证通过**：
   - **有赞平台**：订单明细（2,446 条）+ 对账单明细（7,253 条）→ 勾稽完成；导出工作表顺序 `11月有赞订单明细 → 资金明细 → 货款收支 → 发货v收款 → 汇总`（含 `A/H/I/J` 整列 `#FCE4D6` 高亮与 `汇总` 表右侧双分析表）。
   - **快手**：订单明细（32 条，自动解密）+ 资金账单（42 条，GBK CSV）+ 结算账单（24 条，ZIP 解压）→ 勾稽完成（确认收入 ¥598.50，差异 ¥0.00）；导出工作表顺序 `202611资金账单 → 结算账单 → 订单明细 → 发货v收款 → 汇总`。
   - **小红书**：订单明细（183 条）+ 资金明细（10 条）+ 结算明细（7 条，两级表头）→ 勾稽完成；导出工作表顺序 `资金明细 → 订单明细 → 结算明细 → 发货v收款 → 汇总`（`发货v收款` 严格为 `A~L` 12 列，无退款列）。
2. **自动化抓数与交互机制**：
   - **硬性单平台串行**：前后端双重限制同一时间仅运行 1 个渠道任务，防止多平台并发串码或弹窗冲突。
   - **登录态持久化与复用**：浏览器上下文保存在 `backend/.rpa-profile/<channel>`（已列入 `.gitignore`），每次执行前先判断是否已登录，已登录直接跳过登录步骤。
   - **滑块验证码全自动（无需人工）**：任务启动后 `startSliderWatcher()` 每 3.5s 扫描一次全帧，一旦出现滑块立刻自动处理：定位手柄/轨道/背景图 → 取像素算缺口 → 回放真人轨迹拖动 → 校验通过；失败自动点「重试 / 刷新验证码」再滑，最多 3 次 × 2 轮。登录、导出、下载校验环节另有显式调用点（互斥锁避免主流程与监听器抢鼠标）。
   - **人工仅作兜底**：自动连续失败后才会把任务置为 `WAITING_CAPTCHA` 并弹出独立小窗 `/rpa-window/:taskId`（CDP MJPEG 实时推流 + 鼠标透传）；即使在小窗里，也可以点「自动再过一次滑块」让后台再试，或直接人工拖一次。接口 `POST /api/rpa/tasks/:id/solve-slider`。

---

## 5. 三平台实测踩坑与关键约束（二次开发务必保留）

### 通用约束
1. **登录态检测**：`hasLoginFormVisible()` **严禁匹配普通 `input[placeholder*="手机号"]`**（快手/有赞订单列表页有“收货人手机号”筛选框，会导致已登录被误判为未登录）。只能匹配登录页专属元素（`短信登录 / 验证码登录 / 密码登录 / 账号登录 / 扫码登录 / 快手商家账号登录 / 发送验证码按钮`）。
2. **QQ 邮箱收码防串码**：`pollLatestVerificationCode` 必须按平台关键词（`['有赞']` / `['快手']` / `['小红书']`）严格匹配，**不要加入泛化词 `'验证码'`**。
3. **Windows 环境**：PowerShell 若禁止执行 `pnpm.ps1`，统一使用 `pnpm.cmd`；保留 `backend/pnpm-workspace.yaml` 和 `frontend/pnpm-workspace.yaml` 中的 `allowBuilds` 配置以允许 Prisma/esbuild 构建。
4. **敏感目录不可入库**：`.env`、`backend/.rpa-profile/`、`backend/.rpa-downloads/` 已在 `.gitignore` 屏蔽，请勿提交到 Git。

### 滑块自动化的硬坑（改这块前必读）
1. **页面脚本要当字符串求值，不要传函数**：`tsx`/esbuild 的 `keepNames` 会给序列化出去的函数注入 `__name(...)` 辅助调用，注入到页面里直接 `ReferenceError: __name is not defined`。`sliderAuto.ts` 里的 `SCAN_SCRIPT_SOURCE` 因此是「源码字符串 + 自执行表达式」，用 `JSON.stringify` 传参。
2. **别用 `evaluate` 的帧内坐标喂鼠标**：`getBoundingClientRect()` 是帧内坐标，跨 iframe 会整体偏移；一律用 Playwright 的 `locator.bounding_box()`（本身就是页面坐标）拿盒子。
3. **拖动必须流水线发送**：每次 `Input.dispatchMouseEvent` 有 50~100ms 往返，逐个 `await` 会把 43 个航点拉成 2 秒以上直接触发风控。`drag.ts` 只按目标时间点 sleep，事件限制在途数量后统一排空，实测稳定在 700~850ms。
4. **缺口纵向位置要用「拼图相对背景的位置」**：`findGapBanded` 的 `bandCenterY` 传 `(pieceBox.y - bgBox.y) * scale + pieceOffsetY + 拼图高/2`。只用模板内部偏移会在干扰块同屏时失配。
5. **图片必须直连下载原图，不要用元素截图**：元素截图会把透明区域合成掉（`fromAlpha=false`、拼图变成实心方块），也会把「拼图自己」画进背景。`captureElement()` 现在优先 `fetch(src)` 拿 `https://.../bg.png` 与 `/slide.png` 原始 PNG（带 alpha、原始分辨率）。
6. **NCC 归一化必须同基准采样**：模板抽稀（`templateStride>1`）时，若 ΣI / ΣI² 仍按整窗计算，两边均值基准不一致，分数会跑飞成 `-4.69`（曾导致真站全部判据返回 null）。
7. **距离公式用「左边缘对齐」而不是「中心对齐」**：有赞版式手柄 50px、拼图 65px、缺口 65px，中心天然错开。正确公式 `dx = bgBox.x + gap.x/scale - pieceOffsetX/pieceScale - pieceBox.x`（相对当前拼图位置，所以被拖歪后下一轮能自我纠正）。
8. **失败现场要能回溯**：自动求解失败会调 `debugSliderChallenge()` 把背景图/拼图/标注图落盘到 `backend/.rpa-debug/`，并在日志里打印各判据分数；`GET /api/rpa/tasks/:id/slider-debug` 可随时抓一次现场（并暂停后台自动拖动 45 秒）。

### 有赞登录滑块的真实结构（2026-12 实测）
```
div.slide-captcha.pop                      遮罩层（0,0 1280x760，别拿它当容器）
└ div.slide-box                            弹窗 316x314（容器）
  ├ div#slidePicRef                        图区 280x158
  │ ├ img[src*="behavior_captcha"][src$="bg.png"]     背景 280x158（原图 560x316，2 倍图）
  │ └ img[src*="behavior_captcha"][src$="slide.png"]  拼图块 65x65（原图 130x130，带 alpha）
  └ div.bar.ready.slide                    轨道 280x44
    ├ div#slideTipsRef.placeholder         提示文案
    ├ div#slideBlockRef.slide-block        手柄 50x44  ← 真正要按住的
    └ span#slideIconRef.icon.arrow         箭头图标
```
判据顺序 `content`（拼图内容 = 缺口压暗版，实测 score 0.54 / 次峰 0.24）→ `silhouette`（形状轮廓 vs 局部明暗）→ `band` → `complement` → `edge` → `contour`。


### 轨迹库来源与更新
`backend/src/services/slider/tracks.json` 是 `/opt/shuyang-slider/sliderkit/data/dy-database.db` 的导出（492 条 `source in ('human_ui','human_manual')` 且 `quality is null or 'ok'` 的轨迹，字段 `id/net/ms/src/pts`，`pts` 为 `[dx, dy, dt_ms]` 增量序列）。需要更新时用 sqlite 读出 `tracker` 表并按同样规则过滤/四舍五入即可；`trajectory.ts` 里的 `TrajectorySampler.summary()` 可打印条数与净位移范围自检。

---

## 5.1 2026-11 对账口径修正（对齐《202611_AI与人工对账差异及代码修正说明》）

### 已落地的 5 处代码修正

| 文档差异 | 代码位置 | 做法 |
| --- | --- | --- |
| 差异 1：未接入 10 月结转与期初余额 | `services/reconcileService.ts`<br>`services/carryOverImportService.ts`<br>`POST /api/batches/:id/carry-over-import` | ① 上月同渠道账期存在时，期初应收 = 上月「调整后期末应收账款」、期初资金 = 上月「资金账户期末余额」，来源标记 `PREV_SUMMARY`；② 上传上月导出的工作簿（`汇总` + `发货v收款`）→ 直接读期初余额，并把备注含「未收款/未发货」的订单写进 `CarryOverOrder` 池，来源标记 `CARRY_IMPORT`；③ 人工在汇总页手填过的（`MANUAL`）永远优先，不会被继承覆盖 |
| 差异 2：快手「退货包运费服务扣款」方向 | `fileParser.ts`（导入时）<br>`reconciliationEngine.ts`（存量兜底） | 描述/业务类型含「扣款/扣费/扣减」且不是退款 → 强制 income=0、expense=金额、net=-金额；引擎里对已入库的老数据再用同样规则纠正一次；导出时归类名 `退货包运费服务扣款` 映射到 SOP 行 `消费者保障服务费-退货包运费` |
| 差异 2：毛收款 + 费用分项 | `reconciliationEngine.ts`（`grossReceipt` / `totalExpense`）<br>`excelExporter.ts`（汇总表 C13/C17、费用行） | 快手/小红书：`收款 = 净入账 + 平台技术服务费/平台佣金 + 达人/买手佣金`，同时在「费用支出」里新增 `技术服务费/平台佣金`、`达人佣金/买手佣金` 两行；有赞仍是「订单入账」货款收入（105,634.73 口径不变），费用来自资金流水 |
| 差异 3：小红书佣金漏匹配 | `fileParser.ts normalizeOrderNo`<br>`reconciliationEngine.ts` | 订单号统一归一化（去空白/全角空格/引号、展开科学计数法、大写）后建索引；结算明细缺行时用资金流水里的「平台佣金/买手佣金」动账兜底；仍匹配不到时把订单号打进 `itemsMissingFees`，日志/接口直接可见（属于结算明细缺该订单行，需补导） |
| 差异 4：按实际发货时间归属月份 | `reconciliationEngine.ts`（`periodOfDate`） | 当月订单若 `发货时间` 早于本账期（如 10-19/10-30），`sourcePeriod` 回落到发货月、`isCarryOver=true`，备注走 `{PM}月发货收款一致-费用差异`，且**不计入本月确认收入** |
| 差异 5：导出时间差（非 bug） | 文档约定 | 4 笔边界订单（快手 2×39.90、有赞 169.40+89.90）取决于导出时点，需要 100% 对齐时用同一份月结冻结底表 |

### 顺带修正：本月确认收入按 SOP C12 口径
`confirmedRevenue = C4 + C5 + C6 + C9 + C10`（含当月发货未收款、上月未发货本月发货），但**不含 C11「上月发货本月收款」**——以前把上月结转的收款一致订单也算进了本月收入。

### 用真库数据跑出来的对比（2026-12-10 实测）

| 平台 | 指标 | 本次结果 | 文档人工版 | 说明 |
| --- | --- | ---: | ---: | --- |
| 有赞 | 收款合计 | **105,634.73** | 105,634.73 | 一致 |
| 有赞 | 费用支出合计 | **1,427.81** | 1,427.81 | 一致 |
| 有赞 | 期末资金变动 | **104,206.92** | 104,206.92 | 由 105,634.73 − 1,427.81 推出，一致 |
| 有赞 | 本月确认收入 | 87,402.19 | 88,234.33 | 差 832.14 = 572.84 + 259.30，缺 10 月结转 + 2 笔边界单 |
| 小红书 | 本月确认收入 | **969.20** | 969.20 | 跨月 2 笔不再误计（修复前 1,189.00） |
| 小红书 | 调整后期末应收 | **299.70** | 299.70 | 一致 |
| 小红书 | 期末资金变动 | **795.93** | 795.93 | 一致 |
| 小红书 | 平台佣金+买手佣金 | 51.50 + 29.47 | 44.50 + 41.95 | 差 5.48：`P807854330568489561` 的 $-2.50/-12.48$ 在**本次结算明细里根本没有该订单行**（文件里 34.92 那行订单号是 `P809526825611476031`），已由 `itemsMissingFees` 报出 |
| 快手 | 收款合计 | 598.50 | 972.60 | 差 374.10 净入账（= 9 笔 10 月结转，需导结转底表） |
| 快手 | 费用支出合计 | 192.45 | 281.68 | 30.80+131.55+30.10；差 89.58 = 结转单的技术服务费 19.07 + 达人佣金 70.16 |
| 快手 | 本月确认收入 | 758.10 | 837.90 | 差 79.80 = 2 笔边界单（导出时点不同） |

> 结论：**能对齐的都已对齐**；剩下的差额全部来自「缺 10 月结转底表」与「导出时点不同的边界单」，不是算法问题。导入上月底表后，快手/有赞的期初与收款侧数字会直接落到人工口径。

### 新增/变更的接口
- `POST /api/batches/:id/carry-over-import`（multipart：`file`，可选 `originPeriod`）→ 返回读到的期初应收/期初资金、结转订单笔数与金额。
- `POST /api/batches/:id/reconcile` 返回值新增 `grossReceipt` / `totalExpense` / `adjustedReceivable` / `closingCashBalance` / `openingSource` / `itemsMissingFees`。
- `PATCH /api/summary/:batchId/adjust` 保存期初时会写 `openingSource=MANUAL`（此后重新勾稽也不会被上月数据覆盖）。
- 前端「月度汇总与导出」页新增：收款毛额、费用支出合计、调整后期末应收、资金期末余额四行，以及「导入上月结转底表」按钮与期初来源标签。



### 有赞平台 (`YOUZAN`)
- 登录页默认扫码，需先点 `.switch-type` 切到验证码登录；勾选协议必须点 `input[type="checkbox"]`（不可点文字链接，否则会误跳用户协议页）。
- 登录后常落在 `/v4/shop/shop-list`，页面上的店铺名 `舒氧旗舰店` 是纯标题文字不可点击，必须点击微商城卡片内的 **`进入工作台`**。
- 对账单明细页直接通过 URL 参数 `startTime` / `endTime`（毫秒时间戳）精准控月（`/v4/assets/record?dateType=SETTLE_TIME&startTime=...&endTime=...`），彻底避开日期控件默认“近 7 天”问题。
- 首次进入页面常弹出全屏新手引导遮罩（`客户消息移到这里了~ [我知道了]`），需先执行 `dismissYouzanGuides()` 点掉；若点 `导出报表` 未自动弹下载框则点击旁边的 **`查看报表`**，并等待 `下载报表` 按钮脱离 `disabled / zent-btn-disabled` 后再点击。
- 订单导出记录页的下载按钮文字是 **`下载自定义报表：订单维度`**，点击后会弹出手机号短信验证框，并可能再次触发滑块。

### 快手 (`KUAISHOU`)
- 必须按 SOP 切换 **`我是员工` → `短信登录`**，提交按钮文字为 **`快手商家账号登录`**。
- 商家后台采用 Ant Design，两字中文按钮带空格（`确 定`、`查 询`、`导 出`、`下 载`），选择器必须同时兼容带空格写法及 `.ant-modal-confirm-btns .ant-btn-primary`。
- 结算账单与资金导出记录入口为 `https://s.kwaixiaodian.com/zone/fund/accounting/export-list`；`202611资金账单.csv` 为 **GBK/GB18030 编码**，在 `fileParser.ts` 中必须跳过 `officeCrypto.isEncrypted()` 检测并用 `TextDecoder('gb18030')` 解码。
- 订单导出表为 AES 加密 `.xlsx`，需在 `/zone/order/exportList` 点 `发送文件提取码 → 确 定`，下载后从 QQ 邮箱提取文件提取码调用 `officecrypto-tool` 自动解密；页面右下角“快手电商运营小二”浮窗会遮挡按钮，点击需加 `{ force: true }`。

### 小红书 (`XIAOHONGSHU`)
- 千帆后台为 SPA，未登录时 URL 仍可能停留在 `ark.xiaohongshu.com/app-system/home`，必须结合 DOM 检测登录表单；首页常弹 `.d-modal-mask` 遮罩，需先按 `Escape` / 点关闭按钮清理。
- 真实菜单 URL：
  - 订单明细：`https://ark.xiaohongshu.com/app-order/order/query`
  - 资金明细：`https://ark.xiaohongshu.com/app-merchant/third-settle/account`（下载文件名为 `货款明细xxxx.xlsx`，**在 `classifyFileType` 中必须优先按表头归类为 `FUND`，严禁按“货款”文件名误判为 `SETTLEMENT`**）
  - 结算明细：`https://ark.xiaohongshu.com/app-finance/bill/to-settle` → 切「结算明细」标签 → 「历史报表」中需精准匹配标题含 **`订单货款-导出订单`** 且状态为 **`可下载`** 的行，排除 0 条的 **`其他服务款`** 空表。
- 结算明细 Excel 为两级合并表头，`fileParser.ts` 已自动将第 2 行提升为真实列名。

---

## 6. 本地启动与校验命令

### 1. 环境变量与数据库
- PostgreSQL：`localhost:5432`，库名 `ecommerce_reconciliation`
- 复制 `backend/.env.example` 为 `backend/.env` 并确认 `DATABASE_URL` 与 `PORT=3011`

### 2. 后端服务（默认端口 `3011`）
```bash
cd backend
pnpm.cmd install
pnpm.cmd prisma:push
pnpm.cmd prisma:seed
pnpm.cmd dev        # 开发模式热重载
pnpm.cmd build      # TypeScript 编译校验
pnpm.cmd test       # 勾稽引擎单元测试 + 滑块求解算法测试（10 项）
pnpm.cmd slider:selftest   # 滑块端到端自测（起本地仿真验证码页 + 真 Chromium，不碰线上）
```

### 2.1 滑块自动化环境变量（全部可选，写在 `backend/.env`）
| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `SLIDER_AUTO` | `1` | 设 `0` 关闭全自动求解，退回人工小窗 |
| `SLIDER_MAX_ATTEMPTS` | `3` | 单次出现最多拖几把 |
| `SLIDER_SETTLE_MS` | `1200` | 每次拖动后等待结果的时间 |
| `SLIDER_SPEED` | `fast` | 轨迹时间倍率档：`fast`/`middle`/`slow` 或数字 |
| `SLIDER_TRACK_ID` | 空 | 固定用轨迹库里的某条轨迹（复现问题用） |
| `SLIDER_DEBUG` | `0` | 设 `1` 输出识别分数/取图尺寸等排查日志 |

### 3. 前端服务（默认端口 `5178`，Vite 自动代理 `/api` → `http://localhost:3011`）
```bash
cd frontend
pnpm.cmd install
pnpm.cmd dev        # 开发模式热重载
pnpm.cmd build      # vue-tsc + Vite 构建校验
```
