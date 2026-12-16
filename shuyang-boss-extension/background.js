// 舒氧 BOSS 招聘 SOP 插件后台 Service Worker + 舒氧智能 HR 系统开放 API 客户端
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
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function cleanBaseUrl(url) {
  return String(url || 'http://192.168.110.75:3300').trim().replace(/\/+$/, '');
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

async function fetchHrJobs(hrConfig) {
  const base = cleanBaseUrl(hrConfig.baseUrl);
  const month = getCurrentMonthStr();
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

async function ingestCandidateToHr(hrConfig, payload) {
  const base = cleanBaseUrl(hrConfig.baseUrl);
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

async function uploadMaterialToHr(hrConfig, params) {
  const base = cleanBaseUrl(hrConfig.baseUrl);
  const { externalCandidateId, jobKey, materialKind = 'resume', materialText = '', fileUrl = '', filename = 'resume.pdf' } = params;
  const qs = jobKey ? `?job_key=${encodeURIComponent(jobKey)}` : '';
  const url = `${base}/api/open/v1/recruiting/candidates/by-external/boss_zhipin/${encodeURIComponent(externalCandidateId)}/materials${qs}`;

  const form = new FormData();
  form.append('material_kind', materialKind);
  form.append('reanalyze', 'true');
  if (materialText) form.append('material_text', materialText.slice(0, 30000));

  if (fileUrl) {
    const fileRes = await fetch(fileUrl, { credentials: 'include' });
    if (fileRes.ok) {
      const blob = await fileRes.blob();
      form.append('material_file', blob, filename);
    }
  }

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
  if (msg?.type === 'OPEN_RECORDS_PAGE') {
    const filter = encodeURIComponent(msg.filter || 'all');
    chrome.tabs.create({ url: chrome.runtime.getURL(`records/records.html?filter=${filter}`) });
    sendResponse({ ok: true });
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
