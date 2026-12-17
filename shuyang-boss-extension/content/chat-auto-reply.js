// 候选人回复后自动发送「要求发简历」消息（运行在 BOSS 直聘沟通页 /web/chat/index）
// 严格三重校验：1. 避开「新招呼」优先在「沟通中」巡检 2. 必须属于已配置的 SOP 岗位 3. 聊天第一条消息必须是我方先打招呼且最后一条是对方回复
(function () {
  if (window !== window.top) return;

  const STORAGE_KEY = 'sy_boss_sop_store_v1';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let busy = false;
  let batchStopRequested = false;
  let batchRunning = false;

  function loadStore() {
    return new Promise((resolve) => {
      chrome.storage.local.get([STORAGE_KEY], (res) => {
        resolve(res?.[STORAGE_KEY] || null);
      });
    });
  }

  function saveStore(store) {
    return new Promise((resolve) => {
      chrome.storage.local.set({ [STORAGE_KEY]: store }, resolve);
    });
  }

  function notifyPanel(type, payload) {
    window.postMessage({ source: 'SY_BOSS_AUTORESUME', type, payload }, '*');
  }

  function isOnChatPage() {
    return window.location.href.includes('/web/chat/index') || Boolean(document.querySelector('.chat-conversation, .user-list'));
  }

  function ensureInCommunicatingTab() {
    return clickTopChatTab('沟通中');
  }

  function matchesConfiguredSopJob(itemText, jobs) {
    if (!Array.isArray(jobs) || !jobs.length) return true;
    const text = String(itemText || '').toLowerCase();
    return jobs.some((j) => {
      const n1 = String(j.jobName || '').split('（')[0].trim().toLowerCase();
      const n2 = String(j.bossJobTitle || '').split(' ')[0].split('（')[0].trim().toLowerCase();
      const n3 = String(j.bossJobSearch || '').trim().toLowerCase();
      return (n1 && text.includes(n1)) || (n2 && text.includes(n2)) || (n3 && text.includes(n3));
    });
  }

  function getUnreadChatItems(jobs) {
    const items = Array.from(document.querySelectorAll('.user-list .geek-item, .user-list li, .friend-content'));
    return items.filter((el) => {
      if (!el.offsetParent) return false;
      const badge = el.querySelector('.badge-count, .unread-num, .notice-badge, [class*="badge"]');
      const count = badge ? Number((badge.textContent || '').trim()) : 0;
      const hasUnread = count > 0 || (badge && badge.offsetParent !== null && (badge.textContent || '').trim() !== '0');
      if (!hasUnread) return false;
      // 过滤非 SOP 岗位（例如媒介pr专员等）
      return matchesConfiguredSopJob(el.innerText || '', jobs);
    });
  }

  function getConversationKey(itemEl) {
    const id =
      itemEl.getAttribute('data-geek-id') ||
      itemEl.getAttribute('data-id') ||
      itemEl.closest('[data-geek-id]')?.getAttribute('data-geek-id') ||
      '';
    const name = (itemEl.querySelector('.geek-name, .name')?.textContent || itemEl.innerText || '')
      .split('\n')[0]
      .trim()
      .slice(0, 20);
    return {
      key: id ? `chat_id_${id}` : `chat_name_${name}`,
      name: name || '候选人',
    };
  }

  function isMyselfMsg(el) {
    const cls = `${el.className || ''} ${el.parentElement?.className || ''}`.toLowerCase();
    return cls.includes('myself') || cls.includes('self') || cls.includes('mine');
  }

  function isFriendMsg(el) {
    const cls = `${el.className || ''} ${el.parentElement?.className || ''}`.toLowerCase();
    return cls.includes('friend') || cls.includes('other') || cls.includes('geek');
  }

  /**
   * 检测右侧聊天区是否有「对方想发送附件简历给您，您是否同意」卡片；
   * 若存在且存在可用的「同意」按钮，则自动点击「同意」并等待附件简历送达
   */
  async function acceptPendingResumeCard() {
    const cards = Array.from(document.querySelectorAll('div, li, section')).filter((el) => {
      if (!el.offsetParent || el.closest('#sy-boss-panel')) return false;
      const rect = el.getBoundingClientRect();
      if (rect.left < 320 || rect.height > 260) return false;
      const t = (el.textContent || '').replace(/\s+/g, '');
      return t.includes('对方想发送附件简历') && t.includes('同意') && t.length < 120;
    });
    if (!cards.length) return false;

    // 取最内层包含卡片文案和「同意」按钮的容器
    const card = cards[cards.length - 1];
    const agreeBtn = Array.from(card.querySelectorAll('button, a, span, div')).find((b) => {
      if (!b.offsetParent) return false;
      const txt = (b.textContent || '').trim();
      const disabled = b.disabled || String(b.className || '').includes('disabled');
      return txt === '同意' && !disabled;
    });
    if (!agreeBtn) return false;

    agreeBtn.scrollIntoView({ behavior: 'instant', block: 'center' });
    agreeBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    agreeBtn.click();
    agreeBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    await sleep(2400);
    return true;
  }

  /**
   * 校验当前会话第一条消息是否由我方先主动发出（排除求职者主动先打招呼的）
   */
  function didWeInitiateGreeting() {
    const allMsgs = Array.from(
      document.querySelectorAll('.chat-message .message-item, .im-list .item-friend, .im-list .item-myself, .message-list li')
    ).filter((m) => m.offsetParent !== null && (isMyselfMsg(m) || isFriendMsg(m)));
    if (!allMsgs.length) return false;
    return isMyselfMsg(allMsgs[0]);
  }

  /**
   * 核心校验：
   * 1. 第一条对话消息必须是我方先发出的（排除别人主动来打招呼的）
   * 2. 最后一条对话消息必须是候选人回复的（防连发）
   * 3. 聊天记录中尚未发过简历或求简历
   */
  function verifyWeInitiatedAndCandidateReplied() {
    const allMsgs = Array.from(
      document.querySelectorAll('.chat-message .message-item, .im-list .item-friend, .im-list .item-myself, .message-list li')
    ).filter((m) => m.offsetParent !== null && (isMyselfMsg(m) || isFriendMsg(m)));

    if (allMsgs.length < 2) {
      return { ok: false, reason: '对话不足两条（尚未形成我方打招呼+对方回复）' };
    }

    const first = allMsgs[0];
    const last = allMsgs[allMsgs.length - 1];

    // 必须是我方先打招呼（第一条必须是我方消息）
    if (!isMyselfMsg(first)) {
      return { ok: false, reason: '首条消息为对方主动打招呼，非我方筛选候选人，跳过' };
    }

    // 最后一条必须是候选人发的（确认对方已回复，且遵守禁连发）
    if (isMyselfMsg(last) || !isFriendMsg(last)) {
      return { ok: false, reason: '最后一条为我方消息，防连发跳过' };
    }

    // 检查是否已发送过附件简历或已要过简历
    const allText = allMsgs.map((m) => m.innerText || '').join('\n');
    const hasResumeAttachment = /附件简历|发送了简历|\.pdf|\.docx?/.test(allText);
    if (hasResumeAttachment || /方便发一份.*简历|发一下.*简历|求简历/.test(allText)) {
      return { ok: false, hasResumeAttachment, allText, reason: '聊天记录中已有简历或已发过求简历' };
    }

    return { ok: true, hasResumeAttachment: false, allText };
  }

  async function sendResumeRequestMessage(scriptText, clickBossBtn) {
    if (clickBossBtn) {
      const reqBtn = Array.from(document.querySelectorAll('.chat-op span, .chat-op button, .operate-btn, a, button')).find(
        (el) => el.offsetParent !== null && /^(求简历|索要简历)$/.test((el.textContent || '').trim())
      );
      if (reqBtn) {
        reqBtn.click();
        await sleep(800);
        const confirmBtn = Array.from(document.querySelectorAll('.dialog-container button, .boss-dialog button')).find(
          (b) => b.offsetParent !== null && /^(确定|发送)$/.test((b.textContent || '').trim())
        );
        if (confirmBtn) {
          confirmBtn.click();
          await sleep(600);
        }
      }
    }

    const editor =
      document.querySelector('#boss-chat-editor-input') ||
      document.querySelector('.chat-input [contenteditable="true"]') ||
      document.querySelector('.chat-editor [contenteditable="true"]') ||
      document.querySelector('textarea.chat-input');

    if (!editor) return false;

    editor.focus();
    if (editor.tagName === 'TEXTAREA' || editor.tagName === 'INPUT') {
      editor.value = scriptText;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      editor.innerText = scriptText;
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: scriptText }));
    }
    await sleep(500);

    const sendBtn = Array.from(document.querySelectorAll('.btn-send, .send-btn, button')).find(
      (b) => b.offsetParent !== null && /^发送$/.test((b.textContent || '').trim())
    );
    if (sendBtn && !sendBtn.disabled) {
      sendBtn.click();
      await sleep(800);
      return true;
    }
    return false;
  }

  async function tickCheckReplies() {
    if (busy || !isOnChatPage()) return;
    const store = await loadStore();
    if (!store?.autoResume?.enabled) return;

    const hour = new Date().getHours();
    const startH = store.risk?.allowedStartHour ?? 9;
    const endH = store.risk?.allowedEndHour ?? 20;
    if (hour < startH || hour >= endH) return;

    // 优先切到「沟通中」，避开「新招呼」
    if (ensureInCommunicatingTab()) {
      await sleep(1200);
    }

    const unreadItems = getUnreadChatItems(store.jobs || []);
    if (!unreadItems.length) return;

    busy = true;
    try {
      const requestedKeys = new Set(store.resumeRequestedKeys || []);
      for (const itemEl of unreadItems) {
        const latestStore = await loadStore();
        if (!latestStore?.autoResume?.enabled) break;

        const { key, name } = getConversationKey(itemEl);
        if (requestedKeys.has(key)) continue;

        itemEl.click();
        await sleep(1600);

        // 若是我方先主动打过招呼的候选人发来「对方想发送附件简历给您，您是否同意」，自动点同意并立即抓取简历
        if (didWeInitiateGreeting()) {
          const accepted = await acceptPendingResumeCard();
          if (accepted) {
            const rep = await extractCurrentChatAttachmentResume(name);
            if (rep.ok) {
              await markResumeCollected(latestStore, key, rep.geekId || '', name);
            }
            if (rep.ok && latestStore.hrSync?.enabled && latestStore.hrSync?.token) {
              const matchedRec = (latestStore.records || []).find((r) => r.name === name);
              const matchedJob = (latestStore.jobs || []).find((j) => j.id === matchedRec?.jobId);
              chrome.runtime.sendMessage({
                type: 'HR_UPLOAD_MATERIAL',
                hrConfig: latestStore.hrSync,
                params: {
                  externalCandidateId: rep.geekId || matchedRec?.externalCandidateId || key.replace(/^chat_id_/, ''),
                  jobKey: matchedJob?.hrJobKey || '',
                  materialKind: 'resume',
                  fileUrl: rep.fileUrl,
                  filename: rep.filename || `${name}_简历.pdf`,
                },
              });
            }
            requestedKeys.add(key);
            latestStore.resumeRequestedKeys = Array.from(requestedKeys).slice(-1000);
            await saveStore(latestStore);
            notifyPanel('SENT', { name: `${name}（已自动同意接收简历）`, total: latestStore.autoResumeCount || 0 });
            continue;
          }
        }

        const check = verifyWeInitiatedAndCandidateReplied();
        // 阶段 B：如果候选人已发来附件简历且开启了 HR 自动补传，则增量同步到 HR 系统
        if (check.hasResumeAttachment && latestStore.hrSync?.enabled && latestStore.hrSync?.autoSyncResumeFile && latestStore.hrSync?.token) {
          const uploadedSet = new Set(latestStore.hrUploadedMaterialKeys || []);
          if (!uploadedSet.has(key)) {
            const matchedRec = (latestStore.records || []).find((r) => r.name === name);
            const matchedJob = (latestStore.jobs || []).find((j) => j.id === matchedRec?.jobId);
            const extId = matchedRec?.externalCandidateId || key.replace(/^chat_id_/, '');
            const resumeLink = document.querySelector('a[href*="resume"], a[href*=".pdf"], a[download]');
            const fileUrl = resumeLink?.href || '';
            const filename = `${name}_简历.pdf`;
            chrome.runtime.sendMessage(
              {
                type: 'HR_UPLOAD_MATERIAL',
                hrConfig: latestStore.hrSync,
                params: {
                  externalCandidateId: extId,
                  jobKey: matchedJob?.hrJobKey || '',
                  materialKind: 'resume',
                  materialText: (check.allText || '').slice(0, 15000),
                  fileUrl,
                  filename,
                },
              },
              async (resp) => {
                if (resp?.ok) {
                  uploadedSet.add(key);
                  latestStore.hrUploadedMaterialKeys = Array.from(uploadedSet).slice(-1000);
                  await saveStore(latestStore);
                  notifyPanel('HR_MATERIAL_SYNCED', { name });
                }
              }
            );
          }
        }

        if (!check.ok) {
          // 若是对面主动打招呼的，直接加入跳过集合避免反复点开
          if (check.reason.includes('首条消息') || check.reason.includes('已有简历')) {
            requestedKeys.add(key);
            latestStore.resumeRequestedKeys = Array.from(requestedKeys).slice(-1000);
            await saveStore(latestStore);
          }
          continue;
        }

        const script = (latestStore.autoResume.script || '').trim() || '方便发一份您的简历过来吗？';

        const sent = await sendResumeRequestMessage(script, Boolean(latestStore.autoResume.clickBossResumeBtn));
        if (sent) {
          requestedKeys.add(key);
          latestStore.resumeRequestedKeys = Array.from(requestedKeys).slice(-1000);
          latestStore.autoResumeCount = (latestStore.autoResumeCount || 0) + 1;
          await saveStore(latestStore);
          notifyPanel('SENT', { name, total: latestStore.autoResumeCount });
          await sleep(3000 + Math.floor(Math.random() * 3000));
        }
      }
    } finally {
      busy = false;
    }
  }

  function clickTopChatTab(tabTitle) {
    // 不依赖易变的 CSS 类名：扫描页面顶部（y < 180px）所有可见元素，找精确等于 tabTitle 的最内层节点点击
    const candidates = Array.from(document.querySelectorAll('span, div, li, a, button')).filter((el) => {
      if (!el.offsetParent) return false;
      const rect = el.getBoundingClientRect();
      if (rect.top < 20 || rect.top > 180 || rect.width < 20 || rect.height < 14 || rect.height > 60) return false;
      const txt = (el.textContent || '').replace(/\(\d+\)/g, '').trim();
      if (txt !== tabTitle) return false;
      // 跳过我们自己的插件面板
      if (el.closest('#sy-boss-panel')) return false;
      return true;
    });
    if (!candidates.length) return false;
    // 取最内层 DOM 元素
    const target = candidates[candidates.length - 1];
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    target.click();
    target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    return true;
  }

  function closePreviewDialogIfAny() {
    const closeBtns = document.querySelectorAll(
      '.boss-dialog .icon-close, .boss-dialog .close-btn, .boss-dialog .close, .attachment-resume-dialog .close-btn, .resume-preview-dialog .close-btn, .dialog-wrap.active .close-btn, [class*="attachment"] [class*="close"], .dialog-container .close'
    );
    closeBtns.forEach((b) => {
      if (b.offsetParent !== null && !b.closest('#sy-boss-panel')) b.click();
    });
  }

  /**
   * 从 BOSS 的 pdf-viewer-b 预览 URL 中解码出真实的同源 PDF 文件流地址（/wflow/zpgeek/download/preview4boss/...）
   */
  function expandPdfViewerUrls(urls) {
    const expanded = [];
    for (const u of urls) {
      try {
        if (u.includes('pdf-viewer') || u.includes('url=%2F')) {
          const parsed = new URL(u);
          const inner = parsed.searchParams.get('url');
          if (inner) {
            const realPdfUrl = new URL(inner, window.location.origin).href;
            expanded.push(realPdfUrl);
          }
        }
      } catch {
        // ignore
      }
      expanded.push(u);
    }
    return Array.from(new Set(expanded));
  }

  /**
   * 实测提取当前已打开聊天窗口中求职者发送的附件简历（PDF / DOCX / 图片）
   */
  async function extractCurrentChatAttachmentResume(fallbackName = '', previewPdf = '') {
    const perfBefore = performance.getEntriesByType('resource').length;
    const report = {
      ok: false,
      candidateName: fallbackName,
      fileUrl: '',
      contentType: '',
      fileSizeBytes: 0,
      filename: '',
      foundCardText: '',
      dialogSelectors: [],
      detectedUrls: [],
      message: '',
    };

    const nameEl = document.querySelector('.chat-conversation .base-info .name, .conversation-hd .name, .geek-info .name, .top-info .name');
    report.candidateName = (nameEl?.textContent || fallbackName || '').trim().slice(0, 20) || '当前候选人';

    const directLinks = Array.from(document.querySelectorAll('a[href], iframe[src], embed[src]'))
      .map((el) => el.href || el.src || '')
      .filter((u) => /resume|attachment|download|\.pdf|\.docx?/i.test(u) && !u.startsWith('javascript:'));

    // 不依赖易变类名：扫描右侧聊天区（rect.left > 320 且不在插件面板内）所有可见节点
    const rightPaneEls = Array.from(document.querySelectorAll('a, button, span, div, p')).filter((el) => {
      if (!el.offsetParent || el.closest('#sy-boss-panel')) return false;
      const rect = el.getBoundingClientRect();
      if (rect.left < 320 || rect.width < 16 || rect.height < 14 || rect.height > 260) return false;
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!t || t.length > 160) return false;
      if (previewPdf && t.includes(previewPdf)) return true;
      return /附件简历|点击预览|查看附件|下载简历|\.pdf|\.docx?/i.test(t);
    });

    if (rightPaneEls.length) {
      // 优先选择最内层包含「点击预览 / 附件简历 / .pdf」的元素
      const prioritized = rightPaneEls.filter((el) => el.children.length <= 3);
      const pool = prioritized.length ? prioritized : rightPaneEls;
      const targetEl =
        [...pool].reverse().find((el) => /点击预览|查看附件|下载简历|附件简历/i.test(el.textContent || '')) ||
        pool[pool.length - 1];

      report.foundCardText = (targetEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
      targetEl.scrollIntoView({ behavior: 'instant', block: 'center' });
      targetEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      targetEl.click();
      targetEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      await sleep(2600);
    }

    const previewSelectors = [
      '.attachment-resume-dialog',
      '.resume-preview-dialog',
      '.boss-dialog',
      '.dialog-wrap.active',
      '[class*="resume-preview"]',
      '[class*="attachment"]',
      'iframe',
    ];
    for (const sel of previewSelectors) {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null && !el.closest('#sy-boss-panel')) {
        report.dialogSelectors.push(sel + (el.tagName === 'IFRAME' ? `(${(el.src || '').slice(0, 80)})` : ''));
      }
    }

    const afterLinks = Array.from(document.querySelectorAll('a[href], iframe[src], embed[src], object[data]'))
      .map((el) => el.href || el.src || el.data || '')
      .filter((u) => u && !u.startsWith('javascript:') && !u.startsWith('about:') && /resume|attachment|download|preview|oss|cos|pdf|doc|file/i.test(u));

    // 记录点击预览后新产生的所有 BOSS/文件资源请求（方便直接命中或诊断）
    const newPerfUrls = performance
      .getEntriesByType('resource')
      .slice(perfBefore)
      .map((e) => e.name)
      .filter((u) => !/\.(js|css|svg|woff2?|ico)(\?|$)/i.test(u) && !/avatar|headimg|log|track|beacon/i.test(u));

    const candidateUrls = expandPdfViewerUrls([...afterLinks, ...directLinks, ...newPerfUrls]);
    report.detectedUrls = candidateUrls.slice(0, 15);

    for (const u of candidateUrls) {
      try {
        const res = await fetch(u, { credentials: 'include' });
        if (!res.ok) continue;
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (
          ct.includes('pdf') ||
          ct.includes('msword') ||
          ct.includes('officedocument') ||
          ct.includes('octet-stream') ||
          ct.includes('image/') ||
          u.includes('/download/preview4boss/')
        ) {
          const blob = await res.blob();
          if (blob.size > 4096) {
            report.ok = true;
            report.fileUrl = u;
            report.contentType = ct || 'application/pdf';
            report.fileSizeBytes = blob.size;
            try {
              const uObj = new URL(u);
              report.geekId = uObj.searchParams.get('geekId') || '';
            } catch {
              // ignore
            }
            const ext = ct.includes('word') || ct.includes('officedocument') ? 'docx' : ct.includes('image/') ? 'png' : 'pdf';
            report.filename = previewPdf || `${report.candidateName}_简历.${ext}`;
            report.message = `成功抓取到真实附件简历！大小 ${(blob.size / 1024).toFixed(1)} KB`;
            break;
          }
        } else if (ct.includes('application/json') && /resume|attachment|preview|download/i.test(u)) {
          const json = await res.json().catch(() => null);
          const jsonStr = JSON.stringify(json || {});
          const urlMatch = jsonStr.match(/https?:\/\/[^"'\s\\]+?(?:\.pdf|\.docx?|resume|attachment|download)[^"'\s\\]*/i);
          if (urlMatch) {
            const realUrl = urlMatch[0].replace(/\\u0026/g, '&');
            const fRes = await fetch(realUrl, { credentials: 'include' }).catch(() => null);
            if (fRes && fRes.ok) {
              const fBlob = await fRes.blob();
              if (fBlob.size > 4096) {
                report.ok = true;
                report.fileUrl = realUrl;
                report.contentType = fRes.headers.get('content-type') || 'application/pdf';
                report.fileSizeBytes = fBlob.size;
                report.filename = `${report.candidateName}_简历.pdf`;
                report.message = `通过接口成功抓取附件简历！大小 ${(fBlob.size / 1024).toFixed(1)} KB`;
                break;
              }
            }
          }
        }
      } catch {
        // ignore
      }
    }

    closePreviewDialogIfAny();
    await sleep(400);

    if (!report.ok) {
      report.message = report.foundCardText
        ? `找到卡片「${report.foundCardText}」，探测到 ${report.detectedUrls.length} 个资源但未直出 PDF 流`
        : '该会话聊天区未找到附件简历卡片';
    }
    return report;
  }

  async function ensureOnChatPageAndWait() {
    if (isOnChatPage()) return true;
    notifyPanel('BATCH_RESUME_PROGRESS', { text: '正在自动切换至「消息/沟通」页面...' });
    // BOSS 左侧菜单叫「消息」或「沟通」，指向 /web/chat/index
    const navLinks = Array.from(document.querySelectorAll('a, .menu-item, li')).filter((el) => el.offsetParent !== null);
    const chatLink =
      navLinks.find((el) => el.tagName === 'A' && (el.href || '').includes('/web/chat/index')) ||
      navLinks.find((el) => /^(消息|沟通)/.test((el.textContent || '').replace(/\d+/g, '').trim()));

    sessionStorage.setItem('sy_pending_batch_resume', '1');
    if (chatLink) {
      chatLink.click();
    } else {
      window.location.href = 'https://www.zhipin.com/web/chat/index';
      return false;
    }
    // 等待 SPA 路由切换完成（最多 6 秒）
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      await sleep(400);
      if (isOnChatPage()) {
        sessionStorage.removeItem('sy_pending_batch_resume');
        await sleep(1000);
        return true;
      }
    }
    return isOnChatPage();
  }

  function getChatListScrollContainer() {
    const listItem = document.querySelector('.user-list .geek-item, .user-list li, .friend-content');
    let node = listItem?.parentElement;
    while (node && node !== document.body) {
      const style = window.getComputedStyle(node);
      if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 20) {
        return node;
      }
      node = node.parentElement;
    }
    return document.querySelector('.user-list, .chat-user-list, .friend-list');
  }

  function hasUnreadBadge(el) {
    const badge = el.querySelector('.badge-count, .unread-num, .notice-badge, [class*="badge"]');
    if (!badge || !badge.offsetParent) return false;
    const txt = (badge.textContent || '').trim();
    return txt !== '' && txt !== '0';
  }

  function isAlreadyCollected(collectedSet, chatKey, geekId, name) {
    if (geekId && collectedSet.has(geekId)) return true;
    if (chatKey && collectedSet.has(chatKey)) return true;
    if (name && collectedSet.has(`name:${name}`)) return true;
    return false;
  }

  function isInPendingTargets(pendingList, chatKey, geekId, name) {
    if (!Array.isArray(pendingList) || !pendingList.length) return false;
    const rawChatId = chatKey.replace(/^chat_id_/, '');
    return pendingList.some(
      (t) => (geekId && (t.id === geekId || t.geekId === geekId)) || (rawChatId && t.id === rawChatId) || (name && t.name === name)
    );
  }

  async function markResumeCollected(store, chatKey, geekId, name) {
    if (!Array.isArray(store.collectedResumeIds)) store.collectedResumeIds = [];
    const set = new Set(store.collectedResumeIds);
    if (geekId) set.add(geekId);
    if (chatKey) set.add(chatKey);
    if (name) set.add(`name:${name}`);
    store.collectedResumeIds = Array.from(set).slice(-2000);

    // 收到简历后立即从「待收简历名单」移除，下次不再找这个 ID
    if (Array.isArray(store.pendingResumeTargets)) {
      const rawChatId = chatKey.replace(/^chat_id_/, '');
      store.pendingResumeTargets = store.pendingResumeTargets.filter(
        (t) => !(geekId && (t.id === geekId || t.geekId === geekId)) && !(rawChatId && t.id === rawChatId) && !(name && t.name === name)
      );
    }
    await saveStore(store);
  }

  /**
   * 精准抓取简历（只看有未读新消息的 + 自动打招呼后待收名单里的 ID；已收过简历的 ID 直接免重跳过不点开）
   */
  async function batchScanAcquiredResumes() {
    if (batchRunning) return;
    const ready = await ensureOnChatPageAndWait();
    if (!ready) return;

    batchRunning = true;
    batchStopRequested = false;

    try {
      const store = (await loadStore()) || {};
      const collectedSet = new Set(store.collectedResumeIds || []);
      const pendingTargets = Array.isArray(store.pendingResumeTargets) ? store.pendingResumeTargets : [];
      notifyPanel('BATCH_RESUME_PROGRESS', {
        text: `准备检查新消息与待收名单（待收 ${pendingTargets.length} 人，已收免重 ${collectedSet.size} 条）...`,
        running: true,
      });

      // 优先切到「已获取简历」检查有新消息或待收名单；若列表有红点直接看
      clickTopChatTab('已获取简历');
      await sleep(2000);

      const scrollBox = getChatListScrollContainer();
      if (scrollBox) {
        scrollBox.scrollTop = 0;
        await sleep(600);
      }

      const sopJobs = store.jobs || [];
      const processedKeys = new Set();
      const results = [];
      let successCount = 0;
      let skippedCollected = 0;
      let skippedNoUpdate = 0;
      let skippedNotInitiated = 0;
      let emptyScrollStreak = 0;

      while (!batchStopRequested && emptyScrollStreak < 2) {
        const visibleItems = Array.from(
          document.querySelectorAll('.user-list .geek-item, .user-list li, .friend-content')
        ).filter((el) => el.offsetParent !== null && (el.innerText || '').trim().length > 2);

        let foundNewInPass = false;

        for (const itemEl of visibleItems) {
          if (batchStopRequested) break;
          const rawText = itemEl.innerText || '';
          const { key, name } = getConversationKey(itemEl);
          const itemGeekId = itemEl.getAttribute('data-geek-id') || itemEl.closest('[data-geek-id]')?.getAttribute('data-geek-id') || '';
          if (processedKeys.has(key)) continue;
          processedKeys.add(key);
          foundNewInPass = true;

          // 1. 永久免重：已经收到过简历的 ID 连对话框都不点开，直接跳过
          if (isAlreadyCollected(collectedSet, key, itemGeekId, name)) {
            skippedCollected++;
            continue;
          }

          // 2. 只看「有未读新消息红点」或「在我们自动打招呼待收名单里」的会话，不浪费时间翻老对话
          const unread = hasUnreadBadge(itemEl);
          const inPending = isInPendingTargets(store.pendingResumeTargets || [], key, itemGeekId, name);
          if (!unread && !inPending) {
            skippedNoUpdate++;
            continue;
          }

          if (!inPending && !/\.pdf|\.docx?/i.test(rawText) && !matchesConfiguredSopJob(rawText, sopJobs)) {
            continue;
          }

          const previewPdf = ((rawText.match(/[^\s\n]+\.(?:pdf|docx?)/i) || [''])[0]);
          notifyPanel('BATCH_RESUME_PROGRESS', {
            text: `正在核对${inPending ? '[待收ID]' : '[新消息]'} ${name}${previewPdf ? `（${previewPdf}）` : ''}（已拿到 ${successCount} 份，免重跳过 ${skippedCollected}）...`,
            running: true,
          });

          itemEl.scrollIntoView({ behavior: 'instant', block: 'center' });
          itemEl.click();
          await sleep(1500);

          // 3. 严格校验：只获取我方先主动打过招呼的候选人简历
          if (!inPending && !didWeInitiateGreeting()) {
            skippedNotInitiated++;
            await sleep(250);
            continue;
          }

          // 4. 如果有「对方想发送附件简历给您，您是否同意」，先自动点「同意」再抓取 PDF
          await acceptPendingResumeCard();

          const realName =
            (!isInvalidCandidateName(name) && !/(先生|女士)$/.test(name) ? name : '') ||
            extractRealChatCandidateName(itemEl, previewPdf);
          const rep = await extractCurrentChatAttachmentResume(realName, previewPdf);
          rep.previewPdf = previewPdf;
          const finalCandidateName =
            (isInvalidCandidateName(realName) || /(先生|女士)$/.test(realName) ? extractNameFromFilename(rep.filename) : '') ||
            realName;
          rep.candidateName = finalCandidateName;
          results.push(rep);

          if (rep.ok) {
            successCount++;
            const realGeekId = rep.geekId || itemGeekId;
            if (realGeekId) collectedSet.add(realGeekId);
            collectedSet.add(key);
            collectedSet.add(`name:${finalCandidateName}`);
            await markResumeCollected(store, key, realGeekId, finalCandidateName);

            const hrEnabled = Boolean(store.hrSync?.enabled) && ((store.hrSync?.apiMode || 'session') !== 'open_api' || Boolean(store.hrSync?.token));
            if (hrEnabled && store.hrSync?.autoSyncResumeFile !== false) {
              const matchedRec = (store.records || []).find((r) => r.name === finalCandidateName || r.name === name);
              const matchedJob =
                sopJobs.find((j) => j.id === matchedRec?.jobId) ||
                sopJobs.find((j) => matchesConfiguredSopJob(rawText, [j]));
              const activeAcc =
                (store.accounts || []).find((a) => a.id === store.activeAccountId) || (store.accounts || [])[0];
              const hrResp = await new Promise((resolve) => {
                chrome.runtime.sendMessage(
                  {
                    type: 'HR_UPLOAD_MATERIAL',
                    hrConfig: store.hrSync,
                    params: {
                      externalCandidateId: realGeekId || matchedRec?.externalCandidateId || key.replace(/^chat_id_/, ''),
                      hrCandidateId: matchedRec?.hrCandidateId || '',
                      candidateName: finalCandidateName,
                      jobKey: matchedJob?.hrJobKey || '',
                      followupHr: (activeAcc?.followupHr || '').trim() || store.hrSync?.followupHr || '',
                      bossAccountPhone: activeAcc?.phone || '',
                      notes: matchedRec
                        ? `舒氧SOP初筛：${matchedRec.passedCount}/6（${matchedRec.matchedRuleDesc || ''}）｜BOSS直聘自动抓取`
                        : `BOSS直聘自动抓取附件简历（${matchedJob?.jobName || ''}）`,
                      materialKind: 'resume',
                      fileUrl: rep.fileUrl,
                      filename: previewPdf || rep.filename || `${finalCandidateName}_简历.pdf`,
                    },
                  },
                  (r) => resolve(r)
                );
              });
              if (hrResp?.ok) {
                rep.hrPushed = true;
                rep.message = `${rep.message} · 已入库人事系统`;
              } else {
                rep.hrPushed = false;
                rep.hrPushError = hrResp?.error || '推送失败';
              }
            }
          }
          await sleep(500);
        }

        if (batchStopRequested) break;

        const box = getChatListScrollContainer();
        if (!box) break;
        const prevTop = box.scrollTop;
        box.scrollTop = prevTop + Math.max(320, Math.floor(box.clientHeight * 0.75));
        await sleep(1100);

        if (!foundNewInPass && Math.abs(box.scrollTop - prevTop) < 5) {
          emptyScrollStreak++;
        } else if (foundNewInPass) {
          emptyScrollStreak = 0;
        } else {
          emptyScrollStreak++;
        }
      }

      notifyPanel('BATCH_RESUME_RESULT', {
        ok: successCount > 0,
        summary: `${batchStopRequested ? '已手动停止' : '本次检查完成'}：新拿到简历 ${successCount} 份｜已收免重跳过 ${skippedCollected}｜无新消息跳过 ${skippedNoUpdate}｜非主动打招呼跳过 ${skippedNotInitiated}`,
        items: results,
      });
    } finally {
      batchRunning = false;
      batchStopRequested = false;
    }
  }

  function isInvalidCandidateName(s) {
    const t = String(s || '').trim();
    if (!t || t.length < 2 || t.length > 10) return true;
    if (
      /^(昨天|前天|今天|刚刚|未知|全部|未读|新招呼|沟通中|已约面|已获取简历|已交换电话|已交换微信|交换电话|交换微信|收藏|更多|在线简历|置顶|展开|收起|招聘规范|我的客服|面试|招聘数据|账号权益|消息|互动|推荐牛人|职位管理|搜索|\d+)$/.test(
        t
      )
    ) {
      return true;
    }
    if (/^\d{1,2}[:月\/-]\d{1,2}/.test(t)) return true;
    if (/^(星期|周)[一二三四五六日天]$/.test(t)) return true;
    if (/(电话|微信|简历|面试|招呼|沟通|职位|数据|权益|客服|规范|更多|全部|未读)/.test(t)) return true;
    return false;
  }

  function extractNameFromFilename(filename) {
    const base = String(filename || '')
      .replace(/\.(pdf|docx?)$/i, '')
      .replace(/(个人简历|最新简历|的简历|简历|求职简历|应聘|附件).*/g, '')
      .split(/[-_—–\s|+]+/)[0]
      .trim();
    if (!isInvalidCandidateName(base) && /^[\u4e00-\u9fa5·]{2,5}$/.test(base)) return base;
    return '';
  }

  function extractRealChatCandidateName(_activeLeft, previewPdf = '') {
    // 动态计算左侧聊天列表的右边界，严格只在「右侧对话区域」内找候选人姓名，绝不碰左侧列表
    const chatListEl = document.querySelector('.user-list, .chat-user-list, .friend-list, .geek-list');
    const chatListRight = chatListEl ? chatListEl.getBoundingClientRect().right : 420;
    const minRightX = Math.max(360, chatListRight + 5);

    const isInRightPane = (el) => {
      if (!el.offsetParent || el.closest('#sy-boss-panel')) return false;
      if (el.closest('.user-list, .chat-user-list, .friend-list, .geek-list')) return false;
      const r = el.getBoundingClientRect();
      return r.left >= minRightX && r.width > 0 && r.height > 0;
    };

    // 1. 锚点 A：右侧对话区顶部的「在线简历」按钮，取同一水平行（±28px）最左侧的候选人姓名
    const onlineBtn = Array.from(document.querySelectorAll('a, button, span, div')).find((el) => {
      if (!isInRightPane(el) || el.children.length > 2) return false;
      const r = el.getBoundingClientRect();
      if (r.top < 40 || r.top > 240) return false;
      return (el.textContent || '').replace(/\s+/g, '').trim() === '在线简历';
    });

    if (onlineBtn) {
      const btnRect = onlineBtn.getBoundingClientRect();
      const btnCy = (btnRect.top + btnRect.bottom) / 2;
      const sameRowCandidates = Array.from(document.querySelectorAll('span, div, h1, h2, h3, p, a'))
        .filter((el) => {
          if (!isInRightPane(el) || el.children.length > 1) return false;
          const r = el.getBoundingClientRect();
          if (r.right > btnRect.left - 15) return false;
          const cy = (r.top + r.bottom) / 2;
          return Math.abs(cy - btnCy) <= 28 && r.height >= 14 && r.height <= 46;
        })
        .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);

      for (const el of sameRowCandidates) {
        const t = (el.textContent || '').trim().split(/\s+/)[0];
        if (!isInvalidCandidateName(t) && /^[\u4e00-\u9fa5a-zA-Z·]{2,8}$/.test(t)) {
          return t;
        }
      }
    }

    // 2. 锚点 B：右侧对话区顶部包含「XX岁」的节点（兼容独立「31岁」或「31岁 | 9年 | 大专」），取同一行左侧姓名
    const ageNodes = Array.from(document.querySelectorAll('span, div, p')).filter((el) => {
      if (!isInRightPane(el) || el.children.length > 2) return false;
      const r = el.getBoundingClientRect();
      if (r.top < 50 || r.top > 260) return false;
      const t = (el.textContent || '').trim();
      return /^\d{2}岁/.test(t);
    });
    for (const ageEl of ageNodes) {
      const ageRect = ageEl.getBoundingClientRect();
      const ageCy = (ageRect.top + ageRect.bottom) / 2;
      const sameRowLeftNodes = Array.from(document.querySelectorAll('span, div, h1, h2, h3, p, a'))
        .filter((el) => {
          if (!isInRightPane(el) || el.children.length > 1) return false;
          const r = el.getBoundingClientRect();
          return (
            r.right <= ageRect.left + 12 &&
            Math.abs((r.top + r.bottom) / 2 - ageCy) <= 26
          );
        })
        .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);

      for (const node of sameRowLeftNodes) {
        const t = (node.textContent || '').trim().split(/\s+/)[0];
        if (!isInvalidCandidateName(t) && /^[\u4e00-\u9fa5a-zA-Z·]{2,8}$/.test(t)) {
          return t;
        }
      }
      const parentText = (ageEl.parentElement?.innerText || '').replace(/\s+/g, ' ').trim();
      const m = parentText.match(/^([\u4e00-\u9fa5a-zA-Z·]{2,8})\s+.*?\d{2}岁/);
      if (m && !isInvalidCandidateName(m[1])) return m[1];
    }

    // 3. 从 PDF/DOCX 文件名反推姓名（仅当文件名里确实包含中文姓名时）
    const fromPdf = extractNameFromFilename(previewPdf);
    if (fromPdf) return fromPdf;

    // 4. 确实找不到时如实返回「未识别成功」，绝不从左侧列表瞎抓别人
    return '未识别成功';
  }

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.source !== 'SY_BOSS_PANEL') return;
    if (data.type === 'TEST_EXTRACT_RESUME') {
      batchScanAcquiredResumes();
    } else if (data.type === 'STOP_EXTRACT_RESUME') {
      batchStopRequested = true;
    }
  });

  // 如果刚经历了整页跳转至 /web/chat/index，自动续跑待执行的批量抓取
  if (sessionStorage.getItem('sy_pending_batch_resume') === '1' && isOnChatPage()) {
    sessionStorage.removeItem('sy_pending_batch_resume');
    setTimeout(() => batchScanAcquiredResumes(), 2000);
  }

  setInterval(tickCheckReplies, 8000);
})();
