// 侧边栏面板 - 发起补全、看进度、看常驻控制台
// 进度与日志都存在 chrome.storage.local（progress / logs 两个键），
// 所以切标签页、关掉侧边栏、甚至面板重新打开，都能接着看到当前状态。

const $ = (id) => document.getElementById(id);

const PROGRESS_KEY = 'progress';
const LOG_KEY = 'logs';
// 数据页点「详情」写这个键，面板据此切到详情层
const DETAIL_KEY = 'detailJob';
// 打分队列与批量沟通任务：数据页和后台已经在写，面板只读订阅，不产生新数据
const SCORE_KEY = 'scoreTask';
const APPLY_KEY = 'applyTask';
// 收藏（jobId → 收藏时间戳）。独立成键而不是写进 job 上：
// 岗位会被重新采集覆盖，写在 job 里的标记迟早丢；独立键还能跟着备份走。
const FAV_KEY = 'favorites';
// 内容脚本每秒至少上报一次；超过这个时长没动静说明页面已刷新/关闭
const STALE_MS = 12000;

// ---- 主题 ----
// 与数据页共用同一个 localStorage 键（同一扩展 origin），首屏同步读，不会闪白
const THEME_KEY = 'bossJobFetch.theme';

function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function applyTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  const btn = $('themeBtn');
  if (!btn) return;
  btn.textContent = next === 'dark' ? '☀' : '☾';
  btn.title = next === 'dark' ? '切换到浅色主题' : '切换到深色主题';
}

function setTheme(theme) {
  applyTheme(theme);
  try {
    localStorage.setItem(THEME_KEY, currentTheme());
  } catch (error) {
    // 存不了就只在本次生效
  }
}

// 在「本页所在的那个窗口」开新标签页，具体解析交给 open-tab.js。
// 无痕下解析结果和上下文对不上时，把过程写进日志——这种问题只能靠证据查。
async function openInThisWindow(url, extra) {
  const result = await OpenTab.inThisWindow(url, extra);
  if (result.wantIncognito || result.windowId === null) {
    log('窗口定位：' + OpenTab.describe(result) + '（' + result.seen.join(' / ') + '）');
  }
  return result;
}

// 只有在「用户确实开着无痕窗口」时才打这行，平时不刷屏。
// 它回答的是：这一页自己认为在哪种上下文、Chrome 说它在哪个窗口——
// 「无痕里点出来跑到普通窗口」这类问题，靠这行就能定位到具体哪一环。
async function logWindowDiag() {
  try {
    const wins = await chrome.windows.getAll({ windowTypes: ['normal', 'popup'] });
    const incognitoCount = wins.filter((win) => win.incognito).length;
    if (!incognitoCount && !OpenTab.inIncognito()) return;
    let current = null;
    try {
      current = await chrome.windows.getCurrent();
    } catch (error) {
      current = null;
    }
    const self = OpenTab.inIncognito() ? '无痕上下文' : '普通上下文';
    const where = current ? '#' + current.id + (current.incognito ? '(无痕)' : '(普通)') : '取不到';
    log(`窗口定位：本页在${self}，当前窗口 ${where}，共 ${wins.length} 窗（其中无痕 ${incognitoCount}）`);
  } catch (error) {
    // 诊断失败不影响任何主流程
  }
}

let progress = null;
let logs = [];
let detailJob = null;
let scoreTask = null;
let applyTask = null;
let favMap = {};
let statsTimer = null;
let tickTimer = null;

// 详情来源的中文标签，与 content.js / background.js 写入的 detailSource 对应
const SOURCE_LABEL = {
  'detail-page': '详情页直连',
  'click-panel': '点击面板',
  api: '列表接口',
  dom: '页面 DOM',
  failed: '抓取失败'
};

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

// ---------------- 渲染：打分 / 沟通进度（只读） ----------------
// 这两块不产生数据，只订阅数据页与后台已经写好的 scoreTask / applyTask。
// 为什么要放进侧栏：跑批量时人往往只盯着侧栏，看到日志在滚却不知道还剩几条，
// 很容易误判「是不是卡住了」而去手动点页面。

function taskPercent(handled, total) {
  return total > 0 ? Math.min(100, Math.round((handled / total) * 100)) : 0;
}

function renderScoreTask() {
  const wrap = $('scoreWrap');
  const t = scoreTask;
  // idle 等于没任务，占着这块屏只会把控制台挤扁
  if (!t || t.status === 'idle') {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;

  const done = t.done || 0;
  const failed = t.failed || 0;
  const total = t.total || 0;
  const handled = done + failed;
  const pct = taskPercent(handled, total);

  $('scoreFill').style.width = pct + '%';
  $('scorePct').textContent = total ? pct + '%' : '—';
  // total 要等第一轮 planBatch 算完才有值，这中间不能显示「0 / 0」让人以为没跑
  $('scoreText').textContent = total ? `AI 打分 ${handled} / ${total}` : 'AI 打分 · 准备中';

  const parts = [];
  if (t.status === 'running') parts.push('进行中');
  else if (t.status === 'paused') parts.push('已暂停');
  else if (t.status === 'done') parts.push('已完成');
  if (failed) parts.push(`失败 ${failed}`);
  if (t.skipped) parts.push(`跳过 ${t.skipped}`);
  if (t.status === 'paused' && t.pauseReason) parts.push(t.pauseReason);
  if (t.lastError) parts.push(t.lastError);
  $('scoreSub').textContent = parts.join(' · ');

  const paused = t.status === 'paused';
  wrap.classList.toggle('paused', paused);
  const btn = $('scoreToggle');
  btn.hidden = !(t.status === 'running' || paused);
  btn.textContent = paused ? '继续' : '暂停';
}

function renderApplyTask() {
  const wrap = $('applyWrap');
  const t = applyTask;
  if (!t || t.status === 'idle') {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;

  const queue = Array.isArray(t.queue) ? t.queue : [];
  const total = queue.length;
  // done 的口径与 ApplyQueue.summarize 一致：result 里有几条就算处理了几条
  const done = Object.keys(t.result || {}).length;
  const pct = taskPercent(done, total);
  const counters = t.counters || {};

  $('applyFill').style.width = pct + '%';
  $('applyPct').textContent = total ? pct + '%' : '—';
  $('applyText').textContent = total ? `批量沟通 ${done} / ${total}` : '批量沟通';

  const parts = [];
  if (t.status === 'running' || t.status === 'waiting') parts.push('进行中');
  else if (t.status === 'paused') parts.push('已暂停');
  else if (t.status === 'done') parts.push('已完成');
  if (counters.greeted) parts.push(`已发 ${counters.greeted}`);
  if (counters.skipped) parts.push(`跳过 ${counters.skipped}`);
  if (counters.failed) parts.push(`失败 ${counters.failed}`);
  if (t.status === 'paused' && t.pauseReason) parts.push(t.pauseReason);
  $('applySub').textContent = parts.join(' · ');

  const paused = t.status === 'paused';
  wrap.classList.toggle('paused', paused);
  const btn = $('applyToggle');
  btn.hidden = !(t.status === 'running' || t.status === 'waiting' || paused);
  btn.textContent = paused ? '继续' : '暂停';
}

// 按钮只转发后台已有的 action，业务逻辑一行不改；
// 失败（没画像 / 没配 key / 没授权）原样把文案落到 sub 行，否则点了没反应最难查
async function toggleScore() {
  if (!scoreTask) return;
  const pausing = scoreTask.status === 'running';
  const reply = await send({ action: pausing ? 'scoreQueuePause' : 'scoreQueueResume' });
  if (!reply.success) $('scoreSub').textContent = reply.message || reply.error || '操作失败';
}

async function toggleApply() {
  if (!applyTask) return;
  const pausing = applyTask.status !== 'paused';
  let windowId = null;
  try {
    // 恢复时要重新打开队列标签页，得钉在侧栏所在的窗口，不能让它跑到别的窗口去
    windowId = (await chrome.windows.getCurrent()).id;
  } catch (error) {
    // 拿不到就交给后台自己挑窗口
  }
  const message = { action: pausing ? 'applyPause' : 'applyResume' };
  if (!pausing && typeof windowId === 'number') message.windowId = windowId;
  const reply = await send(message);
  if (!reply.success) $('applySub').textContent = reply.message || reply.error || '操作失败';
}

// ---------------- 渲染：控制台 ----------------

// 关键词按「对人有没有要求」分：黄=要你处理，绿=正常收工
// 注意这里写「暂停 / 取消 / 放弃」而不是「已暂停」——日志里是「批量 · 暂停 · …」，
// 加了「已」字前缀就永远匹配不上，那几行会灰掉，看起来像无关信息。
const WARN_RE = /失败|中断|异常|超时|拦截|限流|未就绪|未注入|待确认|暂停|取消|熔断|拒了|放弃/;
const OK_RE = /成功|完成|结束|已保存|已重置|已清理|已开启|已关闭自动|已发送|已跳过|已就绪|继续/;
const ERR_RE = /错误|失败：|无法|不存在/;

function lineClass(text) {
  // 「失败 0」是批量收尾的汇总，属于好消息：不能让下面的 失败 规则把它染黄
  if (/失败\s*0(?!\d)/.test(text)) return 'ok';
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
  return String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// ---------------- 岗位详情层 ----------------

const timeText = (ts) => {
  if (!ts) return '';
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('zh-CN', { hour12: false });
};

// ---------------- 岗位描述排版 ----------------
// 实测已抓到的 537 条 JD：0 条带 \n，86% 含小节标题、89% 含编号。
// 所以不能只按换行分行——「岗位职责：1、…；2、…；任职要求：…」是一整串，
// 要先按标题 / 编号 / 句末标点切开，再交给原来的标题、列表、段落样式。

const JD_ITEM_PREFIX_RE = /^(?:\d{1,2}\s*[、．)）]|\d{1,2}\.(?!\d)|[（(]\d{1,2}[)）]|[\u2460-\u2473]|[-•·*※▪◦])\s*/;
const JD_HEAD_BRACKET_RE = /^[【\[][^】\]]{2,14}[】\]]\s*[:：]?$/;
const JD_HEAD_CN_RE = /^[一二三四五六七八九十]{1,3}[、.．]\s*\S/;
const JD_HEAD_COLON_RE = /^[^：:。，,；;0-9]{2,16}[：:]\s*$/;
const JD_HEAD_WORDS = '岗位职责|岗位要求|任职要求|职位要求|工作要求|工作内容|岗位描述|任职资格|应聘条件|加分项|优先条件|福利待遇|薪资福利|技能要求|专业要求|Role|Summary|Requirements|Responsibilities|Qualifications|Benefits';
const JD_HEAD_INLINE_RE = new RegExp('^(?:【[^】]{1,14}】[:：]?|(?:' + JD_HEAD_WORDS + ')[:：]?)');
const JD_SENT_END_RE = /[。！？!?；;：:…」』）)】]$/;
const JD_SENT_SPLIT_RE = /[。！？!?；;]/;
const JD_HEAD_ONLY_RE = new RegExp('^(?:' + JD_HEAD_WORDS + ')[:：]?$');

// 站点把常用汉字换成康熙部首/兼容字（⽬→目、⾦→金），逐字 NFKC 只修这类字，不动中文标点
function normalizeJd(text) {
  return Array.from(text)
    .map((ch) => {
      const cp = ch.codePointAt(0);
      if ((cp >= 0x2f00 && cp <= 0x2fdf) || (cp >= 0xf900 && cp <= 0xfaff)) {
        const n = ch.normalize('NFKC');
        if (Array.from(n).length === 1) return n;
      }
      return ch;
    })
    .join('')
    // 零宽字符和私用区图标字体（如 \uf06c）留着既占宽度又没法换行
    .replace(/[\u200b-\u200f\ufeff\ue000-\uf8ff]/g, '');
}

function isJdHead(line) {
  return JD_HEAD_BRACKET_RE.test(line) || JD_HEAD_CN_RE.test(line) ||
    JD_HEAD_COLON_RE.test(line) || JD_HEAD_ONLY_RE.test(line);
}

// 把一整行 JD 切成语义片段：标题、编号条目、句子
function tokenizeJdLine(line) {
  const out = [];
  let buf = '';
  const flush = () => {
    let s = buf.trim();
    buf = '';
    // 既没编号也没句号的整段（英文 JD / 一句话流）按长度硬切，否则还是密密麻麻一坨
    while (s.length > 90 && !JD_SENT_END_RE.test(s)) {
      let cut = s.slice(0, 48);
      const space = cut.lastIndexOf(' ');
      if (space > 24) cut = cut.slice(0, space);
      let piece = cut.trim();
      let rest = s.slice(cut.length).trim();
      // 别把冒号孤零零留在下一段开头（「任职要求」+「：」会被切成两段）
      if (/^[:：]/.test(rest)) {
        piece += rest[0];
        rest = rest.slice(1).trim();
      }
      // hard 片段不再参与软合并，否则一合并又变成一整坨
      out.push({ text: piece, hard: true });
      s = rest;
    }
    if (s) out.push({ text: s, hard: false });
  };

  for (let i = 0; i < line.length; i++) {
    const rest = line.slice(i);
    const prev = buf.slice(-1);
    const atBoundary = !buf || JD_SENT_END_RE.test(buf) || prev === ' ';

    const head = rest.match(JD_HEAD_INLINE_RE);
    // 带冒号的小节标题即使紧贴前一段（「…合规要求任职要求：」）也要切开
    const headInline = head && /[:：]$/.test(head[0]) && !/[A-Za-z0-9]/.test(prev);
    if (head && (atBoundary || headInline)) {
      flush();
      out.push({ text: head[0].trim(), hard: true });
      i += head[0].length - 1;
      continue;
    }

    // 编号可以紧跟在前一条末尾（「…及全英⽂。任职要求：1、…」「本科及以上1. 扎实…」）
    const item = rest.match(JD_ITEM_PREFIX_RE);
    if (item && (atBoundary || /[\u4e00-\u9fa5]/.test(prev))) {
      flush();
      buf = item[0].trim() + ' ';
      i += item[0].length - 1;
      continue;
    }

    buf += line[i];
    if (JD_SENT_SPLIT_RE.test(line[i])) flush();
  }
  flush();
  return out;
}

function formatJd(text) {
  const tokens = [];
  for (const line of normalizeJd(String(text)).split('\n')) {
    const trimmed = line.replace(/[ \t\u00a0\u3000]+/g, ' ').trim();
    if (trimmed) tokens.push(...tokenizeJdLine(trimmed));
  }

  // 从网页复制来的 JD 常按 30–40 字硬换行，把被切断的两半接回去；
  // 标题和编号是硬边界，不参与合并
  const merged = [];
  for (const token of tokens) {
    const prev = merged.length ? merged[merged.length - 1] : null;
    const last = prev ? prev.text : '';
    const soft = prev && !prev.hard && !token.hard &&
      !isJdHead(token.text) && !JD_ITEM_PREFIX_RE.test(token.text) &&
      !isJdHead(last) && !JD_ITEM_PREFIX_RE.test(last) &&
      last.length >= 20 && !JD_SENT_END_RE.test(last) && (last + token.text).length <= 150;
    if (soft) {
      const glue = /[A-Za-z0-9]$/.test(last) && /^[A-Za-z0-9]/.test(token.text) ? ' ' : '';
      merged[merged.length - 1] = { text: last + glue + token.text, hard: false };
    } else {
      merged.push(token);
    }
  }

  const html = [];
  let items = [];
  const flushList = () => {
    if (!items.length) return;
    html.push(`<ul class="jd-list">${items.map(
      ({ marker, body }) =>
        `<li>${marker ? `<span class="n">${escapeHtml(marker)}</span>` : ''}${escapeHtml(body)}</li>`
    ).join('')}</ul>`);
    items = [];
  };

  for (const { text: token } of merged) {
    if (isJdHead(token)) {
      flushList();
      html.push(`<h4>${escapeHtml(token)}</h4>`);
      continue;
    }
    const matched = token.match(JD_ITEM_PREFIX_RE);
    if (matched) {
      const body = token.slice(matched[0].length).trim();
      if (body) items.push({ marker: matched[0].trim(), body });
      continue;
    }
    flushList();
    html.push(`<p>${escapeHtml(token)}</p>`);
  }
  flushList();
  return html.join('');
}

// 列表里没展示的字段（行业、规模、解析后的薪资、来源、失败原因、时间戳）都在这里补齐
function renderDetail(job) {
  const prevId = detailJob && detailJob.id != null ? String(detailJob.id) : '';
  detailJob = job;
  const nextId = job && job.id != null ? String(job.id) : '';
  $('detailLayer').hidden = false;
  $('detailCrumb').textContent = job.company || '岗位详情';

  const salaryTag = job.salaryStatus === 'invalid'
    ? '<span class="chip warn">薪资字段异常</span>'
    : job.salaryStatus === 'negotiable'
    ? '<span class="chip">面议</span>'
    : !job.salary
    ? '<span class="chip warn">未采集到薪资</span>'
    : '';

  const parsedSalary =
    job.salaryStatus === 'ok' && typeof job.salaryMin === 'number' && typeof job.salaryMax === 'number'
      ? `${job.salaryMin}K - ${job.salaryMax}K${job.salaryMonths ? ` · ${job.salaryMonths} 薪` : ''}`
      : '';

  const rows = [
    ['公司', job.company],
    ['行业', job.industry],
    ['规模', job.scale],
    ['地点', job.location],
    ['经验', job.experience],
    ['学历', job.education],
    ['解析薪资', parsedSalary],
    ['抓取来源', SOURCE_LABEL[job.detailSource] || (job.detailSource ? job.detailSource : '')],
    ['失败原因', job.detailError ? reasonText(job.detailError) : ''],
    ['失败次数', job.detailAttempts ? job.detailAttempts + ' 次' : ''],
    ['岗位 ID', job.id],
    ['采集时间', timeText(job.crawlTime)],
    ['BOSS 发布标签', job.publishHint === 'new' ? '一周内发布（最新）' : job.publishHint === 'recruiting' ? '超过一周（招聘中）' : ''],
    ['上次确认在招', job.aliveAt ? timeText(job.aliveAt) : ''],
    ['下架发现时间', job.closedAt ? timeText(job.closedAt) : ''],
    ['更新时间', timeText(job.updateTime)]
  ].filter(([, value]) => value !== undefined && value !== null && value !== '');

  const kv = rows
    .map(([key, value]) => `<dt>${key}</dt><dd>${escapeHtml(value)}</dd>`)
    .join('');

  const skills = Array.isArray(job.skills) && job.skills.length
    ? `<div class="chips">${job.skills.map((item) => `<span class="chip">${escapeHtml(item)}</span>`).join('')}</div>`
    : '';

  const openLink = job.url
    ? `<dt>原页</dt><dd><a href="${escapeHtml(job.url)}" target="_blank" rel="noreferrer">在 BOSS 打开该岗位</a></dd>`
    : '';

  const hasJd = typeof job.description === 'string' && job.description.trim().length > 0;
  const jdBlock = hasJd
    ? `<div class="jd">${formatJd(job.description)}</div>`
    : `<div class="jd empty">没有抓到 JD 正文${job.detailError ? `：${escapeHtml(reasonText(job.detailError))}` : ''}</div>`;

  const retryNote = !hasJd
    ? `<div class="detail-note">回到面板点「补全全部 JD 正文」可重抓这条；若岗位已关闭，正文不会再有了。</div>`
    : '';

  $('detailBody').innerHTML = `
    <h2>${escapeHtml(job.title || '(无标题)')}</h2>
    <div class="salary">${escapeHtml(job.salary || '薪资未提供')}${salaryTag}</div>
    <div class="company">${escapeHtml(job.company || '公司未采集')}</div>
    ${skills}
    <dl class="kv">${kv}${openLink}</dl>
    <div class="sec">
      <div class="sec-hd">
        <h3>岗位描述</h3>
        <span class="len">${hasJd ? job.description.length + ' 字' : ''}</span>
      </div>
      ${jdBlock}
      ${retryNote}
    </div>`;

  $('detailBody').scrollTop = 0;
  $('detailCopy').disabled = !hasJd;
  $('detailCopy').textContent = '复制 JD';
  renderFavBtn();
  // 切换详情时，公司简介弹层若还开着，跟着换成新岗位的简介；
  // 开着看 A 的简介、点 B 之后还挂着 A 的文字，会让人以为 B 就是这家公司
  if (!$('introLayer').hidden && prevId !== nextId) openCompanyIntro();
}

// 收藏按钮的状态永远从 favMap 推导，不靠「上次点过」这类临时标记，
// 这样数据页那边取消收藏、或 storage 被别处改写，回来都还是对的
function renderFavBtn() {
  const btn = $('detailFav');
  if (!btn) return;
  const id = detailJob && detailJob.id != null ? String(detailJob.id) : '';
  const on = !!(id && favMap[id]);
  btn.textContent = on ? '★ 已收藏' : '☆ 收藏';
  btn.classList.toggle('on', on);
  btn.title = on ? '再点一下取消收藏' : '收藏这条岗位，可在数据页筛出';
  btn.disabled = !id;
}

async function toggleFav() {
  if (!detailJob || detailJob.id == null) return;
  const id = String(detailJob.id);
  const prev = favMap;
  const next = Object.assign({}, prev);
  if (next[id]) delete next[id];
  else next[id] = Date.now();
  favMap = next;
  // 先动 UI：storage 往返有几十毫秒，不先变会像「点了没反应」
  renderFavBtn();
  try {
    await chrome.storage.local.set({ [FAV_KEY]: next });
  } catch (error) {
    // 写失败必须回滚，否则界面说已收藏、实际没存，下次打开就没了
    favMap = prev;
    renderFavBtn();
  }
}

function hideDetail() {
  detailJob = null;
  $('detailLayer').hidden = true;
  // 详情换了，弹窗里的公司简介就不再是当前这条岗位的，跟着关掉
  if (!$('introLayer').hidden) closeIntro();
}

// ---------------- 公司简介（只读预览，不落库） ----------------
// 数据里只有公司名，没有简介；简介正文只在 BOSS 的公司主页上。
// v1.42 起不再「读当前页 + 读不到就后台开标签页」——那样等于要用户先把自己导航
// 到那条岗位，再忍着一次切页。现在只把 jobId 交给内容脚本，由它静默取两次 HTML：
//   详情页 → 侧栏里的 /gongsi/ 链接 → 公司主页 → 解析正文
// 人在列表页、数据页都能点；不产生标签页、不抢焦点，关了弹窗就没了。

let introText = '';
let introBusy = false;
// 每次请求一个序号：切换岗位/关闭弹层都自增，旧的应答回来时序号对不上就丢弃，
// 否则 A 岗位的慢请求会把 B 岗位已经显示好的简介盖回 A 的内容
let introSeq = 0;
// 两跳各最多 12 秒（iframe 兜底的单跳上限），这里给足余量；超过就当超时让人重试
const INTRO_MSG_TIMEOUT = 26000;

function closeIntro() {
  introSeq += 1;
  $('introLayer').hidden = true;
  $('introMeta').innerHTML = '';
  $('introBody').innerHTML = '';
  introText = '';
  introBusy = false;
  $('introFetch').hidden = true;
  $('introFetch').disabled = false;
  $('introFetch').textContent = '重试';
}

// 打开弹层先给「在做事」的状态：静默两跳要 1–2 秒，空白里人容易重复点
function renderIntroLoading(job) {
  $('introTitle').textContent = '公司简介 · ' + (job.company || '公司');
  $('introMeta').innerHTML = '<span class="chip">静默读取 · 不开标签页</span>';
  $('introBody').innerHTML = '<div class="intro-empty">正在按岗位静默取公司主页，通常 1–2 秒。不打开标签页，也不写入本地。</div>';
  $('introFetch').hidden = true;
  $('introCopy').disabled = true;
  introText = '';
  $('introLayer').hidden = false;
  $('introBody').scrollTop = 0;
}

function renderIntro(reply) {
  const job = detailJob || {};
  const data = reply || {};
  const company = job.company || data.company || '公司';
  $('introTitle').textContent = '公司简介 · ' + company;

  const bits = [];
  for (const value of [job.industry, job.scale, job.stage, data.address]) {
    if (value) bits.push(`<span class="chip">${escapeHtml(value)}</span>`);
  }
  // 来源必须标出来：主页正文和职位页上那段被截断的片段，读起来差别很大
  if (data.from === 'home') bits.push('<span class="chip from-home">公司主页</span>');
  if (data.from === 'detail') bits.push('<span class="chip warn">职位页片段</span>');
  if (data.viaIframe) bits.push('<span class="chip">经安全验证通道</span>');
  // 太快的不值得显示（本地/命中缓存时是几十毫秒），只标慢的，让人知道刚才那一下花在哪
  if (typeof data.ms === 'number' && data.ms >= 300) bits.push(`<span class="chip">${(data.ms / 1000).toFixed(1)}s</span>`);
  $('introMeta').innerHTML = bits.join('');

  introText = typeof data.intro === 'string' ? data.intro.trim() : '';

  let html;
  if (introText) {
    html = `<div class="jd">${formatJd(introText)}</div>`;
    // 主页没读到、拿职位页片段顶上时要说清，别让人以为这就是完整介绍；
    // 顺带把主页那一步的失败原因带上，不然用户只能看到「截断了」却不知道卡在哪
    if (data.from === 'detail') {
      const why = data.reason
        ? `<div class="intro-code">公司主页没取到：${escapeHtml(String(data.reason))}${data.detail ? ' · ' + escapeHtml(String(data.detail).slice(0, 90)) : ''}</div>`
        : '';
      html += `<div class="intro-empty">这段来自职位页，通常是被截断的片段。公司主页这次没读到完整正文。${why}</div>`;
    }
  } else if (data.needTab) {
    html = '<div class="intro-empty">先打开任意一个 BOSS 页面。静默取数要用那个页面里的登录态和同源通道，扩展不会替你新开标签页。</div>';
  } else if (data.noScript) {
    html = '<div class="intro-empty">那个 BOSS 页面还没加载完扩展脚本，刷新一下它再点。</div>';
  } else {
    // 诊断码小字留在提示末尾：用户截图就能看出卡在哪一步（no-script / empty / http-502…），
    // 不至于只看到一句笼统的「没取到」还得远程猜
    const code = data.reason
      ? `<div class="intro-code">诊断：${escapeHtml(String(data.reason))}${data.detail ? ' · ' + escapeHtml(String(data.detail).slice(0, 90)) : ''}</div>`
      : '';
    html = `<div class="intro-empty">这次没取到公司介绍${introFailText(data.reason)}。${code}</div>`;
  }
  $('introBody').innerHTML = html;

  // 只有失败才给重试；片段不算失败但要留一个「重试」再取一次完整版
  const retryBtn = $('introFetch');
  retryBtn.hidden = !!data.needTab || !!data.noScript || (!!introText && data.from !== 'detail');
  retryBtn.disabled = false;
  retryBtn.textContent = '重试';

  $('introCopy').disabled = !introText;
  $('introLayer').hidden = false;
  $('introBody').scrollTop = 0;
}

// 失败原因翻成人话。要能一眼看出「该去做什么」：登录、验证、重试、换条岗位
function introFailText(reason) {
  const raw = String(reason || '');
  // 没有专门文案的状态码原样说清楚：http-412 这类是风控，http-5xx 是 BOSS 自己的锅
  if (raw.indexOf('http-') === 0) {
    return `：BOSS 返回了异常状态（${raw.slice(5)}），稍后重试或刷新 BOSS 页面`;
  }
  const map = {
    'bad-id': '：这条记录的岗位号形态不对，可能来自旧数据',
    'no-home': '：职位页里没找到公司主页入口',
    'home-missing': '：公司主页地址打不开（可能首页字段已变）',
    security: '：被 BOSS 的安全验证拦了，去任意 BOSS 页面刷一次通过验证再点',
    login: '：BOSS 登录态失效了，重新登录再点',
    'rate-limit': '：请求太频繁，歇一会儿再点',
    network: '：网络没通',
    'iframe-timeout': '：页面 12 秒没加载完，重试一次',
    timeout: '：26 秒还没取回来，重试一次',
    closed: '：这条岗位已经关闭了',
    empty: '：公司主页这次没读到介绍段落',
    'home-empty': '：公司主页这次没读到介绍段落',
    short: '：BOSS 返回的页面内容太短，可能被风挡了',
    'no-script': '：那个 BOSS 页面里的扩展脚本没有应答（更新扩展后旧标签页要刷新一次）'
  };
  return map[raw] || '：页面上没有可读的介绍段落';
}

/**
 * 带超时的消息。内容脚本最坏要等两跳 iframe（各 12 秒），
 * 页面卡住时不能让面板一直转；回调式 sendMessage 才能同时拿到 lastError。
 */
function introMessage(tabId, jobId, company) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done({ ok: false, reason: 'timeout', ms: INTRO_MSG_TIMEOUT }), INTRO_MSG_TIMEOUT);
    try {
      chrome.tabs.sendMessage(tabId, { action: 'introFetch', jobId: jobId, company: company || '' }, (reply) => {
        if (chrome.runtime.lastError) {
          // 带上原始错误：最常见的是「扩展更新后旧标签页里的 content script 已断开」，
          // 也可能是页面压根没注入（about:blank / 加载中），两者处理方式不同
          done({ ok: false, reason: 'no-script', detail: chrome.runtime.lastError.message || '' });
          return;
        }
        done(reply || { ok: false, reason: 'network' });
      });
    } catch (error) {
      done({ ok: false, reason: 'no-script', detail: error && error.message ? error.message : '' });
    }
  });
}

/**
 * 把内容脚本重新注入到某个 BOSS 标签页。
 * 只在消息无应答时用：扩展「重新加载」之后，之前已打开的标签页里旧的 content script
 * 已经和扩展断开，消息永远回不来——这时不该让用户自己去刷新，直接补注入再重试一次。
 * content.js 顶部有 __bjfContentLoaded 守卫，不会重复挂监听。
 */
async function ensureIntroScripts(tabId) {
  try {
    if (!chrome.scripting || !chrome.scripting.executeScript) return false;
    // 旧隔离世界里可能还留着 __bjfContentLoaded，不删掉的话新注入的 content.js 会直接 return
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tabId },
        func: () => {
          try { delete globalThis.__bjfContentLoaded; } catch (error) { /* ignore */ }
        }
      });
    } catch (error) {
      // 清不掉也继续试
    }
    try {
      await chrome.scripting.executeScript({ target: { tabId: tabId }, files: ['interceptor.js'], world: 'MAIN' });
    } catch (error) {
      // 主世界 token 桥补不上时其余脚本照常工作
    }
    await chrome.scripting.executeScript({
      target: { tabId: tabId },
      files: ['company-intro.js', 'chat-watch.js', 'competitive.js', 'content.js']
    });
    return true;
  } catch (error) {
    return false;
  }
}

async function openCompanyIntro() {
  if (!detailJob || detailJob.id == null) return;
  // 切换岗位时会连续触发，旧请求不能挡住新请求：用序号抢占，旧应答到达时直接丢弃
  const seq = ++introSeq;
  const job = Object.assign({}, detailJob);
  const btn = $('detailIntro');
  btn.disabled = true;
  btn.textContent = '读取中…';
  introBusy = true;
  renderIntroLoading(job);
  try {
    // 任意一个 BOSS 标签页都行——不再要求「当前页正好是这条岗位」。
    // 有多个就逐个问：其中一个可能是更新前打开的旧页面，换一个活着的就能取到
    const tabs = await zhipinTabs();
    if (seq !== introSeq) return;
    if (!tabs.length) {
      renderIntro({ needTab: true });
      return;
    }
    const jobId = String(job.id);
    let reply = null;
    for (const tab of tabs) {
      if (seq !== introSeq) return;
      reply = await introMessage(tab.id, jobId, job.company || '');
      if (seq !== introSeq) return;
      if (reply && reply.reason === 'no-script') {
        if (await ensureIntroScripts(tab.id)) reply = await introMessage(tab.id, jobId, job.company || '');
        if (seq !== introSeq) return;
      }
      if (reply && reply.reason !== 'no-script') break;
    }
    if (seq !== introSeq) return;
    renderIntro(reply || { ok: false, reason: 'no-script' });
  } finally {
    if (seq === introSeq) {
      introBusy = false;
      btn.disabled = false;
      btn.textContent = '公司简介';
    }
  }
}

async function copyIntro() {
  if (!introText) return;
  const btn = $('introCopy');
  try {
    await navigator.clipboard.writeText(introText);
    btn.textContent = '已复制';
  } catch (error) {
    btn.textContent = '复制失败';
  }
  setTimeout(() => {
    btn.textContent = '复制正文';
  }, 1200);
}

function closeDetail() {
  hideDetail();
  chrome.storage.local.remove(DETAIL_KEY);
}

// ---------------- 状态同步 ----------------

// BOSS 页面深色是个全局开关（所有 zhipin 标签页一起变），存在 storage 而不是 localStorage：
// localStorage 是每个标签页一份，侧栏点了 BOSS 那边读不到
const PAGE_DARK_KEY = 'pageDark';
let pageDarkOn = false;

function renderPageDarkBtn() {
  const btn = $('pageDarkBtn');
  if (!btn) return;
  btn.classList.toggle('on', pageDarkOn);
  btn.textContent = pageDarkOn ? '◑' : '◐';
  btn.title = pageDarkOn ? 'BOSS 页面深色：已开启，点击关闭' : '把 BOSS 页面也变深色';
}

async function togglePageDark() {
  const next = !pageDarkOn;
  // 先变 UI 再落库：storage 往返几十毫秒，不先变会像「点了没反应」
  const prev = pageDarkOn;
  pageDarkOn = next;
  renderPageDarkBtn();
  try {
    await chrome.storage.local.set({ [PAGE_DARK_KEY]: next });
  } catch (error) {
    // 写失败必须回滚，否则按钮说开着、BOSS 那边没变
    pageDarkOn = prev;
    renderPageDarkBtn();
  }
}

async function loadState() {
  const data = await chrome.storage.local.get([PROGRESS_KEY, LOG_KEY, DETAIL_KEY, SCORE_KEY, APPLY_KEY, FAV_KEY, PAGE_DARK_KEY]);
  progress = data[PROGRESS_KEY] || null;
  logs = Array.isArray(data[LOG_KEY]) ? data[LOG_KEY] : [];
  scoreTask = data[SCORE_KEY] || null;
  applyTask = data[APPLY_KEY] || null;
  // 必须在 renderDetail 之前读好，否则首屏按钮会先画成「未收藏」再跳一次
  favMap = data[FAV_KEY] && typeof data[FAV_KEY] === 'object' ? data[FAV_KEY] : {};
  pageDarkOn = data[PAGE_DARK_KEY] === true;
  renderPageDarkBtn();
  const picked = data[DETAIL_KEY];
  if (picked && picked.job) renderDetail(picked.job);
  renderProgress();
  renderScoreTask();
  renderApplyTask();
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
  if (changes[SCORE_KEY]) {
    scoreTask = changes[SCORE_KEY].newValue || null;
    renderScoreTask();
  }
  if (changes[APPLY_KEY]) {
    applyTask = changes[APPLY_KEY].newValue || null;
    renderApplyTask();
  }
  if (changes[LOG_KEY]) {
    logs = changes[LOG_KEY].newValue || [];
    renderLogs();
  }
  if (changes[FAV_KEY]) {
    // 数据页也能取消收藏，面板要跟着变，否则会出现「两边说法不一样」
    favMap = changes[FAV_KEY].newValue && typeof changes[FAV_KEY].newValue === 'object'
      ? changes[FAV_KEY].newValue
      : {};
    if (detailJob) renderFavBtn();
  }
  if (changes[PAGE_DARK_KEY]) {
    // 另一个窗口的侧栏点了开关，这里也要跟着变
    pageDarkOn = changes[PAGE_DARK_KEY].newValue === true;
    renderPageDarkBtn();
  }
  if (changes[DETAIL_KEY]) {
    const picked = changes[DETAIL_KEY].newValue;
    if (picked && picked.job) renderDetail(picked.job);
    else hideDetail();
  }
});

// ---------------- 自动采集状态 ----------------

function setAutoStatus(text, type) {
  const node = $('autoStatus');
  node.textContent = text;
  node.className = 'pill' + (type ? ' ' + type : '');
}

async function detectAuto() {
  const tabs = await zhipinTabs();
  if (!tabs.length) return setAutoStatus('未打开 BOSS 页', 'warn');
  // 有多个 BOSS 标签页时逐个问：其中一个可能是扩展更新前打开的旧页面，换一个活着的就行
  for (const tab of tabs) {
    try {
      const reply = await chrome.tabs.sendMessage(tab.id, { action: 'ping' });
      if (reply && reply.ok) return setAutoStatus('已开启', 'ok');
    } catch (error) {
      // 旧标签页脚本已断开，试下一个
    }
  }
  // 全部无应答：给第一个标签页补注入一次再看，省得用户自己去刷新
  if (await ensureIntroScripts(tabs[0].id)) {
    try {
      const reply = await chrome.tabs.sendMessage(tabs[0].id, { action: 'ping' });
      if (reply && reply.ok) return setAutoStatus('已开启', 'ok');
    } catch (error) {
      // 仍无应答
    }
  }
  setAutoStatus('未注入，刷新页面', 'warn');
}

// 侧边栏是长驻页面，活动标签页会变；找有内容脚本的 BOSS 页
async function zhipinTabs() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (error) {
    return [];
  }
  const list = tabs.filter((tab) => tab && typeof tab.url === 'string' && tab.url.indexOf('https://www.zhipin.com/') === 0);
  // 安全验证 / 登录页虽然也是 zhipin 域名，但里面没有可用的同源取数上下文：
  // 放最后，别的正常 BOSS 页先问
  const isGate = (tab) => /\/web\/passport\/zp\/(?:security|verify)\.html|[?&]_security_check=/.test(tab.url);
  const active = list.find((tab) => tab.active && !isGate(tab));
  const current = list.find((tab) => tab.id === (progress && progress.tabId) && !isGate(tab));
  const rest = list.filter((tab) => tab !== active && tab !== current && !isGate(tab));
  const gates = list.filter(isGate);
  // 活动页优先，其次当前补全页，其余保持原顺序；公司简介会按这个顺序逐个问
  return [active, current].concat(rest, gates).filter(Boolean);
}

async function zhipinTab() {
  const list = await zhipinTabs();
  return list[0] || null;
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

  const result = await send({ action: 'startBackfill', includeFailed: !!includeFailed });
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

  // 首屏主题由 head 内联脚本定好，这里只补按钮文案和交互
  applyTheme(currentTheme());
  $('themeBtn').addEventListener('click', () => setTheme(currentTheme() === 'dark' ? 'light' : 'dark'));
  // BOSS 页面深色：改的是 storage 里的 pageDark，页面那边自己订阅生效，这里只管开关
  $('pageDarkBtn').addEventListener('click', togglePageDark);
  // 画像设置页在整页 tab 里打开，侧边栏太窄，长表单放不下
  $('profileBtn').addEventListener('click', () => {
    openInThisWindow(chrome.runtime.getURL('options.html'));
  });

  // 数据页里切换主题，侧边栏跟着变
  window.addEventListener('storage', (event) => {
    if (event.key === THEME_KEY && event.newValue) applyTheme(event.newValue);
  });

  await loadState();
  await refreshStats();
  detectAuto();
  logWindowDiag();

  // 边刷边存：默认开。关掉后浏览 BOSS 列表不再自动入库，手动提取/补全仍会入库
  const saveConfig = await chrome.storage.local.get('autoSave');
  $('autoSave').checked = !(saveConfig && saveConfig.autoSave === false);
  $('autoSave').addEventListener('change', async (event) => {
    await chrome.storage.local.set({ autoSave: event.target.checked });
    log(event.target.checked
      ? '已开启边刷边存：浏览 BOSS 职位会自动存入数据页'
      : '已关闭边刷边存：浏览 BOSS 不再自动入库（手动提取和补全仍会入库）');
  });

  const config = await chrome.storage.local.get('autoDetail');
  $('autoDetail').checked = !!(config && config.autoDetail);
  $('autoDetail').addEventListener('change', async (event) => {
    await chrome.storage.local.set({ autoDetail: event.target.checked });
    log(event.target.checked ? '已开启自动补全（每次打开 BOSS 页面补最多 20 条）' : '已关闭自动补全');
  });

  // 补全跑完顺手清掉已关闭岗位，省得列表里堆一堆补不到 JD 的记录
  const purgeConfig = await chrome.storage.local.get('autoPurgeClosed');
  $('autoPurge').checked = !!(purgeConfig && purgeConfig.autoPurgeClosed);
  $('autoPurge').addEventListener('change', async (event) => {
    await chrome.storage.local.set({ autoPurgeClosed: event.target.checked });
    log(event.target.checked ? '已开启：每次补全结束后自动删除已关闭岗位' : '已关闭自动清理');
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

  // 薪资异常提示直接当入口用：点一下打开数据页，在「薪资体检」里修正
  $('salaryWarn').addEventListener('click', () => {
    openInThisWindow(chrome.runtime.getURL('export.html'));
  });

  $('exportBtn').addEventListener('click', () => {
    // 侧边栏不关闭，另开一个标签页看数据。必须钉在当前窗口，
    // 否则无痕窗口里点会在普通窗口弹出数据页，登录态就串了。
    openInThisWindow(chrome.runtime.getURL('export.html'));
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

  $('scoreToggle').addEventListener('click', toggleScore);
  $('applyToggle').addEventListener('click', toggleApply);

  $('detailBack').addEventListener('click', closeDetail);

  $('detailFav').addEventListener('click', toggleFav);

  $('detailIntro').addEventListener('click', openCompanyIntro);
  $('introClose').addEventListener('click', closeIntro);
  $('introCopy').addEventListener('click', copyIntro);
  // 点遮罩关闭，但点卡片里面不关（否则拖选正文会把弹窗关掉）
  $('introLayer').addEventListener('click', (event) => {
    if (event.target === $('introLayer')) closeIntro();
  });
  // 「重试」重跑整条静默链路，和第一次点「公司简介」完全一样
  $('introFetch').addEventListener('click', openCompanyIntro);

  $('detailCopy').addEventListener('click', async () => {
    if (!detailJob || !detailJob.description) return;
    const btn = $('detailCopy');
    try {
      await navigator.clipboard.writeText(detailJob.description);
      btn.textContent = '已复制';
    } catch (error) {
      btn.textContent = '复制失败';
    }
    setTimeout(() => {
      btn.textContent = '复制 JD';
    }, 1200);
  });

  document.addEventListener('keydown', (event) => {
    // 简介弹窗盖在详情层之上，Esc 先关最上面那层
    if (event.key !== 'Escape') return;
    if (!$('introLayer').hidden) closeIntro();
    else if (!$('detailLayer').hidden) closeDetail();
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
