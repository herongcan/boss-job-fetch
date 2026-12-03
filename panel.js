// 侧边栏面板 - 发起补全、看进度、看常驻控制台
// 进度与日志都存在 chrome.storage.local（progress / logs 两个键），
// 所以切标签页、关掉侧边栏、甚至面板重新打开，都能接着看到当前状态。

const $ = (id) => document.getElementById(id);

const PROGRESS_KEY = 'progress';
const LOG_KEY = 'logs';
// 内容脚本每秒至少上报一次；超过这个时长没动静说明页面已刷新/关闭
const STALE_MS = 12000;

let progress = null;
let logs = [];
let statsTimer = null;
let tickTimer = null;

// 失败原因的中文说明，与 content.js 里的 classifyPage 返回码对应
const REASON_LABEL = {
  security: '被安全验证拦截',
  'rate-limit': '请求过快被限流',
  login: '需要登录',
  closed: '岗位已关闭或下架',
  empty: '页面里找不到 JD 正文',
  short: '返回内容为空',
  network: '网络异常',
  'iframe-timeout': '详情页加载超时'
};

const reasonText = (code) => REASON_LABEL[code] || code;

// ---------------- 基础 ----------------

async function send(message) {
  try {
    const response = await chrome.runtime.sendMessage(message);
    return response || { success: false, error: '无响应' };
  } catch (error) {
    return { success: false, error: String((error && error.message) || error) };
  }
}

// 让日志由后台统一落库，面板和内容脚本写的是同一份队列
function log(text) {
  if (!text) return;
  chrome.runtime.sendMessage({ action: 'log', text: String(text) }, () => {
    void chrome.runtime.lastError;
  });
}

const two = (n) => (n < 10 ? '0' + n : String(n));
function hhmmss(ts) {
  const d = new Date(ts || Date.now());
  return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds());
}
function duration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m + ':' + two(s);
}

// ---------------- 渲染：统计 ----------------

async function refreshStats() {
  const stats = await send({ action: 'getStats' });
  if (!stats || !stats.success) return;

  $('total').textContent = stats.total;
  $('withDesc').textContent = stats.withDesc;

  const pending = stats.pendingDetail || 0;
  const running = isRunning();
  const button = $('fullBtn');
  if (!running) {
    button.textContent = pending > 0 ? `补全全部 JD 正文（${pending} 条待补）` : '补全全部 JD 正文';
    button.disabled = pending === 0;
  }

  $('badSalary').textContent = stats.badSalary || 0;
  $('salaryWarn').hidden = !(stats.badSalary > 0);

  const failed = stats.failedDetail || 0;
  const closed = stats.closedDetail || 0;
  const retryable = Math.max(failed - closed, 0);

  $('failedNum').textContent = failed;
  const note = $('closedNote');
  note.textContent = closed > 0
    ? `，其中 ${closed} 条岗位已关闭（重试无效）${retryable > 0 ? `，${retryable} 条可重试` : ''}`
    : '（点下方按钮重试）';
  $('failWarn').hidden = failed === 0;

  const retryBtn = $('retryBtn');
  retryBtn.hidden = retryable === 0;
  retryBtn.textContent = `重试 ${retryable} 条`;
  retryBtn.disabled = retryable === 0 || running;

  const purgeBtn = $('purgeClosedBtn');
  purgeBtn.hidden = closed === 0;
  purgeBtn.disabled = closed === 0 || running;
  if (purgeBtn.dataset.count !== String(closed)) {
    purgeBtn.dataset.count = String(closed);
    resetTwoClick(purgeBtn, `清理已关闭 ${closed} 条`);
  }
}

// ---------------- 渲染：进度 ----------------

function progressAge(p) {
  if (!p || !p.updatedAt) return Infinity;
  return Date.now() - p.updatedAt;
}

function isRunning() {
  return !!(progress && progress.status === 'running' && progressAge(progress) <= STALE_MS);
}

function renderProgress() {
  const wrap = $('progressWrap');
  const p = progress;
  if (!p || !p.total || p.status === 'idle') {
    wrap.hidden = true;
    updateConsoleDot();
    return;
  }
  wrap.hidden = false;

  const done = p.done || 0;
  const failed = p.failed || 0;
  const finished = done + failed;
  const total = p.total || 0;
  const percent = total > 0 ? Math.min(100, Math.round((finished / total) * 100)) : 0;
  const running = isRunning();
  const stale = p.status === 'running' && !running;

  $('progressFill').style.width = percent + '%';
  wrap.classList.toggle('stale', stale);

  $('progressText').textContent = `补全进度 ${finished} / ${total}`;
  $('progressPct').textContent = percent + '%';

  const statusText = running
    ? '进行中'
    : p.status === 'aborted'
    ? '已中断'
    : p.status === 'done'
    ? '已完成'
    : stale
    ? '已中断'
    : '已停止';

  // 进行中用「到现在」，结束时用「开始到上报完成」
  const startAt = p.startedAt || p.updatedAt;
  const endAt = running ? Date.now() : p.updatedAt;
  const elapsed = startAt ? '已用 ' + duration(endAt - startAt) : '';
  $('progressExtra').textContent = [statusText, elapsed, failed ? `失败 ${failed}` : '', p.viaIframe ? `iframe ${p.viaIframe}` : '']
    .filter(Boolean)
    .join(' · ');

  $('staleNote').hidden = !stale;
  // 只有"看起来还在跑但其实早断了"才需要人来复位
  $('resetProgressBtn').hidden = !stale;
  updateConsoleDot();
}

function updateConsoleDot() {
  const dot = $('consoleDot');
  dot.className = 'dot';
  if (isRunning()) dot.classList.add('busy');
  else if (progress && (progress.status === 'aborted' || (progress.failed || 0) > 0)) dot.classList.add('err');
}

// ---------------- 渲染：控制台 ----------------

const WARN_RE = /失败|中断|异常|超时|拦截|限流|未就绪|未注入/;
const OK_RE = /成功|完成|结束|已保存|已重置|已清理|已开启|已关闭自动/;
const ERR_RE = /错误|失败：|无法|不存在/;

function lineClass(text) {
  if (ERR_RE.test(text)) return 'err';
  if (WARN_RE.test(text)) return 'warn';
  if (OK_RE.test(text)) return 'ok';
  return '';
}

function renderLogs() {
  const body = $('logBody');
  const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 40;

  if (!logs.length) {
    body.innerHTML = '<div class="empty">等待任务…</div>';
    $('logCount').textContent = '';
    return;
  }

  const html = logs
    .map((item) => {
      const text = String(item.m || '');
      const cls = lineClass(text);
      return `<div class="line ${cls}"><span class="t">${hhmmss(item.t)}</span><span class="m">${escapeHtml(text)}</span></div>`;
    })
    .join('');
  body.innerHTML = html;

  const width = body.clientWidth - 24;
  body.querySelectorAll('.line').forEach((node) => {
    node.style.maxWidth = width > 0 ? width + 'px' : '';
  });

  $('logCount').textContent = logs.length + ' 条';
  if (atBottom) body.scrollTop = body.scrollHeight;
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// ---------------- 状态同步 ----------------

async function loadState() {
  const data = await chrome.storage.local.get([PROGRESS_KEY, LOG_KEY]);
  progress = data[PROGRESS_KEY] || null;
  logs = Array.isArray(data[LOG_KEY]) ? data[LOG_KEY] : [];
  renderProgress();
  renderLogs();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes[PROGRESS_KEY]) {
    progress = changes[PROGRESS_KEY].newValue || null;
    renderProgress();
    // 任务刚刚结束，统计要跟着变
    if (progress && progress.status !== 'running') refreshStats();
  }
  if (changes[LOG_KEY]) {
    logs = changes[LOG_KEY].newValue || [];
    renderLogs();
  }
});

// ---------------- 自动采集状态 ----------------

function setAutoStatus(text, type) {
  const node = $('autoStatus');
  node.textContent = text;
  node.className = 'pill' + (type ? ' ' + type : '');
}

async function detectAuto() {
  const tab = await zhipinTab();
  if (!tab) return setAutoStatus('未打开 BOSS 页', 'warn');
  try {
    const reply = await chrome.tabs.sendMessage(tab.id, { action: 'ping' });
    if (reply && reply.ok) return setAutoStatus('已开启', 'ok');
    setAutoStatus('未注入，刷新页面', 'warn');
  } catch (error) {
    setAutoStatus('未注入，刷新页面', 'warn');
  }
}

// 侧边栏是长驻页面，活动标签页会变；找有内容脚本的 BOSS 页
async function zhipinTab() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (error) {
    return null;
  }
  const list = tabs.filter((tab) => tab && typeof tab.url === 'string' && tab.url.indexOf('https://www.zhipin.com/') === 0);
  if (!list.length) return null;
  return list.find((tab) => tab.active) || list.find((tab) => tab.id === (progress && progress.tabId)) || list[0];
}

// ---------------- 两击确认（替代 confirm()，避免抢焦点） ----------------

const confirmTimers = new WeakMap();

function resetTwoClick(btn, label) {
  if (!btn) return;
  const timer = confirmTimers.get(btn);
  if (timer) clearTimeout(timer);
  confirmTimers.delete(btn);
  btn.classList.remove('confirming');
  btn.textContent = label;
}

function armTwoClick(btn, label, confirmingLabel, onConfirm, timeout) {
  const timer = confirmTimers.get(btn);
  if (!timer) {
    btn.classList.add('confirming');
    btn.textContent = confirmingLabel;
    confirmTimers.set(
      btn,
      setTimeout(() => resetTwoClick(btn, label), timeout || 3500)
    );
    return;
  }
  clearTimeout(timer);
  confirmTimers.delete(btn);
  btn.classList.remove('confirming');
  onConfirm();
}

// ---------------- 动作 ----------------

async function startBackfill(includeFailed) {
  const btn = $('fullBtn');
  btn.disabled = true;
  log(includeFailed ? '读取可重试记录…' : '读取待补列表…');

  const result = await send({ action: 'startBackfill', limit: 200, includeFailed: !!includeFailed });
  if (!result || !result.success || !result.started) {
    btn.disabled = false;
    const reason = (result && result.reason) || '未知原因';
    log('未能启动：' + reason);
    if (/BOSS/.test(reason)) log('请先打开并停留在一个 BOSS 直聘页面，再点补全');
    return refreshStats();
  }
  // 进度由内容脚本上报，这里不用轮询
  log(`任务已下发：${result.total} 条${result.remaining > result.total ? `（库里还有 ${result.remaining - result.total} 条待补）` : ''}`);
}

async function quickExtract() {
  const tab = await zhipinTab();
  if (!tab) return log('未找到 BOSS 页面，请先打开职位列表页');

  log('快速提取中…');
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const jobs = [];
        const seen = new Set();
        document.querySelectorAll('a[href*="job_detail"]').forEach((anchor) => {
          const matched = (anchor.href || '').match(/job_detail\/([^?.]+)/);
          if (!matched || seen.has(matched[1])) return;
          const title = anchor.textContent ? anchor.textContent.trim() : '';
          if (!title || title.length < 2 || title.length > 60) return;
          seen.add(matched[1]);
          const card =
            anchor.closest('.job-card-wrapper') || anchor.closest('[class*="job-card"]') || anchor;
          const grab = (selectors) => {
            for (const selector of selectors) {
              const el = card.querySelector(selector);
              if (el && el.textContent && el.textContent.trim()) return el.textContent.trim();
            }
            return '';
          };
          const rawSalary = grab(['.salary', '[class*="salary"]']);
          // 只上报能通过校验的薪资。残缺值（如 "-K"）不入库，免得污染已拿到的好数据
          const salary = /^\d+(\.\d+)?\s*[-~－]\s*\d+(\.\d+)?\s*K/i.test(rawSalary) ? rawSalary : '';
          jobs.push({
            id: matched[1],
            title: title,
            salary: salary,
            company: grab(['.company-name', '[class*="company-name"]']),
            location: grab(['.job-area', '[class*="job-area"]']),
            url: anchor.href,
            source: 'dom'
          });
        });
        return jobs;
      }
    });

    const jobs = (results && results[0] && results[0].result) || [];
    if (jobs.length === 0) return log('未找到岗位卡片，请确认当前页是职位列表');

    const saved = await send({ action: 'saveJobs', jobs: jobs });
    log(`页面命中 ${jobs.length} 条，新增 ${saved.added || 0} 条，累计 ${saved.total || 0} 条`);
    await refreshStats();
  } catch (error) {
    log('提取失败：' + ((error && error.message) || error));
  }
}

// ---------------- 初始化 ----------------

document.addEventListener('DOMContentLoaded', async () => {
  const manifest = chrome.runtime.getManifest();
  $('ver').textContent = ' v' + manifest.version;

  await loadState();
  await refreshStats();
  detectAuto();

  const config = await chrome.storage.local.get('autoDetail');
  $('autoDetail').checked = !!(config && config.autoDetail);
  $('autoDetail').addEventListener('change', async (event) => {
    await chrome.storage.local.set({ autoDetail: event.target.checked });
    log(event.target.checked ? '已开启自动补全（每次打开 BOSS 页面补最多 20 条）' : '已关闭自动补全');
  });

  $('fullBtn').addEventListener('click', () => startBackfill(false));

  $('retryBtn').addEventListener('click', async () => {
    const btn = $('retryBtn');
    btn.disabled = true;
    log('正在重置失败记录…');
    const result = await send({ action: 'resetFailed' });
    if (!result.success) {
      btn.disabled = false;
      return log('重置失败：' + (result.error || '未知错误'));
    }
    log(`已重置 ${result.reset} 条，重新加入待补队列`);
    await startBackfill(true);
  });

  $('purgeClosedBtn').addEventListener('click', () => {
    const btn = $('purgeClosedBtn');
    const count = btn.dataset.count || '0';
    armTwoClick(
      btn,
      `清理已关闭 ${count} 条`,
      `确认删除 ${count} 条？再点一次`,
      async () => {
        btn.disabled = true;
        const result = await send({ action: 'purgeClosed' });
        if (!result.success) {
          resetTwoClick(btn, `清理已关闭 ${count} 条`);
          btn.disabled = false;
          return log('清理失败：' + (result.error || '未知错误'));
        }
        log(`已清理 ${result.removed} 条已关闭岗位，剩余 ${result.total} 条`);
        if (result.removed === 0) log('没有可清理的记录（可能刚被其他页面改过）');
        await refreshStats();
      }
    );
  });

  $('quickBtn').addEventListener('click', quickExtract);

  $('exportBtn').addEventListener('click', () => {
    // 侧边栏不关闭，另开一个标签页看数据
    chrome.tabs.create({ url: chrome.runtime.getURL('export.html') });
  });

  $('clearBtn').addEventListener('click', () => {
    const btn = $('clearBtn');
    armTwoClick(
      btn,
      '清空全部数据',
      '确认清空？不可撤销，再点一次',
      async () => {
        btn.disabled = true;
        const result = await send({ action: 'clearJobs' });
        if (result.success) log('数据已清空');
        else log('清空失败：' + (result.error || '未知错误'));
        btn.disabled = false;
        resetTwoClick(btn, '清空全部数据');
        await refreshStats();
      },
      5000
    );
  });

  $('clearLogBtn').addEventListener('click', async () => {
    await send({ action: 'clearLogs' });
  });

  $('resetProgressBtn').addEventListener('click', async () => {
    await send({ action: 'resetProgress' });
  });

  // 统计低频刷新即可，进度/日志走 storage 变更
  statsTimer = setInterval(refreshStats, 5000);
  // 每秒只做两件事：刷新「已用时间」，以及判断进度是否已经断了
  tickTimer = setInterval(renderProgress, 1000);

  // 侧边栏长驻，用户切标签页后"已开启/未注入"要跟着变
  let autoTimer = null;
  const scheduleDetect = () => {
    clearTimeout(autoTimer);
    autoTimer = setTimeout(detectAuto, 400);
  };
  chrome.tabs.onActivated.addListener(scheduleDetect);
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    if (info.status === 'complete' || typeof info.url === 'string') scheduleDetect();
  });

  window.addEventListener('unload', () => {
    clearInterval(statsTimer);
    clearInterval(tickTimer);
    clearTimeout(autoTimer);
  });
});
