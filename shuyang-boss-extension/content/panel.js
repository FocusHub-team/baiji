// 注入在 BOSS 直聘顶层页面的若依风格右侧悬浮 SOP 控制台
(function () {
  if (window !== window.top) return;
  if (document.getElementById('sy-boss-panel')) return;

  const STORAGE_KEY = 'sy_boss_sop_store_v1';

  const getToday = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  let store = {
    accounts: JSON.parse(JSON.stringify(window.SY_DEFAULTS.accounts)),
    jobs: JSON.parse(JSON.stringify(window.SY_DEFAULTS.jobs)),
    risk: JSON.parse(JSON.stringify(window.SY_DEFAULTS.risk)),
    autoResume: JSON.parse(JSON.stringify(window.SY_DEFAULTS.autoResume)),
    hrSync: JSON.parse(JSON.stringify(window.SY_DEFAULTS.hrSync)),
    activeAccountId: 'acc1',
    accountBindings: {}, // bossUidOrName -> account.id
    greetedKeys: [],
    pendingResumeTargets: [], // 自动打招呼后待收简历追踪名单 [{ id, geekId, name, jobId, jobName, greetedAt }]
    collectedResumeIds: [], // 已成功收到简历的永久免重 ID 列表（下次不再找）
    resumeRequestedKeys: [],
    hrUploadedMaterialKeys: [],
    autoResumeCount: 0,
    records: [],
  };

  let detectedUser = { uid: '', name: '', phone: '', matched: false };

  const runtime = {
    running: false,
    paused: false,
    tab: 'run',
    editJobId: 'job_plan',
    scanned: 0,
    matched: 0,
    greeted: 0,
    rejected: 0,
    schedulerTimer: null,
    nextBatchAt: 0,
    schedulerPhase: 'IDLE', // IDLE | GREETING | COLLECTING | WAITING
  };

  function loadStore() {
    return new Promise((resolve) => {
      chrome.storage.local.get([STORAGE_KEY], (res) => {
        if (res && res[STORAGE_KEY]) {
          store = { ...store, ...res[STORAGE_KEY] };
        }
        const today = getToday();
        store.accounts.forEach((a) => {
          if (a.lastResetDate !== today) {
            a.todayGreetCount = 0;
            a.lastResetDate = today;
          }
        });
        // 启动时自动清理历史重复记录（按 candidateKey + jobId 去重，保留最新一条）
        if (Array.isArray(store.records) && store.records.length) {
          const seen = new Set();
          store.records = store.records.filter((r) => {
            const k = `${r.candidateKey || r.name}|${r.jobId || r.jobName}`;
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          });
        }
        // 一次性同步正式版 SOP 固定打招呼话术与要简历话术（保留历史记录与账号绑定）
        if ((store.sopScriptsVersion || 0) < 2) {
          const defaultMap = new Map(window.SY_DEFAULTS.jobs.map((j) => [j.id, j.greetingScript]));
          store.jobs.forEach((j) => {
            const official = defaultMap.get(j.id);
            if (official) {
              j.greetingScript = official;
              if (Array.isArray(j.greetingScripts) && j.greetingScripts.length) {
                j.greetingScripts[0].content = official;
              } else {
                j.greetingScripts = [{ id: `scr_${j.id}_1`, title: `${j.jobName}-SOP固定话术`, content: official }];
                j.activeScriptId = `scr_${j.id}_1`;
              }
            }
          });
          if (!store.autoResume) {
            store.autoResume = JSON.parse(JSON.stringify(window.SY_DEFAULTS.autoResume));
          } else {
            store.autoResume.script = window.SY_DEFAULTS.autoResume.script;
          }
          store.sopScriptsVersion = 2;
        }
        // 同步默认 9:00-16:00 分批打招呼策略参数（保留用户自定义其他项）
        if ((store.scheduleConfigVersion || 0) < 1) {
          store.risk = {
            ...window.SY_DEFAULTS.risk,
            ...(store.risk || {}),
            allowedStartHour: 9,
            allowedEndHour: 16,
            scheduleIntervalMin: 30,
            scheduleBatchGreet: 6,
            scheduleAutoCollectResume: true,
          };
          store.scheduleConfigVersion = 1;
        }
        saveStore();
        resolve();
      });
    });
  }

  function saveStore() {
    chrome.storage.local.set({ [STORAGE_KEY]: store });
  }

  function sendToRecommendFrames(type, payload) {
    const iframes = Array.from(document.querySelectorAll('iframe'));
    iframes.forEach((f) => {
      try {
        f.contentWindow?.postMessage({ source: 'SY_BOSS_PANEL', type, payload }, '*');
      } catch {
        // ignore
      }
    });
    // 同时发给顶层窗口以兼容无 iframe 页面
    window.postMessage({ source: 'SY_BOSS_PANEL', type, payload }, '*');
  }

  function appendLogLine(_level, _stage, message) {
    const statusEl = document.getElementById('sy-run-status');
    if (statusEl && message) {
      statusEl.textContent = message;
    }
  }

  function updateStatsUI() {
    const set = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = String(val);
    };
    set('sy-stat-scanned', runtime.scanned);
    set('sy-stat-matched', runtime.matched);
    set('sy-stat-greeted', runtime.greeted);
    set('sy-stat-rejected', runtime.rejected);

    const acc = store.accounts.find((a) => a.id === store.activeAccountId) || store.accounts[0];
    if (acc) {
      set('sy-quota-text', `${acc.todayGreetCount} / ${acc.dailyLimit}`);
      const usedInp = document.getElementById('sy-quota-used-input');
      const limitInp = document.getElementById('sy-quota-limit-input');
      if (usedInp && document.activeElement !== usedInp) usedInp.value = String(acc.todayGreetCount || 0);
      if (limitInp && document.activeElement !== limitInp) limitInp.value = String(acc.dailyLimit || 80);
    }
  }

  function updateButtonsUI() {
    const btnStart = document.getElementById('sy-btn-start');
    const btnPause = document.getElementById('sy-btn-pause');
    const btnResume = document.getElementById('sy-btn-resume');
    const btnStop = document.getElementById('sy-btn-stop');
    if (!btnStart) return;
    btnStart.disabled = runtime.running;
    btnPause.classList.toggle('sy-hidden', !runtime.running || runtime.paused);
    btnResume.classList.toggle('sy-hidden', !runtime.running || !runtime.paused);
    btnStop.classList.toggle('sy-hidden', !runtime.running);
  }

  function exportCsv() {
    if (!store.records.length) {
      appendLogLine('WARN', 'EXPORT', '暂无筛选记录可导出');
      return;
    }
    const headers = ['岗位', '姓名', '年龄', '学历', '经验(年)', '期望薪资', '最近公司', '命中要素', '初筛结论', '判定说明', '打招呼状态', '记录时间'];
    const escape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = store.records.map((r) => [
      r.jobName,
      r.name,
      r.age ?? '-',
      r.education || '-',
      r.experienceYears ?? '-',
      r.salary || '-',
      r.recentCompany || '-',
      `${r.passedCount}/6`,
      r.matched ? '匹配通过' : '未匹配Pass',
      r.matched ? r.matchedRuleDesc : r.rejectReason,
      r.greeted ? r.greetNote || '已打招呼' : '未打招呼',
      r.time,
    ]);
    const csv = '\uFEFF' + [headers.map(escape).join(','), ...rows.map((r) => r.map(escape).join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `舒氧BOSS招聘SOP筛选台账_${getToday()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    appendLogLine('SUCCESS', 'EXPORT', `已导出 ${store.records.length} 条筛选台账（Excel可直接打开）`);
  }

  function ensureJobScripts(job) {
    if (!Array.isArray(job.greetingScripts) || !job.greetingScripts.length) {
      job.greetingScripts = [
        {
          id: `scr_${job.id}_1`,
          title: `${job.jobName}-标准开场白`,
          content: job.greetingScript || '您好，看到您的简历与我们岗位非常匹配，方便进一步沟通吗？',
        },
      ];
    }
    if (!job.activeScriptId || !job.greetingScripts.some((s) => s.id === job.activeScriptId)) {
      job.activeScriptId = job.greetingScripts[0].id;
    }
    const active = job.greetingScripts.find((s) => s.id === job.activeScriptId) || job.greetingScripts[0];
    job.greetingScript = active.content;
    return active;
  }

  function renderScriptSelector(job) {
    const active = ensureJobScripts(job);
    const sel = document.getElementById('sy-edit-script-select');
    const titleInput = document.getElementById('sy-edit-script-title');
    const contentInput = document.getElementById('sy-edit-script');
    if (!sel || !titleInput || !contentInput) return;

    sel.innerHTML = '';
    job.greetingScripts.forEach((s) => {
      const opt = document.createElement('option');
      opt.value = s.id;
      opt.textContent = s.title;
      if (s.id === active.id) opt.selected = true;
      sel.appendChild(opt);
    });
    titleInput.value = active.title || '';
    contentInput.value = active.content || '';
  }

  function renderJobEditor() {
    const job = store.jobs.find((j) => j.id === runtime.editJobId) || store.jobs[0];
    if (!job) return;
    runtime.editJobId = job.id;
    const sel = document.getElementById('sy-edit-job-select');
    if (sel) sel.value = job.id;
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.value = val ?? '';
    };
    setVal('sy-edit-job-name', job.jobName);
    setVal('sy-edit-boss-title', job.bossJobTitle);
    setVal('sy-edit-min-age', job.minAge);
    setVal('sy-edit-max-age', job.maxAge);
    setVal('sy-edit-edu', job.minEducation);
    setVal('sy-edit-min-exp', job.minExperienceYears);
    setVal('sy-edit-max-exp', job.maxExperienceYears);
    setVal('sy-edit-tenure', job.minAvgTenureYears);
    setVal('sy-edit-role-kws', job.roleKeywords);
    setVal('sy-edit-ind-kws', job.industryKeywords);
    setVal('sy-edit-plat-kws', job.platformKeywords);
    setVal('sy-edit-work-kws', job.workKeywords);
    renderScriptSelector(job);
  }

  function switchTab(name) {
    const panel = document.getElementById('sy-boss-panel');
    if (!panel) return;
    panel.querySelectorAll('.sy-tab').forEach((x) => x.classList.toggle('active', x.getAttribute('data-tab') === name));
    ['run', 'rules', 'risk', 'hr'].forEach((k) => {
      document.getElementById(`sy-tab-${k}`)?.classList.toggle('sy-hidden', k !== name);
    });
    if (name === 'rules') renderJobEditor();
    if (name === 'risk') renderRiskEditor();
    if (name === 'hr') renderHrSyncEditor();
  }

  function createNewJob() {
    const idx = store.jobs.length + 1;
    const newJob = {
      id: `job_${Date.now()}`,
      jobName: `新招聘岗位-${idx}`,
      bossJobSearch: '',
      bossJobTitle: '',
      city: '杭州',
      localOnly: true,
      minAge: 20,
      maxAge: 35,
      minEducation: '大专',
      minExperienceYears: 1,
      maxExperienceYears: 5,
      minAvgTenureYears: 0,
      roleKeywords: '',
      industryKeywords: '服装,内衣,女装',
      platformKeywords: '天猫,淘宝,抖音,拼多多',
      workKeywords: '',
      matchMode: 'TOP4_OR_TOP3_PLUS_1',
      greetingScript: '您好，看到您的简历与我们岗位非常匹配，方便发一份最新简历进一步沟通吗？',
    };
    store.jobs.push(newJob);
    runtime.editJobId = newJob.id;
    saveStore();
    renderJobsUI();
    switchTab('rules');
  }

  function deleteJobById(jobId) {
    if (store.jobs.length <= 1) {
      alert('至少保留一个 SOP 岗位');
      return;
    }
    const target = store.jobs.find((j) => j.id === jobId);
    if (!target) return;
    if (!confirm(`确定要删除岗位「${target.jobName}」吗？`)) return;
    store.jobs = store.jobs.filter((j) => j.id !== jobId);
    if (runtime.editJobId === jobId) {
      runtime.editJobId = store.jobs[0]?.id || '';
    }
    saveStore();
    renderJobsUI();
    renderJobEditor();
  }

  function renderJobsUI() {
    const checklist = document.getElementById('sy-jobs-checklist');
    const editJobSelect = document.getElementById('sy-edit-job-select');
    if (!checklist || !editJobSelect) return;

    const prevChecked = new Set(
      Array.from(document.querySelectorAll('.sy-job-chk:checked')).map((c) => c.value)
    );
    const hasExisting = checklist.children.length > 0;

    checklist.innerHTML = '';
    editJobSelect.innerHTML = '';

    store.jobs.forEach((j) => {
      const checked = hasExisting ? prevChecked.has(j.id) || j.id === runtime.editJobId : true;
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px;';
      row.innerHTML = `
        <label class="sy-check-item" style="flex:1;min-width:0">
          <input type="checkbox" class="sy-job-chk" value="${j.id}" ${checked ? 'checked' : ''} />
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${j.jobName}</span>
        </label>
        <div style="display:flex;gap:6px;flex-shrink:0">
          <button type="button" class="sy-job-edit-btn" data-id="${j.id}" style="border:none;background:none;color:#409eff;cursor:pointer;font-size:12px;padding:0">修改</button>
          <button type="button" class="sy-job-del-btn" data-id="${j.id}" style="border:none;background:none;color:#f56c6c;cursor:pointer;font-size:12px;padding:0">删除</button>
        </div>
      `;
      checklist.appendChild(row);

      const opt = document.createElement('option');
      opt.value = j.id;
      opt.textContent = j.jobName;
      editJobSelect.appendChild(opt);
    });

    checklist.querySelectorAll('.sy-job-edit-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        runtime.editJobId = btn.getAttribute('data-id');
        switchTab('rules');
      });
    });
    checklist.querySelectorAll('.sy-job-del-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        deleteJobById(btn.getAttribute('data-id'));
      });
    });

    if (runtime.editJobId) {
      editJobSelect.value = runtime.editJobId;
    }
  }

  function renderRiskEditor() {
    const r = store.risk;
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.value = val;
    };
    setVal('sy-risk-start', r.allowedStartHour);
    setVal('sy-risk-end', r.allowedEndHour);
    setVal('sy-risk-min-delay', r.minDelaySec);
    setVal('sy-risk-max-delay', r.maxDelaySec);
    setVal('sy-risk-batch', r.batchSize);
    setVal('sy-risk-scroll', r.scrollRounds);
    setVal('sy-risk-sched-min', r.scheduleIntervalMin ?? 30);
    setVal('sy-risk-sched-greet', r.scheduleBatchGreet ?? 6);
    const chkDup = document.getElementById('sy-risk-dup');
    if (chkDup) chkDup.checked = Boolean(r.preventDuplicate);
    const chkCap = document.getElementById('sy-risk-captcha');
    if (chkCap) chkCap.checked = Boolean(r.pauseOnCaptcha);
  }

  function buildUI() {
    const floatBtn = document.createElement('div');
    floatBtn.id = 'sy-boss-float-btn';
    floatBtn.textContent = '舒氧SOP助手';
    document.body.appendChild(floatBtn);

    const panel = document.createElement('div');
    panel.id = 'sy-boss-panel';
    panel.innerHTML = `
      <div class="sy-header">
        <div class="sy-header-title">
          <span class="sy-logo-mark">SY</span>
          <span>舒氧 BOSS 招聘 SOP 助手</span>
        </div>
        <div class="sy-header-actions">
          <button id="sy-btn-collapse">收起</button>
        </div>
      </div>

      <div class="sy-tabs">
        <div class="sy-tab active" data-tab="run">一键执行</div>
        <div class="sy-tab" data-tab="rules">规则话术</div>
        <div class="sy-tab" data-tab="risk">风控</div>
        <div class="sy-tab" data-tab="hr">HR同步</div>
      </div>

      <!-- 总控人事系统断连强提醒横幅（全页签置顶可见） -->
      <div id="sy-hr-offline-banner" class="sy-hidden" style="background:#fef0f0;border-bottom:1px solid #fbc4c4;color:#f56c6c;padding:7px 10px;font-size:11px;line-height:1.45">
        <div id="sy-hr-offline-msg" style="font-weight:600;margin-bottom:4px">无法连接总控人事系统</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button id="sy-btn-hr-reconnect" type="button" class="sy-btn" style="padding:2px 7px;font-size:11px;color:#409eff;border-color:#b3d8ff">立即重连</button>
          <button id="sy-btn-hr-banner-open" type="button" class="sy-btn" style="padding:2px 7px;font-size:11px">打开人事系统</button>
          <button id="sy-btn-hr-retry-queue" type="button" class="sy-btn sy-hidden" style="padding:2px 7px;font-size:11px;color:#e6a23c;border-color:#f5dab1">补传待发简历(0)</button>
        </div>
      </div>

      <div class="sy-body">
        <!-- Tab 1: 一键执行 -->
        <div id="sy-tab-run">
          <div id="sy-captcha-alert" class="sy-alert sy-hidden"></div>

          <div class="sy-card">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;gap:4px">
              <div class="sy-card-title" style="margin-bottom:0">① 当前 BOSS 账号与今日额度</div>
              <div style="display:flex;gap:4px;flex-shrink:0">
                <button id="sy-btn-detect-acc" class="sy-btn" style="padding:2px 6px;font-size:11px">识别账号</button>
                <button id="sy-btn-manage-acc" class="sy-btn" style="padding:2px 6px;font-size:11px">管理账号</button>
              </div>
            </div>
            <div id="sy-detected-acc-tip" style="font-size:11px;color:#67c23a;margin-bottom:6px">正在自动识别当前登录账号...</div>
            <div class="sy-row">
              <select id="sy-account-select" class="sy-select" style="flex:1"></select>
              <button id="sy-btn-reset-quota" class="sy-btn" style="padding:4px 7px" title="将今日已打招呼计数清零">清零</button>
            </div>
            <div class="sy-row" style="margin-top:6px">
              <span class="sy-label" style="min-width:54px">今日已打</span>
              <input id="sy-quota-used-input" type="number" class="sy-input" min="0" max="9999" style="width:62px" />
              <span style="color:#909399">/</span>
              <span class="sy-label" style="min-width:46px">总额度</span>
              <input id="sy-quota-limit-input" type="number" class="sy-input" min="1" max="9999" style="width:68px" />
              <span id="sy-quota-text" style="display:none">0 / 80</span>
            </div>

            <!-- 账号增删改面板（点击「管理账号」展开） -->
            <div id="sy-account-editor" class="sy-hidden" style="margin-top:8px;padding:8px;background:#f8f9fa;border:1px solid #e4e7ed;border-radius:3px">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
                <span style="font-size:12px;font-weight:600;color:#303133">编辑 / 新增 BOSS 账号</span>
                <button id="sy-btn-add-acc" type="button" class="sy-btn" style="padding:2px 7px;font-size:11px;color:#409eff;border-color:#b3d8ff">+ 新增账号</button>
              </div>
              <div class="sy-row"><span class="sy-label" style="min-width:58px">账号名称</span><input id="sy-acc-edit-name" class="sy-input" placeholder="例如：BOSS账号④" /></div>
              <div class="sy-row"><span class="sy-label" style="min-width:58px">手机号</span><input id="sy-acc-edit-phone" class="sy-input" placeholder="11位手机号，用于自动识别" /></div>
              <div class="sy-row"><span class="sy-label" style="min-width:58px">绑定HR</span><input id="sy-acc-edit-hr" list="sy-hr-followup-datalist" class="sy-input" placeholder="如：周文莹 / 邓小连 / 谭晶" /></div>
              <datalist id="sy-hr-followup-datalist"></datalist>
              <div class="sy-row"><span class="sy-label" style="min-width:58px">每日额度</span><input id="sy-acc-edit-limit" type="number" class="sy-input" min="1" max="9999" placeholder="例如：80 或 100" /></div>
              <div class="sy-btn-group" style="margin-top:6px">
                <button id="sy-btn-save-acc" type="button" class="sy-btn sy-btn-primary" style="flex:1">保存修改</button>
                <button id="sy-btn-del-acc" type="button" class="sy-btn" style="color:#f56c6c;border-color:#fbc4c4">删除此账号</button>
              </div>
            </div>
          </div>

          <div class="sy-card">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
              <div class="sy-card-title" style="margin-bottom:0">② 勾选 SOP 岗位（自动依次切换跑完）</div>
              <button id="sy-btn-add-job" class="sy-btn" style="padding:2px 7px;font-size:11px;color:#409eff;border-color:#b3d8ff">+ 新增岗位</button>
            </div>
            <div id="sy-jobs-checklist" class="sy-jobs-check"></div>
          </div>

          <div class="sy-card">
            <div class="sy-card-title">③ 执行模式与上限</div>
            <div class="sy-row">
              <label class="sy-check-item"><input type="radio" name="sy_mode" value="PREVIEW" checked /> 仅预览筛选打标（不发送）</label>
              <label class="sy-check-item"><input type="radio" name="sy_mode" value="AUTO_GREET" /> 一键自动打招呼</label>
            </div>
            <div class="sy-row">
              <span class="sy-label">每岗扫描</span>
              <input id="sy-max-scan" type="number" class="sy-input" value="20" min="1" max="100" style="width:70px" />
              <span class="sy-label" style="min-width:54px">打招呼≤</span>
              <input id="sy-max-greet" type="number" class="sy-input" value="10" min="1" max="80" style="width:70px" />
            </div>
            <div class="sy-btn-group" style="margin-top:8px">
              <button id="sy-btn-start" class="sy-btn sy-btn-primary" style="flex:1">一键启动 SOP</button>
              <button id="sy-btn-pause" class="sy-btn sy-btn-warning sy-hidden">暂停</button>
              <button id="sy-btn-resume" class="sy-btn sy-btn-success sy-hidden">继续</button>
              <button id="sy-btn-stop" class="sy-btn sy-btn-danger sy-hidden">停止</button>
              <button id="sy-btn-export" class="sy-btn">导出台账</button>
            </div>
            <div style="margin-top:8px;padding:7px 8px;background:#f4f9ff;border:1px solid #d9ecff;border-radius:3px">
              <label class="sy-check-item" style="font-weight:600;color:#1f2d3d">
                <input id="sy-schedule-enable" type="checkbox" />
                <span>开启 9:00-16:00 分批托管（分批打招呼 + 交替收简历）</span>
              </label>
              <div id="sy-schedule-status" style="margin-top:4px;font-size:11px;color:#409eff">未开启分批托管（默认每 30 分钟打 6 人，打完自动收简历）</div>
            </div>
          </div>

          <div class="sy-card">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
              <span class="sy-card-title" style="margin-bottom:0">筛选统计（点击卡片查看明细页）</span>
              <button id="sy-btn-open-records" class="sy-btn" style="padding:2px 7px;font-size:11px;color:#409eff;border-color:#b3d8ff">打开明细页</button>
            </div>
            <div class="sy-stats-grid">
              <div class="sy-stat-box" data-open-filter="all" title="点击查看全部已扫描明细"><div id="sy-stat-scanned" class="sy-stat-num">0</div><div class="sy-stat-lbl">已扫描</div></div>
              <div class="sy-stat-box" data-open-filter="matched" title="点击查看匹配通过名单"><div id="sy-stat-matched" class="sy-stat-num green">0</div><div class="sy-stat-lbl">匹配通过</div></div>
              <div class="sy-stat-box" data-open-filter="greeted" title="点击查看已打招呼名单"><div id="sy-stat-greeted" class="sy-stat-num blue">0</div><div class="sy-stat-lbl">已打招呼</div></div>
              <div class="sy-stat-box" data-open-filter="rejected" title="点击查看未匹配 Pass 原因"><div id="sy-stat-rejected" class="sy-stat-num">0</div><div class="sy-stat-lbl">Pass</div></div>
            </div>
            <div id="sy-run-status" style="margin-top:8px;font-size:11px;color:#909399;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">就绪：请选择模式后点击「一键启动 SOP」</div>
          </div>

          <div class="sy-card">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
              <div class="sy-card-title" style="margin-bottom:0">④ 候选人回复后自动求简历 / 收简历</div>
              <span id="sy-resume-count" style="font-size:11px;color:#67c23a;font-weight:600">待收 0｜已收 0</span>
            </div>
            <div class="sy-row" style="justify-content:space-between">
              <label class="sy-check-item">
                <input id="sy-auto-resume-enable" type="checkbox" />
                <span>开启自动监听回复并求简历</span>
              </label>
              <button id="sy-btn-go-chat" class="sy-btn" style="padding:2px 7px;font-size:11px;color:#409eff;border-color:#b3d8ff">前往沟通页</button>
            </div>
            <div class="sy-row">
              <label class="sy-check-item">
                <input id="sy-auto-resume-btn" type="checkbox" checked />
                <span>同时点击 BOSS 自带「求简历」按钮</span>
              </label>
            </div>
            <div class="sy-row" style="align-items:flex-start">
              <textarea id="sy-auto-resume-script" class="sy-textarea" rows="2" placeholder="候选人回复后自动发送的求简历话术"></textarea>
            </div>
            <div class="sy-btn-group" style="margin-top:6px">
              <button id="sy-btn-save-resume-cfg" class="sy-btn">保存配置</button>
              <button id="sy-btn-test-resume" class="sy-btn" style="flex:1;color:#409eff;border-color:#b3d8ff">抓取新消息/待收简历</button>
              <button id="sy-btn-stop-resume" class="sy-btn sy-btn-danger sy-hidden">停止</button>
            </div>
            <div id="sy-test-resume-out" class="sy-hidden" style="margin-top:8px;padding:8px;background:#f8f9fa;border:1px solid #e4e7ed;border-radius:3px;font-size:11px;line-height:1.5;word-break:break-all"></div>
          </div>
        </div>

        <!-- Tab 2: 规则与话术 -->
        <div id="sy-tab-rules" class="sy-hidden">
          <div class="sy-card">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
              <div class="sy-card-title" style="margin-bottom:0">岗位规则与话术配置</div>
              <div style="display:flex;gap:6px">
                <button id="sy-btn-add-job-tab" class="sy-btn" style="padding:2px 7px;font-size:11px;color:#409eff;border-color:#b3d8ff">+ 新增</button>
                <button id="sy-btn-del-job-tab" class="sy-btn" style="padding:2px 7px;font-size:11px;color:#f56c6c;border-color:#fbc4c4">删除</button>
              </div>
            </div>
            <select id="sy-edit-job-select" class="sy-select" style="margin-bottom:8px"></select>
            <div class="sy-row"><span class="sy-label">岗位名称</span><input id="sy-edit-job-name" class="sy-input" placeholder="例如：商品计划专员" /></div>
            <div class="sy-row"><span class="sy-label">BOSS职位名</span><input id="sy-edit-boss-title" class="sy-input" placeholder="用于匹配 BOSS 下拉岗位名" /></div>
            <div class="sy-row">
              <span class="sy-label">年龄范围</span>
              <input id="sy-edit-min-age" type="number" class="sy-input" style="width:65px" />
              <span>-</span>
              <input id="sy-edit-max-age" type="number" class="sy-input" style="width:65px" />
              <span class="sy-label" style="min-width:34px">学历</span>
              <select id="sy-edit-edu" class="sy-select" style="width:80px">
                <option value="不限">不限</option><option value="大专">大专</option><option value="本科">本科</option><option value="硕士">硕士</option>
              </select>
            </div>
            <div class="sy-row">
              <span class="sy-label">经验(年)</span>
              <input id="sy-edit-min-exp" type="number" class="sy-input" style="width:60px" />
              <span>-</span>
              <input id="sy-edit-max-exp" type="number" class="sy-input" style="width:60px" />
              <span class="sy-label" style="min-width:56px">均在职≥</span>
              <input id="sy-edit-tenure" type="number" step="0.5" class="sy-input" style="width:60px" />
            </div>
            <div class="sy-row"><span class="sy-label">3.职能词</span><input id="sy-edit-role-kws" class="sy-input" /></div>
            <div class="sy-row"><span class="sy-label">4.行业词</span><input id="sy-edit-ind-kws" class="sy-input" /></div>
            <div class="sy-row"><span class="sy-label">5.平台词</span><input id="sy-edit-plat-kws" class="sy-input" /></div>
            <div class="sy-row"><span class="sy-label">6.工作词</span><input id="sy-edit-work-kws" class="sy-input" /></div>
            <div class="sy-row">
              <span class="sy-label">常用话术</span>
              <select id="sy-edit-script-select" class="sy-select" style="flex:1"></select>
              <button id="sy-btn-add-script" type="button" class="sy-btn" style="padding:3px 7px;font-size:11px;color:#409eff;border-color:#b3d8ff">+新增</button>
              <button id="sy-btn-del-script" type="button" class="sy-btn" style="padding:3px 7px;font-size:11px;color:#f56c6c;border-color:#fbc4c4">删除</button>
            </div>
            <div class="sy-row"><span class="sy-label">话术标题</span><input id="sy-edit-script-title" class="sy-input" placeholder="例如：标准开场白 / 询问ERP系统" /></div>
            <div class="sy-row" style="align-items:flex-start"><span class="sy-label">话术正文</span><textarea id="sy-edit-script" class="sy-textarea" rows="3"></textarea></div>
            <button id="sy-btn-save-job" class="sy-btn sy-btn-primary" style="width:100%;margin-top:8px">保存岗位规则与话术</button>
          </div>
        </div>

        <!-- Tab 3: 风控策略 -->
        <div id="sy-tab-risk" class="sy-hidden">
          <div class="sy-card">
            <div class="sy-card-title">SOP 风控与拟人节奏设置</div>
            <div class="sy-row">
              <span class="sy-label">允许时段</span>
              <input id="sy-risk-start" type="number" class="sy-input" style="width:65px" min="0" max="23" />
              <span>点 至</span>
              <input id="sy-risk-end" type="number" class="sy-input" style="width:65px" min="1" max="24" />
              <span>点</span>
            </div>
            <div class="sy-row">
              <span class="sy-label">随机停顿</span>
              <input id="sy-risk-min-delay" type="number" class="sy-input" style="width:65px" />
              <span>-</span>
              <input id="sy-risk-max-delay" type="number" class="sy-input" style="width:65px" />
              <span>秒</span>
            </div>
            <div class="sy-row">
              <span class="sy-label">批次休息</span>
              <span>每</span>
              <input id="sy-risk-batch" type="number" class="sy-input" style="width:60px" />
              <span>人休息 45-90 秒</span>
            </div>
            <div class="sy-row">
              <span class="sy-label">分批策略</span>
              <span>每</span>
              <input id="sy-risk-sched-min" type="number" class="sy-input" style="width:58px" min="5" max="180" />
              <span>分钟打</span>
              <input id="sy-risk-sched-greet" type="number" class="sy-input" style="width:55px" min="1" max="30" />
              <span>人</span>
            </div>
            <div class="sy-row">
              <span class="sy-label">下拉轮次</span>
              <input id="sy-risk-scroll" type="number" class="sy-input" style="width:70px" min="1" max="15" />
              <span>轮（每轮加载更多卡片）</span>
            </div>
            <div class="sy-row">
              <label class="sy-check-item"><input id="sy-risk-dup" type="checkbox" /> 禁止向同一候选人重复打招呼</label>
            </div>
            <div class="sy-row">
              <label class="sy-check-item"><input id="sy-risk-captcha" type="checkbox" /> 遇验证码/风控提示自动暂停</label>
            </div>
            <button id="sy-btn-save-risk" class="sy-btn sy-btn-primary" style="width:100%;margin-top:8px">保存风控配置</button>
          </div>
        </div>

        <!-- Tab 4: 舒氧人事系统（3300）直连同步 -->
        <div id="sy-tab-hr" class="sy-hidden">
          <div class="sy-card">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
              <div class="sy-card-title" style="margin-bottom:0">舒氧人事系统直连配置</div>
              <button id="sy-btn-open-hr" type="button" class="sy-btn" style="padding:2px 7px;font-size:11px;color:#409eff;border-color:#b3d8ff">打开人事系统登录</button>
            </div>
            <div class="sy-row">
              <label class="sy-check-item">
                <input id="sy-hr-enable" type="checkbox" />
                <span style="font-weight:600;color:#1f2d3d">启用自动推送至人事系统</span>
              </label>
            </div>
            <div class="sy-row"><span class="sy-label">系统地址</span><input id="sy-hr-url" class="sy-input" placeholder="http://192.168.110.75:3300" /></div>
            <div class="sy-row">
              <span class="sy-label">对接模式</span>
              <select id="sy-hr-mode" class="sy-select">
                <option value="session">直连人事系统（复用浏览器登录态，推荐）</option>
                <option value="open_api">开放 API 模式（需 Bearer Token）</option>
              </select>
            </div>
            <div id="sy-hr-session-login-box" style="margin:6px 0;padding:7px 8px;background:#f8f9fa;border:1px solid #e4e7ed;border-radius:3px">
              <div style="font-size:11px;color:#606266;margin-bottom:5px">已在当前 Chrome 登录人事系统可直接拉取岗位；若未登录可在此快捷登录：</div>
              <div class="sy-row" style="margin-bottom:4px">
                <input id="sy-hr-login-user" class="sy-input" placeholder="人事系统账号" style="flex:1" />
                <input id="sy-hr-login-pass" type="password" class="sy-input" placeholder="密码" style="flex:1" />
                <button id="sy-btn-hr-login" type="button" class="sy-btn" style="padding:4px 8px;color:#409eff;border-color:#b3d8ff">登录</button>
              </div>
            </div>
            <div id="sy-hr-openapi-box" class="sy-hidden">
              <div class="sy-row"><span class="sy-label">App-Id</span><input id="sy-hr-appid" class="sy-input" placeholder="boss-rpa-sync" /></div>
              <div class="sy-row"><span class="sy-label">Token</span><input id="sy-hr-token" type="password" class="sy-input" placeholder="Bearer 开放接入凭证" /></div>
            </div>
            <div class="sy-row"><span class="sy-label">跟进HR</span><input id="sy-hr-followup" class="sy-input" placeholder="选填，例如：周文莹" /></div>
            <div class="sy-row"><span class="sy-label">本机标识</span><input id="sy-hr-client-id" class="sy-input" placeholder="自动生成，例如：PC-15727701398（多机唯一标识）" /></div>
            <div class="sy-row">
              <span class="sy-label">入库时机</span>
              <select id="sy-hr-trigger" class="sy-select">
                <option value="RESUME">仅收到 PDF 简历时连同附件一键入库（推荐）</option>
                <option value="GREETED">打招呼后先建档，收到简历再补传 PDF</option>
                <option value="MATCHED">6要素匹配通过即建档，收到简历再补传 PDF</option>
              </select>
            </div>
            <div class="sy-row">
              <label class="sy-check-item"><input id="sy-hr-mat" type="checkbox" checked /> 抓到 BOSS 附件简历后自动上传并触发解析打分</label>
            </div>
            <div class="sy-row">
              <label class="sy-check-item"><input id="sy-hr-allow-offline" type="checkbox" /> 总控断连时允许单机继续打招呼（默认关，防多机重复打招呼）</label>
            </div>
            <div class="sy-btn-group" style="margin-top:8px">
              <button id="sy-btn-hr-fetch-jobs" class="sy-btn" style="flex:1;color:#409eff;border-color:#b3d8ff">检测登录态并拉取岗位</button>
              <button id="sy-btn-save-hr" class="sy-btn sy-btn-primary" style="flex:1">保存HR配置</button>
            </div>
            <div id="sy-hr-conn-status" style="margin-top:6px;font-size:11px;color:#909399"></div>
          </div>

          <div class="sy-card">
            <div class="sy-card-title">SOP 岗位 → 人事系统 job_key 映射</div>
            <div id="sy-hr-job-mapping" style="display:flex;flex-direction:column;gap:8px"></div>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(panel);

    // 渲染账号下拉与编辑表单
    function renderAccountsUI() {
      const accSelect = document.getElementById('sy-account-select');
      if (!accSelect) return;
      if (!store.accounts.some((a) => a.id === store.activeAccountId) && store.accounts.length) {
        store.activeAccountId = store.accounts[0].id;
      }
      accSelect.innerHTML = '';
      store.accounts.forEach((a) => {
        const opt = document.createElement('option');
        opt.value = a.id;
        opt.textContent = `${a.name} (${a.phone || '未填手机号'})`;
        if (a.id === store.activeAccountId) opt.selected = true;
        accSelect.appendChild(opt);
      });
      syncAccountEditorInputs();
      updateStatsUI();
    }

    function syncAccountEditorInputs() {
      const acc = store.accounts.find((a) => a.id === store.activeAccountId) || store.accounts[0];
      if (!acc) return;
      const nEl = document.getElementById('sy-acc-edit-name');
      const pEl = document.getElementById('sy-acc-edit-phone');
      const hEl = document.getElementById('sy-acc-edit-hr');
      const lEl = document.getElementById('sy-acc-edit-limit');
      if (nEl) nEl.value = acc.name || '';
      if (pEl) pEl.value = acc.phone || '';
      if (hEl) hEl.value = acc.followupHr || '';
      if (lEl) lEl.value = String(acc.dailyLimit || 80);
      const dl = document.getElementById('sy-hr-followup-datalist');
      if (dl) {
        const opts = Array.isArray(store.hrSync?.followupOptions) ? store.hrSync.followupOptions : [];
        dl.innerHTML = opts.map((n) => `<option value="${n}"></option>`).join('');
      }
    }

    renderAccountsUI();

    const accSelect = document.getElementById('sy-account-select');
    accSelect.addEventListener('change', () => {
      store.activeAccountId = accSelect.value;
      // 若已识别出当前 BOSS 登录人，自动记忆绑定，下次登录该账号直接自动切换
      const bindKey = detectedUser.uid || detectedUser.name;
      if (bindKey) {
        if (!store.accountBindings) store.accountBindings = {};
        store.accountBindings[bindKey] = accSelect.value;
        updateDetectedTip(true);
      }
      saveStore();
      syncAccountEditorInputs();
      updateStatsUI();
    });

    // 今日已打 / 总额度 直接手填即时保存
    document.getElementById('sy-quota-used-input')?.addEventListener('change', (e) => {
      const acc = store.accounts.find((a) => a.id === store.activeAccountId);
      if (!acc) return;
      acc.todayGreetCount = Math.max(0, Number(e.target.value) || 0);
      acc.lastResetDate = getToday();
      saveStore();
      updateStatsUI();
    });

    document.getElementById('sy-quota-limit-input')?.addEventListener('change', (e) => {
      const acc = store.accounts.find((a) => a.id === store.activeAccountId);
      if (!acc) return;
      acc.dailyLimit = Math.max(1, Number(e.target.value) || 80);
      saveStore();
      syncAccountEditorInputs();
      updateStatsUI();
      appendLogLine('SUCCESS', 'QUOTA', `已将「${acc.name}」每日打招呼额度更新为 ${acc.dailyLimit}`);
    });

    // 展开/收起账号管理区
    document.getElementById('sy-btn-manage-acc')?.addEventListener('click', () => {
      const box = document.getElementById('sy-account-editor');
      if (!box) return;
      box.classList.toggle('sy-hidden');
      if (!box.classList.contains('sy-hidden')) syncAccountEditorInputs();
    });

    // 新增账号
    document.getElementById('sy-btn-add-acc')?.addEventListener('click', () => {
      const idx = store.accounts.length + 1;
      const newAcc = {
        id: `acc_${Date.now()}`,
        name: `BOSS账号${idx}`,
        phone: '',
        followupHr: '',
        dailyLimit: 80,
        todayGreetCount: 0,
        lastResetDate: getToday(),
      };
      store.accounts.push(newAcc);
      store.activeAccountId = newAcc.id;
      saveStore();
      renderAccountsUI();
      document.getElementById('sy-acc-edit-phone')?.focus();
    });

    // 保存账号修改（名称、手机号、每日额度）
    document.getElementById('sy-btn-save-acc')?.addEventListener('click', () => {
      const acc = store.accounts.find((a) => a.id === store.activeAccountId);
      if (!acc) return;
      const nameVal = (document.getElementById('sy-acc-edit-name')?.value || '').trim();
      const phoneVal = (document.getElementById('sy-acc-edit-phone')?.value || '').replace(/\s+/g, '');
      const hrVal = (document.getElementById('sy-acc-edit-hr')?.value || '').trim();
      const limitVal = Math.max(1, Number(document.getElementById('sy-acc-edit-limit')?.value) || 80);
      if (!nameVal) {
        alert('请填写账号名称');
        return;
      }
      acc.name = nameVal;
      acc.phone = phoneVal;
      acc.followupHr = hrVal;
      acc.dailyLimit = limitVal;
      saveStore();
      renderAccountsUI();
      updateDetectedTip(detectedUser.matched);
      appendLogLine('SUCCESS', 'ACCOUNT', `已保存账号「${acc.name} (${acc.phone || '无手机号'})」，绑定HR：${acc.followupHr || '未指定'}，每日额度 ${acc.dailyLimit}`);
      alert(`已保存账号：${acc.name}（绑定HR：${acc.followupHr || '未指定'}，每日额度 ${acc.dailyLimit}）`);
    });

    // 删除当前账号
    document.getElementById('sy-btn-del-acc')?.addEventListener('click', () => {
      if (store.accounts.length <= 1) {
        alert('至少保留一个 BOSS 账号');
        return;
      }
      const acc = store.accounts.find((a) => a.id === store.activeAccountId);
      if (!acc) return;
      if (!confirm(`确定要删除账号「${acc.name} (${acc.phone || '无手机号'})」吗？`)) return;
      store.accounts = store.accounts.filter((a) => a.id !== acc.id);
      store.activeAccountId = store.accounts[0].id;
      saveStore();
      renderAccountsUI();
      updateDetectedTip(false);
    });

    document.getElementById('sy-btn-detect-acc').addEventListener('click', () => {
      detectCurrentBossAccount();
    });

    // 渲染岗位列表（支持新增/修改/删除）
    const editJobSelect = document.getElementById('sy-edit-job-select');
    renderJobsUI();

    document.getElementById('sy-btn-add-job').addEventListener('click', createNewJob);
    document.getElementById('sy-btn-add-job-tab').addEventListener('click', createNewJob);
    document.getElementById('sy-btn-del-job-tab').addEventListener('click', () => deleteJobById(runtime.editJobId));

    // 折叠/展开
    floatBtn.addEventListener('click', () => {
      panel.classList.remove('sy-hidden');
      floatBtn.classList.add('sy-hidden');
    });
    document.getElementById('sy-btn-collapse').addEventListener('click', () => {
      panel.classList.add('sy-hidden');
      floatBtn.classList.remove('sy-hidden');
    });
    floatBtn.classList.add('sy-hidden'); // 默认展开方便直接使用

    // Tabs 切换
    panel.querySelectorAll('.sy-tab').forEach((t) => {
      t.addEventListener('click', () => switchTab(t.getAttribute('data-tab')));
    });

    editJobSelect.addEventListener('change', () => {
      runtime.editJobId = editJobSelect.value;
      renderJobEditor();
    });

    // 切换 / 新增 / 删除常用话术模板
    document.getElementById('sy-edit-script-select').addEventListener('change', (e) => {
      const job = store.jobs.find((j) => j.id === runtime.editJobId);
      if (!job) return;
      job.activeScriptId = e.target.value;
      const active = ensureJobScripts(job);
      saveStore();
      renderScriptSelector(job);
      appendLogLine('INFO', 'SCRIPT', `已切换话术：${active.title}`);
    });

    document.getElementById('sy-btn-add-script').addEventListener('click', () => {
      const job = store.jobs.find((j) => j.id === runtime.editJobId);
      if (!job) return;
      ensureJobScripts(job);
      const newScript = {
        id: `scr_${Date.now()}`,
        title: `${job.jobName}-话术${job.greetingScripts.length + 1}`,
        content: '您好，看到您的经历与我们岗位很匹配，方便发一份最新简历沟通吗？',
      };
      job.greetingScripts.push(newScript);
      job.activeScriptId = newScript.id;
      job.greetingScript = newScript.content;
      saveStore();
      renderScriptSelector(job);
    });

    document.getElementById('sy-btn-del-script').addEventListener('click', () => {
      const job = store.jobs.find((j) => j.id === runtime.editJobId);
      if (!job) return;
      ensureJobScripts(job);
      if (job.greetingScripts.length <= 1) {
        alert('每个岗位至少保留一条常用话术');
        return;
      }
      const active = job.greetingScripts.find((s) => s.id === job.activeScriptId);
      if (!confirm(`确定删除话术「${active?.title || ''}」吗？`)) return;
      job.greetingScripts = job.greetingScripts.filter((s) => s.id !== job.activeScriptId);
      job.activeScriptId = job.greetingScripts[0].id;
      job.greetingScript = job.greetingScripts[0].content;
      saveStore();
      renderScriptSelector(job);
    });

    // 保存岗位规则
    document.getElementById('sy-btn-save-job').addEventListener('click', () => {
      const job = store.jobs.find((j) => j.id === runtime.editJobId);
      if (!job) return;
      const newName = document.getElementById('sy-edit-job-name').value.trim();
      if (!newName) {
        alert('请填写岗位名称');
        return;
      }
      job.jobName = newName;
      job.bossJobTitle = document.getElementById('sy-edit-boss-title').value.trim();
      job.bossJobSearch = job.bossJobTitle ? job.bossJobTitle.slice(0, 6) : newName.slice(0, 6);
      job.minAge = Number(document.getElementById('sy-edit-min-age').value) || 20;
      job.maxAge = Number(document.getElementById('sy-edit-max-age').value) || 35;
      job.minEducation = document.getElementById('sy-edit-edu').value;
      job.minExperienceYears = Number(document.getElementById('sy-edit-min-exp').value) || 1;
      job.maxExperienceYears = Number(document.getElementById('sy-edit-max-exp').value) || 5;
      job.minAvgTenureYears = Number(document.getElementById('sy-edit-tenure').value) || 0;
      job.roleKeywords = document.getElementById('sy-edit-role-kws').value.trim();
      job.industryKeywords = document.getElementById('sy-edit-ind-kws').value.trim();
      job.platformKeywords = document.getElementById('sy-edit-plat-kws').value.trim();
      job.workKeywords = document.getElementById('sy-edit-work-kws').value.trim();

      const activeScript = ensureJobScripts(job);
      const scriptTitle = document.getElementById('sy-edit-script-title').value.trim();
      const scriptContent = document.getElementById('sy-edit-script').value.trim();
      if (scriptTitle) activeScript.title = scriptTitle;
      activeScript.content = scriptContent;
      job.greetingScript = scriptContent;

      saveStore();
      renderJobsUI();
      renderScriptSelector(job);
      appendLogLine('SUCCESS', 'CONFIG', `已保存「${job.jobName}」规则与话术`);
      alert(`「${job.jobName}」规则与话术已保存`);
    });

    // 保存风控策略
    document.getElementById('sy-btn-save-risk').addEventListener('click', () => {
      store.risk.allowedStartHour = Number(document.getElementById('sy-risk-start').value);
      store.risk.allowedEndHour = Number(document.getElementById('sy-risk-end').value);
      store.risk.minDelaySec = Number(document.getElementById('sy-risk-min-delay').value) || 5;
      store.risk.maxDelaySec = Number(document.getElementById('sy-risk-max-delay').value) || 12;
      store.risk.batchSize = Number(document.getElementById('sy-risk-batch').value) || 10;
      store.risk.scrollRounds = Number(document.getElementById('sy-risk-scroll').value) || 4;
      store.risk.scheduleIntervalMin = Math.max(5, Number(document.getElementById('sy-risk-sched-min').value) || 30);
      store.risk.scheduleBatchGreet = Math.max(1, Number(document.getElementById('sy-risk-sched-greet').value) || 6);
      store.risk.preventDuplicate = document.getElementById('sy-risk-dup').checked;
      store.risk.pauseOnCaptcha = document.getElementById('sy-risk-captcha').checked;
      saveStore();
      appendLogLine('SUCCESS', 'CONFIG', '已保存风控与拟人节奏策略');
      alert('风控策略已保存');
    });

    // 重置今日额度
    document.getElementById('sy-btn-reset-quota').addEventListener('click', () => {
      const acc = store.accounts.find((a) => a.id === store.activeAccountId);
      if (!acc) return;
      acc.todayGreetCount = 0;
      acc.lastResetDate = getToday();
      saveStore();
      updateStatsUI();
      appendLogLine('INFO', 'QUOTA', `已重置「${acc.name}」今日打招呼计数`);
    });

    // 一键启动 SOP
    document.getElementById('sy-btn-start').addEventListener('click', () => {
      const selectedIds = Array.from(document.querySelectorAll('.sy-job-chk:checked')).map((c) => c.value);
      if (!selectedIds.length) {
        alert('请至少勾选一个 SOP 岗位');
        return;
      }
      // 自动确保已进入「推荐牛人」
      const recMenu = Array.from(document.querySelectorAll('a')).find((a) => (a.innerText || '').trim() === '推荐牛人');
      if (recMenu && !window.location.href.includes('recommend')) {
        recMenu.click();
        appendLogLine('INFO', 'NAV', '正在切换至「推荐牛人」页面，请 2 秒后再次点击启动或等待列表加载');
        return;
      }

      const mode = document.querySelector('input[name="sy_mode"]:checked')?.value || 'PREVIEW';
      const maxScanPerJob = Math.max(1, Number(document.getElementById('sy-max-scan').value) || 20);
      const maxGreetPerJob = Math.max(1, Number(document.getElementById('sy-max-greet').value) || 10);
      const selectedJobs = store.jobs.filter((j) => selectedIds.includes(j.id));
      const account = store.accounts.find((a) => a.id === store.activeAccountId) || store.accounts[0];

      runtime.scanned = 0;
      runtime.matched = 0;
      runtime.greeted = 0;
      runtime.rejected = 0;
      document.getElementById('sy-captcha-alert').classList.add('sy-hidden');
      updateStatsUI();

      sendToRecommendFrames('START_SOP', {
        jobs: selectedJobs,
        mode,
        maxScanPerJob,
        maxGreetPerJob,
        risk: store.risk,
        account,
        hrSync: store.hrSync,
        greetedKeys: store.greetedKeys,
      });
    });

    document.getElementById('sy-btn-pause').addEventListener('click', () => sendToRecommendFrames('PAUSE'));
    document.getElementById('sy-btn-resume').addEventListener('click', () => {
      document.getElementById('sy-captcha-alert').classList.add('sy-hidden');
      sendToRecommendFrames('RESUME');
    });
    document.getElementById('sy-btn-stop').addEventListener('click', () => sendToRecommendFrames('STOP'));
    document.getElementById('sy-btn-export').addEventListener('click', exportCsv);
    document.getElementById('sy-btn-open-records').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'OPEN_RECORDS_PAGE', filter: 'all' });
    });
    panel.querySelectorAll('.sy-stat-box[data-open-filter]').forEach((box) => {
      box.addEventListener('click', () => {
        const filter = box.getAttribute('data-open-filter') || 'all';
        chrome.runtime.sendMessage({ type: 'OPEN_RECORDS_PAGE', filter });
      });
    });

    updateStatsUI();
    updateButtonsUI();
    initAutoResumeUI();
    initHrSyncEvents();
    initBatchSchedulerUI();
    appendLogLine('INFO', 'READY', '舒氧 SOP 助手已就绪，请在「推荐牛人」页面点击「一键启动 SOP」');
    detectCurrentBossAccount();
  }

  function updateScheduleStatusText(msg) {
    const el = document.getElementById('sy-schedule-status');
    if (el) el.textContent = msg;
  }

  function navigateToRecommendPage() {
    const recMenu =
      Array.from(document.querySelectorAll('a')).find((a) => (a.href || '').includes('/web/chat/recommend')) ||
      Array.from(document.querySelectorAll('a')).find((a) => (a.innerText || '').trim() === '推荐牛人');
    if (recMenu) recMenu.click();
    else window.location.href = 'https://www.zhipin.com/web/chat/recommend';
  }

  function triggerOneScheduledGreetBatch() {
    const startH = store.risk?.allowedStartHour ?? 9;
    const endH = store.risk?.allowedEndHour ?? 16;
    const now = new Date();
    const hour = now.getHours();
    const acc = store.accounts.find((a) => a.id === store.activeAccountId) || store.accounts[0];
    const remainingQuota = Math.max(0, (acc?.dailyLimit || 80) - (acc?.todayGreetCount || 0));

    if (hour < startH || hour >= endH) {
      updateScheduleStatusText(`当前 ${hour} 点不在 ${startH}:00-${endH}:00 窗口内：暂停打招呼，保持自动收简历`);
      // 不在打招呼时段时仍切去收一次新简历
      window.postMessage({ source: 'SY_BOSS_PANEL', type: 'TEST_EXTRACT_RESUME' }, '*');
      return;
    }

    if (remainingQuota <= 0) {
      updateScheduleStatusText(`今日打招呼额度已用完（${acc.todayGreetCount}/${acc.dailyLimit}），停止打招呼并继续自动收简历`);
      window.postMessage({ source: 'SY_BOSS_PANEL', type: 'TEST_EXTRACT_RESUME' }, '*');
      return;
    }

    const selectedIds = Array.from(document.querySelectorAll('.sy-job-chk:checked')).map((c) => c.value);
    const selectedJobs = store.jobs.filter((j) => selectedIds.includes(j.id));
    if (!selectedJobs.length) {
      updateScheduleStatusText('请至少勾选一个 SOP 岗位以执行分批托管');
      return;
    }

    // 计算本批每岗打招呼配额（均匀分摊，不超过当日剩余额度）
    const batchTotal = Math.min(remainingQuota, store.risk?.scheduleBatchGreet || 6);
    const perJobGreet = Math.max(1, Math.ceil(batchTotal / selectedJobs.length));
    const maxScanPerJob = Math.max(15, Number(document.getElementById('sy-max-scan')?.value) || 20);

    if (!window.location.href.includes('recommend')) {
      sessionStorage.setItem('sy_pending_sched_greet', '1');
      updateScheduleStatusText(`正在切回「推荐牛人」执行本批打招呼（本批配额 ${batchTotal} 人）...`);
      navigateToRecommendPage();
      // SPA 路由等待 2.5 秒后直接发送启动消息
      setTimeout(() => {
        if (window.location.href.includes('recommend') && sessionStorage.getItem('sy_pending_sched_greet') === '1') {
          sessionStorage.removeItem('sy_pending_sched_greet');
          runtime.schedulerPhase = 'GREETING';
          updateScheduleStatusText(`分批托管：正在执行本批打招呼（本批上限 ${batchTotal} 人，剩余额度 ${remainingQuota}）`);
          sendToRecommendFrames('START_SOP', {
            jobs: selectedJobs,
            mode: 'AUTO_GREET',
            maxScanPerJob,
            maxGreetPerJob: perJobGreet,
            risk: store.risk,
            account: acc,
            hrSync: store.hrSync,
            greetedKeys: store.greetedKeys,
          });
        }
      }, 2600);
      return;
    }

    runtime.schedulerPhase = 'GREETING';
    updateScheduleStatusText(`分批托管：正在执行本批打招呼（本批上限 ${batchTotal} 人，今日已用 ${acc.todayGreetCount}/${acc.dailyLimit}）`);
    sendToRecommendFrames('START_SOP', {
      jobs: selectedJobs,
      mode: 'AUTO_GREET',
      maxScanPerJob,
      maxGreetPerJob: perJobGreet,
      risk: store.risk,
      account: acc,
      hrSync: store.hrSync,
      greetedKeys: store.greetedKeys,
    });
  }

  function initBatchSchedulerUI() {
    const chk = document.getElementById('sy-schedule-enable');
    if (!chk) return;
    chk.checked = Boolean(store.scheduleEnabled);

    const startTickLoop = () => {
      if (runtime.schedulerTimer) clearInterval(runtime.schedulerTimer);
      runtime.schedulerTimer = setInterval(() => {
        if (!store.scheduleEnabled) return;
        if (runtime.running || runtime.schedulerPhase === 'GREETING' || runtime.schedulerPhase === 'COLLECTING') return;
        const now = Date.now();
        if (!runtime.nextBatchAt || now >= runtime.nextBatchAt) {
          // 加 0~25 秒随机错峰抖动，避免 N 台电脑整点同时打总控
          const jitterMs = Math.floor(Math.random() * 25000);
          const intervalMs = (store.risk?.scheduleIntervalMin || 30) * 60 * 1000 + jitterMs;
          runtime.nextBatchAt = now + intervalMs;
          triggerOneScheduledGreetBatch();
        } else {
          const leftSec = Math.max(0, Math.floor((runtime.nextBatchAt - now) / 1000));
          const min = Math.floor(leftSec / 60);
          const sec = leftSec % 60;
          const acc = store.accounts.find((a) => a.id === store.activeAccountId) || store.accounts[0];
          updateScheduleStatusText(
            `分批托管待命中 · 下批打招呼倒计时 ${min}分${String(sec).padStart(2, '0')}秒（今日 ${acc?.todayGreetCount || 0}/${acc?.dailyLimit || 80}，期间持续收简历）`
          );
        }
      }, 1000);
    };

    chk.addEventListener('change', () => {
      store.scheduleEnabled = chk.checked;
      // 开启分批托管时同步打开自动求简历监听
      if (chk.checked) {
        if (!store.autoResume) store.autoResume = JSON.parse(JSON.stringify(window.SY_DEFAULTS.autoResume));
        store.autoResume.enabled = true;
        const resumeChk = document.getElementById('sy-auto-resume-enable');
        if (resumeChk) resumeChk.checked = true;
        runtime.nextBatchAt = Date.now(); // 立即跑第一批
        startTickLoop();
      } else {
        runtime.schedulerPhase = 'IDLE';
        if (runtime.schedulerTimer) {
          clearInterval(runtime.schedulerTimer);
          runtime.schedulerTimer = null;
        }
        updateScheduleStatusText('已关闭 9:00-16:00 分批托管');
      }
      saveStore();
    });

    if (store.scheduleEnabled) {
      // 整页跳转切回推荐牛人时立即续跑本批打招呼
      if (sessionStorage.getItem('sy_pending_sched_greet') === '1' && window.location.href.includes('recommend')) {
        sessionStorage.removeItem('sy_pending_sched_greet');
        setTimeout(() => triggerOneScheduledGreetBatch(), 2500);
      }
      startTickLoop();
    }
  }

  function toggleHrModeBoxes(mode) {
    const isOpen = mode === 'open_api';
    document.getElementById('sy-hr-openapi-box')?.classList.toggle('sy-hidden', !isOpen);
    document.getElementById('sy-hr-session-login-box')?.classList.toggle('sy-hidden', isOpen);
  }

  function renderHrSyncEditor() {
    if (!store.hrSync) {
      store.hrSync = JSON.parse(JSON.stringify(window.SY_DEFAULTS.hrSync));
    }
    const h = store.hrSync;
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.value = v ?? '';
    };
    const setChk = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.checked = Boolean(v);
    };
    setChk('sy-hr-enable', h.enabled);
    setVal('sy-hr-url', h.baseUrl || 'http://192.168.110.75:3300');
    setVal('sy-hr-mode', h.apiMode || 'session');
    toggleHrModeBoxes(h.apiMode || 'session');
    setVal('sy-hr-appid', h.appId || 'boss-rpa-sync');
    setVal('sy-hr-token', h.token || '');
    setVal('sy-hr-followup', h.followupHr || '');
    if (!h.clientId) {
      const acc = store.accounts.find((a) => a.id === store.activeAccountId) || store.accounts[0];
      h.clientId = `PC-${acc?.phone || Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    }
    setVal('sy-hr-client-id', h.clientId);
    setVal('sy-hr-trigger', h.syncTrigger || 'RESUME');
    setChk('sy-hr-mat', h.autoSyncResumeFile !== false);
    setChk('sy-hr-allow-offline', Boolean(h.allowOfflineGreeting));

    const mapBox = document.getElementById('sy-hr-job-mapping');
    if (!mapBox) return;
    const cachedJobs = Array.isArray(h.hrJobsCache) ? h.hrJobsCache : [];
    mapBox.innerHTML = '';

    store.jobs.forEach((j) => {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'border:1px solid #ebeef5;border-radius:3px;padding:6px 8px;background:#fafafa';
      if (cachedJobs.length) {
        const opts = ['<option value="">-- 请选择人事系统岗位 (job_key) --</option>']
          .concat(
            cachedJobs.map(
              (hj) =>
                `<option value="${hj.job_key}" ${j.hrJobKey === hj.job_key ? 'selected' : ''}>${hj.job_name} [${hj.job_key}]${
                  hj.active_in_month ? ' · 当月在招' : ''
                }</option>`
            )
          )
          .join('');
        wrap.innerHTML = `
          <div style="font-size:12px;font-weight:600;margin-bottom:4px">${j.jobName}</div>
          <select class="sy-select sy-hr-jobkey-input" data-job-id="${j.id}">${opts}</select>
        `;
      } else {
        wrap.innerHTML = `
          <div style="font-size:12px;font-weight:600;margin-bottom:4px">${j.jobName}</div>
          <input class="sy-input sy-hr-jobkey-input" data-job-id="${j.id}" value="${j.hrJobKey || ''}" placeholder="请先点上方「检测登录态并拉取岗位」" />
        `;
      }
      mapBox.appendChild(wrap);
    });
  }

  function initHrSyncEvents() {
    document.getElementById('sy-hr-mode')?.addEventListener('change', (e) => {
      toggleHrModeBoxes(e.target.value);
    });

    document.getElementById('sy-btn-open-hr')?.addEventListener('click', () => {
      const baseUrl = (document.getElementById('sy-hr-url')?.value || 'http://192.168.110.75:3300').trim();
      chrome.runtime.sendMessage({ type: 'OPEN_HR_SYSTEM', baseUrl });
    });

    document.getElementById('sy-btn-hr-login')?.addEventListener('click', () => {
      const statusEl = document.getElementById('sy-hr-conn-status');
      const baseUrl = (document.getElementById('sy-hr-url')?.value || 'http://192.168.110.75:3300').trim();
      const username = (document.getElementById('sy-hr-login-user')?.value || '').trim();
      const password = document.getElementById('sy-hr-login-pass')?.value || '';
      if (!username || !password) {
        if (statusEl) {
          statusEl.style.color = '#f56c6c';
          statusEl.textContent = '请输入人事系统的账号和密码';
        }
        return;
      }
      if (statusEl) {
        statusEl.style.color = '#409eff';
        statusEl.textContent = '正在登录人事系统...';
      }
      chrome.runtime.sendMessage({ type: 'HR_LOGIN', hrConfig: { baseUrl, apiMode: 'session' }, username, password }, (resp) => {
        if (!resp?.ok) {
          if (statusEl) {
            statusEl.style.color = '#f56c6c';
            statusEl.textContent = `登录失败：${resp?.error || '请检查账号密码或系统地址'}`;
          }
          return;
        }
        if (statusEl) {
          statusEl.style.color = '#67c23a';
          statusEl.textContent = `登录成功（${resp.data?.name || username}），正在自动拉取岗位...`;
        }
        document.getElementById('sy-btn-hr-fetch-jobs')?.click();
      });
    });

    document.getElementById('sy-btn-save-hr')?.addEventListener('click', () => {
      if (!store.hrSync) store.hrSync = JSON.parse(JSON.stringify(window.SY_DEFAULTS.hrSync));
      store.hrSync.enabled = Boolean(document.getElementById('sy-hr-enable')?.checked);
      store.hrSync.baseUrl = (document.getElementById('sy-hr-url')?.value || 'http://192.168.110.75:3300').trim();
      store.hrSync.apiMode = document.getElementById('sy-hr-mode')?.value || 'session';
      store.hrSync.appId = (document.getElementById('sy-hr-appid')?.value || 'boss-rpa-sync').trim();
      store.hrSync.token = (document.getElementById('sy-hr-token')?.value || '').trim();
      store.hrSync.followupHr = (document.getElementById('sy-hr-followup')?.value || '').trim();
      store.hrSync.clientId = (document.getElementById('sy-hr-client-id')?.value || '').trim() || store.hrSync.clientId || `PC-${Date.now().toString(36).slice(-4)}`;
      store.hrSync.syncTrigger = document.getElementById('sy-hr-trigger')?.value || 'RESUME';
      store.hrSync.autoSyncResumeFile = Boolean(document.getElementById('sy-hr-mat')?.checked);
      store.hrSync.allowOfflineGreeting = Boolean(document.getElementById('sy-hr-allow-offline')?.checked);

      document.querySelectorAll('.sy-hr-jobkey-input').forEach((el) => {
        const jId = el.getAttribute('data-job-id');
        const job = store.jobs.find((x) => x.id === jId);
        if (job) {
          job.hrJobKey = (el.value || '').trim();
          const matchedHr = (store.hrSync.hrJobsCache || []).find((hj) => hj.job_key === job.hrJobKey);
          job.hrRequisitionId = matchedHr?.requisition_id || '';
        }
      });

      saveStore();
      const statusEl = document.getElementById('sy-hr-conn-status');
      if (statusEl) {
        statusEl.style.color = '#67c23a';
        statusEl.textContent = '人事系统同步配置与岗位 job_key 映射已保存';
      }
      runHrHeartbeatNow();
      alert('人事系统同步配置已保存');
    });

    // 顶部总控断连横幅按钮与 60 秒定时心跳
    document.getElementById('sy-btn-hr-reconnect')?.addEventListener('click', () => runHrHeartbeatNow(true));
    document.getElementById('sy-btn-hr-banner-open')?.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'OPEN_HR_SYSTEM', baseUrl: store.hrSync?.baseUrl || 'http://192.168.110.75:3300' });
    });
    document.getElementById('sy-btn-hr-retry-queue')?.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'HR_RETRY_PENDING_QUEUE', hrConfig: store.hrSync }, (resp) => {
        if (resp?.ok) {
          alert(`离线待补传队列执行完成：成功补传 ${resp.data.succeeded} 份，剩余 ${resp.data.remaining} 份`);
          runHrHeartbeatNow(true);
        } else {
          alert(`补传失败：${resp?.error || '总控仍未连通'}`);
        }
      });
    });

    if (!runtime.hrHeartbeatTimer) {
      // 随机 2~7 秒首次报活 + 55~65 秒随机心跳间隔，避免 N 台电脑同时撞峰
      setTimeout(() => runHrHeartbeatNow(false), 2000 + Math.floor(Math.random() * 5000));
      const hbInterval = 55000 + Math.floor(Math.random() * 10000);
      runtime.hrHeartbeatTimer = setInterval(() => runHrHeartbeatNow(false), hbInterval);
    }

    document.getElementById('sy-btn-hr-fetch-jobs')?.addEventListener('click', () => {
      const statusEl = document.getElementById('sy-hr-conn-status');
      const apiMode = document.getElementById('sy-hr-mode')?.value || 'session';
      const hrCfg = {
        apiMode,
        baseUrl: (document.getElementById('sy-hr-url')?.value || 'http://192.168.110.75:3300').trim(),
        appId: (document.getElementById('sy-hr-appid')?.value || 'boss-rpa-sync').trim(),
        token: (document.getElementById('sy-hr-token')?.value || '').trim(),
      };
      if (apiMode === 'open_api' && !hrCfg.token) {
        if (statusEl) {
          statusEl.style.color = '#f56c6c';
          statusEl.textContent = '开放 API 模式请先填写 Bearer Token';
        }
        return;
      }
      if (statusEl) {
        statusEl.style.color = '#409eff';
        statusEl.textContent = '正在检测人事系统登录态并拉取岗位库...';
      }

      const doFetchJobs = (userPrefix = '') => {
        chrome.runtime.sendMessage({ type: 'HR_FETCH_JOBS', hrConfig: hrCfg }, (resp) => {
          if (!resp?.ok) {
            if (statusEl) {
              statusEl.style.color = '#f56c6c';
              statusEl.textContent = `连接失败：${resp?.error || '请确认人事系统已启动且地址可达'}`;
            }
            return;
          }
          const jobs = resp.data?.jobs || [];
          store.hrSync.hrJobsCache = jobs;
          if (Array.isArray(resp.data?.followup_options) && resp.data.followup_options.length) {
            store.hrSync.followupOptions = resp.data.followup_options;
          }
          // 自动按岗位名/别名预匹配唯一 job_key
          store.jobs.forEach((j) => {
            if (j.hrJobKey) return;
            const baseName = j.jobName.split('（')[0].trim();
            const cands = jobs.filter(
              (hj) =>
                hj.job_name === j.jobName ||
                hj.job_name === baseName ||
                (hj.job_name && hj.job_name.includes(baseName)) ||
                (Array.isArray(hj.aliases) && hj.aliases.some((al) => al.includes(baseName) || j.jobName.includes(al)))
            );
            if (cands.length === 1) {
              j.hrJobKey = cands[0].job_key;
              j.hrRequisitionId = cands[0].requisition_id || '';
            }
          });
          saveStore();
          renderHrSyncEditor();
          if (statusEl) {
            statusEl.style.color = '#67c23a';
            statusEl.textContent = `${userPrefix}连接成功！已拉取 ${jobs.length} 个岗位，请核对下方映射后点「保存HR配置」`;
          }
        });
      };

      if (apiMode === 'session') {
        chrome.runtime.sendMessage({ type: 'HR_CHECK_SESSION', hrConfig: hrCfg }, (sResp) => {
          if (!sResp?.ok) {
            if (statusEl) {
              statusEl.style.color = '#f56c6c';
              statusEl.textContent = `无法连接人事系统（${hrCfg.baseUrl}）：${sResp?.error || '网络不可达'}`;
            }
            return;
          }
          if (!sResp.data?.loggedIn) {
            if (statusEl) {
              statusEl.style.color = '#e6a23c';
              statusEl.textContent = '当前浏览器尚未登录人事系统：请点右上角「打开人事系统登录」或在上方输入账号密码登录';
            }
            return;
          }
          const who = sResp.data.user?.name ? `已登录（${sResp.data.user.name}）· ` : '';
          doFetchJobs(who);
        });
      } else {
        doFetchJobs();
      }
    });
  }

  function runHrHeartbeatNow(manual = false) {
    const banner = document.getElementById('sy-hr-offline-banner');
    const msgEl = document.getElementById('sy-hr-offline-msg');
    const retryBtn = document.getElementById('sy-btn-hr-retry-queue');
    if (!store.hrSync?.enabled) {
      runtime.hrOffline = false;
      banner?.classList.add('sy-hidden');
      return;
    }
    const acc = store.accounts.find((a) => a.id === store.activeAccountId) || store.accounts[0];
    if (!store.hrSync.clientId) {
      store.hrSync.clientId = `PC-${acc?.phone || Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      saveStore();
    }
    const pageTag = window.location.href.includes('recommend') ? 'recommend' : window.location.href.includes('/chat/index') ? 'chat' : 'other';
    chrome.runtime.sendMessage(
      {
        type: 'HR_HEARTBEAT',
        hrConfig: store.hrSync,
        clientMeta: { clientId: store.hrSync.clientId, accountPhone: acc?.phone || '', page: pageTag },
      },
      (resp) => {
        const d = resp?.data || {};
        const pending = d.pendingCount || 0;
        if (retryBtn) {
          retryBtn.textContent = `补传待发简历(${pending})`;
          retryBtn.classList.toggle('sy-hidden', pending <= 0);
        }
        if (resp?.ok && d.online) {
          runtime.hrOffline = false;
          if (pending > 0) {
            banner?.classList.remove('sy-hidden');
            if (msgEl) msgEl.textContent = `总控已连接，当前还有 ${pending} 份离线待补传简历`;
          } else {
            banner?.classList.add('sy-hidden');
          }
          if (manual) appendLogLine('SUCCESS', 'HR_SYNC', '总控人事系统连接正常');
        } else {
          runtime.hrOffline = true;
          const errText = d.error || resp?.error || `无法连接总控人事系统（${store.hrSync.baseUrl}）`;
          if (msgEl) {
            msgEl.textContent = `⚠ ${errText}${!store.hrSync.allowOfflineGreeting ? '（已自动保护暂停跨机打招呼）' : ''}`;
          }
          banner?.classList.remove('sy-hidden');
        }
      }
    );
  }

  function buildHrIngestPayload(rec, job) {
    const now = new Date();
    const month = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
    return {
      external_source: 'boss_zhipin',
      external_candidate_id: String(rec.externalCandidateId || rec.candidateKey),
      on_duplicate: 'upsert',
      job_key: job.hrJobKey,
      month,
      requisition_id: job.hrRequisitionId || '',
      source: 'BOSS直聘',
      followup_hr:
        (store.accounts.find((a) => a.id === store.activeAccountId)?.followupHr || '').trim() ||
        store.hrSync?.followupHr ||
        '',
      candidate: {
        name: rec.name,
        gender: rec.gender || 'unknown',
        age: rec.age ?? null,
        bio: (rec.bio || '').slice(0, 5000),
        city: rec.city || job.city || '杭州',
        years: rec.experienceYears ?? null,
        degree: rec.education || '',
        salary: rec.salary || '',
        expected_role: rec.expectedRole || job.jobName,
        resume_text: (rec.resumeText || '').slice(0, 30000),
        notes: `舒氧SOP插件初筛：${rec.passedCount}/6（${rec.matchedRuleDesc || ''}）${rec.greeted ? '，已打招呼' : ''}`,
        boss_job_title: rec.bossJobTitle || job.bossJobTitle || job.jobName,
        greeted_at: rec.greetedAt || (rec.greeted ? new Date().toISOString() : null),
      },
      options: {
        run_rule_analysis: true,
        trigger_feishu_push: Boolean(store.hrSync?.triggerFeishuPush),
      },
    };
  }

  function autoSyncCandidateToHr(rec) {
    const h = store.hrSync;
    if (!h?.enabled) return;
    if ((h.apiMode || 'session') === 'open_api' && !h.token) return;
    if (!rec.matched) return;
    // 若设为 RESUME（仅收到 PDF 简历时一键入库），则不在打招呼/初筛阶段提前建空壳档
    if ((h.syncTrigger || 'RESUME') === 'RESUME') return;
    if (h.syncTrigger === 'GREETED' && !rec.greeted) return;

    const job = store.jobs.find((j) => j.id === rec.jobId || j.jobName === rec.jobName);
    if (!job?.hrJobKey) {
      rec.hrSyncStatus = 'FAILED';
      rec.hrSyncError = '未配置该岗位的 HR job_key 映射';
      saveStore();
      return;
    }

    const payload = buildHrIngestPayload(rec, job);
    chrome.runtime.sendMessage({ type: 'HR_INGEST_CANDIDATE', hrConfig: h, payload }, (resp) => {
      const target = store.records.find(
        (r) => r.candidateKey === rec.candidateKey && (r.jobId === rec.jobId || r.jobName === rec.jobName)
      );
      if (!target) return;
      if (resp?.ok) {
        target.hrSyncStatus = 'SYNCED';
        target.hrAction = resp.data?.action || 'created';
        target.hrCandidateId = resp.data?.candidate_id || '';
        target.hrDetailUrl = resp.data?.detail_url || '';
        target.hrSyncError = '';
        appendLogLine('SUCCESS', 'HR_SYNC', `已同步「${rec.name}」至 HR 系统（${target.hrAction}）`);
      } else {
        target.hrSyncStatus = 'FAILED';
        target.hrSyncError = resp?.error || '同步失败';
        appendLogLine('WARN', 'HR_SYNC', `同步「${rec.name}」至 HR 失败：${target.hrSyncError}`);
      }
      saveStore();
    });
  }

  function initAutoResumeUI() {
    if (!store.autoResume) {
      store.autoResume = JSON.parse(JSON.stringify(window.SY_DEFAULTS.autoResume));
    }
    const chkEnable = document.getElementById('sy-auto-resume-enable');
    const chkBtn = document.getElementById('sy-auto-resume-btn');
    const txtScript = document.getElementById('sy-auto-resume-script');
    const cntEl = document.getElementById('sy-resume-count');
    if (chkEnable) chkEnable.checked = Boolean(store.autoResume.enabled);
    if (chkBtn) chkBtn.checked = store.autoResume.clickBossResumeBtn !== false;
    if (txtScript) txtScript.value = store.autoResume.script || window.SY_DEFAULTS.autoResume.script;
    if (cntEl) {
      const pendingNum = (store.pendingResumeTargets || []).length;
      const collectedNum = (store.collectedResumeIds || []).length;
      cntEl.textContent = `待收 ${pendingNum}｜已收 ${collectedNum}`;
    }

    chkEnable?.addEventListener('change', () => {
      store.autoResume.enabled = chkEnable.checked;
      saveStore();
      appendLogLine(
        'INFO',
        'RESUME',
        chkEnable.checked ? '已开启候选人回复自动求简历（请在「沟通」页保持打开）' : '已关闭自动求简历'
      );
    });

    document.getElementById('sy-btn-save-resume-cfg')?.addEventListener('click', () => {
      store.autoResume.enabled = Boolean(chkEnable?.checked);
      store.autoResume.clickBossResumeBtn = Boolean(chkBtn?.checked);
      store.autoResume.script = (txtScript?.value || '').trim() || window.SY_DEFAULTS.autoResume.script;
      saveStore();
      appendLogLine('SUCCESS', 'RESUME', '已保存自动求简历话术与开关配置');
      alert('自动求简历配置已保存');
    });

    document.getElementById('sy-btn-go-chat')?.addEventListener('click', () => {
      const chatMenu =
        Array.from(document.querySelectorAll('a')).find((a) => (a.href || '').includes('/web/chat/index')) ||
        Array.from(document.querySelectorAll('a')).find((a) => /^(消息|沟通)/.test((a.innerText || '').replace(/\d+/g, '').trim()));
      if (chatMenu) chatMenu.click();
      else window.location.href = 'https://www.zhipin.com/web/chat/index';
    });

    document.getElementById('sy-btn-test-resume')?.addEventListener('click', () => {
      const out = document.getElementById('sy-test-resume-out');
      document.getElementById('sy-btn-stop-resume')?.classList.remove('sy-hidden');
      if (out) {
        out.classList.remove('sy-hidden');
        out.style.color = '#409eff';
        out.textContent = '准备从头到尾全量扫描「已获取简历」列表...';
      }
      window.postMessage({ source: 'SY_BOSS_PANEL', type: 'TEST_EXTRACT_RESUME' }, '*');
    });

    document.getElementById('sy-btn-stop-resume')?.addEventListener('click', () => {
      window.postMessage({ source: 'SY_BOSS_PANEL', type: 'STOP_EXTRACT_RESUME' }, '*');
    });
  }

  function matchAccountByPhone(rawPhone) {
    const p = String(rawPhone || '').replace(/\s+/g, '');
    if (!p) return null;
    // 完整手机号匹配
    let found = store.accounts.find((a) => a.phone === p);
    if (found) return found;
    // 脱敏手机号匹配（如 178****2062）
    const m = p.match(/^(\d{3})\*+(\d{4})$/);
    if (m) {
      found = store.accounts.find((a) => a.phone.startsWith(m[1]) && a.phone.endsWith(m[2]));
      if (found) return found;
    }
    // 仅尾号4位匹配
    const tail = p.match(/(\d{4})$/);
    if (tail) {
      const cands = store.accounts.filter((a) => a.phone.endsWith(tail[1]));
      if (cands.length === 1) return cands[0];
    }
    return null;
  }

  function updateDetectedTip(isBound) {
    const tipEl = document.getElementById('sy-detected-acc-tip');
    if (!tipEl) return;
    const acc = store.accounts.find((a) => a.id === store.activeAccountId);
    if (!detectedUser.name && !detectedUser.phone && !detectedUser.uid) {
      tipEl.style.color = '#e6a23c';
      tipEl.textContent = '未识别到当前 BOSS 登录信息，可手动选择上方账号或点击「重新识别」';
      return;
    }
    const who = [detectedUser.name, detectedUser.phone].filter(Boolean).join(' / ') || detectedUser.uid;
    if (isBound && acc) {
      tipEl.style.color = '#67c23a';
      tipEl.textContent = `已自动识别登录账号：${who} → ${acc.name} (${acc.phone})`;
    } else {
      tipEl.style.color = '#409eff';
      tipEl.textContent = `检测到当前登录：${who}（首次请核对一次下方账号，后续自动记住）`;
    }
  }

  async function detectCurrentBossAccount() {
    const tipEl = document.getElementById('sy-detected-acc-tip');
    if (tipEl) {
      tipEl.style.color = '#909399';
      tipEl.textContent = '正在自动识别当前登录账号...';
    }

    let uid = '';
    let name = '';
    let phone = '';

    // 1. 优先调用 BOSS 同源用户信息接口读取登录账号
    const endpoints = [
      '/wapi/zpuser/wap/getUserInfo.json',
      '/wapi/zpboss/h5/boss/userInfo.json',
      '/wapi/zpCommon/data/getUserInfo.json',
    ];
    for (const url of endpoints) {
      try {
        const res = await fetch(url, { credentials: 'include' });
        if (!res.ok) continue;
        const json = await res.json();
        const d = json?.zpData || json?.data || {};
        if (!uid) uid = String(d.userId || d.uid || d.encryptUserId || d.bossId || '');
        if (!name) name = String(d.name || d.trueName || d.nickName || d.showName || '');
        if (!phone) phone = String(d.mobile || d.phone || d.phoneNumber || d.account || '');
        if (phone || (uid && name)) break;
      } catch {
        // ignore and try next endpoint
      }
    }

    // 2. DOM 兜底读取右上角/侧边栏招聘者姓名
    if (!name) {
      const domSelectors = [
        '.user-nav .label-name',
        '.nav-figure .label-name',
        '.boss-info .name',
        '.user-info .name',
        '.header-user .name',
      ];
      for (const sel of domSelectors) {
        const txt = (document.querySelector(sel)?.textContent || '').trim();
        if (txt && txt.length <= 16) {
          name = txt;
          break;
        }
      }
    }

    detectedUser = { uid, name, phone, matched: false };

    // 3. 自动匹配到 3 个预设账号之一
    let matchedAcc = matchAccountByPhone(phone);
    if (!matchedAcc && store.accountBindings) {
      const boundId = store.accountBindings[uid] || store.accountBindings[name];
      if (boundId) {
        matchedAcc = store.accounts.find((a) => a.id === boundId) || null;
      }
    }

    if (matchedAcc) {
      detectedUser.matched = true;
      store.activeAccountId = matchedAcc.id;
      const accSelect = document.getElementById('sy-account-select');
      if (accSelect) accSelect.value = matchedAcc.id;
      saveStore();
      updateStatsUI();
      updateDetectedTip(true);
      appendLogLine('SUCCESS', 'ACCOUNT', `已自动识别当前登录账号：${name || phone} → ${matchedAcc.name} (${matchedAcc.phone})`);
    } else {
      updateDetectedTip(false);
      if (name || phone) {
        appendLogLine('INFO', 'ACCOUNT', `检测到当前登录招聘者「${name || phone}」，请核对上方对应账号（选一次后永久自动识别）`);
      }
    }
  }

  // 接收 recommend-worker 及 chat-auto-reply 发回的状态、日志与候选人结果
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (data && data.source === 'SY_BOSS_AUTORESUME' && data.type === 'BATCH_RESUME_PROGRESS') {
      const out = document.getElementById('sy-test-resume-out');
      if (out) {
        out.classList.remove('sy-hidden');
        out.style.color = '#409eff';
        out.textContent = data.payload.text;
      }
      return;
    }
    if (data && data.source === 'SY_BOSS_AUTORESUME' && data.type === 'BATCH_RESUME_RESULT') {
      document.getElementById('sy-btn-stop-resume')?.classList.add('sy-hidden');
      if (runtime.schedulerPhase === 'COLLECTING') {
        runtime.schedulerPhase = 'WAITING';
      }
      // 刷新面板上的待收/已收计数
      loadStore().then(() => {
        const cntEl = document.getElementById('sy-resume-count');
        if (cntEl) {
          cntEl.textContent = `待收 ${(store.pendingResumeTargets || []).length}｜已收 ${(store.collectedResumeIds || []).length}`;
        }
      });
      const r = data.payload;
      const out = document.getElementById('sy-test-resume-out');
      if (out) {
        out.classList.remove('sy-hidden');
        out.style.color = r.ok ? '#529b2e' : '#e6a23c';
        const itemsHtml = (r.items || [])
          .map(
            (it) =>
              `<div style="margin-top:3px">• <strong>${it.candidateName}</strong> ${
                it.ok
                  ? `<a href="${it.fileUrl}" target="_blank" style="color:#409eff">已拿到(${(it.fileSizeBytes / 1024).toFixed(0)}KB)</a>${
                      it.hrPushed === true
                        ? ' <span style="color:#67c23a;font-weight:600">[已入库人事系统]</span>'
                        : it.hrPushError
                        ? ` <span style="color:#f56c6c">[入库失败:${it.hrPushError}]</span>`
                        : ''
                    }`
                  : `<span style="color:#909399">${it.previewPdf || it.message}</span>`
              }</div>`
          )
          .join('');
        out.innerHTML = `
          <div style="font-weight:600;margin-bottom:4px">${r.summary}</div>
          ${itemsHtml}
        `;
      }
      return;
    }
    if (data && data.source === 'SY_BOSS_AUTORESUME' && data.type === 'SENT') {
      store.autoResumeCount = data.payload.total || (store.autoResumeCount || 0) + 1;
      const cntEl = document.getElementById('sy-resume-count');
      if (cntEl) cntEl.textContent = `已自动求简历 ${store.autoResumeCount} 人`;
      appendLogLine('SUCCESS', 'RESUME', `候选人「${data.payload.name}」已回复，已自动发送求简历消息`);
      return;
    }
    if (!data || data.source !== 'SY_BOSS_WORKER') return;

    if (data.type === 'CLAIM_GREET_LOCK') {
      const { reqId, lockKey, jobKey, altLockKeys } = data.payload || {};
      const acc = store.accounts.find((a) => a.id === store.activeAccountId) || store.accounts[0];
      const ownerMachine = store.hrSync?.clientId || `PC-${acc?.phone || 'unknown'}`;
      chrome.runtime.sendMessage(
        {
          type: 'HR_CLAIM_LOCK',
          hrConfig: store.hrSync,
          params: { lockKey, altLockKeys: altLockKeys || [], lockType: 'greet', jobKey, ownerMachine },
        },
        (resp) => {
          const result = resp?.ok ? resp.data : { acquired: false, offline: true, error: resp?.error || '总控通信异常' };
          if (result?.offline) runHrHeartbeatNow(false);
          sendToRecommendFrames('CLAIM_GREET_LOCK_RES', { reqId, result });
        }
      );
      return;
    }

    if (data.type === 'RELEASE_GREET_LOCK') {
      const { lockKey, altLockKeys, result } = data.payload || {};
      const acc = store.accounts.find((a) => a.id === store.activeAccountId) || store.accounts[0];
      const ownerMachine = store.hrSync?.clientId || `PC-${acc?.phone || 'unknown'}`;
      chrome.runtime.sendMessage({
        type: 'HR_RELEASE_LOCK',
        hrConfig: store.hrSync,
        params: { lockKey, altLockKeys: altLockKeys || [], ownerMachine, result: result || 'done' },
      });
      return;
    }

    if (data.type === 'LOG') {
      const { level, stage, message, time } = data.payload;
      appendLogLine(level, stage, message, time);
    } else if (data.type === 'STATE') {
      const wasRunning = runtime.running;
      runtime.running = Boolean(data.payload.running);
      runtime.paused = Boolean(data.payload.paused);
      updateButtonsUI();
      // 分批托管：本批打招呼一结束，自动切去「消息」页抓取新消息/待收简历，并在沟通页挂机等下一批
      if (wasRunning && !runtime.running && store.scheduleEnabled && runtime.schedulerPhase === 'GREETING') {
        runtime.schedulerPhase = 'COLLECTING';
        const intervalMs = (store.risk?.scheduleIntervalMin || 30) * 60 * 1000;
        runtime.nextBatchAt = Date.now() + intervalMs;
        updateScheduleStatusText('本批打招呼完成，正在自动切至「消息」页收取新简历并监听回复...');
        setTimeout(() => {
          window.postMessage({ source: 'SY_BOSS_PANEL', type: 'TEST_EXTRACT_RESUME' }, '*');
        }, 1500);
      }
      const alertBox = document.getElementById('sy-captcha-alert');
      if (data.payload.captchaAlert && alertBox) {
        alertBox.textContent = `${data.payload.captchaAlert}（人工处理后请点击「继续」）`;
        alertBox.classList.remove('sy-hidden');
      }
    } else if (data.type === 'CANDIDATE') {
      const rec = data.payload;
      runtime.scanned++;
      if (rec.matched) runtime.matched++;
      else runtime.rejected++;
      if (rec.greeted && rec.greetNote === '已确认打招呼') {
        runtime.greeted++;
        if (!store.greetedKeys.includes(rec.candidateKey)) {
          store.greetedKeys.push(rec.candidateKey);
        }
        // 自动打招呼后记入「待收简历追踪名单」，下回直接按 ID 核对是否发了简历
        if (!Array.isArray(store.pendingResumeTargets)) store.pendingResumeTargets = [];
        const extId = rec.externalCandidateId || rec.candidateKey;
        const alreadyCollected = (store.collectedResumeIds || []).includes(extId);
        const alreadyPending = store.pendingResumeTargets.some((t) => t.id === extId || t.name === rec.name);
        if (!alreadyCollected && !alreadyPending) {
          store.pendingResumeTargets.push({
            id: extId,
            geekId: rec.externalCandidateId || '',
            name: rec.name,
            jobId: rec.jobId,
            jobName: rec.jobName,
            greetedAt: Date.now(),
          });
          const cntEl = document.getElementById('sy-resume-count');
          if (cntEl) {
            cntEl.textContent = `待收 ${store.pendingResumeTargets.length}｜已收 ${(store.collectedResumeIds || []).length}`;
          }
        }
        const acc = store.accounts.find((a) => a.id === store.activeAccountId);
        if (acc) acc.todayGreetCount++;
      }
      // 按 candidateKey + jobId 严格去重：已存在则更新并置顶，绝不产生重复行
      const existIdx = store.records.findIndex(
        (r) => r.candidateKey === rec.candidateKey && (r.jobId === rec.jobId || r.jobName === rec.jobName)
      );
      if (existIdx >= 0) {
        const prev = store.records[existIdx];
        store.records.splice(existIdx, 1);
        store.records.unshift({
          ...prev,
          ...rec,
          greeted: Boolean(prev.greeted || rec.greeted),
          greetNote: rec.greetNote || prev.greetNote || '',
        });
      } else {
        store.records.unshift(rec);
      }
      if (store.records.length > 500) store.records = store.records.slice(0, 500);
      saveStore();
      updateStatsUI();
      // 阶段 A：若开启了 HR 自动同步，则幂等推送建档
      autoSyncCandidateToHr(store.records[0]);
    }
  });

  loadStore().then(buildUI);
})();
