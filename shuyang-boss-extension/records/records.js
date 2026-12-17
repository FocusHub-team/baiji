const STORAGE_KEY = 'sy_boss_sop_store_v1';

let fullStore = {};
let allRecords = [];
let filteredRecords = [];

function getInitialFilter() {
  const params = new URLSearchParams(window.location.search);
  return params.get('filter') || 'all';
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function loadRecords() {
  chrome.storage.local.get([STORAGE_KEY], (res) => {
    const store = res?.[STORAGE_KEY] || {};
    fullStore = store;
    allRecords = Array.isArray(store.records) ? store.records : [];

    // 填充岗位下拉选项
    const jobSel = document.getElementById('q-job');
    const curJob = jobSel.value;
    const jobNames = Array.from(new Set(allRecords.map((r) => r.jobName).filter(Boolean)));
    jobSel.innerHTML = '<option value="">全部岗位</option>';
    jobNames.forEach((name) => {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      jobSel.appendChild(opt);
    });
    jobSel.value = curJob;

    renderKpis();
    applyFilters();
  });
}

function renderKpis() {
  const total = allRecords.length;
  const matched = allRecords.filter((r) => r.matched).length;
  const greeted = allRecords.filter((r) => r.greeted).length;
  const rejected = total - matched;
  const rate = total > 0 ? Math.round((matched / total) * 100) : 0;

  document.getElementById('kpi-all').textContent = String(total);
  document.getElementById('kpi-matched').textContent = String(matched);
  document.getElementById('kpi-greeted').textContent = String(greeted);
  document.getElementById('kpi-rejected').textContent = String(rejected);
  document.getElementById('kpi-rate').textContent = `匹配率 ${rate}%`;
}

function applyFilters() {
  const kw = (document.getElementById('q-keyword').value || '').trim().toLowerCase();
  const job = document.getElementById('q-job').value;
  const status = document.getElementById('q-filter').value;

  document.querySelectorAll('.kpi-card').forEach((card) => {
    card.classList.toggle('active', card.getAttribute('data-filter') === status);
  });

  filteredRecords = allRecords.filter((r) => {
    if (job && r.jobName !== job) return false;
    if (status === 'matched' && !r.matched) return false;
    if (status === 'rejected' && r.matched) return false;
    if (status === 'greeted' && !r.greeted) return false;
    if (kw) {
      const hay = `${r.name || ''} ${r.recentCompany || ''} ${r.matchedRuleDesc || ''} ${r.rejectReason || ''} ${r.resumeText || ''}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });

  renderTable();
}

function renderTable() {
  const tbody = document.getElementById('table-body');
  const empty = document.getElementById('empty-state');
  document.getElementById('table-count').textContent = `当前筛选共 ${filteredRecords.length} 条记录（总计 ${allRecords.length} 条）`;

  if (!filteredRecords.length) {
    tbody.innerHTML = '';
    empty.classList.remove('hidden');
    return;
  }

  empty.classList.add('hidden');
  tbody.innerHTML = filteredRecords
    .map((r, idx) => {
      const profile = `${r.age ? `${r.age}岁` : '-'} / ${r.education || '-'} / ${
        r.experienceYears !== null && r.experienceYears !== undefined ? `${r.experienceYears}年` : '-'
      }`;
      const matchTag = r.matched
        ? '<span class="tag tag-success">匹配通过</span>'
        : '<span class="tag tag-danger">未匹配Pass</span>';
      const greetTag = r.greeted
        ? `<span class="tag tag-primary">${escapeHtml(r.greetNote || '已打招呼')}</span>`
        : '<span class="tag tag-info">未打招呼</span>';
      const baseHr = String(fullStore.hrSync?.baseUrl || 'http://192.168.110.75:3300').replace(/\/+$/, '');
      const hrTag =
        r.hrSyncStatus === 'SYNCED'
          ? r.hrDetailUrl
            ? `<a href="${escapeHtml(baseHr + r.hrDetailUrl)}" target="_blank" class="tag tag-success" style="text-decoration:none" title="点击查看 HR 候选人详情">已同步(${escapeHtml(r.hrAction || 'ok')})</a>`
            : `<span class="tag tag-success">已同步(${escapeHtml(r.hrAction || 'ok')})</span>`
          : r.hrSyncStatus === 'FAILED'
          ? `<span class="tag tag-danger" title="${escapeHtml(r.hrSyncError || '')}">同步失败</span>`
          : '<span class="tag tag-info">未同步</span>';
      const desc = r.matched ? r.matchedRuleDesc || '' : r.rejectReason || '';
      return `
        <tr>
          <td>${idx + 1}</td>
          <td><strong>${escapeHtml(r.name)}</strong></td>
          <td>${escapeHtml(r.jobName)}</td>
          <td>${escapeHtml(profile)}</td>
          <td>${escapeHtml(r.salary || '-')}</td>
          <td>${escapeHtml(r.recentCompany || '-')}</td>
          <td><span class="tag ${r.passedCount >= 4 ? 'tag-success' : 'tag-info'}">${r.passedCount} / 6</span></td>
          <td>${matchTag}</td>
          <td>${greetTag}</td>
          <td>${hrTag}</td>
          <td>${escapeHtml(desc)}</td>
          <td>${escapeHtml(r.time || '-')}</td>
          <td>
            <button class="link-btn btn-detail" data-idx="${idx}">详情</button>
            <button class="link-btn btn-sync-one" data-idx="${idx}" style="margin-left:8px;color:#67c23a">同步HR</button>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll('.btn-detail').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rec = filteredRecords[Number(btn.getAttribute('data-idx'))];
      if (rec) openDetailModal(rec);
    });
  });

  tbody.querySelectorAll('.btn-sync-one').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rec = filteredRecords[Number(btn.getAttribute('data-idx'))];
      if (rec) syncSingleRecordToHr(rec);
    });
  });
}

function syncSingleRecordToHr(rec, silent = false) {
  return new Promise((resolve) => {
    const h = fullStore.hrSync || { apiMode: 'session', baseUrl: 'http://192.168.110.75:3300' };
    if ((h.apiMode || 'session') === 'open_api' && !h.token) {
      if (!silent) alert('当前为开放 API 模式，请先在插件「HR同步」页填写 Bearer Token');
      return resolve({ ok: false, error: '未配置 HR Token' });
    }
    const jobs = fullStore.jobs || [];
    const job = jobs.find((j) => j.id === rec.jobId || j.jobName === rec.jobName);
    if (!job?.hrJobKey) {
      if (!silent) alert(`岗位「${rec.jobName}」尚未绑定 HR 系统的 job_key，请先在插件「HR同步」页完成映射`);
      return resolve({ ok: false, error: '未映射 job_key' });
    }
    const now = new Date();
    const month = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
    const payload = {
      external_source: 'boss_zhipin',
      external_candidate_id: String(rec.externalCandidateId || rec.candidateKey || rec.name),
      on_duplicate: 'upsert',
      job_key: job.hrJobKey,
      month,
      requisition_id: job.hrRequisitionId || '',
      source: 'BOSS直聘',
      followup_hr: h.followupHr || '',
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
        notes: `舒氧SOP插件推送：${rec.passedCount}/6（${rec.matchedRuleDesc || ''}）${rec.greeted ? '，已打招呼' : ''}`,
        boss_job_title: rec.bossJobTitle || job.bossJobTitle || job.jobName,
        greeted_at: rec.greetedAt || (rec.greeted ? new Date().toISOString() : null),
      },
      options: {
        run_rule_analysis: true,
        trigger_feishu_push: Boolean(h.triggerFeishuPush),
      },
    };
    chrome.runtime.sendMessage({ type: 'HR_INGEST_CANDIDATE', hrConfig: h, payload }, (resp) => {
      if (resp?.ok) {
        rec.hrSyncStatus = 'SYNCED';
        rec.hrAction = resp.data?.action || 'created';
        rec.hrCandidateId = resp.data?.candidate_id || '';
        rec.hrDetailUrl = resp.data?.detail_url || '';
        rec.hrSyncError = '';
      } else {
        rec.hrSyncStatus = 'FAILED';
        rec.hrSyncError = resp?.error || '同步失败';
      }
      chrome.storage.local.set({ [STORAGE_KEY]: fullStore }, () => {
        renderTable();
        if (!silent) {
          alert(resp?.ok ? `已同步「${rec.name}」至 HR 系统（${rec.hrAction}）` : `同步失败：${rec.hrSyncError}`);
        }
        resolve(resp || { ok: false });
      });
    });
  });
}

function openDetailModal(rec) {
  document.getElementById('modal-title').textContent = `${rec.name} - ${rec.jobName}（${rec.passedCount}/6要素）`;
  const factorsHtml = Array.isArray(rec.factors) && rec.factors.length
    ? `<table class="ruoyi-table">
        <thead><tr><th style="width:120px">评估要素</th><th style="width:76px">结果</th><th>明细说明</th></tr></thead>
        <tbody>
          ${rec.factors
            .map(
              (f) => `<tr>
                <td>${escapeHtml(f.label)}</td>
                <td><span class="tag ${f.passed ? 'tag-success' : 'tag-danger'}">${f.passed ? '通过' : '未过'}</span></td>
                <td>${escapeHtml(f.reason)}</td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>`
    : `<div style="color:#909399;margin-bottom:10px">（历史旧记录未保存逐项明细，新扫描记录将完整展示 6 要素明细）</div>`;

  const resumeHtml = rec.resumeText
    ? `<h4 style="margin:14px 0 6px;font-size:13px">简历卡片原文</h4><div class="resume-box">${escapeHtml(rec.resumeText)}</div>`
    : '';

  document.getElementById('modal-body').innerHTML = `
    <div style="margin-bottom:12px;display:flex;gap:14px;flex-wrap:wrap;font-size:13px">
      <span><strong>年龄：</strong>${rec.age ?? '-'}</span>
      <span><strong>学历：</strong>${escapeHtml(rec.education || '-')}</span>
      <span><strong>经验：</strong>${rec.experienceYears ?? '-'} 年</span>
      <span><strong>期望薪资：</strong>${escapeHtml(rec.salary || '-')}</span>
      <span><strong>结论：</strong>${rec.matched ? '匹配通过' : '未匹配Pass'}</span>
    </div>
    ${factorsHtml}
    ${resumeHtml}
  `;
  document.getElementById('detail-modal').classList.remove('hidden');
}

function exportCsv() {
  if (!filteredRecords.length) {
    alert('当前没有可导出的记录');
    return;
  }
  const headers = ['岗位', '姓名', '年龄', '学历', '经验(年)', '期望薪资', '最近公司', '命中要素', '初筛结论', '判定说明', '打招呼状态', '记录时间'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = filteredRecords.map((r) => [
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
  const csv = '\uFEFF' + [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `舒氧BOSS筛选明细_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// 绑定事件
document.getElementById('q-filter').value = getInitialFilter();

document.querySelectorAll('.kpi-card').forEach((card) => {
  card.addEventListener('click', () => {
    document.getElementById('q-filter').value = card.getAttribute('data-filter');
    applyFilters();
  });
});

document.getElementById('btn-search').addEventListener('click', applyFilters);
document.getElementById('q-keyword').addEventListener('keyup', (e) => {
  if (e.key === 'Enter') applyFilters();
});
document.getElementById('q-job').addEventListener('change', applyFilters);
document.getElementById('q-filter').addEventListener('change', applyFilters);

document.getElementById('btn-reset').addEventListener('click', () => {
  document.getElementById('q-keyword').value = '';
  document.getElementById('q-job').value = '';
  document.getElementById('q-filter').value = 'all';
  applyFilters();
});

document.getElementById('btn-refresh').addEventListener('click', loadRecords);
document.getElementById('btn-export').addEventListener('click', exportCsv);

document.getElementById('btn-sync-all-hr').addEventListener('click', async () => {
  const targets = filteredRecords.filter((r) => r.matched && r.hrSyncStatus !== 'SYNCED');
  if (!targets.length) {
    alert('当前筛选列表没有待同步的「匹配通过」候选人');
    return;
  }
  if ((fullStore.hrSync?.apiMode || 'session') === 'open_api' && !fullStore.hrSync?.token) {
    alert('当前为开放 API 模式，请先在插件「HR同步」页填写 Token 并完成岗位 job_key 映射');
    return;
  }
  if (!confirm(`确定将当前 ${targets.length} 位「匹配通过」的候选人批量同步至 HR 系统吗？`)) return;
  let okCount = 0;
  let failCount = 0;
  for (const rec of targets) {
    const res = await syncSingleRecordToHr(rec, true);
    if (res?.ok) okCount++;
    else failCount++;
  }
  alert(`批量同步完成：成功 ${okCount} 人，失败 ${failCount} 人（单条隔离，失败原因可悬浮查看）`);
});

document.getElementById('btn-clear').addEventListener('click', () => {
  if (!confirm('确定要清空所有历史候选人筛选记录吗？')) return;
  chrome.storage.local.get([STORAGE_KEY], (res) => {
    const store = res?.[STORAGE_KEY] || {};
    store.records = [];
    chrome.storage.local.set({ [STORAGE_KEY]: store }, loadRecords);
  });
});

document.getElementById('modal-close').addEventListener('click', () => {
  document.getElementById('detail-modal').classList.add('hidden');
});
document.getElementById('detail-modal').addEventListener('click', (e) => {
  if (e.target.id === 'detail-modal') {
    document.getElementById('detail-modal').classList.add('hidden');
  }
});

// 监听新扫描记录实时刷新
chrome.storage.onChanged.addListener((changes) => {
  if (changes[STORAGE_KEY]) {
    loadRecords();
  }
});

loadRecords();
