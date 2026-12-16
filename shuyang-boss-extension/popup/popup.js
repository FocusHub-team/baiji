const STORAGE_KEY = 'sy_boss_sop_store_v1';

chrome.storage.local.get([STORAGE_KEY], (res) => {
  const accounts = res?.[STORAGE_KEY]?.accounts || window.SY_DEFAULTS.accounts;
  const container = document.getElementById('account-list');
  container.innerHTML = '';
  accounts.forEach((a) => {
    const row = document.createElement('div');
    row.className = 'acc-row';
    row.innerHTML = `<span>${a.name} (${a.phone})</span><span class="acc-quota">${a.todayGreetCount || 0} / ${a.dailyLimit || 80}</span>`;
    container.appendChild(row);
  });
});

document.getElementById('btn-open-recommend').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OPEN_BOSS_RECOMMEND' });
});

document.getElementById('btn-open-records').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OPEN_RECORDS_PAGE', filter: 'all' });
});

document.getElementById('btn-open-login').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OPEN_BOSS_LOGIN' });
});
