// 舒氧 BOSS 招聘 SOP 插件后台 Service Worker
// 支持：舒氧人事系统（3300）直连、多机防重锁、总控心跳断连告警（桌面通知+角标）、离线待补传队列
chrome.runtime.onInstalled.addListener(() => {
  console.log('[舒氧BOSS插件] 已安装就绪');
});

const STORAGE_KEY = 'sy_boss_sop_store_v1';

const hrHealthState = {
  consecutiveFailures: 0,
  lastStatus: 'UNKNOWN', // OK | AUTH_EXPIRED | NETWORK_UNREACHABLE | SERVER_ERROR
  lastError: '',
  lastNotifyAt: 0,
  lastNotifyType: '',
  onlineClients: null,
  drainingQueue: false,
};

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

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function setOfflineBadge(isOffline) {
  try {
    if (isOffline) {
      chrome.action.setBadgeText({ text: '断连' });
      chrome.action.setBadgeBackgroundColor({ color: '#F56C6C' });
    } else {
      chrome.action.setBadgeText({ text: '' });
    }
  } catch {
    // ignore
  }
}

function notifyDesktop(type, title, message) {
  const now = Date.now();
  // 同类故障 10 分钟内最多弹一次桌面通知，避免刷屏
  if (hrHealthState.lastNotifyType === type && now - hrHealthState.lastNotifyAt < 10 * 60 * 1000) {
    return;
  }
  hrHealthState.lastNotifyType = type;
  hrHealthState.lastNotifyAt = now;
  try {
    chrome.notifications.create(`sy_hr_${type}_${now}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title,
      message,
      priority: 2,
    });
  } catch {
    // ignore if notifications unavailable
  }
}

function loadLocalStore() {
  return new Promise((resolve) => {
    chrome.storage.local.get([STORAGE_KEY], (res) => resolve(res?.[STORAGE_KEY] || {}));
  });
}

function saveLocalStore(store) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [STORAGE_KEY]: store }, resolve);
  });
}

// ===== 离线待补传简历队列（总控断连时不丢数据，恢复后自动补传） =====
async function enqueuePendingHrUpload(params, reason) {
  const store = await loadLocalStore();
  if (!Array.isArray(store.pendingHrUploadQueue)) store.pendingHrUploadQueue = [];
  const dedupKey = `${params.jobKey || ''}|${params.externalCandidateId || ''}|${params.candidateName || ''}`;
  const existing = store.pendingHrUploadQueue.find((x) => x.dedupKey === dedupKey);
  if (existing) {
    existing.failedReason = reason;
    existing.updatedAt = Date.now();
  } else {
    store.pendingHrUploadQueue.push({
      dedupKey,
      params,
      failedReason: reason,
      retryCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
  }
  if (store.pendingHrUploadQueue.length > 100) {
    store.pendingHrUploadQueue = store.pendingHrUploadQueue.slice(-100);
  }
  await saveLocalStore(store);
  return store.pendingHrUploadQueue.length;
}

async function drainPendingHrUploadQueue(hrConfig) {
  if (hrHealthState.drainingQueue) return { processed: 0, succeeded: 0, remaining: 0 };
  hrHealthState.drainingQueue = true;
  let processed = 0;
  let succeeded = 0;
  try {
    const store = await loadLocalStore();
    const queue = Array.isArray(store.pendingHrUploadQueue) ? store.pendingHrUploadQueue : [];
    if (!queue.length) return { processed: 0, succeeded: 0, remaining: 0 };

    const remaining = [];
    for (const item of queue) {
      processed++;
      try {
        await uploadMaterialToHr(hrConfig, item.params, { skipEnqueueOnFail: true });
        succeeded++;
      } catch (err) {
        item.retryCount = (item.retryCount || 0) + 1;
        item.failedReason = err?.message || String(err);
        item.updatedAt = Date.now();
        // 超过 8 次失败则放弃，避免永久卡死
        if (item.retryCount < 8) remaining.push(item);
      }
    }
    store.pendingHrUploadQueue = remaining;
    await saveLocalStore(store);
    if (succeeded > 0) {
      notifyDesktop('RECOVERED', '舒氧 BOSS 助手：总控已恢复连接', `已自动补传 ${succeeded} 份离线暂存简历至人事系统。`);
    }
    return { processed, succeeded, remaining: remaining.length };
  } finally {
    hrHealthState.drainingQueue = false;
  }
}

// ===== 人事系统（3300）登录态检测、心跳与多机防重锁 =====
async function checkHrSession(hrConfig) {
  const base = cleanBaseUrl(hrConfig?.baseUrl);
  const res = await fetchWithTimeout(`${base}/api/me`, { method: 'GET', credentials: 'include' }, 6000);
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
  const res = await fetchWithTimeout(
    `${base}/api/login`,
    {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    },
    8000
  );
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(json.message || json.error || '用户名或密码错误');
  }
  return { name: json.name || username, role: json.role || '' };
}

async function sendHrHeartbeat(hrConfig, clientMeta = {}) {
  const base = cleanBaseUrl(hrConfig?.baseUrl);
  const store = await loadLocalStore();
  const pendingCount = Array.isArray(store.pendingHrUploadQueue) ? store.pendingHrUploadQueue.length : 0;

  let status = 'OK';
  let errorMsg = '';
  let onlineClients = null;

  try {
    let res = await fetchWithTimeout(
      `${base}/api/recruiting/clients/heartbeat`,
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_id: clientMeta.clientId || hrConfig?.clientId || 'PC-unknown',
          account_phone: clientMeta.accountPhone || '',
          page: clientMeta.page || '',
          pending_uploads: pendingCount,
        }),
      },
      5500
    );

    // 若总控尚未升级 heartbeat 接口（404），自动降级用 /api/me 探测连通性与登录态
    if (res.status === 404) {
      res = await fetchWithTimeout(`${base}/api/me`, { method: 'GET', credentials: 'include' }, 5500);
    }

    if (res.status === 401) {
      status = 'AUTH_EXPIRED';
      errorMsg = '总控人事系统登录已过期（401），请重新登录';
    } else if (!res.ok) {
      status = 'SERVER_ERROR';
      errorMsg = `总控人事系统服务异常（HTTP ${res.status}）`;
    } else {
      const json = await res.json().catch(() => ({}));
      if (json && typeof json.online_clients === 'number') {
        onlineClients = json.online_clients;
      }
    }
  } catch (err) {
    status = 'NETWORK_UNREACHABLE';
    errorMsg = `无法连接总控人事系统（${base}），请检查总控电脑是否开机、局域网是否连通或 IP 是否变更`;
  }

  if (status === 'OK') {
    const wasOffline = hrHealthState.consecutiveFailures >= 2;
    hrHealthState.consecutiveFailures = 0;
    hrHealthState.lastStatus = 'OK';
    hrHealthState.lastError = '';
    hrHealthState.onlineClients = onlineClients;
    setOfflineBadge(false);
    // 断连恢复或有待补传队列时，自动补传离线暂存简历
    let drainRes = null;
    if (pendingCount > 0) {
      drainRes = await drainPendingHrUploadQueue(hrConfig);
    } else if (wasOffline) {
      hrHealthState.lastNotifyType = '';
    }
    return {
      online: true,
      status: 'OK',
      onlineClients,
      pendingCount: drainRes ? drainRes.remaining : pendingCount,
      recoveredCount: drainRes ? drainRes.succeeded : 0,
    };
  }

  hrHealthState.consecutiveFailures++;
  hrHealthState.lastStatus = status;
  hrHealthState.lastError = errorMsg;

  if (hrHealthState.consecutiveFailures >= 2 || status === 'AUTH_EXPIRED') {
    setOfflineBadge(true);
    notifyDesktop(
      status,
      status === 'AUTH_EXPIRED' ? '舒氧 BOSS 助手：人事系统登录已过期' : '舒氧 BOSS 助手：无法连接总控人事系统',
      errorMsg
    );
  }

  return {
    online: false,
    status,
    error: errorMsg,
    consecutiveFailures: hrHealthState.consecutiveFailures,
    pendingCount,
  };
}

// 跨机并发防重锁：抢占
async function claimBossLock(hrConfig, params) {
  const base = cleanBaseUrl(hrConfig?.baseUrl);
  try {
    const res = await fetchWithTimeout(
      `${base}/api/recruiting/boss-locks/claim`,
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lock_key: params.lockKey,
          alt_lock_keys: Array.isArray(params.altLockKeys) ? params.altLockKeys : [],
          lock_type: params.lockType || 'greet',
          job_key: params.jobKey || '',
          owner_machine: params.ownerMachine || hrConfig?.clientId || 'PC-unknown',
          ttl_ms: params.ttlMs || 10 * 60 * 1000,
        }),
      },
      5000
    );
    // 总控尚未部署多机锁接口时（404），兼容放行，不阻断现有业务
    if (res.status === 404) {
      return { acquired: true, unsupported: true };
    }
    if (res.status === 401) {
      setOfflineBadge(true);
      notifyDesktop('AUTH_EXPIRED', '舒氧 BOSS 助手：人事系统登录已过期', '抢占多机防重锁失败（401），请重新登录人事系统');
      return { acquired: false, offline: true, status: 'AUTH_EXPIRED', error: '人事系统登录已过期（401）' };
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.success === false) {
      return { acquired: false, offline: true, status: 'SERVER_ERROR', error: json.error || `HTTP ${res.status}` };
    }
    return {
      acquired: Boolean(json.acquired),
      reason: json.reason || '',
      ownerMachine: json.owner_machine || '',
    };
  } catch (err) {
    setOfflineBadge(true);
    notifyDesktop(
      'NETWORK_UNREACHABLE',
      '舒氧 BOSS 助手：无法连接总控人事系统',
      `多机防重锁请求失败（${base}），请检查总控服务是否在线`
    );
    return {
      acquired: false,
      offline: true,
      status: 'NETWORK_UNREACHABLE',
      error: `无法连接总控（${base}）`,
    };
  }
}

// 跨机并发防重锁：完成转永久防重(done) 或 异常释放(abort)
async function releaseBossLock(hrConfig, params) {
  const base = cleanBaseUrl(hrConfig?.baseUrl);
  try {
    await fetchWithTimeout(
      `${base}/api/recruiting/boss-locks/release`,
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lock_key: params.lockKey,
          alt_lock_keys: Array.isArray(params.altLockKeys) ? params.altLockKeys : [],
          owner_machine: params.ownerMachine || hrConfig?.clientId || 'PC-unknown',
          result: params.result || 'done',
        }),
      },
      5000
    );
  } catch {
    // 即使释放失败，总控侧也有 TTL 自动过期兜底，不会死锁
  }
  return { ok: true };
}

// ===== 拉取岗位库 =====
async function fetchHrJobs(hrConfig) {
  const base = cleanBaseUrl(hrConfig?.baseUrl);
  if (isSessionMode(hrConfig)) {
    const month = getCurrentMonthStr();
    const res = await fetchWithTimeout(`${base}/api/recruiting/jobs?month=${encodeURIComponent(month)}`, {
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
    // 顺带拉取人事系统的「跟进 HR」可选名单（周文莹/邓小连/谭晶等）
    let followupOptions = [];
    try {
      const fRes = await fetchWithTimeout(`${base}/api/recruiting/followup-options`, { method: 'GET', credentials: 'include' }, 5000);
      if (fRes.ok) {
        const fJson = await fRes.json().catch(() => ({}));
        if (Array.isArray(fJson.names)) followupOptions = fJson.names;
      }
    } catch {
      // ignore
    }
    return { month: json.month || month, jobs: normalized, active_job_keys: json.active_job_keys || [], followup_options: followupOptions };
  }

  const month = getCurrentMonthCompact();
  const url = `${base}/api/open/v1/recruiting/jobs?month=${month}&include_all=true`;
  const res = await fetchWithTimeout(url, {
    method: 'GET',
    headers: buildHrHeaders(hrConfig, null, false),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(json.message || `HTTP ${res.status} (${json.code || 'ERROR'})`);
  }
  return json.data || { month, jobs: [], active_job_keys: [] };
}

// 在人事系统里按 job_key + 姓名查找已有候选人，用于免重与严格防覆盖
async function findExistingHrCandidate(base, jobKey, name) {
  const norm = (s) => String(s || '').replace(/\s+/g, '').trim();
  const targetName = norm(name);
  if (!targetName || targetName === '未识别成功' || targetName === '未知姓名') return null;
  const qs = jobKey ? `?job_key=${encodeURIComponent(jobKey)}` : '';
  const res = await fetchWithTimeout(`${base}/api/recruiting/candidates${qs}`, {
    method: 'GET',
    credentials: 'include',
  });
  if (!res.ok) return null;
  const json = await res.json().catch(() => ({}));
  const list = Array.isArray(json.candidates) ? json.candidates : [];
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

    // 先查重：同岗位同姓名已存在则绝不重复建档，也绝不覆盖已有数据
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

    const res = await fetchWithTimeout(
      `${base}/api/recruiting/candidates/upload`,
      {
        method: 'POST',
        credentials: 'include',
        body: form,
      },
      15000
    );
    if (res.status === 401) {
      throw new Error('人事系统未登录（请先在浏览器登录人事系统）');
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.success === false) {
      throw new Error(json.error || json.message || `HTTP ${res.status}`);
    }
    if (payload.followup_hr && json.candidate) {
      await bindHrFollowupIfNeeded(base, json.candidate, payload.followup_hr);
    }
    return {
      action: 'created',
      candidate_id: json.candidate?.id || '',
      detail_url: '/#recruiting',
    };
  }

  const url = `${base}/api/open/v1/recruiting/candidates/ingest`;
  const idemKey = `boss_${payload.external_candidate_id}_${payload.job_key}`;
  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: buildHrHeaders(hrConfig, idemKey, true),
      body: JSON.stringify(payload),
    },
    15000
  );
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(json.message || `HTTP ${res.status} (${json.code || 'ERROR'})`);
  }
  return json.data;
}

// 从 PDF 简历正文中精准提取候选人真实姓名（优先匹配「姓名：XXX」或独立姓名行，兼容字间距如「张 三 丰」）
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

  const mLabel = raw.match(/姓\s*名\s*[:：]\s*([\u4e00-\u9fa5](?:\s*[\u4e00-\u9fa5]){1,3})/);
  if (mLabel) {
    const compact = mLabel[1].replace(/\s+/g, '');
    if (isPlausibleName(compact)) return compact;
  }

  const head = raw.slice(0, 1200);
  const lines = head
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 35);

  const normalizeSpacedChineseLine = (line) => {
    const cleaned = line.replace(/[\uE000-\uF8FF]/g, '').trim();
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

  for (const line of lines) {
    const spaced = normalizeSpacedChineseLine(line);
    if (spaced && isPlausibleName(spaced)) return spaced;
  }

  for (const line of lines) {
    const mInline = line.match(/^([\u4e00-\u9fa5](?:\s*[\u4e00-\u9fa5]){1,3})\s+(?:男|女|\d{2}岁|1[3-9]\d{9}|[\w.-]+@)/);
    if (mInline) {
      const compact = mInline[1].replace(/\s+/g, '');
      if (isPlausibleName(compact)) return compact;
    }
  }

  return '';
}

// 严格防覆盖改名：仅当原名字是空 / 未识别成功 / X女士 / X先生 等占位符时才补全，绝不覆盖 HR 已维护的真实姓名
// 返回更新后的最新 candidate 对象（确保拿到最新 updated_at 供后续绑定跟进 HR 使用）
async function patchHrCandidateNameIfNeeded(base, candidate, hintName, isNewlyCreated = false) {
  if (!candidate?.id || !candidate?.resume_text) return { name: candidate?.name || hintName || '', candidate };
  const current = String(candidate.name || '').trim();
  const isPlaceholder =
    !current ||
    current === '未识别成功' ||
    current === '未知姓名' ||
    current === 'BOSS候选人' ||
    current === '简历' ||
    /(先生|女士)$/.test(current);
  // 已有候选人且名字不是占位符时，严禁修改（防止覆盖 HR 人工改好的姓名）
  if (!isNewlyCreated && !isPlaceholder) return { name: current, candidate };

  const pdfName = extractNameFromResumeText(candidate.resume_text, current || hintName);
  if (!pdfName || pdfName === current) return { name: current, candidate };
  try {
    const res = await fetchWithTimeout(
      `${base}/api/recruiting/candidates/${encodeURIComponent(candidate.id)}/name`,
      {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: pdfName }),
      },
      6000
    );
    if (res.ok) {
      const json = await res.json().catch(() => ({}));
      return { name: pdfName, candidate: json.candidate || candidate };
    }
  } catch {
    // ignore
  }
  return { name: current, candidate };
}

// 根据上传简历的 BOSS 账号绑定对应「跟进 HR」（仅当原候选人尚未分配跟进 HR 时写入，绝不覆盖已有分配）
async function bindHrFollowupIfNeeded(base, candidate, followupHr) {
  const targetHr = String(followupHr || '').trim();
  if (!candidate?.id || !targetHr) return '';
  if (candidate.followup_hr && String(candidate.followup_hr).trim()) {
    return String(candidate.followup_hr).trim();
  }
  if (typeof candidate.updated_at !== 'number') return '';
  try {
    const res = await fetchWithTimeout(
      `${base}/api/recruiting/candidates/${encodeURIComponent(candidate.id)}/followup`,
      {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ followup_hr: targetHr, updated_at: candidate.updated_at }),
      },
      6000
    );
    if (res.ok) return targetHr;
  } catch {
    // ignore（若该名字不在人事系统 followup-options 名单中，静默跳过不影响简历入库）
  }
  return '';
}

// 上传简历成功后自动异步触发 AI 分析（不阻塞上传返回；若后端未来已自带 ai_analysis_status==='queued' 则跳过防重复）
function triggerHrAiAnalysisAsync(base, candidateId, serverAiStatus) {
  if (!candidateId || serverAiStatus === 'queued' || serverAiStatus === 'already_queued') return;
  fetchWithTimeout(
    `${base}/api/recruiting/candidates/${encodeURIComponent(candidateId)}/analyze`,
    { method: 'POST', credentials: 'include' },
    65000
  ).catch(() => {
    // 若服务端未配 Key 返回 503 或超时，静默保留规则初判结果，不影响入库
  });
}

// ===== 上传真实 PDF 附件简历（带多机防重锁 + 严格防覆盖 + 断连离线队列） =====
async function uploadMaterialToHr(hrConfig, params, opts = {}) {
  const base = cleanBaseUrl(hrConfig?.baseUrl);
  const {
    externalCandidateId,
    hrCandidateId = '',
    candidateName = '',
    jobKey = '',
    notes = '',
    followupHr = '',
    bossAccountPhone = '',
    materialKind = 'resume',
    materialText = '',
    fileUrl = '',
    filename = 'resume.pdf',
  } = params;
  const effectiveFollowupHr = String(followupHr || hrConfig?.followupHr || '').trim();

  const normName = String(candidateName || '').replace(/\s+/g, '').trim();
  const lockKey = `upload:${jobKey || 'any'}:${externalCandidateId || normName || filename}`;
  let lockClaimed = false;

  try {
    if (isSessionMode(hrConfig)) {
      if (!jobKey) throw new Error('该岗位未配置人事系统 job_key 映射');

      // 1. 跨机抢占上传锁（防 3 台电脑同时上传同一份简历）
      const lockRes = await claimBossLock(hrConfig, {
        lockKey,
        lockType: 'upload',
        jobKey,
        ownerMachine: hrConfig?.clientId || 'PC-unknown',
      });
      if (lockRes.offline) {
        throw new Error(lockRes.error || '无法连接总控人事系统');
      }
      if (!lockRes.acquired) {
        return {
          action: 'skipped_locked',
          candidate_id: '',
          resolved_name: candidateName,
          detail_url: '/#recruiting',
        };
      }
      lockClaimed = !lockRes.unsupported;

      // 2. 查重 + 严格防覆盖：若人事系统里已有该候选人且已有简历，直接跳过绝不重复上传或修改
      let existing = null;
      if (candidateName) {
        existing = await findExistingHrCandidate(base, jobKey, candidateName);
      }
      const targetId = hrCandidateId || existing?.id || '';
      if (existing) {
        const alreadyHasResume =
          (Array.isArray(existing.files) && existing.files.some((f) => f.kind === 'resume')) ||
          String(existing.resume_text || '').trim().length > 30;
        if (alreadyHasResume) {
          if (lockClaimed) await releaseBossLock(hrConfig, { lockKey, result: 'done' });
          return {
            action: 'skipped_exists',
            candidate_id: existing.id,
            resolved_name: existing.name || candidateName,
            detail_url: '/#recruiting',
          };
        }
      }

      // 3. 下载 BOSS 附件 PDF 二进制流
      let fileBlob = null;
      if (fileUrl) {
        const fileRes = await fetchWithTimeout(fileUrl, { credentials: 'include' }, 15000);
        if (fileRes.ok) fileBlob = await fileRes.blob();
      }
      if (!fileBlob || fileBlob.size < 100) throw new Error('未能获取到有效的 PDF 简历文件流');

      // 情况 A：人事系统已有空壳档案（无简历）→ 仅补传简历附件，不修改已有字段
      if (targetId) {
        const form = new FormData();
        form.append('resume', fileBlob, filename);
        const res = await fetchWithTimeout(
          `${base}/api/recruiting/candidates/${encodeURIComponent(targetId)}/manual-resume`,
          {
            method: 'POST',
            credentials: 'include',
            body: form,
          },
          20000
        );
        if (res.status === 401) throw new Error('人事系统未登录（401）');
        const json = await res.json().catch(() => ({}));
        if (!res.ok || json.success === false) {
          throw new Error(json.error || json.message || `HTTP ${res.status}`);
        }
        const patched = await patchHrCandidateNameIfNeeded(base, json.candidate, candidateName, false);
        const boundHr = await bindHrFollowupIfNeeded(base, patched.candidate, effectiveFollowupHr);
        if (!json.reused) triggerHrAiAnalysisAsync(base, targetId, json.ai_analysis_status);
        if (lockClaimed) await releaseBossLock(hrConfig, { lockKey, result: 'done' });
        return { action: 'attached_resume', candidate_id: targetId, resolved_name: patched.name, followup_hr: boundHr, ai_triggered: !json.reused, detail_url: '/#recruiting' };
      }

      // 情况 B：尚未建档 → 直接通过 /candidates/upload 连同 PDF 一步建档 + 解析 + 自动 AI 分析
      const form = new FormData();
      form.append('job_key', jobKey);
      const safeInitialName =
        candidateName &&
        candidateName !== 'BOSS候选人' &&
        candidateName !== '简历' &&
        candidateName !== '未知姓名' &&
        candidateName !== '未识别成功'
          ? candidateName
          : '未识别成功';
      form.append('name', safeInitialName);
      form.append('source', 'BOSS直聘');
      form.append('month', getCurrentMonthStr());
      if (effectiveFollowupHr) form.append('followup_hr', effectiveFollowupHr);
      if (bossAccountPhone) form.append('boss_account_phone', String(bossAccountPhone).trim());
      form.append('notes', notes || `BOSS直聘自动抓取简历入库${externalCandidateId ? `｜BOSS_ID:${externalCandidateId}` : ''}`);
      form.append('resume', fileBlob, filename);

      const res = await fetchWithTimeout(
        `${base}/api/recruiting/candidates/upload`,
        {
          method: 'POST',
          credentials: 'include',
          body: form,
        },
        20000
      );
      if (res.status === 401) throw new Error('人事系统未登录（401）');
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.success === false) {
        throw new Error(json.error || json.message || `HTTP ${res.status}`);
      }
      const patched = await patchHrCandidateNameIfNeeded(base, json.candidate, candidateName, true);
      const boundHr = await bindHrFollowupIfNeeded(base, patched.candidate, effectiveFollowupHr);
      if (!json.reused && json.candidate?.id) {
        triggerHrAiAnalysisAsync(base, json.candidate.id, json.ai_analysis_status);
      }
      if (lockClaimed) await releaseBossLock(hrConfig, { lockKey, result: 'done' });
      return {
        action: json.reused ? 'skipped_exists' : 'created_with_resume',
        candidate_id: json.candidate?.id || '',
        resolved_name: patched.name || json.candidate?.name || safeInitialName,
        followup_hr: boundHr,
        ai_triggered: !json.reused,
        detail_url: '/#recruiting',
      };
    }

    // open_api 模式
    let fileBlob = null;
    if (fileUrl) {
      const fileRes = await fetchWithTimeout(fileUrl, { credentials: 'include' }, 15000);
      if (fileRes.ok) fileBlob = await fileRes.blob();
    }
    const qs = jobKey ? `?job_key=${encodeURIComponent(jobKey)}` : '';
    const url = `${base}/api/open/v1/recruiting/candidates/by-external/boss_zhipin/${encodeURIComponent(externalCandidateId)}/materials${qs}`;

    const form = new FormData();
    form.append('material_kind', materialKind);
    form.append('reanalyze', 'true');
    if (materialText) form.append('material_text', materialText.slice(0, 30000));
    if (fileBlob) form.append('material_file', fileBlob, filename);

    const idemKey = `mat_${externalCandidateId}_${jobKey || 'any'}_${Date.now()}`;
    const res = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers: buildHrHeaders(hrConfig, idemKey, false),
        body: form,
      },
      20000
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.success === false) {
      throw new Error(json.message || `HTTP ${res.status} (${json.code || 'ERROR'})`);
    }
    return json.data;
  } catch (err) {
    if (lockClaimed) {
      await releaseBossLock(hrConfig, { lockKey, result: 'abort' });
    }
    // 总控网络/401/5xx 失败时自动加入离线待补传队列，确保绝不丢简历
    const msg = err?.message || String(err);
    if (!opts.skipEnqueueOnFail && /Failed to fetch|abort|无法连接|未登录|401|HTTP 5/i.test(msg)) {
      await enqueuePendingHrUpload(params, msg);
    }
    throw err;
  }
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

  if (msg?.type === 'HR_HEARTBEAT') {
    sendHrHeartbeat(msg.hrConfig, msg.clientMeta)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg?.type === 'HR_RETRY_PENDING_QUEUE') {
    drainPendingHrUploadQueue(msg.hrConfig)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg?.type === 'HR_CLAIM_LOCK') {
    claimBossLock(msg.hrConfig, msg.params)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg?.type === 'HR_RELEASE_LOCK') {
    releaseBossLock(msg.hrConfig, msg.params)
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
