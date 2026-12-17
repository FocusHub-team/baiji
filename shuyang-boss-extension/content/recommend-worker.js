// 运行在 BOSS 直聘 recommendFrame（推荐牛人列表 iframe）中的自动化与卡片打标执行器
(function () {
  const isRecommendFrame =
    window.name === 'recommendFrame' ||
    window.location.href.includes('/web/frame/recommend') ||
    window.location.href.includes('recommend');

  if (!isRecommendFrame && window === window.top) {
    // 顶层页面由 panel.js 负责控制台，除非页面没有 iframe 直接渲染卡片
  }

  const state = {
    running: false,
    paused: false,
    stopped: false,
  };

  const riskRegex =
    /安全验证|请完成验证|请完成.*拼图|操作(?:太|过于)?频繁|访问(?:过于)?频繁|请求频繁|账号异常|登录(?:已)?失效|请重新登录|登录已过期|今日.*(?:上限|用完|用尽)|沟通权益不足|打招呼次数不足|沟通(?:数量|次数).*上限|暂时无法沟通|系统检测到异常/;
  const contactedRegex = /^(?:继续沟通|已沟通|已打招呼|打招呼成功)$/;

  const normalize = (s) => String(s || '').replace(/[\s_＿]+/g, '').toLowerCase();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const randInt = (lo, hi) => Math.floor(lo + Math.random() * (Math.max(lo, hi) - lo + 1));

  function postToPanel(type, payload) {
    try {
      window.top.postMessage({ source: 'SY_BOSS_WORKER', type, payload }, '*');
    } catch {
      // ignore
    }
  }

  function log(level, stage, message) {
    postToPanel('LOG', { level, stage, message, time: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
  }

  async function waitWhilePaused() {
    while (state.paused && !state.stopped) {
      await sleep(500);
    }
    return !state.stopped;
  }

  function detectRiskOrCaptcha() {
    const captchaEl = document.querySelector('iframe[src*="captcha"], iframe[src*="verify"], .geetest_panel');
    if (captchaEl && captchaEl.offsetParent !== null) {
      return '检测到人机验证/滑块弹窗，已自动暂停等待人工处理';
    }
    const bodyText = document.body?.innerText || '';
    if (riskRegex.test(bodyText)) {
      const m = bodyText.match(riskRegex);
      return `页面触发风控/限制提示（${m ? m[0] : '限制'}），已自动暂停`;
    }
    return null;
  }

  function getCardNodes() {
    const list = document.querySelectorAll('.card-list .candidate-card-wrap, li.card-item .candidate-card-wrap');
    if (list.length) return Array.from(list);
    return Array.from(document.querySelectorAll('.card-list li.card-item'));
  }

  function extractCardInfo(cardEl) {
    const root = cardEl.closest('li.card-item') || cardEl;
    const geekId =
      cardEl.getAttribute('data-geek-id') ||
      root.getAttribute('data-geek-id') ||
      cardEl.getAttribute('data-geekid') ||
      root.getAttribute('data-geekid') ||
      '';
    // 克隆剔除我们注入的角标，避免污染原文
    const clone = cardEl.cloneNode(true);
    clone.querySelectorAll('.sy-sop-badge-wrap').forEach((n) => n.remove());
    const text = (clone.innerText || '').trim();
    const lines = text
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const salaryMatch = text.match(/(\d+-\d+K|面议)/);
    const nameEl = cardEl.querySelector('.name, .geek-name, .candidate-name');
    const name = (nameEl?.innerText || lines[0] || '未知候选人').trim().slice(0, 18);

    // 性别提取：优先检查 BOSS 图标类，其次按先生/女士称呼推断
    let gender = 'unknown';
    if (cardEl.querySelector('.icon-gender-male, .iboss-icon_man, [class*="male"]:not([class*="female"])')) {
      gender = 'male';
    } else if (cardEl.querySelector('.icon-gender-female, .iboss-icon_women, [class*="female"]')) {
      gender = 'female';
    } else if (/先生$/.test(name)) {
      gender = 'male';
    } else if (/女士$|小姐$/.test(name)) {
      gender = 'female';
    }

    // 个人优势 / 简介提取
    const advEl = cardEl.querySelector('.geek-desc, .advantage, .desc');
    let bio = (advEl?.innerText || '').trim();
    if (!bio) {
      const mBio = text.match(/优势[\s:：]*([^\n]{10,400})/);
      bio = mBio ? mBio[1].trim() : '';
    }
    bio = bio.slice(0, 5000);

    // 期望职位提取
    const mExp = text.match(/(?:期望|最近关注)\s+[^\s]+\s+([^\s\n]+)/);
    const expectedRole = mExp ? mExp[1].trim().slice(0, 40) : '';

    // 优先提取简短公司名，避免把整段个人优势塞进公司列
    const workEl = cardEl.querySelector('.work-exps .content, .timeline-wrap .content, .exp-item');
    let recentCompany = (workEl?.innerText || '').split('\n')[0].trim();
    if (!recentCompany) {
      const shortCompLine = lines.find(
        (l) => l.length <= 28 && !l.startsWith('优势') && /公司|集团|有限|电商|科技|商贸|服饰|服装|工作室/.test(l)
      );
      recentCompany = shortCompLine || '-';
    }
    recentCompany = recentCompany.slice(0, 26);
    return {
      geekId,
      name,
      gender,
      bio,
      expectedRole,
      salary: salaryMatch ? salaryMatch[1] : '-',
      recentCompany,
      text,
    };
  }

  function renderCardBadge(cardEl, evalRes, greeted) {
    let wrap = cardEl.querySelector('.sy-sop-badge-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'sy-sop-badge-wrap';
      cardEl.insertBefore(wrap, cardEl.firstChild);
    }
    const cls = greeted ? 'greeted' : evalRes.matched ? 'matched' : 'rejected';
    wrap.className = `sy-sop-badge-wrap ${cls}`;
    const statusText = greeted ? '已打招呼' : evalRes.matched ? `匹配 · ${evalRes.matchedRuleDesc}` : 'Pass';
    const detailTip = evalRes.factors.map((f) => `${f.passed ? '✔' : '✘'} ${f.label}: ${f.reason}`).join('\n');
    wrap.title = detailTip;
    wrap.innerHTML = `<span class="sy-sop-badge-score">[舒氧SOP ${evalRes.passedCount}/6] ${statusText}</span>${
      !evalRes.matched && evalRes.rejectReason
        ? `<span class="sy-sop-badge-reason">${evalRes.rejectReason}</span>`
        : ''
    }`;
  }

  async function switchJobIfNeeded(jobRule) {
    const targetTitle = (jobRule.bossJobTitle || jobRule.jobName || '').trim();
    if (!targetTitle) return true;

    const labelEl = document.querySelector('.job-selecter-wrap .ui-dropmenu-label');
    if (!labelEl) {
      log('WARN', 'JOB', '当前页面未找到岗位下拉框，跳过切岗直接扫描当前列表');
      return true;
    }

    const curText = (labelEl.innerText || '').trim();
    if (normalize(curText) === normalize(targetTitle) || normalize(curText).includes(normalize(targetTitle))) {
      log('INFO', 'JOB', `当前已处于目标岗位「${curText}」`);
      return true;
    }

    log('INFO', 'JOB', `正在切换岗位至「${targetTitle}」...`);
    labelEl.click();
    await sleep(1000);

    const searchInput = document.querySelector('input.chat-job-search');
    if (searchInput && jobRule.bossJobSearch) {
      searchInput.value = jobRule.bossJobSearch;
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(800);
    }

    const items = Array.from(document.querySelectorAll('.job-selecter-options li.job-item'));
    const normTarget = normalize(targetTitle);
    let found = items.find((el) => normalize(el.innerText) === normTarget);
    if (!found) {
      found = items.find((el) => normalize(el.innerText).includes(normTarget));
    }
    if (!found && jobRule.bossJobSearch) {
      found = items.find((el) => normalize(el.innerText).includes(normalize(jobRule.bossJobSearch)));
    }

    if (!found) {
      // 关闭下拉框
      labelEl.click();
      log('WARN', 'JOB', `未在下拉列表中找到岗位「${targetTitle}」，请检查当前 BOSS 账号是否发布了该职位`);
      return false;
    }

    found.click();
    await sleep(2500);
    log('SUCCESS', 'JOB', `已切换岗位至「${(found.innerText || '').trim()}」`);
    return true;
  }

  /**
   * SOP 第一步：自动设置 BOSS 同城/城市与筛选面板（年龄、活跃度、学历、经验、跳槽频率）并点击确定刷新列表
   */
  async function applyBossFilters(jobRule) {
    // 1. 勾选同城条件
    const areaEntry = document.querySelector('.trade-entry-warp');
    if (areaEntry && areaEntry.offsetParent !== null) {
      log('INFO', 'FILTER', `正在设置城市/同城条件（${jobRule.city || '杭州'}）...`);
      areaEntry.click();
      await sleep(1000);
      const localInput = areaEntry.querySelector('.check-area-bottom-left input.checkbox-input');
      const localLabel = areaEntry.querySelector('.check-area-bottom-left label.checkbox');
      if (localInput && localLabel) {
        const wantLocal = jobRule.localOnly !== false;
        if (Boolean(localInput.checked) !== wantLocal) {
          localLabel.click();
          await sleep(600);
        }
      }
      const confirmAreaBtn = Array.from(areaEntry.querySelectorAll('button.confirm-btn, button')).find(
        (b) => (b.innerText || '').trim() === '确认' || (b.innerText || '').trim() === '确定'
      );
      if (confirmAreaBtn) {
        confirmAreaBtn.click();
        await sleep(1500);
      }
    }

    // 2. 打开筛选面板设置活跃度、学历、经验、跳槽频率、年龄
    const filterBtn = document.querySelector('.filter-label');
    if (!filterBtn || filterBtn.offsetParent === null) {
      log('WARN', 'FILTER', '未找到筛选面板入口，跳过面板筛选');
      return;
    }

    log('INFO', 'FILTER', '正在打开 BOSS 筛选面板并套用 SOP 条件...');
    filterBtn.click();
    await sleep(1200);

    const panel = document.querySelector('.filter-panel');
    if (!panel || panel.offsetParent === null) {
      log('WARN', 'FILTER', '筛选面板未展开，跳过面板筛选');
      return;
    }

    // 2a. 尝试设置年龄滑块（通过 Vue 组件公开 setValue 方法）
    try {
      const slider = panel.querySelector('.filter-item.age .vue-slider');
      if (slider) {
        const targetRange = [String(jobRule.minAge || 20), String(jobRule.maxAge || 35)];
        for (const node of [slider, slider.querySelector('.vue-slider-rail')]) {
          const comp = node && node.__vue__;
          if (comp && typeof comp.setValue === 'function') {
            comp.setValue(targetRange);
            await sleep(500);
            log('INFO', 'FILTER', `已设置年龄滑块：${targetRange[0]}-${targetRange[1]}岁`);
            break;
          }
        }
      }
    } catch {
      // 年龄滑块未暴露 Vue 实例时由 6 要素评估兜底
    }

    // 2b. 构建当前岗位需要勾选的筛选组
    const eduOrder = ['大专', '本科', '硕士', '博士'];
    const eduStartIdx = eduOrder.indexOf(jobRule.minEducation);
    const dynamicEdu = eduStartIdx >= 0 ? eduOrder.slice(eduStartIdx) : ['不限'];
    const defaultFilters = {
      活跃度: ['本周活跃'],
      学历要求: dynamicEdu,
      经验要求: ['1-3年', '3-5年'],
      ...(jobRule.minAvgTenureYears >= 1 ? { 跳槽频率: ['5年少于3份'] } : {}),
    };
    const filters = jobRule.bossFilters || defaultFilters;

    const groups = Array.from(panel.querySelectorAll('.filter-item'));
    const appliedDesc = [];

    for (const [groupName, desiredValues] of Object.entries(filters)) {
      if (!Array.isArray(desiredValues) || !desiredValues.length) continue;
      const group = groups.find((g) => {
        const title = (g.querySelector('.name')?.textContent || '').trim().split('[')[0].trim();
        return title === groupName;
      });
      if (!group) continue;

      const getActiveTexts = () =>
        Array.from(group.querySelectorAll('.option.active')).map((el) => (el.textContent || '').trim());
      const clickVal = async (val) => {
        const opt = Array.from(group.querySelectorAll('.option')).find((el) => (el.textContent || '').trim() === val);
        if (opt) {
          opt.click();
          await sleep(450);
        }
      };

      const currentActive = getActiveTexts();
      if (currentActive.some((v) => v !== '不限' && !desiredValues.includes(v))) {
        await clickVal('不限');
      }
      for (const val of desiredValues) {
        if (!getActiveTexts().includes(val)) {
          await clickVal(val);
        }
      }
      appliedDesc.push(`${groupName}:${desiredValues.join('/')}`);
    }

    // 2c. 点击「确定」刷新候选人列表
    const confirmBtn = Array.from(panel.querySelectorAll('.btns .btn:not(.default), .btns button')).find(
      (b) => (b.innerText || '').trim() === '确定'
    );
    if (confirmBtn) {
      confirmBtn.click();
      await sleep(2500);
      log('SUCCESS', 'FILTER', `筛选条件已生效并刷新列表（${appliedDesc.join('；')}）`);
    } else {
      filterBtn.click();
      await sleep(600);
    }
  }

  async function scrollToLoadMore(rounds) {
    const container =
      document.querySelector('.recommend-list-wrap') ||
      document.querySelector('.card-list')?.parentElement ||
      document.scrollingElement ||
      document.documentElement;

    for (let i = 0; i < rounds; i++) {
      if (!(await waitWhilePaused())) return;
      if (container) {
        container.scrollTop = container.scrollHeight;
      }
      window.scrollTo(0, document.body.scrollHeight);
      await sleep(randInt(1400, 2200));
    }
    // 滚回顶部准备逐张处理
    if (container) container.scrollTop = 0;
    window.scrollTo(0, 0);
    await sleep(600);
  }

  async function greetViaCardOrDialog(cardEl, riskConfig) {
    // 优先检查卡片内是否直接有「打招呼」按钮
    const directBtns = Array.from(cardEl.querySelectorAll('button')).filter(
      (b) => b.offsetParent !== null && /^(打招呼|立即沟通)$/.test((b.innerText || '').trim())
    );
    const alreadyContacted = Array.from(cardEl.querySelectorAll('button')).some(
      (b) => contactedRegex.test((b.innerText || '').replace(/\s+/g, ''))
    );
    if (alreadyContacted) {
      return { status: 'CONTACTED' };
    }

    if (directBtns.length === 1) {
      directBtns[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
      await sleep(randInt(600, 1200));
      directBtns[0].click();
      // 等待回执变为继续沟通/已打招呼
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        await sleep(300);
        const nowContacted = Array.from(cardEl.querySelectorAll('button')).some((b) =>
          contactedRegex.test((b.innerText || '').replace(/\s+/g, ''))
        );
        if (nowContacted) return { status: 'DONE' };
      }
      return { status: 'UNCERTAIN' };
    }

    // 否则点击卡片打开详情弹窗
    cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    await sleep(randInt(500, 1000));
    cardEl.click();
    await sleep(randInt(1500, 2500));

    const dialog = document.querySelector('.dialog-wrap.active .dialog-lib-resume');
    if (!dialog) {
      return { status: 'BLOCKED' };
    }

    // 拟人浏览滚动详情
    for (let r = 0; r < 3; r++) {
      dialog.scrollTop += randInt(120, 320);
      await sleep(randInt(800, 1500));
    }

    const btns = Array.from(dialog.querySelectorAll('.button-chat-wrap button, .resumeGreet button')).filter(
      (b) => b.offsetParent !== null
    );
    if (btns.some((b) => contactedRegex.test((b.innerText || '').replace(/\s+/g, '')))) {
      dialog.querySelector('.close-btn')?.click();
      await sleep(600);
      return { status: 'CONTACTED' };
    }

    const greetBtn = btns.find((b) => /^打招呼$/.test((b.innerText || '').trim()));
    if (!greetBtn) {
      dialog.querySelector('.close-btn')?.click();
      await sleep(600);
      return { status: 'BLOCKED' };
    }

    greetBtn.click();
    let confirmed = false;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      await sleep(300);
      const curBtns = Array.from(dialog.querySelectorAll('.button-chat-wrap button, .resumeGreet button'));
      if (curBtns.some((b) => contactedRegex.test((b.innerText || '').replace(/\s+/g, '')))) {
        confirmed = true;
        break;
      }
    }

    dialog.querySelector('.close-btn')?.click();
    await sleep(randInt(800, 1400));
    return { status: confirmed ? 'DONE' : 'UNCERTAIN' };
  }

  const pendingLockResolvers = new Map();

  function requestGreetLockFromPanel(lockKey, jobKey, altLockKeys = []) {
    return new Promise((resolve) => {
      const reqId = `lk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const timer = setTimeout(() => {
        pendingLockResolvers.delete(reqId);
        resolve({ acquired: false, offline: true, error: '等待总控防重锁超时' });
      }, 6500);
      pendingLockResolvers.set(reqId, (res) => {
        clearTimeout(timer);
        pendingLockResolvers.delete(reqId);
        resolve(res || { acquired: false, offline: true });
      });
      postToPanel('CLAIM_GREET_LOCK', { reqId, lockKey, jobKey, altLockKeys });
    });
  }

  async function runSopJobs(config) {
    if (state.running) return;
    state.running = true;
    state.paused = false;
    state.stopped = false;

    const { jobs, mode, maxScanPerJob, maxGreetPerJob, risk, account, greetedKeys } = config;
    const greetedSet = new Set(greetedKeys || []);
    let todayGreeted = account?.todayGreetCount || 0;
    const dailyLimit = account?.dailyLimit || 80;
    let totalBrowsed = 0;

    postToPanel('STATE', { running: true, paused: false });
    log('INFO', 'START', `开始执行 SOP（共 ${jobs.length} 个岗位，模式：${mode === 'AUTO_GREET' ? '一键自动打招呼' : '仅预览筛选打标'}）`);

    try {
      for (const job of jobs) {
        if (state.stopped) break;
        if (!(await waitWhilePaused())) break;

        // SOP 第一步：切岗 + 自动设置筛选面板条件并点确定刷新列表
        const switched = await switchJobIfNeeded(job);
        if (!switched) continue;
        await applyBossFilters(job);

        // 下拉加载更多候选人
        log('INFO', 'SCROLL', `「${job.jobName}」正在下滑加载更多推荐牛人（${risk.scrollRounds || 4} 轮）...`);
        await scrollToLoadMore(risk.scrollRounds || 4);

        const cards = getCardNodes();
        log('INFO', 'COLLECT', `「${job.jobName}」当前共加载 ${cards.length} 位候选人，开始逐个 6 要素评估`);

        let jobScanned = 0;
        let jobGreeted = 0;
        const seenInJob = new Set();

        for (const cardEl of cards) {
          if (state.stopped || jobScanned >= maxScanPerJob) break;
          if (!(await waitWhilePaused())) break;

          // 风控与验证码哨兵
          const riskMsg = detectRiskOrCaptcha();
          if (riskMsg && risk.pauseOnCaptcha) {
            state.paused = true;
            postToPanel('STATE', { running: true, paused: true, captchaAlert: riskMsg });
            log('WARN', 'CAPTCHA', riskMsg);
            if (!(await waitWhilePaused())) break;
          }

          const info = extractCardInfo(cardEl);
          if (!info.text) continue;

          const candidateKey = window.SY_EVALUATOR.hashCandidateKey(info.text, info.geekId);
          if (seenInJob.has(candidateKey)) continue;
          seenInJob.add(candidateKey);
          const evalRes = window.SY_EVALUATOR.evaluateCandidate(info.text, job);
          jobScanned++;

          const alreadyGreetedBefore = greetedSet.has(candidateKey);
          renderCardBadge(cardEl, evalRes, alreadyGreetedBefore);

          let greetedNow = false;
          let greetNote = alreadyGreetedBefore ? '历史已打招呼' : '';

          if (evalRes.matched) {
            log('SUCCESS', 'MATCH', `【${job.jobName}】${info.name} 匹配通过（${evalRes.passedCount}/6，${evalRes.matchedRuleDesc}）`);

            if (mode === 'AUTO_GREET' && !alreadyGreetedBefore && jobGreeted < maxGreetPerJob) {
              // 校验时段 9:00-20:00
              const hour = new Date().getHours();
              if (hour < risk.allowedStartHour || hour >= risk.allowedEndHour) {
                log('WARN', 'RISK', `当前 ${hour} 点不在允许时段 ${risk.allowedStartHour}:00-${risk.allowedEndHour}:00 内，停止打招呼`);
                state.stopped = true;
                break;
              }
              // 校验每日额度
              if (todayGreeted >= dailyLimit) {
                log('WARN', 'RISK', `今日打招呼已达上限（${todayGreeted}/${dailyLimit}），用完即停`);
                state.stopped = true;
                break;
              }

              // N 台电脑多机协作：打招呼前向总控抢占双键防重锁（geekId + 跨账号候选人指纹），避免不同 BOSS 账号重复打招呼同一人
              const hrSync = config.hrSync || {};
              const jobScope = job.hrJobKey || job.id;
              const greetLockKey = `greet:${jobScope}:id:${info.geekId || candidateKey}`;
              const normFp = (s) => String(s || '').replace(/\s+/g, '').trim();
              const fpPart = [
                normFp(info.name),
                evalRes.extracted.age || '',
                normFp(evalRes.extracted.education),
                normFp(info.recentCompany).slice(0, 6),
              ].join('|');
              const altLockKeys = normFp(info.name) ? [`greet:${jobScope}:fp:${fpPart}`] : [];
              let remoteLockClaimed = false;
              if (hrSync.enabled) {
                const lockRes = await requestGreetLockFromPanel(greetLockKey, jobScope, altLockKeys);
                if (lockRes.offline) {
                  if (!hrSync.allowOfflineGreeting) {
                    log('WARN', 'RISK', `无法连接总控人事系统（${lockRes.error || '网络断连'}），已暂停自动打招呼以防多机重复打招呼`);
                    state.paused = true;
                    postToPanel('STATE', {
                      running: true,
                      paused: true,
                      captchaAlert: `无法连接总控人事系统（${lockRes.error || '断连'}），已暂停打招呼防多机撞车`,
                    });
                    if (!(await waitWhilePaused())) break;
                    continue;
                  }
                } else if (!lockRes.acquired) {
                  greetedSet.add(candidateKey);
                  renderCardBadge(cardEl, evalRes, true);
                  greetNote = `他机已处理(${lockRes.ownerMachine || '其他电脑'})`;
                  log('INFO', 'LOCK', `「${info.name}」已被其他电脑打过招呼或正在处理，跳过防重`);
                  continue;
                } else {
                  remoteLockClaimed = !lockRes.unsupported;
                }
              }

              const res = await greetViaCardOrDialog(cardEl, risk);
              totalBrowsed++;
              if (res.status === 'DONE') {
                greetedNow = true;
                jobGreeted++;
                todayGreeted++;
                greetedSet.add(candidateKey);
                renderCardBadge(cardEl, evalRes, true);
                greetNote = '已确认打招呼';
                if (remoteLockClaimed) postToPanel('RELEASE_GREET_LOCK', { lockKey: greetLockKey, altLockKeys, result: 'done' });
                log('SUCCESS', 'GREET', `已向「${info.name}」确认打招呼（今日 ${todayGreeted}/${dailyLimit}）`);
              } else if (res.status === 'CONTACTED') {
                greetedSet.add(candidateKey);
                renderCardBadge(cardEl, evalRes, true);
                greetNote = '平台已沟通';
                if (remoteLockClaimed) postToPanel('RELEASE_GREET_LOCK', { lockKey: greetLockKey, altLockKeys, result: 'done' });
                log('INFO', 'GREET', `「${info.name}」平台已显示沟通过，跳过`);
              } else if (res.status === 'UNCERTAIN') {
                if (remoteLockClaimed) postToPanel('RELEASE_GREET_LOCK', { lockKey: greetLockKey, altLockKeys, result: 'abort' });
                log('WARN', 'RISK', `向「${info.name}」点击后未收到明确回执，已自动暂停请人工核对`);
                state.paused = true;
                postToPanel('STATE', { running: true, paused: true, captchaAlert: `向「${info.name}」打招呼未确认回执，请人工核对` });
                if (!(await waitWhilePaused())) break;
              } else if (remoteLockClaimed) {
                postToPanel('RELEASE_GREET_LOCK', { lockKey: greetLockKey, altLockKeys, result: 'abort' });
              }

              // 拟人随机等待 + 打招呼后冷却 + 批次休息
              let waitSec = randInt(risk.minDelaySec || 5, risk.maxDelaySec || 12);
              if (greetedNow) {
                waitSec += randInt(risk.afterGreetMinSec || 12, risk.afterGreetMaxSec || 25);
              }
              if (risk.batchSize > 0 && totalBrowsed % risk.batchSize === 0) {
                const rest = randInt(risk.batchRestMinSec || 45, risk.batchRestMaxSec || 90);
                waitSec += rest;
                log('INFO', 'PACING', `已处理 ${totalBrowsed} 位，触发批次休息 ${rest} 秒`);
              }
              log('INFO', 'PACING', `拟人随机冷却 ${waitSec} 秒...`);
              for (let s = 0; s < waitSec; s++) {
                if (state.stopped) break;
                if (!(await waitWhilePaused())) break;
                await sleep(1000);
              }
            }
          } else {
            log('INFO', 'PASS', `【${job.jobName}】${info.name} Pass（${evalRes.passedCount}/6：${evalRes.rejectReason}）`);
          }

          postToPanel('CANDIDATE', {
            candidateKey,
            externalCandidateId: info.geekId || candidateKey,
            jobId: job.id,
            jobName: job.jobName,
            bossJobTitle: job.bossJobTitle || job.jobName,
            city: job.city || '杭州',
            name: info.name,
            gender: info.gender || 'unknown',
            bio: info.bio || '',
            expectedRole: info.expectedRole || job.jobName,
            age: evalRes.extracted.age,
            education: evalRes.extracted.education,
            experienceYears: evalRes.extracted.experienceYears,
            salary: info.salary,
            recentCompany: info.recentCompany,
            passedCount: evalRes.passedCount,
            matched: evalRes.matched,
            matchedRuleDesc: evalRes.matchedRuleDesc,
            rejectReason: evalRes.rejectReason,
            factors: evalRes.factors,
            resumeText: info.text,
            greeted: greetedNow || alreadyGreetedBefore,
            greetedAt: greetedNow ? new Date().toISOString() : null,
            greetNote,
            time: new Date().toLocaleString('zh-CN'),
          });

          if (mode === 'PREVIEW') {
            await sleep(80);
          }
        }
      }

      log('SUCCESS', 'FINISH', state.stopped ? '任务已停止' : '本次 SOP 全部勾选岗位执行完毕');
    } catch (err) {
      log('ERROR', 'SYSTEM', `执行异常：${err?.message || String(err)}`);
    } finally {
      state.running = false;
      state.paused = false;
      postToPanel('STATE', { running: false, paused: false });
    }
  }

  // 监听来自顶层悬浮面板的控制消息
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.source !== 'SY_BOSS_PANEL') return;

    if (data.type === 'CLAIM_GREET_LOCK_RES' && data.payload?.reqId) {
      const fn = pendingLockResolvers.get(data.payload.reqId);
      if (fn) fn(data.payload.result);
      return;
    }

    // 仅在真正包含推荐牛人卡片或岗位选择器的 frame 内响应执行
    const hasRecommendDom =
      Boolean(document.querySelector('.job-selecter-wrap')) ||
      Boolean(document.querySelector('.card-list')) ||
      window.name === 'recommendFrame';
    if (!hasRecommendDom) return;

    if (data.type === 'PING') {
      postToPanel('PONG', { frameName: window.name || 'top', cardCount: getCardNodes().length });
    } else if (data.type === 'START_SOP') {
      runSopJobs(data.payload);
    } else if (data.type === 'PAUSE') {
      state.paused = true;
      postToPanel('STATE', { running: state.running, paused: true });
      log('WARN', 'CONTROL', '已人工暂停');
    } else if (data.type === 'RESUME') {
      state.paused = false;
      postToPanel('STATE', { running: state.running, paused: false });
      log('INFO', 'CONTROL', '已恢复继续执行');
    } else if (data.type === 'STOP') {
      state.stopped = true;
      state.paused = false;
      log('WARN', 'CONTROL', '正在停止任务...');
    }
  });
})();
