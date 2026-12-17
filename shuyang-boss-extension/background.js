// 舒氧 BOSS 招聘 SOP 插件后台 Service Worker + 舒氧人事系统（3300）直连 & 开放 API 客户端
chrome.runtime.onInstalled.addListener(() => {
  console.log('[舒氧BOSS插件] 已安装就绪');
});

function genUuid() {
  if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function getCurrentMonthStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function getCurrentMonthCompact() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function cleanBaseUrl(url) {
  return String(url || 'http://192.168.110.75:3300').trim().replace(/\/+$/, '');
}

function isSessionMode(hrConfig) {
  return (hrConfig?.apiMode || 'session') !== 'open_api';
}

function buildHrHeaders(hrConfig, idempotencyKey, isJson = true) {
  const headers = {
    Authorization: `Bearer ${String(hrConfig.token || '').trim()}`,
    'X-App-Id': String(hrConfig.appId || 'boss-rpa-sync').trim(),
    'X-Request-Id': genUuid(),
  };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  if (isJson) headers['Content-Type'] = 'application/json';
  return headers;
}

// ===== 人事系统（3300）登录态检测 & 账号密码登录 =====
async function checkHrSession(hrConfig) {
  const base = cleanBaseUrl(hrConfig?.baseUrl);
  const res = await fetch(`${base}/api/me`, {
    method: 'GET',
    credentials: 'include',
  });
  if (res.status === 401) {
    return { loggedIn: false, message: '尚未登录人事系统' };
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(json.message || json.error || `HTTP ${res.status}`);
  }
  return { loggedIn: true, user: { name: json.name || '', role: json.role || '' } };
}

async function loginHrSystem(hrConfig, username, password) {
  const base = cleanBaseUrl(hrConfig?.baseUrl);
  const res = await fetch(`${base}/api/login`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(json.message || json.error || '用户名或密码错误');
  }
  return { name: json.name || username, role: json.role || '' };
}

// ===== 拉取岗位库 =====
async function fetchHrJobs(hrConfig) {
  const base = cleanBaseUrl(hrConfig?.baseUrl);
  if (isSessionMode(hrConfig)) {
    const month = getCurrentMonthStr();
    const res = await fetch(`${base}/api/recruiting/jobs?month=${encodeURIComponent(month)}`, {
      method: 'GET',
      credentials: 'include',
    });
    if (res.status === 401) {
      throw new Error('人事系统未登录（请先点「打开人事系统登录」或用下方账号密码登录）');
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.success === false) {
      throw new Error(json.error || json.message || `HTTP ${res.status}`);
    }
    const activeSet = new Set(json.active_job_keys || []);
    const rawList = Array.isArray(json.all_jobs) && json.all_jobs.length ? json.all_jobs : json.jobs || [];
    const normalized = rawList.map((j) => ({
      job_key: j.key || j.job_key || '',
      job_name: j.displayTitle || j.title || j.name || j.key || '',
      active_in_month: activeSet.has(j.key || j.job_key),
      aliases: Array.isArray(j.aliases) ? j.aliases : [],
      requisition_id: j.requisition_id || '',
    }));
    return { month: json.month || month, jobs: normalized, active_job_keys: json.active_job_keys || [] };
  }

  // open_api 模式（保留向后兼容）
  const month = getCurrentMonthCompact();
  const url = `${base}/api/open/v1/recruiting/jobs?month=${month}&include_all=true`;
  const res = await fetch(url, {
    method: 'GET',
    headers: buildHrHeaders(hrConfig, null, false),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(json.message || `HTTP ${res.status} (${json.code || 'ERROR'})`);
  }
  return json.data || { month, jobs: [], active_job_keys: [] };
}

// 在人事系统里按 job_key + 姓名查找已有候选人，用于免重与补传简历
async function findExistingHrCandidate(base, jobKey, name) {
  if (!name) return null;
  const qs = jobKey ? `?job_key=${encodeURIComponent(jobKey)}` : '';
  const res = await fetch(`${base}/api/recruiting/candidates${qs}`, {
    method: 'GET',
    credentials: 'include',
  });
  if (!res.ok) return null;
  const json = await res.json().catch(() => ({}));
  const list = Array.isArray(json.candidates) ? json.candidates : [];
  const norm = (s) => String(s || '').replace(/\s+/g, '').trim();
  const targetName = norm(name);
  return list.find((c) => norm(c.name) === targetName && (!jobKey || c.job_key === jobKey)) || null;
}

// ===== 候选人建档入库（阶段 A 或手工同步） =====
async function ingestCandidateToHr(hrConfig, payload) {
  const base = cleanBaseUrl(hrConfig?.baseUrl);
  if (isSessionMode(hrConfig)) {
    const jobKey = String(payload.job_key || '').trim();
    const candName = String(payload.candidate?.name || '').trim();
    if (!jobKey) throw new Error('未映射 HR 岗位 job_key');
    if (!candName) throw new Error('候选人姓名为空');

    // 先查重：同岗位同姓名已存在则不重复建档
    const existing = await findExistingHrCandidate(base, jobKey, candName);
    if (existing) {
      return {
        action: 'exists',
        candidate_id: existing.id,
        detail_url: '/#recruiting',
      };
    }

    const form = new FormData();
    form.append('job_key', jobKey);
    form.append('name', candName);
    form.append('source', payload.source || 'BOSS直聘');
    form.append('month', getCurrentMonthStr());
    const extraNotes = [
      payload.candidate?.notes || '',
      payload.candidate?.age ? `年龄:${payload.candidate.age}岁` : '',
      payload.candidate?.degree ? `学历:${payload.candidate.degree}` : '',
      payload.candidate?.years !== null && payload.candidate?.years !== undefined ? `经验:${payload.candidate.years}年` : '',
      payload.candidate?.salary ? `薪资:${payload.candidate.salary}` : '',
      payload.external_candidate_id ? `BOSS_ID:${payload.external_candidate_id}` : '',
    ]
      .filter(Boolean)
      .join('｜');
    form.append('notes', extraNotes);

    const res = await fetch(`${base}/api/recruiting/candidates/upload`, {
      method: 'POST',
      credentials: 'include',
      body: form,
    });
    if (res.status === 401) {
      throw new Error('人事系统未登录（请先在浏览器登录人事系统）');
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.success === false) {
      throw new Error(json.error || json.message || `HTTP ${res.status}`);
    }
    return {
      action: 'created',
      candidate_id: json.candidate?.id || '',
      detail_url: '/#recruiting',
    };
  }

  // open_api 模式
  const url = `${base}/api/open/v1/recruiting/candidates/ingest`;
  const idemKey = `boss_${payload.external_candidate_id}_${payload.job_key}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: buildHrHeaders(hrConfig, idemKey, true),
    body: JSON.stringify(payload),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(json.message || `HTTP ${res.status} (${json.code || 'ERROR'})`);
  }
  return json.data;
}

// 从 PDF 简历正文中精准提取候选人真实姓名（优先匹配「姓名：XXX」或独立姓名行，支持按 BOSS 姓氏如「陈女士」精配）
const RESUME_NON_NAME_WORDS = new Set([
  '个人简历', '求职简历', '简历', '基本信息', '个人资料', '个人信息', '个人简介', '个人优势', '个人总结', '自我评价', '自我介绍',
  '求职意向', '意向岗位', '期望职位', '期望城市', '工作经历', '工作经验', '实习经历', '项目经历', '项目经验', '教育背景', '教育经历',
  '在校经历', '校园经历', '专业技能', '技能特长', '职业技能', '主修课程', '核心课程', '荣誉奖项', '获奖情况', '资格证书', '证书技能',
  '联系方式', '联系信息', '兴趣爱好', '附加信息', '其他信息', '作品展示', '社会实践', '培训经历', '语言能力', '毕业院校', '出生年月',
  '期望薪资', '求职类型', '到岗时间', '工作内容', '工作职责', '主要职责', '核心成果', '离职原因', '负责品牌', '商品计划', '商品运营',
  '电商采购', '内衣买手', '服装设计', '采购专员', '运营专员', '客服专员', '网络客服', '跟单文员', '供应链', '有限公司', '杭州', '上海',
  '北京', '深圳', '广州', '本科', '大专', '硕士', '博士', '专科', '高中', '中专', '全职', '社招', '校招', '应届', '在职', '离职',
]);

function extractNameFromResumeText(resumeText, hintName = '') {
  const raw = String(resumeText || '')
    .replace(/^\[resume:[^\]]*\]\s*/i, '')
    .trim();
  if (!raw) return '';

  const surnameHint = /^([\u4e00-\u9fa5])(?:先生|女士)$/.exec(String(hintName || '').trim())?.[1] || '';

  const isPlausibleName = (s) => {
    const t = String(s || '').trim();
    if (!/^[\u4e00-\u9fa5]{2,4}$/.test(t)) return false;
    if (RESUME_NON_NAME_WORDS.has(t)) return false;
    if (/(简历|经历|经验|背景|意向|优势|评价|技能|课程|证书|联系|信息|职责|成果|公司|大学|学院|专业|城市|薪资|年月|学历|岗位|专员|经理|主管|总监|助理|运营|采购|买手|设计|客服|文员|销售|老师|护士|医生|工程师)/.test(t)) {
      return false;
    }
    return true;
  };

  // 1. 显式标签：「姓名：张俊」或「姓 名：江 义 芳」
  const mLabel = raw.match(/姓\s*名\s*[:：]\s*([\u4e00-\u9fa5](?:\s*[\u4e00-\u9fa5]){1,3})/);
  if (mLabel) {
    const compact = mLabel[1].replace(/\s+/g, '');
    if (isPlausibleName(compact)) return compact;
  }

  // 2. 若 BOSS 给了姓氏（例如「陈女士」→「陈」），优先在简历前 1200 字里找以该姓氏开头的独立姓名
  const head = raw.slice(0, 1200);
  const lines = head
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 35);

  // 把类似「江 义 芳」「张  俊」这种带字间距的独立中文姓名行归一化为「江义芳」「张俊」
  const normalizeSpacedChineseLine = (line) => {
    const cleaned = line.replace(/[\uE000-\uF8FF]/g, '').trim(); // 去掉 iconfont 私有区符号
    if (/^[\u4e00-\u9fa5](?:\s*[\u4e00-\u9fa5]){1,3}$/.test(cleaned)) {
      return cleaned.replace(/\s+/g, '');
    }
    return '';
  };

  if (surnameHint) {
    for (const line of lines) {
      const spaced = normalizeSpacedChineseLine(line);
      if (spaced && spaced.startsWith(surnameHint) && isPlausibleName(spaced)) return spaced;
      const tok = line.split(/[\s|｜/·,，:：]+/)[0];
      if (tok && tok.startsWith(surnameHint) && isPlausibleName(tok)) return tok;
    }
  }

  // 3. 查找独立一行的 2-4 字中文姓名（兼容「邱佳婉」「苏忠英」「江 义 芳」）
  for (const line of lines) {
    const spaced = normalizeSpacedChineseLine(line);
    if (spaced && isPlausibleName(spaced)) return spaced;
  }

  // 4. 查找行首紧跟「男/女/岁/手机号/邮箱」的 2-4 字姓名
  for (const line of lines) {
    const mInline = line.match(/^([\u4e00-\u9fa5](?:\s*[\u4e00-\u9fa5]){1,3})\s+(?:男|女|\d{2}岁|1[3-9]\d{9}|[\w.-]+@)/);
    if (mInline) {
      const compact = mInline[1].replace(/\s+/g, '');
      if (isPlausibleName(compact)) return compact;
    }
  }

  return '';
}

async function patchHrCandidateNameIfNeeded(base, candidate, hintName) {
  if (!candidate?.id || !candidate?.resume_text) return candidate?.name || hintName || '';
  const current = String(candidate.name || '').trim();
  const pdfName = extractNameFromResumeText(candidate.resume_text, current || hintName);
  if (!pdfName || pdfName === current) return current;
  // 只要从 PDF 简历正文里提取出了真实全名，一律以简历正文里的真实姓名为准
  try {
    const res = await fetch(`${base}/api/recruiting/candidates/${encodeURIComponent(candidate.id)}/name`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: pdfName }),
    });
    if (res.ok) return pdfName;
  } catch {
    // ignore
  }
  return current;
}

// ===== 上传真实 PDF 附件简历（阶段 B：已建档则补传 manual-resume，未建档则 upload 一步到位） =====
async function uploadMaterialToHr(hrConfig, params) {
  const base = cleanBaseUrl(hrConfig?.baseUrl);
  const {
    externalCandidateId,
    hrCandidateId = '',
    candidateName = '',
    jobKey = '',
    notes = '',
    materialKind = 'resume',
    materialText = '',
    fileUrl = '',
    filename = 'resume.pdf',
  } = params;

  // 先下载 BOSS 附件 PDF 二进制流
  let fileBlob = null;
  if (fileUrl) {
    const fileRes = await fetch(fileUrl, { credentials: 'include' });
    if (fileRes.ok) {
      fileBlob = await fileRes.blob();
    }
  }

  if (isSessionMode(hrConfig)) {
    if (!jobKey) throw new Error('该岗位未配置人事系统 job_key 映射');
    if (!fileBlob || fileBlob.size < 100) throw new Error('未能获取到有效的 PDF 简历文件流');

    let targetId = hrCandidateId;
    if (!targetId && candidateName) {
      const existing = await findExistingHrCandidate(base, jobKey, candidateName);
      if (existing) targetId = existing.id;
    }

    // 情况 1：人事系统里已有该候选人 → 直接补传简历附件并触发重解析
    if (targetId) {
      const form = new FormData();
      form.append('resume', fileBlob, filename);
      const res = await fetch(`${base}/api/recruiting/candidates/${encodeURIComponent(targetId)}/manual-resume`, {
        method: 'POST',
        credentials: 'include',
        body: form,
      });
      if (res.status === 401) throw new Error('人事系统未登录');
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.success === false) {
        throw new Error(json.error || json.message || `HTTP ${res.status}`);
      }
      const resolvedName = await patchHrCandidateNameIfNeeded(base, json.candidate, candidateName);
      return { action: 'attached_resume', candidate_id: targetId, resolved_name: resolvedName, detail_url: '/#recruiting' };
    }

    // 情况 2：尚未建档 → 直接通过 /candidates/upload 连同 PDF 一步建档 + 解析 + 打分
    const form = new FormData();
    form.append('job_key', jobKey);
    // 如果当前有从对话顶栏拿到的候选人名，先作为兜底传入；上传后若简历正文里解析出真实全名会自动覆盖
    const safeInitialName =
      candidateName && candidateName !== 'BOSS候选人' && candidateName !== '简历' && candidateName !== '未知姓名'
        ? candidateName
        : '';
    if (safeInitialName) form.append('name', safeInitialName);
    form.append('source', 'BOSS直聘');
    form.append('month', getCurrentMonthStr());
    form.append('notes', notes || `BOSS直聘自动抓取简历入库${externalCandidateId ? `｜BOSS_ID:${externalCandidateId}` : ''}`);
    form.append('resume', fileBlob, filename);

    const res = await fetch(`${base}/api/recruiting/candidates/upload`, {
      method: 'POST',
      credentials: 'include',
      body: form,
    });
    if (res.status === 401) throw new Error('人事系统未登录');
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.success === false) {
      throw new Error(json.error || json.message || `HTTP ${res.status}`);
    }
    const resolvedName = await patchHrCandidateNameIfNeeded(base, json.candidate, candidateName);
    return {
      action: 'created_with_resume',
      candidate_id: json.candidate?.id || '',
      resolved_name: resolvedName || json.candidate?.name || candidateName,
      detail_url: '/#recruiting',
    };
  }

  // open_api 模式
  const qs = jobKey ? `?job_key=${encodeURIComponent(jobKey)}` : '';
  const url = `${base}/api/open/v1/recruiting/candidates/by-external/boss_zhipin/${encodeURIComponent(externalCandidateId)}/materials${qs}`;

  const form = new FormData();
  form.append('material_kind', materialKind);
  form.append('reanalyze', 'true');
  if (materialText) form.append('material_text', materialText.slice(0, 30000));
  if (fileBlob) form.append('material_file', fileBlob, filename);

  const idemKey = `mat_${externalCandidateId}_${jobKey || 'any'}_${Date.now()}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: buildHrHeaders(hrConfig, idemKey, false),
    body: form,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(json.message || `HTTP ${res.status} (${json.code || 'ERROR'})`);
  }
  return json.data;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'OPEN_BOSS_RECOMMEND') {
    chrome.tabs.create({ url: 'https://www.zhipin.com/web/chat/recommend' });
    sendResponse({ ok: true });
    return true;
  }
  if (msg?.type === 'OPEN_BOSS_LOGIN') {
    chrome.tabs.create({ url: 'https://www.zhipin.com/web/user/?ka=header-login' });
    sendResponse({ ok: true });
    return true;
  }
  if (msg?.type === 'OPEN_HR_SYSTEM') {
    const base = cleanBaseUrl(msg.baseUrl);
    chrome.tabs.create({ url: base });
    sendResponse({ ok: true });
    return true;
  }
  if (msg?.type === 'OPEN_RECORDS_PAGE') {
    const filter = encodeURIComponent(msg.filter || 'all');
    chrome.tabs.create({ url: chrome.runtime.getURL(`records/records.html?filter=${filter}`) });
    sendResponse({ ok: true });
    return true;
  }

  if (msg?.type === 'HR_CHECK_SESSION') {
    checkHrSession(msg.hrConfig)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg?.type === 'HR_LOGIN') {
    loginHrSystem(msg.hrConfig, msg.username, msg.password)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg?.type === 'HR_FETCH_JOBS') {
    fetchHrJobs(msg.hrConfig)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg?.type === 'HR_INGEST_CANDIDATE') {
    ingestCandidateToHr(msg.hrConfig, msg.payload)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg?.type === 'HR_UPLOAD_MATERIAL') {
    uploadMaterialToHr(msg.hrConfig, msg.params)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  return false;
});
