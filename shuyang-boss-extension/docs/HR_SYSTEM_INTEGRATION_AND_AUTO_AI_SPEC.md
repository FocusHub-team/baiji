# 舒氧人事系统（HR Dashboard）与 BOSS 招聘插件对接 & 上传简历自动 AI 分析开发文档

> **文档定位**：本文件为面向 AI 编码助手（Codex / Cursor / Claude Code 等）及研发人员的**可直接执行开发规格书**。  
> **目标代码库**：
> 1. **人事系统后端**：`hr-dashboard`（目录 `app/`，默认端口 `3300`，核心文件 `app/server.js`、`app/recruiting.js`、`app/recruit-manual-material.js`、`app/db.js`）
> 2. **BOSS 招聘 Chrome 插件**：`shuyang-boss-extension`（MV3 扩展，核心对接文件 `background.js`、`content/panel.js`、`content/chat-auto-reply.js`、`shared/defaults.js`）

---

## 一、背景与改造目标

目前 Chrome 插件已跑通 BOSS 直聘端「筛选 → 分批打招呼 → 监听回复求简历 → 自动点同意 → 抓取真实 PDF/DOCX 附件流」全链路，并通过 Cookie 登录态直连人事系统现成接口实现简历入库。

本轮需要由人事系统侧（及联调侧）完成以下 **4 项核心能力升级**：

1. **固化并完善「插件 ↔ 人事系统」对接接口契约**
   - 保证插件直连模式（复用浏览器 `hr_token` Cookie）稳定幂等、防重复建档、准确识别简历内真实姓名（含带字间距的中文姓名），识别不到则统一标为 `未识别成功`，并支持单条补传附件。
   - 明确各接口请求体、响应体、状态码与错误处理规范。
2. **简历上传后自动触发 AI 深度分析**
   - 当前 `POST /api/recruiting/candidates/upload` 与 `POST /api/recruiting/candidates/:id/manual-resume` 仅做了本地规则初判（`ruleAnalyze`），必须人工点击「▸ 更多操作 → AI分析」才会调大模型评分。
   - **改造目标**：无论是插件自动推送简历，还是 HR 手动上传/补传简历，只要入库时包含有效简历正文（`resume_text`）且系统已配置大模型 Key，**后端自动异步触发 AI 分析并回写最终评分、匹配度与 AI 评语**，无需人工逐个点击。
3. **N 人 / N 台电脑多机并发锁与防重协调（支持任意水平扩展）**
   - 现场支持 **任意 N 台电脑（3 台、4 台、10+ 台，对应 N 个不同 BOSS 账号）** 同时运行插件并接入同一台总控人事系统，必须增加 **服务端写入串行锁 + 候选人级幂等锁 + 跨账号双键指纹防重锁（带 TTL 过期自动释放）**，避免多台电脑同时打招呼同一人、同时上传同一简历造成重复建档、`sql.js` 落盘冲突或重复消耗 AI Token。
4. **总控断连检测、强提醒与离线兜底机制（支持任意 N 端）**
   - 当总控人事系统关机、断网、DHCP IP 变化或登录态失效，导致 1 台或全部 N 台电脑连不上总控时，插件与总控侧必须具备**心跳检测（内存态不写盘）+ 醒目横幅/桌面弹窗提醒 + 离线待补传队列 + 飞书失联告警（可选）**，防止业务静默中断或数据丢失。

---

## 二、现有系统架构与文件锚点（必读）

开发前请先核对以下真实代码位置（基于 `人事系统/app/`）：

| 文件 | 关键位置 / 符号 | 当前行为 |
|---|---|---|
| `app/server.js` | `app.post('/api/login')`（约 L489） | 校验 `username/password`，签发 `hr_token` Cookie |
| `app/server.js` | `requireAuthApi`（约 L599） | 校验 `req.cookies.hr_token`，未登录返回 `401` |
| `app/server.js` | `app.get('/api/me')`（约 L631） | 返回当前登录人 `{ success: true, name, role, permissions }` |
| `app/server.js` | `app.use('/api/recruiting', ...)`（约 L1287） | 挂载招聘模块路由，需要 `recruiting` 模块权限 |
| `app/recruiting.js` | `extractFacts(text, fallbackName)`（约 L1225） | 从简历文本提取姓名/年限/薪资/学历/城市 |
| `app/recruiting.js` | `ruleAnalyze(candidate, files)`（约 L1680） | 规则初判 + `standardizeRecruitScore`（行业30/年限20/能力30/项目20） |
| `app/recruiting.js` | `recruitModelConfig()` & `vectorAnalyze(...)`（约 L4636–L4730） | 读取 `OPENAI_API_KEY` / `VECTORENGINE_API_KEY` 调 OpenAI 兼容大模型分析 |
| `app/recruiting.js` | `router.get('/jobs')`（约 L6623） | 返回 `{ success, month, jobs, all_jobs, active_job_keys }` |
| `app/recruiting.js` | `router.get('/candidates')`（约 L6997） | 支持 `?job_key=...&status=...` 查询候选人列表 |
| `app/recruiting.js` | `router.patch('/candidates/:id/name')`（约 L7354） | 单独修正候选人姓名 |
| `app/recruiting.js` | `router.post('/candidates/upload')`（约 L7451） | `multipart/form-data` 上传简历建档，目前只跑 `ruleAnalyze` |
| `app/recruiting.js` | `router.post('/candidates/:id/manual-resume')`（约 L7526） | 已有候选人补传简历，目前未重新评分也未触发 AI 分析 |
| `app/recruiting.js` | `router.post('/candidates/:id/analyze')`（约 L8186） | 手动触发单人 AI 分析，更新 `analysis_json / final_score / decision` |
| `app/recruit-manual-material.js` | `createManualMaterials().handler('resume')`（约 L69–L124） | 处理 `manual-resume` 文件落地与 `resume_text` 追加 |

---

## 三、插件与人事系统对接契约（已落地 & 需保障兼容）

### 3.1 鉴权与跨域说明
- **鉴权方式**：Chrome 插件 `background.js`（Service Worker）在 `manifest.json` 已声明 `host_permissions`（含内网 IP 及 `http://127.0.0.1/*`），所有请求携带 `credentials: 'include'` 自动复用同一 Chrome 浏览器中已登录人事系统的 `hr_token` Cookie。
- **快捷登录**：插件也支持调用 `POST /api/login`（JSON：`{ username, password }`）写入 Cookie，并调用 `GET /api/me` 检测登录态。
- **要求**：人事系统切勿破坏 `hr_token` Cookie 在局域网 HTTP 下的同源发送（`SameSite` / `Secure` 保持现有 `secureSessionCookie(req)` 逻辑即可）。

### 3.2 插件调用的完整接口清单

#### 1. 检测登录态
- **请求**：`GET /api/me`（带 Cookie）
- **成功响应（200）**：`{ "success": true, "name": "周文莹", "role": "admin" }`
- **未登录（401）**：`{ "success": false, "message": "Unauthorized" }`

#### 2. 拉取岗位库（用于插件 SOP 岗位 ↔ `job_key` 映射）
- **请求**：`GET /api/recruiting/jobs?month=YYYY-MM`
- **成功响应（200）**：
  ```json
  {
    "success": true,
    "month": "2026-12",
    "active_job_keys": ["custom_224511c2", "custom_17855da6"],
    "all_jobs": [
      { "key": "custom_224511c2", "title": "商品计划", "displayTitle": "商品计划" }
    ],
    "jobs": [...]
  }
  ```

#### 3. 查重（防重复建档）
- **请求**：`GET /api/recruiting/candidates?job_key=<job_key>`
- **插件逻辑**：按归一化姓名 + `job_key` 检查是否已存在候选人；若已存在则走接口 5（补传简历），否则走接口 4（新建档并上传简历）。

#### 4. 新建候选人并上传 PDF/DOCX 简历（核心入口）
- **请求**：`POST /api/recruiting/candidates/upload`
- **Content-Type**：`multipart/form-data`
- **字段**：
  | 字段名 | 类型 | 必填 | 说明 |
  |---|---|---|---|
  | `job_key` | string | 是 | 人事系统岗位库中的唯一 `key`（如 `custom_224511c2`） |
  | `name` | string | 否 | 候选人姓名（若简历正文可解析出真实全名，优先以简历正文为准；切勿传 `昨天`/`已交换电话` 等界面词） |
  | `source` | string | 否 | 固定传 `BOSS直聘` |
  | `month` | string | 否 | `YYYY-MM` |
  | `followup_hr` | string | 否 | 当前上传简历的 BOSS 账号所绑定的「跟进 HR」姓名（需匹配 `/api/recruiting/followup-options` 名单，如 `周文莹` / `邓小连` / `谭晶`） |
  | `boss_account_phone` | string | 否 | 上传简历的 BOSS 账号手机号（供总控审计或做账号→HR 自动映射） |
  | `notes` | string | 否 | 来源说明、SOP 初筛命中情况、BOSS `geekId` |
  | `resume` | File | 建议必填 | 从 BOSS 抓取到的真实 PDF / DOCX 二进制流 |
- **响应（200）**：
  ```json
  {
    "success": true,
    "candidate": {
      "id": "cand_xxx",
      "job_key": "custom_224511c2",
      "name": "<简历正文或对话中识别出的真实姓名，均未识别出则填：未识别成功>",
      "status": "已解析",
      "final_score": 54,
      "decision": "匹配度低",
      "resume_text": "...",
      "ai_analysis_status": "queued"
    }
  }
  ```

#### 5. 已有候选人补传简历附件
- **请求**：`POST /api/recruiting/candidates/:id/manual-resume`
- **Content-Type**：`multipart/form-data`
- **字段**：`resume`（单文件，`upload.single('resume')`）
- **建议增强响应**：在现有 `{ success, reused, notice, file_id }` 基础上**增加返回 `candidate` 和 `ai_analysis_status`**，便于插件和前端立即刷新展示。

#### 6. 姓名修正（简历正文提取到真实姓名后回写）
- **请求**：`PATCH /api/recruiting/candidates/:id/name`
- **Body**：`{ "name": "<从简历正文提取的真实姓名>" }`
- **说明**：仅当从简历正文成功提取到真实姓名时才调用此接口覆盖；若简历正文和 BOSS 对话顶栏都未识别出姓名，则保持为 **`未识别成功`**，不得随意编造姓名。

#### 7. 跟进 HR 绑定（按上传简历的 BOSS 账号自动归属）
- **拉取可选名单**：`GET /api/recruiting/followup-options` → `{ "success": true, "names": ["周文莹", "邓小连", "谭晶"] }`
- **绑定接口**：`PATCH /api/recruiting/candidates/:id/followup`
- **Body**：`{ "followup_hr": "<对应HR姓名>", "updated_at": <候选人最新updated_at时间戳> }`
- **规则**：
  - 插件每个 BOSS 账号均可单独配置 `followupHr`（如账号③ `15727701398` → `谭晶`）；
  - 上传简历后自动调用该接口将候选人归属给对应 HR（且**仅当原候选人 `followup_hr` 为空/未分配时写入，绝不覆盖已有分配**）；
  - 建议总控后端在 `POST /api/recruiting/candidates/upload` 建档时也原生接收 `req.body.followup_hr`（校验在 `followupOptions()` 名单内则直接写入 `recruit_candidates.followup_hr`），减少一次额外的 PATCH 请求。

---

## 四、核心开发任务 1：上传简历后自动进行 AI 分析

### 4.1 架构设计原则（非常重要）
1. **HTTP 响应绝不阻塞**：调用大模型（DeepSeek / OpenAI / VectorEngine）通常耗时 5–25 秒。`POST /candidates/upload` 与 `POST /candidates/:id/manual-resume` **必须先完成文件保存 + `ruleAnalyze` 规则初判 + `saveDb()` 并立即返回 200**，然后**异步入队**执行 AI 分析。
2. **并发受控 + 单候选人去重**：插件分批收简历时可能连续上传 5–10 份 PDF；且 `app/db.js` 使用 `sql.js`（内存库 + 整文件原子落盘）。必须使用**受控异步队列**（建议最大并发 `2`，同一 `candidateId` 正在分析或已在队列中则合并去重），避免大模型限流和 DB 写入冲突。
3. **无 Key / 超时 / 报错安全降级**：
   - 若 `recruitModelConfig().apiKey` 为空，或环境变量 `RECRUIT_AUTO_AI_ON_UPLOAD === 'false'`：不报错、不阻塞，保持规则初判结果，标记 `ai_analysis_status = 'skipped'`。
   - 若调用大模型失败/超时：回落写入 `analysis_json = { ...ruleResult, source: 'rule_fallback', ai_error: err.message }`，记录 `recruit_events` 事件，**绝不导致进程崩溃或覆盖已保存的简历文件**。
4. **复用统一分析函数**：把 `router.post('/candidates/:id/analyze')`（`app/recruiting.js` L8186–L8215）里的核心执行体抽离为独立函数 `runCandidateAiAnalysis(candidateId, options)`，让「手动点 AI 分析」和「上传后自动 AI 分析」共用 100% 同一套逻辑。
5. **与插件端防重复触发约定（重要）**：插件端在后端未升级前会兜底异步调一次 `POST /api/recruiting/candidates/:id/analyze`；**一旦人事系统后端实现了本节的自动入队逻辑，请在 `upload` 和 `manual-resume` 的 JSON 响应中务必返回 `ai_analysis_status: "queued"`（或 `"already_queued"`）**——插件检测到该字段后会自动跳过客户端触发，确保每份简历只分析一次、绝不重复消耗大模型 Token。

### 4.2 具体代码改造清单

#### 步骤 A：在 `app/recruiting.js` 中抽取统一分析函数与异步队列
建议在 `app/recruiting.js` 的 `vectorAnalyze` 附近新增以下模块：

```js
// ===== 上传后自动 AI 分析队列（并发受控 + 候选人级去重） =====
const AUTO_AI_CONCURRENCY = Math.max(1, Number(process.env.RECRUIT_AUTO_AI_CONCURRENCY || 2));
const autoAiQueue = [];
const autoAiPendingIds = new Set();
let autoAiActiveCount = 0;

function isAutoAiOnUploadEnabled() {
  if (String(process.env.RECRUIT_AUTO_AI_ON_UPLOAD || '').toLowerCase() === 'false') return false;
  const config = recruitModelConfig();
  return Boolean(config && config.apiKey);
}

async function runCandidateAiAnalysis(candidateId, options = {}) {
  const { trigger = 'manual', throwOnNoKey = false } = options;
  const config = recruitModelConfig();
  if (!config.apiKey) {
    if (throwOnNoKey) {
      const err = new Error(`招聘 AI 分析已启用，请先在本机 .env.local 配置 ${config.keyName} 并重启服务。`);
      err.status = 503;
      throw err;
    }
    return { skipped: true, reason: 'no_api_key' };
  }

  const candidate = await getCandidate(candidateId);
  if (!candidate) {
    if (throwOnNoKey) {
      const err = new Error('Candidate not found');
      err.status = 404;
      throw err;
    }
    return { skipped: true, reason: 'not_found' };
  }

  // 无有效简历正文时不浪费大模型 Token
  if (!String(candidate.resume_text || '').trim()) {
    return { skipped: true, reason: 'empty_resume_text' };
  }

  const files = candidate.files || [];
  const ruleResult = ruleAnalyze(candidate, files);
  let analysis = ruleResult;
  let status = '已解析';

  try {
    analysis = await vectorAnalyze(candidate, files, ruleResult);
  } catch (e) {
    analysis = { ...ruleResult, source: 'rule_fallback', ai_error: e.message };
    status = '已解析';
  }

  const score = Number.isFinite(Number(analysis.score_total))
    ? Math.round(Number(analysis.score_total))
    : ruleResult.score_total;
  const decision = analysis.decision || decisionFromScore(score);
  const bossMessage = analysis.boss_message || ruleResult.boss_message;

  const db = await getDb();
  db.run(
    `UPDATE recruit_candidates
     SET status=?, analysis_json=?, rule_json=?, final_score=?, decision=?, boss_message=?, updated_at=?
     WHERE id=?`,
    [status, JSON.stringify(analysis), JSON.stringify(ruleResult), score, decision, bossMessage, now(), candidate.id]
  );
  await insertEvent(candidate.id, 'analyze', {
    trigger,
    source: analysis.source,
    score,
    decision,
    ai_error: analysis.ai_error || null,
  });
  await saveDb();
  await rerankTodayJob(candidate.job_key);

  return { skipped: false, candidate: await getCandidate(candidate.id) };
}

function drainAutoAiQueue() {
  while (autoAiActiveCount < AUTO_AI_CONCURRENCY && autoAiQueue.length > 0) {
    const task = autoAiQueue.shift();
    autoAiActiveCount++;
    runCandidateAiAnalysis(task.candidateId, { trigger: task.trigger, throwOnNoKey: false })
      .catch((err) => {
        console.error(`[recruiting:auto-ai] candidate=${task.candidateId} failed:`, err?.message || err);
      })
      .finally(() => {
        autoAiPendingIds.delete(task.candidateId);
        autoAiActiveCount--;
        drainAutoAiQueue();
      });
  }
}

function enqueueAutoAiAnalysis(candidateId, options = {}) {
  if (!candidateId || !isAutoAiOnUploadEnabled()) return 'skipped';
  if (autoAiPendingIds.has(candidateId)) return 'already_queued';
  autoAiPendingIds.add(candidateId);
  autoAiQueue.push({ candidateId, trigger: options.trigger || 'upload' });
  setImmediate(drainAutoAiQueue);
  return 'queued';
}
```

#### 步骤 B：在 3 个入口接入统一逻辑
1. **`POST /api/recruiting/candidates/upload`（`app/recruiting.js` 约 L7514）**：
   - 在 `await rerankTodayJob(jobKey);` 之后、返回响应前：
     ```js
     const aiStatus = seed.resume_text
       ? enqueueAutoAiAnalysis(candidateId, { trigger: 'upload' })
       : 'skipped';
     const candidate = await getCandidate(candidateId);
     res.json({ success: true, candidate, ai_analysis_status: aiStatus });
     ```
2. **`POST /api/recruiting/candidates/:id/manual-resume`（`app/recruit-manual-material.js` + `app/recruiting.js` L7523）**：
   - 给 `createManualMaterials({ ..., onResumeAttached })` 增加一个可选回调 `onResumeAttached(candidateId)`；
   - 在 `app/recruit-manual-material.js` L115（`await saveDb();` 之后），若 `kind === 'resume' && !saved.reused && typeof onResumeAttached === 'function'`，调用 `const aiStatus = onResumeAttached(req.params.id);` 并在 `res.json({ success: true, ...saved, candidate: await getCandidate(req.params.id), ai_analysis_status: aiStatus })` 中返回。
   - 在 `app/recruiting.js` 创建 `manualMaterials` 时传入 `onResumeAttached: (cid) => enqueueAutoAiAnalysis(cid, { trigger: 'manual_resume' })`。
3. **`POST /api/recruiting/candidates/:id/analyze`（`app/recruiting.js` L8186）**：
   - 简化为直接调用 `runCandidateAiAnalysis(req.params.id, { trigger: 'manual', throwOnNoKey: true })`，消除重复代码。

#### 步骤 C：前端列表状态体验优化（`app/public/index.html`）
- 候选人处于 `ai_analysis_status === 'queued'`（或刚上传且尚未生成 `analysis_json`）时，在列表或上传提示中展示「已入库，AI 分析中（约 5–15 秒后刷新可见）」，避免 HR 误以为没有触发。
- 手动点击「AI分析」时给按钮增加 `disabled` + `分析中...` 状态，并在返回 503/500 时用明确弹窗/Toast 提示原因（不再静默在顶部滚出视野）。

---

## 五、核心开发任务 2：服务端简历姓名与年限提取增强（`app/recruiting.js`）

在实测 BOSS 真实简历时发现 2 个常见问题，建议同步修复 `extractFacts(text, fallbackName)`（`app/recruiting.js` L1225）：

1. **带字间距的中文姓名提取失败**：
   - 真实案例：PDF 解析后姓名为单独一行且字间带空格（例如 `张 三 丰`），或前面带 iconfont 私有区字符（`\uE000-\uF8FF`）。
   - 修复：在 `extractFacts` 中按行扫描前 35 行，先去除 `[\uE000-\uF8FF]`，若整行匹配 `/^[\u4e00-\u9fa5](?:\s*[\u4e00-\u9fa5]){1,3}$/` 则去空格归一化（并排除「个人简历 / 工作经历 / 教育背景 / 求职意向 / 基本信息」等非姓名标题词）。
   - **优先级**：先在简历正文里提取真实全名；简历里没写姓名再回退到 BOSS 对话顶栏传来的 `fallbackName`；若两边都识别不出来，统一写 **`未识别成功`**，绝不编造姓名。
2. **出生年份被误识别为工作年限**：
   - 真实案例：简历写 `98年`（出生年份）被正则 `/(\d{1,2})\s*年/` 误提取成 `98年经验`。
   - 修复：限制合理工作年限范围 `0 <= years <= 40`，且排除 `出生|生于|9\d年|0\d年|19\d\d年|20\d\d年` 等出生/毕业年份上下文。

---

## 六、核心开发任务 3：N 人 / N 台电脑多机并发锁与水平扩展设计

> **业务场景**：现场支持 **任意 N 台电脑（3 人、4 人、10+ 人）** 分别登录不同 BOSS 账号，同时运行插件并连接**同一台总控人事系统**（端口 `3300`）。由于 `app/db.js` 使用 `sql.js`（内存 SQLite + 整文件落盘），且不同 BOSS 账号下同一求职者的 `geekId` 可能不同，必须按以下规范分层加锁并支持 N 端扩展。

### 6.1 三层锁与 N 端扩展设计

| 锁层级 | 解决的问题 | 实现位置 | 核心机制 |
|---|---|---|---|
| **L1：DB 写入串行锁** | N 台电脑并发上传 + 后台 AI 分析同时 `saveDb()` 导致文件竞争或事务冲突 | `app/db.js` / `app/recruiting.js` | 所有写库操作通过单一 Promise 链（`withDbWriteLock(fn)`）串行化落盘；**当并发终端超过 10+ 台时，建议平滑替换为原生 `better-sqlite3`（WAL 模式）或 PostgreSQL** |
| **L2：候选人入库幂等锁** | 多台电脑同时上传同一人或同一份 PDF，导致重复建档、覆盖已有数据或重复扣 AI Token | `app/recruiting.js` | 按 `lockKey = job_key + ':' + normalizeName(name)` 与 `file_sha256` 加内存互斥锁 + 库内原子查重；**严格遵循「只增不覆盖」**：已存在且已有简历时直接返回 `{ success: true, reused: true, candidate }`，**绝不覆盖已有姓名、面试状态、评分或已有附件，也不重复触发 AI 分析** |
| **L3：跨账号双键防重锁（带 TTL）** | N 个不同 BOSS 账号的 `geekId` 加密串可能不一致，单靠 `geekId` 无法跨账号拦截同一求职者 | 总控新增 `/api/recruiting/boss-locks/*` + SQLite 表 | 每次抢锁同时校验并原子锁定主锁键 `lock_key`（`geekId`）与备用指纹键 `alt_lock_keys`（`姓名|年龄|学历|最近公司前6字`），任意一键命中即拒绝重复打招呼；带 `expires_at` 防止某台电脑断电死锁 |

> **部署运维必做项（防 N 台电脑集体断连）**：
> 1. 作为总控人事服务器的那台电脑，务必在公司路由器中配置 **静态 IP / DHCP 地址保留**（固定内网 IP）；
> 2. N 位 HR 各自使用自己的 `app_users` 账号登录人事系统，上传简历时通过 `followup_hr`（或 `req.user.name`）自动归属跟进人，互不串账；
> 3. N 人同时传简历时，AI 队列遇大模型 `429 Rate Limit` 或超时需执行**指数退避重试**（5s → 15s → 30s，最多 3 次）。

### 6.2 跨机防重锁数据表与接口契约（总控人事系统新增）

#### 数据表 `boss_sync_locks`（在 `recruiting.ensureSchema()` 中自动建表）
```sql
CREATE TABLE IF NOT EXISTS boss_sync_locks (
  lock_key TEXT PRIMARY KEY,          -- 例如: "greet:<job_key>:id:<geekId>" 或 "greet:<job_key>:fp:<姓名|年龄|学历|公司前6字>"
  lock_type TEXT NOT NULL,            -- 'greet' | 'upload'
  job_key TEXT NOT NULL DEFAULT '',
  owner_machine TEXT NOT NULL,        -- 客户端唯一标识，如 "PC-17875722062"（支持任意 N 台）
  status TEXT NOT NULL DEFAULT 'locked', -- 'locked'(处理中) | 'done'(已完成，永久防重)
  expires_at INTEGER NOT NULL,        -- 毫秒时间戳（status='locked' 时默认 10 分钟；status='done' 时设为长期/永不过期）
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_boss_sync_locks_expires ON boss_sync_locks(expires_at);
```

#### 新增接口（挂在 `/api/recruiting/boss-locks`，复用 `requireAuthApi`）
1. **抢占锁（支持双键原子抢占）：`POST /api/recruiting/boss-locks/claim`**
   - 请求体：
     ```json
     {
       "lock_key": "greet:custom_224511c2:id:d4a4f2e94295c60c",
       "alt_lock_keys": ["greet:custom_224511c2:fp:张三|28|本科|杭州某服饰"],
       "lock_type": "greet",
       "job_key": "custom_224511c2",
       "owner_machine": "PC-17875722062",
       "ttl_ms": 600000
     }
     ```
   - 服务端逻辑（需在 `withDbWriteLock` 单事务内执行）：
     - 将 `[lock_key, ...alt_lock_keys]` 合并为 `allKeys`（去重非空）：
     - 先检查 `allKeys` 中**任意一个键**：
       - 若存在 `status='done'` → 返回 `{ success: true, acquired: false, reason: 'already_done', owner_machine }`；
       - 若存在 `status='locked'` 且 `expires_at > now` 且 `owner_machine !== req.owner_machine` → 返回 `{ success: true, acquired: false, reason: 'locked_by_other', owner_machine, expires_at }`；
     - 若全部未冲突（不存在 / 已过期 / 同机重入）→ 在同一事务内将 `allKeys` 全部 `INSERT OR REPLACE` 为 `status='locked'`，返回 `{ success: true, acquired: true }`。
2. **完成转永久防重 / 释放锁：`POST /api/recruiting/boss-locks/release`**
   - 请求体：`{ "lock_key": "...", "alt_lock_keys": ["..."], "owner_machine": "...", "result": "done" | "abort" }`
   - 同时对 `[lock_key, ...alt_lock_keys]` 生效：
     - `result === 'done'`：全部更新 `status='done'`（长期防重，另外 N-1 台电脑永不再重复打招呼/重复上传）；
     - `result === 'abort'`（例如打招呼失败或中途取消）：全部 `DELETE` 释放，允许后续重试。

---

## 七、核心开发任务 4：总控断连检测、强提醒与离线兜底机制

> **业务场景**：当总控人事系统所在电脑关机、重启、断网、局域网 DHCP 换了 IP，或浏览器 `hr_token` 过期导致**连不上总控**时，不能静默失败，必须第一时间提醒操作员并保护数据不丢失。

### 7.1 总控侧：健康检查与 N 端动态心跳监控（内存态，不写盘）
在 `app/recruiting.js`（或 `app/server.js`）新增：
1. **轻量化心跳接口：`POST /api/recruiting/clients/heartbeat`**
   - 请求体：`{ "client_id": "PC-17875722062", "account_phone": "17875722062", "page": "recommend|chat", "pending_uploads": 0 }`
   - **重要性能约束**：客户端心跳仅保存在服务端**内存 `Map`** 中（`clientHeartbeats.set(client_id, { last_seen_at, ip, account_phone, pending_uploads })`），**严禁每次心跳调用 `saveDb()` 写磁盘**，确保 N 台电脑每分钟报活零磁盘压力。
   - 返回动态统计（不硬编码台数）：
     ```json
     {
       "success": true,
       "server_time": 1797476523840,
       "db_ready": true,
       "ai_enabled": true,
       "ai_queue_length": 1,
       "online_clients": 4,
       "total_registered_clients": 4
     }
     ```
2. **总控页面在线状态展示 & 失联告警（可选）**：
   - 在人事系统「招聘管理」顶部动态展示 `在线 BOSS 端：X / 已注册 Y 台`（支持任意 N 台）；
   - 若某台已注册电脑超过 `10 分钟` 无心跳，或 `online_clients === 0`（全部失联），在页面标红提示；如开启了飞书通知（`OUTBOUND_NOTIFICATIONS_ENABLED === 'true'`），可向运维/HR 群发送一次去重失联提醒（30 分钟内同故障不重复刷屏）。

### 7.2 插件侧（N 台电脑通用）：错峰心跳 + 三级强提醒 + 离线队列

1. **随机错峰心跳检测**：
   - 插件开启「启用自动推送至人事系统」后，每 **55~65 秒**（带随机抖动）调一次 `POST /api/recruiting/clients/heartbeat`（单次超时 `5.5 秒`），分批打招呼启动也带 `0~25 秒` 随机错峰，避免 N 台电脑整点同时撞峰。
2. **故障精准分类与三级提醒**（连续失败 **2 次** 立即触发）：
   - **错误分类**：
     - `NETWORK_UNREACHABLE`（`Failed to fetch` / 超时）：提示 **「无法连接总控人事系统（请检查总控电脑是否开机、局域网是否连通、IP 是否变化）」**；
     - `AUTH_EXPIRED`（HTTP `401`）：提示 **「总控人事系统登录已过期，请重新登录」**；
     - `SERVER_ERROR`（HTTP `5xx`）：提示 **「总控人事系统服务异常（HTTP 5xx），请联系管理员检查日志」**。
   - **三级提醒方式**（确保人不在当前标签页也能看到）：
     1. **插件面板顶部常驻红色告警横幅**（置顶不可折叠，带「立即重连」「打开人事系统」按钮）；
     2. **浏览器桌面系统通知**（`chrome.notifications.create`，需在 `manifest.json` 的 `permissions` 中补充 `"notifications"`，即使浏览器最小化也能弹窗提醒，同故障每 10 分钟提醒一次防轰炸）；
     3. **插件图标角标标红**（`chrome.action.setBadgeText({ text: '断连' })` + 红色背景 `#F56C6C`，恢复连接后自动清空）。
3. **断连期间的保护与离线兜底**：
   - **打招呼保护（防 3 台电脑失联时撞车）**：总控断连时，默认**自动暂停「9:00-16:00 分批托管自动打招呼」**并提示原因（同时在「风控」页签提供可选项「总控断连时允许单机继续运行」，默认关闭）。
   - **简历待补传队列（绝不丢简历）**：若收简历时总控临时断连，把待上传条目写入 `chrome.storage.local` 的 `pendingHrUploadQueue`（记录 `candidateName / jobKey / fileUrl / filename / externalCandidateId / failedReason / retryCount`）；一旦心跳检测到总控恢复连通，自动按队列顺序补传并提示「已恢复连接，自动补传 X 份简历成功」。

---

## 八、环境变量与模型配置说明（`.env.local`）

`app/recruiting.js` 的 `recruitModelConfig()` 原生兼容任意 OpenAI 协议模型（包括 DeepSeek、VectorEngine、OpenAI）：

```env
# 示例：使用 DeepSeek（已实测可用）
OPENAI_API_KEY=sk-你的密钥
OPENAI_BASE_URL=https://api.deepseek.com/v1
OPENAI_MODEL=deepseek-chat

# 上传简历后是否自动触发 AI 分析（默认 true，设为 false 可关闭）
RECRUIT_AUTO_AI_ON_UPLOAD=true
# 自动 AI 分析最大并发数（默认 2）
RECRUIT_AUTO_AI_CONCURRENCY=2
```

> **安全提醒**：密钥仅保存在服务器本机 `.env.local` 中，严禁提交进 Git 仓库。

---

## 九、验收测试清单（交付前逐项验证）

开发完成后，请按以下步骤执行端到端自测（均通过才算完成）：

1. **上传 PDF 自动触发 AI 分析**：
   - 调用 `POST /api/recruiting/candidates/upload` 上传一份带正文的 PDF 简历（`job_key` 填真实岗位 Key）。
   - **预期**：接口在 **1 秒内** 返回 `200`，响应中 `ai_analysis_status: "queued"`，且已有规则初判 `final_score`；等待 10–20 秒后查询 `GET /api/recruiting/candidates`，该候选人的 `analysis.source` 自动变为 `"vectorengine"`（AI 分析完成），`final_score`、`decision` 与 `summary` 自动更新，且 `recruit_events` 新增一条 `trigger: "upload"` 的 `analyze` 记录。
2. **补传简历（`manual-resume`）自动触发 AI 分析**：
   - 对一个无简历正文的候选人调用 `POST /api/recruiting/candidates/:id/manual-resume` 上传 PDF。
   - **预期**：返回 `200` 且 `ai_analysis_status: "queued"`；10–20 秒后自动完成 AI 评分并更新列表；重复上传同一份文件（`reused: true`）**不重复**触发 AI 分析。
3. **无 Key 降级不报错**：
   - 清空 `OPENAI_API_KEY` / `VECTORENGINE_API_KEY` 后重启服务并上传 PDF。
   - **预期**：上传仍返回 `200`，`ai_analysis_status: "skipped"`，保留规则初判分数，服务无报错退出。
4. **三台电脑并发锁与防重验证**：
   - 模拟 3 个不同 `owner_machine` 并发请求 `POST /api/recruiting/boss-locks/claim` 抢占同一个 `lock_key`：仅 1 台返回 `acquired: true`，其余 2 台返回 `acquired: false, reason: "locked_by_other"`。
   - 模拟抢锁电脑崩溃（设置 `ttl_ms: 1000` 并等待 1.5 秒不释放）：另一台电脑可自动接管该锁（`taken_over: true`），不会死锁。
   - 模拟 3 台电脑并发上传同一候选人同一份 PDF：总控库中仅存在 **1 条** 候选人记录、**1 份** 附件文件、仅触发 **1 次** AI 分析，无 `sql.js` 写锁冲突。
5. **总控断连提醒与恢复补传验证**：
   - 停止总控 3300 服务，观察插件端：60 秒内（或手动操作时）弹出红色告警横幅 + 桌面系统通知 + 插件图标显示 `断连` 红色角标，自动托管暂停打招呼，未上传简历进入 `pendingHrUploadQueue`。
   - 重新启动总控 3300 服务：心跳自动恢复，红标与告警自动解除，离线队列中的简历自动补传入库并触发 AI 分析。
6. **姓名与年限提取验证**：
   - 上传包含带字间距姓名（如 `张 三 丰`）的 PDF → 入库姓名为 `张三丰`。
   - 上传正文无姓名但请求体传了 BOSS 对话顶栏姓名的 DOCX → 入库姓名为对话顶栏姓名。
   - 上传正文无姓名且对话顶栏也未识别出姓名的简历 → 入库姓名为 **`未识别成功`**。
   - 上传包含 `98年` 出生年份的 PDF → `years` 不得出现 `98`。
